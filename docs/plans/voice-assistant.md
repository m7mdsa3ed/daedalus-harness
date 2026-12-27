# Voice assistant: speak to the harness, not to a thread

_Status: built (2026-12-09), phases 1-7; on-device checks for phases 5-6 outstanding (see
"Phases"). **The server half changed from the first draft**: the helper engine
(`server/src/helpers/`) landed the same day and already had the conversation store, detached and
resumable runs, cancel and the AI SDK UI stream the client reads, so the assistant is one helper
definition on it, not a route and an NDJSON stream of its own; and the approval gate became a
feature of the engine every helper gets. Related: `docs/plans/dictation-providers.md` (the
speech-to-text this rides on), `server/src/harness-tools.ts` (the operation catalog it drives),
`server/src/ai.ts` (the one file that names the AI SDK). The composer's voice key
(`composer/voice-button.tsx`: note, call, screen) and realtime voice mode (`server/src/voice.ts`)
**stay as they are**. This plan adds a surface beside them and does not touch them._

## Why

Controlling the harness by voice today means a realtime voice call, and that is a thread's
feature: the call is tied to one session (`lib/voice-call.ts`), its tools drive that thread's
agent, and the Harness MCP (`builtin:harness`) is thread-scoped, so a voice backend that links it
silently skips it. There is no way to say "open the board" or "create a task for the login bug"
with no thread in front of you, and no way at all on a phone without unlocking a thread and
finding the key.

Everything the assistant needs already exists. The harness turns speech into text in every
browser (`useDictation`: the transcription lane, or Web Speech). It has a catalog of 126
operations, one per `/api` route the client calls (`HARNESS_TOOLS`). And it can make a chat
completion against any profile (`ai.ts`). The assistant is the loop that joins them: **speech to
text, text to a chat model with harness tools, then an answer and any navigation on screen**,
summoned from anywhere: a chord on desktop, a shake or a twist on a phone.

## Decisions

1. **It is a helper conversation, not an ACP agent and not a thread.** A thread costs a spawn,
   a journal, a queue and a runtime, all for "open the board". The assistant is the `assistant`
   helper (`helpers/assistant.ts`) on the shared engine: its turns are `helper_sessions` /
   `helper_messages` rows (scope `assistant`), never `sessions` or the journal. Clear starts a
   new conversation.
2. **Speech-to-text only, and the composer's voice key is untouched.** The assistant reads text.
   Speech comes from `useDictation`, used as-is: the transcription lane when one resolves, Web
   Speech otherwise. There is no audio out and no realtime session, and nothing here imports
   `voice.ts`. The note, the call and the screen recording keep working exactly as now.
3. **One microphone, one owner.** The assistant and the composer's key can both want the mic. A
   tiny device-local claim (`lib/mic.ts`: `claim(owner)`, `release(owner)`, `useMicOwner()`) is
   taken by whichever starts first. The assistant refuses to start while a note, call or
   recording runs, and says so in its own surface ("The mic is in a voice call"). It never ends
   the other capture. The composer's key gains only the claim and release, with no change in
   behaviour, so nothing about voice mode changes.
4. **The model is a side lane: `assistant`.** It is a new entry in `side-models.ts` `LANES`
   beside `completion`, `decision` and `transcription`, over chat-capable models. One key store,
   one editor, and `sideDefault` falls back to the first chat-capable profile. The focused
   thread's model was rejected because it makes the assistant unusable with no thread open, and
   that case is the point. It is read again for every message (`HelperDef.modelPerTurn`), never
   kept from the start of the conversation: `client-rust` reopens the last one, and on a model its
   provider had retired it went on failing after another was picked.
5. **Two tools over the catalog, the MCP's shape.** `harness_help` (list, search, or one
   operation's fields) and `harness_run` (operation plus a flat `args`), with the descriptions
   `harness-mcp.ts` already registers. The model never sees 126 schemas, which keeps a small or
   local model usable and the prompt cheap.
6. **One proxy, not two.** `routes/harness.ts` re-dispatches `/hm/<key>/<sessionId>/api/*` to
   `/api/*` with the bearer token. The assistant needs exactly that minus the loopback key, so
   the dispatch becomes one helper both use, and every validation, side effect and server event
   stays the route's own. The server sets `x-harness-actor: Assistant`; the model never sets it.
7. **Destructive operations wait for a person.** A `HarnessTool` marked `destructive` is never
   run directly: the stream emits `confirm` and the loop waits. A denial goes back to the model
   as the tool's result ("the user declined"), not as an error.
