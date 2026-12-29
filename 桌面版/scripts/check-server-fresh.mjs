#!/usr/bin/env node
/**
 * The staged runtime carries a *copy* of the web app's `dist/` + `public/`, and
 * nothing verified that the copy still matched its source.
 *
 * The failure this closes: `.runtime/server/public/index.html` sat at v2.4.0
 * while `网页版/` was already v2.5.0, and `.runtime/server/dist/server.js`
 * differed from `网页版/dist/server.js` — the staged desktop app was running
 * code a release behind while every repository gate stayed green. The only
 * signal was a hand-run `npm run sync:server`, which is exactly the step that
 * gets forgotten.
 *
 * Comparison of the two trees is by CONTENT HASH, not mtime. `check-lib-fresh.mjs`
 * can use mtimes because `tsc` writes `lib/` in one pass, but a copy leaves the
 * destination's mtime at whatever the source had — so a tree staged from an
 * *older* build can look newer than the build it should match. That is not
 * hypothetical: the stale runtime above had `dist/` mtimes within a second of
 * the fresh build's. Judging the staged tree by mtime would fail a normal stage.
 *
 * Two extra gates sit in front of that hash, and both exit non-zero:
 * - a runtime is already staged but `网页版/dist` (or `dist/server.js`) is gone
 * - `src/` is newer than `dist/server.js`. mtime is only a hint that the build
 *   is stale; it is not how the trees are compared, but the hint is a hard gate.
 *
 * A missing runtime directory is not staleness — it only means nothing has been
 * staged yet, and `npm run stage` creates it. A missing `dist/` with no runtime
 * is the same "not built yet" skip.
 *
 * Usage: node scripts/check-server-fresh.mjs
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, readlinkSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { collectNewerThan, newestMtimeMs } from './mtime.mjs';
import { stripSourceMapDirectives } from './source-maps.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(HERE, '..');
const WEB_ROOT = path.resolve(DESKTOP_ROOT, '..', '网页版');

/** `sync-server.mjs` filters this out on copy, so it must not count as a diff. */
const IGNORED = new Set(['.DS_Store']);

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(path.resolve(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

/**
 * sha256 of every file under `dir`, keyed by path relative to `dir`.
 *
 * Source maps and their directives are omitted from staged builds.
 * Symlinks are recorded as a `link:<target>` digest rather than followed: the
 * runtime intentionally contains links into the vendored harness, and reading
 * through one would compare the target's bytes instead of the link itself.
 */
function hashTree(dir) {
  const out = new Map();
  const walk = (current, prefix) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (IGNORED.has(entry.name)) continue;
      const full = path.join(current, entry.name);
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        // Record the link TARGET, not the bytes it points at: the runtime
        // intentionally links into the vendored harness, and following the link
        // would compare the target's content instead of the link itself.
        out.set(rel, `link:${readlinkSync(full)}`);
      } else if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        if (entry.name.endsWith('.map')) continue;
        const contents = entry.name.endsWith('.js')
          ? stripSourceMapDirectives(readFileSync(full, 'utf-8'))
          : readFileSync(full);
        out.set(rel, createHash('sha256').update(contents).digest('hex'));
      }
    }
  };
  walk(dir, '');
  return out;
}

/**
 * @param {{
 *   desktopRoot?: string,
 *   webRoot?: string,
 *   log?: (message: string) => void,
 *   error?: (message: string) => void,
 * }} [options]
 * @returns {number} process exit code
 */
