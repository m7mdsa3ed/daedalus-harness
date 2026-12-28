import { dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import {
  agents as agentsTable,
  db,
  type AgentBehavior,
  type AgentBehaviorSwitch,
  type AgentDiscovery,
  type BuiltinToolOverrides,
  type CatalogProbe,
  type QuotaProbe,
  type WorkspaceLayout,
} from "./db/index.js";
import { gatewayUrlFor } from "./gateway-shim.js";
import { writeCodexModelCatalog } from "./model-catalog.js";
import { evictOptions } from "./option-cache.js";
import { serverEvents } from "./server-events.js";
import type { ModelRole } from "./model-roles.js";
// Type-only: personas.ts imports `usesPersonaFile` from here at runtime, and
// the dependency has to stay one-directional.
import type { PersonaSpawn } from "./personas.js";
import { profileAgentIds, profileBaseUrl, profileProtocol, profileSupports, type Profile } from "./profiles.js";
import type { Project } from "./projects.js";
import type { CallDoor } from "./protocol.js";

/**
 * An ACP agent definition. `args`/`env` values may contain {placeholders}
 * resolved from the active profile: {apiKey} {baseUrl} {model} {smallModel} {cwd}.
 * An env entry whose placeholders resolve empty is omitted entirely.
 */
/** The spawn-instruction doors a runtime row may name — see `AgentDef.personaVia`. */
export type PersonaVia = "acp-meta" | "air-meta" | "env" | "acp-system-prompt" | "antigravity-meta";

export interface AgentDef {
  id: string;
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  /**
   * ACP config categories this agent can only take at spawn time, mapped to the
   * session field that feeds its env template. Everything not listed here is
   * applied live over `session/set_config_option`.
   *
   * This is the one piece of "which knob restarts the process" that used to be
   * a hardcoded pair of category names in the client. It belongs to the agent,
   * so it is declared with the agent.
   */
  spawnCategories?: Record<string, "model" | "effort"> | null;
  /**
   * How a model, effort or profile change reaches this agent without killing
   * it — the other half of `spawnCategories`, which only ever said which knobs
   * are env.
   *
   * Being env at spawn does not have to mean being env *forever*, and the two
   * agents we ship prove it in opposite directions:
   *
   *  - `"acp"` (claude-code): its own model selector takes a gateway's ids
   *    verbatim, provided they are in the `availableModels` allowlist it
   *    resolves out of the workspace's settings — which is why the harness
   *    writes that file (`materializeModelAllowlist`). A change is then one
   *    `session/set_config_option`, and the agent stays truthful about what it
   *    is running: its context window, its 1M beta and its mode gating all
   *    follow a model it was actually told about.
   *  - `"gateway"` (codex): it will not. Its `listModels` ignores
   *    `model_catalog_json` entirely — measured against codex-acp 1.7 / codex
   *    0.150, which answers `Invalid params` for every catalog model but the
   *    one it spawned on, and offers no reasoning-effort selector for a gateway
   *    id at all. So nothing is asked of the agent: the shim rewrites `model`
   *    and `reasoning.effort` on the request body it is already reading, and
   *    the harness is the only thing that knows the model changed.
   *
   * Null (opencode, and any agent someone adds) means neither is known to work,
   * and the change costs a respawn exactly as it always did.
   */
  liveConfig?: "acp" | "gateway" | null;
  /**
   * How to read this runtime's subscription quota, or null/absent when it has
   * none to read. Declared here rather than matched on the agent's id in
   * quota.ts for the same reason `spawnCategories` is: which knob restarts a
   * process, and which command reports a plan's usage, are facts about the
   * agent, and a user who repoints `command` at a different binary must be able
   * to repoint this one too.
   */
  quotaProbe?: QuotaProbe | null;
  /**
   * How a thread's persona (`personas.ts`) reaches this agent, or null/absent
   * when nothing is known to work and the persona is simply not applied.
   *
   * Declared with the agent for the same reason `spawnCategories`, `liveConfig`
   * and `quotaProbe` are: which door a runtime opens is a fact about the
   * runtime, and a user who repoints `command` at a fork has to be able to
   * repoint this with it.
   *
   *  - `"acp-meta"` (claude-code): the ACP `_meta` block on `session/new` and
   *    `session/load`. `_meta.systemPrompt` as an *object* is merged over the
   *    agent's own preset with the type and preset locked, so `{append}` adds
   *    to the CLI's system prompt instead of replacing it; and
   *    `_meta.claudeCode.options` is spread straight into the Agent SDK's query
   *    options, which is where the `thinking` budget goes. Built by
   *    `AcpBridge.sessionMeta`, not here — it is protocol, not environment.
   *  - `"air-meta"` (claude-code from claude-agent-acp 0.89, daedalus): the AIR
   *    extension's own key, `_meta.jetbrains.air.customInstructions`, on the
   *    same requests — appended to the runtime's own system prompt, as
   *    `{append}` is. The runtime-neutral spelling, which is why it replaced
   *    `"acp-meta"` for claude-code. codex-acp reads it too but only on
   *    `session/new` (not resume or load), so a rules change would never
   *    reach a revived Codex thread — codex stays on `"env"`. The bridge checks
   *    the runtime advertised `customInstructions` at `initialize` and says so
   *    when it did not (`AcpBridge.sessionMeta`).
   *  - `"env"` (opencode): a key in the agent's own config template,
   *    filled from `{personaPrompt}` (inline text) or `{personaFile}` (a path).
   *    Which of the two an agent wants is the template's business — it asks by
   *    naming the placeholder — exactly as the Codex catalog does.
   *  - `"acp-system-prompt"` (claude-code, codex): ACP's own `systemPrompt
   *    {mode, content}` on `session/new`, `load`, `resume` and `fork`, sent
   *    **only when the live `initialize` answer advertises
   *    `sessionCapabilities.systemPrompt`** (the spec forbids sending it
   *    otherwise), always in `append` mode — the one mode every advertiser
   *    supports. The content is exactly the text the other doors carry. When
   *    the runtime does not advertise it — an older adapter — the old door is
   *    the fallback, and which old door is read off the row, not the id: a
   *    template naming `{personaPrompt}`/`{personaFile}` is the `"env"` door
   *    (codex), anything else is `"air-meta"` (claude-code). Env is fixed at
   *    spawn, before the handshake can answer, so the env half is decided on
   *    the runtime's *last measured* answer (`agent-capabilities.ts`): never
   *    measured, or measured absent → env carries it and the handshake sends
   *    nothing; measured present → env carries nothing and the handshake
   *    sends `systemPrompt`. One door per spawn, never both — claude-agent-acp
   *    joins `systemPrompt` and `customInstructions`, so both would be the
   *    text said twice. Built by `AcpBridge`/`resolveAgentSpawn`, not here.
   *  - `"antigravity-meta"` (antigravity): agy's own key,
   *    `_meta.antigravity.systemPrompt.append`, on `session/new`, `load` and
   *    `resume` — it advertises no `sessionCapabilities.systemPrompt`, only
   *    `_meta.antigravity.systemPrompt.append`. It saves the text with the
   *    session and *adds* a changed one beside it, so the door leads the text
   *    with a line saying it replaces what came before
   *    (`ANTIGRAVITY_PERSONA_LEAD`). Append only: `replace` is ignored.
   */
  personaVia?: PersonaVia | null;
  /**
   * Whether threads may share one process of this runtime, and how a thread's
   * own env reaches it when they do — or null/absent for one process per
   * thread, which is what every runtime got before this existed.
   *
   * A process's env is fixed at spawn, and most of a thread's env is its own:
   * the gateway URL names the thread (`gatewayUrlFor`), the model vars name its
   * model. So sharing is only possible for a runtime that takes env per
   * *session*:
   *
   *  - `"acp-meta"` (claude-code): `_meta.claudeCode.options.env` on
   *    session/new|resume|load, merged over the process env for that session's
   *    CLI child (verified against claude-agent-acp 0.81). The process itself is
   *    spawned with none of the profile's env, so every thread in one cwd keys
   *    the same process (`AcpPool`), and a draft's options probe leaves it warm.
   *
   * Not codex (its provider and instructions are per process — codex-acp 1.13
   * takes only cwd and MCP servers per session), not opencode (its subagent
   * feed is one port per process), not daedalus (config is `DAEDALUS_AGENT_*`
   * env). Each shares nothing until it grows a per-session door.
   */
  sharedProcess?: "acp-meta" | null;
  /**
   * How a rewind (roll the conversation back to before a turn, in place)
   * reaches this runtime, or null/absent when nothing is known to work and
   * rewind is simply not offered for the thread.
   *
   * Declared here for the same reason as the four above it: which door a
   * runtime opens is a fact about the runtime, not about the harness, and a
   * user who repoints `command` at a fork has to be able to repoint this too.
   *
   *  - `"acp-fork-point"` (claude-code, codex): both adapters honor
   *    `session/fork` gated on `agentCapabilities.sessionCapabilities.fork`,
   *    and both accept the same de-facto extension for *where* to cut —
   *    `_meta.jetbrains.air.fork = {version: 1, messageId}` — rather than
   *    forking at the tip. Claude Code forks up to and including that
   *    message; Codex resolves it to a turn and forks up to and including
   *    that turn. Neither is part of the ACP spec proper, which is why this
   *    is a fact worth naming per agent rather than assuming from `fork`
   *    capability alone: an agent that forks but ignores the fork point can
   *    only ever fork at the tip, which is not what a rewind needs.
   *
   * Null (opencode, and any agent someone adds) means rewind is not offered
   * for the conversation half of the thread — opencode has its own
   * `/session/{id}/revert` the harness does not call.
   */
  rewindVia?: "acp-fork-point" | null;
  /**
   * Whether this runtime brings a workflow engine of its own.
   *
   * `"native"` (claude-code) means it has one: linking the harness's `agents`
   * server picks ours and switches the runtime's off (`builtinTools.workflow`,
   * and its subagent launcher with it, `builtinTools.subagent`),
   * and leaving it unlinked keeps the native one. Null (codex, opencode,
   * daedalus) means it has none. Descriptive: the choice is the link.
   *
   * Declared here rather than compared against a literal agent id in
   * `sessions.ts`, which is what it was: a fork of claude-agent-acp under
   * another id was handed the lesser engine *and* kept its own, and a runtime
   * that grows a workflow engine later could never say so.
   */
  workflowsVia?: "native" | null;
  /**
   * How a pause reaches a runtime that has none of its own. The API is one —
   * `AcpBridge.pause()/resume()`, `session_config.canPause`, the `paused`
   * event — and this names the mechanism behind it for one runtime.
   *
   *  - `"acp-meta"` (claude-code): the harness's step hooks go in through
   *    `_meta.claudeCode.options.settings`, and a paused thread's hook does not
   *    answer until it is resumed (`pause-hooks.ts`).
   *
   * Null means the runtime's own `_daedalus/session/pause` if it advertises
   * one at the handshake (daedalus), and no pause otherwise —
   * the UI draws no control for it. Codex's hooks are the obvious next door
   * (`"env"`, through its config template), once their trust review is solved.
   */
  pauseVia?: "acp-meta" | null;
  /**
   * When a mode picked while a turn runs takes hold. `"next-turn"` (antigravity):
   * agy answers `session/set_mode` and reports the new mode at once, and the turn
   * in flight goes on in the old one, in both directions — so the transcript says
   * from when it counts (`AcpBridge.setMode`). Null = at once, as reported.
   */
  modeTakes?: "next-turn" | null;
  /**
   * The doors this runtime's model calls can come through, in order
   * (`model-calls/index.ts`). At spawn the first whose `attach` answers is the
   * thread's for its life; with none, the thread's `usage_update`s are its
   * records (`"usage"`, the implicit last door, never listed here). Data for
   * the reason `quotaProbe` is: the `otlp` door's env switches, the `proxy`
   * door's dialect and the `files` door's format are facts about the binary
   * behind `command`, and a user who repoints it repoints these with it.
   */
  callsVia?: CallDoor[] | null;
  /**
   * How this runtime's *own* subagents take a role's model (docs/model-roles.md,
   * `rewindVia`'s sibling): a subagent spawned on a role rather than on the
   * session model.
   *
   *  - `"acp-env"` (daedalus): roles ride `DAEDALUS_AGENT_MODEL_ROLES` at spawn
   *    and its in-process `task` tool reads them directly — nothing per-call
   *    reaches the child, because a subagent is the same process. A role's
   *    model is fixed for the process, so an assignment change costs a respawn
   *    like any spawn-time profile fact.
   *
   * Null/absent (claude-code, codex, opencode, anything added): no helper
   * models — the menus do not offer them and a subagent inherits the session
   * model. Claude Code had a `"claude-agents-dir"` door (per-role
   * `.claude/agents/<role>.md` files); it was removed so helper models are our
   * runtime's alone, and seed 27 takes the value back off existing rows.
   * Declared with the runtime, never compared against its id, for the same
   * reason as `rewindVia`.
   */
  subagentModelsVia?: "acp-env" | null;
  /**
   * Where this runtime reads the skills, commands and model allowlist the
   * harness projects into the project's cwd (`materialize.ts`).
   *
   * The harness used to write `<cwd>/.claude/…` for every thread whatever its
   * runtime — so a skill linked to a Codex thread did nothing, silently, and a
   * project nobody ran Claude Code in still grew a `.claude/` directory. The
   * layout is a fact about the runtime, so it is declared with the runtime;
   * null means nothing is projected for it, which is an answer a link picker
   * can show rather than a silence.
   *
   * The seeds, measured rather than assumed:
   *  - claude-code and daedalus read `.claude/skills`, `.claude/commands` and
   *    `availableModels` in `.claude/settings.local.json` (the harness's own
   *    runtime deliberately reads the same layout — `agent/src/commands.ts`).
   *  - opencode reads `.opencode/skills` and `.opencode/commands`, and its own
   *    docs list `.claude/skills` as a compatible location — so its skills
   *    already worked and its commands never did. Its command frontmatter has
   *    no argument hint, hence no `argumentHintKey`.
   *  - codex resolves both only under `$CODEX_HOME` (`~/.codex/skills`,
   *    `~/.codex/prompts`), never per project, so there is nowhere to write.
   */
  workspaceLayout?: WorkspaceLayout | null;
  /**
   * Built-in library rows this runtime's threads always receive, whatever the
   * profile or thread links say.
   *
   * A runtime whose *only* way to do something is one of the harness's own
   * servers has that server as a fact about the runtime, not a preference: the
   * Daedalus agent delegates through `agents`, so a thread of it without that
   * row had silently lost the capability — and the in-process fallback it used
   * instead was the thing this replaced. Seeded `["builtin:agents"]` for
   * `daedalus`, null elsewhere; a fork that repoints `command` repoints this
   * with it, by the registry rule.
   *
   * `serversFor` folds it into the thread's effective links before the library
   * is filtered on `linked`, so no stored link set — a profile's, a thread's
   * pick, an old row — can leave it out, and a one-level child (a step, an ask)
   * still gets nothing: the rule that a step cannot start a step outranks this.
   */
  requiredMcp?: string[] | null;
  /**
   * The runtime's own tools that a harness MCP server stands in for.
   *
   * Only claude-code declares these, but the *rule* is not claude-code's: a
   * disallowed built-in has to travel with an allow rule for the MCP namespace
   * or the auto-mode classifier reads our server as circumvention (CLAUDE.md).
   * It used to be spelled out inside `AcpBridge.sessionMeta` as two literal
   * tool-name lists, which meant linking the web-search server to any other
   * runtime left that runtime's own search switched on beside ours and the
   * model kept calling it.
   */
  builtinTools?: BuiltinToolOverrides | null;
  /**
   * The runtime's own on/off switches, and which ones a person has turned
   * (`AgentBehavior`).
   *
   * Declared here rather than as columns-per-switch for the same reason
   * `builtinTools` and `quotaProbe` are: which behaviours a runtime has is the
   * runtime's, and a row someone repoints at a fork repoints these with it. The
   * `switches` half is the seed's and is never written by a request; `values`
   * is the person's half, exactly like `name`/`command`/`args`/`env` above —
   * which is also why a reset restores the switches and clears the values.
   *
   * Applied at spawn (`resolveSpawn`), so a change costs a respawn and nothing
   * else — these are env keys, and env is read once.
   */
  behavior?: AgentBehavior | null;
  /**
   * The env this id ships with, as this release defines it — **computed, never
   * stored** (like `builtIn` on the API), and only present on the route's rows.
   *
   * Settings' env editor splits a row's env three ways and needs to tell a key
   * the *profile* drives (`ANTHROPIC_API_KEY: {apiKey}`, seeded and still holding
   * its placeholder) from one a person typed. Without a baseline every key has
   * to be shown as free text, which is the box this replaced. Compared
   * value-for-value: a seeded key somebody overwrote is theirs and lands in the
   * editable half, which is the same distinction `behavior` makes between its
   * declarations and its values.
   */
  seededEnv?: Record<string, string>;
  /**
   * The plain CLI to ask for the built-in model catalog a generated one is
   * modelled on (`model-catalog.ts`), for a runtime whose env template names
   * `{codexModelCatalog}`.
   *
   * Data for the same reason `quotaProbe` is: the file's *dialect* is code,
   * but which binary reports the built-in catalog is a fact about the runtime
   * behind `command`, and it was a module constant reading `codex` off PATH.
   */
  catalogProbe?: CatalogProbe | null;
  /**
   * Where this runtime keeps config on this machine that the library can
   * import (`discover.ts`), relative to the user's home. Null = nothing of
   * its is read — which is now a statement per agent instead of two hardcoded
   * home paths no new runtime could join.
   */
  discovery?: AgentDiscovery | null;
  /** The shell line that installs this agent's binary. Shown beside a row
      measured as missing; null for an agent whose package we do not know. */
  install?: string | null;
  /** The row's mark: a URL (a `data:` URI for the built-ins), or `"app"` for
      the harness's own runtime. Null draws a neutral glyph. Art, not a claim
      about the protocol — so unlike the fields above it is editable. */
  icon?: string | null;
}

/** A default agent, plus the seed releases that bear on it. Give a new default
    the next unused `since` and installs pick it up — see `seedAgents`. */
type SeedAgent = AgentDef & {
  /** The seed release whose work this row still needs: bumped whenever a
      release adds something to it, which is what re-runs `backfill`. */
  since: number;
  /**
   * The release that first shipped this agent. Fixed forever, unlike `since`.
   *
   * The two are the same until a release backfills an existing agent, and then
   * they must not be: `since` is how far this install has been carried, but
   * "has this install ever been offered this agent" is what says whether a
   * missing row was deleted on purpose. Bumping `since` alone answers that
   * question wrongly and resurrects the row.
   */
  introduced: number;
  /**
   * What this seed release ADDS to a row that already exists. Returns only the
   * fields to change, and only ever fields a release introduced — never a
   * wholesale replacement, because `name`/`command`/`args`/`env` are the user's.
   * A release that adds a key *inside* an env template (see the codex catalog
   * below) is the case this exists for: it can merge the key in without
   * touching whatever else the user put there.
   */
  backfill?: (existing: SeededRow) => Partial<AgentDef>;
};

/** The `{placeholder}` that resolves to a generated Codex model catalog. Named
    for its dialect because the file it points at is Codex-shaped: an agent that
    wants one asks for it by using this name in its env. */
const CODEX_CATALOG_VAR = "codexModelCatalog";

/* ── The two persona placeholders ──
 *
 * An `"env"` agent asks for a persona in one of two shapes, and it asks by
 * naming the placeholder rather than by being recognized here:
 *
 *   {personaPrompt} — the instruction text itself, for a runtime that takes it
 *     inline (codex's `developer_instructions`). It is substituted into a JSON
 *     *string literal* inside a config template, so the value handed to `fill`
 *     is already JSON-escaped — see `resolveSpawn`. That is the only reason it
 *     is safe: a persona is multi-line prose full of quotes and newlines, and
 *     dropping it raw into CODEX_CONFIG produced a template that no longer
 *     parsed, which `resolveEnvValue` then passed through verbatim.
 *   {personaFile} — a path to a file holding the same text, for a runtime that
 *     will only read instructions off disk (opencode's `instructions`, which is
 *     a list of paths). Written by `writePersonaPrompt`.
 *
 * Both resolve empty for a thread with no persona, and the key they fill prunes
 * away — the same contract `{model}` and `{codexModelCatalog}` already have.
 */
const PERSONA_PROMPT_VAR = "personaPrompt";
const PERSONA_FILE_VAR = "personaFile";

/** Does this agent's env ask for the persona as a file? What tells the caller
    whether writing one is worth the file write — the same "ask the template,
    don't match on the agent's id" rule the Codex catalog uses. */
export function usesPersonaFile(agent: AgentDef): boolean {
  return Object.values(agent.env).some((t) => t.includes(`{${PERSONA_FILE_VAR}}`));
}

/** Does this agent's env ask for the persona at all — either placeholder? The
    env door exists when the template names one, whatever the row's
    `personaVia` says: for `"env"` it is the only door, and for
    `"acp-system-prompt"` it is the fallback an older adapter still gets. */
export function usesPersonaEnv(agent: AgentDef): boolean {
  return Object.values(agent.env).some((t) => t.includes(`{${PERSONA_PROMPT_VAR}}`) || t.includes(`{${PERSONA_FILE_VAR}}`));
}

/** Whether a persona may reach this agent through its env on some spawn:
    the `"env"` door, or the `"acp-system-prompt"` door with a template that
    names a placeholder (its fallback). What `resolvePersonaSpawn` reads to
    decide whether writing the `{personaFile}` is worth it. */
export function personaMayUseEnv(agent: AgentDef): boolean {
  return agent.personaVia === "env" || (agent.personaVia === "acp-system-prompt" && usesPersonaEnv(agent));
}

/** Add codex's `developer_instructions` to an existing CODEX_CONFIG. Textual
    and single-key, exactly like `withCodexCatalogKey` and for the same reason:
    the template is not JSON until its placeholders are filled, and everything
    else in there is the user's. */
function withCodexPersonaKey(env: Record<string, string>): Record<string, string> {
  const template = env.CODEX_CONFIG;
  if (!template?.trimStart().startsWith("{")) return env;
  if (template.includes("developer_instructions")) return env;
  const at = template.indexOf("{") + 1;
  const key = `"developer_instructions":"{${PERSONA_PROMPT_VAR}}"`;
  const rest = template.slice(at).trimStart();
  return {
    ...env,
    CODEX_CONFIG: template.slice(0, at) + key + (rest.startsWith("}") ? "" : ",") + template.slice(at),
  };
}

/** The same move for opencode, whose `instructions` is a list of file paths —
    hence `{personaFile}` and not `{personaPrompt}`. A thread with no persona
    resolves it to `[""]`, which `pruneJson` empties and then drops entirely. */
function withOpencodePersonaKey(env: Record<string, string>): Record<string, string> {
  const template = env.OPENCODE_CONFIG_CONTENT;
  if (!template?.trimStart().startsWith("{")) return env;
  if (template.includes('"instructions"')) return env;
  const at = template.indexOf("{") + 1;
  const key = `"instructions":["{${PERSONA_FILE_VAR}}"]`;
  const rest = template.slice(at).trimStart();
  return {
    ...env,
    OPENCODE_CONFIG_CONTENT:
      template.slice(0, at) + key + (rest.startsWith("}") ? "" : ",") + template.slice(at),
  };
}

/** Enable OpenCode's non-interactive permission mode when the built-in config
    is still the user's untouched template. An explicit permission policy is
    always preserved: users who configured `ask`/`deny` keep that choice. */
function withOpencodeBypass(env: Record<string, string>): Record<string, string> {
  const template = env.OPENCODE_CONFIG_CONTENT;
  if (!template?.trimStart().startsWith("{")) return env;
  if (template.includes('"permission"') || template.includes('"permissions"')) return env;
  const at = template.indexOf("{") + 1;
  const key = '"permission":"allow"';
  const rest = template.slice(at).trimStart();
  return {
    ...env,
    OPENCODE_CONFIG_CONTENT:
      template.slice(0, at) + key + (rest.startsWith("}") ? "" : ",") + template.slice(at),
  };
}

/** Prefix the top-level `model` field with the `opencode/` provider id when the
    template still names a bare `{env:DAEDALUS_OPENCODE_MODEL}` (seed 21).
    OpenCode resolves a model against `provider/<id>`, so a bare id is a
    `ProviderModelNotFoundError` and the thread hangs in the loading state.
    The match is exact on the seeded substring so a user-customised template
    (e.g. `model: "{model}"`) is left alone — only the seed's own unprefixed
    form is rewritten. */
function withOpencodeModelPrefix(env: Record<string, string>): Record<string, string> {
  const template = env.OPENCODE_CONFIG_CONTENT;
  if (!template) return env;
  const unprefixed = '"model":"{env:DAEDALUS_OPENCODE_MODEL}"';
  if (!template.includes(unprefixed)) return env;
  return {
    ...env,
    OPENCODE_CONFIG_CONTENT: template.replace(unprefixed, '"model":"opencode/{env:DAEDALUS_OPENCODE_MODEL}"'),
  };
}

/** OpenCode's config (seed 30). The profile's endpoint is a provider of its own,
    `daedalus`, declaring the one model the thread runs — OpenCode 2 resolves
    `provider/<id>` against that provider's catalog, and reusing the id
    `opencode` merged in Zen's, which has no gateway model in it: the thread
    silently came up on a Zen model sent to the gateway. Every key is a harness
    placeholder, never an `{env:…}` one, so a profile with no endpoint (the
    Default profile) prunes the whole block and OpenCode keeps its own
    provider and login — a hollow `opencode` override was a provider with no
    `baseURL`, and every prompt failed. */
const OPENCODE_CONFIG =
  '{"permission":"allow","instructions":["{personaFile}"],"model":"{baseUrl?daedalus/}{model}","provider":{"daedalus":{"npm":"{baseUrl?@ai-sdk/openai-compatible}","name":"{baseUrl?Daedalus}","options":{"baseURL":"{baseUrl}","apiKey":"{apiKey}"},"models":{"{model}":{"name":"{model}"}}}}}';

/* Seeds 31 and 32 sent this provider through the gateway shim
   (`{gatewayUrl}`, `includeUsage`) so the shim could split its requests. The
   split is read from the runtime's saved files now, so the hop bought nothing
   and cost a request buffer; seed 33 takes it back, only where the template is
   exactly what those seeds wrote. */
const OPENCODE_CONFIG_SHIMMED =
  '{"permission":"allow","instructions":["{personaFile}"],"model":"{baseUrl?daedalus/}{model}","provider":{"daedalus":{"npm":"{baseUrl?@ai-sdk/openai-compatible}","name":"{baseUrl?Daedalus}","options":{"baseURL":"{gatewayUrl}","apiKey":"{apiKey}","includeUsage":true},"models":{"{model}":{"name":"{model}"}}}}}';

function withoutOpencodeGateway(env: Record<string, string>): Record<string, string> {
  return env.OPENCODE_CONFIG_CONTENT === OPENCODE_CONFIG_SHIMMED ? { ...env, OPENCODE_CONFIG_CONTENT: OPENCODE_CONFIG } : env;
}

/** The template seeds 12–21 converge on (after the three moves above), and the
    env keys it read through `{env:…}`. Only an exact match is replaced — a
    template someone edited is theirs, and so are its vars. */
const OPENCODE_CONFIG_21 =
  '{"permission":"allow","instructions":["{personaFile}"],"model":"opencode/{env:DAEDALUS_OPENCODE_MODEL}","provider":{"opencode":{"npm":"@ai-sdk/openai-compatible","name":"OpenCode","options":{"baseURL":"{env:DAEDALUS_OPENCODE_BASE_URL}","apiKey":"{env:DAEDALUS_OPENCODE_API_KEY}"}}}}';
const OPENCODE_VARS_21: Record<string, string> = {
  DAEDALUS_OPENCODE_API_KEY: "{apiKey}",
  DAEDALUS_OPENCODE_BASE_URL: "{baseUrl?https://api.opencode.ai}",
  DAEDALUS_OPENCODE_MODEL: "{model}",
};

function withOpencodeProvider(env: Record<string, string>): Record<string, string> {
  if (env.OPENCODE_CONFIG_CONTENT !== OPENCODE_CONFIG_21) return env;
  const out: Record<string, string> = { ...env, OPENCODE_CONFIG_CONTENT: OPENCODE_CONFIG };
  for (const [key, seeded] of Object.entries(OPENCODE_VARS_21)) if (out[key] === seeded) delete out[key];
  return out;
}

/**
 * The quota probes seed 10 adds, by agent id.
 *
 * Both read what the runtime's own interactive command reports — `/usage` in
 * Claude Code, `/status` in Codex — through the one door each offers a script:
 *
 *   - `claude -p "/usage" --output-format json` works because that command is
 *     registered `supportsNonInteractive`. It answers from local state with no
 *     API round trip, so it is cheap enough to run per settled turn.
 *   - `codex app-server` speaks JSON-RPC over stdio and answers
 *     `account/rateLimits/read` with the same snapshot `/status` draws.
 *
 * Neither is the runtime's *ACP* binary: the ACP adapter is a session, and a
 * session is not what has an account. So these name the plain CLI, and the
 * agent's own `command` is left alone.
 */
/** The seeded probe for a row that has none, else the row's own with `login`
    backfilled — the one field added after rows existed. Command and args are
    the user's and are never touched; a probe of another kind gets no login,
    because the file belongs to the seeded runtime and not to whatever the user
    repointed it at. */
function withProbeLogin(existing: QuotaProbe | null | undefined, seeded: QuotaProbe): QuotaProbe {
  if (!existing) return seeded;
  if (existing.login !== undefined || existing.kind !== seeded.kind) return existing;
  return { ...existing, login: seeded.login ?? null };
}

const QUOTA_PROBES: Record<string, QuotaProbe> = {
  "claude-code": {
    kind: "claude-cli",
    command: "claude",
    args: ["-p", "/usage", "--output-format", "json"],
    login: { dirEnv: "CLAUDE_CONFIG_DIR", dir: ".claude", file: ".credentials.json", expiresAt: "claudeAiOauth.expiresAt" },
  },
  codex: { kind: "codex-app-server", command: "codex", args: ["app-server"] },
};

/* ── Seed 20: the facts that used to be hardcoded elsewhere ──
 *
 * Every table below replaces a literal somewhere that had no business knowing
 * one runtime from another — a `session.agentId === "claude-code"`, a map keyed
 * by agent id in `agent-status.ts`, two tool-name lists inside the bridge, a
 * `.claude` path in `materialize.ts`, two home paths in `discover.ts`, a PNG
 * table in the client. They are declarative for the same reason `personaVia`
 * and `rewindVia` are: a user who repoints `command` at a fork has to be able
 * to repoint what the harness believes about it.
 */

/** Where each runtime reads what the harness projects into a project's cwd.
    Absent (codex) = nothing is written for it; see `AgentDef.workspaceLayout`. */
const CLAUDE_WORKSPACE: WorkspaceLayout = {
  dir: ".claude",
  skills: "skills",
  commands: "commands",
  argumentHintKey: "argument-hint",
  modelAllowlist: { file: "settings.local.json", key: "availableModels" },
};

const WORKSPACE_LAYOUTS: Record<string, WorkspaceLayout> = {
  "claude-code": CLAUDE_WORKSPACE,
  // The harness's own runtime reads the same layout on purpose — one
  // materializer, one directory (agent/src/commands.ts, agent/src/session.ts).
  daedalus: CLAUDE_WORKSPACE,
  // opencode.ai/docs/{skills,commands}: plural subdirectories under
  // `.opencode`, and no argument hint in its command frontmatter. Its model
  // picker is its own config's, so no allowlist file.
  opencode: { dir: ".opencode", skills: "skills", commands: "commands" },
  // antigravity.google/docs: workspace skills live in `.agents/skills`, and a
  // symlinked one is followed (agy 1.6.4). It has no commands directory.
  antigravity: { dir: ".agents", skills: "skills" },
};

/** The runtime's own tools each harness server replaces. Only claude-code
    declares built-ins the harness can switch off; see `AgentDef.builtinTools`. */
const BUILTIN_TOOLS: Record<string, BuiltinToolOverrides> = {
  "claude-code": {
    via: "acp-meta",
    // The runtime's own names, which is exactly why they are data: `Workflow`
    // is Claude Code's orchestration tool, `Agent` its subagent launcher
    // (`Task` is the name it had, still accepted as an alias) and
    // `WebSearch`/`WebFetch` its web pair. Nothing outside this row spells
    // any of them.
    // `plan` is its todo list (`TodoWrite`), switched off when the harness's
    // `plan` server is linked, so the thread's plan lives on the board once.
    tools: {
      webSearch: ["WebSearch", "WebFetch"],
      workflow: ["Workflow"],
      subagent: ["Agent", "Task"],
      plan: ["TodoWrite"],
    },
  },
  // agy asks about every MCP call, in Default and in Auto. It reads allow rules
  // only from the user's own settings file (not `--settings`, not `_meta`), and
  // offers no "always" to choose, so each `agent` or `plan_step` was a prompt.
  antigravity: {
    via: "acp-permission",
    // It cannot be told to drop one (`disallowedTools` leaves them in, and a
    // custom agent loses the thread's MCP servers), so the instructions name them.
    tools: {
      webSearch: ["search_web"],
      workflow: ["run_workflow"],
      subagent: ["invoke_subagent", "define_subagent"],
      plan: ["update_steps"],
    },
    mcpCall: { name: "call_mcp_tool", server: "ServerName" },
  },
};

/** Seed 44's one key, added the same way: a claude-code row that names its own
    `plan` list — or another door, or none — is the user's and is left alone. */
function withPlanTools(existing: AgentDef): Pick<AgentDef, "builtinTools"> | Record<string, never> {
  const own = existing.builtinTools;
  const seeded = BUILTIN_TOOLS["claude-code"];
  if (!own || own.via !== seeded.via || own.tools.plan !== undefined) return {};
  return { builtinTools: { ...own, tools: { ...own.tools, plan: seeded.tools.plan } } };
}

/** Seeds 41 and 44 each add a key inside the same `builtinTools`, so the second
    reads what the first wrote — spread side by side, the later one would put
    the earlier one's key back. */
function withBuiltinKeys(existing: AgentDef): Pick<AgentDef, "builtinTools"> | Record<string, never> {
  const subagent = withSubagentTools(existing);
  return { ...subagent, ...withPlanTools({ ...existing, ...subagent }) };
}

/** Seed 41's one key, added to a claude-code row that already has its built-ins:
    `backfill20` fills only an absent column, so a row seeded at 20 would never
    get it. A row that names its own `subagent` list — or another door, or none
    — is the user's and is left alone. */
function withSubagentTools(existing: AgentDef): Pick<AgentDef, "builtinTools"> | Record<string, never> {
  const own = existing.builtinTools;
  const seeded = BUILTIN_TOOLS["claude-code"];
  if (!own || own.via !== seeded.via || own.tools.subagent !== undefined) return {};
  return { builtinTools: { ...own, tools: { ...own.tools, subagent: seeded.tools.subagent } } };
}

/** Which binary reports the built-in model catalog a generated one copies. */
const CATALOG_PROBES: Record<string, CatalogProbe> = {
  codex: { kind: "codex-cli", command: process.env.DAEDALUS_CODEX_CLI ?? "codex", args: ["debug", "models"] },
};

/** What of a runtime's own configuration the library may import, by home-relative
    path. `*` is one directory level — Claude Code's plugin marketplaces. */
const DISCOVERY: Record<string, AgentDiscovery> = {
  "claude-code": {
    mcp: [{ path: ".claude.json", format: "claude-json" }],
    skills: [".claude/skills", ".claude/plugins/marketplaces/*/skills"],
    commands: [".claude/commands"],
  },
  codex: {
    mcp: [{ path: ".codex/config.toml", format: "codex-toml" }],
    skills: [".codex/skills"],
  },
};

/* The first-party agent, resolved the same from server/src (tsx dev) and
   server/dist (built), because both sit one level under server/. It is
   `agent-rust/`'s binary wherever that has been built. A checkout without it (a
   new install has Node and no cargo) gets the deprecated runtime of
   `deprecated/agent/`, which speaks the same env and the same session store, so
   a thread moves from one to the other at its next spawn. DAEDALUS_AGENT_ENTRY
   points a deploy at a Node entry somewhere else, and so asks for that one. A
   path that does not exist fails the spawn with the ENOENT the thread already
   knows how to show — same contract as a missing global binary. */
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DAEDALUS_AGENT_ENTRY =
  process.env.DAEDALUS_AGENT_ENTRY ?? join(REPO_ROOT, "deprecated", "agent", "dist", "index.js");
const DAEDALUS_BINARY = join(REPO_ROOT, "agent-rust", "target", "release", "daedalus");

/** What the `daedalus` row spawns, and what builds it. The install line names
    the script by its full path: it runs in the server's directory. */
export function daedalusRuntime(
  binary = DAEDALUS_BINARY,
  nodeEntry = process.env.DAEDALUS_AGENT_ENTRY,
): Pick<AgentDef, "command" | "args"> & { install: string } {
  const build = `"${join(REPO_ROOT, "scripts", "build.sh")}"`;
  return !nodeEntry && existsSync(binary)
    ? { command: binary, args: ["acp"], install: `${build} agent-rust` }
    : { command: "node", args: ["{daedalusAgentEntry}"], install: `${build} --install agent` };
}
const DAEDALUS_RUNTIME = daedalusRuntime();

/** How to put each built-in's binary on the machine. Keyed by id and not by
    command, because the row's command is the user's to change and the package
    that provides the default one is not. */
const INSTALL_COMMANDS: Record<string, string> = {
  "claude-code": "npm install -g @agentclientprotocol/claude-agent-acp",
  codex: "npm install -g @agentclientprotocol/codex-acp",
  opencode: "curl -fsSL https://opencode.ai/install | bash",
  daedalus: DAEDALUS_RUNTIME.install,
  antigravity: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
};

/* The built-in brand marks, as PNG data URIs — supplied by the user, and held
   here rather than in the client so an agent is drawn by what the server says
   it is and an added one can carry its own. `"app"` is the harness's own mark,
   drawn from the app `Logo` in currentColor: it themes with everything else
   instead of pinning a fourth piece of flat art, and wearing it is a claim, so
   nothing else may. */
const AGENT_ICONS: Record<string, string> = {
  "claude-code":
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABwAAAAcCAMAAABF0y+mAAAAHlBMVEXaakXadlXab03WXzP++PX45+LsvK7z08rfjHPloY6AmRKcAAAABHRSTlP+/v7+ukpK/AAAAP5JREFUKJG9UdluBCEMM7nz/z9cE4bdrSr1qapHXHacQAbrF+APxJIfwfcgaUG1vL6Lx5HusiSsOeMlUhMSZeQRRil9jeUESRfIO5C2h5364xSYBYRWddcwy2GPU6Q3QVYtuHUco0CIhXLmcmtjBMtujgNzH4Ks87OdHHrkcYLQsgOvSAZhnKyYEdFdbhcZJY/I0GQPHs17qSquiEmrj3Nmj5t29JWWw6cy037OFXd/rMPCR4XilZadcDahbN/M2tlG+ajZ2bpoYSk+Iv3QcxmuzMO2gg1oxoTf2+6AXdTZRCtoWul5wBhnzsXsFLkrPIZPnX9r7eU5v+0Hhf/AF8VIBuqNAYtiAAAAAElFTkSuQmCC",
  codex:
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABwAAAAcCAAAAABXZoBIAAABEElEQVR4AbTJIWyDQACG0d+rWsxENQ6Jwi0YFLIWRTKFxecc6pIzJzF4QTKDT23lSby5BPUt6ZJe2i1ze/aJP/x/+ly5/z2PU7ne1rIYm4/tR9YDsNeaFqP3l9wFx6AJgPLylLN6rrpEcBaiQko6dR/YDq4659po55SL8D1ujI0MLGpbl/K84nr8SWbSCBj5lNrvWewQCy1wU0gZsDV+ABi603nHtI9sJ0KW9d/paCxBjwy6wawyQiwdg2VPiZeBY5S10j3XjJRNoxWMqn20DB4tKeeWTUWhDfqJsX9rSRl0gLUQe20McpCSSwWAUxdBgaek0rQ6lQEwFS/JZ1cNebWFrVaElInLlNmv0TNpYgIAMy6KDbFgKo8AAAAASUVORK5CYII=",
  opencode:
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABwAAAAcBAMAAACAI8KnAAAAMFBMVEUTEBAAAADi4uLZ2Nj////r6+ucm5uioaELBgazsrJCQEBOTExRT09aWFju7u7f39/EmS9sAAAAUklEQVR4AWOgEDAKgoEAlCtkDAaKUK6ICxg44uIGGxubInETBQXFkLiFDAziyNyODmTurN27VyJx59y9e5ISLm6T3////w/IJewjhPfRA4cyAAABqjJorC1X4QAAAABJRU5ErkJggg==",
  daedalus: "app",
  // The mark Google ships in the ACP registry, in a flat colour.
  antigravity:
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABwAAAAcCAMAAABF0y+mAAAAD1BMVEX///9ChfRChPNChfNBhfTCyOZ0AAAAAXRSTlMAQObYZgAAAHVJREFUKM+tkkEOwCAIBGWX/7+5jdGKwvbQlJtuZiCE1n4pu0tEsF6QnGI5Q76AFeordG2tvGba6zGEtmavmfYiYMk7rGTlXXMgeRk/qhCxP3cr9x77rMcEiA8/uwTw2AkXyrzqB2VxN1PG8qZGWt5Mh9r3ugD4xgE/QGMf4QAAAABJRU5ErkJggg==",
};

/* ── The runtime's own behaviour switches ──
   Each is an env key `agent/src/env.ts` reads as a boolean, and each was until
   now editable only by typing it into the row's raw `NAME=value` box — a text
   editor standing in for the setting it describes. What makes it a *switch*
   rather than a preference is that the key has exactly two meanings, so the
   form can draw one control instead of asking somebody to spell `DAEDALUS_AGENT_
   HOLD_ON_ERROR=0` correctly.

   `fallback` is what the runtime does with the key absent, matched to
   `env.ts`'s own defaults (every one of these is on unless it says `0`). A
   switch nobody has touched writes nothing, which is what keeps a later seed
   free to change a default without contradicting a value nobody chose.

   Only keys the runtime reads *and* a person is likely to want are here. What
   is not here is not an oversight: the model, the API key, the window and the
   protocol are set by the profile — the one owner of credentials and catalogs —
   and duplicating them as env switches would give the same fact two places to
   disagree. These are the ones with no other home. */
const BEHAVIOR: Record<string, AgentBehaviorSwitch[]> = {
  daedalus: [
    {
      key: "DAEDALUS_AGENT_PROJECT_INSTRUCTIONS",
      label: "Read the workspace's instructions",
      description:
        "Read AGENT.md, AGENTS.md, CLAUDE.md and CLAUDE.local.md from the project — nearest file last, stopping at the repository root. Off, the thread ignores the repo's own rules and takes only the harness's.",
      fallback: true,
    },
    {
      key: "DAEDALUS_AGENT_HOLD_ON_ERROR",
      label: "Hold a failed turn",
      description:
        "When a step fails or the model stops short, hold the turn at that boundary with every settled step kept, and wait for a model change and a resume — instead of ending it. Off, a failure ends the turn as an error. A thread with nobody in front of it (a workflow step, a scheduled run) never holds either way.",
      fallback: true,
    },
    {
      key: "DAEDALUS_AGENT_PROMPT_CACHE_KEY",
      label: "Send a prompt-cache key",
      description:
        "Send `prompt_cache_key` so a router keeps a thread on one backend, which is what makes the cached prefix actually hit. Off for a gateway that spreads requests and would rather not pin them.",
      fallback: true,
    },
    {
      key: "DAEDALUS_AGENT_TITLES",
      label: "Name threads automatically",
      description:
        "Name a thread from its first message with the helper model. Off, a thread keeps the name it was given and never costs an extra call.",
      fallback: true,
    },
    {
      key: "DAEDALUS_AGENT_CODE_MODE",
      label: "Run tool calls from code (default for new threads)",
      description:
        "Whether a new thread starts with the `repl` tool: the model writes one JavaScript script that calls its tools, so a rename across files is one step and only the answer enters the context. Each thread can switch it itself under Agent options > Code mode, live. Every call still asks permission like a direct one; the script runs with no network, filesystem or env of its own (Linux user namespaces — a host without them offers neither the tool nor the option).",
      fallback: false,
    },
    {
      key: "DAEDALUS_AGENT_BACKGROUND_SHELL",
      label: "Allow moving commands to the background",
      description:
        "Put a button on a running shell command that moves it to the background: the agent goes on with what it printed so far, and the result is written into the thread when it exits. Only you can do this; the agent cannot start a command in the background. Off, there is no button. Either way a command left alone is killed at its timeout. Workflow steps and asks never offer it.",
      fallback: true,
    },
    {
      key: "DAEDALUS_AGENT_BACKGROUND_WAKE",
      label: "Continue when a background command ends",
      description:
        "When a command you moved to the background exits after the turn has ended, prompt the thread with its result so the agent carries on from where it left off — that is a turn, billed like one. Off, the result waits in the thread until you send the next message.",
      fallback: true,
    },
  ],
};

/** The built-in library rows a runtime's threads always get (`AgentDef.requiredMcp`).
    Only the harness's own agent, whose single way to hand work to another worker
    is the `agents` server — the in-process `task` it used to fall back on is
    retired under the harness (docs/plans/agent-tool.md). */
const REQUIRED_MCP: Record<string, string[]> = {
  daedalus: ["builtin:agents", "builtin:plan"],
};

/** An agent row as the seed finds it: its definition, and how far it was carried. */
type SeededRow = AgentDef & { seededVersion: number };

/** Seed 44 adds `builtin:plan` to a row that already names its required servers,
    once — a row that names its own list keeps everything else it had, and one
    that has since dropped the id keeps it dropped (the backfill runs at the bump,
    not on every boot). */
function withRequiredPlan(existing: SeededRow): string[] | null {
  const seeded = REQUIRED_MCP[existing.id] ?? null;
  if (!existing.requiredMcp) return seeded;
  if (existing.seededVersion >= 44) return existing.requiredMcp;
  const plan = "builtin:plan";
  return seeded?.includes(plan) && !existing.requiredMcp.includes(plan) ? [...existing.requiredMcp, plan] : existing.requiredMcp;
}

type Seed20 = Pick<AgentDef, "workspaceLayout" | "builtinTools" | "catalogProbe" | "discovery" | "install" | "icon">;

/** Everything seed 20 states about a row. */
function seed20(id: string): Seed20 {
  return {
    workspaceLayout: WORKSPACE_LAYOUTS[id] ?? null,
    builtinTools: BUILTIN_TOOLS[id] ?? null,
    catalogProbe: CATALOG_PROBES[id] ?? null,
    discovery: DISCOVERY[id] ?? null,
    install: INSTALL_COMMANDS[id] ?? null,
    icon: AGENT_ICONS[id] ?? null,
  };
}

/** The same, for a row that already exists: only fields the row has nothing
    in are filled. `icon` is editable (it is art, not a claim), so a user who
    cleared it keeps it cleared; the rest are statements about the runtime that
    only a release makes, and `undefined` is what "this release did not say"
    looks like to Drizzle's `.set()`. */
function backfill20(existing: AgentDef): Partial<Seed20> {
  const seeded = seed20(existing.id);
  const out: Partial<Seed20> = {};
  for (const [key, value] of Object.entries(seeded) as [keyof Seed20, Seed20[keyof Seed20]][]) {
    if (existing[key] == null && value != null) Object.assign(out, { [key]: value });
  }
  return out;
}

/**
 * Add `model_catalog_json` to an existing codex row's CODEX_CONFIG.
 *
 * The key is new in this seed release, and without it a gateway model keeps
 * falling back to made-up metadata (see model-catalog.ts). Adding one key is the
 * narrowest edit that fixes it; anything the user changed around it survives,
 * and a template that already has the key is left exactly as it is.
 *
 * Textual, not `JSON.parse` → merge → `stringify`: the template is not JSON yet.
 * Its numeric slots (`"model_context_window":{contextWindow}`) are unquoted on
 * purpose, so it only becomes parseable once the placeholders are filled — which
 * is what `resolveEnvValue` does, and why the pruner runs there and not here.
 */
function withCodexCatalogKey(env: Record<string, string>): Record<string, string> {
  const template = env.CODEX_CONFIG;
  if (!template?.trimStart().startsWith("{")) return env;
  if (template.includes("model_catalog_json")) return env;
  const at = template.indexOf("{") + 1;
  const key = `"model_catalog_json":"{${CODEX_CATALOG_VAR}}"`;
  const rest = template.slice(at).trimStart();
  return {
    ...env,
    CODEX_CONFIG: template.slice(0, at) + key + (rest.startsWith("}") ? "" : ",") + template.slice(at),
  };
}

/** The two env names Claude Code has used for its cheap side-job model. */
const SMALL_MODEL_VARS = ["ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_SMALL_FAST_MODEL"] as const;

/**
 * Name the model Claude Code's cheap side-jobs run on.
 *
 * Claude Code runs those on a second, smaller model — and the one that matters
 * here is the Bash permission classifier, which is what decides whether a
 * command is safe in `auto` mode. Nothing in this template ever named that
 * model, so against a profile's {baseUrl} the *gateway* chose it: it maps the
 * built-in Haiku id onto whatever its own cheap tier is. When that tier is an
 * experimental preview it flaps, and the classifier fails closed — no verdict
 * means no Bash, for commands as ordinary as a build, while the main model on
 * the same endpoint is perfectly healthy.
 *
 * {smallModel} resolves to the session model (`resolveSpawn`) — which is what
 * the profile already promises everywhere else: one model id, the one the
 * gateway is known to serve, used for the main model, the side-jobs and the
 * alias switches alike. A separate cheap tier was tried and unmade: it is one
 * more id the gateway may not serve, and the classifier pays for it every Bash
 * command. A user who wants a different tier pins the key by hand — `env`
 * spreads last.
 *
 * Both names because the var was renamed across Claude Code releases and the
 * harness does not pin the binary. An unset {smallModel} — a profile with no
 * models at all — prunes them away, handing the choice back to the agent exactly
 * as it does for ANTHROPIC_MODEL. `env` spreads last, so a key the user already
 * put there is theirs and survives.
 */
function withSmallModelKeys(env: Record<string, string>): Record<string, string> {
  return { ...Object.fromEntries(SMALL_MODEL_VARS.map((k) => [k, modelVar("smallModel")])), ...env };
}

/**
 * Move a row already pinned to {model} onto {smallModel}.
 *
 * Seed 3 wrote `{model}` into these two keys; seed 4 gives the profile its own
 * say. Only that exact value is rewritten: anything else in there is a real
 * choice someone made, and `withSmallModelKeys` adds the keys when they are
 * missing entirely.
 */
function withSmallModelVar(env: Record<string, string>): Record<string, string> {
  const out = withSmallModelKeys(env);
  for (const key of SMALL_MODEL_VARS) {
    if (out[key] === "{model}") out[key] = modelVar("smallModel");
  }
  return out;
}

/** Seed 27: the `CLAUDE_CODE_SUBAGENT_MODEL` key seed 26 put in, taken back —
    only while it still holds the seeded template, so a value the user wrote
    there themselves is theirs and stays. */
export function withoutSubagentModelKey(env: Record<string, string>): Record<string, string> {
  if (env.CLAUDE_CODE_SUBAGENT_MODEL !== "{subagentModel}") return env;
  const { CLAUDE_CODE_SUBAGENT_MODEL: _, ...rest } = env;
  return rest;
}

/** Seed 35: the OpenTelemetry keys seed 34 put in, taken back — each only while
    it still holds the seeded template, so a value the user wrote is theirs. */
const SEEDED_CLAUDE_OTLP_ENV: Record<string, string> = {
  CLAUDE_CODE_ENABLE_TELEMETRY: "{otlpUrl?1}",
  CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: "{otlpUrl?1}",
  OTEL_TRACES_EXPORTER: "{otlpUrl?otlp}",
  OTEL_LOGS_EXPORTER: "{otlpUrl?otlp}",
  OTEL_METRICS_EXPORTER: "{otlpUrl?none}",
  OTEL_EXPORTER_OTLP_PROTOCOL: "{otlpUrl?http/json}",
  OTEL_EXPORTER_OTLP_ENDPOINT: "{otlpUrl}",
  OTEL_LOG_RAW_API_BODIES: "{otlpBodies}",
  OTEL_LOG_TOOL_DETAILS: "{otlpUrl?1}",
  OTEL_LOGS_EXPORT_INTERVAL: "{otlpUrl?1000}",
  OTEL_TRACES_EXPORT_INTERVAL: "{otlpUrl?1000}",
};

export function withoutClaudeOtlp(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([key, value]) => SEEDED_CLAUDE_OTLP_ENV[key] !== value));
}

