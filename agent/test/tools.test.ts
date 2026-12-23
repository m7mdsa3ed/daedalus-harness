import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockLanguageModelV4, convertArrayToReadableStream } from "ai/test";
import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { buildAgentApp } from "../src/app.js";
import { Session } from "../src/session.js";
import { buildTools, type ToolRuntime } from "../src/tools/index.js";
import {
  connectPair,
  initialize,
  makeClient,
  promptOf,
  scriptedModel,
  testEnv,
  textScript,
  toolCallScript,
} from "./helpers/scripted.js";

/** The prompts this session's turns handed the model, so a test can say what
    the model would read next — which is the whole question about a notice. */
function recordingModel(scripts: LanguageModelV4StreamPart[][], seen: string[]) {
  const queue = [...scripts];
  return () =>
    new MockLanguageModelV4({
      doStream: async (params) => {
        seen.push(JSON.stringify(params.prompt));
        const script = queue.shift();
        if (!script) throw new Error("scripted model ran out of scripts");
        return { stream: convertArrayToReadableStream(script) };
      },
    });
}

function freshCwd(): string {
  return mkdtempSync(join(tmpdir(), "daedalus-agent-cwd-"));
}

// --- read: no permission needed, kind read, contents in the update ---
{
  const cwd = freshCwd();
  writeFileSync(join(cwd, "hello.txt"), "hello from disk\n");
  const agent = buildAgentApp({
    env: testEnv(),
    makeModel: scriptedModel([toolCallScript("read_file", { path: "hello.txt" }), textScript("Read it. ")]),
  });
  const { app: client, harness } = makeClient();
  await connectPair(agent, client, async (ctx) => {
    await initialize(ctx);
    const { sessionId } = await ctx.request("session/new", { cwd, mcpServers: [] });
    await ctx.request("session/prompt", { sessionId, prompt: promptOf("read hello.txt") });
    assert.equal(harness.permissionRequests.length, 0, "read asks nobody");

    const calls = harness.updatesOf("tool_call");
    assert.equal((calls[0]?.update as { kind?: string }).kind, "read");
    const done = harness
      .updatesOf("tool_call_update")
      .find((u) => (u.update as { status?: string }).status === "completed");
    assert.ok(JSON.stringify(done?.update).includes("hello from disk"));
  });
  console.log("tools: read ok");
}

// --- write: asks permission (kind edit), emits a diff, writes the file ---
{
  const cwd = freshCwd();
  const agent = buildAgentApp({
    env: testEnv(),
    makeModel: scriptedModel([
      toolCallScript("write_file", { path: "out.txt", content: "written by agent" }),
      textScript("Wrote it. "),
    ]),
  });
  const { app: client, harness } = makeClient();
  await connectPair(agent, client, async (ctx) => {
    await initialize(ctx);
    const { sessionId } = await ctx.request("session/new", { cwd, mcpServers: [] });
    harness.answerPermission("allow");
    await ctx.request("session/prompt", { sessionId, prompt: promptOf("write out.txt") });

    assert.equal(harness.permissionRequests.length, 1);
    assert.equal(harness.permissionRequests[0]?.toolCall.kind, "edit");
    const kinds = harness.permissionRequests[0]?.options.map((o) => o.kind);
    assert.deepEqual(kinds, ["allow_once", "allow_always", "reject_once", "reject_always"]);

    assert.equal(readFileSync(join(cwd, "out.txt"), "utf8"), "written by agent");
    const withDiff = harness
      .updatesOf("tool_call_update")
      .find((u) => JSON.stringify(u.update).includes('"diff"'));
    assert.ok(withDiff, "a diff content update was emitted");
  });
  console.log("tools: write ok");
}

