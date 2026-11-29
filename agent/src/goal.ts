/**
 * The AIR goal extension — the same wire claude-agent-acp and codex-acp speak,
 * so the harness drives every runtime's goal through one door.
 *
 * - Advertised at the InitializeResponse's top-level `_meta.jetbrains.air.goal`
 *   (`version`, `controlMethod`, `actions`).
 * - Controlled by the `_session/goal` request (`{sessionId, action, objective?}`
 *   → `{}`) and by `/goal …` prompts.
 * - Every change is published as a `session_info_update` whose
 *   `_meta.jetbrains.air.goal` is the whole snapshot, or `null` once cleared —
 *   absolute, never a delta.
 *
 * Codex's semantics, not Claude's: the model judges completion with
 * `update_goal`, the user owns pause and resume, and the loop that keeps a goal
 * going lives inside one `session/prompt` (`turn.ts`). Nothing here starts a
 * turn on its own.
 *
 * A leaf module: `app.ts` serves the request, `turn.ts` runs the continuation
 * and `tools/goal.ts` gives the model its half, so naming the wire in any of
 * them would be a cycle.
 */
import * as acp from "./acp.js";
import type { SessionInfoUpdate } from "./types.js";

export const GOAL_EXTENSION_VERSION = 1;
export const GOAL_CONTROL_METHOD = "_session/goal";
/** Advertised in `agentCapabilities._meta` beside the pause: this runtime's
    continuation is inside the `session/prompt` it answers, so an `active` goal
    with no prompt in flight is waiting for one, never working. The harness
    reads it so such a goal does not keep a thread busy (`goalWorking`). */
export const GOAL_IN_PROMPT_CAPABILITY = "daedalus/goal-in-prompt";
export const GOAL_ACTIONS = ["set", "pause", "resume", "clear"] as const;
export type GoalAction = (typeof GOAL_ACTIONS)[number];
/** The longest objective `set` takes, in characters, after trimming. */
export const GOAL_OBJECTIVE_MAX = 4000;
/** The slash command, as advertised in `available_commands_update`. */
export const GOAL_COMMAND = "goal";
export const GOAL_COMMAND_HINT = "[<objective>|pause|resume|clear]";

export type GoalStatus = "active" | "paused" | "blocked" | "complete" | "limited";

/** What the session holds and persists. Timestamps are epoch milliseconds. */
export interface GoalState {
  objective: string;
  status: GoalStatus;
  tokensUsed: number;
  timeUsedSeconds: number;
  /** Model runs spent on the goal: the run a prompt starts, plus each continuation. */
  iterations: number;
  /** Why it last changed status — the model's `update_goal` reason, or the cap. */
  lastReason: string | null;
  createdAt: number;
  updatedAt: number;
}

/** The wire snapshot — codex-acp's `toThreadGoalSnapshot` shape, plus the
    `iterations`/`lastReason` claude-agent-acp's carries. No budget: this
    runtime caps iterations, not tokens. */
export interface GoalSnapshot extends GoalState {
  tokenBudget: null;
  controlMethod: typeof GOAL_CONTROL_METHOD;
}

/** The `_meta` the initialize answer carries beside the existing AIR block. */
export function goalCapability(): { version: number; controlMethod: string; actions: GoalAction[] } {
  return { version: GOAL_EXTENSION_VERSION, controlMethod: GOAL_CONTROL_METHOD, actions: [...GOAL_ACTIONS] };
}

export function newGoal(objective: string, now = Date.now()): GoalState {
  return {
    objective,
    status: "active",
    tokensUsed: 0,
    timeUsedSeconds: 0,
    iterations: 0,
    lastReason: null,
    createdAt: now,
    updatedAt: now,
  };
}

export function toGoalSnapshot(goal: GoalState | null): GoalSnapshot | null {
  if (!goal) return null;
  return {
    ...goal,
    timeUsedSeconds: Math.round(goal.timeUsedSeconds),
    tokenBudget: null,
    controlMethod: GOAL_CONTROL_METHOD,
  };
}

/** What a goal action needs of the session — structural, so this leaf module
    never imports `session.ts`. */
export interface GoalHolder {
  goal: GoalState | null;
  turnActive: boolean;
  /** A pause or clear that arrived while a turn was running: the turn stops at
      its next step boundary and ends normally, without continuing. */
  goalHalt: boolean;
}

/**
 * Apply one control action — the one mutation `_session/goal` and a `/goal`
 * prompt share. Idempotent where it can be: pausing or resuming with no goal,
 * or clearing nothing, changes nothing and is not an error, because two
 * devices racing a toggle is not a malformed request.
 *
 * `set` with the objective already held reactivates it and keeps its counters
 * (the harness may say the same goal twice); a different objective is a new
 * goal. `resume` reactivates any status, `limited` included — a resume is the
 * user granting another run of iterations.
 */
export function applyGoalAction(holder: GoalHolder, action: GoalAction, objective?: string, now = Date.now()): void {
  switch (action) {
    case "set": {
      if (objective === undefined) throw new Error("goal set needs an objective");
      if (holder.goal && holder.goal.objective === objective) {
        holder.goal.status = "active";
        holder.goal.lastReason = null;
        holder.goal.updatedAt = now;
      } else {
        holder.goal = newGoal(objective, now);
      }
      holder.goalHalt = false;
      return;
    }
    case "resume":
      if (holder.goal && holder.goal.status !== "active") {
        holder.goal.status = "active";
        holder.goal.lastReason = null;
        holder.goal.updatedAt = now;
      }
      holder.goalHalt = false;
      return;
    case "pause":
      if (holder.goal?.status === "active") {
        holder.goal.status = "paused";
        holder.goal.updatedAt = now;
        if (holder.turnActive) holder.goalHalt = true;
      }
      return;
    case "clear":
      if (holder.goal?.status === "active" && holder.turnActive) holder.goalHalt = true;
      holder.goal = null;
      return;
  }
}

