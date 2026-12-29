#!/usr/bin/env node
/**
 * Stage the self-contained production runtime under 桌面版/.runtime:
 *
 *   runtime/
 *   ├── node/bin/node          official Node.js (checksum-verified)
 *   ├── server/                compiled web server + public/ + prod node_modules
 *   ├── dsh/                   vendored DeepSeek Harness (full copy)
 *   ├── dsh-pruned/            prod-only harness install (--prune)
 *   └── versions.json
 *
 * Usage:
 *   node scripts/prepare-runtime.mjs [--prune] [--skip-web-build] [--skip-dsh] [--arch=arm64]
 *
 * The pruned candidate is never packaged directly: validate it with
 * `npm run smoke:pruned` (optionally `--adopt-pruned`) first.
 */
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { chmod, readFile } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { collectNewerThan, newestMtimeMs } from './mtime.mjs';
import { stripSourceMapDirectives } from './source-maps.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(DESKTOP_ROOT, '..');
const WEB_ROOT = path.join(REPO_ROOT, '网页版');
const RUNTIME = path.join(DESKTOP_ROOT, '.runtime');
const CACHE = path.join(DESKTOP_ROOT, '.cache');
const NODE_VERSION = '22.22.3';

const flags = new Set(process.argv.slice(2));
const WITH_PRUNE = flags.has('--prune');
const SKIP_WEB_BUILD = flags.has('--skip-web-build');
const SKIP_DSH = flags.has('--skip-dsh');
const ALLOW_STALE = flags.has('--allow-stale');
const ARCH = process.argv.find((arg) => arg.startsWith('--arch='))?.split('=')[1] || process.arch;
if (!['arm64', 'x64'].includes(ARCH)) {
  throw new Error(`unsupported arch: ${ARCH}`);
}

/**
 * Refuse to stage a `dist/` that is older than the sources it was built from.
 *
 * All three packaging paths only checked that `dist/server.js` EXISTS, so a
 * stale build could be shipped silently — the packaged app would run code that
 * no longer matches the repository, and nothing downstream could tell. Compare
 * `src/**` against `dist/server.js` and fail loudly (override with
 * `--allow-stale` when a deliberate mismatch is intended).
 */
function assertDistFresh() {
  const entry = path.join(WEB_ROOT, 'dist', 'server.js');
  if (!existsSync(entry)) {
    throw new Error('网页版 dist/server.js 不存在，请先运行 npm run build');
  }
  const srcNewest = newestMtimeMs(path.join(WEB_ROOT, 'src'));
  const distTime = statSync(entry).mtimeMs;
  if (srcNewest > distTime) {
    const stale = collectNewerThan(path.join(WEB_ROOT, 'src'), distTime);
    const detail = stale.length ? `\n  比 dist 新的源文件：\n    ${stale.join('\n    ')}` : '';
    const message =
      `网页版 dist/ 已过期：src/ 中有文件比 dist/server.js 新。` +
      `${detail}\n  重新构建（npm --prefix 网页版 run build），或显式使用 --allow-stale。`;
    if (ALLOW_STALE) {
      console.warn(`warn: ${message}`);
    } else {
      throw new Error(message);
    }
  }
}

