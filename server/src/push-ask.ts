/**
 * What a phone is told of a request an agent waits on: what it asks, the two
 * answers a lock screen can give, and a name by which it is taken back.
 *
 * The reading is `Asked::read` in client-rust's `store.rs`, which is the same
 * alert while the app is open. The server has its own because the phone draws
 * a push with no page running.
 */
import type * as acp from "./acp.js";

/** The part of a parked request (`AcpBridge.pending`) this reads. */
export interface Waiting {
  requestId: string;
  kind: "permission" | "elicitation";
  payload: acp.RequestPermissionRequest | acp.CreateElicitationRequest;
  askedAt: number;
}

/** FCM refuses a message over 4 KB, and this is one part of it. */
const DETAIL_LIMIT = 600;

/** One request among every thread's. A bridge numbers its own from 1 again after a restart, so an answer names `askedAt` too. */
export const askKey = (sessionId: string, requestId: string): string => `${sessionId}:${requestId}`;

export function askData(sessionId: string, waiting: Waiting): Record<string, string> {
  const { requestId, askedAt } = waiting;
  const detail = detailOf(waiting);
  const answers = answersOf(waiting);
  return {
    ask: askKey(sessionId, requestId),
    askedAt: String(askedAt),
    ...(detail ? { detail: detail.text } : {}),
    /* Nobody says yes to a command whose end was cut off. */
    ...(detail && !detail.cut && answers ? answers : {}),
  };
}

function detailOf({ kind, payload }: Waiting): { text: string; cut: boolean } | null {
  let said: string;
  if (kind === "elicitation") {
    said = ((payload as { message?: string }).message ?? "").trim();
  } else {
    const call = (payload as acp.RequestPermissionRequest).toolCall;
    const title = (call?.title ?? "").trim();
    const input = call?.rawInput as { command?: unknown } | null | undefined;
    const command = typeof input?.command === "string" ? input.command.trim() : "";
    said = !command || title.includes(command) ? title : title ? `${title}\n${command}` : command;
  }
  if (!said) return null;
  return said.length > DETAIL_LIMIT ? { text: `${said.slice(0, DETAIL_LIMIT - 3)}...`, cut: true } : { text: said, cut: false };
}

/** The options that say yes and no to this one time. None where the choice is more than that: a plan, or several of either. */
function answersOf({ kind, payload }: Waiting): { allow: string; deny: string } | null {
  if (kind !== "permission") return null;
  const { toolCall, options } = payload as acp.RequestPermissionRequest;
  if (toolCall?.kind === "switch_mode") return null;
  const only = (wanted: acp.PermissionOptionKind) => {
    const of = (options ?? []).filter((o) => o.kind === wanted);
    return of.length === 1 ? of[0]!.optionId : null;
  };
  const [allow, deny] = [only("allow_once"), only("reject_once")];
  return allow && deny ? { allow, deny } : null;
}
