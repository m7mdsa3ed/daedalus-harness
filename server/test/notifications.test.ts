// The one polymorphic inbox (notifications.ts): thread and signal notices in
// one table, filtered by source, linked by ref, and every write said on
// /events as a `notifications` hint. Scratch Postgres (require-temp-data.ts).
// Run: pnpm test:notifications
import "./require-temp-data.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { WebSocket } from "ws";
import type { ServerEvent } from "../src/protocol.js";

const { db, closeDb } = await import("../src/db/index.js");
const { sql } = await import("drizzle-orm");
const n = await import("../src/notifications.js");
const { serverEvents } = await import("../src/server-events.js");
const { PgStore } = await import("../src/signals/pgStore.js");

class FakeSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  frames: ServerEvent[] = [];
  send(line: string): void {
    this.frames.push(JSON.parse(line) as ServerEvent);
  }
}
const ws = new FakeSocket();
serverEvents.attach(ws as unknown as WebSocket);
const hinted = () => {
  serverEvents.flush();
  const got = ws.frames.some((f) => f.ev === "invalidate" && f.hints.some((h) => h.key === "notifications"));
  ws.frames = [];
  return got;
};

const reset = async () => {
  await db.execute(sql`truncate notifications`);
  hinted();
};

test("thread and signal notices share the inbox and filter by source", async () => {
  await reset();
  await n.addNotification("turn_finished", { id: "s1", title: "Thread one" }, "done");
  assert.ok(hinted(), "a thread notice says so on /events");
  const sig = await n.addSignalNotification({
    ref: { signalId: "sg1", signalName: "PR review", runId: "run1", nodeId: "notify1" },
    level: "error",
    title: "Review failed",
    body: "diff too large",
    data: { pr: 7 },
  });
  assert.ok(hinted(), "a signal notice says so on /events");

  assert.equal(sig.kind, "signal");
  assert.deepEqual(sig.ref, { source: "signal", signalId: "sg1", signalName: "PR review", runId: "run1", nodeId: "notify1" });
  assert.deepEqual(sig.data, { pr: 7 });

  assert.equal((await n.listNotifications()).length, 2);
  assert.deepEqual((await n.listNotifications(undefined, "signal")).map((x) => x.title), ["Review failed"]);
  assert.deepEqual((await n.listNotifications(undefined, "thread")).map((x) => x.threadTitle), ["Thread one"]);
  assert.equal(await n.unreadNotifications(), 2);
  assert.equal(await n.unreadNotifications("signal"), 1);
});

test("mark all read and clear can be scoped to one source", async () => {
  await reset();
  await n.addNotification("question", { id: "s1", title: "T" });
  await n.addSignalNotification({ ref: { signalId: "sg1", signalName: null, runId: null, nodeId: null }, level: "info", title: "A" });
  hinted();

  await n.markNotificationsRead(null, "signal");
  assert.ok(hinted(), "marking read says so");
  assert.equal(await n.unreadNotifications("signal"), 0);
  assert.equal(await n.unreadNotifications("thread"), 1, "the other source is untouched");

  assert.equal(await n.clearNotifications(undefined, "signal"), 1);
  assert.ok(hinted(), "clearing says so");
  assert.equal((await n.listNotifications()).length, 1);
});

test("marking an id that does not exist says nothing", async () => {
  await reset();
  await n.markNotificationsRead(["nope"]);
  assert.equal(hinted(), false);
});

test("a signal's notices go with it", async () => {
  await reset();
  await n.addSignalNotification({ ref: { signalId: "gone", signalName: null, runId: null, nodeId: null }, level: "warn", title: "x" });
  await n.addSignalNotification({ ref: { signalId: "kept", signalName: null, runId: null, nodeId: null }, level: "warn", title: "y" });
  assert.equal(await n.deleteSignalNotifications({ signalId: "gone" }), 1);
  assert.deepEqual((await n.listNotifications()).map((x) => x.title), ["y"]);
});

test("the signal store writes into the inbox and tells the push hook", async () => {
  await reset();
  const store = new PgStore();
  const told: string[] = [];
  store.onNotified = (x) => told.push(`${x.level}:${x.title}:${x.ref?.dryRun ? "dry" : "live"}`);
  await store.notify({ signalId: null, instanceId: "run9", nodeId: "n1", dryRun: true, level: "warn", title: "Heads up", data: { askId: "wft_1" } }, 1_000);
  const [row] = await n.listNotifications(undefined, "signal");
  assert.equal(row?.createdAt, 1_000);
  assert.equal(row?.ref?.runId, "run9");
  assert.equal(row?.ref?.nodeId, "n1");
  assert.equal(row?.ref?.askId, "wft_1");
  assert.equal(row?.ref?.dryRun, true);
  assert.deepEqual(told, ["warn:Heads up:dry"]);
});

test.after(async () => {
  await closeDb();
});
