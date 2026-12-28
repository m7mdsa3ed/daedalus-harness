/* ── Browsers ──
 *
 * One headless Chrome per project, driven over puppeteer-core with
 * `--remote-debugging-pipe` (no TCP port, so nothing else on the machine can
 * attach), with a persistent profile in `data/browsers/<projectId>` so logins
 * survive a relaunch. The server holds the only CDP connection: the browser
 * panel (the `/browser` socket, `browser-protocol.ts`) and, later, the browser
 * MCP are both clients of this module, so input from each is serialised per
 * tab and the panel can draw what the agent does. docs/plans/browser.md.
 *
 * Modelled on `terminals.ts`, and bounded the same way, because a browser is a
 * process that outlives the request that started it:
 *   - `MAX_BROWSERS` server-wide; launching one more evicts the least recently
 *     active idle one (no viewer, nothing running in a tab), else refuses.
 *   - an idle close after `IDLE_MS` with no viewer and no activity, found by a
 *     minute sweep. Closing keeps the profile, and the open URLs are written to
 *     `tabs.json` and reopened on the next launch — Chrome's own session
 *     restore does nothing headless (phase 0 spike), so this is the restore.
 *   - `killProjectBrowsers` on project delete (which also deletes the profile)
 *     and on shutdown.
 *
 * Not on the thread socket, for the terminal's reason: a frame stream is not a
 * journal. Frames are a screencast per *watched* tab only, fanned to every
 * viewer watching it, and the last one cached so a new viewer draws at once.
 * Paced end to end: a viewer that acks (`frameAck`) has at most
 * `FRAME_WINDOW` frames unacked and the newest held for it, and Chrome's own
 * ack waits until some watcher can take a frame, so a slow link drops frames
 * at the source instead of queueing seconds of them in the socket.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WebSocket } from "ws";
import puppeteer from "puppeteer-core";
import type { Browser, CDPSession, Dialog, Page, Target } from "puppeteer-core";
import { z } from "zod";

import {
  BROWSER_CLOSE,
  BROWSER_PROTOCOL_VERSION,
  coalesceInput,
  encodeBrowserFrame,
  type BrowserAgentActivity,
  type BrowserCommand,
  type BrowserDialog,
  type BrowserErrorCode,
  type BrowserServerMessage,
  type BrowserTab,
  type BrowserTabId,
  type BrowserViewportMessage,
} from "./browser-protocol.js";
import { locateChrome, recordBrowserVersion } from "./browser-status.js";
import { isClaimed, onClaimChange } from "./browser-hosts.js";
import { DATA_DIR } from "./config.js";
import { HttpError } from "./http-error.js";

/** Browsers running at once, server-wide. ~430 MB PSS for one with a tab. */
export const MAX_BROWSERS = 4;
/** How long a browser with no viewer and no activity lives. */
export const IDLE_MS = 15 * 60 * 1000;
/** How often the sweeper looks for idle browsers. */
const SWEEP_MS = 60 * 1000;
/** A graceful `browser.close()` that has not finished by now is a SIGKILL. */
const CLOSE_TIMEOUT_MS = 3_000;
/** A viewer whose socket has this much queued skips frames until it drains. */
const MAX_BUFFERED_BYTES = 2 * 1024 * 1024;
/** Frames a viewer that acks may have unacked before the newest waits for it. */
const FRAME_WINDOW = 2;
/** Chrome screencast settings: every compositor frame (~60 fps) at a quality
    that keeps text readable. A 400x700 page scrolling measured ~18 Mbit/s, and
    twice the frames of every second one; a viewer that cannot keep up gets
    fewer, because Chrome waits for its acks (`releaseCast`). */
const SCREENCAST = { format: "jpeg", quality: 60, everyNthFrame: 1 } as const;
/** Chrome casts at one picture pixel for each CSS pixel, whatever the page's own
    density. So a page that stands still for this long is shot once at its full
    density, and that is sent in place of the soft frame (`sharpen`). Shorter
    than a caret's half second, or a focused field would never be sharp. */
const STILL_MS = 200;
/** The same after input: somebody who types or scrolls is likely to go on, and
    a shot takes 50-150 ms the next key would wait for. */
const IDLE_INPUT_MS = 400;
/** How long the frames a shot itself causes may keep coming after it. */
const SHOT_SETTLE_MS = 100;
const SHOT_QUALITY = 80;
/** Sharp pictures kept for each tab, by the frame each stands for: a blinking
    caret goes back and forth between two. */
const SHARP_KEPT = 4;
/** Quiet time before the panel that last had input takes the viewport. */
const VIEWPORT_DEBOUNCE_MS = 150;
const TABS_WRITE_DEBOUNCE_MS = 500;
const TABS_BROADCAST_DEBOUNCE_MS = 50;
/** Used until a viewer says how big it is: the same 16:9 a panel declares, so
    the first frame is not a different shape from the one that follows it. */
const DEFAULT_VIEWPORT = { width: 1280, height: 720, dpr: 1 };
/** What a driving agent's page is sized at until it emulates one of its own:
    16:9, the shape a screenshot, a recording and a review all want. */
export const AGENT_VIEWPORT = { width: 1280, height: 720, dpr: 1 };

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type BrowserFailure = BrowserErrorCode | "unavailable" | "limit" | "stopping";

const STATUS: Record<BrowserFailure, number> = {
  bad_command: 400,
  no_tab: 404,
  navigation_failed: 502,
  browser_failed: 502,
  internal: 500,
  unavailable: 503,
  limit: 429,
  stopping: 503,
};

