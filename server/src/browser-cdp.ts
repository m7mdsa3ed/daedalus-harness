/* ── The `/cdp` relay ──
 *
 * What `chrome-devtools-mcp` connects to: `ws://127.0.0.1:<port>/cdp/<key>/<sessionId>`
 * (docs/plans/browser-devtools.md). The loopback key is the credential (the
 * `/hm` bargain) and the session id names the thread, so the project, the
 * browser and the driver are all known before a frame moves. Each client gets
 * its own websocket to the project's Chrome (`cdpEndpointFor`), and frames pass
 * verbatim both ways. The relay reads `id`, `method`, `sessionId` and the
 * `Target.attachedToTarget` answers, and it never rewrites a frame.
 *
 * What the harness adds on top of the stream, the same for every backend:
 *   - activity: a mapped method on a tab session becomes the panel's "<agent>
 *     is driving" overlay (`emitAgentActivity`), cleared 1.5 s after the last;
 *   - the pause refusal: while the thread is held, its `Input.*` frames are
 *     answered at once with a CDP error and never reach Chrome. Not held and
 *     delivered later: chrome-devtools-mcp gives an action 5 s, so a late
 *     click lands on a page the agent has given up on (phase 0). The error's
 *     own text does not reach the model: puppeteer's locator retries a failed
 *     input until that timeout and reports "did not become interactive". What
 *     holds is the effect — the tool fails and the page never sees the input;
 *   - the tab queue: every other `Input.*` frame waits its turn behind the
 *     panel's own input on that tab (`relayInput`);
 *   - liveness: an open relay keeps the browser off the idle sweep, and the
 *     browser going away closes every relay on it with 1001, after which
 *     chrome-devtools-mcp reconnects on its own next call.
 */
import { WebSocket } from "ws";

import { onClaimChange, openHostChannel, recheckClaims } from "./browser-hosts.js";
import type { BrowserAgentAction, BrowserAgentActivity, BrowserRect, BrowserTabId } from "./browser-protocol.js";
import { BrowserError, agentOpenedTab, agentTab, cdpEndpointFor, countRelay, emitAgentActivity, onBrowserGone, relayInput, setAgentViewport } from "./browsers.js";
import type { ThreadBrowser } from "./protocol.js";

/** The relay's websocket path prefix: `/cdp/<key>/<sessionId>`. */
export const CDP_RELAY_PREFIX = "/cdp/";

/** How long a tab stays "being driven" after the last mapped frame. */
export const ACTIVITY_LINGER_MS = 1500;

/** The CDP error a paused thread's input is answered with. */
export const PAUSED_INPUT_ERROR = { code: -32000, message: "Input refused: the person watching paused this agent. Wait for the turn to resume." };

/** How long a relay holds its frames for a desktop app's claim before it
    launches the server's Chrome (feature `browserHostWait`): long enough for
    the panel to mount and its host socket to land. */
export const HOST_CLAIM_WAIT_MS = 5000;
let hostClaimWaitMs = HOST_CLAIM_WAIT_MS;
/** Tests: shorten the wait (null restores it). */
export function _setHostClaimWaitForTest(ms: number | null): void {
  hostClaimWaitMs = ms ?? HOST_CLAIM_WAIT_MS;
}

/** Larger than any screenshot or trace chunk Chrome sends. */
const MAX_FRAME = 256 * 1024 * 1024;

export interface CdpRelayDeps {
  /** Whether the thread is held (`bridge.paused`), read per input frame. */
  isPaused(sessionId: string): boolean;
  /** The thread's first frame that names a tab: opens its browser panel. A
      null tab is the relay asking for the panel before it has a browser. */
  announce(sessionId: string, projectId: string, tabId: BrowserTabId | null): void;
  /** Whether a desktop app that could claim the project's browser is there to
      be asked: one with this thread open (`/ws?browserHost=1`), or an older one
      that only says so on `/events`. Absent or false: never wait. */
  awaitHost?(sessionId: string): boolean;
}

interface CdpFrame {
  id?: number;
  method?: string;
  sessionId?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
}

/** Where a relay's frames go: the server's Chrome (a websocket to its
    loopback port) or a desktop app's native browser (a host channel). */
interface Upstream {
  /** Only the server's Chrome has the panel's tab queue and overlay. */
  kind: "server" | "desktop";
  ready: boolean;
  send(frame: string): void;
  /** The desktop host draws the overlay itself; the server's goes to the panel. */
  activity?(tabId: BrowserTabId, activity: BrowserAgentActivity | null): void;
  close(code: number, reason: string): void;
}

