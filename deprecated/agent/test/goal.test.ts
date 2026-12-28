import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockLanguageModelV4, convertArrayToReadableStream } from "ai/test";
import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import type * as acp from "../src/acp.js";
import { buildAgentApp } from "../src/app.js";
import { readEnv } from "../src/env.js";
import { GOAL_CONTROL_METHOD, type GoalSnapshot } from "../src/goal.js";
import { SessionStore } from "../src/persistence.js";
import { Session } from "../src/session.js";
import { handlePrompt } from "../src/turn.js";
import type { UpdateParams } from "../src/types.js";
import {
  connectPair,
  initialize,
  makeClient,
  promptOf,
  scriptedModel,
  testEnv,
  textScript,
  toolCallScript,
  usage,
} from "./helpers/scripted.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(check: () => boolean, what: string, timeoutMs = 3000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

const cwd = mkdtempSync(join(tmpdir(), "daedalus-agent-goal-"));

/** Every goal snapshot published, in order (`null` is a clear). */
function goals(updates: UpdateParams[]): (GoalSnapshot | null)[] {
  const out: (GoalSnapshot | null)[] = [];
  for (const u of updates) {
    const update = u.update as { sessionUpdate?: string; _meta?: { jetbrains?: { air?: { goal?: GoalSnapshot | null } } } };
    if (update.sessionUpdate !== "session_info_update") continue;
    const air = update._meta?.jetbrains?.air;
    if (air && "goal" in air) out.push(air.goal ?? null);
  }
  return out;
}

const lastGoal = (updates: UpdateParams[]) => goals(updates).at(-1);

/** A model that records each prompt it is sent and answers from the queue. */
function recordingModel(scripts: LanguageModelV4StreamPart[][], seen: string[], delayMs = 0) {
  const queue = [...scripts];
  return () =>
    new MockLanguageModelV4({
      doStream: async (params) => {
        seen.push(JSON.stringify(params.prompt));
        if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
        const script = queue.shift();
        if (!script) throw new Error("scripted model ran out of scripts");
        return { stream: convertArrayToReadableStream(script) };
      },
    });
}

// --- initialize advertises the goal block at the top-level _meta; /goal is a command ---
{
  const agent = buildAgentApp({ env: testEnv(), makeModel: scriptedModel([]) });
  const { app: client, harness } = makeClient();
  await connectPair(agent, client, async (ctx) => {
    const init = await initialize(ctx);
    const air = (init._meta as { jetbrains?: { air?: Record<string, unknown> } } | undefined)?.jetbrains?.air;
    assert.deepEqual(air?.goal, {
      version: 1,
      controlMethod: "_session/goal",
      actions: ["set", "pause", "resume", "clear"],
    });
    assert.equal(air?.version, 1);
    assert.ok((air?.capabilities as string[]).includes("customInstructions"));
    /* The persona block stays where it was, and carries no goal. */
    const capsAir = (init.agentCapabilities?._meta as { jetbrains?: { air?: Record<string, unknown> } })?.jetbrains?.air;
    assert.deepEqual(capsAir, { version: 1, capabilities: ["customInstructions"] });
    /* The harness reads this so an active goal between prompts is not work. */
    assert.equal((init.agentCapabilities?._meta as Record<string, unknown>)?.["daedalus/goal-in-prompt"], true);

    await ctx.request("session/new", { cwd, mcpServers: [] });
    await new Promise((r) => setTimeout(r, 20));
    const commands = harness.updatesOf("available_commands_update").at(-1)?.update as
      | { availableCommands: { name: string; input?: { hint?: string } }[] }
      | undefined;
    const goal = commands?.availableCommands.find((c) => c.name === "goal");
    assert.equal(goal?.input?.hint, "[<objective>|pause|resume|clear]");
  });
  console.log("goal: initialize + command ok");
}

