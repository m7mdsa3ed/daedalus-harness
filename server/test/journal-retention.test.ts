// Journal retention is a settable window: the sweep (`pruneJournals`) reads the
// saved value, not only the constructor's deployment default, so changing it in
// Settings applies on the next sweep with no restart.
//
// Pins: a saved window overrides `sessionJournalRetentionDays`; a shorter window
// drops archives the deployment default would have kept; a live thread's log is
// still never dropped; and a stored `-1` turns the sweep off.
// Run: pnpm test:journal-retention
import "./require-temp-data.js";
import assert from "node:assert/strict";
import { inArray } from "drizzle-orm";

const { db, schema } = await import("../src/db/index.js");
const { SessionManager } = await import("../src/sessions.js");
const { JOURNAL_RETENTION_KEY } = await import("../src/journal-retention.js");

let passed = 0;
const failures: string[] = [];
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failures.push(name);
    console.log(`  ✗ ${name}\n    ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  }
}

/** The sweep is the manager's own, and the one path the hourly tick takes. */
type Internals = {
  pruneJournals(): Promise<void>;
  sessions: Map<string, { exited: boolean; eventCount: number; journalClean: boolean }>;
};
const internals = (manager: InstanceType<typeof SessionManager>) => manager as unknown as Internals;
const sweep = (manager: InstanceType<typeof SessionManager>) => internals(manager).pruneJournals();

const DAY = 86_400_000;
let seq = 0;

/** A session row with one journaled event written `ageDays` ago, plus a live
    owner in the manager if it was loaded. */
async function seedLog(ageDays: number): Promise<{ id: string }> {
  const id = `jr-${++seq}`;
  const at = Date.now() - ageDays * DAY;
  await db.insert(schema.sessions).values({
    id, profileId: "p", projectId: "w", agentId: "a", model: "", effort: "", title: id, createdAt: at,
  });
  await db.insert(schema.sessionEvents).values({
    sessionId: id,
    seq: 1,
    kind: "update",
    payload: { ev: "update", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } } },
    at,
  });
  return { id };
}

const kept = async (id: string) =>
  (await db.select({ seq: schema.sessionEvents.seq }).from(schema.sessionEvents).where(inArray(schema.sessionEvents.sessionId, [id]))).length > 0;

const manager = new SessionManager({}, 60, 30);
await manager.ready;

await test("the constructor's window is the fallback until something is saved", async () => {
  await db.delete(schema.appSettings).where(inArray(schema.appSettings.key, [JOURNAL_RETENTION_KEY]));
  assert.equal(await manager.journalRetention(), 30, "no stored row: the deployment default answers");
});

await test("a saved window is what the sweep applies, and it overrides the default", async () => {
  await db.delete(schema.appSettings).where(inArray(schema.appSettings.key, [JOURNAL_RETENTION_KEY]));
  const old = await seedLog(10); // older than 1 day, younger than the default 30
  const fresh = await seedLog(0);
  assert.equal(await manager.setJournalRetention(1), 1);
  assert.equal(await manager.journalRetention(), 1, "the stored value is read back");
  await sweep(manager);
  assert.equal(await kept(old.id), false, "the 10-day-old archive is dropped by the 1-day window");
  assert.equal(await kept(fresh.id), true, "the fresh archive is kept");
});

await test("a live thread's log is kept however old", async () => {
  await db.delete(schema.appSettings).where(inArray(schema.appSettings.key, [JOURNAL_RETENTION_KEY]));
  const old = await seedLog(10);
  /* A manager that boots after the row exists loads it into its map. */
  const liveManager = new SessionManager({}, 60, 30);
  await liveManager.ready;
  const loaded = internals(liveManager).sessions.get(old.id);
  assert.ok(loaded, "the seeded session was loaded by boot");
  loaded.exited = false; // the sweep reads it off the session object
  assert.equal(await liveManager.setJournalRetention(1), 1);
  await sweep(liveManager);
  assert.equal(await kept(old.id), true, "a running thread's log is what its peers are attached to");
  loaded.exited = true;
  await liveManager.shutdown();
});

await test("a longer saved window keeps an archive the default would have dropped", async () => {
  await db.delete(schema.appSettings).where(inArray(schema.appSettings.key, [JOURNAL_RETENTION_KEY]));
  const old = await seedLog(40); // past the default 30 days
  assert.equal(await manager.setJournalRetention(90), 90);
  await sweep(manager);
  assert.equal(await kept(old.id), true, "the saved 90-day window keeps it");
  assert.equal(await manager.setJournalRetention(0), 0);
  await sweep(manager);
  assert.equal(await kept(old.id), false, "0 drops the archive at the next sweep");
});

await test("-1 turns the sweep off: nothing is dropped", async () => {
  await db.delete(schema.appSettings).where(inArray(schema.appSettings.key, [JOURNAL_RETENTION_KEY]));
  const old = await seedLog(400);
  assert.equal(await manager.setJournalRetention(-1), -1);
  await sweep(manager);
  assert.equal(await kept(old.id), true, "the sweep is off, so even a year-old archive stays");
});

await manager.shutdown();

/* ---- the route the Settings page calls ---- */

await test("the sweep prunes model_calls and session_turn_changes on the same cutoff", async () => {
  await db.delete(schema.appSettings).where(inArray(schema.appSettings.key, [JOURNAL_RETENTION_KEY]));
  const old = await seedLog(10);
  const fresh = await seedLog(0);
  const callRow = (sessionId: string, ageDays: number) => ({
    id: `mc-${sessionId}`,
    sessionId,
    callId: `call-${sessionId}`,
    at: Date.now() - ageDays * DAY,
    who: "main",
    step: 1,
    agentId: "a",
    model: "m",
    source: "usage",
    inputTokens: 1,
    outputTokens: 1,
    threadTitle: sessionId,
    profileId: "p",
    profileName: "P",
    projectId: "w",
    projectName: "W",
  });
  await db.insert(schema.modelCalls).values([callRow(old.id, 10), callRow(fresh.id, 0)]);
  await db.insert(schema.sessionTurnChanges).values([
    { sessionId: old.id, turnId: "t-old", startTree: null, endTree: null, files: [], startedAt: Date.now() - 10 * DAY, endedAt: Date.now() - 10 * DAY },
    { sessionId: fresh.id, turnId: "t-fresh", startTree: null, endTree: null, files: [], startedAt: Date.now(), endedAt: Date.now() },
    // A running turn's row is never dropped, however old its start stamp.
    { sessionId: old.id, turnId: "t-running", startTree: null, endTree: null, files: [], startedAt: Date.now() - 400 * DAY, endedAt: null },
  ]);
  assert.equal(await manager.setJournalRetention(1), 1);
  await sweep(manager);

  const calls = await db.select({ id: schema.modelCalls.id }).from(schema.modelCalls).where(inArray(schema.modelCalls.sessionId, [old.id, fresh.id]));
  assert.deepEqual(calls.map((c) => c.id), [`mc-${fresh.id}`], "only the in-window call survives");
  const turns = await db.select({ turnId: schema.sessionTurnChanges.turnId }).from(schema.sessionTurnChanges).where(inArray(schema.sessionTurnChanges.sessionId, [old.id, fresh.id]));
  assert.deepEqual(turns.map((t) => t.turnId).sort(), ["t-fresh", "t-running"], "the in-window turn and the running one survive");
  await db.delete(schema.modelCalls).where(inArray(schema.modelCalls.sessionId, [old.id, fresh.id]));
  await db.delete(schema.sessionTurnChanges).where(inArray(schema.sessionTurnChanges.sessionId, [old.id, fresh.id]));
});

await test("GET/PUT /api/settings/journal-retention reads and saves the window", async () => {
  await db.delete(schema.appSettings).where(inArray(schema.appSettings.key, [JOURNAL_RETENTION_KEY]));
  const { Hono } = await import("hono");
  const { miscRoutes } = await import("../src/routes/misc.js");
  type MiscDeps = Parameters<typeof miscRoutes>[1];
  const app = new Hono();
  // Only the two retention handlers are reached; the rest of the deps are for
  // routes these requests never touch.
  miscRoutes(app, { config: { token: "t", sessionJournalRetentionDays: 30 }, sessions: manager, push: {} } as MiscDeps);
  const auth = { authorization: "Bearer t", "content-type": "application/json" };

  const read = await app.request("/api/settings/journal-retention", { headers: auth });
  assert.equal(read.status, 200);
  assert.deepEqual(await read.json(), { days: 30, fallback: 30 }, "no stored row: the fallback answers both halves");

  const put = await app.request("/api/settings/journal-retention", {
    method: "PUT",
    headers: auth,
    body: JSON.stringify({ days: 7 }),
  });
  assert.equal(put.status, 200);
  assert.deepEqual(await put.json(), { days: 7 }, "the saved value is what it answers");
  const again = await app.request("/api/settings/journal-retention", { headers: auth });
  assert.deepEqual(await again.json(), { days: 7, fallback: 30 }, "and the next read says it too");

  const bad = await app.request("/api/settings/journal-retention", {
    method: "PUT",
    headers: auth,
    body: JSON.stringify({ days: 2.5 }),
  });
  assert.equal(bad.status, 400, "a fraction is refused rather than stored");
});

console.log(`\n${passed} passed${failures.length ? `, ${failures.length} failed: ${failures.join(", ")}` : ""}`);
process.exit(failures.length ? 1 : 0);
