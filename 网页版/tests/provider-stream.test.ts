import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import test from 'node:test';
import { Agent } from 'undici';
import { ChatStreamAssembler, SSEDataParser } from '../src/providers/sse-stream.js';
import {
  ChatApiError,
  chatComplete,
  chatStream,
  embedTexts,
} from '../src/providers/openai-compatible.js';
import { outboundFetch } from '../src/utils/outbound.js';

const CREDS = { url: 'https://mock.test/v1/chat/completions', model: 'test-model', apiKey: 'k' };

function sseResponse(text: string): Response {
  return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

test('SSE parser: CRLF lines, bare CR line endings and a trailing unterminated buffer', () => {
  const parser = new SSEDataParser();
  // CRLF terminated event, plus a bare CR-terminated line right at the chunk edge.
  const first = parser.push('data: {"a":1}\r\n: comment\r\ndata: [DO');
  assert.deepEqual(first, ['{"a":1}']);
  // Completes on a bare CR (followed by LF in the next packet).
  const second = parser.push('NE]\r');
  assert.deepEqual(second, ['[DONE]'], 'a bare CR line ending terminates the data line');
  const third = parser.push('\r\ndata: {"b":2}');
  assert.deepEqual(third, [], 'unterminated trailing line stays buffered');
  assert.deepEqual(parser.flush(), ['{"b":2}'], 'flush emits the trailing buffer once');
});

test('assembler: non-object JSON payloads (null, numbers, strings) never crash the stream', () => {
  const assembler = new ChatStreamAssembler();
  assembler.consume('null');
  assembler.consume('123');
  assembler.consume('"keep-alive"');
  assembler.consume('true');
  assembler.consume('{"choices":[{"delta":{"content":"仍然正常"}}]}');
  assembler.consume('[DONE]');
  assert.equal(assembler.result().content, '仍然正常');
});

const tcPayload = (tool_calls: unknown[]) =>
  JSON.stringify({ choices: [{ delta: { tool_calls } }] });

test('assembler: parallel tool_calls without index do not merge into one corrupted call', () => {
  const assembler = new ChatStreamAssembler();
  assembler.consume(tcPayload([{ id: 'a', function: { name: 'tool_a', arguments: '{"x":' } }]));
  assembler.consume(tcPayload([{ function: { arguments: '1}' } }]));
  assembler.consume(tcPayload([{ id: 'b', function: { name: 'tool_b', arguments: { bad: 1 } } }]));
  // Non-object fragment entries must not crash either, and negative indices
  // fall back to a fresh slot rather than colliding.
  assembler.consume(tcPayload([null, 42]));
  assembler.consume(
    tcPayload([{ index: -1, id: 'c', function: { name: 'tool_c', arguments: '{"z":3}' } }])
  );
  // A fragment with no function object at all is a nameless (dropped) call.
  assembler.consume(tcPayload([{ index: 9 }]));
  assembler.consume('[DONE]');
  const result = assembler.result();
  assert.equal(result.toolCalls.length, 3);
  assert.equal(result.toolCalls[0].id, 'a');
  assert.equal(result.toolCalls[0].function.name, 'tool_a');
  assert.deepEqual(JSON.parse(result.toolCalls[0].function.arguments), { x: 1 });
  assert.equal(result.toolCalls[1].id, 'b');
  assert.equal(result.toolCalls[1].function.name, 'tool_b');
  assert.doesNotMatch(result.toolCalls[1].function.arguments, /\[object Object\]/);
  assert.equal(result.toolCalls[2].id, 'c');
  assert.equal(result.toolCalls[2].function.name, 'tool_c');
  assert.equal(result.droppedToolFragments, 1);
});

test('assembler: unindexed continuation as the very first fragment still forms its own call bucket', () => {
  const assembler = new ChatStreamAssembler();
  // First fragment has no index, no id and no name; a later named call starts fresh.
  assembler.consume(tcPayload([{ function: { arguments: '{"a":1}' } }]));
  assembler.consume(
    tcPayload([{ index: 3, id: 'named', function: { name: 'named_tool', arguments: '{}' } }])
  );
  const result = assembler.result();
  assert.equal(result.droppedToolFragments, 1, 'nameless leading fragment is reported as dropped');
  assert.equal(result.toolCalls.length, 1);
  assert.equal(result.toolCalls[0].id, 'named');
});

test('provider stream: error bodies are byte-bounded and secrets are masked before length truncation', async () => {
  const original = globalThis.fetch;
  const secret = 'sk-ABCDEFGHIJKLMNOPQRSTUVWX';
  // Put the secret right on the 500-char cut boundary so slice-before-mask leaks `sk-AB`.
  const prefix = 'a'.repeat(495);
  const tail = secret + 'z'.repeat(64 * 1024);
  globalThis.fetch = (async () => new Response(prefix + tail, { status: 401 })) as typeof fetch;
  try {
    const err = await chatStream([{ role: 'user', content: 'hi' }], { credentials: CREDS }).then(
      () => null,
      (e: unknown) => e
    );
    assert.ok(err instanceof Error);
    assert.doesNotMatch(err.message, /sk-[A-Za-z0-9]/, 'no partial secret fragment may leak');
    assert.ok(err.message.length < 700, `error message must be bounded, got ${err.message.length}`);
  } finally {
    globalThis.fetch = original;
  }
});

test(
  'provider stream: an infinite error body stops reading after the byte cap and cancels the reader',
  { timeout: 20_000 },
  async () => {
    const original = globalThis.fetch;
    let cancelled = 0;
    const chunk = new TextEncoder().encode('e'.repeat(16 * 1024));
    const makeStream = () => {
      let pushedEmpty = false;
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!pushedEmpty) {
            pushedEmpty = true;
            controller.enqueue(new Uint8Array(0));
            return;
          }
          controller.enqueue(chunk);
        },
        cancel() {
          cancelled += 1;
        },
      });
    };
    globalThis.fetch = (async () => new Response(makeStream(), { status: 400 })) as typeof fetch;
    const startedAt = Date.now();
    try {
      await assert.rejects(
        chatStream([{ role: 'user', content: 'hi' }], { credentials: CREDS }),
        /Chat API error \(400\)/
      );
      assert.ok(
        Date.now() - startedAt < 2_000,
        'must stop at the byte cap, not drain until timeout'
      );
      assert.ok(cancelled > 0, 'the upstream error stream reader must be cancelled');
    } finally {
      globalThis.fetch = original;
    }
  }
);