// --- _session/goal validates its params, and set/pause/resume/clear publish without running ---
{
  let modelCalls = 0;
  const agent = buildAgentApp({
    env: testEnv(),
    makeModel: () => {
      modelCalls += 1;
      return scriptedModel([])(testEnv(), "x");
    },
  });
  const { app: client, harness } = makeClient();
  await connectPair(agent, client, async (ctx) => {
    await initialize(ctx);
    const { sessionId } = await ctx.request("session/new", { cwd, mcpServers: [] });
    const invalid = async (params: unknown, what: string) =>
      assert.rejects(ctx.request(GOAL_CONTROL_METHOD, params as never), (err: unknown) => {
        assert.equal((err as { code?: number }).code, -32602, what);
        return true;
      });
    await invalid({ sessionId, action: "set" }, "set needs an objective");
    await invalid({ sessionId, action: "set", objective: "   " }, "a blank objective is refused");
    await invalid({ sessionId, action: "set", objective: "x".repeat(4001) }, "over 4000 chars is refused");
    await invalid({ sessionId, action: "explode" }, "an unknown action is refused");
    await invalid({ action: "clear" }, "sessionId is required");

    const answer = await ctx.request(GOAL_CONTROL_METHOD, { sessionId, action: "set", objective: "  ship it  " } as never);
    assert.deepEqual(answer, {});
    const set = lastGoal(harness.updates)!;
    assert.equal(set.objective, "ship it", "the objective is trimmed");
    assert.equal(set.status, "active");
    assert.equal(set.tokenBudget, null);
    assert.equal(set.iterations, 0);
    assert.equal(set.controlMethod, "_session/goal");
    assert.equal(typeof set.createdAt, "number");
    assert.ok(set.createdAt > 1e12, "createdAt is in milliseconds");

    await ctx.request(GOAL_CONTROL_METHOD, { sessionId, action: "pause" } as never);
    assert.equal(lastGoal(harness.updates)?.status, "paused");
    await ctx.request(GOAL_CONTROL_METHOD, { sessionId, action: "resume" } as never);
    assert.equal(lastGoal(harness.updates)?.status, "active");
    await ctx.request(GOAL_CONTROL_METHOD, { sessionId, action: "clear" } as never);
    assert.equal(lastGoal(harness.updates), null, "a clear publishes null");
    assert.equal(modelCalls, 0, "an idle goal action never runs the model");
  });
  console.log("goal: _session/goal validation + publish ok");
}

// --- /goal <objective> continues inside the prompt until update_goal complete ---
{
  const seen: string[] = [];
  const agent = buildAgentApp({
    env: testEnv(),
    makeModel: recordingModel(
      [
        textScript("Started on it. ", { input: 10, output: 5 }),
        textScript("Still going. ", { input: 10, output: 5 }),
        toolCallScript("update_goal", { status: "complete", reason: "all done" }),
        textScript("Done. "),
      ],
      seen,
    ),
  });
  const { app: client, harness } = makeClient();
  await connectPair(agent, client, async (ctx) => {
    await initialize(ctx);
    const { sessionId } = await ctx.request("session/new", { cwd, mcpServers: [] });
    const response = await ctx.request("session/prompt", { sessionId, prompt: promptOf("/goal write the report") });
    assert.equal(response.stopReason, "end_turn");
    assert.equal(seen.length, 4, "two continuations, then the completing step and its answer");
    assert.ok(seen[0]!.includes("New goal: write the report"));
    assert.ok(seen[1]!.includes("Continue working toward the goal: write the report"));
    assert.ok(seen[0]!.includes("An active goal is set for this session"), "the objective is in the instructions");
    assert.ok(seen[0]!.includes("update_goal"), "the model is offered update_goal");
    const final = lastGoal(harness.updates)!;
    assert.equal(final.status, "complete");
    assert.equal(final.lastReason, "all done");
    assert.equal(final.iterations, 3);
    assert.ok(final.tokensUsed > 0, "tokens are accounted to the goal");
    assert.ok(final.updatedAt >= final.createdAt);

    /* A complete goal does not continue a later prompt. */
    const before = seen.length;
    await ctx.request(GOAL_CONTROL_METHOD, { sessionId, action: "clear" } as never);
    assert.equal(seen.length, before);
  });
  console.log("goal: continuation until complete ok");
}

