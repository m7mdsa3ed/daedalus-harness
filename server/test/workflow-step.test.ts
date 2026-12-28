// Self-check for one agent step (src/workflows/step.ts) against a fake session manager:
//   R1 the child id is minted and `step_started` journaled BEFORE the thread is created.
//   R2 a retry / resume cancels and awaits a child whose previous turn is still open before prompting.
//   N5 a turn that ended before `whenTurnSettled` registered cannot hang the step.
//   N1 the restart-`fail` policy is a typed error (one step_failed, not two).
//   N2 the journaled cancel reason is the engine's. N3 a config error still journals step_started first.
// Run: pnpm test:workflow-step
import "./require-temp-data.js";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const { createProject } = await import("../src/projects.js");
const { createProfile } = await import("../src/profiles.js");
const { runAgentStep, resolveTarget, StepRestartFailed, StepConfigError } = await import("../src/workflows/step.js");
import type { StepContext } from "../src/workflows/step.js";
import type { JournalPayload } from "../src/workflows/types.js";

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

const root = await mkdtemp(path.join(os.tmpdir(), "wf-step-"));
const project = await createProject({ name: "step", cwd: root, description: null, logoUrl: "" } as never);
const profile = await createProfile({ name: "step", agents: { stub: {} }, baseUrl: "", apiKey: "k", models: [], defaultModel: "", smallModel: "", logoUrl: "" } as never);

interface Rig {
  ctx: StepContext;
  log: string[];
  journal: { key: string; payload: JournalPayload }[];
  abort(): void;
  childEvents(fn: (emit: (e: unknown) => void) => void): void;
  /** The turn adoption took back ends by itself, with this outcome. */
  endAdopted(outcome: { error?: { code: number; message: string }; interrupted: boolean }): void;
  manager: Record<string, unknown>;
  child: FakeChild;
  created: { id: string | undefined }[];
  prompts: string[];
}
interface FakeChild {
  id: string;
  parentSessionId: string;
  model: string;
  exited: boolean;
  bridge: {
    ready: Promise<void>;
    promptActive: boolean;
    currentTurnId: string | null;
    cancel(): Promise<void>;
    whenIdle(): Promise<void>;
    captureRestoreState(): unknown;
  };
  [k: string]: unknown;
}

type Behaviour = {
  /** What a prompt does: emit events, then return its turn id. */
  onPrompt?(ctx: { emit(e: unknown): void; child: FakeChild; settle(): void; fail(message: string): void; text: string }): void;
  /** The thread already exists with a turn still open (a resume at boot). */
  openTurn?: boolean;
  /** The agent outlived the restart and boot adoption took that open turn back (`manager.takeAdoptedTurn`). */
  adopted?: boolean;
  /** The abort is a server shutdown (`ctx.detached`). */
  detached?: boolean;
  recovered?: { sessionId: string; attempt: number } | null;
  /** A child an earlier RUN left for this call (`StepContext.resume`). */
  resume?: { sessionId: string; attempt: number } | null;
  profileId?: string;
  onRestart?: "resume" | "rerun" | "fail";
  cancelReason?: () => string | null;
  /** Never resolve `whenTurnSettled` (a turn that ended before the waiter registered). */
  neverStarts?: boolean;
  neverSettle?: boolean;
  /** What the journal holds for a settled turn (`manager.turnEnd`); absent = no such turn. */
  journaled?: { text: string; error?: string };
};

