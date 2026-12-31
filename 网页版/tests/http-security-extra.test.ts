import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type express from 'express';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';
import { originGuard } from '../src/middleware/http-guards.js';
import { dshRouter } from '../src/routes/dsh.js';
import { dshService } from '../src/services/dsh.js';
import { getAgentRemoteToken } from '../src/utils/agent-auth.js';
import { SyncStore } from '../src/services/sync-store.js';
import { DshService, type SpawnFn } from '../src/services/dsh.js';
import { fetchProviderModels } from '../src/services/provider-models.js';
import { rateLimit } from '../src/utils/rate-limit.js';
import { redactStructured, sanitizeErrorMessage } from '../src/utils/redact.js';
import { _test as outboundTest } from '../src/utils/outbound.js';

interface RunningApp {
  app: express.Express;
  baseUrl: string;
  port: number;
  dir: string;
}

async function withApp<T>(fn: (ctx: RunningApp) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hlabs-httpsec-'));
  const store = new SyncStore(dir);
  const app = createApp({ syncStore: store });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  try {
    return await fn({ app, baseUrl: `http://127.0.0.1:${port}`, port, dir });
  } finally {
    const closed = once(server, 'close');
    server.close();
    await closed;
    await rm(dir, { recursive: true, force: true });
  }
}

interface RawResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** Raw http.request so tests control exact request-target spelling and chunked framing. */
function rawRequest(
  port: number,
  method: string,
  requestPath: string,
  opts: {
    headers?: Record<string, string>;
    body?: string;
    chunks?: string[];
    timeoutMs?: number;
  } = {},
  attempt = 0
): Promise<RawResult> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const failOrRetry = (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      // Server answered 413/404 mid-body and closed the socket while we were
      // still writing: retry to let the already-written response arrive first.
      if (
        (err.code === 'ECONNRESET' ||
          err.code === 'ABORTED' ||
          (err.code === 'EPIPE' && (opts.body?.length ?? 0) > 1_000_000) ||
          (err.code === 'EPIPE' && opts.chunks?.some((chunk) => chunk.length >= 1_000_000)) ||
          /aborted/i.test(err.message)) &&
        attempt < 3
      ) {
        rawRequest(port, method, requestPath, opts, attempt + 1).then(resolve, reject);
        return;
      }
      reject(err);
    };
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: requestPath,
        agent: false,
        headers: opts.headers ?? {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('error', failOrRetry);
        res.on('aborted', () => {
          const err: NodeJS.ErrnoException = new Error('response aborted');
          err.code = 'ABORTED';
          failOrRetry(err);
        });
        res.on('end', () => {
          if (settled) return;
          settled = true;
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', failOrRetry);
    req.setTimeout(opts.timeoutMs ?? 10_000, () => {
      req.destroy(new Error(`request timed out: ${method} ${requestPath}`));
    });
    if (opts.chunks) {
      const writeNext = (index: number) => {
        if (settled) return;
        if (index >= opts.chunks!.length) {
          req.end();
          return;
        }
        req.write(opts.chunks![index], () => writeNext(index + 1));
      };
      writeNext(0);
    } else {
      req.end(opts.body);
    }
  });
}

function extractMountedApiRoutes(app: express.Express): Map<string, string[]> {
  const table = new Map<string, string[]>();
  const rootStack = (app as unknown as { _router: { stack: unknown[] } })._router.stack;
  const addLayer = (raw: unknown) => {
    const layer = raw as { route?: { path: string; methods: Record<string, boolean> } };
    if (!layer.route || typeof layer.route.path !== 'string') return;
    if (!layer.route.path.startsWith('/api')) return;
    const methods = Object.keys(layer.route.methods).map((m) => m.toUpperCase());
    if (methods.includes('GET') && !methods.includes('HEAD')) {
      methods.splice(methods.indexOf('GET') + 1, 0, 'HEAD');
    }
    const merged = new Set([...(table.get(layer.route.path) ?? []), ...methods]);
    table.set(layer.route.path, Array.from(merged));
  };
  for (const raw of rootStack) {
    addLayer(raw);
    const handle = (raw as { handle?: { stack?: unknown[] } }).handle;
    if (Array.isArray(handle?.stack)) {
      for (const sub of handle.stack) addLayer(sub);
    }
  }
  return table;
}

function mockRes(): {
  statusCode: number;
  body: unknown;
  headers: Record<string, string>;
  res: express.Response;
} {
  const state = {
    statusCode: 200,
    body: undefined as unknown,
    headers: {} as Record<string, string>,
    res: undefined as unknown as express.Response,
  };
  state.res = {
    status(code: number) {
      state.statusCode = code;
      return state.res;
    },
    json(payload: unknown) {
      state.body = payload;
      return state.res;
    },
    setHeader(name: string, value: string) {
      state.headers[name.toLowerCase()] = value;
    },
  } as unknown as express.Response;
  return state;
}

