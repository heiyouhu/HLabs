import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CONTEXT_BUDGET_CHARS,
  fitMessagesWithinBudget,
  messageFootprint,
} from '../src/utils/context-budget.js';
import {
  budgetCharsForWindow,
  CJK_CHARS_PER_TOKEN,
  RESERVED_OUTPUT_TOKENS,
} from '../src/utils/token-budget.js';
import type { ChatMessage } from '../src/types.js';

function msg(
  role: ChatMessage['role'],
  content: ChatMessage['content'] | null,
  extra: Partial<ChatMessage> = {}
): ChatMessage {
  return { role, content: content ?? '', ...extra } as ChatMessage;
}

test('keeps system prompt and recent messages within budget', () => {
  const system = msg('system', 'S'.repeat(1_000));
  const old = msg('user', 'O'.repeat(10_000));
  const recent = msg('user', 'R'.repeat(1_000));
  const out = fitMessagesWithinBudget([system, old, recent], 5_000);
  assert.ok(out[0].role === 'system');
  const total = out.reduce((n, m) => n + String(m.content).length, 0);
  assert.ok(total <= 5_000, `total ${total} exceeds budget`);
  assert.ok(
    out.some((m) => m === recent),
    'most recent message retained'
  );
});

test('strips reasoning fields from all messages', () => {
  const withReasoning = msg('assistant', 'answer', { reasoning: 'think think' }) as ChatMessage;
  const out = fitMessagesWithinBudget([withReasoning], 80_000);
  assert.equal('reasoning' in out[0], false);
});

test('single oversized message is truncated to the budget', () => {
  const big = msg('user', 'x'.repeat(100_000));
  const out = fitMessagesWithinBudget([big], 10_000);
  assert.equal(String(out[0].content).length, 10_000);
});

test('preserves chronological message order (no reversal)', () => {
  const a = msg('user', 'first');
  const b = msg('assistant', 'second');
  const c = msg('user', 'third');
  const out = fitMessagesWithinBudget([a, b, c], 80_000);
  assert.deepEqual(
    out.map((m) => m.content),
    ['first', 'second', 'third']
  );
});

test('keeps dropped messages removed but order of survivors intact', () => {
  const old1 = msg('user', 'O'.repeat(10_000));
  const old2 = msg('assistant', 'A'.repeat(10_000));
  const recent = msg('user', 'R');
  const out = fitMessagesWithinBudget([old1, old2, recent], 5_000);
  // Newest-first: recent (1) fits, old2 truncated to remaining room (4999),
  // old1 has no room left → dropped.
  assert.equal(out.length, 2);
  assert.equal(out[0].role, 'assistant');
  assert.equal(String(out[0].content).length, 4_999);
  assert.equal(out[1], recent);
});

test('tool_calls assistant messages keep pairing order with their tool results', () => {
  const sys = msg('system', 'S');
  const asst = msg('assistant', null, {
    tool_calls: [{ id: 'c1', type: 'function', function: { name: 'x', arguments: '{}' } }],
  }) as ChatMessage;
  const tool = msg('tool', 'result');
  const user = msg('user', 'next');
  const out = fitMessagesWithinBudget([sys, asst, tool, user], 80_000);
  assert.deepEqual(
    out.map((m) => m.role),
    ['system', 'assistant', 'tool', 'user']
  );
});

test('drops orphaned tool results when their tool_calls assistant message is dropped', () => {
  const sys = msg('system', 'S'.repeat(10));
  const asst = msg('assistant', 'A'.repeat(10), {
    tool_calls: [{ id: 'c1', type: 'function', function: { name: 'x', arguments: '{}' } }],
  }) as ChatMessage;
  const tool = msg('tool', 'T'.repeat(10), { tool_call_id: 'c1' });
  const user = msg('user', 'U'.repeat(10));
  // 预算只够 system + user + tool，assistant（含 tool_calls）被丢弃 →
  // 其 tool 结果必须一并丢弃，否则上游 API 会因 tool 消息无对应 tool_calls 而 400。
  const out = fitMessagesWithinBudget([sys, asst, tool, user], 30);
  assert.deepEqual(
    out.map((m) => m.role),
    ['system', 'user']
  );
});

