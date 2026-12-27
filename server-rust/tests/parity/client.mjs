/**
 * One scenario's conversation with one server, and all that is kept of it: what was answered, what the sockets said, what
 * the agent was sent, what is stored and what is on disk.
 *
 * What a scenario calls has to work: an answer it does not expect is an error, so that two servers failing alike are never
 * taken for two that agree.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, utimesSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";
import { gateFile } from "./gate.mjs";
import { GIT, TOKEN } from "./servers.mjs";
import { byPlace, startWeb } from "./web.mjs";

const AGENT = join(dirname(fileURLToPath(import.meta.url)), "agent.mjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const WAIT = 20_000;
const OLD = new Date("2026-01-02T03:04:05Z");

/** The headers a client acts on. */
const HEADERS = /^(content-(type|encoding|disposition|range)|cache-control|etag|last-modified|location|accept-ranges|www-authenticate|access-control-.*|x-.*)$/;

const digest = (bytes) => ({ bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex").slice(0, 16) });
const asText = (bytes) => {
  const text = bytes.toString("utf8");
  return text.length > 100_000 || text.includes("\0") || text.includes("\ufffd") ? digest(bytes) : text;
};

/** What is in an archive. How well it was packed is each server's own. */
function unzipped(zip) {
  const out = {};
  const u16 = (at) => zip.readUInt16LE(at);
  const u32 = (at) => zip.readUInt32LE(at);
  for (let at = u32(zip.lastIndexOf("PK\x05\x06") + 16); u32(at) === 0x02014b50; at += 46 + u16(at + 28) + u16(at + 30) + u16(at + 32)) {
    const local = u32(at + 42);
    const from = local + 30 + u16(local + 26) + u16(local + 28);
    const bytes = zip.subarray(from, from + u32(at + 20));
    out[zip.toString("utf8", at + 46, at + 46 + u16(at + 28))] = asText(u16(at + 10) ? inflateRawSync(bytes) : bytes);
  }
  return out;
}

function parsed(type, bytes) {
  const text = bytes.toString("utf8");
  if (/ndjson/.test(type)) return text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  if (/json/.test(type)) return text ? JSON.parse(text) : null;
  if (/event-stream/.test(type)) return text.split("\n\n").filter(Boolean).map((event) => event.split("\n").map((l) => (/^data: \{/.test(l) ? { data: JSON.parse(l.slice(6)) } : l)));
  if (/^text\/|javascript|xml/.test(type)) return text;
  if (text.startsWith("PK\x03\x04")) return { zip: unzipped(bytes) };
  return bytes.length ? digest(bytes) : null;
}

/* What is said whole each time, and whenever a database, git or a subscription is done with it. No server promises when,
   or how many come before the last, so only the last is kept. A scenario waits for one in between where that matters. */
const WHOLE = ["queue", "quota"];

/** A thread's socket: the conversation in its order, and beside it the last of what is said whole. */
function thread(frames) {
  const out = { frames: frames.filter((f) => ![...WHOLE, "turn_changes"].includes(f?.ev)) };
  for (const f of frames) if (WHOLE.includes(f?.ev)) out[f.ev] = f;
  return out;
}

/** The events socket: once a tick, what has changed since. How much of it one frame holds is the clock's. */
function news(frames) {
  const out = { hello: [], threads: {}, hints: [], other: [] };
  for (const f of frames) {
    if (f.ev === "hello") out.hello.push(f.statuses);
    else if (f.ev === "thread_status" || f.ev === "thread_gone") out.threads[f.id] = f;
    else if (f.ev === "invalidate") out.hints.push(...f.hints.map((h) => JSON.stringify(h)));
    else out.other.push(f);
  }
  return { ...out, hints: [...new Set(out.hints)].sort() };
}

/** A terminal's socket: what was written, however it was cut up, and the rest in its order. */
function screen(frames) {
  return { frames: frames.filter((f) => f.t !== "data").map(({ scrollback, ...f }) => f), written: written(frames) };
}
const written = (frames) => frames.map((f) => (f.t === "ready" ? f.scrollback : f.t === "data" ? f.data : "")).join("");
const FOLDS = { "/ws": thread, "/events": news, "/terminal": screen };

/** The places a watcher told of. In which batch each came, and as what, is the clock's, and so are git's scratch files. */
const touched = (batches) => [...new Set(batches.flatMap((b) => (b.overflow ? ["(too many)"] : b.events.map((e) => e.path))))].filter((path) => !/^\.git\/(?!refs)|\.lock$/.test(path)).sort();

/** Lists that come in no order a person would know: as the table has them, or by an id. The app sorts them itself. */
const SHUFFLED = /^(\w+ \/api\/(agents(\/status)?|profiles|mcp-servers|skills|commands|quota|boards|tasks(\/reorder|\/bulk)?)(\?.*)?|GET \/api\/tasks\/[^/]+)$/;
function settled(value) {
  if (Array.isArray(value)) return value.map((row) => [JSON.stringify(row).replace(/[0-9a-f-]{36}|\d{13}/g, ""), row]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, row]) => row);
  return value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, Array.isArray(v) ? settled(v) : v])) : value;
}

