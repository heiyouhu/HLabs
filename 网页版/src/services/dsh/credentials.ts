/**
 * Reading and writing the harness’s `.credentials.yaml` references.
 *
 * A provider entry in `settings.yaml` names its credential by ref; the value
 * itself lives in `.credentials.yaml`, written with the same
 * preserve-everything-else discipline as dsh/yaml-config.ts.
 *
 * Split out of services/dsh.ts.
 */
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { yamlString, yamlUnescapeDoubleQuoted } from './yaml-config.js';

/**
 * Write/refresh one `refs` entry in $DSH_HOME/.credentials.yaml without
 * touching unrelated refs or plugin records — the same storage the harness
 * settings UI uses, so the key never needs to enter the child's environment.
 */
export async function upsertCredentialRef(home: string, ref: string, value: string): Promise<void> {
  const file = path.join(home, '.credentials.yaml');
  const text = await readFile(file, 'utf-8').catch(() => 'version: 1\nrefs: {}\n');
  // 按行拼接，不用 String.replace 的替换串。密钥里的 $'、$&、$` 会被替换串
  // 语法展开成匹配前后的原文，把其他 ref 插进正在写入的那一行。
  const rendered = `${ref}: ${yamlString(value)}`;
  const lines = text.split('\n');
  const valueLine = new RegExp(`^(\\s+)${ref}:.*$`);
  const existingIdx = lines.findIndex((line) => valueLine.test(line));
  let updated: string;
  if (existingIdx !== -1) {
    const indent = valueLine.exec(lines[existingIdx])?.[1] ?? '';
    lines[existingIdx] = `${indent}${rendered}`;
    updated = lines.join('\n');
  } else {
    const refsIdx = lines.findIndex((line) => /^refs:.*$/.test(line));
    if (refsIdx !== -1) {
      // `refs:` (entries follow on later lines) or the empty `refs: {}` form.
      lines.splice(refsIdx, 1, 'refs:', `  ${rendered}`);
      updated = lines.join('\n');
    } else {
      updated = `${text.trimEnd()}\nrefs:\n  ${rendered}\n`;
    }
  }
  await mkdir(home, { recursive: true });
  // 原子替换：直写会在崩溃时留下半截凭据文件（与 settings.yaml 同策略 tmp+rename）。
  // mode 必须随创建给出：先写后 chmod 的窗口里，明文 key 会以 0644 落在磁盘上，
  // 崩溃后无人清理。
  const tmpFile = `${file}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmpFile, updated, { encoding: 'utf-8', mode: 0o600 });
  await rename(tmpFile, file);
  await chmod(file, 0o600).catch(() => {});
}


export async function readCredentialRef(home: string, ref: string): Promise<string> {
  const text = await readFile(path.join(home, '.credentials.yaml'), 'utf-8').catch(() => '');
  const match = new RegExp(`^\\s+${ref}:\\s*(.+?)\\s*$`, 'm').exec(text);
  if (!match) return '';
  const raw = match[1].trim();
  // Single-quoted YAML escapes '' → '; double-quoted handled above.
  if (raw.startsWith("'") && raw.endsWith("'")) return raw.slice(1, -1).replace(/''/g, "'");
  return yamlUnescapeDoubleQuoted(raw);
}