interface Relay {
  projectId: string;
  sessionId: string;
  /** The thread that handed this one its work: its panel is the one a person has. */
  parentId: string | null;
  client: WebSocket;
  upstream: Upstream | null;
  /** Client frames that arrived before the upstream opened. */
  backlog: string[];
  /** CDP session id → tab (target) id, from `Target.attachedToTarget`. */
  tabs: Map<string, BrowserTabId>;
  /** `Target.createTarget` requests not yet answered: the tab is the agent's. */
  creating: Set<number>;
  /** Input frames forwarded and not yet answered, by request id. */
  inputs: Map<number, () => void>;
  /** Tabs this relay drew activity on, and the timer that clears each. */
  activity: Map<BrowserTabId, ReturnType<typeof setTimeout>>;
  /** Tabs whose viewport this relay has taken for its thread. */
  claimed: Set<BrowserTabId>;
  /** Counted against the host's `relays` (once the browser is up). */
  counted: boolean;
  closed: boolean;
  /** Set while the relay holds its frames for a desktop claim; firing it
      gives up and launches the server's Chrome. */
  awaitingHost: ReturnType<typeof setTimeout> | null;
}

const relays = new Set<Relay>();
/** Threads already told they are driving, this boot (one panel open each). */
const announced = new Set<string>();
/** Threads whose relay already waited for a desktop claim in vain, this boot: a
    reader who did not open the panel the first time is not made to wait (or
    shown the panel) again on every reconnect. One whose claim came is asked
    again when that app has gone and another could take over. */
const hostAsked = new Set<string>();

/* ── Where each thread's agent is ──
   State, not news: `browser_activity` above is said once, to whoever is there,
   so a device opened later never learned that the agent was in a browser. */
const driving = new Map<string, ThreadBrowser>();
/** When each thread began in the browser it was last in. Kept when that browser
    goes, so an idle Chrome coming back is not a new beginning. */
const began = new Map<string, { on: ThreadBrowser["on"]; since: number }>();
let tellThread: (sessionId: string, browser: ThreadBrowser | null) => void = () => {};

/** Who is told when a thread's agent goes to another tab or browser, or is in
    none any more (index.ts: `SessionManager.setBrowser`). */
export function onThreadBrowser(fn: typeof tellThread): void {
  tellThread = fn;
}

function agentAt(relay: Relay, tabId: BrowserTabId): void {
  const on = relay.upstream?.kind;
  if (!on) return;
  const held = driving.get(relay.sessionId);
  if (held?.tabId === tabId && held.on === on) return;
  let start = began.get(relay.sessionId);
  if (start?.on !== on) began.set(relay.sessionId, (start = { on, since: Date.now() }));
  const browser: ThreadBrowser = { sessionId: relay.sessionId, projectId: relay.projectId, tabId, on, since: start.since };
  driving.set(relay.sessionId, browser);
  // A panel of this thread's that is opened later starts where its agent is.
  if (on === "server") agentTab(relay.projectId, relay.parentId ? [relay.sessionId, relay.parentId] : [relay.sessionId], tabId);
  tellThread(relay.sessionId, browser);
}

/** The tabs of this browser are gone, and nobody is in them. */
function leaveBrowser(projectId: string, on: ThreadBrowser["on"]): void {
  for (const [sessionId, held] of [...driving]) {
    if (held.projectId !== projectId || held.on !== on) continue;
    driving.delete(sessionId);
    tellThread(sessionId, null);
  }
}

onBrowserGone((projectId) => {
  leaveBrowser(projectId, "server");
  for (const relay of [...relays]) {
    if (relay.projectId === projectId && relay.upstream?.kind === "server") close(relay, 1001, "the browser closed");
  }
});
/* The project's browser moved between the server and a desktop app: every
   client reconnects, and lands on whichever holds it now. */
onClaimChange((projectId) => {
  // Whoever holds it now, the pages of the one before are not there.
  leaveBrowser(projectId, "desktop");
  for (const relay of [...relays]) {
    if (relay.projectId !== projectId) continue;
    // A relay still waiting has no browser to move off: the claim is what it waits for.
    if (relay.awaitingHost) {
      if (connectDesktop(relay)) {
        clearTimeout(relay.awaitingHost);
        relay.awaitingHost = null;
      }
      continue;
    }
    close(relay, 1001, "the project's browser moved");
  }
});

