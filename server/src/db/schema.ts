import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import type { AuthorizationServerMetadata } from "@modelcontextprotocol/sdk/shared/auth.js";

import type * as acp from "../acp.js";
import type { SavedSession } from "../adopt-state.js";
import type { AutonomyPolicy } from "../autonomy.js";
import type { PeakSchedule } from "../peak.js";
import type { CallDoor, ModelCall, NotificationRef, ToolUse } from "../protocol.js";

/*
 * The harness's own data. Everything that used to be a `data/*.json` file lives
 * here; `data/config.json` is the one deliberate holdout (see config.ts — it is
 * bootstrap, and it has to stay hand-editable).
 *
 * Two things the JSON files could not express and this schema does:
 *
 *   - **Links are real.** A project's MCP servers and skills were arrays of ids
 *     that nothing kept honest, so deleting a library entry left its id behind
 *     in every project that referenced it and the readers filtered the corpses
 *     out at spawn time. They are join tables now, and the cascade does it.
 *   - **The event log is not in memory.** It was an unbounded array per live
 *     session, which is what made a long thread expensive to hold and its
 *     transcript expensive to fetch. It is a table keyed by (session, seq), so
 *     the tail costs nothing to keep and a replay is a range scan.
 */

/** What a model *is*, so it is offered in the right place and called the right
    way. Absent means "chat", which is every entry from before kinds existed.
    A "decision" model answers typed questions (Jev, Kev); a "completion" model
    fills the gap between `prompt` and `suffix` (Codestral, DeepSeek); a
    "transcription" model turns a recording into text (Whisper, gpt-4o-transcribe,
    Cohere Transcribe 2 under vLLM); a "realtime" model hears speech and answers in
    speech over one socket (Gemini Live, gpt-realtime). None of them can drive a turn: the spawn path never reads this, the pickers filter on it,
    and `probe.ts`/models.dev enrichment stay chat-only.
    See docs/plans/model-kinds.md. */
export const MODEL_KINDS = ["chat", "decision", "completion", "transcription", "realtime"] as const;
export type ModelKind = (typeof MODEL_KINDS)[number];

/** The peak-schedule row shape, named here so a model's `peak` and the parser
    that reads it cannot describe different objects. */
export type ModelPeak = PeakSchedule;

/** One on/off switch a runtime owns, and the env key it becomes at spawn
    (`AgentDef.behavior`).
 *
 * Some of what a runtime does is a *behaviour* rather than a preference: whether
 * it reads the workspace's own AGENTS.md, whether it holds a failed turn
 * instead of ending it, whether it sends a prompt-cache key so a router keeps a
 * thread on one backend. Those are all env keys — `DAEDALUS_AGENT_*` for ours —
 * and until this they were editable only as a raw `NAME=value` textarea, which
 * is a text editor standing in for a settings page.
 *
 * The row is the *switch*, not the abilibility: `name`, `label`, `description`
 * and both value spellings are the runtime's own words, co-located with the
 * seed that ships it, so a second runtime adds its switches in its own seed and
 * the form draws them from the row. Nothing in the client names a key. */
export interface AgentBehaviorSwitch {
  /** The env key at spawn, e.g. `DAEDALUS_AGENT_PROJECT_INSTRUCTIONS`. */
  key: string;
  label: string;
  description: string;
  /** What `on` and `off` become in the env. Defaults `"1"`/`"0"` — the runtimes
      that read a `0`/`false`/`off` family take a bare `0` for off. */
  on?: string;
  off?: string;
  /** What the runtime does with the key absent. `true` = on, and is what lets a
      cleared switch mean "the default" rather than "off". */
  fallback: boolean;
}
/** The switches on a row, plus the values a person has changed. Values whose key
    is absent from the map are the runtime's default (`fallback`). */
export interface AgentBehavior {
  switches: AgentBehaviorSwitch[];
  values?: Record<string, boolean>;
}

/** How a non-chat kind is called — the wire is a column, exactly as
    `AgentDef.quotaProbe.kind` is, so a protocol is never guessed from an id.
    Declared and saved; nothing calls one yet (no adapter ships with this
    column), which is why a wire is optional even on a non-chat kind: an entry
    that names one is ready for the adapter that reads it, and an entry that
    names none is still only a catalogue row. `systemone` is TypeSafe's own
    contract, at `{origin}/v1/systemone`, and Kev serves it unchanged;
    `systemone-gateway` is the same body on a gateway's `/v1/decisions`
    (Portkey, LiteLLM); `gemini` is Google's Decisions API at
    `/v1beta/decisions` (`x-goog-api-key`, the context named `input`);
    `openai-completions` is the legacy completions shape
    with `suffix`, which DeepSeek's `/beta` base and Mistral's
    `/v1/fim/completions` both speak; `openai-transcriptions` is OpenAI's
    multipart `{base}/audio/transcriptions`, which Groq, Cohere's API and
    vLLM's audio server answer too, and `gemini-interactions` is Google's
    native `/v1beta/interactions` with the recording inline
    (both `transcription.ts`); `gemini-live` and `openai-realtime` are the two
    providers' speech-to-speech sockets (`realtime.ts`). */
export const MODEL_WIRES = [
  "systemone",
  "systemone-gateway",
  "gemini",
  "openai-completions",
  "openai-transcriptions",
  "gemini-interactions",
  "gemini-live",
  "openai-realtime",
] as const;
export type ModelWire = (typeof MODEL_WIRES)[number];

/** One model in a profile's catalog. Nested, and only ever read as a whole.
    The optional metadata past `reasoningEfforts` is filled from models.dev (or
    an agent's own advertising) and is display/enrichment only — nothing at
    spawn time reads it except `description`, which feeds the Codex catalog. */
export interface ModelDef {
  id: string;
  label: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  reasoningEfforts: string[];
  /** One-line capability blurb, when known. */
  description?: string;
  /** USD per million tokens, at full price — the number a provider prints on
      its rate card outside any discount. */
  pricing?: { input: number; output: number };
  /** When that price is not what a request costs, and by how much.
      Free-form because providers do not agree on the shape: DeepSeek raises
      inside two weekday UTC windows, Alibaba discounts a Beijing night. Read by
      `peak.ts`, which is the one place the grammar lives — so the composer's
      badge and anything the server says about the same schedule cannot drift. */
  peak?: ModelPeak;
  /** Input modalities, e.g. ["text", "image"]. */
  modalities?: string[];
  /** Provenance when enriched: "providerId/modelId" in models.dev, so the
      entry can be re-looked-up later without guessing by id. */
  devRef?: string;
  /** Optional URL for a model-specific icon. When set, the composer trigger
      shows this icon instead of the profile's logo. User-provided (models.dev
      does not carry per-model artwork). */
  iconUrl?: string;
  /** User-defined group label for organising models in the picker.
      Models with the same group are shown under a shared heading; models
      without a group appear at the end with no heading. */
  group?: string;
  /** What the model is. Absent = "chat"; nothing at spawn time reads it. */
  kind?: ModelKind;
  /** How a non-chat kind is called. Absent on a chat model, and absent on a
      decision/completion model whose wire has not been chosen — which the
      adapter refuses to call rather than guessing a protocol. */
  wire?: ModelWire;
  /** Whether a new thread's first message may be routed to this model
      (`classify/model.ts`). Opt-in, chat models only: every candidate is a
      label in a `choice` answer that sums to one, so each one added makes the
      rest less sure. Absent = never a routing label. */
  routable?: boolean;
  /** What a message this model should answer looks like, in one sentence —
      the label's criterion, read by the decision model as `label - criteria`.
      Written about the *message*, never the model's capabilities: a
      capability blurb is what every candidate claims, and the classifier ties.
      Empty falls back to `description`. */
  routeCriteria?: string;
}

/** `{name, value}` pairs — the shape the MCP library already stores. */
export interface NameValue {
  name: string;
  value: string;
}

/**
 * How to ask a runtime what is left of the subscription it is spending.
 *
 * `kind` picks one of the adapters in quota.ts — the wire protocol is code,
 * because a CLI that prints prose and a JSON-RPC server are not the same
 * conversation — while `command`/`args` are data the user can edit, exactly like
 * the agent's own `command`/`args`. An agent with no subscription notion (an
 * OpenAI-key runtime, OpenCode) simply has no probe, which the UI reports as
 * "no quota to show" rather than as an empty dial.
 */
export interface QuotaProbe {
  kind: "claude-cli" | "codex-app-server";
  command: string;
  args: string[];
  /** Where the login the probe spends keeps its token's expiry, so a probe can
      run beside a live agent while that token is nowhere near a refresh (see
      `probeHeldBack` in quota.ts). Absent = no way to tell, and the probe yields
      to every live process as it always has. */
  login?: QuotaLogin | null;
}

/** A login's credentials file: `${env[dirEnv] || ~/dir}/file`, with the expiry
    (epoch ms) at the dotted path `expiresAt` inside it. Data, because the file
    is a fact about the runtime behind `command`, not about the harness. */
export interface QuotaLogin {
  dirEnv: string;
  dir: string;
  file: string;
  expiresAt: string;
}

/**
 * How to ask a runtime for the built-in model catalog a generated one is
 * modelled on (`model-catalog.ts`).
 *
 * Same split as `QuotaProbe`, and for the same reason: `kind` picks the
 * dialect, which is code, while `command`/`args` are data — and they are
 * deliberately not the agent's own `command`, because the ACP adapter
 * (`codex-acp`) is a session and the thing that knows the catalog is the plain
 * CLI beside it.
 */
export interface CatalogProbe {
  kind: "codex-cli";
  command: string;
  args: string[];
}

/**
 * Where a runtime reads harness-projected workspace files from, inside the
 * project's cwd (`materialize.ts`).
 *
 * The harness used to write `<cwd>/.claude/{skills,commands}` for every thread
 * whatever its runtime, which meant a skill linked to a Codex thread did
 * nothing at all and a Codex-only project still grew a `.claude/` directory.
 * The layout is the runtime's fact, so it is declared with the runtime; null
 * on the agent means nothing is projected, which is an answer the UI can show
 * rather than a silence.
 */
export interface WorkspaceLayout {
  /** The directory under the project's cwd, e.g. `".claude"`. */
  dir: string;
  /** Subdirectory of `dir` holding one folder per skill, symlinked into place.
      Null/absent = this runtime has no project-level skills directory. */
  skills?: string | null;
  /** Subdirectory of `dir` holding one markdown file per command. Null/absent
      = this runtime does not read commands out of the workspace. */
  commands?: string | null;
  /** The frontmatter key a command's argument hint is written under, for a
      runtime that reads one. Absent = the hint is not written at all. */
  argumentHintKey?: string | null;
  /** Where a model allowlist is merged — a JSON file relative to `dir` and the
      key inside it. Null/absent = this runtime builds its picker some other
      way, and nothing is written. */
  modelAllowlist?: { file: string; key: string } | null;
}

/**
 * The runtime's own tools that a harness MCP server stands in for, and how the
 * runtime is told to switch them off.
 *
 * Disallowing a built-in has to travel with an allow rule for the MCP
 * namespace (see CLAUDE.md) — and both halves are runtime-shaped, so they are
 * declared here instead of being spelled out for one agent inside the bridge.
 * An agent with no entry keeps its own tools, which is what every runtime but
 * Claude Code did whether it wanted to or not.
 */
export interface BuiltinToolOverrides {
  /** How the runtime is told.
      - `"acp-meta"`: claude-agent-acp reads `disallowedTools` and
        `allowedTools` out of `_meta.claudeCode.options`.
      - `"acp-permission"`: the runtime takes neither over ACP. The bridge says
        yes to its permission requests for the same harness servers
        (`asksForOwnServer`), and the instructions name `tools` as replaced
        (`replacedToolsInstructions`): they stay on, and the model is asked not
        to call them. */
  via: "acp-meta" | "acp-permission";
  /** `"acp-permission"` only: the name the runtime gives every MCP call, and the
      `rawInput` key that holds the server's name. */
  mcpCall?: { name: string; server: string };
  /** Harness capability → the runtime's own tool names for it. */
  tools: {
    /** Replaced by the built-in web-search MCP server. */
    webSearch?: string[];
    /** Replaced by the `agents` server's workflow shapes. */
    workflow?: string[];
    /** Replaced by the `agents` server's own-pair subagent (`agent` with a
        `prompt` alone), switched off with `workflow` so a hand-off is one tool. */
    subagent?: string[];
    /** Replaced by the `plan` server: the runtime's own todo list. */
    plan?: string[];
  };
}

/**
 * Where this runtime keeps configuration on this machine that the library can
 * import from (`discover.ts`). Paths are relative to the user's home, and a
 * single `*` segment expands to every immediate subdirectory (Claude Code's
 * plugin marketplaces).
 */
export interface AgentDiscovery {
  /** MCP server config files, each with the dialect it is written in. */
  mcp?: { path: string; format: "claude-json" | "codex-toml" }[];
  /** Directories holding one folder per skill. */
  skills?: string[];
  /** Directories holding one markdown file per command. */
  commands?: string[];
}

