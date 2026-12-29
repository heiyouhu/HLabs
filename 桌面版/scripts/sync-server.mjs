#!/usr/bin/env node
/**
 * Hot-sync server-only artifacts after a web fix — no Electron rebuild.
 *
 * The packaged app (and the staged dev runtime) contain a *copy* of the web
 * app's `dist/` + `public/`. A server/UI bug fix therefore needs a multi-GB
 * `npm run dist` cycle just to refresh two folders. This script refreshes
 * exactly those two, keeps `node_modules` as staged, backs up what it
 * replaces, and re-applies the ad-hoc signature so the bundle still launches
 * (macOS seals resources; an edited bundle loses its signature).
 *
 * Replacement is copy-to-a-temp-dir then rename, not delete-then-copy. A
 * failure at any step — including codesign or strict verify — renames the
 * backups back onto the live paths (and removes newly created targets), and
 * `codesign` failure exits non-zero. Old backups are pruned only after success.
 *
 * Usage:
 *   node scripts/sync-server.mjs [--target=app|dev|all] [--dry-run]
 *
 * Rollback: each target keeps `<name>.bak-<timestamp>` next to the replaced
 * folder — `mv` it back (and re-run the codesign line printed on failure).
 */
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { newestMtimeMs } from './mtime.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(DESKTOP_ROOT, '..');
const WEB_ROOT = path.join(REPO_ROOT, '网页版');

