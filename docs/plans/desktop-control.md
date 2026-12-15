# Plan: desktop control, the desktop app as an agent's hands

Status: **proposal (2026-12-15), nothing built.** Desktop app only (Electron); the PWA and phones
never host it. Prior art: Freefall (github.com/walidboulanouar/freefall, MIT), a voice-and-screen
agent for macOS. **We take its ideas, not its code or its runtime**: no Python brain, no second
planner model, no protocol of its own. Related: `docs/plans/browser-devtools.md` (the relay, host
socket and claim this copies), `docs/plans/voice-assistant.md` (the page-tool round trip the voice
path rides on).

## Why

The native Browser panel lets an agent drive web pages. Nothing lets it drive the rest of the
computer: a native app, a file dialog, an installer, a setting. Freefall shows the shape that
works: look at the screen, write small input steps, pass each through a safety gate on the
machine, act, look again, with the person able to stop it at any instant. The harness already has
every piece around that loop except the hands: an agent that plans (any runtime, any model with
vision), a way to reach the desktop app from the server (`browser-hosts.ts`), a voice surface
(the assistant) and a tray. This plan adds the hands, in Electron main.

## What we take from Freefall, and what we leave

| Idea | Here |
|---|---|
| Screen in, small input steps out, fresh frame after | `desktop_observe` / `desktop_act`, coordinates tied to a frame id |
| Modes, dry-run by default | `guide` (default), `ask`, `drive`, per device |
| Consent only from the machine itself | set in the desktop app's settings, never by the server or the agent |
| Safety gate on the machine, not in the brain | in Electron main and its helper |
| Esc twice stops everything; touching the mouse or keyboard takes over | the helper's low-level hooks |
| On-screen companion that shows where it will act | a click-through overlay window |
| Accessibility element table (`press #7`) | phase 4, UI Automation |
| Private mode: capture one app only | phase 4 |
| A planner model of its own, a fast decision model, streamed command lines | **left out**: the thread's own model plans; streaming steps are a later latency question |
| `freefall mcp`, the WebSocket protocol, the Python runtime | **left out** |

## Decisions (proposed, each open to change)

1. **Electron main is the executor; the agent is the planner.** One executor serves two doors:
   the host socket (agent threads, through the server) and IPC (the voice assistant, local). No
   second model, no extra key on the desktop.
2. **The hands live in a small native helper process, not in JS.** Input injection, the
   low-level keyboard and mouse hooks and (if phase 0 says so) capture run in a per-platform
   binary that Electron main spawns and talks to over stdio JSON. Reason: **the stop key must work
   while the JS thread is busy.** Windows removes a low-level hook whose callback misses
   `LowLevelHooksTimeout`, silently, and an FFI callback on Electron's main thread would miss it
   whenever main is blocked. A helper also keeps a native crash out of the app and keeps the
   app free of Electron-ABI native modules (it has none today). FFI in main (koffi) is the
   fallback if phase 0 shows the hook timing is fine.
