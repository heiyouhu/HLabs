// Loaded by the embedded Harness host only. Never serialize a key into a model
// descriptor, settings.yaml, the launcher environment or a browser response.
import { readFileSync, statSync, watchFile, unwatchFile } from 'node:fs';

const file = process.env.HLABS_SHARED_CATALOG;
const allowedEfforts = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
let revision, cached;
const bindings = new WeakMap();

function contextSize(value) {
  const parts = String(value || '')
    .trim()
    .match(/^(\d+(?:\.\d+)?)\s*([km]?)$/i);
  const n =
    parts && Math.floor(Number(parts[1]) * ({ k: 1000, m: 1000000 }[parts[2].toLowerCase()] || 1));
  return n > 0 && Number.isSafeInteger(n) ? n : 64000;
}

export function catalogOf(data) {
  const disabled = new Set(data.value.disabledModels);
  const providers = Object.create(null);
  const choices = [];
  for (const p of data.value.customProviders) {
    if (!p?.id || disabled.has(p.id) || !Array.isArray(p.models)) continue;
    if (p.apiFormat && p.apiFormat !== 'chat-completions') continue;
    let url;
    try {
      url = new URL(p.baseUrl);
    } catch {
      continue;
    }
    if (
      !['https:', 'http:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      continue;
    const id = 'hlabs-chat-' + p.id;
    if (!/^[a-zA-Z0-9_.-]+$/.test(id)) continue;
    const models = new Map();
    for (const m of p.models) {
      if (typeof m?.id !== 'string' || !m.id || disabled.has(m.id) || models.has(m.id)) continue;
      const levels = allowedEfforts.filter((v) => m.thinkingLevels?.includes(v));
      const efforts = levels.length ? levels : ['high', 'max'];
      const contextWindow = contextSize(m.contextLength);
      models.set(m.id, {
        id: m.id,
        name: m.displayName || m.id,
        contextWindow,
        maxTokens: Math.min(32768, contextWindow),
        input: m.inputTypes?.includes('image') ? ['text', 'image'] : ['text'],
        ...(m.thinking === false
          ? {}
          : { reasoningEfforts: { off: null, ...Object.fromEntries(efforts.map((v) => [v, v])) } }),
      });
      const effort = data.value.sharedEffort;
      const reasoningEffort =
        effort === 'none' ? 'off' : efforts.includes(effort) ? effort : efforts.at(-1);
      choices.push({
        provider: id,
        model: m.id,
        ...(m.thinking === false ? {} : { reasoningEffort }),
      });
    }
    if (models.size)
      providers[id] = {
        displayName: p.name || 'HLabs',
        api: 'openai-completions',
        baseURL: p.baseUrl.replace(/\/+$/, '').replace(/\/chat\/completions$/, ''),
        models: [...models.values()],
      };
  }
  return { providers, selected: choices.find((c) => c.model === data.selected) || choices[0] };
}

export function sharedCatalog() {
  if (!file) return;
  try {
    const stat = statSync(file);
    const stamp = stat.ino + ':' + stat.mtimeMs;
    if (stamp !== revision) {
      cached = catalogOf(JSON.parse(readFileSync(file, 'utf8')));
      revision = stamp;
    }
    return cached;
  } catch {
    return undefined;
  }
}

export function bindProfiles(resolved, catalog) {
  if (catalog)
    for (const id of Object.keys(catalog.providers)) {
      const profile = resolved.get(id);
      if (profile) bindings.set(profile, { id, catalog });
    }
  return resolved;
}

// Pin resolution to the exact live route. In particular, never let discovery
// probes or native settings borrow the key for a different endpoint.
export function isShared(profile) {
  return bindings.has(profile);
}
export function sharedKey(profile) {
  const binding = bindings.get(profile);
  const data = JSON.parse(readFileSync(file, 'utf8'));
  const provider = data.value.customProviders.find((p) => 'hlabs-chat-' + p.id === binding.id);
  if (
    !provider ||
    data.value.disabledModels.includes(provider.id) ||
    binding.catalog.providers[binding.id].baseURL !==
      provider.baseUrl.replace(/\/+$/, '').replace(/\/chat\/completions$/, '')
  ) {
    throw Error('模型配置已变更，请重新选择模型');
  }
  if (!provider.apiKey) return undefined;
  const entry = data.keys?.[provider.apiKey];
  if (!entry || entry.id !== provider.id || entry.baseUrl !== provider.baseUrl)
    throw Error('模型配置已变更，请重新选择模型');
  return entry.key;
}

export function onCatalogChange(fn) {
  if (!file) return () => {};
  watchFile(file, { interval: 500, persistent: false }, fn);
  return () => unwatchFile(file, fn);
}
