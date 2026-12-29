import assert from 'node:assert/strict';
import test from 'node:test';
import { runToolLoop, type ToolLoopOptions } from '../src/services/tools/tool-loop.js';
import { toolRegistry, type Tool } from '../src/services/tools/registry.js';
import { fitMessagesWithinBudget } from '../src/utils/context-budget.js';
import type { ChatMessage } from '../src/types.js';

function assertToolPairingValid(messages: Array<Record<string, any>>): void {
  const consumed = new Set<number>();
  for (let i = 0; i < messages.length; i += 1) {
    if (consumed.has(i)) continue;
    const m = messages[i];
    if (m.role === 'tool') {
      assert.fail(`orphan tool message at index ${i} (tool_call_id=${m.tool_call_id})`);
    }
    if (m.role !== 'assistant' || !Array.isArray(m.tool_calls) || m.tool_calls.length === 0)
      continue;
    const ids = m.tool_calls.map((tc: { id: string }) => tc.id);
    assert.equal(new Set(ids).size, ids.length, `duplicate tool_call ids in one turn: ${ids}`);
    const matched = new Set<string>();
    let j = i + 1;
    while (j < messages.length && messages[j].role === 'tool' && matched.size < ids.length) {
      const tid = messages[j].tool_call_id;
      assert.ok(ids.includes(tid), `tool result ${tid} does not belong to preceding assistant`);
      assert.ok(!matched.has(tid), `duplicate tool result for ${tid}`);
      matched.add(tid);
      consumed.add(j);
      j += 1;
    }
    assert.equal(matched.size, ids.length, `assistant tool_calls missing responses: ${ids}`);
  }
}

const ONE_CALL_SSE =
  'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function",' +
  '"function":{"name":"demo","arguments":"{\\"q\\":\\"x\\"}"}}]}}]}\n\n' +
  'data: [DONE]\n\n';

const NO_ID_CALL_SSE =
  'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"type":"function",' +
  '"function":{"name":"demo","arguments":"{\\"q\\":\\"x\\"}"}}]}}]}\n\n' +
  'data: [DONE]\n\n';

const FINAL_SSE = 'data: {"choices":[{"delta":{"content":"最终回答"}}]}\n\n' + 'data: [DONE]\n\n';

function baseOptions(overrides: Partial<ToolLoopOptions> = {}): ToolLoopOptions {
  return {
    messages: [{ role: 'user', content: '查一下' }],
    credentials: { url: 'https://mock.test/v1/chat/completions', model: 'm', apiKey: 'k' },
    capabilities: {
      family: 'unknown',
      toolsSupported: true,
      toolChoiceAllowed: true,
      tools: ['demo'],
    },
    ...overrides,
  };
}

async function withMockFetch<T>(
  handler: (body: Record<string, any>, attempt: number) => Response,
  runFn: () => Promise<T>
): Promise<{ bodies: Record<string, any>[]; run: T }> {
  const original = globalThis.fetch;
  const bodies: Record<string, any>[] = [];
  let attempt = 0;
  globalThis.fetch = (async (_url: unknown, init: { body?: string }) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    bodies.push(body);
    const current = attempt;
    attempt += 1;
    return handler(body, current);
  }) as typeof fetch;
  try {
    const value = await runFn();
    return { bodies, run: value };
  } finally {
    globalThis.fetch = original;
  }
}

const demoTool: Tool = {
  definition: {
    type: 'function',
    function: {
      name: 'demo',
      description: 'demo',
      parameters: { type: 'object', properties: { q: { type: 'string' } } },
    },
  },
  execute: async () => ({ ok: true, output: 'demo output' }),
};

test.before(() => {
  if (!toolRegistry.has('demo')) toolRegistry.register(demoTool);
});
test.after(() => {
  toolRegistry.unregister('demo');
});

