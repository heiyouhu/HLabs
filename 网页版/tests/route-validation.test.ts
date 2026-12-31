import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import { createApp } from '../src/app.js';
import { dshRouter } from '../src/routes/dsh.js';
import { getDshStatus } from '../src/services/dsh.js';
import { getAgentRemoteToken } from '../src/utils/agent-auth.js';
import { _test as outboundTest } from '../src/utils/outbound.js';

/**
 * Every validation branch of the chat and memory API entry points.
 *
 * `src/routes/chat.ts` is the main API surface and sat at ~11% branch coverage:
 * the global floor was satisfied by the well-tested helpers it calls, so none of
 * the rejection paths below were ever executed. A branch that never runs is a
 * status code nobody has checked.
 */
async function withServer<T>(fn: (baseUrl: string) => Promise<T>): Promise<T> {
  const server = createApp().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    return await fn(baseUrl);
  } finally {
    const closed = once(server, 'close');
    server.close();
    await closed;
  }
}

async function post(
  baseUrl: string,
  path: string,
  body: unknown
): Promise<{ status: number; json: any }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  let json: any = null;
  try {
    json = await res.json();
  } catch {
    // non-JSON body
  }
  return { status: res.status, json };
}

const VALID = {
  messages: [{ role: 'user', content: 'hi' }],
  thinkingDepth: 'high',
  model: 'test-model',
  baseUrl: 'https://api.example.com/v1',
  apiKey: 'k',
};

test('POST /api/chat rejects each malformed field with 400 and a specific reason', async () => {
  await withServer(async (baseUrl) => {
    const cases: Array<[string, Record<string, unknown>, RegExp]> = [
      ['no messages', { ...VALID, messages: undefined }, /messages/],
      ['empty messages', { ...VALID, messages: [] }, /messages/],
      ['bad role', { ...VALID, messages: [{ role: 'wizard', content: 'x' }] }, /messages/],
      ['bad thinkingDepth', { ...VALID, thinkingDepth: 'galaxy' }, /thinkingDepth|model/],
      ['bad model', { ...VALID, model: '' }, /thinkingDepth|model/],
      ['bad baseUrl', { ...VALID, baseUrl: 'not-a-url' }, /provider configuration/],
      ['bad apiKey', { ...VALID, apiKey: 'x'.repeat(5_000) }, /provider configuration/],
      ['bad personalization', { ...VALID, personalization: 'nope' }, /personalization/],
      ['bad searchApiKey', { ...VALID, searchApiKey: 42 }, /search configuration/],
      ['bad attachments', { ...VALID, attachments: 'nope' }, /attachments/],
      ['bad retrieved', { ...VALID, retrieved: 'nope' }, /retrieved/],
      ['bad researchDepth', { ...VALID, researchDepth: 'turbo' }, /research depth/],
      ['bad clarifications', { ...VALID, clarifications: 'nope' }, /clarifications/],
      [
        'too many clarifications',
        {
          ...VALID,
          clarifications: Array.from({ length: 4 }, () => ({ question: 'q', answer: 'a' })),
        },
        /clarifications/,
      ],
      ['bad video type', { ...VALID, video: { data: 'AAAA', mimeType: 'text/html' } }, /video/],
      ['bad video data', { ...VALID, video: { data: '----', mimeType: 'video/mp4' } }, /video/],
      ['bad image payload', { ...VALID, images: [{ data: 123 }] }, /image payload/],
    ];
    for (const [label, body, pattern] of cases) {
      const { status, json } = await post(baseUrl, '/api/chat', body);
      assert.equal(status, 400, `${label}: expected 400, got ${status}`);
      assert.match(String(json?.error), pattern, `${label}: unexpected error text`);
    }
  });
});

test('POST /api/chat rejects an invalid JSON body with 400', async () => {
  await withServer(async (baseUrl) => {
    const { status, json } = await post(baseUrl, '/api/chat', '{not json');
    assert.equal(status, 400);
    assert.match(String(json?.error), /Invalid JSON/);
  });
});

