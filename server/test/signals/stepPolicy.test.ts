import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../../src/signals/memoryStore.js";
import type { NodeDef, SignalDefinition } from "../../src/signals/types.js";
import { applyEdits } from "../../src/signals/edits.js";
import { externalEmitProblem } from "../../src/signals/events.js";
import { portsOf } from "../../src/signals/nodes/registry.js";
import { validateDefinition } from "../../src/signals/validate.js";
import { withRuntime } from "./helpers/harness.js";

/**
 * What every step can set beside its config (ported from mawared's step
 * policy): the failure policy and its step.error handler, assign, and a
 * subflow's outcomes and return. Plus the two engine fixes that came with it:
 * a shared-state child merges only what it changed, and a step's retries come
 * back on its next visit.
 */

function setup(def: SignalDefinition, opts: { extra?: Array<[string, SignalDefinition]>; fail?: Record<string, string> } = {}) {
  const store = new MemoryStore();
  store.addSignal({ id: "1", slug: "w", name: "w", status: "active", settings: {}, activeVersionId: "v1" }, { id: "v1", signalId: "1", version: 1, definition: def });
  (opts.extra ?? []).forEach(([slug, d], i) => {
    const id = String(i + 2);
    store.addSignal({ id, slug, name: slug, status: "active", settings: {}, activeVersionId: `v${id}` }, { id: `v${id}`, signalId: id, version: 1, definition: d });
  });
  const h = withRuntime(store, { toolMs: 0 });
  // Tools named in `fail` throw; the others answer { ok: true, tool }.
  h.adapters.callTool = async (_server, tool, args) => {
    h.calls.push({ tool, ...args });
    if (opts.fail?.[tool]) throw new Error(opts.fail[tool]);
    return { ok: true, tool };
  };
  const timeline = (type: string, nodeId?: string) => store.events.filter((e) => e.type === type && (nodeId === undefined || e.nodeId === nodeId)).map((e) => e.data as Record<string, unknown>);
  return { ...h, timeline };
}

const SUBJECT = { type: "s", id: "1" };
const manual = (entry: string) => [{ id: "m", type: "manual" as const, entry }];
const park: NodeDef = { id: "park", type: "wait.event", config: { event: "never" } };
const tool = (id: string, name: string, extra: Partial<NodeDef> = {}): NodeDef => ({ id, type: "tool", config: { server: "crm", tool: name, args: {}, sideEffect: true }, ...extra });
/** One step.error handler that keeps the event and reports it with a write. */
const REPORT = [
  {
    id: "report",
    event: "step.error",
    steps: [
      { id: "keep", type: "set", config: { ops: [{ path: "problems", op: "append", value: "=event" }] } },
      tool("tell", "report", { assign: [{ path: "reports", op: "inc" }] }),
    ],
  },
];

// ─── Failure policy ──────────────────────────────────────────────────────────

test("onError ignore goes on through the first non-error port and runs the step.error handler with its info", async () => {
  const { store, runtime, calls, timeline } = setup(
    {
      nodes: [
        tool("write", "update", { name: "Update the record", onError: "ignore", errorInfo: { problem: "Update record {{subject.id}} by hand", why: "=error" }, assign: [{ path: "wrote", value: true }] }),
        { id: "after", type: "set", config: { ops: [{ path: "after", value: "=last" }] } },
        { id: "bad", type: "set", config: { ops: [{ path: "tookErrorPort", value: true }] } },
        park,
      ],
      edges: [
        { id: "a", source: "write", target: "after" },
        { id: "b", source: "write", sourcePort: "error", target: "bad" },
        { id: "c", source: "after", target: "park" },
      ],
      triggers: manual("write"),
      on: REPORT,
    },
    { fail: { update: "CRM down" } },
  );
  const { id } = await runtime.start({ signal: "w", subject: SUBJECT });
  const inst = store.instances.get(id)!;
  assert.equal(inst.currentNode, "park", "the run went on");
  assert.deepEqual(inst.state.after, { error: "CRM down", failed: true }, "the step's output says it failed");
  assert.equal(inst.state.tookErrorPort, undefined);
  assert.deepEqual(inst.state.problems, [{ node: { id: "write", name: "Update the record", type: "tool" }, error: "CRM down", ignored: true, info: { problem: "Update record 1 by hand", why: "CRM down" } }]);
  assert.equal(inst.state.wrote, undefined, "assign is not applied to a failed step");
  assert.equal(inst.state.reports, 1, "assign works in a handler step");
  assert.equal(calls.filter((c) => c.tool === "report").length, 1, "the handler's write ran once");
  assert.deepEqual(timeline("node.error", "write"), [{ error: "CRM down", ignored: true }]);
  assert.equal(timeline("node.done", "write")[0].port, "out");
});

