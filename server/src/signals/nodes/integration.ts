import type { NodeContext, NodeTypeSpec } from "./types.js";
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

/**
 * select: pick from a list by filter and strategy. Balanced strategies use
 * engine counters (e.g. handoffs per user per day), so "random among the SDRs
 * with the fewest handoffs today" is configuration.
 */
const selectNode: NodeTypeSpec = {
  type: "select",
  lazy: ["filter", "by", "counterKey"],
  optionalPorts: ["none"],
  ui: { icon: "user-check", summary: "{{strategy}}" },
  category: "people",
  label: "Select",
  description:
    "Pick one item (a user, a closer, a slot) from a list: keep those passing a filter, then choose first / random / least-used (by a counter, ties at random) / lowest or highest of a field. Optionally increments the chosen item's counter.",
  ports: [
    { id: "out", label: "selected" },
    { id: "none", label: "none" },
  ],
  fields: [
    { key: "items", label: "Items", kind: "expression", required: true },
    { key: "filter", label: "Filter", kind: "expression", help: "Expression over `item`" },
    {
      key: "strategy",
      label: "Strategy",
      kind: "select",
      options: [
        { value: "first", label: "First" },
        { value: "random", label: "Random" },
        { value: "leastUsed", label: "Least used (counter), random tie-break" },
        { value: "min", label: "Lowest by field" },
        { value: "max", label: "Highest by field" },
      ],
    },
    { key: "counterKey", label: "Counter key", kind: "text", help: "Template with {{item.id}}, e.g. handoffs:{{localDate(now(), settings.tz)}}:{{item.id}}" },
    { key: "by", label: "Field (min/max)", kind: "expression", help: "Expression over `item`" },
    { key: "increment", label: "Increment counter of the chosen item", kind: "boolean" },
  ],
  async execute(ctx) {
    const items = ctx.config.items;
    const list: Candidate[] = Array.isArray(items) ? (items as Candidate[]) : [];
    const filtered = ctx.rawConfig.filter ? list.filter((item) => Boolean(ctx.evaluate(ctx.rawConfig.filter, { item }))) : list;
    if (filtered.length === 0) return { kind: "next", port: "none", output: { item: null, candidates: 0 } };

    const strategy = String(ctx.rawConfig.strategy ?? "first");
    const counterKeyOf = (item: Candidate) => String(ctx.evaluate(ctx.rawConfig.counterKey ?? "", { item }));
    let chosen: Candidate;
    let counts: Record<string, number> = {};
    switch (strategy) {
      case "random":
        chosen = filtered[Math.floor(ctx.random() * filtered.length)];
        break;
      case "leastUsed": {
        if (!ctx.rawConfig.counterKey) throw new Error("leastUsed needs a counter key");
        const keys = filtered.map(counterKeyOf);
        counts = await ctx.services.counters.get(keys);
        const min = Math.min(...keys.map((k) => counts[k] ?? 0));
        const tied = filtered.filter((_, i) => (counts[keys[i]] ?? 0) === min);
        chosen = tied[Math.floor(ctx.random() * tied.length)];
        break;
      }
      case "min":
      case "max": {
        const scored = filtered.map((item) => ({ item, v: Number(ctx.evaluate(ctx.rawConfig.by, { item })) }));
        scored.sort((a, b) => (strategy === "min" ? a.v - b.v : b.v - a.v));
        const best = scored[0].v;
        const tied = scored.filter((s) => s.v === best).map((s) => s.item);
        chosen = tied[Math.floor(ctx.random() * tied.length)];
        break;
      }
      default:
        chosen = filtered[0];
    }
    if (ctx.config.increment === true && ctx.rawConfig.counterKey) {
      // leastUsed: count the pick only while it is still the least used, so two
      // runs choosing at once do not both pick the same person.
      const pick = async (candidate: Candidate): Promise<boolean> => {
        const key = counterKeyOf(candidate);
        if (strategy !== "leastUsed") {
          await ctx.services.counters.increment(key, 1);
          return true;
        }
        const ceiling = Math.min(...filtered.map((c) => counts[counterKeyOf(c)] ?? 0)) + 1;
        return (await ctx.services.countersAtomic.incrementIfBelow(key, 1, ceiling)) !== null;
      };
      chosen = await ctx.services.once(ctx.effectKey("counter"), async () => {
        if (await pick(chosen)) return chosen;
        // Someone else took the slot: re-read the counts and pick again among the least used.
        for (let attempt = 0; attempt < 5; attempt++) {
          counts = await ctx.services.counters.get(filtered.map(counterKeyOf));
          const min = Math.min(...filtered.map((c) => counts[counterKeyOf(c)] ?? 0));
          const tied = filtered.filter((c) => (counts[counterKeyOf(c)] ?? 0) === min);
          const candidate = tied[Math.floor(ctx.random() * tied.length)];
          if (await pick(candidate)) return candidate;
        }
        throw new Error("Select: could not take a least-used item (too many concurrent picks)");
      });
    }
    return { kind: "next", port: "out", output: { item: chosen, candidates: filtered.length } };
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
      });
      return true;
    });
    return { kind: "next", output: ctx.instance.context.last };
  },
};

/** counter: shared counters across instances (daily call caps, failure streaks on a line). */
const counterNode: NodeTypeSpec = {
  type: "counter",
  ui: { icon: "hash", summary: "{{key}}" },
  category: "data",
  label: "Counter",
  description: "Read, add to or reset a named counter shared by every instance (e.g. calls today on a line). Outputs { key, value }.",
  ports: [{ id: "out" }],
  fields: [
    { key: "key", label: "Counter key", kind: "text", required: true },
    {
      key: "op",
      label: "Operation",
      kind: "select",
      options: [
        { value: "get", label: "Read" },
        { value: "inc", label: "Add" },
        { value: "reset", label: "Reset to 0" },
      ],
    },
    { key: "by", label: "Add (default 1)", kind: "expression" },
  ],
  async execute(ctx) {
    const key = String(ctx.config.key);
    const op = String(ctx.config.op ?? "get");
    if (op === "get") return { kind: "next", output: { key, value: (await ctx.services.counters.get([key]))[key] ?? 0 } };
    const value = await ctx.services.once(ctx.effectKey(), async () => {
      if (op === "inc") return ctx.services.counters.increment(key, Number(ctx.config.by ?? 1));
      return ctx.services.countersAtomic.set(key, 0);
    });
    return { kind: "next", output: { key, value } };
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

export const integrationNodes: NodeTypeSpec[] = [toolNode, httpNode, aiClassifyNode, selectNode, notifyNode, counterNode, knowledgeAddNode, taskCreateNode];
