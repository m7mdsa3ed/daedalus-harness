/*
 * Which failed turns are the provider's bad moment rather than the step's.
 *
 * A dropped connection or a 503 says nothing about the work: the child's
 * conversation is whole, and the same thread asked to go on usually does. Read
 * from the words because that is all most runtimes send: an ACP error is
 * -32603 whatever went wrong, with the provider's sentence as its message.
 * Pure, so it is unit-tested without an agent.
 */
import type { WireError } from "../protocol.js";

/** What a step that names no `retry` of its own gets for a transient failure.
    `max` is in a row: an attempt that got work done starts the count again, so a
    long step survives several drops. `total` bounds that. */
export const TRANSIENT_RETRY = { max: 2, total: 6, backoffSec: 15 } as const;

const STATUSES = new Set([408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 529]);

/** Never retried, whatever else the sentence says: waiting seconds cannot help. */
const LASTING =
  /usage limit|quota|insufficient|credit|billing|payment|unauthori[sz]ed|authenticat|forbidden|permission denied|api key|context (length|window)|too long|not found|content.?(filter|policy)/i;

const PASSING =
  /connection (was )?(lost|reset|closed|refused|error|timed out)|connection dropped|upstream|ECONN(RESET|REFUSED|ABORTED)|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|EPIPE|UND_ERR|socket hang up|fetch failed|(headers|body|connect) timeout|can(not|'t) (connect to|reach) (the )?api|service unavailable|bad gateway|gateway time-?out|overloaded|too many requests|rate.?limit|temporarily unavailable|internal server error/i;

function statusOf(data: unknown): number | null {
  if (!data || typeof data !== "object") return null;
  const { status, statusCode } = data as { status?: unknown; statusCode?: unknown };
  const found = typeof statusCode === "number" ? statusCode : status;
  return typeof found === "number" ? found : null;
}

export function isTransient(error: Pick<WireError, "message" | "data">): boolean {
  if (LASTING.test(error.message)) return false;
  const status = statusOf(error.data);
  if (status !== null) return STATUSES.has(status);
  return PASSING.test(error.message);
}
