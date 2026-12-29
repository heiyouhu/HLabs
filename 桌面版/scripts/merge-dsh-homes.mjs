#!/usr/bin/env node
/**
 * Merge two DeepSeek Harness homes so the web and desktop versions share one
 * Code-mode dataset (sessions, workspaces, settings, credentials).
 *
 *   node scripts/merge-dsh-homes.mjs [--from=<web .dsh-home>] [--to=<shared home>] [--dry-run]
 *
 * Defaults: from ../../网页版/.dsh-home → to ~/Library/Application Support/HLabs/dsh-home
 *
 * Behaviour: target files are backed up first; merges are additive except for
 * `llm-pi-ai` / `agent-default-model` (source of truth = the web home, whose
 * LLM sync points at the opencode-go catalog). Session logs are copied with
 * `rsync --ignore-existing` (existing target files always win).
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(HERE, '..');
const flags = new Set(process.argv.slice(2));
const DRY_RUN = flags.has('--dry-run');
const argValue = (name, fallback) =>
  process.argv
    .find((arg) => arg.startsWith(`--${name}=`))
    ?.split('=')
    .slice(1)
    .join('=') || fallback;

const FROM = path.resolve(argValue('from', path.join(DESKTOP_ROOT, '..', '网页版', '.dsh-home')));
const TO = path.resolve(
  argValue('to', path.join(homedir(), 'Library', 'Application Support', 'HLabs', 'dsh-home'))
);
const SOURCE_OF_TRUTH = new Set(['llm-pi-ai', 'agent-default-model']);

function fail(message) {
  console.error(`[merge] ${message}`);
  process.exit(1);
}

function writeFileAtomic(file, text, mode = 0o600) {
  mkdirSync(path.dirname(file), { recursive: true });
  if (DRY_RUN) {
    console.log(`[merge] (dry-run) would write ${file} (${text.length} bytes)`);
    return;
  }
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, text, 'utf-8');
  chmodSync(tmp, mode);
  spawnSync('mv', [tmp, file]);
  chmodSync(file, mode);
}

function rsync(srcDir, destDir, label) {
  if (!existsSync(srcDir)) {
    console.log(`[merge] skip ${label} (source missing)`);
    return;
  }
  console.log(`[merge] rsync ${label}: ${srcDir} → ${destDir}`);
  if (DRY_RUN) return;
  mkdirSync(destDir, { recursive: true });
  const result = spawnSync('rsync', ['-a', '--ignore-existing', `${srcDir}/`, `${destDir}/`], {
    stdio: 'inherit',
  });
  if (result.status !== 0) fail(`rsync ${label} exited with ${result.status}`);
}

/** Split a harness settings file into ordered top-level key → raw block. */
function splitTopLevel(text) {
  const blocks = [];
  const matches = [...text.matchAll(/^([A-Za-z0-9_.-]+):.*$/gm)];
  for (let i = 0; i < matches.length; i++) {
    const start = matches[i].index;
    const end = i + 1 < matches.length ? matches[i + 1].index : text.length;
    blocks.push({ key: matches[i][1], block: text.slice(start, end).trimEnd() });
  }
  return blocks;
}

function mergeSettings() {
  const fromFile = path.join(FROM, 'settings.yaml');
  const toFile = path.join(TO, 'settings.yaml');
  if (!existsSync(fromFile)) {
    console.log('[merge] no source settings.yaml; keeping target');
    return;
  }
  const fromBlocks = splitTopLevel(readFileSync(fromFile, 'utf-8'));
  const toBlocks = splitTopLevel(readFileSync(toFile, 'utf-8'));
  const toMap = new Map(toBlocks.map((item) => [item.key, item]));
  const out = [...toBlocks];
  for (const incoming of fromBlocks) {
    if (!toMap.has(incoming.key)) {
      out.push(incoming);
      continue;
    }
    if (SOURCE_OF_TRUTH.has(incoming.key)) {
      out[out.findIndex((item) => item.key === incoming.key)] = incoming;
    }
  }
  writeFileAtomic(toFile, `${out.map((item) => item.block).join('\n')}\n`);
  console.log(`[merge] settings.yaml: ${out.length} top-level blocks`);
}

/** Extract `KEY: value` refs from the `refs:` region, block or flow style. */
function parseCredentialRefs(text) {
  const refs = new Map();
  const refsAt = /^refs:.*$/m.exec(text);
  if (!refsAt) return refs;
  const rest = text.slice(refsAt.index + refsAt[0].length);
  const nextKey = /^[A-Za-z0-9_.-]+:/m.exec(rest);
  const region = nextKey ? rest.slice(0, nextKey.index) : rest;
  for (const match of region.matchAll(
    /([A-Z][A-Z0-9_]*):\s*("(?:[^"\\]|\\.)*"|'[^']*'|[^\s,}\]]+)/g
  )) {
    refs.set(match[1], match[2]);
  }
  return refs;
}

