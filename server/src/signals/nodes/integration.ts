import type { NodeContext, NodeTypeSpec, PortDef } from "./types.js";
import { localPeriod, type LocalPeriod } from "../calendar.js";
import { resolveTimezone } from "../timezones.js";
import { runOperation } from "./operation.js";
import { parseQuestions } from "../classify.js";

/** Parse an MCP text result as JSON when it is JSON. */
export function parseToolResult(result: unknown): unknown {
  if (typeof result !== "string") return result;
  const trimmed = result.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return result;
  try {
    return JSON.parse(trimmed);
  } catch {
    return result;
  }
}

/**
 * tool: call any MCP tool of a library server (Settings > MCP). Side effects
 * run once per node visit (outbox), so a retried node never writes twice; dry
 * runs skip them (ctx.effect) and continue with dryRunResult.
 */
const toolNode: NodeTypeSpec = {
  type: "tool",
  lazy: ["pick"],
  handlerSafe: true,
  simulate: { kind: "tool" },
  ui: { icon: "plug", summary: "{{server}} / {{tool}}" },
  category: "integration",
  label: "MCP tool",
  description: "Call a tool on an MCP server of the library (GitHub, Linear, a database...). Mark tools that write as side effects: they run once per visit and are skipped in dry runs. A tool that answers with isError goes to the error port.",
  ports: [
    { id: "out", label: "ok" },
    { id: "error", label: "error" },
  ],
  fields: [
    { key: "server", label: "MCP server", kind: "text", required: true, placeholder: "github" },
    { key: "tool", label: "Tool", kind: "text", required: true, placeholder: "search_issues" },
    { key: "args", label: "Arguments", kind: "json", required: true, editor: "toolArgs" },
    { key: "sideEffect", label: "Writes data (side effect)", kind: "boolean" },
    { key: "dryRunResult", label: "Result in dry runs", kind: "json" },
    { key: "pick", label: "Output", kind: "expression", help: "Expression over `result` to keep, e.g. result.rows[0]" },
    {
      key: "async",
      label: "Wait for the job to finish",
      kind: "json",
      section: "Advanced",
      help: '{ "idPath": "jobId", "timeoutMinutes": 60 }: the tool starts a job and returns its id; the step waits for operation.completed with that key (POST /signals/operations/:id/complete or the provider reports it).',
    },
  ],
  async execute(ctx) {
    const asyncSpec = toolAsyncSpec(ctx.config.async);
    if (asyncSpec) return runAsyncTool(ctx, asyncSpec);
    const server = String(ctx.config.server);
    const tool = String(ctx.config.tool);
    const args = (ctx.config.args ?? {}) as Record<string, unknown>;
    const call = async () => parseToolResult(await ctx.services.callTool(server, tool, args));
    const result = isWriteTool(ctx) ? await ctx.effect(call, { label: `${server}.${tool}`, dry: () => ctx.config.dryRunResult ?? { dryRun: true } }) : await call();
    const output = ctx.rawConfig.pick ? ctx.evaluate(ctx.rawConfig.pick, { result }) : result;
    return { kind: "next", port: "out", output };
  },
};

/** A tool that starts a long job: where its id is in the result, and how long to wait. */
export type ToolAsyncSpec = { idPath: string; timeoutMinutes: number };

/** A tool step's `async` setting read as a spec; null when the step does not wait for a job. Also how the simulator knows a call starts one. */
export function toolAsyncSpec(raw: unknown): ToolAsyncSpec | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const spec = raw as Record<string, unknown>;
  return { idPath: typeof spec.idPath === "string" && spec.idPath ? spec.idPath : "operationId", timeoutMinutes: Number(spec.timeoutMinutes ?? 60) };
}

function pathValue(obj: unknown, path: string): unknown {
  let cur = obj;
  for (const p of path.split(".")) cur = cur && typeof cur === "object" ? (cur as Record<string, unknown>)[p] : undefined;
  return cur;
}

/**
 * An MCP tool that starts a job (a dialer campaign, an e-signature, a payment)
 * and finishes later: the step calls it once, reads the job id, and waits for
 * operation.completed keyed by that id. Its ports are the tool's: ok (the
 * job completed, or the completion named another port), error (failed), and
 * timeout. Ports a completion names that the step does not have go to ok.
 */
