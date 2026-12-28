#!/usr/bin/env bash
# Times the first click of a real model and counts how often it is the right one, for docs/plans/live-desktop.md.
# The pictures are real websites in a Chrome window on a virtual screen. The model is asked through Freefall's own
# brain (github.com/walidboulanouar/freefall, MIT), so the prompt and the reading of the answer are the real ones.
# Downloads go to $WORK, which is RAM on this machine.
#
#   .../clicks.sh shots                          take the screenshots (no model)
#   KEY=... .../clicks.sh trial                  2 calls, to see that it works
#   KEY=... .../clicks.sh                        36 calls: 18 requests, each with a small and a large picture
#   KEY=... .../clicks.sh github vscode          only the requests on these pages
#
# The pictures and answers of the Haiku 5.5 test of 2026-12-27 are in ~/.cache/live-desktop-clicks. To give another
# model the same ones, copy its shots and shots.json into $WORK instead of taking new ones.
#
# **It spends model quota.** MODEL, BASE_URL, CALLS (the most calls over all runs) and EFFORT (thinking, "none" by
# default, "" for the model's own choice) can be set. KEY is read by clicks.mjs only: Chrome and the brain run in a
# box without it, without your home folder and without this repo.
# Needs: git, uv, node, Xvfb, google-chrome, bwrap, and server/node_modules.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
server="$(cd "$here/../../../../server" && pwd)"
node="$(dirname "$(dirname "$(readlink -f "$(command -v node)")")")"
export WORK="${WORK:-/tmp/clicks}" MODULES_FROM="$server/package.json"
export BOX="$WORK/box"
export MODEL="${MODEL:-cc/claude-haiku-5-5}" BASE_URL="${BASE_URL:-http://localhost:20128/v1}" CALLS="${CALLS:-40}" EFFORT="${EFFORT-none}"
mkdir -p "$WORK/home"

if [[ ! -e "$WORK/ready" ]]; then
  # Never "pip install freefall": that name on PyPI is an unrelated physics package.
  git -c advice.detachedHead=false clone -q --depth 1 --branch v0.3.2 \
    https://github.com/walidboulanouar/freefall.git "$WORK/freefall"
  export UV_CACHE_DIR="$WORK/uv"
  uv venv -q --python 3.12 "$WORK/venv"
  uv pip install -q --python "$WORK/venv/bin/python" "$WORK/freefall"
  touch "$WORK/ready"
fi

# The box: the network, but no home folder, no repo, and only the variables named in $PASS.
cat >"$BOX" <<BOX
#!/usr/bin/env bash
pass=(); for name in \$PASS; do pass+=(--setenv "\$name" "\${!name}"); done
exec bwrap --unshare-pid --die-with-parent --ro-bind / / --tmpfs /tmp --bind "$WORK" "$WORK" --tmpfs "$HOME" \\
  --ro-bind "$(uv python dir)" "$(uv python dir)" --ro-bind "$node" "$node" --tmpfs /var/www \\
  --ro-bind "$server/node_modules" "$server/node_modules" --ro-bind "$server/package.json" "$server/package.json" \\
  --ro-bind "$here/shots.mjs" "$WORK/shots.mjs" --dev /dev --proc /proc --chdir "$WORK" --clearenv \\
  --setenv PATH "$node/bin:/usr/local/bin:/usr/bin:/bin" --setenv HOME "$WORK/home" --setenv LANG C.UTF-8 \\
  --setenv PYTHONDONTWRITEBYTECODE 1 --setenv WORK "$WORK" --setenv MODULES_FROM "$MODULES_FROM" "\${pass[@]}" -- "\$@"
BOX
chmod +x "$BOX"

if [[ "${1:-}" == shots ]]; then
  exec "$BOX" bash -c 'mkdir -m 1777 /tmp/.X11-unix; Xvfb :9 -screen 0 1920x1080x24 -nolisten tcp >/dev/null 2>&1 &
    sleep 1.5; DISPLAY=:9 exec node "$WORK/shots.mjs"'
fi
: "${KEY:?set KEY to the key of $BASE_URL}"
exec node "$here/clicks.mjs" "$@"
