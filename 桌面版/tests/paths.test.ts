import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { resolveRuntimePaths, WEB_DIR_NAME } from '../electron/paths';

test('packaged layout resolves under Contents/Resources/runtime', () => {
  const paths = resolveRuntimePaths({
    isPackaged: true,
    resourcesPath: '/Applications/HLabs.app/Contents/Resources',
    desktopRoot: '/does/not/matter',
  });
  assert.equal(paths.isPackaged, true);
  assert.equal(paths.nodeBin, '/Applications/HLabs.app/Contents/Resources/runtime/node/bin/node');
  assert.equal(
    paths.serverEntry,
    '/Applications/HLabs.app/Contents/Resources/runtime/server/dist/server.js'
  );
  assert.equal(paths.serverCwd, '/Applications/HLabs.app/Contents/Resources/runtime/server');
  assert.equal(
    paths.dshBin,
    '/Applications/HLabs.app/Contents/Resources/runtime/dsh/apps/cli/lib/bin.js'
  );
  assert.equal(paths.splashHtml, '/does/not/matter/assets/splash.html');
});

test('dev layout points at 网页版/ and falls back to the PATH node', () => {
  const paths = resolveRuntimePaths({
    isPackaged: false,
    resourcesPath: '/unused',
    desktopRoot: '/repo/HLabs/桌面版',
    fileExists: () => false,
  });
  const webRoot = path.resolve('/repo/HLabs/桌面版', '..', WEB_DIR_NAME);
  assert.equal(paths.nodeBin, 'node');
  assert.equal(paths.serverEntry, path.join(webRoot, 'dist', 'server.js'));
  assert.equal(paths.serverCwd, webRoot);
  assert.equal(paths.dshBin, path.join(webRoot, 'dsh', 'apps', 'cli', 'lib', 'bin.js'));
});

test('dev layout prefers a staged runtime Node when present', () => {
  const staged = path.join('/repo/HLabs/桌面版', '.runtime', 'node', 'bin', 'node');
  const paths = resolveRuntimePaths({
    isPackaged: false,
    resourcesPath: '/unused',
    desktopRoot: '/repo/HLabs/桌面版',
    fileExists: (file) => file === staged,
  });
  assert.equal(paths.nodeBin, staged);
});
