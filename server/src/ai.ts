/* ── The AI SDK, in one file ──
 *
 * Every model call the *harness itself* makes goes through here — and there is
 * one: a helper turn (`server/src/helpers/`). The signal copilot, the form
 * builder, the commit draft, the version note, a signal's AI step: each is a
 * helper conversation, and each of its turns is `streamHelperTurn` — a
 * streamText loop against a profile's OpenAI-compatible endpoint, with the
 * helper's own tools, an optional structured answer and a step cap.
 *
 * This is the same rule the ACP SDK already lives under (`server/src/acp.ts`,
 * `agent/src/acp.ts`): **the SDK is named in one file per half**. Helpers
 * declare tools as plain JSON-schema definitions (`HelperTool`) and never
 * import `ai` or `@ai-sdk/openai-compatible`, so swapping the provider, adding
 * a retry or putting a budget on these calls is one file's edit.
 *
 * What it is deliberately NOT: a turn on a thread's agent. A turn journals into
 * the conversation, touches queue and turn state, and costs a full agent run.
 * Helper turns live in `helper_messages`, and the profile's API key never
 * leaves this process — the client only ever sees `hasApiKey`.
 */
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import {
  convertToModelMessages,
  generateId,
  isStepCount,
  jsonSchema,
  Output,
  streamText,
  tool,
  type JSONSchema7,
  type ToolSet,
  type UIMessage,
  type UIMessageChunk,
} from "ai";

import { HttpError } from "./http-error.js";
import type { ModelKind } from "./db/schema.js";
import type { Profile } from "./profiles.js";
import { extractJsonOutput, validateOutput } from "./workflows/graph.js";

export type { UIMessage, UIMessageChunk };

const PROVIDER_KEY = "daedalus-harness";

/** A step that has not answered in this long has wedged, not thought. */
const STEP_TIMEOUT_MS = 120_000;

/** One tool a helper offers: a JSON Schema in, anything JSON-able out. A throw is the tool's answer to the model, not the turn's end. */
export type HelperTool = {
  description: string;
  inputSchema: Record<string, unknown>;
  /** `callClient` runs a request in the app the person has open and answers what
      it returned; it throws with the app's error. Present on a turn with a client. */
  execute: (input: never, opts: { abortSignal?: AbortSignal; callClient?: (request: unknown) => Promise<unknown> }) => Promise<unknown> | unknown;
  /** This call waits for a person before it runs: the sentence they are asked
      to approve, or null when this input needs no one. */
  needsApproval?: (input: never) => string | null | Promise<string | null>;
};

/** A call a person must approve. The turn waits on the answer; a denial is the
    tool's answer to the model, never the turn's end. */
export type ApprovalRequest = { toolCallId: string; toolName: string; input: unknown; title: string };

/** A request for the client to run, on a tool call's behalf. */
export type ClientCallRequest = { toolCallId: string; toolName: string; request: unknown };
export type ClientCallResult = { ok: true; result: unknown } | { ok: false; error: string };

/** What a declined call answers the model. */
export const DECLINED = { declined: true, message: "The user declined this operation. Do not retry it unless they ask again." };

export type HelperTurnInput = {
  profile: Profile;
  /** Explicit model; falls back to the profile default, then its first model. */
  model?: string;
  system: string;
  messages: UIMessage[];
  tools?: Record<string, HelperTool>;
  /** The final answer is an object matching this schema, not prose. */
  output?: Record<string, unknown>;
  maxSteps: number;
  maxOutputTokens?: number;
  signal?: AbortSignal;
  /** What this helper is called in an error the user will read. */
  label: string;
  /** The id the assistant message is written under. */
  messageId: string;
  /** Asks a person about a call whose tool `needsApproval`. Absent, such a call
      is declined: nobody is there to say yes. */
  approve?: (request: ApprovalRequest) => Promise<boolean>;
  /** Runs a request in the app (`HelperTool.execute`'s `callClient`). */
  callClient?: (request: ClientCallRequest) => Promise<ClientCallResult>;
};

export type HelperTurnEnd =
  | { status: "completed"; message: UIMessage; object: unknown; usage: { inputTokens: number; outputTokens: number } }
  | { status: "aborted" }
  | { status: "failed"; error: string };

/**
 * The profile's SHARED base URL — the OpenAI-compatible endpoint the presets
 * document as chat-completions shaped — never the per-agent override, which
 * serves Claude Code at an Anthropic-messages path that would 404 a
 * chat-completions call. A virtual Default carries no endpoint at all, so it
 * is uncallable here: 409, a configuration answer the user can act on.
 */
