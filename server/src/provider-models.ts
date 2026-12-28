import type { ModelKind, ModelWire } from "./db/index.js";
import { searchModelsDev } from "./models-dev.js";

/**
 * The model list behind a profile's credentials, and its models.dev half.
 *
 * A profile is credentials — a base URL and a key — so "fetch models" means
 * asking *that endpoint* what it serves (the OpenAI-compatible `GET /models`,
 * which Anthropic-shaped endpoints also answer) and then mapping each id onto
 * models.dev for the metadata nobody should have to type: name, description,
 * context window, pricing, efforts, modalities.
 *
 * The mapping is exact-match only — a full id first, then the id's tail after
 * the last "/" (how OpenRouter-style gateway ids carry their provider prefix).
 * A gateway id models.dev does not know comes back bare rather than
 * fuzzy-guessed, and a dead models.dev degrades to bare ids, never to a failed
 * fetch.
 */

/** One model as the provider serves it — id, plus the endpoint's own display
    name when it offers one (OpenAI's `id` only, Anthropic's `display_name`). */
export interface ProviderModel {
  id: string;
  label?: string;
  /** What the endpoint itself says of a model that is not a chat model. */
  facts?: ListedFacts;
}

/** A model that is not a chat model as its provider lists it, in the shape a
    profile keeps. */
interface ListedFacts {
  kind: ModelKind;
  wire: ModelWire;
  modalities: string[];
  contextWindow?: number;
  pricing?: { input: number; output: number };
}

/** A fetch result ready for the profile's `models[]`: the provider's id with
    models.dev's metadata attached wherever the id is known there. */
export interface ProviderModelCandidate {
  id: string;
  label: string;
  reasoningEfforts: string[];
  description?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  pricing?: { input: number; output: number };
  modalities?: string[];
  /** Absent = a chat model, as on a profile's own row. */
  kind?: ModelKind;
  wire?: ModelWire;
  /** "providerId/modelId" in models.dev when the metadata came from there. */
  devRef?: string;
  /** Optional user-facing icon URL, carried through the fetch/enrich flow even
      though models.dev itself has no per-model artwork to supply. */
  iconUrl?: string;
}

const FETCH_TIMEOUT_MS = 15_000;

/** Where a provider's model list lives, given what the user pasted as the base
    URL — both conventions exist: `https://api.openai.com/v1` (base includes
    the version) and `https://api.anthropic.com` (it does not). Both /models
    spellings are tried against both, so either paste works. */
function endpointUrls(base: string, path: string): string[] {
  const trimmed = base.replace(/\/+$/, "");
  if (trimmed.endsWith("/v1")) {
    const root = trimmed.slice(0, -3);
    return [`${trimmed}/${path}`, `${root}/${path}`];
  }
  return [`${trimmed}/v1/${path}`, `${trimmed}/${path}`];
}

const candidateUrls = (base: string): string[] => endpointUrls(base, "models");

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v) => typeof v === "string") : []);
const positive = (value: unknown): number | undefined => (typeof value === "number" && value > 0 ? value : undefined);

/** OpenRouter's listing, where a decision model is one that answers in
    `decisions`, on the gateway wire. Its prices are dollars per token. */
function openRouterDecision(record: Record<string, unknown>): ListedFacts | undefined {
  const architecture = record.architecture as { input_modalities?: unknown; output_modalities?: unknown } | undefined;
  if (!strings(architecture?.output_modalities).includes("decisions")) return undefined;
  const pricing = record.pricing as { prompt?: unknown; completion?: unknown } | undefined;
  const perMillion = (value: unknown) => Math.round(Number(value) * 1e12) / 1e6;
  const [input, output] = [perMillion(pricing?.prompt), perMillion(pricing?.completion)];
  const contextWindow = positive(record.context_length);
  return {
    kind: "decision",
    wire: "systemone-gateway",
    modalities: strings(architecture?.input_modalities),
    ...(contextWindow ? { contextWindow } : {}),
    ...(input >= 0 && output >= 0 ? { pricing: { input, output } } : {}),
  };
}

/** OpenAI lists ids and nothing else, so its speech-to-speech models are known by
    their name. The ones beside them that translate or transcribe are not. */
const openAiRealtime = (id: string): ListedFacts | undefined =>
  /^gpt-realtime(?!.*(whisper|translate|transcribe))/.test(id) ? { kind: "realtime", wire: "openai-realtime", modalities: ["audio", "text"] } : undefined;

const isOpenRouter = (base: string): boolean => URL.canParse(base) && new URL(base).hostname === "openrouter.ai";

/** Google's own API, whose list needs its own header and version. The
    OpenAI-compatible root under it is an ordinary endpoint. */
function googleRoot(base: string): string | null {
  const url = URL.canParse(base) ? new URL(base) : null;
  return url?.hostname === "generativelanguage.googleapis.com" && !url.pathname.includes("/openai") ? url.origin : null;
}

/** What a Google model is called for here, by what its list says it can do. The
    list has no word for transcription, so those are known by their name, and so
    are the live models that only transcribe or translate. It does
    not say what a model reads either; Google's guides do. */
