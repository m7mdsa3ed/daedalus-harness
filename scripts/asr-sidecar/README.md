# ASR sidecar

A local `POST /v1/audio/transcriptions` around Cohere Transcribe 2 Nano on CPU,
for trying the harness's transcription lane (`docs/plans/dictation-providers.md`)
on a machine without a GPU. A test fixture you start by hand — not part of the
harness's runtime, and nothing in the server depends on it.

## Run

Needs [uv](https://docs.astral.sh/uv/) and `ffmpeg` on PATH (it decodes the
browser's webm/ogg). The first run downloads ~0.9 GB of weights into
`~/.cache/huggingface`.

```bash
cd scripts/asr-sidecar
uv sync --python 3.12       # CPU torch + torchaudio, transformers pinned to a main commit
uv run server.py            # 127.0.0.1:8008, served model id "cohere"
```

Env: `ASR_MODEL` (default `CohereLabs/cohere-transcribe-2.0-nano`; the 2B
`CohereLabs/cohere-transcribe-2.0` also works, slower), `ASR_SERVED_NAME`
(`cohere`), `ASR_PORT` (`8008`), `ASR_THREADS` (all cores), `ASR_HOST`
(`127.0.0.1` — see "Through 9router" below when a container has to reach it).

## Point the harness at it

Settings > Profiles, a new profile:

- Base URL `http://127.0.0.1:8008/v1`, no API key
- One model: id `cohere`, kind `transcription`, wire `openai-transcriptions`

Then Settings > AI > Voice note: pick it, press **Check**.

## Through 9router (the self-hosted gateway on 20128)

9router already ships `POST /v1/audio/transcriptions` and a `selfhosted-stt`
provider row that POSTs OpenAI multipart to a `baseUrl` per connection, so the
sidecar can be one more STT backend behind the gateway instead of a harness
profile.

The gateway is in Docker and the sidecar defaults to `127.0.0.1`, which a
container cannot reach; bind it to the Docker bridge address the container
routes through and leave it off the LAN (`ASR_HOST` takes one address, so a host
profile pointing at `127.0.0.1:8008` has to move to the same bridge address —
the gateway's own base URL does not loop back to the host):

```bash
ASR_HOST=172.20.0.1 uv run server.py   # 172.20.0.1 = `docker network inspect <net>` gateway
```

Then a connection in the 9router dashboard (Providers > Add > Self-hosted STT):

- Key: any non-empty value (the sidecar ignores it)
- `providerSpecificData.baseUrl`: `http://172.20.0.1:8008/v1/audio/transcriptions`
- Default model: `cohere`

and call it as `model: "selfhosted-stt/cohere"` — the `provider/model` form every
9router route takes. Verified 2026-12-08: a 3.4 s WAV through
`POST http://127.0.0.1:20128/v1/audio/transcriptions` came back in 0.7-0.9 s with
the exact sentence.

The same connection can be used by the harness on its own: a profile with base
URL `http://127.0.0.1:20128/v1`, the gateway's `sk-` key, and one model of kind
`transcription`, wire `openai-transcriptions`, id `selfhosted-stt/cohere`. The
app's `/api/transcribe` posts `{base}/audio/transcriptions` — the same route.

## Measured here (2026-12-08)

WSL2, 12 cores, 15 GB, no GPU; torch 2.15.0+cpu, float32.

| What | Result |
| --- | --- |
| Model download + first load | 120 s |
| Check (1 s of silence, through the harness) | 2.5 s |
| 30 s English note, opus/webm 32 kbps (119 KB), through `/api/transcribe` | 9.0 / 9.7 / 11.1 s wall |
| Same, model time only | RTF 0.29 - 0.37 |

The transcript of the model card's FLEURS sample matched its published text
word for word. About 10 s of waiting after a 30 s note: usable for testing, slow
for daily dictation — the 2B model or a GPU host is what a real install wants.
