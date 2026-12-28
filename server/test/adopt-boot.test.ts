// A server restart over DAEDALUS_SANDBOX=hosted, in one process: the first
// manager shuts down (detaching, not killing), a second boots and adopts.
// Asserts: the process is taken over with no second `initialize`, a prompt that
// finished while the server was "down" ends its turn via `adoptTurn`, the saved
// offset counts host LINES (the stub prints a blank and a non-JSON line), a dead
// host's row is dropped and a stray host is killed. And the session is ATTACHED:
// no `session/resume`/`session/load` reaches a process that still holds it, so a
// turn in flight keeps running; only a row that saved no session is re-opened.
// Run: pnpm test:adopt-boot
import "./require-temp-data.js";
process.env.DAEDALUS_SANDBOX = "hosted";
process.env.DAEDALUS_AGENT_HOST_LINGER_MS = "60000";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { writeJson } from "../src/config.js";
import type { Profile } from "../src/profiles.js";
import type { ThreadCommand, ThreadEvent } from "../src/protocol.js";

const dataDir = process.env.DAEDALUS_DATA_DIR!;
rmSync(dataDir, { recursive: true, force: true });
const cwd = join(dataDir, "ws");
mkdirSync(cwd, { recursive: true });
const logPath = join(dataDir, "stub.log");
const gatePath = join(dataDir, "gate");
writeFileSync(gatePath, "closed");
const countPath = join(dataDir, "lines");
writeFileSync(logPath, "");
writeFileSync(countPath, "0");
const stubPath = join(dataDir, "stub-agent.mjs");
// One-session ACP agent. Prints a blank line and a non-JSON line after
// `initialize`; a prompt "slow" waits for the gate file; every stdout line is counted.
// Re-opening a session that is live (`session/resume`/`load`) REPLACES it, which
// cancels its prompt in flight: what the Daedalus agent does (agent/src/app.ts).
writeFileSync(
  stubPath,
  `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const [log, gate, count] = process.argv.slice(2);
let lines = 0;
const w = (s) => { process.stdout.write(s + "\\n"); writeFileSync(count, String(++lines)); };
const out = (m) => w(JSON.stringify(m));
const reply = (id, result) => out({ jsonrpc: "2.0", id, result });
const asking = new Map();
const running = new Map(); // sessionId -> cancel the "slow" prompt in flight
const MODES = { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }, { id: "plan", name: "Plan" }] };
const OPTIONS = [{ id: "tone", name: "Tone", type: "select", currentValue: "plain", options: [{ value: "plain", name: "Plain" }, { value: "loud", name: "Loud" }] }];
createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (!msg.method) {
    // The answer to a permission request this stub sent: record it, then finish (or wait for the gate).
    const a = asking.get(msg.id);
    if (a) {
      asking.delete(msg.id);
      appendFileSync(log, JSON.stringify({ method: "answered", id: msg.id, outcome: msg.result?.outcome ?? null }) + "\\n");
      a();
    }
    return;
  }
  appendFileSync(log, JSON.stringify({ method: msg.method, sessionId: msg.params?.sessionId ?? null }) + "\\n");
  switch (msg.method) {
    case "initialize":
      reply(msg.id, { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } });
      w("");
      return w("noise: not json");
    case "session/new": return reply(msg.id, { sessionId: "stub-" + process.pid, modes: MODES, configOptions: OPTIONS });
    case "session/set_mode": return reply(msg.id, {});
    case "session/resume": case "session/load":
      running.get(msg.params.sessionId)?.();
      return reply(msg.id, {});
    case "session/prompt": {
      const { sessionId, prompt } = msg.params;
      const text = prompt.find((b) => b.type === "text")?.text ?? "";
      const finish = () => {
        out({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "echo:" + text } } } });
        reply(msg.id, { stopReason: "end_turn" });
      };
      if (text === "ask" || text === "askslow") {
        const id = 9000 + Math.floor(Math.random() * 1000);
        asking.set(id, () => {
          if (text === "ask") return finish();
          const t = setInterval(() => { if (readFileSync(gate, "utf8") === "open") { clearInterval(t); finish(); } }, 20);
        });
        return out({ jsonrpc: "2.0", id, method: "session/request_permission", params: { sessionId, toolCall: { toolCallId: "tc-" + id, title: "do it" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }] } });
      }
      if (text !== "slow") return finish();
      const t = setInterval(() => { if (readFileSync(gate, "utf8") === "open") { clearInterval(t); running.delete(sessionId); finish(); } }, 20);
      running.set(sessionId, () => {
        clearInterval(t);
        running.delete(sessionId);
        appendFileSync(log, JSON.stringify({ method: "cancelled", sessionId }) + "\\n");
        reply(msg.id, { stopReason: "cancelled" });
      });
      return;
    }
    default: return out({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "no " + msg.method } });
  }
});
`,
);
writeJson(join(dataDir, "agents.json"), [
  { id: "stub", name: "Stub", command: process.execPath, args: [stubPath, logPath, gatePath, countPath], env: {} },
]);

