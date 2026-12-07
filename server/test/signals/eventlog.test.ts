import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../../src/signals/memoryStore.js";
import { SignalRuntime, type RuntimeAdapters } from "../../src/signals/runtime.js";
import type { SignalDefinition } from "../../src/signals/types.js";

const unused = () => {
  throw new Error("not used in this test");
};
const adapters: RuntimeAdapters = { callTool: unused, generate: unused, classify: unused, http: unused };

/** "listener" starts on lead.ping and emits lead.pong (which nothing listens for). */
const LISTENER: SignalDefinition = {
  nodes: [
    { id: "pong", type: "emit", config: { event: "lead.pong", subject: '={ type: "lead", id: subject.id }', payload: { ok: true } } },
    { id: "end", type: "end", config: {} },
  ],
  edges: [{ id: "a", source: "pong", target: "end" }],
  triggers: [{ id: "ping", type: "event", event: "lead.ping", subject: { type: "lead", id: "=event.id" } }],
};

function setup() {
  const store = new MemoryStore();
  store.addSignal({ id: "1", slug: "listener", name: "listener", status: "active", settings: {}, activeVersionId: "v1" }, { id: "v1", signalId: "1", version: 1, definition: LISTENER });
  return { store, runtime: new SignalRuntime(store, adapters, () => 1_000) };
}

test("event log records every event with its source and what it reached", async () => {
  const { store, runtime } = setup();
  const res = await runtime.emit({ name: "lead.ping", subject: { type: "lead", id: "7" }, payload: { id: "7" } }, { kind: "api", origin: "user:1" });

  assert.equal(res.started.length, 1);
  assert.deepEqual(
    store.eventLog.map((e) => [e.name, e.source, e.origin]),
    // The signal's own emit completes (and is logged) before the outer event's row.
    [
      ["lead.pong", "signal", "listener/pong"],
      ["lead.ping", "api", "user:1"],
    ],
  );
  const [pong, ping] = store.eventLog;
  assert.deepEqual(ping.started, res.started);
  assert.equal(ping.subjectType, "lead");
  assert.equal(ping.subjectId, "7");
  assert.equal(ping.at, 1_000);
  // Nothing listens for lead.pong: logged with no deliveries, attributed to the emitting run.
  assert.deepEqual([pong.delivered, pong.started], [[], []]);
  assert.equal(pong.signalId, "1");
  assert.equal(pong.instanceId, res.started[0]);
});

test("event log defaults to system source and keeps unmatched events", async () => {
  const { store, runtime } = setup();
  await runtime.emit({ name: "build.failed", subject: { type: "pr", id: "+201000" }, payload: { number: "+201000" } });
  assert.equal(store.eventLog.length, 1);
  assert.equal(store.eventLog[0].source, "system");
  assert.deepEqual(store.eventLog[0].delivered, []);
  assert.equal(store.eventLog[0].error, null);
});

test("a failed delivery is logged with its error and still throws", async () => {
  const { store, runtime } = setup();
  store.listRunnableSignals = async () => {
    throw new Error("db down");
  };
  await assert.rejects(runtime.emit({ name: "lead.ping", payload: { id: "1" } }), /db down/);
  assert.equal(store.eventLog[0].error, "db down");
});
