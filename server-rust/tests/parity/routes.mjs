/**
 * The routes `server/` answers, read off its source, and which of them no scenario has called. What is not on a list here
 * is not held to anything, so a port of an area begins with scenarios for its routes.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const src = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "server", "src");
const FILES = [...readdirSync(join(src, "routes")).filter((f) => f.endsWith(".ts")).map((f) => `routes/${f}`), "workflows/routes.ts", "signals/agent-door.ts"];

/** What the names in a route's path stand for, where one line registers several. */
const LOOPS = {
  "routes/library.ts": { base: ["mcp-servers", "skills", "commands", "personas"] },
  "workflows/routes.ts": { base: ["/wf/:key/:sessionId"], verb: ["pause", "resume"] },
};
/** The paths that are a variable: the side lanes, and each decision question's thresholds. */
const LANES = ["/api/fim", "/api/decision", "/api/transcription", "/api/assistant-model"];
const QUESTIONS = ["persona", "model", "project"].map((q) => `/api/decision/${q}`);

export function routes() {
  const found = [];
  for (const file of FILES) {
    const text = readFileSync(join(src, file), "utf8");
    for (const [, verb, quoted] of text.matchAll(/\bapp\.(get|post|put|patch|delete|all)\(\s*(?:["'`]([^"'`]+)["'`]|path)/g)) {
      if (quoted === undefined) {
        for (const path of verb === "delete" ? LANES : [...LANES, ...QUESTIONS]) if (!found.some((r) => r.verb === verb && r.path === path)) found.push({ file, verb, path });
        continue;
      }
      let paths = [quoted];
      for (const [name, values] of Object.entries(LOOPS[file] ?? {})) paths = paths.flatMap((p) => (p.includes(`\${${name}}`) ? values.map((v) => p.replace(`\${${name}}`, v)) : [p]));
      found.push(...paths.map((path) => ({ file, verb, path })));
    }
  }
  for (const file of FILES)
    for (const [, verbs, paths] of readFileSync(join(src, file), "utf8").matchAll(/\bapp\.on\(\s*\[([^\]]+)\],\s*\[([^\]]+)\]/g))
      for (const [, verb] of verbs.matchAll(/"(\w+)"/g)) for (const [, path] of paths.matchAll(/"([^"]+)"/g)) found.push({ file, verb: verb.toLowerCase(), path });
  const odd = found.find((r) => r.path.includes("${"));
  if (odd) throw new Error(`${odd.file} has a route this cannot read: ${odd.path}. Add its names to LOOPS.`);
  return found;
}

export function uncalled(calls) {
  const left = new Map(routes().map((r) => [`${r.verb.toUpperCase()} ${r.path}`, r]));
  const all = [...left.values()].map((r) => ({ ...r, test: new RegExp(`^${r.path.replace(/:[a-zA-Z]+/g, "[^/]+").replace(/\*/g, ".*")}$`) }));
  for (const call of calls) {
    const [verb, url = ""] = call.split(" ");
    const path = url.split("?")[0];
    // As the server does: the first that was registered takes it.
    const hit = all.find((r) => (r.verb === "all" || r.verb.toUpperCase() === verb) && r.test.test(path));
    if (hit) left.delete(`${hit.verb.toUpperCase()} ${hit.path}`);
  }
  const lines = [`\n${all.length - left.size} of ${all.length} routes called. Not called:`];
  for (const [file, of] of Object.entries(Object.groupBy(left.values(), (r) => r.file))) lines.push(`  ${file} (${of.length})`, ...of.map((r) => `    ${r.verb.toUpperCase().padEnd(6)} ${r.path}`));
  return lines;
}
