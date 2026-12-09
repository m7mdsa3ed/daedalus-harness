import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { PROTOCOLS, type Protocol } from "./env.js";

/**
 * Where the `daedalus` CLI gets its provider from, without the harness.
 *
 * The harness configures this runtime through `DAEDALUS_AGENT_*` env written
 * from a profile at spawn. The CLI does the same thing by hand: it resolves a
 * provider (built in, overlaid by `~/.daedalus-agent/config.json`) into that
 * same env, and `readEnv` parses it — so there is one reader of every setting,
 * whichever door started the process. Precedence, lowest first: the built-in
 * provider, the config file, real `DAEDALUS_AGENT_*` env, the command line.
 */

/** One model's numbers: context window, max output tokens, input modalities —
    the tuple `DAEDALUS_AGENT_MODEL_WINDOWS` carries. */
export type ModelSpec = [contextWindow: number, maxOutputTokens: number, modalities?: string[]];

export interface ProviderConfig {
  baseUrl: string;
  /** Never built in: a key is a secret and the source is committed. Read from
      the config file, `DAEDALUS_AGENT_API_KEY`, or the provider's `apiKeyEnv`. */
  apiKey?: string;
  /** An env var the key may come from instead (e.g. `NINE_ROUTER_API_KEY`). */
  apiKeyEnv?: string;
  protocol: Protocol;
  defaultModel: string;
  /** The side-job model (titles, compaction). Absent: the session model. */
  smallModel?: string;
  /** Every model the session's model select offers, in order. */
  models: Record<string, ModelSpec>;
}

export interface CliConfig {
  /** The provider used when `--provider` names none. */
  provider: string;
  providers: Record<string, ProviderConfig>;
}

/* The 9router gateway this install runs on localhost, with the chat models of
   its harness profile (speech-to-text left out: it cannot run a turn). Anthropic
   messages, as the profile's link to this runtime says; the gateway answers
   chat completions too, and `protocol` in the config file switches it. */
const NINE_ROUTER: ProviderConfig = {
  baseUrl: "http://localhost:20128/v1",
  apiKeyEnv: "NINE_ROUTER_API_KEY",
  protocol: "anthropic",
  defaultModel: "cc/claude-opus-5-5",
  models: {
    "cc/claude-opus-5-5": [1000000, 128000, ["text", "image", "pdf"]],
    "cc/claude-sonnet-5-5": [1000000, 128000, ["text", "image", "pdf"]],
    "cc/claude-haiku-5-5": [1000000, 128000, ["text", "image", "pdf"]],
    "cc/claude-fable-5-2": [1000000, 128000, ["text", "image", "pdf"]],
    "cmc/gpt-6-luna": [1050000, 128000, ["text", "image", "pdf"]],
    "cmc/deepseek/deepseek-v4.1-flash": [1000000, 20000, ["text", "image"]],
    "cmc/deepseek/deepseek-v4.1-flash-fast": [1000000, 384000, ["text", "image"]],
    "cmc/z-ai/glm-5.3-flash": [1000000, 131072, ["text", "image", "video", "pdf"]],
    "ag/gemini-4-hydrogen-low": [1048576, 65536, ["text", "image", "video", "audio", "pdf"]],
    "oc/beam-free": [1048576, 131072, ["text"]],
    "oc/mimo-v2.6-flash-free": [200000, 32000, ["text", "image", "audio", "video"]],
    "oc/glm-5.3-flash-free": [200000, 32000, ["text", "image", "video", "pdf"]],
    "oc/deepseek-v4.1-flash-free": [200000, 32000, ["text", "image"]],
    "oc/jev-1.13-free": [200000, 64000, ["text"]],
    "oc/big-pickle": [200000, 32000, ["text"]],
    "openrouter/meta/muse-ember-1.1:free": [1048576, 524288, ["text", "image", "video", "pdf", "audio"]],
    "openrouter/nvidia/nemotron-3.5-super-vl:free": [1000000, 131072, ["text", "image", "video"]],
  },
};

export const BUILTIN_CONFIG: CliConfig = {
  provider: "9router",
  providers: { "9router": NINE_ROUTER },
};

