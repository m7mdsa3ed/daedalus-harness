// The `inbox` MCP server end to end: the real stdio child (`inbox-mcp.ts`)
// through an MCP client, over the `/hm` loopback, into
// `/api/sessions/:id/inbox` and the database. What it pins: the whole feed stays
// with the thread, only answers and blockers reach the main inbox, a reply names
// an entry of the same thread, and neither side can post as the other.
// Run: pnpm test:inbox-mcp
import "./require-temp-data.js";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { db, profiles, projects, sessions as sessionsTable, threadInbox } from "../src/db/index.js";
import { HttpError } from "../src/http-error.js";
import { mcpServers } from "../src/library.js";
import { listNotifications } from "../src/notifications.js";
import { harnessRoutes } from "../src/routes/harness.js";
import { inboxRoutes } from "../src/routes/inbox.js";
import { inboxServer, mcpServersFor, type Session, type SessionManager } from "../src/sessions.js";
import type { WorkflowEngine } from "../src/workflows/engine.js";

const KEY = "test-key";
const now = Date.now();
await db.insert(profiles).values({ id: "p1", name: "P", baseUrl: "", apiKey: "", defaultModel: "", smallModel: "", logoUrl: "", models: [] });
await db.insert(projects).values({ id: "w1", name: "W", cwd: "/tmp/w", createdAt: now } as never);

const base = { agentId: "claude-code", projectId: "w1", parentSessionId: null, deletedAt: null, hiddenAt: null, notify: null };
const threads: Record<string, unknown> = {
  main: { ...base, id: "main", title: "Fix the login test" },
  other: { ...base, id: "other", title: "Other thread" },
  muted: { ...base, id: "muted", title: "Muted thread", notify: false },
  child: { ...base, id: "child", title: "Child", parentSessionId: "main" },
};
for (const id of Object.keys(threads)) {
  await db.insert(sessionsTable).values({ id, profileId: "p1", projectId: "w1", agentId: "claude-code", model: "m", effort: "", title: id, createdAt: now } as never);
}
/* What the agent was told, and how: the real delivery over a stand-in bridge. */
const said: { id: string; text: string; opts: unknown }[] = [];
const bridge = { ready: Promise.resolve(), promptActive: true, paused: false };
let refuse = false;
let linked = ["builtin:inbox"];
for (const id of Object.keys(threads)) Object.assign(threads[id] as object, { bridge, exited: false });
const sessions = {
  get: (id: string) => threads[id] as Session | undefined,
  effectiveLinks: () => ({ mcpServerIds: linked, skillIds: [], commandIds: [] }),
  prompt: async (id: string, text: string, _peer: unknown, opts: unknown) => {
    if (refuse) throw new Error("agent gone");
    said.push({ id, text, opts });
    return { turnId: "t" };
  },
} as unknown as SessionManager;

const app = new Hono();
app.onError((err, c) =>
  err instanceof HttpError ? c.json({ error: err.message }, err.status as 400 | 404 | 409) : c.json({ error: String(err) }, 500),
);
inboxRoutes(app, { sessions });
harnessRoutes(app, {
  runner: { resolveCaller: (key: string, id: string) => (key === KEY ? (sessions.get(id) ?? null) : null) } as unknown as WorkflowEngine,
});
const listener = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
await new Promise<void>((resolve) => listener.once("listening", () => resolve()));
const port = (listener.address() as AddressInfo).port;

const here = dirname(fileURLToPath(import.meta.url));
const clients: Client[] = [];
const connect = async (sessionId: string) => {
  const client = new Client({ name: "inbox-mcp-test", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(import.meta.resolve("tsx/cli")), join(here, "../src/inbox-mcp.ts")],
      env: { ...(process.env as Record<string, string>), HARNESS_URL: `http://127.0.0.1:${port}/hm/${KEY}/${sessionId}`, INBOX_SESSION: sessionId },
      stderr: "ignore",
    }),
  );
  clients.push(client);
  return client;
};
type Answer = { content: { text?: string }[]; structuredContent?: { entry: Record<string, any> }; isError?: boolean };
const poster = (client: Client) => async (args: Record<string, unknown>) =>
  (await client.callTool({ name: "inbox_post", arguments: args })) as Answer;
