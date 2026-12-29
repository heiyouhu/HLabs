#!/usr/bin/env node
/**
 * Build a Developer ID–signed, notarizable DMG/ZIP.
 *
 * `electron-builder.yml` pins `mac.identity: null` so the default build is
 * unsigned-but-launchable (scripts/after-pack.cjs applies an ad-hoc signature).
 * That same value short-circuits electron-builder's signing step before CSC_NAME
 * is ever looked at, so the signed path needs the override on the command line:
 *
 *   CSC_NAME="Developer ID Application: Your Name (TEAMID)" npm run dist:signed
 *   CSC_LINK=/path/to/DeveloperID.p12 CSC_KEY_PASSWORD=… npm run dist:signed
 *
 * It fails fast when neither credential is set: `-c.mac.identity=` with an empty
 * value silently falls back to keychain auto-discovery, which on a machine that
 * holds any other certificate (an Apple Development cert, say) signs with THAT —
 * an artifact that is neither Developer ID nor ad-hoc.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(HERE, '..');

const cscName = (process.env.CSC_NAME || '').trim();
const cscLink = (process.env.CSC_LINK || '').trim();
if (!cscName && !cscLink) {
  console.error(
    [
      'dist:signed 需要 Developer ID 凭据，但 CSC_NAME / CSC_LINK 都没有设置。',
      '',
      '  CSC_NAME="Developer ID Application: Your Name (TEAMID)" npm run dist:signed',
      '  CSC_LINK=/path/to/DeveloperID.p12 CSC_KEY_PASSWORD=… npm run dist:signed',
      '',
      '只做本机可启动的 ad-hoc 构建请用 npm run dist。',
    ].join('\n')
  );
  process.exit(1);
}

function run(command, args) {
  console.log(`$ ${command} ${args.join(' ')}`);
  const result = spawnSync(command, args, { stdio: 'inherit', cwd: DESKTOP_ROOT });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

// `-c.mac.hardenedRuntime=true` is passed explicitly on purpose: a Developer ID
// signature without the hardened runtime is rejected by the notary service, and
// this command must not depend on the yml keeping that value. The identity itself
// only has to be named when CSC_NAME carries it — with CSC_LINK alone,
// electron-builder imports the .p12 and takes the identity from the certificate.
const builderArgs = ['electron-builder', '--mac', '--arm64', '-c.mac.hardenedRuntime=true'];
if (cscName) builderArgs.push(`-c.mac.identity=${cscName}`);

run('npm', ['run', 'stage']);
run('npm', ['run', 'build']);
run('npx', builderArgs);

console.log(
  [
    '',
    '构建完成。校验签名（应看到 Authority=Developer ID Application… 与 flags=0x10000(runtime)）：',
    '  codesign -dv --verbose=4 release/mac-arm64/HLabs.app',
    process.env.APPLE_ID || process.env.APPLE_API_KEY
      ? '接下来：npm run notarize，然后 xcrun stapler validate release/HLabs-<version>-arm64.dmg'
      : '未设置 APPLE_ID / APPLE_API_KEY，本次不会公证——带 quarantine 的下载仍会被 Gatekeeper 拦截。',
  ].join('\n')
);