export const agents = pgTable("agents", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  command: text("command").notNull(),
  args: jsonb("args").$type<string[]>().notNull(),
  env: jsonb("env").$type<Record<string, string>>().notNull(),
  /** ACP config categories this agent can only take at spawn time, mapped to
      the session field that feeds its env template. Anything not listed here
      is applied live over `session/set_config_option` instead of respawning. */
  spawnCategories: jsonb("spawn_categories")
    .$type<Record<string, "model" | "effort">>(),
  /** How a model/effort/profile change reaches this agent *without* restarting
      it, when it can at all. `"acp"` = its own selector will take the profile's
      ids, because the harness writes them where the agent looks for its model
      allowlist; `"gateway"` = it will not, so the shim rewrites the model on
      the wire instead. Null = neither, and the change costs a respawn. */
  liveConfig: text("live_config").$type<"acp" | "gateway">(),
  /** How to ask this runtime what is left of its subscription quota, or null
      when it has no such notion (see QuotaProbe in registry.ts). Declared with
      the agent for the same reason `spawnCategories` is: the *how to talk* is
      one of quota.ts's adapters, but the command to run is the user's. */
  quotaProbe: jsonb("quota_probe").$type<QuotaProbe>(),
  /** Which door this runtime opens for a thread's spawn instructions (rules + trailers; the name is historical, from personas — `personas.ts`):
      `"acp-meta"` = the ACP `_meta` block on session/new and session/load,
      `"air-meta"` = AIR's `_meta.jetbrains.air.customInstructions`,
      `"env"` = a key in its own config template, filled from `{personaPrompt}`
      or `{personaFile}`, `"acp-system-prompt"` = ACP's own `systemPrompt` on the
      session requests when the runtime advertises it, else the old door the row
      implies (`AgentDef.personaVia`). Null = no known door, and a persona is not applied. */
  personaVia: text("persona_via").$type<"acp-meta" | "air-meta" | "env" | "acp-system-prompt" | "antigravity-meta">(),
  /** Whether threads may share one process of this runtime, and the door each
      thread's env goes through when they do (`AgentDef.sharedProcess`).
      `"acp-meta"` = the ACP `_meta` on session/new|resume|load. Null = one
      process per thread. */
  sharedProcess: text("shared_process").$type<"acp-meta">(),
  /** How this runtime's *own* subagents take a role's model (docs/model-roles.md):
      `"acp-env"` = roles ride `DAEDALUS_AGENT_MODEL_ROLES` at spawn and its
      in-process `task` tool reads them. Null/absent = no helper models, and a
      subagent inherits the session model. Declared with the agent, never
      compared against its id. */
  subagentModelsVia: text("subagent_models_via").$type<"acp-env">(),
  /** Which door this runtime opens for a rewind's conversation half
      (`registry.ts › AgentDef.rewindVia`): `"acp-fork-point"` = `session/fork`
      with the jetbrains.air fork point. Null = rewind is not offered. */
  rewindVia: text("rewind_via").$type<"acp-fork-point">(),
  /** Whether this runtime has a workflow engine of its own. `"native"` = it
      does, and linking the harness's `agents` server switches it off in favour
      of ours (`builtinTools.workflow`, and its subagent tool with it,
      `builtinTools.subagent`); unlinked, the native ones stay. Null =
      it has none. */
  workflowsVia: text("workflows_via").$type<"native">(),
  /** How a pause reaches a runtime with none of its own (`AgentDef.pauseVia`).
      `"acp-meta"` = the harness's step hooks through `_meta.claudeCode.options
      .settings` (`pause-hooks.ts`). Null = the runtime's own advertised pause,
      or none, and the UI offers no control. */
  pauseVia: text("pause_via").$type<"acp-meta">(),
  /** When a mode change takes hold (`AgentDef.modeTakes`). Null = at once. */
  modeTakes: text("mode_takes").$type<"next-turn">(),
  /** The doors this runtime's model calls can come through, in order
      (`AgentDef.callsVia`, `model-calls/index.ts`). The first that attaches at
      spawn is the thread's for its life. Null/empty = the implicit `usage`
      door alone. */
  callsVia: jsonb("calls_via").$type<CallDoor[]>(),
  /** Where this runtime reads harness-projected skills, commands and the model
      allowlist from, inside the project's cwd. Null = nothing is projected. */
  workspaceLayout: jsonb("workspace_layout").$type<WorkspaceLayout>(),
  /** Built-in library rows this runtime's threads always receive, whatever the
      links say (`AgentDef.requiredMcp`). Null = none are forced. */
  requiredMcp: jsonb("required_mcp").$type<string[]>(),
  /** The runtime's own tools a harness MCP server replaces, and how to switch
      them off. Null = its built-ins stay on beside ours. */
  builtinTools: jsonb("builtin_tools").$type<BuiltinToolOverrides>(),
  /** The runtime's own on/off behaviour switches, and which ones a person has
      changed (`AgentBehavior`). Null = this runtime declares none, which is
      every runtime whose behaviour is not ours to turn. */
  behavior: jsonb("behavior").$type<AgentBehavior>(),
  /** How to ask this runtime's plain CLI for the built-in model catalog a
      generated one is modelled on. Null = no catalog is generated for it. */
  catalogProbe: jsonb("catalog_probe").$type<CatalogProbe>(),
  /** Where this runtime's own config lives on this machine, for the library's
      import. Null = there is nothing of its to read. */
  discovery: jsonb("discovery").$type<AgentDiscovery>(),
  /** The shell line that puts this agent's binary on the machine, shown beside
      a row measured as missing (`agent-status.ts`). Null = we do not know one,
      which is the honest answer for an agent someone added. */
  install: text("install"),
  /** The row's mark: a URL (a `data:` URI for the built-ins), or the literal
      `"app"` for the harness's own runtime, whose mark is the app's own and is
      drawn in `currentColor` rather than pinned as flat art. Null = a neutral
      glyph. */
  icon: text("icon"),
  /** Which release of DEFAULT_AGENTS seeded this row. A later release can add
      an agent to an install that already has rows without touching user edits —
      the old seed-if-the-file-is-empty rule could never do that. */
  seededVersion: integer("seeded_version").notNull(),
});

/**
 * A profile's per-agent settings. The key set is the contract — which agents
 * this profile can spawn — and the value carries the little that genuinely
 * differs per agent on one provider: the base URL, because a gateway that
 * serves several runtimes often serves them at different paths or API shapes
 * (an Anthropic-messages path for Claude Code, an OpenAI-responses path for
 * Codex). Everything else on the profile — credentials, catalog, default
 * model — is provider data and is shared.
 */
export interface ProfileAgentLink {
  /** Overrides the profile's shared baseUrl for this agent only. Empty/absent
      means "use the shared one". */
  baseUrl?: string;
  /** The wire protocol this agent speaks to the endpoint, for runtimes that
      choose one (the Daedalus agent). Absent means OpenAI-compatible. */
  protocol?: "openai" | "anthropic";
}

/**
 * Which provider answers "how much of the plan is left" for this profile.
 *
 * The agent-side `QuotaProbe` asks a *runtime's* CLI about the machine's own
 * login, which is the right question for `claude`/`codex login` and the wrong
 * one for everything else: a profile pointed at a provider's coding plan is a
 * subscription the runtime knows nothing about, metered by that provider's own
 * account API. `claude -p /usage` on a z.ai profile reports the Anthropic
 * account it is not spending.
 *
 * So the provider is a property of the *profile*, not the agent, and it is
 * declared the same way a probe is — a `kind` that picks an adapter plus the
 * little that configures it — rather than matched on a base URL. `kind` is the
 * whole contract: an adapter owns its endpoint, its auth shape and its response.
 */
export type ProfileUsageKind =
  /** No plan to report. The agent's own probe answers, if it has one. */
  | "none"
  /** Z.AI / Zhipu GLM Coding Plan (`/api/monitor/usage/quota/limit`). */
  | "zai"
  /** MiniMax Coding Plan (`/v1/token_plan/remains`). */
  | "minimax"
  /** Moonshot Kimi For Coding (`/coding/v1/usages`). */
  | "kimi"
  /** Synthetic's flat-rate plan (`/v2/quotas`). */
  | "synthetic"
  /** DeepSeek's account balance (`/user/balance`) — no windows, credits. */
  | "deepseek"
  /** OpenRouter's key limit and credits (`/api/v1/key`, `/api/v1/credits`). */
  | "openrouter"
  /** Command Code's plan credits (`/alpha/billing/credits`) — the route its own
      `/usage` panel calls, which no CLI flag can reach. */
  | "command-code"
  /** A self-hosted 9Router gateway's own quota tracker (`/api/providers/client`
      + `/api/usage/:connectionId`) — one window per linked account, not one
      plan. Its credential is the dashboard password, not the `sk-` key. */
  | "9router";

/** Every `kind` a profile may name, for the form's picker and for validating a
    saved profile. Adding a provider is this array, the union above, and a branch
    in `readProfileUsage` (usage-api.ts). */
export const USAGE_KINDS = [
  "none",
  "zai",
  "minimax",
  "kimi",
  "synthetic",
  "deepseek",
  "openrouter",
  "command-code",
  "9router",
] as const satisfies readonly ProfileUsageKind[];

export interface ProfileUsage {
  kind: ProfileUsageKind;
  /** Override the adapter's default host, or name the full endpoint outright.
      Empty means the adapter decides (which for z.ai includes picking the CN
      platform when the profile's own base URL is a bigmodel.cn one, and for
      Command Code the staging platform when it is one). */
  baseUrl?: string;
  /** Credential for the usage API when it is not the profile's own key.
      Empty means "use `profiles.api_key`", which is the ordinary case: a
      coding-plan key is what both the inference and the monitor route take. */
  apiKey?: string;
}

export const profiles = pgTable("profiles", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  /** Which agents this profile can spawn, and what differs per agent (see
      ProfileAgentLink). Not foreign keys: a profile naming an agent that has
      since been removed is a broken profile the user should see and fix, not
      a row that vanishes. Replaces the old single `agent_id` column — one
      provider (credentials + catalog) serves several runtimes, and binding it
      to one forced the same key and model list to be entered once per agent. */
  agents: jsonb("agents")
    .$type<Record<string, ProfileAgentLink>>()
    .notNull()
    .default({}),
  baseUrl: text("base_url").notNull(),
  apiKey: text("api_key").notNull(),
  defaultModel: text("default_model").notNull(),
  /** The model an agent's cheap side-jobs run on, when it has a separate one.
      Empty (or null, on rows from before the column existed) means "the session
      model" — see `withSmallModelKeys` in registry.ts for why naming it at all
      matters against a gateway. Not part of `models`: it is not a model the user
      can pick for a thread, and listing it there would offer it as one. */
  smallModel: text("small_model"),
  /** Logo shown next to the profile in pickers (a URL, e.g. a models.dev
      provider mark). Null on rows from before the column existed — treated as
      "no logo", which falls back to the agent's own mark in the client. */
  logoUrl: text("logo_url"),
  models: jsonb("models").$type<ModelDef[]>().notNull(),
  /** How to read this provider's subscription usage (see ProfileUsage). Null on
      rows from before the column existed, and on every profile whose provider
      meters per token — which is most of them, and is why "no usage API" is the
      default rather than something to configure. */
  usage: jsonb("usage").$type<ProfileUsage>(),
  /** Opt out of Codex's "Model metadata for `…` not found. Defaulting to
      fallback metadata" notice when this profile's models run on it (see
      model-catalog.ts). Exactly one thing it means: the profile has already
      given the model its numbers, and the nag is dropped at the bridge before
      it can be journaled. False on rows from before the column existed. */
  suppressModelMetadataWarning: boolean("suppress_model_metadata_warning")
    .notNull()
    .default(false),
  /** How long the gateway shim waits for this provider's response *headers*
      before giving up (gateway-shim.ts). Null = the shim's default. Raised
      for a provider that holds the headers of a streaming call until the
      first token, which on a reasoning model can be minutes. */
  upstreamTimeoutSeconds: integer("upstream_timeout_seconds"),
  /** Extra request headers the gateway shim adds on the way upstream for every
      call a thread on this profile makes (gateway-shim.ts). The one place a
      provider's own wire requirement lives — as data on the row, never a
      branch in the shim: a relay that fingerprints an official client and
      refuses everything else is fixed by naming its header here, and nothing
      in the codebase learns that vendor's name (CLAUDE.md). `{name, value}`
      pairs, the shape the MCP library already stores. Null = send nothing of
      its own. */
  headers: jsonb("headers").$type<NameValue[]>(),
  /** Two selection flags, one column each — both keep the row, its credentials
      and its linked tools, and both leave every thread already on the profile
      running: a flag on a profile is a state, not a deletion, the same bargain
      a paused signal makes. It is the *selection* that is closed, which is
      why nothing here filters the row out of `listProfiles`: settings and every
      lookup by id still see it.
      `hidden` takes the profile out of the pickers only, while the usage plan
      keeps tracking it — hiding is how a plan is watched without being picked.
      `disabled` closes it everywhere — the pickers and the usage plan both —
      which is what "disable" meant before the split, and why the quota route
      filters on it. */
  hidden: boolean("hidden").notNull().default(false),
  disabled: boolean("disabled").notNull().default(false),
  /* The web-search and knowledge opt-ins used to be columns here. They are
     library rows now (`mcp_servers.type = "builtin"`), linked like any other
     server — see BUILTIN_MCP in library.ts. */
});

/**
 * A named scope *above* projects: "Personal", "Work". The one you are in picks
 * which projects (and so which threads, routines and knowledge) the app shows.
 *
 * Deliberately not a `profile`: a profile is a *provider* — credentials, a
 * catalog, a usage plan — and a space is a place to keep work, and the two are
 * orthogonal (one provider serves several spaces; one space may use several
 * providers). Not a `workspace` either: the client already calls the dock and
 * the file/git surface that, and a *project* is described as the workspace a
 * session runs in. The word had to be free, and this one was.
 *
 * Never linked to agents or profiles: what a space holds is projects, and every
 * setting below a project (its tools, its threads' picks) is already scoped by
 * the project. So this table is only a name and an order — nothing else about a
 * space is its own.
 */
export const spaces = pgTable("spaces", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  /** Where the space sits in the switcher and in every list that names one.
      Ties (and rows from before the column) fall back to name. */
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
});

/**
 * Which spaces a project is filed under — many-to-many, so one project can show
 * in "Personal" and "Work" at once. A project belongs to at least one (the
 * routes enforce it; the schema cannot). A join table with `ON DELETE CASCADE`
 * like every other link here, so a deleted space or project leaves no dangling
 * id; the delete-space route refuses while a project would be left with none.
 */
export const projectSpaces = pgTable(
  "project_spaces",
  {
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    spaceId: text("space_id")
      .notNull()
      .references(() => spaces.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.spaceId] }), index("project_spaces_space").on(t.spaceId)],
);

export const projects = pgTable("projects", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  cwd: text("cwd").notNull(),
  /** DEPRECATED — superseded by `project_spaces` (a project may live in several
      spaces). Read only by the boot backfill (`ensureSchema`), which copies it
      into the join table for a project that has no membership yet; nothing
      writes it. Still declared because a table push does not know about is a
      table push drops, and the backfill reads it. Drop it once every install
      has booted on the join table. */
  spaceId: text("space_id"),
  /** Optional free-text notes; null on rows from before the column existed. */
  description: text("description"),
  /** Optional logo URL, shown wherever the project is named — the sidebar
      folder, pickers, the projects list. Null/empty means "no logo", which
      falls back to the project's initial in the client. */
  logoUrl: text("logo_url"),
  /** Legacy: the dev-server address of the removed browser Preview. Nothing
      reads or writes it; it stays declared only because a push drops any
      column the schema does not name. */
  previewUrl: text("preview_url"),
  /** Where the project sits in every list that names projects — the settings
      page, the sidebar's folders, the pickers. A fact about the project like
      `sessions.pinned_at` is a fact about the thread, so it follows the person
      to every device rather than living in a device-local store. Ties (rows
      from before the column, or an import) fall back to name. */
  sortOrder: integer("sort_order").notNull().default(0),
  /** ── How a thread started in this project opens ──
      The same values `POST /api/sessions` takes as spawn inputs, kept on the
      project so changing the project changes what the draft menu shows. A
      project is usually one codebase worked one way — the model, the persona,
      the permission mode and the agent's own selectors belong to it — and
      before these columns they were a device-local habit store
      (`lib/thread-defaults.ts`), which is one scope for the one thing that is
      a fact about the workspace.

      Every column is nullable and every empty string means "nothing picked",
      which is exactly what a draft with nothing remembered carries: a project
      that has never been worked in must open on the profile/agent defaults
      rather than on a value invented here. The reader is always the client's
      (it is the only side that knows the catalogs), so these are written by
      `PATCH /api/projects/:id/defaults` and read back whole. */
  defaultProfileId: text("default_profile_id"),
  /** "" is "the agent's own model" — see `sessions.model`'s resolution at
      spawn, which is what a draft's empty value means too. */
  defaultModel: text("default_model"),
  defaultEffort: text("default_effort"),
  defaultAgentId: text("default_agent_id"),
  /** The permission mode, or "" for the agent's default. Not a third state:
      the same bargain `sessions.mode_id` makes with null. */
  defaultModeId: text("default_mode_id"),
  /** `{configId: value}` — the agent's other selectors, the same shape
      `sessions.config_choices` holds. */
  defaultConfigChoices: jsonb("default_config_choices")
    .$type<Record<string, string | boolean>>()
    .notNull()
    .default({}),
  /** The thread's own library picks, the values `POST /api/sessions` takes as
      `mcpServerIds`/`skillIds`/`commandIds`. */
  defaultMcpServerIds: jsonb("default_mcp_server_ids").$type<string[]>().notNull().default([]),
  defaultSkillIds: jsonb("default_skill_ids").$type<string[]>().notNull().default([]),
  defaultCommandIds: jsonb("default_command_ids").$type<string[]>().notNull().default([]),
  /** Whether answers close with follow-up suggestions, and whether they may
      carry a drawn view. Instruction fields rather than provider state, so
      they travel with the persona; their column default is what a draft's
      `suggestFollowups: defaults.suggestFollowups ?? true` reads as. */
  /** LEGACY: the on/off this was before it was a set. Read only when
      `default_suggest_kinds` is null (`suggestKindsOf`); never written. Kept
      declared because a push drops what the schema does not name. */
  defaultSuggestFollowups: boolean("default_suggest_followups").notNull().default(true),
  /** Which closing blocks a thread started here asks for (`SUGGEST_KINDS` in
      `personas.ts`). Null = never picked: the legacy boolean decides. */
  defaultSuggestKinds: jsonb("default_suggest_kinds").$type<string[]>(),
  /** LEGACY: the on/off this was before it was a set. Read only when
      `default_ui_groups` is null (`uiGroupsOf`); never written. Kept declared
      because a push drops what the schema does not name. */
  defaultUiBlocks: boolean("default_ui_blocks").notNull().default(true),
  /** Which component groups a thread started here teaches (`UI_GROUP_IDS` in
      `personas.ts`). Empty = drawn answers off. Null = never picked: the
      legacy boolean decides, and "on" is every group. */
  defaultUiGroups: jsonb("default_ui_groups").$type<string[]>(),
  /** The persona a new thread here starts under; null for none, like `sessions.persona_id`. */
  defaultPersonaId: text("default_persona_id"),
  /** Whether a new thread here may have its first message classified into a
      persona (`classify/persona.ts`). On unless turned off; the global
      `config.classifyPersona: false` turns it off everywhere. */
  defaultClassifyPersona: boolean("default_classify_persona").notNull().default(true),
  /** Whether a new thread here may have its first message routed to one of its
      profile's `routable` models (`classify/model.ts`). On unless turned off;
      the global `config.classifyModel: false` turns it off everywhere. */
  defaultClassifyModel: boolean("default_classify_model").notNull().default(true),
  /** Profile (and optionally model) per agent id that a new thread's `ask_agent` starts with. */
  defaultAskProfiles: jsonb("default_ask_profiles").$type<Record<string, { profileId: string; model?: string }>>(),
  /** The role → model map a new thread starts with, the shape
      `sessions.helper_models` holds. Null = none. */
  defaultHelperModels: jsonb("default_helper_models").$type<{ role: string; model: string }[]>(),
});