const { SessionManager } = await import("../src/sessions.js");
const { agentProcesses, db, sessionTurnChanges } = await import("../src/db/index.js");
const { seedAgents } = await import("../src/registry.js");
const { sandbox } = await import("../src/sandbox/index.js");
const { adoptAgents } = await import("../src/adopt-boot.js");
const { loadProcessStates, saveProcessState } = await import("../src/adopt-state.js");

class MockWs extends EventEmitter {
  sent: string[] = [];
  readyState = 1;
  send(line: string, cb?: (error?: Error) => void) {
    this.sent.push(line);
    cb?.();
  }
  close() {
    this.emit("close");
  }
  of<K extends ThreadEvent["ev"]>(ev: K): Extract<ThreadEvent, { ev: K }>[] {
    return this.sent.map((l) => JSON.parse(l) as ThreadEvent).filter((e) => e.ev === ev) as Extract<ThreadEvent, { ev: K }>[];
  }
}
const { createProfile } = await import("../src/profiles.js");
const { createProject } = await import("../src/projects.js");
// Stored rows, not literals: boot adoption reads the thread's profile and project back from the database.
const profile: Profile = await createProfile({ name: "test", agents: { stub: {} }, baseUrl: "", apiKey: "k", models: [], defaultModel: "", smallModel: "", logoUrl: "" } as never);
const project = await createProject({ name: "ws", cwd, description: null } as never);
const send = (ws: MockWs, command: ThreadCommand) => ws.emit("message", Buffer.from(JSON.stringify(command)));
const waitFor = async (predicate: () => boolean | Promise<boolean>, what: string) => {
  for (let i = 0; i < 160 && !(await predicate()); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(await predicate(), `timed out waiting for ${what}`);
};
const logged = () => readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { method: string; sessionId: string | null; id?: number; outcome?: unknown });
const count = (method: string) => logged().filter((e) => e.method === method).length;
/** Times the agent was asked to open a session it may already hold. */
const reopens = () => count("session/resume") + count("session/load");

await seedAgents();
const first = new SessionManager({}, 60);
await first.ready;
const thread = await first.create(profile, "stub", project);
await thread.bridge!.ready;
const ws1 = new MockWs();
assert.equal(await first.attach(thread.id, ws1 as never), null);
send(ws1, { id: 1, cmd: "prompt", text: "hi" });
await waitFor(() => ws1.of("turn_ended").length === 1, "the first turn");
const slowSentAt = Date.now();
send(ws1, { id: 2, cmd: "prompt", text: "slow" });
await waitFor(() => logged().filter((e) => e.method === "session/prompt").length === 2, "the slow prompt to reach the agent");
const hostId = thread.proc!.id;

// ---- the server goes down: handles detached, rows kept ----
await first.shutdown();
let rows = await loadProcessStates();
const row = rows.find((r) => r.hostId === hostId)!;
assert.ok(row, "the row survives a durable shutdown");
assert.equal(row.offset, Number(readFileSync(countPath, "utf8")), "the saved offset counts host lines (blank and non-JSON ones included)");
assert.equal(row.prompts.length, 1, "the slow prompt is recorded as in flight");
assert.deepEqual(row.sessions?.map((s) => [s.threadId, s.acpSessionId]), [[thread.id, thread.acpSessionId]], "the row names the thread its session belongs to");
assert.equal((await sandbox.list()).some((i) => i.id === hostId), true, "the host is still running");

// ---- while it is down, the prompt completes ----
writeFileSync(gatePath, "open");
await new Promise((r) => setTimeout(r, 300));

// ---- extra hosts: a stray (no row) and a dead row (no host) ----
const stray = await sandbox.spawn({ command: process.execPath, args: ["-e", "setInterval(()=>{},1e6)"], env: {}, cwd });
stray.detach();
await saveProcessState({ hostId: "deadbeef-dead", poolKey: null, agentId: "stub", initResult: row.initResult, nextRequestId: 0, offset: 0, prompts: [] });

