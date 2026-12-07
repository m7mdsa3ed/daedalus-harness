import { MemoryStore } from "./memoryStore.js";
import { SignalRuntime, type EffectCaller, type RuntimeAdapters } from "./runtime.js";
import type { AgentTurnCompleted, StartAgentTurnInput, StartAgentTurnResult } from "./capabilities.js";
import type { ClassifyAnswer, ClassifyQuestion, ClassifyResult } from "./classify.js";
import type { EngineEvent, Instance, SubjectRef, SignalDefinition, SignalEventRecord } from "./types.js";

/**
 * Run signals against a fake clock with dummy outside effects. Uses the
 * production runtime and nodes on a MemoryStore, so what a simulation shows is
 * what production does. Every effect answers with DUMMY unless the script says
 * otherwise (globally or per node). Exposed in the builder ("Simulate") and
 * used by the tests to replay the spec's cadence tables.
 */

/**
 * A scripted classification: `{ is_urgent: 0.9, department: "billing", churn: 3 }`
 * (noul score, choice value, score level) or full answer objects. Questions it
 * leaves out answer low: noul 0, the first option, the first level.
 */
function simulatedClassification(questions: ClassifyQuestion[], scripted: unknown): ClassifyResult {
  const given = scripted && typeof scripted === "object" && !Array.isArray(scripted) ? (scripted as Record<string, unknown>) : {};
  const answers: Record<string, ClassifyAnswer> = {};
  for (const q of questions) {
    const v = given[q.id];
    if (v && typeof v === "object") {
      answers[q.id] = v as ClassifyAnswer;
    } else if (q.type === "noul") {
      const value = typeof v === "number" ? v : v === true ? 1 : 0;
      answers[q.id] = { type: "noul", value, flag: value >= (q.threshold ?? 0.5) };
    } else if (q.type === "choice") {
      const value = typeof v === "string" ? v : q.options[0].value;
      answers[q.id] = { type: "choice", value, confidence: 1, probabilities: Object.fromEntries(q.options.map((o) => [o.value, o.value === value ? 1 : 0])) };
    } else {
      const level = typeof v === "number" ? v : q.levels[0].score;
      answers[q.id] = { type: "score", level, expected: level, confidence: 1, probabilities: Object.fromEntries(q.levels.map((l) => [String(l.score), l.score === level ? 1 : 0])), raw: level };
    }
  }
  return { model: "simulated", answers, usage: { inputTokens: 0, outputTokens: 0, cost: 0 } };
}

export type SimulationScript = {
  /** Tool responses by "server.tool"; a function sees the args. Unknown tools return {}. */
  tools?: Record<string, unknown | ((args: Record<string, unknown>) => unknown)>;
  /** Structured AI step responses, in order; the last repeats. */
  ai?: unknown[];
  /** Agent replies (agent.run), in order; the last repeats. A string is the reply text. */
  replies?: ScriptedReply[];
  /** Events to inject at given times. */
  events?: Array<{ at: string; event: EngineEvent }>;
  /**
   * Per-step overrides by node id (`slug/nodeId` for a subflow's nodes); a
   * scripted step ignores the global lists above.
   */
  nodes?: Record<string, NodeScript>;
};

/** One agent reply: its text (or object, for a step with a schema), or { skipped } / { error } / { status: "failed" }, and how long it takes. */
export type ScriptedReply = string | { text?: string; object?: unknown; skipped?: string; status?: "completed" | "failed" | "cancelled"; error?: string; durationSeconds?: number };

export type NodeScript = {
  /**
   * Successive results of this step; the last repeats. Tool steps take the
   * tool's result, AI steps the output, HTTP steps { status, body }, agent
   * steps a ScriptedReply.
   */
  results?: unknown[];
  /** Fail the step with this error instead (tool, AI and HTTP steps). */
  error?: string;
};

export type SimulationInput = {
  definition: SignalDefinition;
  settings: Record<string, unknown>;
  /** Other signals the simulated one may run as subflows. */
  subflows?: Array<{ slug: string; definition: SignalDefinition; settings?: Record<string, unknown> }>;
  subject: SubjectRef;
  input?: unknown;
  startAt: string;
  /** Stop after this much simulated time. */
  maxDays?: number;
  maxSteps?: number;
  script: SimulationScript;
  resources?: Array<{ name: string; capacity: number }>;
  /** Node to start at (a trigger's entry); default: the definition's entry. */
  entry?: string;
  /**
   * Start by emitting this event instead: the draft's event triggers decide
   * (their `when`, subject and input), as in production. Subflows' triggers
   * are left out so only the simulated signal starts.
   */
  startEvent?: EngineEvent;
};

