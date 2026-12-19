import { homedir } from "node:os";
import { join } from "node:path";

/* The AI SDK's own reasoning levels, all of them: a profile's catalog offers
   `none` and `max`, and a value missing here was read as "no effort". */
export type Effort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export const EFFORTS: Effort[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

/** One row of `DAEDALUS_AGENT_MODEL_ROLES`: a free-form helper-model tag a
    subagent may be spawned on. `id` is what assignments point at, `label` is
    what a person reads, `model` is the resolved model id (`""` when the role is
    unassigned, meaning the session model). */
export interface ModelRole {
  id: string;
  label: string;
  description: string;
  model: string;
}

export const PROTOCOLS = ["openai", "anthropic"] as const;
export type Protocol = (typeof PROTOCOLS)[number];

export interface AgentEnv {
  apiKey: string | null;
  baseUrl: string | null;
  /** The wire protocol the endpoint speaks (`DAEDALUS_AGENT_PROTOCOL`): chat
      completions or Anthropic messages. Unset or unknown means OpenAI. */
  protocol: Protocol;
  model: string;
  smallModel: string;
  effort: Effort | null;
  /** The *spawn* model's window, and the fallback for any model the map below
      has no entry for. Not the reading to threshold against on its own — see
      `modelWindows`. */
  contextWindow: number | null;
  maxOutputTokens: number | null;
  /** Every model this profile offers, by id → `[contextWindow, maxOutput]`.
      The model is a *live* setting (`Session.setConfig`) while env is read once
      at spawn, so a single `contextWindow` describes whichever model the thread
      happened to start on: switching a live thread to a 1M model pinned the
      ring at 100%, and switching down to a small one meant it never compacted
      until the provider refused the request. The whole map ships at spawn so
      nothing has to be pushed after one. */
  modelWindows: Record<string, [context: number, maxOutput: number]>;
  /** Input modalities by model id (`["text","image"]`), off the same map's
      third element. A model absent here is one the catalog says nothing about. */
  modelModalities: Record<string, string[]>;
  /** Named helper models a subagent may run on (the `task` tool's `role`), in
      the vocabulary's order, by id → `{ label, description, model }`. `model`
      is the profile's first model carrying the role (already resolved, catalog
      suffix and all), or `""` for an unassigned role — which falls back to the
      session model. Fixed at spawn: a subagent is the same process, so an
      assignment change costs a respawn like any spawn-time profile fact. Empty
      when the profile names none, and the `task` tool then advertises none. */
  modelRoles: ModelRole[];
  /** Extra model ids the session's model select offers (`DAEDALUS_AGENT_MODELS`,
      a JSON array or a comma list). The harness never sets it — it offers
      models through the allowlist it materializes into the workspace
      (`readModelAllowlist`) — so this is the standalone door: the CLI's
      configured catalog, or a hand-written spawn. */
  models: string[];
  personaFile: string | null;
  /** Path to the model-prompt library (`{version, entries:[{match, prompt}]}`),
      re-read every turn so a library edit or a live model change lands on the
      next pass. Absent: the built-in family calibrations stand alone. */
  modelPromptsFile: string | null;
  /** Read AGENTS.md / CLAUDE.md from the workspace. Off with `0`/`false`. */
  projectInstructions: boolean;
  /** Send `prompt_cache_key` so a router keeps a thread on one backend. Off with `0`/`false`. */
  promptCacheKey: boolean;
  /** Whether a failed turn holds at a step boundary instead of ending, waiting
      for a model change and a resume (`hold.ts`). Off with `0`/`false` — which
      is what the harness spawns a thread with nobody in front of it as, since
      a hold there would wait forever. */
  holdOnError: boolean;
  /** Name a thread from its first message with the small model (`title.ts`). Off with `0`/`false`. */
  autoTitle: boolean;
  /** Whether a new session starts with the `repl` tool (`tools/repl.ts`) —
      only the *default*: each session carries its own `codeMode`, switched as
      the `codeMode` agent option (`session.ts`). **Off unless
      `1`/`true`/`on`**, the one switch that defaults off, because a weaker
      model's broken script costs the step it was meant to save. */
  codeMode: boolean;
  /**
   * How this process hands work to another worker (`DAEDALUS_AGENT_SUBAGENTS`,
   * written by the harness at spawn):
   *
   *  - `"harness"` — a top-level harness thread, which has the `agents` MCP
   *    server. The in-process `task`, `list_agents` and `send_message` are
   *    dropped there: under the harness they LOSE to that server (their
   *    children are not real threads, do not survive a restart and are not
   *    counted in any cap), and keeping both is two `list_agents` answering
   *    different questions.
   *  - `"off"` — a workflow step or an ask's child: one level is the rule, so
   *    neither the server nor the in-process loop is offered.
   *  - `"local"` — standalone (`agent/docs/standalone.md`), or any process the
   *    harness did not spawn. The in-process loop is all there is.
   *
   * It is said, never inferred: reading "is the `agents` server among my
   * servers" gives a step child the in-process `task` back, and a tree of the
   * one-level rule.
   */
  subagents: "harness" | "off" | "local";
  /** How many model runs one `session/prompt` may spend on an active goal
      before it stops as `limited` (`DAEDALUS_AGENT_GOAL_MAX_ITERATIONS`,
      default 25) — the safety cap on the in-prompt continuation (`goal.ts`).
      `0` turns the continuation off: the goal is still tracked and the model
      still has `get_goal`/`update_goal`, but a run that stops ends the prompt. */
  goalMaxIterations: number;
  /** Whether a long `bash` command moves to the background instead of being
      killed at its limit (`tools/background.ts`). On unless `0`/`false`/`off`. */
  backgroundShell: boolean;
  /** Whether a background job that ends between turns opens a turn with its
      notice (`background.ts`), so the model carries on from where it said it
      would. On unless `0`/`false`/`off`; off, the notice waits in history
      for the next turn somebody starts. */
  backgroundWake: boolean;
  /** How long `bash` waits in front of the model before a command moves to the
      background (`DAEDALUS_AGENT_BACKGROUND_AFTER_MS`, default 10s) — the wait a
      call gets when it names none, already clamped into the bounds below. */
  backgroundAfterMs: number;
  /** The bounds on that wait, for the default and for a `timeout_ms` the model
      asks for (`DAEDALUS_AGENT_BACKGROUND_MIN_MS` / `_MAX_MS`, default 1s and
      10 min). The wait travels in the permission request, so a person approves
      it with the command; reaching it backgrounds the command, never kills it. */
  backgroundMinMs: number;
  backgroundMaxMs: number;
  home: string;
}

/* The harness prunes env keys that resolve empty, and its unquoted-JSON
   placeholders ({contextWindow}, {maxOutputTokens}) resolve to the literal
   string "null" when the catalog has no answer — both spell "unset" here. */
function str(v: string | undefined): string | null {
  if (v === undefined || v === "" || v === "null") return null;
  return v;
}

function num(v: string | undefined): number | null {
  const s = str(v);
  if (s === null) return null;
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** The goal cap: a whole number, `0` meaning no continuation; unset or
    unreadable is the default. Not `num()`, which reads 0 as unset. */
function goalCap(v: string | undefined): number {
  const s = str(v);
  const n = s === null ? NaN : Math.floor(Number(s));
  return Number.isFinite(n) && n >= 0 ? n : 25;
}

/* The background wait and its bounds. The minimum is never under a second (a
   wait shorter than a process takes to start backgrounds `ls`), the maximum
   never under the minimum, and the default sits between them. */
function backgroundWaits(env: NodeJS.ProcessEnv): Pick<AgentEnv, "backgroundAfterMs" | "backgroundMinMs" | "backgroundMaxMs"> {
  const min = Math.max(1_000, num(env.DAEDALUS_AGENT_BACKGROUND_MIN_MS) ?? 1_000);
  const max = Math.max(min, num(env.DAEDALUS_AGENT_BACKGROUND_MAX_MS) ?? 600_000);
  const after = Math.min(max, Math.max(min, num(env.DAEDALUS_AGENT_BACKGROUND_AFTER_MS) ?? 10_000));
  return { backgroundAfterMs: Math.floor(after), backgroundMinMs: Math.floor(min), backgroundMaxMs: Math.floor(max) };
}

/* A malformed map is treated as an absent one: the window falls back to the
   spawn model's single figure, which is what this replaced. A gauge is not
   worth failing a spawn over. */
function windows(v: string | undefined): AgentEnv["modelWindows"] {
  const s = str(v);
  if (s === null) return {};
  try {
    const raw: unknown = JSON.parse(s);
    if (!raw || typeof raw !== "object") return {};
    const out: AgentEnv["modelWindows"] = {};
    for (const [id, pair] of Object.entries(raw as Record<string, unknown>)) {
      if (!Array.isArray(pair)) continue;
      const [ctx, max] = pair;
      if (typeof ctx !== "number" || !Number.isFinite(ctx) || ctx <= 0) continue;
      out[id] = [ctx, typeof max === "number" && Number.isFinite(max) && max > 0 ? max : 0];
    }
    return out;
  } catch {
    return {};
  }
}

function modalities(v: string | undefined): AgentEnv["modelModalities"] {
  const s = str(v);
  if (s === null) return {};
  try {
    const raw: unknown = JSON.parse(s);
    if (!raw || typeof raw !== "object") return {};
    const out: AgentEnv["modelModalities"] = {};
    for (const [id, entry] of Object.entries(raw as Record<string, unknown>)) {
      const list = Array.isArray(entry) ? entry[2] : undefined;
      if (Array.isArray(list)) out[id] = list.filter((m): m is string => typeof m === "string");
    }
    return out;
  } catch {
    return {};
  }
}

/* The roles list, shaped like `windows()`'s contract: a malformed entry is a
   dropped entry, a malformed list an empty one. A role worth failing a spawn
   over is not one the harness would have shipped, and an unparsed table only
   costs the `task` tool an advert it should not have made. */
function roles(v: string | undefined): ModelRole[] {
  const s = str(v);
  if (s === null) return [];
  try {
    const raw: unknown = JSON.parse(s);
    if (!Array.isArray(raw)) return [];
    const out: ModelRole[] = [];
    for (const entry of raw) {
      if (!entry || typeof entry !== "object") continue;
      const e = entry as Record<string, unknown>;
      if (typeof e.id !== "string" || e.id === "") continue;
      out.push({
        id: e.id,
        label: typeof e.label === "string" && e.label !== "" ? e.label : e.id,
        description: typeof e.description === "string" ? e.description : "",
        model: typeof e.model === "string" ? e.model : "",
      });
    }
    return out;
  } catch {
    return [];
  }
}

/* A JSON array of ids, or a plain comma list for a hand-typed env. Anything
   that is not a non-empty string is dropped rather than failing the spawn. */
function modelList(v: string | undefined): string[] {
  const s = str(v);
  if (s === null) return [];
  let raw: unknown = null;
  if (s.trimStart().startsWith("[")) {
    try {
      raw = JSON.parse(s);
    } catch {
      return [];
    }
  }
  const items = Array.isArray(raw) ? raw : s.split(",");
  return items.filter((m): m is string => typeof m === "string").map((m) => m.trim()).filter(Boolean);
}

export function readEnv(env: NodeJS.ProcessEnv = process.env): AgentEnv {
  const model = str(env.DAEDALUS_AGENT_MODEL) ?? "";
  const effortRaw = str(env.DAEDALUS_AGENT_EFFORT);
  return {
    apiKey: str(env.DAEDALUS_AGENT_API_KEY),
    baseUrl: str(env.DAEDALUS_AGENT_BASE_URL),
    protocol: PROTOCOLS.find((p) => p === str(env.DAEDALUS_AGENT_PROTOCOL)) ?? "openai",
    model,
    smallModel: str(env.DAEDALUS_AGENT_SMALL_MODEL) ?? model,
    effort: EFFORTS.includes(effortRaw as Effort) ? (effortRaw as Effort) : null,
    contextWindow: num(env.DAEDALUS_AGENT_CONTEXT_WINDOW),
    maxOutputTokens: num(env.DAEDALUS_AGENT_MAX_OUTPUT_TOKENS),
    modelWindows: windows(env.DAEDALUS_AGENT_MODEL_WINDOWS),
    modelModalities: modalities(env.DAEDALUS_AGENT_MODEL_WINDOWS),
    modelRoles: roles(env.DAEDALUS_AGENT_MODEL_ROLES),
    models: modelList(env.DAEDALUS_AGENT_MODELS),
    personaFile: str(env.DAEDALUS_AGENT_PERSONA_FILE),
    modelPromptsFile: str(env.DAEDALUS_AGENT_MODEL_PROMPTS_FILE),
    projectInstructions: !["0", "false", "off"].includes(
      (str(env.DAEDALUS_AGENT_PROJECT_INSTRUCTIONS) ?? "").toLowerCase(),
    ),
    promptCacheKey: !["0", "false", "off"].includes(
      (str(env.DAEDALUS_AGENT_PROMPT_CACHE_KEY) ?? "").toLowerCase(),
    ),
    holdOnError: !["0", "false", "off"].includes(
      (str(env.DAEDALUS_AGENT_HOLD_ON_ERROR) ?? "").toLowerCase(),
    ),
    autoTitle: !["0", "false", "off"].includes((str(env.DAEDALUS_AGENT_TITLES) ?? "").toLowerCase()),
    codeMode: ["1", "true", "on"].includes((str(env.DAEDALUS_AGENT_CODE_MODE) ?? "").toLowerCase()),
    subagents: (["harness", "off", "local"] as const).find((v) => v === str(env.DAEDALUS_AGENT_SUBAGENTS)) ?? "local",
    goalMaxIterations: goalCap(env.DAEDALUS_AGENT_GOAL_MAX_ITERATIONS),
    backgroundShell: !["0", "false", "off"].includes(
      (str(env.DAEDALUS_AGENT_BACKGROUND_SHELL) ?? "").toLowerCase(),
    ),
    backgroundWake: !["0", "false", "off"].includes(
      (str(env.DAEDALUS_AGENT_BACKGROUND_WAKE) ?? "").toLowerCase(),
    ),
    ...backgroundWaits(env),
    home: str(env.DAEDALUS_AGENT_HOME) ?? join(homedir(), ".daedalus-agent"),
  };
}
