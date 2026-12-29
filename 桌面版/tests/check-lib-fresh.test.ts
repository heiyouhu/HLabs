import assert from 'node:assert/strict';
import { utimesSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

type LibModule = {
  checkLibFresh: (options: {
    desktopRoot: string;
    log?: (message: string) => void;
    error?: (message: string) => void;
  }) => number;
};

const older = new Date('2024-01-01T00:00:00Z');
const built = new Date('2024-06-01T00:00:00Z');

async function loadModule(): Promise<LibModule> {
  const href = pathToFileURL(path.join(__dirname, '..', 'scripts', 'check-lib-fresh.mjs')).href;
  return (await import(href)) as LibModule;
}

async function fixtureFiles(root: string): Promise<string> {
  const desktopRoot = path.join(root, 'desktop');
  await mkdir(path.join(desktopRoot, 'electron'), { recursive: true });
  await mkdir(path.join(desktopRoot, 'lib'), { recursive: true });
  await writeFile(path.join(desktopRoot, 'electron', 'main.ts'), 'export {};\n');
  await writeFile(path.join(desktopRoot, 'lib', 'main.js'), 'export {};\n');
  utimesSync(path.join(desktopRoot, 'electron', 'main.ts'), older, older);
  utimesSync(path.join(desktopRoot, 'lib', 'main.js'), built, built);
  return desktopRoot;
}

async function run(desktopRoot: string): Promise<{ code: number; errors: string[] }> {
  const mod = await loadModule();
  const errors: string[] = [];
  const code = mod.checkLibFresh({
    desktopRoot,
    log: () => undefined,
    error: (message) => errors.push(message),
  });
  return { code, errors };
}

test('clean matching lib tree passes and missing lib skips', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'hlabs-lib-fresh-'));
  try {
    assert.equal((await run(path.join(root, 'unbuilt'))).code, 0);
    const desktopRoot = await fixtureFiles(root);
    assert.equal((await run(desktopRoot)).code, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('orphan compiled JS from a deleted TypeScript source fails', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'hlabs-lib-orphan-'));
  try {
    const desktopRoot = await fixtureFiles(root);
    const orphan = path.join(desktopRoot, 'lib', 'removed-feature.js');
    await writeFile(orphan, 'stale\n');
    utimesSync(orphan, older, older);
    const result = await run(desktopRoot);
    assert.equal(result.code, 1);
    assert.match(result.errors.join('\n'), /removed-feature\.js/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('missing compiled output or newer source fails', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'hlabs-lib-missing-'));
  try {
    const desktopRoot = await fixtureFiles(root);
    await writeFile(path.join(desktopRoot, 'electron', 'extra.ts'), 'export {};\n');
    utimesSync(path.join(desktopRoot, 'electron', 'extra.ts'), older, older);
    assert.equal((await run(desktopRoot)).code, 1);
    await rm(path.join(desktopRoot, 'electron', 'extra.ts'));
    utimesSync(
      path.join(desktopRoot, 'electron', 'main.ts'),
      new Date('2025-01-01'),
      new Date('2025-01-01')
    );
    assert.equal((await run(desktopRoot)).code, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
