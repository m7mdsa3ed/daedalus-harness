# Dictation providers: one voice note, many transcribers

_Status: planned (2026-12-08). Nothing built. Related: `server/src/voice.ts` (realtime calls,
which this is not), `client/src/hooks/use-voice.ts` (today's note)._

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
stays the zero-config default, and any server provider is a stored row the same recording is sent
to.

## Decisions

1. **A table of its own, not rows in `voice_providers`.** That table is keyed by provider name
   (`"openai" | "google"`, `schema.ts:937`) and its columns — `voice`, `instructions`,
   `mcpServerIds` — mean nothing to a transcriber. Dictation wants what `search_providers` has:
   a generated id, because "Cohere API" and "local Nano" are both `openai-compatible` and both a
   real thing to want at once.
2. **Kinds are wire protocols, not vendors.** `openai` (the vendor default host) and
   `openai-compatible` (a `baseUrl`). Cohere — hosted or self-hosted — is `openai-compatible`
   plus a model id; no Cohere code path exists. A kind with its own SDK adapter (Deepgram,
   ElevenLabs, Groq's native) is a later row in the kind union, not a redesign.
3. **The browser recogniser is a provider, not a fallback hidden in code.** `browser` is the
   implicit entry when no row exists; with rows, the default row wins and `browser` stays
   pickable. The client hook keeps one shape whichever it is.
4. **The key never leaves the server.** The browser posts audio to the harness; the harness
   calls the provider. Same bargain as `voice.ts`.
5. **The server normalises audio, the browser records what it can.** Chrome's `MediaRecorder`
   gives `audio/webm;codecs=opus`; Cohere's hosted API lists flac/mp3/ogg/wav only, and whether
   the Cohere vLLM image decodes webm is unverified. ffmpeg is present on this host
   (`/usr/bin/ffmpeg`): remux webm/opus to ogg/opus (`-c:a copy`, no re-encode) for any
   provider not known to take webm. A host without ffmpeg sends the original and lets the
   provider's error be the error — never a silent drop.
6. **Feature-gated.** `FEATURES` gains `transcription`; a client without it, or a server
   without it, keeps today's Web Speech note exactly.

## What changes for a person

- No row configured: nothing changes.
- A row configured: the note records while the key pulses, and on stop the text lands in the
  composer — **after** stopping, not phrase by phrase. That is the trade: no live preview, in
  exchange for the model they picked, in every browser.
- A failed transcription keeps the recording: a toast with Retry and "Attach audio instead",
  so a long note is never lost to a 429.

## Server

### Schema (`server/src/db/schema.ts`, then `pnpm db:push`)

```ts
export const transcriptionProviders = pgTable("transcription_providers", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),                       // "Cohere Nano (local)"
  kind: text("kind").$type<"openai" | "openai-compatible">().notNull(),
  baseUrl: text("base_url").notNull().default(""),    // empty = the kind's own host
  apiKey: text("api_key").notNull().default(""),      // optional for a local server
  model: text("model").notNull(),                     // "cohere", "gpt-4o-transcribe", ...
  language: text("language").notNull().default(""),   // empty = detect / navigator.language
  isDefault: boolean("is_default").notNull().default(false),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
});
```

### `server/src/transcription.ts`

- CRUD in the `search-providers.ts` idiom: list (view without the key, `hasKey`), save (empty
  key keeps the stored one), delete (promote another to default).
- `transcribeAudio(bytes, mediaType, { providerId?, language? })`:
  resolve the row (named, else default), normalise audio (decision 5), build the model —
  `createOpenAI({ apiKey, baseURL: baseUrl || undefined }).transcription(model)` for both kinds —
  and call `transcribe({ model, audio, providerOptions: { openai: { language } }, abortSignal })`.
  Answer `{ text, language?, durationInSeconds? }`.
- Errors propagate with the provider's words (`APICallError` message and status). No retry
  here: the client owns Retry because it owns the recording.

### Routes (`server/src/routes/transcription.ts`, registered in `index.ts` beside `voiceRoutes`)

- `GET /api/transcription` — rows as views.
- `PUT /api/transcription/:id`, `DELETE /api/transcription/:id`.
- `POST /api/transcription/check/:id` — transcribe a bundled one-second WAV; answers
  `{ ok, ms, error? }` so Settings can say "works" before anyone dictates.
- `POST /api/transcribe` — multipart `file` (+ optional `providerId`, `language`). Size cap
  25 MB (Cohere's hosted limit, the tightest known); larger is a 413 with that number in words.
  Errors become the `{ error }` shape.

### Compat

`FEATURES` += `"transcription"` (`server/src/compat.ts`). Additive, no `API` bump.

## Client

- `lib/queries/transcription.ts` — TanStack Query for the list and mutations (server-owned
  slice; the store does not mirror it).
- `hooks/use-dictation.ts` replaces `useVoice` at its one call site and returns the same
  `{ supported, listening, start, stop }` plus `busy` (uploading/transcribing):
  - provider `browser` → the current Web Speech code, moved verbatim;
  - a server provider → `getUserMedia({ audio })` + `MediaRecorder` (the capture idiom of
    `hooks/use-screen-record.ts`), stop → `POST /api/transcribe` → `onText(text)`.
  - `supported` = Web Speech exists **or** (`useFeature("transcription")` and a row exists and
    `MediaRecorder` exists). The voice button's disabled reason names which is missing.
- Composer: the existing `voice.listening` styling stays; `busy` shows the key's spinner and
  blocks a second start. A failure toast carries Retry and "Attach audio instead" (the blob
  joins the attachments as an `audio/*` file, which `composer-attachments.tsx:291` already
  draws).
- Settings > Voice (`components/settings/voice.tsx`) gains a **Dictation** group in the
  `primitives.tsx` card style: the rows, add/edit form (kind, name, base URL, key, model,
  language), Check, and a radio for the default including "Browser (built in)".

## Testing Cohere Transcribe 2 Nano locally

This host (WSL2, 12 cores, 15 GB) shows no NVIDIA GPU, and Cohere's vLLM image is CUDA-only.

- **If the Windows host has an NVIDIA card:** enable GPU in WSL2 Docker, then run the model
  card's command with `MODEL=CohereLabs/cohere-transcribe-2.0-nano-vllm`; add a row
  `openai-compatible`, base URL `http://localhost:8000/v1`, model `cohere`.
- **Otherwise:** a CPU sidecar, kept out of the repo's runtime (`scripts/asr-sidecar/`, Python
  3.11+ via `uv`): `transformers` from git + a ~40-line FastAPI app serving
  `POST /v1/audio/transcriptions` → `{ text }` around `CohereLabs/cohere-transcribe-2.0-nano`.
  Same row shape, different port. Speed on this CPU is unmeasured; measure a 30 s clip before
  judging the feature by it.

Either way the harness side is identical, which is the point of decision 2.

## Phases

1. **Server core** — schema, `transcription.ts`, routes, feature flag. Test
   (`server/test/transcription.test.ts`, `test:transcription`): CRUD keeps keys out of views,
   default promotion, `transcribeAudio` against a local stub of `/v1/audio/transcriptions`
   (text, provider error passthrough, 413), ogg remux when ffmpeg exists.
2. **Client hook** — `use-dictation.ts`, call-site swap, busy state, failure toast. Web Speech
   behaviour unchanged with no rows (manual check in Chrome + Firefox).
3. **Settings** — Dictation group, Check button, default radio.
4. **Nano test** — sidecar or GPU route above; record WER-by-ear and latency for a 30 s note.
5. **Docs + CHANGELOG** — `docs/client.md` voice section, AGENT.md rule line (dictation is
   its own table; the browser recogniser is a provider), CHANGELOG bullet.

## Open questions

- **Verbatim vs clean over HTTP.** The model card documents the mode in `transformers`; the
  vLLM / hosted form field is not documented anywhere found. Until known, the row gets no mode
  field — add it as a kind-specific `providerOptions` passthrough once confirmed.
- **Word timestamps.** Not needed for dictation. Whether `@ai-sdk/openai` sends
  `response_format=verbose_json` for a non-OpenAI model id is unverified; irrelevant until a
  feature (captions for a recording attachment) wants it.
- **Does Cohere's hosted API serve `cohere-transcribe-2.0` yet?** The quickstart still shows
  older ids. Doesn't block: the row's model field is free text.
- **Streaming.** `experimental_streamTranscribe` exists in the SDK; no Cohere model streams.
  A live-preview mode for providers that do is a later kind capability, not this plan.
