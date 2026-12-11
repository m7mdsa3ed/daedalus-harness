import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildAgentApp } from "../src/app.js";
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

// --- background shell: a command that outlives its wait moves to the background ---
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
const bgEnv = (overrides: Parameters<typeof testEnv>[0] = {}) =>
  testEnv({ backgroundAfterMs: 200, backgroundMinMs: 100, ...overrides });

// Between turns, under the harness: the call answers at the wait, the job
// ends later, and its notice goes to the client to prompt with.
{
  const cwd = freshCwd();
  const agent = buildAgentApp({
    env: bgEnv({ subagents: "harness" }),
    makeModel: scriptedModel([
      toolCallScript("bash", { command: "echo early-marker; sleep 0.6; echo late-marker" }),
      textScript("Started. "),
    ]),
  });
  const { app: client, harness } = makeClient();
  await connectPair(agent, client, async (ctx) => {
    await initialize(ctx);
    const { sessionId } = await ctx.request("session/new", { cwd, mcpServers: [] });
    harness.answerPermission("allow");
    const started = Date.now();
    await ctx.request("session/prompt", { sessionId, prompt: promptOf("build") });
    assert.ok(Date.now() - started < 600, "the turn did not wait for the command");
    assert.equal(
      (harness.permissionRequests[0]?.toolCall.rawInput as { timeout_ms?: number }).timeout_ms,
      200,
      "the wait is in what the person approves",
    );
    const result = completedText(harness, "call-1");
    assert.ok(result.includes("early-marker"), "what it printed so far is returned");
    assert.ok(result.includes("moved to the background as job shell-1"), result);
    assert.equal(harness.background[0]?.running, 1, "the job counts as background work");

    await waitFor(() => harness.background.some((b) => b.notice));
    const notice = harness.background.find((b) => b.notice)!;
    assert.equal(notice.sessionId, sessionId);
    assert.equal(notice.running, 0);
    const text = String(notice.notice);
    assert.ok(text.startsWith("<task-notification>"), text);
    assert.ok(text.includes("<status>completed</status>"));
    const output = /<result>([\s\S]*)<\/result>/.exec(text)?.[1] ?? "";
    assert.ok(output.includes("late-marker"), "the unread output rides the notice");
    assert.ok(!output.includes("early-marker"), "output the call already returned is not said twice");
  });
  console.log("tools: background shell idle notice ok");
}

// Mid-turn: a job that ends while the turn still runs joins it at the next
// step boundary as a user-role notice, drawn where it landed.
{
  const cwd = freshCwd();
  const agent = buildAgentApp({
    env: bgEnv(),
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
    await ctx.request("session/prompt", { sessionId, prompt: promptOf("run both") });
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
// nothing more about it. run_in_background answers at once.
{
  const cwd = freshCwd();
  const agent = buildAgentApp({
    env: bgEnv({ subagents: "harness" }),
    makeModel: scriptedModel([
      toolCallScript("bash", { command: "echo server-up; sleep 30", run_in_background: true }),
      toolCallScript("bash_kill", { job_id: "shell-1" }, { id: "call-2" }),
      textScript("Stopped. "),
    ]),
  });
  const { app: client, harness } = makeClient();
  await connectPair(agent, client, async (ctx) => {
    await initialize(ctx);
    const { sessionId } = await ctx.request("session/new", { cwd, mcpServers: [] });
    await ctx.request("session/set_mode", { sessionId, modeId: "bypassPermissions" });
    await ctx.request("session/prompt", { sessionId, prompt: promptOf("start then stop") });
    assert.ok(completedText(harness, "call-1").includes("started in the background as job shell-1"));
    assert.ok(completedText(harness, "call-2").includes("[shell-1 stopped]"), completedText(harness, "call-2"));
    await sleep(100);
    assert.ok(!harness.background.some((b) => b.notice), "a kill the model asked for sends no notice");
    assert.equal(harness.background.at(-1)?.running, 0);
  });
  console.log("tools: background shell kill ok");
}

// A workflow step or an ask's child never backgrounds: its turn ending is the
// answer, so the old contract — killed at the timeout — stands.
{
  const cwd = freshCwd();
  const agent = buildAgentApp({
    env: bgEnv({ subagents: "off" }),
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
  });
  console.log("tools: no background for a step ok");
}

console.log("tools.test.ts passed");
