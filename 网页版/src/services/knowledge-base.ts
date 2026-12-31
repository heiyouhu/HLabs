/**
 * Chat-mode local knowledge bases. A knowledge base is a folder on the HLabs
 * host; no document is uploaded or copied. The folder is walked on demand and
 * its text files are chunked into an in-memory BM25 index. Each chat turn calls
 * `retrieveKnowledgeBase`, and the existing Chat pipeline injects the returned
 * blocks through its `retrieved` field (already rendered as untrusted document
 * excerpts). The model, provider settings and conversation UI stay untouched.
 */

import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const KNOWLEDGE_BASE_LIMITS = {
  maxFiles: 500,
  maxFileBytes: 512 * 1024,
  maxTotalBytes: 4 * 1024 * 1024,
  maxChunks: 4_000,
  maxChunkChars: 1_600,
  chunkOverlapChars: 180,
  maxDepth: 8,
  cacheTtlMs: 10_000,
  cacheEntries: 16,
} as const;

const TEXT_EXTENSIONS = new Set([
  '.md',
  '.markdown',
  '.mdx',
  '.txt',
  '.text',
  '.rst',
  '.adoc',
  '.org',
  '.json',
  '.jsonl',
  '.csv',
  '.tsv',
  '.yaml',
  '.yml',
  '.toml',
  '.ini',
  '.conf',
  '.xml',
  '.html',
  '.htm',
  '.xhtml',
  '.css',
  '.scss',
  '.sass',
  '.less',
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.ts',
  '.tsx',
  '.vue',
  '.svelte',
  '.py',
  '.rb',
  '.php',
  '.java',
  '.kt',
  '.kts',
  '.go',
  '.rs',
  '.c',
  '.cc',
  '.h',
  '.hpp',
  '.cs',
  '.swift',
  '.m',
  '.mm',
  '.sh',
  '.bash',
  '.zsh',
  '.fish',
  '.ps1',
  '.bat',
  '.cmd',
  '.sql',
  '.graphql',
  '.gql',
  '.proto',
  '.lua',
  '.r',
  '.pl',
  '.scala',
  '.dart',
  '.ex',
  '.exs',
  '.erl',
  '.clj',
  '.hs',
]);

const SUPPORTED_BASENAMES = new Set([
  'readme',
  'license',
  'licence',
  'makefile',
  'dockerfile',
  'procfile',
]);

const IGNORED_DIRECTORIES = new Set([
  'node_modules',
  '.git',
  '.svn',
  '.hg',
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  '.nuxt',
  '.cache',
  '.venv',
  'venv',
  '__pycache__',
  'vendor',
  'target',
  '.idea',
  '.vscode',
  '.obsidian',
]);

const IGNORED_FILES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'composer.lock',
  'cargo.lock',
]);

const ENGLISH_STOP_WORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'been',
  'but',
  'by',
  'can',
  'could',
  'did',
  'do',
  'does',
  'for',
  'from',
  'had',
  'has',
  'have',
  'he',
  'her',
  'here',
  'him',
  'his',
  'how',
  'i',
  'if',
  'in',
  'into',
  'is',
  'it',
  'its',
  'me',
  'my',
  'of',
  'on',
  'or',
  'our',
  'please',
  'she',
  'should',
  'so',
  'some',
  'tell',
  'than',
  'that',
  'the',
  'their',
  'them',
  'then',
  'there',
  'these',
  'they',
  'this',
  'those',
  'to',
  'us',
  'was',
  'we',
  'were',
  'what',
  'when',
  'where',
  'which',
  'who',
  'why',
  'will',
  'with',
  'would',
  'you',
  'your',
]);

const CHINESE_STOP_WORDS = new Set([
  '这个',
  '那个',
  '这些',
  '那些',
  '什么',
  '怎么',
  '如何',
  '可以',
  '请问',
  '一下',
  '关于',
  '是否',
  '有没有',
  '我们',
  '你们',
  '他们',
  '以及',
  '或者',
  '但是',
  '因为',
  '所以',
  '如果',
  '然后',
  '里面',
  '其中',
]);

export class KnowledgeBaseError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'KnowledgeBaseError';
  }
}

export interface KnowledgeBaseDirectoryEntry {
  readonly name: string;
  readonly path: string;
  readonly hidden: boolean;
}

export interface KnowledgeBaseDirectoryListing {
  readonly path: string;
  readonly parent?: string;
  readonly home: string;
  readonly directories: readonly KnowledgeBaseDirectoryEntry[];
}

