// Unit tests for the AIR goal extension (`_session/goal`) helpers in
// src/acp-bridge.ts:
//   - parseGoalActions: what an `initialize` answer's top-level `_meta` offers,
//     in the shapes claude-agent-acp 0.108 and codex-acp 2.7 advertise
//   - parseGoalSnapshot: a `session_info_update`'s goal normalized into
//     ThreadGoal, from both vendors' snapshots, a clear (null), and nothing
//   - sameGoal: the dedupe the session's absolute `goal` rides on
//   - planGoalAction: the gate (advertised actions, objective rules) and the
//     door each action takes — `set`/`resume` a `/goal` message, the rest the
//     control request
//   - isGoalCommand: which messages must carry nothing appended
//   - sendNowBatch: Send now never joins a `/goal` row to its neighbours
//   - a live AcpBridge over a scripted agent: an `active` goal with no prompt
//     in flight reads as `background` (Codex's continuation turns), ORed with
//     the async-task term, and cleared by a prompt, a non-active snapshot, a
//     clear, or a Stop; `requestGoal` is bounded
//   - the same bridge's clock on a command that holds the turn for a minute, and
//     who the host tells about it
//   - a bridge ATTACHED to a session an adopted process still holds: the agent
//     is asked nothing, and the saved mode, hold and goal are what it stands on
// Run: pnpm test:goal
import "./require-temp-data.js";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mock } from "node:test";
import type { QueuedMessage, ThreadEvent, ThreadGoal } from "../src/protocol.js";
import type { BridgeHost, BridgeOptions } from "../src/acp-bridge.js";
import type { BridgeHostOwner } from "../src/bridge-host.js";
import type { LongCommand } from "../src/command-watch.js";
import type { Session } from "../src/sessions.js";
import type { Handle } from "../src/sandbox/index.js";

const { AcpBridge, GOAL_METHOD, GOAL_OBJECTIVE_MAX, isGoalCommand, parseGoalActions, parseGoalSnapshot, planGoalAction, sameGoal } =
  await import("../src/acp-bridge.js");
const { AcpConnection } = await import("../src/acp-connection.js");
const { sendNowBatch } = await import("../src/session-queue.js");
const { makeBridgeHost } = await import("../src/bridge-host.js");
const { LONG_COMMAND_MS } = await import("../src/command-watch.js");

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

const air = (goal: unknown) => ({ jetbrains: { air: { version: 1, goal } } });

console.log("goal extension units");

// ---- parseGoalActions ----

test("Claude's initialize offers set and clear", () => {
  const meta = {
    ...air({ version: 1, controlMethod: "_session/goal", actions: ["set", "clear"] }),
    steering: { supported: true },
  };
  assert.deepEqual(parseGoalActions(meta), ["set", "clear"]);
});

test("Codex's initialize offers all four, in the union's order", () => {
  assert.deepEqual(
    parseGoalActions(air({ version: 1, controlMethod: GOAL_METHOD, actions: ["clear", "resume", "pause", "set"] })),
    ["set", "pause", "resume", "clear"],
  );
});

test("unknown action names are dropped, the known ones kept", () => {
  assert.deepEqual(parseGoalActions(air({ version: 1, controlMethod: GOAL_METHOD, actions: ["set", "edit", 3, null] })), ["set"]);
});

test("another control method, another version, or no block is no door", () => {
  assert.deepEqual(parseGoalActions(air({ version: 1, controlMethod: "_codex/session/goal_control", actions: ["set"] })), []);
  assert.deepEqual(parseGoalActions(air({ version: 2, controlMethod: GOAL_METHOD, actions: ["set"] })), []);
  assert.deepEqual(parseGoalActions(air({ controlMethod: GOAL_METHOD, actions: "set" })), []);
  assert.deepEqual(parseGoalActions({ steering: { supported: true } }), []);
  assert.deepEqual(parseGoalActions(null), []);
  assert.deepEqual(parseGoalActions(undefined), []);
});

test("a missing version is read as version 1", () => {
  assert.deepEqual(parseGoalActions(air({ controlMethod: GOAL_METHOD, actions: ["set"] })), ["set"]);
});

// ---- parseGoalSnapshot ----