function providerModel(profile: Profile, model: string | undefined, label: string) {
  const baseURL = (profile.baseUrl || "").trim();
  if (!baseURL) throw new HttpError(`this profile has no endpoint for the ${label}`, 409);
  const modelId = resolvedModelId(profile, model);
  if (!modelId) throw new HttpError(`this profile has no model for the ${label}`, 409);
  const provider = createOpenAICompatible({ name: PROVIDER_KEY, baseURL, apiKey: profile.apiKey || "daedalus" });
  return provider.chatModel(modelId);
}

/** The model id a call will actually use, for the session row. */
export function resolvedModelId(profile: Profile, model?: string): string {
  return model?.trim() || profile.defaultModel || profile.models[0]?.id || "";
}

/**
 * Refuse a model a helper cannot call, before anything reaches the provider.
 * A helper turn is a chat completion; a completion (FIM), decision or
 * transcription model sits behind an endpoint that answers some other shape, and
 * the provider's own reply to the wrong one is a bare 404 that names nothing.
 * Never substituted with another model: the pick is the user's, so the answer is
 * the sentence that tells them which pick to change. A model the catalogue does
 * not list is the caller's word and passes, as an entry with no `kind` is chat.
 */
export function assertModelKind(
  profile: Profile,
  modelId: string,
  label: string,
  kinds: readonly ModelKind[] = ["chat"],
): void {
  const entry = profile.models.find((m) => m.id === modelId);
  const kind = entry?.kind ?? "chat";
  if (kinds.includes(kind)) return;
  throw new HttpError(
    `${entry?.label ?? modelId} (${profile.name}) is a ${kind} model, and the ${label} needs a ${kinds.join(" or ")} model. Pick another model for it in Settings > AI.`,
    400,
  );
}

function describe(error: unknown, label: string): string {
  if (error instanceof Error && error.name === "TimeoutError") return `the ${label} timed out`;
  return error instanceof Error ? error.message : `the ${label} failed`;
}

/** Run one tool call: ask first where it must be asked, and give it the app
    where there is one. The one gate a typed turn and a spoken one both use. */
export async function runHelperTool(
  name: string,
  t: HelperTool,
  input: unknown,
  opts: { toolCallId: string; abortSignal?: AbortSignal; approve: HelperTurnInput["approve"]; callClient: HelperTurnInput["callClient"] },
): Promise<unknown> {
  const { toolCallId, approve, callClient } = opts;
  const title = (await t.needsApproval?.(input as never)) ?? null;
  if (title !== null) {
    const approved = approve ? await approve({ toolCallId, toolName: name, input, title }) : false;
    if (!approved) return DECLINED;
  }
  const client = callClient
    ? async (request: unknown) => {
        const answer = await callClient({ toolCallId, toolName: name, request });
        if (!answer.ok) throw new Error(answer.error);
        return answer.result;
      }
    : undefined;
  return t.execute(input as never, { abortSignal: opts.abortSignal, ...(client ? { callClient: client } : {}) });
}

function toolSet(
  tools: Record<string, HelperTool> | undefined,
  approve: HelperTurnInput["approve"],
  callClient: HelperTurnInput["callClient"],
): ToolSet | undefined {
  if (!tools || Object.keys(tools).length === 0) return undefined;
  const out: ToolSet = {};
  for (const [name, t] of Object.entries(tools)) {
    out[name] = tool({
      description: t.description,
      inputSchema: jsonSchema(t.inputSchema as JSONSchema7),
      execute: (input: unknown, opts: { abortSignal?: AbortSignal; toolCallId: string }) =>
        runHelperTool(name, t, input, { toolCallId: opts.toolCallId, abortSignal: opts.abortSignal, approve, callClient }),
    });
  }
  return out;
}

/**
 * One helper turn: the loop runs until the model answers without a tool call
 * or `maxSteps` is reached, every UI chunk goes to `onChunk` as it is made,
 * and the end is reported once. A structured helper's object rides the
 * message as a `data-output` part, so the history shows what was answered;
 * an answer that does not match its schema gets one repair turn
 * (`repair` is that turn, which does not repair again).
 *
 * Never throws for an upstream failure: the error chunk is already in the
 * stream, and the caller records `failed`. A configuration fault (no endpoint,
 * no model) throws an `HttpError` before anything streams.
 */
