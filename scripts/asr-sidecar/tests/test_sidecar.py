"""The API every engine is served through, with an engine that needs no model.

    uv run --no-project --with starlette --with uvicorn --with python-multipart --with av --with numpy \\
        python -m unittest discover -s tests
"""

import http.client
import json
import sys
import tempfile
import threading
import time
import tomllib
import unittest
import uuid
import wave
from io import BytesIO
from pathlib import Path

import uvicorn

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from asr_sidecar import assets, catalog  # noqa: E402
from asr_sidecar.engines.base import Engine, Transcript, UnsupportedLanguage  # noqa: E402
from asr_sidecar.server import create_app  # noqa: E402


class Fake(Engine):
    def __init__(self) -> None:
        self.calls = 0
        self.active = 0
        self.most = 0
        self.hold = threading.Event()
        self.hold.set()

    def load(self) -> None:
        pass

    def transcribe(self, audio, language):
        self.calls += 1
        self.active += 1
        self.most = max(self.most, self.active)
        try:
            self.hold.wait(10)
            if language == "xx":
                raise UnsupportedLanguage("no language 'xx'")
            if language == "boom":
                raise RuntimeError("out of memory")
            return Transcript(f"{audio.seconds:.1f}", language or "ar")
        finally:
            self.active -= 1


def wav(seconds: float, rate: int = 48_000) -> bytes:
    out = BytesIO()
    with wave.open(out, "wb") as f:
        f.setnchannels(2)
        f.setsampwidth(2)
        f.setframerate(rate)
        f.writeframes(bytes(int(seconds * rate) * 4))
    return out.getvalue()


