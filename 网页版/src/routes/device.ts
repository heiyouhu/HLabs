// The model catalog is shared by local Mac clients only. Provider keys do not
// belong in /sync/changes, browser backups, or a response to another profile.
import { Router, type Request, type RequestHandler } from 'express';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
  unlinkSync,
  statSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { config, localMacHome } from '../config.js';
import { isLoopbackRequest } from '../utils/net.js';

type Provider = { id: string; baseUrl: string; apiKey?: string; models: unknown[] };
type Catalog = { customProviders: Provider[]; disabledModels: string[] };
type Profile = {
  at: number;
  selected: string;
  value: Catalog;
  keys: Record<string, { id: string; baseUrl: string; key: string }>;
};
const prefix = 'hlabs-ref-';
const file = path.join(config.dataHome, 'local-models-v1.json');
const shared =
  process.platform === 'darwin' &&
  (config.dataHome === localMacHome ||
    Boolean(process.env.HLABS_LAUNCH_NONCE) ||
    process.env.HLABS_LOCAL_PROFILE === '1') &&
  ['127.0.0.1', '::1', 'localhost'].includes(config.host) &&
  process.env.HLABS_ALLOW_REMOTE !== '1';

function sameMac(req: Request) {
  return (
    shared &&
    isLoopbackRequest(req) &&
    !req.get('forwarded') &&
    !req.get('x-forwarded-for') &&
    req.get('sec-fetch-site') === 'same-origin' &&
    req.get('origin') === 'http://' + req.get('host')
  );
}
function read(): Profile {
  if (!existsSync(file))
    return { at: 0, selected: '', value: { customProviders: [], disabledModels: [] }, keys: {} };
  return JSON.parse(readFileSync(file, 'utf8')) as Profile;
}
function save(input: Profile & { baseAt?: number }): Profile & { conflict?: boolean } {
  mkdirSync(config.dataHome, { recursive: true, mode: 0o700 });
  const lock = file + '.lock';
  if (existsSync(lock) && Date.now() - statSync(lock).mtimeMs > 30000) unlinkSync(lock);
  writeFileSync(lock, String(process.pid), { mode: 0o600, flag: 'wx' });
  try {
    const current = read();
    if (input.baseAt !== undefined && input.baseAt !== current.at)
      return { ...current, conflict: true };
    if (input.baseAt !== undefined) input.at = Math.max(Date.now(), current.at + 1);
    if (!Number.isSafeInteger(input.at) || input.at <= current.at || input.at > Date.now() + 60000)
      return current;
    const value = input.value;
    if (!Array.isArray(value?.customProviders) || !Array.isArray(value.disabledModels))
      throw Error();
    const keys: Profile['keys'] = {};
    for (const provider of value.customProviders) {
      if (
        typeof provider.id !== 'string' ||
        typeof provider.baseUrl !== 'string' ||
        !Array.isArray(provider.models)
      )
        throw Error();
      const key = provider.apiKey;
      if (!key) continue;
      if (typeof key !== 'string') throw Error();
      if (key.startsWith(prefix)) {
        const stored = current.keys[key];
        if (!stored || stored.id !== provider.id || stored.baseUrl !== provider.baseUrl)
          throw Error();
        keys[key] = stored;
      } else {
        const ref = prefix + randomUUID();
        keys[ref] = { id: provider.id, baseUrl: provider.baseUrl, key };
        provider.apiKey = ref;
      }
    }
    const next = {
      at: input.at,
      value,
      selected: typeof input.selected === 'string' ? input.selected : '',
      keys,
    };
    const tmp = file + '.' + randomUUID();
    writeFileSync(tmp, JSON.stringify(next), { mode: 0o600, flag: 'wx' });
    renameSync(tmp, file);
    return next;
  } finally {
    unlinkSync(lock);
  }
}

export const resolveLocalModel: RequestHandler = (req, res, next) => {
  const ref = req.body?.apiKey;
  if (typeof ref !== 'string' || !ref.startsWith(prefix)) {
    next();
    return;
  }
  if (
    !sameMac(req) ||
    !/^\/api\/(chat|memory|title|providers|research|embeddings)(\/|$)/.test(req.path)
  ) {
    res.status(403).json({ error: '本机模型仅限本机使用' });
    return;
  }
  try {
    const stored = read().keys[ref];
    if (!stored || !stored.baseUrl || stored.baseUrl !== req.body.baseUrl) throw Error();
    req.body.apiKey = stored.key;
  } catch {
    res.status(409).json({ error: '模型配置已变更，请重新选择模型' });
    return;
  }
  next();
};

export const deviceRouter = Router();
deviceRouter.post('/api/sync/device', (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!sameMac(req)) {
    res.status(403).json({ enabled: false });
    return;
  }
  try {
    const profile = req.body?.value ? save(req.body) : read();
    const { value, selected, at } = profile;
    if ('conflict' in profile && profile.conflict) {
      res.status(409).json({ enabled: true, conflict: true, value, selected, at });
      return;
    }
    if (!req.body?.value && req.body?.since === at) {
      res.json({ enabled: true, unchanged: true, at });
      return;
    }
    res.json({ enabled: true, value, selected, at });
  } catch {
    res.status(409).json({ error: '模型设置未能同步，请检查服务地址与密钥或稍后重试' });
  }
});
function currentJarvisBundle() {
  const builds = path.join(homedir(), 'Applications', 'HLabs-Builds');
  if (!/^\d+\.\d+\.\d+$/.test(config.version)) return [];
  try {
    const { folder } = JSON.parse(
      readFileSync(path.join(builds, config.version + '.json'), 'utf8')
    );
    if (
      typeof folder === 'string' &&
      folder.startsWith(config.version + '-') &&
      /^\d+\.\d+\.\d+-[a-zA-Z0-9]{6}$/.test(folder)
    )
      return [path.join(builds, folder, 'mac-arm64', 'HLabs.app')];
  } catch {
    /* An ordinary web install may have no local build. */
  }
  return [];
}

deviceRouter.post('/api/sync/jarvis', (req, res) => {
  if (!sameMac(req) || config.dataHome !== localMacHome) {
    res.sendStatus(403);
    return;
  }
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  const app = [
    ...currentJarvisBundle(),
    path.resolve(root, '桌面版/release/mac-arm64/HLabs.app'),
    path.resolve(root, 'HLabs-Fusion/桌面版/release/mac-arm64/HLabs.app'),
    path.resolve(root, '../../..'),
    '/Applications/HLabs.app',
  ].find((p) =>
    existsSync(path.join(p, 'Contents/Resources/assistant/Jarvis.app/Contents/MacOS/Jarvis'))
  );
  if (!app) {
    res.sendStatus(404);
    return;
  }
  execFile(
    '/usr/bin/open',
    ['-g', '-n', app, '--args', '--jarvis-listen'],
    { timeout: 5000 },
    (error) => {
      res.sendStatus(error ? 503 : 202);
    }
  );
});
