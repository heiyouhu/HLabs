import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { installedApp as app } from './install-fusion.mjs';
import { join } from 'node:path';

const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
export const { version } = read(new URL('../桌面版/package.json', import.meta.url));
assert.match(version, /^\d+\.\d+\.\d+$/);
export const executablePath = join(app, 'Contents/MacOS/HLabs');
assert.ok(existsSync(executablePath), '本机应用不存在，请重新构建');

if (import.meta.main) {
  if (process.argv[2] === '--path') console.log(app);
  else execFileSync('/usr/bin/open', [app]);
}
