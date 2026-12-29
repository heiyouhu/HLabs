import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  FLUSH_LOCK_MAX_AGE_MS,
  MAX_CLOCK_SKEW_MS,
  SYNC_TABLES,
  STALE_TMP_MAX_AGE_MS,
  SyncStore,
  TOMBSTONE_TTL_MS,
} from '../src/services/sync-store.js';

async function makeStore(t: { after: (fn: () => unknown) => void }): Promise<{
  dir: string;
  store: SyncStore;
}> {
  const dir = await mkdtemp(path.join(tmpdir(), 'hlabs-sync-v2-'));
  const store = new SyncStore(dir);
  t.after(async () => {
    store.flush();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, store };
}

test('unchanged tables are not re-serialized on later pushes and cache refreshes on change', async (t) => {
  const { dir, store } = await makeStore(t);
  const now = Date.now();
  let chunkSerializations = 0;
  const chunkText = 'x'.repeat(2048);
  // `toJSON` is an enumerable own method so clampPayloadClocks' shallow spread
  // carries it onto the stored record, and JSON.stringify invokes it once per
  // serialization of the kbChunks table fragment.
  const chunkData = {
    id: 'chunk-1',
    updatedAt: now,
    text: chunkText,
    toJSON() {
      chunkSerializations += 1;
      return { id: this.id, updatedAt: this.updatedAt, text: this.text };
    },
  };
  store.push({
    kbChunks: { puts: [{ id: 'chunk-1', at: now, data: chunkData }] },
  });
  assert.ok(chunkSerializations >= 1, 'first flush serializes kbChunks');
  const afterFirst = chunkSerializations;

  for (let i = 0; i < 5; i += 1) {
    store.push({
      conversations: { puts: [{ id: `c-${i}`, updatedAt: now + i + 1, title: `会话 ${i}` }] },
      memories: { puts: [{ id: `m-${i}`, updatedAt: now + i + 1, content: `记忆 ${i}` }] },
    });
  }
  assert.equal(
    chunkSerializations,
    afterFirst,
    'five pushes to other tables must not re-serialize cached kbChunks'
  );

  // Changing kbChunks invalidates its fragment: a later push sees the update.
  store.push({
    kbChunks: {
      puts: [
        { id: 'chunk-2', at: now + 10, data: { id: 'chunk-2', updatedAt: now + 10, text: 'new' } },
      ],
    },
  });
  store.push({
    kbChunks: {
      puts: [
        {
          id: 'chunk-1',
          at: now + 11,
          data: { ...chunkData, text: 'updated', updatedAt: now + 11 },
        },
      ],
    },
  });

  const reloaded = new SyncStore(dir);
  const snapshot = reloaded.pull(0);
  assert.equal(snapshot.tables.kbChunks?.puts.length, 2);
  const c1 = snapshot.tables.kbChunks?.puts.find((row) => row.id === 'chunk-1');
  assert.equal(c1?.data.text, 'updated');
  assert.equal(snapshot.tables.conversations?.puts.length, 5);
});

test('a no-op push or repeated delete does not rewrite the store file on disk', async (t) => {
  const { dir, store } = await makeStore(t);
  const file = path.join(dir, 'sync-store.json');
  const t0 = Date.now() - 10_000;
  store.push({ conversations: { puts: [{ id: 'c1', updatedAt: t0, title: 'one' }] } });
  const stat1 = statSync(file);

  const dup = store.push({ conversations: { puts: [{ id: 'c1', updatedAt: t0, title: 'one' }] } });
  assert.equal(dup.puts, 0);
  assert.equal(dup.persisted, true);

  store.push({ conversations: { deletes: [{ id: 'c1', at: t0 + 100 }] } });
  const statAfterDelete = statSync(file);
  const again = store.push({ conversations: { deletes: [{ id: 'c1', at: t0 + 100 }] } });
  assert.equal(again.deletes, 0);
  const statFinal = statSync(file);

  assert.equal(statAfterDelete.ino, statFinal.ino, 'repeated delete must not replace the inode');
  assert.equal(statAfterDelete.mtimeMs, statFinal.mtimeMs, 'repeated delete must not rewrite');
  assert.notEqual(stat1.ino, statAfterDelete.ino, 'a real change does atomically replace the file');
});

test('on-disk format stays version 1 with every table bucket and reloads cleanly', async (t) => {
  const { dir, store } = await makeStore(t);
  const now = Date.now();
  store.push({
    conversations: { puts: [{ id: 'c1', updatedAt: now, title: '兼容' }] },
    projects: { puts: [{ id: 'p1', updatedAt: now, name: '默认' }] },
  });
  store.push({ projects: { deletes: [{ id: 'p2', at: now }] } });

  const raw = JSON.parse(await readFile(path.join(dir, 'sync-store.json'), 'utf-8')) as Record<
    string,
    Record<string, unknown>
  >;
  assert.equal(raw.version, 1, 'STORE_FILE_VERSION stays 1 for older clients');
  assert.equal(typeof raw.rev, 'number');
  assert.ok(Array.isArray(raw.journal));
  for (const table of SYNC_TABLES) {
    assert.ok(
      raw.records[table] && typeof raw.records[table] === 'object',
      `records.${table} exists`
    );
    assert.ok(
      raw.tombstones[table] && typeof raw.tombstones[table] === 'object',
      `tombstones.${table}`
    );
  }
  // An older build without the optional `writer` field reads the same file too.
  delete raw.writer;
  await writeFile(path.join(dir, 'sync-store.json'), JSON.stringify(raw), 'utf-8');
  const olderReader = new SyncStore(dir);
  assert.equal(olderReader.loadFailed, false);
  assert.equal(olderReader.pull(0).tables.conversations?.puts[0].id, 'c1');

  // Leftover tmp files from crashed writers are not read as state.
  assert.deepEqual(
    (await readdir(dir)).filter((name) => name.endsWith('.tmp') || name.includes('.tmp-')),
    []
  );
});

test('burst pushes leave no tmp or lock files behind and keep atomic durability', async (t) => {
  const { dir, store } = await makeStore(t);
  const now = Date.now();
  for (let i = 0; i < 25; i += 1) {
    const result = store.push({
      kbDocs: { puts: [{ id: `doc-${i}`, updatedAt: now + i, name: `文档 ${i}` }] },
    });
    assert.equal(result.persisted, true);
  }
  const names = (await readdir(dir)).sort();
  assert.deepEqual(names, ['sync-store.json']);
  const onDisk = JSON.parse(await readFile(path.join(dir, 'sync-store.json'), 'utf-8')) as {
    records: { kbDocs: Record<string, unknown> };
  };
  assert.equal(Object.keys(onDisk.records.kbDocs).length, 25);
});

test('orphan tmp snapshots older than the grace are cleaned on startup; fresh ones are kept', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'hlabs-sync-tmpclean-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const oldTmp = path.join(root, 'sync-store.json.tmp-111-0');
  const freshTmp = path.join(root, 'sync-store.json.tmp-222-0');
  const unrelated = path.join(root, 'other-file.tmp-111-0');
  await writeFile(oldTmp, 'partial old copy', 'utf-8');
  await writeFile(freshTmp, 'in-flight', 'utf-8');
  await writeFile(unrelated, 'unrelated', 'utf-8');
  const past = new Date(Date.now() - STALE_TMP_MAX_AGE_MS - 60_000);
  await utimes(oldTmp, past, past);

  new SyncStore(root);
  assert.equal(existsSync(oldTmp), false, 'crashed process tmp copy is removed');
  assert.equal(existsSync(freshTmp), true, 'a fresh tmp write by a live peer is never touched');
  assert.equal(existsSync(unrelated), true, 'non-store files are ignored');

  // A data home that does not exist yet is not an error during cleanup.
  const nested = path.join(root, 'not', 'created', 'yet');
  const store = new SyncStore(nested);
  assert.equal(store.loadFailed, false);
  store.push({ memories: { puts: [{ id: 'm1', updatedAt: Date.now(), content: 'ok' }] } });
  assert.equal(existsSync(path.join(nested, 'sync-store.json')), true);
});

