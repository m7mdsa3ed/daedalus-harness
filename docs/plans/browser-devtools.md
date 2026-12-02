# Plan: a native browser in the desktop panel, driven by `chrome-devtools-mcp`

Status: **proposed**. Supersedes the agent half of `docs/plans/browser.md` (phase 2: our own
`builtin:browser` tools). The server's headless project Chrome and its screencast panel stay, as the
fallback for the PWA and phones.

## Goal

1. **On the desktop app the Browser panel is a real browser, not a mirror.** It is a native
   Chromium `WebContentsView` laid exactly over the panel's rectangle. Pages render and take input
   locally, so there is no stream and no lag, and DevTools is the real one.
2. **`chrome-devtools-mcp` is the only agent browser tool.** `builtin:browser` keeps its id and its
   links, and spawns Google's server against the project's browser through the server's `/cdp`
   relay. Our own tool catalogue, its handlers and the `/bm` loopback are deleted.
3. **The PWA and phones keep the server's Chrome stream** (today's panel) as the fallback: same
   panel kind and the same relay for the agent, just rendered by a mirror.

Desktop-only native is accepted: a web page cannot host arbitrary sites (X-Frame-Options and CSP
block framing), so outside Electron a stream is the only way to show a browser in the panel.

## What exists and what was learned

- **Today**: `server/src/browsers.ts`, one headless Chrome per project over a puppeteer pipe,
  screencast as JPEG q60 at every 2nd frame (`browsers.ts:73`) with a 2-frame ack window
  (`browsers.ts:69`). That transport is the lag. Our MCP is 9 tools, ~2k tokens.
- **The removed desktop attempt** (`d15df142^`: `client/electron/cdp-shim.cjs`,
  `server/src/browser-hosts.ts`, removed in `032f5c36`): a `<webview>` driven over
  `webContents.debugger`, with the main process answering puppeteer's browser-level `Target.*`
  calls as **"a browser of exactly one page"**: `Target.createTarget`/`closeTarget` refused,
  popups not modelled. CHANGELOG line 401 says only "`chrome-devtools-mcp` could not drive it
  reliably", and names no cause. The one-page model is the prime suspect, because
  chrome-devtools-mcp's `new_page`/`close_page`/`select_page` and every `window.open` assume a real
  target list.
- **Why it was a shim and not Electron's debugging port**: `--remote-debugging-port` exposes every
  `webContents` of the app, including the harness's own page and its bearer token, to any local
  process. That reason still holds, and this plan keeps it. Electron's `--remote-debugging-pipe`
  is reported not to work (electron/electron#27287; unverified for Electron 45).
- **chrome-devtools-mcp 1.14.0** (measured here): attaches with `--wsEndpoint`, has page-id routing on
  by default, 33 tools at ~8.3k tokens (`--slim` 3 tools, ~300). It phones home unless told not to:
  `--no-usage-statistics`, `--no-performance-crux`, `CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS=1`. It
  "officially supports Google Chrome and Chrome for Testing only", and Electron's Chromium is
  neither. The spike has to show that is fine in practice.
- **Pipe + port coexist on the server Chrome** (measured): needed for the fallback backend below.

## Shape

```
                                   ┌────────── backend: desktop (native) ───────────┐
chrome-devtools-mcp ──ws──▶ /cdp/<key>/<sid> ──▶ host socket ──▶ Electron main: browser-host.cjs
   (spawned on the server)   server relay              ▲          WebContentsView per tab
                             · overlay activity        │          webContents.debugger (no port)
                             · pause hold              │
                             · browser_activity        └── claimed by the desktop app showing
                                   │                       this project's Browser panel
                                   └────────── backend: server (fallback) ──────────┐
                                               browsers.ts Chrome, 127.0.0.1 CDP port, pipe for the panel
```

- **One relay, two backends.** The MCP always dials the server's `/cdp/<key>/<sessionId>`. The
  relay decides where the frames go, and everything the harness adds (overlay activity, the pause
  hold, `browser_activity`) lives in the relay, so it behaves the same for both backends.
- **Which backend a project uses is a claim, not a guess.** A desktop app that has this
  project's Browser panel open, with "Run the browser here" on (the default in Electron), claims
  the project. The newest claim wins (the terminal's and the old host's rule; the loser hears 4009).
  No claim means the server Chrome. The panel's toolbar says which one is live ("On this
  computer" / "On the server").
- **A claim change moves the agent.** The relay closes every MCP connection for that project
  (1001), and the next call reconnects to the new backend. Whether chrome-devtools-mcp reconnects
  on its own is the first thing the spike answers. If it does not, the bridge restarts that one
  MCP server, which needs a per-server restart door we do not have yet.
- **The two backends are two browsers.** The desktop one browses from that computer, with its
  network, its `localhost` (WSL forwards a WSL dev server's ports) and its own logins. The server
  one has the server's. Logins do not follow a claim change. That is said in the panel, never
  synchronised.

## Desktop backend: `client/electron/browser-host.cjs` (new)

### Tabs are `WebContentsView`s

- One `session.fromPartition("persist:daedalus-browser-<projectId>")` per project, so cookies and
  storage persist per project on that computer and never touch the app's own session (the token
  lives there).
- **A tab is a `WebContentsView`** with `sandbox: true`, `contextIsolation: true`, no preload and no
  `nodeIntegration`. New tabs come from the panel's +, from `Target.createTarget` (the agent's
  `new_page`), and from `setWindowOpenHandler` (a page's `window.open` and target=_blank), which
  opens a tab instead of a window.
- **Placement**: the panel's renderer reports its content rect (`ResizeObserver` plus dock layout
  changes, batched per frame) over IPC as `browser:bounds {viewId, rect, visible}`. Main
  `setBounds` the front tab's view and removes the others from the window's `contentView`. Hidden
  panel, collapsed dock or a different route in the tab: `visible: false` → removed, not destroyed.
