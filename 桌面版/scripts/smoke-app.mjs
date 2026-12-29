#!/usr/bin/env node
/**
 * Smoke test for the packaged artifact — boots the real HLabs.app.
 *
 * `smoke-runtime.mjs` proves the staged runtime works when that script starts the
 * server itself; nothing exercised what electron-builder actually produced, so a
 * bundle with a broken extraResources layout, a stale runtime or a missing ad-hoc
 * signature could ship with every check green. This launches the bundle's own
 * binary, probes /api/health, compares the bundled version metadata against the
 * repository, and asserts the shutdown left no process behind.
 *
 * Usage:
 *   node scripts/smoke-app.mjs [--app <path-to-.app>]
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(DESKTOP_ROOT, '..');

const argv = process.argv.slice(2);
const appFlag = argv.indexOf('--app');
const appArg =
  (appFlag >= 0 ? argv[appFlag + 1] : undefined) ??
  argv.find((arg) => arg.startsWith('--app='))?.slice('--app='.length) ??
  path.join('release', 'mac-arm64', 'HLabs.app');

/**
 * The bundle's physical path.
 *
 * `ps` prints the physical path of a process (`/private/tmp/...` for `/tmp/...`),
 * so matching its output against a symlinked spelling found nothing and made the
 * zero-leftover assertion below pass while orphans were still running. Resolving
 * once here keeps the spawn path and the match on the same string.
 */
const APP = (() => {
  const resolved = path.resolve(DESKTOP_ROOT, appArg);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
})();
const APP_CONTENTS = path.join(APP, 'Contents');
const APP_BINARY = path.join(APP_CONTENTS, 'MacOS', path.basename(APP).replace(/\.app$/, ''));
const APP_VERSIONS = path.join(APP_CONTENTS, 'Resources', 'runtime', 'versions.json');

/**
 * Where the shell publishes the port it actually bound.
 *
 * `~/Library/Application Support/HLabs/server-port.json` cannot answer this: it
 * holds only the PREFERRED port, and `choosePort` deliberately never writes a
 * fallback back (electron/server-manager.ts), so a taken preferred port sends the
 * app to an OS-assigned one that no file records. The log line the shell writes
 * right before spawning the server — "启动本地服务：…（端口 12345）" — covers both
 * cases. Only content appended after our own spawn is scanned, so an earlier run's
 * line cannot be mistaken for this launch's.
 */
const SERVER_LOG = path.join(homedir(), 'Library', 'Logs', 'HLabs', 'server.log');

const PORT_TIMEOUT_MS = 90_000;
const HEALTH_TIMEOUT_MS = 60_000;
const EXIT_GRACE_MS = 20_000;