8. **The app is reached through its own registered tools, never driven from the server.**
   Superseded the first design's `ui_*` server tools: see "WebMCP" below. Every action goes
   through the same door a click or a shortcut does, and navigation is undoable from the surface.
9. **A motion gesture is opt-in, per device, and only while the app is in front.** A shake or
   a twist is a device property, like the dictation engine pick, so it lives in device-local
   prefs and is off until the reader turns it on. The web cannot listen to sensors with the
   screen off or the app in the background, and the plan does not pretend otherwise: the
   gesture works while the harness is the visible page.

## Design

The assistant has one state machine and two bodies. Desktop gets a floating command bar,
mobile a bottom sheet. Both draw the same states in the same order with the same words, so a
person who learns one knows the other.

### States

| State | What the reader sees | Haptic (mobile) |
| --- | --- | --- |
| `idle` | Desktop: nothing, or the header key's resting mic. Mobile: nothing. | none |
| `listening` | A live level meter (AnalyserNode RMS bars), the interim transcript when Web Speech is the engine, otherwise "Listening..." with a timer | one short pulse |
| `transcribing` | The meter freezes into a shimmer line: "Turning speech into text" | none |
| `thinking` | The final transcript as a quoted line, with a soft pulse under it | none |
| `acting` | A step timeline: one row per operation, in plain words from the catalog's `title` ("Creating task", "Listing projects"), with a spinner that becomes a check or a cross | none |
| `confirm` | An amber card: what will happen in one sentence, the target by name, Deny (default focus) and Approve | two pulses |
| `done` | The answer (1-2 sentences, through `Prose`), result chips for anything created or opened (`WEB-41`, `Settings > AI`) that link to it, and Undo on navigations | one pulse |
| `error` | The `{ error }` sentence and Retry; a failed transcription keeps the clip, with Retry and "Type instead" | long pulse |

The motion uses the existing `motion` package: the surface rises from its anchor on open
(180 ms, spring), the meter is drawn per frame, steps reveal with a 40 ms stagger, and
everything falls back to opacity fades under `prefers-reduced-motion`. Status changes go to an
`aria-live="polite"` region, and a confirm moves focus to Deny.

### Desktop: the command bar

- **Summon**: a rebindable chord in `lib/keybindings.ts` (`assistant`, default `Mod+Shift+Space`)
  or the mic key in `HeaderControls`. **Hold** the chord to talk and release to send
  (push-to-talk). **Tap** it to open the bar focused on a text line, so typing is the same door.
- **Shape**: a floating bar, 600 px wide and capped at 90vw, centered over the bottom third of
  the dock area (inside `DockSlot`, so it follows every shell frame), on the card ground with
  `shadow-lg`. It grows upward as steps arrive and is capped at 60vh with its own scroll.
- **Lifetime**: after `done` it collapses to a pill holding the answer's first line, which
  dismisses itself after 8 s unless hovered or focused. Esc closes it at any time and cancels an
  in-flight turn. Focus returns where it came from.
- **History**: the bar keeps the conversation for the tab's life. Up-arrow on an empty line
  recalls the last thing said, and Clear empties it.
