/*
 * The two doors into a helper conversation.
 *
 * `callHelper` is the template door: a button (draft a commit message, write a
 * version note) or an engine step (a signal's AI step) hands the helper its
 * input, which `def.prompt` turns into the first user message, and waits for
 * the answer. It is still a conversation — the session id comes back with the
 * answer, so a follow-up ("shorter") continues it through `sendHelperMessage`.
 *
 * `sendHelperMessage` is the chat door: a message typed into a helper chat,
 * answered as a stream.
 */
import { generateId } from "ai";
import { assertModelKind, resolvedModelId, type UIMessage } from "../ai.js";
import { HttpError } from "../http-error.js";
import { getProfile } from "../profiles.js";
import { getHelper } from "./registry.js";
import { startHelperTurn, requireSession } from "./runs.js";
import { createHelperSession, type HelperSessionRow } from "./store.js";
import type { HelperContext, HelperDef, HelperOverrides, HelperScope, HelperTarget } from "./types.js";

export type HelperCallResult = { sessionId: string; text: string; object: unknown; usage: { inputTokens: number; outputTokens: number } };

/** The caller's explicit pick when it names one, else the helper's own source.
    A named profile is a person's pick (the composer, the git panel, the form
    builder), so its model's kind is checked here — before a session row or a
    provider call exists — rather than discovered as the provider's 404. */
async function targetFor(def: HelperDef<never>, ctx: HelperContext, pick?: { profileId?: string | null; model?: string | null }): Promise<HelperTarget> {
  if (pick?.profileId) {
    const profile = await getProfile(pick.profileId);
    if (!profile) throw new HttpError(`unknown profile: ${pick.profileId}`, 404);
    const model = resolvedModelId(profile, pick.model ?? undefined);
    assertModelKind(profile, model, def.label, def.kinds);
    return { profile, model };
  }
  const target = await def.model(ctx);
  return pick?.model ? { ...target, model: pick.model } : target;
}

/** The pair that answers a message: a conversation keeps the model it started
    on, unless its helper's is a setting. A client reopens the assistant's last
    conversation, and one left on a model its provider had retired went on
    failing after a working one was picked. */
async function sessionTarget(def: HelperDef<never>, session: HelperSessionRow, ctx: HelperContext): Promise<HelperTarget> {
  if (def.modelPerTurn) return def.model(ctx);
  const profile = await getProfile(session.profileId);
  if (!profile) throw new HttpError("this conversation's profile no longer exists; start a new one", 409);
  return { profile, model: session.model };
}

const userMessage = (text: string): UIMessage => ({ id: generateId(), role: "user", parts: [{ type: "text", text }] });

export async function openHelperSession(
  helperId: string,
  scope: HelperScope,
  opts: { data?: Record<string, unknown>; profileId?: string | null; model?: string | null; title?: string } = {},
): Promise<HelperSessionRow> {
  const def = getHelper(helperId);
  const ctx: HelperContext = { ...scope, data: opts.data ?? {} };
  const target = await targetFor(def, ctx, opts);
  return createHelperSession({ helper: def.id, ...scope, profileId: target.profile.id, model: target.model, title: opts.title });
}

/** A template call: a new conversation, its first message rendered from `input`, the answer awaited. */
export async function callHelper<Input>(
  helperId: string,
  input: Input,
  opts: HelperScope & { data?: Record<string, unknown>; profileId?: string | null; model?: string | null; signal?: AbortSignal; overrides?: HelperOverrides },
): Promise<HelperCallResult> {
  const def = getHelper(helperId) as HelperDef<Input>;
  if (!def.prompt) throw new Error(`helper ${helperId} has no prompt template`);
  const text = def.prompt(input);
  const ctx: HelperContext = { scope: opts.scope, signalId: opts.signalId, data: opts.data ?? {} };
  const target = await targetFor(def as HelperDef<never>, ctx, opts);
  const session = await createHelperSession({
    helper: def.id,
    scope: opts.scope,
    signalId: opts.signalId,
    profileId: target.profile.id,
    model: target.model,
    title: def.title?.(input) ?? def.label,
    overrides: opts.overrides,
  });
  const run = await startHelperTurn({ def: def as HelperDef<never>, session, target, ctx, message: userMessage(text) });
  const onAbort = () => run.abort.abort();
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const result = await run.done;
    if (result.status === "cancelled" && opts.signal?.aborted) throw opts.signal.reason ?? new DOMException("aborted", "AbortError");
    if (result.status !== "completed") throw new HttpError(result.error ?? `the ${def.label} failed`, 502);
    if (!(opts.overrides?.output ?? def.output) && !result.text) throw new HttpError(`the ${def.label} came back empty`, 502);
    return { sessionId: session.id, text: result.text, object: result.object, usage: result.usage };
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
  }
}

/** A chat message on an existing conversation; the caller streams `run.readable()`. */
export async function sendHelperMessage(sessionId: string, message: UIMessage, data: Record<string, unknown> = {}) {
  const session = await requireSession(sessionId);
  const def = getHelper(session.helper);
  const ctx: HelperContext = { scope: session.scope, signalId: session.signalId, data };
  const target = await sessionTarget(def, session, ctx);
  return startHelperTurn({ def, session, target, ctx, message });
}
