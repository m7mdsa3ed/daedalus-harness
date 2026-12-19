import type { Hono } from "hono";
import { getConfig } from "./config.js";

/**
 * Re-dispatch a request, in-process, to the app's own `/api` route with the
 * server's bearer attached.
 *
 * This is what makes a harness caller the client's equal: every validation,
 * side effect, restart and server event a browser route fires is the same code,
 * because it *is* the same route. Two callers share it — the `harness` MCP's
 * loopback (`routes/harness.ts`, which first checks the loopback key) and the
 * harness's own assistant (`assistant.ts`) — so neither builds the request on
 * its own.
 */
export interface ApiDispatch {
  method: string;
  /** `/api/...`, with its query string. */
  path: string;
  body?: BodyInit;
  contentType?: string;
  /** Raw file uploads (`POST /api/files`) carry the name in a header. */
  filename?: string;
  /** Who `routes/tasks.ts` records as a comment's author and an activity row's
      actor. Always said by the harness, never by the model or the agent. */
  actor: string;
  signal?: AbortSignal;
}

/* The app a caller with no request of its own dispatches into (a helper turn
   runs detached from the request that started it). Bound once at boot. */
let bound: Hono | null = null;

export function bindApiApp(app: Hono): void {
  bound = app;
}

export function boundApiApp(): Hono {
  if (!bound) throw new Error("the API app is not bound yet");
  return bound;
}

/** Who a request says it is writing for — the other half of the header
    `dispatchApi` sets. The harness loopback is the only thing that sends it and
    the browser never does, so an agent cannot claim to be someone else in a
    comment body; null (undefined) is a person at the app. */
export function actorOfRequest(c: { req: { header(name: string): string | undefined } }): string | undefined {
  const raw = c.req.header("x-harness-actor");
  if (!raw) return undefined;
  try {
    return decodeURIComponent(raw).slice(0, 200) || undefined;
  } catch {
    return undefined;
  }
}

export async function dispatchApi(app: Hono, call: ApiDispatch): Promise<Response> {
  const method = call.method.toUpperCase();
  const carriesBody = method !== "GET" && method !== "HEAD";
  let body: BodyInit | undefined;
  if (carriesBody) {
    const empty = call.body === undefined || (call.body instanceof ArrayBuffer && call.body.byteLength === 0) || call.body === "";
    // A route that parses JSON must never see an empty body.
    body = empty ? "{}" : call.body;
  }
  const headers = new Headers();
  headers.set("authorization", `Bearer ${getConfig().token}`);
  headers.set("x-harness-actor", encodeURIComponent(call.actor));
  headers.set("content-type", call.contentType ?? "application/json");
  if (call.filename) headers.set("x-filename", call.filename);
  const target = new URL(call.path, "http://harness.local");
  return app.fetch(new Request(target, { method, headers, body, signal: call.signal }));
}
