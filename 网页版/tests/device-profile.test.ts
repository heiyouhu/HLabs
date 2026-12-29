import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';

const sourceUrl = new URL('../public/storage.js', import.meta.url);
const source = await readFile(sourceUrl, 'utf8');
type Catalog = {
  customProviders: { id: string; baseUrl: string; apiKey?: string; models: { id: string }[] }[];
  disabledModels: string[];
  sharedEffort?: string;
};
type Store = {
  connect(): Promise<void>;
  syncLocalModels(): Promise<void>;
  getSetting(key: string): Promise<Catalog>;
  setSetting(key: string, value: Catalog): Promise<void>;
};

test(
  'two profiles reconcile stale fields, independent lists and provider removal with real CAS',
  { skip: process.platform !== 'darwin' },
  async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'hlabs-profile-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    Object.assign(process.env, {
      HLABS_DATA_HOME: dir,
      HLABS_LOCAL_PROFILE: '1',
      HOST: '127.0.0.1',
      HLABS_DSH_DISABLED: '1',
    });
    const { createApp } = await import('../src/app.js');
    const server = createApp().listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const post = (body: string) =>
      fetch(url + '/api/sync/device', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: url,
          'Sec-Fetch-Site': 'same-origin',
        },
        body,
      });
    let conflicts = 0;
    async function client() {
      const cache = new Map<string, string>();
      let beforeWrite: (() => Promise<void>) | undefined;
      const ctx: Record<string, unknown> = {
        indexedDB: new IDBFactory(),
        IDBKeyRange,
        AbortSignal,
        location: { hostname: '127.0.0.1' },
        localStorage: {
          getItem: (k: string) => cache.get(k),
          setItem: (k: string, v: string) => cache.set(k, v),
          removeItem: (k: string) => cache.delete(k),
        },
        document: { documentElement: { classList: { add() {} } } },
        fetch: async (_: string, init: { body: string }) => {
          if (beforeWrite && JSON.parse(init.body).value) {
            const run = beforeWrite;
            beforeWrite = undefined;
            await run();
          }
          const response = await post(init.body);
          if (response.status === 409) conflicts++;
          return response;
        },
      };
      ctx.window = ctx;
      vm.runInNewContext(source, ctx, { filename: sourceUrl.href });
      const store = ctx.HLabsStorage as Store;
      await store.connect();
      await store.syncLocalModels();
      return {
        read: () => store.getSetting('modelSettings'),
        pull: () => store.syncLocalModels(),
        race(fn: () => Promise<void>) {
          beforeWrite = fn;
        },
        async write(value: Catalog) {
          await store.setSetting('modelSettings', value);
          await store.syncLocalModels();
        },
      };
    }
    const a = await client();
    await a.write({
      customProviders: [
        {
          id: 'one',
          apiKey: 'synthetic',
          baseUrl: 'https://example.invalid/v1',
          models: [{ id: 'a' }, { id: 'b' }],
        },
      ],
      disabledModels: [],
    });
    const b = await client();
    assert.match((await a.read()).customProviders[0].apiKey || '', /^hlabs-ref-/);
    const changes = await b.read();
    changes.disabledModels = ['a'];
    await b.write(changes);
    await a.write({ ...(await a.read()), sharedEffort: 'high' });
    assert.deepEqual(Array.from((await a.read()).disabledModels), ['a']);
    await b.pull();
    assert.equal((await b.read()).sharedEffort, 'high');
    const edit = await a.read();
    edit.customProviders[0].models.push({ id: 'c' });
    a.race(async () => {
      const other = await b.read();
      other.customProviders[0].models.push({ id: 'd' });
      other.disabledModels.push('b');
      await b.write(other);
    });
    await a.write(edit);
    assert.equal(conflicts, 1);
    assert.deepEqual(Array.from((await a.read()).customProviders[0].models, (m) => m.id).sort(), [
      'a',
      'b',
      'c',
      'd',
    ]);
    assert.deepEqual(Array.from((await a.read()).disabledModels), ['a', 'b']);
    await b.write({ customProviders: [], disabledModels: [] });
    await a.write({ ...(await a.read()), sharedEffort: 'low' });
    assert.equal((await a.read()).customProviders.length, 0);
    assert.equal((await a.read()).sharedEffort, 'low');
  }
);

test('first device sync keeps distinct providers and sends the acknowledged timestamp on the next read', async () => {
  const local = { id: 'local', baseUrl: 'https://local.invalid', models: [] };
  const remote = { id: 'remote', baseUrl: 'https://remote.invalid', models: [] };
  const calls: { since?: number; baseAt?: number; value?: Catalog; at?: number }[] = [];
  const ctx: Record<string, unknown> = {
    indexedDB: new IDBFactory(),
    IDBKeyRange,
    AbortSignal,
    hlabsDesktop: true,
    location: { hostname: 'localhost' },
    localStorage: { getItem: () => null, removeItem: () => {} },
    fetch: async (_: string, init: { body: string }) => {
      const body = JSON.parse(init.body);
      calls.push(body);
      if (body.since) return Response.json({ enabled: true, unchanged: true });
      if (body.value) return Response.json({ enabled: true, ...body });
      return Response.json({
        enabled: true,
        at: 1,
        value: { customProviders: [remote], disabledModels: [] },
        selected: '',
      });
    },
  };
  ctx.window = ctx;
  vm.runInNewContext(source, ctx, { filename: sourceUrl.href });
  const store = ctx.HLabsStorage as Store;
  await store.connect();
  await store.setSetting('modelSettings', { customProviders: [local], disabledModels: [] });
  await store.syncLocalModels();
  assert.equal(calls.length, 3);
  assert.equal(calls[1].baseAt, 1);
  assert.ok(calls[1].at);
  assert.equal(calls[2].since, calls[1].at);
  assert.deepEqual(
    Array.from((await store.getSetting('modelSettings')).customProviders, (p) => p.id),
    ['local', 'remote']
  );
});
