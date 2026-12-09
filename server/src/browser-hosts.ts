/* ── Desktop browser hosts ──
 *
 * The native backend of docs/plans/browser-devtools.md: a desktop app with a
 * project's Browser panel open holds a `/browser-host?projectId=&token=`
 * socket, and while it does, the project's browser *is* that app's
 * WebContentsViews — the `/cdp` relay sends an agent's frames there instead of
 * to the server's Chrome. The server holds no CDP state for it: the host's
 * main process answers the browser-level protocol itself (no debugging port).
 *
 * One host per project, the newest claim winning (the terminal's rule): the
 * one it replaces hears 4009 and its panel falls back to the server's stream.
 * Every claim change closes the project's relays with 1001, and
 * chrome-devtools-mcp reconnects on its next call — to whichever browser holds
 * the project then.
 *
 * **A claim never moves an agent mid-turn.** Moving is a different browser —
 * other tabs, other logins, renumbered page ids — so a claim made while a
 * thread with an open relay on this project has a turn running *waits*
 * (`{t:"claim", state:"waiting"}`): the relays stay where they are, and the
 * claim lands when the last such turn ends or its relay closes
 * (`recheckClaims`). The person can say "take it now" (`{t:"take"}`); that is
 * the only door that moves a running agent. Waiting is not holding: a second
 * claim replaces a waiting one with 4009 exactly as it would a held one.
 *
 * Frames on the host socket, JSON text, one per message:
 *   server → host  {t:"open", id}          a relay client connected
 *                  {t:"cdp", id, data}     a CDP frame from that client, verbatim
 *                  {t:"close", id}         that client went away
 *                  {t:"activity", tabId, activity} what an agent is doing on a
 *                                          tab, for the panel's badge and the
 *                                          in-page ring (null = done)
 *                  {t:"claim", state, sessions?} "held", or "waiting" on the
 *                                          threads mid-turn (absolute)
 *   host → server  {t:"cdp", id, data}     a CDP frame for that client, verbatim
 *                  {t:"closed", id, reason} the host ended that client
 *                  {t:"take"}              land a waiting claim now
 */
import { WebSocket } from "ws";

import type { BrowserAgentActivity } from "./browser-protocol.js";

/** The host socket's path. */
export const BROWSER_HOST_PATH = "/browser-host";

/** Close codes on the host socket. */
export const BROWSER_HOST_CLOSE = {
  /** Another desktop app claimed this project's browser. Do not retry. */
  replaced: 4009,
  /** No such project. Do not retry. */
  notFound: 4004,
} as const;

/** A relay client's channel through a host: what the relay sends upstream to. */
export interface HostChannel {
  send(frame: string): void;
  /** The overlay for this client's activity (the host draws it in the page). */
  activity(tabId: string, activity: BrowserAgentActivity | null): void;
  close(): void;
}

interface HostClient {
  onFrame(frame: string): void;
  onClose(reason: string): void;
}

interface Host {
  projectId: string;
  ws: WebSocket;
  clients: Map<number, HostClient>;
  nextId: number;
}

const hosts = new Map<string, Host>();
/** Claims held back while an agent is mid-turn on the project's browser. */
const waiting = new Map<string, Host>();
const claimListeners = new Set<(projectId: string) => void>();

/** What decides whether a claim may land now. Injected at boot (index.ts) so
    this module knows neither the relay nor the session manager. */
export interface ClaimGate {
  /** Threads with an open relay on this project and a turn running: a claim
      waits while there is any. */
  busy(projectId: string): string[];
}
let gate: ClaimGate | null = null;

/** Set (or clear, with null) the gate every claim is checked against. */
export function setClaimGate(next: ClaimGate | null): void {
  gate = next;
}

/** Called whenever a project's claim changes hands (taken, replaced, dropped):
    the relay closes that project's clients so they reconnect to the new owner. */
export function onClaimChange(fn: (projectId: string) => void): () => void {
  claimListeners.add(fn);
  return () => claimListeners.delete(fn);
}

const announce = (projectId: string) => {
  for (const fn of claimListeners) fn(projectId);
};

/** Whether a desktop app holds this project's browser right now. */
export function isClaimed(projectId: string): boolean {
  return hosts.get(projectId)?.ws.readyState === WebSocket.OPEN;
}

