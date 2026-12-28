import { tool } from "ai";
import { z } from "zod";
import { describeGoal } from "../goal.js";
import type { ToolMeta, ToolRuntime } from "./context.js";

export const getGoalMeta: ToolMeta = {
  kind: "think",
  title: () => "Check the goal",
};

export const updateGoalMeta: ToolMeta = {
  kind: "think",
  title: (input) => {
    const status = (input as { status?: unknown } | null)?.status;
    return status === "blocked" ? "Mark the goal blocked" : "Mark the goal complete";
  },
};

/* The model's half of the goal extension (`goal.ts`): it reads the goal and it
   says when the goal is done or stuck. Pause and resume are deliberately not
   here — those are the user's. Offered only while a goal is active
   (`buildTools`), so a model never marks a goal it was not working on. */
export function makeGoalTools(rt: ToolRuntime) {
  return {
    get_goal: tool({
      description: "Report the session's current goal: its objective, status and how much work it has taken so far.",
      inputSchema: z.object({}),
      execute: async () => describeGoal(rt.session.goal),
    }),
    update_goal: tool({
      description:
        'Mark the session goal "complete" once it is fully achieved, or "blocked" when you cannot make further progress without the user. Ends the goal\'s continuation; give a short reason.',
      inputSchema: z.object({
        status: z.enum(["complete", "blocked"]),
        reason: z.string().describe("Why: what was achieved, or what is needed to continue"),
      }),
      execute: async ({ status, reason }) => {
        const goal = rt.session.goal;
        /* A goal the user paused or cleared while this step ran is theirs now;
           the model's verdict does not overwrite it. */
        if (!goal || goal.status !== "active") return "No active goal to update.";
        goal.status = status;
        goal.lastReason = reason.trim() || null;
        goal.updatedAt = Date.now();
        await rt.emit.publishGoal(goal);
        return `Goal marked ${status}.`;
      },
    }),
  };
}