/** The path's key and session id, or null when it is not a relay path. */
export function parseCdpRelayPath(pathname: string): { key: string; sessionId: string } | null {
  if (!pathname.startsWith(CDP_RELAY_PREFIX)) return null;
  const [key, sessionId] = pathname.slice(CDP_RELAY_PREFIX.length).split("/");
  return key && sessionId ? { key, sessionId } : null;
}

/** Take a client socket the upgrade has already authorised for `sessionId`
    in `projectId`, and relay it to that project's Chrome. */
export function attachCdpRelay(client: WebSocket, caller: { projectId: string; sessionId: string; parentId?: string | null }, deps: CdpRelayDeps): void {
  const relay: Relay = {
    projectId: caller.projectId,
    sessionId: caller.sessionId,
    parentId: caller.parentId ?? null,
    client,
    upstream: null,
    backlog: [],
    tabs: new Map(),
    creating: new Set(),
    inputs: new Map(),
    activity: new Map(),
    claimed: new Set(),
    counted: false,
    closed: false,
    awaitingHost: null,
  };
  relays.add(relay);

  client.on("message", (raw) => onClientFrame(relay, raw.toString(), deps));
  client.on("close", () => close(relay, 1000, ""));
  client.on("error", () => close(relay, 1011, "client error"));

  /* A desktop app holding the project is the browser; the server's Chrome is
     not launched for a client that will never use it. */
  if (connectDesktop(relay)) return;

  /* No claim yet, but a desktop app that could make one is connected: the
     agent opening the browser is what opens the panel, so ask for it now and
     hold the frames until its claim lands. Waiting after dialing would not do:
     a claim made while this thread's turn runs waits for the turn
     (browser-hosts.ts), which ran the whole turn on the headless Chrome. */
  if (!hostAsked.has(relay.sessionId) && deps.awaitHost?.(relay.sessionId)) {
    hostAsked.add(relay.sessionId);
    relay.awaitingHost = setTimeout(() => {
      relay.awaitingHost = null;
      if (!relay.closed) connectServer(relay);
    }, hostClaimWaitMs);
    deps.announce(relay.sessionId, relay.projectId, null);
    return;
  }

  connectServer(relay);
}

/** Route the relay through the desktop app holding its project, if one does. */
function connectDesktop(relay: Relay): boolean {
  const desktop = openHostChannel(relay.projectId, {
    onFrame: (frame) => onUpstreamFrame(relay, frame),
    onClose: (reason) => close(relay, 1001, reason.slice(0, 120)),
  });
  if (!desktop) return false;
  hostAsked.delete(relay.sessionId);
  relay.upstream = {
    kind: "desktop",
    ready: true,
    send: (frame) => desktop.send(frame),
    activity: (tabId, activity) => desktop.activity(tabId, activity),
    close: () => desktop.close(),
  };
  // Frames held while the relay waited for the claim.
  for (const frame of relay.backlog) desktop.send(frame);
  relay.backlog = [];
  return true;
}

/** Launch (or reuse) the project's Chrome on the server and dial it. */
function connectServer(relay: Relay): void {
  void cdpEndpointFor(relay.projectId).then(
    (endpoint) => {
      if (relay.closed) return;
      // Counted only now: before the launch there was no host to hold off the sweep.
      countRelay(relay.projectId, 1);
      relay.counted = true;
      relay.upstream = dial(relay, endpoint);
    },
    (error: unknown) => {
      const reason = error instanceof BrowserError ? error.message : "the browser did not start";
      close(relay, 1011, reason.slice(0, 120));
    },
  );
}

function dial(relay: Relay, endpoint: string): Upstream {
  const upstream = new WebSocket(endpoint, { perMessageDeflate: false, maxPayload: MAX_FRAME });
  const handle: Upstream = {
    kind: "server",
    ready: false,
    send: (frame) => upstream.send(frame),
    close: (code, reason) => {
      if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) upstream.close(code, reason);
    },
  };
  upstream.on("open", () => {
    handle.ready = true;
    for (const frame of relay.backlog) upstream.send(frame);
    relay.backlog = [];
  });
  upstream.on("message", (raw) => onUpstreamFrame(relay, raw.toString()));
  upstream.on("close", () => close(relay, 1001, "the browser connection closed"));
  upstream.on("error", (error) => {
    console.warn(`[browser ${relay.projectId}] cdp relay upstream:`, error.message);
    close(relay, 1011, "the browser connection failed");
  });
  return handle;
}

function toUpstream(relay: Relay, frame: string): void {
  const upstream = relay.upstream;
  if (upstream?.ready) upstream.send(frame);
  else if (!relay.closed) relay.backlog.push(frame);
}

