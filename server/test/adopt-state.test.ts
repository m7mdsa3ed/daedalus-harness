// Adopting an agent process the previous server left running: persisted state
// round-trips, `initialize` is not re-sent, request ids resume above the saved
// mark, and an answer to a prompt the SDK never made becomes an orphan.
// Run: pnpm test:adopt-state
import "./require-temp-data.js";
process.env.DAEDALUS_SANDBOX = "hosted"; // the ledger is only installed for a durable sandbox
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import type { Handle } from "../src/sandbox/index.js";
const { AcpConnection, flushAllProcessStates, SINK } = await import("../src/acp-connection.js");
const { dropProcessState, loadProcessStates, saveProcessProgress, saveProcessState, WireLedger } = await import("../src/adopt-state.js");

class StubHandle extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = 1;
  running = true;
  exited = new Promise<number | null>(() => {});
  sent: { id?: number; method?: string; params?: unknown }[] = [];
  constructor(readonly id: string) {
    super();
    this.stdin.on("data", (b: Buffer) => {
      for (const l of b.toString().split("\n").filter(Boolean)) this.sent.push(JSON.parse(l));
    });
  }
  kill() {}
  detach() {}
  say(m: object) {
    this.stdout.write(JSON.stringify(m) + "\n");
  }
}
const asHandle = (h: StubHandle) => h as unknown as Handle;
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const INIT = { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } };

test("state round-trips", async () => {
  await dropProcessState("h1");
  await saveProcessState({
    hostId: "h1", poolKey: "k", agentId: "a", initResult: INIT as never, nextRequestId: 5, offset: 9,
    prompts: [{ acpSessionId: "s", requestId: 4, turnId: "t" }],
  });
  await saveProcessProgress("h1", { nextRequestId: 8, offset: 20, prompts: [] });
  const row = (await loadProcessStates()).find((s) => s.hostId === "h1")!;
  assert.deepEqual([row.poolKey, row.agentId, row.nextRequestId, row.offset, row.prompts], ["k", "a", 8, 20, []]);
  assert.deepEqual(row.initResult, INIT);
  await dropProcessState("h1");
  assert.equal((await loadProcessStates()).some((s) => s.hostId === "h1"), false);
});

test("a fresh connection persists after initialize and tracks the in-flight prompt", async () => {
  const h = new StubHandle("fresh1");
  const conn = new AcpConnection("a", asHandle(h), false);
  await tick();
  assert.equal(h.sent[0]?.method, "initialize");
  h.say({ jsonrpc: "2.0", id: h.sent[0]!.id, result: INIT });
  await conn.initialized;
  await conn.flush();
  assert.equal((await loadProcessStates()).find((s) => s.hostId === "fresh1")?.nextRequestId, 1024); // the reservation, not the counter

  conn.ledger!.noteTurn("s1", "turn1");
  const p = conn.rpc.agent.request("session/prompt" as never, { sessionId: "s1", prompt: [] } as never);
  await tick();
  const mine = (await loadProcessStates()).find((s) => s.hostId === "fresh1")!;
  assert.deepEqual(mine.prompts, [{ acpSessionId: "s1", requestId: 1, turnId: "turn1" }]);
  h.say({ jsonrpc: "2.0", id: 1, result: { stopReason: "end_turn" } });
  await p;
  await tick();
  assert.deepEqual((await loadProcessStates()).find((s) => s.hostId === "fresh1")!.prompts, []);
  h.emit("exit", 0, null);
  await tick(80);
  assert.equal((await loadProcessStates()).some((s) => s.hostId === "fresh1"), false);
});

