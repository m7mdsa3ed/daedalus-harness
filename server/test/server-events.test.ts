// The server-wide events socket (src/server-events.ts): a `hello` snapshot on
// connect, absolute `thread_status` frames said on change only, hints merged
// per tick — and the rule the whole design leans on, that a subscriber is
// never a peer, so a thread with only a dashboard watching still pushes.
//
// The first half drives a private `ServerEvents` against a fake source, which
// is where the coalescing is decided. The second half is a real SessionManager
// and a stub agent over the process's one channel, because the publish sites
// are `SessionManager.emit` and the bridge's own ordering, not this module.
// Run: pnpm test:server-events
import "./require-temp-data.js";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { writeJson } from "../src/config.js";
import type { Profile } from "../src/profiles.js";
import type { PromptReply, ServerEvent, ThreadStatus } from "../src/protocol.js";
import { ServerEvents, serverEvents } from "../src/server-events.js";

const dataDir = process.env.DAEDALUS_DATA_DIR!;
rmSync(dataDir, { recursive: true, force: true });
const cwd = join(dataDir, "ws");
mkdirSync(cwd, { recursive: true });
const stubPath = join(dataDir, "stub-agent.mjs");
/* Answers a prompt with one chunk and `end_turn`; "ask" first asks a
   permission and finishes once it is answered. */
writeFileSync(
  stubPath,
  `import { createInterface } from "node:readline";
const out = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const reply = (id, result) => out({ jsonrpc: "2.0", id, result });
const asking = new Map();
createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (!msg.method) {
    const done = asking.get(msg.id);
    if (done) { asking.delete(msg.id); done(); }
    return;
  }
  switch (msg.method) {
    case "initialize": return reply(msg.id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
    case "session/new": return reply(msg.id, { sessionId: "stub-" + process.pid + "-" + Math.random().toString(36).slice(2, 8) });
    case "session/load": return reply(msg.id, {});
    case "session/prompt": {
      const { sessionId, prompt } = msg.params;
      const text = prompt.find((b) => b.type === "text")?.text ?? "";
      const finish = () => {
        out({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "out:" + text } } } });
        reply(msg.id, { stopReason: "end_turn" });
      };
      if (text !== "ask") return finish();
      const id = 9000 + Math.floor(Math.random() * 1000);
      asking.set(id, finish);
      return out({ jsonrpc: "2.0", id, method: "session/request_permission", params: { sessionId, toolCall: { toolCallId: "tc-" + id, title: "do it" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }] } });
    }
    default: return out({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "no " + msg.method } });
  }
});
`,
);
writeJson(join(dataDir, "agents.json"), [{ id: "stub", name: "Stub", command: process.execPath, args: [stubPath], env: {} }]);