function rig(b: Behaviour = {}): Rig {
  const log: string[] = [];
  const journal: { key: string; payload: JournalPayload }[] = [];
  const subs = new Set<(e: unknown) => void>();
  const emit = (e: unknown) => {
    for (const fn of [...subs]) fn(e);
  };
  const waiters: { turnId: string; resolve(o: { error?: { code: number; message: string }; interrupted: boolean }): void }[] = [];
  const fail = (message: string) => {
    child.bridge.promptActive = false;
    for (const w of waiters.splice(0)) w.resolve({ error: { code: -32603, message }, interrupted: true });
  };
  const settle = () => {
    child.bridge.promptActive = false;
    for (const w of waiters.splice(0)) w.resolve({ interrupted: false });
  };
  const child: FakeChild = {
    id: "child-1",
    parentSessionId: "parent",
    model: "m",
    exited: false,
    profileId: profile.id,
    agentId: "stub",
    projectId: project.id,
    bridge: {
      ready: Promise.resolve(),
      promptActive: !!b.openTurn,
      currentTurnId: b.openTurn ? "t-old" : null,
      cancel: async () => {
        log.push("cancel");
        if (b.openTurn) setTimeout(settle, 5);
      },
      whenIdle: () => (child.bridge.promptActive ? new Promise<void>((r) => waiters.push({ turnId: "", resolve: () => r() })) : Promise.resolve()),
      captureRestoreState: () => ({ configOptions: [] }),
    },
  };
  const created: { id: string | undefined }[] = [];
  const prompts: string[] = [];
  const ac = new AbortController();
  const manager = {
    create: async (_p: unknown, _a: unknown, _w: unknown, _m: unknown, _e: unknown, id?: string, _c?: unknown, _l?: unknown, opts?: { onRow?: (s: unknown) => void }) => {
      log.push("create");
      created.push({ id });
      child.id = id ?? child.id;
      opts?.onRow?.(child);
      if (b.neverStarts) throw new Error("the agent never answered");
      log.push("started");
      return child;
    },
    respawn: async () => undefined,
    get: (id: string) => (id === child.id ? child : undefined),
    prompt: async (_id: string, text: string) => {
      log.push(`prompt:${child.bridge.promptActive ? "while-open" : "idle"}`);
      prompts.push(text);
      child.bridge.promptActive = true;
      child.bridge.currentTurnId = "t-1";
      b.onPrompt?.({ emit, child, settle, fail: (message) => void setTimeout(() => fail(message), 1), text });
      return { turnId: "t-1" };
    },
    subscribe: (_id: string, fn: (e: unknown) => void) => {
      subs.add(fn);
      return () => subs.delete(fn);
    },
    whenTurnSettled: (_id: string, turnId: string) => (b.neverSettle ? new Promise<{ interrupted: boolean }>(() => {}) : new Promise<{ interrupted: boolean }>((resolve) => waiters.push({ turnId, resolve }))),
    retire: () => log.push("retire"),
    emitOn: (_id: string, e: { update: { sessionUpdate: string; state?: string } }) => log.push(["say", e.update.sessionUpdate, e.update.state].filter(Boolean).join(":")),
    turnEnd: async () => (b.journaled ? { error: b.journaled.error ?? null, text: b.journaled.text, tokens: 0 } : null),
    takeAdoptedTurn: () => (b.adopted ? (log.push("take-adopted"), { turnId: "t-old", outcome: adoptedOutcome }) : null),
  };
  let resolveAdopted!: (o: { error?: { code: number; message: string }; interrupted: boolean }) => void;
  const adoptedOutcome = new Promise<{ error?: { code: number; message: string }; interrupted: boolean }>((resolve) => (resolveAdopted = resolve));
  const endAdopted: Rig["endAdopted"] = (outcome) => {
    child.bridge.promptActive = false;
    resolveAdopted(outcome);
  };
  const parent = { id: "parent", profileId: b.profileId ?? profile.id, agentId: "stub", projectId: project.id, model: "m", effort: "", links: {}, bridge: child.bridge, askProfiles: {} };
  const ctx: StepContext = {
    runId: "r",
    runName: "run",
    manager: manager as never,
    parent: parent as never,
    signal: ac.signal,
    detached: () => b.detached === true,
    ...(b.cancelReason ? { cancelReason: b.cancelReason } : {}),
    ask: null,
    defaultTimeoutSec: 5,
    defaultOnRestart: b.onRestart ?? "resume",
    recovered: b.recovered ?? null,
    ...(b.resume ? { resume: b.resume } : {}),
    placement: () => ({ index: 0, total: 1, phase: null, plan: [], title: "Step", titles: {} }),
    whenRunning: async () => undefined,
    timer: (ms, fn) => {
      const t = setTimeout(fn, ms);
      return { clear: () => clearTimeout(t) };
    },
    append: async (key, payload) => {
      log.push(`append:${payload.kind}`);
      journal.push({ key, payload });
      return { runId: "r", seq: journal.length, at: 0, key, payload };
    },
    track: () => undefined,
    untrack: () => undefined,
  };
  return { ctx, log, journal, abort: () => ac.abort(), childEvents: (fn) => fn(emit), endAdopted, manager, child, created, prompts };
}

