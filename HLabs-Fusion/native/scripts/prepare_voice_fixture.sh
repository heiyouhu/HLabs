#!/usr/bin/env bash
set -euo pipefail
# Copy a local 16 kHz mono WAV into Vela's own Application Support folder so the
# app can run the voice fixture without requesting Documents/Desktop access.
SRC="${1:?Usage: $0 /path/to/16k-mono.wav [name.wav]}"
NAME="${2:-$(basename "$SRC")}"
DEST="$HOME/Library/Application Support/Vela/Fixtures"
mkdir -p "$DEST"
cp "$SRC" "$DEST/$NAME"
printf 'fixture=%s\n' "$DEST/$NAME"
