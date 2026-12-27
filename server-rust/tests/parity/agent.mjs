/**
 * The agent both servers spawn: an ACP runtime with no model behind it. It plays the `agent` half of the scenario it is
 * named after, and writes down everything it was given. No SDK: what a server sends is part of what is compared, so
 * nothing here may parse or default it.
 *
 *   node agent.mjs <scenario> in=<folder>
 *
 * A scenario's `agent` has `prompt(turn, text)`, which plays one turn, and may have `on`, which answers a method instead
 * of what `ANSWERS` says: `(params, usual) => answer`.
 */
import { existsSync, openSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { gateFile } from "./gate.mjs";
import { connect } from "./mcp-client.mjs";
import { SCENARIOS } from "./scenarios/index.mjs";

// Not the folder alone: a server takes a path among the arguments for a program, and looks whether it is there.
const [name, dir] = process.argv.slice(2).map((arg) => arg.replace(/^in=/, ""));
const play = SCENARIOS.find((s) => s.name === name).agent;

/* One file for each process, numbered as they come. */
let spawn = 0;
let file;
while (file === undefined)
  try {
    file = openSync(join(dir, `spawn-${String(++spawn).padStart(2, "0")}.jsonl`), "ax");
  } catch (err) {
    if (err.code !== "EEXIST") throw err;
  }
const note = (what) => writeSync(file, `${JSON.stringify(what)}\n`);
note({ spawned: { args: process.argv.slice(2), cwd: process.cwd(), env: process.env } });

const out = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const waiting = new Map();
let asked = 0;
function ask(method, params) {
  const id = `ask-${++asked}`;
  out({ id, method, params });
  return new Promise((resolve, reject) => waiting.set(id, { method, resolve, reject }));
}

/* What a conversation was, kept where the next process finds it: loading one tells it all again. */
const store = (id) => join(dir, `session-${id}.json`);
const sessions = new Map();
let made = 0;

const MODES = [
  { id: "default", name: "Ask before edits" },
  { id: "acceptEdits", name: "Accept edits" },
  { id: "plan", name: "Plan" },
];
const choice = (value) => ({ value, name: value.toUpperCase() });
const fresh = (cwd) => ({
  cwd,
  mode: "default",
  options: {
    model: process.env.DAEDALUS_AGENT_MODEL && process.env.DAEDALUS_AGENT_MODEL !== "null" ? process.env.DAEDALUS_AGENT_MODEL : "m1",
    effort: "medium",
    search: true,
  },
  history: [],
});
const modesOf = (s) => ({ currentModeId: s.mode, availableModes: MODES });
const optionsOf = (s) => [
  { id: "model", name: "Model", category: "model", type: "select", currentValue: s.options.model, options: [...new Set(["m1", "m2", s.options.model])].map(choice) },
  { id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: s.options.effort, options: ["low", "medium", "high"].map(choice) },
  { id: "search", name: "Web search", type: "boolean", currentValue: s.options.search },
];
const stateOf = (s) => ({ modes: modesOf(s), configOptions: optionsOf(s) });

function open(id, s) {
  sessions.set(id, Object.assign(s, { id }));
  return s;
}
function save(s) {
  const { turn, servers, ...kept } = s;
  writeFileSync(store(s.id), JSON.stringify(kept));
}
function find(id) {
  if (sessions.has(id)) return sessions.get(id);
  if (!existsSync(store(id))) throw Object.assign(new Error(`Session not found: ${id}`), { code: -32002, data: { sessionId: id } });
  return open(id, JSON.parse(readFileSync(store(id), "utf8")));
}
const update = (s, body) => {
  out({ method: "session/update", params: { sessionId: s.id, update: body } });
  s.history.push(body);
};

const air = { version: 1, capabilities: ["customInstructions"] };
const ANSWERS = {
  initialize: () => ({
    protocolVersion: 1,
    agentInfo: { name: "parity-agent", version: "1.0.0" },
    agentCapabilities: {
      loadSession: true,
      promptCapabilities: { image: true, audio: true, embeddedContext: true },
      mcpCapabilities: { http: true, sse: true },
      sessionCapabilities: { list: {}, fork: {}, close: {}, delete: {}, resume: {}, archive: {}, systemPrompt: { mode: { override: {} } } },
      _meta: {
        "daedalus/pause": true,
        "daedalus/compact": true,
        "daedalus/retry-now": true,
        "daedalus/kill-shell": true,
        "daedalus/background-command": true,
        "daedalus/goal-in-prompt": true,
        jetbrains: { air },
      },
    },
    _meta: { jetbrains: { air: { ...air, goal: { controlMethod: "_session/goal", actions: ["set", "pause", "resume", "clear"] } } } },
  }),
  "session/new": ({ cwd, _meta, mcpServers }) => {
    const s = open(`s${spawn}-${++made}`, { ...fresh(cwd), meta: _meta, servers: mcpServers });
    save(s);
    return { sessionId: s.id, ...stateOf(s) };
  },
  "session/load": ({ sessionId, mcpServers }) => {
    const s = Object.assign(find(sessionId), { servers: mcpServers });
    for (const body of s.history) out({ method: "session/update", params: { sessionId, update: body } });
    return stateOf(s);
  },
  "session/resume": ({ sessionId, mcpServers }) => stateOf(Object.assign(find(sessionId), { servers: mcpServers })),
  "session/fork": ({ sessionId, cwd, _meta }) => {
    const s = find(sessionId);
    const at = _meta?.jetbrains?.air?.fork?.messageId;
    const last = s.history.findLastIndex((u) => u.messageId === at);
    const child = open(`s${spawn}-${++made}`, { ...fresh(cwd), mode: s.mode, options: { ...s.options }, history: at ? s.history.slice(0, last + 1) : [...s.history] });
    save(child);
    return { sessionId: child.id, ...stateOf(child) };
  },
  "session/list": () => ({ sessions: [...sessions.values()].map((s) => ({ sessionId: s.id, cwd: s.cwd, title: `Session ${s.id}`, updatedAt: "2026-01-02T03:04:05Z" })) }),
  "session/close": ({ sessionId }) => (sessions.delete(sessionId), {}),
  "session/delete": () => ({}),
  "session/archive": () => ({}),
  "session/unarchive": () => ({}),
  "session/set_mode": ({ sessionId, modeId }) => {
    find(sessionId).mode = modeId;
    return {};
  },
  "session/set_config_option": ({ sessionId, configId, value }) => {
    const s = find(sessionId);
    s.options[configId] = value;
    return { configOptions: optionsOf(s) };
  },
  "session/prompt": async ({ sessionId, prompt }) => {
    const s = find(sessionId);
    const text = prompt.map((b) => b.text ?? "").join("");
    s.history.push({ sessionUpdate: "user_message_chunk", messageId: `u${spawn}-${++made}`, content: { type: "text", text } });
    const turn = new Turn(s, prompt);
    s.turn = turn;
    const end = await Promise.resolve((play.prompt ?? (() => turn.say(`You said: ${text}`)))(turn, text)).catch((err) => {
      if (err !== STOPPED) throw err;
    });
    save(s);
    return { stopReason: turn.stopped ? "cancelled" : "end_turn", ...end };
  },
};

/** What unwinds a turn that was stopped while it waited. */
const STOPPED = Symbol("stopped");

/** What a scenario plays a turn with. */
class Turn {
  constructor(session, blocks) {
    this.session = session;
    this.blocks = blocks;
    this.spawn = spawn;
    this.stopped = false;
    this.over = new Promise((r) => (this.stop = () => ((this.stopped = true), r())));
  }
  update(body) {
    update(this.session, body);
  }
  /** The same on the session of a child. */
  updateOf(sessionId, body) {
    out({ method: "session/update", params: { sessionId, update: body } });
  }
  /** One message, in pieces of a word each. */
  say(text, kind = "agent_message_chunk") {
    const messageId = `m${spawn}-${++made}`;
    for (const piece of text.split(/(?<= )/)) this.update({ sessionUpdate: kind, messageId, content: { type: "text", text: piece } });
  }
  think(text) {
    this.say(text, "agent_thought_chunk");
  }
  /** A call from beginning to end. `during` runs between the two. */
  async tool(toolCallId, { output, status = "completed", during, ...call }) {
    this.update({ sessionUpdate: "tool_call", toolCallId, status: "in_progress", ...call });
    await during?.();
    this.update({ sessionUpdate: "tool_call_update", toolCallId, status, ...(output === undefined ? {} : { content: [{ type: "content", content: { type: "text", text: output } }], rawOutput: output }) });
  }
  /** What the person answered: the id of the option, or null when it was called off. */
  async permission(toolCallId, call = {}) {
    const answer = await ask("session/request_permission", {
      sessionId: this.session.id,
      toolCall: { toolCallId, title: "Run it", kind: "execute", status: "pending", rawInput: { command: "make" }, ...call },
      options: [
        { optionId: "yes", name: "Allow", kind: "allow_once" },
        { optionId: "always", name: "Always allow", kind: "allow_always" },
        { optionId: "no", name: "Deny", kind: "reject_once" },
      ],
    });
    return answer.outcome.outcome === "selected" ? answer.outcome.optionId : null;
  }
  elicit(params) {
    return ask("elicitation/create", { sessionId: this.session.id, ...params });
  }
  request(method, params) {
    return ask(method, { sessionId: this.session.id, ...params });
  }
  tell(method, params) {
    out({ method, params });
  }
  /** Something of the harness's own, away from the updates around it: `server/` may take two kinds that come together
      in either order. */
  async notify(method, params) {
    await this.sleep(30);
    this.tell(method, { sessionId: this.session.id, ...params });
    await this.sleep(30);
  }
  /** Wait for the scenario to say `let(name)`. */
  async hold(name) {
    while (!existsSync(join(dir, gateFile(name)))) await this.sleep(10);
  }
  /** The same, given up when the turn is stopped. */
  async gate(name) {
    await Promise.race([this.hold(name), this.over]);
    if (this.stopped) throw STOPPED;
  }
  sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }
  /** One of the MCP servers the session was given, to use as a runtime would. All it answers is written down. */
  async mcp(name) {
    const { greeting, ask, close } = await connect(this.session.servers.find((s) => s.name === name));
    const kept = async (method, params) => {
      const answer = await ask(method, params);
      note({ mcp: name, used: method, params, ...answer });
      return answer.result;
    };
    note({ mcp: name, used: "initialize", ...greeting });
    return { ask: kept, call: (tool, args = {}) => kept("tools/call", { name: tool, arguments: args }), close };
  }
  /** Go, as a runtime that breaks does. */
  crash(words, code = 1) {
    writeSync(2, `${words}\n`);
    process.exit(code);
  }
}

