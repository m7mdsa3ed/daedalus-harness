import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../../src/signals/memoryStore.js";
import { SignalRuntime } from "../../src/signals/runtime.js";
import type { SignalDefinition, SignalStatus } from "../../src/signals/types.js";
import { sleep, withRuntime } from "./helpers/harness.js";

/**
 * Execution core (mawared docs/signal-engine-v2-plan.md, findings R1-R6 and C1-C9).
 * Each test drives the real runtime with slow adapters so steps overlap.
 */


function setup(def: SignalDefinition, opts: { status?: SignalStatus; toolMs?: number; clock?: { now: number }; extra?: Array<[string, SignalDefinition]> } = {}) {
  const store = new MemoryStore();
  store.addSignal({ id: "1", slug: "w", name: "w", status: opts.status ?? "active", settings: {}, activeVersionId: "v1" }, { id: "v1", signalId: "1", version: 1, definition: def });
  (opts.extra ?? []).forEach(([slug, d], i) => {
    const id = i + 2;
    store.addSignal({ id: String(id), slug, name: slug, status: "active", settings: {}, activeVersionId: `v${id}` }, { id: `v${id}`, signalId: String(id), version: 1, definition: d });
  });
  return withRuntime(store, opts);
}

const MESSAGE = { name: "pr.updated", subject: { type: "pr", id: "+1" }, payload: { from: "+1" } };

test("T-R1: two events close together run the step once each, in order, with no lost update", async () => {
  const { store, runtime, calls } = setup({
    nodes: [
      { id: "hold", type: "wait.event", config: { event: "pr.updated" } },
      { id: "slow", type: "tool", config: { server: "x", tool: "t", args: { n: "=state.n ?? 0" } } },
      { id: "count", type: "set", config: { ops: [{ path: "n", op: "inc", value: 1 }] } },
    ],
    edges: [
      { id: "a", source: "hold", target: "slow" },
      { id: "b", source: "slow", target: "count" },
      { id: "c", source: "count", target: "hold" },
    ],
    triggers: [{ id: "m", type: "event", event: "pr.updated", subject: { type: "pr", id: "=event.from" }, onExisting: "signal", entry: "hold" }],
  });
  await runtime.emit(MESSAGE);
  const p1 = runtime.emit(MESSAGE);
  await sleep(10);
  const p2 = runtime.emit(MESSAGE);
  await Promise.all([p1, p2]);
  const inst = [...store.instances.values()][0];
  assert.equal(calls.length, 2, "one step per message");
  assert.deepEqual(calls.map((c) => c.n), [0, 1], "the second message saw the first one's state");
  assert.equal(inst.state.n, 2);
  assert.equal(inst.status, "waiting");
  assert.equal(store.mail.length, 0);
});

test("T-R2: an interrupt raised by the run's own step jumps the run; the jump is not overwritten", async () => {
  const { store, runtime } = setup({
    nodes: [
      { id: "emit", type: "emit", config: { event: "x", subject: { type: "s", id: "1" } } },
      { id: "after", type: "set", config: { ops: [{ path: "after", value: true }] } },
      { id: "parkA", type: "wait.event", config: { event: "neverA" } },
      { id: "jumped", type: "set", config: { ops: [{ path: "jumped", value: true }] } },
      { id: "parkB", type: "wait.event", config: { event: "neverB" } },
    ],
    edges: [
      { id: "a", source: "emit", target: "after" },
      { id: "b", source: "after", target: "parkA" },
      { id: "c", source: "jumped", target: "parkB" },
    ],
    triggers: [{ id: "m", type: "manual", entry: "emit" }],
    interrupts: [{ id: "i", event: "x", action: "goto", goto: "jumped" }],
  });
  const started = await runtime.start({ signal: "w", subject: { type: "s", id: "1" } });
  const inst = store.instances.get(started.id)!;
  assert.equal(inst.state.jumped, true);
  assert.equal(inst.state.after, undefined, "the step after the emit was skipped by the jump");
  assert.equal(inst.wait?.kind === "event" && inst.wait.event, "neverB");
});

