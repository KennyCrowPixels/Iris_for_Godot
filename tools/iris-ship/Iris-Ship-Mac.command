#!/bin/sh
# Iris-Ship-Mac.command — one-click macOS installer/updater.
# Builds iris-ship if missing, then runs `iris-ship install --local`.
set -e
export PATH="/opt/homebrew/bin:$HOME/.cargo/bin:$PATH"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BIN="$SCRIPT_DIR/target/release/iris-ship"

# Resolve the repo root explicitly: walk up from this script's directory until
# Iris-App/src-tauri exists, so the launcher works regardless of cwd.
REPO_ROOT=""
dir="$SCRIPT_DIR"
while [ "$dir" != "/" ]; do
  if [ -d "$dir/Iris-App/src-tauri" ]; then
    REPO_ROOT="$dir"
    break
  fi
  dir="$(dirname "$dir")"
done
if [ -z "$REPO_ROOT" ]; then
  echo "✗ could not locate repo root (Iris-App/src-tauri) from $SCRIPT_DIR" >&2
  exit 1
fi

if [ ! -x "$BIN" ]; then
  echo "▶ iris-ship binary missing — building (release)…"
  (cd "$SCRIPT_DIR" && cargo build --release)
fi

echo "▶ iris-ship install --local (repo: $REPO_ROOT)"
cd "$REPO_ROOT"
"$BIN" install --local --repo "$REPO_ROOT"