test('a lock from a live pid older than FLUSH_LOCK_MAX_AGE_MS is broken; a young one defers', async (t) => {
  const { dir, store } = await makeStore(t);
  const lock = path.join(dir, 'sync-store.lock');
  const realKill = process.kill;
  process.kill = ((pid: number, sig?: number | string) => {
    if (pid === 424242) return true;
    return (realKill as (p: number, s?: number | string) => boolean)(pid, sig);
  }) as typeof process.kill;
  t.after(() => {
    process.kill = realKill;
  });

  await writeFile(lock, '424242', 'utf-8');
  const result = store.push({
    conversations: { puts: [{ id: 'young', updatedAt: Date.now(), title: 'wait' }] },
  });
  assert.equal(result.persisted, false, 'a young lock from a live holder still defers');

  const old = new Date(Date.now() - FLUSH_LOCK_MAX_AGE_MS - 5_000);
  await utimes(lock, old, old);
  assert.equal(store.flush(), true, 'an aged lock from a wedged holder is reclaimed');
  assert.equal(existsSync(lock), false, 'reclaimed lock is released after flush');
  const onDisk = JSON.parse(await readFile(path.join(dir, 'sync-store.json'), 'utf-8')) as {
    records: { conversations: Record<string, unknown> };
  };
  assert.ok('young' in onDisk.records.conversations, 'the deferred batch reached disk');
});