function runAsyncTool(ctx: Parameters<NodeTypeSpec["execute"]>[0], spec: ToolAsyncSpec) {
  const server = String(ctx.config.server);
  const tool = String(ctx.config.tool);
  return runOperation(ctx, {
    event: "operation.completed",
    timeoutMinutes: spec.timeoutMinutes,
    start: async (c) => parseToolResult(await c.services.callTool(server, tool, (c.config.args ?? {}) as Record<string, unknown>)),
    idOf: (result) => {
      const id = pathValue(result, spec.idPath);
      if (id === undefined || id === null || id === "") throw new Error(`${server}.${tool} returned no job id at "${spec.idPath}"`);
      return String(id);
    },
    complete: (c, payload) => {
      const done = (payload ?? {}) as { status?: string; port?: string; output?: unknown; error?: string };
      const result = done.output ?? null;
      const output = c.rawConfig.pick ? c.evaluate(c.rawConfig.pick, { result }) : result;
      if (done.status === "failed" || done.status === "cancelled") return { port: "error", output: { error: done.error ?? done.status, result } };
      return { port: done.port === "error" ? "error" : "out", output };
    },
    timedOut: (_c, id) => ({ port: "error", output: { error: "The job did not finish before the timeout", operationId: id } }),
    dryRun: isWriteTool(ctx) ? () => ({ port: "out", output: ctx.config.dryRunResult ?? { dryRun: true } }) : undefined,
  });
}

/** A tool step that writes: marked as a side effect. */
function isWriteTool(ctx: NodeContext): boolean {
  return ctx.config.sideEffect === true;
}


const httpNode: NodeTypeSpec = {
  type: "http",
  simulate: { kind: "http" },
  ui: { icon: "globe", summary: "{{method}} {{url}}" },
  category: "integration",
  label: "HTTP request",
  description: "Call an HTTP endpoint. Non-2xx responses go to the error port.",
  ports: [
    { id: "out", label: "2xx" },
    { id: "error", label: "error" },
  ],
  fields: [
    {
      key: "method",
      label: "Method",
      kind: "select",
      options: ["GET", "POST", "PUT", "PATCH", "DELETE"].map((m) => ({ value: m, label: m })),
    },
    { key: "url", label: "URL", kind: "text", required: true },
    { key: "headers", label: "Headers", kind: "json" },
    { key: "body", label: "Body", kind: "json" },
    { key: "sideEffect", label: "Writes data (side effect)", kind: "boolean" },
  ],
  async execute(ctx) {
    const req = {
      method: String(ctx.config.method ?? "GET"),
      url: String(ctx.config.url),
      headers: (ctx.config.headers ?? {}) as Record<string, string>,
      body: ctx.config.body,
    };
    const run = () => ctx.services.http(req);
    const res = ctx.config.sideEffect === true ? await ctx.effect(run, { label: `${req.method} ${req.url}`, dry: () => ({ status: 200, body: { dryRun: true } }) }) : await run();
    return { kind: "next", port: res.status >= 200 && res.status < 300 ? "out" : "error", output: res };
  },
};

/**
 * ai.classify: score a state against typed questions (noul / choice / score)
 * with a classification model. Each answer lands under its question id, so
 * later nodes branch on e.g. nodes.triage.is_urgent.flag. Questions are
 * validated before the call; a bad definition fails the node, not the model.
 */
const aiClassifyNode: NodeTypeSpec = {
  type: "ai.classify",
  simulate: { kind: "classify" },
  ui: { icon: "scan-search" },
  category: "ai",
  label: "Classify",
  description: "Score text or data against typed questions with a classification model: yes/no likelihood (noul), one of several options (choice), or a level (score). Answers are available by question id.",
  ports: [{ id: "out" }],
  fields: [
    { key: "profileId", label: "Profile", kind: "text", source: "profiles", help: "With Model: the decision profile. Both empty: the decision lane's default (Settings > Models)." },
    { key: "model", label: "Model", kind: "text", help: "A decision model of that profile" },
    { key: "state", label: "State", kind: "json", required: true, help: "Text or an object with the facts to judge" },
    { key: "questions", label: "Questions", kind: "json", required: true },
  ],
  async execute(ctx) {
    const questions = parseQuestions(ctx.config.questions);
    const res = await ctx.services.once(ctx.effectKey(), () =>
      ctx.services.classify({
        profileId: (ctx.config.profileId as string | null | undefined) || null,
        model: (ctx.config.model as string | null | undefined) || null,
        state: ctx.config.state,
        questions,
      }),
    );
    return { kind: "next", output: { ...res.answers, model: res.model, usage: res.usage } };
  },
};










type InboundCallEvent = { sessionId?: string; channelId?: string; clientId?: string; callerId?: string };




type Candidate = Record<string, unknown> & { id?: unknown };

/** How one pick is made: the step's own rule, or a tier's laid over it. */
type PickRule = { strategy: string; by?: unknown; counterKey?: unknown; increment: boolean };

/** One tier of a select step: who may be picked (when, filter) and how (the step's rule unless the tier sets its own). */
export type SelectTier = { id: string; label?: string; when?: unknown; filter?: unknown; strategy?: string; by?: unknown; counterKey?: unknown; increment?: unknown; output?: unknown };