test("Claude's snapshot: iterations and lastReason kept, set_at ms kept as ms", () => {
  const goal = parseGoalSnapshot(
    air({
      objective: "  make the suite green  ",
      status: "active",
      iterations: 2,
      lastReason: "two tests still fail",
      createdAt: 1_795_000_000_000,
      controlMethod: GOAL_METHOD,
    }),
  );
  assert.deepEqual(goal, {
    objective: "make the suite green",
    status: "active",
    iterations: 2,
    lastReason: "two tests still fail",
    createdAt: 1_795_000_000_000,
  });
});

test("a createdAt in seconds is converted to ms", () => {
  const goal = parseGoalSnapshot(air({ objective: "x", status: "active", createdAt: 1_795_000_000 }));
  assert.equal(goal?.createdAt, 1_795_000_000_000);
});

test("Claude's first snapshot (from the prompt) has only objective and status", () => {
  assert.deepEqual(parseGoalSnapshot(air({ objective: "ship it", status: "active", controlMethod: GOAL_METHOD })), {
    objective: "ship it",
    status: "active",
  });
});

test("Codex's snapshot: budget, usage and both times", () => {
  const goal = parseGoalSnapshot(
    air({
      objective: "port the parser",
      status: "limited",
      tokenBudget: null,
      tokensUsed: 120_000,
      timeUsedSeconds: 341,
      createdAt: 1_795_000_000_000,
      updatedAt: 1_795_000_341_000,
      controlMethod: GOAL_METHOD,
    }),
  );
  assert.deepEqual(goal, {
    objective: "port the parser",
    status: "limited",
    tokenBudget: null,
    tokensUsed: 120_000,
    timeUsedSeconds: 341,
    createdAt: 1_795_000_000_000,
    updatedAt: 1_795_000_341_000,
  });
});

test("every status in the union is accepted", () => {
  for (const status of ["active", "paused", "blocked", "complete", "limited"] as const) {
    assert.equal(parseGoalSnapshot(air({ objective: "x", status }))?.status, status);
  }
});

test("null is a clear, and no goal key says nothing", () => {
  assert.equal(parseGoalSnapshot(air(null)), null);
  assert.equal(parseGoalSnapshot({ jetbrains: { air: { version: 1, sessionFailure: {} } } }), undefined);
  assert.equal(parseGoalSnapshot(undefined), undefined);
  assert.equal(parseGoalSnapshot({}), undefined);
});

test("a malformed snapshot is dropped, never repaired", () => {
  assert.equal(parseGoalSnapshot(air({ objective: "", status: "active" })), undefined);
  assert.equal(parseGoalSnapshot(air({ objective: "x", status: "usageLimited" })), undefined);
  assert.equal(parseGoalSnapshot(air({ status: "active" })), undefined);
  assert.equal(parseGoalSnapshot(air({ objective: "x", status: "active", controlMethod: "other" })), undefined);
  assert.equal(parseGoalSnapshot(air("x")), undefined);
});

test("bad optional fields are left out rather than failing the snapshot", () => {
  assert.deepEqual(
    parseGoalSnapshot(air({ objective: "x", status: "paused", iterations: -1, tokensUsed: "many", createdAt: 0, lastReason: 4 })),
    { objective: "x", status: "paused" },
  );
});

// ---- sameGoal ----

test("the same snapshot read twice is the same goal; absent and null agree", () => {
  const meta = air({ objective: "x", status: "active", iterations: 1, createdAt: 1_795_000_000_000 });
  assert.equal(sameGoal(parseGoalSnapshot(meta), parseGoalSnapshot(meta)), true);
  assert.equal(sameGoal(null, undefined), true);
  const a = parseGoalSnapshot(meta) as ThreadGoal;
  assert.equal(sameGoal(a, { ...a, iterations: 2 }), false);
  assert.equal(sameGoal(a, null), false);
});

// ---- planGoalAction ----

const CLAUDE = ["set", "clear"] as const;
const CODEX = ["set", "pause", "resume", "clear"] as const;

test("set goes through the prompt door as /goal <objective>, trimmed", () => {
  assert.deepEqual(planGoalAction(CLAUDE, "set", "  make it fast \n"), { via: "prompt", text: "/goal make it fast" });
});

test("resume goes through the prompt door as /goal resume", () => {
  assert.deepEqual(planGoalAction(CODEX, "resume"), { via: "prompt", text: "/goal resume" });
});