// --- a pause mid-turn stops the continuation at the next boundary, ending normally ---
{
  const seen: string[] = [];
  const agent = buildAgentApp({
    env: testEnv(),
    makeModel: recordingModel(
      [
        toolCallScript("bash", { command: "sleep 0.3; echo hi" }),
        textScript("Working. "),
        textScript("never reached "),
      ],
      seen,
    ),
  });
  const { app: client, harness } = makeClient();
  await connectPair(agent, client, async (ctx) => {
    await initialize(ctx);
    const { sessionId } = await ctx.request("session/new", { cwd, mcpServers: [] });
    await ctx.request("session/set_mode", { sessionId, modeId: "bypassPermissions" });
    const running = ctx.request("session/prompt", { sessionId, prompt: promptOf("/goal keep going") });
    await new Promise((r) => setTimeout(r, 120));
    await ctx.request(GOAL_CONTROL_METHOD, { sessionId, action: "pause" } as never);
    const response = await running;
    assert.equal(response.stopReason, "end_turn", "a goal pause ends the turn normally");
    assert.equal(seen.length, 1, "the boundary after the tool step is where it stopped");
    assert.equal(lastGoal(harness.updates)?.status, "paused");
  });
  console.log("goal: pause mid-turn ok");
}

// --- the iteration cap marks the goal limited ---
{
  const seen: string[] = [];
  const agent = buildAgentApp({
    env: testEnv({ goalMaxIterations: 3 }),
    makeModel: recordingModel([textScript("a "), textScript("b "), textScript("c "), textScript("d ")], seen),
  });
  const { app: client, harness } = makeClient();
  await connectPair(agent, client, async (ctx) => {
    await initialize(ctx);
    const { sessionId } = await ctx.request("session/new", { cwd, mcpServers: [] });
    const response = await ctx.request("session/prompt", { sessionId, prompt: promptOf("/goal endless") });
    assert.equal(response.stopReason, "end_turn");
    assert.equal(seen.length, 3, "three runs, then the cap");
    const final = lastGoal(harness.updates)!;
    assert.equal(final.status, "limited");
    assert.equal(final.iterations, 3);
    assert.match(final.lastReason ?? "", /3 iterations/);
  });
  console.log("goal: max iterations -> limited ok");
}

// --- bare /goal reports; /goal pause|clear answer without running the model ---
{
  const seen: string[] = [];
  const agent = buildAgentApp({ env: testEnv(), makeModel: recordingModel([], seen) });
  const { app: client, harness } = makeClient();
  await connectPair(agent, client, async (ctx) => {
    await initialize(ctx);
    const { sessionId } = await ctx.request("session/new", { cwd, mcpServers: [] });
    await ctx.request(GOAL_CONTROL_METHOD, { sessionId, action: "set", objective: "tidy up" } as never);
    const status = await ctx.request("session/prompt", { sessionId, prompt: promptOf("/goal") });
    assert.equal(status.stopReason, "end_turn");
    const said = harness
      .updatesOf("agent_message_chunk")
      .map((u) => (u.update as { content?: { text?: string } }).content?.text ?? "")
      .join("");
    assert.match(said, /Goal \(active\): tidy up/);
    await ctx.request("session/prompt", { sessionId, prompt: promptOf("/goal pause") });
    assert.equal(lastGoal(harness.updates)?.status, "paused");
    assert.equal(seen.length, 0, "none of these ran the model");
  });
  console.log("goal: /goal status + pause prompts ok");
}

