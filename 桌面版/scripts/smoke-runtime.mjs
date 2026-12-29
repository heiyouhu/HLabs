#!/usr/bin/env node
/**
 * Standalone smoke test for the staged runtime — no Electron involved.
 *
 * Boots runtime/node on runtime/server, waits for /api/health and the embedded
 * DeepSeek Harness to become ready, fetches the proxied /harness/ page, then
 * shuts the process group down and asserts no server/harness process survives.
 *
 * Usage:
 *   node scripts/smoke-runtime.mjs [--pruned] [--adopt-pruned]
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(HERE, '..');
const RUNTIME = path.join(DESKTOP_ROOT, '.runtime');
const flags = new Set(process.argv.slice(2));
const USE_PRUNED = flags.has('--pruned');
const ADOPT = flags.has('--adopt-pruned');
/**
 * Skip the embedded-harness half of the smoke run. The vendored harness is
 * 1.6 GB and is deliberately NOT in version control (see
 * 网页版/DSH_PROVENANCE.txt), so CI cannot stage it; this lets the server boot,
 * static-serving and shutdown paths still be exercised there.
 */
const SKIP_DSH = flags.has('--skip-dsh');

const NODE_BIN = path.join(RUNTIME, 'node', 'bin', 'node');
const SERVER_ENTRY = path.join(RUNTIME, 'server', 'dist', 'server.js');
const DSH_ROOT = path.join(RUNTIME, USE_PRUNED ? 'dsh-pruned' : 'dsh');
const DSH_BIN = path.join(DSH_ROOT, 'apps', 'cli', 'lib', 'bin.js');

function fail(message) {
  console.error(`\n[smoke] FAIL: ${message}`);
  process.exitCode = 1;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen({ port: 0, host: '127.0.0.1' }, () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// The web app writes the dsh pidfile as a JSON record ({pid, owner, ...});
// older builds wrote a bare pid. parseInt on the JSON form yields NaN, which
// silently disabled this script's "harness must be gone" assertion.
async function readDshPid(file) {
  try {
    const text = (await readFile(file, 'utf-8')).trim();
    if (/^\d+$/.test(text)) return Number.parseInt(text, 10);
    const rec = JSON.parse(text);
    return typeof rec?.pid === 'number' && Number.isInteger(rec.pid) && rec.pid > 0 ? rec.pid : 0;
  } catch {
    return 0;
  }
}

function processesMatching(fragment) {
  const result = spawnSync('ps', ['-ax', '-o', 'pid=,command='], { encoding: 'utf-8' });
  return (result.stdout || '')
    .split('\n')
    .filter((line) => line.includes(fragment) && !line.includes('smoke-runtime'));
}

/**
 * Count the symlinks under `dir` and list the ones whose target does not resolve,
 * or null when the scan itself could not run.
 *
 * rsync's `-l` (implied by `-a`) copies a symlink without validating its target,
 * so excluding a package directory in prepare-runtime.mjs leaves links pointing at
 * nothing. Nothing else here notices — the harness boots fine without those
 * packages — while after-pack.cjs rejects the packaged bundle over a single broken
 * link. (Targets are resolved in Node rather than with `! -exec test -e {} \;` to
 * keep the whole scan to one `find` pass; the listing of ~7,200 absolute paths is
 * ~1 MB, so the buffer has to be raised past spawnSync's 1 MB default.)
 */
function scanSymlinks(dir) {
  const result = spawnSync('find', [dir, '-type', 'l', '-print'], {
    encoding: 'utf-8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) return null;
  const links = (result.stdout || '').split('\n').filter(Boolean);
  return { total: links.length, dangling: links.filter((link) => !existsSync(link)) };
}

async function waitFor(label, promiseFn, timeoutMs, intervalMs = 300) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await promiseFn();
    if (value) return value;
    if (Date.now() > deadline)
      throw new Error(`${label} 在 ${Math.round(timeoutMs / 1000)}s 内未就绪`);
    await sleep(intervalMs);
  }
}

async function fetchHealth(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(2000),
    });
    if (!response.ok) return null;
    const data = await response.json();
    return data.status === 'ok' ? data : null;
  } catch {
    return null;
  }
}

