"""Cohere Transcribe 2 on CPU, through transformers.

Linear layers are kept as 8-bit integers, one scale per channel: about 1 GB instead of 2, and
2.5 times as fast. ASR_PRECISION=full keeps 32-bit floats. Numbers for both are in README.md.
"""

import ctypes
import gc
import os
import sys

import httpx2
import torch
from huggingface_hub import snapshot_download
from huggingface_hub.errors import LocalEntryNotFoundError
from torch import nn
from transformers import AutoModelForSpeechSeq2Seq, AutoProcessor

from ..audio import Audio
from .base import Context, Engine, Transcript, UnsupportedLanguage

LANGUAGES = {"ar", "de", "el", "en", "es", "fr", "it", "ja", "ko", "nl", "pl", "pt", "vi", "zh"}
FILES = ["*.json", "*.safetensors", "*.jinja"]
DOWNLOAD_ATTEMPTS = 4


class Cohere(Engine):
    def __init__(self, options: dict, context: Context) -> None:
        self._context = context
        self._repo: str = options["repo"]
        self._revision: str = options["revision"]

    def _snapshot(self) -> str:
        cache = self._context.cache / "huggingface"
        where = {"revision": self._revision, "allow_patterns": FILES, "cache_dir": cache / "hub"}
        # Asked offline, the hub answers a half-finished snapshot as if it were whole, so a whole one is marked.
        whole = cache / f"{self._repo.replace('/', '--')}-{self._revision}.complete"
        if whole.exists():
            try:
                return snapshot_download(self._repo, local_files_only=True, **where)
            except LocalEntryNotFoundError:
                whole.unlink()
        self._context.log(f"downloading {self._repo}")
        for attempt in range(1, DOWNLOAD_ATTEMPTS + 1):
            try:
                path = snapshot_download(self._repo, **where)
                break
            except (OSError, httpx2.HTTPError) as exc:  # what is already here is kept, so a retry continues
                if attempt == DOWNLOAD_ATTEMPTS:
                    raise
                self._context.log(f"download interrupted, trying again: {exc}")
        whole.touch()
        return path

    def load(self) -> None:
        torch.set_num_threads(self._context.threads)
        path = self._snapshot()
        self._processor = AutoProcessor.from_pretrained(path, local_files_only=True)
        # In the file's own 16-bit type, so the weights are never in memory twice.
        model = AutoModelForSpeechSeq2Seq.from_pretrained(path, local_files_only=True, dtype="auto").eval()
        # Word timestamps only, which nothing here asks for.
        model.alignment_head = None
        if os.environ.get("ASR_PRECISION") != "full" and "fbgemm" in torch.backends.quantized.supported_engines:
            torch.backends.quantized.engine = "fbgemm"
            _to_int8(model)
        self._model = model.float()
        gc.collect()
        _release_mapped_weights()

    def transcribe(self, audio: Audio, language: str | None) -> Transcript:
        code = language.lower().replace("_", "-").split("-")[0] if language else None
        if code and code not in LANGUAGES:
            raise UnsupportedLanguage(f"Cohere Transcribe has no language '{language}'")
        if audio.seconds == 0:
            return Transcript("")
        with torch.inference_mode():
            inputs = self._processor.apply_transcription_request(audio.samples(), language=code)
            outputs = self._model.generate(**inputs)
        text = self._processor.decode(outputs, skip_special_tokens=True, audio_chunk_index=inputs["audio_chunk_index"])[0]
        return Transcript(text.strip(), code)


def _to_int8(model: nn.Module) -> None:
    from torch.ao.nn.quantized.dynamic import Linear as Int8Linear
    from torch.ao.quantization import per_channel_dynamic_qconfig

    # By name, one at a time: holding the modules would keep every full-size weight alive until the end.
    for name in [n for n, m in model.named_modules() if type(m) is nn.Linear]:
        parent, _, child = name.rpartition(".")
        owner = model.get_submodule(parent)
        linear = getattr(owner, child).float()
        linear.qconfig = per_channel_dynamic_qconfig
        setattr(owner, child, Int8Linear.from_float(linear))


def _release_mapped_weights() -> None:
    """Give back the pages of the weights file: every tensor was converted, but it stays mapped."""
    if sys.platform != "linux":
        return
    libc = ctypes.CDLL(None, use_errno=True)
    with open("/proc/self/maps") as maps:
        for line in maps:
            fields = line.split()
            # Nothing writes to the weights, so dropping their pages loses nothing: a later read brings them back.
            if len(fields) > 5 and "/blobs/" in fields[5]:
                start, end = (int(x, 16) for x in fields[0].split("-"))
                libc.madvise(ctypes.c_void_p(start), ctypes.c_size_t(end - start), 4)  # MADV_DONTNEED


def create(options: dict, context: Context) -> Engine:
    return Cohere(options, context)