/** The harness's own MCP servers, as library rows. `builtin` names which; the
    row stores no command, env or credentials — those are synthesized at spawn
    (`sessions.ts`: config.json's search backend, the project's id) so a config
    edit is live and a token is never cached in a row. */
export type BuiltinMcp = "web-search" | "knowledge" | "agents" | "harness" | "browser" | "plan" | "inbox";

export const mcpServers = pgTable("mcp_servers", {
  id: text("id").primaryKey(),
  type: text("type", { enum: ["http", "stdio", "builtin"] }).notNull(),
  name: text("name").notNull(),
  /** Optional registry-provided logo for the library list. */
  logoUrl: text("logo_url"),
  /** The heading an added server is listed under. Null = none; a builtin has none. */
  group: text("group"),
  // builtin
  builtin: text("builtin", { enum: ["web-search", "knowledge", "agents", "harness", "browser", "plan", "inbox"] }).$type<BuiltinMcp>(),
  // http
  url: text("url"),
  headers: jsonb("headers").$type<NameValue[]>(),
  // stdio
  command: text("command"),
  args: jsonb("args").$type<string[]>(),
  env: jsonb("env").$type<NameValue[]>(),
  /** How the row authenticates. "none" is a plain URL, possibly with static
      headers the user typed (a PAT). "oauth" means the tokens are in
      `mcp_oauth` and the agent is handed the shim's URL, never this one.
      A stored answer rather than a typed one — `probeMcpAuth` sets it —
      because a spawn must not make a network call to find out what to hand
      the agent. Only ever meaningful on an `http` row. */
  auth: text("auth", { enum: ["none", "oauth"] }).notNull().default("none"),
  /** A pre-registered OAuth client the person created at the authorization
      server's own console, for servers that publish no Dynamic Client
      Registration endpoint (RFC 7591) — Google Workspace MCP servers are the
      case that forced this: their clients must be created in Google Cloud
      Console with the AI-agent flag. Null = register dynamically at Connect,
      as before. The secret is a credential like a profile key: it never
      leaves the server (the API says only `hasOauthClient`), and `backup.ts`
      blanks it under `secrets=0` with the blank-keeps-stored import rule. */
  oauthClientId: text("oauth_client_id"),
  oauthClientSecret: text("oauth_client_secret"),
});

/**
 * What one MCP server last said it advertises — tools, prompts and resources.
 *
 * Cached for the reason `agent_options` is: the only way to ask is to connect
 * as a thread's agent would, which spawns a stdio child or makes a network
 * call, and every settings visit wants the same three lists. Keyed by the row
 * and taken with it (cascade), expiring like the quota does (`CATALOG_TTL_MS`)
 * — what a server advertises moves on its own, with no local event to say so.
 *
 * Derived state, so it is not in a backup: a bundle restored elsewhere would
 * carry a listing of a server that machine may not even be able to reach.
 */
export const mcpCatalog = pgTable("mcp_catalog", {
  mcpServerId: text("mcp_server_id")
    .primaryKey()
    .references(() => mcpServers.id, { onDelete: "cascade" }),
  /** The whole `McpCheckResult`, a failure included — "it did not connect" is
      an answer worth drawing without connecting again to rediscover it. */
  result: jsonb("result").$type<unknown>().notNull(),
  checkedAt: bigint("checked_at", { mode: "number" }).notNull(),
});

/** RFC 8414 / OIDC authorization server metadata, as discovered. Stored whole
    rather than picked apart: the token and revocation endpoints, the client
    auth methods and the PKCE support are all read back out of it by the SDK's
    own helpers, so it is the SDK's type — a hand-written subset would be one
    more thing to widen every time a helper reads a field we did not copy. */
export type AuthServerMetadata = AuthorizationServerMetadata;

/**
 * One OAuth connection per `http` MCP server that demands one.
 *
 * A table of its own rather than more columns on `mcp_servers`, for three
 * reasons: the secrets are then trivially separable in `backup.ts`
 * (`secrets=0` blanks one table's three columns rather than reaching into a
 * row of mixed provenance); connecting and disconnecting is an insert and a
 * delete rather than an edit of the library row, so it never collides with
 * somebody renaming the server; and the cascade means deleting the server
 * takes the tokens with it, the same guarantee `profile_*`/`session_*` give.
 */
export const mcpOauth = pgTable("mcp_oauth", {
  mcpServerId: text("mcp_server_id")
    .primaryKey()
    .references(() => mcpServers.id, { onDelete: "cascade" }),
  /** RFC 8707 canonical resource identifier, from PRM — what the token is *for*.
      The real server's URL, never the shim's: a token minted for the proxy
      would be rejected by the upstream that has to accept it. */
  resource: text("resource").notNull(),
  /** The authorization server chosen from PRM's list, and its cached metadata. */
  issuer: text("issuer").notNull(),
  metadata: jsonb("metadata").$type<AuthServerMetadata>().notNull(),
  /** From dynamic registration (RFC 7591). There is no out-of-band client id
      for a personal tool. `clientSecret` is null for a public client. */
  clientId: text("client_id").notNull(),
  clientSecret: text("client_secret"),
  /** Registered exactly, and re-registered when the reachable base changes —
      an AS refusing a redirect it never saw is a dead end nobody can diagnose. */
  redirectUri: text("redirect_uri").notNull(),
  scope: text("scope"),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  /** Unix ms. Null = no expiry was reported; treat as valid until a 401 says
      otherwise. */
  expiresAt: bigint("expires_at", { mode: "number" }),
  /** Why the last attempt failed, so the row can say so instead of going quiet. */
  lastError: text("last_error"),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
});

/**
 * A reusable skill: a directory holding `SKILL.md` that a thread links and a
 * spawn projects into its workspace (`materialize.ts`).
 *
 * There are two ways a row can be one, and `source` is which:
 *
 * - `external` — the user's own directory on the server, named by `path`. The
 *   harness only ever symlinks it, and deleting the row never touches it.
 * - `managed` — authored here. The row owns the text (`content` plus whatever
 *   supporting `files` the skill ships), the harness writes it out under
 *   `data/skills/<id>` and projects *that*, and deleting the row takes its
 *   files back. `path` is null: there is no user directory to point at.
 *
 * `source` is a field and not an inference from `path`, because the two rows
 * already exist in every install and a migration has to be able to say which
 * one each is without guessing.
 */
export const skills = pgTable("skills", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  /** One line, out of the frontmatter's `description`; what the Skills listing
      in the agent's prompt shows beside the name. Empty for a row written
      before the harness read descriptions. */
  description: text("description").notNull().default(""),
  /** The directory on the server holding SKILL.md — `external` rows only. Null
      on a managed row, whose directory is derived. */
  path: text("path"),
  /** `external` | `managed`. Never null: the default is what every row written
      before this column existed is, and it is the one that touches no disk. */
  source: text("source").$type<"external" | "managed">().notNull().default("external"),
  /** The SKILL.md body of a managed row, frontmatter excluded. */
  content: text("content"),
  /** Supporting files beside SKILL.md, as paths relative to the skill's own
      directory (`reference/api.md`, `scripts/run.sh`). */
  files: jsonb("files").$type<{ path: string; content: string }[]>(),
});

export const commands = pgTable("commands", {
  id: text("id").primaryKey(),
  /** Invocation name — becomes `/name`, and `<name>.md` on disk. */
  name: text("name").notNull(),
  description: text("description").notNull(),
  /** Placeholder shown while the arguments are still untyped (frontmatter `argument-hint`). */
  argumentHint: text("argument_hint"),
  /** Markdown prompt body; `$ARGUMENTS` receives whatever follows the name. */
  content: text("content").notNull(),
});

/**
 * A persona: instruction text a thread runs under, placed above the rules in
 * the spawn instructions (`personas.ts`) — so it reaches every runtime through
 * the same door, appended to the agent's own prompt rather than replacing it.
 * One per thread (`sessions.persona_id`), picked like the model. Commands are
 * the per-turn half; this is the whole-thread one.
 */
export const personas = pgTable("personas", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  prompt: text("prompt").notNull(),
  /** LEGACY: dials from the first personas, never read — model and effort are
      the profile's. Declared so a push does not drop them. */
  thinking: integer("thinking"),
  effort: text("effort"),
  seededVersion: integer("seeded_version").notNull().default(0),
  sortOrder: integer("sort_order").notNull().default(0),
});

/**
 * LEGACY — the saved prompts, which are slash commands (`commands`) now. Kept
 * declared for the same reason as `personas`: `legacy-prompts.ts` copies every
 * row into `commands` once, at boot. Nothing else reads or writes it.
 */
export const savedPrompts = pgTable("saved_prompts", {
  id: text("id").primaryKey(),
  name: text("name").notNull().unique(),
  /** Display name (PascalCase by convention); the handle stays lowercase. */
  title: text("title").notNull().default(""),
  description: text("description").notNull().default(""),
  prompt: text("prompt").notNull(),
  seededVersion: integer("seeded_version").notNull().default(0),
  sortOrder: integer("sort_order").notNull().default(0),
});

/** Server-wide single-value settings that are data rather than bootstrap
    config: user-authored, so they travel in a backup (unlike `data/config.json`,
    which exists only to boot from). One row per key. `appSettings` holds
    bootstrap-only config (see config.ts) and nothing else now — the old
    `rules` blob moved to the `rules` table below. */