/** What was answered, without the order of what has none. */
function orderly(call, body) {
  if (/\/watch\b/.test(call) && Array.isArray(body)) return touched(body);
  return SHUFFLED.test(call) ? settled(body) : body;
}

/** The turns a socket saw the end of, since its thread was last cut back. */
function ends({ frames }) {
  const from = frames.findLastIndex((f) => f.ev === "restart" && !f.kept) + 1;
  return frames.slice(from).filter((f) => f.ev === "turn_ended").map((f) => f.turnId);
}

/** Whether a turn that is over still has its words as they came, which a server puts together a moment later. */
function loose(events) {
  const runs = {};
  let found = false;
  for (const { sessionId, kind, payload } of [...events].sort((a, b) => a.seq - b.seq)) {
    const { sessionUpdate, messageId, content } = payload.update ?? {};
    const run = (runs[sessionId] ??= { of: null, open: false });
    if (kind === "turn_ended") found ||= run.open;
    const of = /_message_chunk$|_thought_chunk$/.test(sessionUpdate) && content?.type === "text" ? `${sessionUpdate} ${messageId}` : null;
    run.open = kind !== "turn_ended" && (run.open || (of !== null && of === run.of));
    run.of = of;
  }
  return found;
}

export class Talk {
  calls = [];
  sockets = [];
  webs = [];
  names = [];
  minted = 0;

  constructor(server, scenario) {
    this.server = server;
    this.scenario = scenario;
    this.root = server.root;
    this.heard = Date.now();
  }

  /** The same id on both sides, as a client would mint one. */
  uuid() {
    return `00000000-0000-4000-8000-${String(++this.minted).padStart(12, "0")}`;
  }

  /** A text that is made anew each time, under a name both sides have for it. */
  called(text, name) {
    this.names.push([text, `<${name}>`]);
  }

  // ---- asking ----