test("adopt skips initialize, resumes ids above the mark and surfaces orphans", async () => {
  const h = new StubHandle("adopt1");
  const errors: unknown[][] = [];
  const orig = console.error;
  console.error = (...a) => void errors.push(a);
  try {
    const conn = AcpConnection.adopt(asHandle(h), {
      hostId: "adopt1", poolKey: null, agentId: "a", initResult: INIT as never, nextRequestId: 100, offset: 7,
      prompts: [{ acpSessionId: "s1", requestId: 97, turnId: "t9" }],
    });
    assert.deepEqual(await conn.initialized, INIT);
    const seen: unknown[] = [];
    conn.ledger!.watchOrphans((o) => seen.push(o));
    conn.open();
    h.say({ jsonrpc: "2.0", id: 97, result: { stopReason: "end_turn" } }); // the old server's prompt
    const req = conn.rpc.agent.request("session/close" as never, { sessionId: "s1" } as never);
    await tick();
    assert.equal(h.sent.some((m) => m.method === "initialize"), false);
    assert.equal(h.sent[0]!.id, 100); // never below the saved mark
    h.say({ jsonrpc: "2.0", id: 100, result: {} });
    await req; // the shifted id is translated back for the SDK
    assert.equal(seen.length, 1);
    assert.deepEqual((seen[0] as { turnId: string; reply: unknown }).reply, { result: { stopReason: "end_turn" } });
    assert.equal(conn.ledger!.offset, 9); // 7 + two frames
    assert.equal(conn.ledger!.nextRequestId, 101);
    assert.equal(errors.some((a) => String(a[0]).includes("unknown request")), false);
    h.emit("exit", 0, null);
  } finally {
    console.error = orig;
  }
});

test("offset never passes an undelivered frame, whatever follows it", async () => {
  const l = new WireLedger({ nextRequestId: 0, offset: 10, prompts: [] });
  const release = l.hold();
  const ls = l.lines();
  void ls.readable.pipeTo(new WritableStream());
  const lines = ls.writable.getWriter();
  const inbound = l.inbound();
  const w = inbound.writable.getWriter();
  void inbound.readable.getReader().read();
  await lines.write(Buffer.from('{"jsonrpc":"2.0","method":"x"}\n\nnot json\n'));
  void w.write({ jsonrpc: "2.0", method: "x" } as never); // held in the gate
  await tick();
  assert.equal(l.offset, 10);
  release();
  await tick();
  assert.equal(l.offset, 13);
});

test("a crash cannot let a successor reuse an id", async () => {
  const l = new WireLedger();
  const out = l.outbound();
  void out.readable.getReader().read();
  const w = out.writable.getWriter();
  for (let i = 0; i < 700; i++) void w.write({ jsonrpc: "2.0", id: i, method: "m" } as never);
  await tick();
  const saved = l.snapshot(); // the last write before a crash
  assert.ok(saved.nextRequestId >= 700);
  assert.ok(new WireLedger(saved).nextRequestId >= 700);
});

test("flush waits for a write already in flight", async () => {
  const h = new StubHandle("flush1");
  const conn = new AcpConnection("a", asHandle(h), false);
  await tick();
  h.say({ jsonrpc: "2.0", id: h.sent[0]!.id, result: INIT });
  await conn.initialized;
  await tick(); // the urgent write after initialize is now in flight or done
  conn.ledger!.onChange(true); // starts a write
  await flushAllProcessStates(); // nothing dirty by now, yet must not return before the write
  assert.equal((await loadProcessStates()).some((s) => s.hostId === "flush1"), true);
  h.emit("exit", 0, null);
  await tick(80);
});

const PERM = (id: number | string) => ({ jsonrpc: "2.0", id, method: "session/request_permission", params: { sessionId: "s1", options: [], toolCall: { toolCallId: "c" } } });

test("a permission request is tracked, persisted, and cleared by its outbound answer", async () => {
  const h = new StubHandle("req1");
  const conn = new AcpConnection("a", asHandle(h), false);
  await tick();
  h.say({ jsonrpc: "2.0", id: h.sent[0]!.id, result: INIT });
  await conn.initialized;
  await tick();
  h.say(PERM(7));
  h.say({ jsonrpc: "2.0", id: "e1", method: "fs/read_text_file", params: { sessionId: "s1", path: "/x" } }); // machine-answered: not tracked
  await tick(80);
  // No bridge owns the session, so the sink answers `cancelled` at once and the ledger sees it go out.
  assert.deepEqual((await loadProcessStates()).find((s) => s.hostId === "req1")!.requests, []);
  assert.ok(h.sent.some((m) => (m as { id?: unknown }).id === 7), "the answer used the agent's own id");
  h.emit("exit", 0, null);
  await tick(80);
});