const text = (t: string) => ({ ev: "update", seq: 0, historyReplay: false, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: t } } });
const ended = { ev: "turn_ended", seq: 0, turnId: "t-1", usage: null };
const spec = { prompt: "do it", label: "s", phase: null } as never;
const kinds = (r: Rig) => r.journal.map((j) => j.payload.kind);

console.log("workflow-step");

await test("R1: step_started is journaled with a minted id BEFORE manager.create, and create is given that id", async () => {
  const r = rig({ onPrompt: ({ emit, settle }) => (emit(text("done")), emit(ended), settle()) });
  const out = await runAgentStep(r.ctx, spec, "k#0", "s");
  assert.equal(out.output, "done");
  assert.ok(r.log.indexOf("append:step_started") < r.log.indexOf("create"), r.log.join(","));
  const started = r.journal.find((j) => j.payload.kind === "step_started")!.payload as { sessionId: string };
  assert.ok(started.sessionId.length > 8);
  assert.equal(r.created[0]!.id, started.sessionId);
  assert.equal(r.journal.filter((j) => j.payload.kind === "step_started").length, 1, "not journaled twice for the first attempt");
  assert.equal(kinds(r).at(-1), "step_completed");
});

await test("the parent is told of a child before its agent has started, and of one that never does how it ended", async () => {
  const r = rig({ onPrompt: ({ emit, settle }) => (emit(text("done")), emit(ended), settle()) });
  await runAgentStep(r.ctx, spec, "k#0", "s");
  const says = r.log.filter((l) => l.startsWith("say:subagent_spawned"));
  assert.equal(says.length, 1, "said once");
  assert.ok(r.log.indexOf(says[0]!) < r.log.indexOf("started"), r.log.join(","));
  const dead = rig({ neverStarts: true });
  await assert.rejects(runAgentStep(dead.ctx, spec, "k#0", "s"));
  assert.ok(dead.log.includes("say:subagent_state_update:failed"), dead.log.join(","));
});

await test("a step continued from an earlier RUN revives that thread and says 'continue', not the whole brief", async () => {
  /* The gap `agent_message` on a multi-step run had: replay serves the calls
     that completed, and this one — failed or stopped last time — must pick up
     its own conversation rather than begin again in a fresh thread. */
  const r = rig({
    recovered: null,
    resume: { sessionId: "child-1", attempt: 1 },
    onPrompt: ({ emit, settle }) => (emit(text("finished it")), emit(ended), settle()),
  });
  const out = await runAgentStep(r.ctx, spec, "k#0", "s");
  assert.equal(out.output, "finished it");
  assert.equal(r.log.includes("create"), false, "no fresh thread is spawned");
  assert.ok(r.log.some((l) => l.startsWith("prompt:")), "the existing thread is prompted");
  assert.equal(r.prompts.length, 1);
  assert.doesNotMatch(r.prompts[0]!, /^do it$/, "the first attempt's brief is not re-sent as a new task");
  assert.match(r.prompts[0]!, /Continue where you left off/);
  assert.equal(r.journal.filter((j) => j.payload.kind === "step_started").length, 1, "the attempt is journaled against the revived thread");
});

