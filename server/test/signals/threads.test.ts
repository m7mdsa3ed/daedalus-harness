// The threads a signal's Agent turns run in, against a real SessionManager and a
// scripted ACP agent: born open, left closed by the signal's own turns and by the
// harness's notices once a person closed one, and opened again by a person.
// Run: pnpm test:signal-threads
import "../require-temp-data.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeJson } from "../../src/config.js";
import type { AgentTurnCompleted, StartAgentTurnInput } from "../../src/signals/capabilities.js";

const dataDir = process.env.DAEDALUS_DATA_DIR!;
rmSync(dataDir, { recursive: true, force: true });
const cwd = join(dataDir, "ws");
mkdirSync(cwd, { recursive: true });
const gate = join(dataDir, "gate");
writeFileSync(gate, "closed");
const stub = join(dataDir, "stub-agent.mjs");
// "hold" waits for the gate to open, so a turn can be looked at while it runs; any other
// takes a moment, because `SignalThreads` listens for a turn's end only once it has written
// the turn down. A repair turn is answered with the JSON the first reply left out.
writeFileSync(
  stub,
  `import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const gate = process.argv[2];
const fence = String.fromCharCode(96).repeat(3);
const out = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const reply = (id, result) => out({ jsonrpc: "2.0", id, result });
createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (!msg.method) return;
  switch (msg.method) {
    case "initialize": return reply(msg.id, { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } });
    case "session/new": return reply(msg.id, { sessionId: "stub-" + process.pid });
    case "session/resume": case "session/load": return reply(msg.id, {});
    case "session/prompt": {
      const { sessionId, prompt } = msg.params;
      const text = prompt.find((b) => b.type === "text")?.text ?? "";
      const finish = () => {
        const body = text.startsWith("Your previous reply") ? fence + "json\\n{\\"ok\\":true}\\n" + fence : "done";
        out({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: body } } } });
        reply(msg.id, { stopReason: "end_turn" });
      };
      if (!text.startsWith("hold")) return setTimeout(finish, 200);
      const t = setInterval(() => { if (readFileSync(gate, "utf8") === "open") { clearInterval(t); finish(); } }, 20);
      return;
    }
    default: if (msg.id !== undefined) out({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "no " + msg.method } });
  }
});
`,
);
writeJson(join(dataDir, "agents.json"), [{ id: "stub", name: "Stub", command: process.execPath, args: [stub, gate], env: {} }]);

const { sql } = await import("drizzle-orm");
const { db, signalInstances, signals } = await import("../../src/db/index.js");
const { ASK_EVERYTHING } = await import("../../src/autonomy.js");
const { SessionManager } = await import("../../src/sessions.js");
const { seedAgents } = await import("../../src/registry.js");
const { createProfile } = await import("../../src/profiles.js");
const { createProject } = await import("../../src/projects.js");
const { deliverToThread } = await import("../../src/deliver.js");
const { SignalThreads } = await import("../../src/signals/threads.js");

await db.execute(sql`truncate signal_threads, signal_instances, signals restart identity cascade`);
const profile = await createProfile({ name: "test", agents: { stub: {} }, baseUrl: "", apiKey: "k", models: [], defaultModel: "", smallModel: "", logoUrl: "" } as never);
const project = await createProject({ name: "ws", cwd, description: null } as never);
await seedAgents();

const manager = new SessionManager({}, 60);
await manager.ready;
const now = Date.now();
await db.insert(signals).values({ id: "s", slug: "s", name: "Nightly", status: "active", draft: {}, projectId: project.id, autonomy: ASK_EVERYTHING, createdAt: now, updatedAt: now });

const ended = new Map<string, AgentTurnCompleted>();
const threads = new SignalThreads(manager);
threads.attach(async (event) => {
  const done = event.payload as AgentTurnCompleted;
  ended.set(done.turnId, done);
});

