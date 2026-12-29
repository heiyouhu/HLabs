// Follow only the versioned release pointer written by build-fusion.mjs.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
export const { version } = read(new URL('../桌面版/package.json', import.meta.url));
assert.match(version, /^\d+\.\d+\.\d+$/);
const builds = join(homedir(), 'Applications/HLabs-Builds');
const pointer = join(builds, version + '.json');
if (!existsSync(pointer)) throw Error('请先运行 node scripts/build-fusion.mjs 构建本机版');
const { folder } = read(pointer);
assert.match(folder, /^\d+\.\d+\.\d+-[a-zA-Z0-9]{6}$/);
assert.ok(folder.startsWith(version + '-'));
const app = join(builds, folder, 'mac-arm64/HLabs.app');
export const executablePath = join(app, 'Contents/MacOS/HLabs');
assert.ok(existsSync(executablePath), '本机应用不存在，请重新构建');

if (import.meta.main) {
  if (process.argv[2] === '--path') console.log(app);
  else execFileSync('/usr/bin/open', [app]);
}