test('local API route matching is case-exact after /api: case variants get 404, never execute routes or 405', async () => {
  await withApp(async ({ baseUrl, port }) => {
    const cases: Array<[string, string]> = [
      ['GET', '/api/HEALTH'],
      ['GET', '/api/Health/'],
      ['GET', '/api/CHAT'],
      ['GET', '/api/DSH/status'],
      ['GET', '/api/providers/Model-Meta?id=x'],
      ['GET', '/api/SYNC/changes'],
      ['POST', '/api/Chat'],
      ['POST', '/api/Providers/Test'],
      ['POST', '/api/Providers/Models'],
      ['GET', '/%61pi/health'],
      ['POST', '/api/%63hat'],
      ['POST', '/api/chat/%2e%2e/health'],
      ['POST', '/api//chat'],
      ['POST', '/api/chat//'],
    ];
    for (const [method, requestPath] of cases) {
      const res = await rawRequest(port, method, requestPath, {
        headers: { 'content-type': 'application/json' },
        body: method === 'GET' ? undefined : '{}',
      });
      assert.equal(
        res.status,
        404,
        `${method} ${requestPath} must be 404, got ${res.status}: ${res.body}`
      );
    }
    // Exact lowercase (with or without trailing slash) still reaches the route.
    assert.equal((await fetch(`${baseUrl}/api/health`)).status, 200);
    assert.equal((await fetch(`${baseUrl}/api/health/`)).status, 200);
    const chat = await rawRequest(port, 'POST', '/api/chat', {
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(chat.status, 400, 'exact /api/chat still reaches chat validation');
  });
});

test('originGuard matches the /api segment boundary and still guards exact /api and cross-site reads', async () => {
  await withApp(async ({ port }) => {
    // Lookalike prefix `/apifoo` is not an API route: cross-site Origin does not
    // turn its 404 into a 403, and cross-site Sec-Fetch-Site does not block it.
    const nonApi = await rawRequest(port, 'POST', '/apifoo', {
      headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(nonApi.status, 404);

    const exactRoot = await rawRequest(port, 'POST', '/api', {
      headers: { origin: 'https://evil.example' },
    });
    assert.equal(exactRoot.status, 403);

    const apiSub = await rawRequest(port, 'POST', '/api/providers/test', {
      headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(apiSub.status, 403);

    // No CORS allow headers are ever granted to cross-origin callers — neither
    // on cross-origin GET reads nor on CORS preflight OPTIONS responses.
    const crossGet = await rawRequest(port, 'GET', '/api/health', {
      headers: { origin: 'https://evil.example' },
    });
    assert.equal(crossGet.headers['access-control-allow-origin'], undefined);
    const preflight = await rawRequest(port, 'OPTIONS', '/api/chat', {
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' },
    });
    assert.equal(preflight.headers['access-control-allow-origin'], undefined);
  });

  for (const [path, expectPass, expectStatus] of [
    ['/api', false, 403],
    ['/API/sync/changes', false, 403],
    ['/apifoo', true, 0],
  ] as const) {
    const state = mockRes();
    let passed = false;
    originGuard(
      {
        method: 'GET',
        path,
        headers: { 'sec-fetch-site': 'cross-site', host: '127.0.0.1:3001' },
      } as unknown as express.Request,
      state.res,
      (() => {
        passed = true;
      }) as express.NextFunction
    );
    assert.equal(passed, expectPass, `${path} pass mismatch`);
    if (!expectPass) assert.equal(state.statusCode, expectStatus);
  }
});

test('405 table is derived from the mounted routers: wrong verbs, Allow headers, HEAD and OPTIONS agree', async () => {
  await withApp(async ({ app, port }) => {
    const derived = extractMountedApiRoutes(app);
    const canonical: Array<[string, string[]]> = [
      ['/api/chat', ['POST']],
      ['/api/title', ['POST']],
      ['/api/research/clarify', ['POST']],
      ['/api/research/probe', ['POST']],
      ['/api/memory/decide', ['POST']],
      ['/api/providers/test', ['POST']],
      ['/api/providers/models', ['POST']],
      ['/api/providers/model-meta', ['GET', 'HEAD']],
      ['/api/providers/local', ['GET', 'HEAD']],
      ['/api/embeddings', ['POST']],
      ['/api/kb/directories', ['POST']],
      ['/api/kb/retrieve', ['POST']],
      ['/api/pricing', ['GET', 'HEAD']],
      ['/api/health', ['GET', 'HEAD']],
      ['/api/sync/changes', ['GET', 'HEAD', 'POST']],
      ['/api/sync/device', ['POST']],
      ['/api/dsh/status', ['GET', 'HEAD']],
      ['/api/dsh/usage', ['GET', 'HEAD']],
      ['/api/dsh/start', ['POST']],
      ['/api/dsh/restart', ['POST']],
    ];
    for (const [routePath, allow] of canonical) {
      assert.deepEqual(derived.get(routePath), allow, `derived methods for ${routePath}`);
    }
    assert.equal(derived.size, canonical.length, 'no undocumented local /api routes');

    for (const [routePath, allow] of derived) {
      const suffix = allow.length > 0 ? allow.join(', ') : '';
      for (const wrongPath of [routePath, `${routePath}/`]) {
        const res = await rawRequest(port, 'PUT', wrongPath);
        assert.equal(res.status, 405, `PUT ${wrongPath} -> 405`);
        assert.equal(res.headers.allow, suffix);
        assert.ok(
          !res.body || typeof (JSON.parse(res.body) as { error?: unknown }).error === 'string'
        );
      }
      // Case variants of the path are 404 even with a wrong method (not 405).
      const mixed = routePath.replace('/api/', '/api/' + routePath[5].toUpperCase());
      if (mixed !== routePath) {
        const res = await rawRequest(port, 'PUT', mixed);
        assert.equal(res.status, 404, `PUT ${mixed} -> 404`);
      }
    }

    const optionsChat = await rawRequest(port, 'OPTIONS', '/api/chat');
    assert.equal(optionsChat.status, 200);
    assert.equal(optionsChat.headers.allow, 'POST');

    const optionsHealth = await rawRequest(port, 'OPTIONS', '/api/health');
    assert.equal(optionsHealth.status, 200);
    assert.match(String(optionsHealth.headers.allow), /GET/);
    assert.match(String(optionsHealth.headers.allow), /HEAD/);

    assert.equal((await rawRequest(port, 'OPTIONS', '/api/no-such-route')).status, 404);

    const headPostOnly = await rawRequest(port, 'HEAD', '/api/chat');
    assert.equal(headPostOnly.status, 405);
    assert.equal(headPostOnly.headers.allow, 'POST');
    assert.equal(headPostOnly.body, '');

    const headGet = await rawRequest(port, 'HEAD', '/api/health');
    assert.equal(headGet.status, 200);
    assert.equal(headGet.body, '');
  });
});

test('body-size and content-type guards match exact route identity across chunked, dot-segment and absolute-form paths', async () => {
  await withApp(async ({ port }) => {
    const bigPayload = `{"pad":"${'a'.repeat(1_500_000)}"}`;
    const jsonHeaders = { 'content-type': 'application/json' };

    // Ordinary non-chat API route: 1.5mb chunked body is cut off mid-stream at 413.
    const tooBig = await rawRequest(port, 'POST', '/api/providers/test', {
      headers: { ...jsonHeaders, 'transfer-encoding': 'chunked' },
      chunks: [bigPayload.slice(0, 500_000), bigPayload.slice(500_000)],
    });
    assert.equal(tooBig.status, 413);
    assert.deepEqual(JSON.parse(tooBig.body), { error: 'Request body too large' });

    // Paths that merely start with `/api/chat/` do not inherit the 50mb parser
    // unless Express actually routes them to chat.
    for (const lookalike of [
      '/api/chat/subpath',
      '/api/chat/../providers/test',
      '/api/chat//sub',
    ]) {
      const res = await rawRequest(port, 'POST', lookalike, {
        headers: { ...jsonHeaders, 'transfer-encoding': 'chunked' },
        chunks: [bigPayload],
      });
      assert.equal(res.status, 413, `${lookalike} must not bypass the 1mb parser`);
    }

    // Chat with trailing slash + query still gets the 50mb parser (2mb reaches
    // chat validation and returns 400 for missing messages, never 413).
    for (const chatUrl of ['/api/chat/?foo=1', 'http://127.0.0.1:' + port + '/api/chat']) {
      const body = `{"pad":"${'b'.repeat(2_000_000)}"}`;
      const res = await rawRequest(port, 'POST', chatUrl, { headers: jsonHeaders, body });
      assert.equal(res.status, 400, `${chatUrl} -> ${res.status}: ${res.body.slice(0, 80)}`);
      assert.notEqual(JSON.parse(res.body).error, 'Request body too large');
    }

    // Sync still gets its 25mb parser for its own subtree.
    const syncRes = await rawRequest(port, 'POST', '/api/sync/changes?since=0', {
      headers: { ...jsonHeaders, 'transfer-encoding': 'chunked' },
      chunks: [bigPayload],
    });
    assert.equal(syncRes.status, 200);

    // Non-API POST no longer runs through the 50mb JSON parser at all.
    const nonApi = await rawRequest(port, 'POST', '/not-an-api-endpoint', {
      headers: jsonHeaders,
      body: bigPayload,
    });
    assert.equal(nonApi.status, 404);

    // Content-Type boundary: text/plain body is not JSON-parsed (route sees empty body).
    const textPlain = await rawRequest(port, 'POST', '/api/providers/test', {
      headers: { 'content-type': 'text/plain' },
      body: '{"baseUrl":"https://example.com","apiKey":"k"}',
    });
    assert.equal(textPlain.status, 400);
    assert.equal(JSON.parse(textPlain.body).error, '缺少 Base URL');

    // Malformed JSON is 400; mismatched Content-Encoding is its declared 4xx, not 500.
    const badJson = await rawRequest(port, 'POST', '/api/providers/test', {
      headers: jsonHeaders,
      body: '{"broken',
    });
    assert.equal(badJson.status, 400);
    assert.deepEqual(JSON.parse(badJson.body), { error: 'Invalid JSON body' });

    const badEncoding = await rawRequest(port, 'POST', '/api/providers/test', {
      headers: { ...jsonHeaders, 'content-encoding': 'br' },
      body: 'not-brotli',
    });
    assert.equal(badEncoding.status, 415);
    assert.deepEqual(JSON.parse(badEncoding.body), { error: 'Invalid request body' });
  });
});

interface LimitCall {
  allowed: boolean;
  statusCode: number;
  retryAfter?: string;
}

function runLimiter(
  limiter: ReturnType<typeof rateLimit>,
  req: Record<string, unknown>
): LimitCall {
  const state = mockRes();
  let allowed = false;
  limiter(req as never, state.res, (() => {
    allowed = true;
  }) as express.NextFunction);
  return {
    allowed,
    statusCode: state.statusCode,
    retryAfter: state.headers['retry-after'],
  };
}

test('rate limiter sanitizes bogus window/max options and keeps overflow bounded under rotating keys', () => {
  const remote = (ip: string, extra: Record<string, string> = {}) => ({
    ip,
    socket: { remoteAddress: ip },
    headers: { ...extra },
  });

  // windowMs: 0 falls back to the default window instead of pruning every hit
  // immediately; explicit max: 2 is still enforced on the third call.
  const zeroWindow = rateLimit({ windowMs: 0, max: 2 });
  assert.equal(runLimiter(zeroWindow, remote('203.0.113.11')).allowed, true);
  assert.equal(runLimiter(zeroWindow, remote('203.0.113.11')).allowed, true);
  assert.equal(runLimiter(zeroWindow, remote('203.0.113.11')).statusCode, 429);

  // Negative window and non-finite max fall back to env/default max.
  const prevEnvMax = process.env.RATE_LIMIT_MAX;
  process.env.RATE_LIMIT_MAX = '2';
  try {
    const badOpts = rateLimit({ windowMs: -50, max: Number.NaN });
    assert.equal(runLimiter(badOpts, remote('203.0.113.12')).allowed, true);
    assert.equal(runLimiter(badOpts, remote('203.0.113.12')).allowed, true);
    assert.equal(runLimiter(badOpts, remote('203.0.113.12')).statusCode, 429);
  } finally {
    if (prevEnvMax === undefined) delete process.env.RATE_LIMIT_MAX;
    else process.env.RATE_LIMIT_MAX = prevEnvMax;
  }

  // max: 0 falls back to env max; fractional max is floored; huge windowMs
  // (> 2^31-1, which overflows setInterval to 1ms) is clamped safely.
  const fractionalMax = rateLimit({ windowMs: 3_000_000_000, max: 2.7 });
  assert.equal(runLimiter(fractionalMax, remote('203.0.113.13')).allowed, true);
  assert.equal(runLimiter(fractionalMax, remote('203.0.113.13')).allowed, true);
  assert.equal(runLimiter(fractionalMax, remote('203.0.113.13')).statusCode, 429);

  process.env.RATE_LIMIT_MAX = '2';
  try {
    const zeroMax = rateLimit({ windowMs: Number.POSITIVE_INFINITY, max: 0 });
    assert.equal(runLimiter(zeroMax, remote('203.0.113.14')).allowed, true);
    assert.equal(runLimiter(zeroMax, remote('203.0.113.14')).allowed, true);
    assert.equal(runLimiter(zeroMax, remote('203.0.113.14')).statusCode, 429);
  } finally {
    if (prevEnvMax === undefined) delete process.env.RATE_LIMIT_MAX;
    else process.env.RATE_LIMIT_MAX = prevEnvMax;
  }

  // Rotating rightmost XFF hops (peer is loopback proxy) mint at most MAX_BUCKETS
  // (10,000) distinct map entries; keys beyond that share one overflow bucket.
  const bounded = rateLimit({ windowMs: 60_000, max: 1 });
  for (let i = 0; i < 10_000; i++) {
    const ip = `10.${(i >> 16) & 0xff}.${(i >> 8) & 0xff}.${i & 0xff}`;
    const res = runLimiter(bounded, remote('127.0.0.1', { 'x-forwarded-for': ip }));
    assert.equal(res.allowed, true, `distinct bucket ${i} should have its own allowance`);
  }
  const overflowFirst = runLimiter(
    bounded,
    remote('127.0.0.1', { 'x-forwarded-for': '10.200.1.1' })
  );
  assert.equal(overflowFirst.allowed, true, 'first overflow-bucket request is admitted');
  const overflowSecond = runLimiter(
    bounded,
    remote('127.0.0.1', { 'x-forwarded-for': '10.200.1.2' })
  );
  assert.equal(
    overflowSecond.statusCode,
    429,
    'second new key shares overflow bucket and is limited'
  );
  assert.equal(typeof overflowSecond.retryAfter, 'string');
});

test('redaction masks before slicing and masks caller-supplied secret values verbatim', () => {
  // `sk-` begins at offset 494: a naive slice(0, 500) leaves only 5 chars of key
  // body (`sk-abcde`), below the 8-char pattern minimum, leaking the key prefix.
  const atBoundary = `${'x'.repeat(494)}sk-abcdef1234567890 suffix`;
  const maskedBoundary = sanitizeErrorMessage(atBoundary, 500);
  assert.ok(
    !maskedBoundary.includes('sk-'),
    `partial key leaked at slice boundary: ${maskedBoundary.slice(-40)}`
  );
  assert.ok(maskedBoundary.includes('***'));

  assert.equal(
    sanitizeErrorMessage(
      'gateway echoed customBareKey987654321 in body',
      500,
      'customBareKey987654321'
    ),
    'gateway echoed *** in body'
  );
  // Array form exercises empty, too-short, absent and present entries together.
  const mixed = sanitizeErrorMessage('value inside: short-value-xyz end', 500, [
    '',
    'abc',
    'absent-value-999',
    'short-value-xyz',
  ]);
  assert.equal(mixed, 'value inside: *** end');
  // Secrets shorter than 4 chars are only replaced as whole tokens: an echoed
  // short key is still masked, while the same letters inside a longer word are
  // left alone.
  assert.equal(sanitizeErrorMessage('abc value', 500, 'abc'), '*** value');
  assert.equal(sanitizeErrorMessage('abcabc value', 500, 'abc'), 'abcabc value');
  // Default max caps at 500 AFTER masking.
  assert.equal(sanitizeErrorMessage('a'.repeat(600)).length, 500);
});

test('redactStructured handles primitives, Errors, cycles, shared refs, prototypes, depth and field names', () => {
  assert.equal(redactStructured(null), null);
  assert.equal(redactStructured(42), 42);
  assert.equal(redactStructured(false), false);
  assert.equal(redactStructured(undefined), undefined);
  assert.equal(redactStructured('prefix sk-abcdef1234567890'), 'prefix ***');

  const e1 = new Error('token=supersecrettoken1');
  const e2 = new Error('password=abcxyz123');
  Object.defineProperty(e2, 'stack', { value: undefined });
  const structuredErrors = redactStructured([e1, e2]) as Array<{ message: string; stack: string }>;
  assert.ok(!structuredErrors[0].message.includes('supersecrettoken1'));
  assert.ok(structuredErrors[0].message.includes('***'));
  assert.ok(!structuredErrors[0].stack.includes('supersecrettoken1'));
  assert.ok(structuredErrors[1].message.includes('***'));

  const cyclicArray: unknown[] = ['keep'];
  cyclicArray.push(cyclicArray);
  const redactedArray = redactStructured(cyclicArray) as unknown[];
  assert.equal(redactedArray[1], '[circular]');

  // A shared (non-circular) reference is NOT a cycle — both places survive.
  const shared = { v: 1, apiKey: 'abc12345' };
  const dag = redactStructured({ a: shared, b: shared }) as Record<string, unknown>;
  assert.deepEqual(dag.a, { v: 1, apiKey: '***' });
  assert.deepEqual(dag.b, { v: 1, apiKey: '***' });

  const plainCycle: Record<string, unknown> = { name: 'ok' };
  plainCycle.self = plainCycle;
  assert.equal((redactStructured(plainCycle) as Record<string, unknown>).self, '[circular]');

  const nullProto = Object.create(null) as Record<string, unknown>;
  nullProto.password = 'tiny';
  assert.deepEqual(redactStructured(nullProto), { password: '***' });

  assert.equal(
    redactStructured(new Date('2020-01-02T03:04:05.000Z')),
    String(new Date('2020-01-02T03:04:05.000Z'))
  );

  let deep: Record<string, unknown> = { secret: 'leafsecret' };
  for (let i = 0; i < 12; i++) deep = { child: deep };
  const redactedDeep = JSON.stringify(redactStructured(deep));
  assert.ok(redactedDeep.includes('[deep]'));
  assert.ok(!redactedDeep.includes('leafsecret'));

  const fieldNames = [
    'apiKey',
    'api_key',
    'x-api-key',
    'apiKey2',
    'token',
    'accessToken',
    'access_token',
    'refreshToken',
    'auth_token',
    'sessionToken',
    'idToken',
    'csrf_token',
    'secret',
    'clientSecret',
    'client_secret',
    'password',
    'passwd',
    'passphrase',
    'privateKey',
    'private_key',
    'authorization',
    'proxy-authorization',
    'cookie',
    'set-cookie',
  ];
  const obj: Record<string, unknown> = { safeMetric: 12 };
  for (const name of fieldNames) obj[name] = 'v';
  const maskedFields = redactStructured(obj) as Record<string, unknown>;
  for (const name of fieldNames) {
    assert.equal(maskedFields[name], '***', `field ${name} should be masked`);
  }
  assert.equal(maskedFields.safeMetric, 12);
});

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const port = (probe.address() as AddressInfo).port;
      probe.close(() => resolve(port));
    });
  });
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5_000,
  label = 'condition'
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function listenHttp(server: http.Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

async function closeHttp(server: http.Server): Promise<void> {
  const closed = once(server, 'close');
  server.close();
  await closed;
}

test('provider test & models routes vet DNS (SSRF), never follow redirects with keys, and mask the API key in errors', async (t) => {
  const key = 'customBareKey987654321';
  let hits = 0;
  const stealServer = http.createServer((_req, res) => {
    hits += 1000;
    res.statusCode = 200;
    res.end('{"data":[]}');
  });
  const stealPort = await listenHttp(stealServer);

  const upstream = http.createServer((req, res) => {
    hits += 1;
    if (req.url?.startsWith('/redirect')) {
      res.writeHead(307, { Location: `http://127.0.0.1:${stealPort}/collect` });
      res.end();
      return;
    }
    const rawAuth = String(req.headers.authorization || req.headers['x-api-key'] || '');
    const echoed = rawAuth.replace(/^Bearer\s+/i, '');
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `gateway rejected key ${echoed}` } }));
  });
  const upstreamPort = await listenHttp(upstream);
  t.after(async () => {
    await Promise.allSettled([closeHttp(upstream), closeHttp(stealServer)]);
  });

  await withApp(async ({ baseUrl }) => {
    // 1) Upstream 401 echoes the exact bare key unlabeled — literal masking removes it.
    const tested = await fetch(`${baseUrl}/api/providers/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
        apiKey: key,
        model: 'test-model',
      }),
    });
    assert.equal(tested.status, 200);
    const testBody = (await tested.json()) as { success: boolean; error: string };
    assert.equal(testBody.success, false);
    assert.match(testBody.error, /HTTP 401/);
    assert.ok(
      !testBody.error.includes(key),
      `API key leaked in /providers/test error: ${testBody.error}`
    );

    // 2) Redirects are refused and the key is never replayed to the redirect target.
    const beforeSteal = hits;
    const redirected = await fetch(`${baseUrl}/api/providers/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        baseUrl: `http://127.0.0.1:${upstreamPort}/redirect/v1`,
        apiKey: key,
        model: 'test-model',
      }),
    });
    assert.equal(redirected.status, 200);
    const redirectBody = (await redirected.json()) as { success: boolean; error: string };
    assert.equal(redirectBody.success, false);
    assert.match(redirectBody.error, /重定向不被允许/);
    assert.equal(
      hits - beforeSteal,
      1,
      'only the original upstream saw the request (no redirect hop)'
    );

    const modelsRedirect = await fetch(`${baseUrl}/api/providers/models`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        baseUrl: `http://127.0.0.1:${upstreamPort}/redirect/v1`,
        apiKey: key,
      }),
    });
    assert.equal(modelsRedirect.status, 200);
    const modelsRedirectBody = (await modelsRedirect.json()) as { success: boolean; error: string };
    assert.equal(modelsRedirectBody.success, false);
    assert.match(modelsRedirectBody.error, /重定向不被允许/);

    // 3) SSRF DNS checks: names resolving to metadata/private or loopback IPs are refused before dialing.
    outboundTest.setLookup(async (hostname) => {
      if (hostname === 'rebind-metadata.example') return ['169.254.169.254'];
      if (hostname === 'rebind-loopback.example') return ['127.0.0.1'];
      return ['93.184.216.34'];
    });
    try {
      for (const endpoint of ['/api/providers/test', '/api/providers/models']) {
        for (const host of ['rebind-metadata.example', 'rebind-loopback.example']) {
          const before = hits;
          const res = await fetch(`${baseUrl}${endpoint}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              baseUrl: `http://${host}:${upstreamPort}/v1`,
              apiKey: key,
              model: 'm',
            }),
          });
          assert.equal(res.status, 400, `${endpoint} ${host} should be 400`);
          const body = (await res.json()) as { success: boolean; error: string };
          assert.equal(body.success, false);
          assert.match(body.error, /不允许/);
          assert.equal(hits, before, 'no outbound connection made to a blocked DNS answer');
        }
      }
    } finally {
      outboundTest.setLookup(null);
    }
  });
  assert.equal(hits >= 1 && hits < 1000, true, `redirect target must never be hit (hits=${hits})`);
});

