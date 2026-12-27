/**
 * Parity between the two servers.
 *
 *   node tests/parity/run.mjs [area|scenario...] [options]
 *
 * Every scenario is one conversation, held once with `server/` (from source, through its tsx) and once with this crate's
 * debug binary (`DAEDALUS_SERVER_BIN` for another), each on an empty database and with no way out of this machine. What
 * was answered, what the sockets said, what the agent was sent, what is stored and what is on disk are then compared.
 * Ids, times and places are named by order of appearance; everything else has to match.
 *
 *   --server=<folder>  the `server/` to hold to, when it is not the one of this checkout: a commit's, say. Either way it
 *                      is taken as it is when the run begins, so nobody who works on it meanwhile is in the way.
 *   --self             `server/` on both sides. What differs then is this runner's fault, or a scenario's, and no server's.
 *   --self=<folder>    the `server/` in that folder on the other side, which compares two commits
 *   --jobs=3           how many to hold beside each other. More than 4 can take all the connections PostgreSQL has.
 *   --times=1          how often to hold each one, to find what does not always come out the same
 *   --show             keep both records, in /tmp/parity-<scenario>.json
 *   --keep             keep both folders, in /tmp/daedalus-parity_*
 *   --routes           afterwards, which of `server/`'s routes no scenario called
 */
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { differ, namer, plain, told } from "../../../agent-rust/tests/parity/compare.mjs";
import { Talk } from "./client.mjs";
import { known } from "./known.mjs";
import { uncalled } from "./routes.mjs";
import { SCENARIOS } from "./scenarios/index.mjs";
import { alone, clear, launch, node, SIDES } from "./servers.mjs";

const args = process.argv.slice(2);
const wanted = args.filter((a) => !a.startsWith("--"));
const option = (name) => args.find((a) => a === `--${name}` || a.startsWith(`--${name}=`))?.slice(name.length + 3);
const folder = (name) => (option(name) ? resolve(option(name)) : undefined);
const self = option("self") !== undefined;
const jobs = Number(option("jobs") ?? 3);
const LIMIT = 90_000;

/** A table has no order, so its rows are put in one that both sides agree on. */
function ordered(rows, rename) {
  const place = (row) => (row.seq === undefined ? "" : String(row.seq).padStart(9, "0"));
  return rows.map((row) => [`${rename(row.sessionId ?? row.runId ?? "")} ${place(row)} ${JSON.stringify(plain(row, rename))}`, row]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, row]) => row);
}

/** Speeds, which a clock decides and whose names do not say so. */
function unclocked(value, key) {
  if (Array.isArray(value)) return value.map((v) => unclocked(v));
  if (!value || typeof value !== "object") return value;
  const out = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, unclocked(v, k)]));
  return key === "tps" ? { ...out, min: typeof out.min, max: typeof out.max } : out;
}

async function record(side, letter, lane, scenario) {
  const place = `parity_${letter}${lane}`;
  const root = join(tmpdir(), `daedalus-${place}`);
  let server;
  let talk;
  let timer;
  try {
    server = await launch(side, root, place, scenario);
    talk = new Talk(server, scenario);
    if (scenario.agent) await talk.seat(scenario.row ?? "daedalus");
    await Promise.race([scenario.run(talk), new Promise((_, no) => (timer = setTimeout(() => no(new Error("it took too long")), LIMIT)))]);
    await talk.rest();
    const { stored, ...seen } = unclocked(await talk.seen());
    const places = [...talk.names, ...(server.tree ? [[server.tree, "<repo>"]] : []), [join(root, place), "<data>"], [root, "<root>"], [`:${server.port}`, ":<port>"], ...talk.webs.map((web, i) => [`:${web.port}`, `:<web${i + 1}>`])];
    const rename = namer(places.flatMap(([text, name]) => [[text, name], [encodeURIComponent(text), name]]));
    const kept = known(plain(seen, rename));
    kept.stored = plain(Object.fromEntries(Object.entries(stored).map(([table, rows]) => [table, Array.isArray(rows) ? ordered(rows, rename.peek) : rows])), rename);
    return { seen: kept, called: [...talk.calls.map((c) => c.call), ...talk.sockets.map((s) => `SOCKET ${s.path}`)] };
  } catch (err) {
    const held = talk && { calls: talk.calls, sockets: talk.sockets.map(({ path, closed, frames }) => ({ path, closed, frames })), agent: talk.spawns() };
    return { broke: `${err.stack}\n--- the server's log ---\n${server?.log.slice(-3000) ?? ""}`, held, called: [] };
  } finally {
    clearTimeout(timer);
    talk?.close();
    await server?.close();
    if (!args.includes("--keep")) clear(root);
  }
}

const picked = SCENARIOS.filter((s) => !wanted.length || wanted.includes(s.name) || wanted.includes(s.area)).flatMap((s) => Array(Number(option("times") ?? 1)).fill(s));
const unknown = wanted.filter((w) => !SCENARIOS.some((s) => s.name === w || s.area === w));
if (unknown.length) {
  console.error(`no scenario or area called ${unknown.join(", ")}`);
  process.exit(2);
}

const other = alone();
if (other) {
  console.error(`another run is going on (pid ${other}), and both would use the same folders and databases`);
  process.exit(2);
}
SIDES.node = node(folder("server"));
if (folder("self")) SIDES.copy = node(folder("self"));
const sides = ["node", folder("self") ? "copy" : self ? "node" : "rust"];
const names = self ? ["one", "other"] : sides;

/* Each lane has two databases of its own, so scenarios can run beside each other. */
const results = picked.map(() => Promise.withResolvers());
let next = 0;
const lane = async (n) => {
  while (next < picked.length) {
    const i = next++;
    results[i].resolve(await Promise.all(sides.map((side, s) => record(side, "ab"[s], n, picked[i]))));
  }
};
const lanes = Promise.all(Array.from({ length: Math.min(jobs, picked.length) }, (_, n) => lane(n + 1)));

let failed = 0;
const called = [];
for (const [i, scenario] of picked.entries()) {
  const both = await results[i].promise;
  called.push(...both[0].called);
  if (args.includes("--show")) writeFileSync(`/tmp/parity-${scenario.name}.json`, JSON.stringify(Object.fromEntries(both.map((r, s) => [names[s], r.seen ?? r.held ?? r.broke])), null, 1));
  const parts = both.some((r) => r.broke) ? [] : differ(both[0].seen, both[1].seen);
  const broke = both.flatMap((r, s) => (r.broke ? [`      ${names[s]}: ${r.broke.trimEnd().replaceAll("\n", "\n      ")}`] : []));
  if (!parts.length && !broke.length) {
    console.log(`ok    ${scenario.area}/${scenario.name}`);
    continue;
  }
  failed += 1;
  console.log([`FAIL  ${scenario.area}/${scenario.name}`, ...told(parts, names), ...broke].join("\n"));
}
await lanes;
if (args.includes("--routes")) console.log(uncalled(called).join("\n"));
console.log(failed ? `${failed} of ${picked.length} failed` : `all ${picked.length} the same`);
process.exit(failed ? 1 : 0);
