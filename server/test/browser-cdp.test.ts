// Run: pnpm test:browser-cdp
// The `/cdp` relay (browser-cdp.ts): against a fake Chrome (a ws server that
// answers like one), then end to end against real Chrome when one is installed.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { WebSocket, WebSocketServer } from "ws";

import {
  ACTIVITY_LINGER_MS,
  PAUSED_INPUT_ERROR,
  _setHostClaimWaitForTest,
  actionFor,
  attachCdpRelay,
  onThreadBrowser,
  openRelayCount,
  parseCdpRelayPath,
  relaySessions,
  type CdpRelayDeps,
} from "../src/browser-cdp.js";
import type { BrowserServerMessage } from "../src/browser-protocol.js";
import type { ThreadBrowser } from "../src/protocol.js";
import { attachBrowserHost, closeBrowserHosts, isClaimWaiting, isClaimed, recheckClaims, setClaimGate } from "../src/browser-hosts.js";
import { locateChrome } from "../src/browser-status.js";
import {
  AGENT_VIEWPORT,
  IDLE_MS,
  _resumeForTest,
  _setLauncherForTest,
  _setNowForTest,
  agentOpenedTab,
  attachBrowserViewer,
  getOrLaunch,
  isBrowserRunning,
  killProjectBrowsers,
  listTabs,
  runExclusive,
  shutdownBrowsers,
  sweepBrowsers,
  type BrowserLauncher,
} from "../src/browsers.js";
import { DATA_DIR } from "../src/config.js";

assert.ok(DATA_DIR.startsWith("/tmp/"), "run through `pnpm test:browser-cdp`, which points DAEDALUS_DATA_DIR at /tmp");
rmSync(join(DATA_DIR, "browsers"), { recursive: true, force: true });

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// A fake Chrome: a puppeteer-shaped Browser for browsers.ts, and a CDP
// websocket for the relay to dial. One tab, target "T1", session "S1".
// ---------------------------------------------------------------------------

class FakeCdp extends EventEmitter {
  async send(method: string) {
    if (method === "Target.getTargetInfo") return { targetInfo: { targetId: "T1" } };
    return {};
  }
}
class FakePage extends EventEmitter {
  readonly frame = {};
  readonly cdp = new FakeCdp();
  url() {
    return "about:blank";
  }
  mainFrame() {
    return this.frame;
  }
  isClosed() {
    return false;
  }
  async createCDPSession() {
    return this.cdp;
  }
  async goto() {
    return null;
  }
  async title() {
    return "";
  }
  async evaluate() {
    return null;
  }
  /** The last size `applyViewport` asked for, as the page would take it. */
  viewport: { width: number; height: number; dpr: number } | null = null;
  async setViewport(size: { width: number; height: number; deviceScaleFactor?: number }) {
    this.viewport = { width: size.width, height: size.height, dpr: size.deviceScaleFactor ?? 1 };
  }
  async bringToFront() {}
  async close() {}
}
class FakeBrowser extends EventEmitter {
  page = new FakePage();
  async version() {
    return "FakeChrome/1.0";
  }
  async pages() {
    return [this.page];
  }
  async newPage() {
    return this.page;
  }
  async close() {
    this.emit("disconnected");
  }
  process() {
    return null;
  }
}

interface FakeCdpServer {
  url: string;
  /** Every frame the relay forwarded, in order. */
  received: { id?: number; method?: string; sessionId?: string }[];
  /** Hold answers to these methods until `release()`. */
  hold: Set<string>;
  release(): void;
  close(): Promise<void>;
  sockets: Set<WebSocket>;
}

