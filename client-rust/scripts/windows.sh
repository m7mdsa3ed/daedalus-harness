#!/usr/bin/env bash
# Build the Windows app from WSL. `scripts/windows.sh` is the release build; `--quick` is a release
# without its slow optimizations, for trying a change, and `--debug` is the debug build.
# `--perf` builds the release and starts it as a second copy for performance tests, beside the installed one
# and with settings of its own. Run it again after a change. `--perf --server <url> --token <token>` points
# that copy at another server.
# Needs `cargo install cargo-xwin --locked` and `lld`; the first run downloads Microsoft's CRT and SDK libraries.
set -euo pipefail
cd "$(dirname "$0")/.."

profile=release
flags=(--release)
perf=
if [[ "${1:-}" == --perf ]]; then
  perf=1
  shift
  connect=("$@")
fi
if [[ "${1:-}" == --debug ]]; then
  profile=debug
  flags=()
elif [[ "${1:-}" == --quick ]]; then
  profile=quick
  flags=(--profile quick)
fi
target=x86_64-pc-windows-msvc

# GPUI's shaders are compiled on Windows only, so they are made there first, once per GPUI version.
renderer=$(cargo metadata --format-version 1 --filter-platform $target |
  node -pe 'JSON.parse(require("fs").readFileSync(0)).packages.find((p) => p.name === "gpui_renderer_d3d11").manifest_path')
hlsl="$(dirname "$renderer")/src/shaders.hlsl"
shaders="$PWD/target/windows-shaders/$(sha256sum "$hlsl" | cut -c1-16)"
if [[ ! -e "$shaders/done" ]]; then
  mkdir -p "$shaders"
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$(wslpath -w scripts/windows-shaders.ps1)" \
    -Source "$(wslpath -w "$hlsl")" -Out "$(wslpath -w "$shaders")"
  touch "$shaders/done"
fi

# The C runtime goes into the program, because a clean Windows does not have it.
# Only the libraries are Microsoft's: nothing here compiles C, and `gcc` is enough to preprocess the manifest.
sdk="${XWIN_CACHE_DIR:-$HOME/.cache/cargo-xwin}/xwin"
[[ -e "$sdk/DONE" ]] || cargo xwin cache xwin
export CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER=lld-link
export CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS="-Ctarget-feature=+crt-static -Lnative=$sdk/crt/lib/x86_64 -Lnative=$sdk/sdk/lib/um/x86_64 -Lnative=$sdk/sdk/lib/ucrt/x86_64"
export CC_x86_64_pc_windows_msvc=gcc
GPUI_SHADERS_DIR="$shaders" cargo build --target $target "${flags[@]}"
echo "target/$target/$profile/daedalus-client.exe"

[[ -n "$perf" ]] || exit 0
windows() { powershell.exe -NoProfile -Command "$1" | tr -d '\r'; }
installed="$(wslpath "$(windows '$env:APPDATA')")/daedalus-client-rust"
copy="$(wslpath "$(windows '$env:LOCALAPPDATA')")/daedalus-client-rust-perf"
mkdir -p "$copy"
exe="$(wslpath -w "$copy")\\daedalus-client-perf.exe"
# Only the copy this script started: the installed app is left alone.
windows "Get-Process daedalus-client-perf -ErrorAction SilentlyContinue | Where-Object Path -eq '$exe' | Stop-Process -PassThru | Wait-Process; exit 0"
cp "target/$target/$profile/daedalus-client.exe" "$copy/daedalus-client-perf.exe"
# The look of the installed app and, unless another server was named, its servers. Never its tabs. The copy
# keeps the name it goes by from one build to the next.
node - "$installed/storage.json" "$copy/storage.json" "${connect[*]}" <<'JS'
const fs = require("fs")
const [from, to, connect] = process.argv.slice(2)
const read = (file) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {})
const installed = read(from)
const copy = read(to)
for (const key of ["daedalus.themes", ...(connect ? [] : ["daedalus.servers"])]) if (installed[key]) copy[key] = installed[key]
copy["daedalus.prefs"] = JSON.stringify({ ...JSON.parse(installed["daedalus.prefs"] ?? "{}"), perfTests: true })
fs.writeFileSync(to, JSON.stringify(copy))
JS
arguments=
[[ ${#connect[@]} -eq 0 ]] || arguments="-ArgumentList $(printf "'%s'," "${connect[@]}" | sed 's/,$//')"
windows "\$env:DAEDALUS_CLIENT_DIR='$(wslpath -w "$copy")'; Start-Process '$exe' $arguments"
echo "Started $exe. It is listed by perf_devices as \"Desktop test build (windows)\"."
