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
const { buildHarnessRequest, findHarnessTool } = await import("../../src/harness-tools.js");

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
    sql`truncate signal_schedule, signal_mailbox, signal_resource_holders, signal_resources, signal_outbox, signal_counters, signal_events, signal_asks, signal_event_log, signal_instances, signal_versions, signal_simulations, signal_simulation_runs, signal_trigger_state, signals restart identity cascade`,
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
  // Each template says what install must ask for: its settings schema and the
  // secret prompts (label/hint only — a value is never sent back out).
  const zoom = list.body.templates.find((t: { slug: string }) => t.slug === "zoom-team-chat");
  assert.ok(zoom, "the Zoom template ships");
  assert.deepEqual(zoom.triggerSecrets.map((s: { triggerId: string }) => s.triggerId), ["zoom-chat"]);
  assert.match(zoom.triggerSecrets[0].label, /Zoom/);
  assert.ok(zoom.settingsSchema?.required?.includes("publicUrl"), "Zoom asks for its public URL");
  const prInfo = list.body.templates.find((t: { slug: string }) => t.slug === "pr-review");
  assert.deepEqual(prInfo.triggerSecrets.map((s: { triggerId: string }) => s.triggerId), ["github"]);

  const installed = await call("POST", "/api/signals/templates/pr-review/install", { ...OWNER, triggerSecrets: { github: "gh-secret-1234567890" } });
  assert.equal(installed.status, 201, JSON.stringify(installed.body));
  assert.equal(installed.body.signal.status, "draft");
  assert.equal((await call("POST", "/api/signals/templates/pr-review/install", OWNER)).status, 409);
  const prDetail = await call("GET", "/api/signals/pr-review");
  const prState = (prDetail.body.signal.triggerState ?? prDetail.body.triggerState ?? []).find((t: { triggerId: string }) => t.triggerId === "github");
  assert.equal(prState?.hasSecret, true, "the supplied secret is stored at install, ready before GitHub is configured");

  // A short secret is refused with the stored-secret rule, an unlisted trigger
  // is refused outright, and settings are checked against the template's schema.
  assert.equal((await call("POST", "/api/signals/templates/bug-triage/install", { ...OWNER, triggerSecrets: { github: "short" } })).status, 422);
  assert.equal((await call("POST", "/api/signals/templates/bug-triage/install", { ...OWNER, triggerSecrets: { nope: "long-enough-secret-1" } })).status, 422, "a template only takes secrets on the triggers it listed");
  assert.equal((await call("POST", "/api/signals/templates/zoom-team-chat/install", OWNER)).status, 422, "Zoom's required publicUrl is enforced at install");
  const zoomOk = await call("POST", "/api/signals/templates/zoom-team-chat/install", {
    ...OWNER,
    slug: "zoom-test-inst",
    settings: { publicUrl: "https://hooks.example.com" },
    triggerSecrets: { "zoom-chat": "zoom-secret-token-123456" },
  });
  assert.equal(zoomOk.status, 201, JSON.stringify(zoomOk.body));
  assert.equal(zoomOk.body.signal.settings.publicUrl, "https://hooks.example.com");

  const detail = await call("GET", "/api/signals/pr-review");
  assert.deepEqual(detail.body.issues.filter((i: { level: string }) => i.level === "error"), []);
});

test("the assistant's tools: proposals stack on the live draft, apply through edits/apply, and refuse bad ops", async () => {
  const created = await call("POST", "/api/signals", { slug: "copiloted", name: "Copiloted", ...OWNER });
  const id = created.body.signal.id as string;
  const { signalCopilot } = await import("../../src/helpers/signal-copilot.js");
  const draft = { nodes: [], edges: [], triggers: [{ id: "manual", type: "manual" }] };
  // A turn's tools read the draft the builder sent with the message, never the saved copy.
  const tools = await signalCopilot.tools!({ scope: `signal:${id}`, signalId: id, data: { draft: { definition: draft, settings: {} } } });
  const run = async (name: string, input: unknown) => (await tools[name]!.execute(input as never, {})) as Record<string, unknown>;

  assert.equal(((await run("get_workflow", {})) as { steps: unknown[] }).steps.length, 0);
  const ops = [{ op: "add_node", node: { id: "done", type: "end", name: "Done" } }];
  const proposed = await run("propose_changes", { summary: "Add an end", ops });
  assert.ok((proposed.changes as string[]).length > 0);
  // The turn's working copy now holds the proposal.
  assert.equal(((await run("get_workflow", {})) as { steps: unknown[] }).steps.length, 1);
  await assert.rejects(() => run("propose_changes", { summary: "bad", ops: [{ op: "remove_node", id: "nope" }] }), /nope/);

  const applied = await call("POST", "/api/signals/edits/apply", { definition: draft, settings: {}, ops });
  assert.equal(applied.body.definition.nodes[0].id, "done");
  assert.equal(((await run("describe_node_type", { type: "agent.run" })) as { type: string }).type, "agent.run");
  // The copilot mode of the signals MCP server is gone: a thread no run spawned gets no door.
  assert.equal((await app.fetch(new Request(`http://local/sx/${derive("sx", "t1")}/t1/draft`, { method: "POST", body: "{}" }))).status, 404);
});