test('fetchProviderModels masks the configured API key in transport error strings', async () => {
  const key = 'bareModelListKey11223344';
  const boomFetch = (async () => {
    throw new Error(`network dial failed while using ${key}`);
  }) as unknown as typeof fetch;

  const keyed = await fetchProviderModels(
    { baseUrl: 'http://127.0.0.1:1/v1', apiKey: key },
    { fetchImpl: boomFetch, enrich: false }
  );
  assert.equal(keyed.ok, false);
  if (!keyed.ok) {
    assert.equal(keyed.kind, 'network');
    assert.ok(
      !keyed.error.includes(key),
      `key leaked in fetchProviderModels error: ${keyed.error}`
    );
  }

  const keyless = await fetchProviderModels(
    { baseUrl: 'http://127.0.0.1:1/v1' },
    { fetchImpl: boomFetch, enrich: false }
  );
  assert.equal(keyless.ok, false);
  if (!keyless.ok) assert.ok(keyless.error.includes('network dial failed'));
});

const ORIGINAL_ENV = {
  dshBin: process.env.HLABS_DSH_BIN,
  llmBase: process.env.HLABS_DSH_LLM_BASE_URL,
  llmKey: process.env.HLABS_DSH_LLM_API_KEY,
  llmId: process.env.HLABS_DSH_LLM_ID,
};

