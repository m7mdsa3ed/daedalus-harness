/** The conversations `run.mjs` holds with both runtimes. */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { startMcp } from "./mcp-http-server.mjs";

const helpers = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "deprecated", "agent", "test", "helpers");
const call = (id, name, input) => ({ id, name, input });
const fresh = async (c, cwd, extra = {}) => (await c.say("session/new", { cwd, mcpServers: [], ...extra })).sessionId;
/** Press the person's button once the call says its command can be moved. */
const background = async (c, id, call) => {
  await c.until(() => c.updates.some(({ update: u }) => u.toolCallId === call && u._meta?.daedalus?.canBackground), `${call} to be movable`);
  await c.say("_daedalus/session/background_command", { sessionId: id, toolCallId: call });
};
/** A black picture of this size, as base64. */
const png = (width, height) => {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const [size, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    size.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, sum]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 2], 8);
  const rows = deflateSync(Buffer.alloc((width * 3 + 1) * height));
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", head), chunk("IDAT", rows), chunk("IEND", Buffer.alloc(0))]).toString("base64");
};
const mcp = { name: "full", command: process.execPath, args: [join(helpers, "mcp-full-server.mjs")], env: [] };

const TOOLS = [
  {
    thinking: "let me see ",
    signature: "sig",
    text: "Reading it. ",
    calls: [
      call("c1", "read_file", { path: "a.txt" }),
      call("c2", "Bash", { cmd: "echo hi" }),
      call("c3", "nope", {}),
      call("c4", "grep", { bogus: 1 }),
      call("c5", "read_file", { path: "missing.txt" }),
    ],
  },
  {
    calls: [
      call("d1", "edit_file", { path: "a.txt", old_string: "two", new_string: "2" }),
      call("d2", "write_file", { path: "new/b.txt", content: "fresh\n" }),
      call("d3", "bash", { command: "echo out; exit 3" }),
    ],
  },
  { calls: [call("d4", "glob", { pattern: "new/*.txt" }), call("e1", "grep", { pattern: "fresh" }), call("e2", "edit_file", { path: "a.txt", old_string: "zzz", new_string: "y" })] },
  { text: "All done. " },
];

