// report.write end to end on the scratch Postgres: a published signal's step
// lands one report row in the inbox (notifications, source `report`) through
// harnessRecords.writeReport -> addOrUpdateReport. Run: pnpm test:signal-routes
import "../require-temp-data.js";
import { test } from "node:test";
import assert from "node:assert/strict";
const { db, closeDb } = await import("../../src/db/index.js");
const { sql } = await import("drizzle-orm");
const { Hono } = await import("hono");
const { signalRoutes } = await import("../../src/routes/signals.js");
const { SignalService } = await import("../../src/signals/service.js");
const n = await import("../../src/notifications.js");

const service = new SignalService(null);
const app = new Hono();
app.onError((err, c) => c.json({ error: err.message }, 500));
signalRoutes(app, { service });
const call = async (method: string, path: string, body?: unknown) => {
  const res = await app.fetch(new Request("http://local" + path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }));
  return { status: res.status, body: (await res.json()) as Record<string, any> };
};

test("a report.write step in a published signal writes one report row, rewritten on a second run", async () => {
  await db.execute(sql`truncate notifications`);
  const definition = {
    triggers: [{ id: "manual", type: "manual", entry: "write" }],
    nodes: [
      { id: "write", type: "report.write", config: { key: "e2e-issues", title: "Open issues", body: "from a run", rows: "=input.rows", view: 'root = Stack([t])\nt = Table(["#"], @Each(rows, "r", [r.number]), true)' } },
      { id: "done", type: "end", config: {} },
    ],
    edges: [{ id: "e", source: "write", target: "done" }],
  };
  const created = await call("POST", "/api/signals", { slug: "e2e-report", name: "E2E report", definition, projectId: "p1" });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.signal.id as string;
  const pub = await call("POST", "/api/signals/e2e-report/publish", { status: "active" });
  assert.equal(pub.status, 200, JSON.stringify(pub.body));

  const start = async (rows: unknown[]) =>
    call("POST", "/api/signals/" + id + "/start", { subject: { type: "repo", id: "o/r" }, input: { rows } });
  const first = await start([{ number: "7" }]);
  assert.equal(first.status, 201, JSON.stringify(first.body));
  for (let i = 0; i < 50; i++) {
    const run = await call("GET", "/api/signals/runs/" + first.body.run.id);
    if (run.body.run.status === "completed" || run.body.run.status === "failed") break;
    await service.runtime.tick(100);
    await new Promise((r) => setTimeout(r, 20));
  }
  const run = await call("GET", "/api/signals/runs/" + first.body.run.id);
  assert.equal(run.body.run.status, "completed", JSON.stringify(run.body.run));
  const reports = await n.listNotifications(undefined, "report");
  assert.equal(reports.length, 1);
  assert.equal(reports[0].title, "Open issues");
  assert.deepEqual((reports[0].data as { rows: unknown[] }).rows, [{ number: "7" }]);
  assert.equal(reports[0].ref?.source === "report" ? reports[0].ref.reportKey : null, "e2e-issues");

  // A second run rewrites the same row rather than adding one.
  const second = await start([{ number: "8" }]);
  assert.equal(second.status, 201, JSON.stringify(second.body));
  for (let i = 0; i < 50; i++) {
    const r2 = await call("GET", "/api/signals/runs/" + second.body.run.id);
    if (r2.body.run.status === "completed" || r2.body.run.status === "failed") break;
    await service.runtime.tick(100);
    await new Promise((r) => setTimeout(r, 20));
  }
  const after = await n.listNotifications(undefined, "report");
  assert.equal(after.length, 1, "one row per key, not two");
  assert.equal(after[0].id, reports[0].id);
  assert.deepEqual((after[0].data as { rows: unknown[] }).rows, [{ number: "8" }]);
});

test.after(async () => { service.stop(); await closeDb(); });