await test("a step resumed from an earlier run whose thread is gone starts over rather than failing the run", async () => {
  /* A child deleted between the two runs: the continue must still make progress,
     which is the bargain a restart's `resume` policy already makes. */
  const r = rig({ resume: { sessionId: "gone", attempt: 1 }, onPrompt: ({ emit, settle }) => (emit(text("fresh")), emit(ended), settle()) });
  const out = await runAgentStep(r.ctx, spec, "k#0", "s");
  assert.equal(out.output, "fresh");
  assert.ok(r.log.includes("create"), "it falls back to a new thread");
});

await test("R2: a step whose turn survived the restart waits for it: no cancel, no second prompt", async () => {
  /* The agent outlived the server and is still working on the step's prompt.
     Cancelling that turn to send "continue" threw away exactly what a durable
     process is for. The output is the turn's whole prose, which only the
     journal has: what streamed before the restart reached no subscriber. */
  const r = rig({ openTurn: true, adopted: true, recovered: { sessionId: "child-1", attempt: 1 }, journaled: { text: "the whole answer" } });
  const running = runAgentStep(r.ctx, spec, "k#0", "s");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(r.prompts.length, 0, "nothing is sent into a turn that is still working");
  r.childEvents((emit) => (emit(text("its tail")), emit({ ...ended, turnId: "t-old" })));
  r.endAdopted({ interrupted: false });
  const out = await running;
  assert.equal(out.output, "the whole answer", "not only the part that streamed after the restart");
  assert.equal(r.log.includes("cancel"), false, r.log.join(","));
  assert.equal(r.prompts.length, 0);
  assert.equal(kinds(r).at(-1), "step_completed");
});

await test("R2: a surviving turn that fails is retried like any other failed attempt", async () => {
  const r = rig({
    openTurn: true,
    adopted: true,
    recovered: { sessionId: "child-1", attempt: 1 },
    onPrompt: ({ emit, settle }) => (emit(text("second go")), emit(ended), settle()),
  });
  const retrying = { ...(spec as object), retry: { max: 1, backoffSec: 0 } } as never;
  const running = runAgentStep(r.ctx, retrying, "k#0", "s");
  await new Promise((resolve) => setTimeout(resolve, 30));
  r.endAdopted({ error: { code: -32603, message: "boom" }, interrupted: true });
  const out = await running;
  assert.equal(out.output, "second go");
  assert.equal(r.prompts.length, 1);
  assert.match(r.prompts[0]!, /Your previous attempt failed: boom/);
});

await test("R2: a resumed child whose open turn was NOT taken back is cancelled and awaited before the prompt", async () => {
  // The fallback: the bind failed, or the thread was revived onto a new process.
  const r = rig({
    openTurn: true,
    recovered: { sessionId: "child-1", attempt: 1 },
    onPrompt: ({ emit, settle }) => (emit(text("ok")), emit(ended), settle()),
  });
  await runAgentStep(r.ctx, spec, "k#0", "s");
  const iCancel = r.log.indexOf("cancel");
  const iPrompt = r.log.findIndex((l) => l.startsWith("prompt:"));
  assert.ok(iCancel >= 0 && iCancel < iPrompt, r.log.join(","));
  assert.equal(r.log[iPrompt], "prompt:idle", "prompted only after the old turn settled");
});

await test("N5: a turn that already ended when whenTurnSettled registers cannot hang the step", async () => {
  const r = rig({ neverSettle: true, onPrompt: ({ emit, child }) => (emit(text("fast")), emit(ended), (child.bridge.promptActive = false)) });
  const out = await Promise.race([runAgentStep(r.ctx, spec, "k#0", "s"), new Promise<never>((_, rej) => setTimeout(() => rej(new Error("step hung")), 2000))]);
  assert.equal(out.output, "fast");
});

