/** Chat-mode local knowledge base: folder browsing, text indexing, retrieval, and HTTP routes. */

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createApp } from '../src/app.js';
import {
  KnowledgeBaseError,
  chunkKnowledgeBaseText,
  clearKnowledgeBaseIndexCache,
  listKnowledgeBaseDirectories,
  retrieveKnowledgeBase,
  tokenizeForKnowledgeBase,
} from '../src/services/knowledge-base.js';

async function makeKnowledgeFolder(t: TestContext): Promise<{ root: string; outside: string }> {
  const base = await mkdtemp(path.join(tmpdir(), 'hlabs-chat-kb-'));
  const outside = await mkdtemp(path.join(tmpdir(), 'hlabs-chat-kb-outside-'));
  t.after(async () => {
    clearKnowledgeBaseIndexCache();
    await rm(base, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });
  const root = await realpath(base);
  await mkdir(path.join(root, 'notes'), { recursive: true });
  await mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true });
  await mkdir(path.join(root, '.hidden'), { recursive: true });
  await writeFile(
    path.join(root, 'handbook.md'),
    '# Field Handbook\n\nThe launch code is marigold-427 and the vault opens at dawn.',
    'utf8'
  );
  await writeFile(
    path.join(root, 'notes', '报销.md'),
    '# 差旅报销\n\n报销需要提交发票原件、行程单和审批截图。\n\n提交后三个工作日到账。',
    'utf8'
  );
  await writeFile(path.join(root, 'cookbook.txt'), 'Soup needs salt and a slow simmer.', 'utf8');
  await writeFile(
    path.join(root, 'node_modules', 'pkg', 'readme.md'),
    'marigold secret from dependencies',
    'utf8'
  );
  await writeFile(path.join(root, '.hidden', 'secret.md'), 'marigold hidden secret', 'utf8');
  await writeFile(path.join(root, '.env'), 'MARIGOLD_SECRET=do-not-index', 'utf8');
  await writeFile(path.join(root, 'binary.txt'), Buffer.from([0, 1, 2, 3, 0, 255]));
  await writeFile(path.join(root, 'paper.pdf'), 'not really pdf but unsupported extension', 'utf8');
  await writeFile(path.join(outside, 'outside.md'), 'marigold outside the folder', 'utf8');
  await symlink(path.join(outside, 'outside.md'), path.join(root, 'escape.md'));
  await symlink(outside, path.join(root, 'escape-dir'));
  return { root, outside };
}

test('knowledge-base directories list only folders and reject bad paths', async (t) => {
  const { root } = await makeKnowledgeFolder(t);
  const listing = await listKnowledgeBaseDirectories(undefined, { home: root });
  assert.equal(listing.path, root);
  assert.equal(listing.home, root);
  const names = listing.directories.map((entry) => entry.name).sort();
  assert.deepEqual(names, ['.hidden', 'escape-dir', 'node_modules', 'notes']);
  assert.equal(listing.directories.find((entry) => entry.name === '.hidden')?.hidden, true);
  assert.equal(listing.directories.find((entry) => entry.name === 'notes')?.hidden, false);
  assert.ok(!names.includes('handbook.md'), 'files are not offered as knowledge folders');

  const viaTilde = await listKnowledgeBaseDirectories('~/notes', { home: root });
  assert.equal(viaTilde.path, path.join(root, 'notes'));
  assert.equal(viaTilde.parent, root);
  await assert.rejects(
    () => listKnowledgeBaseDirectories('relative/path', { home: root }),
    (error: unknown) => error instanceof KnowledgeBaseError && error.code === 'invalid-path'
  );
  await assert.rejects(
    () => listKnowledgeBaseDirectories(path.join(root, 'handbook.md'), { home: root }),
    (error: unknown) => error instanceof KnowledgeBaseError && error.code === 'not-directory'
  );
  await assert.rejects(
    () => listKnowledgeBaseDirectories(path.join(root, 'missing'), { home: root }),
    (error: unknown) => error instanceof KnowledgeBaseError && error.status === 404
  );
});

