# Local speech models

Speech-to-text models that run on this machine, on CPU, each behind the same
OpenAI-shaped `POST /v1/audio/transcriptions`.

| Model | Good for | Memory | Download |
| --- | --- | --- | --- |
| `tinyasr` | Arabic (with 11 dialects) and English, fast; 70 more languages | ~230-330 MB | ~70 MB, then ~30 MB per further language group |
| `cohere-nano` | Two languages in one recording; 14 languages | ~1.1-1.4 GB | ~870 MB, and ~1.2 GB of packages |

**You do not start anything.** The harness offers them as the built-in profile
"Local speech" (Settings > AI > Voice notes). The first recording sent to one
installs it if needed, starts it and waits for it; five idle minutes later it is
stopped. Only one is kept up when nothing is being read. The server needs
[uv](https://docs.astral.sh/uv/) and nothing else: no ffmpeg, no Python of your own.

The harness's side is `server/src/local-speech.ts`; why it is built this way is in
`docs/plans/dictation-providers.md`, "Local speech".

## Settings

Environment of the harness server (`server/.env`):

- `DAEDALUS_SPEECH_IDLE_MINUTES` (5): how long a model stays up with nothing to do.
- `DAEDALUS_UV`: where `uv` is, when it is neither on the PATH nor in `~/.local/bin`.
- `ASR_THREADS`: CPU threads (half the cores, at most 4).
- `ASR_PRECISION=full`: 32-bit floats for `cohere-nano`: about 2 GB and less than half the speed.

Environments and model files are in `server/data/speech`. Deleting that folder is safe.

## Add a model

1. A row in `models.json`: `id`, `label`, `description`, `engine`, `maxSeconds`, and the
   `options` its engine takes. Another size of a model an engine already reads is only this.
2. For a new kind of model, `asr_sidecar/engines/<engine>.py` with a `create(options, context)`
   that answers an `Engine` (`engines/base.py`): `load()` fetches and loads, `transcribe(audio,
   language)` answers the text. `Audio` is already decoded to 16 kHz mono. Use `assets.fetch`
   for files: it resumes and checks them.
3. An extra in `pyproject.toml` named after the engine, then `uv lock`. Every engine is
   installed into an environment of its own, so its packages cannot disturb another's.

Uploads, limits, the queue, the token, errors and memory cleanup are `server.py`'s, once for all.

## By hand

```bash
cd scripts/asr-sidecar
export UV_PROJECT_ENVIRONMENT=.venvs/tinyasr
uv sync --frozen --extra tinyasr --python 3.12
uv run --no-sync python -m asr_sidecar --model tinyasr      # 127.0.0.1:8008
curl -F model=tinyasr -F file=@note.wav http://127.0.0.1:8008/v1/audio/transcriptions
```

`ASR_TOKEN` asks for a bearer token, `ASR_SERVED_NAME` answers to another model id. A
container reaches it with `--host <docker bridge address>`; for 9router that is a
Self-hosted STT connection whose `baseUrl` is
`http://<bridge>:8008/v1/audio/transcriptions` and whose model is the id above.

Tests, with no model and no download:

```bash
uv run --no-project --python 3.12 --with av --with numpy --with starlette --with uvicorn \
  --with python-multipart python -m unittest discover -s tests
```

## Measured (2026-12-28)

WSL2, Ryzen 5 5600G (AVX2, no GPU), 4 threads. WER in percent, no language given.
Small samples: 19 FLEURS Arabic, 44 Egyptian, 45 Arabic-English and 60 FLEURS English clips.

| | Arabic | Egyptian | Arabic + English | English | English words kept in the mix |
| --- | --- | --- | --- | --- | --- |
| `tinyasr` | 3.2 | 32.7 | 33.0 | 7.9 | 23 of 97 |
| `cohere-nano`, 8-bit | 3.8 | 31.1 | 37.0 | 5.0 | 46 of 97 |
| `cohere-nano`, full | 3.0 | 29.6 | 30.0 | 5.5 (20 clips) | 46 of 97 |

Through the harness, a 39 s Arabic note in webm:

| | Starting it | Running | Language given |
| --- | --- | --- | --- |
| `tinyasr` | 3.9 s | 2.5 s | 1.1 s |
| `cohere-nano` | about 13 s | 5.1 s | |

`tinylid` (which language it is) was right for 122 of 123 Arabic, Egyptian and English clips.
It is weaker on Urdu, Hebrew and short Russian clips: name the language for those.

## Licenses

TinyASR, its models and its Python package are GPL-3.0-or-later. They are downloaded to
the machine that runs them and are a separate process that is spoken to over HTTP; nothing
of them is in this repository. Putting them inside something you hand out is another
matter. Cohere Transcribe 2 Nano is Apache-2.0.