/** The tiers as stored (or the list an expression gives); their fields stay unresolved, they read `item`. */
function selectTiers(ctx: NodeContext): SelectTier[] {
  const raw = ctx.rawConfig.tiers;
  const value = typeof raw === "string" ? ctx.evaluate(raw) : raw;
  return Array.isArray(value) ? (value as SelectTier[]).filter((t) => t && typeof t === "object") : [];
}

const SELECT_STRATEGIES = [
  { value: "first", label: "First", description: "Default. The first in list order (the list is your ranking)." },
  { value: "random", label: "Random", description: "Any candidate, evenly." },
  { value: "leastUsed", label: "Least used (counter), random tie-break", description: "Round-robin fairness; needs a counter key." },
  { value: "min", label: "Lowest by field", description: "Smallest value of Field, e.g. earliest shift." },
  { value: "max", label: "Highest by field", description: "Largest value of Field, e.g. best score." },
];

/** Choose one of `pool` (never empty) by the rule, counting the pick when the rule says so. */
async function pickOne(ctx: NodeContext, pool: Candidate[], rule: PickRule): Promise<Candidate> {
  const counterKeyOf = (item: Candidate) => String(ctx.evaluate(rule.counterKey ?? "", { item }));
  let chosen: Candidate;
  let counts: Record<string, number> = {};
  switch (rule.strategy) {
    case "random":
      chosen = pool[Math.floor(ctx.random() * pool.length)];
      break;
    case "leastUsed": {
      if (!rule.counterKey) throw new Error("leastUsed needs a counter key");
      const keys = pool.map(counterKeyOf);
      counts = await ctx.services.counters.get(keys);
      const min = Math.min(...keys.map((k) => counts[k] ?? 0));
      const tied = pool.filter((_, i) => (counts[keys[i]] ?? 0) === min);
      chosen = tied[Math.floor(ctx.random() * tied.length)];
      break;
    }
    case "min":
    case "max": {
      const scored = pool.map((item) => ({ item, v: Number(ctx.evaluate(rule.by, { item })) }));
      scored.sort((a, b) => (rule.strategy === "min" ? a.v - b.v : b.v - a.v));
      const best = scored[0].v;
      const tied = scored.filter((s) => s.v === best).map((s) => s.item);
      chosen = tied[Math.floor(ctx.random() * tied.length)];
      break;
    }
    default:
      chosen = pool[0];
  }
  if (!rule.increment || !rule.counterKey) return chosen;
  // leastUsed: count the pick only while it is still the least used, so two
  // runs choosing at once do not both pick the same person.
  const pick = async (candidate: Candidate): Promise<boolean> => {
    const key = counterKeyOf(candidate);
    if (rule.strategy !== "leastUsed") {
      await ctx.services.counters.increment(key, 1);
      return true;
    }
    const ceiling = Math.min(...pool.map((c) => counts[counterKeyOf(c)] ?? 0)) + 1;
    return (await ctx.services.countersAtomic.incrementIfBelow(key, 1, ceiling)) !== null;
  };
  return ctx.services.once(ctx.effectKey("counter"), async () => {
    if (await pick(chosen)) return chosen;
    // Someone else took the slot: re-read the counts and pick again among the least used.
    for (let attempt = 0; attempt < 5; attempt++) {
      counts = await ctx.services.counters.get(pool.map(counterKeyOf));
      const min = Math.min(...pool.map((c) => counts[counterKeyOf(c)] ?? 0));
      const tied = pool.filter((c) => (counts[counterKeyOf(c)] ?? 0) === min);
      const candidate = tied[Math.floor(ctx.random() * tied.length)];
      if (await pick(candidate)) return candidate;
    }
    throw new Error("Select: could not take a least-used item (too many concurrent picks)");
  });
}

/**
 * select: pick from a list by filter and strategy. Balanced strategies use
 * engine counters (e.g. handoffs per user per day), so "random among the SDRs
 * with the fewest handoffs today" is configuration. With tiers the step holds
 * an order of preference (the person asked for, then the pool, then anyone):
 * each tier narrows the list its own way, the first one with a candidate
 * picks, and only that tier's counter moves.
 */
