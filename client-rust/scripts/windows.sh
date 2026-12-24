#!/usr/bin/env bash
# Build the Windows app from WSL. `scripts/windows.sh` is the release build; `--debug` is the quick one.
# Needs `cargo install cargo-xwin --locked` and `lld`; the first run downloads Microsoft's CRT and SDK libraries.
set -euo pipefail
cd "$(dirname "$0")/.."

profile=release
flags=(--release)
if [[ "${1:-}" == --debug ]]; then
  profile=debug
  flags=()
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
