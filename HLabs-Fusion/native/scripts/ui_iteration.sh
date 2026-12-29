#!/usr/bin/env bash
# Rebuild → one-click start → capture both floating states for one UI round.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ROUND="${1:?Usage: $0 ROUND_NUMBER}"
cd "$ROOT"
./scripts/stop_app.sh >/dev/null 2>&1 || true
sleep 1
./scripts/build_app.sh release > "/tmp/vela_ui_round${ROUND}_build.log" 2>&1
grep -E 'error:|signing=' "/tmp/vela_ui_round${ROUND}_build.log" | head -6 || true
./scripts/start.command > "/tmp/vela_ui_round${ROUND}_start.log" 2>&1
sleep 5
python3 scripts/capture_ui_states.py --round "$ROUND"
