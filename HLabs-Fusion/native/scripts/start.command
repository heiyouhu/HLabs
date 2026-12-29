#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "${ROOT}"

echo "╭──────────────────────────────────────────────╮"
echo "│  Vela · 本地优先的桌面智能体                 │"
echo "╰──────────────────────────────────────────────╯"

APP="${ROOT}/dist/Vela.app"
APP_BIN="${APP}/Contents/MacOS/Vela"
needs_build=0
if [[ ! -x "${APP_BIN}" ]]; then
  needs_build=1
elif find "${ROOT}/Sources" "${ROOT}/Package.swift" "${ROOT}/Design/AppIcon.png" -type f -newer "${APP_BIN}" -print -quit 2>/dev/null | grep -q .; then
  needs_build=1
fi
if [[ "${needs_build}" -eq 1 ]]; then
  echo "▸ 源码已更新，构建原生应用…"
  "${ROOT}/scripts/build_app.sh" release
fi

# Let the long-lived GUI supervise the gateway from the first launch.
source "${ROOT}/scripts/resolve_runtime.sh"

echo "▸ 打开 Vela 悬浮界面…"
if pgrep -f "^$APP_BIN$" >/dev/null 2>&1; then
  open -a "${APP}" "vela://show"
else
  open -a "$APP" --env "VELA_PROJECT_ROOT=$ROOT" --env "VELA_STOP_SERVICE_ON_QUIT=1" \
    --env "VELA_PYTHON=$PYTHON_BIN" --env "VELA_LLAMA_SERVER=$LLAMA_SERVER" \
    --env "VELA_GATEWAY_PORT=$GATEWAY_PORT" --env "VELA_LLAMA_PORT=$LLAMA_PORT"
fi
"$PYTHON_BIN" "$ROOT/scripts/wait_ready.py" "$GATEWAY_PORT"
echo
echo "Vela 已启动。"
echo "  • 按 ⌃⌥V 隐藏/显示；按住 ⌃⌥Space 说话；⌥⌘. 紧急中断"
echo "  • 首次使用请点击菜单栏 Vela 图标 →“设置与权限…”授权麦克风、屏幕录制、辅助功能"
echo "  • 停止应用与模型服务：双击 scripts/stop.command"
