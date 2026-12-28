import { randomUUID } from "node:crypto";
import { sandbox, type Handle, type SpawnSpec } from "./sandbox/index.js";
import { performance } from "node:perf_hooks";
import { Readable, Writable } from "node:stream";
import * as acp from "./acp.js";
import { CommandWatch, type LongCommand } from "./command-watch.js";
import { DecodeClock, generationFromMeta, isModelOutput, spendFromError } from "./decode-clock.js";
import { claudePauseSettings, setPauseGate } from "./pause-hooks.js";
import { profileSupports, type Profile } from "./profiles.js";
import type { Project } from "./projects.js";
import { mentionLinks } from "./mentions.js";
import { attachmentBlocks } from "./attachment-blocks.js";
import type { PersonaSpawn } from "./personas.js";
import { getAgent, resolveSpawn, usesPersonaEnv, type AgentDef, type PersonaVia } from "./registry.js";
import { lastSystemPromptAdvertised, systemPromptAdvertised } from "./agent-capabilities.js";
import { listModelRoles } from "./model-roles.js";
import type {
  AsyncTaskState,
  AttachmentRef,
  AutoAnswer,
  AutonomyAnswer,
  BackgroundShell,
  CallsVia,
  CompactReply,
  GoalAction,
  HistoryLost,
  QueuedMessage,
  ConfigNoticeChange,
  RestoreState,
  SessionUpdate,
  StagedConfig,
  ThreadEvent,
  ThreadGoal,
  ThreadHold,
  SessionFailure,
  ThreadRetry,
  TurnGeneration,
  WireError,
} from "./protocol.js";
import { optionFor, stanceFor, type AutonomyPolicy } from "./autonomy.js";
import type { Peer } from "./sessions.js";
import { WEB_SEARCH_SERVER_NAME } from "./websearch.js";
import { AGENTS_SERVER_NAME, INBOX_SERVER_NAME, PLAN_SERVER_NAME } from "./workflows/types.js";
import type { BuiltinToolOverrides } from "./db/schema.js";
import type { AcpConnection, ConnectionRoute } from "./acp-connection.js";
import type { OrphanPrompt, SavedSession, WireLedger } from "./adopt-state.js";
import type { Waiting } from "./push-ask.js";
import { OPENCODE_CHILD_UPDATE_METHODS, translateOpencodeChildUpdate } from "./subagent-update.js";
import { thrownMessage } from "./thrown.js";

/**
 * The ACP client, server-side.
 *
 * This is the half of the harness that speaks the protocol. One bridge per agent
 * process: it runs the handshake, owns the session, and turns everything the
 * agent says into the Daedalus events in protocol.ts. Nothing downstream —
 * neither the SessionManager nor the browser — sees a JSON-RPC frame.
 *
 * It used to be in the browser (`client/src/lib/acp.ts`), which forced the
 * server to arbitrate a protocol it did not speak: rewriting request ids so N
 * sockets could impersonate one ACP client. With one client here, N sockets are
 * just subscribers.
 */

/** Long enough for a cold agent to boot and answer `session/new`; short enough
    that a wedged one does not hold an HTTP request open forever. Same ceiling
    the probe uses, for the same reason. 25 s was measured too short: a cold
    claude-agent-acp on a loaded box takes ~5 s to answer `initialize` and
    ~6-10 s more for `session/new` (its SDK init, plus a `claude auth status`
    probe that alone can hit its own 5 s cap), before any restore requests. */
export const HANDSHAKE_TIMEOUT_MS = 60_000;

/**
 * Start an agent process. Both callers — a thread's bridge and the throwaway
 * one the options probe spawns — build the same child, from the same three
 * inputs, so this is the one place that knows how.
 */
export async function spawnAgent(
  profile: Profile,
  agentId: string,
  project: Project,
  model?: string,
  effort?: string,
  /** The thread this process answers for, when there is one. It is what puts
      the child's gateway URL under `/gw/<key>/s/<id>/…`, so the endpoint,
      credentials and model behind it stay the harness's to change while the
      process runs. The probe has no thread and passes nothing. */
  sessionId?: string,
  /** The thread's persona, for an agent that takes one through its env
      (`resolveAgentSpawn` decides which spawn does). A `_meta` agent's persona
      travels in the handshake instead (`sessionMeta`), and the probe has no
      thread and passes nothing. */
  persona?: PersonaSpawn,
  /** No human in front of this thread — a workflow step, a scheduled run. The
      harness's own runtime holds a failed turn at its step boundary and waits
      to be told what model to try instead; with nobody at a config menu that
      wait never ends, and a run that would have failed and reported blocks
      forever instead. Fail fast there. Meaningless to every other runtime,
      which reads none of these vars. */
  unattended?: boolean,
): Promise<Handle> {
  return spawnProcess(await resolveAgentSpawn(profile, agentId, project, model, effort, sessionId, persona, unattended));
}

export type { SpawnSpec };

/** `resolveAgentSpawn`'s answer: the spawn, plus one fact about it the bridge
    has to know and the process cannot say — whether the thread's persona was
    placed in the env. A `SpawnSpec` structurally, so the pool and the prewarm
    key it as before (`personaInEnv` changes the env, which the key reads). */
export interface ResolvedSpawn extends SpawnSpec {
  /** The persona went into the env (`{personaPrompt}`/`{personaFile}`), so the
      handshake must not say it again. False for a `_meta` door, for an
      `"acp-system-prompt"` runtime measured to advertise `systemPrompt`, and
      for a spawn with no persona at all. */
  personaInEnv: boolean;
}

/**
 * Whether this spawn's persona goes through the env. The `"env"` door always;
 * the `"acp-system-prompt"` door only as the fallback — a template that names
 * a placeholder and a runtime whose last measured `initialize` did not
 * advertise `systemPrompt` (`agent-capabilities.ts`; never measured reads as
 * not advertised). The env is fixed before the handshake can answer, so this
 * is the one reading a spawn can honestly take; the bridge reads the live
 * answer afterwards and sends `systemPrompt` only where the env said nothing.
 */
export function personaGoesInEnv(agent: AgentDef): boolean {
  if (agent.personaVia === "env") return true;
  if (agent.personaVia !== "acp-system-prompt") return false;
  return usesPersonaEnv(agent) && !lastSystemPromptAdvertised(agent.id);
}

/** Spawn the process a spec describes — the one place an agent is started, via the sandbox. */
export function spawnProcess(spec: SpawnSpec): Promise<Handle> {
  return sandbox.spawn(spec);
}

/** `spawnAgent` without the spawn: the command, args, env and cwd it would
    use. Split out so the pool can key a process on it (`AcpPool.key`) and a
    shared runtime's env can be moved into the session instead. */
export async function resolveAgentSpawn(
  profile: Profile,
  agentId: string,
  project: Project,
  model?: string,
  effort?: string,
  sessionId?: string,
  persona?: PersonaSpawn,
  unattended?: boolean,
  /** The thread's role → model assignment (`sessions.helper_models`), read off
      the session by the caller — `resolveSpawn` is synchronous and cannot query.
      Absent for the probe, which has no thread. */
  helperModels?: { role: string; model: string }[],
  /** How this spawn delegates (`AgentDef.requiredMcp` / the `agents` server the
      caller resolved for it): `"harness"` when the thread actually has that
      server, `"off"` for a child, absent when it has neither. Decided by the
      caller because only it knows the server list. */
  subagents?: "harness" | "off",
): Promise<ResolvedSpawn> {
  const agent = await getAgent(agentId);
  if (!agent) throw new Error(`unknown agent: ${agentId}`);
  if (!profileSupports(profile, agentId)) {
    throw new Error(`profile "${profile.name}" is not configured for ${agentId}`);
  }
  // Skills/commands are NOT materialized here: what belongs in the cwd is the
  // union across the project's live threads, which only the SessionManager
  // knows (`materializeFor`). The probe writes the project's own set itself.
  /* The role vocabulary and the thread's role → model map, read here because
     `resolveSpawn` is synchronous (it is also called by `checkInstalled` and the
     probes, which spawn nothing a role would reach). Only the daedalus runtime's
     env names it, and this is the one path that spawns it for real. */
  const personaInEnv = persona !== undefined && personaGoesInEnv(agent);
  const { command, args, env, cwd } = resolveSpawn(
    agent,
    profile,
    project,
    model,
    effort,
    sessionId,
    personaInEnv ? persona : undefined,
    await listModelRoles(),
    helperModels,
    subagents,
  );
  if (unattended) env.DAEDALUS_AGENT_HOLD_ON_ERROR = "0";
  return { command, args, env, cwd, personaInEnv };
}

/** The spawn-instruction doors the bridge itself opens — every `PersonaVia`
    but `"env"`, which `resolveSpawn` served before the process existed. */
export type BridgePersonaVia = Exclude<PersonaVia, "env">;

/** What a session request carries for the thread's persona, by door. */
export interface PersonaRequestFields {
  /** ACP's own `systemPrompt`, present only for the `"acp-system-prompt"` door
      on a runtime whose live `initialize` advertised it. Spread into the
      request beside `cwd`/`mcpServers`. */
  systemPrompt?: acp.SystemPrompt;
  /** The persona's share of `_meta` — `jetbrains.air.customInstructions`,
      `systemPrompt.append` or `antigravity.systemPrompt.append` — empty when it
      rides `systemPrompt` or the env. */
  meta: Record<string, unknown>;
  /** A row naming a door the runtime never advertised is rules going nowhere;
      worth one line in the log rather than none. */
  warn?: string;
}

/** What the `"antigravity-meta"` door says first. agy keeps every distinct
    append a session was ever sent, so after a rules change the old text is
    still in the prompt; this line is what makes the newest one win. Constant,
    because agy keeps one copy of a text it already has and a revive resends it. */
export const ANTIGRAVITY_PERSONA_LEAD =
  "These are the current harness instructions. They replace every earlier version of them in this conversation.";

/**
 * Place the persona on a session request, through exactly one door.
 *
 * `"acp-system-prompt"` is the spec's: `systemPrompt {mode: "append", content}`
 * — `append` because every runtime advertising the capability supports it
 * (`SessionSystemPromptCapabilities.mode` lists the *extra* modes, and an
 * `override` would make the harness responsible for the runtime's own tool
 * guidance), `text` content because that is the one block type the spec lets a
 * client send. Sent **only when `sessionCapabilities.systemPrompt` is
 * advertised**; the spec forbids it otherwise, and the fallback is the AIR
 * `customInstructions` key — harmless to a runtime that ignores it, which is
 * what the `"air-meta"` door already relied on. A persona already placed in
 * the env (`personaInEnv`: the `"env"` fallback of a runtime measured not to
 * advertise `systemPrompt` before it spawned) is said by no door here, because
 * claude-agent-acp joins `systemPrompt` and `customInstructions` into one text
 * and codex-acp appends over `developer_instructions`: two doors is the text
 * said twice.
 *
 * Pure, so the test can assert the one rule that matters — `systemPrompt` is
 * emitted when advertised and never otherwise — without a process.
 */
export function personaRequestFields(
  persona: PersonaSpawn | undefined,
  personaVia: BridgePersonaVia | undefined,
  personaInEnv: boolean,
  capabilities: acp.AgentCapabilities,
): PersonaRequestFields {
  if (!persona || personaInEnv) return { meta: {} };
  const airCapabilities = ((): readonly unknown[] => {
    const meta = capabilities._meta as { jetbrains?: { air?: { capabilities?: unknown } } } | null | undefined;
    const caps = meta?.jetbrains?.air?.capabilities;
    return Array.isArray(caps) ? caps : [];
  })();
  /* Sent regardless — an agent that ignores the key loses nothing — and the
     warn only when the runtime never advertised the key. */
  const air = (warn: string): PersonaRequestFields => ({
    meta: { jetbrains: { air: { customInstructions: persona.prompt } } },
    ...(airCapabilities.includes("customInstructions") ? {} : { warn }),
  });
  if (personaVia === "acp-system-prompt") {
    if (systemPromptAdvertised(capabilities)) {
      return { systemPrompt: { mode: "append", content: [{ type: "text", text: persona.prompt }] }, meta: {} };
    }
    return air("agent did not advertise sessionCapabilities.systemPrompt; falling back to AIR customInstructions, which it did not advertise either — this thread's rules may not reach it");
  }
  if (personaVia === "air-meta") {
    return air("agent did not advertise AIR customInstructions; this thread's rules may not reach it");
  }
  if (personaVia === "antigravity-meta") {
    const agy = (capabilities._meta as { antigravity?: { systemPrompt?: { append?: unknown } } } | null | undefined)?.antigravity;
    return {
      meta: { antigravity: { systemPrompt: { append: `${ANTIGRAVITY_PERSONA_LEAD}\n\n${persona.prompt}` } } },
      ...(agy?.systemPrompt?.append === true
        ? {}
        : { warn: "agent did not advertise _meta.antigravity.systemPrompt.append; this thread's rules may not reach it" }),
    };
  }
  return { meta: { systemPrompt: { append: persona.prompt } } };
}

/**
 * Whether a permission request is about one of the harness's own servers, on a
 * runtime that takes no allow rule over ACP (`BuiltinToolOverrides.via`
 * `"acp-permission"`). `servers` is the set the allow rule covers elsewhere:
 * `harness`, `knowledge` and the user's own servers are not in it and ask.
 * Read off the row, so no vendor's tool name is spelled here.
 */
export function asksForOwnServer(
  request: Pick<acp.RequestPermissionRequest, "toolCall">,
  builtin: BuiltinToolOverrides | null | undefined,
  servers: ReadonlySet<string>,
): boolean {
  const call = builtin?.via === "acp-permission" ? builtin.mcpCall : undefined;
  const asked = request.toolCall as { name?: unknown; rawInput?: unknown } | undefined;
  if (!call || asked?.name !== call.name) return false;
  const server = (asked.rawInput as Record<string, unknown> | null | undefined)?.[call.server];
  return typeof server === "string" && servers.has(server);
}

/** The one line the log gets per handshake request saying which door the
    persona took — the positive half of `PersonaRequestFields.warn`, so a
    runtime that advertised `systemPrompt` is as visible as one that did not. */
export function describePersonaDoor(fields: PersonaRequestFields, personaInEnv: boolean): string {
  if (fields.systemPrompt) {
    const chars = fields.systemPrompt.content.reduce((n, block) => n + (block.type === "text" ? block.text.length : 0), 0);
    return `systemPrompt (mode ${fields.systemPrompt.mode}, ${chars} chars)`;
  }
  if (personaInEnv) return "env (placed in the spawn env; nothing on the request)";
  const meta = fields.meta as { jetbrains?: unknown; systemPrompt?: unknown; antigravity?: unknown };
  if (meta.antigravity) return "_meta.antigravity.systemPrompt.append";
  if (meta.jetbrains) return "AIR _meta.jetbrains.air.customInstructions";
  if (meta.systemPrompt) return "_meta.systemPrompt (acp-meta)";
  return "none";
}

/** The session updates the SDK's `SessionUpdate` union does not carry:
    protocol.ts's own variants (the draft subagent pair, the AIR async-task
    lifecycle, `_daedalus/*`). What `SESSION_UPDATE_EXT_METHOD` delivers. */
export type ExtensionSessionUpdate = Exclude<SessionUpdate, acp.SessionUpdate>;

/** A `session/update` whose tag the SDK does not know, re-addressed by
    `agentStream` to `SESSION_UPDATE_EXT_METHOD` and parsed by
    `parseSessionNotification` — the genuinely foreign half of what a route's
    `onUpdate` takes. */
export interface ExtensionSessionNotification {
  sessionId: string;
  update: ExtensionSessionUpdate;
  _meta?: Record<string, unknown> | null;
}

/** What a route's `onUpdate` takes: the SDK's own notification off the typed
    `session/update` handler, or a foreign one off the extension method. */
export type SessionNotification = acp.SessionNotification | ExtensionSessionNotification;

/* The fifth bargain, and the one that decides whether a *dynamic workflow* is
   legible. Claude Code runs one as a background task that outlives the turn,
   and streams its shape — phases, and per agent a label, a state, a model,
   tokens, a tool count and the tool it is on — as `workflow_progress` on the
   SDK's `task_progress`. claude-agent-acp republishes that as the
   `async_task_*` updates below, but its whole async-task runtime is inert
   unless the client advertises this, so unclaimed the harness sees none of it.
   What it saw instead was the run's `journal.jsonl` (tasks.ts still tails it):
   `started`/`result` lines keyed by an agent hash, which is why a native run
   drew as a row of anonymous dots. The terminal snapshot beside the run holds
   the full shape but is not written until the run ends, so the stream is the
   only live source.

   The shape is the JetBrains AIR extension's, spelled exactly as
   `clientSupportsAirCapability` reads it — a version and a list of capability
   names, under `_meta.jetbrains.air`. Declared here as a constant because
   none of it is in the SDK's types (`_meta` is free-form).

   Requires the adapter's `workflow_progress` passthrough (`pnpm patch:acp`).
   Without the patch this still earns the run's name, live token and tool
   counts and its terminal state — everything except the per-agent tree.

   Declaring AIR at all is a bargain with both adapters, not one: each reads
   the key and from then on speaks to us as it speaks to JetBrains, which
   takes things away as well as giving them. What each name below buys:

   - `terminal_output_delta` (a sibling of `jetbrains`, not one of its
     capabilities). An AIR client gets a command's output ONLY as
     `_meta.terminal_output_delta` chunks, and only if it says it takes them —
     unclaimed, codex sends a Bash step with no output at all and Claude Code
     draws no terminal. The adapters spell it at the top of `_meta`.
   - `asyncTasks` — the background-task lifecycle above.
   - `nativeSubagentSessions` — the AIR spelling of the `subagents: {}`
     opt-in below. Released SDKs may strip the draft `clientCapabilities.subagents`
     field on the way out, and both adapters accept this as the same signal,
     so a child keeps its own session whichever one survives. Both are sent.
   - `sessionFailure` — a warning or a failed turn arrives as a typed record
     (`protocol.ts` `SessionFailure`) instead of a `Warning:` text chunk, a
     JSON-RPC error or `_meta.codex.error`. On a `session_info_update` it is
     an ordinary update and passes through untouched; on the prompt's answer
     it rides `turn_ended.failure` (`settleTurn`).
   - `recommendedValue` — the model and effort selectors name the value the
     runtime recommends, and Claude Code replaces its ambiguous `default` row
     with concrete values. Read by the client; nothing here.
   - `planContentDelta` — codex streams a markdown plan as appended text on
     `plan_update` rather than a whole snapshot per beat. The client appends. */
const AIR_META = {
  terminal_output_delta: true,
  jetbrains: {
    air: {
      version: 1,
      capabilities: ["asyncTasks", "nativeSubagentSessions", "sessionFailure", "recommendedValue", "planContentDelta"],
    },
  },
} as const;

/** Read the AIR failure record off a `session/prompt` answer's `_meta`, or
    undefined when there is none or it is malformed. A record that fails the
    shape is dropped rather than repaired: every field is the adapter's, and a
    half-record drawn as a failure is worse than the turn's plain ending. */
export function parseSessionFailure(meta: unknown): SessionFailure | undefined {
  const raw = (meta as { jetbrains?: { air?: { sessionFailure?: unknown } } } | null | undefined)
    ?.jetbrains?.air?.sessionFailure;
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || !r.id) return undefined;
  if (typeof r.revision !== "number" || !Number.isInteger(r.revision) || r.revision < 1) return undefined;
  if (r.severity !== "warning" && r.severity !== "error") return undefined;
  if (typeof r.title !== "string") return undefined;
  if (!Array.isArray(r.actions) || !r.actions.every((a) => typeof a === "string")) return undefined;
  return {
    id: r.id,
    revision: r.revision,
    category: typeof r.category === "string" ? r.category : "unknown",
    severity: r.severity,
    title: r.title,
    ...(typeof r.details === "string" ? { details: r.details } : {}),
    actions: r.actions as string[],
  };
}

/* The AIR goal extension (v1): a long-running objective the runtime keeps
   working toward across turns. Advertised at `initialize` as
   `_meta.jetbrains.air.goal = {version, controlMethod, actions}` — top-level
   `_meta`, beside `steering` — and reported as a `session_info_update` whose
   `_meta.jetbrains.air.goal` is a snapshot, or null when the goal is gone. */
export const GOAL_METHOD = "_session/goal";
/** The longest objective `set` sends: codex-acp's own cap on `/goal` text,
    applied to every runtime so one is never refused where another is not. */
export const GOAL_OBJECTIVE_MAX = 4_000;
const GOAL_ACTIONS: readonly GoalAction[] = ["set", "pause", "resume", "clear"];
const GOAL_STATUSES: readonly ThreadGoal["status"][] = ["active", "paused", "blocked", "complete", "limited"];
/** The words `/goal` reads as a control rather than an objective — Codex
    lowercases before matching, so they are refused in any case. */
const GOAL_KEYWORDS = new Set(["clear", "pause", "resume"]);

/** `_meta.jetbrains.air.goal`, and whether the key is there at all — a
    snapshot of `null` (cleared) and no snapshot are different statements. */
function airGoal(meta: unknown): { present: boolean; value: unknown } {
  const air = (meta as { jetbrains?: { air?: unknown } } | null | undefined)?.jetbrains?.air;
  if (!air || typeof air !== "object" || !("goal" in air)) return { present: false, value: undefined };
  return { present: true, value: (air as { goal?: unknown }).goal };
}

/** The goal actions an `initialize` answer's `_meta` offers, in the union's
    order. Empty unless the block names `_session/goal` as its control method
    (and is version 1 when it says): a door we do not know how to knock on is
    no door. Unknown action names are dropped. */
export function parseGoalActions(meta: unknown): GoalAction[] {
  const { value } = airGoal(meta);
  if (!value || typeof value !== "object") return [];
  const r = value as Record<string, unknown>;
  if (r.controlMethod !== GOAL_METHOD) return [];
  if (r.version !== undefined && r.version !== 1) return [];
  if (!Array.isArray(r.actions)) return [];
  const listed = r.actions as unknown[];
  return GOAL_ACTIONS.filter((action) => listed.includes(action));
}

/** A time the runtime reported, as epoch ms. Codex already converts its
    seconds; Claude's `set_at` is the CLI's `Date.now()`. A value too small to
    be a millisecond timestamp (before 2001) is read as seconds. */
function goalEpochMs(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  return Math.round(value < 1e12 ? value * 1000 : value);
}

function goalCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * A `session_info_update`'s goal, normalized into `ThreadGoal`. `undefined`
 * = the update says nothing about a goal (or says it malformed, which is
 * dropped rather than repaired — the same bargain `parseSessionFailure`
 * makes); `null` = the goal is cleared. Keys come out in one order, so two
 * readings of the same snapshot compare equal (`sameGoal`).
 */
