// One Launch Services location for every local build, independent of package version.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const installedApp = join(homedir(), 'Applications', 'HLabs.app');

function bundleIdentity(app) {
  return execFileSync('/usr/bin/plutil', [
    '-extract', 'CFBundleIdentifier', 'raw', join(app, 'Contents/Info.plist'),
  ], { encoding: 'utf8' }).trim();
}

export const receipt = 'Contents/Resources/hlabs-build.json';

export function localIdentity() {
  const cert = execFileSync('/usr/bin/security', [
    'find-certificate', '-c', 'HLabs Local Code Signing', '-Z',
    join(homedir(), 'Library/Keychains/login.keychain-db'),
  ], { encoding: 'utf8' });
  return cert.match(/^SHA-1 hash: ([A-F0-9]{40})$/mi)?.[1];
}

export function checkBundle(app, signer) {
  assert.match(signer, /^[a-f0-9]{40}$/i, '缺少 HLabs 本机签名身份');
  assert(lstatSync(app).isDirectory(), '安装位置必须是实际应用目录');
  const id = 'com.hlabs.desktop';
  assert.equal(bundleIdentity(app), id);
  const requirement = `identifier "${id}" and certificate leaf = H"${signer}"`;
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', '-R=' + requirement, app]);
}

export function installVerified(candidate, signer, destination = installedApp) {
  checkBundle(candidate, signer);
  mkdirSync(dirname(destination), { recursive: true });
  if (!existsSync(destination)) {
    renameSync(candidate, destination);
    return;
  }
  checkBundle(destination, signer);
  const running = execFileSync('/bin/ps', ['-axo', 'comm='], { encoding: 'utf8' });
  assert(!running.split('\n').some((file) => file.trim().startsWith(destination + '/')),
    '请先退出正在运行的 HLabs，再更新。当前安装未改动。');
  // Darwin swaps both directory entries in a single operation. The old bundle
  // returns to the temporary build directory and is removed with it.
  execFileSync('/usr/bin/swift', ['-e', `
    import Darwin
    if renamex_np(CommandLine.arguments[1], CommandLine.arguments[2], UInt32(RENAME_SWAP)) != 0 {
        perror("HLabs installation")
        exit(1)
    }
  `, candidate, destination]);
}