let passed = 0;
const failures: string[] = [];
async function test(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failures.push(name);
    console.log(`  ✗ ${name}\n    ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  }
}
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const waitFor = async (predicate: () => boolean, what: string, tries = 200) => {
  for (let i = 0; i < tries && !predicate(); i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(predicate(), `timed out waiting for ${what}`);
};

/** What `ServerEvents` touches on a socket, and the frames it was sent. */
class FakeSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  frames: ServerEvent[] = [];
  send(line: string): void {
    this.frames.push(JSON.parse(line) as ServerEvent);
  }
  close(): void {
    this.readyState = WebSocket.CLOSED;
    this.emit("close");
  }
}
const subscribe = (channel: ServerEvents): FakeSocket => {
  const ws = new FakeSocket();
  channel.attach(ws as unknown as WebSocket);
  return ws;
};

const idle = (over: Partial<ThreadStatus> = {}): ThreadStatus => ({
  promptActive: false,
  backgroundActive: false,
  waiting: false,
  held: false,
  queued: 0,
  exited: false,
  lastActivityAt: 1,
  ...over,
});

// ---- the channel, against a fake source ----

await test("hello carries every listed thread's status, first", async () => {
  const channel = new ServerEvents();
  channel.bind({ threadStatuses: () => ({ a: idle(), b: idle({ promptActive: true }) }), threadStatus: () => null });
  const ws = subscribe(channel);
  assert.deepEqual(ws.frames, [{ ev: "hello", statuses: { a: idle(), b: idle({ promptActive: true }) } }]);
});

await test("two identical readings publish once; a change publishes again", async () => {
  let status = idle({ promptActive: true });
  const channel = new ServerEvents();
  channel.bind({ threadStatuses: () => ({}), threadStatus: () => status });
  const ws = subscribe(channel);
  channel.markDirty("a");
  channel.markDirty("a"); // same tick: one reading
  await tick();
  channel.markDirty("a"); // next tick, same reading: nothing
  await tick();
  status = idle();
  channel.markDirty("a");
  await tick();
  const statuses = ws.frames.filter((f) => f.ev === "thread_status");
  assert.deepEqual(statuses, [
    { ev: "thread_status", id: "a", status: idle({ promptActive: true }) },
    { ev: "thread_status", id: "a", status: idle() },
  ]);
});

await test("hints merge and dedupe per tick", async () => {
  const channel = new ServerEvents();
  channel.bind({ threadStatuses: () => ({}), threadStatus: () => null });
  const ws = subscribe(channel);
  channel.invalidate({ key: "sessions" });
  channel.invalidate({ key: "sessions" });
  channel.invalidate({ key: "workflowRun", sessionId: "s", runId: "r1" });
  channel.invalidate({ key: "workflowRun", sessionId: "s", runId: "r1" });
  channel.invalidate({ key: "workflowRun", sessionId: "s", runId: "r2" });
  await tick();
  const frames = ws.frames.filter((f) => f.ev === "invalidate");
  assert.deepEqual(frames, [
    {
      ev: "invalidate",
      hints: [
        { key: "sessions" },
        { key: "workflowRun", sessionId: "s", runId: "r1" },
        { key: "workflowRun", sessionId: "s", runId: "r2" },
      ],
    },
  ]);
});

await test("a gone thread is said once; nothing is read with nobody subscribed", async () => {
  let reads = 0;
  const channel = new ServerEvents();
  channel.bind({ threadStatuses: () => ({}), threadStatus: () => (reads++, null) });
  channel.markDirty("a");
  channel.invalidate({ key: "sessions" });
  await tick();
  assert.equal(reads, 0, "no subscriber, no reading");
  const ws = subscribe(channel);
  channel.markGone("a");
  await tick();
  channel.markDirty("a"); // still gone, already said
  await tick();
  assert.deepEqual(ws.frames.slice(1), [{ ev: "thread_gone", id: "a" }]);
  ws.close();
  assert.equal(channel.subscriberCount, 0);
});

await test("a real socket is handed hello, answers ping, and ignores anything else", async () => {
  const channel = new ServerEvents();
  channel.bind({ threadStatuses: () => ({ a: idle() }), threadStatus: () => idle({ waiting: true }) });
  const http = createServer();
  const wss = new WebSocketServer({ server: http });
  wss.on("connection", (ws) => channel.attach(ws));
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const { port } = http.address() as AddressInfo;
  const client = new WebSocket(`ws://127.0.0.1:${port}/events`);
  const frames: ServerEvent[] = [];
  client.on("message", (data) => frames.push(JSON.parse(String(data)) as ServerEvent));
  await new Promise((resolve) => client.once("open", resolve));
  client.send("anything at all");
  await waitFor(() => frames.length >= 1, "hello");
  channel.markDirty("a");
  await waitFor(() => frames.length >= 2, "thread_status");
  client.send("ping");
  await waitFor(() => frames.length >= 3, "pong");
  assert.deepEqual(frames, [
    { ev: "hello", statuses: { a: idle() } },
    { ev: "thread_status", id: "a", status: idle({ waiting: true }) },
    { ev: "pong" },
  ]);
  client.close();
  await waitFor(() => channel.subscriberCount === 0, "the subscriber to leave");
  wss.close();
  http.close();
});

// ---- the publish sites, through a real SessionManager ----

const { SessionManager } = await import("../src/sessions.js");
const { seedAgents } = await import("../src/registry.js");
const { createProfile } = await import("../src/profiles.js");
const { createProject } = await import("../src/projects.js");
const { countQueued } = await import("../src/queue.js");

