#!/bin/bash
set -eu
cd "$(dirname "$0")/.."
node qa/model.cjs >qa/isolated-model.log 2>&1 &
fixture=$!
trap 'kill "$fixture" 2>/dev/null || true' EXIT
sleep 0.4
kill -0 "$fixture"
node qa/electron.cjs pack "${1:-}"
! grep -q LEAK qa/isolated-model.log