test(
  'provider stream: aborting during a stalled error body rejects immediately',
  { timeout: 4_000 },
  async () => {
    const original = globalThis.fetch;
    const controller = new AbortController();
    let cancelled = 0;
    const makeStalled = () =>
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode('partial error text'));
        },
        cancel() {
          cancelled += 1;
        },
      });
    globalThis.fetch = (async () => new Response(makeStalled(), { status: 400 })) as typeof fetch;
    const timer = setTimeout(() => controller.abort(new Error('client gone')), 40);
    try {
      await assert.rejects(
        chatStream([{ role: 'user', content: 'hi' }], {
          credentials: CREDS,
          signal: controller.signal,
        }),
        /client gone/
      );
      assert.ok(cancelled >= 1, 'the stalled error body reader was cancelled');
    } finally {
      clearTimeout(timer);
      globalThis.fetch = original;
    }
  }
);

test(
  'provider stream: total time budget also bounds the pre-header fetch phase',
  { timeout: 4_000 },
  async () => {
    const originalFetch = globalThis.fetch;
    const originalMax = process.env.HLABS_STREAM_MAX_MS;
    process.env.HLABS_STREAM_MAX_MS = '200';
    globalThis.fetch = ((_url: unknown, init: { signal?: AbortSignal }) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener(
          'abort',
          () => reject(init.signal?.reason ?? new Error('aborted')),
          { once: true }
        );
      })) as typeof fetch;
    try {
      await assert.rejects(
        chatStream([{ role: 'user', content: 'hi' }], { credentials: CREDS }),
        /total time budget/
      );
    } finally {
      if (originalMax === undefined) delete process.env.HLABS_STREAM_MAX_MS;
      else process.env.HLABS_STREAM_MAX_MS = originalMax;
      globalThis.fetch = originalFetch;
    }
  }
);

