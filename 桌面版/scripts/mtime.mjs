/**
 * mtime helpers shared by the staging script and the build-freshness gates.
 *
 * They all ask the same question — "is this build artifact older than the sources
 * it was produced from?" — so they answer it the same way, including the
 * `node_modules` / `.git` skips that keep a scan from walking a million files.
 */
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';

/** Newest mtime under `dir` (recursive), or 0 when it does not exist. */
export function newestMtimeMs(dir) {
  let newest = 0;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      newest = Math.max(newest, newestMtimeMs(full));
    } else if (entry.isFile()) {
      try {
        newest = Math.max(newest, statSync(full).mtimeMs);
      } catch {
        // vanished mid-scan — ignore
      }
    }
  }
  return newest;
}

/** Relative paths under `dir` whose mtime is newer than `than`. */
export function collectNewerThan(dir, than, base = dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      collectNewerThan(full, than, base, out);
    } else if (entry.isFile()) {
      try {
        if (statSync(full).mtimeMs > than) out.push(path.relative(base, full));
      } catch {
        // ignore
      }
    }
  }
  return out;
}