function restoreDshEnv(): void {
  const setOrDelete = (key: string, value: string | undefined) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  setOrDelete('HLABS_DSH_BIN', ORIGINAL_ENV.dshBin);
  setOrDelete('HLABS_DSH_LLM_BASE_URL', ORIGINAL_ENV.llmBase);
  setOrDelete('HLABS_DSH_LLM_API_KEY', ORIGINAL_ENV.llmKey);
  setOrDelete('HLABS_DSH_LLM_ID', ORIGINAL_ENV.llmId);
}

interface DshFixture {
  dir: string;
  home: string;
  ambientHome: string;
  bin: string;
  children: ChildProcess[];
  spawn: SpawnFn;
  cleanup: () => Promise<void>;
}

async function makeDshFixture(script: string): Promise<DshFixture> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hlabs-dsh-sec-'));
  const bin = path.join(dir, 'bin.js');
  await writeFile(bin, script, 'utf-8');
  const home = path.join(dir, 'home');
  const ambientHome = path.join(dir, 'ambient-absent');
  process.env.HLABS_DSH_BIN = bin;
  const llmKeys = ['HLABS_DSH_LLM_BASE_URL', 'HLABS_DSH_LLM_API_KEY', 'HLABS_DSH_LLM_ID'];
  for (const k of llmKeys) delete process.env[k];

  const children: ChildProcess[] = [];
  const spawnFn: SpawnFn = (_command, args, options) => {
    const child = spawn(process.execPath, args, options);
    children.push(child);
    return child;
  };

  return {
    dir,
    home,
    ambientHome,
    bin,
    children,
    spawn: spawnFn,
    cleanup: async () => {
      for (const child of children) {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
            // already gone
          }
        }
      }
      restoreDshEnv();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

