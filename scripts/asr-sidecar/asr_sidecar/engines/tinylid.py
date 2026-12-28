"""tinylid, TinyASR's spoken language identification.

The Python package does not have it, but upstream's own WebAssembly build exports its C API
(include/tinylid.h), so that build runs here under wasmtime. The file is pinned and checked.
"""

import gzip
import struct
import time
from pathlib import Path

import numpy as np
import wasmtime

from ..assets import fetch
from .base import Context

WASM = {
    "url": "https://raw.githubusercontent.com/dkaraush/tinyasr/39021c5372df3d311c9968583c60331e03ab097b/web/tinyasr.wasm",
    "size": 885977,
    "sha256": "feaf674f85b66ff80243397f3c10f103d5eef92ffae277490601ea45af2eb0e7",
}
MODEL = {
    "url": "https://huggingface.co/TelegramMessenger/TinyASR/resolve/7a22af6ecb5b28aab96afb92be6b528b079a4d7d/models/tinylid.bin.gz",
    "size": 3877996,
    "sha256": "40237963d6012b31ac8a62a3efe887f0a1a1a07ed6dd99bf0b3e48b739029876",
}
CODE_BYTES = 32


class Tinylid:
    def __init__(self, context: Context, vad: Path) -> None:
        wasm, model = (fetch(a["url"], a["size"], a["sha256"], context.cache / "tinyasr", context.progress) for a in (WASM, MODEL))
        engine = wasmtime.Engine()
        self._store = wasmtime.Store(engine)
        linker = wasmtime.Linker(engine)
        linker.define_func("env", "now", wasmtime.FuncType([], [wasmtime.ValType.f64()]), time.monotonic)
        self._exports = linker.instantiate(self._store, wasmtime.Module(engine, wasm.read_bytes())).exports(self._store)
        with self._placed(gzip.decompress(model.read_bytes())) as (at, size):
            self._model = self._call("tinylid_load", at, size)
        if not self._model:
            raise RuntimeError("tinylid could not read its model file")
        with self._placed(gzip.decompress(vad.read_bytes())) as (at, size):
            if self._call("tinylid_set_vad", self._model, at, size) != 0:
                raise RuntimeError("tinylid could not read the voice activity model")

    def _call(self, name: str, *args):
        return self._exports[name](self._store, *args)

    def _placed(self, data: bytes) -> "_Placed":
        return _Placed(self, data)

    def detect(self, samples: np.ndarray, languages: list[str]) -> tuple[str, float] | None:
        """Which of `languages` is spoken in 16 kHz mono audio, and how sure that is (0..1). None: no speech."""
        with (
            self._placed(samples.astype("<f4").tobytes()) as (audio, _),
            self._placed(",".join(languages).encode() + b"\0") as (codes, _),
            self._placed(bytes(CODE_BYTES + 4)) as (out, size),
        ):
            answer = self._call("tinylid_detect", self._model, audio, len(samples), codes, out, CODE_BYTES, out + CODE_BYTES)
            if answer < 0:
                raise RuntimeError("tinylid refused the audio")
            if answer == 0:
                return None
            raw = bytes(self._exports["memory"].read(self._store, out, out + size))
        return raw[:CODE_BYTES].split(b"\0")[0].decode(), struct.unpack("<f", raw[CODE_BYTES:])[0]


class _Placed:
    """Bytes copied into the module's memory for as long as the block runs."""

    def __init__(self, lid: Tinylid, data: bytes) -> None:
        self._lid, self._data = lid, data

    def __enter__(self) -> tuple[int, int]:
        self._at = self._lid._call("tinyasr_alloc", len(self._data))
        self._lid._exports["memory"].write(self._lid._store, self._data, self._at)
        return self._at, len(self._data)

    def __exit__(self, *_exc) -> None:
        self._lid._call("tinyasr_dealloc", self._at, len(self._data))
