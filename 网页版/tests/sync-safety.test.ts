import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { createApp } from '../src/app.js';
import { MAX_CLOCK_SKEW_MS, SyncStore } from '../src/services/sync-store.js';

async function withStore(t: { after: (fn: () => unknown) => void }): Promise<{
  dir: string;
  store: SyncStore;
}> {
  const dir = await mkdtemp(path.join(tmpdir(), 'hlabs-sync-safety-'));
  const store = new SyncStore(dir);
  t.after(async () => {
    store.flush();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, store };
}

async function withServer(
  t: { after: (fn: () => unknown) => void },
  store: SyncStore
): Promise<string> {
  const server = createApp({ syncStore: store }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    await closed;
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test('an unpersisted newer local record is not clobbered by an older foreign tombstone', async (t) => {
  const { dir } = await withStore(t);
  const file = path.join(dir, 'sync-store.json');
  const lock = path.join(dir, 'sync-store.lock');
  const t0 = Date.now() - 60_000;

  const web = new SyncStore(dir);
  web.push({ conversations: { puts: [{ id: 'c1', updatedAt: t0, title: '初始' }] } });
  const desktop = new SyncStore(dir);

  // Force desktop's flush to fail with a live lock holder so the edit exists
  // ONLY in desktop's memory (not on disk yet).
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], {
    stdio: 'ignore',
  });
  t.after(() => child.kill('SIGKILL'));
  await writeFile(lock, String(child.pid), 'utf-8');
  const unpersisted = desktop.push({
    conversations: { puts: [{ id: 'c1', updatedAt: t0 + 900, title: '桌面未落盘的新编辑' }] },
  });
  assert.equal(unpersisted.persisted, false, 'desktop edit stayed unflushed in RAM');
  await rm(lock, { force: true });

  // Meanwhile web deletes c1 at an OLDER time and persists that tombstone.
  const webDel = web.push({ conversations: { deletes: [{ id: 'c1', at: t0 + 500 }] } });
  assert.equal(webDel.persisted, true);
  assert.equal(webDel.deletes, 1);

  // Desktop flushes: merges web's file under lock. Its unpersisted newer record
  // must beat the older tombstone (normal LWW), not be wiped by it.
  assert.equal(desktop.flush(), true, 'desktop merge and write succeed');
  const onDisk = JSON.parse(await readFile(file, 'utf-8')) as {
    records: { conversations: Record<string, { at: number; data: { title: string } }> };
    tombstones: { conversations: Record<string, number> };
  };
  assert.equal(onDisk.records.conversations.c1?.data.title, '桌面未落盘的新编辑');
  assert.equal(
    onDisk.tombstones.conversations.c1,
    undefined,
    'surviving record clears old tombstone'
  );

  const fresh = new SyncStore(dir);
  assert.equal(fresh.pull(0).tables.conversations?.puts[0].data.title, '桌面未落盘的新编辑');
  assert.deepEqual(fresh.pull(0).tables.conversations?.deletes ?? [], []);
});

test('a file replaced AGAIN during merge is never clobbered before rename and is merged on retry', async (t) => {
  const { dir, store } = await withStore(t);
  const file = path.join(dir, 'sync-store.json');
  const now = Date.now();
  store.push({ conversations: { puts: [{ id: 'mine', updatedAt: now, title: '本机' }] } });

  const firstForeign = JSON.stringify({
    version: 1,
    rev: 10,
    journal: [],
    writer: { pid: 4242, at: now },
    records: {
      conversations: {
        'foreign-1': { at: now + 10, data: { id: 'foreign-1', updatedAt: now + 10 } },
      },
    },
    tombstones: {},
  });
  await writeFile(file, firstForeign, 'utf-8');

  // Interleave a second foreign replacement right after mergeForeignWrite logs
  // the collision (before mergeForeignWrite returns and before our rename).
  const originalError = console.error;
  let injected = false;
  console.error = ((...args: unknown[]) => {
    if (!injected && String(args[0]).includes('rewritten by another process')) {
      injected = true;
      console.error = originalError;
      const secondForeign = JSON.parse(firstForeign) as {
        records: { conversations: Record<string, unknown> };
      };
      secondForeign.records.conversations['foreign-2'] = {
        at: now + 20,
        data: { id: 'foreign-2', updatedAt: now + 20 },
      };
      writeFileSync(file, JSON.stringify(secondForeign), 'utf-8');
      return;
    }
    originalError(...args);
  }) as typeof console.error;
  t.after(() => {
    console.error = originalError;
  });

  const deferred = store.push({
    memories: { puts: [{ id: 'm1', updatedAt: now + 1, content: '本机记忆' }] },
  });
  console.error = originalError;
  assert.equal(injected, true, 'the mid-merge replacement hook ran');
  assert.equal(deferred.persisted, false, 'flush must defer rather than overwrite the newer write');
  assert.equal(
    existsSync(path.join(dir, 'sync-store.lock')),
    false,
    'lock still released on defer'
  );

  const untouched = JSON.parse(await readFile(file, 'utf-8')) as {
    records: { conversations: Record<string, unknown> };
  };
  assert.deepEqual(
    Object.keys(untouched.records.conversations).sort(),
    ['foreign-1', 'foreign-2'],
    'the second foreign snapshot is still on disk, not overwritten by our stale merge'
  );
  const inMemoryIds = (store.pull(0).tables.conversations?.puts ?? []).map((p) => p.id);
  assert.ok(inMemoryIds.includes('mine'), 'in-memory state lost nothing while deferred');

  // Recovery: next flush merges the second foreign snapshot too and persists everything.
  assert.equal(store.flush(), true, 'next flush merges and persists');
  const settled = JSON.parse(await readFile(file, 'utf-8')) as {
    records: {
      conversations: Record<string, unknown>;
      memories: Record<string, unknown>;
    };
  };
  assert.deepEqual(Object.keys(settled.records.conversations).sort(), [
    'foreign-1',
    'foreign-2',
    'mine',
  ]);
  assert.ok('m1' in settled.records.memories);
});

test('backup restore stamped at import time supersedes old tombstones and clears them from full pulls', async (t) => {
  const { dir, store } = await withStore(t);
  const base = Date.now() - 300_000;
  store.push({
    conversations: { puts: [{ id: 'c1', updatedAt: base, title: '备份标题' }] },
    memories: { puts: [{ id: 'm1', updatedAt: base, content: '备份记忆' }] },
  });
  store.push({ conversations: { deletes: [{ id: 'c1', at: base + 60_000 }] } });
  store.push({ memories: { deletes: [{ id: 'm1', at: base + 60_000 }] } });

  // Client importAll re-stamps imported rows at Date.now() (after the deletes).
  const importedAt = Date.now();
  const result = store.push({
    conversations: { puts: [{ id: 'c1', updatedAt: importedAt, title: '备份标题' }] },
    memories: { puts: [{ id: 'm1', updatedAt: importedAt, content: '备份记忆' }] },
  });
  assert.equal(result.puts, 2);
  assert.equal(result.rejected.tombstoned, 0);

  // Reload from disk: the tombstones must be GONE, so no device doing a full pull
  // or later diff can ever receive the old delete again.
  const reloaded = new SyncStore(dir);
  const full = reloaded.pull(0);
  assert.deepEqual(full.tables.conversations?.deletes ?? [], []);
  assert.deepEqual(full.tables.memories?.deletes ?? [], []);
  assert.equal(full.tables.conversations?.puts[0].data.title, '备份标题');
  assert.equal(full.tables.memories?.puts[0].data.content, '备份记忆');
});

test('explicit restore beats same-timestamp and clock-lagged tombstones without clobbering newer live rows', async (t) => {
  const { dir, store } = await withStore(t);
  const now = Date.now();
  // Peer clock 30s ahead of ours: its tombstone is at now+30s (legal skew window).
  const aheadTombstoneAt = now + 30_000;
  store.push({
    conversations: {
      deletes: [{ id: 'lagged', at: aheadTombstoneAt }],
      puts: [{ id: 'newer-live', updatedAt: now + 40_000, title: '服务器上更新的编辑' }],
    },
  });
  store.push({ conversations: { deletes: [{ id: 'tie', at: now }] } });

  // Ordinary sync push is STILL blocked by those tombstones (no resurrection).
  const ordinary = store.push({
    conversations: {
      puts: [
        { id: 'lagged', updatedAt: now, title: '时钟滞后导入' },
        { id: 'tie', updatedAt: now, title: '同毫秒导入' },
      ],
    },
  });
  assert.equal(ordinary.puts, 0);
  assert.equal(ordinary.rejected.tombstoned, 2);

  // Explicit restore supersedes tombstones (even same-ms / ahead-clock) and
  // lifts payload updatedAt so clients re-push at the winning timestamp.
  const restore = store.push(
    {
      conversations: {
        puts: [
          { id: 'lagged', updatedAt: now, title: '恢复的 lagged' },
          { id: 'tie', updatedAt: now, title: '恢复的 tie' },
          { id: 'newer-live', updatedAt: now, title: '备份里的旧标题' },
        ],
      },
      settings: {
        puts: [{ key: 'modelSettings', value: { key: 'leak' }, updatedAt: now + 50_000 }],
      },
    },
    { restore: true }
  );
  assert.equal(restore.puts, 2, 'the two tombstoned rows restore; the newer live row is protected');
  assert.equal(restore.rejected.stale >= 1, true, 'newer live row rejected as stale');
  assert.equal(restore.rejected.blocked, 1, 'credential settings stay blocked in restore mode');

  const reloaded = new SyncStore(dir);
  const full = reloaded.pull(0);
  const byId = new Map((full.tables.conversations?.puts ?? []).map((p) => [p.id, p]));
  assert.equal(byId.get('lagged')?.data.title, '恢复的 lagged');
  assert.ok((byId.get('lagged')?.at ?? 0) > aheadTombstoneAt, 'lifted above the tombstone');
  assert.equal(byId.get('lagged')?.data.updatedAt, byId.get('lagged')?.at);
  assert.equal(byId.get('tie')?.data.title, '恢复的 tie');
  assert.ok((byId.get('tie')?.at ?? 0) > now);
  assert.equal(
    byId.get('newer-live')?.data.title,
    '服务器上更新的编辑',
    'newer live data never lost'
  );
  assert.deepEqual(full.tables.conversations?.deletes ?? [], [], 'old tombstones are removed');
});

test('explicit restore over HTTP works with body flag or header and keeps version 1 format', async (t) => {
  const { dir, store } = await withStore(t);
  const baseUrl = await withServer(t, store);
  const now = Date.now();
  const tombAt = now + 20_000; // deleting peer's clock 20s ahead

  const del = await fetch(`${baseUrl}/api/sync/changes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      changes: { conversations: { deletes: [{ id: 'c-http', at: tombAt }] } },
    }),
  });
  assert.equal(del.status, 200);

  const plain = await fetch(`${baseUrl}/api/sync/changes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      changes: { conversations: { puts: [{ id: 'c-http', updatedAt: now, title: 'HTTP 恢复' }] } },
    }),
  });
  assert.equal(((await plain.json()) as { puts: number }).puts, 0, 'unflagged push is tombstoned');

  const viaBody = await fetch(`${baseUrl}/api/sync/changes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      restore: true,
      changes: { conversations: { puts: [{ id: 'c-http', updatedAt: now, title: 'HTTP 恢复' }] } },
    }),
  });
  assert.equal(viaBody.status, 200);
  assert.equal(((await viaBody.json()) as { puts: number }).puts, 1, 'body restore flag accepted');

  // Header path for another id.
  const viaHeader = await fetch(`${baseUrl}/api/sync/changes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-hlabs-sync-restore': '1' },
    body: JSON.stringify({
      changes: { conversations: { puts: [{ id: 'c-hdr', updatedAt: now, title: 'Header 恢复' }] } },
    }),
  });
  assert.equal(viaHeader.status, 200);

  const pulled = (await (await fetch(`${baseUrl}/api/sync/changes?since=0`)).json()) as {
    tables: { conversations?: { puts: { id: string }[]; deletes: { id: string }[] } };
  };
  assert.deepEqual((pulled.tables.conversations?.puts ?? []).map((p) => p.id).sort(), [
    'c-hdr',
    'c-http',
  ]);
  assert.deepEqual(pulled.tables.conversations?.deletes ?? [], []);

  const disk = JSON.parse(await readFile(path.join(dir, 'sync-store.json'), 'utf-8')) as {
    version: number;
  };
  assert.equal(disk.version, 1);
});