function serviceFor(
  fixture: DshFixture,
  options: Partial<ConstructorParameters<typeof DshService>[0]> = {}
): DshService {
  return new DshService({
    spawn: fixture.spawn,
    home: fixture.home,
    ambientHome: fixture.ambientHome,
    inheritFromAmbient: false,
    agentTeamWrites: false,
    ...options,
  });
}

test('missing dsh bin.js settles into error once with no spawn, no restart spam and redacted error text', async (t) => {
  const fixture = await makeDshFixture('console.log("never run");\n');
  t.after(fixture.cleanup);
  process.env.HLABS_DSH_BIN = path.join(fixture.dir, 'sk-abcdef1234567890-missing-bin.js');

  let spawnCalls = 0;
  const countingSpawn: SpawnFn = (c, a, o) => {
    spawnCalls += 1;
    return fixture.spawn(c, a, o);
  };
  const service = new DshService({
    spawn: countingSpawn,
    home: fixture.home,
    ambientHome: fixture.ambientHome,
    inheritFromAmbient: false,
    agentTeamWrites: false,
    restartDelayMs: 10,
  });
  t.after(() => service.stop());

  service.start();
  await waitFor(() => service.status().state === 'error', 5_000, 'error state');
  const status = service.status();
  assert.equal(spawnCalls, 0, 'child is never spawned when bin.js is missing');
  assert.equal(status.ok, false);
  assert.ok(status.error, 'diagnostic error message present');
  assert.ok(
    !status.error!.includes('abcdef1234567890'),
    `secret in error text leaked: ${status.error}`
  );
  assert.equal(service.internalUrl(), undefined);
  assert.equal(service.launchToken(), undefined);
  assert.equal(status.url, undefined);

  // Terminal: no timer or background loop spawns replacements on its own.
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(service.status().state, 'error');
  assert.equal(spawnCalls, 0);
});

