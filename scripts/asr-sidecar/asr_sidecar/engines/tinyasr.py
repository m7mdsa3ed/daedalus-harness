"""TinyASR (github.com/dkaraush/tinyasr, GPL-3.0-or-later): a ~30 MB pack per language group.

A pack reads one language at a time, so with none named `tinylid` listens first. Packs
load when they are first needed and the two used last stay in memory (~45 MB each).
"""

import json
from collections import OrderedDict
from importlib.resources import files

from tinyasr import Model

from ..assets import fetch
from ..audio import RATE, Audio
from .base import Context, Engine, Transcript, UnsupportedLanguage
from .tinylid import Tinylid

VAD = "silero_vad"
# English is in several packs; this is the one upstream publishes its English numbers for.
HOME = {"en": "en-ru-uk"}
LOADED_PACKS = 2
# How sure tinylid must be of a language outside `prefer`. On 123 Arabic, Egyptian and English
# clips every wrong guess was under 0.6, and choosing between the preferred ones was right for 122.
SURE = 0.6
LISTEN_SECONDS = 60


class TinyAsr(Engine):
    def __init__(self, options: dict, context: Context) -> None:
        self._context = context
        self._prefer: list[str] = options["prefer"]
        self._assets: dict[str, dict] = json.loads((files("tinyasr") / "models.json").read_text(encoding="utf-8"))
        self._packs: dict[str, str] = {}
        # The smallest pack that has a language is the one made for it.
        for pack in sorted((k for k in self._assets if k != VAD), key=lambda k: k.count("-")):
            for code in pack.split("-"):
                self._packs.setdefault(code, pack)
        self._packs |= HOME
        self._loaded: OrderedDict[str, Model] = OrderedDict()
        self._lid: Tinylid | None = None

    def load(self) -> None:
        for code in self._prefer:
            self._fetch(self._packs[code])
        self._model(self._prefer[0])
        self._lid = Tinylid(self._context, self._fetch(VAD))

    def _fetch(self, name: str):
        asset = self._assets[name]
        return fetch(asset["url"], asset["size"], asset["sha256"], self._context.cache / "tinyasr", self._context.progress)

    def _model(self, code: str) -> Model:
        pack = self._packs[code]
        model = self._loaded.pop(pack, None)
        if model is None:
            while len(self._loaded) >= LOADED_PACKS:
                self._loaded.popitem(last=False)
            model = Model(self._fetch(pack), vad=self._fetch(VAD), threads=self._context.threads)
        self._loaded[pack] = model
        return model

    def _candidates(self, audio: Audio) -> list[str]:
        """The languages to try, likeliest first."""
        samples = audio.samples(LISTEN_SECONDS)
        heard = self._lid.detect(samples, list(self._packs))
        if heard and heard[0] not in self._prefer and heard[1] >= SURE:
            return [heard[0]]
        if heard and heard[0] not in self._prefer:
            heard = self._lid.detect(samples, self._prefer)
        if not heard:
            # Nothing it takes for speech. A pack has a finer ear, and answers silence with no words.
            return self._prefer[:1]
        return [heard[0], *(c for c in self._prefer if c != heard[0])]

    def _read(self, audio: Audio, code: str) -> str:
        model = self._model(code)
        # A pack may name only variants of a language ("no-Bokmal"): its first is the plain one.
        exact = next((c for c in model.languages if c.lower() == code), None)
        named = exact or next(c for c in model.languages if c.lower().split("-")[0] == code)
        return model.transcribe(audio.path, language=named).text.strip()

    def transcribe(self, audio: Audio, language: str | None) -> Transcript:
        if language:
            code = language.lower().replace("_", "-").split("-")[0]
            if code not in self._packs:
                raise UnsupportedLanguage(f"TinyASR has no language '{language}'")
            return Transcript(self._read(audio, code), code)
        if audio.seconds < 1 / RATE:
            return Transcript("")
        # Speech read with the wrong pack comes out empty, so an empty answer is worth one more try.
        for code in self._candidates(audio):
            if text := self._read(audio, code):
                return Transcript(text, code)
        return Transcript("")


def create(options: dict, context: Context) -> Engine:
    return TinyAsr(options, context)