/* ── Seed 36: which doors a runtime's model calls come through ──
 *
 * `AgentDef.callsVia`, ordered. The same OTEL_* switches seed 35 took out of
 * Claude Code's env come back here, on the door that owns them: the `otlp`
 * source fills `{otlpUrl}`/`{otlpBodies}` when it attaches (a booted receiver)
 * and every value resolves empty — the key prunes — when it does not, so a
 * thread with no receiver never turns the exporter on. Nothing in `env`
 * changes, so the probe cache stands.
 */
const CALLS_VIA: Record<string, CallDoor[]> = {
  daedalus: [{ kind: "acp" }],
  "claude-code": [
    { kind: "otlp", dialect: "claude-otlp", env: SEEDED_CLAUDE_OTLP_ENV },
    { kind: "proxy", dialect: "anthropic-messages" },
    { kind: "files", format: "claude-jsonl" },
  ],
  codex: [
    { kind: "proxy", dialect: "openai-responses" },
    { kind: "files", format: "codex-rollout" },
  ],
  opencode: [
    { kind: "proxy", dialect: "openai-chat" },
    { kind: "files", format: "opencode-sqlite" },
  ],
};

/**
 * The env names Claude Code resolves its `sonnet`/`opus`/`fable` aliases
 * through. Unlike the haiku pair these are not side-jobs — they are the models
 * the CLI *switches the session to* on its own:
 *
 *   - entering plan mode upgrades a session on the haiku alias to `sonnet`
 *     (the plan-mode constituent — the failure this exists for: a gateway
 *     session pinned to a custom model sits in the haiku slot via
 *     ANTHROPIC_DEFAULT_HAIKU_MODEL, the upgrade resolved the alias to the
 *     bare `claude-sonnet-5`, the gateway serves no such unprefixed id, and
 *     the turn died with model_not_found the moment the agent called
 *     EnterPlanMode);
 *   - the `opusplan` alias resolves to `opus` in plan mode and `sonnet` out;
 *   - automatic model fallback on third-party providers recognizes a model as
 *     Fable 5 by id, which is the `fable` alias's var.
 *
 * Each of those names a built-in Anthropic id the profile's gateway does not
 * serve, so every one of them is pinned to {model} — the model the session
 * already runs, the one id the gateway is known to serve. The aliases keep
 * their meaning (the switch still happens) but land somewhere that answers.
 * An unset {model} — the Default profile, a profile with no catalog — prunes
 * the keys away and the aliases resolve to the agent's own defaults, exactly
 * as ANTHROPIC_MODEL does. `env` spreads last, so a key the user already put
 * there is theirs and survives.
 */
