// The concurrency scenarios of core.test.ts on the scratch Postgres: real
// leases, fenced saves, the inbox table, the exclusive index, and a second
// runtime standing in for a second process.
// Run: pnpm test:signal-pg
import "../require-temp-data.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { SignalDefinition } from "../../src/signals/types.js";

const { db, closeDb, signals, signalVersions } = await import("../../src/db/index.js");
const { sql } = await import("drizzle-orm");
const { PgStore } = await import("../../src/signals/pgStore.js");
const { ASK_EVERYTHING } = await import("../../src/autonomy.js");
const { withRuntime } = await import("./helpers/harness.js");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const seed = async (def: SignalDefinition) => {
  await db.execute(
    sql`truncate signal_schedule, signal_mailbox, signal_resource_holders, signal_resources, signal_outbox, signal_counters, signal_events, signal_asks, signal_event_log, signal_instances, signal_versions, signals restart identity cascade`,
  );
  const now = Date.now();
  await db.insert(signals).values({
    id: "1",
    slug: "w",
    name: "w",
    status: "active",
    draft: {},
    projectId: "p",
    autonomy: ASK_EVERYTHING,
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(signalVersions).values({ id: "v1", signalId: "1", version: 1, definition: def as unknown as Record<string, unknown>, createdAt: now });
  await db.update(signals).set({ activeVersionId: "v1" }).where(sql`id = '1'`);
};

const EVENT = { name: "pr.updated", subject: { type: "pr", id: "7" }, payload: { from: "7" } };

test("Postgres T-R1: concurrent events for one run are applied one at a time", async () => {
  await seed({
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
  const store = new PgStore();
  const { runtime, calls } = withRuntime(store, { clock: { now: Date.now() } });
  await runtime.emit(EVENT);
  await Promise.all([runtime.emit(EVENT), sleep(5).then(() => runtime.emit(EVENT)), sleep(10).then(() => runtime.emit(EVENT))]);
  const [inst] = await store.findActiveBySubject("1", "pr", "7");
  assert.equal(inst.state.n, 3);
  assert.deepEqual(calls.map((c) => c.n), [0, 1, 2]);
  assert.deepEqual(await store.listMail(inst.id), []);
});

test("Postgres: two runtimes (two processes) starting the same subject make one run", async () => {
  await seed({
    nodes: [{ id: "park", type: "wait.event", config: { event: "never" } }],
    edges: [],
    triggers: [{ id: "m", type: "event", event: "issue.new", subject: { type: "issue", id: "=event.id" } }],
  });
  const store = new PgStore();
  const a = withRuntime(store).runtime;
  const b = withRuntime(new PgStore()).runtime;
  const ev = { name: "issue.new", payload: { id: "7" } };
  const res = await Promise.all([a.emit(ev), b.emit(ev), a.emit(ev), b.emit(ev)]);
  assert.equal(res.flatMap((r) => r.started).length, 1);
  assert.equal((await store.findActiveBySubject("1", "issue", "7")).length, 1);
});

test("Postgres T-R3: cancel during a step stays cancelled", async () => {
  await seed({
    nodes: [
      { id: "slow", type: "tool", config: { server: "x", tool: "t", args: {} } },
      { id: "park", type: "wait.event", config: { event: "never" } },
    ],
    edges: [{ id: "a", source: "slow", target: "park" }],
    triggers: [{ id: "m", type: "manual" }],
  });
  const store = new PgStore();
  const { runtime } = withRuntime(store, { toolMs: 150 });
  const p = runtime.start({ signal: "w", subject: { type: "s", id: "1" } });
  await sleep(60);
  const [inst] = await store.findActiveBySubject("1", "s", "1");
  await runtime.cancel(inst.id, "operator");
  await p;
  assert.equal((await store.getInstance(inst.id))!.status, "cancelled");
});

test("Postgres: kill and restart mid-step loses no event and repeats no write", async () => {
  await seed({
    nodes: [
      { id: "hold", type: "wait.event", config: { event: "pr.updated" } },
      { id: "write", type: "tool", config: { server: "x", tool: "write", args: {}, sideEffect: true } },
      { id: "count", type: "set", config: { ops: [{ path: "n", op: "inc", value: 1 }] } },
    ],
    edges: [
      { id: "a", source: "hold", target: "write" },
      { id: "b", source: "write", target: "count" },
      { id: "c", source: "count", target: "hold" },
    ],
    triggers: [{ id: "m", type: "event", event: "pr.updated", subject: { type: "pr", id: "=event.from" }, onExisting: "signal", entry: "hold" }],
  });
  const store = new PgStore();
  const clock = { now: Date.now() };
  const first = withRuntime(store, { toolMs: 300, clock });
  await first.runtime.emit(EVENT);
  // The write is in flight when the "process" dies: its runtime is simply dropped.
  void first.runtime.emit(EVENT);
  await sleep(80);
  const [inst] = await store.findActiveBySubject("1", "pr", "7");
  assert.equal(inst.status, "running");
  // The lease expires, a new process recovers the run.
  clock.now += 10 * 60_000;
  const second = withRuntime(new PgStore(), { toolMs: 5, clock });
  await second.runtime.tick(10);
  await sleep(400);
  const after = (await store.getInstance(inst.id))!;
  assert.equal(after.status, "failed", "a write whose outcome is unknown fails the step rather than repeating");
  assert.equal(second.calls.length, 0, "the recovered run did not call the write again");
});

test("Postgres: teardown", async () => {
  await closeDb();
});