test("onError ignore applies after the retries, and to a step that takes its error port", async () => {
  const { store, runtime, clock, calls, timeline } = setup(
    {
      nodes: [
        tool("write", "update", { onError: "ignore", retry: { max: 1, delaySeconds: 10 } }),
        { id: "scan", type: "script", onError: "ignore", config: { source: "throw new Error('bad reply')" } },
        park,
      ],
      edges: [
        { id: "a", source: "write", target: "scan" },
        { id: "b", source: "scan", target: "park" },
      ],
      triggers: manual("write"),
      on: REPORT,
    },
    { fail: { update: "CRM down" } },
  );
  const { id } = await runtime.start({ signal: "w", subject: SUBJECT });
  assert.equal(store.instances.get(id)!.state.problems, undefined, "a retry comes first");
  assert.equal(timeline("node.retry", "write").length, 1);
  clock.now += 10_000;
  await runtime.tick();
  const inst = store.instances.get(id)!;
  assert.equal(inst.currentNode, "park");
  assert.equal(calls.filter((c) => c.tool === "update").length, 2);
  const problems = inst.state.problems as Array<{ node: { id: string }; ignored: boolean; info: unknown; error: string }>;
  assert.deepEqual(problems.map((p) => [p.node.id, p.ignored, p.info]), [["write", true, null], ["scan", true, null]]);
  assert.match(problems[1].error, /bad reply/);
  assert.equal((inst.context.outputs.scan as { failed?: boolean }).failed, true);
  assert.equal(inst.state.reports, 2, "one report per failure");
});

test("onError continue takes the error port and raises step.error too; assign is not applied", async () => {
  const { store, runtime } = setup(
    {
      nodes: [
        tool("write", "update", { onError: "continue", errorInfo: "=error + '!'", assign: [{ path: "wrote", value: true }] }),
        { id: "ok", type: "set", config: { ops: [{ path: "ok", value: true }] } },
        { id: "bad", type: "set", config: { ops: [{ path: "failedWith", value: "=last.error" }] } },
        park,
      ],
      edges: [
        { id: "a", source: "write", target: "ok" },
        { id: "b", source: "write", sourcePort: "error", target: "bad" },
        { id: "c", source: "bad", target: "park" },
      ],
      triggers: manual("write"),
      on: REPORT,
    },
    { fail: { update: "CRM down" } },
  );
  const { id } = await runtime.start({ signal: "w", subject: SUBJECT });
  const inst = store.instances.get(id)!;
  assert.equal(inst.state.failedWith, "CRM down");
  assert.equal(inst.state.ok, undefined);
  assert.equal(inst.state.wrote, undefined);
  assert.deepEqual(inst.state.problems, [{ node: { id: "write", name: null, type: "tool" }, error: "CRM down", ignored: false, info: "CRM down!" }]);
});

test("a failing step.error handler step is logged and does not fail the run", async () => {
  const { store, runtime, timeline } = setup(
    {
      nodes: [tool("write", "update", { onError: "ignore" }), park],
      edges: [{ id: "a", source: "write", target: "park" }],
      triggers: manual("write"),
      on: [{ id: "report", event: "step.error", steps: [tool("tell", "report"), { id: "mark", type: "set", config: { ops: [{ path: "marked", value: true }] } }] }],
    },
    { fail: { update: "CRM down", report: "report tool down" } },
  );
  const { id } = await runtime.start({ signal: "w", subject: SUBJECT });
  const inst = store.instances.get(id)!;
  assert.equal(inst.status, "waiting");
  assert.equal(inst.currentNode, "park");
  assert.equal(inst.state.marked, undefined, "the handler's remaining steps are skipped");
  assert.deepEqual(timeline("node.error", "tell"), [{ error: "report tool down", handler: "report" }]);
});