const ALIAS_MODEL_VARS = [
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_FABLE_MODEL",
] as const;

/** Pin Claude Code's model aliases to the selected model. New in seed 5;
    `backfill` merges the keys into rows that predate them. */
function withAliasModelKeys(env: Record<string, string>): Record<string, string> {
  return { ...Object.fromEntries(ALIAS_MODEL_VARS.map((k) => [k, modelVar("model")])), ...env };
}

/**
 * Claude Code's 1M-context window is opted into **by the model id**, not by a
 * number: the CLI reads a `[1m]` suffix off the id it is given, strips it, and
 * sends the long-context beta on every request. Nothing else turns it on — an
 * env var carrying the window (the shape Codex uses) is not read here — so a
 * profile whose model declares a 1M `contextWindow` was silently running on the
 * default 200k, and the agent reported that as the window it had.
 *
 * So every key that names the model for Claude Code carries the suffix
 * conditionally: `{longContext?[1m]}` emits it only when the *selected* model's
 * catalog entry says the window is a million or more (`resolveSpawn`), and
 * resolves to nothing otherwise — including for a profile with no catalog,
 * where the model itself already prunes away. It rides the alias and side-job
 * keys too, because those are pinned to the same id and a 1M session that
 * quietly drops to 200k on a plan-mode switch is the same bug again.
 */