function fail(message) {
  console.error(`\n[smoke:app] FAIL: ${message}`);
  process.exitCode = 1;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

function gitOutput(args) {
  const result = spawnSync('git', ['-C', REPO_ROOT, ...args], { encoding: 'utf-8' });
  if (result.status !== 0) return '';
  return (result.stdout || '').trim();
}

/** Bytes appended to the log since `offset`, or the whole file when it rotated. */
function readNewLog(offset) {
  let buffer;
  try {
    buffer = readFileSync(SERVER_LOG);
  } catch {
    return '';
  }
  return buffer.subarray(buffer.length < offset ? 0 : offset).toString('utf-8');
}

function parsePort(text) {
  const matches = [...text.matchAll(/端口\s*(\d+)/g)];
  return matches.length > 0 ? Number.parseInt(matches[matches.length - 1][1], 10) : 0;
}

/** Every process the bundle owns — helpers, the runtime's node, the harness — runs from inside it. */
function processesMatching(fragment) {
  const result = spawnSync('ps', ['-ax', '-o', 'pid=,command='], { encoding: 'utf-8' });
  return (result.stdout || '').split('\n').filter((line) => {
    // Only our own pid is excluded, by pid rather than by command text: the caller's
    // `--app` argument is on this script's own command line, and a substring match
    // on the script name also skipped real leftovers whose path merely contained it.
    return line.includes(fragment) && Number.parseInt(line, 10) !== process.pid;
  });
}

async function main() {
  console.log(`[smoke:app] app=${APP}`);
  if (!existsSync(APP)) throw new Error(`缺少 ${APP}；请先运行 npm run dist:dir`);
  if (!existsSync(APP_BINARY)) throw new Error(`缺少 ${APP_BINARY}；请先运行 npm run dist:dir`);
  if (!existsSync(APP_VERSIONS)) {
    throw new Error(
      `缺少 ${APP_VERSIONS}；产物没有携带运行时，请先运行 npm run stage && npm run dist:dir`
    );
  }

  let versions;
  try {
    versions = JSON.parse(readFileSync(APP_VERSIONS, 'utf-8'));
  } catch (error) {
    throw new Error(`无法解析 ${APP_VERSIONS}：${error instanceof Error ? error.message : error}`);
  }
  const pkg = JSON.parse(readFileSync(path.join(DESKTOP_ROOT, 'package.json'), 'utf-8'));
  console.log(
    `[smoke:app] bundled runtime: hlabsVersion=${versions.hlabsVersion} node=${versions.node} ` +
      `arch=${versions.arch} dshMode=${versions.dshMode} gitSha=${versions.gitSha || '?'}`
  );

  const logOffset = existsSync(SERVER_LOG) ? statSync(SERVER_LOG).size : 0;
  const logTail = [];
  const child = spawn(APP_BINARY, [], { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  console.log(`[smoke:app] app pid=${child.pid}`);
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
  child.on('error', (error) => {
    exitReason = `spawn error: ${error.message}`;
  });
  child.on('exit', (code, signal) => {
    exitReason = signal ? `signal ${signal}` : `exit code ${code}`;
  });

  try {
    console.log('[smoke:app] 1/4 等待应用发布端口…');
    const port = await waitFor(
      '应用端口',
      async () => {
        if (exitReason) throw new Error(`应用提前退出（${exitReason}）\n${logTail.join('\n')}`);
        return parsePort(readNewLog(logOffset)) || null;
      },
      PORT_TIMEOUT_MS
    );
    console.log(`[smoke:app]    ok: 端口 ${port}`);

    console.log('[smoke:app] 2/4 等待 /api/health…');
    const health = await waitFor(
      'HTTP 服务',
      async () => {
        if (exitReason) throw new Error(`应用提前退出（${exitReason}）\n${logTail.join('\n')}`);
        return fetchHealth(port);
      },
      HEALTH_TIMEOUT_MS
    );
    console.log(
      `[smoke:app]    ok: v${health.version} dsh=${health.dsh} codeMode=${health.codeModeEnabled}`
    );

    console.log('[smoke:app] 3/4 校验版本元数据…');
    if (versions.hlabsVersion !== pkg.version) {
      throw new Error(
        `版本不一致：产物 runtime/versions.json 的 hlabsVersion=${versions.hlabsVersion}，` +
          `桌面版/package.json version=${pkg.version}；请重新运行 npm run stage && npm run dist:dir`
      );
    }
    // The running server reports the version it was built from (网页版/package.json
    // copied into the staged server). Anything else means the bundle was packed
    // from a different staged runtime than the versions.json it ships with.
    if (health.version !== versions.hlabsVersion) {
      throw new Error(
        `/api/health 报告 v${health.version}，但产物内 versions.json 是 ${versions.hlabsVersion}；` +
          '应用运行的运行时与打包元数据不是同一次 stage 的产物'
      );
    }
    console.log(`[smoke:app]    ok: hlabsVersion=${versions.hlabsVersion}`);

    console.log('[smoke:app] 4/4 比对 gitSha…');
    const head = gitOutput(['rev-parse', 'HEAD']);
    if (!head) {
      console.warn('[smoke:app]    warn: 读不到当前 HEAD，跳过 gitSha 比对');
    } else if (!versions.gitSha) {
      console.warn('[smoke:app]    warn: versions.json 没有 gitSha，跳过比对');
    } else if (head !== versions.gitSha) {
      // A dirty tree (and therefore a moved HEAD) is normal in CI and locally, so
      // this is provenance for the report, not a gate.
      console.warn(
        `[smoke:app]    warn: 产物 gitSha=${versions.gitSha.slice(0, 12)} 与当前 HEAD=` +
          `${head.slice(0, 12)} 不一致（stagedAt=${versions.stagedAt ?? '?'}, gitDirty=${versions.gitDirty ?? '?'}）`
      );
    } else {
      console.log(`[smoke:app]    ok: gitSha=${head.slice(0, 12)}`);
    }
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
    console.error(logTail.join('\n'));
    const appended = readNewLog(logOffset).trim();
    if (appended)
      console.error(`[smoke:app] server.log 新增内容（尾部）：\n${appended.slice(-2000)}`);
  } finally {
    if (child.pid && !exitReason) {
      // SIGTERM to the app itself, not its group: the DETACHED server and harness
      // are in their own groups, and the app's before-quit handler is what stops
      // them. Killing the group here would skip that and orphan both.
      try {
        process.kill(child.pid, 'SIGTERM');
      } catch {
        // already gone
      }
      const deadline = Date.now() + EXIT_GRACE_MS;
      while (!exitReason && Date.now() < deadline) await sleep(250);
      if (!exitReason) {
        console.warn('[smoke:app] 应用未在宽限期内退出，强制结束');
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          try {
            process.kill(child.pid, 'SIGKILL');
          } catch {
            // already gone
          }
        }
        await sleep(500);
      }
    }
    await sleep(500);

    // Anything still alive under the bundle was orphaned by a crash or a hard
    // kill. Sweep it, because a leftover server keeps the port and shows up in the
    // next run's process list.
    const strays = processesMatching(APP_CONTENTS);
    for (const line of strays) {
      const pid = Number.parseInt(line.trim().split(/\s+/)[0], 10);
      if (!Number.isInteger(pid) || pid <= 0) continue;
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
    if (strays.length > 0) {
      await sleep(500);
      console.warn(`[smoke:app] 已清理 ${strays.length} 个残留进程：\n${strays.join('\n')}`);
    }
    const residual = processesMatching(APP_CONTENTS);
    if (residual.length > 0) fail(`退出后仍有残留进程：\n${residual.join('\n')}`);
  }

  if (!process.exitCode) {
    console.log('[smoke:app] PASS — 打包产物启动、/api/health 可用、版本元数据一致、退出零残留');
  }
}

try {
  await main();
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