export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.DAEDALUS_AGENT_HOME || join(homedir(), ".daedalus-agent");
  return join(home, "config.json");
}

/** A provider entry as the file may spell it: any field, all optional. A new
    provider must name at least `baseUrl` and a model, checked at resolve. */
type ProviderPatch = Partial<ProviderConfig>;

/**
 * The built-in config with the file laid over it. A provider the file names
 * that is also built in is merged field by field (so a file holding only
 * `{"providers":{"9router":{"apiKey":"..."}}}` keeps every model); `models`
 * replaces rather than merges, because a list someone wrote out is the list
 * they want offered. A missing file is the built-in config; an unreadable one
 * is an error, never a silent fallback to a provider the user did not pick.
 */
export function loadConfig(path: string = configPath()): CliConfig {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return BUILTIN_CONFIG;
    throw err;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`${path} is not valid JSON: ${(err as Error).message}`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${path} must hold a JSON object`);
  }
  const file = raw as { provider?: unknown; providers?: unknown };
  const providers: Record<string, ProviderPatch> = { ...BUILTIN_CONFIG.providers };
  if (file.providers !== undefined) {
    if (!file.providers || typeof file.providers !== "object" || Array.isArray(file.providers)) {
      throw new Error(`${path}: "providers" must be an object`);
    }
    for (const [name, patch] of Object.entries(file.providers as Record<string, unknown>)) {
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
        throw new Error(`${path}: provider "${name}" must be an object`);
      }
      providers[name] = { ...providers[name], ...(patch as ProviderPatch) };
    }
  }
  return {
    provider: typeof file.provider === "string" && file.provider ? file.provider : BUILTIN_CONFIG.provider,
    providers: providers as Record<string, ProviderConfig>,
  };
}

/** The named provider, checked whole — a file-added provider missing a field
    is said here, by name, rather than as a failed request mid-turn. */
export function resolveProvider(config: CliConfig, name: string = config.provider): ProviderConfig {
  const p = config.providers[name] as ProviderPatch | undefined;
  if (!p) {
    throw new Error(`unknown provider "${name}" (have: ${Object.keys(config.providers).join(", ")})`);
  }
  if (!p.baseUrl) throw new Error(`provider "${name}" has no baseUrl`);
  if (!p.protocol || !PROTOCOLS.includes(p.protocol)) {
    throw new Error(`provider "${name}" protocol must be one of: ${PROTOCOLS.join(", ")}`);
  }
  const models = p.models ?? {};
  if (!p.defaultModel && Object.keys(models).length === 0) {
    throw new Error(`provider "${name}" names no models`);
  }
  return {
    ...p,
    baseUrl: p.baseUrl,
    protocol: p.protocol,
    models,
    defaultModel: p.defaultModel || Object.keys(models)[0]!,
  };
}

/**
 * The `DAEDALUS_AGENT_*` env a provider stands for — exactly the keys the
 * harness writes from a profile — for `readEnv` to parse. Only keys with a
 * value are written, so a real env var of the same name (laid over this by
 * the caller) still wins, and an absent one keeps `readEnv`'s default.
 */
export function providerEnv(provider: ProviderConfig, model: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {
    DAEDALUS_AGENT_BASE_URL: provider.baseUrl,
    DAEDALUS_AGENT_PROTOCOL: provider.protocol,
    DAEDALUS_AGENT_MODEL: model,
    DAEDALUS_AGENT_MODELS: JSON.stringify(Object.keys(provider.models)),
    DAEDALUS_AGENT_MODEL_WINDOWS: JSON.stringify(provider.models),
  };
  const key = provider.apiKey || (provider.apiKeyEnv ? env[provider.apiKeyEnv] : undefined);
  if (key) out.DAEDALUS_AGENT_API_KEY = key;
  if (provider.smallModel) out.DAEDALUS_AGENT_SMALL_MODEL = provider.smallModel;
  const spec = provider.models[model];
  if (spec) {
    out.DAEDALUS_AGENT_CONTEXT_WINDOW = String(spec[0]);
    if (spec[1] > 0) out.DAEDALUS_AGENT_MAX_OUTPUT_TOKENS = String(spec[1]);
  }
  return out;
}