const selectNode: NodeTypeSpec = {
  type: "select",
  lazy: ["filter", "by", "counterKey", "tiers"],
  optionalPorts: ["none"],
  ui: { icon: "user-check", summary: "{{strategy}} {{tiers.id}}" },
  category: "people",
  label: "Select",
  description:
    "Pick one item (a user, a closer, a slot) from a list: keep those passing a filter, then choose first / random / least-used (by a counter, ties at random) / lowest or highest of a field. Optionally increments the chosen item's counter. Tiers try several rules in order of preference: the first tier with a candidate picks, and the output says which.",
  outputs: {
    fields: [
      { name: "item", description: "The chosen item (null on none)" },
      { name: "candidates", description: "How many items the pick was made among (with tiers: the winning tier's)" },
      { name: "tier", description: "With tiers: id of the tier that picked (null on none)" },
      { name: "<output keys>", description: "With tiers: the winning tier's output values" },
    ],
  },
  guide: {
    why: "Picks one person or slot from a list by rules (available, fewest assignments today), so assignment is fair and explainable. Tiers put an order of preference in one step (the person asked for, then the pool) instead of a chain of selects that each count their own pick.",
    useCases: ["Assign the closer with the fewest handoffs today", "Pick the earliest free slot", "Prefer the person the lead asked for, else the least used of the pool", "Pick someone else after a refusal (exclude)"],
    example: {
      scenario: "Hand the lead to the SDR it asked for when that person is available, else to the available SDR with the fewest handoffs today, never to one who already declined; none goes to a Notify.",
      config: {
        items: "=nodes.availability.rows",
        exclude: "=state.declinedBy",
        filter: "=item.available == true",
        counterKey: "handoffs:{{localDate(now(), settings.defaultTz)}}:{{item.id}}",
        increment: true,
        tiers: [
          { id: "requested", label: "The person the lead asked for", when: "=state.requestedId != null", filter: "=str(item.id) == str(state.requestedId)", output: { reason: "requested" } },
          { id: "pool", label: "Fewest handoffs today", strategy: "leastUsed", output: { reason: "balanced" } },
        ],
      },
    },
  },
  ports: [
    { id: "out", label: "selected" },
    { id: "none", label: "none" },
  ],
  fields: [
    { key: "items", label: "Items", kind: "expression", required: true, help: "The list to pick from; each entry is `item` in the fields below." },
    { key: "exclude", label: "Exclude", kind: "expression", help: "Ids (item.id) never picked, in any tier: a list, or an expression giving one (people already tried)." },
    { key: "filter", label: "Filter", kind: "expression", help: "Expression over `item`. With tiers it applies before every tier's own filter." },
    { key: "strategy", label: "Strategy", kind: "select", options: SELECT_STRATEGIES, help: "How to choose among the items left. With tiers: the strategy of a tier that sets none." },
    { key: "counterKey", label: "Counter key", kind: "text", help: "Template with {{item.id}}, e.g. handoffs:{{localDate(now(), settings.tz)}}:{{item.id}}" },
    { key: "by", label: "Field (min/max)", kind: "expression", help: "Expression over `item`" },
    { key: "increment", label: "Increment counter of the chosen item", kind: "boolean", help: "Adds one to the chosen item's counter. With tiers only the winning tier's counter moves." },
    {
      key: "tiers",
      label: "Tiers",
      kind: "json",
      help: '[{ "id": "requested", "when": "=state.requestedId != null", "filter": "=item.id == state.requestedId" }, { "id": "pool", "strategy": "leastUsed" }]',
      hint: "Tried top to bottom: a tier whose when is false or whose filter leaves nobody is skipped; the first one left picks. Strategy, field, counter key and increment come from the step unless the tier sets its own.",
      why: "An order of preference in one step: who to try first, and who else when that leaves nobody.",
      schema: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { title: "Id", type: "string", description: "Short name, returned as tier when this tier picks" },
            label: { title: "Label", type: "string", description: "What this tier means, in business words" },
            when: { title: "When", type: "string", description: "Expression; false skips the tier (no item in scope)" },
            filter: { title: "Filter", type: "string", description: "Expression over item: who this tier may pick" },
            strategy: { title: "Strategy", type: "string", enum: SELECT_STRATEGIES.map((s) => s.value), description: "How this tier chooses; default the step's" },
            by: { title: "Field (min/max)", type: "string", description: "Expression over item for min / max; default the step's" },
            counterKey: { title: "Counter key", type: "string", description: "Template with {{item.id}}; default the step's" },
            increment: { title: "Increment", type: "boolean", description: "Count this tier's pick; default the step's" },
            output: { title: "Output", type: "object", additionalProperties: true, description: "Values added to the step's output when this tier picks (expressions see item)" },
          },
          required: ["id"],
        },
      },
    },
  ],
  validate(node) {
    const out: Array<{ level: "error" | "warning"; message: string }> = [];
    const tiers = node.config?.tiers;
    if (!Array.isArray(tiers)) return out;
    const ids = new Set<string>();
    (tiers as SelectTier[]).forEach((t, n) => {
      const id = t && typeof t === "object" ? t.id : undefined;
      if (typeof id !== "string" || !id) out.push({ level: "error", message: `Tier ${n + 1} needs an id` });
      else if (ids.has(id)) out.push({ level: "error", message: `Tier "${id}" is listed twice` });
      else ids.add(id);
    });
    return out;
  },
  async execute(ctx) {
    const items = ctx.config.items;
    const list: Candidate[] = Array.isArray(items) ? (items as Candidate[]) : [];
    const exclude = ctx.config.exclude;
    const excluded = new Set((Array.isArray(exclude) ? exclude : exclude === undefined ? [] : [exclude]).filter((id) => id !== null && id !== undefined && id !== "").map(String));
    const passing = (filter: unknown, from: Candidate[]) => (filter ? from.filter((item) => Boolean(ctx.evaluate(filter, { item }))) : from);
    const filtered = passing(ctx.rawConfig.filter, excluded.size > 0 ? list.filter((item) => !excluded.has(String(item?.id))) : list);
    const own: PickRule = { strategy: String(ctx.rawConfig.strategy ?? "first"), by: ctx.rawConfig.by, counterKey: ctx.rawConfig.counterKey, increment: ctx.config.increment === true };

    const tiers = selectTiers(ctx);
    if (tiers.length === 0) {
      if (filtered.length === 0) return { kind: "next", port: "none", output: { item: null, candidates: 0 } };
      return { kind: "next", port: "out", output: { item: await pickOne(ctx, filtered, own), candidates: filtered.length } };
    }
    for (const tier of tiers) {
      if (tier.when !== undefined && tier.when !== null && tier.when !== "" && !ctx.evaluate(tier.when)) continue;
      const pool = passing(tier.filter, filtered);
      if (pool.length === 0) continue;
      const item = await pickOne(ctx, pool, {
        strategy: String(tier.strategy || own.strategy),
        by: tier.by ?? own.by,
        counterKey: tier.counterKey ?? own.counterKey,
        increment: tier.increment === undefined || tier.increment === null ? own.increment : ctx.evaluate(tier.increment) === true,
      });
      const extra = tier.output === undefined ? null : ctx.evaluate(tier.output, { item });
      const values = extra && typeof extra === "object" && !Array.isArray(extra) ? (extra as Record<string, unknown>) : {};
      return { kind: "next", port: "out", output: { ...values, item, candidates: pool.length, tier: tier.id } };
    }
    return { kind: "next", port: "none", output: { item: null, candidates: 0, tier: null } };
  },
};

