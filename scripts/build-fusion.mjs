// Build from the primary web sources and Fusion's shell, never in an installed app.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { installedApp, installVerified, checkBundle, localIdentity, receipt } from './install-fusion.mjs';
import { checkServerFresh } from '../桌面版/scripts/check-server-fresh.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const web = join(root, '网页版'),
  fusion = join(root, 'HLabs-Fusion'),
  shell = join(fusion, '桌面版'),
  desktop = join(root, '桌面版');
// Fusion owns the task center and desktop navigation. Shared process, IPC and runtime
// code, package metadata and dependencies come from the main checkout.
const fusionEntries = ['main.ts', 'preload.ts'];
const fusionScripts = ['after-pack.cjs', 'make-icon.sh', 'icon-tile.swift'];
const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
const version = json(join(web, 'package.json')).version;
assert.match(version, /^\d+\.\d+\.\d+$/);
for (const dir of [web, desktop]) {
  const lock = json(join(dir, 'package-lock.json'));
  for (const v of [
    json(join(dir, 'package.json')).version,
    lock.version,
    lock.packages[''].version,
  ])
    assert.equal(v, version, '请统一 ' + dir + ' 的版本与锁文件');
}
function run(cwd, bin, ...args) {
  execFileSync(bin, args, { cwd, stdio: 'inherit' });
}
function fingerprint() {
  const hash = createHash('sha256');
  function visit(name) {
    const full = join(root, name);
    const entries = readdirSync(full, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name, 'en'),
    );
    for (const item of entries) {
      if (['.DS_Store', '__pycache__', 'local.json'].includes(item.name)) continue;
      const rel = join(name, item.name);
      if (item.isDirectory()) visit(rel);
      else if (item.isFile()) hash.update(rel).update(readFileSync(join(root, rel)));
    }
  }
  for (const dir of [
    '网页版/src',
    '网页版/public',
    '桌面版/electron',
    'HLabs-Fusion/桌面版/assets',
    '桌面版/scripts',
    'HLabs-Fusion/桌面版/build',
  ])
    visit(dir);
  for (const name of [
    'scripts/build-fusion.mjs',
    'scripts/install-fusion.mjs',
    ...fusionEntries.map((name) => 'HLabs-Fusion/桌面版/electron/' + name),
    ...fusionScripts.map((name) => 'HLabs-Fusion/桌面版/scripts/' + name),
    '网页版/package.json',
    '网页版/package-lock.json',
    '网页版/DSH_PROVENANCE.txt',
    '桌面版/package.json',
    '桌面版/package-lock.json',
    '桌面版/tsconfig.json',
    '网页版/tsconfig.json',
    'HLabs-Fusion/桌面版/electron-builder.yml',
  ])
    hash.update(readFileSync(join(root, name)));
  return hash.digest('hex');
}
const digest = fingerprint();
function verify(app, webRoot) {
  checkBundle(app, json(join(app, receipt)).identity);
  assert.equal(json(join(app, receipt)).sourceSHA256, digest, '应用和当前源码不一致');
  const resources = join(app, 'Contents', 'Resources');
  const runtime = join(resources, 'runtime');
  const metadata = json(join(runtime, 'versions.json'));
  assert.equal(metadata.hlabsVersion, version);
  const node = join(runtime, 'node/bin/node');
  assert.equal(execFileSync(node, ['--version'], { encoding: 'utf8' }).trim(), 'v' + metadata.node);
  if (metadata.sharedNode)
    assert.equal(realpathSync(node), realpathSync(join(runtime, 'dsh/node/bin/node')));
  assert.equal(json(join(runtime, 'server/package.json')).version, version);
  assert.equal(
    execFileSync(
      'plutil',
      ['-extract', 'CFBundleShortVersionString', 'raw', join(app, 'Contents/Info.plist')],
      { encoding: 'utf8' },
    ).trim(),
    version,
  );
  assert.ok(!existsSync(join(resources, 'assistant')), '不应包含旧的本机助手组件');
  assert.ok(existsSync(join(webRoot, 'dist/server.js')));
  // Inspect only this release, even when an older build is installed.
  const check = mkdtempSync(join(tmpdir(), 'hlabs-audit-'));
  try {
    const arch = join(check, 'release/mac-arm64');
    mkdirSync(arch, { recursive: true });
    symlinkSync(app, join(arch, 'HLabs.app'), 'dir');
    assert.equal(checkServerFresh({ desktopRoot: check, webRoot }), 0);
  } finally {
    rmSync(check, { recursive: true, force: true });
  }
}
const preview = process.argv.includes('--preview');
const identity = process.env.HLABS_SIGN_IDENTITY?.trim() || '';
const installedReceipt = join(installedApp, receipt);
const previous = existsSync(installedReceipt) ? json(installedReceipt) : null;
if (process.argv[2] === '--check') {
  verify(process.argv[3] ? resolve(process.argv[3]) : installedApp, web);
} else if (!preview && previous?.sourceSHA256 === digest && (!identity || previous.identity === identity)) {
  checkBundle(installedApp, previous.identity);
  console.log('代码没有变化，保留当前应用和签名。');
} else {
  const signer = previous?.identity || identity || localIdentity();
  assert.match(signer, /^[a-f0-9]{40}$/i, '缺少 HLabs 本机代码签名证书');
  if (identity) assert.equal(identity, signer, '禁止在更新过程中更换原签名身份');
  assert.equal(process.platform, 'darwin');
  assert.equal(process.arch, 'arm64');
  const work = mkdtempSync(join(tmpdir(), 'hlabs-package-'));
  const w = join(work, '网页版'),
    d = join(work, '桌面版');
  try {
    function copy(source, target, names) {
      mkdirSync(target, { recursive: true });
      run(
        source,
        'rsync',
        '-a',
        '--exclude=.DS_Store',
        '--exclude=__pycache__',
        '--exclude=local.json',
        ...names,
        target + '/',
      );
    }
    copy(web, w, ['src', 'public', 'tsconfig.json', 'package.json', 'package-lock.json']);
    copy(desktop, d, ['electron', 'scripts', 'tsconfig.json', 'package.json', 'package-lock.json']);
    copy(join(shell, 'electron'), join(d, 'electron'), fusionEntries);
    copy(join(shell, 'scripts'), join(d, 'scripts'), fusionScripts);
    copy(shell, d, ['assets', 'build', 'electron-builder.yml']);
    for (const [src, dest] of [
      [web, w],
      [desktop, d],
    ])
      symlinkSync(join(src, 'node_modules'), join(dest, 'node_modules'), 'dir');
    symlinkSync(join(web, 'dsh'), join(w, 'dsh'), 'dir');
    if (existsSync(join(desktop, '.cache'))) {
      const files = readdirSync(join(desktop, '.cache')).filter((name) =>
        name.startsWith('node-v'),
      );
      if (files.length) copy(join(desktop, '.cache'), join(d, '.cache'), files);
    }
    run(d, 'npm', 'run', 'stage');
    run(d, 'npm', 'run', 'build');
    run(d, 'npm', 'run', 'check:lib-fresh');
    assert.equal(checkServerFresh({ desktopRoot: d, webRoot: w }), 0);
    run(d, 'npm', 'run', 'smoke');
    run(
      d,
      join(d, 'node_modules/.bin/electron-builder'),
      '--mac',
      '--arm64',
      '--dir',
      '-c.electronDist=' + join(desktop, 'node_modules/electron/dist'),
    );
    assert.equal(fingerprint(), digest, '打包期间源码发生变化');
    const app = join(d, 'release/mac-arm64/HLabs.app');
    const metadata = { version, sourceSHA256: digest, identity: signer };
    writeFileSync(join(app, receipt), JSON.stringify(metadata) + '\n');
    run(d, 'codesign', '--force', '--sign', signer, '--identifier', 'com.hlabs.desktop', '--timestamp=none', app);
    verify(app, w);
    if (preview) {
      console.log('预览验证完成，未安装临时副本。');
    } else {
      installVerified(app, signer);
      console.log('已安装', installedApp);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
