import assert from 'node:assert/strict';
import test from 'node:test';
import { parseBing, relevantBingResults } from '../src/providers/bing.js';

test('Chat search unwraps Bing links, deduplicates and rejects unsafe targets', () => {
  const link = 'https://example.org/docs?q=a&lang=en';
  const wrapped = '/ck/a?x=0&amp;u=a1' + Buffer.from(link).toString('base64url');
  const row = (url: string) =>
    `<li class="b_algo"><h2><a href="${url}">A &amp; B</a></h2><p>Read <b>this</b> &#x1f310;</p></li>`;
  const html = [wrapped, link, '/ck/a?u=bad', 'javascript:alert(1)', 'https://x:y@example.org/']
    .map(row)
    .join('');
  assert.deepEqual(parseBing(html).results, [
    { title: 'A & B', content: 'Read this 🌐', url: link },
  ]);
});

test('Bing matches query terms, prioritizes titles and respects site restrictions', () => {
  const a = { title: '项目', url: 'https://mirror.test/', content: '浏览器源码' };
  const b = { title: '浏览器源码', url: 'https://docs.example.org/', content: '仓库' };
  const other = { title: '其他', url: 'https://unrelated.test/', content: '天气预报' };
  assert.deepEqual(relevantBingResults('浏览器源码', [other, a, b]), [b, a]);
  assert.deepEqual(relevantBingResults('site:example.org 浏览器源码', [a, b]), [b]);
  assert.deepEqual(relevantBingResults('WebKit', [other]), []);
});
