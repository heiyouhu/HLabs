#!/usr/bin/env bash
# Source me: ROOT, PYTHON_BIN, LLAMA_SERVER, GATEWAY_PORT, LLAMA_PORT, RUN_DIR, LOG_DIR
ROOT="${VELA_PROJECT_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")/.." && pwd)}"
export ROOT
RUN_DIR="${HOME}/Library/Application Support/Vela/run"
LOG_DIR="${HOME}/Library/Logs/Vela"
mkdir -p "${RUN_DIR}" "${LOG_DIR}"
export RUN_DIR LOG_DIR

GATEWAY_PORT="${VELA_GATEWAY_PORT:-17870}"
LLAMA_PORT="${VELA_LLAMA_PORT:-18081}"
export GATEWAY_PORT LLAMA_PORT

if [[ -n "${VELA_PYTHON:-}" && -x "${VELA_PYTHON}" ]]; then
  PYTHON_BIN="${VELA_PYTHON}"
elif [[ -x "${ROOT}/.venv/bin/python" ]]; then
  PYTHON_BIN="${ROOT}/.venv/bin/python"
elif [[ -x "${ROOT}/../grok build/skydive-local/.venv/bin/python" ]]; then
  PYTHON_BIN="${ROOT}/../grok build/skydive-local/.venv/bin/python"
elif [[ -x "${HOME}/skydive-local/.venv/bin/python" ]]; then
  PYTHON_BIN="${HOME}/skydive-local/.venv/bin/python"
else
  PYTHON_BIN=""
  # Search nearby for an existing MLX-enabled Python environment without installing anything.
  while IFS= read -r candidate; do
    if "${candidate}" -c 'import mlx, mlx_audio, PIL, soundfile' >/dev/null 2>&1; then
      PYTHON_BIN="${candidate}"
      break
    fi
  done < <(find "${ROOT}/.." -maxdepth 4 -path '*/.venv/bin/python' \( -type f -o -type l \) 2>/dev/null)
fi
export PYTHON_BIN

if [[ -n "${PYTHON_BIN}" && ! -x "${PYTHON_BIN}" ]]; then
  echo "VELA_PYTHON 不可执行：${PYTHON_BIN}" >&2
  exit 1
fi
if [[ -z "${PYTHON_BIN}" ]]; then
  echo "找不到带有 mlx_audio 的 Python 环境。请设置 VELA_PYTHON=/path/to/python（见 README 的“运行时”）。" >&2
  exit 1
fi
LLAMA_SERVER="${VELA_LLAMA_SERVER:-$(command -v llama-server || true)}"
if [[ -z "${LLAMA_SERVER}" ]]; then
  for candidate in /opt/homebrew/bin/llama-server /usr/local/bin/llama-server; do
    if [[ -x "$candidate" ]]; then LLAMA_SERVER="$candidate"; break; fi
  done
fi
if [[ -z "${LLAMA_SERVER}" || ! -x "${LLAMA_SERVER}" ]]; then
  echo "找不到 llama-server（llama.cpp）。请安装后重试。" >&2
  exit 1
fi
export LLAMA_SERVER
