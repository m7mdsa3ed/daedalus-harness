#!/usr/bin/env bash
# Tests Freefall's brain (github.com/walidboulanouar/freefall, MIT) behind a relay like the one our
# server would have, for docs/plans/live-desktop.md. The model, the app and the screen are all scripted,
# it runs with no network, and it spends no model quota. Downloads go to $WORK, which is RAM on this machine.
#
#   docs/plans/spikes/live-desktop/brain.sh         set up once, then run brain.mjs (about 7 minutes)
#   COMMIT=v0.3.2 .../brain.sh                      the same with another version of Freefall
#
# Needs: git, uv, node, bwrap, and server/node_modules (for the ws package).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
commit="${COMMIT:-1a30925}"
export WORK="${WORK:-/tmp/freefall-probe-$commit}" WS_FROM="$here/../../../../server/package.json"
mkdir -p "$WORK/home"

if [[ ! -e "$WORK/ready" ]]; then
  # Never "pip install freefall": that name on PyPI is an unrelated physics package.
  git clone -q --filter=blob:none https://github.com/walidboulanouar/freefall.git "$WORK/freefall"
  git -C "$WORK/freefall" checkout -q "$commit"
  export UV_CACHE_DIR="$WORK/uv"
  uv venv -q --python 3.12 "$WORK/venv"
  uv pip install -q --python "$WORK/venv/bin/python" "$WORK/freefall"
  touch "$WORK/ready"
fi

# Three pictures: a page, the same page scrolled by 120 pixels, and what a click opens.
"$WORK/venv/bin/python" - "$WORK" <<'PY'
import sys
from PIL import Image, ImageDraw

for name, scroll in (("page", 0), ("scrolled", 120), ("opened", None)):
    im = Image.new("RGB", (1280, 800), "#eef2ff" if scroll is None else "white")
    draw = ImageDraw.Draw(im)
    for row in range(0 if scroll is None else 12):
        top = 70 + row * 90 - scroll
        draw.rectangle((340, top, 484, top + 36), fill=("#2563eb", "#dc2626", "#16a34a")[row % 3])
        draw.text((390, top + 12), ("Open", "Delete", "Share")[row % 3], fill="white")
        draw.text((520, top + 12), f"Item {row + 1}", fill="black")
    im.save(f"{sys.argv[1]}/{name}.jpg", quality=70)
PY

exec bwrap --unshare-net --unshare-pid --die-with-parent --ro-bind / / --bind "$WORK" "$WORK" \
  --dev /dev --proc /proc -- node "$here/brain.mjs"