await test("words for a worker between turns go with its next prompt, and ones that came too late are answered before it ends", async () => {
  const asked: boolean[] = [];
  const queue = [["first word"], ["one more thing"], []];
  const r = rig({ onPrompt: ({ emit, settle, text: said }) => (emit(text(said.includes("one more thing") ? "amended" : "done")), emit(ended), settle()) });
  r.ctx.takeMessages = (last) => {
    asked.push(!!last);
    // Asked before each prompt and again before the end; the second prompt is the late message itself.
    return last ? (queue.shift() ?? []) : asked.length === 1 ? queue.shift()! : [];
  };
  const out = await runAgentStep(r.ctx, spec, "k#0", "s");
  assert.equal(r.prompts.length, 2);
  assert.match(r.prompts[0]!, /do it[\s\S]*first word/);
  assert.match(r.prompts[1]!, /^Message from the agent that started you:\n\none more thing/);
  assert.equal(out.output, "amended", "the answer is the last turn's");
});

await test("context: small files are in the prompt, large ones named, and what is missing is said", async () => {
  await writeFile(path.join(root, "small.ts"), "export const answer = 42;");
  await writeFile(path.join(root, "large.ts"), "x".repeat(20 * 1024));
  const go = { onPrompt: ({ emit, settle }: { emit(e: unknown): void; settle(): void }) => (emit(text("done")), emit(ended), settle()) };
  const r = rig(go);
  r.ctx.runText = async (id) => (id === "run-1" ? { name: "audit", status: "completed", text: "two bugs" } : null);
  await runAgentStep(r.ctx, { ...(spec as object), context: { files: ["small.ts", "large.ts"], fromRuns: ["run-1"] } } as never, "k#0", "s");
  const sent = r.prompts[0]!;
  assert.match(sent, /export const answer = 42;/);
  assert.match(sent, /- large\.ts \(20 KB\)/);
  assert.match(sent, /<result run="audit" status="completed">\ntwo bugs/);
  assert.ok(sent.indexOf("two bugs") < sent.indexOf("do it"), "ahead of the brief");
  for (const [context, why] of [[{ files: ["gone.ts"] }, /gone\.ts/], [{ files: ["../../etc/hosts"] }, /escapes|project/], [{ fromRuns: ["other"] }, /no run "other"/]] as const) {
    const bad = rig(go);
    await assert.rejects(runAgentStep(bad.ctx, { ...(spec as object), context } as never, "k#0", "s"), why);
    assert.equal(bad.created.length, 0, "refused before a child is made");
  }
});

await test("a model or an effort that does not exist is refused, naming the ones that do", async () => {
  const listed = await createProfile({ name: "listed", agents: { stub: {} }, baseUrl: "", apiKey: "k", models: [{ id: "big", label: "Big", reasoningEfforts: ["low", "high"] }], defaultModel: "big", smallModel: "", logoUrl: "" } as never);
  const go = { profileId: listed.id, onPrompt: ({ emit, settle }: { emit(e: unknown): void; settle(): void }) => (emit(text("done")), emit(ended), settle()) };
  const pick = (over: object) => runAgentStep(rig(go).ctx, { ...(spec as object), ...over } as never, "k#0", "s");
  await assert.rejects(pick({ model: "nope" }), /no model "nope".*big/);
  await assert.rejects(pick({ model: "big", effort: "max" }), /no effort "max".*low, high/);
  await assert.rejects(pick({ role: "review", agent: "stub" }), /cannot cross to another pair/);
  const r = rig(go);
  await runAgentStep(r.ctx, { ...(spec as object), model: "big", effort: "low" } as never, "k#0", "s");
  const started = r.journal.find((j) => j.payload.kind === "step_started")!.payload as { model?: string; effort?: string };
  assert.deepEqual([started.model, started.effort], ["big", "low"], "what it ran on is journaled");
});