export const appSettings = pgTable("app_settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

/** An individual standing instruction rule. Global rules (null projectId)
    apply to every thread; project-scoped rules (a projectId) apply to
    threads spawned in that project. Both layers are composed at
    spawn by `resolvePersonaSpawn` in personas.ts — global first, then project. Each rule
    has a title and content so they can be managed individually rather
    than as one blob of text. */
export const rules = pgTable("rules", {
  id: text("id").primaryKey(),
  /** Null = a global rule; a project id = a project-scoped rule. */
  projectId: text("project_id").references(() => projects.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  content: text("content").notNull(),
  /** Declared order, used when composing the spawn block. */
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
}, (t) => [index("rules_project").on(t.projectId)]);

/** A model role — a free-form, ordered tag a profile's models carry
    (`ModelDef.roles`), so a subagent is spawned on a role (e.g. "small",
    "advisor") rather than a hardcoded model. Global: one vocabulary per server,
    edited in Settings. No foreign key runs from an assignment to a row — the
    assignments are JSON on the model — so a deleted role leaves dangling tags a
    reader ignores. `label` is what a person reads, `id` is what assignments point
    at, so a rename does not strand every tag. See docs/model-roles.md. */
export const modelRoles = pgTable("model_roles", {
  id: text("id").primaryKey(),
  label: text("label").notNull(),
  /** One line for the agent, e.g. "Cheap side-jobs". */
  description: text("description").notNull().default(""),
  /** Declared order, used when listing. */
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
});

/** A thread tag — one entry of the vocabulary threads are flagged with
    (`thread-tags.ts`). Every tag carries what a reader needs to draw it: a
    `title` (the words), a `description` (what being tagged means) and an
    `icon` name the client maps to a glyph, so a tag is data and no surface
    spells a case per tag. `builtin` rows ship with the server (deleted,
    hidden, closed, done, signal, github, bugsnag) and cannot be deleted —
    their titles/descriptions stay editable, because the words are the
    person's. A thread's assignment is `sessions.tag_ids`, so deleting a
    custom tag leaves a dangling id every reader ignores. See
    docs/thread-tags.md. */
export const threadTags = pgTable("thread_tags", {
  id: text("id").primaryKey(),
  /** What a person reads. */
  title: text("title").notNull(),
  /** One line on what the tag means — drawn in pickers and tooltips. */
  description: text("description").notNull().default(""),
  /** The client's icon name for this tag (a lucide key in `lib/thread-tags`). */
  icon: text("icon").notNull().default("tag"),
  /** Shipped with the server: seeded once, never deletable. */
  builtin: boolean("builtin").notNull().default(false),
  /** Declared order, used when listing. */
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
});

/** A user-made theme, exactly as the studio edits it: the per-mode colour
    halves `light`/`dark` and the mode-independent `base` (radius, the three
    font roles, depth, tracking, blur, width — preset and font ids, never
    resolved stacks). The payload is opaque here: nothing server-side needs to
    know what a token means, only that a theme has a name and three halves.
    Rows are the source of truth for the client's custom-theme store, so a
    theme follows the account and not the browser — the gallery hydrates from
    here and the studio writes through on every change, with localStorage only
    a first-paint cache. */
export const themes = pgTable("themes", {
  /** The client's own id — the studio mints one when a theme is created and
      every gallery/editor URL names it. */
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  light: jsonb("light").$type<Record<string, string>>().notNull(),
  dark: jsonb("dark").$type<Record<string, string>>().notNull(),
  base: jsonb("base").$type<Record<string, string>>().notNull(),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
});

/** A web-search backend the built-in `web-search` MCP server answers against
    (`websearch.ts`, `search-providers.ts`). One row per backend, keyed by a
    generated id: unlike a voice provider the kind is not the identity, because
    two Brave keys or two SearXNG instances are a real thing to want.

    `kind` picks the protocol spoken on the wire, and it is the whole of what the
    harness knows about a vendor — the URLs, the request shape and the answer's
    parser all live behind it. `custom` is the OpenAI-ish `/v1/search` +
    `/v1/web/fetch` pair a gateway (9router, cc-cli's webproxy) serves; the rest
    speak the vendor's own API directly, which is what lets the MCP answer with
    no gateway in front of it.

    The row stores no resolved URL: `baseUrl` is whichever an empty value leaves
    the kind's default for, so a provider that moves its host is a code change
    and not a migration. `apiKey` is the server's alone — the client is told
    `hasKey` — and it is injected into the MCP subprocess's env at spawn, never
    into a journal or a tool call. */
export const searchProviders = pgTable("search_providers", {
  id: text("id").primaryKey(),
  /** What the person calls it ("Brave — work key"). */
  name: text("name").notNull(),
  kind: text("kind").$type<"custom" | "searxng" | "brave" | "tavily" | "firecrawl">().notNull(),
  /** Empty means the kind's own default host. */
  baseUrl: text("base_url").notNull().default(""),
  apiKey: text("api_key").notNull().default(""),
  /** Results per search. Clamped by the caller; 0 means the kind's default. */
  maxResults: integer("max_results").notNull().default(10),
  /** `custom` only: the model id the gateway serves for `/v1/search`. The
      vendors' own APIs have nothing to name, so these stay empty for them. */
  searchModel: text("search_model").notNull().default(""),
  /** `custom` only: the model id the gateway serves for `/v1/web/fetch`. */
  fetchModel: text("fetch_model").notNull().default(""),
  /** The backend the web-search server answers with. Exactly one row holds it;
      `search-providers.ts` keeps that true across save and delete. */
  isDefault: boolean("is_default").notNull().default(false),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
});

/** A titled knowledge-base entry, keyed to a project. The agent's `knowledge`
    MCP server reads and writes these; `project_id` scopes every query so
    nothing a workspace learns leaks into another. Search is substring `LIKE`
    (the "grep" contract — deliberately no vector index), ordered by recency.
    Titled where a bare note would have been a separate `memories` table — the
    two were the same thing, so they are one concept now. */
export const knowledge = pgTable(
  "knowledge",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** The entry's title — knowledge entries are titled where memories are not. */
    title: text("title").notNull(),
    content: text("content").notNull(),
    /** Optional tags, stored as a JSON string-array. */
    tags: jsonb("tags").$type<string[]>(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (t) => [index("knowledge_project").on(t.projectId)],
);

/* A thread's own library links — MCP servers, skills, slash commands —
   picked at draft time. The agent gets these alone; profiles carry no links:
   a profile is provider credentials, and the thread is where tools are chosen. */

/* A project's helper commands — the small shell actions a person runs against
   this workspace from its page's header ("Restart server", "Run migrations").
   Not links into the library and never seen by an agent: they are the user's
   own buttons, run in the project's cwd by `project-helpers.ts` and surfaced
   by `ProjectHeader`'s dropdown. */
export const projectHelpers = pgTable(
  "project_helpers",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    command: text("command").notNull(),
    /** Project-relative directory to run in; null = the project's own cwd. */
    cwd: text("cwd"),
    /** Extra environment variables, stored as a JSON object; null = none. */
    env: text("env"),
    description: text("description"),
    /** Ask before running — for the destructive ones. */
    confirm: boolean("confirm").notNull().default(false),
    /** Legacy: marked a helper as "starts the dev server" for the removed
        browser Preview. Nothing reads or writes it; kept declared so a push
        does not drop the column. */
    preview: boolean("preview").notNull().default(false),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
  },
  (t) => [index("project_helpers_project").on(t.projectId)],
);

export const sessions = pgTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    /* None of these three are foreign keys, on purpose. A thread has to outlive
       the profile or project it was started from: the conversation is still in
       the agent's own store, and the client already knows how to say "this
       thread's project no longer exists" rather than losing the row. */
    profileId: text("profile_id").notNull(),
    projectId: text("project_id").notNull(),
    agentId: text("agent_id").notNull(),
    model: text("model").notNull(),
    effort: text("effort").notNull(),
    /** The permission mode picked for this thread, or null for the agent's
        default. A spawn input like model and effort — and unlike them it is
        applied over `session/set_mode` right after the session exists, so a
        revive without a live process to copy from (idle-retired, pre-restart)
        puts it back from the row instead of coming back on default. Written on
        every accepted `set_mode`, not just the draft pick. */
    modeId: text("mode_id"),
    /** Every *other* agent selector this thread has been moved off its default
        on — `{configId: value}`, the same shape
        a signal's `agent.run` config holds and the same shape `applyChoices` replays.

        `mode_id` above is the worked example of why this exists: a setting the
        user picked survives a revive only if there is a row to put it back
        from. `captureRestoreState` reads the rest off the *live process*, which
        answers a restart and nothing else — an idle-retired thread, or any
        thread at all after a server restart, came back with `configOptions: []`
        and every one of these silently on the agent's default. Written on every
        accepted `set_config_option`, so the row always names what the agent
        last confirmed.

        Model, effort and the mode twin are deliberately absent: they have
        columns of their own, and a value written twice is a value that can
        disagree with itself. */
    configChoices: jsonb("config_choices")
      .$type<Record<string, string | boolean>>()
      .notNull()
      .default({}),
    /** The thread's role → model assignment (`docs/model-roles.md`): one entry
        per `model_roles` row, `role` a role id and `model` a profile model id
        (`""` = the session model). The column's own order is the assignment —
        `profile.models[]` order is never consulted. A spawn input like model and
        effort: read at spawn to build `DAEDALUS_AGENT_MODEL_ROLES` and the
        materialised subagent files, so changing it costs a respawn. */
    helperModels: jsonb("helper_models")
      .$type<{ role: string; model: string }[]>()
      .notNull()
      .default([]),
    /** True when the agent should close each answer with follow-up prompt
        suggestions in a `suggest-prompts` fenced block (`personas.ts`). On
        unless turned off. A spawn input like the persona: every runtime reads
        its instructions only when a session is created or loaded, so toggling
        it costs a respawn — see `applyConfigLive`. */
    suggestFollowups: boolean("suggest_followups")
      .notNull()
      .default(true),
    /** The set that replaced the boolean above: which closing blocks the agent
        is asked for (`SUGGEST_KINDS`, `personas.ts`), empty = off. Null on a row
        from before it existed, read through `suggestKindsOf`; written on every
        pick since. A spawn input like its predecessor, so a change costs a
        respawn. */
    suggestKinds: jsonb("suggest_kinds").$type<string[]>(),
    /** LEGACY: the on/off this was before it was a set. Read only when
        `ui_groups` is null (`uiGroupsOf`); never written. Kept declared
        because a push drops what the schema does not name. */
    uiBlocks: boolean("ui_blocks")
      .notNull()
      .default(true),
    /** Which component groups the drawn-answers trailer teaches
        (`UI_GROUP_IDS`, `personas.ts`). Empty = drawn answers off: the model
        is not told the lane exists. Non-empty = on, and always includes
        "layout". Null = never written (a row from before the set): the legacy
        `ui_blocks` decides. It narrows the asking only — the client renders a
        fence whatever this says — and is a spawn input: a change costs a
        respawn. */
    uiGroups: jsonb("ui_groups").$type<string[]>(),
    /** The persona this thread runs under (`personas`), or null for none. Not a
        foreign key: a deleted persona reads as none on the next spawn, which is
        what it is. Spawn text like `ui_groups`, so a change costs a respawn. */
    personaId: text("persona_id"),
    /** The persona the system prompt keeps carrying after a started thread's
        persona moved: "" for none, null while it simply follows `persona_id`.
        Frozen so every later spawn sends the same prefix and the provider's
        prompt cache still hits; the change itself rides a message
        (`personaSwitchBlock`). */
    systemPersonaId: text("system_persona_id"),
    /** A persona change the agent has not been told yet: the next prompt carries it. */
    personaPending: boolean("persona_pending").notNull().default(false),
    title: text("title").notNull(),
    /** The git worktree this thread runs in, project-relative
        (`.daedalus/worktrees/<short-id>`), or null for a thread in the
        project's own cwd. Chosen once, on the draft, and never moved: the
        agent's store names its conversation by the cwd it ran in, so a thread
        that changed directory would lose it. Its branch is
        `daedalus/<short-id>`, the directory's own name (`worktree.ts`). */
    worktree: text("worktree"),
    /** The agent's own session id — what `session/load` is called with. */
    acpSessionId: text("acp_session_id"),
    /** True while `acpSessionId` is an id the agent handed out but no turn has
        committed to yet. Such an id is written down anyway — losing it is how a
        thread ends up with no pointer to anything at all — but it is the one id
        a later `session/new` is allowed to replace, and a load that refuses it
        is not a lost history, just a session the agent never flushed. */
    acpSessionProvisional: boolean("acp_session_provisional")
      .notNull()
      .default(false),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    /** Epoch ms of the last turn on this thread — what the sidebar orders by.
        Creation is not activity: a thread started weeks ago and picked up this
        morning belongs at the top, and ordering by `created_at` buried it under
        threads nothing had been said in since. Bumped once per turn (the
        journaled `turn_started`/`turn_ended`, never per streamed event), and 0
        on a row written before the column existed — `reload` backfills those
        from the journal's own `max(at)`, falling back to `created_at`. */
    lastActivityAt: bigint("last_activity_at", { mode: "number" }).notNull().default(0),
    /** The failure the newest turn ended with, or null when it ended cleanly —
        the message alone, capped, because what a list can say about a thread is
        one line. Written on the same journaled `turn_ended` that bumps
        `last_activity_at` and cleared by the next `turn_started`, so it is
        always about the *last* turn and never about a turn two ago. A
        cancelled turn is not a failure (it carries no error), and neither is a
        thread nobody has run yet. Persisted for the reason the clock beside it
        is: the sidebar draws rows for threads this client has never connected,
        and a failure only the open transcript knew about was invisible in every
        list. */
    lastTurnError: text("last_turn_error"),
    /** What the agent last reported was in its context window (ACP's
        `usage_update`), or null for a runtime that never reports one.

        Persisted for the reason `last_turn_error` above it is, and then one
        more. It is **current state, not history**: a client that folded it out
        of the replay lost it whenever the replay it was sent did not hold the
        turn that carried the reading. So the last reading is the row's, handed to
        every attaching peer on `caught_up` after the replay, and the copies in
        the journal are drawn only while they are the newest thing said.

        Written by the same turn-boundary `persist` that writes the two fields
        above, not per reading: a runtime reports twice per model request, and
        the row is one turn behind at worst — the live session answers from
        memory until then. */
    context: jsonb("context").$type<acp.UsageUpdate>(),
    /** Min/max measured turn rate, weighted-average inputs, and summed tool-call time. */
    tps: jsonb("tps").$type<{ min: number; max: number; outputTokens: number; durationMs: number; toolDurationMs?: number; generatedTokens?: number; decodeMs?: number; waits?: { totalMs: number; heldMs?: number; compactMs?: number; retryMs?: number } }>(),
    /** Epoch ms this thread was deleted; null = live. Deleted threads keep
        their row (and their acpSessionId) so a delete stays undoable. */
    deletedAt: bigint("deleted_at", { mode: "number" }),
    /** Epoch ms this thread was pinned; null = not pinned. A pin is the
        server's, not the device's: the thread you pinned on the laptop is
        pinned on the phone. The timestamp is also the order — oldest pin
        first, so the group you built by hand stays where you put it. */
    pinnedAt: bigint("pinned_at", { mode: "number" }),
    /** Epoch ms this thread was hidden; null = shown. Hiding is tidying, not
        deleting: the thread keeps running and stays reachable (a tab, a link,
        the sidebar's "Hidden" filter), it just leaves the default list. Like a
        pin it is the server's, so it follows the thread to every device. */
    hiddenAt: bigint("hidden_at", { mode: "number" }),
    /** Epoch ms this thread was closed; null = open. Closing is the finished
        state of a ticket-like thread: its process is stopped and it leaves the
        default lists, but the conversation, its worktree and its right to be
        reopened all stay — reopening is a spawn away, deleting is not. The
        `closed` tag is derived from this timestamp (`thread-tags.ts`), the
        same way `deleted` is derived from `deletedAt`. */
    closedAt: bigint("closed_at", { mode: "number" }),
    /** The thread's tags (`thread_tags.id`), in the order they were put on.
        A junction column rather than a join table: a thread's tags are read
        whole with its row on every list, written as one field by one PATCH,
        and never counted or joined server-side beyond "has tag X". The
        vocabulary itself is `thread_tags` below. */
    tagIds: jsonb("tag_ids").$type<string[]>().notNull().default([]),
    /** Whether this thread raises notifications (inbox, push, toast, sound).
        Null = the default, which is on for a shown thread and off for a hidden
        one (`threadNotifies`); true/false is a person's explicit choice and
        outranks hiding. The server's, so muting follows the thread. */
    notify: boolean("notify"),
    /** Which profile this thread's `ask_agent` uses for each agent, by agent
        id: chosen up front (the project's default, the draft's menu, the
        thread's settings) or by answering the picker an ask raised and ticking
        "remember". An agent with no entry is asked about. Read at ask time on
        the server, so a change costs no respawn. */
    askProfiles: jsonb("ask_profiles").$type<Record<string, { profileId: string; model?: string }>>(),
    /** The thread this one is a workflow step of (`workflows.ts`), else null.
        Indexed, and NOT a foreign key like the three above — but for a different
        reason: an SQL cascade would delete the children's rows underneath the
        manager's in-memory map (their journals, FTS rows and processes are the
        manager's to take down through `purge`), and a backup merge inserts
        sessions in bundle order, where a child may precede its parent inside the
        one transaction. `SessionManager.purge`/`softDelete`/`restore` cascade
        to children by hand. */
    parentSessionId: text("parent_session_id"),
    /* What kind of child a `parent_session_id` thread is: `"ask"` (an
       `ask_agent` run) or `"workflow"` (a workflow step). Null on a top-level
       thread and on a child written before the column existed, which the
       sidebar reads off the `Ask · ` title prefix. Descriptive only — nothing
       branches on it but the row's icon. */
    childKind: text("child_kind"),
    /* The workflow run a `"workflow"` child belongs to (`wf_runs.id`) and that
       run's name, so the sidebar can fold a run's steps into one row. Not a
       foreign key, for the reason `parent_session_id` is not; null on an ask,
       a top-level thread and a step written before the columns existed (those
       draw flat, as they always did). */
    childRunId: text("child_run_id"),
    childRunName: text("child_run_name"),
    /* Where this thread was forked from (`SessionManager.fork`): the parent
       thread and the turn the branch carries through, else null both. Not
       foreign keys and not indexed — provenance is drawn, never queried; a
       parent that is gone reads as a chip that names a thread no longer held,
       which is what it is. Deliberately not `parent_session_id`, which means
       "workflow step of" and hides a thread from the sidebar. */
    forkedFromSessionId: text("forked_from_session_id"),
    forkedFromTurnId: text("forked_from_turn_id"),
    /* The passage an aside was started on (`forked_from_session_id` is the
       thread it was selected in, turn null). Non-null is the flag: the sidebar
       badges it and the parent highlights the passage. */
    asideQuote: text("aside_quote"),
    /* The task this thread was started on (`tasks.id`). Not a foreign key, like
       every task reference: the board is standalone, and a deleted task reads
       as a thread whose link points at nothing — which the spawn trailer and
       the turn hook both treat as "no task". */
    taskId: text("task_id"),
  },
  (t) => [
    index("sessions_live").on(t.deletedAt, t.createdAt),
    index("sessions_parent").on(t.parentSessionId),
    /* Every project-scoped read starts here — the stats page asks for "the
       threads of this project" twice per call, and each of the journal, queue,
       schedule and workflow readings is keyed by the ids it returns. Without
       this the answer is a scan of the whole table before any of them begins. */
    index("sessions_project").on(t.projectId),
    /* The import dialog's "do we already hold this conversation?" is a lookup
       by the *agent's* id, not ours (`markExisting`), and it asks for a whole
       page of them at once. Not unique: two threads may legitimately point at
       one conversation (an import, then a rewind that forked it), so this
       orders the lookup without asserting anything the data does not. */
    index("sessions_acp").on(t.acpSessionId),
  ],
);

