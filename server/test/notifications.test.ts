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
const { pushLine } = await import("../src/push.js");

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

test("a push says how a long notice opens, never the whole report or a fence", () => {
  assert.equal(pushLine("3 bugs on you.\n\n```openui-lang\nroot = Stack([a])\n```"), "3 bugs on you.");
  assert.equal(pushLine("Run `pnpm audit`\n\nnow"), "Run `pnpm audit` now");
  const long = pushLine("word ".repeat(2000));
  assert.equal(long.length, 300);
  assert.ok(long.endsWith("..."));
});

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
  store.onNotified = (x) => told.push(`${x.level}:${x.title}:${x.ref?.source === "signal" && x.ref.dryRun ? "dry" : "live"}`);
  await store.notify({ signalId: null, instanceId: "run9", nodeId: "n1", dryRun: true, level: "warn", title: "Heads up", data: { askId: "wft_1" } }, 1_000);
  const [row] = await n.listNotifications(undefined, "signal");
  assert.equal(row?.createdAt, 1_000);
  assert.equal(row?.ref?.source, "signal");
  const signalRef = row?.ref?.source === "signal" ? row.ref : null;
  assert.equal(signalRef?.runId, "run9");
  assert.equal(signalRef?.nodeId, "n1");
  assert.equal(signalRef?.askId, "wft_1");
  assert.equal(signalRef?.dryRun, true);
  assert.deepEqual(told, ["warn:Heads up:dry"]);
});

test("a notice for the whole screen is pushed whatever its level", async () => {
  await reset();
  const store = new PgStore();
  const told: unknown[] = [];
  store.onNotified = (x, options) => told.push([x.title, options]);
  await store.notify({ signalId: null, instanceId: "run9", level: "info", title: "quiet" }, 1_000);
  await store.notify({ signalId: null, instanceId: "run9", level: "info", title: "full", fullScreen: true }, 1_001);
  assert.deepEqual(told, [
    ["quiet", { push: false, fullScreen: false }],
    ["full", { push: true, fullScreen: true }],
  ]);
});

test("a report is one row per key, rewritten in place, and not cleared or pruned", async () => {
  await reset();
  const first = await n.addOrUpdateReport({
    reportKey: "github-issues",
    title: "Open issues",
    body: "3 open",
    data: { view: "v1", rows: [1, 2, 3] },
    at: 1_000,
  });
  assert.ok(hinted(), "a report says so on /events");
  assert.equal(first.kind, "report");
  assert.equal(first.source, "report");
  assert.equal(first.read, true, "a report is born read - the badge never counts it");
  assert.deepEqual(first.ref, { source: "report", reportKey: "github-issues", projectId: null });

  const again = await n.addOrUpdateReport({
    reportKey: "github-issues",
    title: "Open issues",
    body: "1 open",
    data: { view: "v2", rows: [1] },
    at: 2_000,
  });
  assert.equal(again.id, first.id, "the same row, not a second one");
  assert.equal(again.createdAt, 1_000, "the row keeps its place in every list");
  assert.equal(again.body, "1 open");
  assert.deepEqual(again.data, { view: "v2", rows: [1] });
  assert.equal((await n.listNotifications(undefined, "report")).length, 1);

  // A second key is its own row; a signal-sourced notice is untouched by the same clear.
  await n.addOrUpdateReport({ reportKey: "spend", title: "Spend", data: { total: 5 } });
  await n.addSignalNotification({ ref: { signalId: "sg1", signalName: null, runId: null, nodeId: null }, level: "info", title: "A" });
  await n.addNotification("question", { id: "s1", title: "T" });
  hinted();

  assert.equal(await n.clearNotifications(undefined, "report"), 0, "a report is never cleared");
  assert.equal(await n.clearNotifications(), 2, "clearing the inbox clears notices, not reports");
  await n.addOrUpdateReport({ reportKey: "spend", title: "Spend", data: { total: 6 }, at: 3_000 });
  // Retention sweep: the signal arm's prune says signal alone.
  assert.equal(await n.deleteSignalNotifications({ before: 9_999 }), 0, "the prune never reaches a report");
  const reports = await n.listNotifications(undefined, "report");
  assert.deepEqual(reports.map((x) => x.ref?.source === "report" && x.ref.reportKey).sort(), ["github-issues", "spend"]);
});

test.after(async () => {
  await closeDb();
});