function toClient(relay: Relay, frame: CdpFrame | string): void {
  if (relay.client.readyState === WebSocket.OPEN) relay.client.send(typeof frame === "string" ? frame : JSON.stringify(frame));
}

function onClientFrame(relay: Relay, text: string, deps: CdpRelayDeps): void {
  let frame: CdpFrame;
  try {
    frame = JSON.parse(text) as CdpFrame;
  } catch {
    return toUpstream(relay, text);
  }
  const tabId = frame.sessionId ? relay.tabs.get(frame.sessionId) : undefined;
  const isInput = typeof frame.method === "string" && frame.method.startsWith("Input.");

  if (isInput && typeof frame.id === "number" && deps.isPaused(relay.sessionId)) {
    toClient(relay, { id: frame.id, ...(frame.sessionId ? { sessionId: frame.sessionId } : {}), error: PAUSED_INPUT_ERROR });
    return;
  }

  if (frame.method === "Target.createTarget" && typeof frame.id === "number") relay.creating.add(frame.id);
  noteActivity(relay, frame, tabId, deps);

  /* The tab queue is the server Chrome's: on a desktop browser the person's
     own input is native and never passes through here. */
  if (isInput && tabId && typeof frame.id === "number" && relay.upstream?.kind !== "desktop") {
    const id = frame.id;
    void relayInput(relay.projectId, tabId, () => {
      const answered = new Promise<void>((resolve) => relay.inputs.set(id, resolve));
      toUpstream(relay, text);
      return answered;
    }).catch(() => {
      /* The tab closed while queued: forward anyway, Chrome answers the error. */
      toUpstream(relay, text);
    });
    return;
  }
  toUpstream(relay, text);
}

function onUpstreamFrame(relay: Relay, text: string): void {
  let frame: CdpFrame | null = null;
  try {
    frame = JSON.parse(text) as CdpFrame;
  } catch {
    /* not ours to judge */
  }
  if (frame) {
    if (typeof frame.id === "number") {
      if (relay.creating.delete(frame.id) && relay.upstream?.kind === "server") {
        const made = (frame.result as { targetId?: unknown } | undefined)?.targetId;
        if (typeof made === "string") agentOpenedTab(relay.projectId, made, relay.sessionId);
      }
      const answered = relay.inputs.get(frame.id);
      if (answered) {
        relay.inputs.delete(frame.id);
        answered();
      }
    } else if (frame.method === "Target.attachedToTarget") {
      const params = frame.params as { sessionId?: string; targetInfo?: { targetId?: string; type?: string } } | undefined;
      if (params?.sessionId && params.targetInfo?.targetId && params.targetInfo.type === "page") {
        relay.tabs.set(params.sessionId, params.targetInfo.targetId);
      }
    } else if (frame.method === "Target.detachedFromTarget") {
      const sessionId = (frame.params as { sessionId?: string } | undefined)?.sessionId;
      if (sessionId) relay.tabs.delete(sessionId);
    }
  }
  toClient(relay, text);
}

/** The overlay's verb for a frame, or null when the frame is bookkeeping.
    `Runtime.*` is deliberately unmapped: puppeteer uses it for everything. */
export function actionFor(frame: CdpFrame): { action: BrowserAgentAction; rect: BrowserRect | null } | null {
  const p = frame.params ?? {};
  switch (frame.method) {
    case "Input.dispatchMouseEvent":
      if (p.type === "mousePressed") {
        const x = Number(p.x);
        const y = Number(p.y);
        return { action: "click", rect: Number.isFinite(x) && Number.isFinite(y) ? { x: x - 12, y: y - 12, width: 24, height: 24 } : null };
      }
      if (p.type === "mouseWheel") return { action: "scroll", rect: null };
      return null;
    case "Input.dispatchKeyEvent":
      return { action: typeof p.text === "string" && p.text ? "type" : "press", rect: null };
    case "Input.insertText":
      return { action: "type", rect: null };
    case "Page.navigate":
      return { action: "navigate", rect: null };
    case "Page.reload":
      return { action: "reload", rect: null };
    case "Page.navigateToHistoryEntry":
      return { action: "back", rect: null };
    case "Accessibility.getFullAXTree":
      return { action: "snapshot", rect: null };
    case "Page.captureScreenshot":
      return { action: "screenshot", rect: null };
    case "Page.handleJavaScriptDialog":
      return { action: "dialog", rect: null };
    case "Emulation.setDeviceMetricsOverride":
      return { action: "viewport", rect: null };
    default:
      return null;
  }
}