function run(command, args, options = {}) {
  console.log(`$ ${command} ${args.join(' ')}`);
  const result = spawnSync(command, args, { stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} exited with status ${result.status}`);
}

/**
 * Run a git command and return its trimmed stdout, or '' on any failure.
 * Used for provenance only — a missing git binary must never fail a build.
 */
function gitOutput(args) {
  const result = spawnSync('git', ['-C', REPO_ROOT, ...args], { encoding: 'utf-8' });
  if (result.status !== 0) return '';
  return (result.stdout || '').trim();
}

function dirSize(target) {
  const result = spawnSync('du', ['-sh', target], { encoding: 'utf-8' });
  return result.stdout.trim().split('\t')[0] || '?';
}

async function buildWeb() {
  if (SKIP_WEB_BUILD) {
    console.log('跳过网页版构建（--skip-web-build）');
  } else {
    run('npm', ['run', 'build'], { cwd: WEB_ROOT });
  }
  // Never stage a dist/ that predates its own sources.
  assertDistFresh();
}

/**
 * Remove source maps from a staged tree and drop the `sourceMappingURL`
 * comments that point at them.
 *
 * Source maps are a development affordance. Shipping them into the installer
 * discloses the full original source of the packaged build and inflates the
 * bundle — the release DMG carried 12,222 of them. The comments must go too:
 * leaving a dangling reference makes devtools log a fetch error for every file.
 */
export function stripSourceMaps(dir) {
  let removed = 0;
  const walk = (current) => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (entry.isFile() && entry.name.endsWith('.map')) {
        rmSync(full);
        removed += 1;
        continue;
      }
      if (entry.isFile() && entry.name.endsWith('.js')) {
        const text = readFileSync(full, 'utf-8');
        if (!text.includes('sourceMappingURL')) continue;
        const cleaned = stripSourceMapDirectives(text);
        if (cleaned !== text) writeFileSync(full, cleaned, 'utf-8');
      }
    }
  };
  walk(dir);
  if (removed > 0) console.log(`stripped ${removed} source map(s) from ${path.basename(dir)}`);
  return removed;
}

function stageServer(serverDir) {
  rmSync(serverDir, { recursive: true, force: true });
  mkdirSync(serverDir, { recursive: true });
  const copyOptions = { recursive: true, dereference: false, verbatimSymlinks: true };
  cpSync(path.join(WEB_ROOT, 'dist'), path.join(serverDir, 'dist'), copyOptions);
  cpSync(path.join(WEB_ROOT, 'public'), path.join(serverDir, 'public'), copyOptions);
  cpSync(path.join(WEB_ROOT, 'package.json'), path.join(serverDir, 'package.json'));
  cpSync(path.join(WEB_ROOT, 'package-lock.json'), path.join(serverDir, 'package-lock.json'));
  run('npm', ['ci', '--omit=dev', '--no-audit', '--no-fund', '--ignore-scripts'], {
    cwd: serverDir,
  });
  stripSourceMaps(serverDir);
  assertNoDanglingSymlinks(serverDir);
  console.log(`server staged: ${dirSize(serverDir)}`);
}

/**
 * Heavy packages deliberately left out of the shipped harness.
 *
 * These are the prebuilt binaries of two OPTIONAL agent backends:
 * `@openai/codex` (275 MB) and `@anthropic-ai/claude-agent-sdk` (190 MB), pulled
 * in by packages/subagent/subagent-codex and …/subagent-claude-code. Together
 * they are ~465 MB of a ~1.6 GB runtime — 28% of the installed app — to run
 * OTHER vendors' coding agents, which is not what this app's Code mode does (it
 * runs the embedded DeepSeek Harness).
 *
 * Excluding them is safe for the boot path: neither package is statically
 * imported (verified — the only importers are their own subagent packages, which
 * the CLI does not depend on), and `npm run smoke` boots the harness to ready.
 * The honest cost: if a user selects the Codex or Claude-Code subagent backend
 * inside Code mode, that backend will report a missing package.
 *
 * Set HLABS_STAGE_KEEP_AGENT_SDKS=1 to ship them anyway.
 *
 * Excluding a package here is only half the job — the links pointing at it have
 * to be excluded with it, or the staged tree ships dangling symlinks. See
 * OPTIONAL_AGENT_SDK_LINK_EXCLUDES below.
 */
const OPTIONAL_AGENT_SDK_EXCLUDES = [
  '.pnpm/@openai+codex*',
  '.pnpm/@anthropic-ai+claude-agent-sdk-darwin-*',
  '.pnpm/@anthropic-ai+claude-agent-sdk-linux-*',
  '.pnpm/@anthropic-ai+claude-agent-sdk-win32-*',
];

/**
 * The links that point at the packages excluded above.
 *
 * `rsync -a` implies `-l`, which copies a symlink as a symlink without ever
 * looking at what it points to. Excluding a package's directory therefore leaves
 * every link to it dangling, and a single dangling link makes
 * `codesign --verify --strict` fail with "No such file or directory" (the
 * non-strict check still returns 0) — which stops the build in after-pack.cjs,
 * after the whole runtime has already been copied.
 *
 * pnpm publishes a package twice: in the hidden `.pnpm/node_modules` mirror and
 * in the `node_modules` of every workspace package that depends on it, so both
 * shapes have to be listed. The `.pnpm/<name>@<version>_<hash>` directory cannot
 * be named literally — the hash tracks the dependency graph — hence the wildcard.
 */
const OPTIONAL_AGENT_SDK_LINK_EXCLUDES = [
  'node_modules/.pnpm/node_modules/@openai/codex',
  'node_modules/.pnpm/node_modules/@openai/codex-darwin-arm64',
  'node_modules/.pnpm/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64',
  'packages/subagent/subagent-codex/node_modules/@openai/codex',
  'node_modules/.pnpm/@anthropic-ai+claude-agent-sdk@*/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64',
];

/**
 * Count the symlinks under `dir` and list the ones whose target does not resolve.
 * Returns null when the scan itself could not run.
 *
 * Resolving the targets in Node keeps this to one `find` pass: the
 * `! -exec test -e {} \;` form used by after-pack.cjs forks a process per link,
 * ~10s for the ~7,200 links in the harness tree against ~0.7s here. That also
 * means the whole listing has to fit in a buffer — their absolute paths alone are
 * ~1 MB, past spawnSync's 1 MB default, which kills the child with ENOBUFS.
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

/**
 * Refuse to stage a tree containing dangling symlinks.
 *
 * after-pack.cjs already rejects a bundle that contains one, but that verdict
 * arrives at the very end of the packaging run. The links are created here, so
 * this is where the mistake is still cheap to see and fix.
 */
function assertNoDanglingSymlinks(dir) {
  const scan = scanSymlinks(dir);
  if (!scan) {
    throw new Error(`无法扫描 ${dir} 的符号链接（find 失败），拒绝发布未校验的 runtime`);
  }
  if (scan.dangling.length > 0) {
    throw new Error(
      `${scan.dangling.length} dangling symlink(s) in the staged tree.` +
        ' Fix the copy/exclude rules before packaging — codesign --verify --strict rejects broken links.\n  ' +
        scan.dangling.slice(0, 10).join('\n  ')
    );
  }
  console.log(`no dangling symlinks in ${path.basename(dir)} (${scan.total} link(s))`);
}

/**
 * Links to optional SDK packages excluded by rsync can be missed by a hard-coded
 * relative path when a workspace gains a new importer. Remove only dangling
 * links that point at those excluded packages; unrelated broken links still
 * fail assertNoDanglingSymlinks.
 */
export function cleanExcludedSdkLinks(dir) {
  const removed = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isSymbolicLink() && !existsSync(full)) {
        const target = readlinkSync(full);
        if (/@openai[+/]codex|@anthropic-ai[+/]claude-agent-sdk/.test(`${full}\n${target}`)) {
          unlinkSync(full);
          removed.push(full);
        }
      }
    }
  };
  walk(dir);
  return removed;
}

export function publishRuntimeDirectory(staging, runtime, hooks = {}) {
  const rename = hooks.rename ?? renameSync;
  const exists = hooks.exists ?? existsSync;
  const remove = hooks.rm ?? ((target, options) => rmSync(target, options));
  const backup = `${staging}.previous`;
  let movedOld = false;
  try {
    if (exists(runtime)) {
      rename(runtime, backup);
      movedOld = true;
    }
    rename(staging, runtime);
  } catch (error) {
    if (movedOld && !exists(runtime)) {
      try {
        rename(backup, runtime);
      } catch (restoreError) {
        throw new AggregateError(
          [error, restoreError],
          `runtime 发布失败且旧 runtime 回滚失败；旧目录保留在 ${backup}`
        );
      }
    }
    throw error;
  }
  if (movedOld) {
    try {
      remove(backup, { recursive: true, force: true });
    } catch {
      // The new runtime is already published; an ignored .cache leftover is harmless.
    }
  }
}

function stageDshFull(dest) {
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  const keepSdks = process.env.HLABS_STAGE_KEEP_AGENT_SDKS === '1';
  const excludeArgs = keepSdks
    ? []
    : [...OPTIONAL_AGENT_SDK_EXCLUDES, ...OPTIONAL_AGENT_SDK_LINK_EXCLUDES].flatMap((pattern) => [
        '--exclude',
        pattern,
      ]);
  if (!keepSdks) {
    console.log(
      '省略可选的 Codex / Claude-Code 子代理二进制（HLABS_STAGE_KEEP_AGENT_SDKS=1 可保留）'
    );
  }
  run('rsync', [
    '-a',
    '--delete',
    '--exclude',
    '.git',
    '--exclude',
    '.DS_Store',
    ...excludeArgs,
    `${path.join(WEB_ROOT, 'dsh')}/`,
    `${dest}/`,
  ]);
  cleanExcludedSdkLinks(dest);
  assertNoDanglingSymlinks(dest);
  console.log(`dsh (full) staged: ${dirSize(dest)}`);
}

/**
 * Experimental prod-only install. The workspace is copied without
 * node_modules and reinstalled with `--prod`, so pnpm keeps the workspace
 * layout (configTrees relative paths stay valid) while dropping dev deps.
 * Must pass `npm run smoke:pruned` before adoption.
 */
function stageDshPruned(dest) {
  const src = path.join(CACHE, 'dsh-prune-src');
  rmSync(src, { recursive: true, force: true });
  mkdirSync(src, { recursive: true });
  run('rsync', [
    '-a',
    '--exclude',
    'node_modules',
    '--exclude',
    '.git',
    '--exclude',
    '.DS_Store',
    `${path.join(WEB_ROOT, 'dsh')}/`,
    `${src}/`,
  ]);
  const installArgs = [
    'install',
    '--prod',
    '--frozen-lockfile',
    '--ignore-scripts',
    '--config.confirmModulesPurge=false',
  ];
  try {
    run('pnpm', [...installArgs, '--offline'], { cwd: src });
  } catch {
    console.warn('offline 安装失败，回退联网安装（仅使用本地锁文件）');
    run('pnpm', installArgs, { cwd: src });
  }
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  run('rsync', ['-a', '--delete', `${src}/`, `${dest}/`]);
  cleanExcludedSdkLinks(dest);
  assertNoDanglingSymlinks(dest);
  console.log(`dsh (pruned) staged: ${dirSize(dest)}`);
}

async function download(url, file) {
  console.log(`下载 ${url}`);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} -> HTTP ${response.status}`);
  const buffer = Buffer.from(await response.arrayBuffer());
  writeFileSync(file, buffer, { mode: 0o600 });
}