export const SCENARIOS = [
  {
    name: "tools-openai",
    env: { DAEDALUS_AGENT_EFFORT: "high", DAEDALUS_AGENT_CODE_MODE: "0" },
    files: { "a.txt": "one\ntwo\n", "AGENTS.md": "Be kind.\n" },
    script: TOOLS,
    run: async (c, { cwd }) => {
      const id = await fresh(c, cwd);
      await c.prompt(id, "go");
    },
  },
  {
    name: "malformed",
    script: [
      { calls: [{ id: "d1", name: "bash", raw: '{"command": "exit 3",}' }, { id: "d2", name: "bash", raw: "" }, { id: "d3", name: "write_todos", raw: '"x"' }] },
      { calls: [{ id: "f1", name: "bash", raw: '{"command": "echo a' }] },
      { text: "ok" },
    ],
    run: async (c, { cwd }) => {
      await c.prompt(await fresh(c, cwd), "go");
    },
  },
  {
    name: "tools-anthropic",
    env: { DAEDALUS_AGENT_PROTOCOL: "anthropic", DAEDALUS_AGENT_MODEL: "claude-opus-5-5", DAEDALUS_AGENT_CODE_MODE: "0" },
    files: { "a.txt": "one\ntwo\n" },
    script: TOOLS,
    run: async (c, { cwd }) => {
      const id = await fresh(c, cwd);
      await c.prompt(id, "go");
    },
  },
  {
    name: "steer",
    script: [{ calls: [call("s1", "bash", { command: "sleep 0.6; echo slept" })] }, { text: "seen both" }, { text: "again" }],
    run: async (c, { cwd }) => {
      const id = await fresh(c, cwd);
      const first = c.prompt(id, "start");
      await c.until(() => c.updates.some((u) => u.update.status === "in_progress"), "the call");
      await c.prompt(id, "and also this");
      await first;
      await c.prompt(id, "a turn of its own");
    },
  },
  {
    name: "hold",
    env: { DAEDALUS_AGENT_HOLD_ON_ERROR: "1", DAEDALUS_AGENT_MODELS: '["m1","m2"]' },
    script: [
      { calls: [call("h1", "bash", { command: "echo one" })] },
      { status: 400, body: { error: { message: "no such thing", type: "invalid_request_error" } } },
      { text: "back" },
      { text: "half ", finish: "length" },
      { text: "rest" },
      { text: "", finish: "content_filter" },
    ],
    run: async (c, { cwd }) => {
      const id = await fresh(c, cwd);
      const held = (n) => c.until(() => c.notes.filter((x) => x.method === "_daedalus/session/paused" && x.params.paused !== false && x.params.reason === "error").length >= n, `hold ${n}`);
      const first = c.prompt(id, "go");
      await held(1);
      await c.say("session/set_config_option", { sessionId: id, configId: "model", value: "m2" });
      await c.say("_daedalus/session/resume", { sessionId: id });
      await first;
      const second = c.prompt(id, "again");
      await held(2);
      await c.say("_daedalus/session/resume", { sessionId: id });
      await second;
      const third = c.prompt(id, "last");
      await held(3);
      c.notify("session/cancel", { sessionId: id });
      await third;
    },
  },
  {
    name: "pause",
    script: [{ calls: [call("p1", "bash", { command: "sleep 0.5; echo one" })] }, { text: "after" }],
    run: async (c, { cwd }) => {
      const id = await fresh(c, cwd);
      const turn = c.prompt(id, "go");
      await c.until(() => c.updates.some((u) => u.update.status === "in_progress"), "the call");
      await c.say("_daedalus/session/pause", { sessionId: id });
      await c.until(() => c.notes.some((x) => x.method === "_daedalus/session/paused") || c.updates.some((u) => u.update.status === "completed"), "the hold");
      await new Promise((r) => setTimeout(r, 300));
      await c.say("_daedalus/session/resume", { sessionId: id });
      await turn;
      await c.say("_daedalus/session/resume", { sessionId: id });
    },
  },
  {
    name: "retry",
    script: [
      { status: 429, body: { error: { message: "slow down" } }, headers: { "retry-after": "1" } },
      { status: 503, body: "<html>busy</html>" },
      { text: "there" },
      { calls: [call("r1", "bash", { command: "echo spent" })] },
      { status: 401, body: { error: { message: "bad key" } } },
    ],
    run: async (c, { cwd }) => {
      const id = await fresh(c, cwd);
      await c.prompt(id, "go");
      await c.prompt(id, "again");
    },
  },
  {
    name: "retry-anthropic",
    env: { DAEDALUS_AGENT_PROTOCOL: "anthropic", DAEDALUS_AGENT_MODEL: "claude-sonnet-4-5", DAEDALUS_AGENT_EFFORT: "medium" },
    script: [
      { status: 529, body: { type: "error", error: { type: "overloaded_error", message: "Overloaded" } } },
      { thinking: "hm ", signature: "s", text: "there" },
      { status: 400, body: { type: "error", error: { type: "invalid_request_error", message: "bad" } } },
    ],
    run: async (c, { cwd }) => {
      const id = await fresh(c, cwd);
      await c.prompt(id, "go");
      await c.prompt(id, "again");
    },
  },
  ...["openai", "anthropic"].map((protocol) => ({
    // An answer cut short is shown, and said to have failed. `agent/` also
    // keeps the half of it in the history; here it was never finished.
    name: `midstream-${protocol}`,
    env: { DAEDALUS_AGENT_PROTOCOL: protocol, DAEDALUS_AGENT_MODEL: "claude-sonnet-4-5" },
    script: [{ text: "half a ", error: { message: "it fell over", type: "api_error" } }, { text: "fine" }],
    compare: ({ said, updates, notes }) => ({
      said: said.map(({ method, error }) => ({ method, error: error && (error.data?.details ?? error.message) })),
      updates: Object.fromEntries(Object.entries(updates).filter(([lane]) => lane.endsWith(" text"))),
      notes: Object.fromEntries(Object.entries(notes).filter(([lane]) => lane.startsWith("_daedalus/session/"))),
    }),
    run: async (c, { cwd }) => {
      const id = await fresh(c, cwd);
      await c.prompt(id, "go");
      await c.prompt(id, "again");
    },
  })),
  {
    name: "retry-now",
    script: [{ status: 500, body: { error: { message: "down" } }, headers: { "retry-after": "30" } }, { text: "up" }],
    run: async (c, { cwd }) => {
      const id = await fresh(c, cwd);
      const turn = c.prompt(id, "go");
      await c.until(() => c.notes.some((n) => n.method === "_daedalus/session/retry" && n.params.attempt), "the retry");
      await c.say("_daedalus/session/retry_now", { sessionId: id });
      await turn;
      await c.say("_daedalus/session/retry_now", { sessionId: id });
    },
  },
  {
    name: "cancel",
    script: [
      { calls: [call("k1", "bash", { command: "sleep 20" }), call("k2", "bash", { command: "echo quick" })] },
      { text: "word ".repeat(80), chunkMs: 40 },
      { text: "ok" },
    ],
    // How much was said before the cancel landed is the clock's.
    loose: ["agent_message_chunk"],
    run: async (c, { cwd }) => {
      const id = await fresh(c, cwd);
      const first = c.prompt(id, "go");
      await c.until(() => c.updates.some((u) => u.update.toolCallId === "k2" && u.update.status === "completed"), "k2");
      c.notify("session/cancel", { sessionId: id });
      await first;
      const second = c.prompt(id, "talk");
      await c.until(() => c.updates.some((u) => u.update.sessionUpdate === "agent_message_chunk"), "words");
      c.notify("session/cancel", { sessionId: id });
      await second;
      await c.prompt(id, "still there?");
    },
  },
  {
    name: "compaction",
    env: { DAEDALUS_AGENT_CONTEXT_WINDOW: "10000", DAEDALUS_AGENT_MAX_OUTPUT_TOKENS: "4000" },
    script: [
      { text: "one" },
      { as: "summary", text: "They said go. " },
      { calls: [call("z1", "bash", { command: "echo big" })], usage: { prompt_tokens: 9000, completion_tokens: 50, total_tokens: 9050 } },
      { as: "summary", text: "Now it is big. " },
      { text: "two" },
      { text: "three" },
      { text: "", finish: "content_filter" },
    ],
    run: async (c, { cwd }) => {
      const id = await fresh(c, cwd);
      await c.prompt(id, "go");
      await c.say("_daedalus/session/compact", { sessionId: id });
      await c.prompt(id, "more");
      await c.say("_daedalus/session/compact", { sessionId: id });
      await c.prompt(id, "last");
      await c.say("_daedalus/session/compact", { sessionId: id });
    },
  },
  {
    name: "goal",
    script: [
      { text: "started" },
      { calls: [call("g1", "get_goal", {})] },
      { text: "getting on" },
      { calls: [call("g2", "update_goal", { status: "complete", reason: "all green" })] },
      { text: "done" },
      { text: "plain" },
      { text: "second go" },
      { calls: [call("g3", "update_goal", { status: "blocked", reason: "no key" })] },
      { text: "stuck" },
    ],
    run: async (c, { cwd }) => {
      const id = await fresh(c, cwd);
      await c.prompt(id, "/goal");
      await c.prompt(id, "/goal make it green");
      await c.prompt(id, "hello");
      await c.say("_session/goal", { sessionId: id, action: "clear" });
      await c.prompt(id, "/goal pause");
      await c.prompt(id, "/goal ship it");
      await c.say("_session/goal", { sessionId: id, action: "pause" });
      await c.prompt(id, "/goal clear");
      await c.say("_session/goal", { sessionId: id, action: "resume" });
    },
  },
  {
    name: "goal-limit",
    env: { DAEDALUS_AGENT_GOAL_MAX_ITERATIONS: "2" },
    script: [{ text: "a" }, { text: "b" }, { text: "c" }, { text: "d" }],
    allLeft: true,
    run: async (c, { cwd }) => {
      const id = await fresh(c, cwd);
      await c.prompt(id, "/goal never ends");
    },
  },
  {
    name: "subagents",
    env: { DAEDALUS_AGENT_MODEL_ROLES: '[{"id":"scout","label":"Scout","description":"Looks","model":"small-1"},{"id":"idle","label":"Idle"}]' },
    files: { "a.txt": "x\n" },
    script: [
      { calls: [call("t1", "task", { description: "Look around", prompt: "LOOK please", role: "scout" }), call("t2", "task", { description: "Fail at it", prompt: "FAIL please" })] },
      { as: "look", when: "LOOK please", calls: [call("u1", "read_file", { path: "a.txt" })] },
      { as: "look", when: (b) => JSON.stringify(b).includes("LOOK please") && b.messages.length > 3, text: "It holds x." },
      { as: "fail", when: "FAIL please", status: 400, body: { error: { message: "nope" } } },
      { calls: [call("t3", "list_agents", {})] },
      { calls: [call("t4", "send_message", { agent: "Look around", message: "AND more" }), call("t5", "send_message", { agent: "ghost", message: "x" })] },
      { as: "look", when: "AND more", text: "Nothing else." },
      { text: "reported" },
    ].map((a, i) => (a.as ? a : { ...a, when: (b) => !/LOOK please|FAIL please|AND more/.test(JSON.stringify(b.messages.slice(0, 3))) || b.messages[1]?.content === "delegate" })),
    run: async (c, { cwd }) => {
      const id = await fresh(c, cwd);
      await c.prompt(id, "delegate");
    },
  },
  {
    name: "subagents-folded",
    caps: { fs: { readTextFile: false, writeTextFile: false } },
    script: [
      { when: (b) => b.messages[1].content === "delegate", calls: [call("t1", "task", { description: "Look", prompt: "LOOK please" })] },
      { as: "look", when: (b) => b.messages[1].content !== "delegate", calls: [call("u1", "bash", { command: "echo hi" })] },
      { as: "look", when: (b) => b.messages[1].content !== "delegate", text: "Fine." },
      { when: (b) => b.messages[1].content === "delegate", text: "ok" },
    ],
    run: async (c, { cwd }) => {
      const id = await fresh(c, cwd);
      await c.prompt(id, "delegate");
    },
  },
  {
    name: "mcp",
    env: { DAEDALUS_AGENT_MODEL_WINDOWS: '{"m1":[100000,4000,["text","image"]]}' },
    // Whether the progress is seen before the answer it runs ahead of.
    compare: (seen) => {
      for (const { updates } of [seen, ...seen.log])
        for (const lane of Object.keys(updates)) updates[lane] = updates[lane].filter((u) => !JSON.stringify(u.content ?? "").includes("halfway"));
      return seen;
    },
    script: [
      { calls: [call("s1", "search_tools", { query: "+full" }), call("s2", "search_tools", { query: "zebra" })] },
      { calls: ["pic", "struct", "prose", "link", "ask", "roots", "slow"].map((n, i) => call(`m${i}`, `mcp__full__${n}`, {})) },
      { calls: [call("n1", "mcp__full__sample", {})] },
      { as: "sampled", text: "a sample" },
      { calls: [call("n2", "mcp__full__grow", {})] },
      { text: "it grew" },
      { calls: [call("s3", "search_tools", { query: "select:full/grown" })] },
      { calls: [call("n3", "mcp__full__grown", {}), call("n4", "mcp__full__read_resource", { uri: "mem://a" }), call("n5", "mcp__full__list_resources", {}), call("n6", "mcp__full__read_resource", { uri: "mem://img" })] },
      { text: "all used" },
      { text: "greeted" },
    ],
    run: async (c, { cwd }) => {
      c.elicitation = () => ({ action: "accept", content: { name: "Ada" } });
      const id = await fresh(c, cwd, { mcpServers: [mcp, { name: "gone", command: "/no/such/thing", args: [], env: [] }] });
      await c.prompt(id, "go");
      // `agent/` reads a changed list again after a pause; here it is at once.
      await new Promise((r) => setTimeout(r, 800));
      await c.prompt(id, "use it");
      await c.prompt(id, "/full:greet Bob");
    },
  },
  ...["http", "sse"].map((type) => ({
    name: `mcp-${type}`,
    script: [
      { calls: [call("s1", "search_tools", { query: "select:net/*" })] },
      { calls: [call("n1", "mcp__net__echo", { text: "hi" }), call("n2", "mcp__net__ask", {}), call("n3", "mcp__net__fail", {})] },
      { text: "ok" },
    ],
    run: async (c, { cwd }) => {
      c.elicitation = () => ({ action: "accept", content: { name: "Ada" } });
      const server = await startMcp();
      const at = `${server.url}/${type === "sse" ? "sse" : "mcp"}`;
      const id = await fresh(c, cwd, { mcpServers: [{ type, name: "net", url: at, headers: [{ name: "x-token", value: "t" }] }] });
      await c.prompt(id, "go");
      const posts = server.seen.filter((r) => r.method === "POST");
      if (!posts.length || posts.some((r) => r.token !== "t")) throw new Error(`the header was lost: ${JSON.stringify(server.seen)}`);
      await c.say("session/close", { sessionId: id });
      await server.close();
    },
  })),
  {
    name: "background",
    env: { DAEDALUS_AGENT_BACKGROUND_WAKE: "0" },
    script: [
      { calls: [call("b1", "bash", { command: "sleep 0.4; echo first; sleep 0.8; echo second" })] },
      { calls: [call("b2", "bash_output", { job_id: "shell-1" }), call("b3", "bash_output", { job_id: "shell-9" })] },
      { calls: [call("b4", "bash", { command: "sleep 1.5; echo slow" })] },
      { calls: [call("b5", "bash", { command: "sleep 30" })] },
      { calls: [call("b6", "bash_kill", { job_id: "shell-2" })] },
      { text: "ok" },
      { text: "and now" },
    ],
    run: async (c, { cwd }) => {
      const id = await fresh(c, cwd);
      const turn = c.prompt(id, "go");
      await background(c, id, "b1");
      await background(c, id, "b5");
      await turn;
      await new Promise((r) => setTimeout(r, 300));
      await c.prompt(id, "next");
    },
  },
  {
    name: "wake",
    idle: true,
    script: [
      { calls: [call("b1", "bash", { command: "sleep 0.7; echo woke" })] },
      { text: "waiting" },
      { text: "it woke" },
    ],
    run: async (c, { cwd }) => {
      const id = await fresh(c, cwd);
      const turn = c.prompt(id, "go");
      await background(c, id, "b1");
      await turn;
      await new Promise((r) => setTimeout(r, 1500));
      await c.prompt(id, "so?");
    },
  },
  {
    name: "kill-shell",
    idle: true,
    env: { DAEDALUS_AGENT_BACKGROUND_WAKE: "0" },
    script: [{ calls: [call("b1", "bash", { command: "sleep 0.3; echo up; sleep 30" })] }, { text: "ok" }, { text: "gone" }],
    run: async (c, { cwd }) => {
      const id = await fresh(c, cwd);
      const turn = c.prompt(id, "go");
      await background(c, id, "b1");
      await turn;
      await new Promise((r) => setTimeout(r, 600));
      await c.say("_daedalus/session/kill_shell", { sessionId: id, jobId: "shell-1" });
      // The second asks about a job that has ended, not one still going down.
      await new Promise((r) => setTimeout(r, 300));
      await c.say("_daedalus/session/kill_shell", { sessionId: id, jobId: "shell-1" });
      await new Promise((r) => setTimeout(r, 300));
      await c.prompt(id, "next");
    },
  },
  {
    name: "lifecycle",
    titles: false,
    files: { "a.txt": "one\n" },
    script: [
      { calls: [call("l1", "read_file", { path: "a.txt" })] },
      { text: "It says one." },
      { text: "second" },
      { text: "forked" },
      { text: "resumed" },
    ],
    run: async (c, { cwd, open }) => {
      const id = await fresh(c, cwd);
      await c.prompt(id, "read it");
      await c.prompt(id, "and?");
      const at = c.updates.find((u) => u.update.sessionUpdate === "agent_message_chunk")?.update.messageId;
      const fork = await c.say("session/fork", { sessionId: id, cwd, mcpServers: [], _meta: { jetbrains: { air: { fork: { messageId: at } } } } });
      await c.say("session/load", { sessionId: fork.sessionId, cwd, mcpServers: [] });
      await c.prompt(fork.sessionId, "from here");
      await c.say("session/list", { cwd });
      await c.close();
      const next = await open();
      await next.say("session/load", { sessionId: id, cwd, mcpServers: [] });
      await next.prompt(id, "still?");
      await next.say("session/resume", { sessionId: "nope", cwd, mcpServers: [] });
      await next.say("session/archive", { sessionId: id });
      await next.say("session/list", { cwd });
      await next.say("session/list", { archived: "only" });
      await next.say("session/unarchive", { sessionId: id });
      await next.say("session/close", { sessionId: id });
      await next.say("session/delete", { sessionId: id });
      await next.say("session/list", {});
      await next.say("session/load", { sessionId: id, cwd, mcpServers: [] });
    },
  },
  {
    // The store is one format: each runtime picks up what the other wrote.
    name: "crossed",
    titles: false,
    files: { "a.txt": "one\n" },
    script: [{ calls: [call("l1", "read_file", { path: "a.txt" })] }, { text: "It says one." }, { text: "resumed" }],
    run: async (c, { cwd, open, runtime }) => {
      const id = await fresh(c, cwd);
      await c.prompt(id, "read it");
      await c.close();
      const next = await open(runtime === "ts" ? "rust" : "ts");
      await next.say("session/load", { sessionId: id, cwd, mcpServers: [] });
      await next.prompt(id, "still?");
    },
  },
  {
    name: "plan-mode",
    files: { "a.txt": "one\n" },
    script: [
      { calls: [call("q1", "write_file", { path: "b.txt", content: "x" }), call("q2", "read_file", { path: "a.txt" }), call("q3", "bash", { command: "ls" })] },
      { text: "here is the plan" },
      { calls: [call("q4", "write_file", { path: "b.txt", content: "x" }), call("q5", "bash", { command: "echo no" })] },
      { text: "ok" },
      { calls: [call("q6", "bash", { command: "echo yes" })] },
      { calls: [call("q7", "bash", { command: "echo yes again" })] },
      { text: "ok" },
    ],
    run: async (c, { cwd }) => {
      const id = await fresh(c, cwd);
      await c.say("session/set_mode", { sessionId: id, modeId: "plan" });
      await c.prompt(id, "plan");
      await c.say("session/set_config_option", { sessionId: id, configId: "mode", value: "acceptEdits" });
      c.permission = () => "reject";
      await c.prompt(id, "do");
      await c.say("session/set_mode", { sessionId: id, modeId: "default" });
      c.permission = () => "allow_always";
      await c.prompt(id, "do");
      await c.say("session/set_mode", { sessionId: id, modeId: "nope" });
    },
  },
  {
    name: "prompt",
    env: { DAEDALUS_AGENT_TITLES: "1", DAEDALUS_AGENT_SMALL_MODEL: "tiny" },
    files: {
      "CLAUDE.md": "Root rule.\n",
      ".claude/commands/fix.md": "---\ndescription: Fix a thing\nargument-hint: <what>\n---\nFix $ARGUMENTS now, $1 first.\n",
      ".claude/skills/draw/SKILL.md": "---\nname: draw\ndescription: Draws\n---\nDraw it.\n",
      "sub/AGENTS.md": "Sub rule.\n",
      "sub/x.txt": "x\n",
    },
    script: [
      { when: (b) => b.model !== "tiny", calls: [call("r1", "read_file", { path: "sub/x.txt" })] },
      { when: (b) => b.model !== "tiny", text: "fixed" },
      { as: "title", when: (b) => b.model === "tiny", text: '"Fixing the lamp."' },
    ],
    run: async (c, { cwd }) => {
      const id = await fresh(c, cwd, { systemPrompt: { mode: "append", content: [{ type: "text", text: "Speak softly." }] } });
      await c.prompt(id, "/fix lamp and bulb");
      await c.until(() => c.updates.some((u) => u.update.title), "a title").catch(() => {});
      await c.say("session/list", { cwd });
    },
  },
  {
    name: "attachments",
    env: { DAEDALUS_AGENT_MODEL_WINDOWS: '{"m1":[100000,4000,["text","image"]],"m2":[100000,4000,["text"]]}', DAEDALUS_AGENT_MODELS: "m1,m2" },
    files: { "a.txt": "attached\n" },
    script: [{ text: "a dot" }, { text: "cannot see" }],
    run: async (c, { cwd }) => {
      const id = await fresh(c, cwd);
      const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
      const parts = [
        { type: "text", text: "look" },
        { type: "image", data: png, mimeType: "image/png" },
        { type: "resource_link", uri: `file://${cwd}/a.txt`, name: "a.txt" },
        { type: "resource", resource: { uri: "mem://n", text: "a note", mimeType: "text/plain" } },
      ];
      await c.prompt(id, parts);
      await c.say("session/set_config_option", { sessionId: id, configId: "model", value: "m2" });
      await c.prompt(id, parts);
    },
  },
  {
    name: "tall-image",
    env: { DAEDALUS_AGENT_MODEL_WINDOWS: '{"m1":[100000,4000,["text","image"]]}' },
    script: [{ text: "seen" }, { text: "seen again" }],
    // Each runtime has its own PNG encoder: the size is what has to be the same.
    compare: (seen) => {
      const sizes = [];
      for (const { body } of Object.values(seen.requests).flat()) {
        for (const part of body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : []))) {
          if (part.type !== "image_url") continue;
          const [kind, data] = part.image_url.url.split(";base64,");
          const bytes = Buffer.from(data, "base64");
          part.image_url.url = `${kind} ${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)}`;
          sizes.push(part.image_url.url);
        }
      }
      const wanted = ["data:image/png 16x3000", "data:image/png 16x3000", "data:image/png 16x3000", "data:image/png 16x3000"];
      if (JSON.stringify(sizes) !== JSON.stringify(wanted)) throw new Error(`the provider was sent ${sizes}`);
      return seen;
    },
    run: async (c, { cwd }) => {
      const id = await fresh(c, cwd);
      const image = (height, width = 16) => ({ type: "image", data: png(width, height), mimeType: "image/png" });
      await c.prompt(id, [{ type: "text", text: "look" }, image(3000), image(6000, 32)]);
      // The history still holds the picture as it came.
      await c.prompt(id, "and again");
    },
  },
  {
    name: "repl",
    env: { DAEDALUS_AGENT_CODE_MODE: "1" },
    files: { "a.txt": "one\ntwo\n" },
    script: [
      { calls: [call("w1", "repl", { code: 'const t = await read_file({ path: "a.txt" }); console.log("n", 1); const [a, b] = await Promise.all([bash({ command: "echo A" }), glob({ pattern: "*.txt" })]); return { t, a, b };' })] },
      { calls: [call("w2", "repl", { code: 'throw new Error("boom");' }), call("w3", "repl", { code: "return await nope({});" })] },
      { calls: [call("w4", "repl", { code: "return 1 +;" }), call("w5", "repl", { code: 'try { await read_file({ path: "zz" }); } catch (e) { return e.message; }' })] },
      // Its image is on the row of the call the script made, and goes to the model.
      { calls: [call("w6", "repl", { code: "return await mcp__full__pic({});" })] },
      { text: "ok" },
    ],
    run: async (c, { cwd }) => {
      const id = await fresh(c, cwd, { mcpServers: [mcp] });
      await c.prompt(id, "go");
    },
  },
  {
    name: "ask",
    script: [
      {
        calls: [
          call("a1", "ask_user", { questions: [{ question: "Which?", options: [{ label: "Red", description: "warm" }, { label: "Blue" }] }, { question: "Why?" }] }),
          call("a2", "write_todos", { todos: [{ content: "Do it", status: "in_progress" }, { content: "Check", status: "pending", priority: "high" }] }),
        ],
      },
      { calls: [call("a3", "ask_user", { questions: [{ question: "Sure?" }] })] },
      { text: "ok" },
    ],
    run: async (c, { cwd }) => {
      let n = 0;
      c.elicitation = (form) => {
        n += 1;
        if (n > 1) return { action: "decline" };
        const keys = Object.keys(form.requestedSchema.properties);
        return { action: "accept", content: { [keys[0]]: "Red", [keys.at(-1)]: "because" } };
      };
      const id = await fresh(c, cwd);
      await c.prompt(id, "go");
    },
  },
  {
    name: "effort",
    env: { DAEDALUS_AGENT_PROTOCOL: "anthropic", DAEDALUS_AGENT_MODEL: "claude-opus-4-6", DAEDALUS_AGENT_MODELS: "claude-opus-4-6,claude-sonnet-5-5,claude-3-5-haiku-latest,glm-5" },
    script: Array.from({ length: 12 }, () => ({ text: "ok" })),
    run: async (c, { cwd }) => {
      const id = await fresh(c, cwd);
      for (const model of ["claude-opus-4-6", "claude-sonnet-5-5", "claude-3-5-haiku-latest", "glm-5"]) {
        await c.say("session/set_config_option", { sessionId: id, configId: "model", value: model });
        for (const effort of ["none", "low", "max"]) {
          await c.say("session/set_config_option", { sessionId: id, configId: "effort", value: effort });
          await c.prompt(id, `${model} ${effort}`);
        }
      }
    },
  },
  {
    name: "bare",
    env: { DAEDALUS_AGENT_SUBAGENTS: "off", DAEDALUS_AGENT_BACKGROUND_SHELL: "0", DAEDALUS_AGENT_PROJECT_INSTRUCTIONS: "0" },
    caps: {},
    files: { "AGENTS.md": "ignored" },
    script: [{ calls: [call("x1", "bash", { command: "sleep 5; echo no", timeout_ms: 1000 })] }, { text: "ok" }],
    run: async (c, { cwd }) => {
      const id = await fresh(c, cwd);
      await c.prompt(id, "go");
    },
  },
  {
    name: "errors",
    run: async (c, { cwd }) => {
      const id = await fresh(c, cwd);
      await c.say("session/nope", {});
      await c.say("session/set_config_option", { sessionId: id, configId: "model", value: "q" });
      await c.say("session/prompt", { sessionId: "no", prompt: [] });
      await c.say("session/fork", { sessionId: id, cwd, mcpServers: [], _meta: { jetbrains: { air: { fork: { messageId: "zz" } } } } });
      await c.say("session/list", { archived: "q" });
      await c.say("_daedalus/session/pause", {});
      await c.say("_daedalus/session/pause", { sessionId: id });
      await c.say("_daedalus/session/kill_shell", { sessionId: id, jobId: "x" });
      await c.say("_session/goal", { sessionId: id, action: "zz" });
    },
  },
];