test("a looped step gets its retries back on its next visit after a failure it continued past", async () => {
  const { store, runtime, clock, calls, timeline } = setup(
    {
      nodes: [
        tool("boom", "explode", { retry: { max: 1, delaySeconds: 10 }, onError: "continue" }),
        { id: "count", type: "set", config: { ops: [{ path: "tries", op: "inc" }] } },
        { id: "again", type: "if", config: { condition: "state.tries < 2" } },
        park,
      ],
      edges: [
        { id: "a", source: "boom", sourcePort: "error", target: "count" },
        { id: "b", source: "count", target: "again" },
        { id: "c", source: "again", sourcePort: "true", target: "boom" },
        { id: "d", source: "again", sourcePort: "false", target: "park" },
      ],
      triggers: manual("boom"),
    },
    { fail: { explode: "down" } },
  );
  const { id } = await runtime.start({ signal: "w", subject: SUBJECT });
  clock.now += 10_000;
  await runtime.tick();
  // Second visit: it must retry once more before continuing, not fail straight to its error port.
  assert.equal(store.instances.get(id)!.state.tries, 1);
  assert.equal(store.instances.get(id)!.currentNode, "boom");
  clock.now += 10_000;
  await runtime.tick();
  const inst = store.instances.get(id)!;
  assert.equal(inst.currentNode, "park");
  assert.equal(inst.state.tries, 2);
  assert.equal(timeline("node.retry", "boom").length, 2, "one retry per visit");
  assert.equal(calls.filter((c) => c.tool === "explode").length, 4, "two attempts per visit");
  assert.equal(inst.context.retries.boom, 0);
});

test("validation: ignore needs a non-error port, assign expressions are checked, step. is a platform prefix", () => {
  const def: SignalDefinition = {
    nodes: [
      { id: "a", type: "set", onError: "ignore", assign: [{ path: "x", value: "=output +" }], config: { ops: [] } },
      { id: "done", type: "end", onError: "ignore", config: {} },
      { id: "odd", type: "set", onError: "skip" as unknown as "ignore", assign: [{ path: "" }], config: { ops: [] } },
    ],
    edges: [
      { id: "e", source: "a", target: "done" },
      { id: "f", source: "odd", target: "done" },
    ],
    triggers: manual("a"),
  };
  const errors = validateDefinition(def).filter((i) => i.level === "error");
  assert.equal(errors.filter((i) => i.nodeId === "done" && /ignore/.test(i.message)).length, 1, "an End step has no port to go on through");
  assert.equal(errors.filter((i) => i.nodeId === "a").length, 1, "a bad assign expression is an error; ignore on a step with an out port is fine");
  assert.ok(errors.some((i) => i.nodeId === "odd" && /fail, continue or ignore/.test(i.message)));
  assert.ok(errors.some((i) => i.nodeId === "odd" && /needs a path/.test(i.message)));
  assert.match(String(externalEmitProblem("step.error", null)), /platform/);
  assert.match(String(externalEmitProblem("step.other", null)), /platform/);
});

test("copilot edits carry the failure policy and assign", () => {
  const base: SignalDefinition = { nodes: [], edges: [], triggers: manual("write") };
  const { definition } = applyEdits(base, {}, [
    { op: "add_node", node: { id: "write", type: "tool", config: { server: "crm", tool: "update", args: {} }, onError: "ignore", errorInfo: { problem: "x" }, assign: [{ path: "lead", value: "=output" }] } },
    { op: "add_node", node: { id: "other", type: "set", config: { ops: [] }, assign: [{ path: "n", op: "inc" }] } },
    { op: "update_node", id: "other", assign: null, onError: "ignore", errorInfo: { problem: "y" } },
  ]);
  assert.deepEqual(definition.nodes[0], { id: "write", type: "tool", config: { server: "crm", tool: "update", args: {} }, onError: "ignore", errorInfo: { problem: "x" }, assign: [{ path: "lead", value: "=output" }] });
  assert.deepEqual(definition.nodes[1], { id: "other", type: "set", config: { ops: [] }, onError: "ignore", errorInfo: { problem: "y" } });
});