test('HTTP GET and POST both answer 503 without touching disk when the store failed to load', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hlabs-sync-badfile-'));
  const file = path.join(dir, 'sync-store.json');
  const corrupt = '{ broken json, do not overwrite';
  await writeFile(file, corrupt, 'utf-8');
  const store = new SyncStore(dir);
  assert.equal(store.loadFailed, true);
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const baseUrl = await withServer(t, store);

  const pull = await fetch(`${baseUrl}/api/sync/changes?since=0`);
  assert.equal(pull.status, 503, 'no fake 200 empty snapshot on an unreadable store');
  const push = await fetch(`${baseUrl}/api/sync/changes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ changes: { conversations: { puts: [{ id: 'x', updatedAt: 1 }] } } }),
  });
  assert.equal(push.status, 503);
  assert.equal(await readFile(file, 'utf-8'), corrupt, 'corrupt file bytes are preserved verbatim');
});

test('restore mode still clamps far-future client timestamps', async (t) => {
  const { store } = await withStore(t);
  const farFuture = Date.now() + 365 * 24 * 60 * 60 * 1000;
  const res = store.push(
    {
      conversations: {
        puts: [
          {
            id: 'future-restore',
            at: farFuture,
            data: { id: 'future-restore', updatedAt: farFuture },
          },
        ],
      },
    },
    { restore: true }
  );
  assert.ok(res.rejected.stale >= 1);
  const row = store.pull(0).tables.conversations?.puts[0];
  assert.ok(row && row.at <= Date.now() + MAX_CLOCK_SKEW_MS, 'future timestamp clamped');
});

const i18nUrl = new URL('../public/js/i18n.js', import.meta.url);
const i18nSource = await readFile(i18nUrl, 'utf8');
const storageUrl = new URL('../public/storage.js', import.meta.url);
const storageSource = await readFile(storageUrl, 'utf8');
const syncUrl = new URL('../public/js/sync.js', import.meta.url);
const syncSource = await readFile(syncUrl, 'utf8');

class MemoryStorage {
  private values = new Map<string, string>();
  getItem(key: string) {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.values.set(key, String(value));
  }
  removeItem(key: string) {
    this.values.delete(key);
  }
}

function createClient(baseUrl: string) {
  const context: Record<string, unknown> = {
    indexedDB: new IDBFactory(),
    IDBKeyRange,
    localStorage: new MemoryStorage(),
    navigator: { storage: { estimate: async () => ({ usage: 1, quota: 2 }) } },
    crypto: { randomUUID: () => `id-${Math.random().toString(36).slice(2)}` },
    BroadcastChannel,
    console,
    fetch: (
      input: unknown,
      init?: { method?: string; headers?: Record<string, string>; body?: string }
    ) =>
      fetch(
        new URL(String(input), baseUrl).toString(),
        init
          ? {
              method: init.method,
              headers: { ...(init.headers ?? {}) },
              body: init.body,
            }
          : undefined
      ),
  };
  context.window = context;
  context.globalThis = context;
  const ctx = vm.createContext(context);
  vm.runInContext(i18nSource, ctx, { filename: i18nUrl.href });
  vm.runInContext(storageSource, ctx, { filename: storageUrl.href });
  vm.runInContext(syncSource, ctx, { filename: syncUrl.href });
  return context as unknown as { HLabsStorage: any; HLabsSync: { syncOnce: () => Promise<void> } };
}

test('real client backup survives tombstones written after export and restores across two devices', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hlabs-sync-restore-e2e-'));
  const store = new SyncStore(dir);
  t.after(async () => {
    store.flush();
    await rm(dir, { recursive: true, force: true });
  });
  const baseUrl = await withServer(t, store);
  const web = createClient(baseUrl);
  const desktop = createClient(baseUrl);
  await web.HLabsStorage.init();
  await desktop.HLabsStorage.init();

  await web.HLabsStorage.saveConversation({
    title: '清空后恢复的会话',
    projectId: web.HLabsStorage.DEFAULT_PROJECT_ID,
    messages: [{ role: 'user', content: '不能丢的内容' }],
  });
  await web.HLabsStorage.saveMemory('清空后仍要记住', null);
  await web.HLabsSync.syncOnce();
  await desktop.HLabsSync.syncOnce();

  const conversationId = await web.HLabsStorage.listConversations().then(
    (rows: { id: string; title: string }[]) => rows.find((r) => r.title === '清空后恢复的会话')?.id
  );
  assert.ok(conversationId);
  const memoriesBefore = await web.HLabsStorage.listMemories();
  const memoryId = memoriesBefore[0].id;

  const backup = await desktop.HLabsStorage.exportAll();
  // Another device deletes both rows after the backup: real tombstones reach
  // the shared store with timestamps newer than the backup's rows.
  await web.HLabsStorage.deleteConversation(conversationId);
  await web.HLabsStorage.deleteMemory(memoryId);
  await web.HLabsSync.syncOnce();
  assert.ok(
    (store.pull(0).tables.conversations?.deletes?.length ?? 0) > 0,
    'deletes pushed real tombstones to the shared store'
  );

  // Restore the backup on desktop and sync; then converge web.
  await desktop.HLabsStorage.importAll(backup, { allowOverwrite: true });
  await desktop.HLabsSync.syncOnce();
  await web.HLabsSync.syncOnce();
  await desktop.HLabsSync.syncOnce();

  for (const [label, client] of [
    ['desktop', desktop],
    ['web', web],
  ] as const) {
    const conversations = await client.HLabsStorage.listConversations();
    assert.ok(
      conversations.some((c: { title: string }) => c.title === '清空后恢复的会话'),
      `${label} keeps the restored conversation instead of losing it to old tombstones`
    );
    const memories = await client.HLabsStorage.listMemories();
    assert.equal(memories.length, 1, `${label} keeps exactly one restored memory`);
    const quarantine = await client.HLabsStorage.listSyncQuarantine();
    assert.equal(quarantine.length, 0, `${label} quarantine empty`);
  }

  // Persisted file format is still readable from a clean load with version 1.
  store.flush();
  const onDisk = JSON.parse(await readFile(path.join(dir, 'sync-store.json'), 'utf-8')) as {
    version: number;
  };
  assert.equal(onDisk.version, 1);
});