const profile: Profile = await createProfile({ name: "test", agents: { stub: {} }, baseUrl: "", apiKey: "k", models: [], defaultModel: "", smallModel: "", logoUrl: "" } as never);
const project = await createProject({ name: "ws", cwd, description: null } as never);
await seedAgents();

let permissionPushes = 0;
const manager = new SessionManager({ onPermissionRequest: () => void (permissionPushes += 1) }, 60);
await manager.ready;
serverEvents.bind(manager);

const statusesOf = (ws: FakeSocket, id: string) =>
  ws.frames.flatMap((f) => (f.ev === "thread_status" && f.id === id ? [f.status] : []));
/** A send to an idle thread starts a turn; anything else is a broken test. */
const turnOf = (reply: PromptReply): string => {
  assert.ok("turnId" in reply, "the prompt started a turn rather than queueing");
  return reply.turnId;
};
const hintsOf = (ws: FakeSocket) => ws.frames.flatMap((f) => (f.ev === "invalidate" ? f.hints.map((h) => h.key) : []));

const ws = subscribe(serverEvents);
const thread = await manager.create(profile, "stub", project);
await thread.bridge!.ready;

await test("a new thread is a sessions hint and a live status", async () => {
  await waitFor(() => statusesOf(ws, thread.id).length > 0, "the thread's status");
  assert.ok(hintsOf(ws).includes("sessions"));
  assert.equal(statusesOf(ws, thread.id).at(-1)?.exited, false);
});

await test("hello on connect names the thread, the same reading the row has", async () => {
  const late = subscribe(serverEvents);
  const hello = late.frames[0];
  assert.equal(hello.ev, "hello");
  const status = hello.ev === "hello" ? hello.statuses[thread.id] : undefined;
  const row = manager.list().find((s) => s.id === thread.id)!;
  assert.deepEqual(status, {
    promptActive: row.promptActive,
    backgroundActive: row.backgroundActive,
    waiting: row.waiting,
    held: row.held,
    queued: row.queued,
    exited: row.exited,
    lastActivityAt: row.lastActivityAt,
  });
  late.close();
});

await test("a token stream publishes nothing", async () => {
  await tick();
  const before = ws.frames.length;
  for (let i = 0; i < 50; i++) {
    manager.emitOn(thread.id, {
      ev: "update",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `t${i}` } },
    } as never);
  }
  await tick();
  await tick();
  assert.equal(ws.frames.length, before, "no frame for an update");
});

await test("a turn lights up and goes out, and says gitSummary", async () => {
  const before = statusesOf(ws, thread.id).length;
  const turnId = turnOf(await manager.prompt(thread.id, "hello"));
  await manager.whenTurnSettled(thread.id, turnId);
  await waitFor(() => statusesOf(ws, thread.id).slice(before).some((s) => !s.promptActive), "the turn to end");
  const seen = statusesOf(ws, thread.id).slice(before);
  assert.ok(seen.some((s) => s.promptActive), "promptActive went true");
  assert.equal(seen.at(-1)?.promptActive, false);
  assert.ok(hintsOf(ws).includes("gitSummary"));
});

await test("a subscriber is not a peer: the row says 0 and the push still fires", async () => {
  assert.ok(serverEvents.subscriberCount >= 1);
  assert.equal(manager.list().find((s) => s.id === thread.id)?.peerCount, 0);
  const hintsBefore = hintsOf(ws).filter((k) => k === "pending").length;
  const pushesBefore = permissionPushes;
  const turnId = turnOf(await manager.prompt(thread.id, "ask"));
  await waitFor(() => (manager.get(thread.id)?.bridge?.pending.size ?? 0) > 0, "the permission");
  assert.equal(permissionPushes, pushesBefore + 1, "the push fired with only a subscriber attached");
  await waitFor(() => statusesOf(ws, thread.id).at(-1)?.waiting === true, "waiting");
  const [requestId] = manager.get(thread.id)!.bridge!.pending.keys();
  assert.equal(manager.answerPending(thread.id, requestId, "allow"), "ok");
  await manager.whenTurnSettled(thread.id, turnId);
  await waitFor(() => statusesOf(ws, thread.id).at(-1)?.waiting === false, "waiting to clear");
  assert.ok(hintsOf(ws).filter((k) => k === "pending").length > hintsBefore, "pending was hinted");
});