// --- persistence: a load restores the goal and says it again ---
{
  const env = testEnv();
  let sessionId = "";
  {
    const agent = buildAgentApp({ env, makeModel: scriptedModel([]) });
    const { app: client } = makeClient();
    await connectPair(agent, client, async (ctx) => {
      await initialize(ctx);
      ({ sessionId } = await ctx.request("session/new", { cwd, mcpServers: [] }));
      await ctx.request(GOAL_CONTROL_METHOD, { sessionId, action: "set", objective: "survive a restart" } as never);
      await ctx.request(GOAL_CONTROL_METHOD, { sessionId, action: "pause" } as never);
    });
  }
  const history = new SessionStore(env.home).read(sessionId)!;
  assert.equal(history.goal?.objective, "survive a restart");
  assert.equal(history.goal?.status, "paused");

  for (const method of ["session/load", "session/resume"] as const) {
    const seen: string[] = [];
    const agent = buildAgentApp({
      env,
      makeModel: recordingModel(
        [toolCallScript("update_goal", { status: "blocked", reason: "needs a key" }), textScript("Blocked. ")],
        seen,
      ),
    });
    const { app: client, harness } = makeClient();
    await connectPair(agent, client, async (ctx) => {
      await initialize(ctx);
      await ctx.request(method, { sessionId, cwd, mcpServers: [] });
      await new Promise((r) => setTimeout(r, 20));
      const restored = lastGoal(harness.updates)!;
      assert.equal(restored.objective, "survive a restart", `${method} republishes the goal`);
      assert.equal(restored.status, "paused");
      if (method === "session/resume") {
        const response = await ctx.request("session/prompt", { sessionId, prompt: promptOf("/goal resume") });
        assert.equal(response.stopReason, "end_turn");
        assert.equal(seen.length, 2);
        assert.equal(lastGoal(harness.updates)?.status, "blocked");
        assert.equal(lastGoal(harness.updates)?.lastReason, "needs a key");
      }
    });
  }
  assert.equal(new SessionStore(env.home).read(sessionId)?.goal?.status, "blocked", "the verdict is persisted");
  console.log("goal: persistence round-trip ok");
}

// --- a steered /goal is answered even when the turn settles while it is still being said ---
{
  const env = testEnv();
  const store = new SessionStore(env.home);
  const id = "steer-race";
  store.create(id, cwd);
  const session = new Session(id, cwd, env);
  const seen: string[] = [];
  const deps = { env, store, makeModel: recordingModel([textScript("done ")], seen, 200), clientCaps: () => null };
  /* The steered reply's notice hangs until released, so the running turn
     settles in the middle of it — the window a parked-too-late answer missed. */
  let releaseNotice!: () => void;
  const noticeHeld = new Promise<void>((r) => (releaseNotice = r));
  const ctx = {
    notify: async (_method: string, params: unknown) => {
      if (JSON.stringify(params).includes("No goal is set")) await noticeHeld;
    },
    request: async () => {
      throw new Error("unexpected client request");
    },
  } as unknown as acp.AgentContext;
  const running = handlePrompt(deps, session, ctx, { sessionId: id, prompt: promptOf("work") });
  await waitFor(() => session.turnActive && seen.length === 1, "the turn to be streaming");
  const steered = handlePrompt(deps, session, ctx, { sessionId: id, prompt: promptOf("/goal") });
  const first = await running;
  assert.equal(first.stopReason, "end_turn");
  const second = await Promise.race([steered, sleep(1000).then(() => "stuck" as const)]);
  assert.notEqual(second, "stuck", "the steered prompt is answered with the turn it joined");
  assert.deepEqual(second, first);
  releaseNotice();
  console.log("goal: steered /goal answered when the turn settles mid-steer ok");
}