const APP_SERVER = path.join(
  DESKTOP_ROOT,
  'release/mac-arm64/HLabs.app/Contents/Resources/runtime/server'
);
const APP_BUNDLE = path.join(DESKTOP_ROOT, 'release/mac-arm64/HLabs.app');
const DEV_SERVER = path.join(DESKTOP_ROOT, '.runtime/server');

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(path.resolve(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

function uniqueStamp() {
  return `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}`;
}

function resolveSources(webRoot, allowStale) {
  const dist = path.join(webRoot, 'dist');
  const publicDir = path.join(webRoot, 'public');
  const entry = path.join(dist, 'server.js');
  if (!existsSync(entry)) {
    throw new Error(`${dist}/server.js 不存在：先运行 (cd 网页版 && npm run build)`);
  }
  if (!existsSync(path.join(publicDir, 'index.html'))) {
    throw new Error(`${publicDir}/index.html 不存在`);
  }
  // Refuse to hot-sync a build that predates its own sources: this script is
  // used precisely to avoid a full repack, so shipping a stale dist/ into a
  // packaged app is the failure mode it must not have.
  if (!allowStale) {
    const srcNewest = newestMtimeMs(path.join(webRoot, 'src'));
    if (srcNewest > statSync(entry).mtimeMs) {
      throw new Error(
        '网页版 dist/ 已过期：src/ 中有文件比 dist/server.js 新。先运行 (cd 网页版 && npm run build)，' +
          '或显式使用 --allow-stale。'
      );
    }
  }
  return { dist, publicDir };
}

/**
 * Put `backup` back at `destination`. Used when a later step fails after the
 * live tree was already renamed aside.
 */
export function restoreReplacedTree(destination, backup) {
  if (!existsSync(backup)) return;
  if (existsSync(destination)) {
    const wreck = `${destination}.rollback-${uniqueStamp()}`;
    renameSync(destination, wreck);
    rmSync(wreck, { recursive: true, force: true });
  }
  renameSync(backup, destination);
}

/**
 * Replace `destination` with a copy of `src`.
 *
 * The copy lands in a sibling temp directory first; the live tree is then
 * renamed to `backup` and the temp directory renamed into place. Renaming a
 * directory is atomic on one filesystem, so readers never see a half-deleted
 * tree. If any step throws, the backup is renamed back and the temp directory
 * is removed — the previous tree is still at `destination`.
 *
 * @param {string} src
 * @param {string} destination
 * @param {{
 *   copy?: typeof cpSync,
 *   rename?: typeof renameSync,
 *   backup?: string,
 *   staging?: string,
 *   filter?: (entry: string) => boolean,
 * }} [hooks]
 * @returns {{ backup: string | null }}
 */
export function replaceTree(src, destination, hooks = {}) {
  const copy = hooks.copy ?? cpSync;
  const rename = hooks.rename ?? renameSync;
  const backup = hooks.backup ?? `${destination}.bak-${uniqueStamp()}`;
  const staging = hooks.staging ?? `${destination}.incoming-${uniqueStamp()}`;
  let movedAside = false;
  try {
    const copyOptions = {
      recursive: true,
      dereference: false,
      verbatimSymlinks: true,
    };
    if (hooks.filter) copyOptions.filter = hooks.filter;
    copy(src, staging, copyOptions);
    if (existsSync(destination)) {
      rename(destination, backup);
      movedAside = true;
    }
    rename(staging, destination);
    return { backup: movedAside ? backup : null };
  } catch (error) {
    let restoreError = null;
    if (movedAside) {
      try {
        restoreReplacedTree(destination, backup);
      } catch (err) {
        restoreError = err;
      }
    }
    if (existsSync(staging)) {
      try {
        rmSync(staging, { recursive: true, force: true });
      } catch {
        // already gone
      }
    }
    if (restoreError) {
      throw new AggregateError(
        [error, restoreError],
        `替换目录失败且回滚失败；备份保留在 ${backup}`
      );
    }
    throw error;
  }
}

/**
 * Drop old `<name>.bak-*` directories. A missing target is not an error:
 * `npm run sync:server` defaults to `--target=all`, and a checkout that has
 * `.runtime` but no packaged `.app` must still update the dev tree.
 */
export function pruneBackups(serverDir, { keep = 3, dryRun = false, log = console.log } = {}) {
  if (dryRun) return;
  if (!serverDir || !existsSync(serverDir)) return;
  let entries;
  try {
    entries = readdirSync(serverDir);
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    throw err;
  }
  for (const name of ['dist', 'public']) {
    const matching = entries.filter((entry) => entry.startsWith(`${name}.bak-`)).sort();
    const stale = matching.slice(0, Math.max(0, matching.length - keep));
    for (const entry of stale) {
      rmSync(path.join(serverDir, entry), { recursive: true, force: true });
      log(`  清理旧备份 ${entry}`);
    }
  }
}

function spawnFailed(result) {
  return !result || Boolean(result.error) || result.status !== 0;
}

function exitStatus(result) {
  const status = result && result.status;
  return typeof status === 'number' && status > 0 ? status : 1;
}

/**
 * Re-sign `appBundle`. Returns 0 only when both the ad-hoc signature and
 * `codesign --verify --strict` succeed. A missing `codesign` binary is a
 * failure (spawn status is null), not a warning that the sync succeeded.
 *
 * @param {string} appBundle
 * @param {typeof spawnSync} [spawnImpl]
 * @returns {number}
 */
export function resignBundle(appBundle, spawnImpl = spawnSync) {
  const sign = spawnImpl(
    'codesign',
    ['--force', '--sign', '-', '--identifier', 'com.hlabs.desktop', appBundle],
    { stdio: 'inherit' }
  );
  if (spawnFailed(sign)) {
    const detail = sign?.error?.message || `exit ${sign?.status}`;
    console.error(
      `\nad-hoc 重签失败（${detail}）。热同步失败。可手动执行：` +
        `codesign --force --sign - --identifier com.hlabs.desktop "${appBundle}"`
    );
    return exitStatus(sign);
  }
  console.log('已重新应用 ad-hoc 签名');

  // Re-check with --strict: this is the check notarization and spctl depend on,
  // and it is the only one that catches a dangling symlink in the runtime
  // (plain `codesign --verify` returns 0 for a bundle with broken links).
  const verify = spawnImpl('codesign', ['--verify', '--strict', appBundle], {
    encoding: 'utf-8',
  });
  if (!spawnFailed(verify)) {
    console.log('codesign --verify --strict 通过');
    return 0;
  }
  const first = `${verify?.stdout || ''}${verify?.stderr || ''}`.trim().split('\n')[0] || '';
  console.error(
    '\ncodesign --verify --strict 未通过（exit ' +
      `${verify?.status}）；该应用无法公证，spctl 会拒绝。热同步失败。\n` +
      (first ? `   ${first}\n` : '') +
      '   最常见原因：运行时里有悬空符号链接 —— 检查 网页版/scripts/vendor-dsh.sh 的 rsync --exclude。'
  );
  return exitStatus(verify);
}

function syncTarget(label, serverDir, sources, deps, applied) {
  if (!existsSync(serverDir)) {
    deps.log(`跳过 ${label}：${serverDir} 不存在`);
    return false;
  }
  deps.log(`\n=== ${label}: ${serverDir}`);
  for (const [name, src] of [
    ['dist', sources.dist],
    ['public', sources.publicDir],
  ]) {
    const destination = path.join(serverDir, name);
    deps.log(`  ${name}: ${src} → ${destination}`);
    if (deps.dryRun) continue;
    const replaced = replaceTree(src, destination, {
      copy: deps.copy,
      filter: (entry) => path.basename(entry) !== '.DS_Store',
    });
    // Record every replacement (including newly created paths with no backup),
    // so a later target or codesign failure can restore exact prior state.
    applied.push({ destination, backup: replaced.backup });
    if (replaced.backup) {
      deps.log(`  备份: ${path.basename(replaced.backup)}`);
    }
  }
  return true;
}

function rollbackApplied(applied, error) {
  let failures = 0;
  for (const step of [...applied].reverse()) {
    try {
      if (step.backup) {
        restoreReplacedTree(step.destination, step.backup);
      } else if (existsSync(step.destination)) {
        const wreck = `${step.destination}.rollback-${uniqueStamp()}`;
        renameSync(step.destination, wreck);
        rmSync(wreck, { recursive: true, force: true });
      }
    } catch (restoreErr) {
      failures += 1;
      const detail = restoreErr instanceof Error ? restoreErr.message : String(restoreErr);
      error(`回滚失败 ${step.destination}：${detail}`);
    }
  }
  return failures;
}

/**
 * Run a hot sync. The return value is the process exit code (`0` only when
 * every write succeeded and, if an app bundle was present, resign succeeded).
 *
 * @param {{
 *   webRoot: string,
 *   targets: { label: string, serverDir: string }[],
 *   appBundle?: string,
 *   dryRun?: boolean,
 *   allowStale?: boolean,
 *   resign?: (appBundle: string) => number,
 *   copy?: typeof cpSync,
 *   log?: (message: string) => void,
 *   error?: (message: string) => void,
 * }} options
 * @returns {number}
 */
export function syncServer(options) {
  const log = options.log ?? console.log;
  const error = options.error ?? console.error;
  const dryRun = Boolean(options.dryRun);
  const resign = options.resign ?? resignBundle;
  const applied = [];
  // The first resign call mutates the bundle's seal before its strict verify
  // finishes. If anything then forces a rollback of the server directories, the
  // restored files no longer match that seal — the bundle must be re-signed with
  // the rolled-back content or it is left launch-invalid despite "rollback".
  let resignTouchedBundle = false;
  const rollbackAndResign = () => {
    const failures = rollbackApplied(applied, error);
    let resignCode = 0;
    if (
      failures === 0 &&
      resignTouchedBundle &&
      options.appBundle &&
      existsSync(options.appBundle)
    ) {
      log('已回滚目录，正在用回滚后的内容重新签名应用包。');
      try {
        resignCode = resign(options.appBundle);
      } catch (err) {
        resignCode = 1;
        error(`回滚后重新签名失败：${err instanceof Error ? err.message : String(err)}`);
      }
      if (resignCode !== 0) {
        error('回滚后的应用包未能重新签名，热同步失败；请重新运行 stage 或手动重签。');
      }
    }
    return { failures, resignCode };
  };
  try {
    const sources = resolveSources(options.webRoot, Boolean(options.allowStale));
    let changed = false;
    for (const target of options.targets) {
      changed =
        syncTarget(
          target.label,
          target.serverDir,
          sources,
          { dryRun, log, copy: options.copy },
          applied
        ) || changed;
    }
    // Sign only after every target has been written. A missing bundle (dev
    // tree only) has nothing to sign and is still a successful sync.
    if (!dryRun && changed && options.appBundle && existsSync(options.appBundle)) {
      resignTouchedBundle = true;
      const code = resign(options.appBundle);
      if (code !== 0) {
        error('重签失败，正在回滚已替换的目录。');
        const { failures, resignCode } = rollbackAndResign();
        if (failures > 0) return 1;
        if (resignCode !== 0)
          return typeof resignCode === 'number' && resignCode > 0 ? resignCode : 1;
        return typeof code === 'number' && code > 0 ? code : 1;
      }
    }
    if (!dryRun) {
      for (const target of options.targets) pruneBackups(target.serverDir, { log });
    }
    log(
      dryRun
        ? '\n[dry-run] 未写入任何文件'
        : '\n完成。重启 HLabs.app（或开发模式）后生效；页面刷新即可拿到新的前端资源。'
    );
    return 0;
  } catch (err) {
    rollbackAndResign();
    error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

function selectedTargets(flag) {
  const all = [
    { label: '打包应用', serverDir: APP_SERVER },
    { label: '开发 runtime', serverDir: DEV_SERVER },
  ];
  if (flag === 'app') return all.slice(0, 1);
  if (flag === 'dev') return all.slice(1);
  return all;
}

if (isDirectRun()) {
  const flags = new Set(process.argv.slice(2));
  const targetFlag =
    [...flags].find((flag) => flag.startsWith('--target='))?.split('=')[1] || 'all';
  if (!['app', 'dev', 'all'].includes(targetFlag)) {
    console.error(`unknown target: ${targetFlag}`);
    process.exit(2);
  }
  process.exit(
    syncServer({
      webRoot: WEB_ROOT,
      targets: selectedTargets(targetFlag),
      appBundle: APP_BUNDLE,
      dryRun: flags.has('--dry-run'),
      allowStale: flags.has('--allow-stale'),
    })
  );
}
