# Dictation providers: one voice note, many transcribers

_Status: done (2026-12-08). All five phases: the transcription side lane, its call and route, the
client's `useDictation`, the Voice note settings, a measured local Nano run, and the docs. Related: `server/src/side-models.ts` (the lane), `docs/plans/model-kinds.md` (the
kind/wire columns it extends), `server/src/voice.ts` (realtime calls, which this is not),
`client/src/hooks/use-voice.ts` (today's note)._

## Why

The composer's voice key has three modes (`components/composer/voice-button.tsx:47`). Two of
them are the harness's: a **call** goes through a stored realtime backend (`voice_providers`,
OpenAI Realtime / Gemini Live), and a **screen** recording becomes an attachment. The third, the
**note**, is not the harness's at all: `useVoice` is the browser's Web Speech API, appending each
final phrase to the composer (`composer.tsx:334`). That means:

- no note in Firefox, and an unreliable one in Electron, where the voice key is the same key;
- the accuracy is whatever the browser vendor's cloud gives, with no say in model or language;
- nothing a person configures in Settings > Voice touches it.

Meanwhile batch speech-to-text has become a commodity with one wire shape:
`POST /v1/audio/transcriptions` (multipart `file`, `model`, `language`) answering `{ text }`.
OpenAI speaks it, Groq speaks it, Cohere's API speaks it, and Cohere Transcribe 2 / 2 Nano
(released 2026-12-04, Apache 2.0, 2B / 450M, word timestamps, language detection, verbatim or
clean) ships a vLLM image that serves exactly it. The AI SDK already reads it: `transcribe()` in
`ai` 7.0.110 (installed), and `createOpenAI({ baseURL }).transcription(id)` takes any model id.

So the note becomes **one flow with a pluggable transcriber**: the browser's own recogniser
stays the zero-config default, and any model of kind `transcription` on any profile is what the
same recording is sent to.

## Decisions

1. **A transcriber is a profile model, not a provider row.** A speech-to-text backend is a base
   URL, a key and a model id — exactly a profile, the argument `docs/plans/model-kinds.md` made
   for decision and completion models. So `ModelDef.kind` gains `"transcription"` and
   `ModelDef.wire` gains `"openai-transcriptions"`, and the install's choice is a third
   side-model lane (`side-models.ts` `LANES.transcription`, `app_settings` key
   `transcription`) beside `completion` and `decision`. That buys, for nothing: one place for
   keys and headers, the profile editor as the form, `sideDefault`'s re-resolution and fallback,
   and `servesChat` already keeping a transcription-only profile ("Cohere Nano, local") out of
   every thread picker. A `transcription_providers` table was built first and dropped before it
   shipped; it duplicated all of that. Realtime voice (`voice_providers`) and web search stay
   where they are — see "Not on profiles".
2. **The wire is a protocol, not a vendor.** `openai-transcriptions` is OpenAI's multipart
   `{base}/audio/transcriptions`, which Groq, Cohere's API and vLLM's audio server answer.
   Cohere — hosted or self-hosted — is a profile with that base URL and a model id; no Cohere
   code path exists. A vendor with its own request shape (Deepgram, ElevenLabs) is a later wire
   value, never a guess from the base URL. Google was the first: `gemini-interactions` is its native
   `/v1beta/interactions`, for `gemini-transcribe-1` (recorded audio; the `-live` models only
   stream over a socket). The recording goes inline as it was made, since Gemini reads webm, and
   every request says `store: false`, because Google otherwise keeps it (55 days on a paid key, one
   on a free one). Measured 2026-12-27 with a 3.8 s clip: 0.7-0.9 s.
3. **The browser recogniser is what no lane answer means.** With no transcription model on any
   visible profile the lane resolves to nothing and the note is Web Speech, exactly as today.
   With one, the lane's pair answers. The client hook keeps one shape whichever it is.
4. **The key never leaves the server.** The browser posts audio to the harness; the harness
   calls the provider. Same bargain as `voice.ts`.
