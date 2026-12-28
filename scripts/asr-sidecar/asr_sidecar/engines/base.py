"""What an engine is: how it loads and how it turns one recording into text."""

from abc import ABC, abstractmethod
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

from ..assets import Progress
from ..audio import Audio


class UnsupportedLanguage(ValueError):
    pass


@dataclass(frozen=True)
class Context:
    """What the sidecar gives every engine."""

    cache: Path
    """Where model files are kept between runs."""
    threads: int
    progress: Progress
    log: Callable[[str], None]


@dataclass(frozen=True)
class Transcript:
    text: str
    language: str | None = None
    """The language it was read in, where the engine knows."""


class Engine(ABC):
    @abstractmethod
    def load(self) -> None:
        """Fetch what is missing and get ready. Called once, before any `transcribe`."""

    @abstractmethod
    def transcribe(self, audio: Audio, language: str | None) -> Transcript:
        """One recording. `language` is an ISO code, or None to find out. Silence is an empty text.
        Never called twice at once. Raise `UnsupportedLanguage` for a code it cannot read."""
