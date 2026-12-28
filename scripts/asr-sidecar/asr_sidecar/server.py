"""The API every engine is served through.

    POST /v1/audio/transcriptions   multipart: file, model, language?, response_format?
    GET  /v1/models
    GET  /health
"""

import asyncio
import ctypes
import hmac
import sys
import tempfile
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from starlette.applications import Starlette
from starlette.datastructures import UploadFile
from starlette.exceptions import HTTPException
from starlette.requests import Request
from starlette.responses import JSONResponse, PlainTextResponse, Response
from starlette.routing import Route

from .audio import BadAudio, TooLong, decode
from .catalog import Entry
from .engines.base import Engine, Transcript, UnsupportedLanguage

MAX_BYTES = 25 * 1024 * 1024
# Room for the form around the file.
MAX_BODY = MAX_BYTES + 64 * 1024
FORMATS = ("json", "text", "verbose_json")


def _refusal(status: int, message: str, headers: dict | None = None) -> HTTPException:
    return HTTPException(status, message, headers)


async def _error(_request: Request, exc: Exception) -> Response:
    if isinstance(exc, HTTPException):
        return JSONResponse({"error": {"message": exc.detail}}, exc.status_code, headers=exc.headers)
    return JSONResponse({"error": {"message": f"the model failed: {exc}"}}, 500)


def _trim() -> None:
    """Hand freed memory back to the system; glibc keeps it otherwise."""
    if sys.platform == "linux" and (trim := getattr(ctypes.CDLL(None), "malloc_trim", None)):
        trim(0)


def create_app(
    engine: Engine,
    entry: Entry,
    *,
    served_name: str,
    folder: Path,
    token: str = "",
    queue: int = 4,
    log: Callable[[str], None] = lambda _line: None,
    on_ready: Callable[[], None] = lambda: None,
) -> Starlette:
    """`folder` is where recordings are while they are read; each is gone when its answer is."""
    # One recording at a time: two at once would each take twice as long and twice the memory.
    worker = ThreadPoolExecutor(1, "asr")
    turn = asyncio.Lock()
    waiting = 0

    def authorize(request: Request) -> None:
        given = request.headers.get("authorization", "")
        if token and not hmac.compare_digest(given.encode(), f"Bearer {token}".encode()):
            raise _refusal(401, "unauthorized")

    def run(source: Path, language: str | None) -> tuple[Transcript, float]:
        started = time.monotonic()
        try:
            audio = decode(source, source.with_name("audio.wav"), entry.max_seconds)
            result = engine.transcribe(audio, language)
        except BadAudio as exc:
            raise _refusal(400, str(exc)) from exc
        except TooLong as exc:
            raise _refusal(413, str(exc)) from exc
        except UnsupportedLanguage as exc:
            raise _refusal(400, str(exc)) from exc
        finally:
            _trim()
        # Never the words: a log is not where somebody's dictation belongs.
        log(f"{audio.seconds:.1f}s of audio in {time.monotonic() - started:.2f}s, language {result.language or 'auto'}")
        return result, audio.seconds

    async def transcriptions(request: Request) -> Response:
        nonlocal waiting
        authorize(request)
        length = request.headers.get("content-length", "")
        if not length.isdigit():
            raise _refusal(411, "the request must say its length")
        if int(length) > MAX_BODY:
            raise _refusal(413, f"the recording is larger than {MAX_BYTES // 1024 // 1024}MB")
        if waiting > queue:
            raise _refusal(503, "too many recordings are waiting, try again in a moment", {"retry-after": "5"})
        waiting += 1
        try:
            async with request.form(max_files=1) as form:
                file, model = form.get("file"), form.get("model")
                language, wanted = form.get("language") or None, form.get("response_format") or "json"
                if not isinstance(file, UploadFile):
                    raise _refusal(400, "a file is required")
                if model != served_name:
                    raise _refusal(404, f"model '{model}' is not served here (try '{served_name}')")
                if wanted not in FORMATS:
                    raise _refusal(400, f"response_format must be one of {', '.join(FORMATS)}")
                with tempfile.TemporaryDirectory(dir=folder) as own:
                    source = Path(own) / "upload"
                    with source.open("wb") as out:
                        while chunk := await file.read(1 << 20):
                            out.write(chunk)
                    async with turn:
                        # Whoever gave up while waiting is not worth a turn.
                        if await request.is_disconnected():
                            return Response(status_code=499)
                        work = asyncio.get_running_loop().run_in_executor(worker, run, source, language)
                        # A cancelled request must still hold its turn, and its files, until the thread is done.
                        result, seconds = await _finish(work)
        finally:
            waiting -= 1
        if wanted == "text":
            return PlainTextResponse(result.text)
        body: dict = {"text": result.text}
        if wanted == "verbose_json":
            body |= {"language": result.language, "duration": seconds}
        return JSONResponse(body)

    async def models(request: Request) -> Response:
        authorize(request)
        return JSONResponse({"object": "list", "data": [{"id": served_name, "object": "model", "owned_by": "local"}]})

    async def health(_request: Request) -> Response:
        return JSONResponse({"ok": True})

    class Ready:
        async def __aenter__(self) -> None:
            on_ready()

        async def __aexit__(self, *_exc) -> None:
            worker.shutdown(wait=False, cancel_futures=True)

    return Starlette(
        routes=[
            Route("/v1/audio/transcriptions", transcriptions, methods=["POST"]),
            Route("/v1/models", models),
            Route("/health", health),
        ],
        exception_handlers={HTTPException: _error, Exception: _error},
        lifespan=lambda _app: Ready(),
    )


async def _finish(work: asyncio.Future):
    try:
        return await asyncio.shield(work)
    except asyncio.CancelledError:
        await asyncio.wait([work])
        raise
