import { checkExpression, evaluate } from "../expr.js";
import { toMs } from "../expr.js";
import { SCHEDULE_DUE_EVENT, scheduleTimeoutAt, scheduleTimeoutExpired } from "./schedule.js";
import type { NodeContext, NodeResult, NodeTypeSpec } from "./types.js";
import { externalEmitProblem } from "../events.js";
import { checkScript, runScript, SCRIPT_PARAMS, type ScriptData } from "../script.js";

function truthy(v: unknown): boolean {
  return Array.isArray(v) ? v.length > 0 : Boolean(v);
}

function asExpr(v: unknown): string {
  if (typeof v !== "string") return JSON.stringify(v ?? null);
  return v.startsWith("=") ? v.slice(1) : v;
}

// ─── State paths ─────────────────────────────────────────────────────────────

const BLOCKED = new Set(["__proto__", "prototype", "constructor"]);

function splitPath(path: string): string[] {
  const parts = path.replace(/^state\./, "").split(".").filter(Boolean);
  if (parts.length === 0 || parts.some((p) => BLOCKED.has(p))) throw new Error(`Invalid state path "${path}"`);
  return parts;
}

export function getPath(obj: Record<string, unknown>, path: string): unknown {
  let cur: unknown = obj;
  for (const p of splitPath(path)) {
    if (!cur || typeof cur !== "object") return null;
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur ?? null;
}

export function setPath(obj: Record<string, unknown>, path: string, value: unknown): void {
  const parts = splitPath(path);
  let cur = obj;
  for (const p of parts.slice(0, -1)) {
    const next = cur[p];
    if (!next || typeof next !== "object" || Array.isArray(next)) cur[p] = {};
    cur = cur[p] as Record<string, unknown>;
  }
  const last = parts[parts.length - 1];
  if (value === undefined) delete cur[last];
  else cur[last] = value;
}

type StateOp = { path: string; op?: "set" | "inc" | "append" | "unset" | "merge" | "setIfEmpty"; value?: unknown };

/** set: assign state values. Ops run in order; each sees the previous ones. */
const setNode: NodeTypeSpec = {
  type: "set",
  lazy: "all",
  handlerSafe: true,
  ui: { icon: "variable", summary: "{{ops.path}}" },
  category: "data",
  label: "Set state",
  description: "Assign, increment, append to or clear instance state (state.*). Each operation sees the ones before it.",
  ports: [{ id: "out" }],
  fields: [
    {
      key: "ops",
      label: "Operations",
      kind: "json",
      required: true,
      editor: "stateOps",
      help: '[{ "path": "followUp.attempts", "op": "inc", "value": 1 }, { "path": "lastBucket", "value": "=last.bucket" }]',
    },
  ],
  async execute(ctx) {
    const ops = (ctx.rawConfig.ops ?? []) as StateOp[];
    if (!Array.isArray(ops)) throw new Error("ops must be a list");
    const state = ctx.instance.state;
    const changed: Record<string, unknown> = {};
    for (const op of ops) {
      const value = op.value === undefined ? null : ctx.evaluate(op.value, { state });
      const current = getPath(state, op.path);
      let next: unknown;
      switch (op.op ?? "set") {
        case "inc":
          next = Number(current ?? 0) + Number(value ?? 1);
          break;
        case "append":
          next = [...(Array.isArray(current) ? current : []), value];
          break;
        case "merge":
          next = { ...((current && typeof current === "object" ? current : {}) as object), ...((value ?? {}) as object) };
          break;
        case "unset":
          next = undefined;
          break;
        case "setIfEmpty":
          next = current === null || current === undefined || current === "" ? value : current;
          break;
        default:
          next = value;
      }
      setPath(state, op.path, next);
      changed[op.path] = next ?? null;
    }
    return { kind: "next", output: changed };
  },
};

/** compute: build an output object from expressions, without touching state. */
const computeNode: NodeTypeSpec = {
  type: "compute",
  ui: { icon: "calculator" },
  category: "data",
  label: "Compute",
  description: "Build a value from expressions. Its output is `last` for the next node and `nodes.<id>` after.",
  ports: [{ id: "out" }],
  fields: [{ key: "value", label: "Value", kind: "json", required: true, help: '{ "dueAt": "=addMinutes(now(), 5)" }' }],
  async execute(ctx) {
    return { kind: "next", output: ctx.config.value ?? null };
  },
};

/**
 * script: compute's sibling for logic one expression cannot hold (loops, regex
 * over an agent's reply, parsing). Pure: a JSON copy of the run in, the return
 * value out (signals/script.ts). A failure takes the error port, so a
 * malformed reply can be routed rather than failing the run.
 */
const scriptNode: NodeTypeSpec = {
  type: "script",
  lazy: "all",
  handlerSafe: true,
  ui: { icon: "code" },
  category: "data",
  label: "Script",
  description:
    "Run a JavaScript function body over the run's data and return a value: search an agent's reply with a regex, loop, parse. Pure and synchronous (no I/O, no state writes; 500 ms; result up to 64 KB). Its return value is `last` for the next node and `nodes.<id>` after; a failure takes the error port.",
  ports: [{ id: "out" }, { id: "error", label: "error", kind: "error" }],
  fields: [
    {
      key: "source",
      label: "Script",
      kind: "code",
      required: true,
      help: `A function body: \`return\` the value. Reads ${SCRIPT_PARAMS.join(", ")}; console.log lines go to the run's timeline`,
    },
  ],
  validate(node) {
    const problem = checkScript(node.config?.source);
    return problem ? [{ level: "error", message: problem }] : [];
  },
  async execute(ctx) {
    const data: ScriptData = {};
    for (const key of SCRIPT_PARAMS) if (key !== "now") data[key] = ctx.scope[key] ?? null;
    const nowMs = ctx.services.now();
    data.now = new Date(nowMs).toISOString();
    const res = runScript(ctx.rawConfig.source, data, nowMs);
    if (res.logs.length) await ctx.services.log("info", `${ctx.node.name ?? ctx.node.id}: console`, res.logs);
    if (!res.ok) return { kind: "next", port: "error", output: { error: res.error } };
    return { kind: "next", output: res.value };
  },
};

const ifNode: NodeTypeSpec = {
  type: "if",
  lazy: "all",
  validate: (node) => {
    const raw = node.config?.condition;
    const err = typeof raw === "string" && raw && !raw.startsWith("=") ? checkExpression(raw) : null;
    return err ? [{ level: "error", message: err }] : [];
  },
  ui: { icon: "git-branch", summary: "{{condition}}" },
  category: "flow",
  label: "If",
  description: "Branch on a condition.",
  ports: [
    { id: "true", label: "true" },
    { id: "false", label: "false" },
  ],
  fields: [{ key: "condition", label: "Condition", kind: "expression", required: true, placeholder: "state.attempts >= 5" }],
  async execute(ctx) {
    const result = truthy(evaluate(asExpr(ctx.rawConfig.condition), ctx.scope));
    return { kind: "next", port: result ? "true" : "false", output: ctx.instance.context.last };
  },
};

type SwitchCase = { port: string; label?: string; when?: string; equals?: unknown };

export function switchPorts(config: Record<string, unknown>): Array<{ id: string; label?: string }> {
  const cases = Array.isArray(config.cases) ? (config.cases as SwitchCase[]) : [];
  const ports = cases.map((c) => ({ id: c.port, label: c.label ?? c.port }));
  if (!ports.some((p) => p.id === "default")) ports.push({ id: "default", label: "default" });
  return ports;
}

/** switch: first matching case wins. With `value`, cases compare `equals`; otherwise each case has `when`. */
const switchNode: NodeTypeSpec = {
  type: "switch",
  lazy: "all",
  validate: (node) => {
    const out: Array<{ level: "error"; message: string }> = [];
    const raw = node.config?.value;
    if (typeof raw === "string" && raw && !raw.startsWith("=")) {
      const err = checkExpression(raw);
      if (err) out.push({ level: "error", message: err });
    }
    for (const c of (node.config?.cases ?? []) as Array<{ port?: string; when?: string }>) {
      if (!c.port) out.push({ level: "error", message: "every case needs a port" });
      if (c.when && !c.when.startsWith("=")) {
        const err = checkExpression(c.when);
        if (err) out.push({ level: "error", message: err });
      }
    }
    return out;
  },
  ui: { icon: "split", summary: "{{value}}", ports: { from: "cases", idKey: "port", labelKey: "label", append: [{ id: "default", label: "default" }] } },
  category: "flow",
  label: "Switch",
  description: "Route to the first matching case. Give `value` and compare each case's `equals`, or give each case a `when` condition.",
  ports: switchPorts,
  fields: [
    { key: "value", label: "Value", kind: "expression", placeholder: "last.bucket" },
    {
      key: "cases",
      label: "Cases",
      kind: "json",
      required: true,
      help: '[{ "port": "busy", "equals": "busy" }, { "port": "late", "when": "localHour(now(), state.tz) >= 18" }]',
    },
  ],
  async execute(ctx) {
    const cases = (ctx.rawConfig.cases ?? []) as SwitchCase[];
    const hasValue = ctx.rawConfig.value !== undefined && ctx.rawConfig.value !== null && ctx.rawConfig.value !== "";
    const value = hasValue ? evaluate(asExpr(ctx.rawConfig.value), ctx.scope) : null;
    for (const c of cases) {
      if (c.when !== undefined && c.when !== null && c.when !== "") {
        if (truthy(evaluate(asExpr(c.when), { ...ctx.scope, value }))) return { kind: "next", port: c.port, output: ctx.instance.context.last };
      } else if (hasValue) {
        const expected = ctx.evaluate(c.equals);
        const list = Array.isArray(expected) ? expected : [expected];
        if (list.some((e) => JSON.stringify(e) === JSON.stringify(value))) return { kind: "next", port: c.port, output: ctx.instance.context.last };
      }
    }
    return { kind: "next", port: "default", output: ctx.instance.context.last };
  },
};

/** wait: park until a time. */
const waitNode: NodeTypeSpec = {
  type: "wait",
  ui: { icon: "hourglass", summary: "{{until}}{{minutes}}" },
  category: "time",
  label: "Wait until",
  description: "Pause until a time (ISO or ms). Durable: survives restarts. Use time.next or sequence.step to compute the time.",
  ports: [{ id: "out" }],
  fields: [
    { key: "until", label: "Until", kind: "expression", placeholder: "nodes.next.at" },
    { key: "minutes", label: "Or minutes from now", kind: "number" },
  ],
  async execute(ctx) {
    if (ctx.resume?.kind === "timer") return { kind: "next", output: ctx.instance.context.last };
    const now = ctx.services.now();
    const until = ctx.config.until !== undefined && ctx.config.until !== null && ctx.config.until !== ""
      ? toMs(ctx.config.until)
      : now + Number(ctx.config.minutes ?? 0) * 60_000;
    if (until === null) throw new Error(`Invalid wait time: ${JSON.stringify(ctx.config.until)}`);
    if (until <= now) return { kind: "next", output: ctx.instance.context.last };
    return { kind: "wait.timer", until };
  },
};

/** wait.event: park until an event arrives, with an optional timeout. */
const waitEventNode: NodeTypeSpec = {
  type: "wait.event",
  optionalPorts: (config) => ["timeout", ...(config.schedule === true ? [] : ["due"])],
  eventsUsed: (config) => (typeof config.event === "string" && !config.event.startsWith("=") ? [{ name: config.event, kind: "wait" as const }] : []),
  simulate: { kind: "event" },
  ui: { icon: "radio", summary: "{{event}}" },
  category: "flow",
  label: "Wait for event",
  description:
    "Pause until an event for this subject (or with this key) arrives. Times out on the timeout port. With scheduled jobs on, a due job of the run resumes on the due port, and the run does not time out while jobs are pending.",
  ports: [
    { id: "out", label: "event" },
    { id: "timeout", label: "timeout" },
    { id: "due", label: "scheduled job" },
  ],
  fields: [
    { key: "event", label: "Event name", kind: "text", required: true, placeholder: "lead.replied" },
    { key: "key", label: "Key", kind: "expression", help: "Match events with this key instead of this subject." },
    { key: "timeoutAt", label: "Timeout at", kind: "expression" },
    { key: "timeoutMinutes", label: "Timeout (minutes)", kind: "number" },
    { key: "schedule", label: "Also wake for scheduled jobs", kind: "boolean", help: "Resume on the due port when one of this run's jobs is due." },
  ],
  async execute(ctx) {
    const withSchedule = ctx.config.schedule === true;
    if (ctx.resume?.kind === "event") {
      const due = withSchedule && ctx.resume.name === SCHEDULE_DUE_EVENT && String(ctx.config.event) !== SCHEDULE_DUE_EVENT;
      return { kind: "next", port: due ? "due" : "out", output: ctx.resume.payload };
    }
    const event = String(ctx.config.event);
    const key = ctx.config.key == null || ctx.config.key === "" ? null : String(ctx.config.key);
    if (ctx.resume?.kind === "timeout") {
      if (!withSchedule) return { kind: "next", port: "timeout", output: null };
      // Silent past the deadline only counts when nothing is planned.
      const silenceAt = typeof ctx.resume.data?.silenceAt === "number" ? ctx.resume.data.silenceAt : null;
      const again = await scheduleTimeoutExpired(ctx, silenceAt);
      if (again === null) return { kind: "next", port: "timeout", output: null };
      return { kind: "wait.event", event, key, timeoutAt: again, schedulePort: "due", data: { silenceAt } };
    }
    const now = ctx.services.now();
    const silenceAt = ctx.config.timeoutAt
      ? toMs(ctx.config.timeoutAt)
      : ctx.config.timeoutMinutes
        ? now + Number(ctx.config.timeoutMinutes) * 60_000
        : null;
    if (!withSchedule) return { kind: "wait.event", event, key, timeoutAt: silenceAt };
    return { kind: "wait.event", event, key, timeoutAt: await scheduleTimeoutAt(ctx, silenceAt), schedulePort: "due", data: { silenceAt } };
  },
};

/** acquire: queue on a shared resource (e.g. a phone line) by priority. */
const acquireNode: NodeTypeSpec = {
  type: "resource.acquire",
  optionalPorts: ["busy"],
  ui: { icon: "lock", summary: "{{resource}}" },
  category: "flow",
  label: "Acquire resource",
  description:
    "Queue for a shared, capacity-limited resource (a phone line). The highest priority waits shortest: priorities compare as lists, lower first. Optionally only dispatched inside a local-time window.",
  ports: [
    { id: "out", label: "acquired" },
    { id: "busy", label: "busy (no wait)" },
  ],
  fields: [
    { key: "resource", label: "Resource", kind: "text", required: true, placeholder: "line:dinstar-1" },
    { key: "priority", label: "Priority", kind: "expression", placeholder: "[state.tier, -state.score, toMs(state.dueAt)]" },
    { key: "window", label: "Window", kind: "expression", help: '{ "start": "11:00", "end": "19:00", "tz": state.tz } or null for any time' },
    {
      key: "onBusy",
      label: "When busy",
      kind: "select",
      options: [
        { value: "wait", label: "Wait in the queue" },
        { value: "skip", label: "Continue on the busy port" },
      ],
    },
    { key: "jumpQueue", label: "Jump the queue (skip only)", kind: "boolean" },
  ],
  async execute(ctx) {
    if (ctx.resume?.kind === "resource") return { kind: "next", port: "out", output: ctx.instance.context.last };
    const resource = String(ctx.config.resource);
    if (ctx.config.onBusy === "skip") {
      if (await ctx.services.resources.tryAcquire(resource, ctx.instance.id, { jumpQueue: ctx.config.jumpQueue === true })) {
        return { kind: "next", port: "out", output: ctx.instance.context.last };
      }
      return { kind: "next", port: "busy", output: ctx.instance.context.last };
    }
    const window = ctx.config.window as { start: string; end: string; days?: number[]; tz: string } | null | undefined;
    return { kind: "wait.resource", resource, priority: ctx.config.priority ?? 0, window: window ?? null };
  },
};

const releaseNode: NodeTypeSpec = {
  type: "resource.release",
  ui: { icon: "lock-open", summary: "{{resource}}" },
  category: "flow",
  label: "Release resource",
  description: "Give a held resource back so the next queued instance gets it. Ending an instance releases everything it holds.",
  ports: [{ id: "out" }],
  fields: [{ key: "resource", label: "Resource", kind: "text", required: true }],
  async execute(ctx) {
    await ctx.services.resources.release(String(ctx.config.resource), ctx.instance.id);
    return { kind: "next", output: ctx.instance.context.last };
  },
};

/** resource.pause: the kill switch as a step (a line guard pausing a faulty line). */
const pauseNode: NodeTypeSpec = {
  type: "resource.pause",
  effects: "write",
  ui: { icon: "octagon-pause", summary: "{{resource}}" },
  category: "flow",
  label: "Pause / resume resource",
  description: "Stop or restart dispatching a resource. Queued instances keep their place; holders are not interrupted.",
  ports: [{ id: "out" }],
  fields: [
    { key: "resource", label: "Resource", kind: "text", required: true },
    { key: "paused", label: "Paused", kind: "boolean" },
  ],
  async execute(ctx) {
    const paused = ctx.config.paused !== false;
    // Pausing a shared resource stops live runs too, so a dry run only logs it.
    await ctx.effect(() => ctx.services.resources.setPaused(String(ctx.config.resource), paused), { label: `pause ${String(ctx.config.resource)}`, dry: () => undefined });
    return { kind: "next", output: { resource: String(ctx.config.resource), paused } };
  },
};

/** Whether a subflow step shares this run's state with its child: it must wait for the one child it starts. */
function sharesState(config: Record<string, unknown>): boolean {
  return config.state === "share";
}

/**
 * subflow: run another signal for a subject, waiting for it or not. With
 * State "shared" the child is a part of this flow drawn on its own canvas: it
 * starts with a copy of this run's state and, when it completes, its state
 * replaces this run's. The parent is parked meanwhile, so nothing else writes
 * the state the child took; a child that fails or is cancelled leaves it as
 * it was.
 */
const subflowNode: NodeTypeSpec = {
  type: "subflow",
  lazy: ["subject", "input", "items"],
  signalsUsed: (config) => (typeof config.signal === "string" && config.signal && !config.signal.startsWith("=") ? [config.signal] : []),
  validate: (node) => {
    const c = node.config ?? {};
    if (!sharesState(c)) return [];
    const hasItems = c.items !== undefined && c.items !== null && c.items !== "";
    return c.wait === false || hasItems ? [{ level: "error", message: "Shared state needs Wait for it on and no For each item: the state comes back when the one child completes" }] : [];
  },
  ui: { icon: "signal", summary: "{{signal}}" },
  category: "flow",
  label: "Run signal",
  description: "Start another signal (handoff, book demo...). Wait for it to finish (out / error) or fire and forget. With `items`, starts one per item and never waits. With State shared, the child reads and writes this run's state: one long flow split into parts.",
  ports: [
    { id: "out", label: "completed" },
    { id: "error", label: "failed" },
  ],
  fields: [
    { key: "signal", label: "Signal slug", kind: "text", required: true },
    { key: "subject", label: "Subject", kind: "expression", help: 'Defaults to this subject. { "type": "lead", "id": item.id }' },
    { key: "input", label: "Input", kind: "json", editor: "subflowInput" },
    { key: "wait", label: "Wait for it", kind: "boolean" },
    { key: "items", label: "For each item", kind: "expression" },
    {
      key: "state",
      label: "State",
      kind: "select",
      section: "Advanced",
      help: "Shared: the child starts with a copy of this run's state (state.*) and its changes come back when it completes. Needs Wait for it.",
      options: [
        { value: "own", label: "Its own (default)", description: "The child starts with an empty state; only its output comes back" },
        { value: "share", label: "Shared with this run", description: "A part of this flow on its own canvas: it reads this run's state and what it changes comes back when it completes" },
      ],
    },
    {
      key: "onParentEnd",
      label: "If this run ends first",
      kind: "select",
      section: "Advanced",
      options: [
        { value: "cancel", label: "Cancel the child (default)", description: "A parent that fails or is cancelled stops the runs it started" },
        { value: "detach", label: "Let the child finish", description: "The child keeps running on its own after the parent ends" },
      ],
    },
  ],
  async execute(ctx) {
    if (ctx.resume?.kind === "child") {
      const completed = ctx.resume.status === "completed";
      if (completed && sharesState(ctx.config) && ctx.resume.state) {
        // Replace, not merge: a key the child removed is removed here too.
        const state = ctx.instance.state;
        for (const key of Object.keys(state)) delete state[key];
        Object.assign(state, structuredClone(ctx.resume.state));
      }
      return { kind: "next", port: completed ? "out" : "error", output: ctx.resume.result };
    }
    const slug = String(ctx.config.signal);
    const defaultSubject = { type: ctx.instance.subjectType, id: ctx.instance.subjectId };
    if (ctx.rawConfig.items !== undefined && ctx.rawConfig.items !== null && ctx.rawConfig.items !== "") {
      const items = ctx.evaluate(ctx.rawConfig.items);
      const started: string[] = [];
      for (const item of Array.isArray(items) ? items : []) {
        const subject = (ctx.evaluate(ctx.rawConfig.subject ?? null, { item }) as { type: string; id: string } | null) ?? defaultSubject;
        const input = ctx.evaluate(ctx.rawConfig.input ?? null, { item });
        started.push(await ctx.services.startChild({ signal: slug, subject, input, parent: ctx.instance, nodeId: ctx.node.id }));
      }
      return { kind: "next", port: "out", output: { started } };
    }
    const subject = (ctx.evaluate(ctx.rawConfig.subject ?? null) as { type: string; id: string } | null) ?? defaultSubject;
    const shared = sharesState(ctx.config) && ctx.config.wait !== false;
    const childId = await ctx.services.startChild({ signal: slug, subject: { type: subject.type, id: String(subject.id) }, input: ctx.evaluate(ctx.rawConfig.input ?? null), parent: ctx.instance, nodeId: ctx.node.id, detach: ctx.config.onParentEnd === "detach", ...(shared ? { state: ctx.instance.state } : {}) });
    if (ctx.config.wait === false) return { kind: "next", port: "out", output: { childId } };
    return { kind: "wait.child", childId };
  },
};

/** emit: raise an event other instances (or this one's interrupts) react to. */
const emitNode: NodeTypeSpec = {
  type: "emit",
  handlerSafe: true,
  eventsUsed: (config) => (typeof config.event === "string" && !config.event.startsWith("=") ? [{ name: config.event, kind: "emit" as const }] : []),
  validate: (node) => {
    const name = node.config?.event;
    if (typeof name !== "string" || name.startsWith("=")) return [];
    const problem = externalEmitProblem(name, null);
    return problem && !problem.startsWith("payload") ? [{ level: "error", message: problem }] : [];
  },
  ui: { icon: "megaphone", summary: "{{event}}" },
  category: "flow",
  label: "Emit event",
  description: "Raise an event. Instances waiting for it resume; event triggers may start new instances.",
  ports: [{ id: "out" }],
  fields: [
    { key: "event", label: "Event name", kind: "text", required: true },
    { key: "key", label: "Key", kind: "expression" },
    { key: "subject", label: "Subject", kind: "expression" },
    { key: "payload", label: "Payload", kind: "json", editor: "eventPayload" },
  ],
  async execute(ctx) {
    const name = String(ctx.config.event);
    const problem = externalEmitProblem(name, ctx.config.payload ?? null);
    if (problem) throw new Error(problem);
    await ctx.services.emit({
      name,
      key: ctx.config.key == null ? null : String(ctx.config.key),
      subject: (ctx.config.subject as { type: string; id: string } | null) ?? null,
      payload: ctx.config.payload ?? null,
    });
    return { kind: "next", output: ctx.instance.context.last };
  },
};

/**
 * raise: run this run's own event handlers (definition.on) for an event, now and
 * inline. Unlike emit it never reaches other runs or triggers, and it is safe
 * mid-run: the handlers work on this run directly.
 */
const raiseNode: NodeTypeSpec = {
  type: "raise",
  ui: { icon: "zap", summary: "{{event}}" },
  category: "flow",
  label: "Raise to handlers",
  description: "Run this signal's event handlers for an event (e.g. conversation.replied plans the follow-up), then continue. Only this run sees it.",
  ports: [{ id: "out" }],
  fields: [
    { key: "event", label: "Event name", kind: "text", required: true, placeholder: "conversation.replied" },
    { key: "payload", label: "Payload", kind: "json", help: "What the handlers see as event.*" },
  ],
  async execute(ctx) {
    const event = String(ctx.config.event);
    const ran = await ctx.services.raise(event, ctx.config.payload ?? null);
    if (ran === 0) await ctx.services.log("warn", `raise: no handler for ${event}`);
    // Pass the previous output on, so the next step still sees last.*
    return { kind: "next", output: ctx.instance.context.last };
  },
};

/** respond: the answer a synchronous trigger (an inbound call) returns to its caller. */
const respondNode: NodeTypeSpec = {
  type: "respond",
  lazy: "all",
  ui: { icon: "reply" },
  category: "flow",
  label: "Respond",
  description: "Set the answer returned to a synchronous trigger, e.g. how to handle an inbound call. The instance continues.",
  ports: [{ id: "out" }],
  fields: [{ key: "value", label: "Value", kind: "json", required: true }],
  async execute(ctx) {
    const value = ctx.evaluate(ctx.rawConfig.value ?? null);
    ctx.instance.context.response = value;
    return { kind: "next", output: value };
  },
};

const endNode: NodeTypeSpec = {
  type: "end",
  lazy: "all",
  ui: { icon: "circle-stop", summary: "{{status}}" },
  category: "flow",
  label: "End",
  description: "Finish the instance with a status and an output. Held resources are released.",
  ports: [],
  fields: [
    {
      key: "status",
      label: "Status",
      kind: "select",
      options: [
        { value: "completed", label: "completed" },
        { value: "failed", label: "failed" },
        { value: "cancelled", label: "cancelled" },
      ],
    },
    { key: "output", label: "Output", kind: "json" },
    { key: "reason", label: "Reason", kind: "text" },
  ],
  async execute(ctx): Promise<NodeResult> {
    const status = (ctx.rawConfig.status as "completed" | "failed" | "cancelled" | undefined) ?? "completed";
    const output = ctx.rawConfig.output === undefined ? ctx.instance.context.last : ctx.evaluate(ctx.rawConfig.output);
    const reason = ctx.rawConfig.reason ? String(ctx.evaluate(ctx.rawConfig.reason)) : undefined;
    return { kind: "end", status, output, error: status === "completed" ? undefined : reason };
  },
};

/** A canvas comment. Never runs. */
const noteNode: NodeTypeSpec = {
  type: "note",
  inert: true,
  ui: { icon: "sticky-note" },
  category: "flow",
  label: "Note",
  description: "A comment on the canvas. Not executed.",
  ports: [],
  fields: [{ key: "text", label: "Text", kind: "textarea" }],
  async execute(ctx: NodeContext) {
    return { kind: "next", output: ctx.instance.context.last };
  },
};

export const flowNodes: NodeTypeSpec[] = [
  raiseNode,
  setNode,
  computeNode,
  scriptNode,
  ifNode,
  switchNode,
  waitNode,
  waitEventNode,
  acquireNode,
  releaseNode,
  pauseNode,
  subflowNode,
  emitNode,
  respondNode,
  endNode,
  noteNode,
];
