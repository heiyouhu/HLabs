import assert from 'node:assert/strict';
import { cpSync, readFileSync, renameSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

type SyncModule = {
  syncServer: (options: {
    webRoot: string;
    targets: { label: string; serverDir: string }[];
    appBundle?: string;
    allowStale?: boolean;
    resign?: (appBundle: string) => number;
    copy?: (source: string, destination: string, options?: { recursive?: boolean }) => void;
    log?: (message: string) => void;
    error?: (message: string) => void;
  }) => number;
  replaceTree: (
    src: string,
    destination: string,
    hooks?: { rename?: (from: string, to: string) => void }
  ) => { backup: string | null };
  pruneBackups: (serverDir: string) => void;
  resignBundle: (
    appBundle: string,
    spawnImpl?: () => { status: number | null; stdout?: string; stderr?: string }
  ) => number;
};

async function loadSync(): Promise<SyncModule> {
  const href = pathToFileURL(path.join(__dirname, '..', 'scripts', 'sync-server.mjs')).href;
  return (await import(href)) as SyncModule;
}

async function makeRoot(): Promise<{ root: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(path.join(tmpdir(), 'hlabs-sync-'));
  return {
    root,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

async function writeWeb(webRoot: string, serverJs: string): Promise<void> {
  await mkdir(path.join(webRoot, 'dist'), { recursive: true });
  await mkdir(path.join(webRoot, 'public'), { recursive: true });
  await mkdir(path.join(webRoot, 'src'), { recursive: true });
  await writeFile(path.join(webRoot, 'dist', 'server.js'), serverJs);
  await writeFile(path.join(webRoot, 'public', 'index.html'), '<html>new</html>\n');
  await writeFile(path.join(webRoot, 'src', 'app.ts'), 'export {}\n');
}

async function writeServer(serverDir: string, serverJs: string, html: string): Promise<void> {
  await mkdir(path.join(serverDir, 'dist'), { recursive: true });
  await mkdir(path.join(serverDir, 'public'), { recursive: true });
  await writeFile(path.join(serverDir, 'dist', 'server.js'), serverJs);
  await writeFile(path.join(serverDir, 'public', 'index.html'), html);
}

test('dev runtime updates when the packaged app directory is missing', async () => {
  const { root, cleanup } = await makeRoot();
  try {
    const webRoot = path.join(root, 'web');
    const devServer = path.join(root, '.runtime', 'server');
    const missingApp = path.join(
      root,
      'release',
      'HLabs.app',
      'Contents',
      'Resources',
      'runtime',
      'server'
    );
    await writeWeb(webRoot, 'console.log("new")\n');
    await writeServer(devServer, 'console.log("old")\n', '<html>old</html>\n');
    const sync = await loadSync();
    assert.doesNotThrow(() => sync.pruneBackups(missingApp));

    let resigns = 0;
    const code = sync.syncServer({
      webRoot,
      allowStale: true,
      appBundle: path.join(root, 'release', 'HLabs.app'),
      targets: [
        { label: '打包应用', serverDir: missingApp },
        { label: '开发 runtime', serverDir: devServer },
      ],
      resign: () => {
        resigns += 1;
        return 1;
      },
    });

    assert.equal(code, 0);
    assert.equal(resigns, 0);
    assert.equal(
      await readFile(path.join(devServer, 'dist', 'server.js'), 'utf-8'),
      'console.log("new")\n'
    );
    assert.equal(
      await readFile(path.join(devServer, 'public', 'index.html'), 'utf-8'),
      '<html>new</html>\n'
    );
  } finally {
    await cleanup();
  }
});

test('a thrown copy leaves the original dist in place and fails the sync', async () => {
  const { root, cleanup } = await makeRoot();
  try {
    const webRoot = path.join(root, 'web');
    const devServer = path.join(root, '.runtime', 'server');
    await writeWeb(webRoot, 'console.log("new")\n');
    await writeServer(devServer, 'console.log("old")\n', '<html>old</html>\n');
    const sync = await loadSync();
    const logs: string[] = [];
    let resigns = 0;
    const code = sync.syncServer({
      webRoot,
      allowStale: true,
      appBundle: path.join(root, 'HLabs.app'),
      targets: [{ label: '开发 runtime', serverDir: devServer }],
      log: (message) => logs.push(message),
      error: (message) => logs.push(message),
      resign: () => {
        resigns += 1;
        return 0;
      },
      copy: (source, destination, options) => {
        if (path.basename(source) === 'public') throw new Error('copy failed');
        cpSync(source, destination, options);
      },
    });

    assert.notEqual(code, 0);
    assert.equal(resigns, 0);
    assert.equal(
      logs.some((line) => line.includes('完成')),
      false
    );
    assert.equal(
      await readFile(path.join(devServer, 'dist', 'server.js'), 'utf-8'),
      'console.log("old")\n'
    );
    assert.equal(
      await readFile(path.join(devServer, 'public', 'index.html'), 'utf-8'),
      '<html>old</html>\n'
    );
  } finally {
    await cleanup();
  }
});

test('replaceTree restores the backup when rename into place throws', async () => {
  const { root, cleanup } = await makeRoot();
  try {
    const src = path.join(root, 'dist');
    const destination = path.join(root, 'server', 'dist');
    await mkdir(src, { recursive: true });
    await mkdir(destination, { recursive: true });
    await writeFile(path.join(src, 'server.js'), 'new');
    await writeFile(path.join(destination, 'server.js'), 'old');
    const sync = await loadSync();
    let calls = 0;
    assert.throws(
      () =>
        sync.replaceTree(src, destination, {
          rename: (from, to) => {
            calls += 1;
            if (calls === 2) throw new Error('rename into place failed');
            renameSync(from, to);
          },
        }),
      /rename into place failed/
    );
    assert.equal(await readFile(path.join(destination, 'server.js'), 'utf-8'), 'old');
    const names = await readdir(path.dirname(destination));
    assert.equal(
      names.some((name) => name.includes('.incoming-')),
      false
    );
  } finally {
    await cleanup();
  }
});

test('a failed resign is a failed sync', async () => {
  const { root, cleanup } = await makeRoot();
  try {
    const webRoot = path.join(root, 'web');
    const devServer = path.join(root, '.runtime', 'server');
    const appBundle = path.join(root, 'HLabs.app');
    await writeWeb(webRoot, 'console.log("new")\n');
    await writeServer(devServer, 'console.log("old")\n', '<html>old</html>\n');
    await mkdir(appBundle, { recursive: true });
    const sync = await loadSync();
    const logs: string[] = [];
    let resigns = 0;
    const code = sync.syncServer({
      webRoot,
      allowStale: true,
      appBundle,
      targets: [{ label: '开发 runtime', serverDir: devServer }],
      log: (message) => logs.push(message),
      error: (message) => logs.push(message),
      resign: () => {
        resigns += 1;
        return 3;
      },
    });

    assert.notEqual(code, 0);
    assert.equal(
      resigns,
      2,
      'the failed resign is followed by one re-sign of the rolled-back bundle'
    );
    assert.equal(
      logs.some((line) => line.includes('完成')),
      false
    );
    assert.equal(
      await readFile(path.join(devServer, 'dist', 'server.js'), 'utf-8'),
      'console.log("old")\n'
    );
    assert.equal(
      await readFile(path.join(devServer, 'public', 'index.html'), 'utf-8'),
      '<html>old</html>\n'
    );
  } finally {
    await cleanup();
  }
});

test('a rollback after resign failure re-signs the restored bundle content', async () => {
  const { root, cleanup } = await makeRoot();
  try {
    const webRoot = path.join(root, 'web');
    const devServer = path.join(root, '.runtime', 'server');
    const appBundle = path.join(root, 'HLabs.app');
    await writeWeb(webRoot, 'console.log("new")\n');
    await writeServer(devServer, 'console.log("old")\n', '<html>old</html>\n');
    await mkdir(appBundle, { recursive: true });
    const sync = await loadSync();
    const logged: string[] = [];
    const signedContent: string[] = [];
    const code = sync.syncServer({
      webRoot,
      allowStale: true,
      appBundle,
      targets: [{ label: '开发 runtime', serverDir: devServer }],
      log: (message) => logged.push(message),
      error: (message) => logged.push(message),
      resign: () => {
        signedContent.push(readFileSync(path.join(devServer, 'dist', 'server.js'), 'utf-8'));
        // The first (post-stage) sign fails; the second one seals the restored tree.
        return signedContent.length === 1 ? 3 : 0;
      },
    });

    assert.equal(code, 3, 'the sync still fails even though the rollback re-sign succeeded');
    assert.deepEqual(signedContent, ['console.log("new")\n', 'console.log("old")\n']);
    assert.equal(
      logged.some((line) => line.includes('重新签名应用包')),
      true,
      'the rollback re-sign must be visible in the log'
    );
    assert.equal(
      await readFile(path.join(devServer, 'dist', 'server.js'), 'utf-8'),
      'console.log("old")\n'
    );
  } finally {
    await cleanup();
  }
});

test('a failed resign removes destinations that did not exist before the sync', async () => {
  const { root, cleanup } = await makeRoot();
  try {
    const webRoot = path.join(root, 'web');
    const devServer = path.join(root, '.runtime', 'server');
    const appBundle = path.join(root, 'HLabs.app');
    await writeWeb(webRoot, 'console.log("new")\n');
    await writeServer(devServer, 'console.log("old")\n', '<html>old</html>\n');
    await rm(path.join(devServer, 'public'), { recursive: true });
    await mkdir(appBundle, { recursive: true });
    const sync = await loadSync();
    const code = sync.syncServer({
      webRoot,
      allowStale: true,
      appBundle,
      targets: [{ label: '开发 runtime', serverDir: devServer }],
      log: () => undefined,
      error: () => undefined,
      resign: () => 1,
    });
    assert.equal(code, 1);
    assert.equal(
      await readFile(path.join(devServer, 'dist', 'server.js'), 'utf-8'),
      'console.log("old")\n'
    );
    await assert.rejects(readFile(path.join(devServer, 'public', 'index.html')), /ENOENT/);
    const leftovers = (await readdir(devServer)).filter((name) =>
      /(?:\.bak-|\.incoming-|\.rollback-)/.test(name)
    );
    assert.deepEqual(leftovers, []);
  } finally {
    await cleanup();
  }
});

test('resignBundle reports failure when codesign or strict verify fails', async () => {
  const sync = await loadSync();
  const signFailed = sync.resignBundle('/tmp/HLabs-not-signed.app', () => ({ status: 1 }));
  assert.notEqual(signFailed, 0);

  let calls = 0;
  const verifyFailed = sync.resignBundle('/tmp/HLabs-not-signed.app', () => {
    calls += 1;
    if (calls === 1) return { status: 0 };
    return { status: 2, stdout: '', stderr: 'code object is not signed at all' };
  });
  assert.notEqual(verifyFailed, 0);
  assert.equal(calls, 2);
});