test('multimodal image_url is preserved (dropping user images is worse than trimming text)', () => {
  const huge = 'data:image/png;base64,' + 'A'.repeat(50_000);
  const vision = msg('user', [
    { type: 'text', text: 'see this' },
    { type: 'image_url', image_url: { url: huge } },
  ]);
  const recent = msg('user', 'latest');
  const out = fitMessagesWithinBudget([vision, recent], 20);
  assert.ok(
    out.some((m) => m === recent),
    'recent text kept'
  );
  const keptVision = out.find((m) => m !== recent);
  assert.ok(keptVision, 'vision message kept despite tight budget');
  assert.ok(Array.isArray(keptVision.content));
  assert.equal(
    (keptVision.content as { type: string }[]).some((p) => p.type === 'image_url'),
    true,
    'image_url preserved — silently discarding the image the user attached is worse than trimming text'
  );
});

/**
 * Regression: an image used to weigh a flat 2 000 characters no matter its size.
 *
 * The transport allows 4 images of up to 8 M characters each. Measured on a
 * 4×1 MB turn the serialized request was 5,672,350 characters while the budget
 * counted 8,000 — an underestimate of 709×, so images consumed the model window
 * without consuming any budget and older history was never evicted for them.
 */
test('a large image consumes budget in proportion to its payload', () => {
  const small = msg('user', [
    { type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'A'.repeat(1_000) } },
  ]);
  const large = msg('user', [
    { type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'A'.repeat(1_000_000) } },
  ]);
  // The weight is the data-URL length in characters, clamped.
  assert.ok(messageFootprint(small) >= 200, 'a small image still registers');
  assert.ok(
    messageFootprint(large) > messageFootprint(small) * 5,
    `a 1 MB image must weigh far more than a 1 KB one (got ${messageFootprint(large)} vs ${messageFootprint(small)})`
  );
  // The cap keeps one enormous paste from single-handedly evicting history.
  assert.ok(messageFootprint(large) <= 60_000, 'the per-image weight is capped');
});

test('a large image consumes most of a realistic budget', () => {
  const imageMsg = msg('user', [
    { type: 'text', text: 'look' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'A'.repeat(1_000_000) } },
  ]);
  const share = messageFootprint(imageMsg) / CONTEXT_BUDGET_CHARS;
  // The old flat 2 000-character weight made a 1 MB image 2.5 % of the 80 000
  // budget, so a handful of images looked free while the real payload was
  // millions of characters. It must now be a substantial share.
  assert.ok(
    share > 0.5,
    `a 1 MB image should dominate the default budget, got ${(share * 100).toFixed(1)}%`
  );
});

/**
 * CJK under-estimation, which every other trimming test missed because they all
 * use ASCII (`'x'.repeat(...)`).
 *
 * The budget is derived at 2 characters per token, but CJK tokenizes near 1.5.
 * Counting a CJK character as one budget character therefore let a Chinese turn
 * through at ~1.33x its real token count: a 200 K window budgeted 383 616
 * characters — ~256 K CJK tokens, a guaranteed upstream 400 — while the module
 * promised to "trim early, never overflow".
 */
test('a CJK turn is trimmed to its real token share of the window', () => {
  const windowTokens = 20_000;
  const budget = budgetCharsForWindow(windowTokens);
  const usableTokens = windowTokens - RESERVED_OUTPUT_TOKENS;
  const cjk = '字'.repeat(budget);
  const out = fitMessagesWithinBudget([msg('user', cjk)], budget);
  const kept = String(out[0].content).length;
  assert.ok(kept <= budget, `kept ${kept} chars must stay inside the char budget ${budget}`);
  const estimatedTokens = kept / CJK_CHARS_PER_TOKEN;
  assert.ok(
    estimatedTokens <= usableTokens,
    `kept ${kept} CJK chars ≈ ${estimatedTokens} tokens, above the ${usableTokens} usable tokens of a ${windowTokens}-token window`
  );
});

test('a pure-CJK message is truncated by its weighted length', () => {
  // 9 000 CJK characters are ~6 000 tokens, so a 6 000-unit footprint budget
  // must keep at most 6 000 / (4/3) = 4 500 of them.
  const cjk = '中'.repeat(9_000);
  const out = fitMessagesWithinBudget([msg('user', cjk)], 6_000);
  assert.equal(String(out[0].content).length, 4_500);
  assert.ok(messageFootprint(out[0]) <= 6_000);
});

