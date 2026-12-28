import { HttpError } from "./http-error.js";
import type { Profile } from "./profiles.js";
import type { ModelDef } from "./db/index.js";

/* ── Decisions: one call, an adapter per wire ──
 *
 * The decision lane's *call* (`docs/plans/model-kinds.md`,
 * `docs/plans/persona-decision.md`): a `kind: "decision"` model on a profile,
 * asked a state and a map of typed questions, answering with a probability per
 * label and generating no text. Nothing here is a turn — no session, no
 * transcript, no journal. Which profile and model answer is `side-models.ts`.
 *
 * Vendors agree on the questions and disagree on everything around them — the
 * path, the credential's header, what the shared context is called — so each
 * wire is one adapter in `WIRES` and the caller never learns which one ran.
 * Nothing outside this file spells a vendor's path or payload, as `fim.ts` does
 * for the completion lane.
 */

const TIMEOUT_MS = 5_000;

export interface DecisionQuestion {
  type: "noul" | "choice" | "score";
  instructions: string;
  criteria?: string[] | Record<string, string>;
}

/** One question's answer, whatever envelope it arrived in. */
export interface DecisionAnswer {
  /** noul: the probability the statement holds. */
  probability?: number;
  /** choice: a probability per label. */
  choice?: Record<string, number>;
  /** score: a continuous reading. */
  score?: number;
  confidence?: number;
}

/** A picture the questions are asked about, already made small (`classify/images.ts`). */
export interface DecisionImage {
  mimeType: string;
  /** Base64, with no `data:` prefix. */
  data: string;
}