test("pending requests round-trip through the row", async () => {
  await saveProcessState({ hostId: "req2", poolKey: null, agentId: "a", initResult: INIT as never, nextRequestId: 0, offset: 0, prompts: [], requests: [PERM(3) as never] });
  assert.deepEqual((await loadProcessStates()).find((s) => s.hostId === "req2")!.requests, [PERM(3)]);
  await saveProcessProgress("req2", { nextRequestId: 0, offset: 0, prompts: [], requests: [] });
  assert.deepEqual((await loadProcessStates()).find((s) => s.hostId === "req2")!.requests, []);
  await dropProcessState("req2");
});

const SESSION = (acpSessionId: string, mode = "default") => ({
  acpSessionId,
  threadId: "thread-" + acpSessionId,
  modes: { currentModeId: mode, availableModes: [{ id: "default", name: "Default" }, { id: "plan", name: "Plan" }] },
  configOptions: [],
});

test("saved sessions round-trip, and a counters-only write leaves them alone", async () => {
  await saveProcessState({ hostId: "ses1", poolKey: null, agentId: "a", initResult: INIT as never, nextRequestId: 0, offset: 0, prompts: [], sessions: [SESSION("s1", "plan")] });
  const read = async () => (await loadProcessStates()).find((s) => s.hostId === "ses1")!.sessions;
  assert.deepEqual(await read(), [SESSION("s1", "plan")]);
  await saveProcessProgress("ses1", { nextRequestId: 4, offset: 9, prompts: [] }); // what every frame writes
  assert.deepEqual(await read(), [SESSION("s1", "plan")], "progress that names no sessions keeps the ones saved");
  await saveProcessProgress("ses1", { nextRequestId: 4, offset: 9, prompts: [], sessions: [] });
  assert.deepEqual(await read(), []);
  await dropProcessState("ses1");
  // A row from before the column existed reads as none saved: its threads are re-opened.
  await saveProcessState({ hostId: "ses2", poolKey: null, agentId: "a", initResult: INIT as never, nextRequestId: 0, offset: 0, prompts: [] });
  assert.deepEqual((await loadProcessStates()).find((s) => s.hostId === "ses2")!.sessions, []);
  await dropProcessState("ses2");
});

test("a connection writes its routes' sessions when one changes, read off the routes", async () => {
  const h = new StubHandle("ses3");
  const conn = new AcpConnection("a", asHandle(h), true);
  await tick();
  h.say({ jsonrpc: "2.0", id: h.sent[0]!.id, result: INIT });
  await conn.initialized;
  await conn.flush();
  const read = async () => (await loadProcessStates()).find((s) => s.hostId === "ses3")!.sessions;
  assert.deepEqual(await read(), [], "a process nobody has a session on saves none");
  let held: ReturnType<typeof SESSION> | null = SESSION("s1");
  const route = { ...SINK, savedSession: () => held };
  conn.attach(route);
  conn.attach(SINK); // a probe's route holds no session
  conn.sessionChanged();
  await conn.flush();
  assert.deepEqual(await read(), [SESSION("s1")]);
  held = SESSION("s1", "plan"); // the session moved; nothing is kept beside the route to go stale
  conn.sessionChanged();
  await conn.flush();
  assert.deepEqual((await read())?.[0]?.modes?.currentModeId, "plan");
  held = null;
  conn.sessionChanged();
  await conn.flush();
  assert.deepEqual(await read(), [], "a session nobody holds leaves the row");
  h.emit("exit", 0, null);
  await tick(80);
});