test("pause and clear are the control request into a running turn", () => {
  assert.deepEqual(planGoalAction(CODEX, "pause", undefined, true), { via: "request", action: "pause" });
  assert.deepEqual(planGoalAction(CLAUDE, "clear", undefined, true), { via: "request", action: "clear" });
});

test("on an idle thread pause and clear go through the prompt door too", () => {
  // Claude's idle handler would otherwise open a session/prompt of its own.
  assert.deepEqual(planGoalAction(CODEX, "pause"), { via: "prompt", text: "/goal pause" });
  assert.deepEqual(planGoalAction(CLAUDE, "clear"), { via: "prompt", text: "/goal clear" });
  assert.deepEqual(planGoalAction(CODEX, "clear", undefined, false), { via: "prompt", text: "/goal clear" });
});

test("set and resume take the prompt door whether or not a turn runs", () => {
  assert.deepEqual(planGoalAction(CODEX, "resume", undefined, true), { via: "prompt", text: "/goal resume" });
  assert.deepEqual(planGoalAction(CLAUDE, "set", "x", true), { via: "prompt", text: "/goal x" });
});

test("an action the runtime did not list is refused, naming what it did list", () => {
  assert.throws(() => planGoalAction(CLAUDE, "pause"), /set, clear — not to pause/);
  assert.throws(() => planGoalAction(CLAUDE, "resume"), /not to resume/);
  assert.throws(() => planGoalAction([], "set", "x"), /does not take goals/);
});

test("an action outside the union is refused", () => {
  assert.throws(() => planGoalAction(CODEX, "edit"), /not a goal action/);
  assert.throws(() => planGoalAction(CODEX, undefined), /not a goal action/);
});

test("set needs an objective, at most 4000 characters, that is not a control word", () => {
  assert.throws(() => planGoalAction(CODEX, "set"), /needs an objective/);
  assert.throws(() => planGoalAction(CODEX, "set", "   "), /needs an objective/);
  assert.throws(() => planGoalAction(CODEX, "set", 42), /needs an objective/);
  assert.equal(GOAL_OBJECTIVE_MAX, 4000);
  assert.doesNotThrow(() => planGoalAction(CODEX, "set", "x".repeat(4000)));
  assert.throws(() => planGoalAction(CODEX, "set", "x".repeat(4001)), /at most 4000/);
  assert.throws(() => planGoalAction(CODEX, "set", "Clear"), /goal command/);
  assert.throws(() => planGoalAction(CODEX, "set", " resume "), /goal command/);
});

// ---- isGoalCommand ----

test("only a /goal command is a goal command", () => {
  assert.equal(isGoalCommand("/goal ship it"), true);
  assert.equal(isGoalCommand("/goal"), true);
  assert.equal(isGoalCommand("/goals list"), false);
  assert.equal(isGoalCommand("set a /goal"), false);
});

// ---- sendNowBatch ----

const row = (id: string, text: string): QueuedMessage => ({ id, text, createdAt: 0 }) as QueuedMessage;
const ids = (items: QueuedMessage[]) => items.map((item) => item.id);

test("rows with no /goal among them go together", () => {
  assert.deepEqual(ids(sendNowBatch([row("a", "one"), row("b", "two")])), ["a", "b"]);
});

test("a /goal row at the head goes alone", () => {
  assert.deepEqual(ids(sendNowBatch([row("g", "/goal ship it"), row("b", "two")])), ["g"]);
  assert.deepEqual(ids(sendNowBatch([row("g", "/goal pause")])), ["g"]);
});

test("the run stops short of the first /goal row", () => {
  assert.deepEqual(ids(sendNowBatch([row("a", "one"), row("b", "two"), row("g", "/goal x"), row("c", "three")])), ["a", "b"]);
});

test("a message that merely mentions /goal is not a command", () => {
  assert.deepEqual(ids(sendNowBatch([row("a", "set a /goal"), row("b", "/goals")])), ["a", "b"]);
});

// ---- a live bridge over a scripted agent ----

