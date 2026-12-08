// The Signals HTTP surface on the scratch Postgres, through `app.fetch`: CRUD,
// publish, start, asks, the event log, trigger secrets and the webhook door.
// Run: pnpm test:signal-routes
import "../require-temp-data.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";

const { db, closeDb } = await import("../../src/db/index.js");
const { sql } = await import("drizzle-orm");
const { Hono } = await import("hono");
const { signalRoutes } = await import("../../src/routes/signals.js");
const { SignalService } = await import("../../src/signals/service.js");
const { agentDoorRoutes } = await import("../../src/signals/agent-door.js");
const { derive } = await import("../../src/loopback-secret.js");

const service = new SignalService(null, { capabilities: {} });
const app = new Hono();
app.onError((err, c) => c.json({ error: err.message }, 500));
signalRoutes(app, { service });
agentDoorRoutes(app, { service });

const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await app.fetch(
    new Request(`http://local${path}`, {
      method,
      headers: { "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
  return { status: res.status, body: (await res.json()) as Record<string, any> };
};

const OWNER = { projectId: "p" };

test.before(async () => {
  await db.execute(
    sql`truncate signal_schedule, signal_mailbox, signal_resource_holders, signal_resources, signal_outbox, signal_counters, signal_events, signal_asks, signal_event_log, signal_instances, signal_versions, signal_simulations, signal_trigger_state, signals restart identity cascade`,
  );
});
test.after(async () => {
  service.stop();
  await closeDb();
});

test("create, publish, activate and start a signal; answer its ask", async () => {
  const definition = {
    triggers: [{ id: "manual", type: "manual" }],
    nodes: [
      { id: "ok", type: "ask", config: { kind: "approval", title: "Go?" } },
      { id: "done", type: "end", config: {} },
    ],
    edges: [{ id: "e1", source: "ok", sourcePort: "approve", target: "done" }],
  };
  const created = await call("POST", "/api/signals", { slug: "approve-me", name: "Approve me", definition, ...OWNER });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.signal.id as string;

  assert.equal((await call("POST", `/api/signals/${id}/status`, { status: "active" })).status, 422, "active needs a published version");
  const published = await call("POST", `/api/signals/approve-me/publish`, { status: "active", note: "first" });
  assert.equal(published.status, 200, JSON.stringify(published.body));
  assert.equal(published.body.version.version, 1);

  const started = await call("POST", `/api/signals/${id}/start`, { subject: { type: "test", id: "1" } });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const runId = started.body.run.id as string;

  const asks = await call("GET", "/api/signals/asks");
  const ask = asks.body.asks.find((a: { instanceId: string }) => a.instanceId === runId);
  assert.ok(ask, "the run opened an ask");
  assert.equal((await call("POST", `/api/signals/asks/${ask.id}/answer`, { outcome: "maybe" })).status, 422);
  const answered = await call("POST", `/api/signals/asks/${ask.id}/answer`, { outcome: "approve" });
  assert.equal(answered.status, 200, JSON.stringify(answered.body));

  const run = await call("GET", `/api/signals/runs/${runId}`);
  assert.equal(run.body.run.status, "completed");
  assert.ok(run.body.timeline.length > 0);

  const list = await call("GET", "/api/signals");
  assert.equal(list.body.signals.find((s: { id: string }) => s.id === id).activeVersion, 1);
});

test("the API refuses platform event names and logs the rest", async () => {
  assert.equal((await call("POST", "/api/signals/events", { name: "turn.completed", payload: {} })).status, 422);
  const ok = await call("POST", "/api/signals/events", { name: "custom.ping", subject: { type: "x", id: "1" }, payload: { a: 1 } });
  assert.equal(ok.status, 200);
  const log = await call("GET", "/api/signals/events/log?name=custom.ping");
  assert.equal(log.body.events.length, 1);
  assert.equal(log.body.events[0].source, "api");
});

test("the webhook door: unknown, bad signature and good signature", async () => {
  const definition = {
    triggers: [{ id: "gh", type: "webhook", auth: "hmac", subject: { type: "pr", id: "{{body.number}}" } }],
    nodes: [{ id: "wait", type: "wait.event", config: { event: "custom.never" } }],
    edges: [],
  };
  const created = await call("POST", "/api/signals", { slug: "hooked", name: "Hooked", definition, ...OWNER });
  const id = created.body.signal.id as string;
  await call("POST", `/api/signals/${id}/publish`, { status: "active" });

  const body = JSON.stringify({ number: 42 });
  assert.equal((await call("POST", "/sg/hooked/gh", body)).status, 404, "no secret minted yet");
  const minted = await call("POST", `/api/signals/${id}/triggers/gh/secret`, { kind: "hmac" });
  assert.equal(minted.status, 201);
  const secret = minted.body.secret as string;
  assert.equal(minted.body.url, "/sg/hooked/gh");

  assert.equal((await call("POST", "/sg/hooked/gh", body, { "x-hub-signature-256": "sha256=deadbeef" })).status, 404);
  assert.equal((await call("POST", "/sg/hooked/nope", body)).status, 404);
  const sig = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  const ok = await call("POST", "/sg/hooked/gh", body, { "x-hub-signature-256": sig });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.equal(ok.body.status, "started");
  const again = await call("POST", "/sg/hooked/gh", body, { "x-hub-signature-256": sig });
  assert.equal(again.body.status, "skipped", "one run per subject");

  const detail = await call("GET", `/api/signals/${id}`);
  const state = detail.body.triggerState.find((t: { triggerId: string }) => t.triggerId === "gh");
  assert.equal(state.hasSecret, true);
  assert.equal(state.hmacSecret, undefined, "the secret is never read back");

  await call("DELETE", `/api/signals/${id}/triggers/gh/secret`);
  assert.equal((await call("POST", "/sg/hooked/gh", body, { "x-hub-signature-256": sig })).status, 404, "revoked");
});

test("the webhook door: a supplied HMAC secret, signed as bare hex like ClickUp", async () => {
  const definition = {
    triggers: [{ id: "cu", type: "webhook", auth: "hmac", subject: { type: "task", id: "{{body.task_id}}" }, onExisting: "parallel" }],
    nodes: [{ id: "wait", type: "wait.event", config: { event: "custom.never" } }],
    edges: [],
  };
  const created = await call("POST", "/api/signals", { slug: "supplied", name: "Supplied", definition, ...OWNER });
  const id = created.body.signal.id as string;
  await call("POST", `/api/signals/${id}/publish`, { status: "active" });

  assert.equal((await call("POST", `/api/signals/${id}/triggers/cu/secret`, { kind: "token", secret: "x".repeat(32) })).status, 422, "a token is always ours");
  assert.equal((await call("POST", `/api/signals/${id}/triggers/cu/secret`, { kind: "hmac", secret: "short" })).status, 422);
  assert.equal((await call("POST", `/api/signals/${id}/triggers/cu/secret`, { kind: "hmac", secret: "has a space in it ok" })).status, 422);

  const secret = "CLICKUPSECRET0123456789ABCDEF";
  const set = await call("POST", `/api/signals/${id}/triggers/cu/secret`, { kind: "hmac", secret });
  assert.equal(set.status, 201, JSON.stringify(set.body));
  assert.equal(set.body.secret, undefined, "a supplied secret is not echoed");
  assert.equal(set.body.supplied, true);
  assert.equal(set.body.url, "/sg/supplied/cu");

  const body = JSON.stringify({ event: "taskUpdated", task_id: "abc123" });
  const bare = createHmac("sha256", secret).update(body).digest("hex");
  assert.equal((await call("POST", "/sg/supplied/cu", body, { "x-signature": "0".repeat(64) })).status, 404);
  const ok = await call("POST", "/sg/supplied/cu", body, { "x-signature": bare });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  await call("DELETE", `/api/signals/supplied?force=1`);
});

test("delete refuses a signal with live runs unless forced", async () => {
  const refused = await call("DELETE", "/api/signals/hooked");
  assert.equal(refused.status, 409);
  const forced = await call("DELETE", "/api/signals/hooked?force=1");
  assert.equal(forced.status, 200);
  assert.equal(forced.body.cancelled, 1);
  assert.equal((await call("GET", "/api/signals/hooked")).status, 404);
});

test("templates list and install as drafts", async () => {
  const list = await call("GET", "/api/signals/templates");
  assert.ok(list.body.templates.length >= 3);
  const installed = await call("POST", "/api/signals/templates/pr-review/install", OWNER);
  assert.equal(installed.status, 201, JSON.stringify(installed.body));
  assert.equal(installed.body.signal.status, "draft");
  assert.equal((await call("POST", "/api/signals/templates/pr-review/install", OWNER)).status, 409);
  const detail = await call("GET", "/api/signals/pr-review");
  assert.deepEqual(detail.body.issues.filter((i: { level: string }) => i.level === "error"), []);
});

test("the copilot: a proposal against the live draft, applied through edits/apply", async () => {
  const created = await call("POST", "/api/signals", { slug: "copiloted", name: "Copiloted", ...OWNER });
  const id = created.body.signal.id as string;
  const sid = "copilot-thread-1";
  const door = (path: string, body: unknown) => call("POST", `/sx/${derive("sx", sid)}/${sid}${path}`, body);

  assert.equal((await door("/propose", { summary: "x", ops: [] })).status, 422, "not a copilot thread yet");
  await call("POST", `/api/signals/${id}/copilot`, { sessionId: sid });
  assert.equal((await door("/draft", {})).status, 409, "no draft pushed yet");
  const draft = { nodes: [], edges: [], triggers: [{ id: "manual", type: "manual" }] };
  await call("PUT", `/api/signals/${id}/copilot/draft`, { definition: draft, settings: {} });
  assert.equal((await door("/draft", {})).body.definition.nodes.length, 0);

  const ops = [{ op: "add_node", node: { id: "done", type: "end", name: "Done" } }];
  const proposed = await door("/propose", { summary: "Add an end", ops });
  assert.equal(proposed.status, 200, JSON.stringify(proposed.body));
  assert.ok(proposed.body.changes.length > 0);
  // The working copy now holds the pending proposal.
  assert.equal((await door("/draft", {})).body.definition.nodes.length, 1);
  assert.equal((await door("/propose", { summary: "bad", ops: [{ op: "remove_node", id: "nope" }] })).status, 422);

  const list = await call("GET", `/api/signals/${id}/copilot/proposals`);
  const p = list.body.proposals[0];
  const applied = await call("POST", "/api/signals/edits/apply", { definition: draft, settings: {}, ops: p.ops });
  assert.equal(applied.body.definition.nodes[0].id, "done");
  assert.equal((await call("POST", `/api/signals/${id}/copilot/proposals/${p.id}`, { status: "applied" })).body.proposal.status, "applied");
  assert.equal((await door("/reference", { type: "agent.run" })).body.type, "agent.run");
  assert.equal((await call("POST", `/sx/wrong/${sid}/draft`, {})).status, 404);
});

test("saved simulations: create, list, edit and delete a scenario per signal", async () => {
  const created = await call("POST", "/api/signals", { slug: "sim-scenarios", name: "Sim scenarios", ...OWNER });
  const id = created.body.signal.id as string;
  assert.equal((await call("POST", `/api/signals/${id}/simulations`, { name: "  " })).status, 400, "a scenario needs a name");

  const made = await call("POST", `/api/signals/${id}/simulations`, { name: "Happy path", input: { id: 7 }, overrides: { fetch: { results: [{ ok: true }] } } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const simId = made.body.simulation.id as string;
  assert.deepEqual(made.body.simulation.input, { id: 7 });

  const patched = await call("PATCH", `/api/signals/sim-scenarios/simulations/${simId}`, { name: "Renamed", input: { id: 8 } });
  assert.equal(patched.body.simulation.name, "Renamed");
  assert.deepEqual(patched.body.simulation.overrides, { fetch: { results: [{ ok: true }] } }, "a patch keeps what it does not name");

  const list = await call("GET", `/api/signals/${id}/simulations`);
  assert.deepEqual(list.body.simulations.map((s: { name: string }) => s.name), ["Renamed"]);
  assert.equal((await call("PATCH", `/api/signals/${id}/simulations/nope`, { name: "x" })).status, 404);

  assert.equal((await call("DELETE", `/api/signals/${id}/simulations/${simId}`)).status, 200);
  assert.equal((await call("DELETE", `/api/signals/${id}/simulations/${simId}`)).status, 404);
  assert.equal((await call("GET", `/api/signals/${id}/simulations`)).body.simulations.length, 0);
});
