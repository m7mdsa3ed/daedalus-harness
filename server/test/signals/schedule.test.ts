import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../../src/signals/memoryStore.js";
import { SignalRuntime, type RuntimeAdapters } from "../../src/signals/runtime.js";
import { validateDefinition } from "../../src/signals/validate.js";
import type { ScheduleJob, SignalDefinition } from "../../src/signals/types.js";

const MIN = 60_000;
const T0 = Date.parse("2026-12-01T10:00:00Z");
const SUBJECT = { type: "lead", id: "42" };

/**
 * A run with no AI step and no session: plans a reminder, then waits for a
 * customer message or a due job; silence past 30 minutes ends it, unless a job
 * is pending.
 */
function loopDefinition(add: Record<string, unknown>, due: { type: string; config: Record<string, unknown> } = { type: "set", config: { ops: [{ op: "append", path: "state.fired", value: "=event.action" }] } }): SignalDefinition {
  return {
    nodes: [
      { id: "plan", type: "schedule.add", config: add },
      { id: "wait", type: "wait.event", config: { event: "pr.updated", timeoutMinutes: 30, schedule: true } },
      { id: "onMessage", type: "set", config: { ops: [{ op: "inc", path: "state.messages", value: 1 }] } },
      { id: "handle", ...due },
      { id: "done", type: "schedule.done", config: {} },
      { id: "end", type: "end", config: { status: "completed" } },
    ],
    edges: [
      { id: "e1", source: "plan", target: "wait" },
      { id: "e1r", source: "plan", sourcePort: "rejected", target: "end" },
      { id: "e2", source: "wait", target: "onMessage" },
      { id: "e3", source: "wait", sourcePort: "due", target: "handle" },
      { id: "e4", source: "wait", sourcePort: "timeout", target: "end" },
      { id: "e5", source: "onMessage", target: "wait" },
      { id: "e6", source: "handle", target: "done" },
      { id: "e7", source: "done", target: "wait" },
    ],
    triggers: [{ id: "manual", type: "manual", entry: "plan" }],
  };
}

function setup(definition: SignalDefinition, adapterOverrides: Partial<RuntimeAdapters> = {}) {
  const store = new MemoryStore();
  store.addSignal({ id: "1", slug: "sched", name: "sched", status: "active", settings: {}, activeVersionId: "v1" }, { id: "v1", signalId: "1", version: 1, definition });
  const unused = () => {
    throw new Error("unused");
  };
  const adapters: RuntimeAdapters = { callTool: unused, generate: unused, classify: unused, http: unused, ...adapterOverrides };
  const clock = { now: T0 };
  const runtime = new SignalRuntime(store, adapters, () => clock.now);
  const at = async (ms: number) => {
    clock.now = ms;
    await runtime.tick(100);
  };
  const message = () => runtime.emit({ name: "pr.updated", subject: SUBJECT, payload: { text: "hi" } });
  return { store, runtime, clock, at, message };
}

const jobs = (store: MemoryStore, instanceId: string) => store.listScheduleJobs(instanceId);

test("schedule steps validate; a missing time or filter is an error", () => {
  assert.deepEqual(validateDefinition(loopDefinition({ action: "reminder", in: 60 })).filter((i) => i.level === "error"), []);
  const bad = validateDefinition({
    nodes: [
      { id: "a", type: "schedule.add", config: { action: "x" } },
      { id: "b", type: "schedule.add", config: { action: "x", at: "not a time" } },
      { id: "c", type: "schedule.cancel", config: {} },
    ],
    edges: [],
    triggers: [{ id: "m", type: "manual", entry: "a" }],
  }).filter((i) => i.level === "error");
  assert.equal(bad.length, 3);
});

test("store: a job with the same instance + key replaces the pending one", async () => {
  const store = new MemoryStore();
  const job = (id: string, at: number, key: string | null): ScheduleJob => ({
    id, instanceId: "i1", signalId: "1", at, action: "follow_up", data: null, key, cancelOn: [], source: "signal", nodeId: null, status: "pending", createdAt: T0, firedAt: null, cancelledAt: null, error: null,
  });
  await store.addScheduleJob(job("a", T0 + 60 * MIN, "followup"));
  const second = await store.addScheduleJob(job("b", T0 + 120 * MIN, "followup"));
  await store.addScheduleJob(job("c", T0 + 30 * MIN, null));
  assert.deepEqual(second.replaced.map((j) => j.id), ["a"]);
  const all = await store.listScheduleJobs("i1");
  assert.deepEqual(all.map((j) => [j.id, j.status]), [["c", "pending"], ["a", "cancelled"], ["b", "pending"]]);
  assert.equal(all.find((j) => j.id === "a")?.error, "replaced");
  assert.equal((await store.nextScheduleJob("i1"))?.id, "c");
  assert.equal((await store.nextScheduleJob("i1", "nothing")), null);
  assert.deepEqual((await store.claimDueScheduleJobs(T0 + 60 * MIN, 10)).map((j) => j.id), ["c"]);
  assert.deepEqual(await store.claimDueScheduleJobs(T0 + 60 * MIN, 10), [], "a claimed job is not claimed twice");
  assert.deepEqual(await store.cancelScheduleJobs("i1", {}, "x", T0), [], "an empty filter cancels nothing");
});