/** stdin/stdout pipes standing in for an agent process; the test plays the agent. */
class StubAgent extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = 1;
  running = true;
  exited = new Promise<number | null>(() => {});
  readonly id = "goal-test";
  private waiting: { method: string; resolve: (m: { id: number; params: any }) => void }[] = [];
  private seen: { id: number; method: string; params: any }[] = [];
  constructor(private readonly answers: Record<string, (params: any) => unknown>) {
    super();
    let buf = "";
    this.stdin.on("data", (b: Buffer) => {
      buf += b.toString();
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.trim()) this.receive(JSON.parse(line));
      }
    });
  }
  private receive(m: { id?: number; method?: string; params?: any }) {
    if (m.id === undefined || !m.method) return;
    const answer = this.answers[m.method];
    if (answer) {
      const result = answer(m.params);
      if (result !== undefined) this.reply(m.id, result);
    }
    const msg = { id: m.id, method: m.method, params: m.params };
    const i = this.waiting.findIndex((w) => w.method === m.method);
    if (i >= 0) this.waiting.splice(i, 1)[0].resolve(msg);
    else this.seen.push(msg);
  }
  /** The next request for `method` (one already received, or the next to arrive). */
  next(method: string): Promise<{ id: number; params: any }> {
    const i = this.seen.findIndex((m) => m.method === method);
    if (i >= 0) return Promise.resolve(this.seen.splice(i, 1)[0]);
    return new Promise((resolve) => this.waiting.push({ method, resolve }));
  }
  reply(id: number, result: unknown) {
    this.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
  }
  update(sessionId: string, update: Record<string, unknown>) {
    this.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } }) + "\n");
  }
  kill() {}
  detach() {}
}

const SID = "acp-goal-1";
const settle = (ms = 40) => new Promise((r) => setTimeout(r, ms));

async function liveBridge(answers: Record<string, (params: any) => unknown> = {}, opts: Partial<BridgeOptions> = {}) {
  const agent = new StubAgent({
    initialize: () => ({
      protocolVersion: 1,
      agentCapabilities: {},
      _meta: air({ version: 1, controlMethod: GOAL_METHOD, actions: ["set", "pause", "resume", "clear"] }),
    }),
    "session/new": () => ({ sessionId: SID }),
    ...answers,
  });
  const events: ThreadEvent[] = [];
  const settled: { interrupted: boolean }[] = [];
  const long: { command: LongCommand; running: () => boolean }[] = [];
  const host = {
    threadId: "t-goal",
    emit: (event: ThreadEvent) => void events.push(event),
    watcherCount: () => 0,
    markTurnStderr: () => {},
    enrichError: (error) => error,
    onPermissionRequest: () => {},
    onElicitationRequest: () => {},
    onSessionTitle: () => {},
    onBackgroundNotice: () => {},
    onLongCommand: (command, running) => void long.push({ command, running }),
    longCommandAfter: async () => LONG_COMMAND_MS,
    autonomy: () => null,
    deliveryContext: async () => ({ modalities: undefined, hasCatalog: false }),
    onAutonomyBlocked: () => {},
    hasQueued: async () => false,
    onHeldSteersChanged: () => {},
    onTurnSettled: (info) => void settled.push(info),
    onAcpSessionId: () => {},
    onSessionDurable: () => {},
    onHistoryLost: () => {},
    onSpawnStateChange: () => {},
  } satisfies BridgeHost;
  const conn = new AcpConnection("goal-test", agent as unknown as Handle, false);
  const bridge = new AcpBridge(host, conn, { cwd: process.cwd(), mcpServers: [], ...opts });
  await bridge.ready;
  const backgrounds = () => events.flatMap((e) => (e.ev === "background" ? [e.active] : []));
  const say = (goal: Record<string, unknown> | null) =>
    agent.update(SID, { sessionUpdate: "session_info_update", _meta: air(goal) });
  return { agent, bridge, events, settled, long, backgrounds, say };
}

const ACTIVE = { objective: "port the parser", status: "active", controlMethod: GOAL_METHOD };

await test("an active goal with no prompt in flight is background; a paused one is not", async () => {
  const { bridge, backgrounds, say } = await liveBridge();
  assert.equal(bridge.background, false);
  say(ACTIVE);
  await settle();
  assert.equal(bridge.background, true, "Codex works on after the prompt answered");
  say({ ...ACTIVE, status: "paused" });
  await settle();
  assert.equal(bridge.background, false);
  assert.deepEqual(backgrounds(), [true, false], "said on change only");
});