const notifyNode: NodeTypeSpec = {
  type: "notify",
  handlerSafe: true,
  ui: { icon: "bell", summary: "{{title}}" },
  category: "people",
  label: "Notify",
  description: "Post a notification to the signal inbox (shown in the builder and dashboard).",
  ports: [{ id: "out" }],
  fields: [
    {
      key: "level",
      label: "Level",
      kind: "select",
      options: [
        { value: "info", label: "info" },
        { value: "warn", label: "warn" },
        { value: "error", label: "error" },
      ],
    },
    { key: "title", label: "Title", kind: "text", required: true },
    { key: "body", label: "Body", kind: "textarea" },
    { key: "data", label: "Data", kind: "json" },
    { key: "push", label: "Push to devices", kind: "boolean", help: "Also at info level (warn and error always push)" },
    { key: "fullScreen", label: "Fill the screen", kind: "boolean", help: "On a locked Android phone, over the lock screen. Always pushed" },
  ],
  async execute(ctx) {
    await ctx.services.once(ctx.effectKey(), async () => {
      await ctx.services.notify({
        signalId: ctx.signal.id,
        instanceId: ctx.instance.id,
        level: (ctx.config.level as "info" | "warn" | "error" | undefined) ?? "info",
        title: String(ctx.config.title ?? ""),
        body: ctx.config.body ? String(ctx.config.body) : "",
        data: ctx.config.data ?? null,
        ...(ctx.config.push === true ? { push: true } : {}),
        ...(ctx.config.fullScreen === true ? { fullScreen: true } : {}),
      });
      return true;
    });
    return { kind: "next", output: ctx.instance.context.last };
  },
};

const COUNTER_PERIODS: LocalPeriod[] = ["hour", "day", "month"];
const COUNTER_LIMIT_PORTS: PortDef[] = [
  { id: "out", label: "added" },
  { id: "limit", label: "limit reached" },
];

/** A limit as stored: empty and 0 are none; an expression counts, its value is known when the step runs. */
function hasCounterLimit(config: Record<string, unknown>): boolean {
  const v = config.limit;
  return !(v === undefined || v === null || v === "" || v === 0 || v === "0");
}

/**
 * counter: shared counters across instances (daily call caps, failure streaks
 * on a line). A period keeps one counter per local hour, day or month under
 * "<key>:<period>", so it starts over by itself; a limit makes "add unless the
 * cap is reached" one atomic step with its own port.
 */