test('knowledge-base index skips hidden/dependency/binary/symlink files and ranks English + Chinese', async (t) => {
  const { root } = await makeKnowledgeFolder(t);
  const english = await retrieveKnowledgeBase({
    path: root,
    query: 'What is the launch code?',
    topK: 3,
  });
  assert.equal(english.files, 3, 'only handbook, notes/报销, cookbook are indexed');
  assert.ok(english.chunks >= 3);
  assert.match(english.selected[0].content, /marigold-427/);
  assert.equal(english.selected[0].source, 'handbook.md');
  assert.ok(
    !english.selected.some((block) =>
      /dependencies|hidden secret|outside the folder|do-not-index/.test(block.content)
    )
  );

  const chinese = await retrieveKnowledgeBase({
    path: root,
    query: '报销需要准备哪些材料？',
    topK: 3,
  });
  assert.match(chinese.selected[0].content, /发票原件/);
  assert.equal(chinese.selected[0].source, 'notes/报销.md');

  const warm = await retrieveKnowledgeBase({ path: root, query: '' });
  assert.equal(warm.files, 3);
  assert.equal(warm.selected.length, 0, 'an empty query only validates and warms the index');

  const fallback = await retrieveKnowledgeBase({
    path: root,
    query: 'zzzzzz-unknown-topic',
    topK: 2,
  });
  assert.equal(
    fallback.selected.length,
    2,
    'broad questions without lexical hits get opening excerpts'
  );
  await assert.rejects(
    () => retrieveKnowledgeBase({ path: path.join(root, 'missing'), query: 'hello' }),
    (error: unknown) => error instanceof KnowledgeBaseError && error.code === 'not-found'
  );
});

test('knowledge-base chunking and tokenization stay bounded and bilingual', () => {
  const long = Array.from(
    { length: 220 },
    (_, index) => `Paragraph ${index}: alpha beta gamma delta.`
  ).join('\n\n');
  const chunks = chunkKnowledgeBaseText(long, 320, 60);
  assert.ok(chunks.length > 3);
  for (const chunk of chunks) assert.ok(chunk.length <= 320 && chunk.length > 0);
  assert.ok(chunks[0].includes('Paragraph 0'));
  assert.ok(chunks.at(-1)?.includes('Paragraph 219'));
  assert.deepEqual(chunkKnowledgeBaseText('   '), []);

  const chineseTokens = tokenizeForKnowledgeBase('报销流程');
  assert.ok(chineseTokens.includes('报销'));
  assert.ok(chineseTokens.includes('销流'));
  assert.ok(chineseTokens.includes('流程'));
  const englishTokens = tokenizeForKnowledgeBase('What is MARIGOLD-427?');
  assert.ok(englishTokens.includes('marigold'));
  assert.ok(englishTokens.includes('427'));
  assert.ok(!englishTokens.includes('what'));
});

test('Chat knowledge-base HTTP routes browse, validate, and retrieve excerpts', async (t) => {
  const { root } = await makeKnowledgeFolder(t);
  const server = createApp().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    await closed;
  });
  const post = (route: string, body: unknown) =>
    fetch(`${baseUrl}${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  const dirs = await post('/api/kb/directories', { path: root });
  assert.equal(dirs.status, 200);
  const dirsBody = (await dirs.json()) as { directories: Array<{ name: string }> };
  assert.ok(dirsBody.directories.some((entry) => entry.name === 'notes'));

  const retrieved = await post('/api/kb/retrieve', { path: root, query: 'launch code', topK: 2 });
  assert.equal(retrieved.status, 200);
  const body = (await retrieved.json()) as {
    files: number;
    selected: Array<{ source: string; content: string }>;
  };
  assert.equal(body.files, 3);
  assert.equal(body.selected[0].source, 'handbook.md');
  assert.match(body.selected[0].content, /marigold-427/);

  assert.equal((await post('/api/kb/directories', { path: 'relative' })).status, 400);
  assert.equal((await post('/api/kb/directories', { path: 123 })).status, 400);
  assert.equal((await post('/api/kb/retrieve', { path: root, query: 7 })).status, 400);
  assert.equal((await post('/api/kb/retrieve', { path: root, topK: 99 })).status, 400);
  const missing = await post('/api/kb/retrieve', { path: path.join(root, 'missing'), query: 'x' });
  assert.equal(missing.status, 404);
});