function noteActivity(relay: Relay, frame: CdpFrame, tabId: BrowserTabId | undefined, deps: CdpRelayDeps): void {
  if (!tabId) return;
  const mapped = actionFor(frame);
  if (!mapped) return;
  claimViewport(relay, frame, tabId);
  agentAt(relay, tabId);
  const activity: BrowserAgentActivity = { sessionId: relay.sessionId, tabId, action: mapped.action, rect: mapped.rect, at: Date.now() };
  showActivity(relay, tabId, activity);
  const previous = relay.activity.get(tabId);
  if (previous) clearTimeout(previous);
  relay.activity.set(
    tabId,
    setTimeout(() => {
      relay.activity.delete(tabId);
      showActivity(relay, tabId, null);
    }, ACTIVITY_LINGER_MS),
  );
  if (!announced.has(relay.sessionId)) {
    announced.add(relay.sessionId);
    deps.announce(relay.sessionId, relay.projectId, tabId);
  }
}

/**
 * The first thing an agent does in a tab sizes it: 16:9 by default, or what its
 * own `Emulation.setDeviceMetricsOverride` asked for, which this same door hears
 * and records. The tab then belongs to the agent (`owner.kind === "agent"`)
 * until a person resizes a panel or presses Reset, so a panel's re-declared
 * size — every tab switch sends one — no longer lands on top of it.
 *
 * The default is claimed **once** per tab, so a later click cannot put 16:9 back
 * over a size the agent emulated itself — while every emulation it asks for is
 * recorded as it arrives, which is what keeps the panel's reading honest. A
 * desktop app's browser is skipped, as its tabs are the panel's own views.
 */
function claimViewport(relay: Relay, frame: CdpFrame, tabId: BrowserTabId): void {
  if (relay.upstream?.kind === "desktop") return;
  const emulated = frame.method === "Emulation.setDeviceMetricsOverride" ? emulatedSize(frame.params) : null;
  if (!emulated && relay.claimed.has(tabId)) return;
  relay.claimed.add(tabId);
  void setAgentViewport(relay.projectId, tabId, relay.sessionId, emulated ?? undefined).catch((error: unknown) =>
    console.warn(`[browser ${relay.projectId}] agent viewport:`, error instanceof Error ? error.message : error),
  );
}

/** `Emulation.setDeviceMetricsOverride`'s size, or null when the frame is not
    one this can read (puppeteer's own mobile emulation sets `mobile` too, and
    a zero width means "do not override"). */
function emulatedSize(params: CdpFrame["params"]): { width: number; height: number; dpr: number } | null {
  const width = Number(params?.width);
  const height = Number(params?.height);
  if (!(width > 0 && height > 0)) return null;
  const dpr = Number(params?.deviceScaleFactor);
  return { width, height, dpr: dpr > 0 ? dpr : 1 };
}

/** The overlay goes where the browser is: the server Chrome's panel viewers,
    or the desktop host that draws it in the page. */
function showActivity(relay: Relay, tabId: BrowserTabId, activity: BrowserAgentActivity | null): void {
  if (relay.upstream?.activity) relay.upstream.activity(tabId, activity);
  else emitAgentActivity(relay.projectId, tabId, activity);
}

function close(relay: Relay, code: number, reason: string): void {
  if (relay.closed) return;
  relay.closed = true;
  relays.delete(relay);
  if (relay.awaitingHost) clearTimeout(relay.awaitingHost);
  relay.awaitingHost = null;
  if (relay.counted) countRelay(relay.projectId, -1);
  for (const [tabId, timer] of relay.activity) {
    clearTimeout(timer);
    showActivity(relay, tabId, null);
  }
  relay.activity.clear();
  for (const answered of relay.inputs.values()) answered();
  relay.inputs.clear();
  try {
    relay.upstream?.close(code, reason);
  } catch {
    /* already gone */
  }
  try {
    if (relay.client.readyState === WebSocket.OPEN || relay.client.readyState === WebSocket.CONNECTING) relay.client.close(code, reason);
  } catch {
    /* already gone */
  }
  // A claim waiting on this thread's turn may be free to land now.
  recheckClaims(relay.projectId);
}

/** The threads with a relay open on this project (the claim gate reads it).
    A relay still waiting for a claim holds no browser, so it never holds one back. */
export function relaySessions(projectId: string): string[] {
  return [...new Set([...relays].filter((relay) => relay.projectId === projectId && !relay.awaitingHost).map((relay) => relay.sessionId))];
}

/** How many relays are open (tests). */
export function openRelayCount(projectId?: string): number {
  return [...relays].filter((relay) => !projectId || relay.projectId === projectId).length;
}