// ─── assign ──────────────────────────────────────────────────────────────────

test("assign keeps a tool step's output, with last / output / port in scope, and the timeline names the paths", async () => {
  const { store, runtime, timeline } = setup({
    nodes: [
      tool("read", "find", {
        assign: [
          { path: "record", value: "=output" },
          { path: "tool", value: "=last.tool" },
          { path: "via", value: "=port" },
          { path: "reads", op: "inc" },
          { path: "both", value: "=state.tool + ':' + state.reads" },
        ],
      }),
      park,
    ],
    edges: [{ id: "a", source: "read", target: "park" }],
    triggers: manual("read"),
  });
  const { id } = await runtime.start({ signal: "w", subject: SUBJECT });
  assert.deepEqual(store.instances.get(id)!.state, { record: { ok: true, tool: "find" }, tool: "find", via: "out", reads: 1, both: "find:1" });
  assert.deepEqual(timeline("node.done", "read")[0].assigned, ["record", "tool", "via", "reads", "both"]);
});

const WAITING_CHILD: SignalDefinition = {
  nodes: [
    { id: "hold", type: "wait.event", config: { event: "go" } },
    { id: "mark", type: "set", config: { ops: [{ path: "fromChild", value: "=last.word" }] } },
    { id: "done", type: "end", config: { outcome: "=input.outcome ?? 'done'", output: { child: true } } },
  ],
  edges: [
    { id: "a", source: "hold", target: "mark" },
    { id: "b", source: "mark", target: "done" },
  ],
  triggers: manual("hold"),
};
const GO = { name: "go", subject: SUBJECT, payload: { word: "yes" } };

test("assign is applied when a subflow that waited finally completes, not when it parks", async () => {
  const { store, runtime } = setup(
    {
      nodes: [{ id: "case", type: "subflow", config: { signal: "child" }, assign: [{ path: "result", value: "=output" }, { path: "cases", op: "inc" }] }, park],
      edges: [{ id: "a", source: "case", target: "park" }],
      triggers: manual("case"),
    },
    { extra: [["child", WAITING_CHILD]] },
  );
  const { id } = await runtime.start({ signal: "w", subject: SUBJECT });
  assert.equal(store.instances.get(id)!.wait?.kind, "child");
  assert.deepEqual(store.instances.get(id)!.state, {}, "a parked step has assigned nothing");
  await runtime.emit(GO);
  const inst = store.instances.get(id)!;
  assert.equal(inst.currentNode, "park");
  assert.deepEqual(inst.state, { result: { child: true }, cases: 1 });
});

test("assign on an End step is applied before the run ends, and the outcome is kept on the run", async () => {
  const { store, runtime, timeline } = setup({
    nodes: [{ id: "done", type: "end", config: { outcome: "closed", output: { n: 2 } }, assign: [{ path: "final", value: "=output.n * 2" }, { path: "port", value: "=port" }] }],
    edges: [],
    triggers: manual("done"),
  });
  const { id } = await runtime.start({ signal: "w", subject: SUBJECT });
  const inst = store.instances.get(id)!;
  assert.equal(inst.status, "completed");
  assert.equal(inst.context.outcome, "closed");
  assert.deepEqual(inst.state, { final: 4, port: null });
  assert.deepEqual(timeline("node.end", "done")[0], { status: "completed", output: { n: 2 }, outcome: "closed", assigned: ["final", "port"] });
  assert.equal(timeline("completed")[0].outcome, "closed");
});

