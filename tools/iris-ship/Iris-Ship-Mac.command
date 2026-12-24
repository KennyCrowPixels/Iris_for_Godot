#!/bin/sh
# Iris-Ship-Mac.command — one-click macOS installer/updater.
# Builds iris-ship if missing, then runs `iris-ship install --local`.
set -e
export PATH="/opt/homebrew/bin:$HOME/.cargo/bin:$PATH"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
BIN="$SCRIPT_DIR/target/release/iris-ship"

if [ ! -x "$BIN" ]; then
  echo "▶ iris-ship binary missing — building (release)…"
  (cd "$SCRIPT_DIR" && cargo build --release)
fi

echo "▶ iris-ship install --local"
"$BIN" install --local