await test("a mode picked in a running turn says it waits, on a runtime where it does, and nowhere else", async () => {
  const modes = { currentModeId: "auto", availableModes: [{ id: "auto", name: "Auto" }, { id: "default", name: "Default" }] };
  const answers = { "session/new": () => ({ sessionId: SID, modes }), "session/set_mode": () => ({}) };
  for (const [modeTakes, said] of [["next-turn", "Default, from the next turn"], [null, "Default"]] as const) {
    const { agent, bridge, events } = await liveBridge(answers, { modeTakes });
    const notices = () => events.flatMap((e) => (e.ev === "config_notice" ? [e.change?.to] : []));
    await bridge.prompt("go", undefined, "t1");
    const prompt = await agent.next("session/prompt");
    await bridge.setMode("default", undefined, true);
    agent.reply(prompt.id, { stopReason: "end_turn" });
    await settle();
    assert.deepEqual(notices(), [said]);
    await bridge.setMode("auto", undefined, true);
    assert.deepEqual(notices(), [said, "Auto"], "between turns it counts at once");
  }
});

await test("a cleared goal (null) takes background back", async () => {
  const { bridge, say } = await liveBridge();
  say(ACTIVE);
  await settle();
  say(null);
  await settle();
  assert.equal(bridge.background, false);
});

await test("a prompt of ours clears it, and its settle puts it back while the goal is still active", async () => {
  const { agent, bridge, backgrounds, say, settled } = await liveBridge();
  say(ACTIVE);
  await settle();
  assert.equal(bridge.background, true);
  await bridge.prompt("keep going", undefined, "turn-1");
  assert.equal(bridge.promptActive, true);
  assert.equal(bridge.background, false, "the turn is ours now, not the goal's");
  const prompt = await agent.next("session/prompt");
  agent.reply(prompt.id, { stopReason: "end_turn" });
  await settle();
  assert.equal(bridge.promptActive, false);
  assert.equal(bridge.background, true, "the prompt answered and the goal is still at work");
  assert.equal(settled.length, 1);
  assert.deepEqual(backgrounds(), [true, false, true]);
});

/* Which is what stands the "Turn finished" push down (index.ts `onTurnEnd`)
   and the idle retire (sessions.ts) for a goal still at work. */
await test("background is true when onTurnSettled reads it", async () => {
  const { agent, bridge, say } = await liveBridge();
  let seen: boolean | undefined;
  (bridge as unknown as { host: BridgeHost }).host.onTurnSettled = () => {
    seen = bridge.background;
  };
  say(ACTIVE);
  await settle();
  await bridge.prompt("/goal port the parser", undefined, "turn-1");
  agent.reply((await agent.next("session/prompt")).id, { stopReason: "end_turn" });
  await settle();
  assert.equal(seen, true);
});

await test("a cancelled turn stands the goal term down until the runtime says something new", async () => {
  const { agent, bridge, say } = await liveBridge();
  say(ACTIVE);
  await settle();
  await bridge.prompt("go", undefined, "turn-1");
  agent.reply((await agent.next("session/prompt")).id, { stopReason: "cancelled" });
  await settle();
  assert.equal(bridge.background, false, "a Stop leaves the goal active with nothing running");
  say({ ...ACTIVE, iterations: 4 });
  await settle();
  assert.equal(bridge.background, true, "a fresh snapshot is the runtime at work again");
});

await test("a movable command that holds the turn for a minute reaches the host, and its end is seen", async () => {
  const { agent, bridge, long } = await liveBridge();
  await bridge.prompt("start it", undefined, "turn-1");
  const prompt = await agent.next("session/prompt");
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const flush = async () => {
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    };
    agent.update(SID, { sessionUpdate: "tool_call", toolCallId: "c1", title: "dev", kind: "execute", status: "in_progress", rawInput: { command: "pnpm dev" } });
    agent.update(SID, { sessionUpdate: "tool_call_update", toolCallId: "c1", status: "in_progress", _meta: { daedalus: { canBackground: true } } });
    await flush();
    mock.timers.tick(LONG_COMMAND_MS - 1);
    assert.equal(long.length, 0);
    mock.timers.tick(1);
    assert.deepEqual(long.map((l) => l.command), [{ toolCallId: "c1", command: "pnpm dev", ranMs: LONG_COMMAND_MS }]);
    assert.equal(long[0].running(), true);
    agent.reply(prompt.id, { stopReason: "end_turn" });
    await flush();
    assert.equal(long[0].running(), false, "the turn is over");
  } finally {
    mock.timers.reset();
  }
});