test('stop and child crash clear stale public URL, internal URL and launch token', async (t) => {
  const script =
    `console.log('dsh web: http://127.0.0.1:46191/?token=tok_launch_abc-123');\n` +
    `setInterval(() => {}, 1000);\n`;

  // 1) stop() clears every handle even though the child had been ready.
  const f1 = await makeDshFixture(script);
  t.after(f1.cleanup);
  const s1 = serviceFor(f1, { restartDelayMs: 200 });
  s1.start();
  await waitFor(() => s1.status().state === 'ready', 5_000, 'first ready');
  assert.equal(s1.launchToken(), 'tok_launch_abc-123');
  assert.ok(s1.internalUrl()?.includes('46191'));
  s1.stop();
  assert.equal(s1.status().state, 'disabled');
  assert.equal(s1.status().url, undefined);
  assert.equal(s1.internalUrl(), undefined);
  assert.equal(s1.launchToken(), undefined);
  await waitFor(() => f1.children[0]?.exitCode !== null || f1.children[0]?.signalCode !== null);

  // 2) crash (onExit without signalChild detach) also clears internal handles
  // immediately, while automatic recovery is still in its backoff window.
  const f2 = await makeDshFixture(script);
  t.after(f2.cleanup);
  const s2 = serviceFor(f2, { restartDelayMs: 300 });
  t.after(() => s2.stop());
  s2.start();
  await waitFor(() => s2.status().state === 'ready', 5_000, 'second ready');
  assert.ok(s2.internalUrl());
  f2.children[0].kill('SIGKILL');
  await waitFor(
    () => s2.status().state === 'starting' && (s2 as unknown as { child: unknown }).child === null,
    5_000,
    'crash backoff state'
  );
  assert.equal(s2.internalUrl(), undefined);
  assert.equal(s2.launchToken(), undefined);
  assert.equal(s2.status().url, undefined);
  s2.stop();
});