/**
 * Delete a Node archive and its checksum file after verification fails.
 * Missing paths are ignored. Returns the paths that were actually removed.
 *
 * The bytes stay out of the cache until `verifyNodeArchive` passes and the
 * temp download is renamed into place, so a bad file cannot become the next
 * run's "already downloaded" hit. This helper is what the retry uses to drop
 * a cache entry that was already there.
 *
 * @param {{ archive?: string, sums?: string }} files
 * @param {{ existsSync?: typeof existsSync, rmSync?: typeof rmSync }} [io]
 * @returns {string[]}
 */
export function discardCorruptNodeCache(files, io = {}) {
  const exists = io.existsSync ?? existsSync;
  const remove = io.rmSync ?? ((target, options) => rmSync(target, options));
  const removed = [];
  for (const file of [files.archive, files.sums]) {
    if (typeof file !== 'string' || file.length === 0) continue;
    if (!exists(file)) continue;
    remove(file, { force: true });
    removed.push(file);
  }
  return removed;
}

function isChecksumError(err) {
  const message = err instanceof Error ? err.message : String(err);
  return message.includes('checksum mismatch') || message.includes('absent from SHASUMS256.txt');
}

async function verifyNodeArchive(archivePath, sumsPath, archiveName) {
  const line = (await readFile(sumsPath, 'utf-8'))
    .split(/\r?\n/)
    .find((row) => row.endsWith(`  ${archiveName}`));
  if (!line) throw new Error(`${archiveName} is absent from SHASUMS256.txt`);
  const expected = line.split(/\s+/)[0];
  const actual = createHash('sha256')
    .update(await readFile(archivePath))
    .digest('hex');
  if (actual !== expected) throw new Error(`checksum mismatch for ${archiveName}`);
}

