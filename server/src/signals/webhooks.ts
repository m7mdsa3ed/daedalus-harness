import crypto from "node:crypto";
import { resolveValue } from "./expr.js";
import { schemaProblems } from "./settingsSchema.js";
import { ExclusiveConflictError, type TriggerDef, type SignalRecord, type SignalVersionRecord } from "./types.js";
import type { SignalRuntime } from "./runtime.js";

/**
 * Webhook triggers: an outside system starts a run with one HTTP call to
 * `/sg/<signal>/<trigger>`, outside the bearer check. Each trigger carries its
 * own credential (a bearer token, or an HMAC secret), stored in
 * signal_trigger_state and never in the definition, which is versioned,
 * backed up and drawn in the builder. The body is checked against the
 * trigger's schema.
 */

export type WebhookTrigger = Extract<TriggerDef, { type: "webhook" }>;

/** A refused webhook request; `status` is the HTTP answer. */
export class WebhookError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.name = "WebhookError";
  }
}

/** Constant-time check of "sha256=<hex>" over the raw body. */
export function verifySignature(secret: string, rawBody: Buffer | string, header: string | undefined | null): boolean {
  if (!header) return false;
  const given = header.startsWith("sha256=") ? header.slice(7) : header;
  const expected = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  const a = Buffer.from(given, "hex");
  const b = Buffer.from(expected, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function signBody(secret: string, rawBody: Buffer | string): string {
  return "sha256=" + crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
}

/** sha-256 of a bearer token, as stored. */
export function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

/** Constant-time comparison of a presented token against a stored hash. */
export function tokenMatches(token: string, storedHash: string | null | undefined): boolean {
  if (!token || !storedHash) return false;
  const a = Buffer.from(hashToken(token), "hex");
  const b = Buffer.from(storedHash, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** What the caller presented, and what the trigger holds. */
export type WebhookCredential = {
  /** A bearer token from `Authorization: Bearer` (or the path). */
  token?: string | null;
  /** `X-Signature` or `X-Hub-Signature-256`. */
  signature?: string | null;
  /** The trigger's stored credential. */
  stored: { tokenHash: string | null; hmacSecret: string | null };
};

/** The body cap: a webhook is a notification, not an upload. */
export const WEBHOOK_MAX_BYTES = 1024 * 1024;

/**
 * Start (or signal) a run for a webhook request. Returns the run id and, for
 * sync triggers, the run's response. Throws WebhookError with the status to
 * answer; a bad credential and an unknown trigger are both 404, so an
 * unauthenticated caller learns nothing about which triggers exist.
 */
export async function handleWebhook(input: {
  runtime: SignalRuntime;
  signal: SignalRecord;
  version: SignalVersionRecord;
  triggerId: string;
  rawBody: Buffer;
  credential: WebhookCredential;
  headers: Record<string, string>;
}): Promise<{ instanceId: string | null; status: "started" | "signalled" | "skipped"; response?: unknown }> {
  const trigger = input.version.definition.triggers.find((t): t is WebhookTrigger => t.id === input.triggerId && t.type === "webhook");
  if (!trigger) throw new WebhookError(404, "No such webhook");
  const auth = trigger.auth ?? "token";
  const { stored } = input.credential;
  if (auth === "token") {
    if (!stored.tokenHash) throw new WebhookError(404, "No such webhook");
    if (!tokenMatches(input.credential.token ?? "", stored.tokenHash)) throw new WebhookError(404, "No such webhook");
  } else {
    if (!stored.hmacSecret) throw new WebhookError(404, "No such webhook");
    if (!verifySignature(stored.hmacSecret, input.rawBody, input.credential.signature)) throw new WebhookError(404, "No such webhook");
  }
  if (input.signal.status !== "active" && input.signal.status !== "dry_run") throw new WebhookError(409, `Signal is ${input.signal.status}`);
  if (input.rawBody.length > WEBHOOK_MAX_BYTES) throw new WebhookError(413, "Body too large");

  let body: unknown;
  try {
    body = input.rawBody.length ? JSON.parse(input.rawBody.toString("utf8")) : {};
  } catch {
    throw new WebhookError(400, "Body must be JSON");
  }
  const problems = schemaProblems(trigger.payloadSchema ?? null, body, "payloadSchema");
  if (problems.length) throw new WebhookError(422, problems.join("; "));

  const scope = { body, headers: input.headers, settings: input.version.settings, $now: input.runtime.now() };
  const subject = { type: String(resolveValue(trigger.subject.type, scope)), id: String(resolveValue(trigger.subject.id, scope)) };
  if (!subject.type || !subject.id || subject.id === "undefined" || subject.id === "null") throw new WebhookError(422, "The webhook body has no subject id");
  const runInput = trigger.input === undefined ? body : resolveValue(trigger.input, scope);
  const policy = trigger.onExisting ?? "skip";

  const existing = await input.runtime.store.findActiveBySubject(input.signal.id, subject.type, subject.id);
  if (existing.length > 0 && policy === "skip") return { instanceId: existing[0].id, status: "skipped" };
  if (existing.length > 0 && policy === "signal") {
    await input.runtime.emit({ name: `webhook.${trigger.id}`, instanceId: existing[0].id, payload: body }, { kind: "api", origin: `webhook:${input.signal.slug}/${trigger.id}` });
    return { instanceId: existing[0].id, status: "signalled" };
  }
  if (policy === "restart") for (const old of existing) await input.runtime.cancel(old.id, "restarted by webhook");
  try {
    const inst = await input.runtime.start({ signal: input.signal, subject, input: runInput, event: body, entry: trigger.entry, exclusive: policy !== "parallel" });
    return { instanceId: inst.id, status: "started", ...(trigger.sync ? { response: inst.context.response ?? null } : {}) };
  } catch (err) {
    if (err instanceof ExclusiveConflictError) return { instanceId: null, status: "skipped" };
    throw err;
  }
}
