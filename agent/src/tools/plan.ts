import { tool } from "ai";
import { z } from "zod";
import type { ToolMeta, ToolRuntime } from "./context.js";

/** The harness's `plan` MCP server's tools, as the MCP client names them
    (`mcp.ts`): the thread's plan, kept on the task board. Where they exist they
    stand in for `write_todos` — one plan, on the board, not two — and they are
    never deferred, because planning is not something to go and look up. */
export const HARNESS_PLAN_PREFIX = "mcp__plan__";
export const HARNESS_PLAN_TOOL = `${HARNESS_PLAN_PREFIX}plan_set`;

export const planMeta: ToolMeta = {
  kind: "think",
  title: () => "Update the todo list",
};

export function makePlanTool(rt: ToolRuntime) {
  return tool({
    description:
      "Write the current todo list for this task. Replaces the whole list; keep exactly one item in_progress while working.",
    inputSchema: z.object({
      todos: z
        .array(
          z.object({
            content: z.string().describe("The todo, in imperative form"),
            status: z.enum(["pending", "in_progress", "completed"]),
            priority: z.enum(["high", "medium", "low"]).optional(),
          }),
        )
        .min(1),
    }),
    execute: async ({ todos }) => {
      await rt.emit.update({
        sessionUpdate: "plan",
        entries: todos.map((t) => ({
          content: t.content,
          status: t.status,
          priority: t.priority ?? "medium",
        })),
      });
      return "Todo list updated.";
    },
  });
}
