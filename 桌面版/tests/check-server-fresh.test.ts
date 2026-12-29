import assert from 'node:assert/strict';
import { utimesSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

type FreshModule = {
  checkServerFresh: (options: {
    desktopRoot: string;
    webRoot: string;
    log?: (message: string) => void;
    error?: (message: string) => void;
  }) => number;
};

async function loadFresh(): Promise<FreshModule> {
  const href = pathToFileURL(path.join(__dirname, '..', 'scripts', 'check-server-fresh.mjs')).href;
  return (await import(href)) as FreshModule;
}

const older = new Date('2020-01-01T00:00:00Z');
const built = new Date('2024-01-01T00:00:00Z');
const newer = new Date('2024-06-01T00:00:00Z');

async function writeTree(dir: string, serverJs: string): Promise<void> {
  await mkdir(path.join(dir, 'dist'), { recursive: true });
  await mkdir(path.join(dir, 'public'), { recursive: true });
  await writeFile(path.join(dir, 'dist', 'server.js'), serverJs);
  await writeFile(path.join(dir, 'public', 'index.html'), '<html>ok</html>\n');
}

function stamp(file: string, when: Date): void {
  utimesSync(file, when, when);
}

async function run(
  desktopRoot: string,
  webRoot: string
): Promise<{ code: number; errors: string[] }> {
  const fresh = await loadFresh();
  const errors: string[] = [];
  const code = fresh.checkServerFresh({
    desktopRoot,
    webRoot,
    log: () => undefined,
    error: (message) => errors.push(message),
  });
  return { code, errors };
}

test('a staged runtime with no source dist fails', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'hlabs-fresh-'));
  try {
    const desktopRoot = path.join(root, 'desktop');
    const webRoot = path.join(root, 'web');
    await mkdir(path.join(desktopRoot, '.runtime', 'server', 'dist'), { recursive: true });
    await writeFile(path.join(desktopRoot, '.runtime', 'server', 'dist', 'server.js'), 'staged\n');
    const { code, errors } = await run(desktopRoot, webRoot);
    assert.equal(code, 1);
    assert.match(errors.join('\n'), /dist/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('nothing staged and no dist is not a failure', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'hlabs-fresh-'));
  try {
    const { code } = await run(path.join(root, 'desktop'), path.join(root, 'web'));
    assert.equal(code, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('src newer than dist/server.js fails even when the staged bytes match', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'hlabs-fresh-'));
  try {
    const desktopRoot = path.join(root, 'desktop');
    const webRoot = path.join(root, 'web');
    const staged = path.join(desktopRoot, '.runtime', 'server');
    await writeTree(webRoot, 'console.log("same")\n');
    await writeTree(staged, 'console.log("same")\n');
    await mkdir(path.join(webRoot, 'src'), { recursive: true });
    const srcFile = path.join(webRoot, 'src', 'app.ts');
    await writeFile(srcFile, 'export {}\n');
    stamp(path.join(webRoot, 'dist', 'server.js'), built);
    stamp(srcFile, newer);
    const { code, errors } = await run(desktopRoot, webRoot);
    assert.equal(code, 1);
    assert.match(errors.join('\n'), /src/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a matching stage is fresh even when the copy mtime differs from the source', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'hlabs-fresh-'));
  try {
    const desktopRoot = path.join(root, 'desktop');
    const webRoot = path.join(root, 'web');
    const staged = path.join(desktopRoot, '.runtime', 'server');
    const body = 'console.log("same")\n';
    await writeTree(webRoot, body);
    await writeTree(staged, body);
    await mkdir(path.join(webRoot, 'src'), { recursive: true });
    const srcFile = path.join(webRoot, 'src', 'app.ts');
    await writeFile(srcFile, 'export {}\n');
    stamp(path.join(webRoot, 'dist', 'server.js'), built);
    stamp(srcFile, older);
    // A copy can carry a different mtime than dist/server.js. That must not fail.
    stamp(path.join(staged, 'dist', 'server.js'), newer);
    stamp(path.join(staged, 'public', 'index.html'), older);
    const { code } = await run(desktopRoot, webRoot);
    assert.equal(code, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('content drift still fails when src is not newer than dist', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'hlabs-fresh-'));
  try {
    const desktopRoot = path.join(root, 'desktop');
    const webRoot = path.join(root, 'web');
    const staged = path.join(desktopRoot, '.runtime', 'server');
    await writeTree(webRoot, 'console.log("source")\n');
    await writeTree(staged, 'console.log("staged")\n');
    await mkdir(path.join(webRoot, 'src'), { recursive: true });
    const srcFile = path.join(webRoot, 'src', 'app.ts');
    await writeFile(srcFile, 'export {}\n');
    stamp(path.join(webRoot, 'dist', 'server.js'), built);
    stamp(srcFile, older);
    const { code, errors } = await run(desktopRoot, webRoot);
    assert.equal(code, 1);
    assert.match(errors.join('\n'), /内容不同/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a staged runtime with public/ deleted from source fails rather than skipping', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'hlabs-fresh-public-'));
  try {
    const desktopRoot = path.join(root, 'desktop');
    const webRoot = path.join(root, 'web');
    await writeTree(webRoot, 'console.log("same")\n');
    await writeTree(path.join(desktopRoot, '.runtime', 'server'), 'console.log("same")\n');
    await rm(path.join(webRoot, 'public'), { recursive: true });
    const { code, errors } = await run(desktopRoot, webRoot);
    assert.equal(code, 1);
    assert.match(errors.join('\n'), /public/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