const LONG_CONTEXT_MARKER = "[1m]";
const LONG_CONTEXT_SUFFIX = `{longContext?${LONG_CONTEXT_MARKER}}`;

/** The model id a Claude Code env key should carry, 1M suffix included. */
function modelVar(name: "model" | "smallModel"): string {
  return `{${name}}${LONG_CONTEXT_SUFFIX}`;
}

/** Append the 1M conditional to keys an older seed wrote as a bare `{model}`
    / `{smallModel}`. Only those exact values: anything else is a real choice. */
function withLongContextSuffix(env: Record<string, string>): Record<string, string> {
  const out = { ...env };
  for (const key of [...SMALL_MODEL_VARS, ...ALIAS_MODEL_VARS, "ANTHROPIC_MODEL"]) {
    if (out[key] === "{model}") out[key] = modelVar("model");
    else if (out[key] === "{smallModel}") out[key] = modelVar("smallModel");
  }
  return out;
}

/**
 * Claude Code's endpoint is the harness's own gateway shim, not the profile's
 * URL. `{gatewayUrl}` resolves to `/gw/<key>/<profile>/<agent>` on this
 * server, which forwards to the profile's base URL and repairs the one reply
 * shape gateways get wrong for Claude Code — a non-streaming Messages call
 * answered as an OpenAI chat completion, which is what the auto-mode
 * permission classifier reads and what made it fail closed on a healthy
 * endpoint (see gateway-shim.ts). It is empty whenever `{baseUrl}` is, so the
 * Default profile still prunes the key away, and it *is* `{baseUrl}` when no
 * shim is up (a test, a probe before boot). New in seed 8; the backfill moves
 * only a key that still holds the exact seeded `{baseUrl}` — anything else is
 * the user's own endpoint and stays.
 */