export interface KnowledgeBaseRetrievedBlock {
  readonly source: string;
  readonly ord: number;
  readonly content: string;
  readonly score: number;
}

export interface KnowledgeBaseRetrievalResult {
  readonly path: string;
  readonly name: string;
  readonly files: number;
  readonly chunks: number;
  readonly truncated: boolean;
  readonly selected: readonly KnowledgeBaseRetrievedBlock[];
}

interface IndexedChunk {
  readonly source: string;
  readonly ord: number;
  readonly content: string;
  readonly counts: ReadonlyMap<string, number>;
  readonly length: number;
  readonly sourceTerms: ReadonlySet<string>;
}

interface KnowledgeBaseIndex {
  readonly root: string;
  readonly files: number;
  readonly truncated: boolean;
  readonly chunks: readonly IndexedChunk[];
  readonly documentFrequency: ReadonlyMap<string, number>;
  readonly averageLength: number;
}

const indexCache = new Map<string, { index: KnowledgeBaseIndex; expiresAt: number }>();

/** Drop cached folder indexes (tests and explicit refresh callers). */
export function clearKnowledgeBaseIndexCache(): void {
  indexCache.clear();
}

function isSupportedTextFile(name: string): boolean {
  const lower = name.toLowerCase();
  if (
    IGNORED_FILES.has(lower) ||
    lower.endsWith('.min.js') ||
    lower.endsWith('.min.css') ||
    lower.endsWith('.map')
  ) {
    return false;
  }
  const extension = path.extname(lower);
  if (extension !== '') return TEXT_EXTENSIONS.has(extension);
  return SUPPORTED_BASENAMES.has(lower);
}

function expandHome(input: string, home: string): string {
  if (input === '~') return home;
  if (input.startsWith('~/') || input.startsWith('~\\')) return path.join(home, input.slice(2));
  return input;
}

async function canonicalDirectory(rawInput: string | undefined, home: string): Promise<string> {
  const trimmed = typeof rawInput === 'string' ? rawInput.trim() : '';
  const expanded = trimmed === '' ? home : expandHome(trimmed, home);
  if (expanded.includes('\0')) {
    throw new KnowledgeBaseError(400, 'invalid-path', '知识库地址无效');
  }
  if (!path.isAbsolute(expanded)) {
    throw new KnowledgeBaseError(400, 'invalid-path', '知识库地址必须是绝对路径');
  }
  let canonical: string;
  try {
    canonical = await realpath(expanded);
  } catch {
    throw new KnowledgeBaseError(404, 'not-found', '文件夹不存在或无法访问');
  }
  let info;
  try {
    info = await stat(canonical);
  } catch {
    throw new KnowledgeBaseError(404, 'not-found', '文件夹不存在或无法访问');
  }
  if (!info.isDirectory()) {
    throw new KnowledgeBaseError(400, 'not-directory', '所选地址不是文件夹');
  }
  return canonical;
}

/** List one directory level for the Chat folder picker (directories only). */
export async function listKnowledgeBaseDirectories(
  input?: string,
  options: { home?: string } = {}
): Promise<KnowledgeBaseDirectoryListing> {
  const home = options.home ?? os.homedir();
  const target = await canonicalDirectory(input, home);
  let entries;
  try {
    entries = await readdir(target, { withFileTypes: true });
  } catch {
    throw new KnowledgeBaseError(403, 'not-readable', '无法读取这个文件夹');
  }
  const directories: KnowledgeBaseDirectoryEntry[] = [];
  for (const entry of entries) {
    const fullPath = path.join(target, entry.name);
    let directory = entry.isDirectory();
    if (!directory && entry.isSymbolicLink()) {
      try {
        directory = (await stat(fullPath)).isDirectory();
      } catch {
        directory = false;
      }
    }
    if (!directory) continue;
    directories.push({ name: entry.name, path: fullPath, hidden: entry.name.startsWith('.') });
  }
  directories.sort((left, right) =>
    left.name.localeCompare(right.name, 'en', { numeric: true, sensitivity: 'base' })
  );
  const parent = path.dirname(target);
  return {
    path: target,
    ...(parent === target ? {} : { parent }),
    home: path.resolve(home),
    directories,
  };
}

function normalizeText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[\t ]+\n/g, '\n')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim();
}

