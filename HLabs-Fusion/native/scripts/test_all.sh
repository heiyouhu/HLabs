#!/usr/bin/env bash
# One-command automated regression suite. Real-model tests load ~6 GB of local
# weights; set VELA_SKIP_REAL_MODELS=1 for a quick structural-only run.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
source "$ROOT/scripts/resolve_runtime.sh"
RAW="$ROOT/Performance/raw"
mkdir -p "$RAW"
FAILURES=0

echo "▸ [1/4] Swift application build"
if ! ./scripts/swiftpm.sh build --product Vela > "$RAW/app_build.log" 2>&1; then
  echo "Vela 编译失败" >&2
  tail -20 "$RAW/app_build.log" >&2
  FAILURES=$((FAILURES + 1))
fi

echo "▸ [2/4] Swift core checks"
if ./scripts/swiftpm.sh build --product CoreChecks > "$RAW/core_build.log" 2>&1; then
  ./.build/debug/CoreChecks | tee "$RAW/core_checks.log"
  RC=${PIPESTATUS[0]}
  [[ $RC -eq 0 ]] || FAILURES=$((FAILURES + 1))
else
  echo "CoreChecks 编译失败" >&2
  tail -30 "$RAW/core_build.log" >&2
  FAILURES=$((FAILURES + 1))
fi

echo "▸ [3/4] Gateway unit tests (mock models/cloud)"
"$PYTHON_BIN" -m unittest service.tests.test_unit service.tests.test_request_validation service.tests.test_runtime service.tests.test_model_leases -v > "$RAW/gateway_unit.log" 2>&1
RC=$?
tail -4 "$RAW/gateway_unit.log"
[[ $RC -eq 0 ]] || FAILURES=$((FAILURES + 1))

if [[ "${VELA_SKIP_REAL_MODELS:-0}" == "1" ]]; then
  echo "▸ [4/4] Real-model tests skipped (VELA_SKIP_REAL_MODELS=1)"
else
  echo "▸ [4/4] Real-model tests (Qwen3-ASR + DeskForge via temporary ports)"
  SAMPLES="${VELA_TEST_SAMPLES:-${HOME}/skydive-local/samples}"
  if [[ ! -d "$SAMPLES" ]]; then
    echo "找不到真实样例目录：$SAMPLES（设置 VELA_TEST_SAMPLES）" >&2
    FAILURES=$((FAILURES + 1))
  else
    VELA_REAL_MODEL_TESTS=1 VELA_TEST_SAMPLES="$SAMPLES" \
      "$PYTHON_BIN" -m unittest service.tests.test_real_models -v > "$RAW/gateway_real.log" 2>&1
    RC=$?
    tail -6 "$RAW/gateway_real.log" | cut -c1-300
    if grep -q 'skipped=' "$RAW/gateway_real.log"; then
      echo "真实模型检查未完整运行，请检查样例与运行环境" >&2
      RC=1
    fi
    [[ $RC -eq 0 ]] || FAILURES=$((FAILURES + 1))
  fi
fi

if [[ $FAILURES -eq 0 ]]; then
  echo "ALL AUTOMATED CHECKS PASSED"
else
  echo "$FAILURES test group(s) failed — inspect $RAW" >&2
fi
exit "$FAILURES"