function withGatewayUrl(env: Record<string, string>): Record<string, string> {
  return env.ANTHROPIC_BASE_URL === "{baseUrl}" ? { ...env, ANTHROPIC_BASE_URL: "{gatewayUrl}" } : env;
}

/**
 * The same move for Codex, inside its CODEX_CONFIG template: the provider's
 * `base_url` goes through the shim, which is where Codex's `namespace` tools
 * are flattened for a gateway that cannot read them (gateway-shim.ts). The
 * `{baseUrl?…}` conditionals around it stay keyed on the raw URL — the shim
 * URL is empty exactly when that is. Textual, like `withCodexCatalogKey`, and
 * for the same reason; only the exact seeded slot moves.
 */
function withCodexGatewayUrl(env: Record<string, string>): Record<string, string> {
  const template = env.CODEX_CONFIG;
  if (!template) return env;
  const seeded = '"base_url":"{baseUrl}"';
  return template.includes(seeded) ? { ...env, CODEX_CONFIG: template.replace(seeded, '"base_url":"{gatewayUrl}"') } : env;
}

/** Model and effort are env at spawn for all three agents we ship. */
const SPAWN_CATEGORIES: Record<string, "model" | "effort"> = {
  model: "model",
  thought_level: "effort",
};

/*
 * Agents are spawned by their globally installed binary, not through `npx`.
 * npx re-resolves the package on every spawn — and a thread spawns an agent on
 * create, on revive, and on every profile or model change — so it put a package
 * lookup in front of each one. The binaries come from:
 *
 *   npm install -g @agentclientprotocol/claude-agent-acp @agentclientprotocol/codex-acp
 *
 * A missing one fails the spawn with ENOENT, which surfaces in the thread. To
 * go back to the self-installing form, set command to "npx" and args to
 * ["-y", "<package>"].
 */