test('ready() rejects unusable readiness URLs and error status/logTail mask child secrets and cap line length', async (t) => {
  const fixture = await makeDshFixture('setInterval(() => {}, 1000);\n');
  t.after(fixture.cleanup);
  const quiet = serviceFor(fixture, { restartDelayMs: 50 });
  t.after(() => quiet.stop());

  const priv = quiet as unknown as { ready: (url: string) => void };
  priv.ready('http://127.0.0.1:99999/'); // malformed port -> new URL throws
  priv.ready('http://127.0.0.1:80/'); // default http port elided -> empty port string
  priv.ready('http://127.0.0.1:0/'); // port zero is not a dialable harness port
  assert.equal(quiet.status().state, 'disabled');
  assert.equal(quiet.internalUrl(), undefined);

  priv.ready('http://127.0.0.1:46192/?token=tok-valid_9');
  assert.equal(quiet.status().state, 'ready');
  assert.equal(quiet.launchToken(), 'tok-valid_9');
  quiet.stop();

  // Crashing child stderr carrying secrets + a 5000-char single line: bounded
  // crash budget lands in 'error', and logTail + llm/agent-team fields are masked.
  const crashFixture = await makeDshFixture(
    `process.stderr.write('gateway rejected api_key=stderrsecret123456 here\\n');\n` +
      `process.stderr.write('x'.repeat(5000) + 'LINE_END\\n');\n` +
      `process.exit(1);\n`
  );
  t.after(crashFixture.cleanup);
  const crashing = serviceFor(crashFixture, { restartDelayMs: 10, startTimeoutMs: 3_000 });
  t.after(() => crashing.stop());
  crashing.start();
  await waitFor(() => crashing.status().state === 'error', 8_000, 'exhausted crash budget');

  const inner = crashing as unknown as {
    llmSync: { ok: boolean; error: string };
    agentTeamState: { overlay: boolean; error: string };
  };
  inner.llmSync = { ok: false, error: '模型源错误 api_key=llmsecret987654321' };
  inner.agentTeamState = { overlay: false, error: 'patch failed token=teamsecret11223344' };

  const status = crashing.status();
  assert.ok(status.logTail && !status.logTail.includes('stderrsecret123456'));
  assert.ok(status.logTail?.includes('***'));
  assert.ok(
    !status.logTail?.includes('x'.repeat(2_500)),
    'single stderr line was not length-capped'
  );
  assert.ok(status.logTail?.includes('LINE_END'));
  assert.ok(status.llmError && !status.llmError.includes('llmsecret987654321'));
  assert.ok(status.agentTeamError && !status.agentTeamError.includes('teamsecret11223344'));
  assert.ok(status.logTail?.includes('***'));
});

test('fail() cancels a pending restart timer and start() from error re-runs once without looping', async (t) => {
  const fixture = await makeDshFixture('console.log("unused");\n');
  t.after(fixture.cleanup);
  process.env.HLABS_DSH_BIN = path.join(fixture.dir, 'absent-bin.js');

  const service = serviceFor(fixture, { restartDelayMs: 5 });
  t.after(() => service.stop());
  service.start();

  let staleTimerFired = false;
  (service as unknown as { restartTimer: NodeJS.Timeout | null }).restartTimer = setTimeout(() => {
    staleTimerFired = true;
  }, 60);

  await waitFor(() => service.status().state === 'error', 5_000, 'missing-bin error');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(staleTimerFired, false, 'fail() left a pending restartTimer running');

  // Overlay retry path: start() on an errored service restarts once and settles back.
  service.start();
  await waitFor(() => service.status().state === 'starting', 2_000, 'manual retry starting');
  await waitFor(() => service.status().state === 'error', 5_000, 'manual retry error again');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(service.status().state, 'error', 'retry settles into error rather than looping');
  assert.equal(fixture.children.length, 0, 'still never spawned without bin.js');
});

test('real server boot without dsh bin.js stays alive with dsh="error" and does not restart-spam logs', async (t) => {
  const port = await freePort();
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hlabs-server-dsh-err-'));
  const dshHome = path.join(dir, 'dsh-home');
  const serverFile = fileURLToPath(new URL('../src/server.ts', import.meta.url));
  const tsxBin = fileURLToPath(new URL('../node_modules/.bin/tsx', import.meta.url));

  const child = spawn(tsxBin, [serverFile], {
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(port),
      HOST: '127.0.0.1',
      HLABS_DSH_DISABLED: '0',
      HLABS_DSH_HOME: dshHome,
      HLABS_DSH_EAGER: '1',
      HLABS_DSH_BIN: path.join(dir, 'definitely-missing', 'bin.js'),
      HLABS_DATA_HOME: path.join(dir, 'data'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await once(child, 'exit').catch(() => undefined);
    }
    await rm(dir, { recursive: true, force: true });
  });

  let output = '';
  child.stdout?.on('data', (c) => (output += String(c)));
  child.stderr?.on('data', (c) => (output += String(c)));

  const healthUrl = `http://127.0.0.1:${port}/api/health`;
  let dshState = '';
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    assert.equal(child.exitCode, null, `server exited early: ${output}`);
    try {
      const res = await fetch(healthUrl, { signal: AbortSignal.timeout(1_000) });
      if (res.ok) {
        const body = (await res.json()) as { dsh?: string; status?: string };
        dshState = body.dsh || '';
        if (dshState === 'error') {
          assert.equal(body.status, 'ok', 'HTTP server itself stays healthy');
          break;
        }
      }
    } catch {
      // server socket not listening yet
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(
    dshState,
    'error',
    `expected dsh='error' from missing bin.js (logs: ${output.slice(-500)})`
  );

  // Repeated health polls confirm the server neither crashes nor keeps relaunching.
  await new Promise((r) => setTimeout(r, 250));
  const again = await fetch(healthUrl, { signal: AbortSignal.timeout(2_000) });
  assert.equal(again.status, 200);
  assert.equal(((await again.json()) as { dsh?: string }).dsh, 'error');
  assert.equal(child.exitCode, null, 'server process did not crash on missing dsh bin');

  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  const [code] = (await exited) as [number | null];
  assert.equal(code, 0, `graceful shutdown expected (logs: ${output.slice(-400)})`);
});

/** Invoke dshRouter directly with a chosen peer IP (to reach non-loopback refusals). */
function callDshRoute(opts: {
  method: string;
  url: string;
  body?: unknown;
  ip?: string;
}): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const ip = opts.ip ?? '127.0.0.1';
    let statusCode = 200;
    const req = {
      method: opts.method,
      url: opts.url,
      originalUrl: opts.url,
      body: opts.body,
      ip,
      socket: { remoteAddress: ip },
      headers: {
        authorization: `Bearer ${getAgentRemoteToken()}`,
        host: '127.0.0.1:3001',
      },
    } as unknown as express.Request;
    const res = {
      status(code: number) {
        statusCode = code;
        return res;
      },
      setHeader() {
        return res;
      },
      json(payload: unknown) {
        resolve({ status: statusCode, body: payload });
        return res;
      },
    };
    const timer = setTimeout(() => reject(new Error(`router did not answer: ${opts.url}`)), 2_000);
    (
      dshRouter as unknown as { handle: (req: unknown, res: unknown, next: unknown) => void }
    ).handle(req, res, ((err?: unknown) => {
      clearTimeout(timer);
      if (err) reject(err);
      else resolve({ status: statusCode, body: undefined });
    }) as express.NextFunction);
  });
}