test("T-R3: cancel during a running step stays cancelled; the step's result is not saved over it", async () => {
  const { store, runtime } = setup(
    {
      nodes: [
        { id: "slow", type: "tool", config: { server: "x", tool: "t", args: {} } },
        { id: "park", type: "wait.event", config: { event: "never" } },
      ],
      edges: [{ id: "a", source: "slow", target: "park" }],
      triggers: [{ id: "m", type: "manual" }],
    },
    { toolMs: 60 },
  );
  const p = runtime.start({ signal: "w", subject: { type: "s", id: "1" } });
  await sleep(15);
  const id = [...store.instances.keys()][0];
  await runtime.cancel(id, "operator");
  await p;
  const inst = store.instances.get(id)!;
  assert.equal(inst.status, "cancelled");
  assert.equal(inst.error, "operator");
  assert.equal(store.mail.length, 0);
});

test("T-R4: resource queues serve the lowest priority first", async () => {
  const { store, runtime, clock } = setup({
    nodes: [
      { id: "acq", type: "resource.acquire", config: { resource: "line", priority: "=input.p" } },
      { id: "park", type: "wait.event", config: { event: "never" } },
    ],
    edges: [{ id: "a", source: "acq", target: "park" }],
    triggers: [{ id: "m", type: "manual" }],
  });
  const a = await runtime.start({ signal: "w", subject: { type: "s", id: "A" }, input: { p: 5 } });
  clock.now += 10;
  const b = await runtime.start({ signal: "w", subject: { type: "s", id: "B" }, input: { p: 9 } });
  clock.now += 10;
  const c = await runtime.start({ signal: "w", subject: { type: "s", id: "C" }, input: { p: 1 } });
  assert.deepEqual(await store.holders("line"), [a.id]);
  assert.deepEqual(store.instances.get(b.id)!.priority, [9]);
  await runtime.cancel(a.id, "free the line");
  assert.deepEqual(await store.holders("line"), [c.id]);
  assert.equal(store.instances.get(c.id)!.currentNode, "park");
});

test("T-R5: a paused signal holds timers and parked starts; resuming lets them run", async () => {
  const { store, runtime, clock } = setup({
    nodes: [
      { id: "wait", type: "wait", config: { minutes: 1 } },
      { id: "mark", type: "set", config: { ops: [{ path: "fired", value: true }] } },
      { id: "park", type: "wait.event", config: { event: "never" } },
    ],
    edges: [
      { id: "a", source: "wait", target: "mark" },
      { id: "b", source: "mark", target: "park" },
    ],
    triggers: [{ id: "m", type: "manual" }],
  });
  const i = await runtime.start({ signal: "w", subject: { type: "s", id: "1" } });
  store.signals.get("1")!.status = "paused";
  const j = await runtime.start({ signal: "w", subject: { type: "s", id: "2" } });
  clock.now += 120_000;
  const counts = [await runtime.tick(), await runtime.tick()];
  assert.deepEqual(counts, [0, 0], "paused runs are not due");
  assert.equal(store.instances.get(i.id)!.state.fired, undefined);
  assert.equal(store.instances.get(j.id)!.currentNode, "wait");
  store.signals.get("1")!.status = "active";
  await runtime.tick();
  assert.equal(store.instances.get(i.id)!.state.fired, true);
  assert.equal(store.instances.get(j.id)!.wait?.kind, "timer", "the parked start entered and is on its own timer now");
});

test("T-R5: an event for a paused signal's run is queued but does not count as handled", async () => {
  const { store, runtime } = setup({
    nodes: [{ id: "hold", type: "wait.event", config: { event: "pr.updated" } }],
    edges: [],
    triggers: [{ id: "m", type: "event", event: "pr.updated", subject: { type: "pr", id: "=event.from" }, onExisting: "signal", entry: "hold" }],
  });
  await runtime.emit(MESSAGE);
  store.signals.get("1")!.status = "paused";
  const res = await runtime.emit(MESSAGE, { kind: "system" }, { requireHandler: true });
  assert.equal(res.unhandled, true);
  assert.equal(store.mail.length, 1, "kept for when the signal resumes");
});