- **One live view per tab.** A `WebContents` can be shown in one place at a time. A second panel on
  the same tab draws a local `capturePage()` still with "Shown in another panel / Show here",
  locally and without lag. Popout thread windows move the view between windows
  (`removeChildView`/`addChildView`).
- **The native layer sits above the DOM.** Any harness UI that overlaps the panel (menus,
  popovers, dialogs, ⌘K, toasts, drag ghosts) would be hidden under the page. The renderer knows
  when one opens (Base UI portals and the dock's drag state), and sends `browser:occlude` while it
  is open. Main then swaps the view for a `capturePage()` still and restores it on close. The
  same applies while the dock is being dragged or resized, where the still follows the rect.
- **Browser chrome stays in the DOM**: address bar, tabs, back/forward, loading bar, the agent badge
  and Pause are the panel's existing React toolbar, outside the view's rect. Navigation
  state comes from main over IPC (`did-navigate`, `page-title-updated`, `page-favicon-updated`,
  `did-start-loading`/`did-stop-loading`).
- **What a browser needs and Electron does not give for free**: downloads (`will-download` → the
  OS Downloads folder, listed in the panel), permission prompts
  (`setPermissionRequestHandler` → a panel sheet, denied by default), HTTP auth (`login` event →
  a sheet), certificate errors (an interstitial in the panel, never auto-accepted), JS dialogs
  (native ones work, and CDP sees them), context menu (a minimal one: back, reload, copy, inspect),
  find in page (⌘F → `findInPage`), zoom, and **DevTools** (`openDevTools({mode: "detach"})`, the
  real one, from the context menu and the toolbar).
- **Not a full Chrome, said plainly**: Electron's Chromium has no Google account sync, a limited
  extension API, and no Widevine by default. Everything else renders as Chrome does.

### The CDP endpoint: a browser of N pages over `webContents.debugger`

- **No debugging port**, the old shim's security rule. Main attaches `webContents.debugger` per tab
  and answers puppeteer's browser-level protocol itself. This time the target list is **real**,
  not one page:
  - `Browser.getVersion` (Electron's `process.versions.chrome`), `Target.getBrowserContexts`
    (one default context), `Target.setDiscoverTargets` / `getTargets` / `getTargetInfo` over
    every tab.
  - `Target.setAutoAttach {flatten: true}` attaches every tab and emits `attachedToTarget` with a
    per-tab `sessionId`. Child sessions (iframes, workers) go through the guest debugger's own
    auto-attach, and its `sessionId` passes through (`sendCommand(method, params, sessionId)`).
  - `Target.createTarget` creates a tab view. `closeTarget` closes it. `activateTarget` makes it
    the panel's front tab (only if the person is not mid-interaction: never steal focus from a
    typing user, just mark the tab).
  - Tabs opened by the person or by a page later emit `targetCreated` + `attachedToTarget`, and
    closing them emits `detachedFromTarget` + `targetDestroyed`.
- **Transport to the server**: main holds the host socket itself
  (`/browser-host?projectId=&token=`, the token handed down from the renderer once over IPC). It
  does not go through the renderer, so CDP frames never take an IPC hop per message. Text frames,
  verbatim, with backpressure (pause the debugger's emit when `bufferedAmount` is high).
- **Main is the only debugger client**, so it can also send its own commands on a tab's session,
  numbered in a reserved id range and never forwarded. The overlay (below) uses that.

## Server backend (fallback)

`browsers.ts` as shipped, plus `--remote-debugging-port=0 --remote-debugging-address=127.0.0.1` and
`host.cdpEndpoint` read from `DevToolsActivePort`. The relay dials it. Headless as today: this
backend is a stream either way, and a headed Chrome under Xvfb would add process weight without
removing the lag. It stays a possible later phase if a site refuses headless.

## `builtin:browser` becomes chrome-devtools-mcp

- **Same id, same links**, no schema change and no `db:push`. The row's description changes.
- **Spawned by the globally installed binary, never `npx`**, located and versioned like an agent
  (version from the MCP `initialize` answer's `serverInfo`, never `--version`), required
  **>= 1.14.0**. The global install here is 1.10.1, so `npm i -g chrome-devtools-mcp@latest` is part
  of the rollout. Missing or old: no server, and the row says why with the install line.
- **Fixed args**: `--wsEndpoint=<relay>`, `--no-usage-statistics`, `--no-performance-crux`,
  `--screenshotFormat=jpeg`, `--screenshotMaxWidth=1280`. **Fixed env**:
  `CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS=1`. The row's own args are appended (`--slim`,
  `--category-*`, `--experimental-vision`).
- **Deleted**: `browser-mcp.ts`, `browser-mcp-tools.ts`, `browser-agent.ts`, the `/bm` route,
  `engine.browserUrlFor` (now `cdpUrlFor`), `test/browser-mcp.test.ts`, feature `browserMcp`.
  **Added**: features `browserCdp` (the relay) and `browserNative` (the desktop backend), read with
  `useFeature`.
- **Tool views** (`lib/tools/browser.ts`, `components/tool-views/browser.tsx`) are rewritten for
  1.14's leaf names: `take_snapshot` folds to its first lines, `take_screenshot` draws its image,
  `navigate_page`/`click`/`fill`/`type_text` draw as one line, and `performance_*`/`lighthouse_audit`
  draw as text. An unknown leaf gets the generic view.

## The panel's agent overlay, Pause agent and the tab queue

Our tools used to tell us what they were doing. chrome-devtools-mcp does not, so all three are
rebuilt on what the relay sees: the frame's `method`, its `sessionId` (mapped to a tab from the
`attachedToTarget` answers it has seen) and the connection's thread (the relay path). The relay
reads frames and never rewrites them.

### Agent overlay

- **Activity is produced in the relay, for both backends.** `Input.dispatchMouseEvent` press →
  `click`, `Input.dispatchKeyEvent`/`insertText` → `type`, `Page.navigate`/`reload`/history →
  `navigate`, `Accessibility.getFullAXTree` → `snapshot`, `Page.captureScreenshot` → `screenshot`,
  `Page.handleJavaScriptDialog` → `dialog`, `Emulation.*` → `viewport`, `Target.create/closeTarget`
  → `tabs`. `Runtime.*` is deliberately unmapped, because puppeteer uses it constantly.
  `BrowserAgentActivity` keeps its shape. `rect` becomes a 24px box around a mouse press's point,
  and `null` otherwise. It clears 1.5 s after the session's last mapped frame or when it
  disconnects.
- **The badge ("<agent> is driving", Pause)** is the panel toolbar's React, as today, fed that
  activity over the existing `/browser` socket (server backend) or the host's IPC (desktop backend,
  where main forwards the relay's activity frames).
- **The ring has to be drawn inside the page on desktop**, because DOM cannot sit over a native
  view. Main sends `Overlay.highlightRect` on the driving tab's session (its own reserved-id
  command, never forwarded) with the activity's rect, and `Overlay.hideHighlight` when it clears.
  Chrome draws it in its own overlay layer, so it changes nothing in the page's DOM and takes no
  input. On the server backend the existing DOM ring over the canvas stays. The spike checks
  `Overlay.enable` does not disturb puppeteer's state.
