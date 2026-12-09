# Voice assistant: speak to the harness, not to a thread

_Status: planned (2026-12-09). Nothing built. Related: `docs/plans/dictation-providers.md` (the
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

1. **It is the harness's own loop, not an ACP agent and not a thread.** A thread costs a spawn,
   a journal, a queue and a runtime, all for "open the board". The assistant is a side-effect
   call like the prompt enhancer: it lives in `ai.ts` and no transcript records it. The client
   holds the conversation in memory, a reload clears it, and nothing is written to `sessions`
   or the journal.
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
   that case is the point.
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
8. **The browser is reached through events, never driven.** `ui_open`, `ui_open_tab` and
   `ui_open_thread` run nothing on the server. They arrive as `ui` events, and the client runs
   them through the dock's own doors (`navigateActive`, `openTab`), so the model's path gets
   the same handling as a sidebar click. Every navigation is undoable from the surface.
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

### Shared catalog helpers (`server/src/harness-tools.ts`)

Move what is private to the stdio child into the pure module: `paramNames`, `queryNames`,
`allNames`, `detail`, and `buildRequest(tool, args) -> { path, method, body? }` (the flat-args
split `harness_run` does today). `harness-mcp.ts` imports them, with no change in behaviour.

### The proxy (`server/src/harness-dispatch.ts`, new)

`dispatchApi(app, { method, path, body, contentType?, filename?, actor }) -> Response` builds
the request against `/api/<rest>`, sets `authorization` and `x-harness-actor`, never sends an
empty JSON body, and calls `app.fetch`. `routes/harness.ts` keeps its loopback check and calls
it.

### The loop (`server/src/ai.ts`)

`streamAssistant(profile, { model, system, messages, tools, signal, maxSteps })` is
`streamText` with `stopWhen: stepCountIs(maxSteps)` (default 12), the provider construction and
error mapping `generate` uses, and `maxRetries: 0`. `ai.ts` stays the only importer of `ai`.

### The assistant (`server/src/assistant.ts`, new)

- `ASSISTANT_INSTRUCTIONS`: what the harness is; `harness_help` before guessing fields; ids
  come from a list call and are never invented; answers are one or two sentences; the
  client's `context` describes what the person is looking at and is not a command.
- Tools: `harness_help`, `harness_run` (validated against the catalog entry, then
  `dispatchApi`), and the three `ui_*` tools.
- The confirm gate: a `destructive` `harness_run` parks a promise keyed by a minted `confirmId`,
  emits `confirm`, and resolves on the answer, on abort (a denial), or after 2 minutes (a
  denial). It lives in memory only, because the request that owns it is the only thing that can
  answer.
- Answers over 16 KB are truncated before they reach the model, with a note saying so.

### Routes (`server/src/routes/assistant.ts`, new)

- `POST /api/assistant` with `{ messages, context?: { path?, sessionId?, projectId? } }`
  answers `application/x-ndjson`:

  | `type` | Fields | Meaning |
  | --- | --- | --- |
  | `text` | `delta` | answer text as it streams |
  | `step` | `id`, `tool`, `args`, `title` | an operation started |
  | `step_done` | `id`, `ok`, `summary`, `ref?` | it came back; `ref` is a created or touched entity (kind, id, label, path) for a result chip |
  | `confirm` | `confirmId`, `tool`, `args`, `title` | waiting for a person |
  | `ui` | `action`, `path` / `sessionId` | navigate the tab in front, or a new one |
  | `done` | `messages` | the turn's messages for the client's history |
  | `error` | `error` | the turn failed, in the `{ error }` wording |

- `POST /api/assistant/confirm` with `{ confirmId, approve }`; 404 when nothing waits.
- A closed connection aborts the loop and denies any open confirm.
- 409 with a sentence when the lane resolves to nothing.

### Lane and compat

`side-models.ts` gains `assistant` over chat-capable models. Phase 2 confirms how `servesChat`
tells them apart. `FEATURES` gains `assistant`, and the client draws every assistant surface
only with it. Additive, so no `API` bump.

## Client

- `lib/mic.ts`: the one-owner claim. The composer's note, call and screen recording claim and
  release it, and that is their only change.
- `lib/queries/assistant.ts`: `streamAssistant` (fetch plus an NDJSON line reader) and
  `confirmAssistant`, on the same `api` base and token as every route.
- `lib/assistant.ts`: the state machine (one reducer, the states above), the conversation, the
  steps and any open confirm. In memory, device-local.
- `lib/assistant-prefs.ts`: gesture, sensitivity, floating button, auto-send.
- `lib/motion-gesture.ts`: the pure detectors plus `useMotionGesture(kind, onFire)`.
- `components/assistant/`: `assistant-surface.tsx` (picks bar or sheet on `isMobile`, the
  device rather than the width), `command-bar.tsx`, `assistant-sheet.tsx`, the shared
  `level-meter.tsx`, `step-timeline.tsx`, `confirm-card.tsx`, `result-chips.tsx`, and
  `assistant-key.tsx` for the header. All of it is lazy-loaded, so an install that never opens
  it never pays for it.
- `AppShell` mounts the surface once, beside the palette, so it exists on every route and every
  shell frame.
- `ui` events go through `navigateActive` / `openTab`. Undo is the dock's `goBack` on that tab.

## Phases

1. **Catalog helpers and the shared proxy.** Check: `test:harness`, `test:harness-mcp`, server
   typecheck.
2. **Lane and loop.** The `assistant` lane, `streamAssistant`, and `assistant.ts` with
   destructive operations refused. Check: a scripted-model unit test through two steps.
3. **Route, stream and confirm gate.** NDJSON events, `ref` on `step_done`, the confirm map,
   and the `assistant` feature. Check: approve, deny, timeout, and abort with a confirm open.
4. **Desktop command bar.** `lib/mic.ts` with the composer's claim, the state machine, the
   stream reader, the bar, the header key, hold-to-talk on the chord, and the Settings model
   picker. Check: client typecheck and build; manual: a note and the assistant cannot both
   hold the mic; "create a task called X"; "delete project Y" (confirm shown, deny honoured).
5. **Mobile sheet.** The sheet, silence end, the start tone, haptics, hold-to-approve, and the
   keyboard ride. Check: PWA on Android Chrome and the Capacitor APK.
6. **Motion gesture.** The detectors with trace tests, the iOS permission path, and the
   settings rows with Test gesture. Check: unit tests on recorded shake, twist and walking
   traces (walking must not fire); manual on iOS Safari and an Android device.
7. **UI tools and undo.** `ui_*`, dock wiring, and Undo on navigations.
8. **Docs and changelog.** This file's status, `docs/client.md`, `docs/protocol.md`, an
   AGENT.md rule line, and the CHANGELOG entry.

## Open questions

- **Destructive flags.** The catalog's `destructive` flag is the gate. Some hard-to-undo writes
  may lack it (`threads_config` respawns, `signals_publish`). Phase 3 audits the flags rather
  than adding a second list.
- **Thread prompts.** The catalog has no "send a message to a thread" operation, so "tell the
  Codex thread to run the tests" needs one. Out of scope until asked for.
- **Context size.** The first cut keeps the last 20 messages per tab, and summarising is
  deferred.
- **Gesture false positives.** The thresholds are a first guess until phase 6's traces. Walking,
  running and a phone tossed on a desk are the negative cases to record.
- **Small models.** Try the Nano-class local profile before calling it done, and say in
  Settings if tool calling is unreliable there.