test('pure-ASCII content is not over-trimmed by the CJK weighting', () => {
  // The alternative fix — dropping CHARS_PER_TOKEN to 1.5 for everyone — would
  // waste a quarter of the window on the app's English traffic. ASCII must
  // still weigh one budget unit per character.
  const ascii = 'x'.repeat(10_000);
  const out = fitMessagesWithinBudget([msg('user', ascii)], 10_000);
  assert.equal(String(out[0].content).length, 10_000);
});

test('truncates text parts instead of coercing content arrays', () => {
  const big = msg('user', [{ type: 'text', text: 'x'.repeat(100) }]);
  const out = fitMessagesWithinBudget([big], 10);
  assert.ok(Array.isArray(out[0].content));
  const parts = out[0].content as { type: string; text?: string }[];
  assert.equal(parts[0]?.type, 'text');
  assert.equal(parts[0]?.text?.length, 10);
});

test('oversized tool_calls message is dropped whole, with its tool results', () => {
  const asst = msg('assistant', 'go', {
    tool_calls: [
      {
        id: 'c1',
        type: 'function',
        function: { name: 'write_file', arguments: 'A'.repeat(90_000) },
      },
    ],
  }) as ChatMessage;
  const tool = msg('tool', 'r', { tool_call_id: 'c1' });
  const user = msg('user', 'keep');
  const out = fitMessagesWithinBudget([asst, tool, user], 80_000);
  assert.ok(!out.some((m) => m === asst), 'oversized tool_calls assistant dropped');
  assert.ok(!out.some((m) => m.role === 'tool'), 'orphan tool result dropped');
  assert.ok(out.some((m) => m === user));
});

test('protected question survives injected context that exhausts the budget', () => {
  const sys = msg('system', 'S'.repeat(100));
  const question = msg('user', 'Q'.repeat(1_000));
  // Attachment/retrieval blocks are appended *after* the question, so an
  // unguarded newest-first trim keeps them and drops the question itself.
  const injected = msg('user', 'C'.repeat(4_900));

  const unprotected = fitMessagesWithinBudget([sys, question, injected], 5_000);
  assert.equal(
    unprotected.some((m) => String(m.content).startsWith('Q')),
    false,
    'baseline: injected context crowds the question out entirely'
  );

  const out = fitMessagesWithinBudget([sys, question, injected], 5_000, {
    protectIndexes: [1],
  });
  assert.ok(
    out.some((m) => m === question),
    'protected question retained by identity'
  );
  const total = out.reduce((n, m) => n + String(m.content).length, 0);
  assert.ok(total <= 5_000, `total ${total} exceeds budget`);
});

test('rejects invalid budgets instead of silently dropping the conversation', () => {
  const messages: ChatMessage[] = [msg('system', 'S'), msg('user', 'hello')];
  for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(
      () => fitMessagesWithinBudget(messages, bad),
      /maxChars/,
      `expected a throw for maxChars=${bad}`
    );
  }
});

test('an assistant whose tool results cannot fit is never emitted with unpaired tool_calls', () => {
  const sys = msg('system', 'S'.repeat(20));
  const asst = msg('assistant', null, {
    tool_calls: [{ id: 't1', type: 'function', function: { name: 'a', arguments: '{}' } }],
  }) as ChatMessage;
  const tool = msg('tool', 'T'.repeat(2_000), { tool_call_id: 't1' });
  const filler = msg('user', 'X'.repeat(1_000));

  // Reserve assistant FIRST, then a filler that consumes every remaining unit
  // of budget, so the tool result has room <= 0 and is dropped. Without a
  // pairing pass the kept assistant would be emitted with an unanswered call.
  const out = fitMessagesWithinBudget([sys, asst, tool, filler], 400, {
    protectIndexes: [1, 3],
  });
  assert.ok(
    !out.some((m) => m.role === 'assistant' && (m.tool_calls?.length ?? 0) > 0),
    'assistant tool_calls without its tool responses must not survive'
  );
  assert.ok(!out.some((m) => m.role === 'tool'), 'unpaired tool result must not survive');
  assert.ok(
    out.some((m) => String(m.content).startsWith('X')),
    'filler user message kept'
  );
});