test("T-R6: a run left running by a dead process is recovered and its events answered", async () => {
  const { store, runtime, calls } = setup({
    nodes: [
      { id: "slow", type: "tool", config: { server: "x", tool: "t", args: {} } },
      { id: "park", type: "wait.event", config: { event: "pr.updated" } },
    ],
    edges: [
      { id: "a", source: "slow", target: "park" },
      { id: "b", source: "park", target: "slow" },
    ],
    triggers: [{ id: "m", type: "event", event: "pr.updated", subject: { type: "pr", id: "=event.from" }, onExisting: "signal", entry: "slow" }],
  });
  await runtime.emit(MESSAGE);
  const id = [...store.instances.keys()][0];
  // What the database holds when the process died in the middle of "slow".
  const row = store.instances.get(id)!;
  Object.assign(row, { status: "running", wait: null, nextRunAt: null, currentNode: "slow" });
  row.context.pending = null;
  calls.length = 0;
  // The next event for the contact takes the run over: the step replays, then the message is answered.
  const res = await runtime.emit(MESSAGE, { kind: "system" }, { requireHandler: true });
  assert.equal(res.unhandled, undefined);
  const after = store.instances.get(id)!;
  assert.equal(after.status, "waiting");
  assert.equal(calls.length, 2, "the interrupted step replayed, then the queued message ran it again");
  assert.equal(store.mail.length, 0);
  assert.ok(store.events.some((e) => e.instanceId === id && e.type === "recovered"));
});

test("T-R6: the scheduler recovers a stuck run nothing else would wake", async () => {
  const { store, runtime, calls } = setup({
    nodes: [
      { id: "slow", type: "tool", config: { server: "x", tool: "t", args: {} } },
      { id: "park", type: "wait.event", config: { event: "never" } },
    ],
    edges: [{ id: "a", source: "slow", target: "park" }],
    triggers: [{ id: "m", type: "manual" }],
  });
  const inst = await runtime.start({ signal: "w", subject: { type: "s", id: "1" } });
  Object.assign(store.instances.get(inst.id)!, { status: "running", wait: null, nextRunAt: null, currentNode: "slow" });
  calls.length = 0;
  assert.equal(await runtime.tick(), 1);
  assert.equal(store.instances.get(inst.id)!.currentNode, "park");
  assert.equal(calls.length, 1);
});

test("recovery gives up after repeated crashes at the same step", async () => {
  const { store, runtime } = setup({
    nodes: [{ id: "park", type: "wait.event", config: { event: "never" } }],
    edges: [],
    triggers: [{ id: "m", type: "manual" }],
  });
  const inst = await runtime.start({ signal: "w", subject: { type: "s", id: "1" } });
  const row = store.instances.get(inst.id)!;
  Object.assign(row, { status: "running", wait: null, currentNode: "park" });
  row.context.recoveries = 3;
  await runtime.tick();
  assert.equal(store.instances.get(inst.id)!.status, "failed");
  assert.equal(store.notifications.length, 1);
});