async function fakeCdpServer(): Promise<FakeCdpServer> {
  const server = http.createServer();
  const wss = new WebSocketServer({ server });
  const received: FakeCdpServer["received"] = [];
  const hold = new Set<string>();
  const held: (() => void)[] = [];
  const sockets = new Set<WebSocket>();
  wss.on("connection", (ws) => {
    sockets.add(ws);
    ws.on("close", () => sockets.delete(ws));
    ws.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as { id?: number; method?: string; sessionId?: string };
      received.push(frame);
      const answer = () => {
        if (frame.method === "Target.setAutoAttach" && !frame.sessionId) {
          ws.send(JSON.stringify({ method: "Target.attachedToTarget", params: { sessionId: "S1", targetInfo: { targetId: "T1", type: "page" }, waitingForDebugger: false } }));
        }
        ws.send(JSON.stringify({ id: frame.id, ...(frame.sessionId ? { sessionId: frame.sessionId } : {}), result: {} }));
      };
      if (frame.method && hold.has(frame.method)) held.push(answer);
      else answer();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `ws://127.0.0.1:${port}/devtools/browser/fake`,
    received,
    hold,
    sockets,
    release() {
      for (const answer of held.splice(0)) answer();
    },
    async close() {
      for (const ws of sockets) ws.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

let cdp: FakeCdpServer;
let fakeBrowser: FakeBrowser | null = null;
const fakeLauncher: BrowserLauncher = async () => {
  fakeBrowser = new FakeBrowser();
  return { browser: fakeBrowser as never, executablePath: "/fake/chrome", cdpEndpoint: cdp.url };
};

// ---------------------------------------------------------------------------
// A relay client: the relay's client side is a real ws pair, so the relay
// sees exactly what chrome-devtools-mcp's socket would give it.
// ---------------------------------------------------------------------------

interface Client {
  ws: WebSocket;
  frames: { id?: number; method?: string; sessionId?: string; error?: { message: string }; result?: unknown }[];
  call(method: string, params?: unknown, sessionId?: string): Promise<{ result?: unknown; error?: { message: string } }>;
  closed: Promise<{ code: number; reason: string }>;
}

let nextId = 0;
/** Every loopback server a test opened, closed in \`after\` so the run exits. */
const servers: http.Server[] = [];
async function relayClient(projectId: string, sessionId: string, deps: CdpRelayDeps, parentId: string | null = null): Promise<Client> {
  const server = http.createServer();
  servers.push(server);
  const wss = new WebSocketServer({ server });
  wss.on("connection", (ws) => attachCdpRelay(ws, { projectId, sessionId, parentId }, deps));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`);
  const frames: Client["frames"] = [];
  const waiters = new Map<number, (frame: Client["frames"][number]) => void>();
  ws.on("message", (raw) => {
    const frame = JSON.parse(raw.toString()) as Client["frames"][number];
    frames.push(frame);
    if (typeof frame.id === "number") waiters.get(frame.id)?.(frame);
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    ws.on("close", (code, reason) => {
      server.close();
      resolve({ code, reason: reason.toString() });
    }),
  );
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  return {
    ws,
    frames,
    closed,
    call(method, params = {}, session) {
      const id = ++nextId;
      return new Promise((resolve) => {
        waiters.set(id, resolve);
        ws.send(JSON.stringify({ id, method, params, ...(session ? { sessionId: session } : {}) }));
      });
    },
  };
}

/** A bare viewer socket: `attachBrowserViewer` only needs an EventEmitter with
    a working `send`, and the viewport cases below drive it with commands. */
class ViewerSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  json: BrowserServerMessage[] = [];
  closedWith: number | null = null;
  send(data: string | Uint8Array) {
    if (typeof data === "string") this.json.push(JSON.parse(data) as BrowserServerMessage);
  }
  /** The newest message of this type. */
  last<T extends BrowserServerMessage["type"]>(type: T) {
    return this.json.filter((m): m is Extract<BrowserServerMessage, { type: T }> => m.type === type).at(-1);
  }
  close(code?: number) {
    if (this.readyState !== 1) return;
    this.closedWith = code ?? null;
    this.readyState = 3;
    this.emit("close");
  }
  command(body: unknown) {
    this.emit("message", Buffer.from(JSON.stringify(body)), false);
  }
  /** The newest viewport the server said is true of `tabId`. */
  viewportOf(tabId: string) {
    return this.json
      .filter((m): m is Extract<BrowserServerMessage, { type: "viewport" }> => m.type === "viewport" && m.tabId === tabId)
      .at(-1);
  }
}

const deps = (over: Partial<CdpRelayDeps> = {}): CdpRelayDeps & { announced: string[] } => {
  const announced: string[] = [];
  return { isPaused: () => false, announce: (sessionId, _projectId, tabId) => announced.push(`${sessionId}:${tabId}`), announced, ...over };
};

test.before(async () => {
  cdp = await fakeCdpServer();
  _setLauncherForTest(fakeLauncher);
});
test.after(async () => {
  closeBrowserHosts();
  for (const server of servers) server.closeAllConnections?.();
  for (const server of servers) server.close();
  await killProjectBrowsers();
  _setLauncherForTest(null);
  _setNowForTest(null);
  await cdp.close();
});
test.beforeEach(async () => {
  await killProjectBrowsers();
  cdp.received.length = 0;
  cdp.hold.clear();
});

test("parseCdpRelayPath reads the key and the thread, and nothing else", () => {
  assert.deepEqual(parseCdpRelayPath("/cdp/k3y/sess-1"), { key: "k3y", sessionId: "sess-1" });
  assert.equal(parseCdpRelayPath("/cdp/k3y"), null);
  assert.equal(parseCdpRelayPath("/bm/k3y/sess-1"), null);
});

test("actionFor maps hands and reads, never Runtime", () => {
  assert.deepEqual(actionFor({ method: "Input.dispatchMouseEvent", params: { type: "mousePressed", x: 100, y: 50 } }), {
    action: "click",
    rect: { x: 88, y: 38, width: 24, height: 24 },
  });
  assert.equal(actionFor({ method: "Input.dispatchMouseEvent", params: { type: "mouseMoved", x: 1, y: 1 } }), null);
  assert.equal(actionFor({ method: "Input.dispatchKeyEvent", params: { type: "keyDown", text: "a" } })?.action, "type");
  assert.equal(actionFor({ method: "Input.dispatchKeyEvent", params: { type: "rawKeyDown" } })?.action, "press");
  assert.equal(actionFor({ method: "Accessibility.getFullAXTree" })?.action, "snapshot");
  assert.equal(actionFor({ method: "Runtime.callFunctionOn" }), null);
});

test("frames pass through verbatim, launching the browser on first use", async () => {
  const d = deps();
  const client = await relayClient("p1", "thread-a", d);
  const reply = await client.call("Browser.getVersion");
  assert.deepEqual(reply.result, {});
  assert.ok(isBrowserRunning("p1"));
  assert.equal(cdp.received.at(-1)?.method, "Browser.getVersion");
  client.ws.close();
  await client.closed;
});

test("an input frame names the tab: activity, the panel opens once, then clears", async () => {
  const d = deps();
  const client = await relayClient("p1", "thread-a", d);
  await client.call("Target.setAutoAttach", { autoAttach: true, flatten: true });
  await sleep(20);
  await client.call("Input.dispatchMouseEvent", { type: "mousePressed", x: 10, y: 20, button: "left" }, "S1");
  await client.call("Input.dispatchMouseEvent", { type: "mousePressed", x: 10, y: 20, button: "left" }, "S1");
  assert.deepEqual(d.announced, ["thread-a:T1"], "announced once per thread");
  const tab = (await getOrLaunch("p1")).tabs.get("T1");
  assert.equal(tab?.agent?.action, "click");
  assert.equal(tab?.agent?.sessionId, "thread-a");
  await sleep(ACTIVITY_LINGER_MS + 100);
  assert.equal(tab?.agent, null, "activity clears after the linger");
  client.ws.close();
  await client.closed;
});

test("an agent's first frame sizes the tab 16:9, and a panel's re-declared size leaves it alone", async () => {
  const viewer = new ViewerSocket();
  await attachBrowserViewer("p1", null, viewer as never);
  viewer.command({ type: "watch", tabId: "T1" });
  // The panel opening: the first size it declares.
  viewer.command({ type: "viewport", width: 900, height: 700, dpr: 1 });
  await sleep(50);
  assert.equal(viewer.viewportOf("T1")?.owner.kind, "viewer");

  const client = await relayClient("p1", "thread-v", deps());
  await client.call("Target.setAutoAttach", { autoAttach: true, flatten: true });
  await sleep(20);
  await client.call("Input.dispatchMouseEvent", { type: "mousePressed", x: 10, y: 10 }, "S1");
  const page = (await getOrLaunch("p1")).tabs.get("T1")?.page as unknown as { viewport: { width: number; height: number; dpr: number } | null };
  await sleep(50);
  const claimed = viewer.viewportOf("T1");
  assert.equal(claimed?.owner.kind, "agent");
  assert.deepEqual({ width: claimed?.width, height: claimed?.height }, { width: AGENT_VIEWPORT.width, height: AGENT_VIEWPORT.height });
  assert.deepEqual(page.viewport, AGENT_VIEWPORT, "the page itself took 16:9");

  // A tab switch re-declares the panel's *own* size, unchanged: not a resize,
  // so it must not land on top of the agent's.
  viewer.command({ type: "viewport", width: 900, height: 700, dpr: 1 });
  await sleep(50);
  assert.equal(viewer.viewportOf("T1")?.owner.kind, "agent", "still the agent's");
  assert.deepEqual(page.viewport, AGENT_VIEWPORT);

  // Reset: the size is taken even though it is the one already on the tab.
  viewer.command({ type: "viewport", width: 900, height: 700, dpr: 1, force: true });
  await sleep(50);
  const reset = viewer.viewportOf("T1");
  assert.equal(reset?.owner.kind, "viewer", "Reset gives the size back");
  assert.deepEqual(page.viewport, { width: 900, height: 700, dpr: 1 });

  // A person actually resizing the panel takes it back too, agent or not.
  viewer.command({ type: "viewport", width: 1000, height: 800, dpr: 1 });
  await sleep(50);
  const taken = viewer.viewportOf("T1");
  assert.equal(taken?.owner.kind, "viewer");
  assert.equal(taken?.width, 1000);
  assert.deepEqual(page.viewport, { width: 1000, height: 800, dpr: 1 });

  client.ws.close();
  await client.closed;
  viewer.close();
});

test("what the agent emulates is the size recorded, not the default", async () => {
  const viewer = new ViewerSocket();
  await attachBrowserViewer("p1", null, viewer as never);
  viewer.command({ type: "watch", tabId: "T1" });
  const client = await relayClient("p1", "thread-e", deps());
  await client.call("Target.setAutoAttach", { autoAttach: true, flatten: true });
  await sleep(20);
  await client.call("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }, "S1");
  await sleep(50);
  const size = viewer.viewportOf("T1");
  assert.equal(size?.owner.kind, "agent");
  assert.deepEqual({ width: size?.width, height: size?.height, dpr: size?.dpr }, { width: 390, height: 844, dpr: 2 });
  client.ws.close();
  await client.closed;
  viewer.close();
});

test("a paused thread's input is refused at once and never reaches Chrome", async () => {
  let paused = true;
  const client = await relayClient("p1", "thread-b", deps({ isPaused: () => paused }));
  await client.call("Target.setAutoAttach", { autoAttach: true, flatten: true });
  await sleep(20);
  const before = cdp.received.length;
  const refused = await client.call("Input.dispatchKeyEvent", { type: "keyDown", text: "x" }, "S1");
  assert.equal(refused.error?.message, PAUSED_INPUT_ERROR.message);
  assert.equal(cdp.received.length, before, "nothing forwarded");
  const read = await client.call("Accessibility.getFullAXTree", {}, "S1");
  assert.ok(read.result, "reads still pass while paused");
  paused = false;
  const passed = await client.call("Input.dispatchKeyEvent", { type: "keyDown", text: "x" }, "S1");
  assert.ok(passed.result, "input passes after resume");
  client.ws.close();
  await client.closed;
});

test("relayed input waits behind the panel's input on the same tab", async () => {
  const client = await relayClient("p1", "thread-c", deps());
  await client.call("Target.setAutoAttach", { autoAttach: true, flatten: true });
  await sleep(20);
  let releasePanel!: () => void;
  const panel = runExclusive("p1", "T1", () => new Promise<void>((resolve) => (releasePanel = resolve)));
  const order: string[] = [];
  const agent = client.call("Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 1 }, "S1").then(() => order.push("agent"));
  await sleep(50);
  assert.ok(!cdp.received.some((f) => f.method === "Input.dispatchMouseEvent"), "held behind the panel");
  order.push("panel");
  releasePanel();
  await panel;
  await agent;
  assert.deepEqual(order, ["panel", "agent"]);
  client.ws.close();
  await client.closed;
});

/** Drive tab T1 of `projectId` once, as an agent of `sessionId`. */
async function drive(client: Client, session = "S1") {
  await client.call("Target.setAutoAttach", { autoAttach: true, flatten: true });
  await sleep(20);
  await client.call("Input.dispatchMouseEvent", { type: "mousePressed", x: 10, y: 20, button: "left" }, session);
}

test("where a thread's agent is stays known after it began, and goes with the browser", async () => {
  const said: [string, ThreadBrowser | null][] = [];
  onThreadBrowser((id, browser) => said.push([id, browser]));
  try {
    const client = await relayClient("p-state", "thread-state", deps());
    await drive(client);
    await client.call("Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 2 }, "S1");
    assert.equal(said.length, 1, "said when it changes, not for every action");
    const [id, first] = said[0]!;
    assert.equal(id, "thread-state");
    assert.deepEqual({ ...first, since: 0 }, { sessionId: "thread-state", projectId: "p-state", tabId: "T1", on: "server", since: 0 });

    client.ws.close();
    await client.closed;
    assert.equal(said.length, 1, "the agent's connection going is not the tab going");

    await killProjectBrowsers("p-state");
    assert.deepEqual(said.at(-1), ["thread-state", null]);

    // The same browser again is not a new beginning for a device that has shown it.
    const again = await relayClient("p-state", "thread-state", deps());
    await drive(again);
    assert.equal(said.at(-1)?.[1]?.since, first?.since);
    again.ws.close();
    await again.closed;
  } finally {
    onThreadBrowser(() => {});
  }
});

test("a panel opened later starts on the agent's tab, on its parent's thread too, not on the first one", async () => {
  const host = await getOrLaunch("p-late-panel");
  // A tab somebody else has in front of the browser.
  const other = { ...host.tabs.get("T1")!, id: "T0", viewport: null };
  host.tabs = new Map([["T0", other], ...host.tabs]);
  host.front = "T0";
  const client = await relayClient("p-late-panel", "child", deps(), "parent");
  await drive(client);
  for (const [sessionId, tab] of [["child", "T1"], ["parent", "T1"], ["stranger", "T0"]] as const) {
    const viewer = new ViewerSocket();
    await attachBrowserViewer("p-late-panel", sessionId, viewer as never);
    assert.equal(viewer.last("front")?.tabId, tab, sessionId);
    viewer.close();
  }
  client.ws.close();
  await client.closed;
});

test("a tab an agent asked for is the agent's, whichever of its two notices comes first", async () => {
  const host = await getOrLaunch("p-opened");
  agentOpenedTab("p-opened", "T1", "thread-o");
  assert.deepEqual(host.tabs.get("T1")?.openedBy, { kind: "agent", sessionId: "thread-o" });
  assert.deepEqual(listTabs("p-opened").tabs[0]?.openedBy, { kind: "agent", sessionId: "thread-o" });
});

test("a restart sends panels away with a code they come back from, and starts no new Chrome", async () => {
  const viewer = new ViewerSocket();
  await attachBrowserViewer("p-restart", null, viewer as never);
  try {
    await shutdownBrowsers();
    assert.equal(viewer.closedWith, 1012);
    const early = new ViewerSocket();
    await attachBrowserViewer("p-restart", null, early as never);
    assert.equal(early.closedWith, 1012, "and so is one that is back too soon");
    assert.ok(!isBrowserRunning("p-restart"));
  } finally {
    _resumeForTest();
  }
});

test("a panel of the server's says when a desktop app has the agents", async () => {
  const viewer = new ViewerSocket();
  await attachBrowserViewer("p-moved", null, viewer as never);
  assert.equal(viewer.last("desktop"), undefined);
  const host = await desktopHost("p-moved");
  assert.equal(viewer.last("desktop")?.held, true);
  const late = new ViewerSocket();
  await attachBrowserViewer("p-moved", null, late as never);
  assert.equal(late.last("desktop")?.held, true);
  await host.stop();
  for (let i = 0; i < 50 && viewer.last("desktop")?.held; i++) await sleep(10);
  assert.equal(viewer.last("desktop")?.held, false);
  viewer.close();
  late.close();
});

test("an agent whose desktop app goes is somewhere new on the server, and may be asked for again", async () => {
  const said: (ThreadBrowser | null)[] = [];
  onThreadBrowser((_, browser) => said.push(browser));
  try {
    let there = true;
    const d = deps({ awaitHost: () => there });
    const client = await relayClient("p-gone", "thread-gone", d);
    const first = client.call("Browser.getVersion");
    const host = await desktopHost("p-gone");
    await first;
    await drive(client, "DS1");
    assert.deepEqual([said.at(-1)?.on, said.at(-1)?.tabId], ["desktop", "DT1"]);
    const since = said.at(-1)!.since;

    await sleep(5);
    there = false;
    await host.stop();
    assert.equal((await client.closed).code, 1001);
    assert.equal(said.at(-1), null, "its pages went with it");
    const next = await relayClient("p-gone", "thread-gone", d);
    await drive(next);
    assert.deepEqual([said.at(-1)?.on, said.at(-1)?.tabId], ["server", "T1"]);
    assert.notEqual(said.at(-1)!.since, since, "another browser is a new beginning");
    next.ws.close();
    await next.closed;

    there = true;
    const back = await relayClient("p-gone", "thread-gone", d);
    const reply = back.call("Browser.getVersion");
    const second = await desktopHost("p-gone");
    assert.deepEqual((await reply).result, { desktop: true }, "it is asked again, and answers");
    await second.stop();
    await back.closed;
  } finally {
    onThreadBrowser(() => {});
  }
});

test("an open relay keeps the browser off the idle sweep; closing it lets the sweep run", async () => {
  let clock = 5_000_000;
  _setNowForTest(() => clock);
  const client = await relayClient("p1", "thread-d", deps());
  await client.call("Browser.getVersion");
  clock += IDLE_MS + 60_000;
  assert.deepEqual(await sweepBrowsers(), [], "held by the relay");
  client.ws.close();
  await client.closed;
  await sleep(20);
  clock += IDLE_MS + 60_000;
  assert.deepEqual(await sweepBrowsers(), ["p1"]);
  _setNowForTest(null);
});

test("the browser going away closes every relay on it with 1001", async () => {
  const client = await relayClient("p1", "thread-e", deps());
  await client.call("Browser.getVersion");
  await killProjectBrowsers("p1");
  const { code } = await client.closed;
  assert.equal(code, 1001);
  assert.equal(openRelayCount("p1"), 0);
});

test("a browser that cannot launch closes the relay with its reason", async () => {
  _setLauncherForTest(async () => {
    throw new Error("no chrome here");
  });
  const client = await relayClient("p2", "thread-f", deps());
  const { code, reason } = await client.closed;
  assert.equal(code, 1011);
  assert.match(reason, /did not start/);
  _setLauncherForTest(fakeLauncher);
});

// ---------------------------------------------------------------------------
// A desktop app holding the project: the relay goes to it, not to Chrome
// ---------------------------------------------------------------------------

/** A desktop host on a real ws pair: answers every CDP request with {} and
    records what the server sent it. */
async function desktopHost(projectId: string, opts: { waits?: boolean } = {}) {
  const server = http.createServer();
  servers.push(server);
  const wss = new WebSocketServer({ server });
  wss.on("connection", (ws) => attachBrowserHost(projectId, ws));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`);
  const got: { t: string; id?: number; data?: string; tabId?: string; activity?: unknown; state?: string; sessions?: string[] }[] = [];
  ws.on("message", (raw) => {
    const frame = JSON.parse(raw.toString()) as (typeof got)[number];
    got.push(frame);
    if (frame.t === "cdp" && frame.data) {
      const cdpFrame = JSON.parse(frame.data) as { id?: number; method?: string; sessionId?: string };
      if (cdpFrame.method === "Target.setAutoAttach" && !cdpFrame.sessionId) {
        ws.send(JSON.stringify({ t: "cdp", id: frame.id, data: JSON.stringify({ method: "Target.attachedToTarget", params: { sessionId: "DS1", targetInfo: { targetId: "DT1", type: "page" } } }) }));
      }
      ws.send(JSON.stringify({ t: "cdp", id: frame.id, data: JSON.stringify({ id: cdpFrame.id, result: { desktop: true }, ...(cdpFrame.sessionId ? { sessionId: cdpFrame.sessionId } : {}) }) }));
    }
  });
  const closed = new Promise<number>((resolve) => ws.on("close", (code) => resolve(code)));
  await new Promise<void>((resolve) => ws.once("open", () => resolve()));
  for (let i = 0; i < 50 && !(opts.waits ? got.some((f) => f.t === "claim") : isClaimed(projectId)); i++) await sleep(10);
  return { ws, got, closed, stop: () => new Promise<void>((resolve) => { ws.close(); server.close(() => resolve()); }) };
}

test("a claimed project's relay talks to the desktop host, and Chrome is never launched", async () => {
  await killProjectBrowsers();
  const host = await desktopHost("p-desk");
  assert.ok(isClaimed("p-desk"));
  const d = deps();
  const client = await relayClient("p-desk", "thread-desk", d);
  const reply = await client.call("Browser.getVersion");
  assert.deepEqual(reply.result, { desktop: true }, "answered by the host");
  assert.ok(!isBrowserRunning("p-desk"), "the server's Chrome stayed down");
  assert.ok(host.got.some((f) => f.t === "open"));

  await client.call("Target.setAutoAttach", { autoAttach: true, flatten: true });
  await sleep(20);
  await client.call("Input.dispatchMouseEvent", { type: "mousePressed", x: 40, y: 40 }, "DS1");
  await sleep(20);
  const activity = host.got.find((f) => f.t === "activity" && f.activity);
  assert.equal(activity?.tabId, "DT1", "the host is told what to draw in the page");
  assert.deepEqual(d.announced, ["thread-desk:DT1"]);

  // A pause refuses input on the desktop backend too.
  const paused = await relayClient("p-desk", "thread-desk-2", deps({ isPaused: () => true }));
  await paused.call("Target.setAutoAttach", { autoAttach: true, flatten: true });
  await sleep(20);
  const refused = await paused.call("Input.dispatchKeyEvent", { type: "keyDown", text: "x" }, "DS1");
  assert.equal(refused.error?.message, PAUSED_INPUT_ERROR.message);

  // The host leaving moves the project back: every relay reconnects.
  await host.stop();
  assert.equal((await client.closed).code, 1001);
  assert.equal((await paused.closed).code, 1001);
  assert.ok(!isClaimed("p-desk"));
});

test("a newer claim replaces the older host with 4009", async () => {
  const first = await desktopHost("p-two");
  const second = await desktopHost("p-two");
  assert.equal(await first.closed, 4009);
  assert.ok(isClaimed("p-two"));
  assert.ok(second.got.some((f) => f.t === "claim" && f.state === "held"), "a claim that lands says so");
  await second.stop();
});

/** Threads "mid-turn" for the claim gate, as index.ts reads `promptActive`. */
const midTurn = new Set<string>();
const midTurnGate = () => setClaimGate({ busy: (projectId) => relaySessions(projectId).filter((id) => midTurn.has(id)) });

test("a claim made while an agent is mid-turn waits, and lands when the turn ends", async () => {
  midTurnGate();
  midTurn.clear();
  try {
    const client = await relayClient("p-wait", "thread-busy", deps());
    assert.deepEqual((await client.call("Browser.getVersion")).result, {}, "on the server's Chrome");
    midTurn.add("thread-busy");

    const host = await desktopHost("p-wait", { waits: true });
    const said = host.got.find((f) => f.t === "claim");
    assert.equal(said?.state, "waiting");
    assert.deepEqual(said?.sessions, ["thread-busy"], "names the thread it waits on");
    assert.ok(!isClaimed("p-wait") && isClaimWaiting("p-wait"));
    assert.deepEqual((await client.call("Browser.getVersion")).result, {}, "the agent stays on the server's Chrome");
    assert.ok(!host.got.some((f) => f.t === "open"), "nothing reaches the waiting host");

    // A recheck while the turn still runs changes nothing.
    recheckClaims("p-wait");
    assert.ok(isClaimWaiting("p-wait"));

    midTurn.delete("thread-busy");
    recheckClaims("p-wait");
    assert.equal((await client.closed).code, 1001, "the turn over, the agent moves");
    assert.ok(isClaimed("p-wait") && !isClaimWaiting("p-wait"));
    assert.ok(host.got.some((f) => f.t === "claim" && f.state === "held"));

    const next = await relayClient("p-wait", "thread-busy", deps());
    assert.deepEqual((await next.call("Browser.getVersion")).result, { desktop: true }, "and reconnects to the desktop");
    await host.stop();
    await next.closed;
  } finally {
    setClaimGate(null);
  }
});

test("Take now lands a waiting claim at once; a relay closing frees one too", async () => {
  midTurnGate();
  midTurn.clear();
  try {
    const client = await relayClient("p-take", "thread-take", deps());
    await client.call("Browser.getVersion");
    midTurn.add("thread-take");
    const host = await desktopHost("p-take", { waits: true });
    assert.ok(isClaimWaiting("p-take"));
    host.ws.send(JSON.stringify({ t: "take" }));
    assert.equal((await client.closed).code, 1001);
    assert.ok(isClaimed("p-take"));
    await host.stop();

    const other = await relayClient("p-free", "thread-free", deps());
    await other.call("Browser.getVersion");
    midTurn.add("thread-free");
    const waiter = await desktopHost("p-free", { waits: true });
    assert.ok(isClaimWaiting("p-free"));
    other.ws.close();
    await other.closed;
    for (let i = 0; i < 50 && !isClaimed("p-free"); i++) await sleep(10);
    assert.ok(isClaimed("p-free"), "no relay left means no agent to move");
    await waiter.stop();
  } finally {
    midTurn.clear();
    setClaimGate(null);
  }
});

test("with a desktop app connected, the relay opens the panel and waits for its claim, even mid-turn", async () => {
  midTurnGate();
  midTurn.clear();
  try {
    const d = deps({ awaitHost: () => true });
    midTurn.add("thread-early");
    const client = await relayClient("p-early", "thread-early", d);
    const reply = client.call("Browser.getVersion");
    await sleep(20);
    assert.deepEqual(d.announced, ["thread-early:null"], "the panel is asked for before any tab exists");
    assert.ok(!isBrowserRunning("p-early"), "the server's Chrome is not launched while it waits");
    assert.deepEqual(relaySessions("p-early"), [], "a waiting relay holds no claim back");

    const host = await desktopHost("p-early");
    assert.ok(isClaimed("p-early"), "the claim lands although the thread is mid-turn");
    assert.deepEqual((await reply).result, { desktop: true }, "the held frame reaches the desktop host");
    assert.ok(!isBrowserRunning("p-early"));
    await host.stop();
    await client.closed;
  } finally {
    midTurn.clear();
    setClaimGate(null);
  }
});

test("no claim in time: the relay falls back to the server's Chrome, and waits only once per thread", async () => {
  _setHostClaimWaitForTest(50);
  try {
    const d = deps({ awaitHost: () => true });
    const client = await relayClient("p-late", "thread-late", d);
    assert.deepEqual((await client.call("Browser.getVersion")).result, {}, "answered by the server's Chrome");
    assert.ok(isBrowserRunning("p-late"));
    client.ws.close();
    await client.closed;

    const again = await relayClient("p-late", "thread-late", d);
    const started = Date.now();
    await again.call("Browser.getVersion");
    assert.ok(Date.now() - started < 50, "a reconnect does not wait again");
    assert.deepEqual(d.announced, ["thread-late:null"], "nor open the panel again");
    again.ws.close();
    await again.closed;

    const off = deps({ awaitHost: () => false });
    const plain = await relayClient("p-late", "thread-plain", off);
    await plain.call("Browser.getVersion");
    assert.deepEqual(off.announced, [], "no desktop app connected: no wait, no ask");
    plain.ws.close();
    await plain.closed;
  } finally {
    _setHostClaimWaitForTest(null);
  }
});

// ---------------------------------------------------------------------------
// Real Chrome: the relay in front of the browser browsers.ts launches
// ---------------------------------------------------------------------------

const chrome = await locateChrome();
test("real Chrome: a tab created over the relay is one of the host's tabs", { skip: "reason" in chrome ? chrome.reason : false }, async () => {
  _setLauncherForTest(null);
  try {
    const client = await relayClient("real", "thread-real", deps());
    const version = await client.call("Browser.getVersion");
    assert.match(String((version.result as { product?: string }).product), /Chrome/);
    const created = await client.call("Target.createTarget", { url: "data:text/html,<title>relayed</title>hi" });
    const targetId = (created.result as { targetId: string }).targetId;
    for (let i = 0; i < 50 && !listTabs("real").tabs.some((t) => t.id === targetId); i++) await sleep(100);
    assert.ok(listTabs("real").tabs.some((t) => t.id === targetId), "the panel's host adopted the relayed tab");
    await client.call("Target.closeTarget", { targetId });
    for (let i = 0; i < 50 && listTabs("real").tabs.some((t) => t.id === targetId); i++) await sleep(100);
    assert.ok(!listTabs("real").tabs.some((t) => t.id === targetId), "and dropped it when the relay closed it");
    client.ws.close();
    await client.closed;
  } finally {
    await killProjectBrowsers("real", { deleteProfile: true });
    _setLauncherForTest(fakeLauncher);
  }
});