const textOf = (a: Answer) => a.content.map((b) => b.text ?? "").join("");
/** A person at the app: the route itself, with no loopback stamp. */
const asPerson = (id: string, body: unknown) =>
  app.request(`/api/sessions/${id}/inbox`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

const main = await connect("main");
const post = poster(main);
assert.deepEqual((await main.listTools()).tools.map((t) => t.name), ["inbox_post"]);
console.log("inbox-mcp: one tool ok");

for (const kind of ["decision", "finding", "milestone"]) {
  const got = await post({ kind, text: `a ${kind}` });
  assert.equal(got.isError ?? false, false, textOf(got));
  assert.match(got.structuredContent!.entry.author, /Fix the login test$/, "the author is the harness's word");
}
assert.equal((await listNotifications()).length, 0, "progress stays out of the main inbox");
console.log("inbox-mcp: progress stays with the thread ok");

const asked = await asPerson("main", { kind: "question", text: "Why B?" });
assert.equal(asked.status, 201);
const question = ((await asked.json()) as { entry: { id: string; author: string | null } }).entry;
assert.equal(question.author, null);
assert.equal((await listNotifications()).length, 0, "a person's own question is not news to them");
assert.equal(said.length, 1, "an agent's own posts are not said back to it");
assert.match(said[0]!.text, /Why B\?/);
assert.ok(said[0]!.text.includes(question.id), "the agent is given the id to reply to");
assert.deepEqual(said[0]!.opts, { steer: true, steerDelayMs: 0 }, "a running turn is joined at its next step");
console.log("inbox-mcp: a question reaches a running turn ok");

const answered = await post({ kind: "answer", text: "A deadlocks under load.", replyTo: question.id });
assert.equal(answered.structuredContent!.entry.replyTo, question.id);
await post({ kind: "blocker", text: "I need the staging key." });
const notices = await listNotifications(undefined, "inbox");
assert.deepEqual(notices.map((n) => [n.kind, n.level, n.sessionId, n.body]).sort(), [
  ["inbox_answer", "info", "main", "A deadlocks under load."],
  ["inbox_blocker", "warn", "main", "I need the staging key."],
]);
assert.deepEqual(notices.find((n) => n.kind === "inbox_answer")!.ref, {
  source: "inbox", entryId: answered.structuredContent!.entry.id, replyTo: question.id,
});
assert.equal((await listNotifications()).length, 2);
console.log("inbox-mcp: answers and blockers reach the main inbox ok");

const feed = (await (await app.request("/api/sessions/main/inbox")).json()) as { items: { kind: string }[] };
assert.deepEqual(feed.items.map((e) => e.kind), ["decision", "finding", "milestone", "question", "answer", "blocker"]);
console.log("inbox-mcp: the feed holds everything, oldest first ok");

const mark = said.length;
bridge.promptActive = false;
assert.equal((await asPerson("other", { kind: "question", text: "idle?" })).status, 201);
bridge.promptActive = true;
bridge.paused = true;
assert.equal((await asPerson("other", { kind: "question", text: "held?" })).status, 201);
bridge.paused = false;
assert.deepEqual(said.slice(mark).map((s) => s.opts), [{}, {}], "an idle thread is prompted and a held one queues");
refuse = true;
const lost = await asPerson("other", { kind: "question", text: "lost?" });
refuse = false;
assert.equal(lost.status, 502);
linked = [];
assert.equal((await asPerson("other", { kind: "question", text: "unlinked?" })).status, 409);
assert.equal(((await (await app.request("/api/sessions/other/inbox")).json()) as { canAsk: boolean }).canAsk, false);
linked = ["builtin:inbox"];
const kept = await db.select().from(threadInbox).where(eq(threadInbox.sessionId, "other"));
assert.deepEqual(kept.map((e) => e.text).sort(), ["held?", "idle?"], "a question that was not delivered is not kept");
await db.delete(threadInbox).where(eq(threadInbox.sessionId, "other"));
console.log("inbox-mcp: idle, held, failed and unlinked questions ok");

const stray = await poster(await connect("other"))({ kind: "answer", text: "x", replyTo: question.id });
assert.equal(stray.isError, true);
assert.match(textOf(stray), /names no entry in this thread's inbox/);
assert.equal((await db.select().from(threadInbox).where(eq(threadInbox.sessionId, "other"))).length, 0, "a refused post writes nothing");
assert.equal((await asPerson("main", { kind: "answer", text: "forged" })).status, 400);
const forged = await fetch(`http://127.0.0.1:${port}/hm/${KEY}/main/api/sessions/main/inbox`, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "question", text: "forged" }),
});
assert.equal(forged.status, 400, "an agent cannot ask as the person");
console.log("inbox-mcp: refusals ok");

assert.equal((await poster(await connect("muted"))({ kind: "blocker", text: "quiet" })).isError ?? false, false);
assert.equal((await db.select().from(threadInbox).where(eq(threadInbox.sessionId, "muted"))).length, 1);
assert.equal((await listNotifications()).length, 2, "a muted thread keeps its feed and raises nothing");
const fromChild = await poster(await connect("child"))({ kind: "finding", text: "x" });
assert.match(textOf(fromChild), /subagent has no inbox/);
console.log("inbox-mcp: muted threads and subagents ok");

/* The library row resolves to the thread's own server, and to nothing without one. */
const row = await mcpServers.ensureBuiltin("inbox");
const server = inboxServer({ id: "main" }, { harnessUrlFor: () => "http://x" } as never);
const links = { mcpServerIds: [row.id] };
assert.deepEqual((await mcpServersFor(links, { id: "w1" }, null, null, null, null, server)).servers, [server]);
assert.deepEqual((await mcpServersFor(links, { id: "w1" })).servers, []);
console.log("inbox-mcp: linking ok");

await db.delete(sessionsTable).where(eq(sessionsTable.id, "main"));
assert.equal((await db.select().from(threadInbox).where(eq(threadInbox.sessionId, "main"))).length, 0, "the feed goes with its thread");
console.log("inbox-mcp: cascade ok");

for (const client of clients) await client.close();
listener.close();
console.log("\ninbox-mcp: ok");
process.exit(0);
