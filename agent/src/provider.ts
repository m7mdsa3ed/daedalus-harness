import { createAnthropic } from "@ai-sdk/anthropic";
import { getModelCapabilities } from "@ai-sdk/anthropic/internal";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { wrapLanguageModel, type LanguageModel } from "ai";
import type { AgentEnv, Effort } from "./env.js";
import { fitImages } from "./images.js";
import type { SharedV4ProviderOptions } from "@ai-sdk/provider";

export type ModelFactory = (env: AgentEnv, modelId: string) => LanguageModel;

/* `createOpenAICompatible` derives its providerOptions key from this name, and
   anything under that key that is not a known option is spread into the
   /chat/completions body verbatim. It is how this runtime reaches fields the
   AI SDK has no setting for — `prompt_cache_key` among them — so the name is
   named once, here, and read from `turn.ts` rather than typed twice. */
export const PROVIDER_OPTIONS_KEY = "daedalus";

/* Two wire protocols, chosen by the profile's per-agent link
   (`DAEDALUS_AGENT_PROTOCOL`): OpenAI-compatible /chat/completions — what a
   gateway, a router or OpenAI itself serves — and Anthropic /messages. The API
   key falls back to a placeholder because some local gateways require the
   header to be present while ignoring its value. */
export const makeModel: ModelFactory = (env, modelId) =>
  wrapLanguageModel({
    model: wireModel(env, modelId),
    middleware: {
      specificationVersion: "v4",
      transformParams: async ({ params }) => ({ ...params, prompt: await fitImages(params.prompt) }),
    },
  });

function wireModel(env: AgentEnv, modelId: string) {
  if (env.protocol === "anthropic") {
    return createAnthropic({
      baseURL: env.baseUrl ?? "https://api.anthropic.com/v1",
      apiKey: env.apiKey ?? "daedalus",
    })(modelId);
  }
  return createOpenAICompatible({
    name: PROVIDER_OPTIONS_KEY,
    baseURL: env.baseUrl ?? "https://api.openai.com/v1",
    apiKey: env.apiKey ?? "daedalus",
    includeUsage: true,
  }).chatModel(modelId);
}

/* A prefix cache lives on the machine that built it, so a router free to pick
   a different backend per request answers a warm prompt from a cold one. The
   key is the affinity hint that keeps a thread's steps together: OpenAI routes
   on it explicitly, and a gateway that has never heard of it ignores an
   unknown body field. The session id — stable across every step of every turn,
   distinct between threads that share a model — is exactly the grain the cache
   is built at. Env-gated for the strict upstream that rejects what it cannot
   parse rather than ignoring it. */
export function cacheAffinity(env: AgentEnv, sessionId: string): SharedV4ProviderOptions | undefined {
  // `prompt_cache_key` is an OpenAI body field; Anthropic's messages API has none.
  if (!env.promptCacheKey || env.protocol !== "openai") return undefined;
  return { [PROVIDER_OPTIONS_KEY]: { prompt_cache_key: sessionId } };
}

/* An adaptive-thinking Claude model (Opus 4.7 and newer) returns its thinking
   blocks with the text left out unless the request asks for `display`. The AI
   SDK asks for it only when it is given an effort, so a thread on "Default"
   effort drew a thought with nothing in it. This asks for the summary in that
   one case and leaves the effort to the model. The capability test is the
   SDK's own, so a model that cannot take adaptive thinking is sent nothing. */
function thinkingDisplay(env: AgentEnv, modelId: string, effort: Effort | null): SharedV4ProviderOptions | undefined {
  if (env.protocol !== "anthropic" || effort !== null) return undefined;
  if (!getModelCapabilities(modelId).supportsAdaptiveThinking) return undefined;
  return { anthropic: { thinking: { type: "adaptive", display: "summarized" } } };
}

/* Anthropic's /messages is the only wire that can carry reasoning back: a
   thinking block is replayed by the `signature` Anthropic issued with it. A
   model that is not one of Anthropic's own — a DeepSeek reached through a
   gateway speaking the Anthropic shape, say — streams thinking text and no
   signature, so the SDK re-sends text it cannot turn into a thinking block and
   warns "unsupported reasoning metadata" once per part, on every step, for the
   rest of the thread. That is a log that grows without bound saying one thing.

   The capability test is the SDK's own rather than a vendor id, and the answer
   is not a dropped thought: reasoning still streams and still shows. It is only
   barred from the prompt, where it could never have been used. */
function reasoningReplay(env: AgentEnv, modelId: string): SharedV4ProviderOptions | undefined {
  if (env.protocol !== "anthropic" || getModelCapabilities(modelId).isKnownModel) return undefined;
  return { anthropic: { sendReasoning: false } };
}

/** The providerOptions of a model step: cache affinity, thinking and reasoning. */
export function stepOptions(
  env: AgentEnv,
  sessionId: string,
  modelId: string,
  effort: Effort | null,
): SharedV4ProviderOptions | undefined {
  const display = thinkingDisplay(env, modelId, effort);
  const replay = reasoningReplay(env, modelId);
  const options = {
    ...cacheAffinity(env, sessionId),
    /* Both live under `anthropic`, so one spread would drop the other. */
    ...(display || replay ? { anthropic: { ...display?.anthropic, ...replay?.anthropic } } : {}),
  };
  return Object.keys(options).length > 0 ? options : undefined;
}