test('recovery: a provider rejecting tool_choice keeps tools, drops tool_choice, and remembers it', async () => {
  const previousExecute = toolRegistry.execute;
  toolRegistry.execute = async () => ({ ok: true, output: 'tool result' });
  try {
    const { bodies, run } = await withMockFetch(
      (body) => {
        if (body.tool_choice) {
          return new Response(
            '{"error":{"message":"Invalid parameter: tool_choice is not supported"}}',
            { status: 400 }
          );
        }
        // First tool-less-choice request asks for a tool; later ones answer.
        const hasToolResult = (body.messages as Array<{ role: string }>).some(
          (m) => m.role === 'tool'
        );
        return new Response(hasToolResult ? FINAL_SSE : ONE_CALL_SSE, { status: 200 });
      },
      () => runToolLoop(baseOptions())
    );

    assert.equal(
      run.degraded,
      false,
      'tools must NOT be dropped when only tool_choice was refused'
    );
    assert.equal(run.result.content, '最终回答');
    assert.ok(bodies.length >= 3);
    const sentChoice = bodies.filter((b) => b.tool_choice !== undefined);
    assert.equal(
      sentChoice.length,
      1,
      'only the initial request carries tool_choice: an error naming tool_choice must not trigger optional-field fallbacks first'
    );
    // Once it failed, no later request ever sent tool_choice again, and tools stayed attached.
    const afterFirstSuccess = bodies.slice(sentChoice.length);
    assert.ok(afterFirstSuccess.length >= 2);
    for (const b of afterFirstSuccess) {
      assert.equal(
        b.tool_choice,
        undefined,
        'tool_choice remembered as rejected for the whole loop'
      );
      assert.ok(Array.isArray(b.tools), 'tools remained advertised after tool_choice downgrade');
    }
  } finally {
    toolRegistry.execute = previousExecute;
  }
});

test('recovery: a provider rejecting tools with HTTP 422 degrades to a tool-less turn', async () => {
  const { bodies, run } = await withMockFetch(
    (body) => {
      if (body.tools) {
        return new Response('{"error":{"message":"tools field is not allowed on this model"}}', {
          status: 422,
        });
      }
      return new Response(FINAL_SSE, { status: 200 });
    },
    () => runToolLoop(baseOptions())
  );
  assert.equal(run.degraded, true);
  assert.equal(run.result.content, '最终回答');
  assert.equal(bodies.at(-1)!.tools, undefined);
});

test('recovery: an unrelated parameter 400 is not misclassified as a tools rejection', async () => {
  let sawToolLessRetry = false;
  await assert.rejects(
    withMockFetch(
      (body) => {
        if (!body.tools) sawToolLessRetry = true;
        return new Response(
          '{"error":{"message":"Invalid parameter: max_tokens must be at least 16"}}',
          { status: 400 }
        );
      },
      () => runToolLoop(baseOptions())
    ),
    /400/
  );
  assert.equal(sawToolLessRetry, false, 'a max_tokens error must not strip tools and retry');
});

test('recovery: a reasoning model that rejects reasoning_effort omits it on later tool rounds', async () => {
  const { bodies, run } = await withMockFetch(
    (body) => {
      if (body.reasoning_effort) {
        return new Response(
          '{"error":{"message":"reasoning_effort is not supported by this model"}}',
          { status: 400 }
        );
      }
      const hasToolResult = (body.messages as Array<{ role: string }>).some(
        (m) => m.role === 'tool'
      );
      return new Response(hasToolResult ? FINAL_SSE : ONE_CALL_SSE, { status: 200 });
    },
    () =>
      runToolLoop(
        baseOptions({
          thinkingDepth: 'high',
          maxOutputTokens: 4096,
        })
      )
  );
  assert.equal(run.result.content, '最终回答');
  assert.equal(run.rounds, 1);
  const withEffort = bodies.filter((b) => b.reasoning_effort !== undefined);
  assert.equal(
    withEffort.length,
    1,
    'reasoning_effort is paid for once (the initial request), then dropped for the retry and every later round'
  );
  for (const b of bodies.slice(withEffort.length)) {
    assert.equal(
      b.reasoning_effort,
      undefined,
      'later rounds remembered reasoning_effort rejection'
    );
  }
});

test('recovery: an unrelated tool_choice 400 does not drop reasoning_effort or remember it', async () => {
  const { bodies, run } = await withMockFetch(
    (body) => {
      if (body.tool_choice) {
        return new Response(
          '{"error":{"message":"Invalid parameter: tool_choice is not supported"}}',
          { status: 400 }
        );
      }
      const hasToolResult = (body.messages as Array<{ role: string }>).some(
        (m) => m.role === 'tool'
      );
      return new Response(hasToolResult ? FINAL_SSE : ONE_CALL_SSE, { status: 200 });
    },
    () =>
      runToolLoop(
        baseOptions({
          thinkingDepth: 'high',
          maxOutputTokens: 4096,
        })
      )
  );
  assert.equal(run.result.content, '最终回答');
  assert.equal(run.degraded, false);
  const toolRequests = bodies.filter((b) => Array.isArray(b.tools));
  assert.ok(toolRequests.length >= 2, 'tool_choice is stripped and the tool round still runs');
  for (const b of toolRequests) {
    assert.notEqual(
      b.reasoning_effort,
      undefined,
      'a rejection that names tool_choice must not strip reasoning_effort for later rounds'
    );
  }
});