/** An agent turn the run asked for (agent.run). */
export type SimulationTurn = { at: string; nodeId: string; thread: string; prompt: string; reply: string };

/** One node execution, in order, with what it called. The builder confirms these one by one. */
export type SimulationStep = {
  index: number;
  at: string;
  instanceId: string;
  /** Slug of the signal the step ran in ("simulated" is the one being edited). */
  signal: string;
  nodeId: string;
  nodeName: string | null;
  nodeType: string | null;
  /** done: moved on through `port`; wait: parked; end: finished the run; error / retry: failed. */
  kind: "done" | "wait" | "end" | "error" | "retry";
  port?: string;
  output?: unknown;
  wait?: unknown;
  error?: string;
  toolCalls: Array<{ server: string; tool: string; args: Record<string, unknown> }>;
  /** Agent turns the step asked for. */
  turns: SimulationTurn[];
  /** Instance state right after the step, so the builder can show what the step changed. */
  state: Record<string, unknown>;
  /** The node the instance moves to next (done steps only), from the definition's edges. */
  next: string | null;
};

export type SimulationResult = {
  instance: Instance | null;
  steps: SimulationStep[];
  timeline: Array<SignalEventRecord & { iso: string }>;
  toolCalls: Array<{ at: string; server: string; tool: string; args: Record<string, unknown> }>;
  /** Every agent turn the run asked for, in order. */
  turns: SimulationTurn[];
  notifications: Array<{ at: string; title: string; level: string }>;
  endedAt: string;
  /** With startEvent: set when no trigger of the draft started a run for it. */
  notStarted?: string;
};

/** What each outside effect returns when the script says nothing about it. */
export const DUMMY = {
  tool: {},
  ai: {},
  http: { status: 200, body: {} },
  reply: "(simulated reply)" as ScriptedReply,
};

function stepKind(type: string): SimulationStep["kind"] | null {
  if (type === "node.done") return "done";
  if (type === "node.end") return "end";
  if (type === "node.error") return "error";
  if (type === "node.retry") return "retry";
  if (type.startsWith("wait.")) return "wait";
  return null;
}

