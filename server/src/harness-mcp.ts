/*
 * The `harness` MCP server (stdio): an agent managing this harness itself.
 *
 * Instead of registering one MCP tool per operation, this exposes the whole
 * harness REST surface through exactly two tools:
 *
 *   harness_help  find an operation and its fields (answered from the catalog,
 *                  with no round trip)
 *   harness_run   run one by name, with its fields merged into `args`
 *
 * The reason is context: 106 named tools cost ~14.5k tokens in every thread
 * that links the server, before the model does anything. Two cost ~0.4k, and
 * the catalog is read only when the model asks for it — a search, a group, or
 * one operation's fields.
 *
 * The catalog (`harness-tools.ts`) is unchanged and still the single source of
 * truth. Every call is dispatched to `HARNESS_URL` (`/hm/<key>/<sessionId>`),
 * the loopback that names the calling thread, which re-dispatches to the app's
 * own `/api` route.
 *
 *   node dist/harness-mcp.js
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  buildHarnessRequest,
  findHarnessTool,
  HARNESS_HELP_DESCRIPTION,
  HARNESS_RUN_DESCRIPTION,
  HARNESS_TOOLS,
  harnessHelp,
} from "./harness-tools.js";
import { HARNESS_SERVER_NAME } from "./workflows/types.js";

const base = process.env.HARNESS_URL;
if (!base) {
  process.stderr.write("harness MCP server: HARNESS_URL is not set\n");
  process.exit(1);
}

const server = new McpServer(
  { name: HARNESS_SERVER_NAME, version: "1.0.0" },
  {
    instructions:
      "Manage this harness itself. Call harness_help to find an operation — no arguments lists them all, `search` filters by name or description, and `tool` returns one operation's exact fields — then harness_run with the operation name and every field in `args` (path, query and body together). It covers projects, profiles, agents, the library (MCP servers, skills, commands, saved prompts), rules, signals, threads and the task board (but not this thread's own plan and todos — those are the plan server's), on the same routes the app calls. From a repl script both are ordinary async functions, and an answer that is JSON arrives already parsed — so a batch is one script: several harness_run calls under Promise.all, each result read directly.",
  },
);

async function call(path: string, init: RequestInit = {}): Promise<unknown> {
  const res = await fetch(`${base}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(120_000),
  });
  const body = (await res.json().catch(() => ({ error: `${res.status} ${res.statusText}` }))) as Record<string, unknown>;
  if (!res.ok) {
    const error = body.error;
    throw new Error(typeof error === "string" ? error : JSON.stringify(error ?? body));
  }
  return body;
}

/* An answer, in both of MCP's shapes. The text block is the answer as a person
   reads it; `structuredContent` is the same answer as data. That second half is
   what makes this server usable from code mode: a script calling `harness_run`
   gets the route's JSON as a value it can read into, where before every answer
   arrived as a string it had to `JSON.parse`.

   An object only, because the spec reserves `structuredContent` for one — a
   list is a schema violation the SDK rejects outright, and a bare scalar has no
   fields to read. A list answer stays text; a script still receives it parsed
   (`agent/src/tools/repl.ts`, `scriptValue`), so code mode loses nothing. */
const json = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
  ...(value !== null && typeof value === "object" && !Array.isArray(value)
    ? { structuredContent: value as Record<string, unknown> }
    : {}),
});
const failed = (error: unknown) => ({
  content: [{ type: "text" as const, text: `harness error: ${error instanceof Error ? error.message : String(error)}` }],
  isError: true,
});


server.registerTool(
  "harness_help",
  {
    title: "Find a harness operation",
    description: `${HARNESS_HELP_DESCRIPTION} Its answer is JSON, and from a repl script it arrives parsed — so discovery and the operations it enables can be one script.`,
    inputSchema: {
      tool: z.string().optional().describe("An operation's name, for its full field list."),
      search: z.string().optional().describe("Only operations whose name or description contains this."),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async ({ tool, search }) => {
    try {
      return json(harnessHelp({ tool, search }));
    } catch (error) {
      return failed(error);
    }
  },
);

server.registerTool(
  "harness_run",
  {
    title: "Run a harness operation",
    description: `${HARNESS_RUN_DESCRIPTION} The result is the route's JSON: as text directly, and as the parsed value when called from a repl script.`,
    inputSchema: {
      tool: z.string().min(1).describe("An operation name from harness_help, e.g. tasks_create."),
      args: z.record(z.string(), z.unknown()).optional().describe("The operation's fields."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  async ({ tool, args }) => {
    const found = findHarnessTool(tool);
    if (!found) return failed(`unknown operation "${tool}" — call harness_help for the list`);
    try {
      const request = buildHarnessRequest(found, (args ?? {}) as Record<string, unknown>);
      return json(await call(request.path, { method: request.method, body: request.body }));
    } catch (error) {
      return failed(error);
    }
  },
);

server
  .connect(new StdioServerTransport())
  .then(() => process.stderr.write(`harness MCP server running (2 tools over ${HARNESS_TOOLS.length} operations)\n`))
  .catch((err) => {
    process.stderr.write(`harness MCP server failed: ${String(err)}\n`);
    process.exit(1);
  });