// --- reject: the tool fails, the file stays, the turn still ends cleanly ---
{
  const cwd = freshCwd();
  const env = testEnv();
  const agent = buildAgentApp({
    env,
    makeModel: scriptedModel([
      toolCallScript("write_file", { path: "never.txt", content: "nope" }),
      textScript("Understood, not writing. "),
    ]),
  });
  const { app: client, harness } = makeClient();
  await connectPair(agent, client, async (ctx) => {
    await initialize(ctx);
    const { sessionId } = await ctx.request("session/new", { cwd, mcpServers: [] });
    harness.answerPermission("reject");
    const response = await ctx.request("session/prompt", { sessionId, prompt: promptOf("try") });
    assert.equal(response.stopReason, "end_turn");
    assert.ok(!existsSync(join(cwd, "never.txt")));
    const failed = harness
      .updatesOf("tool_call_update")
      .find((u) => (u.update as { status?: string }).status === "failed");
    assert.ok(JSON.stringify(failed?.update).includes("rejected"));
    const toolErrors = readFileSync(join(env.home, "tool-errors.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as {
        timestamp: string;
        sessionId: string;
        toolCallId: string;
        toolName: string;
        cwd: string;
        model: string;
        input: { path?: string; content?: string };
        error: { name: string; message: string };
      });
    const diagnostic = toolErrors.at(-1);
    assert.ok(diagnostic, "failed tool call is written to the diagnostic log");
    assert.equal(diagnostic.sessionId, sessionId);
    assert.equal(diagnostic.toolCallId, "call-1");
    assert.equal(diagnostic.toolName, "write_file");
    assert.equal(diagnostic.cwd, cwd);
    assert.equal(diagnostic.model, "test-model");
    assert.deepEqual(diagnostic.input, { path: "never.txt", content: "nope" });
    assert.equal(diagnostic.error.name, "PermissionRejected");
    assert.match(diagnostic.error.message, /rejected/);
    assert.ok(Number.isFinite(Date.parse(diagnostic.timestamp)));
  });
  console.log("tools: reject + diagnostic log ok");
}

// --- acceptEdits: edits run without asking; sticky always-allow works for bash ---
{
  const cwd = freshCwd();
  writeFileSync(join(cwd, "twice.txt"), "one");
  const agent = buildAgentApp({
    env: testEnv(),
    makeModel: scriptedModel([
      toolCallScript("edit_file", { path: "twice.txt", old_string: "one", new_string: "two" }),
      toolCallScript("bash", { command: "echo first" }, { id: "call-2" }),
      toolCallScript("bash", { command: "echo second" }, { id: "call-3" }),
      textScript("Done. "),
    ]),
  });
  const { app: client, harness } = makeClient();
  await connectPair(agent, client, async (ctx) => {
    await initialize(ctx);
    const { sessionId } = await ctx.request("session/new", { cwd, mcpServers: [] });
    await ctx.request("session/set_mode", { sessionId, modeId: "acceptEdits" });
    harness.answerPermission("allow_always");
    await ctx.request("session/prompt", { sessionId, prompt: promptOf("edit then run") });
    // The edit asked nothing; bash asked once and the always answer stuck.
    assert.equal(harness.permissionRequests.length, 1);
    assert.equal(harness.permissionRequests[0]?.toolCall.kind, "execute");
    assert.equal(readFileSync(join(cwd, "twice.txt"), "utf8"), "two");
  });
  console.log("tools: acceptEdits + always ok");
}

// --- bash streams terminal deltas through _meta ---
{
  const cwd = freshCwd();
  const agent = buildAgentApp({
    env: testEnv(),
    makeModel: scriptedModel([
      toolCallScript("bash", { command: "echo streamed-output-marker" }),
      textScript("Ran. "),
    ]),
  });
  const { app: client, harness } = makeClient();
  await connectPair(agent, client, async (ctx) => {
    await initialize(ctx);
    const { sessionId } = await ctx.request("session/new", { cwd, mcpServers: [] });
    await ctx.request("session/set_mode", { sessionId, modeId: "bypassPermissions" });
    await ctx.request("session/prompt", { sessionId, prompt: promptOf("run") });
    assert.equal(harness.permissionRequests.length, 0, "bypass asks nobody");
    const delta = harness
      .updatesOf("tool_call_update")
      .find((u) =>
        String(
          ((u.update as { _meta?: { terminal_output_delta?: { data?: string } } })._meta
            ?.terminal_output_delta?.data) ?? "",
        ).includes("streamed-output-marker"),
      );
    assert.ok(delta, "terminal delta carried the output");
  });
  console.log("tools: bash terminal ok");
}

