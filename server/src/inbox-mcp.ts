/*
 * The `inbox` MCP server (stdio): one tool, `inbox_post`, for what an agent
 * wants a person to know while it is still working.
 *
 * It holds nothing: the call goes to the harness loopback (`HARNESS_URL`,
 * `/hm/<key>/<sessionId>`) named after the calling thread, which re-dispatches
 * to `/api/sessions/<id>/inbox` and stamps who is writing.
 *
 *   node dist/inbox-mcp.js
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { INBOX_SERVER_NAME } from "./workflows/types.js";

const base = process.env.HARNESS_URL;
const sessionId = process.env.INBOX_SESSION;
if (!base || !sessionId) {
  process.stderr.write("inbox MCP server: HARNESS_URL and INBOX_SESSION are not set\n");
  process.exit(1);
}

const server = new McpServer(
  { name: INBOX_SERVER_NAME, version: "1.0.0" },
  {
    instructions:
      "This thread's inbox, which a person reads while you work. Call inbox_post when you make a decision someone could question, find something surprising, reach a milestone, or are blocked, and keep working: posting does not end your turn. Skip routine actions, because the transcript already shows them.",
  },
);

server.registerTool(
  "inbox_post",
  {
    title: "Post to the inbox",
    description:
      "Tell the person following this thread something without stopping your turn. kind: decision (what you chose and why), finding (something surprising or that changes the work), milestone (a meaningful part is done), blocker (you need something from them), answer (a reply to something they asked). An answer or a blocker also notifies them; the rest stay in this thread's feed. One to three sentences, and never for routine steps. Returns the entry with its id.",
    inputSchema: {
      kind: z.enum(["decision", "finding", "milestone", "blocker", "answer"]),
      text: z.string().min(1).max(4000).describe("What to say. Give the reason, not only the fact."),
      replyTo: z.string().optional().describe("The id of the inbox entry this replies to, when there is one."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  async (input) => {
    try {
      const res = await fetch(`${base}/api/sessions/${encodeURIComponent(sessionId)}/inbox`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(60_000),
      });
      const parsed = (await res.json().catch(() => ({ error: `${res.status} ${res.statusText}` }))) as Record<string, unknown>;
      if (!res.ok) throw new Error(typeof parsed.error === "string" ? parsed.error : JSON.stringify(parsed.error ?? parsed));
      return { content: [{ type: "text" as const, text: JSON.stringify(parsed, null, 2) }], structuredContent: parsed };
    } catch (error) {
      return {
        content: [{ type: "text" as const, text: `inbox error: ${error instanceof Error ? error.message : String(error)}` }],
        isError: true,
      };
    }
  },
);

server
  .connect(new StdioServerTransport())
  .then(() => process.stderr.write("inbox MCP server running (1 tool)\n"))
  .catch((err) => {
    process.stderr.write(`inbox MCP server failed: ${String(err)}\n`);
    process.exit(1);
  });