const newRun = async () => {
  const id = randomUUID();
  await db.insert(signalInstances).values({ id, signalId: "s", versionId: "v", subjectType: "github.pr", subjectId: id, status: "running", createdAt: now, updatedAt: now });
  return id;
};
const start = async (instanceId: string, input: Partial<StartAgentTurnInput>) => {
  const started = await threads.startTurn(
    { instanceId, nodeId: "turn", thread: "run", prompt: "go", spawn: { profileId: profile.id, agentId: "stub" }, ...input },
    { signalId: "s", instanceId, nodeId: "turn" },
  );
  assert.ok("turnId" in started, JSON.stringify(started));
  return started;
};
const end = async (turnId: string) => {
  for (let i = 0; i < 400 && !ended.has(turnId); i++) await new Promise((resolve) => setTimeout(resolve, 25));
  const done = ended.get(turnId);
  assert.ok(done, "the turn is reported to its run");
  assert.equal(done.status, "completed", done.error ?? "");
  return done;
};
const closed = (id: string) => manager.get(id)!.closedAt !== null;

// Open from birth, and left open by the signal's own turns.
const run = await newRun();
const first = await start(run, { prompt: "hold on" });
assert.equal(manager.get(first.sessionId)!.bridge?.promptActive, true, "a signal's thread runs its turn");
assert.ok(!closed(first.sessionId), "a thread a signal makes is born open");
const listed = manager.list().find((s) => s.id === first.sessionId)!;
assert.deepEqual(listed.tagIds, ["signal", "github"], "and says so in every list");
writeFileSync(gate, "open");
await end(first.turnId);
assert.ok(!closed(first.sessionId), "its end leaves it open");

// The run's next turn continues the same thread, and a repair turn is one more of its own.
const second = await start(run, { schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] } });
assert.equal(second.sessionId, first.sessionId, "a run continues its own thread");
assert.deepEqual((await end(second.turnId)).object, { ok: true }, "the repair turn ran");
assert.ok(!closed(first.sessionId), "the signal's later turns leave it open");
console.log("signal-threads: born open and kept open ok");

// A thread a person closed stays closed across the signal's turns.
manager.setClosed(first.sessionId, true);
const third = await start(run, {});
assert.equal(third.sessionId, first.sessionId);
await end(third.turnId);
assert.ok(closed(first.sessionId), "the signal's turn does not reopen it");
manager.setClosed(first.sessionId, false);
const fourth = await start(run, {});
assert.equal(fourth.sessionId, first.sessionId);
await end(fourth.turnId);
assert.equal(closed(first.sessionId), false, "a reopened thread stays open");
console.log("signal-threads: closed by a person, kept closed until reopened ok");

// A notice is the harness speaking; a message is a person asking for the thread back.
const fresh = await start(await newRun(), { thread: "new" });
await end(fresh.turnId);
assert.ok(!closed(fresh.sessionId), "a new thread is born open");
manager.setClosed(fresh.sessionId, true);
await deliverToThread(manager, fresh.sessionId, "a run you started has ended", { keepClosed: true });
assert.ok(closed(fresh.sessionId), "a notice leaves it closed");
await manager.get(fresh.sessionId)!.bridge!.whenIdle();
await deliverToThread(manager, fresh.sessionId, "what did you find?");
assert.equal(closed(fresh.sessionId), false, "a question reopens it");
console.log("signal-threads: only a person's words reopen it ok");

// Somebody's own thread is not the signal's to keep closed.
const own = await manager.create(profile, "stub", project);
assert.equal(own.closedAt, null, "a thread a person starts is open");
manager.setClosed(own.id, true);
const borrowed = await start(await newRun(), { thread: "session", sessionId: own.id, spawn: null });
await end(borrowed.turnId);
assert.equal(closed(own.id), false, "a turn in an existing thread reopens it, as any message does");
console.log("signal-threads: an existing thread is reopened ok");

await manager.shutdown();
process.exit(0);