test('provider stream: chatComplete/embedTexts remove their internal abort listeners once settled', async () => {
  const originalFetch = globalThis.fetch;
  const originalAdd = AbortSignal.prototype.addEventListener;
  const signals: AbortSignal[] = [];
  AbortSignal.prototype.addEventListener = function (
    this: AbortSignal,
    type: string,
    listener: unknown,
    options?: unknown
  ) {
    if (type === 'abort') signals.push(this);
    return originalAdd.call(
      this,
      type,
      listener as EventListenerOrEventListenerObject,
      options as never
    );
  } as typeof AbortSignal.prototype.addEventListener;

  globalThis.fetch = (async (_url: unknown, init: { body: string }) => {
    const body = JSON.parse(init.body);
    if (Array.isArray(body.input)) {
      return new Response(JSON.stringify({ data: [{ embedding: [0.5] }] }), { status: 200 });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
      status: 200,
    });
  }) as typeof fetch;

  try {
    const completed = await chatComplete([{ role: 'user', content: 'hi' }], { credentials: CREDS });
    assert.equal(completed.content, 'ok');
    const embedded = await embedTexts(['a'], { credentials: CREDS });
    assert.deepEqual(embedded.embeddings, [[0.5]]);
    for (const sig of signals) {
      assert.equal(
        getEventListeners(sig, 'abort').length,
        0,
        'every abort listener added during the request must be removed when it finishes'
      );
    }
  } finally {
    AbortSignal.prototype.addEventListener = originalAdd;
    globalThis.fetch = originalFetch;
  }
});

test('provider stream: chatComplete tolerates a non-object JSON body without a TypeError', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response('null', { status: 200 })) as typeof fetch;
  try {
    const result = await chatComplete([{ role: 'user', content: 'hi' }], { credentials: CREDS });
    assert.deepEqual(result, { content: '', reasoning: '' });
  } finally {
    globalThis.fetch = original;
  }
});

test('provider stream: field fallbacks also apply to HTTP 422 rejections of optional fields', async () => {
  const original = globalThis.fetch;
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (_url: unknown, init: { body: string }) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    if (body.stream_options) {
      return new Response('{"detail":"stream_options is not supported"}', { status: 422 });
    }
    if (body.reasoning_effort) {
      return new Response('{"detail":"reasoning_effort is not supported"}', { status: 422 });
    }
    return sseResponse('data: {"choices":[{"delta":{"content":"降级成功"}}]}\n\ndata: [DONE]\n\n');
  }) as typeof fetch;
  try {
    const result = await chatStream([{ role: 'user', content: 'hi' }], {
      credentials: CREDS,
      thinkingDepth: 'low',
    });
    assert.equal(result.content, '降级成功');
    assert.equal(bodies.length, 3, 'stream_options fallback then reasoning_effort fallback');
    assert.equal(bodies[2].stream_options, undefined);
    assert.equal(bodies[2].reasoning_effort, undefined);
  } finally {
    globalThis.fetch = original;
  }
});