class Api(unittest.TestCase):
    def setUp(self) -> None:
        self.engine = Fake()
        self.lines: list[str] = []
        self.tmp = tempfile.TemporaryDirectory()
        up = threading.Event()
        entry = catalog.Entry("fake", "Fake", "fake", max_seconds=5)
        app = create_app(self.engine, entry, served_name="fake", folder=Path(self.tmp.name), token="secret", queue=1, log=self.lines.append, on_ready=up.set)
        self.server = uvicorn.Server(uvicorn.Config(app, port=0, log_level="critical"))
        self.thread = threading.Thread(target=self.server.run)
        self.thread.start()
        up.wait(5)
        while not self.server.started:
            time.sleep(0.01)
        self.port = self.server.servers[0].sockets[0].getsockname()[1]

    def tearDown(self) -> None:
        self.engine.hold.set()
        self.server.should_exit = True
        self.thread.join(10)
        self.tmp.cleanup()

    def connection(self) -> http.client.HTTPConnection:
        return http.client.HTTPConnection("127.0.0.1", self.port, timeout=15)

    def form(self, file: bytes | None, fields: dict) -> tuple[bytes, dict]:
        edge = uuid.uuid4().hex
        parts = [f'--{edge}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode() for k, v in fields.items()]
        if file is not None:
            parts.append(f'--{edge}\r\nContent-Disposition: form-data; name="file"; filename="a"\r\n\r\n'.encode() + file + b"\r\n")
        return b"".join(parts) + f"--{edge}--\r\n".encode(), {"content-type": f"multipart/form-data; boundary={edge}", "authorization": "Bearer secret"}

    def post(self, file: bytes | None, headers: dict | None = None, **fields) -> tuple[int, str]:
        body, own = self.form(file, {"model": "fake", **fields})
        c = self.connection()
        c.request("POST", "/v1/audio/transcriptions", body, own | (headers or {}))
        r = c.getresponse()
        answer = r.status, r.read().decode()
        c.close()
        return answer

    def test_answers_in_each_format(self) -> None:
        self.assertEqual(self.post(wav(1)), (200, '{"text":"1.0"}'))
        self.assertEqual(self.post(wav(1), response_format="text"), (200, "1.0"))
        status, body = self.post(wav(1), response_format="verbose_json", language="en")
        self.assertEqual((status, json.loads(body)), (200, {"text": "1.0", "language": "en", "duration": 1.0}))

    def test_refusals_say_why(self) -> None:
        for expected, words, answer in (
            (401, "unauthorized", self.post(wav(1), {"authorization": "Bearer wrong"})),
            (404, "not served here", self.post(wav(1), model="other")),
            (400, "file is required", self.post(None)),
            (400, "could not read the audio", self.post(b"not a recording")),
            (400, "no language", self.post(wav(1), language="xx")),
            (400, "response_format", self.post(wav(1), response_format="srt")),
            (413, "longer than", self.post(wav(6))),
            (500, "out of memory", self.post(wav(1), language="boom")),
        ):
            self.assertEqual(answer[0], expected, answer)
            self.assertIn(words, json.loads(answer[1])["error"]["message"])
        self.assertEqual(self.post(wav(1))[0], 200, "and it still works")

    def test_a_body_too_large_is_refused_unread(self) -> None:
        c = self.connection()
        c.putrequest("POST", "/v1/audio/transcriptions")
        c.putheader("authorization", "Bearer secret")
        c.putheader("content-length", str(1 << 30))
        c.endheaders()
        self.assertEqual(c.getresponse().status, 413)

    def test_one_at_a_time_and_a_short_queue(self) -> None:
        self.engine.hold.clear()
        answers: list[int] = []
        threads = [threading.Thread(target=lambda: answers.append(self.post(wav(1))[0])) for _ in range(4)]
        for t in threads:
            t.start()
            time.sleep(0.15)
        self.engine.hold.set()
        for t in threads:
            t.join()
        self.assertEqual(sorted(answers), [200, 200, 503, 503])
        self.assertEqual(self.engine.most, 1)

    def test_who_hung_up_while_waiting_is_skipped(self) -> None:
        self.engine.hold.clear()
        first = threading.Thread(target=self.post, args=(wav(1),))
        first.start()
        time.sleep(0.3)
        body, headers = self.form(wav(1), {"model": "fake"})
        c = self.connection()
        c.request("POST", "/v1/audio/transcriptions", body, headers)
        time.sleep(0.3)
        c.close()
        time.sleep(0.2)
        self.engine.hold.set()
        first.join()
        self.assertEqual(self.post(wav(1))[0], 200)
        self.assertEqual(self.engine.calls, 2, "the one that left was never read")

    def test_nothing_is_kept_and_no_words_are_logged(self) -> None:
        self.post(wav(1))
        self.post(b"junk")
        self.assertEqual(list(Path(self.tmp.name).iterdir()), [])
        self.assertEqual(len(self.lines), 1)
        self.assertRegex(self.lines[0], r"^1\.0s of audio in [\d.]+s, language ar$")


class Catalog(unittest.TestCase):
    def test_every_model_has_its_engine_and_its_extra(self) -> None:
        extras = tomllib.loads((ROOT / "pyproject.toml").read_text())["project"]["optional-dependencies"]
        for entry in catalog.entries().values():
            self.assertTrue((ROOT / "asr_sidecar" / "engines" / f"{entry.engine}.py").is_file(), entry.id)
            self.assertIn(entry.engine, extras)


class Download(unittest.TestCase):
    """A server that drops the line half way, once, and honours a range."""

    def serve(self, data: bytes, cut: int):
        import http.server

        asked: list[str | None] = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                asked.append(self.headers.get("range"))
                start = int(asked[-1][6:-1]) if asked[-1] else 0
                self.send_response(206 if start else 200)
                self.send_header("content-length", str(len(data) - start))
                self.end_headers()
                self.wfile.write(data[start : cut if not start else None])

            def log_message(self, *_args) -> None:
                pass

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return f"http://127.0.0.1:{server.server_port}/model.bin", asked

    def test_continues_after_a_drop_and_checks_the_whole(self) -> None:
        import hashlib

        data = bytes(range(256)) * 8192
        url, asked = self.serve(data, len(data) // 2)
        with tempfile.TemporaryDirectory() as folder:
            path = assets.fetch(url, len(data), hashlib.sha256(data).hexdigest(), Path(folder))
            self.assertEqual(path.read_bytes(), data)
            self.assertEqual(asked[0], None)
            self.assertRegex(asked[1], r"^bytes=\d+-$")
            self.assertEqual([p.name for p in Path(folder).iterdir()], [path.name], "no part is left")
            assets.fetch(url, len(data), hashlib.sha256(data).hexdigest(), Path(folder))
            self.assertEqual(len(asked), 2, "a file that is here is not asked for again")

    def test_a_wrong_file_is_never_used(self) -> None:
        url, _ = self.serve(b"x" * 100, 100)
        attempts, assets.ATTEMPTS = assets.ATTEMPTS, 1
        self.addCleanup(setattr, assets, "ATTEMPTS", attempts)
        with tempfile.TemporaryDirectory() as folder:
            with self.assertRaisesRegex(OSError, "checksum"):
                assets.fetch(url, 100, "0" * 64, Path(folder))
            self.assertEqual(list(Path(folder).iterdir()), [])


if __name__ == "__main__":
    unittest.main()