export function checkServerFresh(options = {}) {
  const desktopRoot = options.desktopRoot ?? DESKTOP_ROOT;
  const webRoot = options.webRoot ?? WEB_ROOT;
  const log = options.log ?? console.log;
  const error = options.error ?? console.error;

  const targets = [
    { label: 'dev', serverDir: path.join(desktopRoot, '.runtime', 'server') },
    {
      label: 'app',
      serverDir: path.join(
        desktopRoot,
        'release',
        'mac-arm64',
        'HLabs.app',
        'Contents',
        'Resources',
        'runtime',
        'server'
      ),
    },
  ];
  const trees = [
    { name: 'dist', source: path.join(webRoot, 'dist') },
    { name: 'public', source: path.join(webRoot, 'public') },
  ];
  const distEntry = path.join(webRoot, 'dist', 'server.js');
  const present = targets.filter((target) => existsSync(target.serverDir));
  const distMissing = !existsSync(trees[0].source) || !existsSync(distEntry);
  const publicMissing =
    !existsSync(trees[1].source) || !existsSync(path.join(webRoot, 'public', 'index.html'));

  // A staged runtime with nothing to compare against is stale, not "unbuilt".
  // No runtime and no dist is the fresh-checkout skip.
  if (distMissing || publicMissing) {
    if (present.length > 0) {
      error(
        'runtime 已存在，但网页版 dist/ 或 public/index.html 缺失。' +
          '已 stage 的桌面运行时没有完整的可对照源构建，新鲜度检查失败。\n' +
          '  先运行 (cd 网页版 && npm run build)，再运行 npm run sync:server。'
      );
      return 1;
    }
    log('网页版 dist/ 或 public/ 不完整（尚未构建）— 跳过新鲜度检查；npm run build 会生成');
    return 0;
  }

  // mtime is only a hint that sources moved. The staged-tree diff below stays a
  // content hash so a normal stage (whose copy mtimes do not match the source)
  // is not reported stale. The hint itself is still a hard failure: a dist that
  // predates src/ must not pass just because the runtime was copied from it.
  const distTime = statSync(distEntry).mtimeMs;
  const srcNewest = newestMtimeMs(path.join(webRoot, 'src'));
  if (srcNewest > distTime) {
    const stale = collectNewerThan(path.join(webRoot, 'src'), distTime);
    const shown = stale.slice(0, 8);
    const detail = shown.length
      ? `\n  比 dist/server.js 新的源文件（mtime 提示）：\n    ${shown.join('\n    ')}` +
        (stale.length > shown.length ? `\n    …另有 ${stale.length - shown.length} 个` : '')
      : '';
    error(
      '网页版 dist/ 已过期：src/ 中有文件比 dist/server.js 新。' +
        'mtime 不能代替内容比对，但这条门禁说明构建没有跟上源码。' +
        `${detail}\n  重新构建（cd 网页版 && npm run build）。若 runtime 是拷贝，构建后再运行 npm run sync:server。`
    );
    return 1;
  }

  if (!existsSync(trees[1].source)) {
    error('网页版 public/ 不存在，无法与已 stage 的 runtime 比较。');
    return 1;
  }

  if (present.length === 0) {
    log(
      '没有已 stage 的 runtime（.runtime/server 与 release/.../runtime/server 均不存在）' +
        '— 跳过新鲜度检查；npm run stage 会生成'
    );
    return 0;
  }

  const problems = [];
  for (const target of present) {
    for (const tree of trees) {
      const staged = path.join(target.serverDir, tree.name);
      if (!existsSync(staged)) {
        problems.push(`[${target.label}] ${tree.name}/ 缺失：${staged}`);
        continue;
      }
      const sourceHashes = hashTree(tree.source);
      const stagedHashes = hashTree(staged);

      const changed = [];
      for (const [rel, hash] of sourceHashes) {
        const other = stagedHashes.get(rel);
        if (other === undefined) changed.push(`新增 ${rel}`);
        else if (other !== hash) changed.push(`内容不同 ${rel}`);
      }
      for (const rel of stagedHashes.keys()) {
        if (!sourceHashes.has(rel)) changed.push(`已删除 ${rel}`);
      }

      if (changed.length > 0) {
        const shown = changed.slice(0, 8);
        const more = changed.length - shown.length;
        problems.push(
          `[${target.label}] ${tree.name}/ 与网页版不一致（${changed.length} 个文件）:\n` +
            shown.map((line) => `        ${line}`).join('\n') +
            (more > 0 ? `\n        …另有 ${more} 个` : '')
        );
      }
    }
  }

  if (problems.length > 0) {
    error(
      'runtime 内的 server 拷贝已过期：桌面版跑的是旧版网页代码，而仓库里的门禁全绿。\n\n' +
        problems.map((problem) => `  ${problem}`).join('\n') +
        '\n\n  运行 npm run sync:server 重新同步（会备份被替换的目录并重做 ad-hoc 签名）。'
    );
    return 1;
  }

  const checked = present.map((target) => target.label).join(', ');
  log(`runtime server 拷贝与网页版一致（已校验：${checked}）`);
  return 0;
}

if (isDirectRun()) {
  process.exit(checkServerFresh());
}