5. **The server normalises audio, the browser records what it can.** Chrome's `MediaRecorder`
   gives `audio/webm;codecs=opus`; Cohere's hosted API lists flac/mp3/ogg/wav only, and whether
   the Cohere vLLM image decodes webm is unverified. ffmpeg is present on this host
   (`/usr/bin/ffmpeg`): remux webm/opus to ogg/opus (`-c:a copy`, no re-encode) for any
   host but OpenAI's own (`api.openai.com`, the one host known to take it). A host without ffmpeg sends the original and lets the
   provider's error be the error — never a silent drop.
6. **Feature-gated.** `FEATURES` gains `transcription`; a client without it, or a server
   without it, keeps today's Web Speech note exactly.

## What changes for a person

- No transcription model on any profile: nothing changes.
- One configured: the note records while the key pulses, and on stop the text lands in the
  composer — **after** stopping, not phrase by phrase. That is the trade: no live preview, in
  exchange for the model they picked, in every browser.
- A failed transcription keeps the recording: a toast with Retry and "Attach audio instead",
  so a long note is never lost to a 429.

## Server

### Kind, wire and lane — built

- `MODEL_KINDS` += `"transcription"`, `MODEL_WIRES` += `"openai-transcriptions"`
  (`server/src/db/schema.ts`; both are JSON inside `profiles.models`, so **no `db:push`**), and
  the client's `ModelKind`/`ModelWire` mirror them (`client/src/lib/settings.ts`).
- `side-models.ts`: `SideLane` += `"transcription"`, `LANES.transcription` with its wires
  (`TRANSCRIPTION_WIRES`, read off `transcription.ts` so the lane and the call cannot disagree).
  The lane's choice answers on `GET/PUT/DELETE /api/transcription` (`routes/side-models.ts`),
  the same three doors as `/api/fim` and `/api/decision`.

### `server/src/transcription.ts` — built

The call and nothing else, the way `fim.ts` is. `transcribeAudio(profile, { model, audio,
language?, signal? })`:

- refuses what the lane cannot call before any request — 409 no endpoint / no such model, 400 a
  non-transcription kind, no wire, an empty recording; 413 over 25 MB (Cohere's hosted limit,
  the tightest known);
- remuxes webm to ogg for any host but `api.openai.com` (decision 5);
- builds `createOpenAI({ apiKey: profile.apiKey || "none", baseURL, headers })` — the explicit
  placeholder key is what keeps the SDK from reading the operator's `OPENAI_API_KEY` and sending
  it to a host the profile names; the headers are the profile's, as `fim.ts` sends them;
- calls `transcribe()` with `maxRetries: 0` (the client owns Retry, because it owns the
  recording) and `responseFormat: "json"` for non-OpenAI hosts (the SDK's default for an
  unknown id is `verbose_json`, which not every server implements);
- answers `{ text, language, durationInSeconds, model }`; silence is `text: ""`, not an error;
  a provider refusal is a 502 in the provider's own words with its status.

### Routes (`server/src/routes/transcription.ts`) — built

- `POST /api/transcribe` — **raw audio body**, like `/api/attachments` (nothing here parses
  multipart). Query: `language`; `profileId` + `model` together to name a candidate, neither
  for the lane's default (`sideTarget`). A declared length over the cap is a 413 before the
  body is read. Five-minute ceiling, and a client that goes away aborts it.
- `POST /api/transcribe/check` — the same target, a second of generated silence. A backend that
  ran and refused is `{ ok: false, error }` (a reading about the pair); a pair that cannot be
  called at all is still its 4xx.

### Compat

`FEATURES` += `"transcription"` (`server/src/compat.ts`). Additive, no `API` bump. — built

## Client

- The lane's choice is already drawn: `lib/queries/side-models.ts` knows the lane, and
  Settings › AI has a **Voice note** helper (gated on `useFeature("transcription")`) whose pickers
  are the lane's candidates. The profile editor offers kind `transcription` and wire
  `openai-transcriptions`. — built in phase 1, because a lane with no picker is a lane nobody
  can choose.