test("key replace through the node: re-planning keeps one pending job", async () => {
  const def = loopDefinition({ action: "reminder", in: 60, key: "r" });
  const { store, runtime, at, message } = setup(def);
  const inst = await runtime.start({ signal: "sched", subject: SUBJECT });
  // A message loops back through onMessage -> wait (no re-plan); re-run the plan step via goto.
  await message();
  await runtime.interrupt(inst.id, "goto", "plan", { name: "replan" });
  const list = await jobs(store, inst.id);
  assert.equal(list.filter((j) => j.status === "pending").length, 1);
  assert.equal(list.filter((j) => j.error === "replaced").length, 1);
  await at(T0 + 61 * MIN);
  assert.deepEqual((await store.getInstance(inst.id))?.state.fired, ["reminder"]);
});

test("schedule.add rejects past and invalid times", async () => {
  for (const add of [{ action: "x", at: new Date(T0 - MIN).toISOString() }, { action: "x", at: "=\"tomorrow-ish\"" }, { action: "x", in: -5 }]) {
    const { runtime, store } = setup(loopDefinition(add));
    const inst = await runtime.start({ signal: "sched", subject: SUBJECT });
    assert.equal(inst.status, "completed", JSON.stringify(add));
    assert.equal(inst.context.outputs.plan && (inst.context.outputs.plan as { reason?: string }).reason !== undefined, true);
    assert.deepEqual(await jobs(store, inst.id), []);
  }
});

test("ordering: the wait wakes for the earliest job; a message before it is answered and cancels per cancelOn", async () => {
  const def = loopDefinition({ action: "follow_up", in: 120, cancelOn: ["pr.updated"] });
  // A second job without cancelOn, earlier, added from a set-up step.
  def.nodes.unshift({ id: "first", type: "schedule.add", config: { action: "reminder", at: new Date(T0 + 60 * MIN).toISOString() } });
  def.edges.push({ id: "e0", source: "first", target: "plan" });
  def.triggers = [{ id: "manual", type: "manual", entry: "first" }];
  const { store, runtime, at, message } = setup(def);
  const inst = await runtime.start({ signal: "sched", subject: SUBJECT });
  let cur = await store.getInstance(inst.id);
  assert.equal(cur?.nextRunAt, T0 + 60 * MIN, "the wait times out at the earliest job, not the 30 min silence");

  await at(T0 + 60 * MIN);
  cur = await store.getInstance(inst.id);
  assert.deepEqual(cur?.state.fired, ["reminder"]);
  assert.equal(cur?.nextRunAt, T0 + 120 * MIN);

  await at(T0 + 90 * MIN);
  await message();
  cur = await store.getInstance(inst.id);
  assert.equal(cur?.state.messages, 1, "the message is answered");
  const followUp = (await jobs(store, inst.id)).find((j) => j.action === "follow_up");
  assert.equal(followUp?.status, "cancelled");
  assert.equal(followUp?.error, "event:pr.updated");
  // Nothing pending: the wait times out after 30 silent minutes and the run ends.
  await at(T0 + 120 * MIN);
  assert.equal((await store.getInstance(inst.id))?.state.fired?.toString(), "reminder");
  assert.equal((await store.getInstance(inst.id))?.status, "completed");
});

test("lifetime: a job past the silence timeout keeps the run alive and fires", async () => {
  const { store, runtime, at } = setup(loopDefinition({ action: "reminder", in: 180 }));
  const inst = await runtime.start({ signal: "sched", subject: SUBJECT });
  await at(T0 + 31 * MIN);
  assert.equal((await store.getInstance(inst.id))?.status, "waiting", "silence past 30 min does not end a run with jobs");
  await at(T0 + 180 * MIN);
  const cur = await store.getInstance(inst.id);
  assert.deepEqual(cur?.state.fired, ["reminder"]);
  assert.equal(cur?.status, "waiting");
  // The job was handled; with nothing pending, 30 silent minutes end the run.
  await at(T0 + 211 * MIN);
  assert.equal((await store.getInstance(inst.id))?.status, "completed");
  assert.equal((await jobs(store, inst.id))[0].status, "done");
});

test("a job cancelled before its time lets the silence timeout end the run", async () => {
  const { store, runtime, at } = setup(loopDefinition({ action: "reminder", in: 180, key: "r" }));
  const inst = await runtime.start({ signal: "sched", subject: SUBJECT });
  await store.cancelScheduleJobs(inst.id, { key: "r" }, "by test", T0 + 10 * MIN);
  await at(T0 + 180 * MIN);
  assert.equal((await store.getInstance(inst.id))?.status, "completed");
});