test('provider stream: empty-answer retry is not fired after the caller aborted', async () => {
  const original = globalThis.fetch;
  const controller = new AbortController();
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    return sseResponse(
      'data: {"choices":[{"delta":{"reasoning_content":"只想不说"}}]}\n\ndata: [DONE]\n\n'
    );
  }) as typeof fetch;
  try {
    await assert.rejects(
      chatStream([{ role: 'user', content: 'hi' }], {
        credentials: CREDS,
        retryOnEmpty: true,
        signal: controller.signal,
        onReasoningReset: () => controller.abort(new Error('aborted during reset')),
      }),
      /aborted during reset/
    );
    assert.equal(fetchCalls, 1, 'no second upstream request after abort');
  } finally {
    globalThis.fetch = original;
  }
});

test('outboundFetch defaults to redirect: manual so 3xx cannot bypass the SSRF gate', async () => {
  const original = globalThis.fetch;
  const seen: Array<{ init: RequestInit }> = [];
  globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
    seen.push({ init });
    return new Response('ok', { status: 200 });
  }) as typeof fetch;
  const agent = new Agent({});
  try {
    await outboundFetch('https://example.test/v1', { dispatcher: agent });
    await outboundFetch('https://example.test/v1', { redirect: 'error' });
    assert.equal(
      seen[0].init.redirect,
      'manual',
      'pinned fetch must never follow redirects by default'
    );
    assert.equal(seen[1].init.redirect, 'error', 'explicit caller redirect policy is preserved');
  } finally {
    globalThis.fetch = original;
    await agent.close();
  }
});

test('provider stream: ChatApiError status is preserved for bounded error reads without body stream', async () => {
  const original = globalThis.fetch;
  const fake = {
    ok: false,
    status: 403,
    body: null,
    text: async () => 'forbidden detail',
  } as unknown as Response;
  globalThis.fetch = (async () => fake) as typeof fetch;
  try {
    const err = await chatComplete([{ role: 'user', content: 'hi' }], { credentials: CREDS }).then(
      () => null,
      (e: unknown) => e
    );
    assert.ok(err instanceof ChatApiError);
    assert.equal(err.status, 403);
    assert.match(err.message, /forbidden detail/);
  } finally {
    globalThis.fetch = original;
  }
});

test('provider stream: malformed JSON body and body-read timeout map to distinct ChatApiErrors', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response('not-json', { status: 200 })) as typeof fetch;
  try {
    await assert.rejects(
      chatComplete([{ role: 'user', content: 'hi' }], { credentials: CREDS }),
      /上游响应体读取失败/
    );
  } finally {
    globalThis.fetch = original;
  }

  globalThis.fetch = (async () =>
    new Response(new ReadableStream({ start() {} }), { status: 200 })) as typeof fetch;
  try {
    await assert.rejects(
      chatComplete([{ role: 'user', content: 'hi' }], { credentials: CREDS, timeoutMs: 60 }),
      /上游响应体读取超时或已中止/
    );
  } finally {
    globalThis.fetch = original;
  }
});

test('provider stream: an already-aborted signal during error-body read rejects with its reason', async () => {
  const original = globalThis.fetch;
  const controller = new AbortController();
  controller.abort(new Error('already aborted'));
  const body = new ReadableStream<Uint8Array>({ start() {} });
  globalThis.fetch = (async () => new Response(body, { status: 400 })) as typeof fetch;
  try {
    await assert.rejects(
      chatStream([{ role: 'user', content: 'hi' }], {
        credentials: CREDS,
        signal: controller.signal,
      }),
      /already aborted/
    );
  } finally {
    globalThis.fetch = original;
  }
});

test('provider stream: unindexed tool_calls with fractional or string index do not merge', () => {
  const assembler = new ChatStreamAssembler();
  assembler.consume(
    tcPayload([{ index: 1.5, id: 'f1', function: { name: 'f_one', arguments: '{}' } }])
  );
  assembler.consume(
    tcPayload([{ index: '0', id: 's0', function: { name: 's_zero', arguments: '{}' } }])
  );
  const names = assembler.result().toolCalls.map((t) => t.function.name);
  assert.deepEqual(names, ['f_one', 's_zero']);
});