export async function simulate(input: SimulationInput): Promise<SimulationResult> {
  let now = Date.parse(input.startAt);
  if (Number.isNaN(now)) throw new Error("startAt must be an ISO time");
  const clock = () => now;
  const store = new MemoryStore();
  for (const r of input.resources ?? []) store.setResource({ name: r.name, capacity: r.capacity, paused: false });

  // Simulated signals are keyed "1", "2", ... so a caller's signal id names its slug.
  const ROOT = "1";
  const idOf = (i: number) => String(i + 2);
  let versionN = 1;
  const add = (id: string, slug: string, definition: SignalDefinition, settings: Record<string, unknown>) => {
    const versionId = `v${versionN++}`;
    store.addSignal(
      { id, slug, name: slug, status: "active", settings, activeVersionId: versionId },
      { id: versionId, signalId: id, version: 1, definition },
    );
  };
  add(ROOT, "simulated", input.definition, input.settings);
  (input.subflows ?? []).forEach((s, i) => add(idOf(i), s.slug, input.startEvent ? { ...s.definition, triggers: [] } : s.definition, s.settings ?? input.settings));

  const toolCalls: SimulationResult["toolCalls"] = [];
  const turns: SimulationTurn[] = [];

  // Steps: every node-level timeline event, carrying the tool calls and turns
  // made since the previous one (a node's effects happen before its event).
  const slugById = new Map<string, string>([[ROOT, "simulated"]]);
  const defById = new Map<string, SignalDefinition>([[ROOT, input.definition]]);
  (input.subflows ?? []).forEach((s, i) => {
    slugById.set(idOf(i), s.slug);
    defById.set(idOf(i), s.definition);
  });
  const steps: SimulationStep[] = [];
  // The run loop saves an instance only when it parks or ends, so the store
  // lags behind; timeline() sees the live instance, so take state from there.
  const liveState = new Map<string, Record<string, unknown>>();
  let pendingTools: SimulationStep["toolCalls"] = [];
  let pendingTurns: SimulationTurn[] = [];
  const appendEvent = store.appendEvent.bind(store);
  store.appendEvent = async (event: SignalEventRecord) => {
    await appendEvent(event);
    const kind = stepKind(event.type);
    if (!kind || !event.nodeId) return;
    const def = defById.get(event.signalId);
    const node = def?.nodes.find((n) => n.id === event.nodeId);
    const data = (event.data ?? {}) as Record<string, unknown>;
    const port = kind === "done" ? String(data.port ?? "out") : null;
    const next = port ? (def?.edges.find((e) => e.source === event.nodeId && (e.sourcePort ?? "out") === port)?.target ?? null) : null;
    // The live (unsaved) instance the runtime just logged for; see SimRuntime.
    const live = liveState.get(event.instanceId);
    steps.push({
      index: steps.length,
      at: new Date(event.at).toISOString(),
      instanceId: event.instanceId,
      signal: slugById.get(event.signalId) ?? String(event.signalId),
      nodeId: event.nodeId,
      nodeName: node?.name ?? null,
      nodeType: node?.type ?? null,
      kind,
      ...(kind === "done" ? { port: String(data.port ?? "out"), output: data.output ?? null } : {}),
      ...(kind === "end" ? { port: String(data.status ?? "completed"), output: data.output ?? null } : {}),
      ...(kind === "wait" ? { port: event.type.slice(5), wait: data } : {}),
      ...(kind === "error" || kind === "retry" ? { error: String(data.error ?? "") } : {}),
      toolCalls: pendingTools,
      turns: pendingTurns,
      state: structuredClone(live ?? {}),
      next,
    });
    pendingTools = [];
    pendingTurns = [];
  };
  // Agent replies that arrive later on the fake clock.
  const pendingCallEnds: Array<{ at: number; event: EngineEvent }> = [];
  const script = input.script;
  let aiN = 0;
  let replyN = 0;

  // Per-step scripts: each scripted node walks its own results list.
  const nodeVisits = new Map<string, number>();
  const fromNode = (caller: EffectCaller | undefined): { found: true; value: unknown } | { found: false } => {
    if (!caller?.nodeId) return { found: false };
    const key = caller.signalId === ROOT ? caller.nodeId : `${slugById.get(caller.signalId)}/${caller.nodeId}`;
    const entry = script.nodes?.[key];
    if (!entry) return { found: false };
    if (entry.error) throw new Error(entry.error);
    if (!entry.results?.length) return { found: false };
    const n = nodeVisits.get(key) ?? 0;
    nodeVisits.set(key, n + 1);
    return { found: true, value: entry.results[Math.min(n, entry.results.length - 1)] };
  };

  const adapters: RuntimeAdapters = {
    async callTool(server, tool, args, caller) {
      // Recorded before the scripted tool runs, so a tool that throws still shows as called.
      toolCalls.push({ at: new Date(now).toISOString(), server, tool, args });
      pendingTools.push({ server, tool, args });
      const own = fromNode(caller);
      const entry = script.tools?.[`${server}.${tool}`];
      const value = (own.found ? own.value : typeof entry === "function" ? (entry as (a: Record<string, unknown>) => unknown)(args) : entry) ?? DUMMY.tool;
      return typeof value === "string" ? value : JSON.stringify(value);
    },
    async generate(_genInput, caller) {
      const own = fromNode(caller);
      const list = script.ai?.length ? script.ai : [DUMMY.ai];
      const value = own.found ? own.value : list[Math.min(aiN++, list.length - 1)];
      return { text: typeof value === "string" ? value : JSON.stringify(value), object: value };
    },
    async classify(classifyInput, caller) {
      const own = fromNode(caller);
      return simulatedClassification(classifyInput.questions, own.found ? own.value : null);
    },
    async http(_httpInput, caller) {
      const own = fromNode(caller);
      const res = (own.found ? (own.value ?? {}) : DUMMY.http) as { status?: number; body?: unknown };
      return { status: Number(res.status ?? 200), body: res.body ?? {} };
    },
  };
  const startTurn = async (turn: StartAgentTurnInput, caller?: EffectCaller): Promise<StartAgentTurnResult> => {
    const own = fromNode(caller);
    const list: ScriptedReply[] = script.replies?.length ? script.replies : [DUMMY.reply];
    const scripted = own.found ? (own.value as ScriptedReply) : list[Math.min(replyN, list.length - 1)];
    replyN++;
    const reply = typeof scripted === "string" ? { text: scripted } : (scripted ?? {});
    if (reply.skipped) return { skipped: reply.skipped };
    const turnId = `sim-turn-${replyN}`;
    const sessionId = turn.thread === "session" && turn.sessionId ? turn.sessionId : turn.thread === "run" ? `sim-thread-${turn.instanceId}` : `sim-thread-${turnId}`;
    const status = reply.status ?? (reply.error ? "failed" : "completed");
    const text = status === "completed" ? (reply.text ?? (reply.object !== undefined ? JSON.stringify(reply.object) : "")) : "";
    const record: SimulationTurn = { at: new Date(now).toISOString(), nodeId: caller?.nodeId ?? turn.nodeId, thread: sessionId, prompt: turn.prompt, reply: text };
    turns.push(record);
    pendingTurns.push(record);
    const payload: AgentTurnCompleted = {
      turnId,
      sessionId,
      status,
      text,
      ...(reply.object !== undefined ? { object: reply.object } : {}),
      error: reply.error ?? null,
    };
    const at = now + (reply.durationSeconds ?? 5) * 1000;
    pendingCallEnds.push({ at, event: { name: "turn.completed", key: turnId, instanceId: turn.instanceId, payload } });
    return { turnId, sessionId };
  };
  let recordN = 0;
  const records = {
    addKnowledge: async () => ({ id: `sim-knowledge-${++recordN}` }),
    createTask: async () => ({ id: `sim-task-${++recordN}` }),
  };
  adapters.capabilities = { thread: { startTurn }, records };

  class SimRuntime extends SignalRuntime {
    override async timeline(inst: Instance, nodeId: string | null, type: string, data: unknown): Promise<void> {
      liveState.set(inst.id, inst.state);
      return super.timeline(inst, nodeId, type, data);
    }
  }
  const runtime = new SimRuntime(store, adapters, clock);
  const scheduled = (script.events ?? []).map((e) => ({ at: Date.parse(e.at), event: e.event })).sort((a, b) => a.at - b.at);

  let root: Instance | null = null;
  let notStarted: string | undefined;
  const run = async () => {
    if (input.startEvent) {
      const emitted = await runtime.emit(input.startEvent);
      const started = emitted.started[0] ? await store.getInstance(emitted.started[0]) : null;
      if (!started) {
        notStarted = `No trigger started a run for "${input.startEvent.name}": check the trigger's event name, its condition, and whether a run for the subject already exists.`;
        return;
      }
      root = started;
    } else {
      root = await runtime.start({ signal: "simulated", subject: input.subject, input: input.input ?? null, entry: input.entry });
    }
    const deadline = now + (input.maxDays ?? 30) * 86_400_000;
    const maxSteps = input.maxSteps ?? 5000;

    for (let step = 0; step < maxSteps; step++) {
      await runtime.dispatchResources();
      const inst = await store.getInstance(root.id);
      if (!inst || !["running", "waiting"].includes(inst.status)) break;

      // Next thing that happens: a timer, a turn result, an injected event, or a resource window opening.
      const candidates: number[] = [];
      for (const i of store.instances.values()) if (i.status === "waiting" && i.nextRunAt !== null) candidates.push(i.nextRunAt);
      for (const c of pendingCallEnds) candidates.push(c.at);
      // Scheduled jobs fire on the fake clock like timers.
      for (const j of store.schedule) if (j.status === "pending") candidates.push(j.at);
      for (const e of scheduled) candidates.push(e.at);
      const windowOpen = await runtime.nextResourceWindowOpening();
      if (windowOpen !== null) candidates.push(windowOpen);
      if (candidates.length === 0) break;
      const nextAt = Math.max(now, Math.min(...candidates));
      if (nextAt > deadline) break;
      now = nextAt;

      for (const due of pendingCallEnds.filter((c) => c.at <= now)) {
        pendingCallEnds.splice(pendingCallEnds.indexOf(due), 1);
        await runtime.emit(due.event);
      }
      for (const due of scheduled.filter((e) => e.at <= now)) {
        scheduled.splice(scheduled.indexOf(due), 1);
        await runtime.emit(due.event);
      }
      // One run at a time: a simulation is a deterministic replay (order of resource grants, scripted answers).
      await runtime.tick(100, 1);
    }
  };
  await run();

  const rootId = (root as Instance | null)?.id ?? [...store.instances.keys()][0] ?? null;
  const instance = rootId ? await store.getInstance(rootId) : null;
  return {
    instance,
    steps,
    timeline: store.events.map((e) => ({ ...e, iso: new Date(e.at).toISOString() })),
    toolCalls,
    turns,
    notifications: store.notifications.map((n) => ({ at: new Date(n.at).toISOString(), title: n.title, level: n.level })),
    endedAt: new Date(now).toISOString(),
    ...(notStarted ? { notStarted } : {}),
  };
}