test('recovery: tool_call ids stay unique across rounds and within a round when providers omit/reuse ids', async () => {
  const DUP_IDS_SSE =
    'data: {"choices":[{"delta":{"tool_calls":[' +
    '{"index":0,"id":"dup","type":"function","function":{"name":"demo","arguments":"{\\"q\\":\\"1\\"}"}},' +
    '{"index":1,"id":"dup","type":"function","function":{"name":"demo","arguments":"{\\"q\\":\\"2\\"}"}}' +
    ']}}]}\n\ndata: [DONE]\n\n';
  let round = 0;
  const { bodies, run } = await withMockFetch(
    (body) => {
      const hasTools = body.messages.some((m: { role: string }) => m.role === 'tool');
      if (!hasTools) {
        round += 1;
        return new Response(round === 1 ? DUP_IDS_SSE : NO_ID_CALL_SSE, { status: 200 });
      }
      const toolCount = body.messages.filter((m: { role: string }) => m.role === 'tool').length;
      return new Response(toolCount >= 3 ? FINAL_SSE : NO_ID_CALL_SSE, { status: 200 });
    },
    () => runToolLoop(baseOptions())
  );
  assert.equal(run.result.content, '最终回答');
  const sentMessages = bodies.at(-1)!.messages as Array<Record<string, any>>;
  assertToolPairingValid(sentMessages);
  const allAssistantCallIds = sentMessages
    .filter((m) => m.role === 'assistant' && Array.isArray(m.tool_calls))
    .flatMap((m) => m.tool_calls.map((tc: { id: string }) => tc.id));
  assert.equal(
    new Set(allAssistantCallIds).size,
    allAssistantCallIds.length,
    `tool_call ids must be unique across the whole turn, got ${allAssistantCallIds.join(', ')}`
  );
  assert.ok(bodies.at(-1) === bodies[bodies.length - 1]);
});

test('recovery: client abort during a tool stops remaining tools and never returns a normal answer', async () => {
  const controller = new AbortController();
  const executed: string[] = [];
  const abortTool: Tool = {
    definition: {
      type: 'function',
      function: { name: 'abort-fixture', description: 'abort', parameters: { type: 'object' } },
    },
    execute: async () => {
      executed.push('ran');
      controller.abort(new Error('user cancelled'));
      return { ok: true, output: 'ignores signal and succeeds' };
    },
  };
  toolRegistry.register(abortTool);
  try {
    const TWO_CALLS_SSE =
      'data: {"choices":[{"delta":{"tool_calls":[' +
      '{"index":0,"id":"c1","type":"function","function":{"name":"abort-fixture","arguments":"{}"}},' +
      '{"index":1,"id":"c2","type":"function","function":{"name":"abort-fixture","arguments":"{}"}}' +
      ']}}]}\n\ndata: [DONE]\n\n';
    let chatRequests = 0;
    await assert.rejects(
      withMockFetch(
        () => {
          chatRequests += 1;
          return new Response(TWO_CALLS_SSE, { status: 200 });
        },
        () =>
          runToolLoop(
            baseOptions({
              signal: controller.signal,
              capabilities: {
                family: 'unknown',
                toolsSupported: true,
                toolChoiceAllowed: false,
                tools: ['abort-fixture'],
              },
            })
          )
      ),
      /user cancelled/
    );
    assert.equal(executed.length, 1, 'the second tool must not run after abort');
    assert.equal(chatRequests, 1, 'no follow-up chat request may be sent after abort');
  } finally {
    toolRegistry.unregister('abort-fixture');
  }
});