test("signals_delete: the harness operation deletes by slug, and needs force while a run is live", async () => {
  const tool = findHarnessTool("signals_delete");
  assert.ok(tool, "the catalog offers it");
  assert.equal(tool.destructive, true);
  const run = (args: Record<string, unknown>) => {
    const request = buildHarnessRequest(tool, args);
    return call(request.method, request.path, request.body);
  };

  const definition = {
    triggers: [{ id: "manual", type: "manual" }],
    nodes: [{ id: "ok", type: "ask", config: { kind: "approval", title: "Go?" } }],
    edges: [],
  };
  const created = await call("POST", "/api/signals", { slug: "delete-me", name: "Delete me", definition, ...OWNER });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal((await call("POST", "/api/signals/delete-me/publish", { status: "active" })).status, 200);
  const started = await call("POST", "/api/signals/delete-me/start", { subject: { type: "test", id: "1" } });
  assert.equal(started.status, 201, JSON.stringify(started.body));

  const refused = await run({ id: "delete-me" });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.details.liveRuns, 1);
  assert.equal((await call("GET", "/api/signals/delete-me")).status, 200, "a refusal leaves it there");

  const forced = await run({ id: "delete-me", force: "1" });
  assert.equal(forced.status, 200, JSON.stringify(forced.body));
  assert.equal(forced.body.cancelled, 1);
  assert.equal((await call("GET", "/api/signals/delete-me")).status, 404);
  assert.equal((await run({ id: "delete-me" })).status, 404);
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

test("simulation runs: kept on request, listed without their result, opened whole, deleted, capped", async () => {
  const definition = { triggers: [{ id: "manual", type: "manual" }], nodes: [{ id: "done", type: "end", config: { output: "={ n: input.n }" } }], edges: [] };
  const created = await call("POST", "/api/signals", { slug: "sim-runs", name: "Sim runs", definition, ...OWNER });
  const id = created.body.signal.id as string;

  const unsaved = await call("POST", `/api/signals/${id}/simulate`, { input: { n: 1 } });
  assert.equal(unsaved.body.runId, undefined, "a run is kept only when it asks");
  assert.equal((await call("GET", `/api/signals/${id}/simulation-runs`)).body.runs.length, 0);

  const saved = await call("POST", `/api/signals/${id}/simulate`, { input: { n: 2 }, save: { scenarioName: "Two" } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const runId = saved.body.runId as string;
  assert.match(runId, /^simrun/);

  const list = (await call("GET", `/api/signals/${id}/simulation-runs`)).body.runs as Array<Record<string, unknown>>;
  assert.equal(list.length, 1);
  assert.equal(list[0].scenarioName, "Two");
  assert.equal(list[0].status, "completed");
  assert.equal(list[0].stepCount, saved.body.steps.length);
  assert.equal(list[0].result, undefined, "the list never carries the result");

  const opened = await call("GET", `/api/signals/${id}/simulation-runs/${runId}`);
  assert.deepEqual(opened.body.run.result.instance.context.result, { n: 2 });
  assert.equal((await call("GET", `/api/signals/${id}/simulation-runs/nope`)).status, 404);

  for (let i = 0; i < 31; i++) await call("POST", `/api/signals/${id}/simulate`, { input: { n: i }, save: {} });
  const capped = (await call("GET", `/api/signals/${id}/simulation-runs`)).body.runs as Array<{ id: string }>;
  assert.equal(capped.length, 30, "the newest 30 are kept");
  assert.ok(!capped.some((r) => r.id === runId), "the oldest went first");

  const keep = capped[0].id;
  assert.equal((await call("DELETE", `/api/signals/${id}/simulation-runs/${keep}`)).status, 200);
  assert.equal((await call("DELETE", `/api/signals/${id}/simulation-runs/${keep}`)).status, 404);
});

test("a scenario keeps its run setup and its step scripts, and runs by id", async () => {
  // A wait and an ask: the two kinds of step a scenario answers instead of an outside call.
  const definition = {
    triggers: [{ id: "manual", type: "manual" }],
    nodes: [
      { id: "wait", type: "wait.event", config: { event: "reply.received", timeoutMinutes: 30 } },
      { id: "ok", type: "ask", config: { kind: "approval", title: "Send?" } },
      { id: "sent", type: "end", config: { output: "={ text: nodes.wait.text, lead: subject.id, tz: state.tz, at: localTime(now(), state.tz) }" } },
      { id: "quiet", type: "end", config: { output: "={ quiet: true }" } },
    ],
    edges: [
      { id: "a", source: "wait", target: "ok" },
      { id: "b", source: "wait", sourcePort: "timeout", target: "quiet" },
      { id: "c", source: "ok", sourcePort: "approve", target: "sent" },
    ],
  };
  const created = await call("POST", "/api/signals", { slug: "scenario-setup", name: "Scenario setup", definition, ...OWNER });
  const id = created.body.signal.id as string;

  const setup = { startAt: "2026-12-01T12:00:00+02:00", subject: { type: "lead", id: 42 }, state: { tz: "Africa/Cairo" } };
  const made = await call("POST", `/api/signals/${id}/simulations`, { name: "Replies and is approved", setup, overrides: { wait: { results: [{ text: "yes please" }] }, ok: { results: ["approve"] } } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual(made.body.simulation.setup, { ...setup, subject: { type: "lead", id: "42" } });
  assert.equal((await call("POST", `/api/signals/${id}/simulations`, { name: "Bad clock", setup: { startAt: "noon" } })).status, 400, "a start time must be an ISO time");

  const simId = made.body.simulation.id as string;
  const ran = await call("POST", `/api/signals/${id}/simulations/${simId}/run`, {});
  assert.equal(ran.status, 200, JSON.stringify(ran.body));
  assert.equal(ran.body.instance.status, "completed");
  // The two answers take a simulated minute each, from the scenario's own clock.
  assert.deepEqual(ran.body.instance.context.result, { text: "yes please", lead: "42", tz: "Africa/Cairo", at: "12:02" });
  assert.ok(ran.body.steps.find((s: { nodeId: string; kind: string }) => s.nodeId === "wait" && s.kind === "done").scripted);
  assert.equal((await call("POST", `/api/signals/${id}/simulations/nope/run`, {})).status, 404);
  assert.equal(ran.body.checks, undefined, "a scenario that says nothing about its outcome answers with the run alone");

  // A scenario that says what must come out answers with one check per statement; a wrong one shows as failing.
  const withExpect = (expect: unknown) => call("POST", `/api/signals/${id}/simulations`, { name: `Expect ${JSON.stringify(expect)}`.slice(0, 60), setup: { ...setup, expect }, overrides: { wait: { results: [{ text: "yes please" }] }, ok: { results: ["approve"] } } });
  const right = await withExpect({ status: "completed", result: { text: "yes please", lead: "42" }, visits: ["sent"] });
  assert.equal(right.status, 201, JSON.stringify(right.body));
  assert.deepEqual(right.body.simulation.setup.expect, { status: "completed", result: { text: "yes please", lead: "42" }, visits: ["sent"] }, "the expectation is stored with the setup");
  const rightRun = await call("POST", `/api/signals/${id}/simulations/${right.body.simulation.id}/run`, {});
  assert.deepEqual(rightRun.body.checks.map((c: { ok: boolean }) => c.ok), [true, true, true, true], rightRun.body.checks.map((c: { label: string }) => c.label).join("; "));
  const wrongOne = await withExpect({ status: "cancelled", visits: ["quiet"] });
  const wrongRun = await call("POST", `/api/signals/${id}/simulations/${wrongOne.body.simulation.id}/run`, {});
  assert.deepEqual(wrongRun.body.checks.filter((c: { ok: boolean }) => !c.ok).map((c: { label: string }) => c.label), ["the run cancelled", "quiet ran"]);
  assert.equal((await withExpect({ status: "completed", statuss: 1 })).status, 400, "an unknown key in expect is refused, not left unchecked");

  // The same request as one call, with a starting state.
  const direct = await call("POST", `/api/signals/${id}/simulate`, { state: { tz: "Asia/Riyadh" }, startAt: setup.startAt, script: { nodes: { wait: { visits: [{ port: "out", output: { text: "forced" } }] }, ok: { visits: [{ port: "approve" }] } } } });
  assert.deepEqual(direct.body.instance.context.result, { text: "forced", lead: "1", tz: "Asia/Riyadh", at: "13:00" });

  // A patch that does not name the setup keeps it; null clears it.
  const renamed = await call("PATCH", `/api/signals/${id}/simulations/${simId}`, { name: "Renamed" });
  assert.equal(renamed.body.simulation.setup.startAt, setup.startAt);
  const cleared = await call("PATCH", `/api/signals/${id}/simulations/${simId}`, { setup: null });
  assert.equal(cleared.body.simulation.setup, null);
});

test("a template installs with its scenarios and the templates it requires", async () => {
  const list = await call("GET", "/api/signals/templates");
  const busy = list.body.templates.find((t: { slug: string }) => t.slug === "sdr-busy-retry");
  assert.deepEqual(busy.requires, [{ slug: "sdr-handoff", name: "AI SDR: handoff to a human SDR" }]);
  assert.equal(busy.scenarios.length, 4);
  assert.ok(busy.scenarios.every((s: { name: string; description: string }) => s.name && s.description));
  assert.equal(busy.category, "sales");

  const installed = await call("POST", "/api/signals/templates/sdr-busy-retry/install", OWNER);
  assert.equal(installed.status, 201, JSON.stringify(installed.body));
  assert.deepEqual(installed.body.alongside.map((s: { slug: string }) => s.slug), ["sdr-handoff"]);
  const id = installed.body.signal.id as string;

  const scenarios = (await call("GET", `/api/signals/${id}/simulations`)).body.simulations as Array<{ id: string; name: string; setup: { startAt?: string; state?: unknown } }>;
  assert.deepEqual(scenarios.map((s) => s.name), busy.scenarios.map((s: { name: string }) => s.name), "in the template's order");
  assert.ok(scenarios.every((s) => s.setup?.startAt && s.setup?.state));
  assert.equal((await call("GET", "/api/signals/sdr-handoff/simulations")).body.simulations.length, 5, "the required template brought its own");

  // The fifteenth busy result: the scenario runs through the required signal's draft too.
  const fifteenth = scenarios.find((s) => s.name.startsWith("The fifteenth"))!;
  const ran = await call("POST", `/api/signals/${id}/simulations/${fifteenth.id}/run`, {});
  assert.equal(ran.status, 200, JSON.stringify(ran.body));
  assert.deepEqual(ran.body.instance.context.result, { next: "end", reason: "not_connecting" });
  // The scenario brings what must come out with it, and the run says it did.
  assert.ok(ran.body.checks.length > 1 && ran.body.checks.every((c: { ok: boolean }) => c.ok), JSON.stringify(ran.body.checks));
  assert.ok(ran.body.steps.some((s: { signal: string; nodeId: string }) => s.signal === "sdr-handoff" && s.nodeId === "assign"));

  // A required template already in the workspace is left as it is.
  const wrong = await call("POST", "/api/signals/templates/sdr-wrong-contact/install", OWNER);
  assert.equal(wrong.status, 201);
  assert.deepEqual(wrong.body.alongside, []);
});

test("settings outside the builder: saved onto the draft, checked against the schema, published on request", async () => {
  const definition = {
    schemaVersion: 1,
    settingsSchema: { type: "object", properties: { subjects: { type: "array", items: { type: "string" } }, perDay: { type: "integer" }, tz: { type: "string" } }, required: ["subjects"] },
    triggers: [{ id: "manual", type: "manual" }],
    nodes: [{ id: "done", type: "end", config: {} }],
    edges: [],
  };
  const created = await call("POST", "/api/signals", { slug: "subjects", name: "Subjects", definition, settings: { subjects: ["one"], perDay: 1, tz: "UTC" }, ...OWNER });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.signal.id as string;

  // A value the schema refuses is refused here, not at publish.
  const bad = await call("POST", `/api/signals/${id}/settings`, { settings: { subjects: "one" } });
  assert.equal(bad.status, 422, "subjects must be a list");
  assert.equal((await call("GET", `/api/signals/${id}`)).body.signal.settings.subjects[0], "one", "the refused write changed nothing");

  // dryRun parses without writing.
  const dry = await call("POST", `/api/signals/${id}/settings`, { settings: { subjects: ["a", "b"] }, dryRun: true });
  assert.equal(dry.status, 200, JSON.stringify(dry.body));
  assert.equal((await call("GET", `/api/signals/${id}`)).body.signal.settings.subjects[0], "one", "a dry run wrote nothing");

  const saved = await call("POST", `/api/signals/${id}/settings`, { settings: { subjects: ["a", "b"], perDay: 2, tz: "UTC" } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(saved.body.signal.settings.subjects, ["a", "b"]);

  // Saving alone makes no version; publishing does, and it carries the settings.
  const before = await call("GET", `/api/signals/${id}`);
  assert.equal(before.body.versions.length, 0, "saving is not publishing");
  const published = await call("POST", `/api/signals/${id}/settings`, { settings: { subjects: ["c"], perDay: 3, tz: "UTC" }, publish: true, note: "subjects" });
  assert.equal(published.status, 200, JSON.stringify(published.body));
  assert.equal(published.body.version.version, 1);
  const after = await call("GET", `/api/signals/${id}`);
  assert.deepEqual(after.body.liveSettings.subjects, ["c"], "the version carries the settings a run reads");
});
