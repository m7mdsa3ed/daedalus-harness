/*
 * The `plan` MCP server (stdio): a thread's plan and todos, kept on the task
 * board (`docs/plans/plan-mcp.md`).
 *
 *   plan_get   read the plan — the todos, the prose, the card they live on
 *   plan_set   replace the plan, as a runtime's own todo tool does
 *   plan_step  move one todo to a new state
 *   plan_note  say something on the plan's card
 *
 * It holds nothing: every call goes to the harness loopback (`HARNESS_URL`,
 * `/hm/<key>/<sessionId>`) named after the calling thread, which re-dispatches to
 * `/api/sessions/<id>/plan` and stamps who is writing. The same routes draw the
 * plan in the app.
 *
 *   node dist/plan-mcp.js
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { PLAN_SERVER_NAME } from "./workflows/types.js";

const base = process.env.HARNESS_URL;
const sessionId = process.env.PLAN_SESSION;
if (!base || !sessionId) {
  process.stderr.write("plan MCP server: HARNESS_URL and PLAN_SESSION are not set\n");
  process.exit(1);
}
const planPath = `/api/sessions/${encodeURIComponent(sessionId)}/plan`;

const server = new McpServer(
  { name: PLAN_SERVER_NAME, version: "1.0.0" },
  {
    instructions:
      "This thread's plan and todos, kept on the harness's task board so a person can follow them and a restarted thread picks them up. Use plan_set instead of any todo-list tool of your own: write the whole list, keep one item in_progress, then plan_step each item the moment it is done. plan_get reads it back; plan_note says something on the plan's card.",
  },
);

async function call(method: "GET" | "PUT" | "POST", path: string, body?: unknown): Promise<Record<string, unknown>> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  const parsed = (await res.json().catch(() => ({ error: `${res.status} ${res.statusText}` }))) as Record<string, unknown>;
  if (!res.ok) {
    const error = parsed.error;
    throw new Error(typeof error === "string" ? error : JSON.stringify(error ?? parsed));
  }
  return parsed;
}

/* Both of MCP's shapes: the text block is the answer as a person reads it,
   `structuredContent` the same answer as data (an object only, which is what
   every answer here is). */
const answer = (value: Record<string, unknown>) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
  structuredContent: value,
});
const failed = (error: unknown) => ({
  content: [{ type: "text" as const, text: `plan error: ${error instanceof Error ? error.message : String(error)}` }],
  isError: true,
});

const STATUS = z.enum(["pending", "in_progress", "completed"]);
const WHERE = "Writes to the task board, not to a file and not to the runtime's own todo list.";

const TODO = z.object({
  text: z.string().min(1).describe("The todo, in imperative form."),
  status: STATUS.default("pending"),
});

server.registerTool(
  "plan_get",
  {
    title: "Read the plan",
    description: `The plan of this thread: its todos (id, text, status, and steps for one broken down), the plan's prose, the task card it lives on, and rev — the version to hand plan_set as expectedRev. Empty if no plan has been written. ${WHERE}`,
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async () => {
    try {
      return answer(await call("GET", planPath));
    } catch (error) {
      return failed(error);
    }
  },
);

server.registerTool(
  "plan_set",
  {
    title: "Write the plan",
    description: `Replace the whole plan, like a todo-list tool: pass every todo, each pending, in_progress or completed, with at most one in_progress. A big todo may be broken into steps (one level); while it is in_progress, at most one of its steps is too. A todo sent without steps loses the ones it had. A todo you keep word for word keeps its identity. The first call gives the thread a task card to keep the plan on. markdown is the plan's prose (use ### for subheadings; level 1 and 2 headings are lowered). Pass expectedRev from plan_get/plan_set to refuse a write made over someone else's: the answer is then {applied: false, plan} and nothing was written — read it and write again. ${WHERE}`,
    inputSchema: {
      todos: z
        .array(TODO.extend({ steps: z.array(TODO).optional().describe("Its sub-steps, in order.") }))
        .min(1)
        .describe("The whole list, in order."),
      markdown: z.string().optional().describe("The plan's prose. Omit to leave it as it is."),
      title: z.string().optional().describe("Rename the plan's card, when it is one this server made."),
      expectedRev: z.string().optional().describe("The rev you last read; omit to write regardless."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async (input) => {
    try {
      return answer(await call("PUT", planPath, input));
    } catch (error) {
      return failed(error);
    }
  },
);

server.registerTool(
  "plan_step",
  {
    title: "Move one todo",
    description: `Set one todo's status — the cheap call for "step 3 is done". Name it by id or by its 1-based position; a sub-step by its id, or by its todo's position as index and its own as sub. note is added as a comment on the plan's card. ${WHERE}`,
    inputSchema: {
      id: z.string().optional().describe("The todo's id, from plan_get."),
      index: z.number().int().min(1).optional().describe("Or its 1-based position in the list."),
      sub: z.number().int().min(1).optional().describe("With index: the 1-based position of a sub-step in that todo."),
      status: STATUS,
      note: z.string().optional().describe("A short comment to leave on the card."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async (input) => {
    try {
      return answer(await call("POST", `${planPath}/step`, input));
    } catch (error) {
      return failed(error);
    }
  },
);

server.registerTool(
  "plan_note",
  {
    title: "Comment on the plan",
    description: `Add a comment to the plan's task card: a finding that changes the plan, a blocker, and — always, once — a summary of what you did when you finish. Your name is added for you. Needs a plan_set first. ${WHERE}`,
    inputSchema: { body: z.string().min(1).describe("The comment, in markdown.") },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  async ({ body }) => {
    try {
      return answer(await call("POST", `${planPath}/notes`, { body }));
    } catch (error) {
      return failed(error);
    }
  },
);

server
  .connect(new StdioServerTransport())
  .then(() => process.stderr.write("plan MCP server running (4 tools)\n"))
  .catch((err) => {
    process.stderr.write(`plan MCP server failed: ${String(err)}\n`);
    process.exit(1);
  });