- **`browser_activity`** (auto-open the panel, once per thread per boot) fires on the session's
  **first mapped frame that names a tab**, not on connect.

### Pause agent

- **Mechanism unchanged**: `actions.pause(sessionId)` → `bridge.pause()`, holding at the next step
  boundary, shown only where `canPause`. It never depended on our MCP, and it works the same on
  both backends.
- **Added, in the relay**: while the driving thread is `paused`, that session's `Input.*` frames are
  held, not forwarded, released on resume, and answered with a CDP error (`-32000 "turn
  cancelled"`) on cancel. So Pause also stops hands mid-call (the third field of a `fill_form`).
  Only `Input.*` is held: holding `Runtime`/`DOM` would stall puppeteer's bookkeeping, not the agent.
- **A call already in flight still finishes** unless it is input. A long `performance_*` trace runs
  on. Stop (cancel) is the hard stop.

### The tab queue

- **Server backend**: `runExclusive` (`browsers.ts:937`) stays. Each relayed `Input.*` frame enters
  the tab's queue and its response releases it, beside the panel's own input. A
  `Page.javascriptDialogOpening` on the tab releases it (the `untilDialog` rule), so an agent click
  that opens `alert()` cannot freeze the panel's answer.
- **Desktop backend: there is no queue for the person**, because their input is native and never
  passes through us. The relay still orders the agent's own `Input.*` frames per tab (one agent
  session's input cannot interleave with another's), but a person typing into the view
  interleaves freely with the agent.