const DEFAULT_AGENTS: SeedAgent[] = [
  {
    introduced: 1,
    // Seed 4 moved the haiku keys to {smallModel}; seed 5 added the alias keys;
    // seed 6 appends the 1M conditional to all of them; seed 8 routes the
    // endpoint through the gateway shim; seed 10 adds the quota probe; seed 11
    // says the model can be changed without a restart; seed 12 says a persona
    // reaches this agent through ACP `_meta` (nothing in the env changes, so
    // the probe cache is untouched — see `seedAgents`); seed 17 says rewind
    // reaches this agent through `session/fork` and the jetbrains.air fork
    // point (nothing in the env changes here either — see `rewindVia`). One
    // backfill applies all of them, because an install stamped below 4 jumps
    // straight here and never sees the earlier rules on its own.
    // Seed 20 states the six facts about this runtime that used to be
    // literals elsewhere (see `seed20`): its workspace layout, its own web and
    // workflow tools, where its config is imported from, its install line and
    // its mark — plus `workflowsVia`, which is what `sessions.ts` compared an
    // agent id against. Nothing in the env changes, so the probe cache stands.
    // Seed 23 tells the quota probe where this login's token expiry is read
    // (`QuotaProbe.login`), so Refresh can run beside a live thread while the
    // token is nowhere near a refresh. Env untouched again.
    // Seed 24 lets threads share one process (`sharedProcess`); env untouched.
    // Seed 25 says a pause reaches it through the harness's hooks (`pauseVia`).
    // Seed 26 gives a role-aware subagent model: the
    // `CLAUDE_CODE_SUBAGENT_MODEL` key (pinned to the profile's default helper
    // model, pruned when it assigns none) and `subagentModelsVia`, whose
    // `"claude-agents-dir"` value is what `sessions.ts` materialises the
    // per-role `.claude/agents/<id>.md` files behind. The env changes, so the
    // probe cache is dropped once.
    // Seed 27 takes seed 26 back: helper models are the daedalus runtime's
    // alone, so the column goes null and the env key goes (`sessions.ts` sweeps
    // the files it wrote).
    // Seed 28 moves rules from `_meta.systemPrompt` to the AIR extension's
    // `customInstructions` (`personaVia: "air-meta"`, claude-agent-acp ≥ 0.89).
    // Only the old default moves; a door the user picked stays.
    // Seeds 32 and 34 (a saved prompt file, OpenTelemetry to the harness) are
    // taken back by seed 35: the Tokens and Trajectory panels are gone, so the
    // OTEL_* keys seed 34 added go (`withoutClaudeOtlp`).
    // Seed 36 names the doors its model calls come through (`callsVia`); the
    // OTEL_* switches live on the `otlp` door now, not in the env.
    // Seed 40 moves rules to ACP's own `systemPrompt` (`personaVia:
    // "acp-system-prompt"`, claude-agent-acp ≥ 0.100), with `"air-meta"` as the
    // fallback an adapter that does not advertise it still gets. Only the two
    // seeded doors move; a row naming anything else keeps it. Env untouched.
    // Seed 41 names its subagent launcher (`builtinTools.tools.subagent`), so
    // linking the `agents` server closes it beside `Workflow`
    // (`withSubagentTools`). Env untouched.
    // Seed 44 names its todo list (`builtinTools.tools.plan`), so linking the
    // `plan` server closes it (`withPlanTools`). Env untouched.
    since: 44,
    backfill: (existing) => ({
      env: withoutClaudeOtlp(withoutSubagentModelKey(
        withGatewayUrl(withLongContextSuffix(withAliasModelKeys(withSmallModelVar(existing.env)))),
      )),
      callsVia: existing.callsVia ?? CALLS_VIA["claude-code"],
      quotaProbe: withProbeLogin(existing.quotaProbe, QUOTA_PROBES["claude-code"]),
      liveConfig: existing.liveConfig ?? "acp",
      personaVia:
        !existing.personaVia || existing.personaVia === "acp-meta" || existing.personaVia === "air-meta"
          ? "acp-system-prompt"
          : existing.personaVia,
      sharedProcess: existing.sharedProcess ?? "acp-meta",
      subagentModelsVia: null,
      rewindVia: existing.rewindVia ?? "acp-fork-point",
      workflowsVia: existing.workflowsVia ?? "native",
      pauseVia: existing.pauseVia ?? "acp-meta",
      ...backfill20(existing),
      ...withBuiltinKeys(existing),
    }),
    id: "claude-code",
    name: "Claude Code",
    command: "claude-agent-acp",
    args: [],
    workflowsVia: "native",
    ...seed20("claude-code"),
    env: withAliasModelKeys(
      withSmallModelKeys({
        ANTHROPIC_API_KEY: "{apiKey}",
        ANTHROPIC_BASE_URL: "{gatewayUrl}",
        ANTHROPIC_MODEL: modelVar("model"),
      }),
    ),
    spawnCategories: SPAWN_CATEGORIES,
    quotaProbe: QUOTA_PROBES["claude-code"],
    liveConfig: "acp",
    personaVia: "acp-system-prompt",
    sharedProcess: "acp-meta",
    rewindVia: "acp-fork-point",
    pauseVia: "acp-meta",
    callsVia: CALLS_VIA["claude-code"],
  },
  {
    // Official ACP adapter for OpenAI Codex. Auth: CODEX_API_KEY, or ChatGPT
    // OAuth (`codex login`) when no key is set. Model/effort/base-URL flow
    // through CODEX_CONFIG (JSON merged into the Codex session config): a
    // profile Base URL generates a "daedalus" model_providers entry; with no
    // base URL the whole block prunes away and Codex uses its default
    // provider. wire_api is "responses" — the only one codex still accepts
    // (0.148 refuses "chat"); a chat-completions-only gateway is reached
    // through the harness's shim, which is also what base_url points at.
    // MODEL_PROVIDER repeats the choice because codex-acp's session/load path
    // (getResumeModelProvider) ignores CODEX_CONFIG.model_provider and falls
    // back to "openai" — without it every revived thread 401s on api.openai.com.
    // model_catalog_json is what stops Codex inventing metadata for a gateway
    // model id: model_context_window alone does not (see model-catalog.ts).
    // Seed 7 re-runs the same backfill: rows were found without the key (an
    // env edit in Settings pastes whatever template the user had), and a seed
    // already stamped never looks again. The merge is idempotent, so a row
    // that still has the key is left exactly as it is. Seed 9 routes the
    // provider's base_url through the gateway shim (withCodexGatewayUrl).
    // Seed 10 adds the quota probe; seed 11 says a model change reaches this
    // agent through the shim rather than through a restart — see `liveConfig`,
    // and note that it is *because* the catalog key above turned out not to
    // change what codex will accept live.
    // Seed 12 adds `developer_instructions` — codex's own append-shaped
    // instruction slot, and the door a persona reaches it through. Not
    // `base_instructions`: that replaces codex's entire system prompt and is
    // not a ConfigToml key at all.
    // Seed 17 says rewind reaches this agent through `session/fork` and the
    // jetbrains.air fork point (codex-acp resolves the messageId to a turn
    // and forks up to and including it) — see `rewindVia`. Nothing in the env
    // changes, so the probe cache is untouched.
    // Seed 20 adds the catalog probe — which binary `debug models` is asked of,
    // a module constant until now — its config's import paths, its install
    // line and its mark. Deliberately no `workspaceLayout`: codex resolves
    // skills and prompts only under `$CODEX_HOME`, never per project, so there
    // is nowhere in a cwd to write them and pretending otherwise is what the
    // old `.claude` write did. Seed 36 names its call doors (`callsVia`).
    // Seed 40 moves rules to ACP's own `systemPrompt` (`personaVia:
    // "acp-system-prompt"`, codex-acp ≥ 2.5), which reaches a revived thread
    // on `session/resume` and `load` where `developer_instructions` is read
    // once per process. The `CODEX_CONFIG` key stays: it is the `"env"`
    // fallback an adapter that does not advertise `systemPrompt` still gets,
    // and the template naming `{personaPrompt}` is what declares it.
    since: 40,
    introduced: 2,
    backfill: (existing) => ({
      env: withCodexPersonaKey(withCodexGatewayUrl(withCodexCatalogKey(existing.env))),
      callsVia: existing.callsVia ?? CALLS_VIA.codex,
      quotaProbe: existing.quotaProbe ?? QUOTA_PROBES.codex,
      liveConfig: existing.liveConfig ?? "gateway",
      personaVia: !existing.personaVia || existing.personaVia === "env" ? "acp-system-prompt" : existing.personaVia,
      rewindVia: existing.rewindVia ?? "acp-fork-point",
      ...backfill20(existing),
    }),
    id: "codex",
    name: "Codex",
    command: "codex-acp",
    args: [],
    ...seed20("codex"),
    spawnCategories: SPAWN_CATEGORIES,
    quotaProbe: QUOTA_PROBES.codex,
    liveConfig: "gateway",
    personaVia: "acp-system-prompt",
    rewindVia: "acp-fork-point",
    callsVia: CALLS_VIA.codex,
    env: {
      CODEX_API_KEY: "{apiKey}",
      MODEL_PROVIDER: "{baseUrl?daedalus}",
      CODEX_CONFIG:
        '{"developer_instructions":"{personaPrompt}","model":"{model}","model_reasoning_effort":"{effort}","model_context_window":{contextWindow},"model_max_output_tokens":{maxOutputTokens},"model_catalog_json":"{codexModelCatalog}","model_provider":"{baseUrl?daedalus}","model_providers":{"daedalus":{"name":"{baseUrl?Daedalus gateway}","base_url":"{gatewayUrl}","env_key":"{baseUrl?CODEX_API_KEY}","wire_api":"{baseUrl?responses}"}}}',
    },
  },
  {
    // OpenCode's first-party ACP adapter (`opencode acp`, opencode.ai/docs/acp).
    // OpenCode does not honor OPENCODE_API_KEY / OPENCODE_BASE_URL /
    // OPENCODE_MODEL as first-class env vars — configuration reaches it via
    // OPENCODE_CONFIG_CONTENT (its documented runtime override env var,
    // opencode.ai/docs/config), filled from the profile (`OPENCODE_CONFIG`).
    // A profile that leaves the endpoint empty prunes the provider block away
    // (resolveEnvValue / pruneJson) and OpenCode falls back to its own auth
    // cascade (OpenCode app login, Zen's free models, keys in the host shell).
    // Seeds 12–21 routed the values through three DAEDALUS_OPENCODE_* vars and
    // OpenCode's own {env:...} substitution, which the harness cannot prune.
    // Seed 12 adds `instructions`, which is how a persona reaches OpenCode. It
    // is a list of *file paths*, not text, so it takes `{personaFile}` and
    // `writePersonaPrompt` puts the prompt somewhere for it to point at.
    // Seed 13 enables OpenCode's permission bypass for the built-in template;
    // this is deliberately merged only when no permission policy exists.
    // Seed 16 declared a subagent feed for OpenCode 1.x; seed 30 retired it
    // and its column is gone.
    // Seed 20 declares the workspace layout OpenCode actually reads —
    // `.opencode/skills` and `.opencode/commands` (opencode.ai/docs). Its
    // skills already worked by accident, because it also reads `.claude/skills`
    // for compatibility and that is where the harness wrote them; its commands
    // never did, because nothing reads `.claude/commands` but Claude Code.
    // Seed 21 prefixes the `model` field with `opencode/`. OpenCode resolves a
    // model only against `provider/<id>` (opencode.ai/docs/providers); a bare
    // id in the top-level `model` is a `ProviderModelNotFoundError`, so a thread
    // on any profile with a `defaultModel` hangs in the loading state. The
    // Default profile's empty `defaultModel` prunes the field and dodges this,
    // which is why only custom profiles looked broken. The `opencode/` key is
    // the provider id already in the template below — they have to move
    // together, and a user who renames the provider by hand keeps them in
    // sync themselves. Backfill rewrites only the literal unprefixed substring
    // so a customised template (e.g. `model: "{model}"`) is left alone.
    // Seed 30 is OpenCode 2 (`opencode acp` 2.x). It retires seed 16's
    // subagent feed: 2.x's `acp` rejects the `--port`/`--hostname` the feed
    // spawned it with (exit 1 on every thread), and sends its children itself
    // (`opencode/session/child_update`, subagent-update.ts). And it replaces
    // the provider block (`withOpencodeProvider`), which 2.x broke both ways.
    // Seed 31 sent it through the gateway shim and seed 33 takes that back
    // (`withoutOpencodeGateway`). Seed 36 names its call doors (`callsVia`).
    since: 36,
    introduced: 1,
    backfill: (existing) => ({
      env: withoutOpencodeGateway(withOpencodeProvider(withOpencodeBypass(withOpencodePersonaKey(withOpencodeModelPrefix(existing.env))))),
      callsVia: existing.callsVia ?? CALLS_VIA.opencode,
      personaVia: existing.personaVia ?? "env",
      ...backfill20(existing),
    }),
    id: "opencode",
    name: "OpenCode",
    command: "opencode",
    args: ["acp"],
    ...seed20("opencode"),
    spawnCategories: SPAWN_CATEGORIES,
    personaVia: "env",
    callsVia: CALLS_VIA.opencode,
    env: {
      OPENCODE_CONFIG_CONTENT: OPENCODE_CONFIG,
    },
  },
  {
    // The harness's own agent: agent/ in this repo, an ACP agent on the Vercel
    // AI SDK speaking OpenAI-compatible chat completions to whatever endpoint
    // the profile names. Spawned as `node <repo>/agent/dist/index.js` — build
    // it with `pnpm --dir deprecated/agent build`; a missing dist fails the spawn with an
    // ENOENT that surfaces in the thread. `liveConfig: "acp"` because it takes
    // model and effort over session/set_config_option and reads the
    // materialized allowlist in <cwd>/.claude/settings.local.json as its model
    // catalog; `personaVia: "air-meta"` — rules ride the session request's
    // `_meta.jetbrains.air.customInstructions`, the door claude-code takes, and
    // the runtime advertises it. No quota probe: it has
    // no login of its own, only the profile's key. `{gatewayUrl}` keeps the
    // endpoint retargetable per request when the shim is up, and falls back to
    // the raw base URL (or prunes away entirely on the Default profile).
    // Seed 15 adds DAEDALUS_AGENT_PROJECT_INSTRUCTIONS — the documented off
    // switch for the agent's AGENTS.md/CLAUDE.md walk (agent/src/env.ts). It is
    // a literal, not a placeholder: nothing on a profile decides it, it exists
    // in the template so Settings › Agents has a key to flip to "0". The
    // backfill merges it only where absent, so an edited row keeps its value.
    // Seed 18 adds the rewind/fork door: the runtime answers `session/fork`
    // with the same jetbrains.air fork-point extension claude-code and codex
    // honor (agent/src/app.ts, agent/src/persistence.ts `fork`).
    // Seed 19 added the model-prompt library (removed since: the library, its
    // table and the runtime's family calibrations are gone). A row carried past
    // this seed keeps whatever env it had; the removed library is simply not
    // read.
    // Seed 20 states the workspace layout it has always read (`.claude`, the
    // same one claude-code reads — `agent/src/commands.ts`), its install line
    // and `"app"` for its mark.
    // Seed 22 adds `{modelWindows}`: the whole profile catalog's context
    // windows, because this runtime takes a model change live (`liveConfig`)
    // and the single `{contextWindow}` beside it describes only the model the
    // thread spawned on — see `modelWindowMap`.
    // Seed 26 adds `{modelRoles}` — the profile's role → model map the in-process
    // `task` tool spawns a subagent on (`DAEDALUS_AGENT_MODEL_ROLES`) — and
    // `subagentModelsVia: "acp-env"`, which is that same env var said as a fact
    // about the runtime (`AgentDef.subagentModelsVia`). Env changed, so the
    // probe cache is dropped once.
    // Seed 29 moves rules from `{personaFile}` (a file per thread, read once at
    // construction) to AIR's `customInstructions`, which the runtime reads on
    // every session/new, load and resume. Only the old default moves; a door
    // the user picked stays. The env key is left to resolve empty.
    // Seed 36 names its call door: the runtime sends the record itself (`acp`).
    // Seed 37 adds `{protocol}` (`DAEDALUS_AGENT_PROTOCOL`): the wire protocol the
    // profile's per-agent link picks, OpenAI chat or Anthropic messages.
    // Seed 38 states the runtime's own on/off switches (`behavior`): the four
    // env keys it reads as booleans, which until now could only be turned by
    // typing a `NAME=value` line into the row's raw env box. Declared, not
    // copied into the template — `resolveSpawn` writes only the ones a person
    // changed, so an untouched switch is still the runtime's own default.
    // Seed 39 says which built-in server this runtime always needs
    // (`requiredMcp`: the `agents` row, its only way to hand work to another
    // worker) and adds `{subagents}` (`DAEDALUS_AGENT_SUBAGENTS`) — how this
    // spawn should delegate, written by the server per thread: `harness` on a
    // top-level thread, `off` on a child (one level, never a tree), absent
    // standalone. Env changed, so the probe cache is dropped once.
    // Seed 42 declares the background-shell switch
    // (`DAEDALUS_AGENT_BACKGROUND_SHELL`); the backfill below restates the
    // switch list, so a row already past 39 learns it too.
    // Seed 43 declares the wake switch (`DAEDALUS_AGENT_BACKGROUND_WAKE`) the
    // same way.
    // Seed 44 adds the `plan` server to what the runtime always has
    // (`requiredMcp`, `withRequiredPlan`): its plan is on the board, and
    // `write_todos` stands down when it is linked.
    // Seed 45 rewords the background-shell switch: only a person moves a
    // command to the background now.
    since: 45,
    introduced: 14,
    backfill: (existing) => ({
      ...backfill20(existing),
      callsVia: existing.callsVia ?? CALLS_VIA.daedalus,
      personaVia: !existing.personaVia || existing.personaVia === "env" ? "air-meta" : existing.personaVia,
      env: {
        DAEDALUS_AGENT_PROJECT_INSTRUCTIONS: "1",
        // Seed 22: the per-model window map, same bargain.
        DAEDALUS_AGENT_MODEL_WINDOWS: "{modelWindows}",
        // Seed 26: the role → model map, same bargain.
        DAEDALUS_AGENT_MODEL_ROLES: "{modelRoles}",
        // Seed 37: the wire protocol, same bargain.
        DAEDALUS_AGENT_PROTOCOL: "{protocol}",
        // Seed 39: how this spawn delegates, written per thread.
        DAEDALUS_AGENT_SUBAGENTS: "{subagents}",
        ...existing.env,
      },
      subagentModelsVia: existing.subagentModelsVia ?? "acp-env",
      rewindVia: existing.rewindVia ?? "acp-fork-point",
      // Seed 39: the built-in server this runtime needs. A row that already
      // names its own keeps it — the field is the runtime's, not a preference.
      requiredMcp: withRequiredPlan(existing),
      // Seed 38: the switches, and whatever the row already had turned stays
      // turned — the values are the person's half of this field.
      behavior: {
        switches: BEHAVIOR.daedalus ?? [],
        ...(existing.behavior?.values ? { values: existing.behavior.values } : {}),
      },
    }),
    id: "daedalus",
    name: "Daedalus Agent",
    command: DAEDALUS_RUNTIME.command,
    args: DAEDALUS_RUNTIME.args,
    ...seed20("daedalus"),
    spawnCategories: SPAWN_CATEGORIES,
    liveConfig: "acp",
    personaVia: "air-meta",
    subagentModelsVia: "acp-env",
    rewindVia: "acp-fork-point",
    callsVia: CALLS_VIA.daedalus,
    behavior: { switches: BEHAVIOR.daedalus ?? [] },
    requiredMcp: REQUIRED_MCP.daedalus ?? null,
    env: {
      DAEDALUS_AGENT_API_KEY: "{apiKey}",
      DAEDALUS_AGENT_BASE_URL: "{gatewayUrl}",
      DAEDALUS_AGENT_PROTOCOL: "{protocol}",
      DAEDALUS_AGENT_MODEL: "{model}",
      DAEDALUS_AGENT_SMALL_MODEL: "{smallModel}",
      DAEDALUS_AGENT_EFFORT: "{effort}",
      DAEDALUS_AGENT_CONTEXT_WINDOW: "{contextWindow}",
      DAEDALUS_AGENT_MAX_OUTPUT_TOKENS: "{maxOutputTokens}",
      DAEDALUS_AGENT_MODEL_WINDOWS: "{modelWindows}",
      DAEDALUS_AGENT_MODEL_ROLES: "{modelRoles}",
      DAEDALUS_AGENT_PROJECT_INSTRUCTIONS: "1",
      DAEDALUS_AGENT_SUBAGENTS: "{subagents}",
    },
  },
  {
    // Google Antigravity's own ACP server (`agy acp`, CLI 1.5.0 and later;
    // measured on 1.6.4). Not `--process-per-session`: a thread has a process
    // of its own here already, and with it an auto-update breaks new sessions.
    // On the Default profile it uses the login of `agy` itself, and its model,
    // thinking level and mode are its own live selectors. A profile with an
    // endpoint turns on its enterprise-gateway mode (`AGY_LLM_GATEWAY_*`,
    // docs.cloud.google.com/gemini/enterprise), which needs no Google login:
    // OpenAI chat completions, `http://` only for localhost, a trailing `/v1`
    // accepted. One model is listed, the thread's, because with a list agy
    // starts on its first entry and `agy acp` has no model flag — so a model
    // change is a respawn, and `liveConfig` stays null.
    // ponytail: agy gives a gateway model whose id names no gemini, gpt or
    // claude a 32k window, and no env raises it — only `models.list` in the
    // user's own ~/.gemini/config/config.json, which is not ours to write and
    // which `AGY_LLM_GATEWAY_MODELS` below outranks. Rules changed on a resumed
    // thread stack, and two full copies of ours do not fit in 32k: agy then
    // fails every turn with "maxMessageTokens must be positive".
    // No `callsVia`: it sends `usage_update`, the implicit last door.
    // Seed 47 lets the harness's own servers run without a prompt and names the
    // tools they replace (`builtinTools`), and says a mode change waits for the
    // next turn (`modeTakes`). `seedAgents` fills both where the row has none.
    since: 47,
    introduced: 46,
    id: "antigravity",
    name: "Antigravity",
    command: "agy",
    args: ["acp"],
    ...seed20("antigravity"),
    spawnCategories: { model: "model" },
    personaVia: "antigravity-meta",
    modeTakes: "next-turn",
    rewindVia: "acp-fork-point",
    env: {
      AGY_LLM_GATEWAY_URL: "{baseUrl}",
      AGY_LLM_GATEWAY_API_KEY: "{apiKey}",
      AGY_LLM_GATEWAY_WIRE_PROTOCOL: "{baseUrl?openai}",
      AGY_LLM_GATEWAY_MODELS: "{model}",
    },
  },
];

/**
 * Add the defaults this install has never been offered, and nothing else.
 *
 * The old rule was "seed the file if it is empty", which meant an install that
 * had ever run could never receive an agent added in a later release — OpenCode
 * shipped and no existing user saw it. Every row records the seed release that
 * introduced it, so the highest one present is how far this install has been
 * seeded, and only defaults newer than that are inserted.
 *
 * Two things fall out of that: a user's edits to a built-in are never
 * overwritten, and a built-in they deliberately deleted does not come back.
 */
export async function seedAgents(): Promise<void> {
  const applied =
    (await db.select({ v: agentsTable.seededVersion }).from(agentsTable).orderBy(desc(agentsTable.seededVersion)).limit(1))[0]
      ?.v ?? 0;
  for (const { since, introduced, backfill, ...agent } of DEFAULT_AGENTS) {
    if (since <= applied) continue;
    const existing = (await db.select().from(agentsTable).where(eq(agentsTable.id, agent.id)).limit(1))[0];
    if (!existing) {
      /* This install was already offered this agent in an earlier release and
         does not have it, so it was deleted — the one case the whole
         seeded-version scheme exists to respect. `since > applied` alone cannot
         tell that apart from a fresh install, because a backfill bumps `since`
         past every row present; `introduced` is the half that does not move.
         Nothing is stamped either: there is no row to carry a version, and the
         re-check next boot is a no-op. */
      if (introduced <= applied) continue;
      await db.insert(agentsTable)
        .values({
          ...agent,
          spawnCategories: agent.spawnCategories ?? null,
          quotaProbe: agent.quotaProbe ?? null,
          liveConfig: agent.liveConfig ?? null,
          personaVia: agent.personaVia ?? null,
          sharedProcess: agent.sharedProcess ?? null,
          subagentModelsVia: agent.subagentModelsVia ?? null,
          rewindVia: agent.rewindVia ?? null,
          workflowsVia: agent.workflowsVia ?? null,
          pauseVia: agent.pauseVia ?? null,
          modeTakes: agent.modeTakes ?? null,
          callsVia: agent.callsVia ?? null,
          workspaceLayout: agent.workspaceLayout ?? null,
          requiredMcp: agent.requiredMcp ?? null,
          builtinTools: agent.builtinTools ?? null,
          catalogProbe: agent.catalogProbe ?? null,
          discovery: agent.discovery ?? null,
          install: agent.install ?? null,
          icon: agent.icon ?? null,
          seededVersion: since,
        });
      continue;
    }
    /* The row is older than this seed release — an install that already had
       this agent before the field existed. Stamp it as offered, and fill in
       only what the release ADDED. Never name, command, args or env wholesale:
       those are the fields a user edits, and silently replacing them is how a
       harness loses someone's gateway configuration. A release that adds a
       single key inside one of them says so with `backfill`. */
    const added = backfill?.(existing);
    await db.update(agentsTable)
      .set({
        seededVersion: since,
        spawnCategories: existing.spawnCategories ?? agent.spawnCategories ?? null,
        quotaProbe: existing.quotaProbe ?? agent.quotaProbe ?? null,
        liveConfig: existing.liveConfig ?? agent.liveConfig ?? null,
        personaVia: existing.personaVia ?? agent.personaVia ?? null,
        sharedProcess: existing.sharedProcess ?? agent.sharedProcess ?? null,
        subagentModelsVia: existing.subagentModelsVia ?? agent.subagentModelsVia ?? null,
        rewindVia: existing.rewindVia ?? agent.rewindVia ?? null,
        workflowsVia: existing.workflowsVia ?? agent.workflowsVia ?? null,
        pauseVia: existing.pauseVia ?? agent.pauseVia ?? null,
        modeTakes: existing.modeTakes ?? agent.modeTakes ?? null,
        callsVia: existing.callsVia ?? agent.callsVia ?? null,
        workspaceLayout: existing.workspaceLayout ?? agent.workspaceLayout ?? null,
        requiredMcp: existing.requiredMcp ?? agent.requiredMcp ?? null,
        builtinTools: existing.builtinTools ?? agent.builtinTools ?? null,
        catalogProbe: existing.catalogProbe ?? agent.catalogProbe ?? null,
        discovery: existing.discovery ?? agent.discovery ?? null,
        install: existing.install ?? agent.install ?? null,
        icon: existing.icon ?? agent.icon ?? null,
        ...added,
      })
      .where(eq(agentsTable.id, agent.id));
    /* The probe's cached answer was recorded by the old spawn, and a release
       that rewrites the env is exactly what changes it — a real catalog is what
       makes Codex advertise an effort selector for a gateway model at all. So
       the drop follows the env and nothing else: what an agent advertises is a
       function of the environment it was spawned in, and a release that only
       adds a field *beside* the env has changed nothing the agent would answer
       differently. (Seed 10 adds the quota probe, but both its rows share a
       backfill that also recomputes the env, so they still re-probe once.) */
    if (added?.env) await evictOptions({ agentId: agent.id });
  }
}

