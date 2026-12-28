import type { NodeContext, NodeResult, NodeTypeSpec } from "./types.js";
import { runOperation } from "./operation.js";

/**
 * Control flow and people (mawared docs/workflow-engine-v2-plan.md, WS7):
 * - foreach: run a signal per item, N at a time, and collect the results.
 * - parallel: run several signals at once and continue when all are done.
 * - ask: hand an approval or a form to a person and wait for the answer.
 *
 * Fan-out runs children (subflows): each item is its own run with its own
 * state, timeline, retries and waits, so a loop of any length never hits the
 * step cap and a slow item never blocks the others.
 */

type ForeachState = { items: unknown[]; next: number; children: string[]; results: Array<{ index: number; status: string; result: unknown }> };

const FOREACH_STATE = (nodeId: string) => `__foreach_${nodeId}`;

async function startBatch(ctx: NodeContext, st: ForeachState, size: number): Promise<string[]> {
  const slug = String(ctx.config.signal);
  const started: string[] = [];
  while (started.length < size && st.next < st.items.length) {
    const index = st.next++;
    const item = st.items[index];
    const subject = (ctx.evaluate(ctx.rawConfig.subject ?? null, { item, index }) as { type: string; id: string } | null) ?? {
      type: ctx.instance.subjectType,
      id: `${ctx.instance.subjectId}#${index}`,
    };
    const input = ctx.rawConfig.input === undefined ? { item, index } : ctx.evaluate(ctx.rawConfig.input, { item, index });
    // Once per item: a replay after a crash does not start an item twice.
    const id = await ctx.services.once(ctx.effectKey(`item:${index}`), () =>
      ctx.services.startChild({ signal: slug, subject: { type: subject.type, id: String(subject.id) }, input, parent: ctx.instance, nodeId: ctx.node.id }),
    );
    st.children.push(id);
    started.push(id);
  }
  return started;
}

const foreachNode: NodeTypeSpec = {
  type: "foreach",
  category: "flow",
  label: "For each",
  description:
    "Run a signal once per item of a list, up to N at a time, and continue when every item is done. Output: results [{ index, status, result }] in item order, and counts. Ports: done (all completed), partial (some failed), empty (no items).",
  lazy: ["subject", "input"],
  ports: [
    { id: "out", label: "done" },
    { id: "partial", label: "some failed" },
    { id: "empty", label: "no items" },
  ],
  optionalPorts: ["empty", "partial"],
  signalsUsed: (c) => (typeof c.signal === "string" && c.signal && !c.signal.startsWith("=") ? [c.signal] : []),
  ui: { icon: "list-checks", summary: "{{signal}}" },
  outputs: {
    fields: [
      { name: "results", description: "[{ index, status, result }] per item, in order" },
      { name: "completed", description: "How many items completed" },
      { name: "failed", description: "How many items failed or were cancelled" },
    ],
  },
  guide: {
    why: "Work over a list (leads to call, invoices to send) without a loop of steps that hits the step limit or blocks on the slowest item.",
    useCases: ["Enrich every lead of an import", "Send a reminder to each attendee", "Check the status of every open order"],
    example: {
      scenario: "Run lead-enrich for every lead the CRM returned, 5 at a time.",
      config: { items: "=nodes.leads.rows", signal: "lead-enrich", subject: '={ "type": "lead", "id": item.id }', concurrency: 5 },
    },
  },
  fields: [
    { key: "items", label: "Items", kind: "expression", required: true },
    { key: "signal", label: "Signal per item", kind: "text", required: true, source: "signals" },
    { key: "subject", label: "Subject per item", kind: "expression", help: 'Default: this subject + "#index". { "type": "lead", "id": item.id }' },
    { key: "input", label: "Input per item", kind: "json", help: "Default: { item, index }. Expressions see item and index." },
    { key: "concurrency", label: "At a time", kind: "number", help: "Default 5" },
  ],
  async execute(ctx): Promise<NodeResult> {
    const key = FOREACH_STATE(ctx.node.id);
    const size = Math.max(1, Math.min(100, Number(ctx.config.concurrency ?? 5)));
    if (ctx.resume?.kind === "child") {
      const st = ctx.instance.state[key] as ForeachState;
      for (const c of ctx.resume.children ?? []) st.results.push({ index: st.children.indexOf(c.id), status: c.status, result: c.result });
      const started = await startBatch(ctx, st, size - 0);
      if (started.length > 0) return { kind: "wait.child", childId: started[0], childIds: started };
      delete ctx.instance.state[key];
      const results = st.results.sort((a, b) => a.index - b.index);
      const failed = results.filter((x) => x.status !== "completed").length;
      return { kind: "next", port: failed > 0 ? "partial" : "out", output: { results, completed: results.length - failed, failed } };
    }
    const items = ctx.config.items;
    if (!Array.isArray(items)) throw new Error("For each: items must be a list");
    if (items.length === 0) return { kind: "next", port: "empty", output: { results: [], completed: 0, failed: 0 } };
    const st: ForeachState = { items, next: 0, children: [], results: [] };
    ctx.instance.state[key] = st;
    const started = await startBatch(ctx, st, size);
    return { kind: "wait.child", childId: started[0], childIds: started };
  },
};