// --- the harness's plan server stands in for write_todos, in every mode that can call it ---
{
  const env = testEnv();
  const toolsFor = (mode: Session["mode"], mcp: string[]) => {
    const session = new Session("plan-swap", freshCwd(), env);
    session.mode = mode;
    session.mcp = { tools: Object.fromEntries(mcp.map((n) => [n, { description: n, execute: async () => "ok" }])) } as never;
    return Object.keys(buildTools({ session, env, clientCaps: null } as unknown as ToolRuntime).tools);
  };
  assert.ok(toolsFor("default", []).includes("write_todos"), "no plan server: the list is write_todos");
  const onBoard = toolsFor("default", ["mcp__plan__plan_set", "mcp__plan__plan_step"]);
  assert.ok(!onBoard.includes("write_todos"), "the plan server connected: one plan, on the board");
  assert.ok(onBoard.includes("mcp__plan__plan_set"));
  const planMode = toolsFor("plan", ["mcp__plan__plan_set"]);
  assert.ok(planMode.includes("write_todos"), "plan mode writes nothing, and the board is a write");
  assert.ok(!planMode.includes("mcp__plan__plan_set"));
  console.log("tools: plan server replaces write_todos ok");
}

// --- write_todos becomes a plan update; ask_user becomes an elicitation ---
{
  const cwd = freshCwd();
  const agent = buildAgentApp({
    env: testEnv(),
    makeModel: scriptedModel([
      toolCallScript("write_todos", {
        todos: [
          { content: "explore", status: "completed" },
          { content: "implement", status: "in_progress" },
        ],
      }),
      toolCallScript(
        "ask_user",
        {
          questions: [
            { question: "Which approach?", options: [{ label: "A" }, { label: "B" }] },
          ],
        },
        { id: "call-2" },
      ),
      textScript("Going with A. "),
    ]),
  });
  const { app: client, harness } = makeClient();
  await connectPair(agent, client, async (ctx) => {
    await initialize(ctx);
    const { sessionId } = await ctx.request("session/new", { cwd, mcpServers: [] });
    harness.answerElicitation({ action: "accept", content: { q1: "A" } });
    await ctx.request("session/prompt", { sessionId, prompt: promptOf("plan then ask") });

    const plans = harness.updatesOf("plan");
    assert.equal(
      (plans[0]?.update as { entries?: { content: string }[] }).entries?.length,
      2,
    );
    assert.equal(harness.elicitations.length, 1);
    const schema = JSON.stringify(harness.elicitations[0]);
    assert.ok(schema.includes("Which approach?") && schema.includes('"const":"A"'));
  });
  console.log("tools: plan + ask_user ok");
}

// --- plan mode: nothing that writes is even offered ---
{
  const cwd = freshCwd();
  writeFileSync(join(cwd, "peek.txt"), "readable in plan mode");
  const agent = buildAgentApp({
    env: testEnv(),
    makeModel: scriptedModel([toolCallScript("read_file", { path: "peek.txt" }), textScript("Plan: … ")]),
  });
  const { app: client, harness } = makeClient();
  await connectPair(agent, client, async (ctx) => {
    await initialize(ctx);
    const { sessionId } = await ctx.request("session/new", { cwd, mcpServers: [] });
    await ctx.request("session/set_mode", { sessionId, modeId: "plan" });
    const response = await ctx.request("session/prompt", { sessionId, prompt: promptOf("look around") });
    assert.equal(response.stopReason, "end_turn");
    assert.equal(harness.permissionRequests.length, 0);
  });
  console.log("tools: plan mode ok");
}

// --- background shell: only a person moves a running command to the background ---
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const completedText = (harness: ReturnType<typeof makeClient>["harness"], id: string) =>
  JSON.stringify(
    harness
      .updatesOf("tool_call_update")
      .find((u) => (u.update as { toolCallId?: string; status?: string }).toolCallId === id && (u.update as { status?: string }).status === "completed")
      ?.update ?? null,
  );
const waitFor = async (check: () => boolean, ms = 5_000) => {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error("timed out waiting");
    await sleep(25);
  }
};
type Harness = ReturnType<typeof makeClient>["harness"];
type Ask = { request<T>(method: string, params: unknown): Promise<T> };
const offered = (harness: Harness, id: string) =>
  harness.updatesOf("tool_call_update").some((u) => {
    const update = u.update as { toolCallId?: string; _meta?: { daedalus?: { canBackground?: boolean } } };
    return update.toolCallId === id && update._meta?.daedalus?.canBackground === true;
  });
