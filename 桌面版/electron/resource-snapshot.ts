import { execFile } from 'node:child_process';
import { basename } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

interface Row {
  pid: number;
  name: string;
  rss: number;
  cpu: number;
}

// ps comm, never args: arguments can contain local paths and launch tokens.
export function processTree(output: string, root: number): Row[] {
  const rows = new Map<number, Row>();
  const children = new Map<number, number[]>();
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const [, id, parent, rss, cpu, exe] = match;
    const pid = Number(id);
    rows.set(pid, { pid, name: basename(exe).slice(0, 48), rss: Number(rss), cpu: Number(cpu) });
    const list = children.get(Number(parent)) ?? [];
    list.push(pid);
    children.set(Number(parent), list);
  }
  const seen = new Set<number>();
  const pending = [root];
  const result: Row[] = [];
  while (pending.length) {
    const id = pending.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const row = rows.get(id);
    if (row) result.push(row);
    pending.push(...(children.get(id) ?? []));
  }
  return result.sort((a, b) => b.rss - a.rss);
}

export async function resourceSnapshot(): Promise<string> {
  const { stdout } = await run('/bin/ps', ['-axo', 'pid=,ppid=,rss=,%cpu=,comm='], {
    timeout: 3000,
    env: { LC_ALL: 'C' },
    maxBuffer: 4 * 1024 * 1024,
  });
  const rows = processTree(stdout, process.pid);
  const rss = rows.reduce((sum, row) => sum + row.rss, 0);
  const lines = rows
    .slice(0, 12)
    .map((row) => `${row.name} (${row.pid})   ${Math.round(row.rss / 1024)} MiB   CPU ${row.cpu}%`);
  return [
    `进程树共 ${rows.length} 个进程，RSS 合计 ${Math.round(rss / 1024)} MiB`,
    'RSS 可能重复计算共享内存。按占用列出前 12 个进程。',
    '',
    ...lines,
  ].join('\n');
}