/** Download to a temp file next to `destination`. The caller renames it after checksum. */
async function downloadToTemp(url, destination) {
  const tmp = `${destination}.${process.pid}.partial`;
  rmSync(tmp, { force: true });
  try {
    await download(url, tmp);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
  return tmp;
}

/**
 * Ensure the cached Node archive matches SHASUMS256.
 *
 * Downloads land in `*.partial` and are renamed onto the cache path only after
 * the checksum matches. A mismatch deletes the archive and the checksum file
 * and retries the download once; a second failure exits via the thrown error.
 */
async function ensureNodeArchive(archive, sums, archiveName, archiveUrl, sumsUrl) {
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    let archiveTmp = null;
    let sumsTmp = null;
    try {
      if (!existsSync(archive)) archiveTmp = await downloadToTemp(archiveUrl, archive);
      if (!existsSync(sums)) sumsTmp = await downloadToTemp(sumsUrl, sums);
      await verifyNodeArchive(archiveTmp ?? archive, sumsTmp ?? sums, archiveName);
      if (archiveTmp) renameSync(archiveTmp, archive);
      if (sumsTmp) renameSync(sumsTmp, sums);
      return;
    } catch (err) {
      if (archiveTmp) rmSync(archiveTmp, { force: true });
      if (sumsTmp) rmSync(sumsTmp, { force: true });
      const retry = attempt === 1 && isChecksumError(err);
      if (!retry) throw err;
      console.warn(
        `Node 校验失败，删除缓存并重试一次：${err instanceof Error ? err.message : err}`
      );
      discardCorruptNodeCache({ archive, sums });
    }
  }
}