export function parseGoalSnapshot(meta: unknown): ThreadGoal | null | undefined {
  const { present, value } = airGoal(meta);
  if (!present) return undefined;
  if (value === null) return null;
  if (!value || typeof value !== "object") return undefined;
  const r = value as Record<string, unknown>;
  if (r.controlMethod !== undefined && r.controlMethod !== GOAL_METHOD) return undefined;
  const objective = typeof r.objective === "string" ? r.objective.trim() : "";
  if (!objective) return undefined;
  const status = r.status as ThreadGoal["status"];
  if (!GOAL_STATUSES.includes(status)) return undefined;
  const iterations = goalCount(r.iterations);
  const tokensUsed = goalCount(r.tokensUsed);
  const timeUsedSeconds = goalCount(r.timeUsedSeconds);
  const createdAt = goalEpochMs(r.createdAt);
  const updatedAt = goalEpochMs(r.updatedAt);
  return {
    objective,
    status,
    ...(iterations !== undefined ? { iterations: Math.floor(iterations) } : {}),
    ...(typeof r.lastReason === "string" || r.lastReason === null ? { lastReason: r.lastReason } : {}),
    ...(r.tokenBudget === null || goalCount(r.tokenBudget) !== undefined ? { tokenBudget: r.tokenBudget as number | null } : {}),
    ...(tokensUsed !== undefined ? { tokensUsed } : {}),
    ...(timeUsedSeconds !== undefined ? { timeUsedSeconds } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

/** Whether two goal readings say the same thing; absent and null are both
    "no goal". Exact on normalized snapshots (`parseGoalSnapshot`'s key order). */
export function sameGoal(a: ThreadGoal | null | undefined, b: ThreadGoal | null | undefined): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/** Where a goal action goes. `set` and `resume` start work, so they are a
    message through the harness's prompt door; so are `pause` and `clear` on
    a thread with no turn running. Only into a running turn is `pause`/`clear`
    the control method itself. */
export type GoalPlan = { via: "prompt"; text: string } | { via: "request"; action: "pause" | "clear" };

/** How long the direct `_session/goal` request is waited on before the reply
    gives up on it. Never cancelled when it does: `$/cancel_request` could take
    back the very pause it carried, and the outcome is the next snapshot anyway. */
export const GOAL_REQUEST_TIMEOUT_MS = 10_000;

/**
 * The gate in front of every goal action: refuses one the runtime did not list
 * (`offered`, from `parseGoalActions`), and a `set` with no objective, one
 * past `GOAL_OBJECTIVE_MAX`, or one that is a control word (`/goal clear`
 * would clear rather than set). Throws with the reason; never asks the agent.
 *
 * `turnRunning` (a prompt of ours in flight) is what sends `pause`/`clear`
 * direct. On an idle thread they are a `/goal` message too, because a runtime
 * may answer an idle control request with a turn of its own: claude-agent-acp
 * 0.108's handler steers `/goal clear` and, refused for want of a turn, awaits
 * a whole `session/prompt` of its own (`dist/v1/acp-agent.js:1424`) — one
 * the harness never counted, journaled a start for, or settled.
 */
export function planGoalAction(
  offered: readonly GoalAction[],
  action: unknown,
  objective?: unknown,
  turnRunning = false,
): GoalPlan {
  if (!GOAL_ACTIONS.includes(action as GoalAction)) {
    throw new Error(`"${String(action)}" is not a goal action — it is one of set, pause, resume or clear`);
  }
  const asked = action as GoalAction;
  if (!offered.includes(asked)) {
    throw new Error(
      offered.length
        ? `this agent's goals can be asked to ${offered.join(", ")} — not to ${asked}`
        : "this agent does not take goals",
    );
  }
  if (asked === "set") {
    const text = typeof objective === "string" ? objective.trim() : "";
    if (!text) throw new Error("a goal needs an objective");
    if (text.length > GOAL_OBJECTIVE_MAX) {
      throw new Error(`a goal's objective is at most ${GOAL_OBJECTIVE_MAX} characters — this one is ${text.length}`);
    }
    if (GOAL_KEYWORDS.has(text.toLowerCase())) {
      throw new Error(`"${text}" is a goal command, not an objective — say what the goal is`);
    }
    return { via: "prompt", text: `/goal ${text}` };
  }
  if (asked === "resume") return { via: "prompt", text: "/goal resume" };
  return turnRunning ? { via: "request", action: asked } : { via: "prompt", text: `/goal ${asked}` };
}

/** Whether a message is a `/goal …` command — whose whole text both runtimes
    read as the objective, so nothing may be appended to it on the way out. */
export function isGoalCommand(text: string): boolean {
  return /^\/goal(?:\s|$)/.test(text);
}

/* The harness's own pause pair, spelled the same in `agent/src/app.ts`. ACP
   has no pause — `session/cancel` is the one interruption and it throws the
   step away — so this exists only for a runtime that owns its loop and can
   hold at a step boundary. Advertised by the agent at the handshake, under
   the `_meta` the spec reserves for exactly this, and offered to the browser
   through `session_config.canPause`. */
const PAUSE_METHOD = "_daedalus/session/pause";
/** The ACP steering extension: inject a message into the running turn. A
    runtime offers it as `InitializeResponse._meta.steering.supported`. */
const STEER_METHOD = "_session/steering";
const RESUME_METHOD = "_daedalus/session/resume";
const PAUSE_CAPABILITY = "daedalus/pause";
/** How much of a turn's closing prose `onTurnSettled` carries: the tail, which
    is where a question to the reader sits. */
const CLOSING_PROSE_CHARS = 2_000;
/* The one direction the pair never had. A pause is asked for from this end and
   answered in the same reply; a *hold* is taken at the other end — a turn that
   failed and is waiting to be told what model to try instead — so it can only
   arrive as a notification. Same capability, because the same runtimes can do
   both, and the same `paused` event out to the browser, carrying the reason. */
export const PAUSED_NOTIFICATION = "_daedalus/session/paused";
/* And the step before it: a turn that failed and is trying again on its own,
   which used to be a line on the agent's stderr and nothing else. The wait is
   seconds of a thread that looks alive and says nothing, and if the retries
   work the user never learns anything happened at all. Absolute and live-only
   for the same reasons the hold is — a retry that succeeded is not history. */
export const RETRY_NOTIFICATION = "_daedalus/session/retry";
/* Ask for the retry backoff a turn is waiting out to end now, ahead of its
   Retry-After clock. Advertised beside the pause capability and offered through
   `session_config.canRetryNow`. */
const RETRY_NOW_METHOD = "_daedalus/session/retry_now";
const RETRY_NOW_CAPABILITY = "daedalus/retry-now";
/* A person stopping one of the agent's backgrounded shell commands
   (`agent/src/background.ts`). Advertised beside the pause capability and
   offered through `session_config.canKillShell`; a runtime without it draws no
   cancel on a job row, because ACP itself has no per-job control. */
const KILL_SHELL_METHOD = "_daedalus/session/kill_shell";
const KILL_SHELL_CAPABILITY = "daedalus/kill-shell";
/* A person moving a running command to the background, spelled the same in
   `agent/src/background.ts`. The agent marks each call that can take it
   (`_meta.daedalus.canBackground` on the tool call), which is what a client
   draws the button from. */
const BACKGROUND_COMMAND_METHOD = "_daedalus/session/background_command";
const BACKGROUND_COMMAND_CAPABILITY = "daedalus/background-command";
/* The shell commands a person moved to the background
   (`agent/src/background.ts`). Absolute: `running` — how many are still going,
   which is background work on this thread — and `jobs`, those same jobs with
   their newest output, said again as they print (`BackgroundShell`). A job
   that ended with no turn open may ride here as `notice`, a
   `<task-notification>` the harness prompts the thread with
   (`BridgeHost.onBackgroundNotice`): ACP gives an agent no way to open a turn
   of its own, and the model was told to end its turn and wait for this. The
   agent sends none when its `DAEDALUS_AGENT_BACKGROUND_WAKE` is off; the
   notice is then a journaled `user_message_chunk` read next turn. */
export const BACKGROUND_SHELL_NOTIFICATION = "_daedalus/session/background_shell";

/* The harness's own compaction trigger, spelled the same in
   `agent/src/compaction.ts`. ACP *reports* compaction — `compaction_update`
   and `compaction_summary_chunk` are both in the schema and the bridge already
   claims them (`session: { compaction: {} }` below) — but it gives a client no
   way to ask for one: summarizing is the agent's decision alone. A runtime that
   owns its loop can take the request, so this is advertised beside the pause
   capability and offered through `session_config.canCompact`. */
const COMPACT_METHOD = "_daedalus/session/compact";
const COMPACT_CAPABILITY = "daedalus/compact";
/* A runtime whose goal continuation lives inside the `session/prompt` it
   answers (the Daedalus agent, `agent/src/goal.ts`). Its `active` goal with
   no prompt of ours in flight is a goal waiting for the next message, never
   work going on — so `goalWorking` does not read it as background. */
const GOAL_IN_PROMPT_CAPABILITY = "daedalus/goal-in-prompt";

export interface PausedParams {
  sessionId?: string;
  paused?: boolean;
  reason?: "user" | "error";
  message?: string;
  detail?: string;
}

export const parsePausedParams = (params: unknown): PausedParams => (params ?? {}) as PausedParams;

export interface BackgroundShellParams {
  sessionId?: string;
  running?: number;
  /** Absent from an agent that predates the list: that says nothing about
      which jobs run, never that none do. */
  jobs?: unknown;
  /** A `<task-notification>` to prompt the thread with. */
  notice?: unknown;
}

export const parseBackgroundShellParams = (params: unknown): BackgroundShellParams =>
  (params ?? {}) as BackgroundShellParams;

/** The agent's job list, kept to the fields the wire promises: a row without an
    id, a command or a start is dropped rather than drawn half-made. */
export function readBackgroundShells(jobs: unknown): BackgroundShell[] | null {
  if (!Array.isArray(jobs)) return null;
  return jobs.flatMap((raw): BackgroundShell[] => {
    if (!raw || typeof raw !== "object") return [];
    const job = raw as Record<string, unknown>;
    if (typeof job.id !== "string" || typeof job.command !== "string") return [];
    if (typeof job.startedAt !== "number" || !Number.isFinite(job.startedAt)) return [];
    return [{
      id: job.id,
      command: job.command,
      ...(typeof job.description === "string" && job.description.trim() ? { description: job.description } : {}),
      startedAt: job.startedAt,
      ...(typeof job.tail === "string" && job.tail ? { tail: job.tail } : {}),
      ...(typeof job.toolCallId === "string" && job.toolCallId ? { toolCallId: job.toolCallId } : {}),
    }];
  });
}

export interface RetryParams {
  sessionId?: string;
  attempt?: number | null;
  of?: number;
  delayMs?: number;
  message?: string;
  detail?: string;
}

export const parseRetryParams = (params: unknown): RetryParams => (params ?? {}) as RetryParams;

/**
 * The SDK's `acp.client()` installs a `session/update` router *ahead of every
 * handler* which validates each frame against the closed `SessionUpdate`
 * union and throws on anything else — the frame is logged and dropped before
 * a handler registered with its own parser gets a look. The harness speaks
 * more than the union: the draft subagent pair an older adapter still sends
 * (`subagent_spawned` / `subagent_state_update`), the AIR async-task lifecycle
 * (`async_task_*`, found by driving a dynamic workflow end to end after
 * `AIR_META` went in: every beat logged as unknown and dropped, the client
 * saw nothing), and its own `_daedalus/*` records (`_daedalus/subagent_usage`,
 * `_daedalus/model_call` — the workflow runner and our runtime emit them, the
 * server-built ones take the same path through `emit`).
 *
 * So the set of tags the SDK knows is read off the SDK's own published schema
 * at module load, and `agentStream` re-addresses ANY `session/update` whose
 * tag is not in it to `SESSION_UPDATE_EXT_METHOD`, where the SDK has nothing
 * to say about it and `acp-connection.ts` listens with
 * `parseSessionNotification` — and says the draft subagent pair an older
 * adapter still sends as `subagent_update` there (`subagent-update.ts`). A tag
 * in the union — `subagent_update` included, the harness's canonical subagent
 * shape — goes through the SDK untouched. An SDK release
 * that learns a tag moves it to the typed path by itself; one that drops a tag
 * moves it here, and neither is a code change. The agent runtime meets the
 * same closed schema from the other side (`agent/src/app.ts`); the one fact
 * behind both is written up once in docs/protocol.md ("The SDK seam").
 */
export const SESSION_UPDATE_EXT_METHOD = "_daedalus/session_update_ext";


/** Every `sessionUpdate` tag the SDK's `SessionUpdate` union carries, read off
    its published schema by the barrel (`acp.ts`, the one file that names the
    package). */
export const SDK_SESSION_UPDATE_TAGS: ReadonlySet<string> = acp.readSdkSessionUpdateTags();

/** The structural check the rerouted frames are parsed with: the shape the
    bridge itself relies on. An agent that sends something else is speaking a
    protocol this bridge does not, and the SDK's own answer to that (a logged
    error, the frame dropped) is the right one, so this throws the same way
    its parser would. */
export function parseSessionNotification(params: unknown): ExtensionSessionNotification {
  const p = params as Partial<ExtensionSessionNotification> | null;
  const tag = (p?.update as { sessionUpdate?: unknown } | undefined)?.sessionUpdate;
  if (!p || typeof p.sessionId !== "string" || typeof tag !== "string") {
    throw acp.RequestError.invalidParams("session/update: expected {sessionId, update.sessionUpdate}");
  }
  return p as ExtensionSessionNotification;
}

/** A `session/update` whose tag the SDK's union does not carry. Anything
    without a string tag is left to the SDK's parser, which refuses it. */
export const isForeignSessionUpdate = (message: acp.AnyMessage): boolean => {
  if (!("method" in message) || message.method !== acp.methods.client.session.update) return false;
  const tag = ((message.params as { update?: { sessionUpdate?: unknown } } | undefined)?.update)?.sessionUpdate;
  return typeof tag === "string" && !SDK_SESSION_UPDATE_TAGS.has(tag);
};

/**
 * The inbound rewrite `agentStream` applies to every frame, as a pure function
 * so it can be tested without a process: OpenCode 2's child extension becomes
 * `subagent_update` on `session/update` (a tag the SDK knows, so it stays on
 * the typed path), and any `session/update` the SDK would drop is re-addressed
 * to `SESSION_UPDATE_EXT_METHOD`. Everything else — a `subagent_update`
 * included — passes through untouched.
 */
export function rewriteInbound(message: acp.AnyMessage): acp.AnyMessage[] {
  const reroute = (frame: acp.AnyMessage): acp.AnyMessage =>
    isForeignSessionUpdate(frame) ? { ...frame, method: SESSION_UPDATE_EXT_METHOD } : frame;
  if ("method" in message && OPENCODE_CHILD_UPDATE_METHODS.has(message.method)) {
    return translateOpencodeChildUpdate(message.params).map((note) =>
      reroute({ jsonrpc: "2.0", method: acp.methods.client.session.update, params: note } as acp.AnyMessage),
    );
  }
  return [reroute(message)];
}

/**
 * Codex's "Model metadata for `…` not found. Defaulting to fallback metadata"
 * warning, in every shape codex-acp sends it: an ACP `notice` (its title) when
 * the client takes notices, an AIR `sessionFailure` record, and the old
 * "Warning: …" text chunk. Matched on the wording, which is what is stable
 * across builds — anything else a gateway agent warns about still gets through.
 */
function isFallbackModelMetadataWarning(update: Record<string, unknown>): boolean {
  let text = "";
  if (update.sessionUpdate === "notice") {
    if (typeof update.title === "string") text = update.title;
  } else if (update.sessionUpdate === "session_info_update") {
    text = parseSessionFailure(update._meta)?.title ?? "";
  } else if (update.sessionUpdate === "agent_message_chunk") {
    const content = update.content as Record<string, unknown> | undefined;
    if (content && typeof content.text === "string") text = content.text;
    else if (typeof update.text === "string") text = update.text;
  }
  return text.includes("not found. Defaulting to fallback metadata");
}

/**
 * What this client tells every agent it can do, at `initialize`. One literal
 * for every process, because a process is shared by every session on it
 * (`AcpConnection`).
 */
export const CLIENT_CAPABILITIES: acp.ClientCapabilities = {
  // The agent runs beside us with its own filesystem; there is nothing
  // for this end to serve.
  fs: { readTextFile: false, writeTextFile: false },
  // The config menu already renders boolean options; without advertising
  // this, agents are within spec to withhold `type: "boolean"` entries
  // entirely — codex hides its fast-mode toggle on exactly this check.
  // Same bargain, and the one whose absence is invisible: an agent that
  // compacts its context is *required* to keep `compaction_update` and
  // `compaction_summary_chunk` to itself unless the client claims this,
  // so without it a long thread silently loses its history mid-turn and
  // the transcript shows nothing at all. `{}` is the whole contract.
  session: {
    compaction: {},
    configOptions: { boolean: {} },
    // The ACP `notice` session update: advisory text — codex's warnings,
    // config warnings and deprecations — that an agent otherwise sends as a
    // `Warning:` text chunk in the assistant's own prose. Passed through like
    // any other update; the client draws it.
    notices: {},
  },
  // Same bargain for plans. ACP has two plan channels: the original
  // `plan` notification, and `plan_update`/`plan_removed`, which carry
  // markdown and file-backed plans as well as structured entries. An
  // agent only sends the second pair if the client says it can take
  // them, and `{}` means both — so without this a codex plan arrives as
  // nothing at all rather than as a plan we render badly.
  plan: {},
  // Same bargain a third time, and the highest-stakes one: without
  // form elicitation claude-agent-acp puts AskUserQuestion on the
  // session's disallowedTools — the model can't ask at all, not even
  // badly. Advertising it turns the tool back on and routes it (plus
  // MCP elicitations and codex's question bridge) to `park`.
  elicitation: { form: {}, url: {} },
  // And for logging in: an agent may only offer a `type: "terminal"` auth
  // method (its own invocation plus `args`, run in a PTY the person answers)
  // to a client that claims this — claude-agent-acp offers no login the
  // harness can drive without it. The status probe reads the methods and the
  // login routes run them (`agent-login.ts`); codex's device-code login rides
  // the `url` elicitation claimed above instead.
  auth: { terminal: true },
  // The fourth bargain, and the one that decides whether a subagent's
  // work is visible at all. Nothing in ACP v1 nests; the draft subagent
  // RFD (see protocol.ts `SubagentSpawned`) does, and an agent that
  // implements it — codex-acp from 1.7 — sends a child's transcript as
  // its own session only if the client claimed this. Unclaimed, the
  // same runtime folds the child into one lifecycle tool call with no
  // steps in it. `{}` is the whole contract here too.
  subagents: {},
  // claude-agent-acp's older, `_meta`-only version of the same thing: it
  // stamps every update a subagent produces with
  // `_meta.claudeCode.parentToolUseId`, but withholds the subagent's
  // prose and thinking — the part that says what it concluded — unless
  // the client says it can render a nested transcript. The rest is AIR's
  // (`AIR_META`, above).
  // OpenCode 2's version: a child's work on its own extension notification
  // (`translateOpencodeChildUpdate`). Unclaimed, it projects the child onto the
  // root session with no lifecycle at all — no spawn, no ending.
  _meta: { "subagent-transcript": true, "opencode/child-session-updates": true, ...AIR_META },
};

/** The ndJSON stream over a spawned agent's stdio. From here on the SDK owns
    stdout — a stray 'data' listener anywhere else silently steals its bytes.
    Inbound frames pass through one rewrite (`rewriteInbound`): a
    `session/update` whose tag the SDK does not know is re-addressed to
    `SESSION_UPDATE_EXT_METHOD` (see there). */
export function agentStream(
  proc: Handle,
  /** Id shifting and progress bookkeeping on the pipes (`adopt-state.ts`). */
  ledger?: WireLedger,
): acp.Stream {
  const stdout = Readable.toWeb(proc.stdout) as ReadableStream<Uint8Array>;
  const raw = acp.ndJsonStream(
    Writable.toWeb(proc.stdin) as WritableStream<Uint8Array>,
    // The line counter sees what the parser sees, so ledger.offset is in host lines.
    ledger ? stdout.pipeThrough(ledger.lines()) : stdout,
  );
  let stream = raw;
  if (ledger) {
    const out = ledger.outbound();
    void out.readable.pipeTo(raw.writable).catch(() => {});
    stream = { writable: out.writable, readable: raw.readable.pipeThrough(ledger.inbound()) };
  }
  const reroute = new TransformStream<acp.AnyMessage, acp.AnyMessage>({
    transform(message, controller) {
      for (const frame of rewriteInbound(message)) controller.enqueue(frame);
    },
  });
  return { writable: stream.writable, readable: stream.readable.pipeThrough(reroute) };
}

/** An agent request the agent is currently blocked on. Held here rather than in
    the journal because it is tied to the process's life, not the thread's: when
    the process goes, so does the question. A peer attaching later is sent
    whatever is still in this map, which is why replay needs no "skip the ones
    somebody already answered" filter — an answered request is simply gone. */
interface PendingRequest {
  requestId: string;
  kind: "permission" | "elicitation";
  /** Which tool call the question belongs to. The permission nests it under
      `toolCall`; the elicitation carries it flat. Either way it is what tells
      the other peers WHICH card the first answer just closed. */
  toolCallId?: string;
  /** The request itself, so a peer that attaches while the agent is still
      blocked can be handed the question rather than a dead thread. */
  payload: acp.RequestPermissionRequest | acp.CreateElicitationRequest;
  /** When the agent asked — what the cross-thread inbox (`GET /api/pending`)
      orders by. */
  askedAt: number;
  settle: (response: never) => void;
  /** The ask-timeout fallback for this request, when a policy armed one. Held
      on the entry rather than in a second map so `settle` — the ONE place a
      question ever leaves `pending`, whoever answered it — is also the one
      place the timer is cleared. A fallback that fired against an already
      answered request would emit a second `request_answered` for it. */
  timer?: ReturnType<typeof setTimeout>;
}

/** One event waiting on the running step: a steer's `turn_started`, or the
    `config_notice` for a setting changed mid-turn. */
interface HeldSteer {
  id: string;
  createdAt: number;
  event: ThreadEvent;
  origin: Peer | undefined;
}

/** A held entry as the queue row every peer draws it as. */
function steerRow({ id, createdAt, event }: HeldSteer): QueuedMessage {
  return {
    id,
    text: event.ev === "turn_started" || event.ev === "config_notice" ? event.text : "",
    ...(event.ev === "turn_started" && event.attachments ? { attachments: event.attachments } : {}),
    createdAt,
    steer: true as const,
    ...(event.ev === "config_notice" ? { setting: true as const } : {}),
  };
}

export interface BridgeHost {
  /** The thread this bridge serves. */
  readonly threadId: string;
  /** Journal (when the event is journaled) and fan out to every peer but
      `except` — which is how a peer avoids being told about its own action. */
  emit(event: ThreadEvent, except?: Peer): void;
  /** Peers that could still tell the user something themselves (`watchers`). */
  watcherCount(): number;
  /** Mark where this turn's stderr starts, so a failure is explained by its own
      output and not the previous turn's. */
  markTurnStderr(): void;
  /** Splice the agent's stderr into an error on its way out. "Internal error"
      is a code, not an explanation, and the explanation was only on stderr. */
  enrichError(error: WireError): WireError;
  /** Push hooks. Fired only when nobody is there to see the thread. */
  onPermissionRequest(ask: Waiting): void;
  onElicitationRequest(ask: Waiting): void;
  /** Apply an agent-authored session title to the thread row. */
  onSessionTitle(title: string): void;
  /** Prompt the thread with words nobody typed: a background shell job's
      `<task-notification>`, through the door a finished run's notice takes. */
  onBackgroundNotice(text: string): void;
  /** A command a person could move to the background has held its turn for
      `longCommandAfter` (`command-watch.ts`). `running` says whether it still does. */
  onLongCommand(command: LongCommand, running: () => boolean): void;
  /** How long that is, in milliseconds. */
  longCommandAfter(): Promise<number>;
  /** How this session answers a permission or an elicitation for the user, or
      null for the ordinary park-and-wait (`autonomy.ts`).

      Read at the top of `park()` on every request rather than captured as a
      BridgeOption at spawn, for two reasons. A policy is a property of the
      RUN, and a run outlives its process: a respawn — a profile change, a
      revive — rebuilds the bridge from the session row, and a policy that
      travelled in the handshake would be silently dropped there, turning an
      unattended run into one parked on a question nobody will answer. And it
      has to be lowerable under a running process: "cancel this run" and the
      dry-run switch both mean stop answering, now, without killing the agent
      mid-tool-call. Nothing about autonomy travels in the handshake at all —
      the agent is never told, which is the point. */
  autonomy(): AutonomyPolicy | null;
  /** The model's half of the attachment decision (delivery.ts) — the modalities
      the thread's current model declares, and whether its profile carries a
      catalog at all. A callback rather than a BridgeOption for the reason
      `autonomy` is one: both the profile and the model change on a running
      agent now, so a value captured at spawn would describe the wrong provider
      by the time a queued message drained. */
  deliveryContext(): Promise<{ modalities: string[] | undefined; hasCatalog: boolean }>;
  /** A parked question fell through to `askFallback` — nobody came. Counted on
      the session rather than the bridge (which dies with the process) because
      it is what makes a run `blocked` rather than merely finished: the state a
      person can act on, and deliberately distinct from a run that was refused
      something by policy and carried on to say so. */
  onAutonomyBlocked(): void;
  /** Is there something queued that should follow a turn that ended cleanly?
      Read in the same tick as `turn_ended` is emitted, so the event can say
      `continued` about a drain that has not happened yet. */
  hasQueued(): Promise<boolean>;
  /** The set of held steers changed (one was taken, or the step let them go),
      so the absolute `queue` event has to be said again — they are listed on
      it, flagged `steer`, until their `turn_started` lands. */
  onHeldSteersChanged(): void;
  /** The logical turn is over and `turn_ended` is journaled. `interrupted` =
      cancelled or failed, after which nothing should auto-follow; `continued`
      = `hasQueued()` said yes and the host is expected to drain now. The push
      hook lives behind this on the host's side, gated on both. */
  onTurnSettled(info: {
    error?: WireError;
    interrupted: boolean;
    continued: boolean;
    turnId: string;
    /** The words that opened the logical turn — the first prompt of it, since a
        steer joins a turn rather than opening one. A notification shows it as
        the "what was asked"; undefined when the turn had no prompt of ours. */
    promptText?: string;
    /** The thread's own prose after its last tool call — what the turn closed
        on, tail-capped. Absent when it closed on a tool call or said nothing. */
    reply?: string;
    /** The turn's total tokens, when the agent reported usage. */
    tokens?: number;
  }): void;
  /** A permission or elicitation parked for the user (not one the policy answered). */
  onParked?(kind: "permission" | "elicitation", requestId: string): void;
  /** The agent accepted a `session/new` or a `session/load`: this is the
      session the running process is on. `proven` says which — a load that
      answered is the strongest evidence an id can have (the agent found the
      transcript and read it back), while a fresh `session/new` id is one the
      agent holds in memory and may never flush. */
  /** Awaited: the id has to be *written down* before the handshake is over.
      A thread killed in the window between the agent minting a session and the
      row learning about it points at nothing, while the agent's rollout sits on
      disk with the whole conversation in it. */
  onAcpSessionId(acpSessionId: string, proven: boolean): void | Promise<void>;
  /** A turn has committed to the current session, so the agent has written it
      to its own store and a later `session/load` can find it.
      Until this fires the id is a promise, not a record: agents create the
      session in memory and flush their transcript lazily, so a process killed
      before its first turn (a server restart, a crash) leaves an id nothing can
      ever load. Such an id is still written down — see `acpSessionProvisional`;
      what this callback buys is the right to keep it against the next one. */
  onSessionDurable(): void;
  /** `session/load` was refused. The thread runs on a fresh session from here,
      but the id it failed on stays the thread's record of itself. */
  onHistoryLost(lost: HistoryLost): void;
  onSpawnStateChange(next: SpawnState): void;
  /** What waits for this thread's next turn, for a process that outlives the
      server (`SavedSession.staged`). */
  stagedConfig?(): StagedConfig | null;
}

/** The settings a thread's row records, as the agent last confirmed them. */
export interface SpawnState {
  model?: string;
  effort?: string;
  modeId?: string | null;
  /** Absolute, never a patch: what every other selector is set to, and the last
      value of the ones the current model does not offer. A delta would need a
      delete for a value that went back to its default, and there is nothing to
      gain from having one. */
  configChoices?: Record<string, string | boolean>;
}

export interface BridgeOptions {
  cwd: string;
  mcpServers: acp.McpServer[];
  /** Restore an existing conversation instead of starting one. `resume`: the
      journal already holds it, so ask for `session/resume` (no replay) where
      the agent offers it; `session/load` otherwise, and on a refusal. */
  load?: { acpSessionId: string; resume?: boolean };
  /** Take over a session that is already live on an adopted process, from what
      the previous server saved of it (`attachSession`). Outranks everything
      else here: no session request is sent and no setting is applied, because
      the session never stopped having them. */
  attach?: SavedSession;
  /** Settings a respawn has to put back once the new session exists. */
  restore?: RestoreState;
  /** Settings chosen on a draft, against the option set the agent last
      advertised. Applied right after `session/new`. */
  configChoices?: Record<string, string | boolean>;
  /** The permission mode chosen on a draft, out of the agent's probed `modes`.
      Applied after `session/new` through the same `session/set_mode` a live
      change uses — so `captureRestoreState` picks it up from the process and a
      later respawn puts it back, exactly as if the user had clicked it. An
      agent with no modes, or without the one asked for, ignores it. */
  modeId?: string;
  /** Every option value the thread's row holds (`sessions.config_choices`),
      those the agent is not offering right now included — see `choices`. */
  remembered?: Record<string, string | boolean>;
  /** The model and effort of a thread whose profile carries no catalog, to be
      put back over ACP rather than through the process env — see
      `applyAgentOwned`. Empty for a profile that owns the catalog: there these
      two ARE the env, and `resolveSpawn` has already placed them. */
  agentOwned?: { model?: string; effort?: string };
  /** The web-search MCP server is among this thread's servers — so whatever
      the runtime's own web tools are called, they are being replaced, and are
      switched off or the model keeps calling the originals instead of ours. */
  websearchViaMcp?: boolean;
  /** The harness's `agents` server is replacing the runtime's own hand-off
      tools — its orchestration tool and its subagent launcher — for the same
      reason and with the same allow rule. */
  workflowViaMcp?: boolean;
  /** The harness's `plan` server is this thread's todo list — the runtime's own
      is switched off beside it, or the plan lives in two places. */
  planViaMcp?: boolean;
  /** The harness's `inbox` server is linked: its one tool is allowed without a
      permission, or telling a person something would first have to ask them. */
  inboxViaMcp?: boolean;
  /** The thread's persona, for an agent whose `personaVia` is one of the
      bridge's doors (`BridgePersonaVia`) — see `personaRequestFields`.
      Undefined for an `"env"` agent and for a thread with no persona; an
      `"env"` agent's persona was placed by `resolveSpawn` before this process
      existed. */
  persona?: PersonaSpawn;
  /** Which door carries `persona`: `_meta.systemPrompt.append` (`"acp-meta"`),
      the AIR extension's `customInstructions` (`"air-meta"`), or ACP's own
      `systemPrompt` when the runtime advertises it (`"acp-system-prompt"`). */
  personaVia?: BridgePersonaVia;
  /** `persona` already went into the process env (`ResolvedSpawn.personaInEnv`):
      the `"acp-system-prompt"` door's env fallback. The handshake then says it
      through no door of its own, or it is said twice. */
  personaInEnv?: boolean;
  /** Which of the runtime's own tools the two flags above replace, and how it
      is told to switch them off (`AgentDef.builtinTools`). Null/absent — every
      runtime but claude-code today — means its built-ins stay on beside ours,
      which is all the harness can honestly do without a door to close them. */
  builtinTools?: BuiltinToolOverrides | null;
  /** When a mode change takes hold (`AgentDef.modeTakes`). */
  modeTakes?: "next-turn" | null;
  /** The thread's env, for a runtime whose process is shared
      (`AgentDef.sharedProcess: "acp-meta"`): the process was spawned without
      it, and it reaches this session's CLI through `_meta` (`sessionMeta`). */
  sessionEnv?: Record<string, string>;
  /** The profile opted out of Codex's fallback-metadata notice. True means the
      bridge drops the matching warning from the stream before it can be
      journaled or rendered — the profile has already pinned the model's
      numbers, and the nag (which only appears when the written catalog did not
      reach the running codex build) is noise the user chose not to see. */
  suppressModelMetadataWarning?: boolean;
  /** Where this thread's step hooks call, for a runtime whose pause is the
      harness's hooks (`AgentDef.pauseVia: "acp-meta"`, pause-hooks.ts). Its
      presence is what makes such a runtime pausable; absent, only a runtime
      that advertises its own pause is. */
  pauseHookUrl?: string;
  /** Which door this process's model calls come through (`model-calls/index.ts`
      `chooseDoor`), said on `session_config` so the panel can name it. */
  callsVia?: CallsVia;
}

export class AcpBridge implements ConnectionRoute {
  /** Resolves when the session exists and its settings have been applied. */
  readonly ready: Promise<void>;
  acpSessionId: string | null = null;
  modes: acp.SessionModeState | null = null;
  configOptions: acp.SessionConfigOption[] = [];
  /** The last value of every option this thread has had, by id (`choices`). */
  private remembered: Record<string, string | boolean>;
  /** What the handshake has said of the settings so far, null once it is over.
      A fresh session answers with the agent's defaults and the thread's own
      settings are put back one request at a time, so written as it arrived the
      row would lose them to a process that died in between. */
  private unsettled: SpawnState | null = {};
  /** Saved settings this process would not take, until `sayRefused`. By
      setting, because a restore and a replay may both ask for the same one. */
  private readonly refused = new Map<string, { label: ConfigNoticeLabel; text: string }>();
  agentCapabilities: acp.AgentCapabilities = {};
  /** Held at a step boundary by `pause()`. Cleared by `resume()`, by
      `cancel()` (the agent drops its pause with the turn), and with the
      process. Stated on `caught_up`, so an attaching peer draws the hold. */
  paused = false;
  /** Why it is held. `"user"` is the toggle; `"error"` is a turn that failed
      and is waiting for a model change — the turn is still open, so this is
      not a failure the transcript records, it is a state it draws. Null
      exactly when `paused` is false. */
  pausedReason: "user" | "error" | null = null;
  /** The failure a `"error"` hold is waiting on, in the `turn_ended` shape the
      client already knows how to draw and fold. */
  pausedError: WireError | null = null;
  /** When the current hold began — the clock the idle sweep reads, so a thread
      held with nobody reading it does not pin its process forever. */
  heldSince: number | null = null;
  /** The attempt the turn is retrying on, or null when it is not retrying.
      One step short of a hold and told the same way: absolute, live-only,
      stated on `caught_up` so a peer that attaches mid-backoff is not left
      watching a silent thread. Never journaled — a retry that worked is not
      something a replay should say again. */
  retry: ThreadRetry | null = null;
  readonly pending = new Map<string, PendingRequest>();
  /** The AIR async tasks this process launched, by task id, with the state the
      runtime last gave each one. A finished task keeps its terminal state rather
      than being dropped, so a late beat for it is recognised rather than taken
      for a run of its own.
      Today that is one kind of thing: a Claude Code dynamic workflow
      (`taskType: "workflow"`), which the CLI starts in the background and
      which **outlives the turn that launched it** — the prompt answers
      `end_turn` at "launched", and the run goes on for minutes after. So the
      turn is genuinely over and the thread is not: without this, every list
      that reads a thread says it is done while its workflow is still working.
      Read off the updates the bridge already forwards, never inferred from the
      turn — and it dies with the process, which is the honest answer for a run
      that dies with it (and what an attaching peer is told on `caught_up`). */
  private readonly backgroundTasks = new Map<string, AsyncTaskState>();
  /** The last `background` said to the peers, so a task's every beat does not
      re-render every list on every device. Absolute event, sent on change. */
  private backgroundSaid = false;
  /** The harness's own runs for this thread (an ask, a workflow) are still going
      — said by the runner, which is who knows. A run is not an AIR task, so the
      lifecycle above never sees it; without this the thread reads done the moment
      the turn that started the ask ends. */
  private runsActive = false;
  /** How many of the agent's backgrounded shell commands are still running
      (`BACKGROUND_SHELL_NOTIFICATION`, the Daedalus agent's). Work that holds
      the process — idle-retiring it would kill them — and, like the rest of
      this, it dies with the process. */
  private shellJobs = 0;
  /** Those jobs as the agent last listed them, with their newest output — what
      the `shells` event says, so a reader sees *what* is running and how far it
      has got rather than only that something is. Dies with the process. */
  private shells: BackgroundShell[] = [];
  private shellsSaid = "[]";

  private readonly host: BridgeHost;
  /** What the running turn's output speed is measured on (decode-clock.ts). */
  private readonly decode = new DecodeClock();
  private readonly commands = new CommandWatch(
    (command, running) => this.host.onLongCommand(command, running),
    () => this.host.longCommandAfter(),
  );
  /** The process this session is on — its own, or one shared with other
      threads (`AcpConnection`). */
  private readonly conn: AcpConnection;
  private readonly connection: acp.ClientConnection;
  /** Session ids that are this thread's without being its own: subagents
      (RFD), learned from their `subagent_update`. How a shared connection
      knows whose child a frame is. */
  private readonly children = new Set<string>();
  /** The id a `session/load`/`session/resume` is asking for, before the
      answer makes it `acpSessionId` — the replay arrives under it first. */
  private pendingSessionId: string | null = null;
  /** Prompts sent and not yet answered, so a close on a process that stays up
      (a shared one) can end their turns itself — nothing will reject them. */
  private readonly outstanding = new Set<{ text: string; done: boolean }>();
  /** The session's working directory — kept because an `@mention` in a prompt
      is resolved against it (see `mentions.ts`). */
  private readonly cwd: string;
  /** The session's MCP servers — kept for the same reason as `cwd`, and for a
      second one: `forkAt` opens a request of its own (`session/fork` is not
      `session/new`, so it cannot read `BridgeOptions` off the call site the
      way `newSession` does) and the forked session needs the same server list
      the original got, since ACP does not say a fork inherits it. */
  private readonly mcpServers: acp.McpServer[];
  /** The persona and its door — kept for `forkAt`, for the reason `mcpServers`
      is: the spec says a fork SHOULD carry the same `systemPrompt` the source
      session was given, and `forkAt` has no `BridgeOptions` to read it off. */
  private readonly persona: PersonaSpawn | undefined;
  private readonly personaVia: BridgePersonaVia | undefined;
  private readonly personaInEnv: boolean;
  /** Prompts the agent has not answered yet. A turn is over when this hits
      zero — NOT when the first prompt returns, or steering (a second prompt
      sent mid-turn) would clear the indicator while the agent is still
      working. */
  private inflight = 0;
  /** The answer that would have ended the turn but for a count still out —
      see `releaseJoin`. */
  private parkedSettle: Parameters<AcpBridge["settleTurn"]> | undefined;
  /** The runtime answers `_session/steering` (read off `initialize`). */
  private steering = false;
  /** The `_session/goal` actions the runtime advertised (read off
      `initialize`, `parseGoalActions`). Empty = no goals. */
  private goalActionsOffered: GoalAction[] = [];
  /** The newest goal this process reported, or undefined while it has said
      nothing. Kept through a `session/load` replay, where it is not said, and
      stated once the handshake ends (`sayGoal`). */
  private goalSeen: ThreadGoal | null | undefined;
  private turnStartedAt: number | null = null;
  private turnToolDurationMs = 0;
  /** The turn was adopted from a previous server: its tool time is unknown. */
  private toolTimeLost = false;
  private toolWindowStartedAt: number | null = null;
  private ttftSent = false;
  /** Where time to first token counts from: the turn's start, moved to the end
      of a compaction that ran before the model was asked anything — the
      summary is the runtime's work, not the model's latency on this prompt.
      ponytail: a retry's backoff before the first output still counts; the
      notice says when it began, not when the next attempt went out. */
  private ttftFrom: number | null = null;
  /** The runtime's own generation reading for the turn in flight, if any answer
      has carried one (see `settleTurn`). */
  private reportedGeneration: TurnGeneration | null | undefined;
  private nextRequestId = 1;
  /** True while a `session/load` is streaming the conversation back, so the
      updates it produces are journaled as history rather than as news. */
  private historyReplay = false;
  private closed = false;
  /** The turn in flight was stopped by a person (`SessionQueue.stop`), so
      its settle drains the queue like a clean end instead of parking it.
      Cleared when the turn settles. */
  private stopDrainsQueue = false;
  /** Aborted by `close()`. Every `session/prompt` this bridge sends carries it
      (`stopWaitingOnCancel`), so a prompt a dead or discarded session still
      owed is released at once — and on a shared process the SDK sends the
      agent `$/cancel_request` and drops the answer it would otherwise keep a
      slot for. Never aborted by `session/cancel`: that is the protocol's own
      notification, and the prompt it interrupts still answers normally. */
  private readonly lifetime = new AbortController();
  /** The handshake's own: aborted when its inactivity clock fires and by
      `close()`, so `session/new`/`resume`/`load` reject at once rather than
      dangling under a race whose other side already lost (see `handshake`). */
  private handshakeAbort: AbortController | null = null;
  /** Latched by the handshake clock when it fires, read by
      `handshakeAbandoned`. A fact and not a reading of the controller: the
      controller is nulled in `handshake`'s `finally`, which can run before
      the aborted request's `catch` once any await sits between the SDK's
      rejection and that catch — and then the catch would read "not abandoned"
      and run the fallback the clock had already given up on. */
  private handshakeGaveUp = false;
  /** Prompt texts whose turns are waiting on close() for a reason worth
      reporting — see onPromptRejected. */
  private readonly held: string[] = [];
  /** Id of the logical turn in flight, null between turns. Steering joins it. */
  currentTurnId: string | null = null;
  private currentTurnPrompt: string | null = null;
  /** Model calls filed in the open turn — the `step` the door fills when a
      record arrives without one (`fileCall`). Reset where the turn opens. */
  private callSteps = 0;
  nextCallStep(): number {
    return ++this.callSteps;
  }
  /** The turn that ended last, and when. A door that reports after the fact
      (OTLP's export interval, a session file's debounce) files a request that
      began before that end under it, not under "no turn". */
  lastTurn: { id: string; endedAt: number } | null = null;
  private readonly callsVia: CallsVia | undefined;
  /** The `messageId` of the last content chunk seen so far in the turn
      currently in flight — reset to null at `prompt()`'s `currentTurnId`
      assignment and read at `settleTurn` for `turn_ended.lastMessageId`. A
      chunk with no `messageId` (or `null`) leaves the previous value alone,
      so a turn's last REAL id survives chunks that do not carry one, rather
      than being clobbered back to nothing at the end. */
  private lastSeenMessageId: string | null = null;
  /** The thread's own prose since its last tool call in the running turn —
      what the turn closes on, for `onTurnSettled`'s `reply` (the turn-end
      classifier, `classify/turn-end.ts`). A tool call empties it, so a turn's
      narration between steps is not mistaken for its answer; only the tail is
      kept, because a question to the reader is where an answer ends. */
  private closingProse = "";
  /** The AIR failure record the running turn's prompt answers carried, for
      `turn_ended.failure`. Cleared when a turn opens and when it ends. */
  private turnFailure: SessionFailure | undefined;
  /** Tool calls this turn has announced and not yet settled. A steer's bubble
      waits on this being empty — see `announceSteer`. Cleared with the turn,
      because a turn that ended has no step left to finish. */
  private readonly openToolCalls = new Set<string>();
  /** Steers whose `turn_started` has not been emitted yet — and mid-turn
      mode/model/effort notices (`config_notice`, via `holdConfigNotice`): the
      words are already on the wire, but the transcript does not show them
      until the step that was running lets go. Drained by `flushSteers`. */
  private pendingSteers: HeldSteer[] = [];
  /** Callers of `whenIdle()` waiting for `inflight` to reach zero. */
  private idleWaiters: (() => void)[] = [];
  private readonly suppressModelMetadataWarning: boolean;
  private readonly modeTakes: BridgeOptions["modeTakes"];
  /** This thread is held through the harness's hooks rather than the
      runtime's own pause (`BridgeOptions.pauseHookUrl`). */
  private readonly pauseViaHooks: boolean;
  private readonly builtinTools: BuiltinToolOverrides | null;
  /** The harness servers on this thread that never ask (`asksForOwnServer`). */
  private readonly ownServers: ReadonlySet<string>;

  /** `stream` is the transport, not the process: `agentStream(proc)` for a
      child on stdio (the only kind today), and whatever carries ndJSON frames
      for anything else — a socket to a sandboxed agent would plug in here
      without the protocol handling above knowing. The caller owns the process
      (stderr, exit, kill); the bridge owns only the conversation on it. */
  constructor(host: BridgeHost, conn: AcpConnection, opts: BridgeOptions) {
    this.host = host;
    this.cwd = opts.cwd;
    this.mcpServers = opts.mcpServers;
    this.persona = opts.persona;
    this.personaVia = opts.personaVia;
    this.modeTakes = opts.modeTakes;
    this.builtinTools = opts.builtinTools ?? null;
    this.ownServers = new Set([
      ...(opts.websearchViaMcp ? [WEB_SEARCH_SERVER_NAME] : []),
      ...(opts.workflowViaMcp ? [AGENTS_SERVER_NAME] : []),
      ...(opts.planViaMcp ? [PLAN_SERVER_NAME] : []),
      ...(opts.inboxViaMcp ? [INBOX_SERVER_NAME] : []),
    ]);
    this.personaInEnv = opts.personaInEnv === true;
    this.suppressModelMetadataWarning = opts.suppressModelMetadataWarning === true;
    this.pauseViaHooks = !!opts.pauseHookUrl;
    this.callsVia = opts.callsVia;
    this.remembered = { ...opts.remembered };
    this.conn = conn;
    this.connection = conn.rpc;
    // Owned from the first frame: an attached session is already talking.
    if (opts.attach) {
      this.pendingSessionId = opts.attach.acpSessionId;
      for (const child of opts.attach.children ?? []) this.children.add(child);
    }
    conn.attach(this);
    this.ready = this.handshake(opts);
  }

  get promptActive(): boolean {
    return this.inflight > 0;
  }

  /** The handshake finished and the thread's settings are on this process, so
      what it holds is the thread's. Before that it is the agent's defaults, and
      the row is what knows better. */
  get settled(): boolean {
    return this.unsettled === null;
  }

  private reportState(next: SpawnState): void {
    if (this.unsettled) Object.assign(this.unsettled, next);
    else this.host.onSpawnStateChange(next);
  }

  private settleState(): void {
    if (this.handshakeAbandoned()) return; // its wait is over, and so is its say
    const held = this.unsettled;
    this.unsettled = null;
    if (!held || Object.keys(held).length === 0) return;
    if (held.configChoices) held.configChoices = this.choices();
    this.host.onSpawnStateChange(held);
  }

  /** A setting that failed because the process is gone, or was given up on, was
      not refused: the handshake fails with it and the row keeps what it had. */
  private handshakeLost(error: unknown): void {
    if (this.settled) return;
    if (this.handshakeAbandoned() || !this.conn.alive || !(error instanceof acp.RequestError)) throw error;
  }

  /** A saved setting this process would not take. The record moves to what the
      agent runs on, so this is the one time it can be said. */
  private refuse(id: string, label: ConfigNoticeLabel, text: string): void {
    console.warn(`${label}: ${text}`);
    if (this.settled) this.noteConfigChange(label, undefined, text);
    else this.refused.set(id, { label, text });
  }

  /** Say what the handshake could not put back. The owner's call, because a
      reload clears the journal and a row said before that would go with it. */
  sayRefused(): void {
    for (const { label, text } of this.refused.values()) this.noteConfigChange(label, undefined, text);
    this.refused.clear();
  }

  /** Something `savedSession` answers with moved outside this bridge. */
  savedStateChanged(): void {
    this.conn.sessionChanged();
  }

  /**
   * Resolves once no prompt is in flight — immediately if none is. What "send
   * now" waits on between `cancel()` and the prompt it sends in the cancelled
   * turn's place. Also released by `close()`, so a waiter never outlives the
   * process it was waiting on.
   */
  whenIdle(): Promise<void> {
    if (this.inflight === 0 || this.closed) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  private releaseIdle(): void {
    for (const resolve of this.idleWaiters.splice(0)) resolve();
  }

  // ---- handshake ----

  private async handshake(opts: BridgeOptions): Promise<void> {
    const timeout = new Error("the agent did not finish the handshake in time");
    /* An inactivity budget, not a wall clock: `session/load` streams the whole
       conversation back before it answers, and a long thread legitimately
       takes longer than any fixed span. The clock is re-armed when
       `initialize` answers and on every frame the agent sends this session
       (`onUpdate`), so only an agent that has gone *silent* for the full span
       times out. */
    let timer: ReturnType<typeof setTimeout> | undefined;
    let fire = (): void => {};
    /* The race used to decide the wait and nothing else: the request on the
       losing side stayed pending in the SDK for as long as the connection
       lived. Now the clock aborts the controller every handshake request
       carries (`handshakeRequestOptions`), so the SDK rejects it at once
       (`-32800`) and tells the agent `$/cancel_request`. The budget itself
       is unchanged — same span, same re-arms, same "silent for the whole
       span" meaning. */
    const abort = new AbortController();
    this.handshakeAbort = abort;
    this.handshakeGaveUp = false;
    const deadline = new Promise<never>((_, reject) => {
      fire = () => {
        this.handshakeGaveUp = true;
        abort.abort(timeout);
        reject(timeout);
      };
    });
    const arm = (): void => {
      clearTimeout(timer);
      timer = setTimeout(fire, HANDSHAKE_TIMEOUT_MS);
      timer.unref();
    };
    arm();
    this.handshakeActivity = arm;
    try {
      await Promise.race([this.runHandshake(opts), deadline]);
    } catch (error) {
      /* A shared process that cannot finish a handshake in a minute is wedged,
         and the pool would hand it to the next thread too. Its other sessions
         go down with it — they were on a process that stopped answering. Only
         the timeout, or an `initialize` that failed (the process is useless to
         every session): an agent that *answered* this session with an error is
         not wedged, and killing it took every other thread on the process down
         for one session's refusal. That session alone is closed (`collapse` →
         detach). */
      if (this.conn.shared && !this.closed) {
        const initFailed = await this.conn.initialized.then(() => false, () => true);
        if (error === timeout || initFailed) this.conn.kill();
      }
      throw error;
    } finally {
      clearTimeout(timer);
      this.handshakeActivity = null;
      if (this.handshakeAbort === abort) this.handshakeAbort = null;
    }
  }

  /** Re-arms the handshake's inactivity clock while one is running. */
  private handshakeActivity: (() => void) | null = null;

  /** The options every request of the handshake is sent with: its
      controller's signal, and `stopWaitingOnCancel` so the abort is a
      rejection now, not a `$/cancel_request` the agent may never answer. */
  private handshakeRequestOptions(): acp.SendRequestOptions {
    return { cancellationSignal: this.handshakeAbort?.signal ?? this.lifetime.signal, stopWaitingOnCancel: true };
  }

  /** The handshake request that just failed was given up on by *this side* —
      the clock fired, or the bridge was closed — rather than refused by the
      agent. No fallback applies: `session/new` at a dead connection, or after a
      timeout that is about to throw anyway, is a second failure to read. */
  private handshakeAbandoned(): boolean {
    return this.closed || this.handshakeGaveUp || (this.handshakeAbort?.signal.aborted ?? false);
  }

  private async runHandshake(opts: BridgeOptions): Promise<void> {
    /* Said once per process, by the connection — every session on it shares
       the answer (`AcpConnection.initialized`). */
    const initialized = await this.conn.initialized;
    this.handshakeActivity?.(); // initialize answered: the load gets a fresh budget
    this.agentCapabilities = initialized.agentCapabilities ?? {};
    const steering = (initialized._meta as { steering?: { supported?: unknown } } | null | undefined)?.steering;
    this.steering = steering?.supported === true;
    this.goalActionsOffered = parseGoalActions(initialized._meta);

    if (opts.attach) {
      await this.attachSession(opts.attach);
      this.settleState();
      return;
    }
    if (opts.load?.resume && this.agentCapabilities.sessionCapabilities?.resume) {
      await this.resumeSession(opts);
    } else if (opts.load) {
      await this.loadSession(opts);
    } else {
      await this.newSession(opts);
    }

    // Only now is there something to apply settings to.
    if (opts.restore) await this.applyRestore(opts.restore);
    if (opts.modeId) await this.applyDraftMode(opts.modeId);
    if (opts.agentOwned) await this.applyAgentOwned(opts.agentOwned);
    if (opts.configChoices) {
      await this.applyChoices(opts.configChoices, opts.modeId ?? opts.restore?.modeId);
      this.reportState({ configChoices: this.choices() });
    }
    this.settleState();
    /* This process's word on the goal, now that it has had its say: what a
       load re-published (Codex does, from its own store), or none. A goal held
       from the process before is not this one's unless it says so — Claude's
       lives in the CLI's memory and does not survive the process. Codex's
       `session/resume` re-publishes after answering, which lands as a live
       update and is said then. Deduped downstream (`SessionManager.emit`). */
    this.sayGoal(this.goalSeen ?? null);
    this.sayBackground();
  }

  /**
   * The ACP `_meta` block for `session/new` and `session/load` — the two
   * requests that carry claude-code bridge options this client does not model
   * itself. `_meta` is passed through intact (it is the extensibility escape
   * hatch), so dropping `disallowedTools` here is the only way to switch the
   * built-in web tools off. Empty for an agent that declares no
   * `builtinTools`/`personaVia: "acp-meta"` and for sessions with neither the
   * web-search server nor a persona.
   *
   * The **persona** rides here too, for an agent whose `personaVia` is
   * `"acp-meta"`, `"antigravity-meta"` or `"air-meta"` (and
   * `"acp-system-prompt"` falling back to the latter — the advertised case rides beside `_meta` as the spec's own
   * `systemPrompt`, `sessionSystemPrompt`), and it is why this is built once and used by both requests
   * rather than only by `newSession`: claude-agent-acp forwards `_meta` from
   * `session/load` into the same `createSession` path, so a respawn — which is
   * what a persona change costs — reapplies it against the loaded conversation
   * instead of starting an empty one. Two keys, and they are deliberately at
   * different levels of the block:
   *
   *  - `systemPrompt` as an **object** is merged over the agent's own
   *    `{type:"preset", preset:"claude_code"}` with the type and preset locked,
   *    so `{append}` adds to the CLI's system prompt. A *string* there would
   *    replace it wholesale, which is a different feature and not this one — a
   *    persona is a preference about how to work, not a new agent.
   *  - `thinking` goes inside `claudeCode.options`, which the adapter spreads
   *    straight into the Agent SDK's query options. It is a separate axis from
   *    effort (the agent exposes both, and they do different things), so `null`
   *    has to mean "leave the runtime's own default alone" while `0` means off.
   *
   * The allow rule is the other half, and it is not optional. A disallowed
   * tool lands in the session's `alwaysDenyRules`, and the auto-mode
   * classifier's prompt lists those as "User Deny Rules" with one standing
   * instruction: block any action that reaches the same effect through a
   * different tool. Our MCP server is, by construction, exactly that — a web
   * search through a different tool — so in auto mode the classifier denied
   * `mcp__web-search__web_search` as circumvention of a rule the harness itself
   * wrote, and the model told the user to "remove the deny for WebSearch in
   * your settings". `mcp__web-search` (the server, so both its tools) as an
   * allow rule resolves before the classifier is consulted, which is the only
   * place the two can be reconciled: the deny says "not the built-in", the
   * allow says "this one instead". Verified with the CLI: the same prompt on
   * the same gateway went from two denials to none.
   */
  private sessionMeta(opts: BridgeOptions, persona: PersonaRequestFields): Record<string, unknown> {
    const meta: Record<string, unknown> = {};
    const options: Record<string, unknown> = {};

    /* Which tools are the runtime's own is the runtime's to say
       (`AgentDef.builtinTools`) — these were two literal name lists here, so
       linking the web-search server to any other runtime left that runtime's
       own search switched on beside ours and the model went on calling it.
       `via` is the mechanism; only `"acp-meta"` exists, and an agent declaring
       a mechanism this bridge does not implement is left alone rather than
       having claude-agent-acp's shape sent at it. */
    const builtin = opts.builtinTools?.via === "acp-meta" ? opts.builtinTools.tools : null;
    const disallowedTools: string[] = [];
    const allowedTools: string[] = [];
    if (opts.websearchViaMcp && builtin?.webSearch?.length) {
      disallowedTools.push(...builtin.webSearch);
      allowedTools.push(`mcp__${WEB_SEARCH_SERVER_NAME}`);
    }
    /* The `agents` server is every hand-off — subagent, ask and workflow — so
       linking it closes both of the runtime's own: two subagent launchers side
       by side is a model picking between two tools that do one thing, and the
       runtime's children are not threads the harness can open, cap or resume. */
    const handOff = [...(builtin?.workflow ?? []), ...(builtin?.subagent ?? [])];
    if (opts.workflowViaMcp && handOff.length) {
      disallowedTools.push(...handOff);
      allowedTools.push(`mcp__${AGENTS_SERVER_NAME}`);
    }
    /* The `plan` server is the thread's plan, so the runtime's own todo list is
       closed — a second one is a plan nobody on the board can see. */
    if (opts.planViaMcp && builtin?.plan?.length) {
      disallowedTools.push(...builtin.plan);
      allowedTools.push(`mcp__${PLAN_SERVER_NAME}`);
    }
    if (opts.inboxViaMcp && builtin) allowedTools.push(`mcp__${INBOX_SERVER_NAME}`);
    if (disallowedTools.length > 0) options.disallowedTools = disallowedTools;
    if (allowedTools.length > 0) options.allowedTools = allowedTools;

    // "persona" = spawn instructions, see personas.ts. One door, never two, or
    // it is said twice — `personaRequestFields` picks it; the `systemPrompt`
    // half of the same answer rides beside `_meta` (`sessionRequestFields`).
    Object.assign(meta, persona.meta);

    if (opts.sessionEnv && Object.keys(opts.sessionEnv).length > 0) options.env = opts.sessionEnv;
    /* The adapter takes one `settings` object and nothing else sets it, so it
       is ours outright; a second writer would have to merge into it. */
    if (opts.pauseHookUrl) options.settings = claudePauseSettings(opts.pauseHookUrl);

    if (Object.keys(options).length > 0) meta.claudeCode = { options };
    return meta;
  }

  /** The `_meta` that carries a session's env to a shared process, and
      nothing else — the probe's session, which has no persona or tools. */
  static sessionEnvMeta(env: Record<string, string>): Record<string, unknown> {
    return Object.keys(env).length > 0 ? { claudeCode: { options: { env } } } : {};
  }

  /** The persona's placement on this session's requests, read against the
      live `initialize` answer (`personaRequestFields`). Computed once per
      request — both halves of the answer come from the one call — so the
      warn is said once per handshake request, which is once per spawn in
      practice. */
  private personaFields(): PersonaRequestFields {
    const fields = personaRequestFields(this.persona, this.personaVia, this.personaInEnv, this.agentCapabilities);
    if (fields.warn) console.warn(fields.warn);
    if (this.persona) console.info(`[acp:${this.conn.agentId}] persona door: ${describePersonaDoor(fields, this.personaInEnv)}`);
    return fields;
  }

  /** ACP's `systemPrompt` — present only when the runtime advertised it (the
      spec forbids it otherwise), spread into the request so an absent one is
      omitted rather than sent as `null`. */
  private static systemPromptField(persona: PersonaRequestFields): { systemPrompt?: acp.SystemPrompt } {
    return persona.systemPrompt ? { systemPrompt: persona.systemPrompt } : {};
  }

  /** What `session/new`, `load` and `resume` carry beyond their own fields:
      the persona's `systemPrompt` and the `_meta` block, from ONE reading of
      the persona's placement. */
  private sessionRequestFields(opts: BridgeOptions): { systemPrompt?: acp.SystemPrompt; _meta: Record<string, unknown> } {
    const persona = this.personaFields();
    return { ...AcpBridge.systemPromptField(persona), _meta: this.sessionMeta(opts, persona) };
  }

  /** `systemPrompt` for `session/fork`, which carries no `_meta` doors. */
  private sessionSystemPrompt(): { systemPrompt?: acp.SystemPrompt } {
    return AcpBridge.systemPromptField(this.personaFields());
  }

  private async newSession(opts: BridgeOptions): Promise<void> {
    /* Through the connection's creation lane: until the answer names the id,
       a frame about this session can only be routed by who is asking. */
    const response = await this.conn.create(this, () =>
      this.connection.agent.request(
        acp.methods.agent.session.new,
        {
          cwd: opts.cwd,
          mcpServers: opts.mcpServers,
          ...this.sessionRequestFields(opts),
        },
        this.handshakeRequestOptions(),
      ),
    );
    await this.adoptSession(response.sessionId, response.modes ?? null, response.configOptions ?? [], false);
  }

  /**
   * Existing conversation, and a journal that already holds it: `session/resume`
   * reattaches without narrating a word (ACP, stable since 2026-04). A refusal
   * is not a lost history yet — `session/load` is the older door to the same
   * store, and its replay is dropped by the caller's `quietLoad`, because the
   * journal it would restate is the one being kept. Only if that fails too is
   * the thread started fresh (`loadSession`'s own fallback).
   */
  private async resumeSession(opts: BridgeOptions): Promise<void> {
    const acpSessionId = opts.load!.acpSessionId;
    this.pendingSessionId = acpSessionId;
    await this.conn.whenClosed(acpSessionId);
    try {
      const response = await this.connection.agent.request(
        acp.methods.agent.session.resume,
        {
          sessionId: acpSessionId,
          cwd: opts.cwd,
          mcpServers: opts.mcpServers,
          ...this.sessionRequestFields(opts),
        },
        this.handshakeRequestOptions(),
      );
      await this.adoptSession(acpSessionId, response?.modes ?? null, response?.configOptions ?? [], true);
    } catch (error) {
      if (this.handshakeAbandoned() || !this.conn.alive) throw error;
      /* `-32002` with the id is the agent *saying* it does not hold this
         session — a different thing from a refusal it could not explain.
         The door is still tried: `session/load` is the older one to the same
         store, and an agent that lost the resume index may still have the
         rollout (`loadSession` reports it if not). */
      if (isSessionNotFound(error, acpSessionId)) {
        console.warn(`session/resume: the agent reports session ${acpSessionId} not found, trying session/load`);
      } else console.warn(`session/resume failed for ${acpSessionId}, trying session/load`, error);
      await this.loadSession(opts);
    }
  }

  /**
   * Fresh process, existing conversation. `session/load` streams the whole
   * history back as `session/update` notifications before it responds — which
   * is why `historyReplay` is set around it: those updates are the transcript
   * being restated, not new activity, and the reducer on the other end needs to
   * know that to accept the user messages among them.
   *
   * The failure path is the delicate one. Falling back to a fresh session keeps
   * the thread usable, but the fallback's id must NOT replace the id that was
   * loaded: that id is the only pointer to a transcript which, more often than
   * not, is still sitting in the agent's store — a load can fail because the
   * agent was restarted mid-write, because it is a different agent, or because
   * it had not flushed the rollout yet. Overwriting it turned one transient
   * refusal into a thread that could never find its history again, and worse,
   * into a *chain*: each replacement id was itself unloadable, so the next
   * revive failed and replaced it too. The old id therefore stays on the record
   * until a turn proves the new session durable (see `onSessionDurable`), and
   * the refusal is reported instead of swallowed. The one id the fallback may
   * take over is a *provisional* one — an id no turn ever committed to, which
   * by definition has no transcript behind it to strand.
   */
  private async loadSession(opts: BridgeOptions): Promise<void> {
    const acpSessionId = opts.load!.acpSessionId;
    this.pendingSessionId = acpSessionId;
    await this.conn.whenClosed(acpSessionId);
    this.historyReplay = true;
    try {
      const response = await this.connection.agent.request(
        acp.methods.agent.session.load,
        {
          sessionId: acpSessionId,
          cwd: opts.cwd,
          mcpServers: opts.mcpServers,
          ...this.sessionRequestFields(opts),
        },
        this.handshakeRequestOptions(),
      );
      await this.adoptSession(acpSessionId, response?.modes ?? null, response?.configOptions ?? [], true);
    } catch (error) {
      // A deliberate close (respawn, retire) is not a load failure: the bridge
      // was shut on purpose, the fallback would be a `session/new` fired at a
      // dead connection, and the warn would make every normal respawn read
      // like a thread that lost its history. Only a real failure starts fresh.
      // The same for the handshake clock firing (the request was cancelled by
      // this side, `-32800`) and for a process that is gone: those are
      // transport failures, and a fresh session at a dead connection is not a
      // fallback, it is the same failure said twice.
      if (this.handshakeAbandoned() || !this.conn.alive) throw error;
      /* Two refusals the agent can give, told apart on the way out. `-32002`
         naming this id (`RequestError.sessionNotFound`) is the agent saying
         it does not hold the session — the rollout is gone from its store, or
         it is a different agent's store — and the fresh session is the
         deliberate answer to that. Anything else is a load that failed for a
         reason it did not state (restarted mid-write, not yet flushed), and
         the fresh session is a best effort, said as such. Either way the id
         stays the thread's record (see above). */
      const notFound = isSessionNotFound(error, acpSessionId);
      if (notFound) console.warn(`session/load: the agent reports session ${acpSessionId} not found, starting fresh`);
      else console.warn(`session/load failed for ${acpSessionId}, starting fresh`, error);
      this.host.onHistoryLost({
        acpSessionId,
        error: this.host.enrichError(toWireError(error)),
        reason: notFound ? "not_found" : "failed",
      });
      await this.newSession(opts);
    } finally {
      this.historyReplay = false;
    }
  }

  /**
   * An adopted process, and a session that is still live on it (boot adoption,
   * `DAEDALUS_SANDBOX=hosted`). Nothing is asked of the agent. `session/resume`
   * and `session/load` are doors for a process that does NOT hold the session;
   * sent at one that does, a runtime is free to answer by replacing it — ours
   * cancels the running turn and reconnects every MCP server — which ended the
   * very turn adoption exists to keep. So the bridge is rebuilt from what the
   * previous server saved (`SavedSession`), and the settings are left alone:
   * the session never stopped having them.
   */
  private async attachSession(saved: SavedSession): Promise<void> {
    /* Everything saved is put back before the first await. The wire is held
       shut only until every bridge exists (`AcpConnection.open`), and whatever
       the agent says from then on is newer than the row: a hold applied after
       the gap would re-draw a wait the agent had just lifted. */
    this.goalSeen = saved.goal ?? null;
    /* Unproven, so the row's id is left exactly as the last server had it: the
       attach learned nothing about the agent's store that would earn more.
       Not awaited yet: it sets the id, modes and options before its own first
       await, which is what `savedSession` (read by the hold below) needs. */
    const adopted = this.adoptSession(saved.acpSessionId, saved.modes, saved.configOptions, false);
    // The agent is still waiting at that boundary; draw the same wait.
    if (saved.hold?.paused) this.setHold(true, saved.hold.reason ?? "user", saved.hold.error ?? null);
    await adopted;
    // It will not publish its goal again unasked, so the newest one known stands.
    this.sayGoal(this.goalSeen);
    this.sayBackground();
  }

  /** This session as the next server needs it to attach (`attachSession`).
      Read by the connection when it writes its row. */
  savedSession(): SavedSession | null {
    if (!this.acpSessionId || this.closed) return null;
    const staged = this.host.stagedConfig?.();
    return {
      acpSessionId: this.acpSessionId,
      threadId: this.host.threadId,
      modes: this.modes,
      configOptions: this.configOptions,
      ...(this.paused ? { hold: this.hold() } : {}),
      ...(this.goalSeen ? { goal: this.goalSeen } : {}),
      ...(this.children.size > 0 ? { children: [...this.children] } : {}),
      ...(staged ? { staged } : {}),
    };
  }

  /** A child session this one announced. Said again on every state change, so
      only a new id is worth a write. */
  private ownChild(sessionId: string): void {
    if (this.children.has(sessionId)) return;
    this.children.add(sessionId);
    this.conn.sessionChanged(false);
  }

  private async adoptSession(
    acpSessionId: string,
    modes: acp.SessionModeState | null,
    configOptions: acp.SessionConfigOption[],
    proven: boolean,
  ): Promise<void> {
    this.acpSessionId = acpSessionId;
    this.pendingSessionId = null;
    this.modes = modes;
    this.configOptions = configOptions;
    /* What the agent says it is running as — `session/set_mode` (above)
       overwrites this again when a restore or a draft pick is applied next.
       Recorded so the row always names the last mode the agent confirmed,
       which is what a revive with no live process restores from. */
    this.reportState({ modeId: modes?.currentModeId ?? null });
    await this.host.onAcpSessionId(acpSessionId, proven);
    this.emitConfig();
  }

  /**
   * Put back the settings a restart reset.
   *
   * A profile is credentials and a model catalog — it says nothing about how you
   * like to work, so the permission mode and every other agent switch have to
   * come back exactly as they were. Best-effort throughout: an option the new
   * profile's agent no longer offers is a preference that no longer applies, not
   * a reason to throw a restored thread away.
   */
  private async applyRestore(restore: RestoreState): Promise<void> {
    /* The mode twin never restores as a config option: the `modes` channel is
       the authority and the twin is the same knob said twice. Restoring a
       stale twin's value after the mode would move the mode back to what the
       old process happened to be on. `captureRestoreState` already drops the
       twin from the list; this skips one that arrives anyway (captured by an
       older server, or while the agent renamed its modes). */
    const modeIds = new Set(this.modes?.availableModes.map((m) => m.id) ?? []);
    if (restore.modeId && this.modes && this.modes.currentModeId !== restore.modeId) {
      if (!this.modes.availableModes.some((m) => m.id === restore.modeId)) {
        this.refuse("mode", "Mode", `saved mode "${restore.modeId}" was not applied: the agent no longer offers it`);
      } else {
        try {
          await this.setMode(restore.modeId);
        } catch (error) {
          this.handshakeLost(error);
          this.refuse("mode", "Mode", `saved mode "${this.modeName(restore.modeId)}" was refused by the agent: ${errorText(error)}`);
        }
      }
    }
    for (const option of restore.configOptions) {
      if (isModeTwin(option, modeIds)) continue;
      const current = this.configOptions.find((o) => o.id === option.id);
      if (!current || current.currentValue === option.currentValue) continue;
      try {
        await this.setConfigOption(option.id, option.currentValue);
      } catch (error) {
        this.handshakeLost(error);
        this.refuse(option.id, "Profile", `saved ${option.name} was refused by the agent: ${errorText(error)}`);
      }
    }
  }

  /**
   * Put back the model and effort of a thread whose profile has no catalog.
   *
   * These are the two settings `applyRestore` deliberately drops, because for a
   * profile that owns a catalog they are process env and a respawn has already
   * placed them. A profile with no `models[]` is the opposite case: the agent
   * owns them, the value is an id out of the agent's OWN selector, and the only
   * thing that understands such an id is the selector it came from. Writing one
   * into the env instead is what broke a revived Default-profile thread —
   * claude-code's `opus[1m]` landing in ANTHROPIC_MODEL (and, pinned alongside
   * it, the sonnet/opus/fable alias vars) resolves to nothing the API serves,
   * and every turn died with `model_not_found`.
   *
   * By category, not by id: the record is "this thread runs on this model", and
   * which config id carries the model is the agent's business — it can differ
   * between agents and across upgrades. Best-effort like the rest of restore: a
   * value the agent no longer offers costs the pick, not the thread.
   *
   * "Costs the pick" is the part that has to be *said*, though, and it used to
   * be a `console.warn` and nothing else. The record kept naming a model the
   * agent had refused (`Invalid params`), every menu drew it, every later revive
   * offered it again — and the thread ran on the agent's own default, so the
   * provider errors that came back read as "the model you picked is failing"
   * when the model had never been taken at all. A refusal now moves the record
   * to what the agent actually answers with, which is what the `spawn_config`
   * at the end of the respawn then carries to every peer.
   */
  private async applyAgentOwned(state: { model?: string; effort?: string }): Promise<void> {
    const placed = await this.setByCategory(state, "after the restart");
    /* Only where the agent has a selector to be corrected *from*: one that
       advertises none was never asked, so there is no answer of its own to put
       in the record's place and the pick stays where it is. Effort too — a
       Claude Code record still saying its old `default` effort was refused on
       every revive and never moved. */
    const model = state.model && !placed.model ? this.selectorFor("model") : undefined;
    if (model?.type === "select") {
      this.reportState({ model: model.currentValue });
      this.refuse("model", "Model", `saved model "${state.model}" was not taken, so this runs on ${selectValueName(model, model.currentValue)}`);
    }
    const effort = state.effort && !placed.effort ? this.selectorFor("thought_level") : undefined;
    if (effort?.type === "select") {
      this.reportState({ effort: effort.currentValue });
      // `default` is a row older adapters offered, not something a person picked.
      if (state.effort !== "default") {
        this.refuse("effort", "Effort", `saved effort "${state.effort}" was not taken, so this runs on ${selectValueName(effort, effort.currentValue)}`);
      }
    }
  }

  /** The agent's own selector for a category, if it advertises one. */
  private selectorFor(category: string): acp.SessionConfigOption | undefined {
    return this.configOptions.find((o) => o.type === "select" && o.category === category);
  }

  /**
   * Will this agent take `value` as its model right now?
   *
   * Asked before a live model change is attempted, because the alternative to
   * knowing is finding out by being refused — and by then the thread's record
   * already says it moved. An agent validates a `set_config_option` against the
   * values it advertised, so its own list is the honest answer; a profile whose
   * models reached the allowlist after this process spawned is exactly the case
   * that says no, and falls back to a respawn.
   */
  offersModel(value: string): boolean {
    const option = this.selectorFor("model");
    if (!option || option.type !== "select") return false;
    if (option.currentValue === value) return true;
    return option.options
      .flatMap((entry) => ("options" in entry ? entry.options : [entry]))
      .some((choice) => choice.value === value);
  }

  /**
   * Set the model and/or effort on a running session through the agent's own
   * selectors, and say which of them landed.
   *
   * By category, not by id: the record is "this thread runs on this model", and
   * which config id carries the model is the agent's business — it can differ
   * between agents and across upgrades. Best-effort throughout, which is what
   * the caller's `context` describes: a value the agent no longer offers costs
   * the pick, not the thread. A category the agent does not advertise at all
   * reports `false`, and the caller decides whether that is worth a respawn.
   */
  async setByCategory(
    next: { model?: string; effort?: string },
    context: string,
    origin?: Peer,
  ): Promise<{ model: boolean; effort: boolean }> {
    const placed = { model: false, effort: false };
    const wanted = [
      ["model", "model", next.model],
      ["thought_level", "effort", next.effort],
    ] as const;
    for (const [category, field, asked] of wanted) {
      const option = this.selectorFor(category);
      if (!option || option.type !== "select") continue;
      const value = selectorValue(option, field, asked);
      if (!value) continue;
      if (option.currentValue === value) {
        placed[field] = true;
        continue;
      }
      try {
        await this.setConfigOption(option.id, value, origin);
        placed[field] = true;
      } catch (error) {
        this.handshakeLost(error);
        console.warn(`couldn't set ${category} to ${value} ${context}`, error);
      }
    }
    return placed;
  }

  /** A draft's mode pick. Guarded on the agent's own advertised list: a stale
      pick against an agent that renamed its modes costs the pick, and is said
      (`refuse`) — a thread meant for a read-only mode must not start in another
      one quietly. */
  private async applyDraftMode(modeId: string): Promise<void> {
    if (this.modes?.currentModeId === modeId) return;
    if (!this.modes?.availableModes.some((m) => m.id === modeId)) {
      this.refuse("mode", "Mode", `"${modeId}" was not applied: the agent does not offer it`);
      return;
    }
    try {
      await this.setMode(modeId);
    } catch (error) {
      this.handshakeLost(error);
      this.refuse("mode", "Mode", `"${this.modeName(modeId)}" was refused by the agent: ${errorText(error)}`);
    }
  }

  private async applyChoices(
    choices: Record<string, string | boolean>,
    draftModeId?: string,
  ): Promise<void> {
    /* A draft's mode pick that also arrived as a config choice (a stale twin
       entry, or a caller that wrote both) must not land after `applyDraftMode`
       and move the mode back: the twin is the same knob on the other channel.
       The draft mode wins because it was picked against the live `modes`
       list. A twin pick with *no* draft mode beside it is the mode pick — a
       draft that only knew the option (a probe that answered no `modes`)
       said it the only way it could — so it goes through the mode door
       rather than being dropped; anything else is replayed as usual. */
    const modeIds = new Set(this.modes?.availableModes.map((m) => m.id) ?? []);
    /* Some options exist only while another has a value, so the offered ones are
       placed first and the rest asked about again. What is still not offered is
       not refused: it stays on the row for when it is (`choices`). */
    const offered = (id: string) => this.configOptions.some((o) => o.id === id);
    const waiting = Object.keys(choices);
    for (;;) {
      const next = waiting.findIndex(offered);
      if (next < 0) break;
      const configId = waiting.splice(next, 1)[0]!;
      const value = choices[configId]!;
      const option = this.configOptions.find((o) => o.id === configId);
      /* The model and the effort are never replayed from here, whatever a
         caller sent: they have a channel of their own (`agentOwned`, applied
         just above, or the spawn's env for a profile that owns the catalog),
         and this one runs last. A draft used to send every option its menu
         showed — the agent's model selector among them, filled from whatever
         that pair, or a *sibling* profile's remembered set, was last on — so
         the thread spawned on the model that was picked and then, one request
         later, moved off it. Same rule as `captureRestoreState`, which has
         excluded both from the other direction all along. */
      if (option?.type === "select" && (option.category === "model" || option.category === "thought_level")) {
        continue;
      }
      if (option && isModeTwin(option, modeIds)) {
        if (!draftModeId && typeof value === "string") await this.applyDraftMode(value);
        continue;
      }
      /* The draft sends every option it showed, not only the picks, so most
         of these already stand: one round trip each is worth skipping. */
      if (option && option.currentValue === value) continue;
      try {
        await this.setConfigOption(configId, value);
      } catch (error) {
        this.handshakeLost(error);
        this.refuse(configId, "Profile", `saved ${option?.name ?? configId} was refused by the agent: ${errorText(error)}`);
      }
    }
  }

  /**
   * What a respawn has to put back — everything except the two settings the
   * profile owns, because those are precisely what is being changed.
   *
   * The rule is the client's `partitionSessionOptions` / `isModeTwin`, narrowed
   * to the part a restore needs. Captured while the old process is still up.
   */
  /**
   * The same set `captureRestoreState` restores, flattened to the
   * `{configId: value}` shape `applyChoices` replays and `sessions.config_choices`
   * stores.
   *
   * Two readers of one rule, deliberately: a restart copies the live options
   * across whole (they are still the same agent's, and richer), while a revive
   * with no process to copy from replays this from the row. Sharing the filter
   * is what stops the two from disagreeing about whether the mode twin counts.
   *
   * An option the agent offers on one model only keeps its last value here while
   * it is out of sight, and gets it back when it returns (`takeOptions`).
   */
  private choices(): Record<string, string | boolean> {
    const out = { ...this.remembered };
    for (const option of this.configOptions) delete out[option.id];
    for (const option of this.captureRestoreState().configOptions) {
      out[option.id] = option.currentValue;
    }
    this.remembered = out;
    return { ...out };
  }

  /** The agent restated its options. Answers the ones that have just come back
      into sight on another value than the thread last had them on. */
  private takeOptions(next: acp.SessionConfigOption[]): [string, string | boolean][] {
    const shown = new Set(this.configOptions.map((o) => o.id));
    this.configOptions = next;
    if (!this.settled) return []; // the handshake replays the row itself
    return this.captureRestoreState().configOptions.flatMap((option): [string, string | boolean][] => {
      const held = this.remembered[option.id];
      return shown.has(option.id) || held === undefined || held === option.currentValue ? [] : [[option.id, held]];
    });
  }

  private async putBack(values: [string, string | boolean][]): Promise<void> {
    for (const [id, value] of values) {
      try {
        await this.setConfigOption(id, value);
      } catch (error) {
        const name = this.configOptions.find((o) => o.id === id)?.name ?? id;
        this.refuse(id, "Profile", `saved ${name} was refused by the agent: ${errorText(error)}`);
      }
    }
  }

  captureRestoreState(): RestoreState {
    const modeIds = new Set(this.modes?.availableModes.map((m) => m.id) ?? []);
    const configOptions = this.configOptions.filter((option) => {
      if (option.type !== "select") return true;
      if (option.category === "model" || option.category === "thought_level") return false;
      return !isModeTwin(option, modeIds);
    });
    return { modeId: this.modes?.currentModeId, configOptions };
  }

  // ---- agent -> us ----

  ownsSession(sessionId: string): boolean {
    return sessionId === this.acpSessionId || sessionId === this.pendingSessionId || this.children.has(sessionId);
  }

  onUpdate(notification: SessionNotification): void {
    this.handshakeActivity?.(); // a load still streaming is not a wedged agent
    /* A profile that opted out of the nag never sees it: the model's numbers
       were already given in the profile, so what codex is warning about is
       something the harness could not put back (the catalog file not reaching
       this codex build — see model-catalog.ts), which no user action fixes. */
    if (this.suppressModelMetadataWarning && isFallbackModelMetadataWarning(notification.update as unknown as Record<string, unknown>)) {
      return;
    }
    /* A subagent's session (RFD) is any id that is not this process's own.
       The id is forwarded, not resolved: which child it is, and under which
       step, is the transcript's business. Strictly "not ours" rather than "one
       we have seen spawned" so an update that outran its `subagent_update`
       still lands on the right side of the line — the reducer files it as an
       orphan rather than mixing it into the parent. During the handshake
       `acpSessionId` is still null and every update is the thread's own. */
    const own = this.acpSessionId === null || notification.sessionId === this.acpSessionId;
    const update = notification.update;
    if (own && update.sessionUpdate === "subagent_update") {
      this.ownChild(update.sessionId);
    } else if (own && update.sessionUpdate === "subagent_spawned") {
      /* The draft pair is translated before it reaches here (`acp-connection`),
         so this is only a frame that came some other way; kept so no child is
         ever disowned by the shape its announcement wore. */
      const child = (update as { subagentSessionId?: unknown }).subagentSessionId;
      if (typeof child === "string") this.ownChild(child);
    }
    /* Background work, which outlives the turn that launched it and is the one
       reason a thread with no turn open is still busy. Not while a
       `session/load` is restating history: a replayed spawn is the agent
       re-narrating a run, not a new one starting. */
    if (own && !this.historyReplay) this.trackBackground(update);
    // Session-level updates change what `captureRestoreState` will report, so
    // they are tracked here as well as forwarded. Forwarded either way: the
    // reducer on the other end already handles both variants. A child's
    // mode/config are its own affair and must not overwrite the thread's.
    if (own && update.sessionUpdate === "current_mode_update" && this.modes) {
      /* Guarded on the advertised list: an id the agent never offered is a
         stale or foreign value, and recording it is how a later revive asks
         for a mode the agent does not have. The update is still forwarded, so
         the transcript stays truthful about what the agent said. */
      if (this.modes.availableModes.some((m) => m.id === update.currentModeId)) {
        this.modes = { ...this.modes, currentModeId: update.currentModeId };
        /* Whoever moved it — the user or the agent itself — this is the last
           confirmed mode, and the row is what a revive with no live process
           restores from. */
        this.reportState({ modeId: update.currentModeId });
        this.conn.sessionChanged();
      }
    } else if (own && update.sessionUpdate === "config_option_update") {
      const back = this.takeOptions(update.configOptions);
      /* An option the agent moved on its own (not through `set_config_option`)
         has to reach the row too, or a later revive and every cold menu would
         put it back to what the row last heard. */
      this.reportState({ configChoices: this.choices() });
      this.conn.sessionChanged();
      if (back.length > 0) void this.putBack(back);
      /* The twin is the same knob as the mode, said on the other channel: when
         it moves, the mode moves with it, so a revive restores where the
         thread actually is rather than where the `modes` channel last said. */
      const modeIds = new Set(this.modes?.availableModes.map((m) => m.id) ?? []);
      const twin = update.configOptions.find((o) => isModeTwin(o, modeIds));
      if (twin?.type === "select" && this.modes && twin.currentValue !== this.modes.currentModeId) {
        if (this.modes.availableModes.some((m) => m.id === twin.currentValue)) {
          this.modes = { ...this.modes, currentModeId: twin.currentValue };
          this.reportState({ modeId: twin.currentValue });
          this.conn.sessionChanged();
        }
      }
    }
    if (own && update.sessionUpdate === "session_info_update") {
      const title = (update as { title?: unknown }).title;
      if (typeof title === "string" && title.trim()) this.host.onSessionTitle(title);
      const goal = parseGoalSnapshot((update as { _meta?: unknown })._meta);
      if (goal !== undefined) {
        const moved = !sameGoal(this.goalSeen, goal);
        if (moved) this.goalStopped = false;
        this.goalSeen = goal;
        // Not urgent: a working goal restates its counters on every step.
        if (moved) this.conn.sessionChanged(false);
        /* A replayed snapshot is the agent restating history; the handshake's
           end says the one that stands. The update itself journals as normal. */
        if (!this.historyReplay) {
          this.sayGoal(goal);
          this.sayBackground();
        }
      }
    }
    /* The first thing the model *said*, on the thread's own stream: prose,
       thought or the opening of a tool call. Not "the first update" — the
       runtime announces the session's title and mode before it has called the
       model, which read a follow-up turn's time to first token as a few
       milliseconds — and never a subagent's, whose output is not the parent's. */
    if (
      own &&
      !this.historyReplay &&
      this.turnStartedAt !== null &&
      !this.ttftSent &&
      update.sessionUpdate === "compaction_update" &&
      (update as { status?: unknown }).status !== "in_progress"
    ) {
      this.ttftFrom = performance.now();
    }
    if (
      own &&
      !this.historyReplay &&
      this.turnStartedAt !== null &&
      !this.ttftSent &&
      isModelOutput(update)
    ) {
      this.ttftSent = true;
      const ms = Math.round(performance.now() - (this.ttftFrom ?? this.turnStartedAt));
      this.host.emit({ ev: "ttft", ms });
    }
    /* The step boundary a held steer is waiting for. ACP has no "step ended"
       event, and the closest honest reading of one is a tool call reaching a
       terminal status with none left open: the model has stopped streaming and
       stopped calling, so the next thing it does is read its messages — the
       steer among them. That is the one boundary a turn announces mid-flight;
       the other is the turn's own end (`settleTurn`), which is where a steer
       held through a turn that never called a tool comes out.
       Only the thread's OWN calls count: a subagent's run *inside* the
       parent's step and are not what the parent's steer is waiting on. A
       replay is history and moves nothing. */
    const settled = own && !this.historyReplay ? this.trackToolCall(update) : false;
    if (own && !this.historyReplay) {
      this.decode.onUpdate(update);
      this.commands.onUpdate(update);
    }
    /* The fork point a rewind to the NEXT turn will cut at (`turn_ended`'s
       `lastMessageId`) is the last messageId this turn actually produced —
       only the two content-chunk variants carry one, and a chunk that omits
       it (or sends it null) is mid-message continuation, not evidence the
       message ended, so the previous id is left standing rather than cleared. */
    if (
      own &&
      !this.historyReplay &&
      (update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk") &&
      update.messageId
    ) {
      this.lastSeenMessageId = update.messageId;
    }
    if (own && !this.historyReplay) {
      if (update.sessionUpdate === "tool_call") this.closingProse = "";
      else if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
        this.closingProse = (this.closingProse + update.content.text).slice(-CLOSING_PROSE_CHARS);
      }
    }
    this.host.emit({
      ev: "update",
      seq: 0,
      update,
      historyReplay: this.historyReplay,
      ...(own ? {} : { sessionId: notification.sessionId }),
    });
    /* Only a settling tool call is a boundary — `openToolCalls` being empty is
       also true of a turn that has not called anything yet, and flushing there
       would put the bubble back in the middle of the thought it was typed
       into. */
    if (own && !this.historyReplay && settled && this.openToolCalls.size === 0) this.flushSteers();
  }

  /** Follow a tool call from announced to settled, and say whether THIS update
      is one settling. `tool_call` opens one (an agent may announce it already
      finished); `tool_call_update` closes it on a terminal status. An update
      carrying no status is progress and says nothing about whether the call is
      over. */
  private trackToolCall(update: SessionUpdate): boolean {
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
      return false;
    }
    const status = update.sessionUpdate === "tool_call" ? (update.status ?? "pending") : update.status;
    if (status === "completed" || status === "failed") {
      this.openToolCalls.delete(update.toolCallId);
      if (this.openToolCalls.size === 0 && this.toolWindowStartedAt !== null) {
        this.turnToolDurationMs += performance.now() - this.toolWindowStartedAt;
        this.toolWindowStartedAt = null;
      }
      return true;
    }
    if (status && !this.openToolCalls.has(update.toolCallId)) {
      if (this.openToolCalls.size === 0) this.toolWindowStartedAt = performance.now();
      this.openToolCalls.add(update.toolCallId);
    }
    return false;
  }

  /** Emit every steer whose step has now finished, oldest first. Also called
      when the turn settles — a cancel included: a turn ending is a boundary
      like any other, and a steer still held there must not be lost — it
      reached the agent, and the runtimes keep it (`SessionQueue.stop`). */
  private flushSteers(): void {
    if (this.pendingSteers.length === 0) return;
    for (const { event, origin } of this.pendingSteers.splice(0)) this.host.emit(event, origin);
    this.host.onHeldSteersChanged();
  }

  /** The steers still held for a step boundary, as queue rows: what the user
      said and has not yet seen land. */
  heldSteers(): QueuedMessage[] {
    return this.pendingSteers.map(steerRow);
  }

  /**
   * The agent is asking the user something. Hold the promise, tell every peer,
   * and — when nobody is attached — let the push hook say so on a phone.
   *
   * This is also the one choke point every ACP agent's questions pass through,
   * which is why a session's autonomy policy is consulted here and nowhere
   * else (`autonomy.ts`). An answered-by-policy request still goes through the
   * whole of the park/settle machinery — it is entered in `pending`, the
   * `permission`/`elicitation` event is emitted, and only then is it settled,
   * which emits `request_answered` exactly as a human answer does. Resolving
   * the promise directly and skipping the pair would be shorter and would make
   * an automated grant invisible: a watching browser would see nothing, and
   * after the fact there would be no record that the question was ever asked.
   * A standing grant that leaves no trace is the one thing this feature must
   * not ship. So: nothing is silent, and there is one code path.
   *
   * The one request that never gets here as a question is a harness server's own
   * tool on a runtime that takes no allow rule (`asksForOwnServer`). It is that
   * rule and not a policy's answer: where the rule can be sent the runtime asks
   * nothing, and the call is in the transcript either way.
   */
  park<R>(
    kind: "permission" | "elicitation",
    request: acp.RequestPermissionRequest | acp.CreateElicitationRequest,
    toolCallId: string | undefined,
    /** `humanOnly`: a question that is a person's to answer (a workflow's `approve`) — the
        thread's autonomy policy neither answers it nor times it out; only a person (or the
        caller's own deadline) settles it. Everything else about the park is unchanged. */
    opts: { humanOnly?: boolean } = {},
  ): Promise<R> {
    if (kind === "permission" && !opts.humanOnly) {
      const permission = request as acp.RequestPermissionRequest;
      const yes = asksForOwnServer(permission, this.builtinTools, this.ownServers) ? optionFor(permission.options, "allow") : null;
      if (yes) return Promise.resolve({ outcome: { outcome: "selected", optionId: yes.optionId } } as R);
    }
    const requestId = `r${this.nextRequestId++}`;
    const policy = opts.humanOnly ? null : this.host.autonomy();
    const decided = policy ? this.decide(policy, kind, request) : null;
    return new Promise<R>((resolve) => {
      const entry: PendingRequest = {
        requestId,
        kind,
        toolCallId,
        payload: request,
        askedAt: Date.now(),
        settle: resolve as (response: never) => void,
      };
      this.pending.set(requestId, entry);
      this.host.emit(
        kind === "permission"
          ? { ev: "permission", requestId, request: request as acp.RequestPermissionRequest }
          : { ev: "elicitation", requestId, request: request as acp.CreateElicitationRequest },
      );
      if (decided) {
        /* Settled in the same tick, deliberately: a microtask's worth of delay
           would be a window in which `settleAll()` (a cancel, a dying process)
           could answer this request with `cancelled` instead, and the peers
           would be told the policy's answer was something it never was. The
           events still leave in the order a human answer produces them. */
        this.settle(entry, decided.response as never, undefined, decided.auto);
        return;
      }
      /* A real park under an `ask` stance, plus the deadline that keeps it from
         being forever. The park stays a genuine park: a human who gets there
         first wins through the ordinary first-answer-wins path, and `settle`
         clears this timer on the way out. */
      if (policy && policy.askTimeoutSeconds > 0) {
        entry.timer = setTimeout(() => {
          const open = this.pending.get(requestId);
          if (!open) return; // somebody answered; the timer lost the race
          this.host.onAutonomyBlocked();
          const fallback = this.fallback(kind, policy.askFallback, request);
          this.settle(open, fallback.response as never, undefined, fallback.auto);
        }, policy.askTimeoutSeconds * 1000);
        entry.timer.unref();
      }
      this.host.onParked?.(kind, requestId);
      if (this.host.watcherCount() === 0) {
        if (kind === "permission") this.host.onPermissionRequest(entry);
        else this.host.onElicitationRequest(entry);
      }
    });
  }

  /** What the policy answers this request with, or null to park it for a human.
      Null is the honest outcome in two different cases and they are not worth
      separating here: the stance is `ask`, or the stance is decided but the
      agent advertised no option shaped like it — see `optionFor`. */
  private decide(
    policy: AutonomyPolicy,
    kind: "permission" | "elicitation",
    request: acp.RequestPermissionRequest | acp.CreateElicitationRequest,
  ): { response: unknown; auto: AutoAnswer } | null {
    if (kind === "elicitation") {
      if (policy.elicitations !== "decline") return null;
      /* `decline` and not `cancel`: the bridges read a decline as "the user
         skipped this question" and the turn carries on, where a cancel aborts
         the tool call that asked. An unattended run should get on with it. */
      return { response: { action: "decline" }, auto: { answer: "decline", timedOut: false } };
    }
    const permission = request as acp.RequestPermissionRequest;
    /* `toolCall.kind` is optional and nullable in the protocol, and an agent
       that omits it is saying nothing — which falls to `default`, never to a
       guess made from the tool's name. */
    const stance = stanceFor(policy, permission.toolCall?.kind);
    if (stance === "ask") return null;
    const option = optionFor(permission.options, stance);
    if (!option) return null;
    return {
      response: { outcome: { outcome: "selected", optionId: option.optionId } },
      auto: { answer: stance, timedOut: false },
    };
  }

  /** The answer for a question nobody came to. `deny` still speaks the agent's
      own vocabulary where it offered one; with no reject-shaped option there is
      nothing to select, so it degrades to `cancelled` — which is what an
      unanswerable question has always meant here. */
  private fallback(
    kind: "permission" | "elicitation",
    askFallback: "deny" | "cancel",
    request: acp.RequestPermissionRequest | acp.CreateElicitationRequest,
  ): { response: unknown; auto: AutoAnswer } {
    if (kind === "elicitation") {
      const answer = askFallback === "deny" ? "decline" : "cancel";
      return { response: { action: answer }, auto: { answer, timedOut: true } };
    }
    const option =
      askFallback === "deny"
        ? optionFor((request as acp.RequestPermissionRequest).options, "deny")
        : null;
    if (option) {
      return {
        response: { outcome: { outcome: "selected", optionId: option.optionId } },
        auto: { answer: "deny", timedOut: true },
      };
    }
    return { response: { outcome: { outcome: "cancelled" } }, auto: { answer: "cancel", timedOut: true } };
  }

  /**
   * A URL-mode elicitation finished out of band. Accept it here rather than
   * relaying the notification and waiting for a browser: the flow is already
   * complete, and if nobody is attached there is no browser to wait for — the
   * agent would block on a question that has been answered.
   */
  onElicitationComplete(elicitationId: string): void {
    for (const entry of this.pending.values()) {
      if (entry.kind !== "elicitation") continue;
      if (entry.requestId !== elicitationId && entry.toolCallId !== elicitationId) continue;
      this.settle(entry, { action: "accept" } as unknown as never);
      return;
    }
  }

  // ---- us -> agent ----

  /**
   * Send a prompt. Returns as soon as it is dispatched: `session/prompt` only
   * answers at turn end, and turn end already reaches every peer as an event —
   * so a prompt that fails is reported once, on `turn_ended`, rather than twice
   * in two shapes.
   */
  async prompt(
    text: string,
    origin: Peer | undefined,
    turnId: string,
    /** `suffix` reaches the agent and nothing else: never the journal, the
        bubble or the mention links (a persona change, `personaSwitchBlock`). */
    opts: { attachments?: AttachmentRef[]; forceLink?: boolean; suffix?: string } = {},
  ): Promise<{ deferred: boolean }> {
    const sessionId = this.requireSession();
    const attachments = opts.attachments ?? [];
    /* The other peers never see this command (it goes to the agent, not to
       them), so tell them a turn started and whose words started it — and what
       it carried. The refs are journaled with the event, which is what makes a
       replayed user bubble still draw its chips with nothing else stored.

       A STEER is the one case where this is not said at once. Its words join a
       turn that is mid-step — mid-thought, or with a tool call still running —
       and no runtime reads them until that step ends: ours drains its
       `steerQueue` in `prepareStep`, and the others cannot act on a second
       prompt any sooner either. Announcing it here would draw the bubble in
       the middle of the step it is not part of, and — because the runtimes
       journal the message where they actually take it — a reload would then
       move it. So the event is held and emitted at the boundary, which is the
       position the replay will agree with. */
    const started: ThreadEvent = {
      ev: "turn_started",
      seq: 0,
      turnId,
      text,
      ...(attachments.length > 0 ? { attachments } : {}),
    };
    /* Any prompt joining a turn already in flight. Not "only while a tool is
       running": there is no moment in a running turn that ACP reports as being
       BETWEEN steps, so a steer typed mid-thought is just as mid-step as one
       typed mid-tool — the model is streaming, and it will not read the new
       words until it stops. Deferring on `inflight` alone is the rule that
       covers both; what varies is only which boundary marker releases it. */
    const deferred = this.inflight > 0;
    if (deferred) {
      /* No origin, exactly as a drained queue item has none: the sender is not
         drawing this bubble itself any more (it cannot — it does not know when
         the step ends), so it needs the event as much as every other peer. */
      this.pendingSteers.push({ id: randomUUID(), createdAt: Date.now(), event: started, origin: undefined });
      this.host.onHeldSteersChanged();
    } else this.host.emit(started, origin);
    const opensTurn = this.inflight === 0;
    if (opensTurn) this.decode.start();
    if (this.inflight === 0) {
      this.currentTurnId = turnId;
      this.currentTurnPrompt = text;
      this.callSteps = 0;
      this.lastSeenMessageId = null;
      this.closingProse = "";
      this.turnFailure = undefined;
      this.host.markTurnStderr();
      this.turnStartedAt = performance.now();
      this.turnToolDurationMs = 0;
      this.toolWindowStartedAt = null;
      this.ttftSent = false;
      this.ttftFrom = null;
    }
    /* The turn is in flight from **here**, not from the dispatch below, and the
       gap between the two is an `await`.
     *
     * A steer counted itself against `inflight` only after its attachments had
     * been read, and reading them is a database round trip now. The turn it was
     * joining could answer inside that window: its settle took `inflight` to
     * zero and cleared `currentTurnId`, and the steer's own answer then arrived
     * to a turn that no longer existed — "logical turn ended without an id",
     * with the whole thread's process taken down by the throw. Counted here,
     * the turn stays open across the join, which is what a steer means. */
    this.inflight++;
    // A prompt of ours is the turn now, not a goal working on its own.
    if (opensTurn) this.sayBackground();
    /* Decided here, at send. Reading the files costs a `readFileSync` per
       attachment and the base64 is never held between turns. */
    let attach: Awaited<ReturnType<typeof attachmentBlocks>>;
    try {
      attach = await attachmentBlocks({
        refs: attachments,
        caps: this.agentCapabilities.promptCapabilities,
        cwd: this.cwd,
        forceLink: opts.forceLink,
        ...(await this.host.deliveryContext()),
      });
    } catch (error) {
      // Nothing was sent, so nothing will answer: give the count back by hand,
      // or the thread reads as busy for as long as it lives.
      this.releaseJoin();
      throw error;
    }
    for (const note of attach.notes) {
      // Logged even on the happy branch: "sent as an image" is the line that
      // makes the degrade below it legible when it appears.
      console.log(`[attachments] ${note.name}: ${note.delivery} — ${note.reason}`);
    }
    const outgoing = text + attach.textSuffix + (opts.suffix ?? "");
    /* Three kinds of block, and only the first is the prompt.

       The text is what the user typed. The attachment blocks are the bytes
       they attached, each on the branch `resolveDelivery` picks for it
       against this runtime's capabilities and this thread's model — which
       is decided HERE, at send, and never at attach time, because a message
       queued twenty minutes ago must be resolved against the model it is
       actually being sent to. And the links are what an `@path` in the text
       refers to, for an agent that reads the protocol rather than the
       prose; a link is made for any `@path` that names something that
       exists, anywhere on the machine — see mentions.ts.

       `attachmentBlocks` may append to the text as well (a materialised
       path, or `[attached: shot.png]`), for the reason mentions.ts states:
       the text is what every runtime reads without being taught anything. */
    const prompt: acp.ContentBlock[] = [
      { type: "text", text: outgoing },
      ...attach.blocks,
      ...mentionLinks(this.cwd, text + attach.textSuffix),
    ];
    this.conn.ledger?.noteTurn(sessionId, turnId);
    /* A runtime with a steering door takes a mid-turn message INTO the running
       turn; a plain `session/prompt` there is a second turn it queues behind
       the first (claude-agent-acp, codex-acp). Its answer is not the turn's
       end — the original prompt's is — so the count taken above is given back
       here rather than by a settle. `promptRequired` means the runtime's turn
       ended under us: the plain prompt below opens the next one, as before. */
    if (deferred && this.steering && (await this.steerInto(sessionId, prompt))) {
      this.releaseJoin();
      return { deferred };
    }

    const sent = { text, done: false };
    this.outstanding.add(sent);
    /* Answered once: by the agent, or by `close()` on a process that stays up
       — whichever comes first. */
    const once = <A extends unknown[]>(fn: (...args: A) => unknown) => (...args: A) => {
      if (sent.done) return;
      sent.done = true;
      this.outstanding.delete(sent);
      return fn(...args);
    };
    void this.connection.agent
      .request(acp.methods.agent.session.prompt, { sessionId, prompt }, {
        cancellationSignal: this.lifetime.signal,
        stopWaitingOnCancel: true,
      })
      .then(
        once(async (response: acp.PromptResponse) =>
          await this.settleTurn(
            response.usage ?? null,
            undefined,
            text,
            response.stopReason,
            parseSessionFailure(response._meta),
            generationFromMeta(response._meta),
          ),
        ),
        once((error: unknown) => this.onPromptRejected(error, text)),
      );
    return { deferred };
  }

  /**
   * A prompt came back an error — or the connection under it went away.
   *
   * The second case is why this is not a one-liner. When the agent dies the SDK
   * rejects instantly with "ACP connection closed", which explains nothing,
   * while the explanation is on stderr and has not finished arriving. So the
   * turn is *held* until `close()`, which the manager calls once the process's
   * pipes have drained and it knows how the process ended. Reporting straight
   * away would tell every peer the turn failed and say nothing about why.
   */
  private onPromptRejected(error: unknown, text: string): void {
    if (this.connection.signal.aborted && !this.closed) {
      this.held.push(text);
      return;
    }
    const spent = spendFromError(toWireError(error));
    void this.settleTurn(spent.usage, this.host.enrichError(spent.error), text, undefined, undefined, spent.generation);
  }

  /**
   * An adopted process still owes (or already sent, into the orphaned pipe) the
   * answer to a `session/prompt` the previous server made. Re-enter that turn
   * and settle it from the answer exactly as a live prompt would — the turn's
   * `turn_started` is already in the journal, so only the end is said here.
   * `OrphanPrompt` comes from `conn.ledger.watchOrphans`.
   */
  adoptTurn(
    turnId: string,
    text: string,
    reply: NonNullable<OrphanPrompt["reply"]> | Promise<NonNullable<OrphanPrompt["reply"]>>,
    /** Epoch ms the turn began (the journal's `turn_started.at`). */
    startedAt?: number,
  ): void {
    if (this.inflight === 0) {
      this.currentTurnId = turnId;
      this.currentTurnPrompt = text;
      this.callSteps = 0;
      this.lastSeenMessageId = null;
      this.closingProse = "";
      this.turnFailure = undefined;
      /* Wall clock from the original start, downtime included: the old server's
         timer died with it, and the journal's stamp is the only clock left. For a
         turn whose reply is already in, the settle is moments away and the
         duration ends at adoption, not at the (unrecorded) real finish. */
      this.turnStartedAt = performance.now() - (startedAt !== undefined ? Math.max(0, Date.now() - startedAt) : 0);
      this.turnToolDurationMs = 0;
      /* Per-tool timings died with the old server; a number from the part seen
         since adoption would be a wrong one, so the turn reports none. */
      this.toolTimeLost = true;
      this.ttftSent = true; // time to first token is unknown too
    }
    this.inflight++;
    void Promise.resolve(reply).then((r) =>
      "error" in r
        ? this.settleTurn(null, this.host.enrichError(toWireError(r.error)), text)
        : this.settleTurn(
            r.result.usage ?? null,
            undefined,
            text,
            r.result.stopReason,
            parseSessionFailure(r.result._meta),
            generationFromMeta(r.result._meta),
          ),
    );
  }

  /**
   * Inject a mid-turn message through the runtime's `_session/steering`
   * extension. True = it joined the running turn; false = the runtime had no
   * turn to join (`promptRequired`) or the door failed, and the caller sends a
   * plain `session/prompt` instead.
   */
  private async steerInto(sessionId: string, prompt: acp.ContentBlock[]): Promise<boolean> {
    try {
      const reply = await this.connection.agent.request<{ outcome?: string }>(
        STEER_METHOD,
        { sessionId, prompt, _meta: { steering: { idleBehavior: "promptRequired" } } },
        { cancellationSignal: this.lifetime.signal, stopWaitingOnCancel: true },
      );
      return reply?.outcome !== "promptRequired";
    } catch (error) {
      // ponytail: any failure falls back to the plain prompt — a steer the door refused is still the user's words.
      console.warn(`[acp] ${STEER_METHOD} failed, sending as a prompt:`, toWireError(error).message);
      return false;
    }
  }

  /** Give back an `inflight` count that will never get an answer of its own (a
      steering join, a prompt that failed before dispatch). If the turn's own
      answer came while it was out, that answer was parked by `settleTurn`, and
      settling with it now is what ends the turn. */
  private releaseJoin(): void {
    const parked = this.parkedSettle;
    if (this.inflight === 1 && parked) {
      this.parkedSettle = undefined;
      void this.settleTurn(...parked);
      return;
    }
    this.inflight--;
    this.sayBackground();
  }

  private async settleTurn(
    usage: acp.Usage | null,
    error: WireError | undefined,
    text: string,
    stopReason?: acp.StopReason,
    /** The AIR record of a turn that failed while answering `end_turn` — a
        steer's answer can carry one too, so the last one seen is kept until
        the turn itself ends. */
    failure?: SessionFailure,
    /** The runtime's own reading of what it wrote and how long that took —
        preferred over the clock below, which can only see prose. The last one
        seen wins, like `failure`: a steer's answer may carry the turn's. */
    reported?: TurnGeneration | null,
  ): Promise<void> {
    if (failure) this.turnFailure = failure;
    /* A steer's answer may carry the turn's reading: a real one replaces what
       was seen, "measured nothing" only fills a gap, silence changes nothing. */
    if (reported) this.reportedGeneration = reported;
    else if (reported === null) this.reportedGeneration ??= null;
    // Steering: a second prompt sent mid-turn keeps the turn open. Only the one
    // that empties the set ends it.
    if (--this.inflight > 0) {
      /* Kept for `releaseJoin`: a join still out may be all that holds the
         turn open, and this answer is then the turn's end it has to settle. */
      this.parkedSettle = [usage, error, text, stopReason, failure, reported];
      return;
    }
    this.parkedSettle = undefined;
    /* The turn is over, so every step in it is: nothing is still running for a
       held steer to wait on, and its bubble must land before `turn_ended`
       rather than never. Ahead of the emit below for exactly that ordering. */
    if (this.toolWindowStartedAt !== null) {
      this.turnToolDurationMs += performance.now() - this.toolWindowStartedAt;
      this.toolWindowStartedAt = null;
    }
    this.openToolCalls.clear();
    this.flushSteers();
    /* A turn that is over is not retrying. The agent clears its own notice on
       the way out, but a runtime that died mid-backoff never gets to, and a
       retry drawn over a finished turn would never come down. */
    this.setRetry(null);
    /* Server-measured wall clock for the whole logical turn — the denominator
       output tokens/sec is drawn against. Read before clearing: steering joins
       a turn rather than opening one, so this covers every prompt in it. */
    const durationMs =
      this.turnStartedAt !== null ? Math.round(performance.now() - this.turnStartedAt) : undefined;
    const toolDurationMs = durationMs !== undefined && !this.toolTimeLost
      ? Math.min(durationMs, Math.round(this.turnToolDurationMs))
      : undefined;
    const turnFailure = this.turnFailure;
    this.turnFailure = undefined;
    /* An AIR failure answers `end_turn`, but it is a failed turn to everything
       on this side — a workflow step, a signal run, the push, `lastTurnError`,
       the queue's park. The wire keeps `error` as the agent sent it (the
       client draws `failure`); only the server's own verdict reads this. */
    const failed = error ?? (turnFailure?.severity === "error"
      ? { code: -32603, message: turnFailure.details ? `${turnFailure.title}\n${turnFailure.details}` : turnFailure.title }
      : undefined);
    const clocked = this.decode.end(usage);
    /* A runtime that timed its calls is believed, including when it timed none:
       `null` is its "nothing I would stand behind", and the clock below sees
       the same output and cannot tell a buffered burst from writing. */
    const generation = this.reportedGeneration === undefined ? clocked : (this.reportedGeneration ?? undefined);
    this.reportedGeneration = undefined;
    this.turnStartedAt = null;
    this.turnToolDurationMs = 0;
    this.toolTimeLost = false;
    /* The session has content now, so the agent has written it down and a later
       `session/load` can find it. Before this point its id is unloadable, and
       recording an unloadable id is how a thread loses the transcript it had.
       Reported even for a failed turn: the prompt still reached the agent, and
       what makes the session findable is that it recorded anything at all. */
    if (this.acpSessionId) this.host.onSessionDurable();
    const turnId = this.currentTurnId;
    if (turnId) this.lastTurn = { id: turnId, endedAt: Date.now() };
    const promptText = this.currentTurnPrompt ?? text;
    const reply = this.closingProse.trim();
    this.closingProse = "";
    this.commands.clear();
    this.currentTurnId = null;
    this.currentTurnPrompt = null;
    if (!turnId) throw new Error("logical turn ended without an id");
    /* A cancelled turn is a SUCCESS on the wire — the agent answers the prompt
       with `stopReason: "cancelled"` — which is why the reason is read here and
       not only the error. Any other cancel (a deadline, a hold given up on,
       a signal run) parks the queue; a person's Stop drains it, because the
       queued rows were waiting for this turn to end and it has. A failure
       parks it either way. */
    const stopDrains = this.stopDrainsQueue;
    this.stopDrainsQueue = false;
    const interrupted = failed !== undefined || stopReason === "cancelled";
    // Read by the `sayBackground` after `turn_ended` below.
    this.goalStopped = interrupted;
    const continued =
      (!interrupted || (stopDrains && failed === undefined)) && !this.closed && (await this.host.hasQueued());
    this.host.emit({
      ev: "turn_ended",
      seq: 0,
      turnId,
      usage,
      error,
      promptText,
      ...(continued ? { continued: true } : {}),
      ...(turnFailure ? { failure: turnFailure } : {}),
      ...(this.lastSeenMessageId ? { lastMessageId: this.lastSeenMessageId } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(toolDurationMs !== undefined ? { toolDurationMs } : {}),
      ...(generation ? { generation } : {}),
    });
    /* After `turn_ended`, so a peer reads the turn over and then the goal
       still working; before `onTurnSettled`, whose "Turn finished" reads it. */
    this.sayBackground();
    this.releaseIdle();
    this.host.onTurnSettled({
      error: failed,
      interrupted,
      continued,
      turnId,
      promptText: promptText ?? undefined,
      ...(reply ? { reply } : {}),
      ...(usage ? { tokens: usage.totalTokens } : {}),
    });
  }

  /** A staged pick, taken — `say` is "a person asked for this" for a caller
      with no peer to name (the staged change reaches here at a turn's start,
      long after the socket that picked it). Per pick, never thrown: a setting
      the agent has since renamed must not fail the message it rode in on. */
  async applyPicks(picks: { modeId?: string; options?: Record<string, string | boolean> }): Promise<void> {
    if (picks.modeId !== undefined && picks.modeId !== this.modes?.currentModeId) {
      await this.setMode(picks.modeId, undefined, true).catch((error) => this.pickRefused("Mode", error));
    }
    for (const [id, value] of Object.entries(picks.options ?? {})) {
      const current = this.configOptions.find((o) => o.id === id);
      if (current && current.currentValue === value) continue;
      await this.setConfigOption(id, value, undefined, true).catch((error) =>
        this.pickRefused(current?.name ?? id, error),
      );
    }
  }

  private pickRefused(what: string, error: unknown): void {
    console.warn(`the agent refused the staged ${what} change`, error);
    this.noteConfigChange("Profile", undefined, `staged ${what} change dropped — the agent refused it`);
  }

  async setMode(modeId: string, origin?: Peer, say = origin !== undefined): Promise<void> {
    const sessionId = this.requireSession();
    const oldId = this.modes?.currentModeId;
    await this.connection.agent.request(acp.methods.agent.session.setMode, { sessionId, modeId });
    /* Only what the agent advertised: a runtime that accepts an unknown id
       anyway must not get it recorded, or the row names a mode no later
       revive can ask for. A refusal throws above, so reaching here means the
       agent claims to run as this — which is worth recording only when it is
       one of the modes it offers. */
    if (this.modes && this.modes.availableModes.some((m) => m.id === modeId)) {
      this.modes = { ...this.modes, currentModeId: modeId };
    }
    /* Model and effort are process env the respawn rebuilds from the session
       record; the mode is the same kind of spawn input — a revive with no live
       process to copy from (idle-retired, pre-restart) puts it back from the
       row instead of coming back on the agent's default. */
    this.reportState({ modeId });
    /* A mode switch is part of what happened in this thread, so it gets a
       transcript row of its own (`noteConfigChange` for when it lands).

       Gated on `origin`, which is the whole of "a person asked for this": the
       socket command passes the peer that sent it, and every *internal* caller
       — a draft's pick, a respawn putting back what it captured — passes
       nothing. Gating on `promptActive` instead only worked by accident, since
       a restore happens to run between turns; the moment one did not, a
       respawn would have narrated its own bookkeeping back to the reader as
       changes they never made. */
    if (say && oldId !== undefined && oldId !== modeId) {
      /* The runtime reports the new mode either way. Said plainly it would claim
         that a turn still running without questions had begun to ask. */
      const later = this.promptActive && this.modeTakes === "next-turn" ? ", from the next turn" : "";
      this.noteConfigChange("Mode", this.modeName(oldId), `${this.modeName(modeId)}${later}`);
    }
    this.emitConfig(origin);
  }

  async setConfigOption(
    configId: string,
    value: string | boolean,
    origin?: Peer,
    say = origin !== undefined,
  ): Promise<acp.SessionConfigOption[]> {
    const sessionId = this.requireSession();
    const before = this.configOptions.find((o) => o.id === configId);
    const beforeValue = before?.type === "select" ? before.currentValue : undefined;
    const response = await this.connection.agent.request(
      acp.methods.agent.session.setConfigOption,
      {
        sessionId,
        configId,
        // The request is a discriminated union and only the boolean variant
        // carries its tag: a bare string value IS the default variant, while a
        // bare boolean matches neither and agents reject it.
        ...(typeof value === "boolean" ? { type: "boolean" as const, value } : { value }),
      } as acp.SetSessionConfigOptionRequest,
    );
    const back = response.configOptions ? this.takeOptions(response.configOptions) : [];
    /* Model and reasoning effort are process env: `respawn` rebuilds them from
       the session record every time it revives a retired thread. A change made
       over ACP never touches that record, so without this the thread comes back
       on the model the user switched away from. */
    const after = this.configOptions.find((o) => o.id === configId);
    const category = after?.category ?? before?.category;
    if (typeof value === "string" && category === "model") {
      this.reportState({ model: value });
    } else if (typeof value === "string" && category === "thought_level") {
      this.reportState({ effort: value });
    } else {
      /* Everything else the agent offers — and this is the half that had no row
         to come back from. Model, effort and the mode have columns of their
         own and are reported above (and by `setMode`); the rest were readable
         only off the live process, so a thread revived without one came back
         on the agent's defaults with nothing saying it had. */
      this.reportState({ configChoices: this.choices() });
    }
    /* Like `setMode` above, and gated the same way: a model or effort switch a
       *person* made draws its own row (`Model: Fast → Smart`). A boolean
       toggle and an uncategorised option stay silent state updates — they have
       no shared vocabulary to name them with, and `configOptions` on the wire
       already says what they are set to.

       `origin` is also what keeps this quiet for `setByCategory`, which is how
       `applyConfigLive` places a model the /config door already owns: that
       door writes the row itself (`SessionManager.noteConfig`), and gating on
       `promptActive` used to mean the same change was announced once live and
       not at all when it cost a respawn. */
    const newValue =
      after?.type === "select" ? after.currentValue : typeof value === "string" ? value : undefined;
    if (
      say &&
      typeof newValue === "string" &&
      (category === "model" || category === "thought_level") &&
      (beforeValue === undefined || beforeValue !== newValue)
    ) {
      const label = category === "model" ? "Model" : "Effort";
      const picker =
        after?.type === "select" ? after : before?.type === "select" ? before : undefined;
      const from = beforeValue !== undefined ? selectValueName(picker, beforeValue) : undefined;
      const to = selectValueName(picker, newValue);
      this.noteConfigChange(label, from, to);
    }
    this.emitConfig(origin);
    await this.putBack(back);
    return this.configOptions;
  }

  /** Whether this thread can be paused at all — by the runtime's own pair,
      or by the harness's hooks. One answer for the UI either way. */
  get canPause(): boolean {
    return this.nativePause || this.pauseViaHooks;
  }

  /** The runtime advertised `_daedalus/session/pause` at the handshake. Wins
      over the hooks: it holds inside the step, where they only can between. */
  private get nativePause(): boolean {
    const meta = this.agentCapabilities._meta as Record<string, unknown> | null | undefined;
    return Boolean(meta?.[PAUSE_CAPABILITY]);
  }

  /** Whether the runtime takes a compaction *request* — not whether it
      compacts, which any runtime may do on its own and report. */
  get canCompact(): boolean {
    const meta = this.agentCapabilities._meta as Record<string, unknown> | null | undefined;
    return Boolean(meta?.[COMPACT_CAPABILITY]);
  }

  /** Whether the runtime answers ACP's own `session/fork` — the spec
      capability, not the jetbrains.air fork-point extension (`AgentDef.rewindVia`
      is what says whether this runtime honors *that*). `forkAt` throws rather
      than asking the agent when this is false, so a caller mistake fails here
      instead of round-tripping to a process that will refuse the request. */
  get canFork(): boolean {
    return Boolean(this.agentCapabilities.sessionCapabilities?.fork);
  }

  /**
   * Fork this session at `messageId` — the jetbrains.air extension both
   * claude-code and codex honor (`AgentDef.rewindVia === "acp-fork-point"`),
   * carried as `_meta` on the spec's own `session/fork` since ACP itself has
   * no notion of a fork *point*, only a fork. Claude Code forks up to and
   * including that message; Codex resolves it to a turn and forks up to and
   * including that turn — either way, the id a caller wants here is the last
   * one the turn *before* the one being discarded produced (`turn_ended.lastMessageId`).
   *
   * Modeled on `newSession`/`loadSession` for how the request is built, but
   * unlike either this is not called from `BridgeOptions` — there is no
   * persona or config choice to fold in, only the session already open on
   * this process, so `cwd` and `mcpServers` are this bridge's own rather than
   * read off a fresh set of options.
   *
   * Returns a new, unloaded, unproven session id on the agent's side — same
   * as any other id this bridge has never itself adopted. The caller (outside
   * this file) owns deciding what happens with it: nothing here calls
   * `adoptSession` or otherwise touches this bridge's state, because the
   * intended use is a fresh bridge against the returned id, exactly like any
   * other fork-and-load.
   */
  async forkAt(messageId?: string): Promise<{ sessionId: string }> {
    if (!this.canFork) throw new Error("this agent cannot fork sessions");
    const sessionId = this.requireSession();
    const response = await this.connection.agent.request(acp.methods.agent.session.fork, {
      sessionId,
      cwd: this.cwd,
      mcpServers: this.mcpServers,
      /* The same `systemPrompt` the source session was given, as the spec asks
         (only ever present when the runtime advertised it); the `_meta` doors
         are not repeated here — the fork is loaded by a fresh bridge, whose
         `session/load` carries them. */
      ...this.sessionSystemPrompt(),
      /* Omitted when the caller asked for the tip: the extension is what names
         a *where*, and a fork with no where is the spec's own fork-at-tip. */
      ...(messageId === undefined ? {} : { _meta: { jetbrains: { air: { fork: { version: 1, messageId } } } } }),
    });
    return { sessionId: response.sessionId };
  }

  /**
   * Hold the turn at its next step boundary. The agent answers at once — the
   * hold takes effect when the step in flight ends, and the flag, not the
   * step, is what the peers are told — and a session with no turn open holds
   * its next prompt at its first step. Not a cancel: nothing is thrown away.
   */
  async pause(): Promise<{ paused: boolean }> {
    return this.setPaused(true);
  }

  async resume(): Promise<{ paused: boolean }> {
    return this.setPaused(false);
  }

  /**
   * Ask the runtime to summarize its context now.
   *
   * Nothing is journaled here and no state is held: the compaction announces
   * itself as ordinary `compaction_update` / `compaction_summary_chunk`
   * updates, which are already journaled and replayed like every other update,
   * so a peer that joins afterwards reads the compaction where it happened
   * rather than being told about it separately. The reply is the command's one
   * `reply` and nothing more.
   */
  /** Whether the runtime can be asked to end a retry backoff now
      (`_meta["daedalus/retry-now"]`). Absent on anything older, so the button
      is not drawn there. */
  get canRetryNow(): boolean {
    const meta = this.agentCapabilities._meta as Record<string, unknown> | null | undefined;
    return Boolean(meta?.[RETRY_NOW_CAPABILITY]);
  }

  /** End the backoff the turn is waiting out now, without cancelling it.
      Answers whether a backoff was waiting; nothing is journaled — the retry
      notice clears itself when the attempt starts, as it always does. */
  async retryNow(): Promise<{ woken: boolean }> {
    if (!this.canRetryNow) throw new Error("this agent cannot retry sooner — it has no backoff to skip");
    const sessionId = this.requireSession();
    const reply = await this.connection.agent.request<{ woken?: boolean }>(RETRY_NOW_METHOD, { sessionId });
    return { woken: reply?.woken ?? false };
  }

  /** Whether the runtime takes a per-job stop for its background shell
      commands (`_meta["daedalus/kill-shell"]`). Absent on anything older, so
      no cancel is drawn on a job row there. */
  get canKillShell(): boolean {
    const meta = this.agentCapabilities._meta as Record<string, unknown> | null | undefined;
    return Boolean(meta?.[KILL_SHELL_CAPABILITY]);
  }

  /** Ask the runtime to stop one background shell job. Answers whether the
      job was running; an id that already ended is `false`, never an error. */
  async killShell(jobId: string): Promise<{ stopped: boolean }> {
    if (!this.canKillShell) throw new Error("this agent does not take a stop for its background commands");
    const sessionId = this.requireSession();
    const reply = await this.connection.agent.request<{ stopped?: boolean }>(KILL_SHELL_METHOD, {
      sessionId,
      jobId,
    });
    return { stopped: reply?.stopped ?? false };
  }

  /** Move the command of a running tool call to the background. Answers whether
      it moved; one that ended first is `false`, never an error. */
  async backgroundCommand(toolCallId: string): Promise<{ moved: boolean }> {
    const meta = this.agentCapabilities._meta as Record<string, unknown> | null | undefined;
    if (!meta?.[BACKGROUND_COMMAND_CAPABILITY]) throw new Error("this agent cannot move a running command to the background");
    const sessionId = this.requireSession();
    const reply = await this.connection.agent.request<{ moved?: boolean }>(BACKGROUND_COMMAND_METHOD, {
      sessionId,
      toolCallId,
    });
    return { moved: reply?.moved ?? false };
  }

  async compact(): Promise<CompactReply> {
    if (!this.canCompact) throw new Error("this agent decides for itself when to compact");
    const sessionId = this.requireSession();
    const reply = await this.connection.agent.request<Partial<CompactReply>>(COMPACT_METHOD, {
      sessionId,
    });
    return {
      compacted: reply?.compacted ?? false,
      deferred: reply?.deferred ?? false,
      turnActive: reply?.turnActive ?? false,
    };
  }

  private async setPaused(paused: boolean): Promise<{ paused: boolean }> {
    if (!this.canPause) throw new Error("this agent cannot be paused — only cancelled");
    if (!this.nativePause) {
      /* The hooks need nothing said to the agent: the hold is the gate, and
         `setHold` is what shuts and opens it. */
      this.setHold(paused, this.pausedReason ?? "user", this.pausedError);
      return { paused: this.paused };
    }
    const sessionId = this.requireSession();
    const reply = await this.connection.agent.request<{ paused?: boolean }>(paused ? PAUSE_METHOD : RESUME_METHOD, { sessionId });
    /* A resume lets go of both reasons, so it clears the error with the hold;
       a pause the user asked for never overwrites a failure that is already
       waiting — the reason the turn stopped is the more useful of the two. */
    this.setHold(reply?.paused ?? paused, this.pausedReason ?? "user", this.pausedError);
    return { paused: this.paused };
  }

  /** The `_session/goal` actions this runtime advertised at the handshake —
      what `planGoalAction` gates on and `session_config.goalActions` says. */
  get goalActions(): readonly GoalAction[] {
    return this.goalActionsOffered;
  }

  /** The goal as this process last said it; undefined until it has. */
  get goal(): ThreadGoal | null | undefined {
    return this.goalSeen;
  }

  /** Absolute and live-only, to every peer including the one that asked; the
      manager keeps the newest on the session and drops a repeat. */
  private sayGoal(goal: ThreadGoal | null): void {
    this.host.emit({ ev: "goal", goal });
  }

  /**
   * `pause` or `clear`, straight to the runtime's `_session/goal` — used only
   * into a running turn, which already has a turn of the harness's around it
   * (an idle thread sends a `/goal` message instead; see `planGoalAction`).
   * The outcome is the runtime's next snapshot, not this reply. Gated by the
   * caller; re-checked here so no request reaches a runtime that never listed
   * the action.
   *
   * Bounded the way a steer is not: a handler may do real work before it
   * answers (Claude's steers the command into the turn), and a reply that
   * waited on it held the socket's command. Past `timeoutMs` the reply is an
   * error saying so, while the request stays out — a late answer is logged,
   * and the snapshot it produces still moves the chip.
   */
  async requestGoal(action: "pause" | "clear", timeoutMs = GOAL_REQUEST_TIMEOUT_MS): Promise<Record<string, never>> {
    if (!this.goalActionsOffered.includes(action)) throw new Error(`this agent's goals cannot be asked to ${action}`);
    const sessionId = this.requireSession();
    const request = this.connection.agent.request<unknown>(
      GOAL_METHOD,
      { sessionId, action },
      { cancellationSignal: this.lifetime.signal, stopWaitingOnCancel: true },
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        request.catch((error) => console.warn(`[acp] late ${GOAL_METHOD} ${action} failed:`, toWireError(error).message));
        reject(new Error(`the agent did not answer the goal ${action} in ${Math.round(timeoutMs / 1000)}s — it may still apply`));
      }, timeoutMs);
      timer.unref();
    });
    try {
      await Promise.race([request, late]);
    } finally {
      clearTimeout(timer);
    }
    return {};
  }

  /** A hold the agent took on its own — a turn that failed rather than ended.
      The turn is still open (`inflight` is unchanged), so nothing settles and
      nothing is journaled: this is state, like the pause it rides on. */
  onAgentPaused(params: PausedParams): void {
    const paused = params.paused !== false;
    const error: WireError | null =
      paused && params.reason === "error"
        ? this.host.enrichError({
            code: -32603,
            message: params.message || "the model provider returned an error",
            ...(params.detail ? { data: { details: params.detail } } : {}),
          })
        : null;
    this.setHold(paused, params.reason ?? "user", error);
  }

  /**
   * The turn is retrying, or has stopped. Nothing is asked of us: like the
   * hold, saying the state is the whole of the contract.
   *
   * The failure goes through `enrichError` exactly as a hold's does, so the
   * agent's stderr is spliced in here too and the sentence a reader sees while
   * the turn retries is the same one they would see if it ran out and held.
   */
  onAgentRetry(params: RetryParams): void {
    const attempt = params.attempt ?? null;
    this.setRetry(
      attempt === null
        ? null
        : {
            attempt,
            ...(params.of ? { of: params.of } : {}),
            ...(params.delayMs ? { delayMs: params.delayMs } : {}),
            error: this.host.enrichError({
              code: -32603,
              message: params.message || "the model provider returned an error",
              ...(params.detail ? { data: { details: params.detail } } : {}),
            }),
          },
    );
  }

  /** Whether this thread's agent has background work still running. Read by
      every list about a thread nobody is watching (the session row's
      `backgroundActive`) and handed to a peer on `caught_up`, so "still
      working, no turn open" is a fact about the thread rather than a guess the
      browser makes from a transcript it had to have open to see. */
  get background(): boolean {
    if (this.runsActive || this.shellJobs > 0) return true;
    for (const state of this.backgroundTasks.values()) if (state === "running") return true;
    return this.goalWorking;
  }

  /** A goal the runtime says is `active` while none of our prompts is in
      flight: it is working on turns of its own. Codex runs each continuation as
      a turn after the harness's prompt has answered, with no `session/prompt`
      of ours around it, so without this the thread read idle, was retired from
      under the run, and said "Turn finished" while it worked on. Keyed on the
      snapshot and the runtime's own word — no runtime id. A runtime that
      advertises `GOAL_IN_PROMPT_CAPABILITY` never works outside a prompt: the
      Daedalus agent leaves a goal `active` after an `end_turn` it did not
      continue (a cap of 0, a `max_tokens` stop) and re-publishes it on load,
      and read as work either kept the thread busy with nothing running. A
      closed process works on nothing. Public because it is also where a goal
      control is sent (`SessionManager.goal`): work going on is a turn to
      join, so pause and clear go to the request rather than queue behind it. */
  get goalWorking(): boolean {
    return (
      this.goalSeen?.status === "active" &&
      !this.promptActive &&
      !this.goalStopped &&
      !this.closed &&
      !this.goalInPrompt
    );
  }

  private get goalInPrompt(): boolean {
    const meta = this.agentCapabilities._meta as Record<string, unknown> | null | undefined;
    return Boolean(meta?.[GOAL_IN_PROMPT_CAPABILITY]);
  }

  /** A turn of ours ended cancelled or failed, and the runtime has published
      no different snapshot since. A Stop leaves the goal `active` on the
      runtimes whose continuation is inside the prompt (the Daedalus agent's
      loop, Claude's Stop hook), and read as working it would keep the thread
      busy — never retired, never notified — with nothing running. A runtime
      that does work on publishes as it goes, which takes this back. */
  private goalStopped = false;

  /** The agent's word on its backgrounded shell commands: how many still run,
      and which. Live-only, like the rest of `background`, and absolute. The
      list goes out before the count, so a line that turns busy already knows
      what with; a `notice` (a job that ended between turns) goes out last,
      once the count no longer holds it. */
  onAgentBackgroundShell(params: BackgroundShellParams): void {
    const shells = readBackgroundShells(params.jobs);
    if (shells) this.setShells(shells);
    if (typeof params.running === "number" && Number.isFinite(params.running)) {
      this.shellJobs = Math.max(0, Math.floor(params.running));
      this.sayBackground();
    }
    if (typeof params.notice === "string" && params.notice.trim()) this.host.onBackgroundNotice(params.notice);
  }

  /** The background shell jobs as the agent last listed them (`caught_up.shells`). */
  get backgroundShells(): readonly BackgroundShell[] {
    return this.shells;
  }

  /* Absolute and said on change only: a progress beat whose tail did not move
     re-renders nothing on any device. */
  private setShells(shells: BackgroundShell[]): void {
    const said = JSON.stringify(shells);
    this.shells = shells;
    if (said === this.shellsSaid) return;
    this.shellsSaid = said;
    this.host.emit({ ev: "shells", shells });
  }

  /** The runner's word on whether this thread has live asks/workflow runs. */
  setRunsActive(active: boolean): void {
    this.runsActive = active;
    this.sayBackground();
  }

  /** Follow the AIR async-task lifecycle for the only kind of task that is user
      work: a dynamic workflow. The rest — a backgrounded shell command, a
      monitor, a subagent the CLI keeps warm — is already drawn where it is (its
      own tool call) and is not what a thread reading busy means, which is the
      same line the client's own reducer draws. */
  private trackBackground(update: SessionUpdate): void {
    if (update.sessionUpdate === "async_task_spawned") {
      if (update.taskType !== "workflow") return;
      this.backgroundTasks.set(update.asyncTaskId, "running");
    } else if (update.sessionUpdate === "async_task_state_update") {
      /* A state for a task this bridge never saw start is a stray — the run
         outlived a respawn, and the new process is not reporting it. */
      if (!this.backgroundTasks.has(update.asyncTaskId)) return;
      this.backgroundTasks.set(update.asyncTaskId, update.state);
    } else return;
    this.sayBackground();
  }

  private sayBackground(): void {
    const active = this.background;
    /* Absolute, live-only, and said on change only — current state like the
       hold and the retry beside it, so `caught_up` carries it for a peer that
       attaches mid-run and a replay never redraws a run that has long ended.
       Every peer including the one that asked: a workflow launched from a
       phone has to read busy on the laptop. */
    if (active === this.backgroundSaid) return;
    this.backgroundSaid = active;
    this.host.emit({ ev: "background", active });
  }

  /** Absolute, so saying it twice is harmless — but a peer re-rendering the
      composer for an unchanged retry is not, and a turn ending is allowed to
      clear a retry that was never set. */
  setRetry(retry: ThreadRetry | null): void {
    if (this.retry === null && retry === null) return;
    this.retry = retry;
    this.host.emit({ ev: "retry", retry });
    /* A retry is the step boundary a held setting notice waits for: the failed
       step persisted nothing, and the next attempt starts after the change. */
    if (retry !== null) this.flushConfigNotices();
  }

  /** Emit the held setting notices now, leaving held steers where they are. */
  private flushConfigNotices(): void {
    const notices = this.pendingSteers.filter(({ event }) => event.ev === "config_notice");
    if (notices.length === 0) return;
    this.pendingSteers = this.pendingSteers.filter(({ event }) => event.ev !== "config_notice");
    for (const { event, origin } of notices) this.host.emit(event, origin);
    this.host.onHeldSteersChanged();
  }

  private setHold(paused: boolean, reason: "user" | "error", error: WireError | null): void {
    const was = this.paused;
    const nextReason = paused ? reason : null;
    const nextError = paused ? error : null;
    /* Absolute, so saying it twice is harmless — but a release is answered in
       the resume's own reply AND announced by the agent's `paused: false`
       notification, and the second of those used to emit the same event
       again. Nothing changed, nothing to say. */
    if (was === paused && this.pausedReason === nextReason && this.pausedError === nextError) return;
    const wasErrorHold = was && this.pausedReason === "error";
    this.paused = paused;
    this.pausedReason = nextReason;
    this.pausedError = nextError;
    if (paused && reason === "error" && this.toolWindowStartedAt !== null) {
      this.turnToolDurationMs += performance.now() - this.toolWindowStartedAt;
      this.toolWindowStartedAt = null;
    }
    if (paused && !was) this.heldSince = Date.now();
    if (!paused) this.heldSince = null;
    this.conn.sessionChanged();
    /* Every way a hold changes comes through here — the toggle, a cancel, a
       dying process — so the gate a hooks-paused thread waits on follows it
       from here and from nowhere else. */
    if (this.pauseViaHooks) setPauseGate(this.host.threadId, paused);
    this.host.emit(this.pausedEvent());
    /* A hold taken on a failure IS a step boundary: the step that failed was
       rolled back, and the first thing the released turn does is read its
       messages — the steers typed while it waited among them. Nothing else
       announces that boundary (the tool calls of the dropped step never
       settle), so without this the bubble waited for the NEXT tool call, and
       a text-only answer put the user's words after the reply they shaped.
       Not for a user's pause: that one may lift mid-stream, and its boundary
       is still the tool call that ends the step. */
    if (wasErrorHold && !paused) {
      this.openToolCalls.clear();
      if (this.toolWindowStartedAt !== null) {
        this.turnToolDurationMs += performance.now() - this.toolWindowStartedAt;
        this.toolWindowStartedAt = null;
      }
      this.flushSteers();
    }
  }

  /** The hold as every peer draws it — the one shape `caught_up` carries and
      the `paused` event is built from, so an attaching reader and a live one
      agree. */
  hold(): ThreadHold {
    return {
      paused: this.paused,
      ...(this.pausedReason ? { reason: this.pausedReason } : {}),
      ...(this.pausedError ? { error: this.pausedError } : {}),
    };
  }

  pausedEvent(): ThreadEvent {
    return { ev: "paused", ...this.hold() };
  }

  /** `drainQueue`: the stopped turn's settle sends what is queued, as a clean
      end would — a person's Stop. Every other caller leaves it parked. */
  async cancel(opts: { drainQueue?: boolean } = {}): Promise<void> {
    if (!this.acpSessionId) return;
    if (opts.drainQueue && this.promptActive) this.stopDrainsQueue = true;
    await this.connection.agent.notify(acp.methods.agent.session.cancel, {
      sessionId: this.acpSessionId,
    });
    /* The agent's cancel abandons its pause with the turn (agent/src/session.ts);
       said here too, so the peers' toggle follows. */
    if (this.paused) {
      this.setHold(false, "user", null);
    }
    /* ACP asks the cancelling client to answer whatever it is still being asked
       with `cancelled` — and a question left open here would be handed to every
       later attacher as if the cancelled turn were still waiting on it. */
    this.settleAll();
  }

  /** Stop one of the runtime's own children: ACP's `session/cancel` on the
      child's id, what the RFD's `capabilities.cancel` offers. False for an id
      this process never spawned. */
  async cancelChild(childId: string): Promise<boolean> {
    if (!this.children.has(childId)) return false;
    await this.connection.agent.notify(acp.methods.agent.session.cancel, { sessionId: childId });
    return true;
  }

  /**
   * A peer answering an open question. First answer wins; a slower peer gets
   * `null` back so the caller can still tell it to clear its card — today that
   * only happened if it had received the winner's broadcast first.
   */
  answer(requestId: string, response: unknown, origin?: Peer): { toolCallId?: string } | null {
    const entry = this.pending.get(requestId);
    if (!entry) return null;
    this.settle(entry, response as never, origin);
    return { toolCallId: entry.toolCallId };
  }

  /** The questions the agent is blocked on right now, as the events a peer
      attaching mid-question needs to see. This is what replaces scanning the
      log for still-open requests: the map holds exactly the open ones. */
  pendingEvents(): ThreadEvent[] {
    return [...this.pending.values()].map((entry) =>
      entry.kind === "permission"
        ? {
            ev: "permission",
            requestId: entry.requestId,
            request: entry.payload as acp.RequestPermissionRequest,
          }
        : {
            ev: "elicitation",
            requestId: entry.requestId,
            request: entry.payload as acp.CreateElicitationRequest,
          },
    );
  }

  private settle(entry: PendingRequest, response: never, except?: Peer, auto?: AutoAnswer): void {
    this.pending.delete(entry.requestId);
    /* Whoever won — a peer, the policy, the ask timeout, a dying process — the
       question is gone, so its fallback timer must go with it. Cleared here
       because this is the one exit every one of those paths takes. */
    if (entry.timer) clearTimeout(entry.timer);
    entry.settle(response);
    this.host.emit(
      {
        ev: "request_answered",
        requestId: entry.requestId,
        toolCallId: entry.toolCallId,
        ...(auto ? { auto } : {}),
      },
      except,
    );
    /* And, when the harness answered rather than a person, say it once more as
       an `update` — which IS journaled, where neither of the two events above
       is. The live pair is what a browser draws; this is what survives to be
       read afterwards by someone asking what an unattended run was allowed to do while
       nobody was watching. Emitted after `request_answered` so the ordering a
       peer sees is unchanged, and only for an auto answer: a human answering
       their own card needs no paper trail, and the tool call the permission
       allowed is journaled regardless. */
    if (auto) this.emitAutonomyAnswer(entry, auto);
  }

  /** The durable half of an auto-answer. Everything it carries is either the
      harness's own vocabulary or a protocol field — never an option name and
      never a vendor tool name, so the record reads the same whichever runtime
      produced it. */
  private emitAutonomyAnswer(entry: PendingRequest, answer: AutoAnswer): void {
    const toolCall =
      entry.kind === "permission" ? (entry.payload as acp.RequestPermissionRequest).toolCall : undefined;
    const update: AutonomyAnswer = {
      sessionUpdate: "_daedalus/autonomy_answer",
      kind: entry.kind,
      ...(entry.toolCallId ? { toolCallId: entry.toolCallId } : {}),
      ...(toolCall?.kind ? { toolKind: toolCall.kind } : {}),
      ...(toolCall?.title ? { title: toolCall.title } : {}),
      answer,
    };
    /* `seq: 0` is the placeholder every `update` leaves here; the event log
       assigns the real one on append (see the emit above). `historyReplay` is
       false because this is something that happened now, not a line the agent
       re-narrated out of a loaded session. */
    this.host.emit({ ev: "update", seq: 0, update, historyReplay: false });
  }

  /**
   * Answer every open question so the agent is not left blocked on one nobody
   * can reach any more. Without this a dying or retired process takes its
   * questions with it and the agent hangs on a promise that will never settle.
   */
  settleAll(): void {
    for (const entry of [...this.pending.values()]) {
      this.settle(
        entry,
        (entry.kind === "permission"
          ? { outcome: { outcome: "cancelled" } }
          : { action: "cancel" }) as never,
      );
    }
  }

  close(reason?: unknown): void {
    if (this.closed) return;
    this.closed = true;
    /* Nor is a shell job: the agent's exit takes its jobs' groups with it, and a
       closed session kills them (`closeJobs`). */
    this.setShells([]);
    this.shellJobs = 0;
    // A goal on a process that is gone is no longer work (`goalWorking`).
    this.sayBackground();
    /* Nothing is held by a process that is gone. Said before the turn below is
       settled, so a reader sees the hold lift and then the failure, rather than
       an error row under a card still offering to continue. A turn that was
       held on a failure is remembered past the lift: the row it ends on has to
       say that the restart ended it, not offer the re-send the card existed to
       avoid — its settled steps are in the transcript, and the next message
       goes on from them. */
    const heldTurn = this.pausedReason === "error";
    if (this.paused) this.setHold(false, "user", null);
    /* A steer held for a step boundary that will never come. The words did
       reach the agent, so the transcript has to show them — a dying process
       must not also swallow the last thing the user said. Before `settleAll`,
       so the bubble precedes the failure it ran into. */
    this.openToolCalls.clear();
    this.commands.clear();
    this.flushSteers();
    this.settleAll();
    /* On a shared process the connection outlives this session, so nothing
       will reject a prompt still out: its turn ends here, like a held one. */
    if (this.conn.shared) {
      for (const sent of this.outstanding) {
        sent.done = true;
        this.held.push(sent.text);
      }
      this.outstanding.clear();
    }
    // Whatever was held for want of an explanation now has one.
    if (this.held.length > 0) {
      const error = this.host.enrichError(
        toWireError(
          heldTurn
            ? new Error(
                "The held turn ended with the restart. Every step it finished is kept above; send the next message to go on from there.",
              )
            : (reason ??
              new Error(
                "This thread's agent process ended before it could answer. The conversation is kept — sending a message starts it again.",
              )),
        ),
      );
      for (const text of this.held.splice(0)) void this.settleTurn(null, error, text);
    }
    this.releaseIdle();
    this.conn.detach(this, this.acpSessionId ?? this.pendingSessionId, reason);
    /* After the detach, so a process of our own has already rejected its
       pending requests with the connection's reason (what `onPromptRejected`
       reads) and the abort finds nothing left to reject. On a shared process
       it is what releases them: the handshake request a close interrupted,
       and the prompt the agent still owes — `outstanding` was drained into
       `held` above, so the rejection lands on a `once` already spent, and
       the SDK sends `$/cancel_request` and drops the eventual answer. */
    this.handshakeAbort?.abort(reason);
    this.lifetime.abort(reason);
  }

  // ---- helpers ----

  /** Human name for a mode id, falling back to the id itself. */
  private modeName(id: string): string {
    return this.modes?.availableModes.find((m) => m.id === id)?.name ?? id;
  }

  /** A mid-turn mode/model/effort change joins `pendingSteers`: like a steered
      prompt it is already in effect, but its transcript row waits for the
      running step to end (`flushSteers`, at the latest the turn's own settle),
      and meanwhile it reads as a held `steer` row in the queue — to every peer
      including the one that asked. Journaled on flush, so it is logged after
      the turn as well as drawn during it.

      **Unless the turn is already held**, which is the whole of the exception:
      the wait exists so a row does not land in the middle of a running step,
      and a held turn is not in the middle of one — it is stopped *at* the
      boundary the wait is waiting for. Held anyway, the row was stranded until
      the user pressed Continue, so changing the model looked like it had done
      nothing; and worse, `heldSteers` renders a pending notice as a `steer`
      row, so the change the user had just made appeared in the queue as a
      message they had not sent. Emit it now: the boundary is here. A turn
      waiting out a retry's backoff is stopped at the same boundary. */
  private holdConfigNotice(text: string, change: ConfigNoticeChange): void {
    const event: ThreadEvent = { ev: "config_notice", seq: 0, text, change };
    if (this.paused || this.retry !== null) {
      this.host.emit(event);
      return;
    }
    this.pendingSteers.push({ id: randomUUID(), createdAt: Date.now(), event, origin: undefined });
    this.host.onHeldSteersChanged();
  }

  /**
   * One transcript row for a setting the *user* changed — the single door for
   * every notice this thread's own settings produce.
   *
   * Two things it settles that used to be settled three different ways.
   *
   * **A change is said whether or not a turn was running.** It used to be said
   * only mid-turn, on the argument that an idle change needs no announcement
   * because the menu already shows where the thread is. But the menu shows the
   * *current* state and the transcript is the record: reading back, "these
   * answers came from a different model than those" is precisely the question,
   * and an idle change is the more consequential of the two — it governs every
   * turn after it, where a mid-turn one governs the rest of one turn. The
   * reader who finds them noisy has a switch (`showConfigNotices`), which is
   * the right place for that argument.
   *
   * **When it lands is still the turn's business.** A turn in flight holds the
   * row for its step boundary (`holdConfigNotice`) so the replay agrees with
   * what was on screen; an idle thread has no boundary to wait for, and a row
   * held for one it will never reach is a change that looks like it did
   * nothing.
   */
  noteConfigChange(
    label: ConfigNoticeLabel,
    from: string | undefined,
    to: string,
    /** A set's membership, when the setting is one — see
        `ConfigNoticeChange`. The text stays the whole reading so the row is
        still legible to anything that only knows `text`. */
    delta?: { added: string[]; removed: string[] },
    /** `now`: say it where the journal is, not at the next step boundary. For a
        notice about the turn that has *just* been opened — its message is
        already drawn and the agent has said nothing yet, so there is no step to
        wait for, and holding it would put it after the agent's first words. */
    opts: { now?: boolean } = {},
  ): void {
    const text = configNoticeText(label, from, to);
    const change: ConfigNoticeChange = { label, from, to, ...delta };
    if (this.promptActive && !opts.now) this.holdConfigNotice(text, change);
    else this.host.emit({ ev: "config_notice", seq: 0, text, change });
  }

  private emitConfig(except?: Peer): void {
    // Every caller has just moved the modes or the options an attach restores.
    this.conn.sessionChanged();
    this.host.emit(
      {
        ev: "session_config",
        seq: 0,
        modes: this.modes,
        modeId: this.modes?.currentModeId,
        configOptions: this.configOptions,
        /* The runtime's half of the attachment decision, on a carrier that
           already exists: absolute, optional and journaled, exactly as
           `update.sessionId` was added for subagents, so every event journaled
           before this replays with its shape unchanged. It travels with the
           config rather than on an event of its own because it is the same kind
           of statement — what this session can be asked to do. */
        ...(this.agentCapabilities.promptCapabilities
          ? { promptCapabilities: this.agentCapabilities.promptCapabilities }
          : {}),
        ...(this.canPause ? { canPause: true } : {}),
        ...(this.goalActionsOffered.length > 0 ? { goalActions: [...this.goalActionsOffered] } : {}),
        ...(this.canCompact ? { canCompact: true } : {}),
        ...(this.canRetryNow ? { canRetryNow: true } : {}),
        ...(this.canKillShell ? { canKillShell: true } : {}),
        ...(this.canFork ? { canRewind: true } : {}),
        ...(this.callsVia ? { callsVia: this.callsVia } : {}),
      },
      except,
    );
  }

  private requireSession(): string {
    if (this.closed)
      throw new Error(
        "This thread's agent process is no longer running. The conversation is kept — sending a message starts it again.",
      );
    if (!this.acpSessionId)
      throw new Error(
        "The agent never opened a session on this thread, so there is nothing to send to. Restarting the agent is what creates one.",
      );
    return this.acpSessionId;
  }
}

/** What a setting change row can be about. The suggestions toggle
    joined the list late and are the reason it is a type: both always cost a
    respawn, so both used to change the way the agent answers with nothing
    anywhere saying they had.

    The tool links (`MCP`, `Skills`, `Commands`) joined last, for the same
    reason: a thread's tools are fixed when the runtime session is created, so a
    link change respawns like the spawn settings above do — and, until these
    were named, a thread came back carrying a different toolset with the
    transcript saying nothing about it. `SessionManager.linkLabels` supplies
    their values. */
export type ConfigNoticeLabel =
  | "Mode"
  | "Model"
  | "Effort"
  | "Profile"
  | "Agent"
  | "Persona"
  | "Follow-ups"
  | "Drawn UI"
  | "MCP"
  | "Skills"
  | "Commands";

/** One transcript line for a setting change (`Mode: Plan → Build`).
    Exported for tests. */
export function configNoticeText(
  label: ConfigNoticeLabel,
  from: string | undefined,
  to: string,
): string {
  return from !== undefined ? `${label}: ${from} → ${to}` : `${label}: ${to}`;
}

/** Human name for a select-option value, across grouped or flat option
    lists. Falls back to the raw value when the option or the value is
    unknown. */
function selectValueName(
  option: acp.SessionConfigOption | undefined,
  value: string,
): string {
  if (!option || option.type !== "select") return value;
  const flat = option.options.flatMap((entry) => ("options" in entry ? entry.options : [entry]));
  return flat.find((choice) => choice.value === value)?.name ?? value;
}

/** Flatten anything thrown into the wire shape. The code matters: `errors.ts`
    on the other end reads it for the title, and -32800 is how a cancellation
    stays a cancellation instead of becoming a failure. */
const errorText = (error: unknown): string => toWireError(error).message;

export function toWireError(error: unknown): WireError {
  if (error instanceof acp.RequestError) {
    return { code: error.code, message: error.message, data: error.data };
  }
  if (error instanceof Error) return { code: -32603, message: error.message };
  /* An adopted turn's failure is the error frame itself (`adoptTurn`), never an
     instance of anything, so its own code and data are read off it. */
  const raw = (error && typeof error === "object" ? error : {}) as { code?: unknown; data?: unknown };
  return {
    code: typeof raw.code === "number" ? raw.code : -32603,
    message: thrownMessage(error),
    ...(raw.data !== undefined ? { data: raw.data } : {}),
  };
}

/** JSON-RPC "Resource not found" — what `RequestError.sessionNotFound` builds. */
export const SESSION_NOT_FOUND_CODE = -32002;

/**
 * Did the agent answer "I do not hold this session"?
 *
 * ACP spells it as `-32002` with `data.sessionId` naming the id
 * (`RequestError.sessionNotFound`), and that is the one refusal of a
 * `session/resume` or `session/load` the bridge can act on *deliberately*:
 * the store has no rollout for the id, so the load-or-fresh fallback is the
 * answer rather than a best effort. Read off the shape, not the class — a
 * `RequestError` from the SDK, or any `{code, data}` of the same shape (an
 * adapter's own error type, a record read back from the journal). `-32002` is
 * also the generic "resource not found" (`RequestError.resourceNotFound`,
 * whose `data` names a `uri`), so a `-32002` whose `data` names anything
 * other than a session — a file, a rollout path — is some other resource and
 * is not this session's loss; one naming a *different* session id likewise.
 * A bare `-32002`, or one whose `data` names nothing at all, counts when no id
 * is asked for and when the agent omitted it (older adapters build the error
 * by hand) — and is logged, so an adapter that omits the id is visible.
 */
export function isSessionNotFound(error: unknown, sessionId?: string): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { code, data } = error as { code?: unknown; data?: unknown };
  if (code !== SESSION_NOT_FOUND_CODE) return false;
  const fields = typeof data === "object" && data !== null ? (data as Record<string, unknown>) : undefined;
  const named = fields?.sessionId;
  if (typeof named === "string") return sessionId === undefined || named === sessionId;
  if (fields && Object.keys(fields).length > 0) return false;
  if (sessionId !== undefined) console.warn(`-32002 with no data.sessionId read as session ${sessionId} not found`);
  return true;
}

