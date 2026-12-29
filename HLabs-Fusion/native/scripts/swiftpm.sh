#!/usr/bin/env bash
# Work around a macOS 27 Command Line Tools layout issue: swift-package's
# @rpath entries point at an Xcode SharedFrameworks directory that is absent
# when only Command Line Tools are installed. The frameworks themselves ship
# under usr/lib/swift/pm and are found when DYLD_FRAMEWORK_PATH is set before
# launching swift-build/swift-test directly.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TOOL="${1:-build}"
shift || true
CLT="$(xcode-select -p)"
if [[ -d "${CLT}/usr/lib/swift/pm" ]]; then
  FRAMEWORK_DIRS="$(find "${CLT}/usr/lib/swift/pm" -type d -name '*.framework' -exec dirname {} \; | awk '!seen[$0]++' | paste -sd: -)"
  export DYLD_FRAMEWORK_PATH="${FRAMEWORK_DIRS}${DYLD_FRAMEWORK_PATH:+:${DYLD_FRAMEWORK_PATH}}"
fi
case "${TOOL}" in
  build) exec "${CLT}/usr/bin/swift-build" --package-path "${ROOT}" "$@" ;;
  test)  exec "${CLT}/usr/bin/swift-test" --package-path "${ROOT}" "$@" ;;
  package) exec "${CLT}/usr/bin/swift-package" --package-path "${ROOT}" "$@" ;;
  *) echo "Usage: $0 {build|test|package} [swiftpm arguments]" >&2; exit 2 ;;
esac