const printed = (harness: Harness, id: string) =>
  harness
    .updatesOf("tool_call_update")
    .map((u) => u.update as { toolCallId?: string; _meta?: { terminal_output_delta?: { data?: string } } })
    .filter((u) => u.toolCallId === id)
    .map((u) => u._meta?.terminal_output_delta?.data ?? "")
    .join("");
/** The person's button: pressed once the call says it can be moved and, given a
    marker, has printed it. */
const moveCommand = async (ctx: Ask, harness: Harness, sessionId: string, id: string, marker?: string) => {
  await waitFor(() => offered(harness, id));
  if (marker) await waitFor(() => printed(harness, id).includes(marker));
  return ctx.request<{ moved: boolean }>("_daedalus/session/background_command", { sessionId, toolCallId: id });
};

// Between turns, under the harness (the default): the job's end is handed to
// the harness as `notice` to prompt the thread with — the model was told to
// end its turn and wait for it — and is not also written into history, since
// the prompt it becomes carries it.
{
  const cwd = freshCwd();
  const seen: string[] = [];
  const agent = buildAgentApp({
    env: testEnv({ subagents: "harness" }),
    makeModel: recordingModel(
      [toolCallScript("bash", { command: "echo early-marker; sleep 0.6; echo late-marker" }), textScript("Started. ")],
      seen,
    ),
  });
  const { app: client, harness } = makeClient();
  await connectPair(agent, client, async (ctx) => {
    await initialize(ctx);
    const { sessionId } = await ctx.request("session/new", { cwd, mcpServers: [] });
    harness.answerPermission("allow");
    const turn = ctx.request("session/prompt", { sessionId, prompt: promptOf("build") });
    assert.equal((await moveCommand(ctx, harness, sessionId, "call-1", "early-marker")).moved, true);
    await turn;
    const result = completedText(harness, "call-1");
    assert.ok(result.includes("you continue from there"), result);
    await waitFor(() => harness.background.some((b) => typeof b.notice === "string"));
    const sent = harness.background.find((b) => typeof b.notice === "string")!;
    assert.ok(sent.notice!.startsWith("<task-notification>"), String(sent.notice));
    assert.ok(sent.notice!.includes("late-marker"), "the unread output rides the notice");
    assert.equal(sent.running, 0, "and the count with it says nothing is left");
    assert.equal(
      harness.updatesOf("user_message_chunk").length,
      0,
      "the prompt the harness makes of it journals it, so the agent says no bubble of its own",
    );
    assert.equal(seen.length, 2, "the agent opened no turn itself: ACP leaves that to the client");
  });
  console.log("tools: background shell idle notice wakes the harness ok");
}

