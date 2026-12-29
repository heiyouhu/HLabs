#!/usr/bin/env node
/**
 * `package.json` `main` is `lib/main.js`, and `lib/` is a build artifact that is
 * NOT in version control — so `npm start` used to launch whatever `lib/` happened
 * to contain. `npm run build` cleans `lib/` before `tsc`; this gate catches stale
 * files from manual/partial builds as well as mtimes and missing outputs.
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { collectNewerThan, newestMtimeMs } from './mtime.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(HERE, '..');

function listFiles(dir, suffix) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, suffix));
    else if (entry.isFile() && entry.name.endsWith(suffix)) out.push(full);
  }
  return out;
}

export function checkLibFresh(options = {}) {
  const desktopRoot = options.desktopRoot ?? DESKTOP_ROOT;
  const log = options.log ?? console.log;
  const error = options.error ?? console.error;
  const electronDir = path.join(desktopRoot, 'electron');
  const libDir = path.join(desktopRoot, 'lib');

  if (!existsSync(libDir)) {
    log('lib/ 不存在（尚未构建）— 跳过新鲜度检查；npm start / npm run dist 会先构建');
    return 0;
  }

  const expected = new Set(
    listFiles(electronDir, '.ts')
      .filter((file) => !file.endsWith('.d.ts'))
      .map((file) => `${path.relative(electronDir, file).slice(0, -3)}.js`)
  );
  const actual = new Set(listFiles(libDir, '.js').map((file) => path.relative(libDir, file)));
  const missing = [...expected].filter((file) => !actual.has(file));
  const orphan = [...actual].filter((file) => !expected.has(file));
  if (missing.length > 0 || orphan.length > 0) {
    error(
      `lib/ 与 electron/ 文件集合不一致（缺失：${missing.join(', ') || '无'}；残留：${
        orphan.join(', ') || '无'
      }）。\n  运行 npm run build 重新编译（会先清理 lib/）。`
    );
    return 1;
  }

  const sourcesNewest = newestMtimeMs(electronDir);
  const libNewest = newestMtimeMs(libDir);
  if (sourcesNewest > libNewest) {
    const stale = collectNewerThan(electronDir, libNewest);
    const detail =
      stale.length > 0 ? `\n  electron/ 中比 lib/ 新的文件：\n    ${stale.join('\n    ')}` : '';
    error(`lib/ 已过期：electron/ 的源码比 lib/ 里的构建产物新。${detail}\n  运行 npm run build。`);
    return 1;
  }

  if (
    !existsSync(path.join(libDir, 'main.js')) ||
    !statSync(path.join(libDir, 'main.js')).isFile()
  ) {
    error('lib/main.js 不存在，桌面入口未构建。请运行 npm run build。');
    return 1;
  }

  log(`lib/ 新鲜度检查通过（产物最新 ${new Date(libNewest).toISOString()}）`);
  return 0;
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(path.resolve(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  process.exit(checkLibFresh());
}
