#!/usr/bin/env bash
# Build the release binary and put it on the PATH.
#
#   scripts/install.sh [name]     default: daedalus-rs, in ~/.local/bin
#
# A link, so a later build is the installed one. The TypeScript runtime's own
# command is `daedalus`; whatever already has the name is left alone.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
binary="$PWD/target/release/daedalus"
link="${DAEDALUS_BIN_DIR:-$HOME/.local/bin}/${1:-daedalus-rs}"

if [ -e "$link" ] || [ -L "$link" ]; then
  if [ "$(readlink "$link" || true)" != "$binary" ]; then
    echo "$link is something else already; name another: scripts/install.sh <name>" >&2
    exit 1
  fi
fi

PATH="$PATH:$HOME/.cargo/bin" cargo build --release
mkdir -p "$(dirname "$link")"
ln -sfn "$binary" "$link"
echo "installed $link"
case ":$PATH:" in
  *":$(dirname "$link"):"*) ;;
  *) echo "$(dirname "$link") is not on your PATH" ;;
esac