/**
 * The value to put on a model or effort selector for what the harness asked.
 *
 * An empty effort is the menu's "Default", and on a running process that is a
 * value to *set*, not nothing to do: skipping it left the agent on the effort
 * it had while the row said Default. Both runtimes that take effort live offer
 * a `default` choice for exactly this; a selector without one has no way to be
 * cleared, and is left alone. An empty model is never a pick.
 */
function selectorValue(option: acp.SessionConfigOption, field: "model" | "effort", asked: string | undefined): string | undefined {
  if (asked) return asked;
  if (field !== "effort" || asked === undefined || option.type !== "select") return undefined;
  const offersDefault = option.options
    .flatMap((entry) => ("options" in entry ? entry.options : [entry]))
    .some((choice) => choice.value === "default");
  return offersDefault ? "default" : undefined;
}

/**
 * Is this option the same knob as the session's permission mode?
 *
 * Agents may advertise the mode twice — once as `modes`, once as a select config
 * option — and claude-agent-acp does exactly that. `category: "mode"` says so
 * outright; for agents that omit the category, an identical value set is the
 * only signal, and two selectors offering the same choices are the same knob.
 */
function isModeTwin(option: acp.SessionConfigOption, modeIds: ReadonlySet<string>): boolean {
  if (modeIds.size === 0 || option.type !== "select") return false;
  if (option.category === "mode") return true;
  const values = option.options
    .flatMap((entry) => ("options" in entry ? entry.options : [entry]))
    .map((choice) => choice.value);
  return values.length === modeIds.size && values.every((value) => modeIds.has(value));
}