const counterNode: NodeTypeSpec = {
  type: "counter",
  // The builder's port rule reads a list; limit is never one, so it falls back: out alone when the limit is empty or 0, else out and limit.
  ui: { icon: "hash", summary: "{{key}}{{keys}} {{period}}", ports: { from: "limit", fallbackBy: { key: "limit", values: { "": [{ id: "out" }], "0": [{ id: "out" }] } }, fallback: COUNTER_LIMIT_PORTS } },
  category: "data",
  label: "Counter",
  description:
    "Read, add to or reset a named counter shared by every run (e.g. calls today on a line). A period (hour, day, month) starts it over by itself; a limit adds only while below it and leaves by the limit port once it is reached; Keys reads several at once. Outputs { key, value }, plus { limit, remaining } with a limit and { resetAt } with a period.",
  outputs: {
    fields: [
      { name: "key", description: "The counter as stored (with a period: <key>:<local period>)" },
      { name: "value", description: "The counter's value after the operation" },
      { name: "limit", description: "Add with a limit: the limit" },
      { name: "remaining", description: "Add with a limit: how much is left below it" },
      { name: "resetAt", description: "With a period: when the next one starts, ISO" },
      { name: "values", description: "Read with Keys: each key's value, by the key as written" },
      { name: "total", description: "Read with Keys: the sum of the values" },
    ],
  },
  guide: {
    why: "State belongs to one run; a counter is shared by all runs, so limits and streaks across leads (a daily call cap, failures on one line) have somewhere to live. A period and a limit make a cap one step: no date in the key, and no read-compare-add that two runs can pass together.",
    useCases: ["Daily outbound cap per line: add with a limit, wait until resetAt on the limit port", "Consecutive failed calls on a line", "Bookings per closer per day", "Read the day's result counters for a summary (Keys)"],
    example: {
      scenario: "Before each outbound call, count it against the line's daily cap. Below the cap the run goes on to the call; at the cap the limit port holds the lead until resetAt.",
      config: { key: "calls:{{settings.telephony.line}}", op: "inc", period: "day", tz: "=settings.defaultTz", limit: "=settings.dailyCallCap" },
    },
  },
  ports: (config) => (hasCounterLimit(config) ? COUNTER_LIMIT_PORTS : [{ id: "out" }]),
  fields: [
    { key: "key", label: "Counter key", kind: "text", help: "The counter's name, shared by every run. With a period it is stored per period: calls:line-1 becomes calls:line-1:2026-12-01." },
    {
      key: "op",
      label: "Operation",
      kind: "select",
      options: [
        { value: "get", label: "Read", description: "Only read the current value (several with Keys)." },
        { value: "inc", label: "Add", description: "Add (default 1) and return the new value; with a limit, only while below it." },
        { value: "reset", label: "Reset to 0", description: "Set the counter back to 0." },
      ],
    },
    { key: "by", label: "Add (default 1)", kind: "expression", help: "How much Add adds; negative subtracts." },
    {
      key: "period",
      label: "Starts over every",
      kind: "select",
      options: [
        { value: "hour", label: "Hour", description: "One counter per local hour (stored as <key>:2026-12-01T14)." },
        { value: "day", label: "Day", description: "One counter per local day (stored as <key>:2026-12-01)." },
        { value: "month", label: "Month", description: "One counter per local month (stored as <key>:2026-12)." },
      ],
      help: "Keeps the counter per local hour, day or month, so it starts over by itself; the output says when (resetAt). Empty: it only starts over with Reset.",
    },
    { key: "tz", label: "Timezone", kind: "expression", placeholder: "settings.defaultTz", help: "Whose hour, day or month the period is. Default SIGNAL_DEFAULT_TZ (the server zone)." },
    { key: "limit", label: "Limit", kind: "number", expression: true, help: "With Add: add only while the result stays within the limit. At the limit nothing is added and the step leaves by the limit port. Empty or 0: no limit." },
    { key: "keys", label: "Keys (read several)", kind: "list", expression: true, help: "With Read: several counters at once instead of Counter key. Output { values: { <key>: n }, total }; the period applies to each." },
  ],
  validate(node) {
    const c = node.config ?? {};
    const empty = (v: unknown) => v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);
    if (!empty(c.key)) return [];
    const reads = String(c.op ?? "get") === "get";
    if (reads && !empty(c.keys)) return [];
    return [{ level: "error", message: reads ? '"Counter key" (or "Keys" to read several) is required' : '"Counter key" is required' }];
  },
  async execute(ctx) {
    const c = ctx.config;
    const op = String(c.op ?? "get");
    const period = c.period === undefined || c.period === null || c.period === "" ? null : (String(c.period) as LocalPeriod);
    if (period !== null && !COUNTER_PERIODS.includes(period)) throw new Error(`Unknown counter period "${period}" (hour, day or month)`);
    const local = period ? localPeriod(ctx.services.now(), typeof c.tz === "string" && c.tz ? c.tz : resolveTimezone(null), period) : null;
    const stored = (key: string) => (local ? `${key}:${local.key}` : key);
    const reset = local ? { resetAt: new Date(local.resetAt).toISOString() } : {};

    if (op === "get" && c.keys !== undefined && c.keys !== null && c.keys !== "") {
      const keys = Array.isArray(c.keys) ? c.keys.map(String) : String(c.keys).split(",").map((k) => k.trim()).filter(Boolean);
      const got = await ctx.services.counters.get(keys.map(stored));
      const values = Object.fromEntries(keys.map((k) => [k, got[stored(k)] ?? 0]));
      return { kind: "next", port: "out", output: { values, total: Object.values(values).reduce((sum, n) => sum + n, 0), ...reset } };
    }

    if (c.key === undefined || c.key === null || c.key === "") throw new Error("Counter needs a key");
    const key = stored(String(c.key));
    if (op === "get") return { kind: "next", port: "out", output: { key, value: (await ctx.services.counters.get([key]))[key] ?? 0, ...reset } };

    const limit = op === "inc" && c.limit !== undefined && c.limit !== null && c.limit !== "" ? Number(c.limit) : 0;
    if (Number.isNaN(limit)) throw new Error(`Counter limit must be a number, got ${JSON.stringify(c.limit)}`);
    if (limit > 0) {
      const by = Number(c.by ?? 1);
      // Add only while the result stays within the limit, in one store operation: two runs at the cap cannot both pass.
      const added = await ctx.services.once(ctx.effectKey("limit"), async () => ({ value: by > limit ? null : await ctx.services.countersAtomic.incrementIfBelow(key, by, limit) }));
      const value = added.value ?? (await ctx.services.counters.get([key]))[key] ?? 0;
      return { kind: "next", port: added.value === null ? "limit" : "out", output: { key, value, limit, remaining: Math.max(0, limit - value), ...reset } };
    }
    const value = await ctx.services.once(ctx.effectKey(), async () => {
      if (op === "inc") return ctx.services.counters.increment(key, Number(c.by ?? 1));
      return ctx.services.countersAtomic.set(key, 0);
    });
    return { kind: "next", port: "out", output: { key, value, ...reset } };
  },
};

