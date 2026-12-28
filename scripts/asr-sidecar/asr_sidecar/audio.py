"""Any recording as 16 kHz mono, on disk rather than in memory: an hour is 115 MB."""

import wave
from dataclasses import dataclass
from pathlib import Path

import av
import numpy as np

RATE = 16_000


class BadAudio(ValueError):
    """The upload is not a recording this can read."""


class TooLong(ValueError):
    """The recording is longer than the model takes."""


@dataclass(frozen=True)
class Audio:
    path: Path
    """A 16 kHz mono 16-bit WAV."""
    seconds: float

    def samples(self, limit: float | None = None) -> np.ndarray:
        """Mono float32 in [-1, 1], the first `limit` seconds of it."""
        with wave.open(str(self.path)) as f:
            frames = f.readframes(f.getnframes() if limit is None else int(limit * RATE))
        return np.frombuffer(frames, dtype="<i2").astype(np.float32) / 32768


def decode(source: Path, target: Path, max_seconds: float) -> Audio:
    """Read `source` (webm, ogg, wav, mp3, m4a, flac...) into the WAV `target`, frame by frame."""
    written = 0
    try:
        with av.open(str(source)) as container, wave.open(str(target), "wb") as out:
            if not container.streams.audio:
                raise BadAudio("the file has no audio in it")
            out.setnchannels(1)
            out.setsampwidth(2)
            out.setframerate(RATE)
            resampler = av.AudioResampler(format="s16", layout="mono", rate=RATE)

            def write(frame) -> None:
                nonlocal written
                for piece in resampler.resample(frame):
                    out.writeframes(piece.to_ndarray().astype("<i2").tobytes())
                    written += piece.samples
                if written > max_seconds * RATE:
                    raise TooLong(f"the recording is longer than {max_seconds / 60:g} minutes, the most this model takes")

            for frame in container.decode(audio=0):
                write(frame)
            write(None)
    except av.error.FFmpegError as exc:
        raise BadAudio(f"could not read the audio: {exc.strerror or exc}") from exc
    return Audio(target, written / RATE)
