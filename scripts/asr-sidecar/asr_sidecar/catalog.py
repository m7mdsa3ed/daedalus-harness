"""models.json: every model this sidecar can serve. The harness reads the same file."""

import json
from dataclasses import dataclass, field
from pathlib import Path

PATH = Path(__file__).resolve().parent.parent / "models.json"


@dataclass(frozen=True)
class Entry:
    id: str
    label: str
    engine: str
    """A module in `engines/`, and the extra in pyproject.toml it needs."""
    max_seconds: int
    options: dict = field(default_factory=dict)


def entries(path: Path = PATH) -> dict[str, Entry]:
    rows = json.loads(path.read_text(encoding="utf-8"))["models"]
    return {r["id"]: Entry(r["id"], r["label"], r["engine"], r["maxSeconds"], r.get("options", {})) for r in rows}