const RECORD_CUT = { title: 500, content: 50_000 } as const;
const cut = (text: string, max: number) => (text.length > max ? text.slice(0, max - 1) + "\u2026" : text);

/** knowledge.add: write an entry to the signal's project knowledge base, which its threads read through the knowledge MCP server. */
const knowledgeAddNode: NodeTypeSpec = {
  type: "knowledge.add",
  category: "data",
  label: "Add knowledge",
  description: "Save an entry to the project's knowledge base, where its threads can read it. An empty content fails the step.",
  ports: [{ id: "out" }, { id: "error", label: "error", kind: "error" }],
  effects: "write",
  handlerSafe: true,
  ui: { icon: "book-open", summary: "{{title}}" },
  outputs: { fields: [{ name: "id", description: "The knowledge entry" }] },
  fields: [
    { key: "title", label: "Title", kind: "text", required: true },
    { key: "content", label: "Content", kind: "expression", required: true, help: "Text, or a value saved as JSON" },
    { key: "tags", label: "Tags", kind: "json", help: 'A list of strings, e.g. ["signal"]' },
  ],
  async execute(ctx) {
    const raw = ctx.config.content;
    const content = typeof raw === "string" ? raw : raw == null ? "" : JSON.stringify(raw, null, 2);
    if (!content.trim()) throw new Error("Add knowledge: nothing to record (the content is empty)");
    const tags = Array.isArray(ctx.config.tags) ? ctx.config.tags.map(String) : [];
    const title = cut(String(ctx.config.title ?? "") || ctx.signal.name, RECORD_CUT.title);
    const entry = await ctx.effect(() => ctx.services.capability("records").addKnowledge({ title, content: cut(content, RECORD_CUT.content), tags }), {
      label: "knowledge.add",
      dry: () => ({ id: "dry-run" }),
    });
    return { kind: "next", port: "out", output: entry };
  },
};