// ---- the new server boots and adopts ----
const second = new SessionManager({}, 60);
await second.ready;
const adoption = await adoptAgents(sandbox, second);
assert.equal(adoption.adopted, 1);
// A client that reconnects the moment the server listens, before the thread is bound,
// must wait for the bind and then see a LIVE thread — not an archived one that flips
// live under it (the "error until reload" a restart used to show).
const early = new MockWs();
let earlyDone = false;
const earlyAttach = second.attach(thread.id, early as never).then((r) => { earlyDone = true; return r; });
await new Promise((r) => setTimeout(r, 200));
assert.equal(earlyDone, false, "a reader arriving before the bind waits for it");
await adoption.bind();
assert.equal(await earlyAttach, null);
assert.equal(early.of("attached")[0].archived, false, "…and is handed the live thread, not the archived one");
const live = (second as unknown as { sessions: Map<string, typeof thread> }).sessions.get(thread.id)!;
assert.equal(live.exited, false, "the thread is live on the adopted process");
assert.equal(live.proc!.id, hostId);
assert.equal(logged().filter((e) => e.method === "initialize").length, 1, "no second `initialize`");
assert.equal(logged().filter((e) => e.method === "session/new").length, 1, "no new session");
assert.equal(reopens(), 0, "the session was attached: a process that still holds it is not asked to open it again");
const ws2 = new MockWs();
assert.equal(await second.attach(thread.id, ws2 as never), null);
await waitFor(() => ws2.of("caught_up").length > 0, "the replay");
await waitFor(() => ws2.of("turn_ended").length === 2, "the turn that finished while down to end via adoptTurn");
assert.equal(ws2.of("turn_started").length, 2, "its turn_started was kept in the journal");
{
  // Wall clock from the original start (downtime included), not 0; tool time is not invented.
  const ended = ws2.of("turn_ended")[1];
  assert.ok(ended.durationMs !== undefined && ended.durationMs >= 300, `an adopted turn keeps its duration (got ${ended.durationMs})`);
  assert.ok(ended.durationMs <= Date.now() - slowSentAt + 50, "…and no more than the real elapsed time");
  assert.equal(ended.toolDurationMs, undefined, "tool time died with the old server and is left unset");
}
rows = await loadProcessStates();
assert.equal(rows.find((r) => r.hostId === "deadbeef-dead"), undefined, "a row with no host is dropped");
await waitFor(async () => !(await sandbox.list()).some((i) => i.id === stray.id), "a host with no row to be killed");
assert.equal(rows.find((r) => r.hostId === hostId)?.prompts.length, 0, "the orphan is settled");

// ---- the thread still works on the adopted process ----
send(ws2, { id: 1, cmd: "prompt", text: "again" });
await waitFor(() => ws2.of("turn_ended").length === 3, "a turn on the adopted process");
assert.equal(logged().filter((e) => e.method === "initialize").length, 1);


// ---- a question the agent is blocked on survives a restart ----
type Live = {
  bridge: {
    pending: Map<string, unknown>;
    answer(id: string, r: unknown): unknown;
    setMode(modeId: string): Promise<void>;
    modes: { currentModeId: string } | null;
    configOptions: { id: string }[];
  };
};
const liveOf = (m: InstanceType<typeof SessionManager>) => (m as unknown as { sessions: Map<string, Live> }).sessions.get(thread.id)!;
const allow = { outcome: { outcome: "selected", optionId: "allow" } };
const reboot = async (prev: InstanceType<typeof SessionManager>, whileDown?: () => Promise<unknown>) => {
  await prev.shutdown();
  await whileDown?.();
  const next = new SessionManager({}, 60);
  await next.ready;
  await next.turnChanges.closeOrphans(); // what boot does before adoption (index.ts)
  const a = await adoptAgents(sandbox, next);
  assert.equal(a.adopted, 1);
  await a.bind();
  const ws = new MockWs();
  assert.equal(await next.attach(thread.id, ws as never), null);
  await waitFor(() => ws.of("caught_up").length > 0, "the replay");
  return { next, ws };
};
writeFileSync(gatePath, "closed");
send(ws2, { id: 2, cmd: "prompt", text: "ask" });
await waitFor(() => ws2.of("permission").length === 1, "the first permission request");
const askedAt = Date.now();
await new Promise((r) => setTimeout(r, 300));
const { next: third, ws: ws3 } = await reboot(second);
assert.equal(ws3.of("permission").length, 1, "the pending permission is shown again to the new server's peer");
const reqId = ws3.of("permission")[0].requestId;
assert.deepEqual([...liveOf(third).bridge.pending.keys()], [reqId], "bridge.pending is rebuilt");
liveOf(third).bridge.answer(reqId, allow);
await waitFor(() => logged().some((e) => e.method === "answered"), "the agent to receive the answer");
await waitFor(() => ws3.of("turn_ended").length === 4, "the blocked turn to complete after the answer");
{
  const ended = ws3.of("turn_ended")[3];
  assert.ok(ended.durationMs !== undefined && ended.durationMs >= 300 && ended.durationMs <= Date.now() - askedAt + 2000, `a turn adopted while running reports its original start (got ${ended.durationMs})`);
}
const stubIds = logged().filter((e) => e.method === "answered").map((e) => e.id);
assert.equal(stubIds.length, 1, "answered once, with the id the agent was waiting on");

