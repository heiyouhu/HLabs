#!/usr/bin/env node
/**
 * Notarize the packaged artifacts.
 *
 * Run AFTER `npm run dist`. Requires a Developer ID signature (produced by
 * electron-builder when CSC_LINK / CSC_NAME is set) plus notarization
 * credentials, so this refuses to run without them rather than producing an
 * artifact that fails on first launch on someone else's Mac.
 *
 * Credentials (either pair works):
 *   APPLE_ID + APPLE_APP_SPECIFIC_PASSWORD (+ APPLE_TEAM_ID)
 *   APPLE_API_KEY + APPLE_API_KEY_ID (+ APPLE_API_ISSUER)
 *
 * Usage:
 *   npm run dist          # signs, if credentials are present
 *   npm run notarize      # submits + staples the DMG/ZIP
 *   npm run notarize -- --verify   # also runs the checks from docs/ACCEPTANCE.md
 *
 * NOTE: this cannot be exercised without an Apple Developer account. Nothing
 * here has been run against Apple's service.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(HERE, '..');
const RELEASE = path.join(DESKTOP_ROOT, 'release');
const APP = path.join(RELEASE, 'mac-arm64/HLabs.app');
const verifyOnly = process.argv.includes('--verify');

function run(command, args, options = {}) {
  console.log(`$ ${command} ${args.join(' ')}`);
  execFileSync(command, args, { stdio: 'inherit', ...options });
}

function capture(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf-8' });
  return `${result.stdout || ''}${result.stderr || ''}`.trim();
}

function fail(message) {
  console.error(`\n[notarize] FAIL: ${message}`);
  process.exit(1);
}

if (!existsSync(APP)) {
  fail(`${APP} 不存在；先运行 npm run dist`);
}

const signature = capture('codesign', ['-dv', '--verbose=2', APP]);
if (/Signature=adhoc/i.test(signature) || /TeamIdentifier=not set/i.test(signature)) {
  fail(
    'the app is only ad-hoc signed — notarization needs a Developer ID signature.\n' +
      '        Set CSC_LINK (or CSC_NAME) and re-run npm run dist.'
  );
}
if (!/Authority=Developer ID Application/.test(signature)) {
  fail(`the app is not signed with a Developer ID:\n${signature}`);
}

const hasAppleId = Boolean(process.env.APPLE_ID && process.env.APPLE_APP_SPECIFIC_PASSWORD);
const hasApiKey = Boolean(process.env.APPLE_API_KEY && process.env.APPLE_API_KEY_ID);
if (!hasAppleId && !hasApiKey) {
  fail(
    'no notarization credentials: set APPLE_ID + APPLE_APP_SPECIFIC_PASSWORD, or APPLE_API_KEY + APPLE_API_KEY_ID'
  );
}

// Strict verification BEFORE submitting anything to Apple.
//
// `--strict` is the check notarization actually depends on, and a single
// dangling symlink anywhere in the bundle makes it fail with the misleading
// "No such file or directory" while plain `codesign --verify` still returns 0.
// Running it here turns a rejected notarization submission (minutes, plus a
// support ticket if it is opaque) into an immediate local error.
const dangling = capture('find', [
  APP,
  '-type',
  'l',
  '!',
  '-exec',
  'test',
  '-e',
  '{}',
  ';',
  '-print',
])
  .split('\n')
  .filter(Boolean);
if (dangling.length > 0) {
  fail(
    `the app bundle contains ${dangling.length} dangling symlink(s); notarization will fail.\n` +
      '        Fix the rsync --exclude list in 网页版/scripts/vendor-dsh.sh, then re-pack.\n' +
      dangling
        .slice(0, 10)
        .map((line) => `        ${line}`)
        .join('\n')
  );
}
run('codesign', ['--verify', '--strict', '--verbose=2', APP]);
console.log('[notarize] ok: codesign --verify --strict passed');

const artifacts = readdirSync(RELEASE).filter((name) => /\.(dmg|zip)$/.test(name));
if (artifacts.length === 0) {
  fail(`no .dmg/.zip found in ${RELEASE}; run npm run dist first`);
}

if (!verifyOnly) {
  const credentials = hasAppleId
    ? ['--apple-id', process.env.APPLE_ID, '--password', process.env.APPLE_APP_SPECIFIC_PASSWORD]
    : ['--key', process.env.APPLE_API_KEY, '--key-id', process.env.APPLE_API_KEY_ID];
  if (hasAppleId && process.env.APPLE_TEAM_ID)
    credentials.push('--team-id', process.env.APPLE_TEAM_ID);
  if (!hasAppleId && process.env.APPLE_API_ISSUER)
    credentials.push('--issuer', process.env.APPLE_API_ISSUER);

  for (const artifact of artifacts) {
    const target = path.join(RELEASE, artifact);
    console.log(`\n[notarize] submitting ${artifact}`);
    run('xcrun', ['notarytool', 'submit', target, ...credentials, '--wait']);
    run('xcrun', ['stapler', 'staple', target]);
  }
}

console.log('\n[notarize] verifying');
// Gatekeeper assessment of the app itself (run() streams its output).
run('spctl', ['-a', '-vvv', '-t', 'install', APP]);
for (const artifact of artifacts) {
  const result = spawnSync('xcrun', ['stapler', 'validate', path.join(RELEASE, artifact)], {
    encoding: 'utf-8',
  });
  const output = `${result.stdout || ''}${result.stderr || ''}`.trim();
  if (result.status === 0) {
    console.log(`  ok: ${artifact} has a stapled ticket`);
  } else {
    fail(`${artifact} has no stapled ticket:\n${output}`);
  }
}
console.log(
  '[notarize] done — run docs/ACCEPTANCE.md on a Gatekeeper-enabled Mac to confirm first launch'
);
