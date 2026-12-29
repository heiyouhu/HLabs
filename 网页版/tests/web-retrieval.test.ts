import assert from 'node:assert/strict';
import test from 'node:test';
import { config } from '../src/config.js';
import {
  citationSources,
  cleanPlanLine,
  evidenceExcerpt,
  mergeResults,
  queryPlanner,
  resolveEngine,
  retrieve,
  validProvider,
} from '../src/services/web-retrieval.js';
import { parseSearchPlan } from '../src/services/search-agent.js';
test('explicit engine selection takes precedence and missing credentials never switch providers', async () => {
  const previous = config.tavilyApiKey;
  try {
    config.tavilyApiKey = '';
    assert.equal(resolveEngine('auto'), 'bing');
    assert.equal(resolveEngine('auto', 'test-key'), 'tavily');
    assert.equal(validProvider(null), false);
    assert.equal(validProvider('external'), false);
    assert.equal(validProvider('bing'), true);
    await assert.rejects(retrieve('test', 'tavily'), /key required/);
    config.tavilyApiKey = 'env-key';
    assert.equal(resolveEngine(undefined), 'tavily');
    assert.equal(resolveEngine('bing', 'client-key'), 'bing');
  } finally {
    config.tavilyApiKey = previous;
  }
});
test('rounds keep numeric queries and discard duplicates independently for each turn', () => {
  const queries = parseSearchPlan(
    'REASONING: 查证\nQUERIES:\n1. 2026 年浏览器\n2. 3.14 版本\n2025 行业报告',
    '测试'
  ).queries;
  assert.deepEqual(queries, ['2026 年浏览器', '3.14 版本', '2025 行业报告']);
  assert.equal(cleanPlanLine('（2）2027 年'), '2027 年');
  const plan = queryPlanner();
  assert.deepEqual(plan([' ', 'WebKit  search', 'webkit search', 'ABC', 'NEXT'], 2), [
    'WebKit search',
    'ABC',
  ]);
  assert.deepEqual(plan(['Ｗebkit search', 'NEXT'], 3), ['NEXT']);
  assert.deepEqual(queryPlanner()(['abc'], 3), ['abc']);
});
test('tracked URLs merge across rounds without conflating distinct articles or citing invented sources', () => {
  const seen = new Set<string>();
  const row = (url: string, content = 'abc') => ({ url, content, title: 'Title' });
  const a = row('https://example.org/post?id=1&utm_source=test#part');
  const preferred = row('https://example.org/post?id=1', 'richer text');
  const b = row('https://example.org/post?id=2');
  const c = row('https://other.test/post');
  const hits = mergeResults(
    [
      {
        answer: null,
        results: [
          a,
          preferred,
          b,
          c,
          row('bad'),
          row('data:text/plain,a'),
          row('https://user@example.org/path'),
        ],
      },
    ],
    seen
  );
  assert.deepEqual(hits, [preferred, b, c]);
  assert.deepEqual(mergeResults([{ answer: null, results: [a] }], seen), []);
  const sources = citationSources([preferred, b, row('https://not-fetched.test'), c], hits, 2);
  assert.deepEqual(
    sources.map((r) => r.url),
    [preferred.url, c.url]
  );
  assert.equal(sources[0].content, 'richer text');
});
test('excerpts can reach evidence beyond the navigation boilerplate', () => {
  const boiler = 'home menu about '.repeat(150);
  assert.equal(evidenceExcerpt('a  b', 'test', 10), 'a b');
  assert.match(
    evidenceExcerpt(
      boiler + ' WebKit 2026 浏览器隐私研究报告正文',
      'WebKit 浏览器隐私研究报告',
      70
    ),
    /WebKit.*隐私研究/
  );
  assert.equal(evidenceExcerpt(boiler, 'no-match', 10).length, 10);
});