test("assign is not applied when the step fails the run or takes its error port", async () => {
  const flow = (extra: Partial<NodeDef>): SignalDefinition => ({
    nodes: [tool("write", "update", { assign: [{ path: "wrote", value: true }], ...extra }), { id: "bad", type: "set", config: { ops: [{ path: "bad", value: true }] } }],
    edges: [{ id: "a", source: "write", sourcePort: "error", target: "bad" }],
    triggers: manual("write"),
  });
  const failing = setup(flow({}), { fail: { update: "CRM down" } });
  const failedRun = await failing.runtime.start({ signal: "w", subject: SUBJECT });
  assert.equal(failing.store.instances.get(failedRun.id)!.status, "failed");
  assert.deepEqual(failing.store.instances.get(failedRun.id)!.state, {});

  const continuing = setup(flow({ onError: "continue" }), { fail: { update: "CRM down" } });
  const continuedRun = await continuing.runtime.start({ signal: "w", subject: SUBJECT });
  assert.deepEqual(continuing.store.instances.get(continuedRun.id)!.state, { bad: true });
});

// ─── Run signal: outcomes and return ─────────────────────────────────────────

const parentOf = (config: Record<string, unknown>, extra: Partial<NodeDef> = {}): SignalDefinition => ({
  nodes: [
    { id: "seed", type: "set", config: { ops: [{ path: "mine", value: 1 }] } },
    { id: "case", type: "subflow", config: { signal: "child", ...config }, ...extra },
    { id: "again", type: "set", config: { ops: [{ path: "went", value: "again" }] } },
    { id: "failed", type: "set", config: { ops: [{ path: "error", value: "=last.error" }] } },
    park,
  ],
  edges: [
    { id: "a", source: "seed", target: "case" },
    { id: "b", source: "case", sourcePort: "again", target: "again" },
    { id: "c", source: "case", sourcePort: "error", target: "failed" },
    { id: "d", source: "again", target: "park" },
    { id: "e", source: "failed", target: "park" },
  ],
  triggers: manual("seed"),
});

test("return ends the parent with the mapped outcome and the child's result, after shared state is merged; assign applies", async () => {
  const { store, runtime, timeline } = setup(
    parentOf({ input: { outcome: "closed" }, outcomes: ["again"], return: { closed: "lead_closed" }, state: "share" }, { assign: [{ path: "seen", value: "=state.fromChild" }] }),
    { extra: [["child", WAITING_CHILD]] },
  );
  const { id } = await runtime.start({ signal: "w", subject: SUBJECT });
  await runtime.emit(GO);
  const inst = store.instances.get(id)!;
  assert.equal(inst.status, "completed");
  assert.equal(inst.context.outcome, "lead_closed");
  assert.deepEqual(inst.context.result, { child: true });
  assert.deepEqual(inst.state, { mine: 1, fromChild: "yes", seen: "yes" }, "the child's state came back before assign and the end");
  assert.equal(timeline("node.end", "case")[0].outcome, "lead_closed");
});

test("return as a list keeps the outcome's name; an outcome the run continues on is still a port", async () => {
  const listed = setup(parentOf({ input: { outcome: "closed" }, outcomes: ["again"], return: ["closed"] }), { extra: [["child", WAITING_CHILD]] });
  const ended = await listed.runtime.start({ signal: "w", subject: SUBJECT });
  await listed.runtime.emit(GO);
  assert.equal(listed.store.instances.get(ended.id)!.status, "completed");
  assert.equal(listed.store.instances.get(ended.id)!.context.outcome, "closed");

  const routed = setup(parentOf({ input: { outcome: "again" }, outcomes: ["again"], return: ["closed"] }), { extra: [["child", WAITING_CHILD]] });
  const going = await routed.runtime.start({ signal: "w", subject: SUBJECT });
  await routed.runtime.emit(GO);
  assert.equal(routed.store.instances.get(going.id)!.state.went, "again");
  assert.equal(routed.store.instances.get(going.id)!.status, "waiting");

  assert.deepEqual(portsOf("subflow", { outcomes: ["again"], return: { closed: "lead_closed" } }).map((p) => p.id), ["again", "error"], "returned outcomes are not ports");
  const overlap = validateDefinition(parentOf({ outcomes: ["again", "closed"], return: ["closed"] })).filter((i) => i.level === "error");
  assert.equal(overlap.length, 1);
  assert.match(overlap[0].message, /not both/);
});