/** A refusal with its HTTP status (routes) and its wire code (the socket). */
export class BrowserError extends HttpError {
  code: BrowserFailure;
  constructor(code: BrowserFailure, message: string) {
    super(message, STATUS[code]);
    this.code = code;
    this.name = "BrowserError";
  }
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

interface TabViewport {
  width: number;
  height: number;
  dpr: number;
  owner: BrowserViewportMessage["owner"];
}

export interface BrowserTabState {
  id: BrowserTabId;
  projectId: string;
  page: Page;
  cdp: CDPSession;
  openedBy: BrowserTab["openedBy"];
  url: string;
  title: string;
  favicon: string | null;
  loading: boolean;
  /** Tail of the per-tab input chain (`runExclusive`). */
  queue: Promise<unknown>;
  /** Exclusive operations in flight; a host with any is not idle. */
  busy: number;
  dialog: { handle: Dialog; state: BrowserDialog } | null;
  /** Called once when a dialog opens (`untilDialog`). */
  dialogWaiters: Set<() => void>;
  agent: BrowserAgentActivity | null;
  viewport: TabViewport | null;
  cast: {
    running: { maxWidth: number; maxHeight: number } | null;
    /** Serialises start/stop so a quick watch/unwatch cannot interleave. */
    op: Promise<unknown>;
    seq: number;
    lastFrame: Uint8Array | null;
    /** A frame's CDP `sessionId` whose ack is held because no watcher could
        take another frame; Chrome sends nothing more until it is acked. */
    pendingAck: number | null;
    /** The newest frame that was shown, and what it is recognised by. */
    shown: CastFrame | null;
    /** JPEGs at full density, by the `key` of the frame each stands for. */
    sharp: Map<string, Uint8Array>;
    stillTimer: ReturnType<typeof setTimeout> | null;
    /** Epoch ms of the last input to the page. */
    inputAt: number;
    /** A shot is under way. Its frames are kept from the viewers: taking one
        makes Chrome draw the page at another size for a moment. */
    shot: { key: string; newest: CastFrame | null; back: (() => void) | null } | null;
  };
  viewportTimer: ReturnType<typeof setTimeout> | null;
  /** The pending `viewportTimer` is a person's resize, not just input. */
  viewportForced: boolean;
  closed: boolean;
}

interface Viewer {
  id: string;
  ws: WebSocket;
  sessionId: string | null;
  /** The tab this viewer gets frames for. */
  front: BrowserTabId | null;
  /** What the panel last said its canvas is. */
  viewport: { width: number; height: number; dpr: number } | null;
  /** Has sent a `frameAck`, so frames are paced by `unacked`. An older
      panel never does and keeps the `bufferedAmount` cap alone. */
  acking: boolean;
  /** Frames sent and not yet acked, counted from the first frame. */
  unacked: number;
  /** The newest frame this viewer had no room for, sent on its next ack. */
  held: Uint8Array | null;
  /** The last `seq` of a command of its that was carried out. */
  seq: number;
  /** A `field` reading is under way, and whether another is wanted after it. */
  reading: "no" | "yes" | "again";
  /** The tab it has fingers on. They are lifted for it when it goes. */
  touching: BrowserTabId | null;
}

export interface BrowserHost {
  projectId: string;
  browser: Browser | null;
  launching: Promise<BrowserHost> | null;
  version: string;
  /** Chrome's loopback CDP websocket (`launchChrome`), null while not up or
      when the launch offered none. Memory only; never sent to a client. */
  cdpEndpoint: string | null;
  /** `/cdp` relay connections open on this browser: each holds it off the
      idle sweep and eviction, as a viewer does. */
  relays: number;
  tabs: Map<BrowserTabId, BrowserTabState>;
  adopting: Map<Page, Promise<BrowserTabState | null>>;
  viewers: Set<Viewer>;
  lastActivity: number;
  /** The tab last brought to the front for the browser as a whole. */
  front: BrowserTabId | null;
  /** The tab each thread was last in, by its person's pick or by its agent's own
      going there: where a panel of that thread opens. */
  sessionTabs: Map<string, BrowserTabId>;
  /** Tabs an agent asked for over the relay, by the thread it drives for. Chrome
      says that there is a new tab without saying who wanted it. */
  agentTabs: Map<BrowserTabId, string>;
  /** Set while the browser is being torn down, so the page closes it causes
      neither rewrite `tabs.json` nor fan out. */
  closing: boolean;
  /** False until launch has reopened the saved tabs. */
  ready: boolean;
  tabsWriteTimer: ReturnType<typeof setTimeout> | null;
  tabsBroadcastTimer: ReturnType<typeof setTimeout> | null;
}

const hosts = new Map<string, BrowserHost>();
/** The server is on its way out: a Chrome launched now would be left behind. */
let stopping = false;
/** "Service restart": not one of the contract's refusals, so a panel takes it for
    a lost connection and comes back by itself. */
const RESTARTING = 1012;
/** Closes still running, by project: a relaunch waits for one, because two
    Chromes cannot hold one profile (`SingletonLock`). */
const closing = new Map<string, Promise<void>>();
let sweeper: ReturnType<typeof setInterval> | null = null;

// ---------------------------------------------------------------------------
// Seams for tests
// ---------------------------------------------------------------------------

export type BrowserLauncher = (spec: { projectId: string; userDataDir: string }) => Promise<{
  browser: Browser;
  executablePath: string;
  /** Chrome's own loopback websocket, for the `/cdp` relay. Absent = this
      browser offers none (a test's fake), and the relay refuses. */
  cdpEndpoint?: string;
}>;

let now: () => number = Date.now;
let launcher: BrowserLauncher = launchChrome;

/** For tests: a fake clock. */
export function _setNowForTest(fn: (() => number) | null): void {
  now = fn ?? Date.now;
}

/** For tests: launch something other than Chrome. Null restores Chrome. */
export function _setLauncherForTest(fn: BrowserLauncher | null): void {
  launcher = fn ?? launchChrome;
}

async function launchChrome({ userDataDir }: { userDataDir: string }) {
  const found = await locateChrome();
  if ("reason" in found) throw new BrowserError("unavailable", found.reason);
  /* The pipe stays the panel's. The port is for the `/cdp` relay alone
     (browser-cdp.ts), which dials it on behalf of chrome-devtools-mcp:
     ephemeral, loopback only, and never handed to anyone. */
  const args = [
    "--window-size=1280,800",
    "--no-first-run",
    "--no-default-browser-check",
    "--remote-debugging-port=0",
    "--remote-debugging-address=127.0.0.1",
  ];
  // Chrome refuses to start its sandbox as root; pm2 under root is common.
  if (process.getuid?.() === 0) args.push("--no-sandbox");
  const browser = await puppeteer.launch({
    executablePath: found.path,
    headless: true,
    pipe: true,
    userDataDir,
    // The panel sizes each tab; puppeteer's 800x600 emulation would fight it.
    defaultViewport: null,
    args,
    // The server's own shutdown closes browsers (`killProjectBrowsers`).
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
  });
  return { browser, executablePath: found.path, cdpEndpoint: readDevToolsActivePort(userDataDir) };
}

/** Chrome writes the port it picked for `--remote-debugging-port=0` into the
    profile as `<port>\n<browser path>`, before the pipe answers. Null when the
    file is missing or unreadable — the relay then refuses, the panel is fine. */
function readDevToolsActivePort(userDataDir: string): string | undefined {
  try {
    const [port, path] = readFileSync(join(userDataDir, "DevToolsActivePort"), "utf8").trim().split("\n");
    if (!/^\d+$/.test(port ?? "") || !path?.startsWith("/devtools/browser/")) return undefined;
    return `ws://127.0.0.1:${port}${path}`;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Profile and tabs.json
// ---------------------------------------------------------------------------

const PROJECT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/** `data/browsers/<projectId>`, the Chrome profile; `tabs.json` lives in it. */
export function profileDir(projectId: string): string {
  // The id becomes a path component; anything else is not a project id.
  if (!PROJECT_ID_RE.test(projectId)) throw new BrowserError("bad_command", "invalid project id");
  return join(DATA_DIR, "browsers", projectId);
}

interface SavedTab {
  url: string;
  title: string;
  favicon: string | null;
  openedBy: BrowserTab["openedBy"];
}

const tabsFile = (projectId: string) => join(profileDir(projectId), "tabs.json");

/** URLs a relaunch can usefully reopen. A blank tab is what launch gives
    anyway, a data: URL can be megabytes, and an error page is not a place. */
const restorable = (url: string) =>
  url !== "" && url !== "about:blank" && !url.startsWith("data:") && !url.startsWith("chrome-error:");

/** What `tabs.json` says, oldest first. Missing or unreadable is no tabs. */
export function readSavedTabs(projectId: string): SavedTab[] {
  let raw: string;
  try {
    raw = readFileSync(tabsFile(projectId), "utf8");
  } catch {
    return [];
  }
  try {
    const parsed = JSON.parse(raw) as { tabs?: unknown };
    if (!Array.isArray(parsed.tabs)) return [];
    return parsed.tabs.flatMap((entry): SavedTab[] => {
      const tab = entry as Partial<SavedTab>;
      if (typeof tab.url !== "string" || !restorable(tab.url)) return [];
      const openedBy =
        tab.openedBy && tab.openedBy.kind === "agent" && typeof tab.openedBy.sessionId === "string"
          ? { kind: "agent" as const, sessionId: tab.openedBy.sessionId }
          : { kind: "user" as const };
      return [{ url: tab.url, title: typeof tab.title === "string" ? tab.title : "", favicon: typeof tab.favicon === "string" ? tab.favicon : null, openedBy }];
    });
  } catch (error) {
    console.warn(`[browser ${projectId}] tabs.json unreadable, ignored:`, error);
    return [];
  }
}

function writeSavedTabs(host: BrowserHost): void {
  if (host.tabsWriteTimer) clearTimeout(host.tabsWriteTimer);
  host.tabsWriteTimer = null;
  const tabs: SavedTab[] = [...host.tabs.values()]
    .filter((tab) => restorable(tab.url))
    .map((tab) => ({ url: tab.url, title: tab.title, favicon: tab.favicon, openedBy: tab.openedBy }));
  const path = tabsFile(host.projectId);
  try {
    mkdirSync(profileDir(host.projectId), { recursive: true });
    // Write-then-rename, so a crash mid-write cannot leave half a file.
    writeFileSync(`${path}.tmp`, JSON.stringify({ version: 1, tabs }, null, 2));
    renameSync(`${path}.tmp`, path);
  } catch (error) {
    console.error(`[browser ${host.projectId}] could not write tabs.json:`, error);
  }
}

/** The saved tabs as the REST shape, for a project with no browser running. */
function savedAsTabs(projectId: string): BrowserTab[] {
  return readSavedTabs(projectId).map((tab, index) => ({
    id: `saved:${index}`,
    url: tab.url,
    title: tab.title,
    favicon: tab.favicon,
    loading: false,
    openedBy: tab.openedBy,
  }));
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

function newHost(projectId: string): BrowserHost {
  return {
    projectId,
    browser: null,
    launching: null,
    version: "",
    cdpEndpoint: null,
    relays: 0,
    tabs: new Map(),
    adopting: new Map(),
    viewers: new Set(),
    lastActivity: now(),
    front: null,
    sessionTabs: new Map(),
    agentTabs: new Map(),
    closing: false,
    ready: false,
    tabsWriteTimer: null,
    tabsBroadcastTimer: null,
  };
}

const running = (host: BrowserHost) => host.browser !== null || host.launching !== null;
const isIdle = (host: BrowserHost) =>
  host.viewers.size === 0 && host.relays === 0 && !host.launching && [...host.tabs.values()].every((tab) => tab.busy === 0);

/** Is a browser up (or coming up) for this project. */
export function isBrowserRunning(projectId: string): boolean {
  const host = hosts.get(projectId);
  return host ? running(host) : false;
}

/** How many browsers are running or launching, server-wide. */
export function runningBrowserCount(): number {
  return [...hosts.values()].filter(running).length;
}

/**
 * The project's browser, launching it if it is not up. Concurrent callers
 * share one launch. At `MAX_BROWSERS` the least recently active idle browser
 * is closed to make room; with none idle this throws `limit`.
 */
export async function getOrLaunch(projectId: string): Promise<BrowserHost> {
  const dir = profileDir(projectId);
  if (stopping) throw new BrowserError("stopping", "the server is restarting");
  await closing.get(projectId);
  let host = hosts.get(projectId);
  if (host?.browser && !host.closing) return host;
  if (host?.launching) return host.launching;
  if (!host) {
    host = newHost(projectId);
    hosts.set(projectId, host);
  }
  const target = host;
  target.closing = false;
  target.ready = false;
  // Eviction is inside the launch promise, so a second caller for this project
  // joins it and a concurrent launch elsewhere counts this one as running.
  target.launching = makeRoom(target)
    .then(() => launch(target, dir))
    .catch((error: unknown) => {
      if (target.viewers.size === 0 && !target.browser) hosts.delete(projectId);
      throw error;
    })
    .finally(() => {
      target.launching = null;
    });
  return target.launching;
}

/** Close least-recently-active idle browsers until `target` fits under the cap. */
async function makeRoom(target: BrowserHost): Promise<void> {
  for (;;) {
    const others = [...hosts.values()].filter((other) => other !== target && running(other));
    if (others.length < MAX_BROWSERS) return;
    const victim = others
      .filter((other) => other.browser && !other.closing && isIdle(other))
      .sort((a, b) => a.lastActivity - b.lastActivity)[0];
    if (!victim) throw new BrowserError("limit", `${MAX_BROWSERS} browsers are already running and none is idle`);
    console.log(`[browser ${victim.projectId}] closed to make room for ${target.projectId}`);
    await closeHost(victim, { forget: true });
  }
}

async function launch(host: BrowserHost, userDataDir: string): Promise<BrowserHost> {
  mkdirSync(userDataDir, { recursive: true });
  const saved = readSavedTabs(host.projectId);
  let launched: Awaited<ReturnType<BrowserLauncher>>;
  try {
    launched = await launcher({ projectId: host.projectId, userDataDir });
  } catch (error) {
    if (error instanceof BrowserError) throw error;
    throw new BrowserError("browser_failed", `Chrome did not start: ${error instanceof Error ? error.message : String(error)}`);
  }
  const { browser } = launched;
  try {
    host.cdpEndpoint = launched.cdpEndpoint ?? null;
    return await adoptLaunched(host, browser, launched.executablePath, saved);
  } catch (error) {
    /* Chrome is up but the host never became usable. The caller forgets a
       host whose launch failed, so a process left here would be reachable by
       nothing — not the sweep, not shutdown. */
    if (host.browser === browser) host.browser = null;
    dropTabs(host);
    await closeBrowser(browser);
    throw error instanceof BrowserError
      ? error
      : new BrowserError("browser_failed", `Chrome did not start: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** A graceful close, then SIGKILL if it has not finished in time. */
async function closeBrowser(browser: Browser): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const closed = await Promise.race([
    browser.close().then(
      () => true,
      () => false,
    ),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), CLOSE_TIMEOUT_MS);
    }),
  ]);
  clearTimeout(timer);
  if (!closed) browser.process()?.kill("SIGKILL");
}

async function adoptLaunched(host: BrowserHost, browser: Browser, executablePath: string, saved: SavedTab[]): Promise<BrowserHost> {
  host.browser = browser;
  host.lastActivity = now();
  host.version = await browser.version().catch(() => "");
  if (host.version) recordBrowserVersion(executablePath, host.version);
  startSweeper();

  browser.on("targetcreated", (target: Target) => {
    if (target.type() !== "page") return;
    const opener = target.opener();
    void target.page().then(async (page) => {
      if (!page) return;
      const tab = await adoptPage(host, page);
      if (tab && opener) await frontOpened(host, opener, tab);
    }).catch((error: unknown) => console.warn(`[browser ${host.projectId}] a new tab:`, error));
  });
  browser.on("disconnected", () => {
    if (host.browser !== browser) return;
    const expected = host.closing;
    host.browser = null;
    dropTabs(host);
    if (!expected) {
      console.error(`[browser ${host.projectId}] Chrome went away`);
      for (const viewer of host.viewers) {
        sendJson(viewer, { type: "error", code: "browser_failed", message: "The browser stopped. The next action relaunches it." });
        sendJson(viewer, { type: "tabs", tabs: [] });
        viewer.front = null;
        sendJson(viewer, { type: "front", tabId: null });
      }
      if (host.viewers.size === 0) hosts.delete(host.projectId);
    }
  });

  const initial = await browser.pages();
  const adopted = (await Promise.all(initial.map((page) => adoptPage(host, page)))).filter(
    (tab): tab is BrowserTabState => tab !== null,
  );
  // Reopen what was open: the launch's own blank tab takes the first URL.
  for (const [index, entry] of saved.entries()) {
    const reuse = index === 0 ? adopted.find((tab) => tab.url === "about:blank" || tab.url === "") : undefined;
    const tab = reuse ?? (await adoptPage(host, await browser.newPage(), entry.openedBy));
    if (!tab) continue;
    tab.openedBy = entry.openedBy;
    tab.title = entry.title;
    tab.favicon = entry.favicon;
    tab.url = entry.url;
    tab.loading = true;
    // Not awaited: a slow page must not hold the panel's first frame.
    void tab.page.goto(entry.url, { waitUntil: "domcontentloaded", timeout: 30_000 }).catch((error: unknown) => {
      if (host.closing || tab.closed) return;
      console.warn(`[browser ${host.projectId}] could not reopen ${entry.url}:`, error instanceof Error ? error.message : error);
    });
  }
  host.front = host.tabs.keys().next().value ?? null;
  host.ready = true;
  scheduleTabsChanged(host);
  return host;
}

/** Make a puppeteer page one of the host's tabs. Idempotent per page: the
    `targetcreated` event and `newPage()` both arrive here for one tab. */
function adoptPage(host: BrowserHost, page: Page, openedBy?: BrowserTab["openedBy"]): Promise<BrowserTabState | null> {
  const existing = host.adopting.get(page);
  const run =
    existing ??
    (async () => {
      const cdp = await page.createCDPSession();
      const info = (await cdp.send("Target.getTargetInfo")) as { targetInfo: { targetId: string } };
      const tab = newTab(host, page, cdp, info.targetInfo.targetId);
      wireTab(host, tab);
      await cdp.send("Page.enable");
      host.tabs.set(tab.id, tab);
      scheduleTabsChanged(host);
      return tab;
    })().catch((error: unknown) => {
      // The page closed while it was being adopted — nothing to keep.
      if (!page.isClosed()) console.warn(`[browser ${host.projectId}] could not adopt a tab:`, error);
      host.adopting.delete(page);
      return null;
    });
  if (!existing) host.adopting.set(page, run);
  return run.then((tab) => {
    if (tab && openedBy) {
      tab.openedBy = openedBy;
      scheduleTabsChanged(host);
    }
    return tab;
  });
}

const openerOf = (host: BrowserHost, id: BrowserTabId): BrowserTab["openedBy"] => {
  const sessionId = host.agentTabs.get(id);
  return sessionId ? { kind: "agent", sessionId } : { kind: "user" };
};

function newTab(host: BrowserHost, page: Page, cdp: CDPSession, id: string): BrowserTabState {
  return {
    id,
    projectId: host.projectId,
    page,
    cdp,
    openedBy: openerOf(host, id),
    url: page.url(),
    title: "",
    favicon: null,
    loading: false,
    queue: Promise.resolve(),
    busy: 0,
    dialog: null,
    dialogWaiters: new Set(),
    agent: null,
    viewport: null,
    cast: {
      running: null,
      op: Promise.resolve(),
      seq: 0,
      lastFrame: null,
      pendingAck: null,
      shown: null,
      sharp: new Map(),
      stillTimer: null,
      inputAt: 0,
      shot: null,
    },
    viewportTimer: null,
    viewportForced: false,
    closed: false,
  };
}

function wireTab(host: BrowserHost, tab: BrowserTabState): void {
  const { page, cdp } = tab;
  const refresh = () => void refreshTabInfo(host, tab);

  page.on("framenavigated", (frame) => {
    if (frame !== page.mainFrame()) return;
    tab.url = page.url();
    refresh();
  });
  cdp.on("Page.frameStartedLoading", (event: { frameId: string }) => {
    // A top-level page's main frame id is its target id.
    if (event.frameId !== tab.id) return;
    tab.loading = true;
    scheduleTabsChanged(host);
  });
  cdp.on("Page.frameStoppedLoading", (event: { frameId: string }) => {
    if (event.frameId !== tab.id) return;
    tab.loading = false;
    refresh();
  });
  cdp.on("Page.screencastFrame", (frame: ScreencastFrame) => onFrame(host, tab, frame));
  cdp.on("Page.javascriptDialogClosed", () => {
    if (!tab.dialog) return;
    tab.dialog = null;
    broadcast(host, { type: "dialog", tabId: tab.id, dialog: null });
  });

  page.on("dialog", (dialog) => {
    const handle = dialog as Dialog;
    const state: BrowserDialog = { type: handle.type(), message: handle.message() };
    if (state.type === "prompt") state.defaultValue = handle.defaultValue();
    tab.dialog = { handle, state };
    broadcast(host, { type: "dialog", tabId: tab.id, dialog: state });
    for (const wake of [...tab.dialogWaiters]) wake();
  });
  page.on("close", () => removeTab(host, tab));
}

async function refreshTabInfo(host: BrowserHost, tab: BrowserTabState): Promise<void> {
  try {
    tab.url = tab.page.url();
    tab.title = await tab.page.title();
    tab.favicon = await tab.page.evaluate(() => {
      const link = document.querySelector<HTMLLinkElement>('link[rel~="icon"]');
      if (link?.href) return link.href;
      return location.protocol === "http:" || location.protocol === "https:" ? `${location.origin}/favicon.ico` : null;
    });
  } catch {
    /* navigated again, or closed, mid-read; the next event refreshes */
  }
  scheduleTabsChanged(host);
}

function removeTab(host: BrowserHost, tab: BrowserTabState): void {
  if (tab.closed) return;
  tab.closed = true;
  host.adopting.delete(tab.page);
  if (tab.viewportTimer) clearTimeout(tab.viewportTimer);
  if (tab.cast.stillTimer) clearTimeout(tab.cast.stillTimer);
  const order = [...host.tabs.keys()];
  const index = order.indexOf(tab.id);
  host.tabs.delete(tab.id);
  host.agentTabs.delete(tab.id);
  if (host.closing) return;
  const neighbour = order[index + 1] ?? order[index - 1] ?? null;
  const fallback = neighbour && host.tabs.has(neighbour) ? neighbour : (host.tabs.keys().next().value ?? null);
  if (host.front === tab.id) host.front = fallback;
  for (const [sessionId, tabId] of host.sessionTabs) if (tabId === tab.id) host.sessionTabs.delete(sessionId);
  for (const viewer of host.viewers) {
    if (viewer.front !== tab.id) continue;
    setFront(host, viewer, fallback);
  }
  scheduleTabsChanged(host);
}

function dropTabs(host: BrowserHost): void {
  host.cdpEndpoint = null;
  for (const fn of goneListeners) fn(host.projectId);
  const wasClosing = host.closing;
  host.closing = true;
  for (const tab of [...host.tabs.values()]) removeTab(host, tab);
  host.closing = wasClosing;
  host.tabs.clear();
  host.adopting.clear();
  // Their ids went with this Chrome.
  host.sessionTabs.clear();
  host.agentTabs.clear();
  host.front = null;
  host.ready = false;
}

/** Close Chrome, keeping the profile and writing `tabs.json` first. With
    `forget` the host is dropped and its viewers are closed (4000). */
function closeHost(host: BrowserHost, options: { forget: boolean }): Promise<void> {
  host.closing = true;
  const previous = closing.get(host.projectId) ?? Promise.resolve();
  const run = previous.then(() => doClose(host, options));
  const settled = run.finally(() => {
    if (closing.get(host.projectId) === settled) closing.delete(host.projectId);
  });
  closing.set(host.projectId, settled);
  return settled;
}

async function doClose(host: BrowserHost, { forget }: { forget: boolean }): Promise<void> {
  if (host.launching) await host.launching.catch(() => {});
  const browser = host.browser;
  if (host.ready) writeSavedTabs(host);
  host.closing = true;
  if (host.tabsBroadcastTimer) clearTimeout(host.tabsBroadcastTimer);
  host.tabsBroadcastTimer = null;
  if (host.tabsWriteTimer) clearTimeout(host.tabsWriteTimer);
  host.tabsWriteTimer = null;
  if (forget) {
    hosts.delete(host.projectId);
    for (const viewer of [...host.viewers]) {
      try {
        if (stopping) viewer.ws.close(RESTARTING, "the server is restarting");
        else viewer.ws.close(BROWSER_CLOSE.closed, "browser closed");
      } catch {
        /* already gone */
      }
    }
    host.viewers.clear();
  }
  if (browser) await closeBrowser(browser);
  host.browser = null;
  dropTabs(host);
  host.closing = false;
}

function startSweeper(): void {
  if (sweeper) return;
  sweeper = setInterval(() => void sweepBrowsers(), SWEEP_MS);
  sweeper.unref?.();
}

/** Close every browser that has had no viewer and no activity for `IDLE_MS`.
    The minute sweep calls this; tests call it with a fake clock. */
export async function sweepBrowsers(): Promise<string[]> {
  const reclaimed: string[] = [];
  const t = now();
  for (const host of [...hosts.values()]) {
    if (!host.browser || host.closing || !isIdle(host)) continue;
    if (t - host.lastActivity <= IDLE_MS) continue;
    console.log(`[browser ${host.projectId}] closed (idle)`);
    reclaimed.push(host.projectId);
    await closeHost(host, { forget: true });
  }
  if (hosts.size === 0 && sweeper) {
    clearInterval(sweeper);
    sweeper = null;
  }
  return reclaimed;
}

/**
 * Close a project's browser, or every browser without `projectId` (shutdown).
 * `deleteProfile` also removes `data/browsers/<projectId>` — logins, cache and
 * `tabs.json` — which is what deleting the project means. Viewers are closed
 * with 4000. Resolves to how many browsers were closed.
 */
export async function killProjectBrowsers(
  projectId?: string,
  { deleteProfile = false }: { deleteProfile?: boolean } = {},
): Promise<number> {
  const targets = [...hosts.values()].filter((host) => !projectId || host.projectId === projectId);
  let killed = 0;
  await Promise.all(
    targets.map(async (host) => {
      if (running(host)) killed += 1;
      await closeHost(host, { forget: true });
    }),
  );
  if (deleteProfile) {
    const ids = projectId ? [projectId] : targets.map((host) => host.projectId);
    for (const id of ids) {
      try {
        rmSync(profileDir(id), { recursive: true, force: true });
      } catch (error) {
        if (!(error instanceof BrowserError)) console.error(`[browser ${id}] could not delete the profile:`, error);
      }
    }
  }
  if (hosts.size === 0 && sweeper) {
    clearInterval(sweeper);
    sweeper = null;
  }
  return killed;
}

// ---------------------------------------------------------------------------
// Tabs: the internal API (routes, the socket, the MCP route to come)
// ---------------------------------------------------------------------------

const describeTab = (tab: BrowserTabState): BrowserTab => ({
  id: tab.id,
  url: tab.url,
  title: tab.title,
  favicon: tab.favicon,
  loading: tab.loading,
  openedBy: tab.openedBy,
});

/** The project's tabs: the live ones, or what `tabs.json` will reopen. */
export function listTabs(projectId: string): { running: boolean; tabs: BrowserTab[] } {
  const host = hosts.get(projectId);
  if (host?.browser && host.ready) return { running: true, tabs: [...host.tabs.values()].map(describeTab) };
  return { running: false, tabs: savedAsTabs(projectId) };
}

/** A live tab of this project, or undefined. Scoped by project, so an id from
    one project's browser is never usable against another. */
export function findTab(projectId: string, tabId: BrowserTabId): BrowserTabState | undefined {
  const tab = hosts.get(projectId)?.tabs.get(tabId);
  return tab && !tab.closed ? tab : undefined;
}

function requireTab(projectId: string, tabId: BrowserTabId): BrowserTabState {
  const tab = findTab(projectId, tabId);
  if (!tab) throw new BrowserError("no_tab", "no such tab");
  return tab;
}

/** Open a tab (about:blank without a URL), launching the browser if needed.
    Navigation is started, not waited for. */
export async function openTab(
  projectId: string,
  { url, openedBy = { kind: "user" } }: { url?: string; openedBy?: BrowserTab["openedBy"] } = {},
): Promise<BrowserTab> {
  const target = url === undefined ? undefined : checkUrl(url);
  const host = await getOrLaunch(projectId);
  touch(host);
  if (!host.browser) throw new BrowserError("browser_failed", "the browser stopped while opening a tab");
  const page = await host.browser.newPage();
  const tab = await adoptPage(host, page, openedBy);
  if (!tab) throw new BrowserError("browser_failed", "the new tab closed before it opened");
  if (target) startNavigation(host, tab, () => tab.page.goto(target, { waitUntil: "domcontentloaded", timeout: 30_000 }));
  return describeTab(tab);
}

/** Close a tab. False when there is no such tab. Never launches. */
export async function closeTab(projectId: string, tabId: BrowserTabId): Promise<boolean> {
  const tab = findTab(projectId, tabId);
  if (!tab) return false;
  const host = hosts.get(projectId);
  if (host) touch(host);
  /* `page.close()` can wait forever when it lands within a few ms of a
     navigation committing (seen ~1 in 15 on a fresh tab's `data:` load,
     puppeteer-core 25 / Chrome 151). The browser-level `Target.closeTarget`
     finishes it, and puppeteer's own close handler then removes the tab. */
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stuck = new Promise<"stuck">((resolve) => {
    timer = setTimeout(() => resolve("stuck"), CLOSE_TIMEOUT_MS);
  });
  const outcome = await Promise.race([tab.page.close({ runBeforeUnload: false }), stuck]);
  clearTimeout(timer);
  if (outcome === "stuck" && host?.browser) {
    const root = await host.browser.target().createCDPSession();
    try {
      await root.send("Target.closeTarget", { targetId: tab.id });
    } finally {
      await root.detach().catch(() => {});
    }
    removeTab(host, tab);
  }
  return true;
}

/**
 * Run `fn` with the tab to itself: one input stream per tab, so a person's
 * keystrokes and an agent's click land in order rather than interleaved.
 * Counts as activity, and the browser is not idle (or evictable) while it runs.
 */
export function runExclusive<T>(projectId: string, tabId: BrowserTabId, fn: (tab: BrowserTabState) => Promise<T>): Promise<T> {
  const tab = requireTab(projectId, tabId);
  const host = hosts.get(projectId);
  if (host) touch(host);
  tab.busy += 1;
  const result = tab.queue.then(() => {
    if (tab.closed) throw new BrowserError("no_tab", "the tab closed");
    return fn(tab);
  });
  tab.queue = result.then(
    () => undefined,
    () => undefined,
  );
  return result.finally(() => {
    tab.busy -= 1;
    if (host) touch(host);
  });
}

/**
 * `work`, or `{ dialog: true }` as soon as a JavaScript dialog opens on the tab.
 * An `alert()` fired by a click or an evaluate blocks the CDP call that caused
 * it until the dialog is answered — and that call holds the tab's queue, which
 * the answer would otherwise wait behind. Use inside `runExclusive`. The
 * abandoned call finishes once the dialog closes; its outcome is dropped.
 */
export async function untilDialog<T>(tab: BrowserTabState, work: Promise<T>): Promise<{ dialog: false; value: T } | { dialog: true }> {
  work.catch(() => {});
  if (tab.dialog) return { dialog: true };
  let wake: (() => void) | undefined;
  const opened = new Promise<{ dialog: true }>((resolve) => {
    wake = () => resolve({ dialog: true });
    tab.dialogWaiters.add(wake);
  });
  try {
    return await Promise.race([work.then((value) => ({ dialog: false as const, value })), opened]);
  } finally {
    if (wake) tab.dialogWaiters.delete(wake);
  }
}

/** What an agent is doing in a tab (null when it finished), fanned to every
    viewer for the overlay. Counts as activity. */
export function emitAgentActivity(projectId: string, tabId: BrowserTabId, activity: BrowserAgentActivity | null): void {
  const host = hosts.get(projectId);
  const tab = host?.tabs.get(tabId);
  if (!host || !tab) return;
  touch(host);
  tab.agent = activity;
  broadcast(host, { type: "agent", tabId, activity });
}

/** These threads' agent went to this tab, so a panel of theirs opens on it. A
    panel that is open already is not moved: it decides that itself. */
export function agentTab(projectId: string, sessionIds: string[], tabId: BrowserTabId): void {
  const host = hosts.get(projectId);
  for (const sessionId of sessionIds) host?.sessionTabs.set(sessionId, tabId);
}

/** An agent asked for this tab. It may be here before the answer that names it. */
export function agentOpenedTab(projectId: string, tabId: BrowserTabId, sessionId: string): void {
  const host = hosts.get(projectId);
  if (!host) return;
  host.agentTabs.set(tabId, sessionId);
  const tab = host.tabs.get(tabId);
  if (!tab) return;
  tab.openedBy = { kind: "agent", sessionId };
  scheduleTabsChanged(host);
}

/** The server is going: every browser is closed as `killProjectBrowsers` does, no
    new one starts, and panels are told to come back. */
export function shutdownBrowsers(): Promise<number> {
  stopping = true;
  return killProjectBrowsers();
}
/** Tests: a server that did not go after all. */
export function _resumeForTest(): void {
  stopping = false;
}

/* The project's browser moved to a desktop app or back: what these panels show
   is the server's either way, and they say which one the agents are in. */
onClaimChange((projectId) => {
  const host = hosts.get(projectId);
  if (host) broadcast(host, { type: "desktop", held: isClaimed(projectId) });
});

/** Activity: input, a tool call, a viewer arriving or leaving. */
function touch(host: BrowserHost): void {
  host.lastActivity = now();
}

// ---------------------------------------------------------------------------
// The `/cdp` relay's door (browser-cdp.ts)
// ---------------------------------------------------------------------------

const goneListeners = new Set<(projectId: string) => void>();

/** Called whenever a project's Chrome goes away (closed, crashed, evicted):
    the relay closes every client it had on it. Returns the unsubscribe. */
export function onBrowserGone(fn: (projectId: string) => void): () => void {
  goneListeners.add(fn);
  return () => goneListeners.delete(fn);
}

/** The project's Chrome, launched if needed, as the loopback websocket the
    relay dials. Throws `BrowserError` (`unavailable`, `limit`, ...) like any
    launch, and `unavailable` when this browser offers no CDP port. */
export async function cdpEndpointFor(projectId: string): Promise<string> {
  const host = await getOrLaunch(projectId);
  if (!host.cdpEndpoint) throw new BrowserError("unavailable", "this browser has no CDP endpoint");
  return host.cdpEndpoint;
}

/** A relay connection opened (+1) or closed (-1) on the project's browser.
    An open one keeps the browser off the idle sweep and out of eviction. */
export function countRelay(projectId: string, delta: 1 | -1): void {
  const host = hosts.get(projectId);
  if (!host) return;
  host.relays = Math.max(0, host.relays + delta);
  touch(host);
}

/** One relayed `Input.*` frame, through the tab's queue beside the panel's
    own input. `send` forwards the frame and resolves on Chrome's answer. A
    dialog opening on the tab releases the queue (the `untilDialog` rule), so
    an agent click that opens `alert()` cannot freeze the panel's answer. A tab
    the host does not know yet (just created over the relay) is not queued. */
export function relayInput(projectId: string, tabId: BrowserTabId, send: () => Promise<unknown>): Promise<unknown> {
  if (!findTab(projectId, tabId)) return send();
  return runExclusive(projectId, tabId, async (tab) => {
    const sent = send();
    const outcome = await untilDialog(tab, sent);
    // The answer still reaches the client when the dialog closes; only the queue moves on.
    return outcome.dialog ? undefined : outcome.value;
  });
}

// ---------------------------------------------------------------------------
// Navigation
// ---------------------------------------------------------------------------

/** A URL the browser may be sent to. No blocking beyond refusing what is not
    a navigation at all: v1 browses from the server's network like its
    terminal does (docs/plans/browser.md, Risks). */
function checkUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new BrowserError("bad_command", `not a URL: ${url}`);
  }
  if (parsed.protocol === "javascript:") throw new BrowserError("bad_command", "javascript: URLs are not navigations");
  return parsed.href;
}

/** Start a navigation without holding anything for its duration, and report
    a failure that is not just another navigation superseding it. */
function startNavigation(host: BrowserHost, tab: BrowserTabState, go: () => Promise<unknown>, viewer?: Viewer): void {
  touch(host);
  void go().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    if (/ERR_ABORTED|frame was detached|Target closed|Session closed/i.test(message)) return;
    const report = { type: "error", code: "navigation_failed", message, command: "navigate", tabId: tab.id } as const;
    if (viewer) sendJson(viewer, report);
    else broadcast(host, report);
  });
}

// ---------------------------------------------------------------------------
// Viewers
// ---------------------------------------------------------------------------

function sendJson(viewer: Viewer, message: BrowserServerMessage): void {
  const { ws } = viewer;
  if (ws.readyState !== ws.OPEN) return;
  try {
    ws.send(JSON.stringify(message));
  } catch {
    /* the socket is going away; its close handler detaches it */
  }
}

function sendFrame(viewer: Viewer, frame: Uint8Array): void {
  const { ws } = viewer;
  if (ws.readyState !== ws.OPEN || ws.bufferedAmount > MAX_BUFFERED_BYTES) return;
  if (!canTake(viewer)) {
    // Newest wins: an older held frame is a picture nobody needs any more.
    viewer.held = frame;
    return;
  }
  try {
    ws.send(frame, { binary: true });
    viewer.unacked += 1;
  } catch {
    /* as above */
  }
}

function broadcast(host: BrowserHost, message: BrowserServerMessage): void {
  for (const viewer of host.viewers) sendJson(viewer, message);
}

/** Tabs changed: fan the list (coalesced) and rewrite `tabs.json` (debounced). */
function scheduleTabsChanged(host: BrowserHost): void {
  if (host.closing || !host.ready) return;
  if (!host.tabsBroadcastTimer) {
    host.tabsBroadcastTimer = setTimeout(() => {
      host.tabsBroadcastTimer = null;
      broadcast(host, { type: "tabs", tabs: [...host.tabs.values()].map(describeTab) });
    }, TABS_BROADCAST_DEBOUNCE_MS);
    host.tabsBroadcastTimer.unref?.();
  }
  if (host.tabsWriteTimer) clearTimeout(host.tabsWriteTimer);
  host.tabsWriteTimer = setTimeout(() => writeSavedTabs(host), TABS_WRITE_DEBOUNCE_MS);
  host.tabsWriteTimer.unref?.();
}

function viewportMessage(tab: BrowserTabState): BrowserViewportMessage | null {
  if (!tab.viewport) return null;
  const { width, height, dpr, owner } = tab.viewport;
  return { type: "viewport", tabId: tab.id, width, height, dpr, owner };
}

/** Move a viewer to a tab (or none), restart the casts that changes, and send
    it `front` plus the cached frame so it draws at once. */
function setFront(host: BrowserHost, viewer: Viewer, tabId: BrowserTabId | null): void {
  const previous = viewer.front;
  viewer.front = tabId && host.tabs.has(tabId) ? tabId : null;
  if (viewer.touching !== viewer.front) liftFingers(host, viewer);
  sendJson(viewer, { type: "front", tabId: viewer.front });
  if (previous && previous !== viewer.front) {
    // A frame held for the old tab is not one this viewer will draw.
    viewer.held = null;
    const old = host.tabs.get(previous);
    if (old) {
      releaseCast(host, old);
      updateCast(host, old);
    }
  }
  const tab = viewer.front ? host.tabs.get(viewer.front) : undefined;
  if (!tab) return;
  if (tab.cast.lastFrame) sendFrame(viewer, tab.cast.lastFrame);
  // A tab nobody sized yet takes this viewer's size.
  if (!tab.viewport && viewer.viewport) scheduleViewport(host, tab, viewer, 0);
  updateCast(host, tab);
}

/**
 * Attach a viewer socket to a project's browser, launching it if needed. The
 * caller has checked the token and that the project exists. Refusals close
 * the socket with the contract's code and the reason as the close text.
 */
export async function attachBrowserViewer(projectId: string, sessionId: string | null, ws: WebSocket): Promise<void> {
  const viewer: Viewer = { id: randomUUID(), ws, sessionId, front: null, viewport: null, acking: false, unacked: 0, held: null, seq: 0, reading: "no", touching: null };
  let host: BrowserHost;
  // Commands that arrive while Chrome launches wait for it, in order.
  const pending: unknown[] = [];
  let attached = false;
  let gone = false;
  ws.on("message", (raw, isBinary) => {
    if (isBinary) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(String(raw));
    } catch {
      sendJson(viewer, { type: "error", code: "bad_command", message: "not JSON" });
      return;
    }
    if (!attached) pending.push(parsed);
    else void handleRaw(parsed);
  });
  const detach = () => {
    gone = true;
    const live = hosts.get(projectId);
    if (!live || !live.viewers.delete(viewer)) return;
    touch(live);
    liftFingers(live, viewer);
    const tab = viewer.front ? live.tabs.get(viewer.front) : undefined;
    if (tab) {
      // It may have been the watcher Chrome's held ack was waiting on.
      releaseCast(live, tab);
      updateCast(live, tab);
    }
  };
  ws.on("close", detach);
  ws.on("error", detach);

  let chain: Promise<void> = Promise.resolve();
  /* The newest command on the chain, while it has not started: motion that
     arrives behind it merges into it (`coalesceInput`) instead of queueing a
     dispatch of its own, so input never backs up behind a busy Chrome. */
  let tail: { command: unknown; started: boolean } | null = null;
  const handleRaw = (parsed: unknown) => {
    if ((parsed as { type?: unknown } | null)?.type === "frameAck") {
      // Pacing, not a command: never queued behind input.
      const live = hosts.get(projectId);
      if (live?.viewers.has(viewer)) onFrameAck(live, viewer);
      return chain;
    }
    if (tail && !tail.started) {
      const prev = CommandSchema.safeParse(tail.command);
      const next = CommandSchema.safeParse(parsed);
      const merged = prev.success && next.success ? coalesceInput(prev.data, next.data) : null;
      if (merged) {
        tail.command = merged;
        return chain;
      }
    }
    const entry = { command: parsed, started: false };
    tail = entry;
    chain = chain.then(() => {
      entry.started = true;
      return handleCommand(projectId, viewer, entry.command);
    });
    return chain;
  };

  try {
    host = await getOrLaunch(projectId);
  } catch (error) {
    const failure = error instanceof BrowserError ? error : new BrowserError("browser_failed", String(error));
    const code =
      failure.code === "stopping" ? RESTARTING : failure.code === "unavailable" ? BROWSER_CLOSE.unavailable : failure.code === "limit" ? BROWSER_CLOSE.limit : BROWSER_CLOSE.closed;
    // A close reason is capped at 123 bytes.
    ws.close(code, failure.message.slice(0, 120));
    return;
  }
  if (gone) return;
  host.viewers.add(viewer);
  touch(host);
  attached = true;

  sendJson(viewer, { type: "hello", version: BROWSER_PROTOCOL_VERSION, viewerId: viewer.id, browserVersion: host.version, frameAcks: true, typing: true, touch: true });
  if (isClaimed(projectId)) sendJson(viewer, { type: "desktop", held: true });
  sendJson(viewer, { type: "tabs", tabs: [...host.tabs.values()].map(describeTab) });
  // An agent's tab may not be adopted yet, and then the panel goes there when it is.
  const own = sessionId ? host.sessionTabs.get(sessionId) : undefined;
  const front =
    (own && host.tabs.has(own) ? own : null) || (host.front && host.tabs.has(host.front) ? host.front : null) || (host.tabs.keys().next().value ?? null);
  viewer.front = front;
  sendJson(viewer, { type: "front", tabId: front });
  for (const tab of host.tabs.values()) {
    if (tab.dialog) sendJson(viewer, { type: "dialog", tabId: tab.id, dialog: tab.dialog.state });
    if (tab.agent) sendJson(viewer, { type: "agent", tabId: tab.id, activity: tab.agent });
    const viewport = viewportMessage(tab);
    if (viewport) sendJson(viewer, viewport);
  }
  const frontTab = front ? host.tabs.get(front) : undefined;
  if (frontTab) {
    if (frontTab.cast.lastFrame) sendFrame(viewer, frontTab.cast.lastFrame);
    updateCast(host, frontTab);
  }
  for (const parsed of pending.splice(0)) void handleRaw(parsed);
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

const tabIdField = z.string().min(1).max(200);
const finite = z.number().finite();
const modifiers = z.number().int().min(0).max(15);
const seq = z.number().int().min(0).optional();
const textRange = z.object({ start: z.number().int().min(0), end: z.number().int().min(0) }).refine((r) => r.start <= r.end, "a range ends before it starts");

const CommandSchema = z.union([
  z.object({ type: z.literal("frameAck") }),
  z.object({ type: z.literal("navigate"), tabId: tabIdField, action: z.literal("url"), url: z.string().min(1).max(32_768) }),
  z.object({ type: z.literal("navigate"), tabId: tabIdField, action: z.enum(["back", "forward", "reload", "stop"]) }),
  z.object({ type: z.literal("tab"), action: z.literal("new"), url: z.string().min(1).max(32_768).optional() }),
  z.object({ type: z.literal("tab"), action: z.enum(["close", "select"]), tabId: tabIdField }),
  z.object({ type: z.literal("viewport"), width: finite, height: finite, dpr: finite, force: z.boolean().optional() }),
  z.object({
    type: z.literal("mouse"),
    tabId: tabIdField,
    event: z.enum(["mousePressed", "mouseReleased", "mouseMoved"]),
    x: finite,
    y: finite,
    button: z.enum(["none", "left", "middle", "right", "back", "forward"]),
    buttons: z.number().int().min(0),
    clickCount: z.number().int().min(0).max(3),
    modifiers,
  }),
  z.object({ type: z.literal("wheel"), tabId: tabIdField, x: finite, y: finite, deltaX: finite, deltaY: finite, modifiers }),
  z.object({
    type: z.literal("key"),
    tabId: tabIdField,
    event: z.enum(["keyDown", "keyUp"]),
    key: z.string().max(64),
    code: z.string().max(64),
    modifiers,
    text: z.string().max(16).optional(),
    keyCode: z.number().int().optional(),
    location: z.number().int().min(0).max(3).optional(),
    repeat: z.boolean().optional(),
    seq,
  }),
  z.object({ type: z.literal("text"), tabId: tabIdField, text: z.string().max(100_000), seq }),
  z.object({ type: z.literal("compose"), tabId: tabIdField, text: z.string().max(10_000), range: textRange.optional(), seq }),
  z.object({ type: z.literal("replace"), tabId: tabIdField, text: z.string().max(100_000), range: textRange, seq }),
  z.object({
    type: z.literal("touch"),
    tabId: tabIdField,
    event: z.enum(["start", "move", "end", "cancel"]),
    points: z.array(z.object({ id: z.number().int().min(0).max(15), x: finite, y: finite })).max(10),
    seq,
  }),
  z.object({ type: z.literal("grip"), tabId: tabIdField, x: finite, y: finite, ask: z.number().int().min(0) }),
  z.object({ type: z.literal("dialog"), tabId: tabIdField, accept: z.boolean(), promptText: z.string().max(100_000).optional() }),
  z.object({ type: z.literal("watch"), tabId: tabIdField.nullable() }),
]);

// The schema and the contract must describe the same commands.
type ParsedCommand = z.infer<typeof CommandSchema>;
const _contractCheck: (command: ParsedCommand) => BrowserCommand = (command) => command;
void _contractCheck;

async function handleCommand(projectId: string, viewer: Viewer, raw: unknown): Promise<void> {
  const parsed = CommandSchema.safeParse(raw);
  const type = (raw as { type?: unknown } | null)?.type;
  const named = typeof type === "string" ? (type as BrowserCommand["type"]) : undefined;
  if (!parsed.success) {
    sendJson(viewer, { type: "error", code: "bad_command", message: parsed.error.issues[0]?.message ?? "bad command", command: named });
    return;
  }
  const command = parsed.data;
  const tabId = "tabId" in command && command.tabId ? command.tabId : undefined;
  try {
    // A crashed browser comes back on the next command, as the contract says.
    const host = await getOrLaunch(projectId);
    if (!host.viewers.has(viewer)) return;
    touch(host);
    await run(host, viewer, command);
  } catch (error) {
    const failure =
      error instanceof BrowserError
        ? error
        : new BrowserError("internal", error instanceof Error ? error.message : String(error));
    const code: BrowserErrorCode =
      failure.code === "unavailable" || failure.code === "limit" || failure.code === "stopping" ? "browser_failed" : failure.code;
    sendJson(viewer, { type: "error", code, message: failure.message, command: command.type, tabId });
  }
}

async function run(host: BrowserHost, viewer: Viewer, command: ParsedCommand): Promise<void> {
  const { projectId } = host;
  switch (command.type) {
    case "frameAck":
      // Taken on arrival (`handleRaw`); one that reached here is a no-op.
      return;
    case "navigate": {
      const tab = requireTab(projectId, command.tabId);
      if (command.action === "url") {
        const url = checkUrl(command.url);
        startNavigation(host, tab, () => tab.page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 }), viewer);
      } else if (command.action === "back") {
        startNavigation(host, tab, () => tab.page.goBack({ waitUntil: "domcontentloaded", timeout: 30_000 }), viewer);
      } else if (command.action === "forward") {
        startNavigation(host, tab, () => tab.page.goForward({ waitUntil: "domcontentloaded", timeout: 30_000 }), viewer);
      } else if (command.action === "reload") {
        startNavigation(host, tab, () => tab.page.reload({ waitUntil: "domcontentloaded", timeout: 30_000 }), viewer);
      } else {
        await tab.cdp.send("Page.stopLoading");
      }
      return;
    }
    case "tab": {
      if (command.action === "new") {
        const tab = await openTab(projectId, { url: command.url, openedBy: { kind: "user" } });
        await selectTab(host, viewer, tab.id);
      } else if (command.action === "close") {
        if (!(await closeTab(projectId, command.tabId))) throw new BrowserError("no_tab", "no such tab");
      } else {
        requireTab(projectId, command.tabId);
        await selectTab(host, viewer, command.tabId);
      }
      return;
    }
    case "watch":
      if (command.tabId !== null) requireTab(projectId, command.tabId);
      setFront(host, viewer, command.tabId);
      return;
    case "viewport": {
      const size = clampViewport(command);
      /* `resized` is this panel changing its own size. The first size a viewer
         ever declares is a panel opening (or reconnecting), not a person
         resizing: it takes a tab nobody has sized, and leaves one an agent
         claimed alone. */
      const resized =
        !!command.force ||
        (!!viewer.viewport &&
          (viewer.viewport.width !== size.width ||
            viewer.viewport.height !== size.height ||
            viewer.viewport.dpr !== size.dpr));
      viewer.viewport = size;
      const tab = viewer.front ? host.tabs.get(viewer.front) : undefined;
      if (!tab) return;
      // A resize, or Reset, is a person taking the size back; a repeat, and a
      // panel that has only just opened, do not override an agent.
      if (resized || tab.viewport?.owner.kind !== "agent") scheduleViewport(host, tab, viewer, 0, resized);
      return;
    }
    case "dialog": {
      const tab = requireTab(projectId, command.tabId);
      const pending = tab.dialog;
      if (!pending) throw new BrowserError("bad_command", "this tab has no dialog open");
      tab.dialog = null;
      broadcast(host, { type: "dialog", tabId: tab.id, dialog: null });
      if (command.accept) await pending.handle.accept(command.promptText);
      else await pending.handle.dismiss();
      return;
    }
    case "mouse":
    case "wheel":
    case "key":
    case "text":
    case "compose":
    case "replace":
    case "touch": {
      const tab = requireTab(projectId, command.tabId);
      if (command.type === "touch") viewer.touching = command.points.length > 0 ? tab.id : null;
      tab.cast.inputAt = Date.now();
      followInput(host, tab, viewer);
      // A click that opens an alert must not hold the queue the answer needs.
      await runExclusive(projectId, tab.id, (t) => untilDialog(t, command.type === "touch" ? dispatchTouch(t, command) : dispatchInput(t.cdp, command)));
      if ("seq" in command && command.seq !== undefined) viewer.seq = command.seq;
      const moves =
        command.type === "wheel" ||
        (command.type === "mouse" && command.event !== "mouseReleased") ||
        (command.type === "touch" && command.event !== "end");
      if (!moves) sayField(viewer, tab);
      return;
    }
    case "grip": {
      const tab = requireTab(projectId, command.tabId);
      const { ask } = command;
      const scale = await zoomOf(tab);
      const expression = `(${READ_GRIP})(${command.x / scale}, ${command.y / scale})`;
      const read = await untilDialog(
        tab,
        tab.cdp.send("Runtime.evaluate", { expression, returnByValue: true, includeCommandLineAPI: true }),
      );
      const takes = GripSchema.safeParse(read.dialog ? null : read.value.result.value);
      sendJson(viewer, { type: "grip", tabId: tab.id, ask, takes: takes.success ? takes.data : null });
      return;
    }
  }
}

async function selectTab(host: BrowserHost, viewer: Viewer, tabId: BrowserTabId): Promise<void> {
  const tab = requireTab(host.projectId, tabId);
  host.front = tabId;
  if (viewer.sessionId) host.sessionTabs.set(viewer.sessionId, tabId);
  setFront(host, viewer, tabId);
  await tab.page.bringToFront();
}

/** A tab the page opened (a `target=_blank` link, `window.open`) comes to the
    front of every viewer looking at its opener, as a browser's own does and as
    the desktop host's `setWindowOpenHandler` does. A tab with no opener (the
    strip's +, an agent's `Target.createTarget`) is selected by whoever asked.
    A middle-click or Ctrl+click on a link is a background tab, and Chrome opens
    it with no `openerId` at all, so it never reaches here and stays behind. */
async function frontOpened(host: BrowserHost, opener: Target, tab: BrowserTabState): Promise<void> {
  const openerPage = await opener.page();
  const from = openerPage ? [...host.tabs.values()].find((candidate) => candidate.page === openerPage) : undefined;
  if (!from || tab.closed) return;
  if (host.front === from.id) host.front = tab.id;
  let moved = false;
  for (const viewer of host.viewers) {
    if (viewer.front !== from.id) continue;
    if (viewer.sessionId) host.sessionTabs.set(viewer.sessionId, tab.id);
    setFront(host, viewer, tab.id);
    moved = true;
  }
  if (moved) await tab.page.bringToFront();
}

/** UTF-16 units of a field's text said on each side of the selection. */
const FIELD_CONTEXT = 1024;

/** Runs in the page: what its focus is in, through same-origin frames and open
    shadow roots. Never the text of a password. */
const READ_FIELD = `(() => {
  let e = document.activeElement;
  for (;;) {
    let inner = e && e.shadowRoot && e.shadowRoot.activeElement;
    if (!inner && e && e.tagName === "IFRAME") { try { inner = e.contentDocument && e.contentDocument.activeElement; } catch {} }
    if (!inner) break;
    e = inner;
  }
  if (!e || e.disabled || e.readOnly) return null;
  const part = (text, start, end, password, multiline) => {
    const offset = Math.max(0, start - ${FIELD_CONTEXT});
    return { text: password ? "" : text.slice(offset, end + ${FIELD_CONTEXT}), offset: password ? 0 : offset, start: password ? 0 : start, end: password ? 0 : end, password, multiline };
  };
  if (e.tagName === "TEXTAREA" || (e.tagName === "INPUT" && !/^(button|checkbox|color|file|hidden|image|radio|range|reset|submit|date|datetime-local|month|time|week)$/.test(e.type))) {
    const text = String(e.value), start = e.selectionStart ?? text.length;
    return part(text, start, e.selectionEnd ?? start, e.type === "password", e.tagName === "TEXTAREA");
  }
  if (!e.isContentEditable) return null;
  const s = e.ownerDocument.getSelection();
  if (!s || !s.rangeCount || !e.contains(s.anchorNode)) return part("", 0, 0, false, true);
  const range = s.getRangeAt(0), before = range.cloneRange();
  before.selectNodeContents(e);
  before.setEnd(range.startContainer, range.startOffset);
  const start = before.toString().length;
  return part(e.textContent, start, start + range.toString().length, false, true);
})()`;

const FieldSchema = z
  .object({
    text: z.string().max(200_000),
    offset: z.number().int().min(0),
    start: z.number().int().min(0),
    end: z.number().int().min(0),
    password: z.boolean(),
    multiline: z.boolean(),
  })
  .nullable();

/** Runs in the page with DevTools' own `getEventListeners`: whether a finger at
    this place is for the page to follow, and which way. A slider is; so is what
    says so with `touch-action`, or listens to moves it may refuse (`passive`
    is false). Listeners of the whole document are not a sign of it. */
const READ_GRIP = `(x, y) => {
  const view = visualViewport;
  x += view.offsetLeft; y += view.offsetTop;
  let e = document.elementFromPoint(x, y);
  for (;;) {
    let inner = null;
    if (e && e.shadowRoot) inner = e.shadowRoot.elementFromPoint(x, y);
    else if (e && e.tagName === "IFRAME") {
      const box = e.getBoundingClientRect();
      try { inner = e.contentDocument && e.contentDocument.elementFromPoint(x - box.left - e.clientLeft, y - box.top - e.clientTop); } catch {}
      if (inner) { x -= box.left + e.clientLeft; y -= box.top + e.clientTop; }
    }
    if (!inner || inner === e) break;
    e = inner;
  }
  for (; e && e !== e.ownerDocument.body && e !== e.ownerDocument.documentElement; e = e.parentElement || (e.getRootNode().host ?? null)) {
    if (e.tagName === "INPUT" && e.type === "range") return "all";
    const action = getComputedStyle(e).touchAction;
    if (action === "none" || action === "pinch-zoom") return "all";
    if ((getEventListeners(e).touchmove || []).some((l) => !l.passive)) return "all";
    if (/pan-(y|up|down)/.test(action) && !/pan-(x|left|right)/.test(action)) return "x";
    if (/pan-(x|left|right)/.test(action) && !/pan-(y|up|down)/.test(action)) return "y";
  }
  return null;
}`;
const GripSchema = z.enum(["all", "x", "y"]).nullable();

/** How far the reader has pinched into the page. */
async function zoomOf(tab: BrowserTabState): Promise<number> {
  const metrics = await tab.cdp.send("Page.getLayoutMetrics");
  return metrics.cssVisualViewport.scale || 1;
}

/** A viewer that goes, or turns to another tab, leaves no finger on the page. */
function liftFingers(host: BrowserHost, viewer: Viewer): void {
  const tab = viewer.touching ? host.tabs.get(viewer.touching) : undefined;
  viewer.touching = null;
  if (tab && !tab.closed) void tab.cdp.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] }).catch(() => {});
}

/** Tell a viewer what the focus is in after what it did. One reading at a time:
    what comes meanwhile is answered by one more after it. */
function sayField(viewer: Viewer, tab: BrowserTabState): void {
  if (viewer.reading !== "no") {
    viewer.reading = "again";
    return;
  }
  // The page answers nothing while it is stopped on a dialog.
  if (tab.dialog || tab.closed) return;
  viewer.reading = "yes";
  const { seq } = viewer;
  void untilDialog(tab, tab.cdp.send("Runtime.evaluate", { expression: READ_FIELD, returnByValue: true }))
    .then((answer) => {
      if (answer.dialog) return;
      const read = FieldSchema.safeParse(answer.value.result.value);
      if (read.success && viewer.front === tab.id) sendJson(viewer, { type: "field", tabId: tab.id, seq, field: read.data });
    })
    .catch(() => {
      /* the page went away under the reading; the next input asks again */
    })
    .finally(() => {
      const again = viewer.reading === "again";
      viewer.reading = "no";
      const front = viewer.front ? tabOf(tab.projectId, viewer.front) : undefined;
      if (again && front) sayField(viewer, front);
    });
}

const tabOf = (projectId: string, tabId: BrowserTabId) => hosts.get(projectId)?.tabs.get(tabId);

type InputCommand = Extract<ParsedCommand, { type: "mouse" | "wheel" | "key" | "text" | "compose" | "replace" | "touch" }>;

/** The panel's input as CDP `Input.*`, CSS pixels unchanged. */
async function dispatchInput(cdp: CDPSession, command: Exclude<InputCommand, { type: "touch" }>): Promise<void> {
  switch (command.type) {
    case "mouse":
      await cdp.send("Input.dispatchMouseEvent", {
        type: command.event,
        x: command.x,
        y: command.y,
        button: command.button,
        buttons: command.buttons,
        clickCount: command.clickCount,
        modifiers: command.modifiers,
      });
      return;
    case "wheel":
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x: command.x,
        y: command.y,
        deltaX: command.deltaX,
        deltaY: command.deltaY,
        modifiers: command.modifiers,
      });
      return;
    case "key":
      await cdp.send("Input.dispatchKeyEvent", {
        type: command.event === "keyUp" ? "keyUp" : command.text ? "keyDown" : "rawKeyDown",
        key: command.key,
        code: command.code,
        modifiers: command.modifiers,
        ...(command.text ? { text: command.text, unmodifiedText: command.text } : {}),
        ...(command.keyCode !== undefined
          ? { windowsVirtualKeyCode: command.keyCode, nativeVirtualKeyCode: command.keyCode }
          : {}),
        ...(command.location !== undefined ? { location: command.location } : {}),
        ...(command.repeat ? { autoRepeat: true } : {}),
      });
      return;
    case "text":
      await cdp.send("Input.insertText", { text: command.text });
      return;
    case "compose":
    case "replace": {
      const { text, range } = command;
      const at = range ? { replacementStart: range.start, replacementEnd: range.end } : {};
      await cdp.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length, ...at });
      // Committed at once: nobody is composing.
      if (command.type === "replace" && text) await cdp.send("Input.insertText", { text });
      return;
    }
  }
}

const TOUCH = { start: "touchStart", move: "touchMove", end: "touchEnd", cancel: "touchCancel" } as const;

/** Chrome multiplies what it is given by the page's zoom. A pinch changes that
    as it goes, and one measured with the zoom of a frame ago feeds on itself:
    fingers 2.2 times as far apart made it 3.8. So it is asked each time (~1 ms). */
async function dispatchTouch(tab: BrowserTabState, command: Extract<InputCommand, { type: "touch" }>): Promise<void> {
  const scale = command.points.length > 0 ? await zoomOf(tab) : 1;
  await tab.cdp.send("Input.dispatchTouchEvent", {
    type: TOUCH[command.event],
    touchPoints: command.points.map(({ id, x, y }) => ({ id, x: x / scale, y: y / scale })),
  });
}

// ---------------------------------------------------------------------------
// Viewport
// ---------------------------------------------------------------------------

function clampViewport(size: { width: number; height: number; dpr: number }) {
  const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
  return {
    width: Math.round(clamp(size.width, 200, 4096)),
    height: Math.round(clamp(size.height, 150, 4096)),
    dpr: Math.round(clamp(size.dpr, 1, 3) * 100) / 100,
  };
}

/** The panel that sent input takes the viewport, unless an agent set it. */
function followInput(host: BrowserHost, tab: BrowserTabState, viewer: Viewer): void {
  if (!viewer.viewport) return;
  const owner = tab.viewport?.owner;
  if (owner?.kind === "agent") return;
  if (owner?.kind === "viewer" && owner.viewerId === viewer.id) return;
  scheduleViewport(host, tab, viewer, VIEWPORT_DEBOUNCE_MS);
}

function scheduleViewport(host: BrowserHost, tab: BrowserTabState, viewer: Viewer, delay: number, force = false): void {
  /* One timer per tab, so two viewers resizing at once are last-writer-wins.
     But a person's resize (forced) is never replaced by another panel merely
     having input (unforced): that dropped the resize, and the panel does not
     send its size again until it changes. */
  if (tab.viewportTimer) {
    if (tab.viewportForced && !force) return;
    clearTimeout(tab.viewportTimer);
  }
  tab.viewportForced = force;
  tab.viewportTimer = setTimeout(() => {
    tab.viewportTimer = null;
    tab.viewportForced = false;
    if (!viewer.viewport || tab.closed || !host.viewers.has(viewer)) return;
    if (!force && tab.viewport?.owner.kind === "agent") return;
    void applyViewport(host, tab, { ...viewer.viewport, owner: { kind: "viewer", viewerId: viewer.id } }).catch(
      (error: unknown) => console.warn(`[browser ${host.projectId}] viewport:`, error),
    );
  }, delay);
  tab.viewportTimer.unref?.();
}

async function applyViewport(host: BrowserHost, tab: BrowserTabState, next: TabViewport | null): Promise<void> {
  const current = tab.viewport;
  const same =
    current &&
    next &&
    current.width === next.width &&
    current.height === next.height &&
    current.dpr === next.dpr &&
    JSON.stringify(current.owner) === JSON.stringify(next.owner);
  if (same) return;
  tab.viewport = next;
  tab.cast.sharp.clear();
  const size = next ?? { ...DEFAULT_VIEWPORT };
  await tab.page.setViewport({ width: size.width, height: size.height, deviceScaleFactor: size.dpr });
  const message = viewportMessage(tab);
  if (message) broadcast(host, message);
  updateCast(host, tab);
}

/** An agent's size for a tab: what it emulates, or the 16:9 default when the
    first thing it does in the tab names none. Owned by `sessionId` until a
    person resizes a panel or presses Reset, which takes it back (`resized` on
    the `viewport` command), so a panel's own size never does. */
export async function setAgentViewport(
  projectId: string,
  tabId: BrowserTabId,
  sessionId: string,
  size?: { width: number; height: number; dpr: number },
): Promise<void> {
  const host = hosts.get(projectId);
  const tab = host?.tabs.get(tabId);
  // A desktop app's browser holds no tab here: its view is the panel's own.
  if (!host || !tab || tab.closed) return;
  await applyViewport(host, tab, { ...clampViewport(size ?? AGENT_VIEWPORT), owner: { kind: "agent", sessionId } });
}

// ---------------------------------------------------------------------------
// Screencast
// ---------------------------------------------------------------------------

interface ScreencastFrame {
  data: string;
  sessionId: number;
  metadata: {
    offsetTop: number;
    pageScaleFactor: number;
    deviceWidth: number;
    deviceHeight: number;
    scrollOffsetX: number;
    scrollOffsetY: number;
    timestamp?: number;
  };
}

const watchers = (host: BrowserHost, tab: BrowserTabState) => [...host.viewers].filter((viewer) => viewer.front === tab.id);

/** Start, restart (the cap changed) or stop a tab's screencast to match who
    is watching it. Capped at the largest watcher's canvas x DPR. */
function updateCast(host: BrowserHost, tab: BrowserTabState): void {
  tab.cast.op = tab.cast.op
    .then(async () => {
      if (tab.closed) return;
      const watching = watchers(host, tab);
      if (watching.length === 0 || host.closing) {
        if (tab.cast.running) {
          tab.cast.running = null;
          tab.cast.pendingAck = null;
          await tab.cdp.send("Page.stopScreencast");
        }
        return;
      }
      const sizes = watching.map((viewer) => viewer.viewport ?? tab.viewport ?? DEFAULT_VIEWPORT);
      const maxWidth = Math.round(Math.max(...sizes.map((s) => s.width * s.dpr)));
      const maxHeight = Math.round(Math.max(...sizes.map((s) => s.height * s.dpr)));
      const current = tab.cast.running;
      if (current && current.maxWidth === maxWidth && current.maxHeight === maxHeight) return;
      if (current) await tab.cdp.send("Page.stopScreencast");
      // A held ack belongs to the screencast being replaced.
      tab.cast.pendingAck = null;
      tab.cast.running = { maxWidth, maxHeight };
      await tab.cdp.send("Page.startScreencast", { ...SCREENCAST, maxWidth, maxHeight });
    })
    .catch((error: unknown) => {
      tab.cast.running = null;
      if (!tab.closed) console.warn(`[browser ${host.projectId}] screencast:`, error instanceof Error ? error.message : error);
    });
}

interface CastFrame {
  frame: ScreencastFrame;
  /** The picture's digest: the same page drawn again is the same bytes. */
  key: string;
}

function onFrame(host: BrowserHost, tab: BrowserTabState, frame: ScreencastFrame): void {
  const cast: CastFrame = { frame, key: createHash("sha1").update(frame.data).digest("base64") };
  // Chrome sends nothing more until this is acked: ack now if anyone can take
  // the next frame, else when one of them acks (`releaseCast`).
  tab.cast.pendingAck = frame.sessionId;
  const { shot } = tab.cast;
  if (shot) {
    shot.newest = cast;
    if (cast.key === shot.key) shot.back?.();
  } else {
    showFrame(host, tab, cast);
    if (!tab.cast.sharp.has(cast.key)) awaitStill(host, tab);
  }
  releaseCast(host, tab);
}

/** Send a frame to whoever watches, sharp where a shot of the same picture is held. */
function showFrame(host: BrowserHost, tab: BrowserTabState, cast: CastFrame): void {
  const { metadata, data } = cast.frame;
  if (tab.cast.stillTimer) clearTimeout(tab.cast.stillTimer);
  tab.cast.stillTimer = null;
  tab.cast.shown = cast;
  tab.cast.seq = (tab.cast.seq + 1) >>> 0;
  const encoded = encodeBrowserFrame(
    {
      tabId: tab.id,
      seq: tab.cast.seq,
      timestamp: metadata.timestamp ?? 0,
      offsetTop: metadata.offsetTop,
      pageScaleFactor: metadata.pageScaleFactor,
      deviceWidth: metadata.deviceWidth,
      deviceHeight: metadata.deviceHeight,
      scrollOffsetX: metadata.scrollOffsetX,
      scrollOffsetY: metadata.scrollOffsetY,
    },
    tab.cast.sharp.get(cast.key) ?? Buffer.from(data, "base64"),
  );
  tab.cast.lastFrame = encoded;
  for (const viewer of watchers(host, tab)) sendFrame(viewer, encoded);
}

/** Shoot the page once it has stood still. Not one an agent has sized: its
    emulation and its own screenshots are left alone. */
function awaitStill(host: BrowserHost, tab: BrowserTabState): void {
  if (tab.cast.stillTimer) clearTimeout(tab.cast.stillTimer);
  tab.cast.stillTimer = null;
  if (!tab.viewport || tab.viewport.dpr <= 1 || tab.viewport.owner.kind === "agent") return;
  const delay = Math.max(STILL_MS, tab.cast.inputAt + IDLE_INPUT_MS - Date.now());
  tab.cast.stillTimer = setTimeout(() => {
    tab.cast.stillTimer = null;
    if (tab.closed || host.closing || tab.dialog || watchers(host, tab).length === 0) return;
    // Input came meanwhile, an operation runs, or a slow link still owes an ack.
    const early = tab.cast.inputAt + IDLE_INPUT_MS > Date.now();
    if (early || tab.busy > 0 || tab.agent || tab.cast.pendingAck !== null) return awaitStill(host, tab);
    void sharpen(host, tab);
  }, delay);
  tab.cast.stillTimer.unref?.();
}

/**
 * Take the page at its own density and send that for the frame on screen.
 *
 * Through puppeteer's page and never `tab.cdp`: the size and density are
 * emulated on the page's own session, and a shot from any other one puts the
 * page back to a density of 1 and undoes its pinch zoom.
 *
 * The frames the shot causes end on the one from before it, byte for byte. One
 * that ends on another picture means the page changed under it: the shot is
 * dropped and that picture shown instead.
 */
async function sharpen(host: BrowserHost, tab: BrowserTabState): Promise<void> {
  const from = tab.cast.shown;
  if (!from || tab.cast.shot) return;
  const shot: NonNullable<BrowserTabState["cast"]["shot"]> = { key: from.key, newest: null, back: null };
  tab.cast.shot = shot;
  let picture: Uint8Array | null = null;
  try {
    const taken = await untilDialog(
      tab,
      tab.page.screenshot({ type: "jpeg", quality: SHOT_QUALITY, optimizeForSpeed: true, captureBeyondViewport: false }),
    );
    if (!taken.dialog) picture = taken.value;
    await new Promise<void>((resolve) => {
      shot.back = resolve;
      setTimeout(resolve, SHOT_SETTLE_MS);
    });
  } catch (error) {
    if (!tab.closed) console.warn(`[browser ${host.projectId}] sharp picture:`, error instanceof Error ? error.message : error);
  } finally {
    tab.cast.shot = null;
  }
  if (tab.closed || host.closing) return;
  const newest = shot.newest ?? from;
  if (newest.key !== from.key) {
    showFrame(host, tab, newest);
    awaitStill(host, tab);
  } else if (picture) {
    const { sharp } = tab.cast;
    sharp.set(from.key, picture);
    if (sharp.size > SHARP_KEPT) sharp.delete(sharp.keys().next().value!);
    showFrame(host, tab, newest);
  }
}

/** A viewer can take a frame now. One that never acks always can. */
const canTake = (viewer: Viewer) => !viewer.acking || viewer.unacked < FRAME_WINDOW;

/** Ack Chrome's held frame once some watcher has room, or nobody is watching. */
function releaseCast(host: BrowserHost, tab: BrowserTabState): void {
  const sessionId = tab.cast.pendingAck;
  if (sessionId === null || tab.closed) return;
  const watching = watchers(host, tab);
  if (watching.length > 0 && !watching.some(canTake)) return;
  tab.cast.pendingAck = null;
  void tab.cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
}

/** A viewer is done with one frame: send what was held for it, then let
    Chrome go on if this made room. */
function onFrameAck(host: BrowserHost, viewer: Viewer): void {
  viewer.acking = true;
  viewer.unacked = Math.max(0, viewer.unacked - 1);
  const held = viewer.held;
  if (held) {
    viewer.held = null;
    sendFrame(viewer, held);
  }
  const tab = viewer.front ? host.tabs.get(viewer.front) : undefined;
  if (tab) releaseCast(host, tab);
}