/*
 * Workflow engine v2 (server/src/workflows/, docs/workflow-engine-v2.md).
 *
 * `wf_runs` is the header only; the steps are a fold over `wf_events`, an
 * append-only journal keyed (run, seq). A resumed run replays its script and
 * answers every keyed call from the journal. Step threads themselves are
 * ordinary `sessions` rows carrying `parent_session_id`.
 */
export const wfRuns = pgTable(
  "wf_runs",
  {
    id: text("id").primaryKey(),
    parentSessionId: text("parent_session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    projectId: text("project_id"),
    name: text("name").notNull(),
    /** RunSpec (workflows/types.ts): source, meta, args, budgets, flow, trigger, onRestart. */
    spec: jsonb("spec").$type<Record<string, unknown>>().notNull(),
    status: text("status", {
      enum: ["running", "paused", "completed", "failed", "cancelled", "budget_exceeded"],
    }).notNull(),
    error: text("error"),
    /** The script's return value, once finished. */
    result: jsonb("result").$type<unknown>(),
    notify: boolean("notify").notNull().default(false),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    endedAt: bigint("ended_at", { mode: "number" }),
  },
  (t) => [index("wf_runs_parent").on(t.parentSessionId, t.createdAt), index("wf_runs_status").on(t.status)],
);

export const wfEvents = pgTable(
  "wf_events",
  {
    runId: text("run_id")
      .notNull()
      .references(() => wfRuns.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    at: bigint("at", { mode: "number" }).notNull(),
    /** The call this event belongs to: a step key, `gate:<n>`, `timer:<n>`, `signal:<name>`. */
    key: text("key"),
    kind: text("kind").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.runId, t.seq] }), index("wf_events_key").on(t.runId, t.key)],
);

/** Saved workflows: the library. Mirrored to/from `.claude/workflows/` files by saved.ts. */
export const wfSaved = pgTable(
  "wf_saved",
  {
    id: text("id").primaryKey(),
    /** `meta.name`; unique per scope. */
    name: text("name").notNull(),
    scope: text("scope", { enum: ["project", "personal"] }).notNull(),
    projectId: text("project_id"),
    description: text("description").notNull().default(""),
    whenToUse: text("when_to_use"),
    source: text("source").notNull(),
    /** Hash of `source`: the version. */
    version: text("version").notNull(),
    /** `meta.inputs`, denormalised for the Run form. */
    inputs: jsonb("inputs").$type<Record<string, unknown> | null>(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (t) => [uniqueIndex("wf_saved_name_scope").on(t.name, t.scope, t.projectId)],
);

/**
 * A thread's durable event log — the same events the live socket sends.
 *
 * This used to be raw ACP frames, which forced the client to carry a second
 * parser: one for live `session/update` notifications and another that sniffed
 * JSON-RPC out of the replayed log. Now live and replay are the same events, so
 * they take the same path on the other end and there is one parser.
 *
 * **It is a cache for reading, never a source for resuming.** The conversation
 * lives in the agent's own store and comes back through `session/load`; what is
 * here is only what the browser was told about it. So a revive clears this log
 * and refills it from the load replay (`SessionManager.respawnNow`), and nothing
 * ever reconstructs a thread's state *for the agent* out of these rows. The rule
 * used to be enforced by deleting the whole table at boot, which also meant a
 * retired thread could not be *read* without spawning a process to re-narrate
 * it. Keeping the rows separates the two: reading is free, resuming still goes
 * through the agent.
 */
/* And on a thread: what this one conversation was started with, on top of
   its profile's. Picked on the draft, kept for the thread's
   life so a revive spawns the same tools, and cascaded away with the row. */
export const sessionMcpServers = pgTable(
  "session_mcp_servers",
  {
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    mcpServerId: text("mcp_server_id")
      .notNull()
      .references(() => mcpServers.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.sessionId, t.mcpServerId] })],
);

export const sessionSkills = pgTable(
  "session_skills",
  {
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    skillId: text("skill_id")
      .notNull()
      .references(() => skills.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.sessionId, t.skillId] })],
);

export const sessionCommands = pgTable(
  "session_commands",
  {
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    commandId: text("command_id")
      .notNull()
      .references(() => commands.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.sessionId, t.commandId] })],
);

export const sessionEvents = pgTable(
  "session_events",
  {
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    /** Position in this session's event log. This is what `cursor` indexes —
        it is monotonic and a replay is a range scan on (session_id, seq). */
    seq: integer("seq").notNull(),
    /** The event's discriminant: "update" | "session_config" | "turn_started" |
        "turn_ended". It duplicates `payload.ev`, which is the point — the table
        stays readable in db:studio and filterable without parsing JSON. */
    kind: text("kind").notNull(),
    /** The event exactly as the socket sends it (see src/protocol.ts).
        Stored as text and *read back as text* on the replay path: it is already
        the JSON the browser needs, so parsing it here only to stringify it again
        per peer is work with no reader. */
    payload: jsonb("payload").$type<unknown>().notNull(),
    /** Epoch ms this event was journaled. The log outlives its process now, so
        something has to say how old an archive is — this is what the retention
        sweep reads (`SessionManager.pruneJournals`). Defaulted in SQL rather
        than left nullable so the column can be added to a table that already
        has rows in it. */
    at: bigint("at", { mode: "number" }).notNull().default(0),
  },
  (t) => [
    uniqueIndex("session_events_seq").on(t.sessionId, t.seq),
    /**
     * The turn boundaries, on their own.
     *
     * Every structural read of this table asks the same question — where do
     * this session's turns begin — and none of them cares about anything else
     * in it: the turn ticks and turn lookups in the journal, the project stats,
     * search's turn pairing. On the (session_id, seq) index that is a scan of
     * every row of the session to find the sixty that are turns. A long thread is
     * hundreds of thousands of rows, and the rows are the large ones — a scan
     * reads the terminal output and the diffs it is skipping past.
     *
     * Partial, because `kind = 'turn_started'` is the only predicate any of
     * them uses: the index holds one entry per turn rather than one per event,
     * so it stays a page or two however long the thread gets, and the lookups
     * become index-only. SQLite uses a partial index only where the query's
     * WHERE provably implies the index's, which is why every one of those
     * callers spells the equality out rather than filtering in JS.
     */
    index("session_events_turns")
      .on(t.sessionId, t.seq)
      .where(sql`kind = 'turn_started'`),
    /**
     * `at`, beside the session it belongs to.
     *
     * "When was this log last written to" is asked by three separate readers —
     * the boot backfill in `reload`, the retention sweep's `prune`, and the
     * project page's `lastActivityAt` — and `at` was in no index at all, so
     * every one of them was `max(at)`: a walk of the (session_id, seq) index
     * that had to fetch each row from the table to read the one integer it
     * wanted. On this install that is 1.08M row lookups across 550MB of
     * payloads to answer a question about 466 numbers — 480ms warm, and a
     * project page pays it on every open and every Refresh.
     *
     * With `at` in the index the same questions are index-only and never touch
     * a payload: the per-project read drops to ~2ms and the grouped scans read
     * a 54MB index instead of the whole table. It does not disturb the replay
     * plan, which still takes (session_id, seq) — the two are checked together
     * because a second index on a hot table is only free if the planner keeps
     * choosing right, and `PRAGMA optimize` in `db/index.ts` is what keeps it
     * choosing on stats rather than on guesses.
     */
    index("session_events_activity").on(t.sessionId, t.at),
    /**
     * The reply chunks, on their own — what the turn rail (`turnTicks`) and the
     * recap read. Both ask for the same row: an `update` whose
     * `payload.update.sessionUpdate` is `agent_message_chunk`. On the main
     * index that was a scan of every row of the thread with the payload
     * fetched, because the predicate had to cast `payload::text` to find a
     * chunk among tool calls and diffs. This index holds the few chunk rows
     * and nothing else, and is readable index-only: the query needs `seq` and
     * the predicate, both here. Partial on the expression, so it costs a
     * fraction of the table and never changes an existing row.
     */
    index("session_events_agent_chunks")
      .on(t.sessionId, t.seq)
      .where(sql`kind = 'update' and payload->'update'->>'sessionUpdate' = 'agent_message_chunk'`),
    /**
     * The two kinds of row a windowed open asks about the whole log for
     * (`session-window.ts`): the turns and settings, and what says that a child
     * or a background task began or ended or that the agent's own settings moved.
     * A few hundred rows of a log of hundreds of thousands, which without these
     * was read end to end — up to four seconds on this install's largest threads.
     * Both predicates are spelled there exactly as they are here.
     */
    index("session_events_marks")
      .on(t.sessionId, t.seq)
      .where(sql`kind in ('turn_started', 'turn_ended', 'session_config')`),
    index("session_events_standing")
      .on(t.sessionId, t.seq)
      .where(sql`kind = 'update' and payload->'update'->>'sessionUpdate' in ('available_commands_update', 'config_option_update', 'current_mode_update', 'plan', 'subagent_spawned', 'subagent_update', 'subagent_state_update', '_daedalus/subagent_usage', 'async_task_spawned', 'async_task_state_update')`),
    /** How a call began and what it was called since, by its id: a page of the log
        that starts after it needs that. */
    index("session_events_calls")
      .on(t.sessionId, sql`(payload->'update'->>'toolCallId')`)
      .where(sql`kind = 'update' and payload->'update'->>'sessionUpdate' in ('tool_call', 'tool_call_update')`),
  ],
);

/**
 * A compact usage ledger for the harness-provided web-search MCP server.
 *
 * The transcript already contains the tool input and output. This table is
 * intentionally metadata-only so aggregate usage can be inspected without
 * copying queries, fetched URLs, response bodies or credentials into a second
 * store. Names are snapshotted because usage should remain intelligible after
 * a profile, project or thread is removed.
 */
export const webSearchUsage = pgTable(
  "web_search_usage",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull(),
    toolCallId: text("tool_call_id").notNull(),
    tool: text("tool", { enum: ["search", "fetch"] }).notNull(),
    status: text("status").notNull(),
    threadTitle: text("thread_title").notNull(),
    profileId: text("profile_id").notNull(),
    profileName: text("profile_name").notNull(),
    projectId: text("project_id").notNull(),
    projectName: text("project_name").notNull(),
    startedAt: bigint("started_at", { mode: "number" }).notNull(),
    completedAt: bigint("completed_at", { mode: "number" }),
  },
  (t) => [
    uniqueIndex("web_search_usage_call").on(t.sessionId, t.toolCallId),
    index("web_search_usage_started").on(t.startedAt),
  ],
);

/**
 * The install's ledger of model calls — one row per `ModelCall`
 * (protocol.ts), written by `recordCall` beside the journaled update, so neither
 * store is a second reading of the other. The journal is the thread's (replay,
 * the panel); this is the cross-thread Spend tab's. Snapshot columns as
 * `web_search_usage` has them, for the same reason; no FK, and not exported by
 * backup. Billed figures are the `acp.Usage` counters; the six part columns are
 * the anchored estimate, null where the door could not see the part.
 */
export const modelCalls = pgTable(
  "model_calls",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull(),
    /** The turn open on the bridge when the record was filed; null for a call
        outside one (a title after the turn ended). */
    turnId: text("turn_id"),
    callId: text("call_id").notNull(),
    at: bigint("at", { mode: "number" }).notNull(),
    ms: integer("ms"),
    who: text("who").notNull(),
    childId: text("child_id"),
    step: integer("step").notNull(),
    agentId: text("agent_id").notNull(),
    model: text("model").notNull(),
    finishReason: text("finish_reason"),
    source: text("source").notNull(),
    inputTokens: integer("input_tokens").notNull(),
    outputTokens: integer("output_tokens").notNull(),
    cacheReadTokens: integer("cache_read_tokens"),
    cacheWriteTokens: integer("cache_write_tokens"),
    thoughtTokens: integer("thought_tokens"),
    costUsd: doublePrecision("cost_usd"),
    promptSystem: integer("prompt_system"),
    promptTools: integer("prompt_tools"),
    promptMcp: integer("prompt_mcp"),
    promptUser: integer("prompt_user"),
    promptAssistant: integer("prompt_assistant"),
    promptResults: integer("prompt_results"),
    promptUnknown: integer("prompt_unknown"),
    missing: jsonb("missing").$type<string[]>(),
    outputText: integer("output_text"),
    outputReasoning: integer("output_reasoning"),
    outputToolCalls: integer("output_tool_calls"),
    /** `ModelCall.toolUse` / `.called` as sent — read back whole, never queried into. */
    toolUse: jsonb("tool_use").$type<ToolUse[]>(),
    called: jsonb("called").$type<string[]>(),
    timing: jsonb("timing").$type<NonNullable<ModelCall["timing"]>>(),
    threadTitle: text("thread_title").notNull(),
    profileId: text("profile_id").notNull(),
    profileName: text("profile_name").notNull(),
    projectId: text("project_id").notNull(),
    projectName: text("project_name").notNull(),
  },
  (t) => [index("model_calls_session_at").on(t.sessionId, t.at), index("model_calls_at").on(t.at)],
);

/* The `history_checkpoints` / `history_branches` tables lived here until the
   checkpoint controller was deleted; migration 0027 drops them. */

/**
 * Every prompt the user has actually sent, newest read first — the composer's
 * own history (`composer-history.ts`).
 *
 * Global on purpose, and that is the whole point of the table. Recall used to
 * be the transcript of the thread you were standing in, which meant the
 * sentence you wrote an hour ago was unreachable from the thread you are in
 * now — the hand that types is the same in every thread, and so is the phrase
 * it keeps re-typing. One list per server, like `notifications`: there is one
 * bearer token and one human behind it, so a second device recalling what the
 * first one sent is the feature, not a leak.
 *
 * `session_id`/`project_id` are plain ids for provenance — what the history
 * panel says a line came from — and deliberately not foreign keys: deleting a
 * thread must not delete the words that were typed into it, which are the
 * user's and outlive it. `text` is what was *typed*, before paste tokens are
 * expanded (composer.tsx expands at the last moment), so recalling a line puts
 * the same short token back in the box rather than the document behind it.
 */
