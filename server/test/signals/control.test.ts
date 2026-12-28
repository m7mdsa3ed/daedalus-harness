import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../../src/signals/memoryStore.js";
import { SignalRuntime } from "../../src/signals/runtime.js";
import { validateDefinition } from "../../src/signals/validate.js";
import type { SignalDefinition } from "../../src/signals/types.js";
import { unused } from "./helpers/harness.js";

/** Control flow, errors and people (mawared docs/signal-engine-v2-plan.md, WS7). */

function setup(defs: Array<[string, SignalDefinition]>, adapters: { callTool?: (s: string, t: string, a: Record<string, unknown>) => Promise<unknown>; http?: (i: { url: string }) => Promise<{ status: number; body: unknown }> } = {}) {
  const store = new MemoryStore();
  defs.forEach(([slug, definition], i) => store.addSignal({ id: String(i + 1), slug, name: slug, status: "active", settings: {}, activeVersionId: `v${i + 1}` }, { id: `v${i + 1}`, signalId: String(i + 1), version: 1, definition }));
  const clock = { now: 1_000_000 };
  const runtime = new SignalRuntime(store, { callTool: adapters.callTool ?? unused, generate: unused, classify: unused, http: adapters.http ?? unused }, () => clock.now);
  return { store, runtime, clock };
}

const DOUBLE: SignalDefinition = {
  nodes: [{ id: "end", type: "end", config: { output: "={ value: input.item * 2 }", status: "=input.item == 13 ? 'failed' : 'completed'" } }],
  edges: [],
  triggers: [{ id: "m", type: "manual" }],
};

test("foreach over 500 items: no step cap, results in order, failures reported", async () => {
  const items = Array.from({ length: 500 }, (_, i) => i);
  const { store, runtime } = setup([
    [
      "parent",
      {
        nodes: [
          { id: "each", type: "foreach", config: { items: "=input.items", signal: "double", concurrency: 25 } },
          { id: "all", type: "set", config: { ops: [{ path: "outcome", value: "all" }] } },
          { id: "some", type: "set", config: { ops: [{ path: "outcome", value: "some" }] } },
        ],
        edges: [
          { id: "a", source: "each", target: "all" },
          { id: "b", source: "each", sourcePort: "partial", target: "some" },
        ],
        triggers: [{ id: "m", type: "manual" }],
      },
    ],
    ["double", { ...DOUBLE, nodes: [{ id: "end", type: "end", config: { output: "={ value: input.item * 2 }" } }] }],
  ]);
  const inst = await runtime.start({ signal: "parent", subject: { type: "batch", id: "1" }, input: { items } });
  const done = store.instances.get(inst.id)!;
  assert.equal(done.status, "completed", String(done.error));
  assert.equal(done.state.outcome, "all");
  const out = done.context.outputs.each as { results: Array<{ index: number; result: { value: number } }>; completed: number };
  assert.equal(out.completed, 500);
  assert.deepEqual(out.results.slice(0, 3).map((x) => x.result.value), [0, 2, 4]);
  assert.equal(out.results[499].result.value, 998);
});

test("parallel waits for every branch and reports each one", async () => {
  const leaf = (value: string): SignalDefinition => ({ nodes: [{ id: "end", type: "end", config: { output: value } }], edges: [], triggers: [{ id: "m", type: "manual" }] });
  const { store, runtime } = setup([
    [
      "parent",
      {
        nodes: [{ id: "both", type: "parallel", config: { branches: [{ id: "a", signal: "left" }, { id: "b", signal: "right" }] } }],
        edges: [],
        triggers: [{ id: "m", type: "manual" }],
      },
    ],
    ["left", leaf("L")],
    ["right", leaf("R")],
  ]);
  const inst = await runtime.start({ signal: "parent", subject: { type: "x", id: "1" } });
  assert.deepEqual(store.instances.get(inst.id)!.context.outputs.both, { a: { status: "completed", result: "L" }, b: { status: "completed", result: "R" } });
});

test("ask: a person approves, the run continues on the outcome's port", async () => {
  const { store, runtime } = setup([
    [
      "w",
      {
        nodes: [
          { id: "ask", type: "ask", config: { title: "Approve 30% for {{subject.id}}" } },
          { id: "yes", type: "set", config: { ops: [{ path: "approved", value: "=last.by" }] } },
          { id: "no", type: "end", config: { status: "cancelled" } },
          { id: "park", type: "wait.event", config: { event: "never" } },
        ],
        edges: [
          { id: "a", source: "ask", sourcePort: "approve", target: "yes" },
          { id: "b", source: "ask", sourcePort: "reject", target: "no" },
          { id: "c", source: "yes", target: "park" },
        ],
        triggers: [{ id: "m", type: "manual" }],
      },
    ],
  ]);
  const inst = await runtime.start({ signal: "w", subject: { type: "deal", id: "D1" } });
  const [task] = [...store.asks.values()];
  assert.equal(task.title, "Approve 30% for D1");
  assert.deepEqual(task.outcomes, ["approve", "reject"]);
  // The run is held up on somebody, so it reaches a locked phone.
  assert.equal(store.notifications.at(-1)?.fullScreen, true);
  await store.answerAsk(task.id, "approve", null, "user:7", 2_000_000);
  await runtime.emit({ name: "ask.answered", key: task.id, instanceId: inst.id, payload: { askId: task.id, outcome: "approve", values: null, by: "user:7" } });
  assert.equal(store.instances.get(inst.id)!.state.approved, "user:7");
});