/** Persist the goal and say it. The record is written first — a snapshot the
    client saw must be one a `session/load` can answer — and the notice is
    best-effort: a goal nobody could be told about is still the goal. */
export async function publishGoal(
  store: { setGoal(sessionId: string, goal: GoalState | null): void },
  sessionId: string,
  goal: GoalState | null,
  notify: (update: SessionInfoUpdate) => Promise<void>,
): Promise<void> {
  store.setGoal(sessionId, goal);
  try {
    await notify(goalUpdate(goal));
  } catch {
    // The connection is going away; the record above is what a reload reads.
  }
}

export function goalUpdate(goal: GoalState | null): SessionInfoUpdate {
  return {
    sessionUpdate: "session_info_update",
    _meta: { jetbrains: { air: { goal: toGoalSnapshot(goal) } } },
  };
}

export interface GoalRequest {
  sessionId: string;
  action: GoalAction;
  objective?: string;
}

/** An objective as `set` takes it: trimmed, non-empty, within the limit — or
    the reason it is not one. */
export function checkObjective(objective: unknown): { objective: string } | { error: string } {
  if (typeof objective !== "string" || objective.trim().length === 0) {
    return { error: 'goal action "set" requires a non-empty objective' };
  }
  const trimmed = objective.trim();
  if (trimmed.length > GOAL_OBJECTIVE_MAX) {
    return { error: `goal objective is ${trimmed.length} characters; the limit is ${GOAL_OBJECTIVE_MAX}` };
  }
  return { objective: trimmed };
}

/** The request's parser: anything malformed is the spec's -32602, never a
    best guess at what the caller meant. */
export function parseGoalRequest(params: unknown): GoalRequest {
  if (!params || typeof params !== "object") {
    throw acp.RequestError.invalidParams("goal params must be an object");
  }
  const { sessionId, action, objective } = params as Record<string, unknown>;
  if (typeof sessionId !== "string" || sessionId.length === 0) {
    throw acp.RequestError.invalidParams("goal params require a non-empty sessionId");
  }
  if (typeof action !== "string" || !(GOAL_ACTIONS as readonly string[]).includes(action)) {
    throw acp.RequestError.invalidParams(`goal action must be one of ${GOAL_ACTIONS.join(", ")}`);
  }
  if (action !== "set") return { sessionId, action: action as GoalAction };
  const checked = checkObjective(objective);
  if ("error" in checked) throw acp.RequestError.invalidParams(checked.error);
  return { sessionId, action, objective: checked.objective };
}

/** A prompt that is a `/goal` command, read; null for any other prompt.
    `status` is the bare `/goal`; an objective that fails `checkObjective`
    comes back as `invalid` so the turn can say why instead of running. */
export type GoalPrompt =
  | { action: "status" }
  | { action: "pause" | "resume" | "clear" }
  | { action: "set"; objective: string }
  | { action: "invalid"; error: string };

export function parseGoalPrompt(text: string): GoalPrompt | null {
  const match = /^\/goal(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match) return null;
  const argument = match[1]?.trim() ?? "";
  if (!argument) return { action: "status" };
  if (argument === "pause" || argument === "resume" || argument === "clear") return { action: argument };
  const checked = checkObjective(argument);
  if ("error" in checked) return { action: "invalid", error: checked.error };
  return { action: "set", objective: checked.objective };
}

/** One line for the bare `/goal`. */
export function describeGoal(goal: GoalState | null): string {
  if (!goal) return "No goal is set. Start one with `/goal <objective>`.";
  const reason = goal.lastReason ? ` — ${goal.lastReason}` : "";
  return `Goal (${goal.status}${reason}): ${goal.objective}\n\nIterations: ${goal.iterations} · tokens: ${goal.tokensUsed} · time: ${goal.timeUsedSeconds}s`;
}

/** What the model is handed when a `/goal <objective>` prompt starts the work. */
export function goalKickoff(goal: GoalState): string {
  return `New goal: ${goal.objective}\n\nWork toward this goal. Call update_goal with status "complete" once it is fully achieved, or "blocked" if you cannot make progress without the user.`;
}

/** The synthetic user message that carries a goal into its next run — inside
    the same `session/prompt`, never a turn of its own. */
export function goalContinuation(goal: GoalState): string {
  return `Continue working toward the goal: ${goal.objective}\n\nIf it is fully achieved, call update_goal with status "complete"; if you cannot make further progress without the user, call update_goal with status "blocked" and say why. Otherwise carry on with the next step.`;
}

/** The per-turn instructions block. The objective only — never the counters —
    so the system prompt stays byte-identical across a goal's iterations and the
    provider's prompt cache survives them. */
export function goalInstructions(goal: GoalState, hasTools: boolean, continues = true): string {
  /* Only promised where it is true: with the cap at 0 a run that stops is
     where the prompt ends, so the model is not told it will be sent back. */
  const keep = continues
    ? " Until then the harness keeps you working on it, so do not stop early to ask whether to continue."
    : "";
  const how = hasTools
    ? `When it is fully achieved, call update_goal with status "complete" and a short reason. If you cannot make further progress without the user, call update_goal with status "blocked" and say what you need. get_goal reports its progress.${keep}`
    : "Keep working toward it.";
  return `An active goal is set for this session:\n${goal.objective}\n\n${how}`;
}