async function answer({ id, method, params }) {
  const usual = ANSWERS[method] ?? (() => Promise.reject(Object.assign(new Error(`Method not found: ${method}`), { code: -32601 })));
  try {
    out({ id, result: await (play.on?.[method] ? play.on[method](params, usual, { id, sessions, update, spawn, out, ask }) : usual(params)) });
  } catch (err) {
    out({ id, error: { code: err.code ?? -32603, message: err.message, ...(err.data === undefined ? {} : { data: err.data }) } });
  }
}

/* Started once more by a person who signs in, in a terminal. */
if (process.argv.includes("--login")) {
  process.stdout.write("Code? ");
  process.stdin.once("data", (code) => (console.log(`Signed in with ${String(code).trim()}.`), process.exit(0)));
} else createInterface({ input: process.stdin })
  .on("line", (line) => {
    const { id, method, params, result, error } = JSON.parse(line);
    if (!method) {
      const of = waiting.get(id);
      waiting.delete(id);
      note({ answered: of?.method ?? id, ...(error ? { error } : { result }) });
      return error ? of?.reject(new Error(error.message)) : of?.resolve(result);
    }
    note(id === undefined ? { told: method, params } : { asked: method, params });
    if (method === "session/cancel") sessions.get(params.sessionId)?.turn?.stop();
    if (id !== undefined) void answer({ id, method, params });
  })
  .on("close", () => process.exit(0));