await test("what waits in the queue is counted, and a drain takes it back to none", async () => {
  await manager.prompt(thread.id, "ask");
  await waitFor(() => (manager.get(thread.id)?.bridge?.pending.size ?? 0) > 0, "the permission");
  const first = await manager.queueAdd(thread.id, "one");
  await manager.queueAdd(thread.id, "two");
  await waitFor(() => statusesOf(ws, thread.id).at(-1)?.queued === 2, "two queued");
  assert.equal(manager.list().find((s) => s.id === thread.id)?.queued, 2);
  assert.equal((await countQueued()).get(thread.id), 2, "what a boot would seed");

  // A held steer is a message too; a held setting change is not.
  const bridge = manager.get(thread.id)!.bridge!;
  const held = bridge.heldSteers;
  bridge.heldSteers = () => [
    { id: "s", text: "steer", createdAt: 1, steer: true },
    { id: "c", text: "model", createdAt: 1, steer: true, setting: true },
  ];
  assert.equal(manager.threadStatus(thread.id)?.queued, 3);
  bridge.heldSteers = held;

  assert.ok("itemId" in first);
  await manager.queueRemove(thread.id, first.itemId);
  await waitFor(() => statusesOf(ws, thread.id).at(-1)?.queued === 1, "one queued");
  const [requestId] = bridge.pending.keys();
  manager.answerPending(thread.id, requestId, "allow");
  await waitFor(() => {
    const last = statusesOf(ws, thread.id).at(-1);
    return last?.queued === 0 && !last.promptActive;
  }, "the queue to drain");
});

await test("a device that attaches later is told where the agent is in a browser", async () => {
  /** A peer's socket: `send` says when it is written, which the replay waits for. */
  class PeerSocket extends EventEmitter {
    readyState: number = WebSocket.OPEN;
    got: Record<string, any>[] = [];
    send(line: string, done?: (error?: Error) => void): void {
      this.got.push(JSON.parse(line));
      done?.();
    }
    close(): void {
      this.readyState = WebSocket.CLOSED;
      this.emit("close");
    }
    last(ev: string) {
      return this.got.filter((e) => e.ev === ev).at(-1);
    }
  }
  const attach = async (browserHost = false) => {
    const peer = new PeerSocket();
    assert.equal(await manager.attach(thread.id, peer as unknown as WebSocket, 0, true, false, browserHost), null);
    return peer;
  };
  const browser = { sessionId: thread.id, projectId: "p", tabId: "T7", on: "server" as const, since: 5 };
  manager.setBrowser(thread.id, browser);
  const late = await attach();
  assert.deepEqual(late.last("caught_up")?.browser, browser);
  assert.equal(manager.hasBrowserHost(thread.id), false, "a phone cannot host one");
  const desktop = await attach(true);
  assert.equal(manager.hasBrowserHost(thread.id), true);
  desktop.close();
  assert.equal(manager.hasBrowserHost(thread.id), false);

  // The same over HTTP, which is how a thread at rest is opened.
  const answer = manager.snapshot(thread.id);
  assert.ok("body" in answer);
  let text = "";
  for await (const part of answer.body) text += part;
  assert.deepEqual(JSON.parse(text).caughtUp.browser, browser);

  // A child's is its parent's to show, and only the one who is in it can leave it.
  const child = await manager.create(profile, "stub", project);
  child.parentSessionId = thread.id;
  manager.setBrowser(child.id, { ...browser, sessionId: child.id, tabId: "T8" });
  assert.equal(late.last("browser_tab")?.browser.tabId, "T8");
  manager.setBrowser(thread.id, null);
  assert.equal(thread.browser?.tabId, "T8");
  manager.setBrowser(child.id, null);
  assert.equal(late.last("browser_tab")?.browser, null);
  assert.equal(thread.browser, null);
  late.close();
});

await test("trashing a thread says thread_gone", async () => {
  assert.ok(manager.softDelete(thread.id));
  await waitFor(() => ws.frames.some((f) => f.ev === "thread_gone" && f.id === thread.id), "thread_gone");
});

ws.close();
serverEvents.bind(null);
await manager.shutdown();

console.log(`\n${passed} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);