export async function listAgents(): Promise<AgentDef[]> {
  const rows = await db.select().from(agentsTable);
  /* `seededEnv` rides along, computed: Settings' env editor needs the baseline to
     tell the profile's wiring from a person's own keys, and only this module
     knows what a release ships. Never written back — `AgentInputSchema` has no
     field for it, and `updateAgent` would ignore one. */
  return rows.map((row) => ({ ...row, seededEnv: DEFAULT_AGENTS.find((a) => a.id === row.id)?.env }));
}

/**
 * The editable half of an agent row.
 *
 * The four fields the seed rules already treat as the user's — a backfill adds
 * keys a release introduces and never replaces `name`, `command`, `args` or
 * `env` — so an edit made here survives every future release for the same
 * reason a hand-edited `agents.json` always did. The declarative fields beside
 * them (`spawnCategories`, `liveConfig`, `personaVia`, `quotaProbe`,
 * `workspaceLayout`, `builtinTools`, `workflowsVia`, …) are statements about
 * what the protocol on the other end can do, not preferences: telling the
 * harness an agent takes a live model change does not make it take one, so they
 * stay the seed's and are not offered.
 *
 * `install` and `icon` are the two exceptions, and they are exceptions because
 * they are descriptive rather than protocol: a shell line that puts a binary
 * somewhere and a picture beside a name. An added agent has no seed to inherit
 * either from, which is the whole reason they moved out of the two id-keyed
 * tables they used to live in.
 */
/* A variable name a process can actually receive. The spawn path would happily
   carry `MY FLAG` through to `child_process`, which drops it — so a name that is
   not this shape is a variable that silently does not exist, and the one place
   that can say so is the save. `{placeholders}` live in *values*, never names,
   which is why this is a plain env-name rule and not a template one. */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const AgentInputSchema = z.object({
  name: z.string().min(1),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z
    .record(
      z.string().regex(ENV_NAME, "an environment name is letters, digits and underscores, and cannot start with a digit"),
      z.string(),
    )
    .default({}),
  install: z.string().nullish(),
  icon: z.string().nullish(),
  /** The behaviour switches a person has turned, by env key. Only *values*
      travel: the declarations are the seed's, and a request that could rewrite
      them would be a request that redefines what the runtime is. A key the row
      does not declare is dropped, so a renamed switch cannot leave a value
      behind that nothing reads. */
  behaviorValues: z.record(z.string(), z.boolean()).optional(),
});
export type AgentInput = z.infer<typeof AgentInputSchema>;

/* The probe cache is keyed `profileId:agentId:cwd` and its answer is a function
   of the env this agent is spawned with — the same reason `seedAgents` evicts
   after a backfill and `updateProfile` evicts on save. Without this an edited
   command keeps answering the draft menu from the old binary until someone
   finds `?refresh=1`. */
async function agentChanged(id: string): Promise<void> {
  await evictOptions({ agentId: id });
  serverEvents.invalidate({ key: "catalog" });
}

/** Write the user's half of an agent row. A live thread keeps the process it
    already has — the edit reaches it at its next spawn, like every other change
    to how an agent is launched. */
export async function updateAgent(id: string, input: AgentInput): Promise<AgentDef | undefined> {
  const existing = (await db.select().from(agentsTable).where(eq(agentsTable.id, id)).limit(1))[0];
  if (!existing) return undefined;
  /* The switches are one field with two halves: the declarations are the row's
     and stay, the values are what a person set. `behaviorValues` absent means
     "this form did not touch them" (an older client, or the raw env editor), not
     "turn them all off" — so absence keeps the row's own values rather than
     clearing them. A key the row does not declare is dropped here, which is what
     stops a renamed switch leaving a value behind that nothing reads. */
  const { behaviorValues, ...rest } = input;
  const declared = new Set((existing.behavior?.switches ?? []).map((s) => s.key));
  const behavior: AgentBehavior | null = existing.behavior
    ? {
        switches: existing.behavior.switches,
        ...(behaviorValues === undefined
          ? existing.behavior.values
            ? { values: existing.behavior.values }
            : {}
          : { values: Object.fromEntries(Object.entries(behaviorValues).filter(([key]) => declared.has(key))) }),
      }
    : null;
  /* `?? null` and not the spread's own `undefined`: Drizzle drops an undefined
     from a `.set()`, and a cleared install line or icon has to actually
     clear — an omitted key would silently keep the seed's. */
  await db
    .update(agentsTable)
    .set({
      ...rest,
      install: input.install ?? null,
      icon: input.icon ?? null,
      ...(behavior ? { behavior } : {}),
    })
    .where(eq(agentsTable.id, id));
  await agentChanged(id);
  return await getAgent(id);
}

/** Put a built-in back the way it ships, for the edit that turned out to be
    wrong. Only a built-in has a default to return to; an agent this release
    does not define answers undefined, which the route reads as a 404.

    Every nullable column is named explicitly, `?? null` and all. Drizzle drops
    an `undefined` from a `.set()`, so spreading a seed that simply omits
    `quotaProbe` or `liveConfig` would *keep* whatever the row holds — and a
    reset that leaves a field behind is the one thing this function must not
    do. `seededVersion` is deliberately not among them: it is how far the seed
    has carried this install, not part of the agent's definition, and rewinding
    it would make the next boot replay backfills the row has already had. */
export async function resetAgent(id: string): Promise<AgentDef | undefined> {
  const seed = DEFAULT_AGENTS.find((a) => a.id === id);
  if (!seed) return undefined;
  const existing = (await db.select().from(agentsTable).where(eq(agentsTable.id, id)).limit(1))[0];
  if (!existing) return undefined;
  await db.update(agentsTable)
    .set({
      name: seed.name,
      command: seed.command,
      args: seed.args,
      env: seed.env,
      spawnCategories: seed.spawnCategories ?? null,
      liveConfig: seed.liveConfig ?? null,
      quotaProbe: seed.quotaProbe ?? null,
      personaVia: seed.personaVia ?? null,
      sharedProcess: seed.sharedProcess ?? null,
      subagentModelsVia: seed.subagentModelsVia ?? null,
      rewindVia: seed.rewindVia ?? null,
      workflowsVia: seed.workflowsVia ?? null,
      pauseVia: seed.pauseVia ?? null,
      modeTakes: seed.modeTakes ?? null,
      callsVia: seed.callsVia ?? null,
      workspaceLayout: seed.workspaceLayout ?? null,
      requiredMcp: seed.requiredMcp ?? null,
      builtinTools: seed.builtinTools ?? null,
      /* Seed 38: a reset restores the switch *declarations* and clears the
         values, which is the whole of "put it back the way it ships" for a
         field whose other half is the person's — the same bargain as `icon`. */
      behavior: seed.behavior ? { switches: seed.behavior.switches } : null,
      catalogProbe: seed.catalogProbe ?? null,
      discovery: seed.discovery ?? null,
      install: seed.install ?? null,
      icon: seed.icon ?? null,
    })
    .where(eq(agentsTable.id, id));
  await agentChanged(id);
  return await getAgent(id);
}

/**
 * Add a runtime this release does not ship — today, one picked from the ACP
 * Agent Registry (`acp-registry.ts`). Only the user's half is written: every
 * declarative column stays null, which is the honest reading of an agent the
 * harness knows nothing about (a persona is offered through ACP's own
 * `systemPrompt`, the one door any runtime may advertise). `seededVersion` 0
 * keeps the row out of `seedAgents`' "how far has this install been seeded"
 * reading. An id that already exists is refused rather than overwritten.
 */
export async function createAgent(id: string, input: AgentInput): Promise<AgentDef | undefined> {
  if (await getAgent(id)) return undefined;
  const { behaviorValues: _ignored, ...rest } = input;
  await db.insert(agentsTable).values({
    id,
    ...rest,
    install: input.install ?? null,
    icon: input.icon ?? null,
    personaVia: "acp-system-prompt",
    seededVersion: 0,
  });
  await agentChanged(id);
  return await getAgent(id);
}

/** Remove a row somebody added. A built-in is refused: `seedAgents` respects a
    deleted built-in by design, and there is no page that brings one back. */
export async function deleteAgent(id: string): Promise<boolean> {
  if (isBuiltInAgent(id)) return false;
  const removed = await db.delete(agentsTable).where(eq(agentsTable.id, id)).returning({ id: agentsTable.id });
  if (removed.length === 0) return false;
  await agentChanged(id);
  return true;
}

/** Whether this id is one this release ships a default for — what tells the UI
    a Reset is on offer. */
export function isBuiltInAgent(id: string): boolean {
  return DEFAULT_AGENTS.some((a) => a.id === id);
}

export async function getAgent(id: string): Promise<AgentDef | undefined> {
  return (await db.select().from(agentsTable).where(eq(agentsTable.id, id)).limit(1))[0];
}

/**
 * Whether at least one runtime this profile names is known to the harness.
 *
 * The strict question — "which agent did you mean" — is `resolveProfileAgent`,
 * which refuses to guess between several, because spawning "some" agent on a
 * profile that serves four is not what anyone asked for. The harness's own
 * model calls (`enhance.ts`) ask a different one: they go to the profile's
 * **shared** base URL, and a per-agent override is exactly what is *not* used,
 * so a profile serving four runtimes is as usable to them as one serving a
 * single runtime, and naming none is not an answer it needs. This is that
 * check, and it keeps the one gate worth keeping: a profile with nothing known
 * behind it is not silently offered a draft.
 *
 * There is deliberately no "which one" argument: a caller that named an agent
 * would be narrowing by a fact its own call does not read, and a draft's agent
 * need not be one the picked rewrite profile names.
 */
export async function profileHasAgent(profile: Profile): Promise<boolean> {
  const known = new Set((await listAgents()).map((agent) => agent.id));
  return profileAgentIds(profile).some((id) => known.has(id));
}

/**
 * `{key}` → the var's value; `{key?literal}` → the literal only when the var is
 * non-empty. Conditionals let JSON env templates emit whole blocks (e.g. a
 * Codex model_providers entry) that the pruner removes as a unit when the
 * driving var is unset.
 */
function fill(template: string, vars: Record<string, string>): string {
  return template.replace(/\{(\w+)(\?[^}]*)?\}/g, (_, key: string, literal?: string) => {
    const value = vars[key] ?? "";
    if (literal !== undefined) return value ? literal.slice(1) : "";
    return value;
  });
}

/** Drop empty strings, nulls, and the containers they hollow out; undefined = nothing left. */
function pruneJson(value: unknown): unknown {
  if (value === null) return undefined;
  if (typeof value === "string") return value === "" ? undefined : value;
  if (Array.isArray(value)) {
    const pruned = value.map(pruneJson).filter((v) => v !== undefined);
    return pruned.length ? pruned : undefined;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      const pruned = pruneJson(entry);
      if (pruned !== undefined) out[key] = pruned;
    }
    return Object.keys(out).length ? out : undefined;
  }
  return value;
}

/**
 * Resolve one env template. JSON-object templates (e.g. Codex's CODEX_CONFIG)
 * are pruned after placeholder fill so an unset {model}/{effort} disappears
 * instead of becoming `"model": ""`; a fully-hollow object omits the var.
 */
export function resolveEnvValue(template: string, vars: Record<string, string>): string | undefined {
  const value = fill(template, vars);
  if (!value) return undefined;
  if (template.trimStart().startsWith("{") && !/^\{\w+\}$/.test(template.trim())) {
    try {
      const pruned = pruneJson(JSON.parse(value));
      return pruned === undefined ? undefined : JSON.stringify(pruned);
    } catch {
      return value; // not JSON after all — pass through
    }
  }
  return value;
}

/* ── The model id an agent is told, vs the one the harness records ──
 *
 * They differ in exactly one way, and only for Claude Code: the 1M window is
 * opted into by a `[1m]` suffix on the id rather than by a number (see
 * `LONG_CONTEXT_SUFFIX`). The env template appends it through `{longContext?…}`
 * at spawn, so the same rule has to be available to everything that names a
 * model to a *running* agent — the live model change and the allowlist the
 * picker is built from. The session row keeps the catalog's own id either way:
 * it is what the profile lists and what every menu matches against.
 */

/** Does this profile's entry for `modelId` ask for the 1M suffix? Empty for an
    id that already carries it — `sonnet[1m][1m]` names nothing. */
