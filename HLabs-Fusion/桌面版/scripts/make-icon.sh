#!/usr/bin/env bash
# Regenerate build/icon.icns and the splash mark from public/assets/logo.png.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
SRC="$ROOT/../../网页版/public/assets/logo.png"
OUT="$ROOT/build/icon.iconset"
ICNS="$ROOT/build/icon.icns"
rm -rf "$OUT"
mkdir -p "$OUT"
TILE="$(mktemp -d)"
trap 'rm -rf "$TILE"' EXIT
swift "$HERE/icon-tile.swift" "$SRC" "$TILE/tile.png"
sips -z 256 256 "$TILE/tile.png" --out "$ROOT/assets/logo.png" >/dev/null
for spec in \
  "16 icon_16x16" \
  "32 icon_16x16@2x" \
  "32 icon_32x32" \
  "64 icon_32x32@2x" \
  "128 icon_128x128" \
  "256 icon_128x128@2x" \
  "256 icon_256x256" \
  "512 icon_256x256@2x" \
  "512 icon_512x512" \
  "1024 icon_512x512@2x"; do
  size="${spec%% *}"
  name="${spec#* }"
  sips -z "$size" "$size" "$TILE/tile.png" --out "$OUT/$name.png" >/dev/null
done
iconutil -c icns "$OUT" -o "$ICNS"
rm -rf "$OUT"
echo "icon: $ICNS"
