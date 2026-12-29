// Isolated local comparison. Never read the user's .env or inherit provider keys.
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const web = fileURLToPath(new URL('../网页版/', import.meta.url));
const runtime = process.env.HLABS_BENCH_RUNTIME && resolve(process.env.HLABS_BENCH_RUNTIME);
const node = runtime ? join(runtime, 'node/bin/node') : process.execPath;
const mode = process.argv[2] ?? 'lazy';
assert.ok(['lazy', 'eager'].includes(mode));
const probe = createServer().listen(0, '127.0.0.1');
await once(probe, 'listening');
const port = probe.address().port;
await new Promise((resolve) => probe.close(resolve));
const base = 'http://127.0.0.1:' + port;
const home = await mkdtemp(join(tmpdir(), 'hlabs-bench-'));
const start = performance.now();
const child = spawn(node, ['dist/server.js'], {
  cwd: runtime ? join(runtime, 'server') : web,
  env: {
    PATH: process.env.PATH,
    HOME: home,
    HOST: '127.0.0.1',
    NODE_ENV: 'test',
    PORT: String(port),
    HLABS_DATA_HOME: join(home, 'data'),
    HLABS_DSH_HOME: join(home, 'code'),
    HLABS_DSH_NO_INHERIT: '1',
    HLABS_DSH_EAGER: mode === 'eager' ? '1' : '0',
    HLABS_NODE_BIN: node,
    ...(runtime ? { HLABS_DSH_BIN: join(runtime, 'dsh/apps/cli/lib/bin.js') } : {}),
  },
  stdio: 'ignore',
});
const exited = once(child, 'close').catch((error) => {
  console.error(error.message);
});
function sample() {
  const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,rss='], {
    encoding: 'utf8',
  })
    .trim()
    .split('\n')
    .map((r) => r.trim().split(/\s+/).map(Number));
  const pids = new Set([child.pid]);
  for (let size = 0; size !== pids.size;) {
    size = pids.size;
    for (const [pid, parent] of rows) if (pids.has(parent)) pids.add(pid);
  }
  return {
    processes: pids.size,
    rssMiB: Math.round(rows.reduce((sum, [pid, , kb]) => sum + (pids.has(pid) ? kb : 0), 0) / 1024),
  };
}
async function wait(path, accept) {
  const end = performance.now() + 45000;
  while (performance.now() < end && child.pid && child.exitCode === null) {
    const response = await fetch(base + path, {
      signal: AbortSignal.timeout(2000),
    }).catch(() => null);
    if (response?.ok) {
      const body = await response.json();
      if (accept(body)) return body;
      if (body.state === 'error') throw Error('Harness failed');
    }
    await sleep(80);
  }
  throw Error('Timeout: ' + path);
}
try {
  const initial = await wait('/api/health', () => true);
  const readyMs = Math.round(performance.now() - start);
  await sleep(5500);
  const idle = sample();
  const state = (await wait('/api/dsh/status', () => true)).state;
  console.log({ mode, readyMs, initial: initial.dsh, state, idle });
  assert.equal(state, mode === 'lazy' ? 'idle' : 'ready');
  if (mode === 'lazy') assert.equal(idle.processes, 1);
  const code = performance.now();
  if (process.argv.includes('--browser')) {
    const { chromium } = createRequire(join(web, 'package.json'))('@playwright/test');
    const browser = await chromium.launch({
      channel: process.env.HLABS_E2E_CHANNEL || 'chrome',
    });
    try {
      const page = await browser.newPage();
      await page.goto(base);
      await page.locator('#workspace-switch').click();
      let loadingPages = 0;
      page.on('response', (res) => {
        if (res.request().isNavigationRequest() && res.status() === 503) loadingPages++;
      });
      const time = performance.now();
      await Promise.all([
        page.waitForResponse(
          (res) =>
            res.url().startsWith(base + '/harness/') &&
            res.request().isNavigationRequest() &&
            res.status() === 200,
          { timeout: 45000 },
        ),
        page.locator('#mode-capsule [data-mode="code"]').click(),
      ]);
      await page.waitForLoadState('domcontentloaded');
      console.log({ codeNavigationMs: Math.round(performance.now() - time), loadingPages });
      assert.ok(loadingPages <= 1, 'Code reloaded before Harness became ready');
    } finally {
      await browser.close();
    }
  } else if (mode === 'lazy') {
    const r = await fetch(base + '/api/dsh/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: true }),
    });
    assert.equal(r.status, 200);
  }
  await wait('/api/dsh/status', (v) => v.state === 'ready');
  const r = await fetch(base + '/harness/', { redirect: 'manual' });
  if (r.status === 303) {
    const cookie = r.headers.get('set-cookie')?.split(';')[0];
    assert.match(cookie, /^dsh-auth-/);
    const page = await fetch(base + '/harness/', {
      headers: { cookie },
      redirect: 'manual',
    });
    assert.equal(page.status, 200);
    await page.arrayBuffer();
  } else assert.equal(r.status, 200);
  console.log({
    probeMs: Math.round(performance.now() - code),
    active: sample(),
  });
} finally {
  child.kill('SIGTERM');
  await exited;
  await rm(home, { recursive: true, force: true });
}
