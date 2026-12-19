# Plan: a native browser in the desktop panel, driven by `chrome-devtools-mcp`

Status: **phases 0-3 built (2026-12-02)**; phase 4 is optional and not started. See "Phase 0
results" and each phase's note. Supersedes the agent
half of `docs/plans/browser.md` (phase 2: our own `builtin:browser` tools). The server's headless
project Chrome and its screencast panel stay, as the fallback for the PWA and phones.

## Phase 0 results (2026-12-02)

Run outside the app, in throwaway scripts: Electron **45.6.0** (Chromium 156.0.8078.114) on Xvfb, one
`BaseWindow` with each tab a `WebContentsView`, a main-process shim answering the browser-level
protocol for N tabs over `webContents.debugger` (no debugging port), a logging websocket relay in
front of it, and `chrome-devtools-mcp` **1.14.0** (bundled puppeteer 25.18.1) driven through its MCP
tools with `--wsEndpoint`. The same run against headless Google Chrome 151 was the baseline. The
scripts are kept in `docs/plans/spikes/browser-devtools/` (`shim-main.cjs`, `relay.mjs`, `run.mjs`):
throwaway code with `/tmp` paths, not a starting point to copy from.

- **The shim passed the whole tool list, identically to real Chrome**: `list_pages`, `new_page`,
  `select_page`, `take_snapshot`, `fill`, `fill_form` (text + checkbox), `click` (verified by the
  page's own handler), `evaluate_script`, `hover`, `press_key`, `type_text`, a click that opens
  `alert()` + `handle_dialog`, a `window.open` popup (appeared in `list_pages` as a new tab, via
  `setWindowOpenHandler` → a new view), `take_screenshot`, `list_console_messages`, `navigate_page`
  url and back, `list_network_requests`, `wait_for`, `emulate`, `resize_page`,
  `performance_start_trace`/`stop_trace`, `close_page`. Per-action timings matched Chrome's
  (fill ~250 ms, click ~250 ms: chrome-devtools-mcp's own settle wait).
- **What the shim had to answer itself**: `Browser.getVersion`, `Target.getBrowserContexts` (empty:
  pages carry a fixed `browserContextId`), `setDiscoverTargets`, `setAutoAttach` (browser level:
  attach every tab, flat sessions), `getTargets`, `getTargetInfo`, `attachToTarget`,
  `detachFromTarget`, `createTarget`, `closeTarget`, `activateTarget`, `getDevToolsTarget` (empty);
  on a tab session `Target.setAutoAttach` (no-op), `Runtime.runIfWaitingForDebugger`,
  `Browser.getWindowForTarget`, `Browser.setContentsSize`. Everything else on a tab session went
  to `webContents.debugger.sendCommand` verbatim. Electron rejects `Autofill.*` (puppeteer ignores
  the error) and `Storage.getStorageKey` errors on `data:` origins in Chrome too.
- **Reconnect works without restarting the MCP.** Dropping every relay connection (1001) and
  calling again: chrome-devtools-mcp reconnected on its own, said "the browser was restarted or
  reconnected since the last call. Page ids have changed", and the next `list_pages` +
  `take_snapshot` on the new id passed. So a claim change only costs the agent a `list_pages`, and
  no per-server restart door is needed. **Page ids are renumbered**, so the agent has to re-list.
- **The pause hold works within chrome-devtools-mcp's 5 s action timeout, and fails past it.**
  Holding every `Input.*` frame for 3 s: the click landed after the release and the page saw it.
  Held 10 s: the tool failed at 5 s ("did not become interactive", the locator timeout) and its
  three mouse frames were delivered *after* the failure, late, to a page the agent had already
  given up on. **Changed below**: on a hold, the relay answers held `Input.*` with a CDP error,
  never by delivering late.
- **`Overlay.highlightRect` draws inside the view** (red at the sampled pixel in both
  `capturePage()` and `Page.captureScreenshot`), sent by main on the tab's own debugger while
  chrome-devtools-mcp was attached, and a `take_snapshot` after it still passed. It is not in a
  screenshot of the X root window, which is expected under Xvfb with no compositor and was not
  re-checked on a real desktop.
- **Not verified**: a real Windows desktop (the app's actual host here), an OOPIF or worker child
  session, file upload, downloads, and the tokens a real model run costs. The spike's first pass
  showed a false "hang": the relay's hold flag was left on disk by an earlier run, so every
  `Input.*` was held. Worth remembering when the real relay's hold is tested.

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
  (1001), and the next call reconnects to the new backend. chrome-devtools-mcp reconnects on its own
  (phase 0) and tells the model page ids changed, so nothing restarts.
- **But never mid-turn.** Moving is a different browser (other tabs, other logins), so a claim
  made while a thread with an open relay on the project has a turn running (`promptActive`, a held
  turn included) *waits*: the host hears `{t:"claim", state:"waiting", sessions}`, the relays stay
  where they are, and the claim lands (`{t:"claim", state:"held"}`) when the last such turn ends,
  its process goes or its relay closes (`recheckClaims`). The panel says "After this turn" with
  **Take now** (`{t:"take"}`), the one door that moves a running agent. The gate is injected
  (`setClaimGate`, index.ts) so `browser-hosts.ts` knows neither the relay nor the sessions.
  Feature `browserClaimDefer`.
- **So a desktop app is waited for before the first call, not after.** The agent opening the
  browser is what opens the panel (`browser_activity`), so without a claim already standing the
  relay used to dial the server's Chrome, and the panel it opened claimed into the wait above:
  the whole turn ran headless beside an empty native panel. The desktop app now says it can host
  on its `/events` socket (`?browserHost=1`, `ServerEvents.hasBrowserHost`); while one is
  connected, a thread's first relay this boot with no claim standing sends `browser_activity`
  with `tabId: null` (the panel, on no tab yet), holds its frames in the backlog, and waits up to
  `HOST_CLAIM_WAIT_MS` (5 s). A waiting relay holds no browser, so the gate does not count it
  (`relaySessions`) and a claim change resolves it onto the host instead of closing it. No claim
  in time (auto-open off, no window on the thread) falls back to the server's Chrome, and a
  reconnect never waits again. Feature `browserHostWait`.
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
  changes, batched per frame) over IPC as `browser:bounds {viewId, rect, visible}`. The rect is the
  page's box for the reader's fit (`fitPage`; `ratio` fits it to 16:9 and centres it, `fill` is the
  whole panel, and `free` is not offered — the view is the page), the same box the streamed panel
  declares as its viewport, so the two browsers of a project place the page alike and the panel's
  own ground is the bars — a still is laid in that box too. Main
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
  **refused at once** with a CDP error (`-32000 "paused by the person watching"`), not held. The
  spike showed why: chrome-devtools-mcp gives an action 5 s, so a hold longer than that fails the
  tool anyway and then delivers the input late, to a page the agent has already moved on from. A
  refusal fails the one tool call and the page never sees the input, and the next call after
  resume works (verified end to end in `test:chrome-devtools-mcp`). **The refusal's words do not
  reach the model**: puppeteer's locator retries a failed input until its 5 s timeout and reports
  "did not become interactive" (found building phase 2). So Pause also stops hands mid-call (the
  third field of a `fill_form`). Only
  `Input.*` is refused: refusing `Runtime`/`DOM` would break puppeteer's bookkeeping, not the agent's
  hands.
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

0. **Spike (gate) — done, passed** (see "Phase 0 results"). Still open from it: a run on a real
   Windows desktop, an OOPIF and a worker child session, and file upload. Had it failed, the
   fallback was a local Google Chrome spawned by Electron over a pipe, in its own window rather
   than the panel.
1. **Relay + server backend** — the `/cdp` half is built (2026-12-02: `server/src/browser-cdp.ts`,
   `test:browser-cdp`); `/browser-host` and claims wait for phase 3, which is their only user:
   `/cdp` and `/browser-host` upgrades in `index.ts`, `cdpEndpoint`,
   claims, activity, the pause hold, the queue for relayed input. Feature `browserCdp`.
2. **Swap the MCP** — built (2026-12-02: `server/src/devtools-mcp-status.ts`,
   `test:chrome-devtools-mcp`; `browser-mcp.ts`, `browser-mcp-tools.ts`, `browser-agent.ts`,
   `/bm` and `test:browser-mcp` deleted; tool views read both shapes). `browserMcp` was kept, not
   removed: it still names the row and `browser_activity`, and old clients gate on it.
   The row spawns chrome-devtools-mcp, binary status, our modules and `/bm`
   deleted, tool views rewritten.
3. **Desktop backend** — built (2026-12-02: `client/electron/browser-host.cjs`, `cdp-browser.cjs`,
   `native-browser-panel.tsx`, `native-occlusion.ts`, `server/src/browser-hosts.ts`; checked by
   `test:cdp-browser`, `test:browser-cdp` and an end-to-end run of chrome-devtools-mcp 1.14 against
   the shipped host under Xvfb). Two findings changed the design: a tab view must stay attached
   and be hidden with `setVisible`, never detached (a detached view has a 0x0 viewport and no
   frames, so every click on a background tab timed out), and a hidden tab's screenshot comes
   from `capturePage({stayHidden})` (the debugger's never resolves). Not built: downloads beyond
   the OS folder, HTTP auth and certificate sheets, find in page. Not verified: a real Windows
   desktop, popout windows, touch. Original scope:
   `browser-host.cjs`, panel placement, occlusion stills, the host socket,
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
  4009; activity names the session and a point rect; a paused session's `Input.*` is refused at once
  with the pause error and passes again after resume; a relayed click that opens `alert()` releases the queue.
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
  what failed last time with one page. Phase 0 passed the full tool list on Linux. The risk left
  is drift: a chrome-devtools-mcp or Electron upgrade can start sending a browser-level method the
  shim does not answer. The shim must refuse unknown browser-level methods loudly, and the spike's
  tool run becomes a test that runs per upgrade.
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
