import type { TavilyResponse } from '../types.js';
import { withTimeout } from '../utils/abort.js';
import { assertUrlAllowedWithPin, outboundFetch } from '../utils/outbound.js';

const endpoint = 'https://www.bing.com/search';
const entities: Record<string, string> = {
  amp: '&',
  quot: '"',
  apos: "'",
  lt: '<',
  gt: '>',
  nbsp: ' ',
};

function decode(s: string): string {
  return s.replace(
    /&(amp|quot|apos|lt|gt|nbsp|#\d{1,7}|#x[\da-f]{1,6});/gi,
    (match, key: string) => {
      if (key[0] !== '#') return entities[key.toLowerCase()] ?? match;
      const n = Number(key.slice(1).replace(/^x/i, '0x'));
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
    }
  );
}

function text(html: string): string {
  return decode(html.replace(/<[^>]*>/g, ''))
    .replace(/\s+/g, ' ')
    .trim();
}

// Decode Bing's outbound links locally. Do not fetch result URLs or follow redirects.
function source(href: string): string | null {
  try {
    let url = new URL(decode(href), endpoint);
    if (url.hostname === 'www.bing.com' && url.pathname === '/ck/a') {
      const target = url.searchParams.get('u');
      if (!target?.startsWith('a1')) return null;
      url = new URL(Buffer.from(target.slice(2), 'base64url').toString('utf8'));
    }
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.hostname === 'www.bing.com' ||
      url.href.length > 2000
    )
      return null;
    return url.href;
  } catch {
    return null;
  }
}

export function parseBing(html: string, limit = 5): TavilyResponse {
  const results: TavilyResponse['results'] = [];
  const seen = new Set<string>();
  for (const item of html.split(/<li\b[^>]*\bclass=["']b_algo\b[^>]*>/i).slice(1)) {
    const row = item.split('</li>', 1)[0].slice(0, 50000);
    const heading = row.match(/<h2\b[^>]*>([\s\S]*?)<\/h2>/i)?.[1];
    const href = heading?.match(/<a\b[^>]*\shref=["']([^"']+)["']/i)?.[1];
    const url = href && source(href);
    const title = text(heading ?? '').slice(0, 500);
    const content = text(row.match(/<p\b[^>]*>([\s\S]*?)<\/p>/i)?.[1] ?? '').slice(0, 1800);
    if (!url || !title || !content || seen.has(url)) continue;
    results.push({ title, url, content });
    seen.add(url);
    if (results.length >= limit) break;
  }
  return { answer: null, results };
}

// Bing sometimes serves an unrelated page of organic results with HTTP 200.
// Rank only the local snippets, without making any requests to result URLs.
export function relevantBingResults(query: string, results: TavilyResponse['results']) {
  const terms = new Set<string>();
  for (const [word] of query.toLowerCase().matchAll(/[a-z0-9]{3,}|[\p{Script=Han}]+/gu)) {
    if (/^[a-z0-9]/.test(word)) {
      if (!/^(?:the|and|for|with|from|site|www|http|https|com|org|net|202\d)$/.test(word))
        terms.add(word);
    } else {
      for (let i = 0; i < word.length - 1; i++) terms.add(word.slice(i, i + 2));
    }
  }
  if (!terms.size) return results;
  const site = query.match(/\bsite:([a-z0-9.-]+)/i)?.[1].toLowerCase();
  return results
    .map((result) => {
      const url = new URL(result.url);
      if (site && url.hostname !== site && !url.hostname.endsWith('.' + site))
        return { result, score: 0 };
      const heading = (result.title + ' ' + url.hostname + url.pathname).toLowerCase();
      const body = result.content.toLowerCase();
      let score = 0;
      for (const term of terms) score += heading.includes(term) ? 3 : body.includes(term) ? 1 : 0;
      return { result, score };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((entry) => entry.result);
}

// Chat and deep research. Share the planned query, never model credentials or history.
export async function searchBing(
  query: string,
  signal?: AbortSignal,
  limit = 5
): Promise<TavilyResponse> {
  if (!query.trim()) return { answer: null, results: [] };
  const url = new URL(endpoint);
  url.searchParams.set('q', query.trim().slice(0, 500));
  const timeout = withTimeout(signal, 12000);
  try {
    const { dispatcher } = await assertUrlAllowedWithPin(url.href);
    const response = await outboundFetch(url.href, {
      dispatcher,
      redirect: 'manual',
      signal: timeout.signal,
      headers: { 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.7', Accept: 'text/html' },
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error('必应搜索不可用 (' + response.status + ')');
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let html = '',
      size = 0;
    try {
      while (size < 2_000_000) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        html += decoder.decode(value, { stream: true });
      }
      html += decoder.decode();
    } finally {
      await reader.cancel().catch(() => {});
    }
    const data = parseBing(html, 12);
    if (!data.results.length && !/b_no\b|没有找到相关结果|There are no results/i.test(html)) {
      throw new Error('必应没有返回可用的搜索页面');
    }
    data.results = relevantBingResults(query.slice(0, 500), data.results).slice(0, limit);
    return data;
  } finally {
    timeout.cleanup();
  }
}
