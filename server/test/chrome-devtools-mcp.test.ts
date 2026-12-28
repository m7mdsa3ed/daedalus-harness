// Run: pnpm test:chrome-devtools-mcp
// `builtin:browser` is chrome-devtools-mcp pointed at the `/cdp` relay
// (docs/plans/browser-devtools.md). The spawn spec and the version gate need
// no browser; the end-to-end case runs the real binary (DAEDALUS_DEVTOOLS_MCP,
// else PATH) through the relay against a real Chrome, and skips without
// either or below 1.14.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { WebSocketServer } from "ws";

import { attachCdpRelay, parseCdpRelayPath } from "../src/browser-cdp.js";
import { locateChrome } from "../src/browser-status.js";
import { attachBrowserViewer, findTab, killProjectBrowsers, listTabs } from "../src/browsers.js";
import { DATA_DIR } from "../src/config.js";
import {
  BROWSER_SERVER_NAME,
  DEVTOOLS_MCP_MIN_VERSION,
  browserServer,
  evictDevtoolsMcpStatus,
  getDevtoolsMcpStatus,
  versionAtLeast,
} from "../src/devtools-mcp-status.js";

assert.ok(DATA_DIR.startsWith("/tmp/"), "run through `pnpm test:chrome-devtools-mcp`, which points DAEDALUS_DATA_DIR at /tmp");
rmSync(join(DATA_DIR, "browsers"), { recursive: true, force: true });

/* Measured before any test is registered: node:test starts a registered test
   while a later top-level await is still pending, and the eviction test below
   would otherwise share this probe's in-flight promise. */
const chrome = await locateChrome();
const devtools = await getDevtoolsMcpStatus({ refresh: true });
const skip =
  "reason" in chrome
    ? chrome.reason
    : !devtools.available
      ? `${devtools.reason} (set DAEDALUS_DEVTOOLS_MCP to a ${DEVTOOLS_MCP_MIN_VERSION}+ binary)`
      : false;

test("versionAtLeast compares dotted versions and ignores a pre-release tag", () => {
  assert.ok(versionAtLeast("1.14.0", "1.14.0"));
  assert.ok(versionAtLeast("1.15.2", "1.14.0"));
  assert.ok(versionAtLeast("2.0.0", "1.14.0"));
  assert.ok(!versionAtLeast("1.10.1", "1.14.0"));
  assert.ok(versionAtLeast("1.14.0-beta.1", "1.14.0"));
});

test("the spawn is the binary at the relay, with the fixed flags and env", () => {
  const before = process.env.DAEDALUS_DEVTOOLS_MCP_ARGS;
  process.env.DAEDALUS_DEVTOOLS_MCP_ARGS = "--slim  --category-memory=false";
  try {
    const spec = browserServer({ id: "thread-1" }, { cdpUrlFor: (s) => `ws://127.0.0.1:4001/cdp/KEY/${s.id}` }, "/usr/bin/chrome-devtools-mcp");
    assert.equal(spec.name, BROWSER_SERVER_NAME);
    assert.equal(spec.command, "/usr/bin/chrome-devtools-mcp");
    assert.equal(spec.args[0], "--wsEndpoint=ws://127.0.0.1:4001/cdp/KEY/thread-1");
    for (const flag of ["--no-usage-statistics", "--no-performance-crux", "--screenshotFormat=jpeg", "--screenshotMaxWidth=1280"]) {
      assert.ok(spec.args.includes(flag), `missing ${flag}`);
    }
    assert.deepEqual(spec.args.slice(-2), ["--slim", "--category-memory=false"], "extra args come last");
    assert.deepEqual(spec.env, [{ name: "CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS", value: "1" }]);
    assert.ok(!spec.args.some((a) => a.includes("--browserUrl") || /:\d+\/devtools\/browser/.test(a)), "never Chrome's own port");
  } finally {
    if (before === undefined) delete process.env.DAEDALUS_DEVTOOLS_MCP_ARGS;
    else process.env.DAEDALUS_DEVTOOLS_MCP_ARGS = before;
  }
});

test("a missing binary is a reason and an install line, never a throw", async () => {
  const before = process.env.DAEDALUS_DEVTOOLS_MCP;
  process.env.DAEDALUS_DEVTOOLS_MCP = "/nonexistent/chrome-devtools-mcp";
  evictDevtoolsMcpStatus();
  try {
    const status = await getDevtoolsMcpStatus();
    assert.equal(status.available, false);
    assert.ok(!status.available && status.install.includes("chrome-devtools-mcp"));
  } finally {
    if (before === undefined) delete process.env.DAEDALUS_DEVTOOLS_MCP;
    else process.env.DAEDALUS_DEVTOOLS_MCP = before;
    evictDevtoolsMcpStatus();
  }
});