await test("a long command is offered to who is attached, else notified, and never for a step or one that ended", async () => {
  const run = async (peers: number, opts: { can?: boolean; running?: boolean; parent?: string } = {}) => {
    const said: string[] = [];
    const session = {
      id: "t-long",
      parentSessionId: opts.parent ?? null,
      peers: new Set(Array.from({ length: peers }, () => ({ background: false }))),
    } as unknown as Session;
    const host = makeBridgeHost(session, {
      emit: (_s: Session, event: ThreadEvent) => void said.push(event.ev),
      events: {
        canGoToBackground: async () => opts.can ?? true,
        onBackgroundSuggested: async (_s: Session, label: string) => void said.push(`notice: ${label}`),
      },
    } as unknown as BridgeHostOwner);
    host.onLongCommand({ toolCallId: "c1", command: "pnpm dev", ranMs: LONG_COMMAND_MS }, () => opts.running ?? true);
    await settle();
    return said;
  };
  assert.deepEqual(await run(1), ["background_suggestion"]);
  assert.deepEqual(await run(0), ["notice: pnpm dev"]);
  assert.deepEqual(await run(1, { can: false }), []);
  assert.deepEqual(await run(1, { running: false }), []);
  assert.deepEqual(await run(0, { parent: "p" }), []);
});

await test("the goal term is ORed with an async task, never clobbering it", async () => {
  const { agent, bridge, say } = await liveBridge();
  agent.update(SID, { sessionUpdate: "async_task_spawned", asyncTaskId: "w1", taskType: "workflow", title: "wf" });
  await settle();
  assert.equal(bridge.background, true);
  say(ACTIVE);
  await settle();
  say({ ...ACTIVE, status: "complete" });
  await settle();
  assert.equal(bridge.background, true, "the workflow is still running");
  agent.update(SID, { sessionUpdate: "async_task_state_update", asyncTaskId: "w1", state: "completed" });
  await settle();
  assert.equal(bridge.background, false);
});

/* Not a goal, but the same reading: the Daedalus agent's backgrounded shell
   commands are background work too, and the list says *which* — so the line a
   reader sees names the test suite it is waiting on, not a workflow. */
await test("background shells are listed before the count, re-said on change only, and cleared on close", async () => {
  const { bridge, events, backgrounds } = await liveBridge();
  const shells = () => events.flatMap((e) => (e.ev === "shells" ? [e.shells] : []));
  const job = { id: "shell-1", command: "pnpm test", description: "Run the suite", startedAt: 1_000, toolCallId: "call-7" };
  bridge.onAgentBackgroundShell({ running: 1, jobs: [job, { id: "shell-2" }, "junk"] });
  assert.deepEqual(shells(), [[job]], "a row missing its command or start is dropped; the call that started it is kept");
  assert.equal(bridge.background, true);
  const order = events.flatMap((e) => (e.ev === "shells" || e.ev === "background" ? [e.ev] : []));
  assert.deepEqual(order, ["shells", "background"], "the line turns busy already knowing what with");
  bridge.onAgentBackgroundShell({ running: 1, jobs: [job] });
  assert.equal(shells().length, 1, "an unchanged list says nothing");
  bridge.onAgentBackgroundShell({ running: 1, jobs: [{ ...job, tail: "12 passed" }] });
  assert.equal(shells().at(-1)?.[0]?.tail, "12 passed", "new output is progress, said again");
  bridge.onAgentBackgroundShell({ running: 1 });
  assert.equal(shells().length, 2, "an agent that predates the list leaves it alone");
  bridge.onAgentBackgroundShell({ running: 1, jobs: [{ ...job, toolCallId: 7 }] });
  assert.equal(shells().at(-1)?.[0]?.toolCallId, undefined, "a call id that is not a string is not passed on");
  bridge.close(new Error("retired"));
  assert.deepEqual(shells().at(-1), [], "the jobs die with the process");
  assert.equal(bridge.background, false);
  assert.deepEqual(backgrounds(), [true, false]);
});