// --- /goal <objective> arriving mid-turn sets the goal, steers the kickoff in, and continues ---
{
  const seen: string[] = [];
  const agent = buildAgentApp({
    env: testEnv(),
    makeModel: recordingModel(
      [
        toolCallScript("bash", { command: "sleep 0.3; echo hi" }),
        textScript("Took the goal on. "),
        toolCallScript("update_goal", { status: "complete", reason: "done mid-turn" }),
        textScript("Done. "),
      ],
      seen,
    ),
  });
  const { app: client, harness } = makeClient();
  await connectPair(agent, client, async (ctx) => {
    await initialize(ctx);
    const { sessionId } = await ctx.request("session/new", { cwd, mcpServers: [] });
    await ctx.request("session/set_mode", { sessionId, modeId: "bypassPermissions" });
    const running = ctx.request("session/prompt", { sessionId, prompt: promptOf("start something") });
    await waitFor(() => seen.length === 1, "the first step");
    const steered = ctx.request("session/prompt", { sessionId, prompt: promptOf("/goal finish the migration") });
    await waitFor(() => lastGoal(harness.updates)?.status === "active", "the steered goal to publish");
    const [a, b] = await Promise.all([running, steered]);
    assert.equal(a.stopReason, "end_turn");
    assert.equal(b.stopReason, "end_turn", "the steer's answer is the turn's");
    assert.equal(seen.length, 4);
    assert.ok(seen[1]!.includes("New goal: finish the migration"), "the kickoff joined the next step");
    assert.ok(seen[2]!.includes("Continue working toward the goal: finish the migration"), "then it continued");
    assert.equal(lastGoal(harness.updates)?.status, "complete");
  });
  console.log("goal: /goal mid-turn ok");
}

// --- a user pause landing as a run ends holds the continuation; resume continues, cancel ends ---
for (const release of ["resume", "cancel"] as const) {
  const seen: string[] = [];
  const agent = buildAgentApp({
    env: testEnv(),
    makeModel: recordingModel(
      [
        textScript("first run "),
        toolCallScript("update_goal", { status: "complete", reason: "finished after the pause" }),
        textScript("Done. "),
      ],
      seen,
      200,
    ),
  });
  const { app: client, harness } = makeClient();
  await connectPair(agent, client, async (ctx) => {
    await initialize(ctx);
    const { sessionId } = await ctx.request("session/new", { cwd, mcpServers: [] });
    let settled = false;
    const running = ctx.request("session/prompt", { sessionId, prompt: promptOf("/goal finish it") });
    void running.then(() => (settled = true));
    /* The run's last step boundary is already behind it while it streams. */
    await waitFor(() => seen.length === 1, "the only step of the first run");
    await ctx.request("_daedalus/session/pause", { sessionId });
    await sleep(400);
    assert.equal(settled, false, "the turn holds at the continuation boundary instead of ending");
    assert.equal(seen.length, 1, "nothing ran while held");
    assert.equal(lastGoal(harness.updates)?.status, "active");
    if (release === "resume") {
      await ctx.request("_daedalus/session/resume", { sessionId });
      const response = await running;
      assert.equal(response.stopReason, "end_turn");
      assert.equal(seen.length, 3, "the resume continued the goal");
      assert.equal(lastGoal(harness.updates)?.status, "complete");
    } else {
      await ctx.notify("session/cancel", { sessionId });
      const response = await running;
      assert.equal(response.stopReason, "cancelled");
      assert.equal(seen.length, 1);
      assert.equal(lastGoal(harness.updates)?.status, "active", "a cancel stops the prompt, not the goal");
    }
  });
  console.log(`goal: pause at the continuation boundary then ${release} ok`);
}

// --- an error hold with an active goal waits; it does not continue on its own ---
{
  const seen: string[] = [];
  const agent = buildAgentApp({
    env: testEnv({ holdOnError: true }),
    makeModel: recordingModel(
      [
        [
          { type: "stream-start", warnings: [] },
          { type: "finish", finishReason: { unified: "error", raw: "error" } as never, usage: usage(1, 0) },
        ],
        toolCallScript("update_goal", { status: "complete", reason: "after the hold" }),
        textScript("Done. "),
      ],
      seen,
    ),
  });
  const { app: client, harness } = makeClient();
  await connectPair(agent, client, async (ctx) => {
    await initialize(ctx);
    const { sessionId } = await ctx.request("session/new", { cwd, mcpServers: [] });
    let settled = false;
    const running = ctx.request("session/prompt", { sessionId, prompt: promptOf("/goal survive a failure") });
    void running.then(() => (settled = true));
    await waitFor(() => harness.holds.some((h) => h.paused), "the failed run to hold");
    await sleep(300);
    assert.equal(settled, false);
    assert.equal(seen.length, 1, "no continuation ran while held");
    assert.ok(!seen.some((s) => s.includes("Continue working toward the goal")));
    assert.equal(lastGoal(harness.updates)?.status, "active");
    await ctx.request("_daedalus/session/resume", { sessionId });
    const response = await running;
    assert.equal(response.stopReason, "end_turn");
    assert.equal(seen.length, 3, "the released attempt ran, then the verdict's answer");
    assert.equal(lastGoal(harness.updates)?.status, "complete");
  });
  console.log("goal: error hold does not self-continue ok");
}