- `hooks/use-dictation.tsx` replaced `useVoice` (deleted) at its one call site, with the same
  `{ supported, listening, start, stop }` plus `engine` and `busy` — built. The engine choice is
  pure and checked (`lib/dictation.ts`, `pnpm test:dictation`): `server` when the server has
  `transcription`, the lane resolves to a pair and `MediaRecorder` exists, else `browser` (Web
  Speech, unchanged), else `none`. So Firefox gets a note once a model is chosen.
  - server: `getUserMedia({ audio })` + `MediaRecorder`, asking for opus/webm, then opus/ogg,
    then mp4; on stop the clip is posted raw to `/api/transcribe` and the trimmed text appended.
    Empty text is an info toast, not an error. Recording stops itself at ~24.75 MB.
  - a refused microphone is an error toast naming it, not a key that pulses for nothing.
  - leaving the composer releases the microphone **without sending** and aborts an upload in
    flight.
- Composer: the placeholder says `Recording… stop to transcribe` / `Transcribing…`; the voice key
  takes a `busy` mode and shows a spinner, refusing a second start (the ⌥ chord too) — built.
- A failed transcription is one sticky error toast (fixed id, replaced not stacked) with the
  server's words, a **Retry** action that re-posts the same clip, and **Attach audio instead**,
  which adds it as `voice-note-<date>.<ext>` through the composer's attachments — built.
- Settings › AI › Voice note (the helper's own page) has a **Voice note** section — built:
  - **Check** posts the chosen pair to `/api/transcribe/check` and draws the reading on the row:
    `Works` with the latency, `Refused` with the provider's words, or `Can't call` when the pair
    cannot be called at all. A reading is cleared when the pair changes.
  - **Use the browser on this device** is `ComposerPrefs.dictationEngine` (`auto` | `browser`),
    device-local. It is a preference, not an off switch: where the browser has no Web Speech the
    switch is disabled and says so, and `dictationEngine()` never honours it into `none` while a
    model can answer (checked in `dictation.check.mjs`).

## Local speech (2026-12-28)

_Replaces the hand-started sidecar of the two sections below, which are kept as the record of how it began._

The models of `scripts/asr-sidecar` are started by the server (`server/src/local-speech.ts`) and
offered as the virtual profile `builtin:local-speech`.

- **One process per model, not one server with all of them.** A model's memory comes back only when
  its process ends, and the engines' packages do not have to agree: TinyASR runs in ~230 MB with no
  torch near it. `models.json` is the one list, read by both sides.
- **The first recording starts it; idle time stops it** (5 min). Another model's start stops an idle
  one, so switching does not cost the memory of both. A caller that gives up does not stop a start.
- **A recording waits 80 s at most** for a model that is not up, then is refused with how far it is
  (503), because a proxy in front gives up around 100 s. The client holds the clip, and the start goes on.
- **The profile is virtual** like a Default: no agents and no base URL, so no thread and none of the
  clients' "first profile with an address" picks can land on it. It is not in `GET /api/profiles`; the
  lane's candidates carry its name. It comes after every model a person set up, and is absent without
  `uv`, which is when the browser's own recogniser still answers an install with nothing chosen.
- **The child is given no secret of the server's** (an allow-list of its environment), listens on
  loopback behind a token of its own, and ends when its stdin closes, so a killed server leaves nothing.
  Recordings are in a folder of the process's and go with it; words are never logged.
- **TinyASR needs a language and its Python package has no detector.** Upstream's WebAssembly build
  exports `tinylid`, so that build runs under wasmtime, pinned by checksum. A language other than
  Arabic and English is taken only at 0.6 or more: every wrong guess in the test clips was under it.
- **Cohere Nano is kept in 8 bits, per channel**: 1 GB of its own instead of 2, and 2.5 times as fast.
  Per tensor was worse, and the layers have to be converted one at a time or the peak is 3.4 GB.

## Testing Cohere Transcribe 2 Nano locally

This host (WSL2, 12 cores, 15 GB) shows no NVIDIA GPU, and Cohere's vLLM image is CUDA-only.

- **If the Windows host has an NVIDIA card:** enable GPU in WSL2 Docker, then run the model
  card's command with `MODEL=CohereLabs/cohere-transcribe-2.0-nano-vllm`; add a profile with
  base URL `http://localhost:8000/v1`, no key, and one model `cohere` of kind `transcription`,
  wire `openai-transcriptions`.
- **Otherwise:** a CPU sidecar, kept out of the repo's runtime (`scripts/asr-sidecar/`, Python
  3.11+ via `uv`): `transformers` from git + a ~40-line FastAPI app serving
  `POST /v1/audio/transcriptions` → `{ text }` around `CohereLabs/cohere-transcribe-2.0-nano`.
  Same profile shape, different port. Speed on this CPU is unmeasured; measure a 30 s clip before
  judging the feature by it.

