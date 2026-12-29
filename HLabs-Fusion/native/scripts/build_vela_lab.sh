#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/Performance/raw/VelaLab"
mkdir -p "$(dirname "$OUT")"
SDK="$(xcrun --show-sdk-path)"
CLT="$(xcode-select -p)"
# CLT swiftc needs an explicit SDK in this environment; no external packages.
"$CLT/usr/bin/swiftc" -parse-as-library -swift-version 5 -sdk "$SDK" -framework AppKit -O \
  "$ROOT/Tests/VelaLab/main.swift" -o "$OUT"
echo "$OUT"