export async function streamHelperTurn(input: HelperTurnInput, onChunk: (chunk: UIMessageChunk) => void, repair = false): Promise<HelperTurnEnd> {
  const model = providerModel(input.profile, input.model, input.label);
  const tools = toolSet(input.tools, input.approve, input.callClient);
  let messages;
  try {
    messages = await convertToModelMessages(input.messages, { ignoreIncompleteToolCalls: true });
  } catch (error) {
    throw new HttpError(`the ${input.label} history could not be read: ${describe(error, input.label)}`, 400);
  }

  const result = streamText({
    model,
    system: input.output ? `${input.system}\n\nAnswer with a single JSON value matching this JSON Schema, and nothing else:\n${JSON.stringify(input.output)}`.trim() : input.system,
    messages,
    ...(tools ? { tools } : {}),
    ...(input.output ? { output: Output.object({ schema: jsonSchema(input.output as JSONSchema7) }) } : {}),
    stopWhen: isStepCount(Math.max(1, input.maxSteps)),
    maxOutputTokens: input.maxOutputTokens,
    abortSignal: input.signal,
    timeout: { stepMs: STEP_TIMEOUT_MS },
    maxRetries: 1,
  });

  const ended: { message?: UIMessage; status?: string; error?: unknown } = {};
  const stream = result.toUIMessageStream<UIMessage>({
    generateMessageId: () => input.messageId,
    onError: (error) => describe(error, input.label),
    onEnd: ({ responseMessage, outcome }) => {
      ended.message = responseMessage;
      ended.status = outcome.status;
      if (outcome.status === "failed") ended.error = outcome.error;
    },
  });
  let failure: string | null = null;
  for await (const chunk of stream) {
    if (chunk.type === "error") failure = chunk.errorText;
    onChunk(chunk);
  }

  if (input.signal?.aborted || ended.status === "aborted") return { status: "aborted" };
  if (ended.status !== "completed" || !ended.message || failure) {
    return { status: "failed", error: failure ?? (ended.error ? describe(ended.error, input.label) : `the ${input.label} ended without an answer`) };
  }

  const usage = await Promise.resolve(result.totalUsage).catch(() => null);
  const spent = { inputTokens: usage?.inputTokens ?? 0, outputTokens: usage?.outputTokens ?? 0 };
  if (!input.output) return { status: "completed", message: ended.message, object: null, usage: spent };

  /* A structured answer. Many OpenAI-compatible gateways drop
     `response_format`, so the SDK's own parse is the first try, the reply's
     JSON (a fence or the whole text) the second, and one repair turn — the
     model told why, in the same conversation — the third, as the workflow
     engine does for a step's schema. */
  const checked = await readStructured(result, input.output, textOf(ended.message));
  if (checked.ok) return withObject(ended.message, checked.value, spent, onChunk);
  if (repair) {
    const text = `the ${input.label} answer did not match its schema: ${checked.issues}`;
    onChunk({ type: "error", errorText: text });
    return { status: "failed", error: text };
  }
  const retry = await streamHelperTurn(
    {
      ...input,
      messages: [
        ...input.messages,
        ended.message,
        { id: generateId(), role: "user", parts: [{ type: "text", text: `That reply did not match the required JSON schema: ${checked.issues}\nReply with only a single JSON value matching it, nothing else.` }] },
      ],
    },
    // The repair's chunks are the same assistant message's continuation as far as a reader is concerned.
    (chunk) => (chunk.type === "start" || chunk.type === "finish" ? undefined : onChunk(chunk)),
    true,
  );
  if (retry.status !== "completed") return retry;
  // The history keeps the one assistant message: the first try's parts, then the repair's.
  return { ...retry, message: { ...ended.message, parts: [...ended.message.parts, ...retry.message.parts] } };
}

function textOf(message: UIMessage): string {
  return message.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("").trim();
}

async function readStructured(result: { output: PromiseLike<unknown> }, schema: Record<string, unknown>, text: string): Promise<{ ok: true; value: unknown } | { ok: false; issues: string }> {
  try {
    const value = await result.output;
    const checked = validateOutput(schema, value);
    if (checked.ok) return checked;
  } catch {
    /* the SDK could not parse it; read the text below */
  }
  try {
    return validateOutput(schema, extractJsonOutput(text));
  } catch (error) {
    return { ok: false, issues: error instanceof Error ? error.message : String(error) };
  }
}

function withObject(message: UIMessage, object: unknown, usage: { inputTokens: number; outputTokens: number }, onChunk: (chunk: UIMessageChunk) => void): HelperTurnEnd {
  const part = { type: "data-output" as const, id: generateId(), data: object };
  onChunk(part);
  return { status: "completed", message: { ...message, parts: [...message.parts, part as UIMessage["parts"][number]] }, object, usage };
}
