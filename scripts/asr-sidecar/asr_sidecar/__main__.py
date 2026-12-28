"""Serve one model: python -m asr_sidecar --model tinyasr [--host 127.0.0.1] [--port 8008]

Environment: ASR_TOKEN (a bearer token to ask for), ASR_THREADS, ASR_CACHE (where model files are
kept), ASR_SERVED_NAME (answer to another model id), ASR_QUEUE (recordings that may wait).

`--supervised` is how the harness starts it: the port is any free one, what happens is said as JSON
lines on stdout, and the process ends when its stdin closes, so it cannot outlive a harness that died.
"""

import argparse
import json
import os
import shutil
import signal
import socket
import sys
import threading
import time
from collections.abc import Callable
from contextlib import nullcontext
from pathlib import Path

import uvicorn

from . import engines
from .catalog import entries
from .engines.base import Context
from .server import create_app


def main() -> None:
    catalog = entries()
    parser = argparse.ArgumentParser(prog="asr_sidecar", description="Serve one local speech-to-text model.")
    parser.add_argument("--model", required=True, choices=list(catalog))
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8008)
    parser.add_argument("--supervised", action="store_true")
    args = parser.parse_args()
    entry = catalog[args.model]

    # Stdout is the harness's channel, so what a library prints goes to stderr instead.
    channel = os.fdopen(os.dup(sys.stdout.fileno()), "w", encoding="utf-8")
    os.dup2(sys.stderr.fileno(), sys.stdout.fileno())

    def say(**event) -> None:
        if args.supervised:
            print(json.dumps(event), file=channel, flush=True)

    def log(line: str) -> None:
        print(f"[asr] {entry.id}: {line}", file=sys.stderr, flush=True)

    cache = Path(os.environ.get("ASR_CACHE") or Path.home() / ".cache" / "asr-sidecar")
    recordings = _recordings_folder(cache / "tmp")

    def leave() -> None:
        # Recordings do not outlive the process, and a thread busy with one does not hold it back.
        shutil.rmtree(recordings, ignore_errors=True)
        os._exit(0)

    for sign in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sign, lambda *_: leave())
    if args.supervised:
        threading.Thread(target=_when_stdin_closes, args=(leave,), daemon=True).start()

    said = 0.0

    def progress(name: str, done: int, total: int) -> None:
        nonlocal said
        if done >= total or time.monotonic() - said > 0.5:
            said = time.monotonic()
            say(event="download", file=name, done=done, total=total)

    # Bound first: a taken port is an error now, not after a minute of loading.
    listener = socket.create_server((args.host, 0 if args.supervised else args.port), backlog=64)
    port = listener.getsockname()[1]
    context = Context(
        cache=cache,
        threads=int(os.environ.get("ASR_THREADS") or max(1, min(4, (os.cpu_count() or 2) // 2))),
        progress=progress,
        log=log,
    )
    started = time.monotonic()
    engine = engines.create(entry, context)
    engine.load()

    def ready() -> None:
        log(f"ready in {time.monotonic() - started:.1f}s on {args.host}:{port}")
        say(event="ready", port=port)

    app = create_app(
        engine,
        entry,
        served_name=os.environ.get("ASR_SERVED_NAME") or entry.id,
        folder=recordings,
        token=os.environ.get("ASR_TOKEN", ""),
        queue=int(os.environ.get("ASR_QUEUE") or 4),
        log=log,
        on_ready=ready,
    )
    _Server(uvicorn.Config(app, log_level="warning", access_log=False)).run(sockets=[listener])
    leave()


class _Server(uvicorn.Server):
    def capture_signals(self):
        """Uvicorn's own handler ends the process before `leave` could run."""
        return nullcontext()


def _when_stdin_closes(then: Callable[[], None]) -> None:
    while os.read(sys.stdin.fileno(), 4096):
        pass
    then()


def _recordings_folder(parent: Path) -> Path:
    """One for this process, and an end to those of processes that were killed over one."""
    parent.mkdir(parents=True, exist_ok=True)
    for old in parent.iterdir():
        if not _alive(old.name):
            shutil.rmtree(old, ignore_errors=True)
    own = parent / str(os.getpid())
    shutil.rmtree(own, ignore_errors=True)
    own.mkdir(mode=0o700)
    return own


def _alive(pid: str) -> bool:
    if os.name == "nt":  # os.kill ends a process there, whatever the signal
        return False
    try:
        os.kill(int(pid), 0)
    except (ValueError, ProcessLookupError):
        return False
    except PermissionError:
        return True
    return True


if __name__ == "__main__":
    main()