test("kill and restart: a new runtime on the same store loses no event and repeats no side effect", async () => {
  const def: SignalDefinition = {
    nodes: [
      { id: "hold", type: "wait.event", config: { event: "pr.updated" } },
      { id: "write", type: "tool", config: { server: "crm", tool: "save", args: {}, sideEffect: true } },
      { id: "slow", type: "tool", config: { server: "x", tool: "t", args: {} } },
    ],
    edges: [
      { id: "a", source: "hold", target: "write" },
      { id: "b", source: "write", target: "slow" },
      { id: "c", source: "slow", target: "hold" },
    ],
    triggers: [{ id: "m", type: "event", event: "pr.updated", subject: { type: "pr", id: "=event.from" }, onExisting: "signal", entry: "hold" }],
  };
  const first = setup(def);
  // "save" is quick, "t" slow: the crash comes after the write was recorded.
  first.adapters.callTool = async (_s, tool) => {
    await sleep(tool === "t" ? 200 : 1);
    return { ok: true };
  };
  await first.runtime.emit(MESSAGE);
  // The second message is mid-"slow" (after the write) when the process dies.
  void first.runtime.emit(MESSAGE).catch(() => {});
  await sleep(50);
  // The dead process stops: its lease expires. A new process starts on the same database.
  first.clock.now += 10 * 60_000;
  const calls: Array<Record<string, unknown>> = [];
  const second = new SignalRuntime(first.store, { ...first.adapters, callTool: async (_s, tool) => (calls.push({ tool }), { ok: true }) }, () => first.clock.now);
  await second.tick();
  const third = second.emit(MESSAGE);
  await third;
  const inst = [...first.store.instances.values()][0];
  assert.equal(inst.status, "waiting");
  assert.equal(inst.currentNode, "hold");
  // Replay: "write" was recorded (outbox), so only "slow" reran; then the third message ran both.
  assert.deepEqual(calls.map((c) => c.tool), ["t", "save", "t"]);
  await sleep(250);
});

test("an effect interrupted before its result was recorded fails the step instead of repeating", async () => {
  const { store, runtime } = setup({
    nodes: [{ id: "write", type: "tool", config: { server: "crm", tool: "save", args: {}, sideEffect: true } }],
    edges: [],
    triggers: [{ id: "m", type: "manual" }],
  });
  const inst = await runtime.start({ signal: "w", subject: { type: "s", id: "1" }, runNow: false });
  await store.putOutbox(`${inst.id}:write:1`, inst.id, "pending", null, 0);
  await runtime.tick();
  const after = store.instances.get(inst.id)!;
  assert.equal(after.status, "failed");
  assert.match(String(after.error), /interrupted before its result was recorded/);
});

test("C4: one active run per subject holds across start paths", async () => {
  const { runtime } = setup({
    nodes: [{ id: "park", type: "wait.event", config: { event: "never" } }],
    edges: [],
    triggers: [{ id: "m", type: "event", event: "lead.new", subject: { type: "lead", id: "=event.id" } }],
  });
  await runtime.emit({ name: "lead.new", payload: { id: "7" } });
  const viaPoll = await runtime.startForTrigger((await runtime.store.getSignal("1"))!, { id: "p", type: "poll", everyMinutes: 1, source: { server: "s", tool: "t" }, items: "result", subject: { type: "lead", id: "=item.id" } }, { type: "lead", id: "7" }, null);
  assert.equal(viaPoll, null);
  await assert.rejects(runtime.start({ signal: "w", subject: { type: "lead", id: "7" }, exclusive: true }), /already exists/);
});

