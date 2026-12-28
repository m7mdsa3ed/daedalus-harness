#!/usr/bin/env bash
# Times NOCA's computer controller (NVIDIA, Apache-2.0) and tests what it refuses, for
# docs/plans/live-desktop.md. It runs from source on a virtual screen, on localhost only, so it never
# touches the desktop you are using. Everything it downloads goes to $WORK, which is RAM on this machine.
#
#   docs/plans/spikes/live-desktop/noca.sh          set up once, then run both probes
#   REPAINT_WAIT_MS=0 .../noca.sh                   without NOCA's wait for a repaint, which Windows lacks
#
# Needs: Xvfb, google-chrome, xdotool, uv, openssl, apt-get (it downloads packages, it installs none).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
WORK="${WORK:-/tmp/noca-probe}"
commit=0807956
screen=:77
mkdir -p "$WORK"/{home,run,cred,debs,wm,log}
chmod 700 "$WORK/run" "$WORK/cred"

if [[ ! -e "$WORK/ready" ]]; then
  git clone -q --filter=blob:none --sparse https://github.com/NVIDIA/NOCA.git "$WORK/noca"
  git -C "$WORK/noca" sparse-checkout set controllers
  git -C "$WORK/noca" checkout -q "$commit"
  export UV_CACHE_DIR="$WORK/uv"
  uv venv -q --python 3.12 "$WORK/venv"
  uv pip install -q --python "$WORK/venv/bin/python" -r "$WORK/noca/controllers/computer_controller/requirements.txt" httpx
  # Two packages ship a module called Xlib, and the old one wins. Put the right one back.
  uv pip uninstall -q --python "$WORK/venv/bin/python" python3-xlib
  uv pip install -q --python "$WORK/venv/bin/python" --reinstall-package python-xlib 'python-xlib>=0.33'
  # The controller refuses a desktop with no window manager.
  (cd "$WORK/debs" && apt-get download -q openbox libobrender32 libobt2 libstartup-notification0 \
    libpangoxft-1.0-0 libimlib2t64 libid3tag0 libxcb-util1 >/dev/null 2>&1)
  for deb in "$WORK"/debs/*.deb; do dpkg -x "$deb" "$WORK/wm"; done
  openssl req -x509 -newkey rsa:3072 -noenc -sha256 -days 30 -subj '/CN=localhost' \
    -keyout "$WORK/cred/key.pem" -out "$WORK/cred/cert.pem" \
    -addext 'subjectAltName=DNS:localhost' -addext 'extendedKeyUsage=serverAuth' 2>/dev/null
  openssl rand -hex 32 >"$WORK/cred/token"
  touch "$WORK/home/.Xauthority" "$WORK/ready"
fi

# WSL's own display must not be reachable from here, or the test would act on the real desktop.
unset WAYLAND_DISPLAY DBUS_SESSION_BUS_ADDRESS
export DISPLAY=$screen XDG_SESSION_TYPE=x11 HOME="$WORK/home" XDG_RUNTIME_DIR="$WORK/run"
export XAUTHORITY="$HOME/.Xauthority" CRED="$WORK/cred"
export NOCA_SERVICE_AUTH_TOKEN_FILE="$CRED/token" NOCA_SERVICE_TLS_CERT_FILE="$CRED/cert.pem"
export NOCA_SERVICE_TLS_KEY_FILE="$CRED/key.pem" LINUX_VISUAL_SUCCESSOR_DELAY_MS="${REPAINT_WAIT_MS:-350}"
export PYTHONDONTWRITEBYTECODE=1
export COMPUTER_INTERACTION_HOST=127.0.0.1 COMPUTER_INTERACTION_PORT=18000 COMPUTER_INTERACTION_LOG_LEVEL=ERROR

pids=()
trap 'kill "${pids[@]}" 2>/dev/null || true; wait 2>/dev/null || true' EXIT
# WSL mounts /tmp/.X11-unix read-only, so the screen listens on an abstract socket.
Xvfb $screen -screen 0 1920x1080x24 -ac -nolisten tcp -nolisten unix -listen local >"$WORK/log/xvfb" 2>&1 & pids+=($!)
sleep 1.5
LD_LIBRARY_PATH="$WORK/wm/usr/lib/x86_64-linux-gnu" XDG_DATA_DIRS="$WORK/wm/usr/share:/usr/share" \
  "$WORK/wm/usr/bin/openbox" --config-file "$WORK/wm/etc/xdg/openbox/rc.xml" >"$WORK/log/openbox" 2>&1 & pids+=($!)
sleep 1
google-chrome --user-data-dir="$WORK/chrome" --no-first-run --no-default-browser-check --disable-gpu \
  --ozone-platform=x11 --window-position=0,0 --window-size=1900,1040 --disable-sync \
  --disable-background-networking "file://$here/page.html" >"$WORK/log/chrome" 2>&1 & pids+=($!)
sleep 6
(cd "$WORK/run" && PYTHONPATH="$WORK/noca/controllers" exec "$WORK/venv/bin/python" \
  -m computer_controller.run_server) >"$WORK/log/controller" 2>&1 & pids+=($!)

"$WORK/venv/bin/python" "$here/speed.py"
"$WORK/venv/bin/python" "$here/refusals.py"
