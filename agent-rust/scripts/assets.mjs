/**
 * Writes `assets/` from the TypeScript agent's source: the system prompt with
 * its conditional passages cut out, every built-in tool's description and JSON
 * schema as the model is sent it, and the built-in provider.
 *
 *   node agent-rust/scripts/assets.mjs            # rewrite
 *   node agent-rust/scripts/assets.mjs --check    # fail when they differ
 *
 * The words are `agent/`'s. Change them there, then run this.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const agent = join(root, "agent");
const assets = join(root, "agent-rust", "assets");
const check = process.argv.includes("--check");
const files = new Map();

/* The core instructions are one template literal. Walk it, keeping the text and
   setting each `${...}` aside as the source of an expression. */
const source = readFileSync(join(agent, "src", "turn.ts"), "utf8");
const open = source.indexOf("`You are Daedalus Agent, a coding agent");
if (open < 0) throw new Error("the core instructions moved in agent/src/turn.ts");

function template(src, at) {
  const text = [];
  const expressions = [];
  let chunk = "";
  let i = at + 1;
  for (;;) {
    if (src[i] === "\\") {
      chunk += src.slice(i, i + 2);
      i += 2;
    } else if (src[i] === "`") break;
    else if (src[i] === "$" && src[i + 1] === "{") {
      const end = expressionEnd(src, i + 2);
      text.push(chunk);
      chunk = "";
      expressions.push(src.slice(i + 2, end));
      i = end + 1;
    } else chunk += src[i++];
  }
  text.push(chunk);
  return { text: text.map((t) => new Function(`return \`${t}\``)()), expressions };
}

/* The index of the `}` closing an expression that may itself hold strings,
   templates and braces. */
function expressionEnd(src, from) {
  let depth = 0;
  for (let i = from; ; i++) {
    const c = src[i];
    if (c === '"' || c === "'") {
      for (i++; src[i] !== c; i++) if (src[i] === "\\") i++;
    } else if (c === "`") {
      for (i++; src[i] !== "`"; i++) {
        if (src[i] === "\\") i++;
        else if (src[i] === "$" && src[i + 1] === "{") i = expressionEnd(src, i + 2);
      }
    } else if (c === "{") depth++;
    else if (c === "}" && depth-- === 0) return i;
  }
}

const planningAt = source.indexOf("export function planningSection");
const planningBody = source.slice(source.indexOf("{", planningAt) + 1, source.indexOf("\n}\n", planningAt));
const planning = (onBoard) =>
  new Function("onBoard", "HARNESS_PLAN_TOOL", planningBody)(onBoard, "mcp__plan__plan_set");

const evaluate = (expression, toolNames, delegate) =>
  new Function(
    "toolNames", "has", "delegate", "planningSection", "HARNESS_PLAN_TOOL", "HARNESS_AGENT_TOOL", "SEARCH_TOOL",
    `return (${expression})`,
  )(toolNames, (n) => toolNames.includes(n), delegate, planning, "mcp__plan__plan_set", "mcp__agents__agent", "search_tools");

/* Each passage, and the situations that pick between its wordings. */
const PASSAGES = [
  ["planning", { board: [["mcp__plan__plan_set"]], todos: [["write_todos"]] }],
  ["batching", { repl: [["repl"]], direct: [["bash"]] }],
  ["checks", { bash: [["bash"]], none: [["glob"]] }],
  ["calling", { repl: [["repl"]], direct: [["bash"]] }],
  ["shell", { background: [["bash", "bash_output"]], plain: [["bash"]], none: [["glob"]] }],
  ["delegation", { harness: [["bash"], "mcp__agents__agent"], task: [["bash"], "task"], none: [["bash"], null] }],
  ["editing", { edit: [["edit_file"]], none: [["glob"]] }],
];
const core = template(source, open);
if (core.expressions.length !== PASSAGES.length)
  throw new Error(`the core instructions hold ${core.expressions.length} conditional passages, not ${PASSAGES.length}`);
files.set(
  "core.md",
  core.text.map((t, i) => t + (i < PASSAGES.length ? `{{${PASSAGES[i][0]}}}` : "")).join(""),
);
PASSAGES.forEach(([name, variants], i) => {
  for (const [variant, [toolNames, delegate = null]] of Object.entries(variants))
    files.set(`core/${name}.${variant}.md`, evaluate(core.expressions[i], toolNames, delegate));
});

/* The tools, asked of the code that builds them. */
const dir = mkdtempSync(join(tmpdir(), "daedalus-assets-"));
const probe = join(dir, "probe.mts");
writeFileSync(
  probe,
  `
import { asSchema } from ${JSON.stringify(join(agent, "node_modules", "ai", "dist", "index.js"))};
import { buildTools } from ${JSON.stringify(join(agent, "src", "tools", "index.ts"))};
import { deferMcpTools } from ${JSON.stringify(join(agent, "src", "tools", "tool-search.ts"))};
import { Session } from ${JSON.stringify(join(agent, "src", "session.ts"))};
import { readEnv } from ${JSON.stringify(join(agent, "src", "env.ts"))};
import { newGoal } from ${JSON.stringify(join(agent, "src", "goal.ts"))};
import { makeReplTool } from ${JSON.stringify(join(agent, "src", "tools", "repl.ts"))};
import { BUILTIN_CONFIG } from ${JSON.stringify(join(agent, "src", "cli-config.ts"))};
const describe = async (tools) => {
  const out = [];
  for (const [name, t] of Object.entries(tools)) out.push({ name, description: t.description, schema: await asSchema(t.inputSchema).jsonSchema });
  return out;
};
const env = readEnv({ DAEDALUS_AGENT_MODEL: "m", DAEDALUS_AGENT_HOME: ${JSON.stringify(dir)} });
const session = new Session("s", ${JSON.stringify(dir)}, env);
session.goal = newGoal("g");
const rt = (e) => ({ ctx: {}, session, emit: {}, clientCaps: { elicitation: { form: {} } }, env: e });
const { tools } = buildTools(rt(env));
delete tools.repl;
const foreground = buildTools(rt({ ...env, backgroundShell: false })).tools.bash;
const search = { mcp__x__y: { description: "", inputSchema: foreground.inputSchema } };
deferMcpTools(search, []);
const stub = { "{{names}}": {}, };
console.log(JSON.stringify({ providers: BUILTIN_CONFIG, tools: [
  ...(await describe(tools)),
  ...(await describe({ bash_foreground: foreground })),
  ...(await describe({ repl: makeReplTool(rt(env), stub, () => ({})) })),
  ...(await describe({ search_tools: search.search_tools })),
] }));
`,
);
const built = JSON.parse(execFileSync(join(agent, "node_modules", ".bin", "tsx"), [probe], { cwd: agent, encoding: "utf8" }));
rmSync(dir, { recursive: true });
for (const t of built.tools) {
  if (t.name === "search_tools") t.description = t.description.slice(0, t.description.indexOf("MCP tools, by server:\n") + "MCP tools, by server:\n".length);
}
files.set("tools.json", `${JSON.stringify(built.tools, null, 1)}\n`);
files.set("providers.json", `${JSON.stringify(built.providers, null, 1)}\n`);

let stale = 0;
for (const [name, text] of files) {
  const path = join(assets, name);
  if (check) {
    if (!existsSync(path) || readFileSync(path, "utf8") !== text) {
      console.error(`stale: assets/${name}`);
      stale++;
    }
    continue;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}
if (stale) {
  console.error("run: node agent-rust/scripts/assets.mjs");
  process.exit(1);
}
console.log(`${check ? "checked" : "wrote"} ${files.size} files`);
