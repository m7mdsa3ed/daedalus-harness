// The `plan` MCP server end to end: the real stdio child (`plan-mcp.ts`) through
// an MCP client, over the `/hm` loopback, into `/api/sessions/:id/plan`, the
// plan module and the database. What it pins is the seam — that the thread the
// tools write for is the one the loopback names, that the actor is the
// harness's word and not the agent's, and that a refused write is an answer.
// Run: pnpm test:plan-mcp
import "./require-temp-data.js";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Hono } from "hono";
import { db, tasks as tasksTable } from "../src/db/index.js";
import { ensureDefaultBoard } from "../src/boards.js";
import { HttpError } from "../src/http-error.js";
import { getTask, getTaskDetail } from "../src/tasks-board.js";
import { harnessRoutes } from "../src/routes/harness.js";
import { planRoutes } from "../src/routes/plan.js";
import type { Session, SessionManager } from "../src/sessions.js";
import type { WorkflowEngine } from "../src/workflows/engine.js";

const KEY = "test-key";
await db.delete(tasksTable);
await ensureDefaultBoard();

const session = {
  id: "sess-plan",
  agentId: "claude-code",
  title: "Fix the flaky login test",
  taskId: null as string | null,
  projectId: "project-1",
  parentSessionId: null as string | null,
  deletedAt: null as number | null,
};
const child = { ...session, id: "sess-child", parentSessionId: "sess-plan" };
const sessions = {
  get: (id: string) => ({ "sess-plan": session, "sess-child": child })[id] as unknown as Session | undefined,
  setTaskId: (id: string, taskId: string | null) => {
    if (id === session.id) session.taskId = taskId;
  },
} as unknown as SessionManager;

const app = new Hono();
/* The app's own `onError` answers an `HttpError` with the status it named. */
app.onError((err, c) =>
  err instanceof HttpError ? c.json({ error: err.message }, err.status as 404 | 409) : c.json({ error: String(err) }, 500),
);
planRoutes(app, { sessions });
const runner = {
  resolveCaller: (key: string, sessionId: string) => (key === KEY ? (sessions.get(sessionId) ?? null) : null),
} as unknown as WorkflowEngine;
harnessRoutes(app, { runner });

const listener = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
await new Promise<void>((resolve) => listener.once("listening", () => resolve()));
const port = (listener.address() as AddressInfo).port;

const here = dirname(fileURLToPath(import.meta.url));
const connect = async (sessionId: string) => {
  const client = new Client({ name: "plan-mcp-test", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(import.meta.resolve("tsx/cli")), join(here, "../src/plan-mcp.ts")],
      env: {
        ...(process.env as Record<string, string>),
        HARNESS_URL: `http://127.0.0.1:${port}/hm/${KEY}/${sessionId}`,
        PLAN_SESSION: sessionId,
      },
      stderr: "ignore",
    }),
  );
  return client;
};

type Answer = { content: { type: string; text?: string }[]; structuredContent?: Record<string, any>; isError?: boolean };
const client = await connect(session.id);
const call = async (name: string, args: Record<string, unknown> = {}) => (await client.callTool({ name, arguments: args })) as Answer;
const textOf = (a: Answer) => a.content.map((b) => b.text ?? "").join("");

const { tools } = await client.listTools();
assert.deepEqual(tools.map((t) => t.name).sort(), ["plan_get", "plan_note", "plan_set", "plan_step"]);
console.log("plan-mcp: four tools ok");

const empty = await call("plan_get");
assert.equal(empty.structuredContent!.task, null);
assert.equal((await db.select().from(tasksTable)).length, 0, "reading made no card");
console.log("plan-mcp: empty plan ok");

const set = await call("plan_set", {
  todos: [{ text: "read the test", status: "in_progress" }, { text: "fix it" }],
  markdown: "Find the race.",
});
assert.equal(set.isError ?? false, false, textOf(set));
assert.equal(set.structuredContent!.applied, true);
const plan = set.structuredContent!.plan;
assert.deepEqual(plan.todos.map((t: any) => [t.text, t.status]), [["read the test", "in_progress"], ["fix it", "pending"]]);
assert.equal(session.taskId, plan.task.id, "the thread adopted the card it was given");
assert.deepEqual(JSON.parse(textOf(set)), set.structuredContent, "text and data are the same answer");
console.log("plan-mcp: plan_set ok");

const stale = await call("plan_set", { todos: [{ text: "nope" }], expectedRev: "not-the-rev" });
assert.equal(stale.isError ?? false, false, "a refused write is an answer, not an error");
assert.equal(stale.structuredContent!.applied, false);
assert.equal(stale.structuredContent!.plan.todos.length, 2);
console.log("plan-mcp: stale write ok");

const stepped = await call("plan_step", { index: 1, status: "completed", note: "reproduced" });
assert.equal(stepped.structuredContent!.plan.progress.done, 1);
const bad = await call("plan_step", { index: 7, status: "completed" });
assert.equal(bad.isError, true);
assert.match(textOf(bad), /no todo at position 7/);
console.log("plan-mcp: plan_step ok");

await call("plan_set", { todos: [{ text: "fix it", steps: [{ text: "one" }, { text: "two" }] }] });
const sub = await call("plan_step", { index: 1, sub: 2, status: "completed" });
assert.deepEqual(sub.structuredContent!.plan.todos[0].steps.map((s: any) => [s.text, s.status]), [["one", "pending"], ["two", "completed"]]);
console.log("plan-mcp: sub-steps ok");

const noted = await call("plan_note", { body: "summary" });
assert.equal(noted.isError ?? false, false);
const detail = (await getTaskDetail(session.taskId!))!;
assert.deepEqual(detail.comments.map((c) => c.body), ["read the test — reproduced", "summary"]);
for (const c of detail.comments) {
  assert.match(c.author ?? "", /· Fix the flaky login test$/, "the author is the harness's word for the thread");
}
assert.equal((await getTask(session.taskId!))!.labels[0], "plan");
console.log("plan-mcp: plan_note ok");

/* A subagent's loopback names it, and it has no plan to write. */
const childClient = await connect(child.id);
const refused = (await childClient.callTool({ name: "plan_set", arguments: { todos: [{ text: "x" }] } })) as Answer;
assert.equal(refused.isError, true);
assert.match(textOf(refused), /subagent has no plan/);
await childClient.close();
console.log("plan-mcp: a subagent has no plan ok");

await client.close();
listener.close();
console.log("\nplan-mcp: ok");
process.exit(0);