test('POST /api/chat rejects too many or too-large images with 413', async () => {
  await withServer(async (baseUrl) => {
    // MAX_IMAGES is 4; a 5th must be refused before any upstream call.
    const img = (data: string) => ({ data, mimeType: 'image/png' });
    const { status, json } = await post(baseUrl, '/api/chat', {
      ...VALID,
      images: [1, 2, 3, 4, 5].map((n) => img(`AAAAAAAA${n}`)),
    });
    assert.equal(status, 413);
    assert.match(String(json?.error), /too many or too-large/);
  });
});

test('POST /api/memory/decide validates its input', async () => {
  await withServer(async (baseUrl) => {
    const valid = {
      message: '我住在上海',
      existingMemories: [],
      model: 'test-model',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'k',
    };
    const cases: Array<[string, Record<string, unknown>, RegExp]> = [
      ['no message', { ...valid, message: undefined }, /message must be/],
      ['blank message', { ...valid, message: '   ' }, /message must be/],
      ['message too long', { ...valid, message: 'x'.repeat(2_001) }, /message must be/],
      ['memories not an array', { ...valid, existingMemories: 'nope' }, /existingMemories/],
      [
        'too many memories',
        { ...valid, existingMemories: Array(51).fill('m') },
        /existingMemories/,
      ],
      ['memory too long', { ...valid, existingMemories: ['x'.repeat(501)] }, /existingMemories/],
      ['bad model', { ...valid, model: '' }, /provider configuration/],
      ['bad baseUrl', { ...valid, baseUrl: 'nope' }, /provider configuration/],
    ];
    for (const [label, body, pattern] of cases) {
      const { status, json } = await post(baseUrl, '/api/memory/decide', body);
      assert.equal(status, 400, `${label}: expected 400, got ${status}`);
      assert.match(String(json?.error), pattern, `${label}: unexpected error text`);
    }
  });
});

test('POST /api/memory/decide degrades instead of failing when the model is unreachable', async () => {
  // Hermetic: the route runs the SSRF gate before calling the model, so DNS is
  // injected rather than resolved (the suite must pass offline / in CI).
  outboundTest.setLookup(async () => ['8.8.8.8']);
  try {
    await withServer(async (baseUrl) => {
      const original = globalThis.fetch;
      globalThis.fetch = (async (url: any, init: any) => {
        // Only the PROVIDER call fails; the test's own HTTP calls to the local
        // server must still go through.
        if (String(url).includes('api.example.com')) throw new Error('upstream unreachable');
        return original(url, init);
      }) as typeof fetch;
      try {
        // A baseUrl that passes the SSRF gate so the route reaches the call.
        const { status, json } = await post(baseUrl, '/api/memory/decide', {
          message: '我住在上海',
          existingMemories: [],
          model: 'test-model',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'k',
        });
        assert.equal(status, 200, 'memory is best-effort and must not 5xx');
        assert.equal(json.shouldRemember, false);
        assert.equal(json.degraded, true, 'the caller must be able to tell it degraded');
      } finally {
        globalThis.fetch = original;
      }
    });
  } finally {
    outboundTest.setLookup(null);
  }
});

/**
 * A server mounting only the dsh router, with an optionally faked peer address.
 *
 */
async function withDshRoute<T>(
  remoteIp: string | undefined,
  fn: (baseUrl: string) => Promise<T>
): Promise<T> {
  const app = express();
  app.use(express.json());
  if (remoteIp) {
    app.use((req, _res, next) => {
      Object.defineProperty(req.socket, 'remoteAddress', { value: remoteIp, configurable: true });
      next();
    });
  }
  app.use(dshRouter);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    return await fn(baseUrl);
  } finally {
    const closed = once(server, 'close');
    server.close();
    await closed;
  }
}

/** POST /api/dsh/team with the agent bearer, returning the status and the body. */
async function postTeam(baseUrl: string, body: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${baseUrl}/api/dsh/team`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${getAgentRemoteToken()}`,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}

test('legacy team requests cannot change the native team setting locally or remotely', async () => {
  for (const ip of [undefined, '192.168.1.5']) {
    await withDshRoute(ip, async (baseUrl) => {
      const before = getDshStatus().agentTeamRequested;
      assert.equal((await postTeam(baseUrl, { enabled: !before })).status, 404);
      assert.equal(getDshStatus().agentTeamRequested, before);
    });
  }
});
