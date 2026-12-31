import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { checkBundle, installVerified, localIdentity } from '../../scripts/install-fusion.mjs';

// Explicit local integration test only. Neither fixture is registered or launched.
test('a signed update keeps one path and the same signing identity', {
  skip: process.platform !== 'darwin' || process.env.HLABS_TEST_LOCAL_SIGNING !== '1',
}, (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'hlabs-install-test-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const signer = localIdentity();
  const app = join(temp, 'Applications/HLabs.app');
  function candidate(version) {
    const root = join(temp, version, 'HLabs.app');
    for (const [dir, name, id] of [
      [root, 'HLabs', 'com.hlabs.desktop'],
    ]) {
      const contents = join(dir, 'Contents');
      mkdirSync(join(contents, 'MacOS'), { recursive: true });
      writeFileSync(join(contents, 'Info.plist'), `<?xml version="1.0"?>
        <plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${id}</string>
        <key>CFBundleExecutable</key><string>${name}</string>
        <key>CFBundlePackageType</key><string>APPL</string>
        <key>CFBundleVersion</key><string>${version}</string></dict></plist>`);
      writeFileSync(join(contents, 'MacOS', name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      execFileSync('codesign', ['--sign', signer, '--timestamp=none', dir]);
    }
    return root;
  }
  installVerified(candidate('1'), signer, app);
  const next = candidate('2');
  assert.throws(() => installVerified(next, '0'.repeat(40), app));
  assert.match(readFileSync(join(app, 'Contents/Info.plist'), 'utf8'), /<string>1<\/string>/);
  installVerified(next, signer, app);
  checkBundle(app, signer);
  assert.deepEqual(readdirSync(join(temp, 'Applications')), ['HLabs.app']);
  assert.match(readFileSync(join(app, 'Contents/Info.plist'), 'utf8'), /<string>2<\/string>/);
});
