import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../../src/signals/memoryStore.js";
import { SignalRuntime, type RuntimeAdapters } from "../../src/signals/runtime.js";
import type { TriggerDef, SignalDefinition } from "../../src/signals/types.js";
import { registerEvent } from "../../src/signals/events.js";

// Claim delivery is a property of an event's registration. The harness ships
// none (every platform event is broadcast); register two, as a pack would.
registerEvent({ name: "intake.request", description: "test: a claimed sync event", delivery: "claim", owner: "any", fields: [] });
registerEvent({ name: "pr.updated", description: "test: a claimed async event", delivery: "claim", owner: "any", fields: [] });

const unused = () => {
  throw new Error("not used in this test");
};
const adapters: RuntimeAdapters = { callTool: unused, generate: unused, classify: unused, http: unused };

type Trigger = Extract<TriggerDef, { type: "event" }>;

/** Responds with `answer` to intake.request, then parks so the instance stays active. */
function answering(answer: string, trigger: Partial<Trigger> = {}): SignalDefinition {
  return {
    nodes: [
      { id: "respond", type: "respond", config: { value: { action: "take", by: answer } } },
      { id: "hold", type: "wait.event", config: { event: "intake.closed" } },
    ],
    edges: [{ id: "a", source: "respond", target: "hold" }],
    triggers: [{ id: "in", type: "event", event: "intake.request", subject: { type: "user", id: "=event.callerId" }, sync: true, onExisting: "parallel", ...trigger }],
  };
}

/** Parks on start: lets a test see how many instances an event burst created. */
const PARKING: SignalDefinition = {
  nodes: [{ id: "hold", type: "wait.event", config: { event: "pr.never" } }],
  edges: [],
  triggers: [{ id: "msg", type: "event", event: "pr.updated", subject: { type: "pr", id: "=event.from" } }],
};

function setup(defs: Array<[string, SignalDefinition]>) {
  const store = new MemoryStore();
  defs.forEach(([slug, definition], i) => {
    const id = i + 1;
    store.addSignal({ id: String(id), slug, name: slug, status: "active", settings: {}, activeVersionId: `v${id}` }, { id: `v${id}`, signalId: String(id), version: 1, definition });
  });
  return { store, runtime: new SignalRuntime(store, adapters, () => 1_000) };
}

const inbound = { name: "intake.request", subject: { type: "pr", id: "+201001112233" }, payload: { callerId: "+201001112233" } };

test("only the first sync trigger to respond answers an event; later sync triggers do not start", async () => {
  const { store, runtime } = setup([
    ["first", answering("first-agent")],
    ["second", answering("second-agent")],
  ]);
  const res = await runtime.emit(inbound);
  assert.equal(res.responses.length, 1);
  assert.deepEqual(res.responses[0].response, { action: "take", by: "first-agent" });
  assert.equal(res.started.length, 1);
  assert.deepEqual([...store.instances.values()].map((i) => i.signalSlug), ["first"]);
});

test("trigger priority decides which signal answers, regardless of signal order", async () => {
  const { runtime } = setup([
    ["low", answering("low-agent")],
    ["high", answering("high-agent", { priority: 10 })],
  ]);
  const res = await runtime.emit(inbound);
  assert.deepEqual(res.responses.map((r) => r.response), [{ action: "take", by: "high-agent" }]);
});

test("a sync trigger that does not respond leaves the event to the next one", async () => {
  const silent: SignalDefinition = {
    nodes: [{ id: "hold", type: "wait.event", config: { event: "intake.closed" } }],
    edges: [],
    triggers: [{ id: "in", type: "event", event: "intake.request", subject: { type: "user", id: "=event.callerId" }, sync: true, priority: 5 }],
  };
  const { runtime } = setup([
    ["silent", silent],
    ["answers", answering("agent")],
  ]);
  const res = await runtime.emit(inbound);
  assert.equal(res.started.length, 2);
  assert.deepEqual(res.responses.map((r) => r.response), [null, { action: "take", by: "agent" }]);
});