test("C6: a fired follow-up that waited in the inbox is dropped when its cancelOn event arrives", async () => {
  const clock = { now: 1_000_000 };
  const { store, runtime } = setup(
    {
      nodes: [
        { id: "plan", type: "schedule.add", config: { action: "follow_up", in: 1, cancelOn: ["pr.updated"] } },
        { id: "slow", type: "tool", config: { server: "x", tool: "t", args: {} } },
        { id: "wait", type: "wait.event", config: { event: "pr.updated", schedule: true } },
        { id: "due", type: "set", config: { ops: [{ path: "followUps", op: "inc", value: 1 }] } },
        { id: "msg", type: "set", config: { ops: [{ path: "messages", op: "inc", value: 1 }] } },
      ],
      edges: [
        { id: "a", source: "plan", target: "wait" },
        { id: "b", source: "wait", target: "msg" },
        { id: "c", source: "wait", sourcePort: "due", target: "due" },
        { id: "d", source: "msg", target: "slow" },
        { id: "e", source: "slow", target: "wait" },
        { id: "f", source: "due", target: "wait" },
      ],
      triggers: [
        { id: "m", type: "manual", entry: "plan" },
        { id: "msg", type: "event", event: "pr.updated", subject: { type: "pr", id: "=event.from" }, onExisting: "signal", entry: "plan" },
      ],
      // Other work keeps the run busy (not a message, which would cancel the job before it fires).
      interrupts: [{ id: "work", event: "work", action: "goto", goto: "slow" }],
    },
    { clock, toolMs: 60 },
  );
  const { id } = await runtime.start({ signal: "w", subject: MESSAGE.subject });
  clock.now += 2 * 60_000;
  const busy = runtime.emit({ name: "work", subject: MESSAGE.subject });
  await sleep(10);
  await runtime.fireDueJobs();
  assert.equal(store.schedule[0].status, "done", "fired while the run was busy");
  assert.equal(store.mail.filter((m) => m.name === "schedule.due").length, 1, "the fired job waits in the inbox");
  await runtime.emit(MESSAGE);
  await busy;
  await sleep(150);
  await runtime.tick();
  const inst = store.instances.get(id)!;
  assert.equal(inst.state.followUps, undefined, "the stale follow-up never ran");
  assert.equal(store.schedule[0].status, "cancelled");
  assert.equal(store.schedule[0].error, "event:pr.updated");
});

test("C9: cancelling a parent cancels its waiting child; a detached child keeps running", async () => {
  const child: SignalDefinition = { nodes: [{ id: "park", type: "wait.event", config: { event: "never" } }], edges: [], triggers: [{ id: "m", type: "manual" }] };
  const { store, runtime } = setup(
    {
      nodes: [
        { id: "spawn", type: "subflow", config: { signal: "child", wait: false } },
        { id: "park", type: "wait.event", config: { event: "never" } },
      ],
      edges: [{ id: "a", source: "spawn", target: "park" }],
      triggers: [{ id: "m", type: "manual" }],
    },
    { extra: [["child", child]] },
  );
  const parent = await runtime.start({ signal: "w", subject: { type: "s", id: "1" } });
  await runtime.tick();
  const kid = [...store.instances.values()].find((i) => i.parentId === parent.id)!;
  assert.equal(kid.status, "waiting");
  await runtime.cancel(parent.id, "stop");
  assert.equal(store.instances.get(kid.id)!.status, "cancelled");
});

test("C12: goto to a missing node is refused", async () => {
  const { runtime } = setup({ nodes: [{ id: "park", type: "wait.event", config: { event: "never" } }], edges: [], triggers: [{ id: "m", type: "manual" }] });
  const inst = await runtime.start({ signal: "w", subject: { type: "s", id: "1" } });
  await assert.rejects(runtime.interrupt(inst.id, "goto", "nope", { name: "manual.goto" }), /does not exist/);
});

test("a fenced save from a drive that lost its lease writes nothing", async () => {
  const store = new MemoryStore();
  const inst = { id: "i1", signalId: "1", signalSlug: "w", versionId: "v1", subjectType: "s", subjectId: "1", status: "waiting" as const, currentNode: "a", state: {}, context: { input: null, outputs: {}, visits: {}, retries: {}, last: null, event: null }, wait: null, nextRunAt: null, resource: null, priority: null, queuedAt: null, error: null, parentId: null, parentNodeId: null, createdAt: 0, updatedAt: 0, completedAt: null };
  await store.createInstance(inst, { owner: "a", until: 100 });
  assert.equal(await store.tryLock("i1", "b", 200, 50), false, "exclusive: a live lease blocks every other owner");
  assert.equal(await store.tryLock("i1", "a", 200, 50), false, "and its own owner too (no re-entry)");
  assert.equal(await store.tryLock("i1", "b", 300, 150), true, "an expired lease is free");
  assert.equal(await store.saveInstance({ ...inst, state: { stale: true } }, "a"), false);
  assert.equal((await store.getInstance("i1"))!.state.stale, undefined);
});
