#!/usr/bin/env node
/**
 * Runtime acceptance: drives the staged (or packaged) HLabs server through its
 * real HTTP surface with a mock OpenAI-compatible provider — no browser needed.
 *
 *   node scripts/acceptance-runtime.mjs [--runtime=<path>]
 *
 * Covers: Chat + SSE streaming, Vision pre-description, Memory decision,
 * Embeddings proxy, DeepSeek Harness readiness, /harness proxy and CSP, plus
 * process cleanup after SIGTERM.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(HERE, '..');
const runtimeArg = process.argv.find((arg) => arg.startsWith('--runtime='))?.split('=')[1];
const RUNTIME = runtimeArg ? path.resolve(runtimeArg) : path.join(DESKTOP_ROOT, '.runtime');
const NODE_BIN = path.join(RUNTIME, 'node', 'bin', 'node');
const SERVER_ENTRY = path.join(RUNTIME, 'server', 'dist', 'server.js');
const DSH_BIN = path.join(RUNTIME, 'dsh', 'apps', 'cli', 'lib', 'bin.js');

const ONE_PIXEL_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

let failures = 0;
function check(label, condition, detail = '') {
  if (condition) {
    console.log(`[accept] PASS ${label}`);
  } else {
    failures++;
    console.error(`[accept] FAIL ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function findFreePort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.once('error', reject);
    probe.listen({ port: 0, host }, () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// The web app writes the dsh pidfile as a JSON record ({pid, owner, ...});
// older builds wrote a bare pid. parseInt on the JSON form yields NaN, which
// silently disabled this script's "harness must be gone" assertion.
async function readDshPid(file) {
  try {
    const text = (await readFile(file, 'utf-8')).trim();
    if (/^\d+$/.test(text)) return Number.parseInt(text, 10);
    const rec = JSON.parse(text);
    return typeof rec?.pid === 'number' && Number.isInteger(rec.pid) && rec.pid > 0 ? rec.pid : 0;
  } catch {
    return 0;
  }
}

async function waitFor(label, fn, timeoutMs, intervalMs = 300) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline)
      throw new Error(`${label} 在 ${Math.round(timeoutMs / 1000)}s 内未就绪`);
    await sleep(intervalMs);
  }
}

function startMockProvider(port) {
  const stats = { chatStreams: 0, visionCalls: 0, memoryCalls: 0, embeddingCalls: 0 };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString('utf-8');
    });
    req.on('end', () => {
      let payload = {};
      try {
        payload = body ? JSON.parse(body) : {};
      } catch {
        payload = {};
      }
      if (req.url?.endsWith('/chat/completions')) {
        const hasImage = JSON.stringify(payload.messages ?? []).includes('image_url');
        if (payload.stream === true) {
          stats.chatStreams++;
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          for (const part of ['你好，', '这是', '流式回复。']) {
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: part } }] })}\n\n`);
          }
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        if (hasImage) {
          stats.visionCalls++;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              model: payload.model ?? 'mock',
              choices: [{ message: { role: 'assistant', content: '一张用于验收的测试图片' } }],
            })
          );
          return;
        }
        stats.memoryCalls++;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            model: payload.model ?? 'mock',
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: JSON.stringify({ shouldRemember: false, memory: '' }),
                },
              },
            ],
          })
        );
        return;
      }
      if (req.url?.endsWith('/embeddings')) {
        stats.embeddingCalls++;
        const inputs = Array.isArray(payload.input) ? payload.input : [];
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            model: payload.model ?? 'mock-embed',
            data: inputs.map((_, index) => ({ index, embedding: [0.1, 0.2, 0.3, 0.4] })),
          })
        );
        return;
      }
      res.statusCode = 404;
      res.end('not found');
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve({ server, stats }));
  });
}

async function readSse(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  return text;
}

async function main() {
  if (!existsSync(NODE_BIN) || !existsSync(SERVER_ENTRY) || !existsSync(DSH_BIN)) {
    throw new Error(`运行时未就绪：${RUNTIME}；请先运行 npm run stage`);
  }
  console.log(`[accept] runtime=${RUNTIME}`);

  const temp = await mkdtemp(path.join(tmpdir(), 'hlabs-accept-'));
  const dshHome = path.join(temp, 'dsh-home');
  const workspace = path.join(temp, 'workspace');
  const dataHome = path.join(temp, 'data');
  await mkdir(dshHome, { recursive: true });
  await mkdir(workspace, { recursive: true });
  await mkdir(dataHome, { recursive: true });

  const mockPort = await findFreePort();
  const serverPort = await findFreePort();
  const { server: mockServer, stats } = await startMockProvider(mockPort);
  const logTail = [];
  const child = spawn(NODE_BIN, [SERVER_ENTRY], {
    cwd: path.join(RUNTIME, 'server'),
    env: {
      ...process.env,
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      PORT: String(serverPort),
      LOG_LEVEL: 'info',
      HLABS_DSH_HOME: dshHome,
      HLABS_DSH_BIN: DSH_BIN,
      HLABS_NODE_BIN: NODE_BIN,
      HLABS_DEFAULT_WORKSPACE: workspace,
      // Without this the server defaults to `<server dir>/.hlabs-data`
      // (网页版/src/config.ts), i.e. the acceptance run writes a real sync store
      // INSIDE the staged runtime that `extraResources` packages into the app.
      HLABS_DATA_HOME: dataHome,
      PATH: `${path.dirname(NODE_BIN)}${path.delimiter}${process.env.PATH ?? ''}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  const capture = (chunk) => {
    for (const line of chunk.toString('utf-8').split('\n')) {
      if (!line.trim()) continue;
      logTail.push(line);
      if (logTail.length > 200) logTail.shift();
    }
  };
  child.stdout?.on('data', capture);
  child.stderr?.on('data', capture);
  let exitReason = null;
  child.on('exit', (code, signal) => {
    exitReason = signal ? `signal ${signal}` : `exit code ${code}`;
  });

  const base = `http://127.0.0.1:${serverPort}`;
  const provider = {
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    apiKey: 'sk-mock-1234567890',
    model: 'mock-chat',
  };
  const dshPidFile = path.join(dshHome, 'hlabs-dsh.pid');
  let dshPid = 0;

  try {
    await waitFor(
      'HTTP 服务',
      async () => {
        if (exitReason) throw new Error(`服务提前退出（${exitReason}）`);
        try {
          const response = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(2000) });
          return response.ok;
        } catch {
          return false;
        }
      },
      30_000
    );
    check('服务健康检查', true);

    // ── Chat + SSE streaming ──
    const chatResponse = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        messages: [{ role: 'user', content: '你好' }],
        model: provider.model,
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        thinkingDepth: 'none',
        supportsVision: false,
      }),
      signal: AbortSignal.timeout(30_000),
    });
    const sse = await readSse(chatResponse);
    check(
      'Chat HTTP 200 + text/event-stream',
      chatResponse.status === 200,
      `status ${chatResponse.status}`
    );
    check(
      'Chat SSE 流式内容完整',
      sse.includes('你好，') && sse.includes('流式回复。') && sse.includes('done'),
      sse.slice(0, 400)
    );
    check('Chat 上游为流式请求', stats.chatStreams === 1, `chatStreams=${stats.chatStreams}`);

    // ── Vision pre-description path ──
    const visionResponse = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        messages: [{ role: 'user', content: '这张图是什么？' }],
        model: provider.model,
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        thinkingDepth: 'none',
        supportsVision: false,
        images: [{ data: ONE_PIXEL_PNG, mimeType: 'image/png' }],
      }),
      signal: AbortSignal.timeout(30_000),
    });
    const visionSse = await readSse(visionResponse);
    check('Vision 路径 HTTP 200', visionResponse.status === 200, `status ${visionResponse.status}`);
    check(
      'Vision 先描述后对话（SSE 完整）',
      visionSse.includes('流式回复。') && visionSse.includes('done'),
      visionSse.slice(0, 400)
    );
    check('Vision 调用到达视觉模型', stats.visionCalls === 1, `visionCalls=${stats.visionCalls}`);

    // ── Memory decision ──
    const memoryResponse = await fetch(`${base}/api/memory/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        message: '记住我在做 HLabs',
        existingMemories: [],
        model: provider.model,
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
      }),
      signal: AbortSignal.timeout(30_000),
    });
    const memory = await memoryResponse.json();
    check(
      'Memory 决策接口',
      memoryResponse.status === 200 && memory.shouldRemember === false,
      JSON.stringify(memory)
    );
    check('Memory 调用到达模型', stats.memoryCalls >= 1, `memoryCalls=${stats.memoryCalls}`);

    // ── Embeddings proxy (Knowledge Base) ──
    const embeddingsResponse = await fetch(`${base}/api/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'mock-embed',
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        input: ['第一段', '第二段'],
      }),
      signal: AbortSignal.timeout(30_000),
    });
    const embeddings = await embeddingsResponse.json();
    check(
      'Embeddings 代理（知识库索引）',
      embeddingsResponse.status === 200 &&
        Array.isArray(embeddings.embeddings) &&
        embeddings.embeddings.length === 2,
      JSON.stringify(embeddings).slice(0, 160)
    );
    check(
      'Embeddings 调用到达模型',
      stats.embeddingCalls === 1,
      `embeddingCalls=${stats.embeddingCalls}`
    );

    // ── DeepSeek Harness ──
    const startCode = await fetch(base + '/api/dsh/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: true }),
      signal: AbortSignal.timeout(5000),
    });
    if (!startCode.ok && startCode.status !== 409) throw new Error('Harness 启动请求失败');
    await startCode.body?.cancel();
    const dsh = await waitFor(
      'DeepSeek Harness',
      async () => {
        try {
          const response = await fetch(`${base}/api/dsh/status`, {
            signal: AbortSignal.timeout(2000),
          });
          const status = await response.json();
          return status.state === 'ready' ? status : null;
        } catch {
          return null;
        }
      },
      150_000
    );
    check('DeepSeek Harness ready', dsh.state === 'ready');
    dshPid = await readDshPid(dshPidFile);
    const page = await fetch(`${base}/harness/`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    });
    check(
      '/harness/ 同源代理',
      page.status === 200 || page.status === 303,
      `status ${page.status}`
    );
    const home = await fetch(`${base}/`);
    check(
      '严格 CSP 保留',
      String(home.headers.get('content-security-policy') ?? '').includes("default-src 'self'")
    );
  } catch (error) {
    failures++;
    console.error(`[accept] FATAL ${error instanceof Error ? error.message : error}`);
    console.error(logTail.slice(-40).join('\n'));
  } finally {
    if (child.pid && !exitReason) {
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        // already gone
      }
      const deadline = Date.now() + 10_000;
      while (!exitReason && Date.now() < deadline) await sleep(200);
      if (!exitReason) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // already gone
        }
        await sleep(500);
      }
    }
    await sleep(500);
    if (child.pid && pidAlive(child.pid)) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // ignore
      }
      failures++;
      console.error('[accept] FAIL 服务进程退出后仍存活');
    }
    if (dshPid && pidAlive(dshPid)) {
      try {
        process.kill(-dshPid, 'SIGKILL');
      } catch {
        // ignore
      }
      failures++;
      console.error('[accept] FAIL Harness 进程退出后仍存活');
    }
    mockServer.closeAllConnections();
    mockServer.close();
    await rm(temp, { recursive: true, force: true });
    const residual = spawnSync('ps', ['-ax', '-o', 'pid=,command='], { encoding: 'utf-8' })
      .stdout.split('\n')
      .filter((line) => line.includes(SERVER_ENTRY) || line.includes(DSH_BIN));
    if (residual.length > 0) {
      failures++;
      console.error(`[accept] FAIL 发现残留进程：\n${residual.join('\n')}`);
    } else {
      console.log('[accept] PASS 退出后零残留进程');
    }
  }

  if (failures > 0) {
    console.error(`\n[accept] ${failures} 项失败`);
    process.exitCode = 1;
  } else {
    console.log(
      '\n[accept] ALL PASS — Chat/SSE、Vision、Memory、Embeddings、Harness、CSP、进程清理'
    );
  }
}

await main();