function mergeCredentials() {
  const fromFile = path.join(FROM, '.credentials.yaml');
  const toFile = path.join(TO, '.credentials.yaml');
  if (!existsSync(fromFile)) {
    console.log('[merge] no source .credentials.yaml; keeping target');
    return;
  }
  const fromText = readFileSync(fromFile, 'utf-8');
  const toText = existsSync(toFile) ? readFileSync(toFile, 'utf-8') : 'version: 1\nrefs:\n';
  const refs = parseCredentialRefs(toText);
  for (const [key, value] of parseCredentialRefs(fromText)) refs.set(key, value);

  const block = `refs:\n${[...refs.entries()].map(([key, value]) => `  ${key}: ${value}`).join('\n')}\n`;
  const refsAt = /^refs:.*$/m.exec(toText);
  let merged;
  if (!refsAt) {
    merged = `${toText.trimEnd()}\n${block}`;
  } else {
    const before = toText.slice(0, refsAt.index);
    const rest = toText.slice(refsAt.index + refsAt[0].length);
    const nextKey = /^[A-Za-z0-9_.-]+:/m.exec(rest);
    const after = nextKey ? rest.slice(nextKey.index) : '';
    merged = `${before}${block}${after ? `\n${after}` : ''}`;
  }
  writeFileAtomic(toFile, merged);
  console.log(`[merge] .credentials.yaml: ${refs.size} refs`);
}

function mergeWorkspaceRegistry() {
  const fromFile = path.join(FROM, 'storages', 'workspace.json');
  const toFile = path.join(TO, 'storages', 'workspace.json');
  if (!existsSync(fromFile)) {
    console.log('[merge] no source workspace.json; keeping target');
    return;
  }
  const from = JSON.parse(readFileSync(fromFile, 'utf-8'));
  const to = JSON.parse(readFileSync(toFile, 'utf-8'));
  const result = structuredClone(from);
  result.tables ??= {};
  result.tables.workspaces ??= {};
  result.global ??= {};
  result.global.workspaceIds = [...(result.global.workspaceIds ?? [])];
  result.global.archivedSessionIds = [
    ...new Set([
      ...(result.global.archivedSessionIds ?? []),
      ...(to.global?.archivedSessionIds ?? []),
    ]),
  ];
  result.global.initialized = true;

  const byPath = new Map(Object.entries(result.tables.workspaces).map(([id, ws]) => [ws.path, id]));
  for (const [id, ws] of Object.entries(to.tables?.workspaces ?? {})) {
    const existingId = byPath.get(ws.path);
    if (existingId) {
      const target = result.tables.workspaces[existingId];
      target.sessionIds = [...new Set([...(target.sessionIds ?? []), ...(ws.sessionIds ?? [])])];
      if (!target.updatedAt || String(ws.updatedAt) > String(target.updatedAt)) {
        target.updatedAt = ws.updatedAt;
      }
    } else {
      result.tables.workspaces[id] = ws;
      byPath.set(ws.path, id);
      if (!result.global.workspaceIds.includes(id)) result.global.workspaceIds.push(id);
    }
  }
  writeFileAtomic(toFile, `${JSON.stringify(result, null, 2)}\n`);
  console.log(
    `[merge] workspace.json: ${Object.keys(result.tables.workspaces).length} workspaces, ` +
      `${result.global.workspaceIds.length} active`
  );
}

function countSessions(home) {
  const root = path.join(home, 'sessions');
  if (!existsSync(root)) return 0;
  const result = spawnSync('find', [root, '-mindepth', '2', '-maxdepth', '2', '-type', 'd'], {
    encoding: 'utf-8',
  });
  return (result.stdout || '').split('\n').filter(Boolean).length;
}

function main() {
  if (!existsSync(FROM)) fail(`source home not found: ${FROM}`);
  if (!existsSync(TO)) fail(`target home not found: ${TO}`);
  if (FROM === TO) fail('source and target homes are the same');
  console.log(`[merge] from (web)      = ${FROM}`);
  console.log(`[merge] to   (shared)   = ${TO}`);
  console.log(
    `[merge] sessions before = source ${countSessions(FROM)}, target ${countSessions(TO)}`
  );

  const backup = path.join(TO, `.merge-backup-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  if (!DRY_RUN) {
    mkdirSync(backup, { recursive: true });
    for (const rel of ['settings.yaml', '.credentials.yaml', 'storages/workspace.json']) {
      const file = path.join(TO, rel);
      if (existsSync(file)) {
        mkdirSync(path.dirname(path.join(backup, rel)), { recursive: true });
        cpSync(file, path.join(backup, rel));
      }
    }
    console.log(`[merge] backup = ${backup}`);
  }

  mergeSettings();
  mergeCredentials();
  mergeWorkspaceRegistry();
  rsync(path.join(FROM, 'sessions'), path.join(TO, 'sessions'), 'sessions');
  rsync(path.join(FROM, 'attachments'), path.join(TO, 'attachments'), 'attachments');
  rsync(path.join(FROM, 'profiles'), path.join(TO, 'profiles'), 'profiles');
  rsync(
    path.join(FROM, 'storages', 'session_projcache'),
    path.join(TO, 'storages', 'session_projcache'),
    'session_projcache'
  );
  for (const entry of ['session_projcache.json']) {
    const src = path.join(FROM, 'storages', entry);
    if (existsSync(src)) {
      const dest = path.join(TO, 'storages', entry);
      if (!existsSync(dest)) {
        console.log(`[merge] copy storages/${entry}`);
        if (!DRY_RUN) {
          mkdirSync(path.dirname(dest), { recursive: true });
          cpSync(src, dest);
        }
      }
    }
  }
  for (const dir of ['sessions.archive-0.1.2', 'profiles.archive-0.1.2']) {
    rsync(path.join(FROM, dir), path.join(TO, dir), dir);
  }

  console.log(`[merge] sessions after  = target ${countSessions(TO)}`);
  console.log('[merge] done');
}

main();