test("a claimed event reaches observing triggers only after it is handled", async () => {
  const observer = (observe: boolean): SignalDefinition => ({
    nodes: [{ id: "hold", type: "wait.event", config: { event: "intake.closed" } }],
    edges: [],
    triggers: [{ id: "in", type: "event", event: "intake.request", subject: { type: "user", id: "=event.callerId" }, observe }],
  });
  const { store, runtime } = setup([
    ["answers", answering("agent", { priority: 1 })],
    ["also-answers", answering("other")],
    ["observer", observer(true)],
    ["bystander", observer(false)],
  ]);
  const res = await runtime.emit(inbound);
  assert.equal(res.responses.length, 1);
  assert.deepEqual([...store.instances.values()].map((i) => i.signalSlug).sort(), ["answers", "observer"]);
});

test("pr.updated is claimed: two signals triggering on it produce one handler", async () => {
  const replying = (slug: string): SignalDefinition => ({
    nodes: [{ id: "hold", type: "wait.event", config: { event: "never" } }],
    edges: [],
    triggers: [{ id: "m", type: "event", event: "pr.updated", subject: { type: "pr", id: "=event.from" }, priority: slug === "high" ? 5 : 0 }],
  });
  const { store, runtime } = setup([["low", replying("low")], ["high", replying("high")]]);
  const msg = { name: "pr.updated", subject: { type: "pr", id: "+1" }, payload: { from: "+1", text: "hi" } };
  await runtime.emit(msg);
  assert.deepEqual([...store.instances.values()].map((i) => i.signalSlug), ["high"]);
});

test("platform events cannot be raised from outside, and payloads are checked", async () => {
  const { externalEmitProblem } = await import("../../src/signals/events.js");
  assert.match(String(externalEmitProblem("turn.completed", {})), /platform event/);
  assert.match(String(externalEmitProblem("thread.whatever", {})), /platform event/);
  assert.equal(externalEmitProblem("deploy.finished", {}), null);
  assert.equal(externalEmitProblem("crm.deal_won", { id: 1 }), null);
  const { runtime } = setup([]);
  await assert.rejects(runtime.emit({ name: "turn.completed", payload: { nope: true } }, { kind: "api" }), /Invalid payload/);
});

test("a burst of events for one subject starts one instance", async () => {
  const { store, runtime } = setup([["conversation", PARKING]]);
  const event = { name: "pr.updated", subject: { type: "pr", id: "+201001112233" }, payload: { from: "+201001112233" } };
  const results = await Promise.all(Array.from({ length: 5 }, () => runtime.emit(event)));
  assert.equal(results.flatMap((r) => r.started).length, 1);
  assert.equal(store.instances.size, 1);
});

test("different subjects in a burst each get their own instance", async () => {
  const { store, runtime } = setup([["conversation", PARKING]]);
  const numbers = ["+201000000001", "+201000000002", "+201000000003"];
  await Promise.all(numbers.flatMap((n) => [n, n].map((from) => runtime.emit({ name: "pr.updated", subject: { type: "pr", id: from }, payload: { from } }))));
  assert.deepEqual([...store.instances.values()].map((i) => i.subjectId).sort(), numbers);
});

test("restart under a burst still leaves exactly one active instance", async () => {
  const restarting: SignalDefinition = { ...PARKING, triggers: [{ ...(PARKING.triggers[0] as Trigger), onExisting: "restart" }] };
  const { store, runtime } = setup([["conversation", restarting]]);
  const event = { name: "pr.updated", subject: { type: "pr", id: "+201001112233" }, payload: { from: "+201001112233" } };
  await Promise.all(Array.from({ length: 4 }, () => runtime.emit(event)));
  const active = [...store.instances.values()].filter((i) => i.status === "waiting" || i.status === "running");
  assert.equal(active.length, 1);
  assert.equal(store.instances.size, 4);
});