test("ending or cancelling a run cancels its pending jobs (run_ended)", async () => {
  const { store, runtime } = setup(loopDefinition({ action: "reminder", in: 60 }));
  const inst = await runtime.start({ signal: "sched", subject: SUBJECT });
  await runtime.cancel(inst.id, "operator");
  const [job] = await jobs(store, inst.id);
  assert.equal(job.status, "cancelled");
  assert.equal(job.error, "run_ended");
  assert.ok(store.events.some((e) => e.instanceId === inst.id && e.type === "log.warn"));

  // An end node with pending jobs cancels them too.
  const viaEnd = setup(loopDefinition({ action: "reminder", in: 60 }));
  const inst2 = await viaEnd.runtime.start({ signal: "sched", subject: SUBJECT });
  await viaEnd.runtime.interrupt(inst2.id, "goto", "end", { name: "stop" });
  assert.equal((await viaEnd.store.getInstance(inst2.id))?.status, "completed");
  assert.equal((await jobs(viaEnd.store, inst2.id))[0].error, "run_ended");
});

test("busy run: schedule.due arriving mid-turn is queued and handled at the next wait", async () => {
  const { store, runtime, clock, message } = setup(loopDefinition({ action: "reminder", in: 60 }));
  const inst = await runtime.start({ signal: "sched", subject: SUBJECT });
  clock.now = T0 + 60 * MIN;
  // Another runner holds the instance (mid-turn).
  assert.ok(await store.tryLock(inst.id, "other-worker", T0 + 24 * 60 * MIN, T0 + 60 * MIN));
  await runtime.fireDueJobs();
  assert.equal(store.mail.filter((m) => m.name === "schedule.due").length, 1, "queued in the mailbox");
  assert.equal((await store.getInstance(inst.id))?.state.fired, undefined);
  await store.unlock(inst.id, "other-worker");
  // The next wait (after answering a message) takes the job at once.
  await message();
  const cur = await store.getInstance(inst.id);
  assert.equal(cur?.state.messages, 1);
  assert.deepEqual(cur?.state.fired, ["reminder"]);
  assert.equal(store.mail.length, 0);
  assert.equal(cur?.status, "waiting");
});

test("idempotency: a failing handler is not retried in a loop", async () => {
  let calls = 0;
  const def = loopDefinition({ action: "sync", in: 5 }, { type: "tool", config: { server: "crm", tool: "push", args: {} } });
  const { store, runtime, at } = setup(def, {
    callTool: async () => {
      calls++;
      throw new Error("crm down");
    },
  });
  const inst = await runtime.start({ signal: "sched", subject: SUBJECT });
  await at(T0 + 5 * MIN);
  await at(T0 + 6 * MIN);
  await at(T0 + 60 * MIN);
  assert.equal(calls, 1);
  assert.equal((await store.getInstance(inst.id))?.status, "failed");
  assert.equal((await jobs(store, inst.id))[0].status, "done", "marked done before the handler ran");
});

test("schedule.next, schedule.cancel and schedule.done without AI", async () => {
  const def: SignalDefinition = {
    nodes: [
      { id: "a", type: "schedule.add", config: { action: "retry", in: 120, data: { leadId: "=subject.id" } } },
      { id: "b", type: "schedule.add", config: { action: "reminder", in: 60 } },
      { id: "next", type: "schedule.next", config: {} },
      { id: "cancel", type: "schedule.cancel", config: { action: "retry" } },
      { id: "after", type: "schedule.next", config: { action: "retry" } },
      { id: "done", type: "schedule.done", config: { id: "=nodes.next.id" } },
      { id: "end", type: "end", config: {} },
    ],
    edges: [
      { id: "1", source: "a", target: "b" },
      { id: "2", source: "b", target: "next" },
      { id: "3", source: "next", sourcePort: "due", target: "cancel" },
      { id: "4", source: "cancel", target: "after" },
      { id: "5", source: "after", sourcePort: "none", target: "done" },
      { id: "6", source: "done", target: "end" },
    ],
    triggers: [{ id: "m", type: "manual", entry: "a" }],
  };
  const { store, runtime } = setup(def);
  const inst = await runtime.start({ signal: "sched", subject: SUBJECT });
  assert.equal(inst.status, "completed");
  const out = inst.context.outputs as Record<string, Record<string, unknown>>;
  assert.equal(out.next.action, "reminder");
  assert.equal(out.cancel.count, 1);
  assert.equal(out.done.status, "done");
  const list = await jobs(store, inst.id);
  assert.deepEqual(list.map((j) => [j.action, j.status]), [["reminder", "done"], ["retry", "cancelled"]]);
  assert.deepEqual(list[1].data, { leadId: "42" });
});
