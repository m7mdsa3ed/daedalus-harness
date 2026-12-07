import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../../src/signals/memoryStore.js";
import { SignalRuntime, type RuntimeAdapters } from "../../src/signals/runtime.js";
import type { SignalDefinition } from "../../src/signals/types.js";
import { sleep, unused } from "./helpers/harness.js";

/** Operations (mawared docs/signal-engine-v2-plan.md, WS11): bounded concurrent scheduler, step timeouts, retention. */

const SLOW: SignalDefinition = {
  nodes: [
    { id: "wait", type: "wait", config: { minutes: 1 } },
    { id: "slow", type: "tool", config: { server: "s", tool: "hang", args: {} } },
    { id: "end", type: "end", config: {} },
  ],
  edges: [
    { id: "a", source: "wait", target: "slow" },
    { id: "b", source: "slow", target: "end" },
  ],
  triggers: [{ id: "m", type: "manual" }],
};

const QUICK: SignalDefinition = {
  nodes: [
    { id: "wait", type: "wait", config: { minutes: 1 } },
    { id: "ping", type: "tool", config: { server: "s", tool: "ping", args: {} } },
    { id: "end", type: "end", config: {} },
  ],
  edges: [
    { id: "a", source: "wait", target: "ping" },
    { id: "b", source: "ping", target: "end" },
  ],
  triggers: [{ id: "m", type: "manual" }],
};

function setup(hangMs: number) {
  const store = new MemoryStore();
  store.addSignal({ id: "1", slug: "slow", name: "slow", status: "active", settings: {}, activeVersionId: "v1" }, { id: "v1", signalId: "1", version: 1, definition: SLOW });
  store.addSignal({ id: "2", slug: "quick", name: "quick", status: "active", settings: {}, activeVersionId: "v2" }, { id: "v2", signalId: "2", version: 1, definition: QUICK });
  const clock = { now: 1_000_000 };
  const pinged: number[] = [];
  const adapters: RuntimeAdapters = {
    async callTool(_server, tool) {
      if (tool === "hang") await sleep(hangMs);
      else pinged.push(Date.now());
      return { ok: true };
    },
    generate: unused,
    classify: unused,
    http: unused,
  };
  const runtime = new SignalRuntime(store, adapters, () => clock.now);
  return { store, runtime, clock, pinged };
}

test("a hanging step does not delay another run's timer", async () => {
  const h = setup(1_500);
  const slow = await h.runtime.start({ signal: "slow", subject: { type: "x", id: "1" } });
  const quick = await h.runtime.start({ signal: "quick", subject: { type: "x", id: "2" } });
  h.clock.now += 61_000;
  const started = Date.now();
  const pass = h.runtime.tick(10, 4);
  // The quick run's step ran while the slow one still hangs.
  for (let i = 0; i < 50 && h.pinged.length === 0; i++) await sleep(10);
  assert.equal(h.pinged.length, 1);
  assert.ok(h.pinged[0] - started < 1_000, "the quick run did not wait for the slow step");
  assert.equal((await h.store.getInstance(quick.id))!.status, "completed");
  await pass;
  assert.equal((await h.store.getInstance(slow.id))!.status, "completed");
});

test("a step over its timeout fails (and onError / retry apply)", async () => {
  const h = setup(5_000);
  h.store.versions.get("v1")!.definition = {
    ...SLOW,
    nodes: SLOW.nodes.map((n) => (n.id === "slow" ? { ...n, timeoutSeconds: 0.2, onError: "continue" as const } : n)),
    edges: [...SLOW.edges, { id: "c", source: "slow", sourcePort: "error", target: "end" }],
  };
  const slow = await h.runtime.start({ signal: "slow", subject: { type: "x", id: "1" } });
  h.clock.now += 61_000;
  await h.runtime.tick(10);
  const after = (await h.store.getInstance(slow.id))!;
  assert.equal(after.status, "completed");
  assert.match(String((after.context.outputs.slow as { error: string }).error), /timed out/);
  assert.equal(h.runtime.metrics.stepTimeouts, 1);
});

test("retention deletes ended runs, logs and idle counters past their window, never active runs", async () => {
  const h = setup(0);
  const day = 86_400_000;
  const old = await h.runtime.start({ signal: "quick", subject: { type: "x", id: "old" } });
  h.clock.now += 61_000;
  await h.runtime.tick(10);
  assert.equal((await h.store.getInstance(old.id))!.status, "completed");
  await h.store.incrementCounter("calls:2026-11-01", 1, h.clock.now);
  await h.store.notify({ signalId: "1", instanceId: old.id, level: "info", title: "old", body: "" }, h.clock.now);

  h.clock.now += 40 * day;
  const active = await h.runtime.start({ signal: "slow", subject: { type: "x", id: "active" } });
  await h.store.incrementCounter("calls:today", 1, h.clock.now);
  const pruned = await h.runtime.prune();
  assert.equal(pruned.instances, 1);
  assert.ok(pruned.events > 0);
  assert.equal(pruned.counters, 1);
  assert.equal(pruned.notifications, 1);
  assert.equal(await h.store.getInstance(old.id), null);
  assert.equal(h.store.events.some((e) => e.instanceId === old.id), false);
  assert.notEqual(await h.store.getInstance(active.id), null);
  assert.equal(h.store.counters.get("calls:today"), 1);
});