// Between turns with the wake switch off: the call answers when it is moved, the
// job ends later, and its end is *said* — journaled and live — never a turn.
{
  const cwd = freshCwd();
  const seen: string[] = [];
  const agent = buildAgentApp({
    env: testEnv({ subagents: "harness", backgroundWake: false }),
    makeModel: recordingModel(
      [
        toolCallScript("bash", { command: "echo early-marker; sleep 0.6; echo late-marker" }),
        textScript("Started. "),
        /* The person's next message, which is the turn the notice waits for. */
        textScript("Noted. "),
      ],
      seen,
    ),
  });
  const { app: client, harness } = makeClient();
  await connectPair(agent, client, async (ctx) => {
    await initialize(ctx);
    const { sessionId } = await ctx.request("session/new", { cwd, mcpServers: [] });
    harness.answerPermission("allow");
    const turn = ctx.request("session/prompt", { sessionId, prompt: promptOf("build") });
    await moveCommand(ctx, harness, sessionId, "call-1", "early-marker");
    await turn;
    assert.equal(harness.permissionRequests.length, 1, "the person's own act asks them nothing more");
    assert.equal(
      (harness.permissionRequests[0]?.toolCall.rawInput as { timeout_ms?: number }).timeout_ms,
      120_000,
      "the timeout is in what the person approves",
    );
    const result = completedText(harness, "call-1");
    assert.ok(result.includes("early-marker"), "what it printed so far is returned");
    assert.ok(result.includes("the user moved this command to the background as job shell-1"), result);
    assert.equal(harness.background[0]?.running, 1, "the job counts as background work");
    const listed = harness.background[0]?.jobs ?? [];
    assert.equal(listed.length, 1, "and is listed, so a reader can see what runs");
    assert.equal(listed[0]?.id, "shell-1");
    assert.equal(listed[0]?.command, "echo early-marker; sleep 0.6; echo late-marker");
    assert.equal(listed[0]?.tail, "early-marker", "what it printed so far is its progress");
    assert.equal(listed[0]?.toolCallId, "call-1", "and the call that started it, so a reader can be taken there");

    /* The end is a journaled, live `user_message_chunk` — the same card mid-turn
       draws — and the count going to zero is the one thing the notification
       carries. A notice is never a prompt: no second turn opens for it. */
    await waitFor(() =>
      harness.updatesOf("user_message_chunk").some((u) => JSON.stringify(u.update).includes("late-marker")),
    );
    const notice = harness.updatesOf("user_message_chunk").find((u) => JSON.stringify(u.update).includes("late-marker"))!;
    const text = String((notice.update as { content?: { text?: string } }).content?.text ?? "");
    assert.ok(text.startsWith("<task-notification>"), text);
    assert.ok(text.includes("<status>completed</status>"));
    const output = /<result>([\s\S]*)<\/result>/.exec(text)?.[1] ?? "";
    assert.ok(output.includes("late-marker"), "the unread output rides the notice");
    assert.ok(!output.includes("early-marker"), "output the call already returned is not said twice");
    assert.equal(harness.background.at(-1)?.running, 0, "the count says nothing is left running");
    assert.deepEqual(harness.background.at(-1)?.jobs, [], "and the list says no job is left");
    assert.ok(!harness.background.some((b) => b.notice), "the harness is handed nothing to prompt with");

    /* And it is history, not a turn: the thread is idle, and the notice rides
       the next message the person sends — which is what "wait for the next
       turn" has to mean. */
    assert.equal(seen.length, 2, "the job ending opened no turn of its own");
    await ctx.request("session/prompt", { sessionId, prompt: promptOf("now what?") });
    assert.equal(seen.length, 3, "the person's message opened one");
    assert.ok(seen[2]!.includes("late-marker"), "the notice is in the history the next turn reads");
    assert.ok(seen[2]!.includes("now what?"));
  });
  console.log("tools: background shell idle notice ok");
}

// The model has no way to background a command: the argument is not in the
// schema, a long command is waited for, and what one leaves behind with `&`
// goes when it ends. A command nobody can move is not there to be moved.
{
  const cwd = freshCwd();
  const agent = buildAgentApp({
    env: testEnv({ subagents: "harness" }),
    makeModel: scriptedModel([
      toolCallScript("bash", { command: "sleep 0.5; echo waited-marker", run_in_background: true }),
      toolCallScript("bash", { command: "sleep 30 >/dev/null 2>&1 & echo LEFT:$!" }, { id: "call-2" }),
      textScript("Done. "),
    ]),
  });
  const { app: client, harness } = makeClient();
  await connectPair(agent, client, async (ctx) => {
    await initialize(ctx);
    const { sessionId } = await ctx.request("session/new", { cwd, mcpServers: [] });
    await ctx.request("session/set_mode", { sessionId, modeId: "bypassPermissions" });
    await ctx.request("session/prompt", { sessionId, prompt: promptOf("run it") });
    const result = completedText(harness, "call-1");
    assert.ok(result.includes("waited-marker"), result);
    assert.ok(!result.includes("background"), result);
    const pid = Number(/LEFT:(\d+)/.exec(completedText(harness, "call-2"))?.[1]);
    assert.ok(pid > 0, "the second command answered");
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    await waitFor(() => !alive());
    assert.equal(harness.background.length, 0, "no job was ever started");
    const late = await ctx.request<{ moved: boolean }>("_daedalus/session/background_command", { sessionId, toolCallId: "call-1" });
    assert.equal(late.moved, false, "a command that already ended is a no-op, not an error");
  });
  console.log("tools: the model cannot background a command ok");
}

