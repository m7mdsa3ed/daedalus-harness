/**
 * Parity between the two runtimes.
 *
 *   node tests/parity/run.mjs [name...] [--show]
 *
 * Every scenario is one ACP conversation, held once with `agent/` (from source,
 * through its tsx) and once with this crate's debug binary (`DAEDALUS_BIN` for
 * another), against a provider that records what it is sent. What the provider
 * received, what the client was told and what was written to the store are then
 * compared. Ids, times and paths are named by order of appearance; everything
 * else has to match, except what `known.mjs` says is meant to differ.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client, FULL_CAPS } from "./client.mjs";
import { startProvider } from "./provider.mjs";
import { SCENARIOS } from "./scenarios.mjs";
import { known } from "./known.mjs";

const args = process.argv.slice(2);
const show = args.includes("--show");
const wanted = args.filter((a) => !a.startsWith("--"));

function namer(cwd, home, url) {
  const ids = new Map();
  const name = (kind, id) => {
    if (!ids.has(id)) ids.set(id, `<${kind}${[...ids.keys()].filter((k) => ids.get(k).startsWith(`<${kind}`)).length + 1}>`);
    return ids.get(id);
  };
  return (text) =>
    text
      .replaceAll(cwd, "<cwd>")
      .replaceAll(home, "<home>")
      .replaceAll(url, "<url>")
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (id) => name("id", id))
      .replace(/\bcall-[0-9a-zA-Z]{20,}/g, "<call>")
      .replace(/\b20\d\d-\d\d-\d\dT[\d:.]+Z/g, "<time>")
      .replace(/\b\d+(\.\d+)?(ms|s)\b/g, "<took>")
      .replace(/<duration_ms>\d+/g, "<duration_ms><n>");
}

/** Figures a clock wrote. Whether one is there is compared, not what it says. */
const CLOCKED = /^(.*(Ms|At|_ms|_at|Seconds|seconds)|at|ms|tps|time|startTime|endTime|updated|created|timestamp|pid)$/;

function plain(value, rename, key = "") {
  if (typeof value === "string") return rename(value);
  if (typeof value === "number") return CLOCKED.test(key) ? "<n>" : value;
  if (Array.isArray(value)) return value.map((v) => plain(v, rename));
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).map(([k, v]) => [rename(k), plain(v, rename, k)]));
  return value;
}

/** Updates as the conversations they are: text in one piece, each tool call its
    own list, so two things that ran beside each other may finish either way. */
function threads(updates) {
  const out = {};
  for (const { sessionId, update } of updates) {
    const kind = update.sessionUpdate;
    const lane = `${sessionId} ${update.toolCallId ?? (/_chunk$/.test(kind) ? "text" : (update.subagentId ?? `${kind}${update.call ? ` ${update.call.who}` : ""}`))}`;
    const list = (out[lane] ??= []);
    const last = list.at(-1);
    const text = (u) => (/_chunk$/.test(u?.sessionUpdate ?? "") && u.content?.type === "text" ? u.content.text : null);
    if (last && text(last) !== null && text(update) !== null && last.sessionUpdate === kind && last.messageId === update.messageId)
      last.content = { ...last.content, text: last.content.text + update.content.text };
    else if (JSON.stringify(last) !== JSON.stringify(update)) list.push(structuredClone(update));
  }
  return out;
}

