# Plan: desktop control, the desktop app as an agent's hands

Status: **replaced on 2026-12-24 by `docs/plans/live-desktop.md`; nothing here was built.** The hands
move from Electron to the Rust app and now come from Freefall's Rust parts, its brain runs beside our
server, and NVIDIA's NOCA covers desktops nobody is sitting at. The modes, the presence check, confirming
on the machine, the claim and one line per step carried over. The rest is the first proposal, as it was.

First status: proposal (2026-12-15). Revised the same day: `desktop_act` takes command
lines instead of a typed action array, and the voice path gains instant commands and streamed
dispatch (see "The voice path"). Desktop app only (Electron); the PWA and phones never host it.
Prior art: Freefall (github.com/walidboulanouar/freefall, MIT), a voice-and-screen agent for macOS.
**We take its ideas, not its code or its runtime**: no Python brain, no second planner model, no
protocol of its own. Related: `docs/plans/browser-devtools.md` (the relay, host socket and claim
this copies), `docs/plans/voice-assistant.md` (the page-tool round trip the voice path rides on).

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
| One command per line (`click 412 88`), parsed leniently | `desktop_act {frame, lines}`, one parser in Electron main for both doors |
| Each line runs as soon as it is written | the voice path only, through the AI SDK's `onInputDelta` |
| Instant commands with no model ("scroll down", "next tab") | the voice path, matched before the assistant is asked |
| Six clocks per action | per-step timings in every `desktop_act` result, from phase 2 |
| Modes, dry-run by default | `guide` (default), `ask`, `drive`, per device |
| Consent only from the machine itself | set in the desktop app's settings, never by the server or the agent |
| Safety gate on the machine, not in the brain | in Electron main and its helper |
| Esc twice stops everything; touching the mouse or keyboard takes over | the helper's low-level hooks |
| On-screen companion that shows where it will act | a click-through overlay window |
| Accessibility element table (`press #7`) | phase 4, UI Automation |
| Private mode: capture one app only | phase 4 |
| A fast decision model beside the planner | **deferred**: open question 4, decided by the clocks |
| A planner model of its own, `freefall mcp`, the WebSocket protocol, the Python runtime | **left out**: the thread's own model (or the assistant lane's) plans |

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
8. **Steps are lines, and there is one grammar.** Both doors send the same `lines`, parsed by one
   module in Electron main (`desktop-lines.cjs`) right before the gate. Lines are a fraction of
   the output tokens of a JSON action array (output tokens are most of a planner's time), they
   can be parsed as they stream, and a lenient parser forgives what small fast models actually
   write. Validation does not get weaker: every parsed line still passes the gate on its own.

## Shape

```
agent ──stdio──▶ desktop MCP ──▶ /dx/<key>/<sid> relay ──▶ host socket ──▶ Electron main
 (server)        (server, per     · pause refusal          (claimed         desktop-host.cjs
                  thread)         · activity               device)            · lines parser
                                  · no-host answer                            · modes, presence, gate
                                                                              · overlay, tray badge
voice assistant ──callClient──▶ renderer page tools ──IPC──┘                 helper (native)
 (helper engine,  (desktop_* registered only in Electron;                     · input, hooks, capture
  streamed lines)  instant commands skip the model)
```

## Tools (`builtin:desktop`)

Small on purpose; screenshots dominate the cost, so tool text stays short.

- `desktop_observe {display?}` → one JPEG (max width 1280, the browser's screenshot rule), a
  `frame` id, the displays, the mode, and the frontmost window's title and app. The harness's own
  windows and the overlay are hidden from capture (`setContentProtection(true)`).
- `desktop_act {frame, lines: string[]}`: steps in the grammar below, run in order. Coordinates
  are in that frame's pixels; the host maps them to the virtual desktop (per-monitor scale). **A
  stale frame is refused** (older than a few seconds, or the screen changed under it), so the
  agent looks again before acting; Freefall's "a fresh frame is required" rule. Returns one result
  per line, the per-step timings and a new `frame` hint.
- `desktop_stop`: ends the batch in flight and clears the overlay.

`point` is a line like any other, so guide mode needs no tool of its own.

### The line grammar

```
move X Y              click X Y [left|right|middle] [xN]     double X Y
drag X1 Y1 X2 Y2      scroll X Y DX DY                        type "text"
press KEY[+KEY]       wait MS                                 open "App name"
point X Y ["label"]   (guide: draw, never act)
```

- One command per line; X Y are pixels of the frame named in the call.
- **Lenient where models are sloppy**: bullets, numbering, backticks, a code fence, commas between
  numbers, `click(10, 20)`, smart quotes and verb aliases (`hotkey`, `doubleclick`, `sleep`) are
  accepted. **Strict where it matters**: an unknown verb, a coordinate outside the frame or an
  unterminated quote rejects the line.
- **A rejected or refused line ends the batch there.** The lines after it were written assuming it
  happened. The result names the line and the reason, and the model plans again from a new frame.
- Element targets (`click #N`, `type #N "text"`, `focus #N`) join in phase 4, valid only against
  the element table the same frame carried.
- Phase 4's element lines also answer the coordinate-space question for models trained on a
  normalised grid; until then the grammar is frame pixels only (open question 5).

## The voice path

The assistant is the one loop the harness owns end to end (a helper on the AI SDK), so it is
where Freefall's latency ideas pay off. Agent threads gain nothing from streaming: their runtime
hands the MCP server its arguments whole.

- **Instant commands skip the model.** The renderer matches the whole utterance against a small
  grammar before the assistant is asked: "scroll down/up", "next/previous tab", "zoom in/out",
  "press ctrl+t", "type hello", "click", "open Notepad", and "again" / "a little more" (repeat the
  last scroll, or half of it, within 15 s). A match becomes lines and goes over IPC to the same
  parser and gate, with no frame needed for the pointer-relative ones. It is drawn in the
  assistant surface as a local line ("Ran: scroll down") and never sent to the model. Anything
  that does not match whole goes to the assistant unchanged.
- **Streamed dispatch.** The assistant's `desktop_act` tool uses the AI SDK's `onInputDelta` to
  read its own arguments as they arrive, and sends each `lines` entry to the client the moment its
  string closes, while the model keeps writing. Electron main runs them through one ordered queue.
  `execute` (input complete) waits for every dispatched line and returns the combined results.
  A rejected or refused line drops whatever is still streaming, the same rule as a whole batch.
  This needs two engine changes: `HelperTool` passes `onInputDelta` through to the AI SDK
  (`helpers/types.ts`), and `callClient` takes a step index so several client calls can sit under
  one tool call (`helpers/runs.ts`, keyed `client:<toolCallId>:<n>`). Pause and cancel are the
  run's abort signal, which drops the queue.
- **Where it does not stream**: a provider that sends tool arguments in one chunk (some
  OpenAI-compatible servers do) gets whole-batch behaviour: the same result, no gain. Which
  providers stream arguments is measured, not assumed (phase 3).
- **What streaming buys, honestly**: the first step starts as soon as its line is written instead
  of after the whole call; the saving is the generation time of the remaining steps, a fraction
  of a second each. Instant commands and fewer planner turns are the larger wins.

## Per-step clocks

Every `desktop_act` result carries, per line: `capture` (observe to frame), `inference` (model
start to the line closing, voice path only), `transport` (server or IPC to Electron main),
`dispatch` (parser, gate and helper), and `response` (until the next capture differs, capped at
1.5 s, Freefall's app-response wait). They ride the tool result, so they land in the transcript
and the journal with no store of their own. They are what open question 4 is decided with.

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
- The helper engine changes for the voice path (above): `onInputDelta` on `HelperTool`, indexed
  client calls.

## Client

- `client/electron/desktop-host.cjs` (socket, gate, modes, presence), `desktop-lines.cjs` (the one
  parser), `desktop-overlay.cjs` (one transparent, click-through, always-on-top window per display,
  content-protected), `desktop-helper.cjs` (spawns and speaks to the helper; restarts it, and
  stops every batch if it dies).
- Settings › Desktop control, rendered only where `window.desktop?.isElectron`: the switch, the
  mode, the idle window, "Show what it would do" for `guide`.
- Tool views: `lib/tools/desktop.ts` reads the calls by leaf name; `components/tool-views/` draws
  the frame with each line's marker on it and its timings beside it.
- Voice: the renderer registers `desktop_observe`/`desktop_act` as page tools (`useModelTool`)
  only in Electron, calling main over IPC, plus the instant-command matcher in front of the
  assistant. The assistant lane then needs a vision-capable model.

## Phases

0. **Spike (gate), Windows** — the helper: `SendInput` click, type (Unicode), scroll, combos with
   our tag; `WH_KEYBOARD_LL`/`WH_MOUSE_LL` catching Esc twice and a real move **while Electron's
   main thread is blocked for 2 s**; capture latency, `desktopCapturer` stills against the helper;
   mixed-DPI two-monitor mapping; `setContentProtection` hiding the overlay from both captures;
   Defender's reaction to an unsigned helper. Measure the same hooks from koffi in main to settle
   decision 2.
1. **Guide** — host socket and claim, `builtin:desktop` with observe, `desktop_act` limited to
   `point` lines, stop, the line parser, overlay, tray, tool view. Nothing acts.
2. **Act** — the rest of the grammar, the gate, `ask`/`drive`, presence, takeover, Esc twice,
   pause and cancel from the harness, per-step clocks.
3. **Voice** — the page tools for the assistant, instant commands, streamed dispatch
   (`onInputDelta`, indexed client calls), and a measurement of which configured providers
   stream tool arguments.
4. **Elements and one-app capture** — a UI Automation element table in observe, `#N` lines,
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
- `client/electron/desktop-lines.check.cjs`: the parser's table — every verb and alias, the
  lenient forms, the strict rejections, a coordinate outside the frame, and that a rejected line
  ends the batch; fed whole and in arbitrary chunk splits, with the same commands out.
- `client/electron/desktop-host.check.cjs`: the gate's table (mode x presence x verb), stale
  frame refusal, coordinate mapping across scale factors, against a fake helper.
- Server helper test: a fake model streaming a `desktop_act` call in small deltas dispatches each
  line before the call completes, in order, and drops the rest after a refused line.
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
- **Acting before the plan is finished.** Streamed dispatch runs step 1 before the model has
  written step 3, so a model that changes its mind mid-call cannot take step 1 back. Freefall
  accepts this; the gate still checks every line, and `ask` mode shows the batch line by line.

## Open questions

1. **Advertising.** `AGENT.md` says a tool that cannot answer is not advertised, but a thread's
   MCP set is fixed at spawn and a desktop claim comes and goes. Proposed: advertise when linked
   and answer "no desktop online" from the relay, and say so as a named exception in the rule.
   The alternative (advertise only if claimed at spawn) costs a respawn to gain the tool.
2. **Subagents and workflow steps.** The browser is a capability every child gets. Here a child
   acting on the person's computer is a bigger grant; proposed: top-level threads only.
3. **Helper language.** Rust is the default candidate (small static binary, the Win32 and
   CoreGraphics crates); decided by phase 0 together with decision 2.
4. **A decision model beside the planner.** Freefall's useful questions are about the screen
   ("is the step done?", "is the plan stale?"), asked in parallel so a finished task skips a
   planner turn; it reports five judgments on one screenshot in 736 ms against 2,619 ms to first
   text from a planner (a single run, its own number). The harness's `decision` lane takes text or
   JSON only (`DecisionCall.state`, `server/src/decide.ts`), so it cannot see a frame without an
   image-capable wire. "Is this speech for me" only matters for always-on listening, and the
   assistant is push-to-talk. Proposed: no decider until the phase 2-3 clocks show extra planner
   turns dominate a task's time; then image input on the decision lane, used for an early "done"
   check only.
5. **Coordinate space.** Some vision models locate best on a 0-1000 grid rather than in pixels.
   Proposed: pixels only until a model on a configured profile is measured to misclick less on a
   grid; then a per-call `space` the parser converts, never a per-model guess.