// Mid-turn: a job that ends while the turn still runs joins it at the next
// step boundary as a user-role notice, drawn where it landed.
{
  const cwd = freshCwd();
  const agent = buildAgentApp({
    env: testEnv(),
    makeModel: scriptedModel([
      toolCallScript("bash", { command: "sleep 0.3; echo job-done-marker" }),
      toolCallScript("bash", { command: "sleep 0.8", timeout_ms: 5_000 }, { id: "call-2" }),
      textScript("Both done. "),
    ]),
  });
  const { app: client, harness } = makeClient();
  await connectPair(agent, client, async (ctx) => {
    await initialize(ctx);
    const { sessionId } = await ctx.request("session/new", { cwd, mcpServers: [] });
    await ctx.request("session/set_mode", { sessionId, modeId: "bypassPermissions" });
    const turn = ctx.request("session/prompt", { sessionId, prompt: promptOf("run both") });
    await moveCommand(ctx, harness, sessionId, "call-1");
    await turn;
    const notices = harness
      .updatesOf("user_message_chunk")
      .filter((u) => JSON.stringify(u.update).includes("<task-notification>"));
    assert.equal(notices.length, 1, "the notice joined the running turn once");
    assert.ok(JSON.stringify(notices[0]!.update).includes("job-done-marker"));
    assert.equal(harness.background.length, 0, "a client that is not the harness is sent nothing");
  });
  console.log("tools: background shell mid-turn notice ok");
}

// bash_kill: the model stops its own job, gets the output back, and is told
// nothing more about it. No call named, everything running is moved.
{
  const cwd = freshCwd();
  const agent = buildAgentApp({
    env: testEnv({ subagents: "harness" }),
    makeModel: scriptedModel([
      toolCallScript("bash", { command: "echo server-up; sleep 30" }),
      toolCallScript("bash_kill", { job_id: "shell-1" }, { id: "call-2" }),
      textScript("Stopped. "),
    ]),
  });
  const { app: client, harness } = makeClient();
  await connectPair(agent, client, async (ctx) => {
    await initialize(ctx);
    const { sessionId } = await ctx.request("session/new", { cwd, mcpServers: [] });
    await ctx.request("session/set_mode", { sessionId, modeId: "bypassPermissions" });
    const turn = ctx.request("session/prompt", { sessionId, prompt: promptOf("start then stop") });
    await waitFor(() => offered(harness, "call-1"));
    const moved = await ctx.request<{ moved: boolean }>("_daedalus/session/background_command", { sessionId });
    assert.equal(moved.moved, true);
    await turn;
    assert.ok(completedText(harness, "call-1").includes("to the background as job shell-1"));
    assert.ok(completedText(harness, "call-2").includes("[shell-1 stopped]"), completedText(harness, "call-2"));
    await sleep(100);
    assert.equal(harness.updatesOf("user_message_chunk").length, 0, "a kill the model asked for says nothing");
    assert.equal(harness.background.at(-1)?.running, 0);
  });
  console.log("tools: background shell kill ok");
}

// A running job's newest output is said again as it prints — on a throttle, not
// per chunk, with escape codes stripped and a carriage-return rewrite read as
// the line it ended on — so the harness can show how far it has got.
{
  const cwd = freshCwd();
  const agent = buildAgentApp({
    env: testEnv({ subagents: "harness" }),
    makeModel: scriptedModel([
      toolCallScript("bash", {
        command: "printf 'step 1\\rstep 2\\n\\033[32mok\\033[0m\\n'; sleep 0.3; echo tick; sleep 30",
        description: "Run the suite",
      }),
      textScript("Started. "),
      toolCallScript("bash_kill", { job_id: "shell-1" }, { id: "call-2" }),
      textScript("Stopped. "),
    ]),
  });
  const { app: client, harness } = makeClient();
  await connectPair(agent, client, async (ctx) => {
    await initialize(ctx);
    const { sessionId } = await ctx.request("session/new", { cwd, mcpServers: [] });
    await ctx.request("session/set_mode", { sessionId, modeId: "bypassPermissions" });
    const turn = ctx.request("session/prompt", { sessionId, prompt: promptOf("start the suite") });
    await moveCommand(ctx, harness, sessionId, "call-1");
    await turn;
    const started = harness.background[0]?.jobs[0];
    assert.equal(started?.id, "shell-1");
    assert.equal(started?.description, "Run the suite");
    assert.equal(typeof started?.startedAt, "number");
    const ticked = () => harness.background.find((b) => b.jobs[0]?.tail?.includes("tick"));
    await waitFor(() => !!ticked(), 5_000);
    assert.equal(ticked()!.jobs[0]?.tail, "step 2\nok\ntick", "the tail reads as a terminal would show it");
    assert.ok(harness.background.length <= 3, `output is re-said on a throttle (${harness.background.length} notifications)`);
    await ctx.request("session/prompt", { sessionId, prompt: promptOf("stop it") });
    await sleep(100);
    assert.deepEqual(harness.background.at(-1)?.jobs, [], "a stopped job leaves the list");
  });
  console.log("tools: background shell progress ok");
}