// ---- answered before the restart: nothing is re-asked ----
send(ws3, { id: 1, cmd: "prompt", text: "askslow" });
await waitFor(() => ws3.of("permission").length === 2, "the second permission request");
liveOf(third).bridge.answer(ws3.of("permission")[1].requestId, allow);
await waitFor(() => logged().filter((e) => e.method === "answered").length === 2, "the agent to take the second answer");
const { next: fourth, ws: ws4 } = await reboot(third);
assert.equal(ws4.of("permission").length, 0, "an answered question is not re-asked");
assert.equal(liveOf(fourth).bridge.pending.size, 0);
assert.equal((await loadProcessStates()).find((r) => r.hostId === hostId)?.requests?.length, 0);
writeFileSync(gatePath, "open");
await waitFor(() => ws4.of("turn_ended").length === 5, "the adopted, answered turn to finish");

// ---- a turn still running across a restart is attached, never re-opened ----
const echoes = (ws: MockWs, text: string) =>
  ws.of("update").filter((e) => {
    const u = e.update as { sessionUpdate: string; content?: { text?: string } };
    return u.sessionUpdate === "agent_message_chunk" && u.content?.text === text;
  }).length;
const savedSessions = async () => (await loadProcessStates()).find((r) => r.hostId === hostId)?.sessions ?? [];
writeFileSync(gatePath, "closed");
await liveOf(fourth).bridge.setMode("plan");
send(ws4, { id: 1, cmd: "prompt", text: "slow" });
await waitFor(() => count("session/prompt") === 6, "the long prompt to reach the agent");
const { next: fifth, ws: ws5 } = await reboot(fourth);
assert.equal(reopens(), 0, "no adoption so far sent session/resume or session/load");
assert.equal(count("cancelled"), 0, "…so the prompt in flight was never cancelled");
assert.deepEqual(
  (await savedSessions()).map((s) => [s.threadId, s.modes?.currentModeId, s.configOptions.map((o) => o.id)]),
  [[thread.id, "plan", ["tone"]]],
  "the row carries the thread and what its session is set to",
);
assert.equal(liveOf(fifth).bridge.modes?.currentModeId, "plan", "the bridge is rebuilt on the mode the session is on, not the agent's default");
assert.deepEqual(liveOf(fifth).bridge.configOptions.map((o) => o.id), ["tone"], "…with the options the agent offered");
assert.equal(count("session/set_mode"), 1, "…and nothing is re-applied to a session that never lost it");
assert.equal(ws5.of("caught_up")[0].promptActive, true, "the turn is still open after the restart");
// Boot closes every open file-change row before it knows what survived; an adopted turn's is opened again.
const openTurnId = ws5.of("turn_started").at(-1)!.turnId;
const changeRow = async () => (await db.select().from(sessionTurnChanges).where(eq(sessionTurnChanges.turnId, openTurnId)))[0];
await waitFor(async () => (await changeRow())?.endedAt === null, "the adopted turn's file-change row to be open again");
assert.equal(ws5.of("turn_ended").length, 5);
writeFileSync(gatePath, "open");
await waitFor(() => ws5.of("turn_ended").length === 6, "the adopted turn to finish by itself");
await waitFor(async () => typeof (await changeRow())?.endedAt === "number", "its file-change row to close when the turn really ends");
assert.equal(echoes(ws5, "echo:slow"), 2, "…with the answer the agent was still working on");

// ---- a row that saved no session (an older server's) is still bound, by re-opening ----
writeFileSync(gatePath, "closed");
send(ws5, { id: 1, cmd: "prompt", text: "slow" });
await waitFor(() => count("session/prompt") === 7, "the next long prompt to reach the agent");
const { next: sixth, ws: ws6 } = await reboot(fifth, () => db.update(agentProcesses).set({ sessions: [] }).where(eq(agentProcesses.hostId, hostId)));
assert.equal(reopens(), 1, "with nothing saved the session is re-opened, as it always was");
const live6 = liveOf(sixth) as unknown as typeof live;
assert.equal(live6.exited, false, "…and the thread is live on the adopted process");
assert.equal(count("cancelled"), 1, "(re-opening is what ends a turn on a runtime that replaces the session: why an attach asks nothing)");
await waitFor(() => ws6.of("turn_ended").length === 7, "the re-opened turn to end");
await waitFor(async () => (await savedSessions()).length === 1, "the row to name the session again, so the next restart attaches");