export const composerHistory = pgTable(
  "composer_history",
  {
    id: text("id").primaryKey(),
    /** The prompt as it was typed. Never empty — an attachment-only send has
        nothing to recall and is not recorded. */
    text: text("text").notNull(),
    /** Where it was sent from, for the panel's subtitle. Null once nothing
        knows (a send from a surface with no thread). */
    sessionId: text("session_id"),
    /** Snapshotted like `notifications.threadTitle`, so a line stays
        intelligible after its thread is deleted. */
    threadTitle: text("thread_title"),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
  },
  (t) => [
    index("composer_history_created").on(t.createdAt),
    /** The newest row carrying a given text — what the insert reads to collapse
        a repeat instead of writing it twice. */
    index("composer_history_text").on(t.text),
  ],
);

/**
 * The `!` lines this harness has run in a project, and how often — what the
 * composer's `!` completer offers first (`shell-history.ts`).
 *
 * A tally, not a log: one row per (project, line), bumped on every run, so
 * "most used" is an ordering rather than a scan of a history. Every distinct
 * line is retained. That is also why it is not `composer_history` — a prompt
 * history recalls *when* you said something, this one answers *what you keep
 * running here*.
 *
 * Server-side and per project, unlike the drafts: the line you build with is
 * a property of the workspace, so the phone offers what the desktop ran. The
 * project reference cascades, because a line has no meaning without the
 * directory it ran in.
 */
export const shellHistory = pgTable(
  "shell_history",
  {
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** The command as typed, after the `!` and trimmed. */
    line: text("line").notNull(),
    count: bigint("count", { mode: "number" }).notNull().default(1),
    /** Epoch ms of the last run, used to break ties in the suggestion order. */
    lastAt: bigint("last_at", { mode: "number" }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.line] }),
    index("shell_history_project").on(t.projectId, t.count),
  ],
);

export const pushTokens = pgTable("push_tokens", {
  token: text("token").primaryKey(),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
  /** An Android app that draws the live card (`live-card.ts`). Never a browser:
      its worker shows every push it gets as a notification of its own. */
  live: boolean("live").notNull().default(false),
});

/**
 * The harness's own saved notification (`notifications.ts`), the durable inbox
 * the client's notification pill reads. The four things the server already
 * surfaces to a device as FCM push — a turn finished, a turn failed, the agent
 * wants permission, the agent asked a question — are recorded here too, so a
 * client sees them even when FCM is not configured and after the push was
 * dismissed. Read/unread is device-independent (it is "has anyone looked at
 * this"), and `read` is set on the user's behalf by `markRead`.
 *
 * Fields are snapshotted (`title`, `body`, `threadTitle`) the way
 * `web_search_usage` names are, so a notification stays intelligible after a
 * thread is deleted. `session_id` is a plain id for navigation, not a foreign
 * key: nothing here should take a thread down with it.
 */
export const notifications = pgTable(
  "notifications",
  {
    id: text("id").primaryKey(),
    /** One of the kinds `notifications.ts` knows how to label and draw. Spelled
        as an enum here rather than bare text so the one place that has to agree
        with it — the backup bundle's row schema — is checked by the compiler
        instead of at import time, where a bad kind is a rolled-back restore. */
    kind: text("kind", { enum: ["permission", "question", "turn_finished", "turn_failed", "signal", "report", "inbox_answer", "inbox_blocker"] }).notNull(),
    /** Who raised it — the polymorphic half: `thread` (a session event, keyed by
        `sessionId`), `signal` (a Notify step or an ask, keyed by `ref`),
        `report` (one durable row per report key, rewritten in place) or `inbox`
        (an answer or a blocker from a thread's own feed, `thread_inbox`). A new
        producer is a new source and its own `ref` shape, never a new table. */
    source: text("source", { enum: ["thread", "signal", "report", "inbox"] }).notNull().default("thread"),
    /** How loud: drawn as the row's state and what decides a push for a source
        that pushes by level. Null for the thread kinds, which say it by kind. */
    level: text("level", { enum: ["info", "warn", "error"] }),
    /** The notice's own headline when it has one (a signal's Notify title); a
        thread notice is headed by its thread's title instead. */
    title: text("title"),
    /** The thread the notice is about — what a click navigates to. Null for a
        notice with no thread (a signal's). */
    sessionId: text("session_id"),
    threadTitle: text("thread_title"),
    /** The notice's own line — the error message, the tool wanting permission. */
    body: text("body"),
    /** Where a non-thread notice links, by source — `signal`: `{ signalId,
        signalName, runId, nodeId, askId?, dryRun? }`. What a click opens. */
    ref: jsonb("ref").$type<NotificationRef>(),
    /** The producer's own payload, carried as written (a Notify step's Data). */
    data: jsonb("data"),
    /** 1 once a client has marked it read; unread is what the pill counts. */
    read: boolean("read").notNull().default(false),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
  },
  (t) => [
    index("notifications_created").on(t.createdAt),
    index("notifications_unread").on(t.read, t.createdAt),
    index("notifications_source").on(t.source, t.createdAt),
    /* One report row per key: the upsert (addOrUpdateReport) conflicts on this
       expression, so the key lives in `ref.reportKey` and nowhere else. */
    uniqueIndex("notifications_report_key")
      .on(sql`(${t.ref}->>'reportKey')`)
      .where(sql`${t.source} = 'report'`),
  ],
);

/**
 * What a profile's agent answered when we asked it what it can be configured
 * with (see probe.ts). Cached because the only way to ask is to spawn the agent
 * and throw it away, and the answer changes only when the agent or the cwd does.
 */
export const agentOptions = pgTable("agent_options", {
  /** `profileId:agentId:cwd` — cwd is in the key because it changes the answer. */
  key: text("key").primaryKey(),
  options: jsonb("options").$type<unknown>().notNull(),
  probedAt: bigint("probed_at", { mode: "number" }).notNull(),
});

/**
 * The last subscription-quota answer for a (profile, agent) pair — see quota.ts.
 *
 * Cached for the same reason `agent_options` is: asking means spawning a process
 * and throwing it away, and several tabs plus the composer popover all want the
 * same number. Unlike that one it *expires* (QUOTA_TTL_MS) rather than being
 * keyed by everything that could change it — a quota moves on its own, with no
 * local event to invalidate it. No cwd in the key: quota is account-level and
 * the same in every directory.
 *
 * Derived state, so it is deliberately not in a backup (backup.ts says the same
 * of the probe cache): a bundle restored onto another machine would be carrying
 * a stale reading of an account it may not even be logged into.
 */
export const agentQuota = pgTable("agent_quota", {
  /** `profileId:agentId`. */
  key: text("key").primaryKey(),
  snapshot: jsonb("snapshot").$type<unknown>().notNull(),
  fetchedAt: bigint("fetched_at", { mode: "number" }).notNull(),
});

/**
 * A thread's queued prompts: what the user typed while a turn was running,
 * sent — combined into ONE prompt — when that turn ends cleanly. Server-owned
 * because a tab closing must not lose a
 * message, and the turn end that drains it happens whether or not a browser is
 * attached. A table rather than a JSON column on `sessions`, because
 * `persist()` rewrites that whole row on every title sniff and model change and
 * would race the queue, and edit/remove/"send this one" are row operations.
 * Ordered by `position` (monotonic per session, like session_events.seq).
 */
export const sessionQueue = pgTable(
  "session_queue",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    text: text("text").notNull(),
    /** The attachments this queued message carries, as a JSON array of
        `attachments.id`. A queued message with an image has to survive a tab
        closing and a server restart like every other queued message, and the
        bytes are already on disk under a row — the queue only needs the
        pointer. Null for every row written before attachments existed, which
        is what makes this a pure add. */
    attachmentIds: jsonb("attachment_ids").$type<string[]>(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
  },
  (t) => [index("session_queue_order").on(t.sessionId, t.position)],
);

/** What an entry of a thread's inbox is. `question` is a person's; the rest are the agent's. */
export type InboxEntryKind = "decision" | "finding" | "milestone" | "blocker" | "answer" | "question";

/**
 * A thread's own inbox (`thread-inbox.ts`): what its agent posted while it
 * worked and what a person asked, whole. It goes with the thread. The answers
 * and blockers among these are also raised in `notifications`; the rest never are.
 */
export const threadInbox = pgTable(
  "thread_inbox",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["decision", "finding", "milestone", "blocker", "answer", "question"] }).$type<InboxEntryKind>().notNull(),
    text: text("text").notNull(),
    /** The entry of the same thread this one replies to. */
    replyTo: text("reply_to"),
    /** Who posted it, as the harness names them; null is a person at the app. */
    author: text("author"),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
  },
  (t) => [index("thread_inbox_session").on(t.sessionId, t.createdAt)],
);

/**
 * What a turn did to the project's working tree — as git saw it, not as the
 * agent reported it.
 *
 * Two tree objects are written into the repository's object store around each
 * turn (`git.snapshotTree`: the whole worktree, untracked files included, via
 * a scratch index that never touches the real one). `start_tree` is taken on
 * `turn_started`, `end_tree` on `turn_ended`, and `files` is the diff between
 * them summarised once so the transcript can draw "3 files changed" without
 * running git per row. A `sed` in a shell, a script the agent ran and an edit
 * tool all land here the same way, which is the point: the transcript's tool
 * calls only know about the edits a tool declared. The review panel reads the
 * hunks live from the two trees (or from `start_tree` to the worktree while
 * the turn is still running). Dangling trees are gc'd by git eventually, and
 * a turn whose trees are gone reads as "unavailable", never as a crash.
 */
export const sessionTurnChanges = pgTable(
  "session_turn_changes",
  {
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    turnId: text("turn_id").notNull(),
    startTree: text("start_tree"),
    endTree: text("end_tree"),
    files: jsonb("files").$type<ChangedFile[]>().notNull(),
    startedAt: bigint("started_at", { mode: "number" }).notNull(),
    endedAt: bigint("ended_at", { mode: "number" }),
  },
  (t) => [primaryKey({ columns: [t.sessionId, t.turnId] })],
);

/** One entry of `session_turn_changes.files` (protocol.ts re-exports it). */
export interface ChangedFile {
  /** Repo-relative, POSIX. For a rename, the new name. */
  path: string;
  from?: string;
  status: "added" | "modified" | "deleted" | "renamed";
  additions: number;
  deletions: number;
  binary: boolean;
  /** Set only when another thread had a turn running in the same repository
      while this path was written (turn-changes.ts, `annotate`): the window
      cannot say which of them wrote it. Absent = nobody else was working. */
  shared?: string[];
}

/**
 * An uploaded file, waiting to be — or already — referenced by a prompt.
 *
 * Bytes live once on disk at `data/attachments/<id>`; this row is everything
 * else anybody needs (`AttachmentRef` in protocol.ts is a strict subset of it).
 * Nothing that travels — the journal, the queue row, the client store — carries
 * the bytes: a 6MB base64 image journaled into `session_events` is a frame held
 * whole as a string on both ends of every replay, forever, of a thread whose
 * transcript is otherwise a few hundred bytes per event.
 *
 * `session_id` is **not** a foreign key, for the reason `sessions.parent_session_id`
 * is not: a row is created before any session exists (threads start as drafts
 * and `POST /api/sessions` is deliberately not called until the first message,
 * so an upload route scoped to a session id would 404 on exactly the composer
 * that needs it most), and an SQL cascade would take the file's row out from
 * under the manager that still owns the bytes on disk. `softDelete`/`purge`
 * delete the rows and the files by hand.
 *
 * So an attachment is owned by nobody at upload time and **claimed** by the
 * prompt that references it; unclaimed rows are swept after a day, because an
 * upload whose prompt was never sent is a draft the user abandoned and keeping
 * it forever is a disk leak with no reader.
 *
 * `sha256` has a reader: `POST /api/attachments` is idempotent on content, so a
 * retry after a failed upload is free and the same screenshot dropped into five
 * threads costs one file. Rows stay one per claim — a claim is a thread's, a
 * file is content's — so the sweep deletes bytes only when no row still
 * references that hash.
 */