await test("a role is the model the thread gave it, a model wins over it, and an unknown one names the ones there are", async () => {
  const { listAgents, seedAgents } = await import("../src/registry.js");
  await seedAgents();
  const agent = (await listAgents())[0]!;
  const roles = await createProfile({ name: "roles", agents: { [agent.id]: {} }, baseUrl: "", apiKey: "k", models: [{ id: "big", label: "Big" }, { id: "small", label: "Small" }], defaultModel: "big", smallModel: "", logoUrl: "" } as never);
  const parent = { id: "parent", profileId: roles.id, agentId: agent.id, projectId: project.id, model: "big", effort: "", askProfiles: {}, helperModels: [{ role: "review", model: "small" }] } as never;
  assert.match((await resolveTarget(parent, { role: "review" })).model!, /^small/);
  assert.equal((await resolveTarget(parent, { role: "review", model: "big" })).model, "big");
  await assert.rejects(resolveTarget(parent, { role: "nope" }), /unknown role "nope".*review/);

  /* The same facts through the door the tool uses: a checked plan, and nothing started. */
  const { WorkflowEngine } = await import("../src/workflows/engine.js");
  const engine = new WorkflowEngine({ get: () => parent } as never, { port: 0 });
  const plan = await engine.plan(parent, { definition: { name: "p", steps: [{ name: "a", prompt: "x", role: "review" }, { name: "b", prompt: "y" }, { name: "c", prompt: "{{steps.a.output}}", dependsOn: ["a", "b"] }] } });
  assert.deepEqual(plan.order, [["a", "b"], ["c"]]);
  assert.deepEqual(plan.steps!.map((s) => s.model!.replace(/\[1m\]$/, "")), ["small", "big", "big"]);
  await assert.rejects(engine.start(parent, { definition: { name: "p", steps: [{ name: "a", prompt: "x", model: "nope" }] } }), /step "a".*no model "nope"/);
});

await test("a dropped provider connection is retried on the same thread, and told as what it is", async () => {
  let turns = 0;
  const r = rig({ onPrompt: ({ emit, settle, fail }) => (++turns === 1 ? fail("upstream connection lost") : (emit(text("done")), emit(ended), settle())) });
  r.ctx.transientBackoffSec = 0.001;
  const out = await runAgentStep(r.ctx, spec, "k#0", "s");
  assert.equal(out.output, "done");
  assert.equal(r.created.length, 1, "the same child");
  assert.ok(kinds(r).includes("step_retry"));
  assert.match(r.prompts[1]!, /Your work so far is intact/);
});

await test("a transient failure is given up on after two in a row; work done in between starts the count again", async () => {
  const dead = rig({ onPrompt: ({ fail }) => fail("Service Unavailable") });
  dead.ctx.transientBackoffSec = 0.001;
  await assert.rejects(runAgentStep(dead.ctx, spec, "k#0", "s"), /Service Unavailable/);
  assert.equal(dead.prompts.length, 3);
  const tool = { ev: "update", seq: 0, historyReplay: false, update: { sessionUpdate: "tool_call", toolCallId: "t", title: "Read" } };
  const busy = rig({ onPrompt: ({ emit, fail }) => (emit(tool), fail("Bad Gateway")) });
  busy.ctx.transientBackoffSec = 0.001;
  await assert.rejects(runAgentStep(busy.ctx, spec, "k#0", "s"), /Bad Gateway/);
  assert.equal(busy.prompts.length, 7, "bounded all the same");
});

await test("a failure that would only repeat is not retried, and a step's own retry is taken as written", async () => {
  for (const message of ["Authentication required", "You have hit your usage limit (429)", "the model refused"]) {
    const r = rig({ onPrompt: ({ fail }) => fail(message) });
    await assert.rejects(runAgentStep(r.ctx, spec, "k#0", "s"));
    assert.equal(r.prompts.length, 1, message);
  }
  const none = rig({ onPrompt: ({ fail }) => fail("upstream connection lost") });
  await assert.rejects(runAgentStep(none.ctx, { ...(spec as object), retry: { max: 0 } } as never, "k#0", "s"));
  assert.equal(none.prompts.length, 1, "max: 0 means none");
});