/** Split long files into overlapping, boundary-friendly excerpt windows. */
export function chunkKnowledgeBaseText(
  rawText: string,
  maxChars: number = KNOWLEDGE_BASE_LIMITS.maxChunkChars,
  overlap: number = KNOWLEDGE_BASE_LIMITS.chunkOverlapChars
): string[] {
  const text = normalizeText(rawText);
  if (text === '') return [];
  if (text.length <= maxChars) return [text];
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length && chunks.length < KNOWLEDGE_BASE_LIMITS.maxChunks) {
    let end = Math.min(text.length, start + maxChars);
    if (end < text.length) {
      const candidate = text.slice(start, end);
      const paragraphBreak = candidate.lastIndexOf('\n\n');
      const lineBreak = candidate.lastIndexOf('\n');
      const wordBreak = candidate.lastIndexOf(' ');
      const boundary = Math.max(paragraphBreak, lineBreak, wordBreak);
      if (boundary >= Math.floor(maxChars * 0.55)) end = start + boundary;
    }
    const piece = text.slice(start, end).trim();
    if (piece !== '') chunks.push(piece);
    if (end >= text.length) break;
    const nextStart = end - overlap;
    start = nextStart > start ? nextStart : end;
  }
  return chunks;
}

/** Word tokens for English/code plus CJK bigrams for Chinese questions and docs. */
export function tokenizeForKnowledgeBase(text: string): string[] {
  const lower = text.toLowerCase();
  const tokens: string[] = [];
  for (const match of lower.matchAll(/[a-z0-9_]+/g)) {
    const word = match[0];
    if (word.length >= 2 && !ENGLISH_STOP_WORDS.has(word)) tokens.push(word);
  }
  for (const match of lower.matchAll(/[\u3400-\u9fff]+/g)) {
    const run = match[0];
    if (run.length === 1) {
      tokens.push(run);
      continue;
    }
    for (let index = 0; index < run.length - 1; index += 1) {
      const bigram = run.slice(index, index + 2);
      if (!CHINESE_STOP_WORDS.has(bigram)) tokens.push(bigram);
    }
  }
  return tokens;
}

function termCounts(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const token of tokenizeForKnowledgeBase(text)) {
    counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  return counts;
}

async function buildKnowledgeBaseIndex(root: string): Promise<KnowledgeBaseIndex> {
  const chunks: IndexedChunk[] = [];
  const documentFrequency = new Map<string, number>();
  let files = 0;
  let totalBytes = 0;
  let totalTokens = 0;
  let truncated = false;

  async function walk(directory: string, depth: number): Promise<void> {
    if (depth > KNOWLEDGE_BASE_LIMITS.maxDepth) {
      truncated = true;
      return;
    }
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (
        files >= KNOWLEDGE_BASE_LIMITS.maxFiles ||
        chunks.length >= KNOWLEDGE_BASE_LIMITS.maxChunks
      ) {
        truncated = true;
        return;
      }
      const name = entry.name;
      if (name.startsWith('.') || entry.isSymbolicLink()) continue;
      const fullPath = path.join(directory, name);
      if (entry.isDirectory()) {
        if (IGNORED_DIRECTORIES.has(name.toLowerCase())) continue;
        await walk(fullPath, depth + 1);
        continue;
      }
      if (!entry.isFile() || !isSupportedTextFile(name)) continue;
      let info;
      try {
        info = await lstat(fullPath);
      } catch {
        continue;
      }
      if (!info.isFile() || info.size === 0) continue;
      if (info.size > KNOWLEDGE_BASE_LIMITS.maxFileBytes) {
        truncated = true;
        continue;
      }
      if (totalBytes + info.size > KNOWLEDGE_BASE_LIMITS.maxTotalBytes) {
        truncated = true;
        continue;
      }
      let buffer: Buffer;
      try {
        buffer = await readFile(fullPath);
      } catch {
        continue;
      }
      totalBytes += buffer.length;
      let decoded: string;
      try {
        decoded = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
      } catch {
        continue;
      }
      if (decoded.includes('\0')) continue;
      const pieces = chunkKnowledgeBaseText(decoded);
      if (pieces.length === 0) continue;
      files += 1;
      const source = path.relative(root, fullPath).split(path.sep).join('/');
      const sourceTerms = new Set(tokenizeForKnowledgeBase(source));
      for (let index = 0; index < pieces.length; index += 1) {
        if (chunks.length >= KNOWLEDGE_BASE_LIMITS.maxChunks) {
          truncated = true;
          break;
        }
        const content = pieces[index];
        const counts = termCounts(content);
        let length = 0;
        for (const count of counts.values()) length += count;
        chunks.push({
          source,
          ord: index + 1,
          content,
          counts,
          length: Math.max(1, length),
          sourceTerms,
        });
        totalTokens += Math.max(1, length);
        for (const term of counts.keys()) {
          documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
        }
      }
      if (totalBytes >= KNOWLEDGE_BASE_LIMITS.maxTotalBytes) {
        truncated = true;
        return;
      }
    }
  }

  await walk(root, 0);
  return {
    root,
    files,
    truncated,
    chunks,
    documentFrequency,
    averageLength: chunks.length > 0 ? totalTokens / chunks.length : 1,
  };
}