export interface DecisionCall {
  model: string;
  /** What is being decided about. Text, or JSON the model reads as structure. */
  state: unknown;
  questions: Record<string, DecisionQuestion>;
  /** Only for a model that `readsImages`; any other is refused. */
  images?: readonly DecisionImage[];
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface DecisionResult {
  answers: Record<string, DecisionAnswer>;
  /** What actually answered, which an alias (`jev-latest`) does not promise to be the model asked for. */
  model: string;
}

/** How one wire is spoken. `root` is the version a bare origin gets. */
interface WireAdapter {
  root: string;
  tail: string;
  /** The credential's header; absent key, absent header. */
  auth: (apiKey: string) => Record<string, string>;
  /** Whether `body` has a place for pictures. Without any, a body is exactly
      what it was before a wire learned to carry them. */
  images?: true;
  body: (call: DecisionCall) => Record<string, unknown>;
}

const bearer = (apiKey: string) => ({ authorization: `Bearer ${apiKey}` });
const systemOneBody = (call: DecisionCall) => ({ model: call.model, state: call.state, questions: call.questions });

/**
 * Every wire this lane speaks. `systemone` is TypeSafe's own contract (Kev
 * serves it unchanged); `systemone-gateway` is the same body on a gateway's
 * `/v1/decisions` (Portkey, LiteLLM); `gemini` is Google's Decisions API
 * (`gemini-decision-1`), Beta on `/v1beta/decisions`, which takes the key in
 * `x-goog-api-key` — a bearer is a 401 there, because Google reads it as an
 * OAuth token — and calls the shared context `input`, a string or content
 * blocks. A JSON state goes in as one serialized text block, the way Google's
 * docs say structured data should, so its keys stay data rather than reading
 * as blocks.
 *
 * Pictures: Gemini takes `image` blocks beside the text, and the gateway wire
 * OpenRouter's `image_url` parts in `state`. `systemone` carries none, because
 * the vendors on that path each spell it differently (TypeSafe's `assets` and
 * an opt-in header, SubQ's `{mediaType, base64}`, Nace's data URLs).
 */
const WIRES = {
  systemone: { root: "v1", tail: "systemone", auth: bearer, body: systemOneBody },
  "systemone-gateway": {
    root: "v1",
    tail: "decisions",
    auth: bearer,
    images: true,
    body: (call: DecisionCall) =>
      call.images?.length
        ? {
            ...systemOneBody(call),
            state: [
              asText(call.state),
              ...call.images.map((i) => ({ type: "image_url", image_url: { url: `data:${i.mimeType};base64,${i.data}` } })),
            ],
          }
        : systemOneBody(call),
  },
  gemini: {
    root: "v1beta",
    tail: "decisions",
    auth: (apiKey: string) => ({ "x-goog-api-key": apiKey }),
    images: true,
    body: (call: DecisionCall) => ({
      model: call.model,
      input: call.images?.length
        ? [
            { type: "text", text: asText(call.state) },
            ...call.images.map((i) => ({ type: "image", data: i.data, mime_type: i.mimeType })),
          ]
        : asText(call.state),
      questions: call.questions,
    }),
  },
} satisfies Record<string, WireAdapter>;

export type DecisionWire = keyof typeof WIRES;

/** The wires the decision lane may call, for `side-models.ts` to filter by. */
export const DECISION_WIRES = Object.keys(WIRES) as DecisionWire[];

export const isDecisionWire = (wire: string | undefined): wire is DecisionWire =>
  !!wire && Object.prototype.hasOwnProperty.call(WIRES, wire);

/** Whether a decision model can be shown a picture: its wire has a place for
    one and its row says it reads them. A row that says nothing is not sent any,
    since a model that cannot read one refuses the whole call. */
export function readsImages(model: Pick<ModelDef, "wire" | "modalities"> | undefined): boolean {
  if (!model || !isDecisionWire(model.wire)) return false;
  const adapter: WireAdapter = WIRES[model.wire];
  return adapter.images === true && !!model.modalities?.includes("image");
}

/** A state as one text: text as it is, anything else serialized. */
function asText(state: unknown): string {
  return typeof state === "string" ? state : JSON.stringify(state);
}

/**
 * Where a wire lives. The path is the `wire` column, never a guess from the
 * host (a gateway in the URL says nothing about which of the two it speaks), but
 * the *root* is: a base already ending in a version (`/v1`, `/v1beta`,
 * `/v2alpha`) takes the tail alone, any other gets the wire's own version —
 * `https://api.typesafe.ai` and `http://localhost:20128/v1` are both real
 * profiles, and appending `/v1/systemone` to the second doubles it.
 */
export function decisionUrl(baseUrl: string, wire: DecisionWire): string {
  const adapter = WIRES[wire];
  return `${versionedRoot(baseUrl, adapter.root)}/${adapter.tail}`;
}

/** The base as it is where it already ends in a version, else with `version`. */
export function versionedRoot(baseUrl: string, version: string): string {
  const root = baseUrl.trim().replace(/\/+$/, "");
  return /\/v\d+(?:alpha|beta)?\d*$/.test(root) ? root : `${root}/${version}`;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const probability = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

function labelled(dist: Record<string, unknown>): Record<string, number> | undefined {
  const labels: Record<string, number> = {};
  for (const [label, p] of Object.entries(dist)) {
    const n = probability(p);
    if (n !== undefined) labels[label] = n;
  }
  return Object.keys(labels).length ? labels : undefined;
}

function readAnswer(raw: unknown): DecisionAnswer | null {
  if (!isRecord(raw)) return null;
  const out: DecisionAnswer = {};
  // `noul` is the probability itself on every envelope.
  const noul = probability(raw.noul) ?? probability(raw.probability);
  if (noul !== undefined) out.probability = noul;
  /* The distribution is `choice` on the documented System One envelope; the
     gateway (measured 2026-11-03) and Gemini put the winning label in `choice`
     and the distribution in `probabilities`. A score answer carries
     `probabilities` too — per *level* — so when the answer says its type, only
     a choice answer's distribution is read as one: a rubric's levels are not
     labels anybody offered. */
  const isScore = raw.type === "score";
  const dist = isRecord(raw.choice) ? raw.choice : !isScore && isRecord(raw.probabilities) ? raw.probabilities : null;
  const choice = dist ? labelled(dist) : undefined;
  if (choice) out.choice = choice;
  const score = probability(raw.score);
  if (score !== undefined) out.score = score;
  const confidence = probability(raw.confidence);
  if (confidence !== undefined) out.confidence = confidence;
  return Object.keys(out).length ? out : null;
}

/**
 * Both envelopes live: the hosted System One API and Kev put each question's
 * block at the top level beside `model`; the 9router gateway measured on this
 * install and Gemini wrap them in `answers`. An `answers` object wins when
 * present. A Gemini input the policy blocked answers `prompt_feedback` with an
 * empty `answers`, which is said as the block, not as garbage.
 */
export function readDecision(body: unknown, asked: string[], fallbackModel: string): DecisionResult {
  if (!isRecord(body)) throw new HttpError("the decision came back unreadable", 502);
  const source = isRecord(body.answers) ? body.answers : body;
  const answers: Record<string, DecisionAnswer> = {};
  for (const name of asked) {
    const answer = readAnswer(source[name]);
    if (answer) answers[name] = answer;
  }
  if (!Object.keys(answers).length) {
    const feedback = isRecord(body.prompt_feedback) ? body.prompt_feedback : null;
    if (feedback && typeof feedback.block_reason === "string") {
      const said = typeof feedback.block_reason_message === "string" ? `: ${feedback.block_reason_message}` : "";
      throw new HttpError(`the provider blocked the input (${feedback.block_reason})${said}`.slice(0, 600), 502);
    }
    throw new HttpError("the decision came back unreadable", 502);
  }
  return { answers, model: typeof body.model === "string" && body.model ? body.model : fallbackModel };
}

/**
 * One decision, or an `HttpError` that says which half failed: 400 for a request
 * this lane cannot make, 409 for "this profile cannot answer", 502 for what the
 * provider did. A caller's own abort is re-thrown as an abort.
 */
export async function decide(profile: Profile, call: DecisionCall): Promise<DecisionResult> {
  const baseUrl = (profile.baseUrl ?? "").trim();
  if (!baseUrl) throw new HttpError("this profile has no endpoint to decide against", 409);

  const entry = profile.models.find((model) => model.id === call.model);
  if (!entry) throw new HttpError(`this profile has no model "${call.model}"`, 409);
  if ((entry.kind ?? "chat") !== "decision") {
    throw new HttpError(`"${call.model}" is a chat model — this lane needs kind: "decision"`, 400);
  }
  if (!isDecisionWire(entry.wire)) {
    throw new HttpError(`"${call.model}" has no ${DECISION_WIRES.join(" or ")} wire, so nothing here can call it`, 400);
  }
  const wire = entry.wire;
  const asked = Object.keys(call.questions);
  if (!asked.length) throw new HttpError("there is nothing to decide", 400);
  if (call.state === undefined || call.state === null || call.state === "") {
    throw new HttpError("there is no state to decide about", 400);
  }

  if (call.images?.length && !readsImages(entry)) {
    throw new HttpError(`"${call.model}" is not set up to read images`, 400);
  }

  const timeout = AbortSignal.timeout(call.timeoutMs ?? TIMEOUT_MS);
  const signal = call.signal ? AbortSignal.any([call.signal, timeout]) : timeout;

  let res: Response;
  try {
    res = await fetch(decisionUrl(baseUrl, wire), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(profile.apiKey ? WIRES[wire].auth(profile.apiKey) : {}),
        /* A profile's own headers win, last, because that is what they are for. */
        ...Object.fromEntries((profile.headers ?? []).map((h) => [h.name, h.value])),
      },
      body: JSON.stringify(WIRES[wire].body(call)),
      signal,
    });
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError" && call.signal?.aborted) throw err;
    if (err instanceof Error && err.name === "TimeoutError") throw new HttpError("the decision timed out", 502);
    throw new HttpError(err instanceof Error ? err.message : "the decision failed", 502);
  }

  if (!res.ok) {
    const detail = (await res.text().catch(() => "")).trim().slice(0, 600);
    throw new HttpError(`${res.status}${detail ? `: ${detail}` : ""}`, 502);
  }
  return readDecision(await res.json().catch(() => null), asked, call.model);
}