const parallelNode: NodeTypeSpec = {
  type: "parallel",
  category: "flow",
  label: "Run in parallel",
  description:
    "Start several signals at once and continue when all of them ended. Output: one entry per branch id with { status, result }. Ports: done (all completed) and partial (any failed).",
  ports: [
    { id: "out", label: "done" },
    { id: "partial", label: "some failed" },
  ],
  optionalPorts: ["partial"],
  lazy: ["branches"],
  signalsUsed: (c) =>
    Array.isArray(c.branches) ? (c.branches as Array<{ signal?: unknown }>).map((b) => b.signal).filter((w): w is string => typeof w === "string" && !w.startsWith("=")) : [],
  ui: { icon: "git-fork" },
  guide: {
    why: "Independent work (check credit, enrich the company, notify sales) should not wait for each other one by one.",
    useCases: ["Look a lead up in two CRMs at once", "Send an email and an SMS together", "Run checks before an approval"],
    example: {
      scenario: "Enrich the company and check the credit at the same time.",
      config: { branches: [{ id: "enrich", signal: "company-enrich" }, { id: "credit", signal: "credit-check", input: { leadId: "=subject.id" } }] },
    },
  },
  fields: [
    {
      key: "branches",
      label: "Branches",
      kind: "json",
      required: true,
      help: '[{ "id": "enrich", "signal": "company-enrich", "input": {...}, "subject": {...} }]: each branch runs as its own run.',
    },
  ],
  async execute(ctx): Promise<NodeResult> {
    const branches = (Array.isArray(ctx.rawConfig.branches) ? ctx.rawConfig.branches : []) as Array<{ id?: string; signal?: string; input?: unknown; subject?: unknown }>;
    if (ctx.resume?.kind === "child") {
      const ids = (ctx.resume.data?.branchIds as string[] | undefined) ?? branches.map((b, i) => b.id ?? String(i));
      const out: Record<string, { status: string; result: unknown }> = {};
      (ctx.resume.children ?? []).forEach((c, i) => (out[ids[i]] = { status: c.status, result: c.result }));
      const anyFailed = Object.values(out).some((b) => b.status !== "completed");
      return { kind: "next", port: anyFailed ? "partial" : "out", output: out };
    }
    if (branches.length === 0) throw new Error("Run in parallel: add at least one branch");
    const childIds: string[] = [];
    for (const [i, b] of branches.entries()) {
      const slug = String(ctx.evaluate(b.signal ?? ""));
      if (!slug) throw new Error(`Run in parallel: branch ${b.id ?? i} has no signal`);
      const subject = (ctx.evaluate(b.subject ?? null) as { type: string; id: string } | null) ?? { type: ctx.instance.subjectType, id: ctx.instance.subjectId };
      const id = await ctx.services.once(ctx.effectKey(`branch:${i}`), () =>
        ctx.services.startChild({ signal: slug, subject: { type: subject.type, id: String(subject.id) }, input: ctx.evaluate(b.input ?? null), parent: ctx.instance, nodeId: ctx.node.id }),
      );
      childIds.push(id);
    }
    return { kind: "wait.child", childId: childIds[0], childIds, data: { branchIds: branches.map((b, i) => b.id ?? String(i)) } };
  },
};