async function loadKnowledgeBaseIndex(root: string): Promise<KnowledgeBaseIndex> {
  const now = Date.now();
  const cached = indexCache.get(root);
  if (cached && cached.expiresAt > now) return cached.index;
  const index = await buildKnowledgeBaseIndex(root);
  indexCache.delete(root);
  indexCache.set(root, { index, expiresAt: now + KNOWLEDGE_BASE_LIMITS.cacheTtlMs });
  while (indexCache.size > KNOWLEDGE_BASE_LIMITS.cacheEntries) {
    const oldest = indexCache.keys().next().value;
    if (oldest === undefined) break;
    indexCache.delete(oldest);
  }
  return index;
}

function rankKnowledgeBaseChunks(
  index: KnowledgeBaseIndex,
  query: string,
  topK: number
): KnowledgeBaseRetrievedBlock[] {
  const terms = [...new Set(tokenizeForKnowledgeBase(query))];
  if (terms.length === 0 || index.chunks.length === 0) return [];
  const totalChunks = index.chunks.length;
  const k1 = 1.4;
  const b = 0.75;
  const scored: Array<{ chunk: IndexedChunk; score: number }> = [];
  for (const chunk of index.chunks) {
    let score = 0;
    for (const term of terms) {
      const frequency = chunk.counts.get(term) ?? 0;
      if (frequency > 0) {
        const df = index.documentFrequency.get(term) ?? 0;
        const idf = Math.log(1 + (totalChunks - df + 0.5) / (df + 0.5));
        const norm = 1 - b + b * (chunk.length / index.averageLength);
        score += idf * ((frequency * (k1 + 1)) / (frequency + k1 * norm));
      }
      if (chunk.sourceTerms.has(term)) score += 0.8;
    }
    if (score > 0) scored.push({ chunk, score });
  }
  scored.sort(
    (left, right) => right.score - left.score || left.chunk.source.localeCompare(right.chunk.source)
  );
  const picks =
    scored.length > 0
      ? scored.slice(0, topK)
      : index.chunks.slice(0, Math.min(topK, 3)).map((chunk) => ({ chunk, score: 0 }));
  return picks.map(({ chunk, score }) => ({
    source: chunk.source.length > 240 ? '…' + chunk.source.slice(-239) : chunk.source,
    ord: chunk.ord,
    content: chunk.content,
    score: Math.round(score * 10_000) / 10_000,
  }));
}

/**
 * Validate/browse a knowledge-base folder and retrieve its relevant excerpts.
 * An empty query warms/validates the index and returns file/chunk stats without
 * spending any model context. Non-empty queries return ranked excerpts. */
export async function retrieveKnowledgeBase(input: {
  path: unknown;
  query?: unknown;
  topK?: unknown;
}): Promise<KnowledgeBaseRetrievalResult> {
  if (typeof input.path !== 'string' || input.path.trim() === '' || input.path.length > 4096) {
    throw new KnowledgeBaseError(400, 'invalid-path', '请选择有效的知识库文件夹');
  }
  if (input.query !== undefined && typeof input.query !== 'string') {
    throw new KnowledgeBaseError(400, 'invalid-query', '知识库查询内容无效');
  }
  const query = typeof input.query === 'string' ? input.query.trim().slice(0, 2_000) : '';
  const requestedTopK =
    typeof input.topK === 'number' && Number.isFinite(input.topK) ? Math.trunc(input.topK) : 5;
  const topK = Math.min(8, Math.max(1, requestedTopK));
  const root = await canonicalDirectory(input.path, os.homedir());
  const index = await loadKnowledgeBaseIndex(root);
  const selected = query === '' ? [] : rankKnowledgeBaseChunks(index, query, topK);
  return {
    path: root,
    name: path.basename(root) || root,
    files: index.files,
    chunks: index.chunks.length,
    truncated: index.truncated,
    selected,
  };
}