test('breaking a dead-pid lock never unlinks a fresh lock swapped in before unlink', async (t) => {
  const { dir, store } = await makeStore(t);
  const lock = path.join(dir, 'sync-store.lock');
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
  assert.ok(deadPid);
  await writeFile(lock, String(deadPid), 'utf-8');

  // process.kill(pid, 0) runs after breakStaleFlushLock read the lock and before
  // it unlinks. Simulate another process breaking it first and acquiring its
  // own live lock in that exact window.
  const realKill = process.kill;
  let swapped = false;
  process.kill = ((pid: number, sig?: number | string) => {
    if (pid === deadPid && !swapped) {
      swapped = true;
      unlinkSync(lock);
      writeFileSync(lock, String(process.pid + 777), 'utf-8');
    }
    return (realKill as (p: number, s?: number | string) => boolean)(pid, sig);
  }) as typeof process.kill;
  t.after(() => {
    process.kill = realKill;
  });

  const result = store.push({
    memories: { puts: [{ id: 'm1', updatedAt: Date.now(), content: 'do not clobber lock' }] },
  });
  assert.equal(swapped, true, 'the interleaving hook ran');
  assert.equal(result.persisted, false, 'flush defers instead of unlinking the replacement lock');
  assert.equal(existsSync(lock), true, 'the replacement lock file survived');
  assert.equal(
    await readFile(lock, 'utf-8'),
    String(process.pid + 777),
    'the replacement lock owner is untouched'
  );

  process.kill = realKill;
  await rm(lock, { force: true });
  assert.equal(store.flush(), true, 'once the lock clears the queued batch persists');
});

test('a failing flush releases the lock in finally so later flushes are not blocked', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'hlabs-sync-rel-'));
  const home = path.join(root, 'home');
  await mkdir(home, { recursive: true });
  t.after(async () => {
    await chmod(home, 0o700).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  await chmod(home, 0o500);
  const store = new SyncStore(home);
  const failed = store.push({ conversations: { puts: [{ id: 'c1', updatedAt: 10, title: 'x' }] } });
  assert.equal(failed.persisted, false);
  assert.equal(
    existsSync(path.join(home, 'sync-store.lock')),
    false,
    'no lock left after exception'
  );

  await chmod(home, 0o700);
  assert.equal(store.flush(), true, 'next flush succeeds without stale-lock recovery');
  assert.equal(existsSync(path.join(home, 'sync-store.lock')), false);
});