test('protected parallel tool results share the remaining budget instead of evicting each other', () => {
  const sys = msg('system', 'S'.repeat(162));
  const question = msg('user', 'Q'.repeat(100));
  const note = msg('user', '（系统提示）请仅基于上面已经获得的信息直接回答用户问题。');
  const asst = msg('assistant', null, {
    tool_calls: [
      { id: 's1', type: 'function', function: { name: 'web_search', arguments: '{"q":"a"}' } },
      { id: 's2', type: 'function', function: { name: 'web_search', arguments: '{"q":"b"}' } },
    ],
  }) as ChatMessage;
  const resultA = msg('tool', 'A'.repeat(9_000), { tool_call_id: 's1' });
  const resultB = msg('tool', 'B'.repeat(9_000), { tool_call_id: 's2' });
  const messages = [sys, question, asst, resultA, resultB, note];

  // Same protection priority the tool loop passes: question, closing note,
  // then the actively-gathered assistant/tool group.
  const out = fitMessagesWithinBudget(messages, 4_096, {
    protectIndexes: [1, 5, 2, 3, 4],
  });
  const keptAssistant = out.find((m) => m.role === 'assistant');
  const keptTools = out.filter((m) => m.role === 'tool');
  assert.ok(keptAssistant, 'the assistant tool_calls frame survives');
  assert.equal(keptTools.length, 2, 'every parallel tool result survives as a paired response');
  assert.deepEqual(
    keptTools.map((m) => m.tool_call_id),
    ['s1', 's2'],
    'results stay in order and answer every tool_call id'
  );
  for (const toolMessage of keptTools) {
    assert.ok(
      String(toolMessage.content).length > 500,
      'each result keeps a meaningful slice, not one result consuming all room'
    );
  }
  assert.ok(
    out.some((m) => m === question),
    'the user question survives'
  );
  assert.ok(
    out.some((m) => m === note),
    'the closing note survives'
  );
  const total = out.reduce((n, m) => n + messageFootprint(m), 0);
  assert.ok(total <= 4_096, `total footprint ${total} must stay within budget`);
});

test('tool pairing cleanup drops stray tool results, partial responses and interrupted groups', () => {
  const validAsst = msg('assistant', null, {
    tool_calls: [
      { id: 'a1', type: 'function', function: { name: 'f', arguments: '{}' } },
      { id: 'a2', type: 'function', function: { name: 'f', arguments: '{}' } },
    ],
  }) as ChatMessage;
  const validT1 = msg('tool', 'r1', { tool_call_id: 'a1' });
  const validT2 = msg('tool', 'r2', { tool_call_id: 'a2' });

  const partialAsst = msg('assistant', null, {
    tool_calls: [
      { id: 'b1', type: 'function', function: { name: 'f', arguments: '{}' } },
      { id: 'b2', type: 'function', function: { name: 'f', arguments: '{}' } },
    ],
  }) as ChatMessage;
  const partialOnlyOne = msg('tool', 'only-one', { tool_call_id: 'b1' });
  const userInterrupt = msg('user', 'interrupts before b2 arrives');

  const wrongIdAsst = msg('assistant', null, {
    tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }],
  }) as ChatMessage;
  const wrongIdTool = msg('tool', 'wrong id', { tool_call_id: 'unrelated' });

  const plainAsst = msg('assistant', 'plain answer', { tool_calls: [] }) as ChatMessage;
  const messages = [
    msg('tool', 'stray tool at very start', { tool_call_id: 'ghost' }),
    validAsst,
    validT1,
    validT2,
    partialAsst,
    partialOnlyOne,
    userInterrupt,
    wrongIdAsst,
    wrongIdTool,
    plainAsst,
  ];
  const out = fitMessagesWithinBudget(messages, 80_000);
  assert.deepEqual(
    out.map((m) => m.content),
    ['', 'r1', 'r2', 'interrupts before b2 arrives', 'plain answer']
  );
});

test('tool pairing cleanup matches missing tool_call_id positionally and stops at list end', () => {
  const asst = msg('assistant', null, {
    tool_calls: [
      { id: 'p1', type: 'function', function: { name: 'f', arguments: '{}' } },
      { id: 'p2', type: 'function', function: { name: 'f', arguments: '{}' } },
    ],
  }) as ChatMessage;
  // Two positional tool results without tool_call_id cover both pending ids.
  const t1 = msg('tool', 'first');
  const t2 = msg('tool', 'second');
  const out = fitMessagesWithinBudget([asst, t1, t2], 80_000);
  assert.equal(out.length, 3);

  // Truncated stream at end of list: second tool result absent -> whole pair dropped.
  const cut = fitMessagesWithinBudget([asst, t1], 80_000);
  assert.deepEqual(cut, []);
});
