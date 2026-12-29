import assert from 'node:assert/strict';
import { existsSync, lstatSync, renameSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

type RuntimeModule = {
  discardCorruptNodeCache: (files: { archive?: string; sums?: string }) => string[];
  cleanExcludedSdkLinks: (dir: string) => string[];
  publishRuntimeDirectory: (
    staging: string,
    runtime: string,
    hooks?: { rename?: (from: string, to: string) => void }
  ) => void;
};

async function loadRuntime(): Promise<RuntimeModule> {
  const href = pathToFileURL(path.join(__dirname, '..', 'scripts', 'prepare-runtime.mjs')).href;
  return (await import(href)) as RuntimeModule;
}

test('discardCorruptNodeCache removes the archive and the checksum file', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hlabs-node-cache-'));
  try {
    const archive = path.join(dir, 'node.tar.gz');
    const sums = path.join(dir, 'SHASUMS256.txt');
    const keep = path.join(dir, 'keep.txt');
    await writeFile(archive, 'not a node tarball');
    await writeFile(sums, 'not a checksum');
    await writeFile(keep, 'keep');

    const runtime = await loadRuntime();
    const removed = runtime.discardCorruptNodeCache({ archive, sums });
    assert.equal(existsSync(archive), false);
    assert.equal(existsSync(sums), false);
    assert.equal(existsSync(keep), true);
    assert.deepEqual([...removed].sort(), [archive, sums].sort());
    assert.deepEqual(runtime.discardCorruptNodeCache({ archive, sums }), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('publishRuntimeDirectory atomically replaces the runtime and drops stale files', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hlabs-publish-'));
  try {
    const runtime = path.join(dir, '.runtime');
    const staging = path.join(dir, '.cache', 'staging');
    await mkdir(runtime, { recursive: true });
    await mkdir(staging, { recursive: true });
    await writeFile(path.join(runtime, 'stale.txt'), 'old');
    await writeFile(path.join(runtime, 'versions.json'), 'old-version');
    await writeFile(path.join(staging, 'versions.json'), 'new-version');

    const mod = await loadRuntime();
    mod.publishRuntimeDirectory(staging, runtime);
    assert.equal(existsSync(path.join(runtime, 'stale.txt')), false);
    assert.equal(await readFile(path.join(runtime, 'versions.json'), 'utf-8'), 'new-version');
    assert.equal(existsSync(`${staging}.previous`), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('publishRuntimeDirectory restores the previous runtime when publishing fails', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hlabs-publish-fail-'));
  try {
    const runtime = path.join(dir, '.runtime');
    const staging = path.join(dir, '.cache', 'staging');
    await mkdir(runtime, { recursive: true });
    await mkdir(staging, { recursive: true });
    await writeFile(path.join(runtime, 'versions.json'), 'old-version');
    await writeFile(path.join(staging, 'versions.json'), 'new-version');

    let calls = 0;
    const mod = await loadRuntime();
    assert.throws(() =>
      mod.publishRuntimeDirectory(staging, runtime, {
        rename: (from, to) => {
          calls += 1;
          if (calls === 2) throw new Error('injected publish failure');
          renameSync(from, to);
        },
      })
    );
    assert.equal(await readFile(path.join(runtime, 'versions.json'), 'utf-8'), 'old-version');
    assert.equal(existsSync(`${staging}.previous`), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('cleanExcludedSdkLinks removes only dangling excluded SDK links and keeps relative links verbatim', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hlabs-links-'));
  try {
    const nested = path.join(dir, 'node_modules', '.bin');
    await mkdir(nested, { recursive: true });
    await writeFile(path.join(dir, 'real.js'), 'export {};\n');
    await symlink('../real.js', path.join(nested, 'good'));
    await symlink(
      '../../.pnpm/@openai+codex@1.0/node_modules/@openai/codex/bin.js',
      path.join(nested, 'codex')
    );
    await symlink('../.pnpm/@anthropic-ai+claude-agent-sdk-linux-x64', path.join(nested, 'claude'));
    await symlink('../does-not-exist.js', path.join(nested, 'unrelated-broken'));

    const mod = await loadRuntime();
    const removed = mod.cleanExcludedSdkLinks(dir);
    const entryExists = (file: string): boolean => {
      try {
        lstatSync(file);
        return true;
      } catch {
        return false;
      }
    };
    assert.equal(removed.length, 2);
    assert.equal(entryExists(path.join(nested, 'codex')), false);
    assert.equal(entryExists(path.join(nested, 'claude')), false);
    assert.equal(entryExists(path.join(nested, 'good')), true);
    assert.equal(entryExists(path.join(nested, 'unrelated-broken')), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