export const attachments = pgTable(
  "attachments",
  {
    /** Client-minted UUID, like a session id. */
    id: text("id").primaryKey(),
    /** NULL until claimed by a prompt. Not a foreign key — see above. */
    sessionId: text("session_id"),
    /** The user's filename, for display only — never used as a path. */
    name: text("name").notNull(),
    mimeType: text("mime_type").notNull(),
    size: integer("size").notNull(),
    sha256: text("sha256").notNull(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    claimedAt: bigint("claimed_at", { mode: "number" }),
  },
  (t) => [index("attachments_session").on(t.sessionId), index("attachments_sha").on(t.sha256)],
);

/**
 * The file library: a tree of folders and files, Drive-shaped.
 *
 * One table for both kinds. `parent_id` NULL is the root; a folder is a row
 * with `kind = "folder"` and no bytes, a file has `provider` + `key` naming
 * where its bytes live (`storage/`: local by default, anything that implements
 * `StorageProvider` beside it). `mime_type` is recorded on both — a folder's is
 * the conventional `inode/directory`, so a listing sorts and filters on one
 * column.
 *
 * **No foreign key on `parent_id`**, like `tasks.parent_id`: deleting a folder
 * is a recursive walk by hand (`files.ts`), because the bytes behind each file
 * must be released through *its* provider, which no SQL cascade can call.
 * `(parent_id, name)` is unique in practice — `files.ts` enforces it by
 * renaming a collision `name (2).ext` — but is not an index constraint, since a
 * NULL parent would not collide in one.
 */
export const files = pgTable(
  "files",
  {
    id: text("id").primaryKey(),
    /** NULL is the root. */
    parentId: text("parent_id"),
    kind: text("kind").$type<"folder" | "file">().notNull(),
    name: text("name").notNull(),
    mimeType: text("mime_type").notNull(),
    size: bigint("size", { mode: "number" }).notNull().default(0),
    /** Content hash — what makes a re-upload of the same bytes free. */
    sha256: text("sha256"),
    /** Which `StorageProvider` holds the bytes; null for a folder. */
    provider: text("provider"),
    /** The provider's own address for them. Opaque to everything else. */
    key: text("key"),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (t) => [index("files_parent").on(t.parentId), index("files_sha").on(t.sha256)],
);

/**
 * One-row bookkeeping for the boot-time backfill of the search index
 * (`search.ts`), keyed so a future index rebuild can add its own marker. The
 * FTS5 table it tracks is not here — drizzle cannot model a virtual table —
 * and is created by `db/index.ts` at boot instead.
 */
export const searchMeta = pgTable("search_meta", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

/* ── Tasks ──
 * A Jira/ClickUp-shaped task workspace: a board is a project of work with its
 * own key, columns, sprints, saved views and custom fields; a task is one
 * numbered item on it with a type, an optional parent (epic or task), a
 * checklist, comments, an activity log and links to other tasks.
 *
 * No foreign keys anywhere in this group, on purpose: an SQL cascade would
 * take a board's tasks with it silently, and deleting a column has to be a
 * *decision* (where do its tasks go?) rather than a delete. `boards.ts` and
 * `tasks-board.ts` cascade by hand, in one transaction, so every one of those
 * decisions is written down. Every column added since the first cut has a
 * default, so the change is a pure additive push with no data rewrite.
 */

/** A custom field a board declares; a task stores its value in `tasks.custom`
    keyed by the field's id. `options` is only read for `select`. */
export interface CustomFieldDef {
  id: string;
  name: string;
  type: "text" | "number" | "select" | "date" | "checkbox" | "url";
  options?: string[];
}

/** One checklist item on a task. */
export interface ChecklistItem {
  id: string;
  text: string;
  done: boolean;
  /** pending | in_progress | completed — the plan's three states
      (`plan-board.ts`). `done` is always `status === "completed"` when this is
      set; absent on rows written before it existed, which read as `done`. */
  status?: ChecklistStatus;
  /** Set on a sub-step: the id of the item it belongs to, which comes before it
      in the list and has no parent itself. */
  parentId?: string;
}

export type ChecklistStatus = "pending" | "in_progress" | "completed";

/**
 * A board — one project of work, owning its columns, sprints, lists and views.
 *
 * `key` is the prefix of every task key on it (`DAE-42`); `nextNumber` is the
 * counter that mints the number, bumped inside the create transaction so two
 * creates can never share one. `projectId` is a pointer at `projects.id` and
 * nothing more — a project's deletion leaves the board standing, unlinked.
 */
export const boards = pgTable(
  "boards",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    /** Uppercase 2–6 letter prefix of task keys. */
    key: text("key").notNull().default("TASK"),
    description: text("description"),
    /** → `projects.id`, or null for a board that belongs to no project. */
    projectId: text("project_id"),
    /** Palette token (`boards.ts: BOARD_COLORS`); null = neutral. */
    color: text("color"),
    /** Position in the board switcher. */
    order: integer("order").notNull().default(0),
    /** Per-board task counter — the next task gets this number. */
    nextNumber: integer("next_number").notNull().default(1),
    /** Field definitions a task on this board may carry values for. */
    customFields: jsonb("custom_fields")
      .$type<CustomFieldDef[]>()
      .notNull()
      .default([]),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (t) => [index("boards_order").on(t.order)],
);

/**
 * One column on one board: a *row*, not a union member.
 *
 * This is what makes a status addable. It used to be a four-value enum repeated
 * in six places (this column, the zod schemas, the backup row, the client's
 * copy, and twice more inside the kanban's drag handlers), so "add a status"
 * meant editing every one of them and a schema push besides. A status is now a
 * row with a name the user picks, and `tasks.status_id` points at it.
 *
 * `category` is what the harness knows about a column beyond its name: a task
 * entering a `done` column is completed (its `completedAt` is stamped), and a
 * sprint's burndown counts by it. `wipLimit` is advisory — the board shows a
 * column over it, nothing refuses the move.
 *
 * The default board's four statuses are seeded with their *legacy slugs* as ids
 * (`todo`, `in_progress`, `blocked`, `done`) — which is the whole migration:
 * every task written before boards existed already holds one of those strings
 * in `status`, so the column changes meaning without a single row being
 * rewritten. Ids minted after that are UUIDs.
 */
export const boardStatuses = pgTable(
  "board_statuses",
  {
    id: text("id").primaryKey(),
    boardId: text("board_id").notNull(),
    name: text("name").notNull(),
    /** Palette token (`boards.ts: STATUS_COLORS`); null = neutral. */
    color: text("color"),
    category: text("category", { enum: ["todo", "in_progress", "done"] })
      .notNull()
      .default("todo"),
    /** Work-in-progress limit; null = none. */
    wipLimit: integer("wip_limit"),
    /** Left-to-right position on the board. */
    order: integer("order").notNull().default(0),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (t) => [index("board_statuses_board_order").on(t.boardId, t.order)],
);

/**
 * A sprint: a named, dated window of a board's work. `state` moves
 * planned → active → closed; a board has at most one active sprint, and closing
 * one moves its unfinished tasks to wherever the closer said (backlog or the
 * next sprint) — `boards.ts: completeSprint`.
 */
export const sprints = pgTable(
  "sprints",
  {
    id: text("id").primaryKey(),
    boardId: text("board_id").notNull(),
    name: text("name").notNull(),
    goal: text("goal"),
    startAt: bigint("start_at", { mode: "number" }),
    endAt: bigint("end_at", { mode: "number" }),
    state: text("state", { enum: ["planned", "active", "closed"] })
      .notNull()
      .default("planned"),
    order: integer("order").notNull().default(0),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (t) => [index("sprints_board_order").on(t.boardId, t.order)],
);

/** What a saved view remembers: which layout, and the filter/group/sort the
    page was showing when it was saved. Free-form so a new filter is not a
    schema push; the client validates what it reads. */
export interface BoardViewConfig {
  filters?: Record<string, unknown>;
  groupBy?: string;
  sortBy?: string;
  sortDir?: "asc" | "desc";
  /** Table view: which columns, in order. */
  columns?: string[];
}

/** A saved view on a board — a layout plus the filters it was saved with. */
export const boardViews = pgTable(
  "board_views",
  {
    id: text("id").primaryKey(),
    boardId: text("board_id").notNull(),
    name: text("name").notNull(),
    kind: text("kind", { enum: ["board", "list", "table", "calendar", "timeline"] })
      .notNull()
      .default("board"),
    config: jsonb("config").$type<BoardViewConfig>().notNull().default({}),
    order: integer("order").notNull().default(0),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (t) => [index("board_views_board_order").on(t.boardId, t.order)],
);

/**
 * A list within a board — the ClickUp-style grouping between a board and its
 * tasks. A board owns many lists; a task optionally belongs to one. Lists
 * provide the collapsible sections that list view draws and that the board
 * rail shows as a tree under each board. Null listId = "unlisted" (backlog).
 */
export const boardLists = pgTable(
  "board_lists",
  {
    id: text("id").primaryKey(),
    boardId: text("board_id").notNull(),
    name: text("name").notNull(),
    color: text("color"),
    order: integer("order").notNull().default(0),
    /** An optional folder/group heading above this list. */
    group: text("group"),
    collapsed: boolean("collapsed").notNull().default(false),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (t) => [index("board_lists_board_order").on(t.boardId, t.order)],
);

/**
 * A task on a board.
 *
 * Standalone: a genuinely top-level resource, not scoped to a session or
 * agent. `boardId` and `statusId` are the two halves of a task's position:
 * which board it is on, and which of *that board's* columns it sits in. Both
 * keep their original column names (`board`, `status`) — the values already
 * stored there are exactly the ids the seed mints.
 *
 * `number` with the board's `key` is the task's human key. `parentId` makes
 * the tree: an epic's children, or a task's subtasks — one column, read either
 * way by the parent's `type`. `completedAt` is stamped when the task enters a
 * `done`-category column and cleared when it leaves one.
 */
export const tasks = pgTable(
  "tasks",
  {
    id: text("id").primaryKey(),
    /** → `boards.id`. Column name predates the table. */
    boardId: text("board").notNull().default("default"),
    /** → `board_lists.id`; null = unlisted (backlog). */
    listId: text("list_id"),
    /** Per-board sequence; null on rows written before keys existed (backfilled at
        boot). Nullable on purpose, like `archived`: drizzle-kit reads a NOT NULL
        column whose default is `0`/`false` as having no default and plans a
        `delete from tasks` before adding it to a populated table — a nullable
        column is a plain ALTER with no data-loss path. */
    number: integer("number"),
    type: text("type", { enum: ["task", "bug", "story", "epic"] })
      .notNull()
      .default("task"),
    title: text("title").notNull(),
    /** Markdown body; null = none. */
    description: text("description"),
    /** → `board_statuses.id`, always one belonging to `boardId`. */
    statusId: text("status").notNull().default("todo"),
    priority: text("priority", { enum: ["lowest", "low", "medium", "high", "urgent"] })
      .notNull()
      .default("medium"),
    /** Free text tag names, stored as a JSON string-array. */
    labels: jsonb("labels").$type<string[]>().notNull().default([]),
    /** Legacy single assignee; kept for backward compatibility. */
    assignee: text("assignee"),
    /** ClickUp-style multi-assignee list; `assignee` is the first entry. */
    assignees: jsonb("assignees").$type<string[]>().notNull().default([]),
    /** → `tasks.id` of the epic or parent task; null = top level. */
    parentId: text("parent_id"),
    /** → `sprints.id`; null = backlog. */
    sprintId: text("sprint_id"),
    /** Story points / effort estimate; null = unestimated. */
    estimate: integer("estimate"),
    /** Time estimate in minutes; null = none. */
    timeEstimate: integer("time_estimate"),
    /** Time tracked in minutes; null = none. Updated by the timer widget. */
    timeTracked: integer("time_tracked"),
    /** Epoch ms planned start; null = none. Timeline draws start→due. */
    startAt: bigint("start_at", { mode: "number" }),
    /** Epoch ms due timestamp; null = no due date. */
    dueAt: bigint("due_at", { mode: "number" }),
    /** Epoch ms the task entered a done column; null = open. */
    completedAt: bigint("completed_at", { mode: "number" }),
    /** Archived tasks are hidden from every view unless asked for. Null reads
        as false — see `number` for why it is nullable. */
    archived: boolean("archived"),
    checklist: jsonb("checklist").$type<ChecklistItem[]>().notNull().default([]),
    /** Custom field values keyed by `CustomFieldDef.id`. */
    custom: jsonb("custom").$type<Record<string, unknown>>().notNull().default({}),
    /** Sticky note for within-column ordering on the kanban. */
    note: text("note"),
    /** Position within the column, for a stable manual order. */
    order: integer("order").notNull().default(0),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (t) => [
    index("tasks_board_order").on(t.boardId, t.statusId, t.order),
    index("tasks_board_number").on(t.boardId, t.number),
    index("tasks_parent").on(t.parentId),
    index("tasks_list").on(t.listId),
  ],
);

/** A comment on a task. `author` is free text, like `assignee`. */
export const taskComments = pgTable(
  "task_comments",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id").notNull(),
    body: text("body").notNull(),
    author: text("author"),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (t) => [index("task_comments_task").on(t.taskId, t.createdAt)],
);

/**
 * One field change on a task. Written by `updateTask` for every field that
 * actually changed, plus `created`, `commented`, `linked` and `archived`
 * markers, so the detail panel can show a history without diffing rows.
 */
export const taskActivity = pgTable(
  "task_activity",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id").notNull(),
    at: bigint("at", { mode: "number" }).notNull(),
    field: text("field").notNull(),
    from: jsonb("from").$type<unknown>(),
    to: jsonb("to").$type<unknown>(),
    /** Who made the change when it was not the person at the board — an
        agent's thread, named by the harness loopback. Null = the UI. */
    actor: text("actor"),
  },
  (t) => [index("task_activity_task").on(t.taskId, t.at)],
);

/** A directed relation between two tasks: `from` blocks / relates to /
    duplicates `to`. `relates` is read symmetrically. */
export const taskLinks = pgTable(
  "task_links",
  {
    id: text("id").primaryKey(),
    fromId: text("from_id").notNull(),
    toId: text("to_id").notNull(),
    kind: text("kind", { enum: ["blocks", "relates", "duplicates"] })
      .notNull()
      .default("relates"),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
  },
  (t) => [index("task_links_from").on(t.fromId), index("task_links_to").on(t.toId)],
);

/**
 * What a new server needs to ADOPT an agent process that outlived the old one
 * (`adopt-state.ts`): the `initialize` answer it must not ask again, the JSON-RPC
 * request counter it must not reuse, how much of the process's output was
 * consumed, and the `session/prompt` requests still unanswered. The prompts
 * live here rather than as columns on `sessions` because a shared process
 * carries several sessions and the row dies with its process — nothing to
 * clean up on the thread side. No foreign keys: the host id is the sandbox's.
 */
export const agentProcesses = pgTable("agent_processes", {
  hostId: text("host_id").primaryKey(),
  /** `AcpPool.key` of a shared process, null for one of its own. */
  poolKey: text("pool_key"),
  agentId: text("agent_id").notNull(),
  initResult: jsonb("init_result").$type<acp.InitializeResponse>().notNull(),
  /** The next wire request id (every id below it may still be answered). */
  nextRequestId: integer("next_request_id").notNull().default(0),
  /** Output frames consumed so far — the offset an `attach` resumes from. */
  outputOffset: bigint("output_offset", { mode: "number" }).notNull().default(0),
  prompts: jsonb("prompts")
    .$type<{ acpSessionId: string; requestId: number; turnId: string }[]>()
    .notNull()
    .default(sql`'[]'::jsonb`),
  /** Permission/elicitation requests the agent is blocked on, whole frames
      (`WireLedger.requests`) — re-injected on adopt. */
  pendingRequests: jsonb("pending_requests")
    .$type<unknown[]>()
    .notNull()
    .default(sql`'[]'::jsonb`),
  /** One entry per session a bridge holds on the process (`SavedSession`): its
      thread, modes, config options, hold and goal — what an adopt rebuilds the
      bridge from instead of sending `session/resume` at a live session. Empty
      on a row written before the column existed. */
  sessions: jsonb("sessions")
    .$type<SavedSession[]>()
    .notNull()
    .default(sql`'[]'::jsonb`),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
});

/* ─── Signals ─────────────────────────────────────────────────────────────────
 *
 * Durable, event-driven automations per subject (`server/src/signals/`, plan
 * `docs/plans/signals.md`), ported from the mawared workflow engine. A signal
 * is a versioned graph; a run (`signal_instances`) is one subject working
 * through it, parked in Postgres while it waits. Everything that reaches a run
 * goes through its inbox (`signal_mailbox`); each drive holds a fenced lease
 * (`locked_by`), so a run is never advanced from a stale copy.
 *
 * Text ids throughout (ulid-like, time-ordered) where mawared used integer
 * identities, so a backup merge never collides, and bigint epoch ms where it
 * mixed in `timestamp` columns.
 */

export type SignalStatusColumn = "draft" | "active" | "paused" | "dry_run" | "draining";

export const signals = pgTable(
  "signals",
  {
    id: text("id").primaryKey(),
    /** Stable handle: subflows, webhooks and templates name a signal by it. */
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    /** Markdown write-up for the About tab. */
    details: text("details").notNull().default(""),
    status: text("status", { enum: ["draft", "active", "paused", "dry_run", "draining"] })
      .$type<SignalStatusColumn>()
      .notNull()
      .default("draft"),
    /** The editable graph; published copies live in signal_versions. */
    draft: jsonb("draft").$type<Record<string, unknown>>().notNull(),
    /** Draft settings; runs read their version's. */
    settings: jsonb("settings").$type<Record<string, unknown>>().notNull().default({}),
    activeVersionId: text("active_version_id"),
    /**
     * Where its `agent.run` threads live. The pair is each step's own
     * (`agent.run` config), else this project's default pair.
     * Not a foreign key: a deleted project must leave a signal the UI can say that about.
     */
    projectId: text("project_id").notNull(),
    /** How the threads it spawns answer the agent (autonomy.ts). */
    autonomy: jsonb("autonomy").$type<AutonomyPolicy>().notNull(),
    /** One run whose Agent turns all completed under the forced-ask dry policy: what opens blanket `allow`. */
    dryRunCompleted: boolean("dry_run_completed").notNull().default(false),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (t) => [uniqueIndex("signals_slug").on(t.slug), index("signals_project").on(t.projectId)],
);

export type SignalRow = typeof signals.$inferSelect;

export const signalVersions = pgTable(
  "signal_versions",
  {
    id: text("id").primaryKey(),
    signalId: text("signal_id")
      .notNull()
      .references(() => signals.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    definition: jsonb("definition").$type<Record<string, unknown>>().notNull(),
    /** Settings published with the version: its runs read these as settings.*. */
    settings: jsonb("settings").$type<Record<string, unknown>>().notNull().default({}),
    note: text("note").notNull().default(""),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
  },
  (t) => [uniqueIndex("signal_versions_signal_version").on(t.signalId, t.version)],
);

/**
 * Saved simulation scenarios: the input and per-step overrides the builder's
 * Simulate panel runs the draft with, kept per signal so a case can be picked
 * again instead of retyped. Written by hand or drafted by the AI helper.
 */
export const signalSimulations = pgTable(
  "signal_simulations",
  {
    id: text("id").primaryKey(),
    signalId: text("signal_id")
      .notNull()
      .references(() => signals.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    /** What the run starts with (input.*). */
    input: jsonb("input").$type<unknown>(),
    /** Per-step scripts by node id: the simulation script's `nodes` (results, visits). */
    overrides: jsonb("overrides").$type<Record<string, unknown>>().notNull().default({}),
    /** How the run starts and what reaches it: startAt, subject, state, entry, startEvent, maxDays, events. Null: start now with the input. */
    setup: jsonb("setup").$type<Record<string, unknown> | null>(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (t) => [index("signal_simulations_signal").on(t.signalId)],
);

export type SignalSimulationRow = typeof signalSimulations.$inferSelect;

/**
 * What a simulation produced, kept so it can be opened again: the builder's
 * Simulate panel saves each run of the draft here and the Runs panel lists them
 * beside real runs, flagged as simulations. Never an instance: nothing in it
 * ran, so it has no row in signal_instances and no schedule. The scenario is a
 * pointer by id and name, not a foreign key, so deleting the scenario leaves
 * what it once produced.
 */
export const signalSimulationRuns = pgTable(
  "signal_simulation_runs",
  {
    id: text("id").primaryKey(),
    signalId: text("signal_id")
      .notNull()
      .references(() => signals.id, { onDelete: "cascade" }),
    scenarioId: text("scenario_id"),
    /** The scenario's name when it ran; empty for a run of the editors as they stood. */
    scenarioName: text("scenario_name").notNull().default(""),
    /** The simulated instance's status, or "not_started" when no trigger took the event. */
    status: text("status").notNull(),
    /** How many steps it took, kept apart so a list never reads the result. */
    stepCount: integer("step_count").notNull().default(0),
    error: text("error"),
    /** The whole answer of `POST /simulate`, as the Simulate panel reads it. */
    result: jsonb("result").$type<Record<string, unknown>>().notNull(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
  },
  (t) => [index("signal_simulation_runs_signal").on(t.signalId, t.createdAt)],
);

export type SignalSimulationRunRow = typeof signalSimulationRuns.$inferSelect;

export const signalInstances = pgTable(
  "signal_instances",
  {
    id: text("id").primaryKey(),
    signalId: text("signal_id")
      .notNull()
      .references(() => signals.id, { onDelete: "cascade" }),
    versionId: text("version_id").notNull(),
    subjectType: text("subject_type").notNull(),
    subjectId: text("subject_id").notNull(),
    status: text("status").notNull(),
    currentNode: text("current_node"),
    state: jsonb("state").$type<Record<string, unknown>>().notNull().default({}),
    context: jsonb("context").$type<Record<string, unknown>>().notNull().default({}),
    wait: jsonb("wait").$type<Record<string, unknown> | null>(),
    waitKind: text("wait_kind"),
    waitEvent: text("wait_event"),
    waitKey: text("wait_key"),
    nextRunAt: bigint("next_run_at", { mode: "number" }),
    resource: text("resource"),
    priority: jsonb("priority"),
    queuedAt: bigint("queued_at", { mode: "number" }),
    error: text("error"),
    parentId: text("parent_id"),
    parentNodeId: text("parent_node_id"),
    /** At most one active exclusive run per (signal, subject): signal_instances_exclusive_idx. */
    exclusive: boolean("exclusive").notNull().default(false),
    lockedBy: text("locked_by"),
    lockedUntil: bigint("locked_until", { mode: "number" }),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
    completedAt: bigint("completed_at", { mode: "number" }),
  },
  (t) => [
    index("signal_instances_subject").on(t.subjectType, t.subjectId, t.status),
    index("signal_instances_signal_status").on(t.signalId, t.status),
    index("signal_instances_due").on(t.status, t.nextRunAt),
    index("signal_instances_event").on(t.waitEvent, t.waitKey),
    index("signal_instances_resource").on(t.resource, t.status),
    index("signal_instances_parent").on(t.parentId),
    uniqueIndex("signal_instances_exclusive_idx")
      .on(t.signalId, t.subjectType, t.subjectId)
      .where(sql`${t.exclusive} and ${t.status} in ('running', 'waiting')`),
  ],
);

/** A run's timeline: one row per step, wait and delivery (rows over 4 KB are truncated). */
export const signalEvents = pgTable(
  "signal_events",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    instanceId: text("instance_id").notNull(),
    signalId: text("signal_id").notNull(),
    nodeId: text("node_id"),
    type: text("type").notNull(),
    data: jsonb("data"),
    at: bigint("at", { mode: "number" }).notNull(),
  },
  (t) => [index("signal_events_instance").on(t.instanceId, t.id)],
);

/** A run's inbox: every event, cancel, goto and wake reaches a run here first. */
export const signalMailbox = pgTable(
  "signal_mailbox",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    instanceId: text("instance_id").notNull(),
    kind: text("kind").$type<"event" | "cancel" | "goto" | "wake" | "nudge" | "migrate">().notNull().default("event"),
    hold: text("hold").$type<"taken" | "none">().notNull().default("taken"),
    seen: boolean("seen").notNull().default(false),
    name: text("name").notNull(),
    key: text("key"),
    payload: jsonb("payload"),
    at: bigint("at", { mode: "number" }).notNull(),
  },
  (t) => [index("signal_mailbox_instance").on(t.instanceId, t.name, t.id)],
);

/** Timed jobs a run owns (reminders, retries, cadence items). */
export const signalSchedule = pgTable(
  "signal_schedule",
  {
    id: text("id").primaryKey(),
    instanceId: text("instance_id")
      .notNull()
      .references(() => signalInstances.id, { onDelete: "cascade" }),
    signalId: text("signal_id").notNull(),
    at: bigint("at", { mode: "number" }).notNull(),
    action: text("action").notNull(),
    data: jsonb("data"),
    key: text("key"),
    cancelOn: jsonb("cancel_on").$type<string[]>().notNull().default([]),
    source: text("source").$type<"signal" | "agent" | "user" | "api">().notNull().default("signal"),
    nodeId: text("node_id"),
    status: text("status").$type<"pending" | "done" | "cancelled" | "failed">().notNull().default("pending"),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    firedAt: bigint("fired_at", { mode: "number" }),
    cancelledAt: bigint("cancelled_at", { mode: "number" }),
    error: text("error"),
  },
  (t) => [index("signal_schedule_instance").on(t.instanceId, t.status, t.at), index("signal_schedule_due").on(t.status, t.at)],
);

/** Idempotent side effects: a write runs once per step visit. */
export const signalOutbox = pgTable("signal_outbox", {
  key: text("key").primaryKey(),
  instanceId: text("instance_id").notNull(),
  status: text("status").$type<"pending" | "done" | "failed">().notNull(),
  result: jsonb("result"),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
});

/** Capacity-limited things runs queue on (`signal:threads` caps live Agent turn threads). */
export const signalResources = pgTable("signal_resources", {
  name: text("name").primaryKey(),
  capacity: integer("capacity").notNull().default(1),
  paused: boolean("paused").notNull().default(false),
  description: text("description"),
});

export const signalResourceHolders = pgTable(
  "signal_resource_holders",
  {
    resource: text("resource").notNull(),
    instanceId: text("instance_id").notNull(),
    acquiredAt: bigint("acquired_at", { mode: "number" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.resource, t.instanceId] })],
);

export const signalCounters = pgTable("signal_counters", {
  key: text("key").primaryKey(),
  value: doublePrecision("value").notNull().default(0),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
});

/**
 * Per trigger: when a schedule or poll trigger last ran, the webhook
 * credential, and what a poll last saw per subject (its `revision`). The
 * credential lives here and never in the definition: a definition is backed
 * up, versioned and shown in the builder.
 */
export const signalTriggerState = pgTable(
  "signal_trigger_state",
  {
    signalId: text("signal_id")
      .notNull()
      .references(() => signals.id, { onDelete: "cascade" }),
    triggerId: text("trigger_id").notNull(),
    lastRunAt: bigint("last_run_at", { mode: "number" }),
    lastError: text("last_error"),
    /** sha-256 of a bearer token (shown once at mint). */
    tokenHash: text("token_hash"),
    /** An HMAC secret has to be held to verify a signature, so it is stored; never read back by a route. */
    hmacSecret: text("hmac_secret"),
    secretCreatedAt: bigint("secret_created_at", { mode: "number" }),
    /** Poll dedup: subject key -> the last revision seen. */
    seen: jsonb("seen").$type<Record<string, string>>().notNull().default({}),
  },
  (t) => [primaryKey({ columns: [t.signalId, t.triggerId] })],
);

/** A person's approval or form (the `ask` step). Answered on Signals > Asks. */
export const signalAsks = pgTable(
  "signal_asks",
  {
    id: text("id").primaryKey(),
    instanceId: text("instance_id").notNull(),
    signalId: text("signal_id").notNull(),
    nodeId: text("node_id").notNull(),
    kind: text("kind").$type<"approval" | "form">().notNull(),
    title: text("title").notNull(),
    body: text("body").notNull().default(""),
    fields: jsonb("fields").$type<unknown[]>().notNull().default([]),
    outcomes: jsonb("outcomes").$type<string[]>().notNull().default([]),
    assignee: text("assignee"),
    data: jsonb("data"),
    status: text("status").$type<"open" | "done" | "cancelled" | "expired">().notNull().default("open"),
    outcome: text("outcome"),
    values: jsonb("values"),
    completedBy: text("completed_by"),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    dueAt: bigint("due_at", { mode: "number" }),
    completedAt: bigint("completed_at", { mode: "number" }),
  },
  (t) => [index("signal_asks_status").on(t.status, t.createdAt), index("signal_asks_instance").on(t.instanceId)],
);

/** Every event raised (platform, signal, API) and what it reached. */
export const signalEventLog = pgTable(
  "signal_event_log",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    name: text("name").notNull(),
    source: text("source").$type<"system" | "signal" | "api">().notNull(),
    /** Where exactly it came from: "thread.turn_ended", "pr-review/notify", "api". */
    origin: text("origin"),
    key: text("key"),
    subjectType: text("subject_type"),
    subjectId: text("subject_id"),
    payload: jsonb("payload"),
    signalId: text("signal_id"),
    instanceId: text("instance_id"),
    /** Runs the event resumed or interrupted. */
    delivered: jsonb("delivered").$type<string[]>().notNull().default([]),
    /** Runs an event trigger started. */
    started: jsonb("started").$type<string[]>().notNull().default([]),
    error: text("error"),
    at: bigint("at", { mode: "number" }).notNull(),
  },
  (t) => [
    index("signal_event_log_at").on(t.at),
    index("signal_event_log_name").on(t.name, t.id),
    index("signal_event_log_subject").on(t.subjectType, t.subjectId),
  ],
);

/**
 * The harness threads a run's Agent turn steps used, and the turn each one is
 * waiting on. What reconcile reads after a restart, and what the run page
 * links to. `session_id` is not a foreign key: the manager owns a thread's
 * teardown.
 */
export const signalThreads = pgTable(
  "signal_threads",
  {
    instanceId: text("instance_id").notNull(),
    nodeId: text("node_id").notNull(),
    sessionId: text("session_id").notNull(),
    /** The turn an operation waits on; null once it settled. */
    turnId: text("turn_id"),
    /** run = the run's own thread (continued by later Agent turns), new, or session. */
    mode: text("mode").$type<"run" | "new" | "session">().notNull(),
    /** The tags the step asked to put on the thread (`agent.run`'s `tags`),
        remembered here because a run-mode thread is continued without
        re-reading its step: the next run's tags must not silently drop the
        ones the first turn set. Null on rows from before the column existed. */
    tagIds: jsonb("tag_ids").$type<string[]>(),
    startedAt: bigint("started_at", { mode: "number" }).notNull(),
    settledAt: bigint("settled_at", { mode: "number" }),
  },
  (t) => [primaryKey({ columns: [t.instanceId, t.nodeId, t.sessionId] }), index("signal_threads_session").on(t.sessionId), index("signal_threads_turn").on(t.turnId)],
);

/** A signal's library links — the fourth owner `db/links.ts` predicted. */
export const signalMcpServers = pgTable(
  "signal_mcp_servers",
  {
    signalId: text("signal_id")
      .notNull()
      .references(() => signals.id, { onDelete: "cascade" }),
    mcpServerId: text("mcp_server_id")
      .notNull()
      .references(() => mcpServers.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.signalId, t.mcpServerId] })],
);

export const signalSkills = pgTable(
  "signal_skills",
  {
    signalId: text("signal_id")
      .notNull()
      .references(() => signals.id, { onDelete: "cascade" }),
    skillId: text("skill_id")
      .notNull()
      .references(() => skills.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.signalId, t.skillId] })],
);

export const signalCommands = pgTable(
  "signal_commands",
  {
    signalId: text("signal_id")
      .notNull()
      .references(() => signals.id, { onDelete: "cascade" }),
    commandId: text("command_id")
      .notNull()
      .references(() => commands.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.signalId, t.commandId] })],
);

/*
 * AI helper conversations (`server/src/helpers/`): the harness's own model
 * loop — the signal copilot, the form builder, the commit draft, the AI step —
 * never an agent thread. Nothing that reads `sessions` reads these: no
 * sidebar, no journal, no `/events`. `scope` groups a helper's conversations
 * (`signal:<id>`, `project:<id>`, `run:<instance>:<node>`) for listing and
 * retention; `signal_id` is the one scope that must go with its owner.
 */
export const helperSessions = pgTable(
  "helper_sessions",
  {
    id: text("id").primaryKey(),
    helper: text("helper").notNull(),
    scope: text("scope").notNull().default(""),
    signalId: text("signal_id").references(() => signals.id, { onDelete: "cascade" }),
    profileId: text("profile_id").notNull(),
    model: text("model").notNull(),
    title: text("title").notNull().default(""),
    /** What this conversation asks beyond its helper's definition — an AI step's own system prompt and answer schema — so a follow-up asks the same. */
    overrides: jsonb("overrides").$type<{ system?: string; output?: Record<string, unknown> }>().notNull().default({}),
    /** The run streaming right now, for a reload to resume; null when idle. */
    activeRunId: text("active_run_id"),
    /** A person sent a message after the first: exempt from pruning. */
    followedUp: boolean("followed_up").notNull().default(false),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (t) => [index("helper_sessions_scope").on(t.helper, t.scope, t.updatedAt), index("helper_sessions_signal").on(t.signalId)],
);

/** One UIMessage of a helper conversation, in order. A failed or cancelled turn writes no assistant row. */
export const helperMessages = pgTable(
  "helper_messages",
  {
    sessionId: text("session_id")
      .notNull()
      .references(() => helperSessions.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    id: text("id").notNull(),
    role: text("role").$type<"user" | "assistant">().notNull(),
    parts: jsonb("parts").$type<unknown[]>().notNull(),
    metadata: jsonb("metadata").$type<Record<string, unknown> | null>(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.sessionId, t.seq] })],
);