async function fetchDshStatus(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/dsh/status`, {
      signal: AbortSignal.timeout(2000),
    });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

async function main() {
  console.log(`[smoke] runtime=${RUNTIME}`);
  if (!existsSync(NODE_BIN)) throw new Error(`缺少 ${NODE_BIN}；请先运行 npm run stage`);
  if (!existsSync(SERVER_ENTRY)) throw new Error(`缺少 ${SERVER_ENTRY}；请先运行 npm run stage`);
  if (!SKIP_DSH && !existsSync(DSH_BIN)) {
    throw new Error(`缺少 ${DSH_BIN}；请先运行 npm run stage（或加 --skip-dsh）`);
  }
  console.log(
    SKIP_DSH
      ? '[smoke] harness=skipped (--skip-dsh)'
      : `[smoke] harness=${USE_PRUNED ? 'pruned' : 'full'} (${DSH_BIN})`
  );

  // Checked before anything boots: a tree that after-pack.cjs would reject cannot
  // pass this gate, and finding that out costs one `find` instead of a full
  // harness startup. Nothing is spawned yet, so failing here needs no cleanup —
  // `fail` has already suppressed the PASS line through exitCode.
  console.log('[smoke] 校验 .runtime 无悬空符号链接…');
  const symlinks = scanSymlinks(RUNTIME);
  if (symlinks === null) {
    fail(`无法扫描 ${RUNTIME} 的符号链接（find 失败）`);
    return;
  }
  if (symlinks.dangling.length > 0) {
    fail(
      `${RUNTIME} 内有 ${symlinks.dangling.length} 条悬空符号链接（dangling symlink）：` +
        'codesign --verify --strict 会以 "No such file or directory" 失败，公证与 spctl 随之失败。' +
        '修好 rsync --exclude 列表后重新运行 npm run stage。\n  ' +
        symlinks.dangling.slice(0, 10).join('\n  ')
    );
    return;
  }
  console.log(`[smoke]    ok: 无悬空符号链接（扫描 ${symlinks.total} 条链接）`);

  const temp = await mkdtemp(path.join(tmpdir(), 'hlabs-smoke-'));
  const dshHome = path.join(temp, 'dsh-home');
  const workspace = path.join(temp, 'workspace');
  const dataHome = path.join(temp, 'data');
  await mkdir(dshHome, { recursive: true });
  await mkdir(workspace, { recursive: true });
  await mkdir(dataHome, { recursive: true });

  const port = await findFreePort();
  const logTail = [];
  const child = spawn(NODE_BIN, [SERVER_ENTRY], {
    cwd: path.join(RUNTIME, 'server'),
    env: {
      ...process.env,
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      PORT: String(port),
      LOG_LEVEL: 'debug',
      HLABS_DSH_HOME: dshHome,
      ...(SKIP_DSH ? { HLABS_DSH_DISABLED: '1' } : { HLABS_DSH_BIN: DSH_BIN }),
      HLABS_NODE_BIN: NODE_BIN,
      HLABS_DEFAULT_WORKSPACE: workspace,
      // Without this the server defaults to `<server dir>/.hlabs-data`
      // (网页版/src/config.ts), i.e. it writes a real sync store INSIDE the
      // staged runtime that `extraResources` packages into the app.
      HLABS_DATA_HOME: dataHome,
      PATH: `${path.dirname(NODE_BIN)}${path.delimiter}${process.env.PATH ?? ''}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  console.log(`[smoke] server pid=${child.pid} port=${port}`);
  const capture = (chunk, stream) => {
    const text = chunk.toString('utf-8');
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      logTail.push(`[${stream}] ${line}`);
      if (process.env.SMOKE_VERBOSE === '1') console.log(`  ${line}`);
    }
    if (logTail.length > 200) logTail.splice(0, logTail.length - 200);
  };
  child.stdout?.on('data', (chunk) => capture(chunk, 'out'));
  child.stderr?.on('data', (chunk) => capture(chunk, 'err'));

  let exitReason = null;
  child.on('exit', (code, signal) => {
    exitReason = signal ? `signal ${signal}` : `exit code ${code}`;
  });

  const dshPidFile = path.join(dshHome, 'hlabs-dsh.pid');
  let dshPid = 0;
  /** True when the harness half of the run was skipped (--skip-dsh). */
  let dshSkipped = SKIP_DSH;

  try {
    console.log('[smoke] 1/4 等待 /api/health…');
    const health = await waitFor(
      'HTTP 服务',
      async () => {
        if (exitReason) throw new Error(`服务进程提前退出（${exitReason}）\n${logTail.join('\n')}`);
        return fetchHealth(port);
      },
      30_000
    );
    console.log(
      `[smoke]    ok: v${health.version} dsh=${health.dsh} codeMode=${health.codeModeEnabled}`
    );

    if (SKIP_DSH) {
      console.log('[smoke] 2/4 跳过 DeepSeek Harness（--skip-dsh）');
      console.log('[smoke] 3/4 校验静态服务与安全头…');
      const home = await fetch(`http://127.0.0.1:${port}/`);
      const csp = String(home.headers.get('content-security-policy') ?? '');
      if (home.status !== 200) throw new Error(`/ 返回 HTTP ${home.status}`);
      if (!csp.includes("default-src 'self'")) throw new Error('缺少严格 CSP');
      console.log(`[smoke]    ok: / HTTP ${home.status}；CSP 已设置`);
      console.log('[smoke] 4/4 退出并断言无残留进程…');
      // Fall through to the shared cleanup/PASS tail rather than returning here:
      // an early return skipped the PASS line (and its exit-code contract).
      dshSkipped = true;
    } else {
      console.log('[smoke] 2/4 等待 DeepSeek Harness ready…');
      const startCode = await fetch(`http://127.0.0.1:${port}` + '/api/dsh/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: true }),
        signal: AbortSignal.timeout(5000),
      });
      if (!startCode.ok && startCode.status !== 409) throw new Error('Harness 启动请求失败');
      await startCode.body?.cancel();
      const dsh = await waitFor(
        'DeepSeek Harness',
        async () => {
          if (exitReason)
            throw new Error(`服务进程提前退出（${exitReason}）\n${logTail.join('\n')}`);
          const status = await fetchDshStatus(port);
          if (status?.state === 'error') {
            throw new Error(`Harness 启动失败：${status.error}\n${status.logTail ?? ''}`);
          }
          return status?.state === 'ready' ? status : null;
        },
        150_000
      );
      console.log(`[smoke]    ok: state=${dsh.state} url=${dsh.url}`);

      dshPid = await readDshPid(dshPidFile);

      console.log('[smoke] 3/4 校验代理与安全头…');
      const page = await fetch(`http://127.0.0.1:${port}/harness/`, {
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      });
      if (page.status !== 200 && page.status !== 303) {
        throw new Error(`/harness/ 返回 HTTP ${page.status}`);
      }
      if (page.status === 303 && !/dsh-auth-/.test(String(page.headers.get('set-cookie') ?? ''))) {
        throw new Error('/harness/ 303 未携带 dsh 信任 cookie');
      }
      const home = await fetch(`http://127.0.0.1:${port}/`);
      const csp = String(home.headers.get('content-security-policy') ?? '');
      if (!csp.includes("default-src 'self'")) throw new Error('缺少严格 CSP');
      console.log(`[smoke]    ok: /harness/ HTTP ${page.status}；CSP 已设置`);

      console.log('[smoke] 4/4 退出并断言无残留进程…');
    }
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
    console.error(logTail.join('\n'));
  } finally {
    if (child.pid && !exitReason) {
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        // already gone
      }
      const deadline = Date.now() + 10_000;
      while (!exitReason && Date.now() < deadline) await sleep(200);
      if (!exitReason) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // already gone
        }
        await sleep(500);
      }
    }
    await sleep(500);
    const serverPid = child.pid ?? 0;
    if (serverPid && pidAlive(serverPid)) {
      try {
        process.kill(-serverPid, 'SIGKILL');
      } catch {
        // ignore
      }
      fail(`服务进程 ${serverPid} 退出后仍存活`);
    }
    if (dshPid && pidAlive(dshPid)) {
      try {
        process.kill(-dshPid, 'SIGKILL');
      } catch {
        try {
          process.kill(dshPid, 'SIGKILL');
        } catch {
          // ignore
        }
      }
      fail(`Harness 进程 ${dshPid} 退出后仍存活`);
    }
    const strayServer = processesMatching(SERVER_ENTRY);
    const strayDsh = processesMatching(DSH_BIN);
    if (strayServer.length > 0) fail(`发现残留服务进程：\n${strayServer.join('\n')}`);
    if (strayDsh.length > 0) fail(`发现残留 Harness 进程：\n${strayDsh.join('\n')}`);

    if (!process.exitCode && ADOPT && USE_PRUNED) {
      console.log('[smoke] 冒烟通过，采纳剪裁版 dsh → runtime/dsh');
      spawnSync('rsync', ['-a', '--delete', `${DSH_ROOT}/`, path.join(RUNTIME, 'dsh') + '/'], {
        stdio: 'inherit',
      });
      const versionsFile = path.join(RUNTIME, 'versions.json');
      try {
        const versions = JSON.parse(readFileSync(versionsFile, 'utf-8'));
        versions.dshMode = 'pruned';
        writeFileSync(versionsFile, `${JSON.stringify(versions, null, 2)}\n`);
      } catch (error) {
        fail(`更新 versions.json 失败：${error instanceof Error ? error.message : error}`);
      }
    }

    await rm(temp, { recursive: true, force: true });
  }

  if (!process.exitCode) {
    console.log(
      dshSkipped
        ? '[smoke] PASS — 独立运行时启动、静态服务可用、退出零残留（Harness 已跳过）'
        : '[smoke] PASS — 独立运行时启动、Harness 就绪、代理可用、退出零残留'
    );
  }
}

await main();
