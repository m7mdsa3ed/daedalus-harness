# Voice over LiveKit, self-hosted

_Status: designed (2026-12-28), nothing built or installed. Replaces "Live: speech to speech" in
`docs/plans/voice-assistant.md`. Voice notes (dictation) do not change._

## Goal

The assistant is spoken with over LiveKit. We run the media server and the pipeline ourselves, and
every model is picked from a profile.

## Decided

- **Languages: English and Arabic.**
- **Gemini Live and OpenAI realtime are dropped.** One pipeline: STT, chat model, TTS.
- **Models come from profiles**, through side lanes. STT and TTS may point at any endpoint; local
  is the intended default.
- **The chat model is the `assistant` lane's.**
- **The spike runs on this box.**
- **No LLM, STT or TTS model is installed for now.**

## Shape

```
client-rust --WebRTC--> livekit-server --audio--> voice worker (Node, @livekit/agents)
     |                                               |  VAD, end of turn, interruption
     |                                               |
     +------HTTP (token, turns, approvals)-----> harness server
                                                     STT lane, assistant lane, TTS lane,
                                                     tools, approval gate, history
```

- **The server keeps the models and the keys.** The worker's STT, LLM and TTS steps are calls into
  the harness, so it holds no provider config and a lane change needs no worker restart.
- **STT**: the `transcription` lane through `POST /api/transcribe`. It takes a whole clip, so the
  worker cuts speech by VAD and sends each piece. No partial words until a streaming wire exists.
- **LLM**: the `assistant` helper turn (`startHelperTurn`), its text spoken as it streams.
- **TTS**: a new `speech` lane (model kind `speech`, wire `openai-speech`) behind a new
  `POST /api/speak` that streams audio.
- **Local models** are ordinary profiles whose base URL is on this machine.
- The worker is Node because the agents framework has no Rust version that we know of. It
  authenticates to the server with a key minted per boot.

## Turns, tools and approvals

- Tools never move into the worker. A spoken yes approves nothing: approvals and page tools keep
  `/approve` and `/tool-result`.
- The app draws a spoken turn from the helper run's resumable stream, as it draws a typed one. The
  worker only says over a data message that a turn began.
- **No speculative replies** (preemptive generation off): a half sentence must not run a tool.
- **Speaking over an answer stops the voice, not an operation already started.** A running tool
  finishes, then the generation is cancelled.
- History records what was heard, not all that was generated. The helper store cannot do this yet.
- An idle room is closed after three minutes, as the live socket is today.

## What goes

`server/src/realtime.ts`, `server/src/helpers/assistant-live.ts`, the `/assistant-live` socket, the
`assistantLive` lane, the `realtime` model kind and its two wires, and the socket half of
`client-rust/src/assistant/call.rs`. It goes last, by expand, migrate, contract
(`server/src/compat.ts`): the new path ships under its own feature name first. Stored profile models
of kind `realtime` must still load.

## Clients

| Target | Audio | Note |
| --- | --- | --- |
| Web | `livekit-client` (JS) called from wasm | First |
| Windows | LiveKit Rust SDK, platform audio with echo cancellation | Ends the muted microphone while the voice speaks |
| Android | Rust SDK | Needs a spike of its own |
| Linux, macOS | Rust SDK | Comes with it if the build works |

## English and Arabic

Nothing here is measured. It decides what the lanes point at, not the design.

- **End of turn**: LiveKit's local `v1-mini` lists both. Its license allows use only with LiveKit
  Agents. LiveKit's adaptive interruption is a cloud service, so interruption is VAD based.
- **STT**: Whisper large-v3-turbo class is the local candidate. Speed on this CPU, dialects and
  mixed English and Arabic are unknown.
- **TTS**: Piper runs on CPU but its Arabic is formal and needs diacritics. XTTS v2 sounds better,
  wants a GPU and has a license to check. Kokoro has no Arabic.
- This box has no CUDA GPU. Local Arabic at conversation speed may not be reachable on it.

## Phases

1. **Transport spike.** `livekit-server` and a worker on this box, a browser test page, no model
   installed: STT and TTS are fakes or endpoints a profile already has. Passes when audio goes both
   ways and interruption works.
2. **Server side.** Token route, `speech` lane, `/api/speak`, worker to assistant turn, approvals,
   page tools, heard history. Tests with fake STT and TTS.
3. **Web client.**
4. **Windows, then Android.** Each build is asked for first.
5. **Remove the old live path.** Docs and changelog.
6. **Local STT and TTS.** On hold until asked. Measure end of speech to first sound, and Arabic
   quality.

## Risks

- **Disk**: `F:` had 826 MB free on 2026-12-28. Free and compact it before any install or build.
- **WSL2 NAT**: a phone cannot reach the media ports, and the https tunnel carries no UDP. Needs
  mirrored networking, TURN or another host.
- **Latency**: three HTTP steps and clip-based STT. Unmeasured.
- **server-rust (TASK-94)**: the worker needs Node, so voice is an optional service beside a server
  that runs inside an app.

## Open

- Which endpoints the STT and TTS lanes use until local models are installed.
