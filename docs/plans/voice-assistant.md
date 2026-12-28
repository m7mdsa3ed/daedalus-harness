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

## Live: speech to speech (2026-12-27)

_Status: built on the server and in `client-rust` (web, Windows). Tried end to end in a browser against
a stand-in for Gemini's socket; not yet against a real key, a real microphone, a phone or on Windows._

This replaces decision 2 where a live model is chosen: a realtime model hears the person and
answers aloud. With none chosen nothing changes: record, transcribe, answer in text.

- **The model is a side lane**, `assistantLive`, over `kind: "realtime"` models with wire
  `gemini-live` or `openai-realtime` (`GET/PUT/DELETE /api/assistant-live`). **It is opt-in**: unlike
  the other lanes it never falls back to the first model it finds, because it is billed by the minute. Its voice is kept per
  wire (`GET/PUT /api/assistant-live/voice`), because a voice is a name only its provider knows.
- **The server holds the provider's socket** (`server/src/realtime.ts`), so the key never leaves it
  and tools run where they already do. The app opens `/assistant-live` with the bearer. The
  messages both ways are listed at the top of `server/src/helpers/assistant-live.ts`.
- **It is the same conversation, tools and gate.** `runHelperTool` (`ai.ts`) and `Waits`
  (`helpers/waits.ts`) are shared with the typed turn. **A spoken yes approves nothing**: only
  `approve` from the app does. What was said is saved as ordinary helper messages with
  `metadata.spoken`. Sound is never kept.
- **Speaking over an answer cuts it.** The app is told `interrupted`, drops what it has not played
  and says how much was `heard`, which OpenAI needs so its history holds only what was said aloud.
- **A Google socket lasts about ten minutes**, so its resumption handle is kept and a new socket
  goes on from it. OpenAI has no such handle; its session ends with the reason.
- **Three minutes with nobody speaking ends it**, because an open session is billed by time.

### A voice button, words and an end (fifth design, in the app)

_`client-rust/src/assistant/surface.rs` and `line.rs`. There is no prototype of it: it was drawn and judged in the app.
It is the shape below with other things in it. The loose marks and the two keys that kept changing their meaning looked
unfinished, and the marks at the end of an answer ran into its words._

- **Three things stand at the same place in every state**: a solid round voice button at the left, the words beside it,
  the key that ends it at the right. In a text of more lines they stand beside the first one.
- **What it is doing is drawn in the button**, by three bars whose numbers move: level (with a halo), a pulse while it
  thinks, an arc round it while it works, a check on green, an exclamation mark on red.
- **The button is the control.** Pointed at, it shows what a press does: mute, unmute, stop, send. Muted, it is grey
  and shows the crossed microphone.
- **It always says something**: "Listening", "Muted", "Press to talk". There is no state of marks alone.
- **Words that are coming widen it in steps**, and are never under the key while it is on its way to being that wide.
- **Docked it is one of the tabs**, as tall and as round as those, or on a phone one of the pills, and leaves the other
  pills free. Only what hangs down from there floats over the page.
- A question is one sentence with the name in it, one quiet line under it, and the app's own buttons. An id it was given
  instead of a name goes into the quiet line. **Yes takes no press for its first half second.**
- In the conversation a step is one line in words, not the row of a tool.

### One shape that replaces itself (fourth design, its movement is still the app's)

_`docs/prototypes/voice-morph.html`. `client-rust/src/assistant/surface.rs` and `line.rs` are it in the app. It replaces "The pill and its bubble" below: there is
no bubble and no neck. What that section says about marking the page, docking in the header and a thread opening
docked still holds._

- **There is one shape and it turns into whatever comes next**: the pill, the words that are heard, Thinking, each
  step, the answer or the question, and the pill again. Nothing opens beside it. A step replaces the one before; the
  list of them is in the conversation.
- **What two states share is carried over, never drawn again.**
  - (Until the fifth design.) The three marks: level, hopping, working, a green check (the first is its short stroke, the other two lie on each
    other as the long one), the cursor at the end of the answer, level.
  - The words: the beginning and the end that the old line and the new one have in common stay or slide, only the
    middle is changed ("Listing tasks", "Listed 4 tasks"). With under 3 shared letters in front and under 5 behind,
    the whole line is changed. That is three pieces of text, so GPUI can draw it.
  - (Until the fifth design.) The two keys: mute and end, stop and end, then "Keep it" and "Delete", then mute and end.
- **End turns into Delete, so Delete takes no press for its first half second.** A press on its way to End must not
  delete anything. Keep this in the port.
- While the assistant has the floor there is no mute key, only stop and end. Mute is back when it is done.
- **One edge stays put**: the foot at the bottom of the page, the top in the header. Everything inside is placed from
  that edge, so nothing in it jumps while the height changes. It travels to the header as one line, with its check.
- The conversation unfolds from the pill's own row: the marks and the keys stay, and the box to write in is where the
  words were.
- `#act=thread&at=4990` freezes a moment.

Where the app differs from the prototype:

