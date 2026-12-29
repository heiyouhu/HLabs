#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_BIN="${ROOT}/dist/Vela.app/Contents/MacOS/Vela"
pids="$(pgrep -f "${APP_BIN}" 2>/dev/null || true)"
if [[ -z "${pids}" ]]; then
  echo "Vela 应用未运行。"
  exit 0
fi
for pid in ${pids}; do
  cmd="$(ps -p "${pid}" -o command= 2>/dev/null || true)"
  if [[ "${cmd}" == *"${APP_BIN}"* ]]; then
    kill -TERM "${pid}" 2>/dev/null || true
  fi
done
for _ in $(seq 1 40); do
  if ! pgrep -f "${APP_BIN}" >/dev/null 2>&1; then
    echo "Vela 应用已退出。"
    exit 0
  fi
  sleep 0.2
done
echo "Vela 仍在退出中；请稍候或在菜单栏退出。" >&2