/** task.create: put a card on the task board. */
const taskCreateNode: NodeTypeSpec = {
  type: "task.create",
  category: "data",
  label: "Create task",
  description: "Put a card on the task board: on a board's first column, a named column, or the default board.",
  ports: [{ id: "out" }, { id: "error", label: "error", kind: "error" }],
  effects: "write",
  handlerSafe: true,
  ui: { icon: "square-check", summary: "{{title}}" },
  outputs: { fields: [{ name: "id", description: "The task" }] },
  fields: [
    { key: "title", label: "Title", kind: "text", required: true },
    { key: "description", label: "Description", kind: "textarea" },
    { key: "boardId", label: "Board", kind: "text", help: "Empty: the default board" },
    { key: "statusId", label: "Column", kind: "text", help: "Empty: the board's first column" },
    { key: "labels", label: "Labels", kind: "json", help: 'A list of strings, e.g. ["signal"]' },
  ],
  async execute(ctx) {
    const title = cut(String(ctx.config.title ?? "") || ctx.signal.name, RECORD_CUT.title);
    const description = ctx.config.description ? cut(String(ctx.config.description), RECORD_CUT.content * 4) : null;
    const labels = Array.isArray(ctx.config.labels) ? ctx.config.labels.map(String) : [];
    const task = await ctx.effect(
      () =>
        ctx.services.capability("records").createTask({
          title,
          description,
          ...(ctx.config.boardId ? { boardId: String(ctx.config.boardId) } : {}),
          ...(ctx.config.statusId ? { statusId: String(ctx.config.statusId) } : {}),
          labels,
        }),
      { label: "task.create", dry: () => ({ id: "dry-run" }) },
    );
    return { kind: "next", port: "out", output: task };
  },
};

/** report.write: upsert the one durable inbox row for a report key. */
const reportWriteNode: NodeTypeSpec = {
  type: "report.write",
  category: "data",
  label: "Write report",
  description:
    "Create or rewrite a report: one inbox row per key, drawn at /reports/<key> from the document it carries (schema, view, rows). A scheduled signal updates one dashboard instead of posting a stack of snapshots.",
  ports: [{ id: "out" }, { id: "error", label: "error", kind: "error" }],
  effects: "write",
  handlerSafe: true,
  lazy: ["view", "schema"],
  ui: { icon: "chart-column", summary: "{{key}}" },
  outputs: { fields: [{ name: "id", description: "The report row" }, { name: "key", description: "The report key" }] },
  guide: {
    why: "Gives a signal a dashboard to keep current across runs, instead of a stream of notifications a person has to piece together.",
    useCases: ["Keep an open-issues board current", "Track a daily workload as a trend", "Show the latest uptime or sweep results"],
    example: {
      scenario: "Rewrite the github-issues dashboard after fetching its rows.",
      config: {
        key: "github-issues",
        title: "Open issues",
        body: "Updated from GitHub.",
        rows: "=last.rows",
        view: "root = Stack([t])\nt = Table([\"#\", \"Title\"], @Each(rows, \"r\", [r.number, r.title]), true)",
      },
    },
  },
  fields: [
    { key: "key", label: "Report key", kind: "text", required: true, help: "The handle in /reports/<key>: one row per key, rewritten in place", example: "github-issues" },
    { key: "title", label: "Title", kind: "text", required: true, help: "What the report is called in the inbox and on its page", example: "Open issues" },
    { key: "body", label: "Body", kind: "textarea", help: "One line under the title, e.g. a summary" },
    { key: "view", label: "View (openui-lang)", kind: "textarea", help: "An openui-lang program drawn on the report page; rows is in scope", example: 'root = Stack([t])\nt = Table(["#", "Title"], @Each(rows, "r", [r.number, r.title]), true)' },
    { key: "rows", label: "Rows", kind: "json", help: "The data the view draws; a list, or an expression giving one", example: [{ number: "12", title: "Fix typo" }] },
    { key: "schema", label: "Schema", kind: "json", help: "JSON Schema of one row, documented with the report" },
    { key: "data", label: "Data", kind: "json", help: "Anything else kept with the document, carried as written" },
  ],
  async execute(ctx) {
    const key = String(ctx.config.key ?? "").trim();
    if (!key) throw new Error("Write report: key is required");
    const title = cut(String(ctx.config.title ?? "") || key, RECORD_CUT.title);
    const body = ctx.config.body ? cut(String(ctx.config.body), RECORD_CUT.content) : null;
    const rows = Array.isArray(ctx.config.rows) ? ctx.config.rows : undefined;
    const extra = ctx.config.data && typeof ctx.config.data === "object" && !Array.isArray(ctx.config.data) ? (ctx.config.data as Record<string, unknown>) : {};
    const document = {
      ...extra,
      ...(ctx.config.schema !== undefined && ctx.config.schema !== null && typeof ctx.config.schema === "object" ? { schema: ctx.config.schema } : {}),
      ...(ctx.config.view ? { view: String(ctx.config.view) } : {}),
      ...(rows !== undefined ? { rows } : {}),
      ...(typeof extra.version === "number" ? {} : { version: 1 }),
    };
    const report = await ctx.effect(() => ctx.services.capability("records").writeReport({ key, title, body, data: document }), {
      label: "report.write",
      dry: () => ({ id: "dry-run", key }),
    });
    return { kind: "next", port: "out", output: report };
  },
};

export const integrationNodes: NodeTypeSpec[] = [toolNode, httpNode, aiClassifyNode, selectNode, notifyNode, counterNode, knowledgeAddNode, taskCreateNode, reportWriteNode];
