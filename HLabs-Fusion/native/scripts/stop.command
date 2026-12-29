#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
echo "▸ 停止 Vela 应用…"
"${ROOT}/scripts/stop_app.sh" || true
echo "▸ 停止本地模型服务…"
"${ROOT}/scripts/service_ctl.sh" stop || true
echo "Vela 已停止。"
