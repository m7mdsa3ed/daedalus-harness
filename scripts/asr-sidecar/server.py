"""A local speech-to-text server for the harness's transcription lane.

Serves OpenAI's `POST /v1/audio/transcriptions` (multipart `file`, `model`,
`language`, `response_format`) around Cohere Transcribe 2 Nano on CPU, so the
lane can be tried on a machine without a GPU — the vLLM image Cohere ships is
CUDA-only. Not part of the harness's runtime: a test fixture you start by hand.

    cd scripts/asr-sidecar && uv run server.py            # port 8008
    ASR_MODEL=CohereLabs/cohere-transcribe-2.0 uv run server.py

Then a profile with base URL http://127.0.0.1:8008/v1, no key, and one model
`cohere` of kind `transcription`, wire `openai-transcriptions`.
"""

import io
import os
import subprocess
import threading
import time

import numpy as np
import torch
import uvicorn
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from transformers import AutoModelForSpeechSeq2Seq, AutoProcessor

MODEL_ID = os.environ.get("ASR_MODEL", "CohereLabs/cohere-transcribe-2.0-nano")
SERVED_NAME = os.environ.get("ASR_SERVED_NAME", "cohere")
PORT = int(os.environ.get("ASR_PORT", "8008"))
# 127.0.0.1 keeps it on this machine; a container that has to reach it (9router)
# wants 0.0.0.0, or the host's docker bridge address.
HOST = os.environ.get("ASR_HOST", "127.0.0.1")
LANGUAGES = {"ar", "de", "el", "en", "es", "fr", "it", "ja", "ko", "nl", "pl", "pt", "vi", "zh"}

torch.set_num_threads(int(os.environ.get("ASR_THREADS", str(os.cpu_count() or 4))))
started = time.time()
processor = AutoProcessor.from_pretrained(MODEL_ID)
model = AutoModelForSpeechSeq2Seq.from_pretrained(MODEL_ID, dtype=torch.float32).eval()
print(f"[asr] {MODEL_ID} loaded in {time.time() - started:.1f}s as '{SERVED_NAME}' on {HOST}:{PORT}", flush=True)

# One model, one CPU: requests take turns rather than thrash each other.
lock = threading.Lock()
app = FastAPI()


def decode(data: bytes) -> np.ndarray:
    """Any container ffmpeg reads (webm, ogg, wav, mp3, m4a) as 16 kHz mono f32."""
    proc = subprocess.run(
        ["ffmpeg", "-hide_banner", "-loglevel", "error", "-i", "pipe:0", "-ac", "1", "-ar", "16000", "-f", "f32le", "pipe:1"],
        input=data,
        capture_output=True,
    )
    if proc.returncode != 0:
        raise HTTPException(400, {"error": {"message": f"could not decode the audio: {proc.stderr.decode().strip()}"}})
    return np.frombuffer(proc.stdout, dtype=np.float32)


@app.get("/v1/models")
def models():
    return {"object": "list", "data": [{"id": SERVED_NAME, "object": "model", "owned_by": "local"}]}


@app.post("/v1/audio/transcriptions")
async def transcriptions(
    file: UploadFile = File(...),
    model_name: str = Form(..., alias="model"),
    language: str | None = Form(None),
    response_format: str = Form("json"),
):
    if model_name != SERVED_NAME:
        raise HTTPException(404, {"error": {"message": f"model '{model_name}' is not served here (try '{SERVED_NAME}')"}})
    if language and language not in LANGUAGES:
        raise HTTPException(400, {"error": {"message": f"unsupported language '{language}'"}})
    audio = decode(await file.read())
    seconds = len(audio) / 16000
    t0 = time.time()
    with lock, torch.inference_mode():
        inputs = processor.apply_transcription_request(audio, language=language or None)
        outputs = model.generate(**inputs)
        text = processor.decode(outputs, skip_special_tokens=True, audio_chunk_index=inputs["audio_chunk_index"])[0]
    took = time.time() - t0
    print(f"[asr] {seconds:.1f}s of audio in {took:.2f}s (RTF {took / max(seconds, 1e-6):.3f})", flush=True)
    body = {"text": text.strip()}
    if response_format == "verbose_json":
        body.update({"language": language, "duration": seconds})
    return body


if __name__ == "__main__":
    uvicorn.run(app, host=HOST, port=PORT, log_level="warning")