Either way the harness side is identical, which is the point of decision 2.

## Phases

1. **Server core** — done. Kind, wire, lane, `transcription.ts`, routes, feature flag, the
   Settings › AI picker and the editor's kind/wire options. Test
   (`server/test/transcription.test.ts`, `pnpm test:transcription`, in `pnpm test`): the lane's
   candidates and refusals, the call's fields/key/headers against a local stub of
   `/audio/transcriptions`, no `OPENAI_API_KEY` leak, provider error passthrough, silence,
   pre-request refusals, ogg remux with a real ffmpeg clip, and the routes.
2. **Client hook** — done. `use-dictation.tsx`, call-site swap, busy state, failure toast, the
   engine check. Still owed: a manual pass in Chrome and Firefox with a real microphone.
3. **Settings** — done. Check on the Voice note page; the per-device "use the browser" pick.
4. **Nano test** — done, on the CPU route (no NVIDIA device: WSL2 shows `/dev/dxg` only).
   `scripts/asr-sidecar/` (uv, CPU torch/torchaudio, transformers pinned to a main commit,
   FastAPI, ffmpeg decode) serves Nano as model `cohere` on `127.0.0.1:8008`. Through a scratch
   harness (port 8792, its own database) with a transcription profile chosen on the lane:
   Check `ok` in 2.5 s; a 30 s opus/webm note through `/api/transcribe` in 9.0-11.1 s wall
   (RTF 0.29-0.37), transcript identical to the model card's published text, with and without a
   language hint. Numbers and steps: `scripts/asr-sidecar/README.md`.
5. **Docs + CHANGELOG** — done. `docs/client.md`'s voice-key paragraph says which recogniser a
   note runs on and what a failure keeps; AGENT.md/CLAUDE.md carry the rule (a transcriber is a
   profile model on the transcription lane; no lane answer means Web Speech; the device pick is a
   preference, not an off switch) under Profiles; CHANGELOG has five bullets under 2026-12-08.

## Open questions

- **Verbatim vs clean over HTTP.** The model card documents the mode in `transformers`; the
  vLLM / hosted form field is not documented anywhere found. Until known there is no mode
  setting — add it as a `providerOptions` passthrough once confirmed.
- **Word timestamps.** Not needed for dictation. Whether `@ai-sdk/openai` sends
  `response_format=verbose_json` for a non-OpenAI model id is unverified; irrelevant until a
  feature (captions for a recording attachment) wants it.
- **Does Cohere's hosted API serve `cohere-transcribe-2.0` yet?** The quickstart still shows
  older ids. Doesn't block: a profile's model id is free text.
- **Streaming.** `experimental_streamTranscribe` exists in the SDK; no Cohere model streams.
  A live-preview mode for providers that do is a later kind capability, not this plan.

## Not on profiles

- **Realtime voice** (`voice_providers`, the composer's *call*) has a profile-shaped half — the
  key and the model — and a lane-settings half — the voice, instructions and MCP links. Moving it
  means migrating `profiles.voiceProvider` / `projects.defaultVoiceProvider` from a vendor name to
  a `(profile, model)` pair and a backup reader for old bundles: a real migration of a feature in
  use, so its own plan, not part of this one.
- **Web search** (`search_providers`) stays a table. Four of its five kinds (Brave, Tavily,
  SearXNG, Firecrawl) are not model providers: no model id, a vendor wire each. A profile row
  for them would carry a dummy model and a base URL that is not a model endpoint.

