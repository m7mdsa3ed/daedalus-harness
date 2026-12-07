import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../../src/signals/memoryStore.js";
import { SignalRuntime, type RuntimeAdapters } from "../../src/signals/runtime.js";
import type { StartAgentTurnInput, ThreadCapability } from "../../src/signals/capabilities.js";
import type { SignalDefinition } from "../../src/signals/types.js";
import { unused } from "./helpers/harness.js";

/** The live-thread cap: `agent.run` holds the capability's resource while its turn runs and queues on it beyond capacity. */

const DEF: SignalDefinition = {
  nodes: [
    { id: "turn", type: "agent.run", config: { prompt: "Do it", thread: "new" } },
    { id: "end", type: "end", config: {} },
  ],
  edges: [{ id: "a", source: "turn", target: "end", sourcePort: "completed" }],
  triggers: [{ id: "m", type: "manual" }],
};

function setup(capacity: number) {
  const store = new MemoryStore();
  store.addSignal({ id: "1", slug: "cap", name: "cap", status: "active", settings: {}, activeVersionId: "v1" }, { id: "v1", signalId: "1", version: 1, definition: DEF });
  store.setResource({ name: "signal:threads", capacity, paused: false });
  const started: StartAgentTurnInput[] = [];
  const thread: ThreadCapability = {
    resource: "signal:threads",
    async startTurn(input) {
      started.push(input);
      return { turnId: `t${started.length}`, sessionId: `s${started.length}` };
    },
  };
  const adapters: RuntimeAdapters = { callTool: unused, generate: unused, classify: unused, http: unused, capabilities: { thread } };
  const runtime = new SignalRuntime(store, adapters, () => 1_000_000);
  const complete = (turnId: string, instanceId: string) =>
    runtime.emit({ name: "turn.completed", key: turnId, instanceId, payload: { turnId, sessionId: "s", status: "completed", text: "ok", error: null } });
  return { store, runtime, started, complete };
}

test("a turn beyond the cap queues on signal:threads and starts when one ends", async () => {
  const { store, runtime, started, complete } = setup(1);
  const a = await runtime.start({ signal: "1", subject: { type: "x", id: "a" }, runNow: true });
  const b = await runtime.start({ signal: "1", subject: { type: "x", id: "b" }, runNow: true });
  assert.equal(started.length, 1, "only one turn started under capacity 1");
  assert.equal((await store.getInstance(b.id))?.wait?.kind, "resource");
  assert.deepEqual(await store.holders("signal:threads"), [a.id]);

  await complete("t1", a.id);
  assert.equal((await store.getInstance(a.id))?.status, "completed");
  assert.equal(started.length, 2, "the queued run took the freed slot");
  assert.deepEqual(await store.holders("signal:threads"), [b.id]);

  await complete("t2", b.id);
  assert.equal((await store.getInstance(b.id))?.status, "completed");
  assert.deepEqual(await store.holders("signal:threads"), []);
});

test("a turn that completes before its run parked is taken from the inbox", async () => {
  const store = new MemoryStore();
  store.addSignal({ id: "1", slug: "cap", name: "cap", status: "active", settings: {}, activeVersionId: "v1" }, { id: "v1", signalId: "1", version: 1, definition: DEF });
  let runtime!: SignalRuntime;
  const thread: ThreadCapability = {
    async startTurn(input) {
      // Report the turn before startTurn returns: the run is still mid-step.
      await runtime.emit({ name: "turn.completed", key: "early", instanceId: input.instanceId, payload: { turnId: "early", sessionId: "s", status: "completed", text: "fast", error: null } });
      return { turnId: "early", sessionId: "s" };
    },
  };
  runtime = new SignalRuntime(store, { callTool: unused, generate: unused, classify: unused, http: unused, capabilities: { thread } }, () => 1_000_000);
  const run = await runtime.start({ signal: "1", subject: { type: "x", id: "a" }, runNow: true });
  const done = await store.getInstance(run.id);
  assert.equal(done?.status, "completed");
  assert.equal((done?.context.outputs.turn as { text?: string })?.text, "fast");
});