function googleFacts(id: string, methods: string[]): Pick<ListedFacts, "kind" | "wire" | "modalities"> | undefined {
  if (methods.includes("createDecision")) return { kind: "decision", wire: "gemini", modalities: ["text", "image"] };
  if (id.includes("transcribe") && methods.includes("generateContent"))
    return { kind: "transcription", wire: "gemini-interactions", modalities: ["audio"] };
  if (methods.includes("bidiGenerateContent") && !/transcribe|translate/.test(id))
    return { kind: "realtime", wire: "gemini-live", modalities: ["audio", "text"] };
  return undefined;
}

/** The decision, transcription and live models Google lists. Only those: nothing here
    speaks the native API to its chat models, so they would be rows no thread
    could run on. */
export function parseGoogleModels(body: unknown): ProviderModel[] {
  const list = (body as { models?: unknown } | null)?.models;
  return (Array.isArray(list) ? list : []).flatMap((entry: Record<string, unknown> | null) => {
    const id = typeof entry?.name === "string" ? entry.name.replace(/^models\//, "") : "";
    const facts = googleFacts(id, strings(entry?.supportedGenerationMethods));
    if (!id || !facts) return [];
    const contextWindow = positive(entry?.inputTokenLimit);
    return [{
      id,
      ...(typeof entry?.displayName === "string" && entry.displayName ? { label: entry.displayName } : {}),
      facts: { ...facts, ...(contextWindow ? { contextWindow } : {}) },
    }];
  });
}

async function fetchGoogleModels(root: string, apiKey: string): Promise<ProviderModel[]> {
  const url = `${root}/v1beta/models?pageSize=1000`;
  const res = await fetch(url, {
    headers: apiKey ? { "x-goog-api-key": apiKey } : {},
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`the provider didn't answer with a model list (${url} → ${res.status})`);
  const models = parseGoogleModels(await res.json());
  if (!models.length) throw new Error(`the provider lists no decision, transcription or live models (${url})`);
  return models;
}

/** OpenRouter leaves its decision models out of `/models` unless they are asked
    for by name. A failure costs these models and not the list that was already
    answered. */
async function fetchListedDecisions(url: string, headers: Record<string, string>): Promise<ProviderModel[]> {
  try {
    const res = await fetch(`${url}?output_modalities=decisions`, { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) throw new Error(String(res.status));
    return parseProviderModels(await res.json()).filter((model) => model.facts);
  } catch (err) {
    console.warn(`[models] ${url}: could not list its decision models: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

/** The list endpoint's body, in whatever dialect the endpoint speaks: OpenAI's
    `{data: [...]}`, Anthropic's `{data: [{id, display_name}]}`, Ollama's
    `{models: [...]}`, or a bare array. Ids are deduped in server order. */
export function parseProviderModels(body: unknown): ProviderModel[] {
  const list: unknown[] = Array.isArray(body)
    ? body
    : Array.isArray((body as { data?: unknown[] })?.data)
      ? (body as { data: unknown[] }).data
      : Array.isArray((body as { models?: unknown[] })?.models)
        ? (body as { models: unknown[] }).models
        : [];
  const out: ProviderModel[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    const record = entry as { id?: unknown; name?: unknown; display_name?: unknown } | null;
    const id =
      typeof entry === "string"
        ? entry.trim()
        : String(record?.id ?? record?.name ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (typeof entry === "string") {
      out.push({ id });
      continue;
    }
    const label = String(record?.display_name ?? record?.name ?? "").trim();
    const facts = openRouterDecision(record as Record<string, unknown>) ?? openAiRealtime(id);
    out.push({ id, ...(label && label !== id ? { label } : {}), ...(facts ? { facts } : {}) });
  }
  return out;
}

/**
 * Ask the provider what it serves. Both candidate URLs are tried in turn — a
 * 404/401 on the first is expected for half of all base URLs, not an error —
 * and the first one that answers with a parseable, non-empty list wins. The
 * key rides both auth headers at once: `Authorization: Bearer` for the
 * OpenAI-compatible world, `x-api-key` (+ a version header) for Anthropic's,
 * and endpoints outside those two simply ignore the one that isn't theirs.
 */
export async function fetchProviderModels(baseUrl: string, apiKey: string): Promise<ProviderModel[]> {
  const google = googleRoot(baseUrl);
  if (google) return await fetchGoogleModels(google, apiKey);
  const attempts: string[] = [];
  /* OpenRouter reads the version header as a request for Anthropic's list: one
     page of 20, under ids its other endpoints do not take. */
  const openRouter = isOpenRouter(baseUrl);
  const headers: Record<string, string> = {
    ...(apiKey ? { authorization: `Bearer ${apiKey}`, "x-api-key": apiKey } : {}),
    ...(openRouter ? {} : { "anthropic-version": "2023-06-01" }),
  };
  for (const url of candidateUrls(baseUrl)) {
    try {
      const res = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) {
        attempts.push(`${url} → ${res.status}`);
        continue;
      }
      const models = parseProviderModels(await res.json());
      if (models.length) {
        const known = new Set(models.map((model) => model.id));
        const decisions = openRouter ? await fetchListedDecisions(url, headers) : [];
        return [...models, ...decisions.filter((model) => !known.has(model.id))];
      }
      attempts.push(`${url} → no models in the response`);
    } catch (err) {
      attempts.push(`${url} → ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new Error(`the provider didn't answer with a model list (${attempts.join("; ")})`);
}

/** What a model test came back with: the provider answered, how long it took,
    and the first words it said (proof it was the model and not a proxy). */
export interface ModelTestResult {
  ok: true;
  ms: number;
  reply: string;
  finishReason?: string;
}

/**
 * Ask the provider to actually run the model, with the profile's own numbers.
 *
 * This is the check `GET /models` cannot make: a listed id can still be
 * unservable (no balance, no access), and — the failure this was written for —
 * the profile's `maxOutputTokens` can be larger than the provider will accept,
 * which is a 400 on *every* turn and nowhere visible until one is spent. Send
 * the stored cap verbatim, so the test fails exactly where a real turn does.
 *
 * ponytail: OpenAI-compatible `chat/completions` only. That is what a profile's
 * base URL is in practice (gateway or OpenAI-shaped); an Anthropic-native URL
 * 404s both spellings and says so rather than pretending to pass.
 */
export async function testProviderModel(opts: {
  baseUrl: string;
  apiKey: string;
  model: string;
  maxOutputTokens?: number;
}): Promise<ModelTestResult> {
  const attempts: string[] = [];
  for (const url of endpointUrls(opts.baseUrl, "chat/completions")) {
    const started = Date.now();
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}`, "x-api-key": opts.apiKey } : {}),
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: opts.model,
          messages: [{ role: "user", content: "Reply with the single word: ok" }],
          ...(opts.maxOutputTokens ? { max_tokens: opts.maxOutputTokens } : {}),
          stream: false,
        }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      const ms = Date.now() - started;
      if (res.ok) {
        const body = (await res.json()) as {
          choices?: { message?: { content?: unknown }; finish_reason?: unknown }[];
        };
        const choice = body.choices?.[0];
        const content = choice?.message?.content;
        return {
          ok: true,
          ms,
          reply: (typeof content === "string" ? content : JSON.stringify(content ?? "")).trim().slice(0, 200),
          ...(typeof choice?.finish_reason === "string" ? { finishReason: choice.finish_reason } : {}),
        };
      }
      /* Only a 404 means "wrong spelling, try the other one". Every other
         status is the provider's verdict on this request and is the answer —
         the 400 carrying "max_tokens too big" above all. */
      const detail = (await res.text().catch(() => "")).trim().slice(0, 600);
      if (res.status === 404 && !detail.toLowerCase().includes("model")) {
        attempts.push(`${url} → 404`);
        continue;
      }
      throw new Error(`${res.status}${detail ? `: ${detail}` : ""}`);
    } catch (err) {
      if (err instanceof Error && /^\d{3}(:|$)/.test(err.message)) throw err;
      attempts.push(`${url} → ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new Error(`the provider didn't answer a completion (${attempts.join("; ")})`);
}

/**
 * Map fetched models onto models.dev and return them as catalog candidates.
 * Concurrency is free after the first id: the catalog arrives once and every
 * lookup after that is a scan of what is already in memory.
 */
export async function enrichProviderModels(models: ProviderModel[]): Promise<ProviderModelCandidate[]> {
  return Promise.all(
    models.map(async (model): Promise<ProviderModelCandidate> => {
      const candidate: ProviderModelCandidate = {
        id: model.id,
        label: model.label ?? model.id,
        reasoningEfforts: [],
      };
      try {
        // The gateway id first, then its tail — `anthropic/claude-x` on a
        // gateway is `claude-x` in Anthropic's own corner of models.dev.
        const tail = model.id.includes("/") ? (model.id.split("/").pop() ?? "") : "";
        for (const lookup of [model.id, tail]) {
          if (!lookup) continue;
          const [hit] = await searchModelsDev(lookup, { limit: 1 });
          if (!hit || hit.id.toLowerCase() !== lookup.toLowerCase()) continue;
          // The endpoint's own display name wins; models.dev's name only when
          // the endpoint offered none (and its name is not the id again).
          if (!model.label && hit.name !== lookup) candidate.label = hit.name;
          candidate.description = hit.description;
          candidate.contextWindow = hit.contextWindow;
          candidate.maxOutputTokens = hit.maxOutputTokens;
          candidate.pricing = hit.pricing;
          candidate.modalities = hit.modalities;
          candidate.reasoningEfforts = hit.reasoningEfforts;
          candidate.devRef = `${hit.providerId}/${hit.id}`;
          // The provider's mark, derived exactly as models-dev.ts does for a
          // search hit — one convention, whichever door the metadata came in.
          candidate.iconUrl = `https://models.dev/logos/${hit.providerId}.svg`;
          break;
        }
      } catch {
        // models.dev is unreachable or malformed — the bare candidate stands.
      }
      /* What the provider says of a model that is not a chat model wins:
         models.dev has no word for one, and calls it a chat model. */
      return model.facts ? { ...candidate, reasoningEfforts: [], ...model.facts } : candidate;
    }),
  );
}