const askNode: NodeTypeSpec = {
  type: "ask",
  category: "people",
  label: "Ask a person",
  description:
    "Hand an approval or a form to a person (Signals > Asks, plus a push that fills a locked Android phone's screen unless fullScreen is false) and wait for the answer, however long it takes unless a timeout is set. Ports: one per outcome (approve / reject, or submit for a form) and timeout. Output: { outcome, values, by }.",
  ports: (config) => [...outcomesOf(config).map((o) => ({ id: o, label: o })), { id: "timeout", label: "timeout" }],
  optionalPorts: ["timeout"],
  simulate: { kind: "person" },
  ui: {
    icon: "user-round-check",
    summary: "{{title}}",
    ports: {
      from: "outcomes",
      fallbackBy: { key: "kind", values: { form: [{ id: "submit", label: "submit" }] } },
      fallback: [
        { id: "approve", label: "approve" },
        { id: "reject", label: "reject" },
      ],
      append: [{ id: "timeout", label: "timeout" }],
    },
  },
  outputs: {
    fields: [
      { name: "outcome", description: "The outcome the person picked" },
      { name: "values", description: "Form values" },
      { name: "by", description: "Who answered" },
      { name: "askId", description: "Task id" },
    ],
  },
  guide: {
    why: "Some decisions need a person: a write the agent should not make alone, a message going out under your name. The run waits without holding anything.",
    useCases: ["Approve opening a PR the agent prepared", "Check a reply before it is sent", "Pick which fix to ship"],
    example: {
      scenario: "A person approves the agent's fix before the PR is opened.",
      config: { kind: "approval", title: "Open a PR for {{subject.id}}?", body: "{{nodes.fix.text}}", assignee: "me" },
    },
  },
  fields: [
    {
      key: "kind",
      label: "Kind",
      kind: "select",
      options: [
        { value: "approval", label: "Approval", description: "Approve or reject" },
        { value: "form", label: "Form", description: "Fill in fields and submit" },
      ],
    },
    { key: "title", label: "Title", kind: "text", required: true },
    { key: "body", label: "Details", kind: "textarea" },
    { key: "assignee", label: "Who", kind: "text", help: "A role or a user id, shown in the inbox" },
    { key: "fields", label: "Form fields", kind: "json", help: '[{ "key": "amount", "label": "Amount", "kind": "number", "required": true }]' },
    { key: "outcomes", label: "Outcomes", kind: "list", help: "Default: approve, reject (approval) or submit (form)" },
    { key: "data", label: "Data", kind: "json", help: "Shown with the task; not interpreted" },
    { key: "timeoutMinutes", label: "Give up after (minutes)", kind: "number", help: "Empty: wait until someone answers" },
    { key: "fullScreen", label: "Fill the screen", kind: "boolean", default: true, help: "On a locked Android phone, over the lock screen. Off: an ordinary push" },
  ],
  execute: (ctx) =>
    runOperation(ctx, {
      event: "ask.answered",
      timeoutMinutes: null,
      start: (c) =>
        c.services.createAsk({
          nodeId: c.node.id,
          kind: c.config.kind === "form" ? "form" : "approval",
          title: String(c.config.title ?? ""),
          body: c.config.body ? String(c.config.body) : "",
          fields: Array.isArray(c.config.fields) ? c.config.fields : [],
          outcomes: outcomesOf(c.config),
          assignee: c.config.assignee ? String(c.config.assignee) : null,
          data: c.config.data ?? null,
          fullScreen: c.config.fullScreen !== false,
          dueAt: c.config.timeoutMinutes ? c.services.now() + Number(c.config.timeoutMinutes) * 60_000 : null,
        }),
      idOf: (askId) => askId,
      complete: (c, payload) => {
        const done = (payload ?? {}) as { askId?: string; outcome?: string; values?: unknown; by?: string };
        const outcomes = outcomesOf(c.config);
        const port = done.outcome && outcomes.includes(done.outcome) ? done.outcome : outcomes[0];
        return { port, output: { outcome: done.outcome ?? port, values: done.values ?? null, by: done.by ?? null, askId: done.askId ?? null } };
      },
      timedOut: (_c, askId) => ({ port: "timeout", output: { outcome: null, askId } }),
    }),
};

function outcomesOf(config: Record<string, unknown>): string[] {
  const list = Array.isArray(config.outcomes) ? config.outcomes.map(String).filter(Boolean) : [];
  if (list.length) return list;
  return config.kind === "form" ? ["submit"] : ["approve", "reject"];
}

export const controlNodes: NodeTypeSpec[] = [foreachNode, parallelNode, askNode];