async function record(runtime, scenario) {
  const provider = await startProvider(scenario.script ?? []);
  // Paths of one length and shape: they are in the prompt, and it is counted.
  const root = join(tmpdir(), `parity-${runtime === "ts" ? "a" : "b"}-${process.pid}`);
  const [cwd, home] = [join(root, "cwd"), join(root, "home")];
  for (const dir of [cwd, home]) mkdirSync(dir, { recursive: true });
  for (const [path, text] of Object.entries(scenario.files ?? {})) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), text);
  }
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    DAEDALUS_AGENT_HOME: home,
    DAEDALUS_AGENT_MODEL: "m1",
    DAEDALUS_AGENT_API_KEY: "k",
    DAEDALUS_AGENT_BASE_URL: provider.url,
    DAEDALUS_AGENT_TITLES: "0",
    DAEDALUS_AGENT_HOLD_ON_ERROR: "0",
    ...scenario.env,
  };
  const clients = [];
  const said = [];
  const open = async (over = runtime, caps = scenario.caps ?? FULL_CAPS) => {
    const c = new Client(over, env);
    clients.push(c);
    /** A request whose answer is part of what is compared. */
    c.say = async (method, params) => {
      const slot = { method };
      said.push(slot);
      try {
        slot.result = await c.request(method, params);
        return slot.result;
      } catch (err) {
        slot.error = { code: err.code, message: err.message, data: err.data };
        return undefined;
      }
    };
    c.prompt = (sessionId, text) =>
      c.say("session/prompt", { sessionId, prompt: typeof text === "string" ? [{ type: "text", text }] : text });
    await c.say("initialize", { protocolVersion: 1, clientCapabilities: caps });
    return c;
  };
  try {
    const c = await open();
    await scenario.run(c, { cwd, home, provider, open, runtime });
  } finally {
    await Promise.all(clients.map((c) => c.close()));
    await provider.close();
  }
  const rename = namer(cwd, home, provider.url);
  const log = [];
  const sessions = join(home, "sessions");
  for (const file of existsSync(sessions) ? readdirSync(sessions).sort() : [])
    if (file.endsWith(".jsonl")) {
      const lines = readFileSync(join(sessions, file), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
      const updates = lines.filter((l) => l.u?.update).map((l) => ({ sessionId: "", ...l.u }));
      const rest = Object.groupBy(lines.filter((l) => !l.u?.update), (l) => `${l.t} ${l.id ?? l.s?.id ?? l.agent ?? ""}`);
      log.push({ updates: threads(updates), rest });
    }
  const requests = {};
  for (const r of provider.requests)
    (requests[r.stream] ??= []).push({
      path: r.path,
      headers: Object.fromEntries(["authorization", "x-api-key", "anthropic-version", "anthropic-beta"].filter((h) => r.headers[h]).map((h) => [h, r.headers[h]])),
      body: r.body,
    });
  const files = Object.fromEntries(readdirSync(cwd).sort().filter((f) => statSync(join(cwd, f)).isFile()).map((f) => [f, readFileSync(join(cwd, f), "utf8")]));
  const seen = {
    said,
    // Calls of one step ask as they get there, in any order.
    asks: clients.flatMap((c) => c.asks).sort((a, b) => (a.toolCall.toolCallId < b.toolCall.toolCallId ? -1 : 1)),
    forms: clients.flatMap((c) => c.forms),
    requests,
    updates: threads(clients.flatMap((c) => c.updates)),
    notes: threads(clients.flatMap((c) => c.notes).map(({ method, params }) => ({ sessionId: method, update: params.update ?? params }))),
    log,
    files,
    left: provider.left(),
  };
  rmSync(root, { recursive: true, force: true });
  return { seen: known(plain(seen, rename), scenario), stderr: clients.map((c) => c.stderr).join("") };
}

/** Every place two values part, as `path: a / b`. */
function differ(a, b, path = "", out = []) {
  if (Object.is(a, b)) return out;
  const both = [a, b];
  if (both.every(Array.isArray) || both.every((v) => v && typeof v === "object" && !Array.isArray(v))) {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) differ(a[key], b[key], path ? `${path}.${key}` : key, out);
    return out;
  }
  out.push([path, a, b]);
  return out;
}

const clip = (v) => {
  const text = v === undefined ? "(absent)" : JSON.stringify(v);
  return text.length > 600 ? `${text.slice(0, 600)}... (${text.length})` : text;
};
/** Two long strings are shown from where they part. */
function pair(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length + b.length < 300) return [clip(a), clip(b)];
  let at = 0;
  while (a[at] === b[at]) at += 1;
  const from = Math.max(0, at - 60);
  return [`...${clip(a.slice(from, at + 240))}`, `...${clip(b.slice(from, at + 240))}`];
}

let failed = 0;
for (const scenario of SCENARIOS) {
  if (wanted.length && !wanted.includes(scenario.name)) continue;
  const [ts, rust] = await Promise.all(
    ["ts", "rust"].map((r) => record(r, scenario).catch((err) => ({ seen: { broke: err.stack }, stderr: "" }))),
  );
  if (show) writeFileSync(`/tmp/parity-${scenario.name}.json`, JSON.stringify({ ts: ts.seen, rust: rust.seen }, null, 1));
  const pick = scenario.compare ?? ((seen) => seen);
  const parts = differ(pick(ts.seen), pick(rust.seen));
  const broke = ts.seen.broke ?? rust.seen.broke;
  const unspent = ts.seen.left && !scenario.allLeft ? [`ts left ${ts.seen.left} of the script`] : [];
  if (!parts.length && !broke && !unspent.length) {
    console.log(`ok    ${scenario.name}`);
    continue;
  }
  failed += 1;
  console.log(`FAIL  ${scenario.name}${unspent.length ? ` (${unspent})` : ""}`);
  for (const [path, a, b] of parts.slice(0, 40)) {
    const [left, right] = pair(a, b);
    console.log(`      ${path}\n        ts   ${left}\n        rust ${right}`);
  }
  if (parts.length > 40) console.log(`      and ${parts.length - 40} more`);
  if (broke) console.log(`      ts: ${ts.seen.broke}\n      rust: ${rust.seen.broke}`);
  if (show) console.log(`      ts stderr: ${ts.stderr}\n      rust stderr: ${rust.stderr}`);
}
console.log(failed ? `${failed} failed` : "all the same");
process.exit(failed ? 1 : 0);