// --- a fork keeps the goal but pauses it, so the fork's first prompt does not continue ---
{
  const env = testEnv();
  const seen: string[] = [];
  const agent = buildAgentApp({ env, makeModel: recordingModel([textScript("just this "), textScript("never ")], seen) });
  const { app: client, harness } = makeClient();
  await connectPair(agent, client, async (ctx) => {
    await initialize(ctx);
    const { sessionId } = await ctx.request("session/new", { cwd, mcpServers: [] });
    await ctx.request(GOAL_CONTROL_METHOD, { sessionId, action: "set", objective: "inherited objective" } as never);
    const { sessionId: forkId } = (await ctx.request("session/fork", { sessionId, cwd, mcpServers: [] })) as {
      sessionId: string;
    };
    const store = new SessionStore(env.home);
    assert.equal(store.read(sessionId)?.goal?.status, "active", "the source keeps its goal");
    const forked = store.read(forkId)?.goal;
    assert.equal(forked?.objective, "inherited objective");
    assert.equal(forked?.status, "paused");

    const before = harness.updates.length;
    await ctx.request("session/load", { sessionId: forkId, cwd, mcpServers: [] });
    const said = lastGoal(harness.updates.slice(before))!;
    assert.equal(said.objective, "inherited objective", "the load says the inherited goal");
    assert.equal(said.status, "paused");

    const response = await ctx.request("session/prompt", { sessionId: forkId, prompt: promptOf("hello") });
    assert.equal(response.stopReason, "end_turn");
    assert.equal(seen.length, 1, "no continuation on the fork");
  });
  console.log("goal: fork pauses the inherited goal ok");
}

// --- DAEDALUS_AGENT_GOAL_MAX_ITERATIONS=0 turns the continuation off, not the goal ---
{
  const cap = (v: string | undefined) => readEnv({ DAEDALUS_AGENT_GOAL_MAX_ITERATIONS: v }).goalMaxIterations;
  assert.equal(cap("0"), 0);
  assert.equal(cap("7"), 7);
  assert.equal(cap(undefined), 25);
  assert.equal(cap(""), 25);
  assert.equal(cap("-1"), 25);
  assert.equal(cap("lots"), 25);

  const seen: string[] = [];
  const agent = buildAgentApp({
    env: testEnv({ goalMaxIterations: 0 }),
    makeModel: recordingModel([textScript("one run "), textScript("never ")], seen),
  });
  const { app: client, harness } = makeClient();
  await connectPair(agent, client, async (ctx) => {
    await initialize(ctx);
    const { sessionId } = await ctx.request("session/new", { cwd, mcpServers: [] });
    const response = await ctx.request("session/prompt", { sessionId, prompt: promptOf("/goal tracked only") });
    assert.equal(response.stopReason, "end_turn");
    assert.equal(seen.length, 1, "no continuation");
    assert.ok(seen[0]!.includes("update_goal"), "the tools are still offered");
    assert.ok(!seen[0]!.includes("keeps you working"), "the model is not promised a continuation");
    const final = lastGoal(harness.updates)!;
    assert.equal(final.status, "active", "the goal is still tracked, not limited");
    assert.equal(final.iterations, 1);
  });
  console.log("goal: max iterations 0 disables continuation ok");
}

console.log("goal: all ok");