async function ensureNode(runtimeRoot) {
  const folder = `node-v${NODE_VERSION}-darwin-${ARCH}`;
  const archiveName = `${folder}.tar.gz`;
  const releaseRoot = `https://nodejs.org/download/release/v${NODE_VERSION}`;
  const archive = path.join(CACHE, archiveName);
  const sums = path.join(CACHE, `node-v${NODE_VERSION}-SHASUMS256.txt`);
  mkdirSync(CACHE, { recursive: true });
  await ensureNodeArchive(
    archive,
    sums,
    archiveName,
    `${releaseRoot}/${archiveName}`,
    `${releaseRoot}/SHASUMS256.txt`
  );

  const extract = path.join(CACHE, 'node-extract');
  rmSync(extract, { recursive: true, force: true });
  mkdirSync(extract, { recursive: true });
  run('tar', ['-xzf', archive, '-C', extract, `${folder}/bin/node`]);
  const source = path.join(extract, folder, 'bin', 'node');
  const destinationDir = path.join(runtimeRoot, 'node', 'bin');
  rmSync(path.join(runtimeRoot, 'node'), { recursive: true, force: true });
  mkdirSync(destinationDir, { recursive: true });
  const destination = path.join(destinationDir, 'node');
  // Fresh copy (not a tar-extracted clone) so macOS code-signature state is valid.
  await pipeline(createReadStream(source), createWriteStream(destination, { flags: 'wx' }));
  await chmod(destination, 0o755);
  rmSync(extract, { recursive: true, force: true });

  if (ARCH === process.arch) {
    const check = spawnSync(destination, ['--version'], { encoding: 'utf-8' });
    if (check.status !== 0 || check.stdout.trim() !== `v${NODE_VERSION}`) {
      throw new Error(`bundled Node failed verification: ${check.stderr || check.status}`);
    }
  }
  console.log(`node staged: ${dirSize(path.join(runtimeRoot, 'node'))}`);
}