test('dsh control routes enforce loopback, confirm, enabled and starting-state checks without spawning', async (t) => {
  const mutableConfig = config.agent as unknown as {
    dsh: { disabled: boolean };
    codeModeEnabled: boolean;
  };
  const prevDisabled = mutableConfig.dsh.disabled;
  const prevCodeMode = mutableConfig.codeModeEnabled;
  const globalState = dshService as unknown as { state: string };
  const prevState = globalState.state;
  t.after(() => {
    mutableConfig.dsh.disabled = prevDisabled;
    mutableConfig.codeModeEnabled = prevCodeMode;
    globalState.state = prevState;
  });
  t.after(() => dshService.stop());

  // Non-loopback peers are refused 403 on every mutating control route, even with a bearer.
  for (const [method, url, body] of [
    ['POST', '/api/dsh/start', { confirm: true }],
    ['POST', '/api/dsh/restart', { confirm: true }],
  ] as const) {
    const res = await callDshRoute({ method, url, body, ip: '203.0.113.44' });
    assert.equal(res.status, 403, `${url} non-loopback`);
    assert.equal((res.body as { ok: boolean }).ok, false);
  }

  // Missing confirm on start/restart is 400.
  assert.equal(
    (await callDshRoute({ method: 'POST', url: '/api/dsh/start', body: {} })).status,
    400
  );
  assert.equal(
    (await callDshRoute({ method: 'POST', url: '/api/dsh/restart', body: { confirm: 'yes' } }))
      .status,
    400
  );

  // Disabled Code mode: start refuses 403.
  mutableConfig.dsh.disabled = true;
  mutableConfig.codeModeEnabled = true;
  const disabledStart = await callDshRoute({
    method: 'POST',
    url: '/api/dsh/start',
    body: { confirm: true },
  });
  assert.equal(disabledStart.status, 403);
  assert.equal(
    disabledStart.body && (disabledStart.body as { error: string }).error,
    'Code 模式已禁用'
  );

  mutableConfig.dsh.disabled = false;

  // Starting state: start and restart return 409 with current status.
  globalState.state = 'starting';
  const startingStart = await callDshRoute({
    method: 'POST',
    url: '/api/dsh/start',
    body: { confirm: true },
  });
  assert.equal(startingStart.status, 409);
  const startingRestart = await callDshRoute({
    method: 'POST',
    url: '/api/dsh/restart',
    body: { confirm: true },
  });
  assert.equal(startingRestart.status, 409);
  assert.ok((startingRestart.body as { status?: unknown }).status);

  // Disabled/never-started service restart resolves cleanly without launching anything.
  globalState.state = 'disabled';
  const idleRestart = await callDshRoute({
    method: 'POST',
    url: '/api/dsh/restart',
    body: { confirm: true },
  });
  assert.equal(idleRestart.status, 200);
  assert.equal((idleRestart.body as { ok: boolean }).ok, true);
});

test('chat SSE error masks a bare custom API key echoed by the upstream', async (t) => {
  const key = 'bareChatGatewayKey987654321';
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `gateway rejected key ${key}` } }));
    });
  });
  const upstreamPort = await listenHttp(upstream);
  t.after(() => closeHttp(upstream));

  await withApp(async ({ port }) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages: [{ role: 'user', content: 'hi' }],
        model: 'test-model',
        baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
        apiKey: key,
      }),
    });
    assert.equal(response.status, 200);
    const sse = await response.text();
    assert.match(sse, /Chat API error \(401\)/);
    assert.equal(sse.includes(key), false, `apiKey leaked through the chat SSE error: ${sse}`);
    assert.match(sse, /\*\*\*/, 'the key should be replaced by the redaction marker');
  });
});

test('redactStructured handles very deep arrays without a RangeError', () => {
  let nested: unknown = 'leaf';
  for (let i = 0; i < 2_000; i += 1) nested = [nested];
  const result = redactStructured(nested) as unknown[];
  // Walk down to the depth marker; it must exist before the stack does.
  let node: unknown = result;
  let depth = 0;
  while (Array.isArray(node)) {
    depth += 1;
    node = node[0];
  }
  assert.equal(node, '[deep]');
  assert.ok(depth <= 9, `expected the depth cap, walked ${depth} levels`);
});

test('redactStructured masks camelCase-prefixed credential fields', () => {
  const out = redactStructured({
    providerApiKey: 'short',
    upstreamToken: 'abc',
    tokenCount: 1234,
    maxTokens: 8192,
  }) as Record<string, unknown>;
  assert.equal(out.providerApiKey, '***');
  assert.equal(out.upstreamToken, '***');
  assert.equal(out.tokenCount, 1234);
  assert.equal(out.maxTokens, 8192);
});