  async call(method, path, body, { token = TOKEN, headers = {} } = {}) {
    const said = { call: `${method} ${path}` };
    this.calls.push(said);
    const raw = body === undefined || typeof body === "string" || body instanceof Uint8Array;
    const res = await fetch(this.server.url + path, {
      method,
      redirect: "manual",
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(raw ? {} : { "content-type": "application/json" }), ...headers },
      body: raw ? body : JSON.stringify(body),
    });
    const bytes = Buffer.from(await res.arrayBuffer());
    said.status = res.status;
    said.headers = Object.fromEntries([...res.headers].filter(([name]) => HEADERS.test(name)));
    said.body = parsed(res.headers.get("content-type") ?? "", bytes);
    return said;
  }

  async fine(method, path, body, more) {
    const said = await this.call(method, path, body, more);
    if (said.status >= 300) throw new Error(`${said.call} answered ${said.status}: ${JSON.stringify(said.body)}`);
    return said.body;
  }
  get = (path, more) => this.fine("GET", path, undefined, more);
  post = (path, body = {}, more) => this.fine("POST", path, body, more);
  put = (path, body = {}, more) => this.fine("PUT", path, body, more);
  patch = (path, body = {}, more) => this.fine("PATCH", path, body, more);
  del = (path, body, more) => this.fine("DELETE", path, body, more);

  /** A call that has to be turned down, and how. */
  async refused(status, method, path, body, more) {
    const said = await this.call(method, path, body, more);
    if (said.status !== status) throw new Error(`${said.call} answered ${said.status} and not ${status}: ${JSON.stringify(said.body)}`);
    return said.body;
  }

  /** What an upgrade is answered with, which a WebSocket does not say. */
  async upgrade(path) {
    const status = await new Promise((resolve, reject) => {
      const req = request(this.server.url + path, { headers: { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "cGFyaXR5LXBhcml0eS0xMg==" } });
      req.on("response", (res) => (res.resume(), resolve(res.statusCode)));
      req.on("upgrade", (res, socket) => (socket.destroy(), resolve(res.statusCode)));
      req.on("error", reject);
      req.end();
    });
    this.calls.push({ call: `UPGRADE ${path}`, status });
    return status;
  }

  async socket(path, params = {}) {
    const socket = new Socket(this, path, { token: TOKEN, ...params });
    this.sockets.push(socket);
    await socket.opened;
    return socket;
  }

  events = () => this.socket("/events");

  /** A thread's socket, as the client opens it. At rest: what it is handed is read from the journal as it is then. */
  async open(id, params = {}) {
    await this.rest();
    const socket = await this.socket("/ws", { sessionId: id, cursor: 0, batch: 1, ...params });
    await socket.until("the thread to be caught up", (e) => e.ev === "caught_up");
    return socket;
  }

  /** A GET that goes on, a line of JSON or an event at a time. */
  async follow(path) {
    const stop = new AbortController();
    const res = await fetch(this.server.url + path, { headers: { authorization: `Bearer ${TOKEN}` }, signal: stop.signal });
    const said = { call: `GET ${path}`, status: res.status, body: [] };
    this.calls.push(said);
    const read = (async () => {
      let held = "";
      for await (const chunk of res.body) {
        held += Buffer.from(chunk).toString("utf8");
        const lines = held.split("\n");
        held = lines.pop();
        this.heard = Date.now();
        // A heartbeat is an empty line, and when one comes is the clock's.
        said.body.push(...lines.filter(Boolean).map((line) => line.replace(/^data: /, "")).map((line) => (line.startsWith("{") ? JSON.parse(line) : line)));
      }
    })().catch(() => {});
    return {
      lines: said.body,
      until: (what, check) => this.until(what, () => said.body.some(check), () => JSON.stringify(said.body.slice(-5))),
      ended: () => read,
      close: async () => (stop.abort(), await read),
    };
  }

  // ---- waiting ----

  async until(what, check, seen = () => "") {
    for (const end = Date.now() + WAIT; !(await check()); await sleep(5)) {
      if (this.server.child.ended !== undefined) throw new Error(`the server ended while waiting for ${what}`);
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n${seen()}`);
    }
  }

  /** Until the server has come to rest: nothing said for a while, what each turn changed told, and the journal in order.
      What follows the last thing a scenario waits for is compared too. */
  async rest(ms = 250) {
    for (const end = Date.now() + 5_000; Date.now() - this.heard < ms && Date.now() < end; ) await sleep(10);
    const over = () => this.sockets.filter((s) => !s.closed).flatMap(ends);
    await this.until("what each turn changed", () => {
      const changes = this.changes();
      return over().every((id) => changes[id]);
    });
    await this.until("the journal to be written and put in order", async () => {
      const { events } = await this.stored();
      const written = new Set(events.filter((e) => e.kind === "turn_ended").map((e) => e.payload.turnId));
      return over().every((id) => written.has(id)) && !loose(events);
    });
  }

  /** What each turn that is over did to the files, as far as any socket was told. */
  changes() {
    return Object.fromEntries(this.sockets.flatMap((s) => s.events).filter((e) => e.ev === "turn_changes" && e.turn.ended).map((e) => [e.turn.turnId, e.turn]));
  }

  stored = () => this.look("/api/backup?secrets=1");

  /** A GET that is no part of the record: to see whether something has happened yet. */
  async look(path) {
    return (await fetch(this.server.url + path, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
  }

  // ---- what a scenario stands on ----

  /** Put the scripted agent in a runtime's place, as a person who points a row at a program of their own does. */
  async seat(row) {
    const ask = (method, path, body) => fetch(this.server.url + path, { method, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: body && JSON.stringify(body) });
    const agent = (await (await ask("GET", "/api/agents")).json()).find((a) => a.id === row);
    const res = await ask("PUT", `/api/agents/${row}`, { name: agent.name, command: "node", args: [AGENT, this.scenario.name, `in=${join(this.root, "agent")}`], env: agent.env, install: agent.install, icon: agent.icon });
    if (!res.ok) throw new Error(`the scripted agent could not be seated: ${await res.text()}`);
  }

  /** A folder under `work` with these files, and with `git` a first commit of them. */
  folder(name, files = {}, { git = false } = {}) {
    const cwd = join(this.root, "work", name);
    mkdirSync(cwd, { recursive: true });
    // Of one age, so that whatever writes a file's time down writes the same one.
    for (const [path, text] of Object.entries(files)) utimesSync(this.write(join(cwd, path), text), OLD, OLD);
    if (git) for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "-m", "First"]]) this.git(cwd, ...args);
    return cwd;
  }
  write(path, text) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    return path;
  }
  git(cwd, ...args) {
    return execFileSync("git", args, { cwd, env: { PATH: process.env.PATH, HOME: this.server.env.HOME, ...GIT } }).toString();
  }

  async project(name = "shop", files, { git, ...more } = {}) {
    return this.post("/api/projects", { name, cwd: this.folder(name, files, { git }), ...more });
  }

  /** Another machine, which answers as told (`web.mjs`). */
  async web(answer) {
    const web = await startWeb(answer);
    this.webs.push(web);
    return web;
  }

  /** A provider of two models, at an address nothing answers. */
  async profile(more = {}) {
    const models = [{ id: "m1", label: "One", contextWindow: 200000, reasoningEfforts: ["low", "high"] }, { id: "m2", label: "Two" }];
    return this.post("/api/profiles", { name: "Gateway", agents: { [this.scenario.row ?? "daedalus"]: {} }, baseUrl: "http://127.0.0.1:9/v1", apiKey: "sk-parity", models, defaultModel: "m1", ...more });
  }

  /** A thread of the scripted agent, with its first message when there is one. */
  async thread(project, text, more = {}) {
    const row = this.scenario.row ?? "daedalus";
    return this.post("/api/sessions", { id: this.uuid(), profileId: `default:${row}`, agentId: row, projectId: project.id, ...(text === undefined ? {} : { prompt: { text } }), ...more });
  }

  /** Let the agent past `turn.gate(name)`. */
  let(name) {
    writeFileSync(join(this.root, "agent", gateFile(name)), "");
  }

  /** Until the agent, all its processes together, has been asked this so many times. */
  async asked(method, count = 1) {
    const seen = () => this.spawns().flatMap((s) => s.heard).filter((h) => h.asked === method).length;
    await this.until(`${method} to be asked`, () => seen() >= count);
  }

  // ---- what is kept ----

  /** What each process of the agent was started with, and all it was told. */
  spawns() {
    const own = this.server.env;
    const dir = join(this.root, "agent");
    // What comes after the last end of a line is still being written.
    const read = (f) => readFileSync(join(dir, f), "utf8").split("\n").slice(0, -1).map((l) => JSON.parse(l));
    return readdirSync(dir).filter((f) => f.startsWith("spawn-")).sort().map(read).filter((lines) => lines.length).map(([{ spawned }, ...heard]) => {
      // What the server added to its own environment, and what it took out.
      const env = Object.fromEntries(Object.entries(spawned.env).filter(([k, v]) => own[k] !== v));
      return { ...spawned, env, without: Object.keys(own).filter((k) => !(k in spawned.env)), heard };
    });
  }

  async seen() {
    for (const { broke } of this.webs) if (broke) throw broke;
    return {
      calls: Object.fromEntries(this.calls.map(({ call, body, ...said }, i) => [`${String(i + 1).padStart(2, "0")} ${call}`, { ...said, body: orderly(call, body) }])),
      sockets: Object.fromEntries(this.sockets.map((s, i) => [`${i + 1} ${s.path}`, { ...FOLDS[s.path.split("?")[0]](s.frames), closed: s.closed }])),
      changes: this.changes(),
      agent: this.spawns(),
      stored: await this.stored(),
      files: { ...this.files("work"), ...this.files("home") },
      outside: this.webs.map((web) => byPlace(web.asked)),
      reached: [...this.server.out.asked].sort(),
    };
  }

  files(under) {
    const out = {};
    const walk = (dir) => {
      for (const name of readdirSync(dir).sort()) {
        const path = join(dir, name);
        const stat = lstatSync(path);
        if (stat.isDirectory() && name === ".git") out[relative(this.root, path)] = { log: this.git(dir, "log", "--all", "--format=%h %D: %s").split("\n"), status: this.git(dir, "status", "--porcelain=v2").split("\n") };
        else if (stat.isDirectory()) walk(path);
        else out[relative(this.root, path)] = stat.isSymbolicLink() ? `(a link to ${readlinkSync(path)})` : asText(readFileSync(path));
      }
    };
    walk(join(this.root, under));
    return out;
  }

  close() {
    for (const socket of this.sockets) socket.ws.close();
    for (const web of this.webs) web.close();
  }
}

export class Socket {
  frames = [];
  events = [];
  closed = null;
  id = 0;

  constructor(talk, path, params) {
    this.talk = talk;
    const { token, ...rest } = params;
    this.path = `${path}?${new URLSearchParams(rest)}`;
    this.ws = new WebSocket(`${talk.server.url.replace("http", "ws")}${path}?${new URLSearchParams(params)}`);
    this.ws.binaryType = "arraybuffer";
    this.ws.onmessage = ({ data }) => {
      talk.heard = Date.now();
      const frame = typeof data === "string" ? (/^[{[]/.test(data) ? JSON.parse(data) : data) : Buffer.from(data).toString("utf8");
      this.frames.push(frame);
      this.events.push(...(frame?.ev === "replay" ? frame.events : [frame]));
    };
    this.opened = new Promise((resolve) => {
      this.ws.onopen = resolve;
      this.ws.onclose = ({ code, reason }) => resolve((this.closed = { code, reason }));
    });
  }

  /** Until one of the events so far, or `count` of them, is what `check` looks for. Answers with the last one. */
  async until(what, check, count = 1) {
    const found = () => this.events.filter(check);
    await this.talk.until(what, () => found().length >= count, () => JSON.stringify(this.events.slice(-6)));
    return found().at(-1);
  }
  /** Until a terminal has written this, so many times. */
  shows = (words, count = 1) => this.talk.until(`the terminal to show ${words}`, () => written(this.frames).split(words).length > count, () => JSON.stringify(written(this.frames).slice(-500)));
  ended = (count = 1) => this.until(`turn ${count} to end`, (e) => e.ev === "turn_ended", count);
  gone = () => this.talk.until("the socket to close", () => this.closed);
  /** Until these messages are what waits, in this order. */
  async queued(...texts) {
    const last = () => this.events.findLast((e) => e.ev === "queue")?.items.map((i) => i.text) ?? [];
    await this.talk.until(`the queue to be [${texts}]`, () => String(last()) === String(texts), () => `it is [${last()}]`);
  }

  tell(command) {
    this.ws.send(typeof command === "string" ? command : JSON.stringify(command));
  }
  /** A command, and what it is answered. */
  async ask(command) {
    const id = ++this.id;
    this.tell({ id, ...command });
    return this.until(`an answer to ${command.cmd}`, (e) => e.ev === "reply" && e.id === id);
  }
  async fine(command) {
    const { error, result } = await this.ask(command);
    if (error) throw new Error(`${command.cmd} was refused: ${error.message}`);
    return result;
  }
  async refused(command) {
    const { error } = await this.ask(command);
    if (!error) throw new Error(`${command.cmd} was not refused`);
    return error;
  }
  prompt = (text, more = {}) => this.fine({ cmd: "prompt", text, ...more });
  close() {
    this.ws.close();
    return this.gone();
  }
}
