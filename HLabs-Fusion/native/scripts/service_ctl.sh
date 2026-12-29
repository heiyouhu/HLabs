#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
source "${SCRIPT_DIR}/resolve_runtime.sh"

PID_FILE="${RUN_DIR}/gateway.pid"
LLAMA_PID_FILE="${RUN_DIR}/llama.pid"
LOG_FILE="${LOG_DIR}/gateway.log"
HEALTH_URL="http://127.0.0.1:${GATEWAY_PORT}/health"

gateway_pid() {
  [[ -f "${PID_FILE}" ]] || return 1
  local pid
  pid="$(tr -dc '0-9' < "${PID_FILE}")"
  [[ -n "${pid}" ]] || return 1
  kill -0 "${pid}" 2>/dev/null || return 1
  ps -p "${pid}" -o command= 2>/dev/null | grep -Fq 'service/vela_daemon.py' || return 1
  echo "${pid}"
}

healthy() {
  curl -fsS --max-time 2 "${HEALTH_URL}" 2>/dev/null | grep -Eq '"app":[[:space:]]*"vela-gateway"'
}

status() {
  local pid=""
  pid="$(gateway_pid || true)"
  if [[ -n "${pid}" ]]; then echo "gateway: running (pid ${pid})"; else echo "gateway: stopped"; fi
  local response
  if response="$(curl -fsS --max-time 2 "${HEALTH_URL}" 2>/dev/null)"; then
    echo "health: reachable"
    printf "%s" "$response" | "${PYTHON_BIN}" -c 'import json,sys; d=json.load(sys.stdin); print("status:", d.get("status")); print("models:", {k:v.get("state") for k,v in (d.get("models") or {}).items()})' 2>/dev/null || true
  else
    echo "health: unreachable"
  fi
}

port_owner() {
  lsof -nP -iTCP:"$1" -sTCP:LISTEN -t 2>/dev/null | head -1 || true
}

start() {
  local pid
  if pid="$(gateway_pid)"; then
    if healthy; then
      echo "Vela 本地服务已在运行（pid ${pid}）。"
      return 0
    fi
    # Own process alive but not yet answering; wait a little instead of launching twice.
    for _ in $(seq 1 30); do
      if healthy; then echo "Vela 本地服务已就绪（pid ${pid}）。"; return 0; fi
      sleep 0.5
    done
    echo "已有 Vela 网关进程（pid ${pid}）但健康检查未通过；将重启它。" >&2
    stop >/dev/null 2>&1 || true
  fi

  local owner
  owner="$(port_owner "${GATEWAY_PORT}")"
  if [[ -n "${owner}" ]]; then
    echo "端口 ${GATEWAY_PORT} 被其他进程占用（pid ${owner}）。不会终止未知进程，请先释放端口或设置 VELA_GATEWAY_PORT。" >&2
    exit 1
  fi
  owner="$(port_owner "${LLAMA_PORT}")"
  if [[ -n "${owner}" ]]; then
    if ps -p "${owner}" -o command= 2>/dev/null | grep -Fq 'DeskForge-Gemma4-E4B'; then
      echo "发现上次遗留的 DeskForge llama-server（pid ${owner}），先清理。" >&2
      kill -TERM "${owner}" 2>/dev/null || true
      sleep 1
    else
      echo "端口 ${LLAMA_PORT} 被其他进程占用（pid ${owner}）。不会终止未知进程，请释放端口后重试。" >&2
      exit 1
    fi
  fi

  echo "▸ 启动 Vela 本地模型网关（端口 ${GATEWAY_PORT}）…"
  : > "${LOG_FILE}"
  VELA_PROJECT_ROOT="${ROOT}" VELA_LLAMA_SERVER="${LLAMA_SERVER}" \
    nohup "${PYTHON_BIN}" "${ROOT}/service/vela_daemon.py" --config "${ROOT}/Config/default.json" --host 127.0.0.1 --port "${GATEWAY_PORT}" >> "${LOG_FILE}" 2>&1 < /dev/null &
  local new_pid=$!
  echo "${new_pid}" > "${PID_FILE}"
  disown "${new_pid}" 2>/dev/null || true

  local deadline=$((SECONDS + 100))
  while (( SECONDS < deadline )); do
    if healthy; then
      echo "Vela 本地服务已启动（pid ${new_pid}）。"
      return 0
    fi
    if ! kill -0 "${new_pid}" 2>/dev/null; then
      echo "网关进程提前退出。最近日志：" >&2
      tail -n 30 "${LOG_FILE}" >&2 || true
      rm -f "${PID_FILE}"
      exit 1
    fi
    sleep 0.6
  done
  echo "等待网关超时（100 秒）。日志：${LOG_FILE}" >&2
  tail -n 30 "${LOG_FILE}" >&2 || true
  exit 1
}

stop_verified_pid() {
  local pid="$1" pattern="$2" label="$3"
  [[ -n "${pid}" ]] || return 0
  kill -0 "${pid}" 2>/dev/null || return 0
  local cmd
  cmd="$(ps -p "${pid}" -o command= 2>/dev/null || true)"
  if [[ "${cmd}" != *"${pattern}"* ]]; then
    echo "跳过 ${label}：pid ${pid} 的命令行不匹配本项目（${cmd}）" >&2
    return 0
  fi
  kill -TERM "${pid}" 2>/dev/null || true
  for _ in $(seq 1 30); do
    kill -0 "${pid}" 2>/dev/null || return 0
    sleep 0.2
  done
  kill -KILL "${pid}" 2>/dev/null || true
}

stop() {
  local pid=""
  pid="$(gateway_pid || true)"
  if [[ -n "${pid}" ]]; then
    echo "▸ 停止 Vela 本地模型网关（pid ${pid}）…"
    stop_verified_pid "${pid}" 'service/vela_daemon.py' 'gateway'
  else
    echo "Vela 本地服务未运行。"
  fi
  rm -f "${PID_FILE}"
  # Clean up only a verified orphan llama-server from this project.
  local lpid=""
  if [[ -f "${LLAMA_PID_FILE}" ]]; then lpid="$(tr -dc '0-9' < "${LLAMA_PID_FILE}" || true)"; fi
  if [[ -n "${lpid}" ]] && ps -p "${lpid}" -o command= 2>/dev/null | grep -Fq 'DeskForge-Gemma4-E4B'; then
    stop_verified_pid "${lpid}" 'DeskForge-Gemma4-E4B' 'llama-server'
  fi
  rm -f "${LLAMA_PID_FILE}"
  local lowner
  lowner="$(port_owner "${LLAMA_PORT}")"
  if [[ -n "${lowner}" ]] && ps -p "${lowner}" -o command= 2>/dev/null | grep -Fq 'DeskForge-Gemma4-E4B'; then
    stop_verified_pid "${lowner}" 'DeskForge-Gemma4-E4B' 'llama-server'
  fi
}

case "${1:-status}" in
  start) start ;;
  stop) stop ;;
  restart) stop; start ;;
  status) status ;;
  *) echo "Usage: $0 {start|stop|restart|status}" >&2; exit 2 ;;
esac
