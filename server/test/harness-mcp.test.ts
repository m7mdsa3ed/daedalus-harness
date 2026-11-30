// The `harness` MCP server end to end: the real stdio child (`harness-mcp.ts`)
// through an MCP client, over the `/hm` loopback, against the app's own routes.
// It pins the one thing code mode depends on — a JSON answer arrives as
// `structuredContent` (a value a repl script reads) *and* as a text block (what
// a direct call reads), never as one or the other.
// Run: pnpm test:harness-mcp
import "./require-temp-data.js";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Hono } from "hono";
import { harnessRoutes } from "../src/routes/harness.js";
import type { WorkflowEngine } from "../src/workflows/engine.js";

const KEY = "test-key";
const SESSION = "sess-hm";

/* The real loopback over stand-in routes shaped like the app's: an object
   answer, a list (which the spec does not allow as `structuredContent`), and a
   write that reads its path param, its query and its body apart. */
const app = new Hono();
app.get("/api/agents", (c) => c.json([{ id: "daedalus", name: "Daedalus Agent" }]));
app.get("/api/boards", (c) => c.json({ boards: [{ id: "b1", key: "D" }], statuses: [] }));
app.get("/api/projects", (c) => c.json([{ id: "p1", spaceId: c.req.query("spaceId") ?? null }]));
app.put("/api/spaces/:id", async (c) => c.json({ id: c.req.param("id"), ...(await c.req.json()) }));
const runner = {
  resolveCaller: (key: string, sessionId: string) => (key === KEY && sessionId === SESSION ? { id: SESSION } : null),
} as unknown as WorkflowEngine;
harnessRoutes(app, { runner });

const listener = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
await new Promise<void>((resolve) => listener.once("listening", () => resolve()));
const port = (listener.address() as AddressInfo).port;

const here = dirname(fileURLToPath(import.meta.url));
const client = new Client({ name: "harness-mcp-test", version: "1.0.0" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(import.meta.resolve("tsx/cli")), join(here, "../src/harness-mcp.ts")],
    env: { ...(process.env as Record<string, string>), HARNESS_URL: `http://127.0.0.1:${port}/hm/${KEY}/${SESSION}` },
    stderr: "ignore",
  }),
);

type Answer = { content: { type: string; text?: string }[]; structuredContent?: unknown; isError?: boolean };
const run = async (tool: string, args?: Record<string, unknown>) =>
  (await client.callTool({ name: "harness_run", arguments: { tool, ...(args ? { args } : {}) } })) as Answer;
const textOf = (answer: Answer) => answer.content.filter((b) => b.type === "text").map((b) => b.text ?? "").join("");

const { tools } = await client.listTools();
assert.deepEqual(tools.map((t) => t.name).sort(), ["harness_help", "harness_run"], "two tools, never one per operation");
console.log(`harness-mcp: ${tools.length} tools ok`);

/* An object answer: structured for a script, text for a reader — the same
   bytes, so neither can say something the other does not. */
const boards = await run("boards_list");
assert.equal(boards.isError ?? false, false);
assert.deepEqual(boards.structuredContent, { boards: [{ id: "b1", key: "D" }], statuses: [] });
assert.deepEqual(JSON.parse(textOf(boards)), boards.structuredContent);
console.log("harness-mcp: object answer ok");

/* A list is not `structuredContent` — the spec reserves that field for an
   object, and the client rejects a list outright — so it stays text, which a
   repl script still receives parsed (`agent/src/tools/repl.ts`, `scriptValue`). */
const agents = await run("agents_list");
assert.equal(agents.structuredContent, undefined, "a list is never structured content");
assert.deepEqual(JSON.parse(textOf(agents)), [{ id: "daedalus", name: "Daedalus Agent" }]);
console.log("harness-mcp: list answer ok");

/* `args` is one flat object: the catalog routes each key to its path, its
   query, or the body. */
const created = await run("spaces_update", { id: "s1", name: "Billing" });
assert.deepEqual(created.structuredContent, { id: "s1", name: "Billing" });
const listed = await run("projects_list", { spaceId: "s1" });
/* A list answer, so its half is the text block — the query still had to be
   routed into the URL, which is what this reads. */
assert.deepEqual(JSON.parse(textOf(listed)), [{ id: "p1", spaceId: "s1" }], "a query key never lands in the path");
console.log("harness-mcp: path/query/body split ok");

/* A route that fails is an error result the model can act on, not a throw. */
const missing = await run("nope_nothing");
assert.equal(missing.isError, true);
assert.match(textOf(missing), /unknown operation/);
console.log("harness-mcp: unknown operation ok");

console.log("harness-mcp.test.ts passed");
await client.close();
listener.close();
process.exit(0);