- **Context**: the bar shows a faint chip naming what it will act on ("in project Web", "on
  thread Fix login"), taken from the tab in front, and a click removes it. This is the
  `context` the request carries.

### Mobile: the sheet

- **Summon**: the gesture (below), or a floating mic button. The button is opt-in, because the
  composer already owns the bottom edge on a thread. The palette's ask row also opens it.
- **Shape**: a bottom sheet on the existing drawer primitive (`ui/drawer.tsx` /
  `ui/responsive-dialog.tsx`, picked in phase 4), full width and respecting the safe-area
  insets. It has a 72 px mic button in the thumb zone, the meter around it, and the transcript,
  steps and answer above. A swipe down dismisses and cancels.
- **Hands-free by default when summoned by gesture**: listening starts at once with a start tone
  (a 60 ms WebAudio blip, so a person not looking knows) and ends on 1.2 s of silence, measured
  on the same analyser, or on a tap. Then it sends without asking. Summoned by the button, it
  is tap to start and tap to stop.
- **Confirm on a phone**: full-width Deny and Approve, 48 px tall. Approve needs a hold
  (600 ms with a fill) so a pocket tap cannot approve a delete.
- **Keyboard**: "Type instead" swaps the mic for a text line, and the sheet rides above the
  on-screen keyboard (`visualViewport`).

### The mobile gesture (`lib/motion-gesture.ts`)

Two gestures, one picked per device, both off by default:

- **Shake**: `devicemotion` acceleration magnitude without gravity above a threshold, 3 peaks
  alternating direction within 800 ms.
- **Twist** ("flip"): `rotationRate` around the phone's long axis past ±250 deg/s, out and back
  within 600 ms, like a double wrist flick. Unlike a face-down flip, it keeps the screen and mic
  facing the person.

Rules both follow:

- They listen only while `document.visibilityState === "visible"`, the assistant is idle, and
  the mic is unclaimed, with a 2 s cooldown after any trigger or dismissal.
- Sensitivity has three steps (gentle, normal, firm) that scale the thresholds.
- **Permission**: iOS Safari needs `DeviceMotionEvent.requestPermission()` from a user gesture,
  so turning the setting on is that gesture, and a denial says so in the setting. Android
  Chrome and the Capacitor Android WebView fire `devicemotion` in a secure context with no
  prompt. The PWA is already https, and Capacitor's origin counts as secure.
- No sensor, no setting: the row says the device cannot do it rather than vanishing.
- The detector is a pure function over a sample window, so it is tested on recorded traces
  without a device.

### Settings › AI › Assistant

- **Model** on the side-lane picker (install-wide, server).
- Device-local, in `lib/assistant-prefs.ts` like `composer-prefs`: **Gesture** (off / shake /
  twist), **Sensitivity**, **Floating mic button** (mobile), **Send when I stop talking**
  (default on for gesture and off for desktop hold, where release already sends), and a
  **Test gesture** row that lights up when the gesture is detected.

## Server

### Shared catalog helpers (`server/src/harness-tools.ts`) - built

`harnessHelp`, `harnessToolDetail`, `findHarnessTool`, `buildHarnessRequest` (the flat-args
split into path, query and body) and the two tools' descriptions moved out of the stdio child
into the pure catalog module; `harness-mcp.ts` imports them unchanged in behaviour. **Every
`DELETE` operation is now `destructive: true`** (17 had no flag; the flag gated nothing before
this), pinned by `test:assistant`.

### The proxy (`server/src/harness-dispatch.ts`) - built

`dispatchApi(app, { method, path, body, contentType, filename, actor, signal })` re-dispatches
in-process to `/api/*` with the bearer and `x-harness-actor`. `routes/harness.ts` calls it after
its loopback check. A helper turn runs detached from any request, so the app is bound once at
boot (`bindApiApp`) and read with `boundApiApp()`.

### The approval gate (`server/src/ai.ts`, `helpers/runs.ts`) - built, engine-wide

A `HelperTool` may declare `needsApproval(input) -> sentence | null`. The engine's tool wrapper
asks the turn's `approve` callback; the run (`HelperRun.ask`) streams a transient `data-approval`
part `{ toolCallId, toolName, input, title, state: "pending" }`, buffered like every chunk so a
reload or a second tab draws it, and waits for `POST /api/helper-sessions/:sid/approve
{ toolCallId, approve }` (404 when nothing waits). A cancelled turn or **90 s** with no answer
is a denial: the wait counts against the engine's 120 s step timeout. The outcome goes out as the
same part with `approved` / `denied`; a denial answers the model with `DECLINED`.

### The assistant (`server/src/helpers/assistant.ts`) - built

Tools: `harness_help`, `harness_run` (gated when the catalog entry is `destructive`, dispatched
with actor `Assistant`, answers over 16 KB cut with a note), and `page_help`, `page_run`, which
run in the app through the client round trip (see "WebMCP"). The system prompt carries the
client's per-turn `data` (`path`, `title`, `sessionId`) as context. Model: the `assistant`
lane. 12 steps, 2 048 output tokens.

### Lane and compat - built

`side-models.ts` gains a chat lane (`kind: "chat"`, `wires: null`: any wire, since chat models
carry none) on `GET/PUT/DELETE /api/assistant-model`. `FEATURES` gains `assistant`.

Check: `pnpm test:assistant` (a fake streaming chat endpoint: the lane refuses a completion
model, a request runs `library_create` through the real route, a delete waits and a denial
leaves the row, an approval deletes it and a second answer is a 404).

## Client

- `lib/mic.ts`: the one-owner claim. `useDictation` takes an `owner` (default `voice note`),
  claims while listening and refuses to start while another owner holds it; a voice call claims
  through `lib/voice-call.ts`. That is the composer's only change. `useDictation` also returns the
  recording `stream` (server engine only) for the meter and silence end.
- `lib/assistant.ts` (open state, how it was summoned, the hold and its length),
  `lib/assistant-prefs.ts` (gesture, sensitivity, floating button, send on silence),
  `lib/assistant-steps.ts` (steps, navigations and the answer read off a turn; check
  `test:assistant-steps`), `lib/motion-gesture.ts` (detectors and hook; check
  `test:motion-gesture`).
- `lib/helpers.ts`: `useHelperChat` passes `onData` through (transient parts never reach
  `messages`) and exposes `sessionId()`; `answerHelperApproval`.
- `components/assistant/`: `assistant-host.tsx` (mounted once in `AppShell`: the chord, the
  gesture, the floating button, the lazy surface), `assistant-surface.tsx` (both bodies),
  `assistant-parts.tsx` (meter, silence end, timeline, confirm card, haptics, tone),
  `assistant-key.tsx` (in `HeaderControls`, every frame, phones included).
- Deviations from the design: the desktop bar is fixed over the bottom of the window rather than
  inside `DockSlot`; with Web Speech (no stream) a pause is read as 1.8 s with no new phrase; the
  live interim transcript is not drawn (the note's recogniser runs with `interimResults: false`).
- Settings › AI › Assistant: the lane's model, then the device block (gesture with the iOS
  permission prompt, sensitivity with live detection, floating button, send on silence).

## Phases

1. **Catalog helpers and the shared proxy.** Done. `test:harness`, `test:harness-mcp`.
2. **Lane and helper.** Done.
3. **Approval gate, DELETE flags, feature.** Done. `test:assistant`.
4. **Desktop command bar.** Done. Typecheck and build pass; not yet tried in a browser.
5. **Mobile sheet.** Done in code. **Not yet tried on a device** (Android Chrome PWA and the
   Capacitor APK).
6. **Motion gesture.** Done in code, `test:motion-gesture` on synthetic traces. **Not yet tried
   on iOS Safari or an Android device**, and no recorded traces yet: the thresholds are still
   the first guess.
7. **UI tools and undo.** Done.
8. **Docs and changelog.** Done.

## WebMCP: the app's tools, registered where they live - built

The eight `ui_*` server tools are gone. The client is a tool registry in the shape of the W3C
WebMCP draft (`document.modelContext`: `registerTool(tool, { signal })`, `getTools`,
`executeTool`, `toolchange`), at `client/src/lib/model-context.ts`, and each surface registers
what it can do for as long as it is mounted (`useModelTool`): the dock (`dock_tabs`, `dock_open`,
`dock_tab`, `dock_layout`, `components/workspace/dock-tools.ts`), the theme (`theme_set`) and
the shell (`shortcut_press`, every global shortcut). One deviation from the draft: a duplicate
name stacks (newest wins, unmounting restores) instead of throwing, because a surface can mount
twice.

The assistant reaches them through `page_help` / `page_run`, the mirror of
`harness_help` / `harness_run`, so its whole toolset is four tools. They run in the app through
the engine's client round trip: `HelperTool.execute` gets `callClient(request)`; the run streams
a transient `data-client-call` part `{ toolCallId, toolName, request, state }` and waits on
`POST /api/helper-sessions/:sid/tool-result { toolCallId, result | error }` (30 s, or a cancel,
is an error the model reads). Approvals and client calls share one wait in `HelperRun`. A page
tool with `annotations.destructiveHint` is confirmed in the app before it runs; none of today's
are (a closed tab comes back with `reopen_closed`).

Not done yet: **page-specific tools** (a board's visible tasks, the thread on screen) — the
registry supports them, nothing registers one; and **mirroring into the browser's own
`document.modelContext`** (Chrome's origin trial), which would expose the same tools to the
browser's agent behind a setting. A client call executes once per tab (`handledCalls`); the
surface never resumes a turn, so a replayed pending part cannot re-run a tool.

## Open questions

- **Destructive flags beyond DELETE.** Every `DELETE` is gated now. Hard-to-undo writes that are
  not deletes (`threads_config` respawns, `signals_publish`, `tasks_bulk` archiving) still run
  without asking.
- **Thread prompts.** The catalog has no "send a message to a thread" operation, so "tell the
  Codex thread to run the tests" needs one. Out of scope until asked for.
- **Context size.** A conversation sends its whole history each turn; nothing trims or
  summarises it yet. Clear is the remedy.
- **Gesture false positives.** The thresholds are a first guess until phase 6's traces. Walking,
  running and a phone tossed on a desk are the negative cases to record.
- **Small models.** Try the Nano-class local profile before calling it done, and say in
  Settings if tool calling is unreliable there.
