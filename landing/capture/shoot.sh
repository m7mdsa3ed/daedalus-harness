#!/usr/bin/env bash
# Takes the landing page's pictures from the real Windows app and an Android
# emulator, in light and dark, and writes them to ../src/assets/shots as WebP.
#
# Before it, on a demo server that holds nothing real:
#   1. a server with its own DATABASE_URL and DAEDALUS_DATA_DIR, on loopback
#   2. node seed.mjs <server url> <token> <workspace dir> > ids.json
#   3. node serve.mjs <copy of client/dist> 4199
#   4. Daedalus.exe on its own --user-data-dir with client-source.json set to
#      http://localhost:4199, and the Android app pointed at it (adb reverse)
#   5. both apps connected to the demo server
# Usage: WIN_PID=<pid> ANDROID=<adb serial> ./shoot.sh <ids.json>
set -euo pipefail
cd "$(dirname "$0")"
IDS="$(realpath "$1")"
PHONE=1080x2209+0+128 # the app alone, without the system's status and gesture bars
OUT=../src/assets/shots
WIN=/mnt/c/Users/Public/daedalus-demo
adb="${ADB:-adb} -s ${ANDROID:-emulator-5554}"
mkdir -p "$OUT" "$WIN"
cp window.ps1 "$WIN/"

id() { node -p "require('$IDS').$1"; }
run() { printf '%s' "$2" | curl -sf -m 60 -X POST --data-binary @- "localhost:4199/__do/$1"; echo; }

# ONLY=<pattern> takes the matching pictures alone.
# scene <desktop|android> <name> <path> <text it waits for> [script]
scene() {
  [[ "$2-$MODE" =~ ${ONLY:-.} ]] || return 0
  run "$1" "history.pushState({}, '', '$3'); dispatchEvent(new PopStateEvent('popstate')); return 1" >/dev/null
  local ready=0
  for _ in $(seq 25); do
    ready=$(run "$1" "return document.querySelector('#root').innerText.includes('$4') ? 1 : 0")
    [ "$ready" = 1 ] && break
    sleep 1
  done
  [ "$ready" = 1 ] || { echo "$2 never showed: $4" >&2; exit 1; }
  sleep 2
  [ -z "${5:-}" ] || run "$1" "$5"
  # The emulator draws in software, so its text arrives well after its layout.
  if [ "$1" = android ]; then sleep 14; else sleep 4; fi
  local png crop=()
  png=$(mktemp --suffix=.png)
  if [ "$1" = android ]; then
    $adb exec-out screencap -p >"$png"
    crop=(-crop "$PHONE" +repage)
  else
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File 'C:\Users\Public\daedalus-demo\window.ps1' -ProcId "$WIN_PID" -Out 'C:/Users/Public/daedalus-demo/shot.png' -PxW 2880 -PxH 1800 >/dev/null
    cp "$WIN/shot.png" "$png"
  fi
  convert "$png" "${crop[@]}" -quality 86 -define webp:method=6 "$OUT/$2-$MODE.webp"
  rm "$png"
  echo "$2-$MODE"
}

CHANGES='const text = (e) => (e.innerText || "").trim()
const row = () => [...document.querySelectorAll("button,[role]")].filter((e) => e.checkVisibility() && text(e) === "Source Control").pop()
if (document.querySelector("#root").innerText.includes("Stage All")) return 1
if (!row()) { [...document.querySelectorAll("[aria-label=\"Open a panel in this thread\"]")].filter((e) => e.checkVisibility()).pop().click(); await new Promise((r) => setTimeout(r, 1000)) }
row().click()
await new Promise((r) => setTimeout(r, 1500))
document.activeElement?.blur()
return 1'
SIDEBAR='[...document.querySelectorAll("button")].filter((e) => e.checkVisibility() && /Toggle Sidebar/.test(e.getAttribute("aria-label") || e.innerText)).pop().click(); return 1'
FIT='[...document.querySelectorAll("button")].filter((e) => e.checkVisibility() && /fit/i.test(e.getAttribute("aria-label") || e.title || "")).pop()?.click(); return 1'

for MODE in light dark; do
  for device in desktop android; do
    run "$device" "localStorage.theme = '$MODE'; for (const key of Object.keys(localStorage)) if (/scm|thread-dock/.test(key)) localStorage.removeItem(key); setTimeout(() => location.reload(), 50); return 1" >/dev/null
  done
  sleep 12
  scene desktop win-thread "/t/$(id thread.login)" "Permission needed"
  scene desktop win-workflow "/t/$(id thread.audit)" "Auth routes"
  scene desktop win-board "/board/$(id board)" "Send a receipt"
  run desktop "$SIDEBAR" >/dev/null
  scene desktop win-changes "/t/$(id thread.cart)" "migrat" "$CHANGES"
  scene desktop win-signal "/signals/$(id signal)" "Add step" "$FIT"
  run desktop "$SIDEBAR" >/dev/null
  scene android phone-thread "/t/$(id thread.login)" "Permission needed"
  scene android phone-inbox "/notifications" "Login ends"
  scene android phone-answer "/t/$(id thread.build)" "Shall I make both"
done
