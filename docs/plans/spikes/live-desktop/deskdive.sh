#!/usr/bin/env bash
# Tests DeskDive's MCP server (github.com/lymvista/DeskDive, MIT or Apache-2.0) on a virtual screen, for
# docs/plans/live-desktop.md. It runs with no network and never touches the desktop you are using.
# Downloads go to $WORK, which is RAM on this machine.
#
#   docs/plans/spikes/live-desktop/deskdive.sh      set up once, then run deskdive.py
#
# Needs: curl, uv, Xvfb, bwrap, apt-get (it downloads packages, it installs none).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
export WORK="${WORK:-/tmp/deskdive-probe}"
release=https://github.com/lymvista/DeskDive/releases/download/v0.4.2/deskdive-x86_64-unknown-linux-gnu.tar.gz
sum=6c64b9d9e853a53164dc81fe7acb91f263c5de068c850fa8fd3ecc34d60ca0ec
mkdir -p "$WORK"/{home,debs,wm,app}

if [[ ! -e "$WORK/ready" ]]; then
  curl -fsSL "$release" -o "$WORK/deskdive.tar.gz"
  echo "$sum  $WORK/deskdive.tar.gz" | sha256sum -c --quiet
  tar -xzf "$WORK/deskdive.tar.gz" -C "$WORK/app"
  # A window manager, which DeskDive asks for the active window.
  (cd "$WORK/debs" && apt-get download -q openbox libobrender32 libobt2 libstartup-notification0 \
    libpangoxft-1.0-0 libimlib2t64 libid3tag0 libxcb-util1 >/dev/null 2>&1)
  for deb in "$WORK"/debs/*.deb; do dpkg -x "$deb" "$WORK/wm"; done
  touch "$WORK/ready"
fi

python="$(uv python find 3.12)" # it comes with Tk, which draws the window
exec bwrap --unshare-net --unshare-pid --die-with-parent --ro-bind / / --tmpfs /tmp --bind "$WORK" "$WORK" \
  --dev /dev --proc /proc --clearenv --setenv PATH /usr/bin:/bin --setenv HOME "$WORK/home" --setenv DISPLAY :9 \
  --setenv XDG_SESSION_TYPE x11 --setenv WORK "$WORK" --setenv here "$here" --setenv python "$python" -- bash -c '
    mkdir -m 1777 /tmp/.X11-unix
    Xvfb :9 -screen 0 1920x1080x24 -nolisten tcp >"$WORK/xvfb.log" 2>&1 &
    sleep 1.5
    LD_LIBRARY_PATH="$WORK/wm/usr/lib/x86_64-linux-gnu" XDG_DATA_DIRS="$WORK/wm/usr/share:/usr/share" \
      "$WORK/wm/usr/bin/openbox" --config-file "$WORK/wm/etc/xdg/openbox/rc.xml" >"$WORK/openbox.log" 2>&1 &
    sleep 1
    timeout 90 "$python" -B "$here/deskdive.py" "$(find "$WORK/app" -name deskdive -type f)"
  '