await test("a closed process takes background back, and says so", async () => {
  const { bridge, backgrounds, say } = await liveBridge();
  say(ACTIVE);
  await settle();
  assert.equal(bridge.background, true);
  bridge.close(new Error("retired"));
  assert.equal(bridge.background, false, "a goal on a process that is gone is not work");
  assert.deepEqual(backgrounds(), [true, false]);
});

await test("a runtime whose continuation is inside the prompt never reads background off its goal", async () => {
  const { agent, bridge, say } = await liveBridge({
    initialize: () => ({
      protocolVersion: 1,
      agentCapabilities: { _meta: { "daedalus/goal-in-prompt": true } },
      _meta: air({ version: 1, controlMethod: GOAL_METHOD, actions: ["set", "pause", "resume", "clear"] }),
    }),
  });
  say(ACTIVE);
  await settle();
  assert.equal(bridge.background, false, "an active goal between prompts is waiting, not working");
  await bridge.prompt("/goal port the parser", undefined, "turn-1");
  agent.reply((await agent.next("session/prompt")).id, { stopReason: "end_turn" });
  await settle();
  assert.equal(bridge.background, false, "an end_turn it did not continue leaves the goal active and nothing running");
});

await test("an attached bridge asks the agent nothing and stands on the saved mode, hold and goal", async () => {
  const asked: string[] = [];
  const note = (method: string) => () => {
    asked.push(method);
    return {};
  };
  const saved = {
    acpSessionId: SID,
    threadId: "t-goal",
    modes: { currentModeId: "plan", availableModes: [{ id: "default", name: "Default" }, { id: "plan", name: "Plan" }] },
    configOptions: [],
    hold: { paused: true, reason: "user" as const },
    goal: { objective: "ship it", status: "paused" as const },
  };
  const { agent, bridge, events } = await liveBridge(
    {
      "session/new": note("session/new"),
      "session/resume": note("session/resume"),
      "session/load": note("session/load"),
      "session/set_mode": note("session/set_mode"),
    },
    { attach: saved, modeId: "default", restore: { modeId: "default", configOptions: [] } },
  );
  await settle();
  assert.deepEqual(asked, [], "no session request and no setting reaches a session that is still live");
  assert.equal(bridge.acpSessionId, SID);
  const config = events.flatMap((e) => (e.ev === "session_config" ? [e.modeId] : []));
  assert.deepEqual(config, ["plan"], "the mode is the saved one, not the agent's default");
  assert.deepEqual(bridge.hold(), { paused: true, reason: "user" }, "the hold the agent is still waiting in is drawn again");
  assert.deepEqual(events.flatMap((e) => (e.ev === "goal" ? [e.goal] : [])), [saved.goal], "the goal it will not restate is said from the row");
  assert.deepEqual(bridge.savedSession(), saved, "what it would save is what it was attached from");
  // What the agent says after the attach is newer than the row, and wins.
  agent.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "_daedalus/session/paused", params: { sessionId: SID, paused: false } }) + "\n");
  await settle();
  assert.deepEqual(bridge.hold(), { paused: false });
  assert.equal(bridge.savedSession()?.hold, undefined);
});

await test("requestGoal answers once the agent does", async () => {
  const { agent, bridge } = await liveBridge();
  const reply = bridge.requestGoal("pause");
  const req = await agent.next(GOAL_METHOD);
  assert.deepEqual(req.params, { sessionId: SID, action: "pause" });
  agent.reply(req.id, {});
  assert.deepEqual(await reply, {});
});

await test("requestGoal is bounded: a silent agent is an error, not a held reply", async () => {
  const { bridge } = await liveBridge();
  const started = Date.now();
  await assert.rejects(bridge.requestGoal("clear", 60), /did not answer the goal clear/);
  assert.ok(Date.now() - started < 1000);
});

await test("requestGoal refuses an action the runtime did not list", async () => {
  const { bridge } = await liveBridge({
    initialize: () => ({
      protocolVersion: 1,
      agentCapabilities: {},
      _meta: air({ version: 1, controlMethod: GOAL_METHOD, actions: ["set", "clear"] }),
    }),
  });
  await assert.rejects(bridge.requestGoal("pause"), /cannot be asked to pause/);
});

console.log(`\n${passed} passed${failures.length ? `, ${failures.length} failed: ${failures.join(", ")}` : ""}`);
process.exit(failures.length ? 1 : 0);