await test("a child another run is using is left alone: no cancel, no prompt, no retire", async () => {
  const r = rig({ openTurn: true });
  r.ctx.heldBy = () => "run-2";
  await assert.rejects(runAgentStep(r.ctx, { ...(spec as object), resumeSession: "child-1" } as never, "k#0", "s"), /run-2/);
  for (const did of ["cancel", "retire", "prompt:while-open"]) assert.ok(!r.log.includes(did), did);
});

await test("N1: restart policy fail journals exactly one step_failed and throws the typed error", async () => {
  const r = rig({ recovered: { sessionId: "child-1", attempt: 1 }, onRestart: "fail" });
  await assert.rejects(runAgentStep(r.ctx, spec, "k#0", "s"), (e: unknown) => e instanceof StepRestartFailed);
  assert.equal(kinds(r).filter((k) => k === "step_failed").length, 1);
  assert.equal(r.log.includes("create"), false);
});

await test("N1: a message that merely starts with the old sentence is still journaled", async () => {
  const r = rig({ onPrompt: () => { throw new Error("the server restarted while this step was running (says the model)"); } });
  await assert.rejects(runAgentStep(r.ctx, spec, "k#0", "s"));
  assert.equal(kinds(r).filter((k) => k === "step_failed").length, 1);
});

await test("N2: a cancel journals the engine's reason, defaulting to 'cancelled'", async () => {
  const run = async (reason: (() => string | null) | undefined) => {
    const r = rig({ ...(reason ? { cancelReason: reason } : {}), onPrompt: () => setTimeout(() => r.abort(), 5) });
    await assert.rejects(runAgentStep(r.ctx, spec, "k#0", "s"));
    return (r.journal.find((j) => j.payload.kind === "step_failed")!.payload as { error: string }).error;
  };
  assert.equal(await run(() => "stopped by the user"), "stopped by the user");
  assert.equal(await run(undefined), "cancelled");
});

await test("a shutdown leaves the step's child running: no cancel, no retire, nothing journaled", async () => {
  /* Under a durable sandbox the agent keeps working and the next boot attaches
     to it. Retiring the child here killed its host's connection and dropped the
     row adoption finds it by, so the next boot ended the host as a stray. */
  const r = rig({ detached: true, onPrompt: () => setTimeout(() => r.abort(), 5) });
  await assert.rejects(runAgentStep(r.ctx, spec, "k#0", "s"));
  assert.equal(r.log.includes("retire"), false, r.log.join(","));
  assert.equal(r.log.includes("cancel"), false, r.log.join(","));
  assert.deepEqual(kinds(r), ["step_started"], "the open step_started is what tells the next boot it was in flight");
});

await test("N3: a config error still journals step_started first, so the agent is counted", async () => {
  const r = rig({ profileId: "no-such-profile" });
  await assert.rejects(runAgentStep(r.ctx, spec, "k#0", "s"), (e: unknown) => e instanceof StepConfigError);
  assert.deepEqual(kinds(r), ["step_started", "step_failed"]);
  const { foldRun } = await import("../src/workflows/fold.js");
  const view = foldRun(
    { id: "r", name: "n", status: "running", error: null, createdAt: 0, endedAt: null, spec: { meta: { phases: [] }, budgets: {} } as never },
    r.journal.map((j, i) => ({ runId: "r", seq: i + 1, at: 0, key: j.key, payload: j.payload })),
  );
  assert.equal(view.usage.agents, 1);
  assert.equal(view.steps[0]!.status, "failed");
});

console.log(`\n${passed} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);