- On a desktop the key is among the tabs on the left, so the pill docks at the free right end of the tab row, clear of
  the window's own keys. On a phone it docks where its key is.
- A question has the server's words and the name of what it is about (`nameOf` in `server/src/helpers/assistant.ts`:
  `Delete a task: "Old login copy"?`), and its keys follow them: "Delete" and "Keep it",
  "Cancel it" and "Don't".
- A question is shown over an open conversation too. In the prototype it was hidden behind it.
- The words of an answer come up as they are said, a piece of at most 150 letters at a time.
- Without a microphone there is only the box to write in.
- A step that was over before it was seen to run is still said to be done.
- Words that keep coming count as speaking, however quiet the microphone finds them.
- Marking what it works on on the page itself is not in it: nothing carries the ids there yet.

### The pill and its bubble (third design, replaced by the one above)

_`docs/prototypes/voice-pill.html`. It replaces "The surface" and "It moves with what it does" below
(`voice-mode.html`, which the app had for a day) and a bar that was tried between them (`voice-bar.html`)._

- **The pill is the person's side**: the microphone's level, mute and end, 40 px tall. It widens for the words
  that are heard and shrinks once they were taken in.
- **The bubble is the assistant's side**: Thinking, then the steps it takes (at most three, each ticked off),
  then the answer as it is said, or a question. It is one bubble that turns from one into the next. The words of
  a step change in place, so "Thinking" becomes the first thing it does.
- **There is one set of three marks, and it is with whoever has the floor.** In the pill it is the level. When
  the turn passes it climbs through the neck into the bubble: it hops while it thinks, stands on the step that is
  running, and is the cursor at the end of the answer, moving with the voice. Then it drops home: your turn.
  The words that were heard are gone before it leaves. From line to line of an answer it does not fly, it comes
  up again. The cursor takes no room of its own, or it would wrap onto an empty line.
- **While the marks are away, their place is a stop button.** Windows needs one: its microphone sends silence
  while the voice speaks, so there it cannot be talked over.
- **The neck holds as long as the assistant has the floor**, then gets thin, lets go and sinks back in. Some
  seconds after the answer the bubble goes back into the pill, unless it is pointed at.
- **A question names what its buttons do** ("Delete", "Keep it"). There is no stop button then, only mute and end.
- **What it works on is marked on the page**: a list it reads is swept, the item it reads is ringed, the one it
  asks to delete is ringed in red and folds away once that was agreed to. In the app this needs the ids in a
  tool's arguments to reach the page that draws them. Nothing carries them there yet.
- A press on the bubble or the level turns the bubble into the conversation, with a box to write in. Escape
  folds that, then stops the assistant, then ends.
- **It moves once.** It opens at the foot of the page. The first time it does something (not when it looks
  something up) it docks in the header, 32 px tall, where its key was, and grows to the left from there. The
  bubble goes in for the way and comes out below. In a thread it opens docked, so it never covers the message box.
- The bubble is placed from the pill and not from the page, so that it rides along. The colours are the app's
  popover's, light or dark.
- A moment of the prototype can be frozen: `#act=thread&at=2130`.

### The surface

One surface that changes shape, never one that closes while another opens: header key, pill,
circle, conversation. `plan()` in the prototype is the whole of it: where everything belongs in a
state, with every number on a spring, so any change can turn round halfway. The waveform is one
drawing whose numbers move (a line while listening and speaking, curled into a ring while working,
amber while it waits for approval). With reduced motion, shapes land at once and only opacity eases.

### It moves with what it does (designed, not in the app yet)

_Superseded by "The pill and its bubble". It was never built._

Looking something up leaves it where it is. **Doing something moves it aside**, because what it did is on
the page: from the foot it goes up under the tabs and becomes a line, with the wave, two lines of words and
the key that ends it. An operation that wrote something counts, and so does a page tool that changed the
page; a conversation that is being read only gives way when the page itself turned or a thread was started.

It comes back down when it needs the person: an approval (and up again once that is answered), typing, a
failure, an answer too long for the line, or a press on it.

### Left

- A real key on each provider, a real microphone with speakers (echo), a phone, and Windows.
- Windows has no echo cancellation through `waveIn`, so the microphone sends silence while the voice
  speaks and an answer is stopped by pressing the wave, not by speaking over it.
- Linux and macOS have no recorder, so there it can only be typed to.
- Camera and screen sharing are not planned until asked for.

## Open questions

- **Destructive flags beyond DELETE.** Every `DELETE` is gated now. Hard-to-undo writes that are
  not deletes (`threads_config` respawns, `signals_publish`, `tasks_bulk` archiving) still run
  without asking.
- **Thread prompts.** Done: `threads_message` and `threads_stop`.
- **Context size.** A conversation sends its whole history each turn; nothing trims or
  summarises it yet. Clear is the remedy.
- **Gesture false positives.** The thresholds are a first guess until phase 6's traces. Walking,
  running and a phone tossed on a desk are the negative cases to record.
- **Small models.** Try the Nano-class local profile before calling it done, and say in
  Settings if tool calling is unreliable there.