3. **Modes are per device, off until chosen, and set only on that device.**
   - `guide`: point and draw on the overlay, never act. The default once enabled.
   - `ask`: every `desktop_act` batch is shown on the overlay and waits for Allow/Deny there.
   - `drive`: acts; the gate still asks for the risky steps (below).
   The server and the agent can read the mode and never set it (Freefall's consent rule).
4. **Presence gate.** `ask` and `drive` act only while the session is unlocked and the person
   was active in the last N minutes (`powerMonitor.getSystemIdleTime`, `lock-screen`). Otherwise
   a batch is refused with that reason. This answers "a thread started from a phone drives the PC
   while nobody is there": it cannot, beyond `guide`.
5. **Confirmations happen on the machine**, as a pill on the overlay with Allow/Deny and a
   timeout that denies, never in the inbox. Whoever approves a send or a delete is at the
   screen it happens on.
6. **One desktop per server at a time, claimed.** A desktop app with "Let agents use this
   computer" on holds `/desktop-host?token=&device=`; the newest claim wins and the loser hears
   4009; a claim never moves a running turn (the browser's `recheckClaims` rule, same gate).
   Not per project: a computer is not a project's.
7. **Our own MCP, `builtin:desktop`**, a thread-synthesised stdio server like `browser`/`harness`,
   whose tools forward through a loopback relay to the claimed host. Pause and cancel are
   enforced server-side, the relay's way (below).

## Shape

```
agent ──stdio──▶ desktop MCP ──▶ /dx/<key>/<sid> relay ──▶ host socket ──▶ Electron main
 (server)        (server, per     · pause refusal          (claimed         desktop-host.cjs
                  thread)         · activity               device)            · modes, presence, gate
                                  · no-host answer                            · overlay window
                                                                              · tray badge
voice assistant ──callClient──▶ renderer page tools ──IPC──┘                 helper (native)
 (helper engine)   (desktop_* registered only in Electron)                    · input, hooks, capture
```

## Tools (`builtin:desktop`)

Small on purpose; screenshots dominate the cost, so tool text stays short.

- `desktop_observe {display?}` → one JPEG (max width 1280, the browser's screenshot rule), a
  `frame` id, the displays, the mode, and the frontmost window's title and app. The harness's own
  windows and the overlay are hidden from capture (`setContentProtection(true)`).
- `desktop_act {frame, actions[]}`: a typed array, validated by schema. Verbs: `move`, `click`
  (button, count), `drag`, `scroll`, `type` (text), `press` (key combo), `wait` (ms), `open`
  (an app by name). Coordinates are in that frame's pixels; the host maps them to the virtual
  desktop (per-monitor scale). **A stale frame is refused** (older than a few seconds, or the
  screen changed under it), so the agent looks again before acting; Freefall's "a fresh frame is
  required" rule. Returns per-action results and a new `frame` hint.
- `desktop_point {frame, x, y, label?}` / `desktop_mark {frame, shape}`: guide-mode drawing.
- `desktop_stop`: ends the batch in flight and clears the overlay.

Typed actions rather than Freefall's command lines: MCP arguments arrive whole, so line streaming
buys nothing on this door, and a schema rejects a bad step before it reaches the gate. Streaming
steps return only as a latency option for the voice path.

## The gate (Electron main, before the helper sees anything)

- Mode and presence, as above. A refusal is a tool result in words, not a crash.
- **Always confirm, in every mode but `guide`**: typing while a password field is focused (refused
  outright once phase 4 can see the field), `Delete`/`Shift+Delete`, `Enter` right after `type`
  in a window the agent has not observed this batch, `open` of anything that is not an installed
  app, and anything into an elevated window (UIPI makes `SendInput` fail there silently, so the
  helper reports it instead).
- **Takeover**: a real key or mouse event (not tagged as ours, `LLKHF_INJECTED` plus our
  `dwExtraInfo` tag) ends the batch at once and releases held keys and buttons. Esc twice within
  1 s stops everything and turns the device to `guide` until re-armed.
- **Activity is visible**: the overlay companion sits at the next target before each step, the
  tray shows "<agent> is using this computer" with Stop, and a native notification says when a
  batch starts while the app is not in front.

## Server

- `server/src/desktop-hosts.ts`, modelled on `browser-hosts.ts`: one claim per server, 4009 on
  replace, the injected claim gate, frames `{t:"call", id, tool, args}` / `{t:"result", id, ...}`
  / `{t:"stop", id}` / `{t:"claim", state}`.
- `server/src/desktop-mcp.ts`: the stdio server the thread gets, pointed at `/dx/<key>/<sid>` (the
  loopback key is the credential, the `/hm` and `/cdp` bargain).
- **Pause**: while the thread is held, `desktop_act` is refused at once with the pause error and
  never forwarded (the `/cdp` relay's finding: a late action lands on a screen the agent has moved
  on from). **Cancel** sends `stop` for the session's call in flight.
- **Advertising — open, see below.**
- Feature `desktopControl` in `compat.ts`; a `BUILTIN_MCP.desktop` library row whose description
  says it needs the desktop app. No schema change: consent and mode are device-local
  (Electron `userData`), claims are in memory.

## Client

- `client/electron/desktop-host.cjs` (socket, gate, modes, presence), `desktop-overlay.cjs`
  (one transparent, click-through, always-on-top window per display, content-protected),
  `desktop-helper.cjs` (spawns and speaks to the helper; restarts it, and stops every batch if it
  dies).
- Settings › Desktop control, rendered only where `window.desktop?.isElectron`: the switch, the
  mode, the idle window, "Show what it would do" for `guide`.
- Tool views: `lib/tools/desktop.ts` reads the calls by leaf name; `components/tool-views/` draws
  the frame with the action markers on it.
- Voice: the renderer registers `desktop_observe`/`desktop_act`/`desktop_point` as page tools
  (`useModelTool`) only in Electron, calling main over IPC, so the assistant's `page_run` reaches
  the same executor and gate. The assistant lane then needs a vision-capable model.

## Phases

0. **Spike (gate), Windows** — the helper: `SendInput` click, type (Unicode), scroll, combos with
   our tag; `WH_KEYBOARD_LL`/`WH_MOUSE_LL` catching Esc twice and a real move **while Electron's
   main thread is blocked for 2 s**; capture latency, `desktopCapturer` stills against the helper;
   mixed-DPI two-monitor mapping; `setContentProtection` hiding the overlay from both captures;
   Defender's reaction to an unsigned helper. Measure the same hooks from koffi in main to settle
   decision 2.
1. **Guide** — host socket and claim, `builtin:desktop` with observe/point/stop, overlay, tray,
   tool view. Nothing acts.
2. **Act** — `desktop_act`, the gate, `ask`/`drive`, presence, takeover, Esc twice, pause and
   cancel from the harness.
3. **Voice** — the page tools for the assistant.
4. **Elements and one-app capture** — a UI Automation element table in observe, `#N` targets,
   actions without the pointer (Invoke/Value patterns), capturing one window only.
5. **macOS** — CGEvent and an event tap in the helper, Screen Recording, Accessibility and Input
   Monitoring prompts, signing so they stick. Linux is not planned (Wayland needs portals for
   capture and input).

Every phase: tests, `docs/mcp-and-workflows.md`, `docs/client.md`, an `AGENT.md` rule when the
shape lands, and a CHANGELOG line.

## Tests

- `test:desktop-relay` (server): bad key refused; no claim answers "no desktop online"; newest
  claim wins with 4009; no claim move mid-turn; a paused thread's `desktop_act` refused without
  reaching the host; cancel sends `stop`.
- `client/electron/desktop-host.check.cjs`: the gate's table (mode x presence x verb), stale
  frame refusal, coordinate mapping across scale factors, against a fake helper.
- The helper's own check on Windows CI: injected events carry the tag; the hook ignores them.

## Risks

- **Misclicks.** Raw coordinates on a downscaled frame are the weak point; phase 4's element table
  is the fix, and a crop-and-zoom observe is the cheap one before it.
- **Prompt injection from the screen.** Text on screen reaches the model as instructions. The gate
  and `ask` are the defence; `drive` should say so when it is switched on.
- **Antivirus.** An unsigned binary with global hooks and `SendInput` is what keyloggers look like.
  The helper must be signed with the installer.
- **Tokens.** One image per observe; the 1280 px cap and "observe only when needed" in the tool
  description keep it bounded.

## Open questions

1. **Advertising.** `AGENT.md` says a tool that cannot answer is not advertised, but a thread's
   MCP set is fixed at spawn and a desktop claim comes and goes. Proposed: advertise when linked
   and answer "no desktop online" from the relay, and say so as a named exception in the rule.
   The alternative (advertise only if claimed at spawn) costs a respawn to gain the tool.
2. **Subagents and workflow steps.** The browser is a capability every child gets. Here a child
   acting on the person's computer is a bigger grant; proposed: top-level threads only.
3. **Helper language.** Rust is the default candidate (small static binary, the Win32 and
   CoreGraphics crates); decided by phase 0 together with decision 2.
