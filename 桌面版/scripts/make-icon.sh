#!/usr/bin/env bash
# Regenerate build/icon.icns from the web app logo (512px source upscaled to
# 1024 for the @2x slot). Run after changing public/assets/logo.png.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
SRC="$ROOT/../网页版/public/assets/logo.png"
OUT="$ROOT/build/icon.iconset"
ICNS="$ROOT/build/icon.icns"
rm -rf "$OUT"
mkdir -p "$OUT"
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
  sips -z "$size" "$size" "$SRC" --out "$OUT/$name.png" >/dev/null
done
iconutil -c icns "$OUT" -o "$ICNS"
rm -rf "$OUT"
echo "icon: $ICNS"