test("a child outcome in neither list takes the error port", async () => {
  const { store, runtime } = setup(parentOf({ input: { outcome: "other" }, outcomes: ["again"], return: ["closed"] }), { extra: [["child", WAITING_CHILD]] });
  const { id } = await runtime.start({ signal: "w", subject: SUBJECT });
  await runtime.emit(GO);
  const inst = store.instances.get(id)!;
  assert.equal(inst.status, "waiting");
  assert.match(String(inst.state.error), /outcome "other"/);
});

test("a step that only returns has the error port alone: an outcome it does not return is an error, not a quiet completion", async () => {
  assert.deepEqual(portsOf("subflow", { return: ["closed"] }).map((p) => p.id), ["error"]);
  assert.deepEqual(portsOf("subflow", {}).map((p) => p.id), ["out", "error"], "no outcomes: completed and failed, as before");
  const { store, runtime } = setup(parentOf({ input: { outcome: "other" }, return: ["closed"] }), { extra: [["child", WAITING_CHILD]] });
  const { id } = await runtime.start({ signal: "w", subject: SUBJECT });
  await runtime.emit(GO);
  assert.match(String(store.instances.get(id)!.state.error), /outcome "other", which this step does not route \(closed\)/);
});

test("outcomes and return need the one child waited for", () => {
  const errors = (config: Record<string, unknown>) => validateDefinition(parentOf(config)).filter((i) => i.level === "error" && i.nodeId === "case").map((i) => i.message);
  assert.ok(errors({ outcomes: ["again"], wait: false }).some((m) => /Outcomes need Wait/.test(m)));
  assert.ok(errors({ return: ["closed"], items: "=[1, 2]" }).some((m) => /Return needs Wait/.test(m)));
  assert.ok(errors({ outcomes: ["again", "error"] }).some((m) => /cannot be named "error"/.test(m)));
  assert.ok(errors({ return: "closed" }).some((m) => /Return must be a list/.test(m)));
  assert.deepEqual(errors({ outcomes: ["again"], return: { closed: "lead_closed" } }), []);
});

// ─── Shared state: what the child changed comes back, nothing else ───────────

const SHARED_CHILD: SignalDefinition = {
  nodes: [
    { id: "hold", type: "wait.event", config: { event: "go" } },
    { id: "bump", type: "set", config: { ops: [{ path: "count", op: "inc", value: 5 }, { path: "scratch", op: "unset" }, { path: "fromChild", value: "=last.word" }] } },
    { id: "done", type: "end", config: {} },
  ],
  edges: [
    { id: "a", source: "hold", target: "bump" },
    { id: "b", source: "bump", target: "done" },
  ],
  triggers: manual("hold"),
};

test("a handler that writes state while the parent waits on a shared-state child keeps its write", async () => {
  const { store, runtime } = setup(
    {
      nodes: [
        { id: "seed", type: "set", config: { ops: [{ path: "count", value: 10 }, { path: "scratch", value: "temp" }] } },
        { id: "part", type: "subflow", config: { signal: "child", state: "share" } },
        park,
      ],
      edges: [
        { id: "a", source: "seed", target: "part" },
        { id: "b", source: "part", target: "park" },
      ],
      triggers: manual("seed"),
      on: [{ id: "note", event: "note.added", steps: [{ id: "noted", type: "set", config: { ops: [{ path: "noted", value: "=event.text" }] } }] }],
    },
    { extra: [["child", SHARED_CHILD]] },
  );
  const { id } = await runtime.start({ signal: "w", subject: SUBJECT });
  assert.equal(store.instances.get(id)!.wait?.kind, "child");
  // The parent is parked on its child; its handler still runs and writes state.
  await runtime.emit({ name: "note.added", instanceId: id, payload: { text: "called back" } });
  assert.equal(store.instances.get(id)!.state.noted, "called back");
  await runtime.emit(GO);
  const inst = store.instances.get(id)!;
  assert.equal(inst.currentNode, "park");
  assert.deepEqual(inst.state, { count: 15, noted: "called back", fromChild: "yes" }, "the child's changes (count, scratch removed, fromChild) merged over the handler's write");
});