// ---- an idle thread keeps its process across a restart, and the pick that waits for it ----
sixth.stagePick(thread.id, { options: { tone: "loud" } });
const { next: seventh, ws: ws7 } = await reboot(sixth);
const live7 = liveOf(seventh) as unknown as typeof live;
assert.deepEqual(ws7.of("caught_up")[0].staged, { options: { tone: "loud" } }, "a pick made before the restart still waits for the next turn");
assert.equal(count("session/set_config_option"), 0, "…and was not taken by the restart");
seventh.cancelStaged(live7);
assert.equal(live7.exited, false, "a thread with no turn running is bound to the process that kept running");
assert.equal(ws7.of("attached")[0].archived, false);
assert.equal(live7.proc!.id, hostId);
assert.equal((await sandbox.list()).some((i) => i.id === hostId), true, "…so its host is not ended at boot");
assert.equal(reopens(), 1, "…and it is attached, not re-opened");
send(ws7, { id: 1, cmd: "prompt", text: "after idle" });
await waitFor(() => ws7.of("turn_ended").length === 8, "a turn on the process that stayed up");
assert.equal(echoes(ws7, "echo:after idle"), 1);
assert.equal(reopens(), 1, "the next message costs no session/load");
assert.equal(count("initialize"), 1, "…and no new process");

// ---- explicit retire still kills ----
seventh.retire(live7);
await waitFor(async () => !(await sandbox.list()).some((i) => i.id === hostId), "the host to end after a retire");
await waitFor(async () => !(await db.select().from(agentProcesses).where(eq(agentProcesses.hostId, hostId))).length, "its row to go");

// ---- a bind that throws for one claim must not strand the next ----
{
  const { AcpPool } = await import("../src/acp-connection.js");
  const fakeId = "fake-claims-host";
  const state = { hostId: fakeId, poolKey: null, agentId: "stub", initResult: row.initResult, nextRequestId: 5, offset: 0, prompts: [
    { acpSessionId: "sA", requestId: 3, turnId: "tA" }, { acpSessionId: "sB", requestId: 4, turnId: "tB" } ] };
  await saveProcessState(state);
  const { PassThrough } = await import("node:stream");
  const h = Object.assign(new EventEmitter(), {
    id: fakeId, pid: 1, running: true, lossy: false, offset: 0, exited: new Promise(() => {}),
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {}, detach() {},
  });
  const fakeSb = { durable: true, list: async () => [{ id: fakeId }], attach: async () => h, spawn: async () => h } as never;
  const released: string[] = [];
  const mgr = {
    claimForAdopt: (acpSessionId: string) => ({ sessionId: acpSessionId, acpSessionId, release: () => void released.push(acpSessionId) }),
    bindAdopted: async (_c: unknown, _conn: unknown, made: () => void) => {
      made();
      return { adoptTurn: () => { throw new Error("boom"); } };
    },
  };
  const r = await adoptAgents(fakeSb, mgr as never, new AcpPool());
  assert.equal(r.adopted, 1);
  await r.bind();
  assert.deepEqual([...new Set(released)].sort(), ["sA", "sB"], "every claim is released even when adoptTurn throws");
}

// ---- a server whose sandbox cannot see hosts leaves every row alone ----
{
  /* A second server under `direct` on the same database (a dev instance, a route
     test): its `list()` is empty by construction, and reconciling on it dropped
     the rows of agents another server was still running. */
  const { DirectSandbox } = await import("../src/sandbox/direct.js");
  const other = "someone-elses-host";
  await saveProcessState({ hostId: other, poolKey: null, agentId: "stub", initResult: row.initResult, nextRequestId: 0, offset: 0, prompts: [] });
  const r = await adoptAgents(new DirectSandbox(), second);
  assert.equal(r.adopted, 0);
  await r.bind();
  assert.ok((await loadProcessStates()).some((s) => s.hostId === other), "its boot does not drop the row of a host it cannot see");
  await db.delete(agentProcesses).where(eq(agentProcesses.hostId, other));
}

for (const i of await sandbox.list()) await (await sandbox.attach(i.id, 0)).kill();
rmSync(dataDir, { recursive: true, force: true });
console.log("adopt-boot: all assertions passed");
process.exit(0);
