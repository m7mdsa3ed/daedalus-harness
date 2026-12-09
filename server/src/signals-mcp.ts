/*
 * The `signals` MCP server (stdio): an Agent turn's thread talking back to the
 * run that spawned it.
 *
 *   emit_event  report one of the events the step declared; it reaches the
 *               run's handlers as `agent.<name>`
 *   plan_job    put a job on the run's schedule (a follow-up later)
 *
 * Every call goes to `SIGNALS_URL` (`/sx/<key>/<sessionId>`), whose key is
 * derived per thread, so the server can only ever speak for the run the
 * thread belongs to. Nothing here touches the database.
 *
 *   node dist/signals-mcp.js
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const base = process.env.SIGNALS_URL;
if (!base) {
  process.stderr.write("signals MCP server: SIGNALS_URL is not set\n");
  process.exit(1);
}

const server = new McpServer(
  { name: "signals", version: "1.0.0" },
  {
    instructions:
      "This thread was started by a signal run. emit_event reports one of the events your instructions list (by name, with a JSON payload); plan_job schedules a follow-up for the run (an action name and a time). Use them only as your instructions say.",
  },
);

async function call(path: string, body: unknown): Promise<unknown> {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const answer = (await res.json().catch(() => ({ error: `${res.status} ${res.statusText}` }))) as Record<string, unknown>;
  if (!res.ok) throw new Error(typeof answer.error === "string" ? answer.error : JSON.stringify(answer));
  return answer;
}

const reply = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value) }],
  structuredContent: value as Record<string, unknown>,
});

  server.registerTool(
    "emit_event",
    {
      title: "Report an event to the signal run",
      description: "Report one of the events this turn's instructions declare. `name` is the declared name (lower_snake_case); `payload` is its data.",
      inputSchema: { name: z.string().min(1).max(40), payload: z.record(z.string(), z.unknown()).optional() },
    },
    async ({ name, payload }) => reply(await call("/emit", { name, payload: payload ?? {} })),
  );
  
  server.registerTool(
    "plan_job",
    {
      title: "Schedule a follow-up for the signal run",
      description: "Put a job on the run's schedule: `action` names what is due (the run's flow decides what it means), `inMinutes` or `at` (ISO time) says when, `data` travels with it.",
      inputSchema: {
        action: z.string().min(1).max(80),
        inMinutes: z.number().min(0).optional(),
        at: z.string().optional(),
        data: z.record(z.string(), z.unknown()).optional(),
      },
    },
    async (args) => reply(await call("/plan", args)),
  );

await server.connect(new StdioServerTransport());