test('a lock path that is a directory (unreadable as a lock) defers without crashing', async (t) => {
  const { dir, store } = await makeStore(t);
  await mkdir(path.join(dir, 'sync-store.lock'));
  const result = store.push({
    conversations: { puts: [{ id: 'c1', updatedAt: Date.now(), title: 'still in memory' }] },
  });
  assert.equal(result.persisted, false);
  assert.equal(existsSync(path.join(dir, 'sync-store.json')), false);
  assert.equal(store.pull(0).tables.conversations?.puts[0].id, 'c1');
  await rm(path.join(dir, 'sync-store.lock'), { recursive: true, force: true });
  assert.equal(store.flush(), true);
});

test('far-future tombstones and records from disk and foreign merges are skew-clamped', async (t) => {
  const { dir } = await makeStore(t);
  const now = Date.now();
  const farFuture = now + 400 * 24 * 60 * 60 * 1000;
  await writeFile(
    path.join(dir, 'sync-store.json'),
    JSON.stringify({
      version: 1,
      rev: 1,
      journal: [],
      records: {
        conversations: { poison: { at: farFuture, data: { id: 'poison', updatedAt: farFuture } } },
      },
      tombstones: { memories: { pinned: farFuture } },
    }),
    'utf-8'
  );
  const loaded = new SyncStore(dir);
  const state = loaded.pull(0);
  const maxLegal = Date.now() + MAX_CLOCK_SKEW_MS;
  assert.ok((state.tables.conversations?.puts[0].at ?? Infinity) <= maxLegal, 'record at clamped');
  assert.ok(
    Number(state.tables.conversations?.puts[0].data.updatedAt) <= maxLegal,
    'record payload updatedAt clamped too'
  );
  assert.ok(
    (state.tables.memories?.deletes?.[0].at ?? Infinity) <= maxLegal,
    'tombstone at clamped'
  );

  // Foreign file merge path must apply the same clamp.
  await writeFile(
    path.join(dir, 'sync-store.json'),
    JSON.stringify({
      version: 1,
      rev: 5,
      journal: [],
      records: {
        conversations: {
          foreign: { at: farFuture, data: { id: 'foreign', updatedAt: farFuture } },
        },
      },
      tombstones: { memories: { foreignTomb: farFuture } },
    }),
    'utf-8'
  );
  loaded.push({ projects: { puts: [{ id: 'local', updatedAt: now, name: 'trigger' }] } });
  const merged = loaded.pull(0);
  const maxLegalAfter = Date.now() + MAX_CLOCK_SKEW_MS;
  assert.ok(
    (merged.tables.conversations?.puts.find((p) => p.id === 'foreign')?.at ?? Infinity) <=
      maxLegalAfter
  );
  assert.ok(
    (merged.tables.memories?.deletes?.find((d) => d.id === 'foreignTomb')?.at ?? Infinity) <=
      maxLegalAfter
  );
});

test('tombstone TTL policy: protects against stale offline copies for 30d, expires after, never immortal', async (t) => {
  const { store } = await makeStore(t);
  const base = Date.now() - 60_000;
  store.push({ conversations: { puts: [{ id: 'c1', updatedAt: base, title: '原版' }] } });
  store.push({ conversations: { deletes: [{ id: 'c1', at: base + 10_000 }] } });

  const realNow = Date.now;
  try {
    // 20 days later: tombstone still blocks the offline device's stale copy.
    Date.now = () => base + 20 * 24 * 60 * 60 * 1000;
    const stillProtected = store.push({
      conversations: { puts: [{ id: 'c1', updatedAt: base + 5_000, title: '离线旧副本' }] },
    });
    assert.equal(stillProtected.puts, 0);
    assert.equal(stillProtected.rejected.tombstoned, 1);
    assert.equal(store.pull(0).tables.conversations?.puts?.length ?? 0, 0);

    // Past the 30-day TTL: tombstone is reclaimed on push and an ancient row may land.
    Date.now = () => base + TOMBSTONE_TTL_MS + 24 * 60 * 60 * 1000;
    const afterTtl = store.push({
      conversations: { puts: [{ id: 'c1', updatedAt: base + 5_000, title: '过期后写入' }] },
    });
    assert.equal(afterTtl.puts, 1);
    assert.equal(store.pull(0).tables.conversations?.deletes?.length ?? 0, 0);
  } finally {
    Date.now = realNow;
  }
});

