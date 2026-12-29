#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "${ROOT}"
CONFIG="${1:-release}"

if [[ ! -f "${ROOT}/Design/AppIcon.png" ]]; then
  echo "缺少 Design/AppIcon.png" >&2
  exit 1
fi

echo "▸ 编译 Vela (${CONFIG})…"
./scripts/swiftpm.sh build -c "${CONFIG}" --product Vela

APP="${ROOT}/dist/Vela.app"
rm -rf "${APP}"
mkdir -p "${APP}/Contents/MacOS" "${APP}/Contents/Resources"
cp "${ROOT}/.build/${CONFIG}/Vela" "${APP}/Contents/MacOS/Vela"
cp "${ROOT}/Support/Info.plist" "${APP}/Contents/Info.plist"
cp "${ROOT}/Design/AppIcon.png" "${APP}/Contents/Resources/AppIcon.png"
chmod +x "${APP}/Contents/MacOS/Vela"

ICONSET="${ROOT}/.build/AppIcon.iconset"
rm -rf "${ICONSET}"
mkdir -p "${ICONSET}"
for size in 16 32 128 256 512; do
  sips -z "${size}" "${size}" "${ROOT}/Design/AppIcon.png" --out "${ICONSET}/icon_${size}x${size}.png" >/dev/null
  double=$((size * 2))
  sips -z "${double}" "${double}" "${ROOT}/Design/AppIcon.png" --out "${ICONSET}/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "${ICONSET}" -o "${APP}/Contents/Resources/AppIcon.icns"

ensure_local_signing_identity() {
  SIGN_DIR="${ROOT}/.build/vela-signing"
  # Security.framework resolves relative keychain paths against its daemon's
  # cwd, not the script's; always pass an absolute keychain path.
  SIGN_KEYCHAIN="${ROOT}/.build/vela-signing/vela-signing.keychain-db"
  SIGN_PASSWORD="vela-local-signing"
  mkdir -p "${SIGN_DIR}"
  chmod 700 "${SIGN_DIR}"
  if [[ ! -f "${SIGN_DIR}/cert.pem" || ! -f "${SIGN_DIR}/key.pem" ]]; then
    cat > "${SIGN_DIR}/openssl.cnf" <<'EOF'
[req]
distinguished_name=dn
x509_extensions=ext
prompt=no
[dn]
CN=Vela Local Development
O=Vela Local
[ext]
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=critical,codeSigning
subjectKeyIdentifier=hash
EOF
    openssl req -x509 -newkey rsa:2048 -nodes -keyout "${SIGN_DIR}/key.pem" -out "${SIGN_DIR}/cert.pem" -days 3650 -config "${SIGN_DIR}/openssl.cnf" >/dev/null 2>&1
    openssl pkcs12 -export -legacy -inkey "${SIGN_DIR}/key.pem" -in "${SIGN_DIR}/cert.pem" -certfile "${SIGN_DIR}/cert.pem" -out "${SIGN_DIR}/identity.p12" -passout pass:"${SIGN_PASSWORD}" -name 'Vela Local Development' >/dev/null 2>&1 || \
      openssl pkcs12 -export -inkey "${SIGN_DIR}/key.pem" -in "${SIGN_DIR}/cert.pem" -certfile "${SIGN_DIR}/cert.pem" -out "${SIGN_DIR}/identity.p12" -passout pass:"${SIGN_PASSWORD}" -name 'Vela Local Development' -certpbe PBE-SHA1-3DES -keypbe PBE-SHA1-3DES -macalg sha1 >/dev/null 2>&1
    chmod 600 "${SIGN_DIR}/key.pem" "${SIGN_DIR}/cert.pem" "${SIGN_DIR}/identity.p12"
  fi
  # Keep cert.pem/identity.p12 untouched across repairs so the certificate
  # identity (and therefore TCC designated requirement) never changes.
  if ! security unlock-keychain -p "${SIGN_PASSWORD}" "${SIGN_KEYCHAIN}" >/dev/null 2>&1; then
    security delete-keychain "${SIGN_KEYCHAIN}" >/dev/null 2>&1 || rm -f "${SIGN_KEYCHAIN}"
  fi
  if [[ ! -f "${SIGN_KEYCHAIN}" ]]; then
    security create-keychain -p "${SIGN_PASSWORD}" "${SIGN_KEYCHAIN}" >/dev/null 2>&1 || return 1
  fi
  security unlock-keychain -p "${SIGN_PASSWORD}" "${SIGN_KEYCHAIN}" >/dev/null 2>&1 || return 1
  security set-keychain-settings -lut 21600 "${SIGN_KEYCHAIN}" >/dev/null 2>&1 || true
  if ! security find-identity -p codesigning "${SIGN_KEYCHAIN}" 2>/dev/null | grep -q 'Vela Local Development'; then
    security import "${SIGN_DIR}/identity.p12" -k "${SIGN_KEYCHAIN}" -P "${SIGN_PASSWORD}" -A -T /usr/bin/codesign -T /usr/bin/security >/dev/null 2>&1 || return 1
    security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "${SIGN_PASSWORD}" "${SIGN_KEYCHAIN}" >/dev/null 2>&1 || true
  fi
  security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "${SIGN_PASSWORD}" "${SIGN_KEYCHAIN}" >/dev/null 2>&1 || true
  return 0
}

# A stable project-local signing identity gives the app a persistent designated
# requirement, so macOS TCC permissions survive later rebuilds. The identity
# stays in .build/ (never bundled); no certificates are installed system-wide.
if ensure_local_signing_identity && codesign --force --deep --sign 'Vela Local Development' --keychain "${ROOT}/.build/vela-signing/vela-signing.keychain-db" --identifier "local.henrylin.vela" "${APP}" >/dev/null 2>&1; then
  printf 'signing=stable-local-identity\n'
else
  echo "warning: 本地稳定签名失败，回退到 ad-hoc（重建后可能需重新授权）" >&2
  codesign --force --deep --sign - --identifier "local.henrylin.vela" "${APP}" >/dev/null
  printf 'signing=adhoc\n'
fi
printf 'app=%s\n' "${APP}"
/usr/bin/du -sh "${APP}" | awk '{print "bundle_size=" $1}'
codesign -dvv "${APP}" 2>&1 | grep -E 'Identifier=|Signature=|CDHash=' | head -5 || true
