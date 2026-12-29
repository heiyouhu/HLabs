// Build from the primary web sources and Fusion's shell, never in an installed app.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { checkServerFresh } from '../桌面版/scripts/check-server-fresh.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const web = join(root, '网页版'),
  fusion = join(root, 'HLabs-Fusion'),
  shell = join(fusion, '桌面版'),
  desktop = join(root, '桌面版');
// Fusion owns the assistant entry points. Shared process, IPC and runtime
// code, package metadata and dependencies come from the main checkout.
const fusionEntries = ['main.ts', 'preload.ts'];
const fusionScripts = ['after-pack.cjs', 'make-icon.sh', 'icon-tile.swift'];
const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
const version = json(join(web, 'package.json')).version;
assert.match(version, /^\d+\.\d+\.\d+$/);
const releases = join(homedir(), 'Applications', 'HLabs-Builds');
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
    'HLabs-Fusion/native/Sources',
    'HLabs-Fusion/native/service',
    'HLabs-Fusion/native/Config',
    'HLabs-Fusion/native/Support',
  ])
    visit(dir);
  for (const name of [
    'scripts/build-fusion.mjs',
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
    'HLabs-Fusion/native/Package.swift',
  ])
    hash.update(readFileSync(join(root, name)));
  return hash.digest('hex');
}
const digest = fingerprint();
function verify(output, webRoot) {
  const app = join(output, 'mac-arm64', 'HLabs.app'),
    resources = join(app, 'Contents', 'Resources');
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
  assert.ok(existsSync(join(resources, 'assistant/Jarvis.app/Contents/MacOS/Jarvis')));
  assert.equal(
    execFileSync(
      'plutil',
      [
        '-extract',
        'CFBundleShortVersionString',
        'raw',
        join(resources, 'assistant/Jarvis.app/Contents/Info.plist'),
      ],
      { encoding: 'utf8' },
    ).trim(),
    version,
  );
  assert.ok(existsSync(join(webRoot, 'dist/server.js')));
  run(root, 'codesign', '--verify', '--deep', '--strict', app);
  // Supply a temporary shell root so the existing hash checker inspects only this release.
  const check = mkdtempSync(join(tmpdir(), 'hlabs-audit-'));
  try {
    symlinkSync(output, join(check, 'release'), 'dir');
    assert.equal(checkServerFresh({ desktopRoot: check, webRoot }), 0);
  } finally {
    rmSync(check, { recursive: true, force: true });
  }
}
if (process.argv[2] === '--check') {
  let output;
  if (process.argv[3]) output = resolve(process.argv[3]);
  else {
    const { folder } = json(join(releases, version + '.json'));
    assert.equal(typeof folder, 'string');
    assert.match(folder, /^\d+\.\d+\.\d+-[a-zA-Z0-9]{6}$/);
    assert.ok(folder.startsWith(version + '-'));
    output = join(releases, folder);
  }
  assert.equal(
    json(join(output, 'build.json')).sourceSHA256,
    digest,
    '当前源码与指定发布包的来源不同',
  );
  verify(output, web);
} else {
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
    copy(join(fusion, 'native'), join(work, 'native'), [
      'Package.swift',
      'Sources',
      'Tests',
      'Models',
      'Support',
      'Config',
      'service',
      'scripts',
    ]);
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
    run(d, process.execPath, 'assets/fusion/pack.cjs');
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
    mkdirSync(releases, { recursive: true });
    const output = mkdtempSync(join(releases, version + '-'));
    run(
      d,
      'ditto',
      '--norsrc',
      '--noextattr',
      join(d, 'release/mac-arm64'),
      join(output, 'mac-arm64'),
    );
    verify(output, w);
    writeFileSync(
      join(output, 'build.json'),
      JSON.stringify(
        { version, sourceSHA256: digest, builtAt: new Date().toISOString() },
        null,
        2,
      ) + '\n',
    );
    if (process.argv.includes('--preview')) {
      console.log('预览包验证通过，保留当前发布指针', output);
    } else {
      // Only a verified build is eligible for the same-Mac Jarvis shortcut.
      const pointer = join(releases, version + '.json');
      const temp = pointer + '.' + process.pid;
      writeFileSync(temp, JSON.stringify({ folder: output.slice(releases.length + 1) }), {
        flag: 'wx',
        mode: 0o600,
      });
      renameSync(temp, pointer);
      console.log('验证通过', output);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