/** Whether a desktop app's claim on this project is waiting for a turn. */
export function isClaimWaiting(projectId: string): boolean {
  return waiting.has(projectId);
}

const tell = (host: Host, frame: unknown) => {
  if (host.ws.readyState === WebSocket.OPEN) host.ws.send(JSON.stringify(frame));
};

/** Make a host the project's browser: the one it replaces hears 4009, and
    every relay on the project reconnects to it. */
function land(host: Host): void {
  const { projectId } = host;
  if (waiting.get(projectId) === host) waiting.delete(projectId);
  const previous = hosts.get(projectId);
  hosts.set(projectId, host);
  if (previous && previous !== host) end(previous, BROWSER_HOST_CLOSE.replaced, "another desktop app took this project's browser");
  tell(host, { t: "claim", state: "held" });
  announce(projectId);
}

/** Land every waiting claim (or this project's) whose project no longer has
    an agent mid-turn. Called when a turn ends, a process goes, a relay closes. */
export function recheckClaims(projectId?: string): void {
  for (const host of [...waiting.values()]) {
    if (projectId && host.projectId !== projectId) continue;
    if (waiting.get(host.projectId) !== host) continue;
    if ((gate?.busy(host.projectId) ?? []).length === 0) land(host);
  }
}

/** Take a `/browser-host` socket as the project's browser — now, or once no
    agent is mid-turn on it. */
export function attachBrowserHost(projectId: string, ws: WebSocket): void {
  const host: Host = { projectId, ws, clients: new Map(), nextId: 0 };
  const busy = gate?.busy(projectId) ?? [];
  if (busy.length > 0) {
    const older = waiting.get(projectId);
    waiting.set(projectId, host);
    if (older) end(older, BROWSER_HOST_CLOSE.replaced, "another desktop app took this project's browser");
    tell(host, { t: "claim", state: "waiting", sessions: busy });
  } else land(host);

  ws.on("message", (raw) => {
    let frame: { t?: string; id?: number; data?: unknown; reason?: unknown };
    try {
      frame = JSON.parse(raw.toString()) as typeof frame;
    } catch {
      return;
    }
    if (frame.t === "take") {
      if (waiting.get(projectId) === host) land(host);
      return;
    }
    const client = typeof frame.id === "number" ? host.clients.get(frame.id) : undefined;
    if (!client) return;
    if (frame.t === "cdp" && typeof frame.data === "string") client.onFrame(frame.data);
    else if (frame.t === "closed") {
      host.clients.delete(frame.id!);
      client.onClose(typeof frame.reason === "string" ? frame.reason : "the desktop browser ended the connection");
    }
  });
  const gone = () => {
    if (waiting.get(projectId) === host) waiting.delete(projectId);
    if (hosts.get(projectId) !== host) return;
    hosts.delete(projectId);
    for (const client of host.clients.values()) client.onClose("the desktop browser disconnected");
    host.clients.clear();
    announce(projectId);
  };
  ws.on("close", gone);
  ws.on("error", gone);
}

function end(host: Host, code: number, reason: string): void {
  for (const client of host.clients.values()) client.onClose(reason);
  host.clients.clear();
  try {
    host.ws.close(code, reason);
  } catch {
    /* already gone */
  }
}

/** Open a relay client's channel through the project's host, or null when no
    desktop app holds the project. */
export function openHostChannel(projectId: string, client: HostClient): HostChannel | null {
  const host = hosts.get(projectId);
  if (!host || host.ws.readyState !== WebSocket.OPEN) return null;
  const id = ++host.nextId;
  host.clients.set(id, client);
  const send = (frame: unknown) => {
    if (host.ws.readyState === WebSocket.OPEN) host.ws.send(JSON.stringify(frame));
  };
  send({ t: "open", id });
  return {
    send: (data) => send({ t: "cdp", id, data }),
    activity: (tabId, activity) => send({ t: "activity", tabId, activity }),
    close: () => {
      if (!host.clients.delete(id)) return;
      send({ t: "close", id });
    },
  };
}

/** Drop every host (shutdown, tests). */
export function closeBrowserHosts(): void {
  for (const host of [...hosts.values(), ...waiting.values()]) {
    hosts.delete(host.projectId);
    waiting.delete(host.projectId);
    end(host, 1001, "the server is shutting down");
  }
}