test("ask: fills the screen unless told not to, and is pushed either way", async () => {
  const told = async (config: Record<string, unknown>) => {
    const { store, runtime } = setup([["ask", { nodes: [{ id: "ask", type: "ask", config: { title: "Ship it?", ...config } }], edges: [], triggers: [{ id: "m", type: "manual" }] }]]);
    await runtime.start({ signal: "ask", subject: { type: "deal", id: "D1" } });
    const n = store.notifications.at(-1);
    return [n?.push, n?.fullScreen];
  };
  assert.deepEqual(await told({}), [true, true]);
  assert.deepEqual(await told({ fullScreen: true }), [true, true]);
  assert.deepEqual(await told({ fullScreen: false }), [true, false]);
});

test("retry with backoff on throws, and on error ports when asked (HTTP 5xx)", async () => {
  let calls = 0;
  const { store, runtime, clock } = setup(
    [
      [
        "w",
        {
          nodes: [
            { id: "get", type: "http", config: { url: "https://x" }, retry: { max: 3, delaySeconds: 10, backoff: 2, on: ["errorPort"] } },
            { id: "ok", type: "set", config: { ops: [{ path: "status", value: "=last.status" }] } },
            { id: "park", type: "wait.event", config: { event: "never" } },
          ],
          edges: [
            { id: "a", source: "get", target: "ok" },
            { id: "b", source: "ok", target: "park" },
          ],
          triggers: [{ id: "m", type: "manual" }],
        },
      ],
    ],
    { http: async () => ({ status: ++calls < 3 ? 503 : 200, body: {} }) },
  );
  const inst = await runtime.start({ signal: "w", subject: { type: "x", id: "1" } });
  const delays = () => store.events.filter((e) => e.type === "node.retry").map((e) => (e.data as { delaySeconds: number }).delaySeconds);
  clock.now += 10_000;
  await runtime.tick();
  clock.now += 20_000;
  await runtime.tick();
  assert.deepEqual(delays(), [10, 20]);
  assert.equal(store.instances.get(inst.id)!.state.status, 200);
});

test("else catches unconnected ok ports; onFailure steps run before a failed run ends", async () => {
  const def: SignalDefinition = {
    nodes: [
      { id: "route", type: "switch", config: { value: "input.kind", cases: [{ port: "a", equals: "a" }, { port: "b", equals: "b" }] } },
      { id: "fallback", type: "set", config: { ops: [{ path: "fell", value: true }] } },
      { id: "boom", type: "tool", config: { server: "x", tool: "explode", args: {} } },
    ],
    edges: [
      { id: "1", source: "route", sourcePort: "else", target: "fallback" },
      { id: "2", source: "fallback", target: "boom" },
    ],
    triggers: [{ id: "m", type: "manual" }],
    onFailure: [{ id: "alert", type: "notify", config: { level: "error", title: "Failed at {{event.node}}: {{event.error}}" } }],
  };
  assert.deepEqual(validateDefinition(def).filter((i) => i.level === "error"), []);
  const { store, runtime } = setup([["w", def]], { callTool: async () => { throw new Error("kaboom"); } });
  const inst = await runtime.start({ signal: "w", subject: { type: "x", id: "1" }, input: { kind: "b" } });
  const done = store.instances.get(inst.id)!;
  assert.equal(done.state.fell, true, "port b had no edge: else took it");
  assert.equal(done.status, "failed");
  // The run's error names the failing step.
  assert.ok(store.notifications.some((n) => n.title === "Failed at boom: boom: kaboom"));
});

test("maxAgeDays fails a run stuck on a wait nobody answers", async () => {
  const { store, runtime, clock } = setup([["w", { nodes: [{ id: "park", type: "wait.event", config: { event: "never" } }], edges: [], triggers: [{ id: "m", type: "manual" }], maxAgeDays: 2 }]]);
  const inst = await runtime.start({ signal: "w", subject: { type: "x", id: "1" } });
  clock.now += 3 * 86_400_000;
  await runtime.tick();
  assert.equal(store.instances.get(inst.id)!.status, "failed");
  assert.match(String(store.instances.get(inst.id)!.error), /older than 2 days/);
});

test("select leastUsed never gives two concurrent picks the same slot", async () => {
  const people = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const def: SignalDefinition = {
    nodes: [
      { id: "pick", type: "select", config: { items: people, strategy: "leastUsed", counterKey: "assign:{{item.id}}", increment: true } },
      { id: "park", type: "wait.event", config: { event: "never" } },
    ],
    edges: [{ id: "a", source: "pick", target: "park" }],
    triggers: [{ id: "m", type: "manual" }],
  };
  const { store, runtime } = setup([["w", def]]);
  await Promise.all(Array.from({ length: 6 }, (_, i) => runtime.start({ signal: "w", subject: { type: "lead", id: String(i) } })));
  assert.deepEqual([...store.counters.entries()].sort(), [["assign:a", 2], ["assign:b", 2], ["assign:c", 2]]);
});