// Only share the tested Darwin arm64 build carried by the pinned Harness.
// Unknown runtimes, pruned candidates and Code-free builds keep the verified standalone Node.
const SHARED_NODE_VERSION = '24.24.0';
const SHARED_NODE_SHA256 = '83f766c7d54f39f0f8f99bf6ae4364c1db505399c2fb270155d3d975d2789c37';
async function shareHarnessNode(staging) {
  if (
    process.platform !== 'darwin' ||
    ARCH !== 'arm64' ||
    ARCH !== process.arch ||
    process.env.HLABS_SEPARATE_NODE === '1'
  )
    return false;
  const binary = path.join(staging, 'dsh/node/bin/node');
  if (!existsSync(binary)) return false;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(binary)) hash.update(chunk);
  if (hash.digest('hex') !== SHARED_NODE_SHA256) return false;
  const check = spawnSync(binary, ['--version'], { encoding: 'utf8' });
  if (check.status !== 0 || check.stdout.trim() !== 'v' + SHARED_NODE_VERSION) return false;
  const bin = path.join(staging, 'node/bin');
  mkdirSync(bin, { recursive: true });
  symlinkSync('../../dsh/node/bin/node', path.join(bin, 'node'));
  console.log('node shared with Harness: v' + SHARED_NODE_VERSION);
  return true;
}

async function main() {
  mkdirSync(CACHE, { recursive: true });
  const staging = path.join(
    CACHE,
    `runtime-staging-${process.pid}-${randomBytes(4).toString('hex')}`
  );
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  try {
    await buildWeb();
    stageServer(path.join(staging, 'server'));
    if (!SKIP_DSH) {
      stageDshFull(path.join(staging, 'dsh'));
      const fusion = path.join(DESKTOP_ROOT, 'assets/fusion/stage.cjs');
      if (existsSync(fusion)) {
        const { default: prepareFusion } = await import(pathToFileURL(fusion).href);
        prepareFusion(path.join(staging, 'dsh'));
      }
      if (WITH_PRUNE) stageDshPruned(path.join(staging, 'dsh-pruned'));
    }
    const shared = !SKIP_DSH && !WITH_PRUNE && (await shareHarnessNode(staging));
    if (!shared) await ensureNode(staging);

    const versions = {
      schemaVersion: 1,
      hlabsVersion: JSON.parse(readFileSync(path.join(WEB_ROOT, 'package.json'), 'utf-8')).version,
      node: shared ? SHARED_NODE_VERSION : NODE_VERSION,
      sharedNode: shared,
      arch: ARCH,
      dshMode: SKIP_DSH ? 'external' : 'full',
      dshPruned: WITH_PRUNE,
      stagedAt: new Date().toISOString(),
      // Provenance for the packaged artifact. Without a commit SHA there is no way
      // to tell which source produced an installed app — the released DMG and the
      // locally verified .app already diverged once with no way to detect it.
      gitSha: gitOutput(['rev-parse', 'HEAD']),
      gitDirty: gitOutput(['status', '--porcelain']) !== '',
      gitBranch: gitOutput(['rev-parse', '--abbrev-ref', 'HEAD']),
    };
    const versionsTmp = path.join(staging, 'versions.json.tmp');
    writeFileSync(versionsTmp, `${JSON.stringify(versions, null, 2)}\n`, 'utf-8');
    renameSync(versionsTmp, path.join(staging, 'versions.json'));
    publishRuntimeDirectory(staging, RUNTIME);
    console.log(`runtime staged at ${RUNTIME} (${dirSize(RUNTIME)})`);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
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
  await main();
}