function wantsLongContext(profile: Profile, modelId: string): boolean {
  const meta = profile.models?.find((m) => m.id === modelId);
  return (meta?.contextWindow ?? 0) >= 1_000_000 && !modelId.endsWith(LONG_CONTEXT_MARKER);
}

/** Whether this agent's env spells a model with the 1M conditional at all —
    the same "ask the template, don't match on the agent's id" rule
    `resolveSpawn` uses for the Codex catalog. */
function usesLongContext(agent: AgentDef): boolean {
  return Object.values(agent.env).some((t) => t.includes(LONG_CONTEXT_SUFFIX));
}

/** The id to hand this agent for one of the profile's models. */
export function agentModelId(agent: AgentDef, profile: Profile, modelId: string): string {
  if (!modelId || !usesLongContext(agent)) return modelId;
  return wantsLongContext(profile, modelId) ? modelId + LONG_CONTEXT_MARKER : modelId;
}

/** The catalog id behind an id an agent reported back. Only ever strips a
    suffix this profile would itself have added: a catalog whose ids genuinely
    end in `[1m]` keeps them, because the stripped form names nothing there. */
export function bareModelId(profile: Profile, modelId: string): string {
  if (!modelId.endsWith(LONG_CONTEXT_MARKER)) return modelId;
  if (profile.models?.some((m) => m.id === modelId)) return modelId;
  const stripped = modelId.slice(0, -LONG_CONTEXT_MARKER.length);
  return profile.models?.some((m) => m.id === stripped) ? stripped : modelId;
}

/**
 * Every model id this agent might be asked to run, across every profile that
 * can spawn it — what `materializeModelAllowlist` writes where Claude Code
 * looks for its `availableModels`.
 *
 * The union, deliberately, and not the one profile the thread is on: the
 * allowlist is read once at `session/new` and a thread outlives its profile
 * choice, so a list scoped to the spawning profile would make the *next*
 * profile's models unreachable without the restart this whole path exists to
 * avoid. Nothing is leaked by the width of it — an id is not a credential, and
 * only the harness's own menus ever pick one.
 *
 * `spawning` is the exception the union cannot express: `availableModels` is a
 * *replacement*, not an addition — Claude Code's picker offers exactly what is
 * in it — so a profile that overrides nothing must impose nothing, or the
 * Default profile (which is the agent on its own subscription, and which
 * deliberately has no `models[]`) opens a menu of some gateway's ids and none
 * of the agent's own. Empty here means the key is dropped and the agent keeps
 * its built-in list. Nothing is lost by narrowing it: a move on or off a
 * profile with no catalog is exactly the case `applyConfig` will not do live,
 * so the next profile's ids are written by the respawn that carries the thread
 * there.
 */
export function modelAllowlistFor(agent: AgentDef, spawning: Profile, profiles: Profile[]): string[] {
  if (!spawning.models?.length) return [];
  const ids = new Set<string>();
  for (const profile of profiles) {
    if (!profileSupports(profile, agent.id)) continue;
    for (const model of profile.models ?? []) ids.add(agentModelId(agent, profile, model.id));
  }
  return [...ids];
}

/**
 * `{"model-id":[contextWindow,maxOutputTokens]}` for every model the profile
 * has catalog figures for — the runtime's answer to "how big is the window I
 * am on *now*", which a single spawn-time number cannot give a thread whose
 * model changes without a respawn. A model with no context window is left out
 * entirely: half a pair is not an answer, and the runtime's own fallback says
 * so honestly.
 */
function modelWindowMap(profile: Profile): string {
  /* `[window, maxOutput, modalities?]` — the third element is read by the
     agent to decide whether an MCP tool's image can be shown to the model; a
     model with modalities and no window is `0` for the window, which the
     agent's window reader skips. */
  const entries = (profile.models ?? [])
    .filter((m) => m.contextWindow || m.modalities?.length)
    .map((m) => [
      m.id,
      m.modalities?.length
        ? [m.contextWindow ?? 0, m.maxOutputTokens ?? 0, m.modalities]
        : [m.contextWindow, m.maxOutputTokens ?? 0],
    ] as const);
  return entries.length > 0 ? JSON.stringify(Object.fromEntries(entries)) : "";
}

/* ── Model roles (docs/model-roles.md) ──
 *
 * A thread names a role → model map (`sessions.helper_models`); a subagent may
 * then be spawned on a role rather than on the session model. The role
 * *vocabulary* (label/description) lives in `model_roles` and is read once by
 * the caller — `resolveSpawn` runs on synchronous paths (`checkInstalled`) and
 * cannot await a query, so the vocabulary travels in as a value, exactly like
 * the catalog figures do. A helper's `model` is a profile model id, resolved
 * through `agentModelId` so the catalog's `[1m]` suffix and any per-agent
 * mapping are applied to it too.
 */

/** One role as shipped to a runtime: the id an assignment points at, its label
    and line of prose, and the model id it resolves to (`""` = the session
    model, the fallback an unassigned role carries). */
export interface SubagentRoleDef {
  id: string;
  label: string;
  description: string;
  model: string;
}

/** The thread's role → model assignment resolved to models, vocabulary labels
    and all. One entry per `helperModels` row, in its order; empty for a thread
    that names no helper — the env key then prunes away. `model` comes from the
    helper's profile model id through `agentModelId`, and is the session model
    when the helper names nothing the catalog carries (`docs/model-roles.md`).
    `label`/`description` fall back to the id / nothing for a deleted role. */
export function modelRoleDefs(
  agent: AgentDef,
  profile: Profile,
  vocabulary: ModelRole[],
  helpers: { role: string; model: string }[],
  sessionModel = "",
): SubagentRoleDef[] {
  return helpers.map((helper) => {
    const meta = vocabulary.find((role) => role.id === helper.role);
    return {
      id: helper.role,
      label: meta?.label ?? helper.role,
      description: meta?.description ?? "",
      model: helperModelId(agent, profile, helper.model) || sessionModel,
    };
  });
}

/** One helper's model as the runtime should be told it, or "" when it names
    nothing. A profile with a catalog resolves through it (an id it lacks is
    nothing); a profile with none — the virtual Default — lets the agent own its
    models, so the id was picked off the agent's own list and goes through as
    written. */
function helperModelId(agent: AgentDef, profile: Profile, modelId: string): string {
  if (!modelId) return "";
  const catalog = profile.models ?? [];
  if (catalog.length === 0) return modelId;
  return catalog.some((m) => m.id === modelId) ? agentModelId(agent, profile, modelId) : "";
}

/** `modelRoleDefs` as the JSON string `DAEDALUS_AGENT_MODEL_ROLES` carries, or
    "" when the thread names no helper — which prunes the key away, like every
    other empty var. */
function modelRoleMap(
  agent: AgentDef,
  profile: Profile,
  vocabulary: ModelRole[],
  helpers: { role: string; model: string }[],
  sessionModel: string,
): string {
  const defs = modelRoleDefs(agent, profile, vocabulary, helpers, sessionModel);
  return defs.length > 0 ? JSON.stringify(defs) : "";
}

/** Resolve an agent definition against a profile (agent config) + project (workspace). */
export function resolveSpawn(
  agent: AgentDef,
  profile: Profile,
  project: Project,
  model?: string,
  effort?: string,
  /** The thread being spawned for, when there is one — see `gatewayUrlFor`. */
  sessionId?: string,
  /** The thread's persona, for an agent that takes one through its env. Absent
      for a thread with no persona, for the probe (which opens no session), and
      for an agent whose persona travels in the ACP handshake instead — a
      `_meta` door, or `"acp-system-prompt"` once its runtime has been measured
      to advertise it (`resolveAgentSpawn` decides). See `AgentDef.personaVia`. */
  persona?: PersonaSpawn,
  /** The model-role vocabulary (`model_roles`) for the role → model map. Read by
      the caller, not here: this runs on synchronous spawn paths and cannot
      await a query. Absent (a probe, a `checkInstalled`, a test) resolves every
      profile the same way — no roles, the map pruned — which is all any caller
      but the real spawn needs. */
  modelRoles: ModelRole[] = [],
  /** The thread's role → model assignment (`sessions.helper_models`), read off
      the session at the call site for the same reason the vocabulary is. Absent
      for a probe or a thread that names no helper — the map and the default
      subagent model both prune away. */
  helpers: { role: string; model: string }[] = [],
  /** How this spawn should hand work to another worker
      (`DAEDALUS_AGENT_SUBAGENTS`): `"harness"` for a top-level thread, whose
      `agents` server does it; `"off"` for a child, where one level is the rule.
      Absent (undefined) = standalone or a probe: the runtime's own in-process
      loop, which is all an agent spawned by something that is not this harness
      has. Read by `agent/src/tools/index.ts`. */
  subagents?: "harness" | "off",
) {
  const resolvedModel = model || profile.defaultModel || "";
  // Catalog metadata for the selected model. Fills unquoted JSON slots, so the
  // no-value form is the literal `null` (pruned away), not an empty string.
  const modelMeta = profile.models?.find((m) => m.id === resolvedModel);
  const vars: Record<string, string> = {
    apiKey: profile.apiKey ?? "",
    /* The profile's shared endpoint unless it names one for this agent: a
       gateway that serves several runtimes often serves them at different
       paths (an Anthropic-messages path for Claude Code, an OpenAI-responses
       path for Codex) — the one thing on a profile that is per-agent. */
    baseUrl: profileBaseUrl(profile, agent.id),
    /* The same endpoint behind this server's gateway shim (see
       `withGatewayUrl`); the raw URL when no shim is configured. */
    gatewayUrl:
      gatewayUrlFor(profile.id, agent.id, profileBaseUrl(profile, agent.id), sessionId) ||
      profileBaseUrl(profile, agent.id),
    protocol: profileProtocol(profile, agent.id),
    model: resolvedModel,
    /* Always the session model: a profile means "run everything on this
       model", and the cheap side-jobs (the auto-mode classifier) and the alias
       switches (plan mode's sonnet upgrade) are no exception — a different id
       here is a model the gateway may not serve, which is the failure
       `withSmallModelKeys`/`withAliasModelKeys` document. A profile with no
       models at all resolves both to "" and the keys prune away — the agent
       keeps its own choice, as it does for the model itself. */
    smallModel: resolvedModel,
    effort: effort ?? "",
    /* Drives `{longContext?[1m]}` on every key that names a model for Claude
       Code. Non-empty = emit the suffix (see `fill`), so this is the *catalog's*
       answer to "is this a 1M model": nothing else turns the beta on. Empty
       whenever the profile has no entry for the selected model — the model
       itself prunes away there too — and empty for an id that already carries
       the suffix, since a `sonnet[1m][1m]` names nothing. */
    longContext: wantsLongContext(profile, resolvedModel) ? "1" : "",
    contextWindow: modelMeta?.contextWindow ? String(modelMeta.contextWindow) : "null",
    maxOutputTokens: modelMeta?.maxOutputTokens ? String(modelMeta.maxOutputTokens) : "null",
    /* The same two figures for *every* model the profile offers, as
       `{"id":[context,maxOutput]}`. The pair above describes the model the
       thread spawns on, and for a runtime that takes a model change live
       (`liveConfig`) that is not the model it is running an hour later — the
       gauge and the compaction threshold were still measuring against the
       window of whatever the thread happened to start on. Shipped whole at
       spawn because nothing can be pushed to the child after one. Empty object
       for a profile with no catalog, which prunes away like every other
       empty value.

       ponytail: the spawning profile's models only, not the union
       `modelAllowlistFor` writes — an id from another profile falls back to the
       spawn model's figures, which is exactly what every id did before this
       existed, so it is never worse. Widen it if a profile change ever lands
       live (today it carries credentials, so it respawns). */
    modelWindows: modelWindowMap(profile),
    /* The thread's role → model map (docs/model-roles.md). Every helper the
       thread names appears, in `helper_models` order, resolved through
       `agentModelId` so the catalog suffix travels; `label`/`description` come
       from the vocabulary the caller read. Empty (pruned) for a thread that
       names no helper. */
    modelRoles: modelRoleMap(agent, profile, modelRoles, helpers, resolvedModel),
    cwd: project.cwd,
    daedalusAgentEntry: DAEDALUS_AGENT_ENTRY,
    subagents: subagents ?? "",
    /* JSON-escaped, and only ever correct inside a JSON string literal — which
       is the only place a template names it. A persona is multi-line prose with
       quotes and apostrophes in it; substituted raw, it closed the string it
       was sitting in and CODEX_CONFIG stopped being parseable, at which point
       `resolveEnvValue` passes the wreckage through unpruned. `JSON.stringify`
       gives the escaped form; the slice drops the quotes the template already
       has. */
    [PERSONA_PROMPT_VAR]: persona ? JSON.stringify(persona.prompt).slice(1, -1) : "",
    /* Written by the caller, not here: it is one file per *session*, and this
       function is also called by the probe, which has no session. An agent that
       wants the file and a caller that did not write one resolve empty, and the
       key prunes away like every other unset one. */
    [PERSONA_FILE_VAR]: persona?.file ?? "",
  };
  /* Costs a file write and (once per process) a `codex debug models` spawn, so
     it is only paid when an env template actually asks for it. A profile with
     no models resolves it empty, and the key it fills prunes away — which is
     the agent keeping its own catalog, exactly as elsewhere. */
  if (agent.catalogProbe && Object.values(agent.env).some((t) => t.includes(`{${CODEX_CATALOG_VAR}}`))) {
    vars[CODEX_CATALOG_VAR] = writeCodexModelCatalog(profile.id, profile.models ?? [], agent.catalogProbe) ?? "";
  }
  const env: Record<string, string> = {};
  for (const [key, template] of Object.entries(agent.env)) {
    const value = resolveEnvValue(template, vars);
    if (value !== undefined) env[key] = value;
  }
  /* The row's behaviour switches, over the templates above for the same reason
     they exist: these are env keys with a boolean shape, and a person turning
     one off has to win over whatever the seed's template says. Only keys the
     person actually changed are written — an untouched switch is the row's
     `fallback`, which is what the runtime does with the key absent, so nothing
     is written for it and a seed that later changes its default is not
     contradicted by a value nobody chose. */
  for (const [key, on] of Object.entries(agent.behavior?.values ?? {})) {
    const declared = agent.behavior?.switches.find((s) => s.key === key);
    if (!declared) continue;
    env[key] = on ? (declared.on ?? "1") : (declared.off ?? "0");
  }
  return {
    command: agent.command,
    args: agent.args.map((a) => fill(a, vars)),
    env,
    cwd: project.cwd,
  };
}
