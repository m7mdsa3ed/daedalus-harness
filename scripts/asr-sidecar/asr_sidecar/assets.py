"""Model files from the web: resumed when the network drops, checked before they are used."""

import hashlib
import time
import urllib.error
import urllib.request
from collections.abc import Callable
from pathlib import Path

ATTEMPTS = 6
TIMEOUT = 30
CHUNK = 1 << 20

Progress = Callable[[str, int, int], None]
"""(name, bytes so far, bytes in all)"""


def _digest(path: Path) -> str:
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def fetch(url: str, size: int, sha256: str, cache: Path, progress: Progress | None = None) -> Path:
    """The file at `url`, from `cache` when it is there and whole. A partial download is kept and continued."""
    name = url.rsplit("/", 1)[-1]
    path = cache / f"{sha256[:16]}-{name}"
    if path.is_file() and path.stat().st_size == size:
        return path
    cache.mkdir(parents=True, exist_ok=True)
    part = path.with_name(path.name + ".part")
    failure: Exception | None = None
    for attempt in range(ATTEMPTS):
        if attempt:
            time.sleep(min(2**attempt, 15))
        have = part.stat().st_size if part.exists() else 0
        try:
            if have < size:
                request = urllib.request.Request(url, headers={"Range": f"bytes={have}-"} if have else {})
                with urllib.request.urlopen(request, timeout=TIMEOUT) as response:
                    # A server that ignores the range sends the whole file again.
                    resumed = have > 0 and response.status == 206
                    have = have if resumed else 0
                    with part.open("ab" if resumed else "wb") as out:
                        while have <= size and (chunk := response.read(CHUNK)):
                            out.write(chunk)
                            have += len(chunk)
                            if progress:
                                progress(name, have, size)
            if have < size:
                raise OSError(f"the connection ended at {have} of {size} bytes")
            if have != size or _digest(part) != sha256:
                part.unlink()
                raise OSError("the file does not match its checksum")
            part.replace(path)
            return path
        except (OSError, urllib.error.URLError) as exc:
            failure = exc
    raise OSError(f"could not download {name}: {failure}") from failure
