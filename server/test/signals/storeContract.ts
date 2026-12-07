import assert from "node:assert/strict";
import type { SignalStore } from "../../src/signals/store.js";
import type { Instance, ScheduleJob } from "../../src/signals/types.js";
import { ExclusiveConflictError } from "../../src/signals/types.js";

/**
 * Behaviour every SignalStore must have. Run against MemoryStore
 * (store.test.ts) and PgStore (pgStore.test.ts, needs TEST_DATABASE_URL).
 * `seed` creates signal 1 (status as given) with version 1.
 */
export type ContractEnv = {
  store: SignalStore;
  seed(status: "active" | "paused"): Promise<void>;
};

export function instance(id: string, over: Partial<Instance> = {}): Instance {
  return {
    id,
    signalId: "1",
    signalSlug: "w",
    versionId: "v1",
    subjectType: "s",
    subjectId: "1",
    status: "waiting",
    currentNode: "a",
    state: {},
    context: { input: null, outputs: {}, visits: {}, retries: {}, last: null, event: null },
    wait: { kind: "event", node: "a", event: "ping", key: null, port: "out" },
    nextRunAt: null,
    resource: null,
    priority: null,
    queuedAt: null,
    error: null,
    parentId: null,
    parentNodeId: null,
    createdAt: 1,
    updatedAt: 1,
    completedAt: null,
    ...over,
  };
}

function job(id: string, instanceId: string, at: number, over: Partial<ScheduleJob> = {}): ScheduleJob {
  return { id, instanceId, signalId: "1", at, action: "follow_up", data: null, key: null, cancelOn: [], source: "signal", nodeId: null, status: "pending", createdAt: 1, firedAt: null, cancelledAt: null, error: null, ...over };
}

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