test("a row deleted under a live process is written whole again by its next write", async () => {
  const h = new StubHandle("heal1");
  const conn = new AcpConnection("a", asHandle(h), false);
  await tick();
  h.say({ jsonrpc: "2.0", id: h.sent[0]!.id, result: INIT });
  await conn.initialized;
  await conn.flush();
  const row = async () => (await loadProcessStates()).find((s) => s.hostId === "heal1");
  assert.ok(await row());
  await dropProcessState("heal1"); // another server's boot reconcile, a stray script
  conn.sessionChanged();
  await conn.flush();
  const healed = await row();
  assert.ok(healed, "the next write puts the row back");
  assert.deepEqual(healed!.initResult, INIT, "…whole: an adopt needs the initialize answer");
  assert.equal(healed!.nextRequestId, 1024, "…with the id reservation it had");
  h.emit("exit", 0, null);
  await tick(80);
  assert.equal(await row(), undefined, "a process that is gone is not written back");
});

test("a held connection writes no row until released, then writes it whole with its offsets", async () => {
  const h = new StubHandle("held1");
  const conn = new AcpConnection("a", asHandle(h), false);
  conn.holdRow(); // a prewarm: nobody owns this process yet
  await tick();
  h.say({ jsonrpc: "2.0", id: h.sent[0]!.id, result: INIT });
  await conn.initialized;
  await conn.flush();
  const row = async () => (await loadProcessStates()).find((s) => s.hostId === "held1");
  assert.equal(await row(), undefined, "an unowned process has no row a restart could adopt");
  conn.sessionChanged();
  await conn.flush();
  assert.equal(await row(), undefined, "and nothing that marks it dirty writes one");
  conn.releaseRow(); // the claim
  await conn.flush();
  const written = await row();
  assert.ok(written, "the claim writes the row at once");
  assert.deepEqual(written!.initResult, INIT, "with the initialize answer an adopt must not ask again");
  assert.ok(written!.offset >= 1, "and the lines read while held: the ledger counted them all along");
  h.emit("exit", 0, null);
  await tick(80);
  assert.equal(await row(), undefined);
});

test("a held connection that is killed leaves nothing behind", async () => {
  const h = new StubHandle("held2");
  const conn = new AcpConnection("a", asHandle(h), false);
  conn.holdRow();
  await tick();
  h.say({ jsonrpc: "2.0", id: h.sent[0]!.id, result: INIT });
  await conn.initialized;
  conn.kill();
  await conn.flush();
  assert.equal((await loadProcessStates()).some((s) => s.hostId === "held2"), false);
});

test("reinject delivers a saved request once, even when the host replays it too", async () => {
  for (const replayFirst of [false, true]) {
    const l = new WireLedger({ nextRequestId: 0, offset: 0, prompts: [], requests: [PERM(5) as never] });
    const release = l.hold();
    const inbound = l.inbound();
    const got: unknown[] = [];
    const reader = inbound.readable.getReader();
    void (async () => { for (;;) { const r = await reader.read(); if (r.done) return; got.push(r.value); } })();
    const w = inbound.writable.getWriter();
    void w.write(PERM(5) as never); // the replay from the saved offset
    release();
    if (replayFirst) await tick();
    l.reinject();
    await tick();
    assert.equal(got.length, 1, `delivered once (replay ${replayFirst ? "first" : "after"})`);
    assert.equal((got[0] as { id: number }).id, 5, "agent->client ids are never shifted");
    assert.deepEqual(l.snapshot().requests, [PERM(5)]);
  }
});

test("an answer sent before the restart is not re-asked", async () => {
  const l = new WireLedger({ nextRequestId: 0, offset: 0, prompts: [], requests: [PERM(9) as never] });
  const out = l.outbound();
  void out.readable.getReader().read();
  void out.writable.getWriter().write({ jsonrpc: "2.0", id: 9, result: { outcome: { outcome: "cancelled" } } } as never);
  await tick();
  assert.deepEqual(l.snapshot().requests, []);
});