test('Infinity timestamps never produce non-JSON-safe rejection entries', async (t) => {
  const { store } = await makeStore(t);
  const res = store.push({
    conversations: {
      puts: [{ id: 'inf', at: Infinity, data: { id: 'inf', updatedAt: Infinity } }],
    },
    settings: { puts: [{ key: 'modelSettings', at: Infinity, value: {} }] },
    futureTable: { puts: [{ id: 'u1', at: Infinity }] },
  });
  for (const entry of res.rejectedEntries) {
    assert.ok(Number.isFinite(entry.at), `rejection at must be finite, got ${entry.at}`);
  }
  const serialized = JSON.stringify(res);
  assert.ok(!serialized.includes('null'), 'no Infinity -> null coercion in response JSON');
});

test('an overflowing rev in a hand-built store file is normalised and flushed as valid JSON', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hlabs-sync-rev-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const empty = () => Object.fromEntries(SYNC_TABLES.map((table) => [table, {}]));
  const file = path.join(dir, 'sync-store.json');
  // `1e400` is valid JSON text but parses to Infinity in JS. Interpolating the
  // loaded rev into the hand-built snapshot used to write literal `Infinity`,
  // making the next load fail with a syntax error.
  await writeFile(
    file,
    '{"version":1,"rev":1e400,"journal":[{"rev":1e400,"table":"conversations",' +
      '"id":"c-old","deleted":false}],"records":' +
      JSON.stringify(empty()) +
      ',"tombstones":' +
      JSON.stringify(empty()) +
      '}',
    'utf-8'
  );
  const store = new SyncStore(dir);
  const result = store.push({
    conversations: { puts: [{ id: 'c-new', updatedAt: Date.now(), title: '正常写入' }] },
  });
  assert.equal(result.persisted, true);
  const raw = await readFile(file, 'utf-8');
  assert.ok(!raw.includes('Infinity'), 'snapshot must never contain bare Infinity');
  const parsed = JSON.parse(raw) as { rev: number; journal: Array<{ rev: number }> };
  assert.equal(Number.isFinite(parsed.rev), true);
  assert.ok(parsed.journal.every((entry) => Number.isFinite(entry.rev)));

  const reloaded = new SyncStore(dir);
  assert.ok(!(reloaded as unknown as { loadError?: string | null }).loadError);
  assert.ok(reloaded.pull(0).tables.conversations?.puts?.some((put) => put.id === 'c-new'));
});

test('restore rejects a put that cannot be lifted strictly above a tombstone at the skew cap', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'hlabs-sync-cap-'));
  const realNow = Date.now;
  const now = 1_800_000_000_000;
  Date.now = () => now;
  t.after(async () => {
    Date.now = realNow;
    await rm(dir, { recursive: true, force: true });
  });
  const empty = () => Object.fromEntries(SYNC_TABLES.map((table) => [table, {}]));
  const future = now + MAX_CLOCK_SKEW_MS;
  const tombstones = empty() as Record<string, Record<string, number>>;
  tombstones.conversations.c1 = future;
  await writeFile(
    path.join(dir, 'sync-store.json'),
    JSON.stringify({
      version: 1,
      rev: 1,
      journal: [],
      records: empty(),
      tombstones,
      writer: { pid: process.pid, at: now },
    }),
    'utf-8'
  );
  const store = new SyncStore(dir);
  const restored = store.push(
    {
      conversations: {
        puts: [{ id: 'c1', at: now, data: { id: 'c1', updatedAt: now, title: '恢复' } }],
      },
    },
    { restore: true }
  );
  assert.equal(restored.puts, 0, 'a tie with the tombstone must not be reported as restored');
  assert.equal(restored.rejected.tombstoned, 1);
  const pulled = store.pull(0).tables.conversations;
  assert.equal(pulled?.puts?.length ?? 0, 0);
  assert.equal(pulled?.deletes?.[0]?.at, future, 'the cap-level tombstone stays authoritative');
});