// ---------------------------------------------------------------------------
// End to end: the real binary, the real relay, a real Chrome
// ---------------------------------------------------------------------------


test("chrome-devtools-mcp drives the project's Chrome through the relay", { skip, timeout: 120_000 }, async () => {
  assert.ok(devtools.available);
  const PROJECT = "proj-devtools";
  const SESSION = "thread-devtools";
  const KEY = "k";
  const activity: string[] = [];
  let paused = false;

  // The relay on a loopback port, behind the same path check the server uses.
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    const parsed = parseCdpRelayPath(new URL(req.url ?? "/", "http://x").pathname);
    if (!parsed || parsed.key !== KEY || parsed.sessionId !== SESSION) {
      socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) =>
      attachCdpRelay(ws, { projectId: PROJECT, sessionId: SESSION }, {
        isPaused: () => paused,
        announce: (_s, _p, tabId) => {
          if (tabId) activity.push(tabId);
        },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  const spec = browserServer({ id: SESSION }, { cdpUrlFor: (s) => `ws://127.0.0.1:${port}/cdp/${KEY}/${s.id}` }, devtools.path);
  const client = new Client({ name: "daedalus-test", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: spec.command,
      args: spec.args,
      env: { ...(process.env as Record<string, string>), ...Object.fromEntries(spec.env.map((e) => [e.name, e.value])) },
      stderr: "ignore",
    }),
  );
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as { type: string; text?: string }[]).filter((c) => c.type === "text").map((c) => c.text).join("\n");
    return { text, isError: result.isError === true };
  };

  try {
    const page = "data:text/html," + encodeURIComponent(`<title>Form</title><input aria-label=Name><button onclick="document.title='done '+document.querySelector('input').value">Go</button>`);
    const opened = await call("new_page", { url: page });
    assert.ok(!opened.isError, opened.text);
    const pageId = Number(/^(\d+): Form/m.exec(opened.text)?.[1]);
    assert.ok(pageId, opened.text);

    const snap = await call("take_snapshot", { pageId });
    const uid = (label: string) => snap.text.split("\n").find((l) => l.includes(label))?.match(/uid=(\S+)/)?.[1];
    assert.ok(uid('button "Go"'), snap.text);

    // The relayed tab is one of the panel's tabs.
    const tabId = activity[0]!;
    assert.ok(tabId, "the first mapped frame opened the thread's panel");
    assert.ok(findTab(PROJECT, tabId), "the panel's host knows the tab the agent is on");

    // The agent's own, and where a panel of its thread opens that was not there before.
    assert.deepEqual(findTab(PROJECT, tabId)?.openedBy, { kind: "agent", sessionId: SESSION });
    assert.notEqual(listTabs(PROJECT).tabs[0]?.id, tabId, "it is not the first tab, or this would show nothing");
    const said: { type: string; tabId?: string }[] = [];
    const viewer = Object.assign(new EventEmitter(), {
      OPEN: 1,
      readyState: 1,
      bufferedAmount: 0,
      send(data: unknown) {
        if (typeof data === "string") said.push(JSON.parse(data) as (typeof said)[number]);
      },
    });
    await attachBrowserViewer(PROJECT, SESSION, viewer as never);
    assert.equal(said.find((m) => m.type === "front")?.tabId, tabId);
    viewer.emit("close");

    const filled = await call("fill", { pageId, uid: uid('textbox "Name"'), value: "Ada" });
    assert.ok(!filled.isError, filled.text);

    /* Paused: the click is refused and the page never sees it. The refusal's
       own words do not reach the model: puppeteer's locator retries a failed
       input until its 5 s timeout and reports "did not become interactive". */
    paused = true;
    const refused = await call("click", { pageId, uid: uid('button "Go"') });
    assert.ok(refused.isError, "a paused thread's click fails");
    paused = false;
    assert.match((await call("evaluate_script", { pageId, function: "() => document.title" })).text, /"Form"/);

    // Resumed: the same click lands.
    const clicked = await call("click", { pageId, uid: uid('button "Go"') });
    assert.ok(!clicked.isError, clicked.text);
    assert.match((await call("evaluate_script", { pageId, function: "() => document.title" })).text, /done Ada/);
    assert.ok(listTabs(PROJECT).tabs.some((t) => t.id === tabId), "the agent's tab is in the panel's list");
  } finally {
    await client.close().catch(() => {});
    await killProjectBrowsers(PROJECT, { deleteProfile: true });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