test('recovery: budget trim in the tool loop never splits assistant tool_calls from tool results', async () => {
  const previousExecute = toolRegistry.execute;
  toolRegistry.execute = async () => ({ ok: true, output: 'R'.repeat(1_800) });
  try {
    const history: ChatMessage[] = [
      { role: 'user', content: '早期问题：' + '旧'.repeat(1_200) },
      { role: 'assistant', content: '早期回答：' + '答'.repeat(1_200) },
      { role: 'user', content: '最终用户问题' },
    ];
    const { bodies } = await withMockFetch(
      (_body, attempt) => new Response(attempt === 0 ? ONE_CALL_SSE : FINAL_SSE, { status: 200 }),
      () =>
        runToolLoop(
          baseOptions({
            messages: history,
            budgetChars: 2_200,
            maxRounds: 1,
          })
        )
    );
    // Also trim after closeWithoutTools (round budget exhausted -> closing note appended).
    const { bodies: closedBodies } = await withMockFetch(
      () => new Response(ONE_CALL_SSE, { status: 200 }),
      () =>
        runToolLoop(
          baseOptions({
            messages: history,
            budgetChars: 2_400,
            maxRounds: 1,
          })
        )
    );
    for (const body of [...bodies, ...closedBodies]) {
      assertToolPairingValid(body.messages);
      assert.ok(
        body.messages.some(
          (m: { role: string; content: unknown }) =>
            m.role === 'user' && typeof m.content === 'string' && m.content.includes('最终用户问题')
        ),
        'the user question must survive budget trimming'
      );
    }
    const lastClosing = closedBodies.at(-1)!.messages as Array<Record<string, any>>;
    assert.ok(
      lastClosing.some((m) => m.role === 'tool'),
      'the freshly gathered tool result must survive closeWithoutTools refit'
    );
    // Direct sanity: pairing helper also passes ordinary budget fits.
    assertToolPairingValid(fitMessagesWithinBudget(history, 10_000));
  } finally {
    toolRegistry.execute = previousExecute;
  }
});

test('recovery: refit tolerates tool messages followed by a plain user message in input history', async () => {
  const { bodies } = await withMockFetch(
    () => new Response(FINAL_SSE, { status: 200 }),
    () =>
      runToolLoop(
        baseOptions({
          messages: [
            { role: 'user', content: '第一问' },
            {
              role: 'assistant',
              content: null,
              tool_calls: [
                { id: 'old_1', type: 'function', function: { name: 'demo', arguments: '{}' } },
              ],
            },
            { role: 'tool', tool_call_id: 'old_1', name: 'demo', content: 'x'.repeat(1_500) },
            { role: 'user', content: '第二问' },
          ],
          budgetChars: 1_000,
        })
      )
  );
  const sent = bodies[0].messages as Array<Record<string, any>>;
  assertToolPairingValid(sent);
  assert.ok(sent.some((m) => m.content === '第二问'));
});

test('recovery: tool_call ids colliding with prior conversation history are renamed before replay', async () => {
  const history: ChatMessage[] = [
    { role: 'user', content: '上一轮' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'demo', arguments: '{}' } }],
    },
    { role: 'tool', tool_call_id: 'call_1', name: 'demo', content: '上一轮工具结果' },
    { role: 'user', content: '再查一次' },
  ];
  const { bodies, run } = await withMockFetch(
    (body) => {
      const count = body.messages.filter((m: { role: string }) => m.role === 'tool').length;
      return new Response(count >= 2 ? FINAL_SSE : ONE_CALL_SSE, { status: 200 });
    },
    () => runToolLoop(baseOptions({ messages: history }))
  );
  assert.equal(run.result.content, '最终回答');
  const sent = bodies.at(-1)!.messages as Array<Record<string, any>>;
  assertToolPairingValid(sent);
  const allIds = sent
    .filter((m) => m.role === 'assistant' && Array.isArray(m.tool_calls))
    .flatMap((m) => m.tool_calls.map((tc: { id: string }) => tc.id));
  assert.equal(
    new Set(allIds).size,
    allIds.length,
    `ids must be unique across history too: ${allIds}`
  );
});

test('recovery: after a tool_choice downgrade, a later tools rejection still degrades cleanly', async () => {
  const { bodies, run } = await withMockFetch(
    (body) => {
      if (body.tool_choice) {
        return new Response('{"error":{"message":"tool_choice is unsupported"}}', { status: 400 });
      }
      if (body.tools) {
        return new Response('{"error":{"message":"tools is now rejected too"}}', { status: 400 });
      }
      return new Response(FINAL_SSE, { status: 200 });
    },
    () => runToolLoop(baseOptions())
  );
  assert.equal(
    run.degraded,
    true,
    'second-stage failure on tools themselves degrades without tools'
  );
  assert.equal(run.result.content, '最终回答');
  assert.equal(bodies.at(-1)!.tools, undefined);
});