// A workflow step or an ask's child offers no move: its turn ending is the
// answer, so nobody would hear how the command ended.
{
  const cwd = freshCwd();
  const agent = buildAgentApp({
    env: testEnv({ subagents: "off" }),
    makeModel: scriptedModel([
      toolCallScript("bash", { command: "sleep 5", timeout_ms: 1_000 }),
      textScript("Too slow. "),
    ]),
  });
  const { app: client, harness } = makeClient();
  await connectPair(agent, client, async (ctx) => {
    await initialize(ctx);
    const { sessionId } = await ctx.request("session/new", { cwd, mcpServers: [] });
    await ctx.request("session/set_mode", { sessionId, modeId: "bypassPermissions" });
    await ctx.request("session/prompt", { sessionId, prompt: promptOf("wait") });
    assert.ok(completedText(harness, "call-1").includes("timed out after 1000ms and was killed"));
    assert.ok(!offered(harness, "call-1"));
  });
  console.log("tools: no background for a step ok");
}

// A person stops a running job through `kill_shell`, not the model's
// `bash_kill`: the answer says whether it was running, the job leaves the list,
// and the model is told its result is never coming.
{
  const cwd = freshCwd();
  const agent = buildAgentApp({
    env: testEnv({ subagents: "harness" }),
    makeModel: scriptedModel([
      toolCallScript("bash", { command: "echo kept-alive-marker; sleep 30" }),
      textScript("Started. "),
    ]),
  });
  const { app: client, harness } = makeClient();
  await connectPair(agent, client, async (ctx) => {
    await initialize(ctx);
    const { sessionId } = await ctx.request("session/new", { cwd, mcpServers: [] });
    await ctx.request("session/set_mode", { sessionId, modeId: "bypassPermissions" });
    const turn = ctx.request("session/prompt", { sessionId, prompt: promptOf("start it") });
    await moveCommand(ctx, harness, sessionId, "call-1");
    await turn;
    assert.equal(harness.background[0]?.running, 1, "the job counts as background work");
    await waitFor(() => harness.background.some((b) => b.jobs[0]?.id === "shell-1"));

    const stopped = await ctx.request<{ stopped: boolean }>("_daedalus/session/kill_shell", {
      sessionId,
      jobId: "shell-1",
    });
    assert.equal(stopped.stopped, true, "the running job was stopped");
    await waitFor(() => harness.background.at(-1)?.running === 0);
    assert.deepEqual(harness.background.at(-1)?.jobs, [], "and leaves the list");

    const again = await ctx.request<{ stopped: boolean }>("_daedalus/session/kill_shell", {
      sessionId,
      jobId: "shell-1",
    });
    assert.equal(again.stopped, false, "a job that already ended is a no-op, not an error");

    await waitFor(() => harness.background.some((b) => typeof b.notice === "string"));
    const sent = harness.background.find((b) => typeof b.notice === "string")!;
    assert.ok(sent.notice!.includes("<status>killed</status>"), String(sent.notice));
    assert.ok(sent.notice!.includes("was stopped after"), String(sent.notice));
  });
  console.log("tools: background shell kill_shell ok");
}

console.log("tools.test.ts passed");