export const STORE_CONTRACT: Array<[string, (env: ContractEnv) => Promise<void>]> = [
  [
    "leases are exclusive (no re-entry), expire, renew and fence saves",
    async ({ store, seed }) => {
      await seed("active");
      await store.createInstance(instance("i1"), { owner: "a", until: 100 });
      assert.equal(await store.isLeased("i1", 50), true);
      assert.equal(await store.tryLock("i1", "a", 200, 50), false);
      assert.equal(await store.tryLock("i1", "b", 200, 50), false);
      assert.equal(await store.renewLock("i1", "a", 300), true);
      assert.equal(await store.tryLock("i1", "b", 400, 150), false, "renewed");
      assert.equal(await store.saveInstance(instance("i1", { state: { v: 1 } }), "b"), false);
      assert.equal(await store.saveInstance(instance("i1", { state: { v: 2 } }), "a"), true);
      assert.deepEqual((await store.getInstance("i1"))!.state, { v: 2 });
      await store.unlock("i1", "a");
      assert.equal(await store.isLeased("i1", 150), false);
      assert.equal(await store.tryLock("i1", "b", 400, 150), true);
      assert.equal(await store.renewLock("i1", "a", 500), false, "a lost it");
    },
  ],
  [
    "exclusive runs: one active per (signal, subject); finished or non-exclusive runs do not count",
    async ({ store, seed }) => {
      await seed("active");
      await store.createInstance(instance("e1", { exclusive: true }));
      await assert.rejects(store.createInstance(instance("e2", { exclusive: true })), ExclusiveConflictError);
      await store.createInstance(instance("p1"));
      await store.saveInstance(instance("e1", { exclusive: true, status: "completed", wait: null }));
      await store.createInstance(instance("e3", { exclusive: true }));
      await store.createInstance(instance("other", { exclusive: true, subjectId: "2" }));
    },
  ],
  [
    "inbox: put, list in order, seen marks and deletes commit with a fenced save",
    async ({ store, seed }) => {
      await seed("active");
      await store.createInstance(instance("m1"));
      const a = await store.putMail({ instanceId: "m1", name: "ping", key: null, payload: { n: 1 }, at: 1, hold: "taken" });
      const b = await store.putMail({ instanceId: "m1", kind: "cancel", name: "$cancel", key: null, payload: null, at: 2 });
      const c = await store.putMail({ instanceId: "m1", name: "x", key: "k", payload: null, at: 3, hold: "none" });
      const list = await store.listMail("m1");
      assert.deepEqual(list.map((m) => [m.id, m.kind, m.hold, m.seen]), [[a, "event", "taken", false], [b, "cancel", "taken", false], [c, "event", "none", false]]);
      assert.equal(await store.hasActionableMail("m1"), true);
      assert.equal(await store.hasActionableMail("m1", c), false);
      assert.equal(await store.tryLock("m1", "o", 100, 0), true);
      assert.equal(await store.saveInstance(instance("m1"), "o", { deleteMail: [b], seenMail: [a, c] }), true);
      const after = await store.listMail("m1");
      assert.deepEqual(after.map((m) => [m.id, m.seen]), [[a, true], [c, true]]);
      assert.equal(await store.hasActionableMail("m1"), false, "seen event mail needs no drive");
      assert.deepEqual(await store.saveInstance(instance("m1"), "intruder", { deleteMail: [a] }), false);
      assert.equal((await store.listMail("m1")).length, 2, "a failed save deletes nothing");
      assert.deepEqual((await store.clearMail("m1")).map((m) => m.id), [a, c]);
      assert.deepEqual(await store.listMail("m1"), []);
    },
  ],
  [
    "waiting-for: by key, by subject, addressed, and the last wait of a running run",
    async ({ store, seed }) => {
      await seed("active");
      await store.createInstance(instance("k1", { wait: { kind: "event", node: "a", event: "turn.completed", key: "run-1", port: "out" } }));
      await store.createInstance(instance("s1", { subjectId: "9" }));
      await store.createInstance(instance("r1", { status: "running", wait: null, subjectId: "8", context: { input: null, outputs: {}, visits: {}, retries: {}, last: null, event: null, lastWait: { event: "ping", key: null } } }));
      assert.deepEqual((await store.instancesWaitingFor({ name: "turn.completed", key: "run-1" })).map((i) => i.id), ["k1"]);
      assert.deepEqual((await store.instancesWaitingFor({ name: "turn.completed", key: "run-2" })).map((i) => i.id), []);
      assert.deepEqual((await store.instancesWaitingFor({ name: "ping", subject: { type: "s", id: "9" } })).map((i) => i.id), ["s1"]);
      assert.deepEqual((await store.instancesWaitingFor({ name: "ping", subject: { type: "s", id: "8" } })).map((i) => i.id), ["r1"]);
      assert.deepEqual((await store.instancesWaitingFor({ name: "ping", instanceId: "s1" })).map((i) => i.id), ["s1"]);
    },
  ],
  [
    "due, stuck and mail-pending runs exclude paused signals",
    async ({ store, seed }) => {
      await seed("paused");
      await store.createInstance(instance("d1", { wait: { kind: "timer", node: "a", port: "out", until: 5 }, nextRunAt: 5 }));
      await store.createInstance(instance("st1", { status: "running", wait: null }));
      await store.putMail({ instanceId: "d1", name: "ping", key: null, payload: null, at: 1 });
      assert.deepEqual(await store.dueInstances(10, 10), []);
      assert.deepEqual(await store.stuckInstances(10, 10), []);
      assert.deepEqual(await store.instancesWithActionableMail(10, 10), []);
    },
  ],
  [
    "due, stuck and mail-pending runs of active signals",
    async ({ store, seed }) => {
      await seed("active");
      await store.createInstance(instance("d1", { wait: { kind: "timer", node: "a", port: "out", until: 5 }, nextRunAt: 5 }));
      await store.createInstance(instance("d2", { wait: { kind: "timer", node: "a", port: "out", until: 50 }, nextRunAt: 50, subjectId: "2" }));
      await store.createInstance(instance("st1", { status: "running", wait: null, subjectId: "3" }));
      await store.createInstance(instance("st2", { status: "running", wait: null, subjectId: "4" }), { owner: "live", until: 100 });
      await store.putMail({ instanceId: "d2", name: "ping", key: null, payload: null, at: 1 });
      assert.deepEqual((await store.dueInstances(10, 10)).map((i) => i.id), ["d1"]);
      assert.deepEqual((await store.stuckInstances(10, 10)).map((i) => i.id), ["st1"]);
      assert.deepEqual(await store.instancesWithActionableMail(10, 10), ["d2"]);
    },
  ],
  [
    "schedule: key replace, claim once, cancel by event, set status, next",
    async ({ store, seed }) => {
      await seed("active");
      await store.createInstance(instance("j1"));
      await store.addScheduleJob(job(uuid(1), "j1", 60, { key: "f", cancelOn: ["pr.updated"] }));
      const second = await store.addScheduleJob(job(uuid(2), "j1", 120, { key: "f", cancelOn: ["pr.updated"] }));
      await store.addScheduleJob(job(uuid(3), "j1", 30));
      assert.deepEqual(second.replaced.map((j) => j.id), [uuid(1)]);
      assert.equal((await store.nextScheduleJob("j1"))?.id, uuid(3));
      assert.deepEqual((await store.claimDueScheduleJobs(60, 10)).map((j) => j.id), [uuid(3)]);
      assert.deepEqual(await store.claimDueScheduleJobs(60, 10), []);
      assert.deepEqual((await store.cancelScheduleJobs("j1", { event: "pr.updated" }, "event:pr.updated", 70)).map((j) => j.id), [uuid(2)]);
      await store.setScheduleJobStatus(uuid(3), "cancelled", "event:x", 80);
      const all = await store.listScheduleJobs("j1");
      assert.deepEqual(all.map((j) => [j.id, j.status]), [[uuid(3), "cancelled"], [uuid(1), "cancelled"], [uuid(2), "cancelled"]]);
      assert.deepEqual(await store.cancelScheduleJobs("j1", {}, "x", 90), [], "an empty filter cancels nothing");
    },
  ],
  [
    "children and resources",
    async ({ store, seed }) => {
      await seed("active");
      await store.createInstance(instance("par"));
      await store.createInstance(instance("kid", { parentId: "par", subjectId: "2" }));
      await store.createInstance(instance("gone", { parentId: "par", subjectId: "3", status: "completed", wait: null }));
      assert.deepEqual((await store.activeChildren("par")).map((i) => i.id), ["kid"]);
      assert.equal(await store.acquire("line", "par", 1), true);
      assert.equal(await store.acquire("line", "kid", 1), false, "capacity 1");
      assert.deepEqual(await store.heldBy("par"), ["line"]);
      assert.equal(await store.release("line", "par"), true);
      assert.equal(await store.acquire("line", "kid", 2), true);
    },
  ],
  [
    "retention prunes ended runs and their rows, never active ones",
    async ({ store, seed }) => {
      await seed("active");
      await store.createInstance(instance("live"));
      await store.createInstance(instance("old", { subjectId: "2", status: "completed", wait: null, completedAt: 100 }));
      await store.createInstance(instance("recent", { subjectId: "3", status: "failed", wait: null, completedAt: 5_000 }));
      await store.appendEvent({ instanceId: "old", signalId: "1", nodeId: null, type: "started", data: null, at: 50 });
      await store.appendEvent({ instanceId: "live", signalId: "1", nodeId: null, type: "started", data: null, at: 50 });
      await store.putOutbox("old:a:1", "old", "done", { ok: true }, 60);
      await store.incrementCounter("idle", 1, 10);
      await store.incrementCounter("busy", 1, 9_000);
      const pruned = await store.prune({ endedRuns: 1_000, eventLog: 1_000, notifications: 1_000, counters: 1_000 });
      assert.equal(pruned.instances, 1);
      assert.equal(pruned.events, 1);
      assert.equal(pruned.outbox, 1);
      assert.equal(pruned.counters, 1);
      assert.equal(await store.getInstance("old"), null);
      assert.notEqual(await store.getInstance("live"), null);
      assert.notEqual(await store.getInstance("recent"), null);
      assert.equal(await store.getOutbox("old:a:1"), null);
      assert.deepEqual(await store.getCounters(["idle", "busy"]), { idle: 0, busy: 1 });
    },
  ],
];