- **Lost on both**: an agent action is no longer atomic. A person's keystroke can land between two
  of a `fill`'s keys. Our tools serialised whole actions, and chrome-devtools-mcp's are many
  frames we do not group. The controls are the overlay (see it happen) and Pause (hold the
  agent's hands).

## Phases

0. **Spike (gate)**, desktop backend only, outside the app: an Electron 45 script with two
   `WebContentsView`s and the N-page shim over `webContents.debugger`, a throwaway relay, and
   chrome-devtools-mcp 1.14 run through its own tool list end to end (`new_page`, `navigate_page`,
   `take_snapshot`, `click`, `fill_form`, `handle_dialog`, `take_screenshot`, `list_network_requests`,
   `performance_start_trace`/`stop`, `close_page`, a `window.open` popup). Also check reconnect after
   the relay drops, `Overlay.highlightRect` from a second id range, and an `Input.*` frame held
   10 s. **Stop and rethink** if the shim cannot pass the list. The fallback then is a local
   Google Chrome spawned by Electron over a pipe, in its own window rather than the panel (real
   Chrome, still zero lag, but not docked).
1. **Relay + server backend**: `/cdp` and `/browser-host` upgrades in `index.ts`, `cdpEndpoint`,
   claims, activity, the pause hold, the queue for relayed input. Feature `browserCdp`.
2. **Swap the MCP**: the row spawns chrome-devtools-mcp, binary status, our modules and `/bm`
   deleted, tool views rewritten.
3. **Desktop backend**: `browser-host.cjs`, panel placement, occlusion stills, the host socket,
   downloads, permissions, auth, certificates, DevTools, the "Run the browser here" claim. Feature
   `browserNative`.
4. **Optional**: headed server Chrome under Xvfb, the DevTools frontend in a panel for the server
   backend, an isolated per-thread profile.

Every phase: tests, docs (`docs/mcp-and-workflows.md` "Driving the browser", `docs/client.md` "The
Browser panel", the `CLAUDE.md` rule that says "our own MCP, not `chrome-devtools-mcp`"), and a
CHANGELOG line. `docs/plans/browser.md` gets a pointer to this file in its status block.

## Tests

- `test:browser-cdp` (new, server): bad key refused; no claim → server backend; a claim routes new
  connections to the host and closes old ones with 1001; the newest claim wins and the loser gets
  4009; activity names the session and a point rect; a paused session's `Input.*` is held, then
  released on resume and errored on cancel; a relayed click that opens `alert()` releases the queue.
- `test:chrome-devtools-mcp` (new, real binary, skips below 1.14): the fixed flags and env are
  present; `navigate_page` + `take_snapshot` on a `data:` page through the relay on the server backend.
- `client/electron/browser-host.check.cjs` (new): the shim's `Target.*` answers for create, close and
  popup, with a fake debugger; `sessionId` routing for a child session; reserved ids never leak to
  the client.
- `client/src/lib/tools/browser.check.mjs`: rewritten for the new leaf names.
- Manual, recorded in the plan's status: the desktop panel through dock drag, a popover over it,
  a popout window and a reload, with a real agent driving.

## Costs and risks

- **The shim is the project.** Being puppeteer's browser for N pages over `webContents.debugger` is
  what failed last time with one page. Phase 0 exists to fail fast on it.
- **Native views over a DOM app**: every overlay that can cover the panel must be known, or it
  draws under the page. The occlusion signal has to be wired into the app's portal layer once,
  not per component.
- **Tokens**: ~8.3k per thread that links the row, up from ~2k. The current budget assertion goes.
  Mitigated per row with `--slim`/`--category-*`, and by deferred tool search where a runtime has
  it.
- **Two browsers, two identities**: what the agent sees depends on whether a desktop app holds the
  claim. The panel always says which, and a claim change is visible in the transcript as the
  agent reconnecting.
- **The server backend's debugging port is unauthenticated on 127.0.0.1** while that Chrome is up.
  It is narrowed (ephemeral, never advertised), and the desktop backend has no port at all.
- **Electron is not Google Chrome**: chrome-devtools-mcp's support statement excludes it. The spike's
  tool run is the evidence, and a later Electron upgrade re-runs it.
