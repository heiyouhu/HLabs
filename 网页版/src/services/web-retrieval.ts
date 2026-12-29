import { searchBing } from '../providers/bing.js';
import { isSearchConfigured, searchWeb, type SearchWebOptions } from '../providers/tavily.js';
import type { TavilyResult, TavilyResponse } from '../types.js';

export type SearchProvider = 'auto' | 'bing' | 'tavily';
export function validProvider(value: unknown): value is SearchProvider | undefined {
  return value === undefined || value === 'auto' || value === 'bing' || value === 'tavily';
}

export function resolveEngine(provider?: SearchProvider, key?: string) {
  if (provider && provider !== 'auto') return provider;
  return isSearchConfigured(key) ? 'tavily' : 'bing';
}

export async function retrieve(
  query: string,
  engine: 'bing' | 'tavily',
  signal?: AbortSignal,
  key?: string,
  options?: SearchWebOptions
): Promise<TavilyResponse> {
  if (engine === 'bing') return searchBing(query, signal, options?.maxResults);
  if (!isSearchConfigured(key)) throw new Error('Tavily key required');
  return searchWeb(query, signal, key, options);
}

// Remove only list markers. Years and numeric model names are part of the query.
export function cleanPlanLine(line: string): string {
  return line
    .trim()
    .replace(/^(?:[-–—*•]+\s*|[（(]?\d{1,2}(?:[、)）]|\.(?!\d))\s*)/, '')
    .trim();
}

// Per-turn only. Two people's questions or credentials must never share a cache.
export function queryPlanner() {
  const seen = new Set<string>();
  return (queries: string[], cap: number) => {
    const batch: string[] = [];
    for (const raw of queries) {
      const query = raw.trim().replace(/\s+/g, ' ').slice(0, 500);
      const id = query.normalize('NFKC').toLowerCase();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      batch.push(query);
      if (batch.length >= cap) break;
    }
    return batch;
  };
}

// Keep the original link for citation. Ignore tracking differences for identity only.
function identity(raw: string) {
  try {
    const url = new URL(raw);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return '';
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) {
      if (/^(?:utm_.*|gclid|fbclid|msclkid)$/i.test(key)) url.searchParams.delete(key);
    }
    url.searchParams.sort();
    return url.href;
  } catch {
    return '';
  }
}

export function mergeResults(responses: TavilyResponse[], seen: Set<string>) {
  const fresh = new Map<string, TavilyResult>();
  for (const { results } of responses) {
    for (const item of results) {
      const id = identity(item.url);
      if (!id || seen.has(id)) continue;
      const prior = fresh.get(id);
      if (
        !prior ||
        (item.rawContent || item.content).length > (prior.rawContent || prior.content).length
      )
        fresh.set(id, item);
    }
  }
  for (const id of fresh.keys()) seen.add(id);
  return [...fresh.values()];
}

// Only cite fetched material. Prefer distinct hosts within the model's shortlist,
// then fill remaining slots with retrieved evidence from underrepresented hosts.
export function citationSources(selected: { url: string }[], hits: TavilyResult[], limit: number) {
  const byUrl = new Map(hits.map((r) => [r.url, r]));
  const result: TavilyResult[] = [];
  const hosts = new Set<string>();
  for (const group of [selected, hits]) {
    const repeats: TavilyResult[] = [];
    for (const { url } of group) {
      const hit = byUrl.get(url);
      if (!hit) continue;
      byUrl.delete(url);
      const host = new URL(url).hostname.replace(/^www\./, '');
      if (hosts.has(host)) repeats.push(hit);
      else result.push(hit);
      hosts.add(host);
    }
    result.push(...repeats);
  }
  return result.slice(0, limit).map(({ title, url, content, rawContent, publishedDate }) => ({
    title,
    url,
    content: (content || rawContent || '').slice(0, 280),
    publishedDate,
  }));
}

// Do not spend the entire reading budget on site navigation or boilerplate.
export function evidenceExcerpt(raw: string, query: string, limit: number): string {
  const text = raw.replace(/\s+/g, ' ').trim();
  if (text.length <= limit) return text;
  const terms = new Set<string>();
  for (const [part] of query
    .slice(0, 1200)
    .toLowerCase()
    .matchAll(/[a-z0-9][a-z0-9.+-]{2,}|[\p{Script=Han}]{2,}/gu)) {
    if (/^[a-z0-9]/.test(part)) terms.add(part);
    else
      for (let i = 1; i < part.length && terms.size < 80; i++) terms.add(part.slice(i - 1, i + 1));
    if (terms.size >= 80) break;
  }
  const stride = Math.max(1, Math.floor(limit / 2));
  let best = text.slice(0, limit),
    max = 0;
  for (let start = 0; start < text.length; start += stride) {
    const excerpt = text.slice(start, start + limit);
    const haystack = excerpt.toLowerCase();
    let score = 0;
    for (const term of terms) if (haystack.includes(term)) score++;
    if (score > max) {
      best = excerpt;
      max = score;
    }
    if (start + limit >= text.length) break;
  }
  return best;
}
