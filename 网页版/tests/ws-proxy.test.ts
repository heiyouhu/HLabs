import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import type { Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { PassThrough, type Duplex } from 'node:stream';
import test from 'node:test';
import { proxyWsUpgrade } from '../src/utils/ws-proxy.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

interface HarnessHandle {
  server: http.Server;
  url: string;
  upgradePaths: string[];
  sawUpgrade: boolean;
  close: () => Promise<void>;
}

/** Minimal fake harness: accepts WS upgrades and immediately pushes a text frame. */
function startFakeHarness(): Promise<HarnessHandle> {
  const handle = {
    server: http.createServer(),
    url: '',
    upgradePaths: [] as string[],
    sawUpgrade: false,
    close: async () => {},
  } as HarnessHandle;
  // The harness never answers WS close frames, so server.close() would wait
  // forever — track sockets and destroy them on shutdown.
  const sockets = new Set<Socket>();
  handle.server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  handle.close = async () => {
    const closed = once(handle.server, 'close');
    for (const s of sockets) s.destroy();
    handle.server.close();
    await closed;
  };
  handle.server.on('request', (_req, res) => {
    res.writeHead(404).end();
  });
  handle.server.on('upgrade', (req, socket, head) => {
    handle.sawUpgrade = true;
    handle.upgradePaths.push(req.url || '');
    const connection = String(req.headers.connection || '').toLowerCase();
    // A node:http server only emits 'upgrade' when Connection: Upgrade is
    // present, but assert it explicitly so the contract is pinned here too.
    assert.ok(connection.includes('upgrade'), 'fake harness requires Connection: Upgrade');
    assert.equal(req.headers.upgrade, 'websocket');
    const accept = crypto
      .createHash('sha1')
      .update(`${req.headers['sec-websocket-key']}${WS_GUID}`)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    if (head.length) socket.write(head);
    // Unmasked text frame "ready" (server→client frames are never masked).
    socket.write(Buffer.from([0x81, 0x05, 0x72, 0x65, 0x61, 0x64, 0x79]));
    socket.on('data', () => {});
  });
  return new Promise((resolve) => {
    handle.server.listen(0, '127.0.0.1', () => {
      const { port } = handle.server.address() as AddressInfo;
      handle.url = `http://127.0.0.1:${port}`;
      resolve(handle);
    });
  });
}

/** HLabs stand-in: routes upgrades through the proxy under test. */
function startProxyServer(
  internalUrl: string
): Promise<{ server: http.Server; base: string; close: () => Promise<void> }> {
  const server = http.createServer((_req, res) => {
    res.writeHead(404).end();
  });
  server.on('upgrade', (req, socket, head) => {
    proxyWsUpgrade(req, socket, head, {
      internalUrl,
      publicHost: '127.0.0.1',
      publicPort: (server.address() as AddressInfo).port,
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      const close = async () => {
        const closed = once(server, 'close');
        server.close();
        await closed;
      };
      resolve({ server, base: `ws://127.0.0.1:${port}`, close });
    });
  });
}

function openWs(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.addEventListener('open', () => resolve(ws));
    ws.addEventListener('error', () => reject(new Error(`websocket failed to open: ${url}`)));
  });
}

test('proxyWsUpgrade forwards Connection: Upgrade and bridges the socket', async () => {
  const harness = await startFakeHarness();
  const proxy = await startProxyServer(harness.url);
  try {
    const ws = await openWs(`${proxy.base}/api/events.mux`);
    const firstMessage = await new Promise<string>((resolve) => {
      ws.addEventListener('message', (ev) => resolve(String(ev.data)));
    });
    assert.equal(firstMessage, 'ready');
    assert.ok(harness.sawUpgrade);
    ws.close();
  } finally {
    await harness.close();
    await proxy.close();
  }
});

test('proxyWsUpgrade strips the /harness prefix from the forwarded path', async () => {
  const harness = await startFakeHarness();
  const proxy = await startProxyServer(harness.url);
  try {
    const ws = await openWs(`${proxy.base}/harness/api/events.mux`);
    ws.close();
    assert.ok(harness.upgradePaths.includes('/api/events.mux'));
  } finally {
    await harness.close();
    await proxy.close();
  }
});

test('proxyWsUpgrade does not strip lookalike prefixes (/harnessXYZ)', async () => {
  const harness = await startFakeHarness();
  const proxy = await startProxyServer(harness.url);
  try {
    const ws = await openWs(`${proxy.base}/harnessXYZ/api/events.mux`);
    ws.close();
    assert.ok(harness.upgradePaths.includes('/harnessXYZ/api/events.mux'));
  } finally {
    await harness.close();
    await proxy.close();
  }
});

async function listen(server: http.Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

async function closeServer(server: http.Server): Promise<void> {
  const closed = once(server, 'close');
  server.close();
  await closed;
}

const UPGRADE_REQUEST = [
  'GET /api/remote.mux HTTP/1.1',
  'Host: 127.0.0.1:3001',
  'Connection: Upgrade',
  'Upgrade: websocket',
  'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
  'Sec-WebSocket-Version: 13',
  '',
  '',
].join('\r\n');

test('ws-proxy forces Connection: Upgrade and strips unrelated hop-by-hop headers', async () => {
  const seen: http.IncomingHttpHeaders[] = [];
  const upstream = http.createServer();
  upstream.on('upgrade', (req, socket) => {
    seen.push(req.headers);
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'
    );
    setTimeout(() => socket.destroy(), 50).unref();
  });
  const upstreamPort = await listen(upstream);
  const proxy = await startProxyServer(`http://127.0.0.1:${upstreamPort}`);
  try {
    await new Promise<void>((resolve, reject) => {
      const client = net.connect(
        proxy.server.address() ? (proxy.server.address() as AddressInfo).port : 0,
        '127.0.0.1'
      );
      client.on('connect', () => {
        client.write(
          UPGRADE_REQUEST.replace(
            'Connection: Upgrade\r\n',
            'Connection: keep-alive, Upgrade\r\nKeep-Alive: timeout=5\r\nProxy-Connection: keep-alive\r\n'
          )
        );
      });
      client.on('data', () => {
        client.destroy();
        resolve();
      });
      client.on('error', () => resolve());
      client.setTimeout(2_000, () => reject(new Error('upgrade timed out')));
    });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].connection, 'Upgrade');
    assert.equal(seen[0].upgrade, 'websocket');
    assert.equal(seen[0]['keep-alive'], undefined);
    assert.equal(seen[0]['proxy-connection'], undefined);
  } finally {
    await proxy.close();
    await closeServer(upstream);
  }
});

test('ws-proxy aborts the pending upstream handshake as soon as the client disconnects', async () => {
  let upstreamSocketClosed = false;
  const upstream = http.createServer();
  upstream.on('upgrade', (_req, socket) => {
    socket.on('close', () => {
      upstreamSocketClosed = true;
    });
    // Half-open HTTP server sockets do not emit 'close' on FIN until resumed
    // and ended; consume the half-close so close fires deterministically.
    socket.on('end', () => socket.destroy());
    socket.resume();
  });
  const upstreamPort = await listen(upstream);
  const proxy = await startProxyServer(`http://127.0.0.1:${upstreamPort}`);
  const proxyPort = (proxy.server.address() as AddressInfo).port;
  try {
    const client = net.connect(proxyPort, '127.0.0.1');
    await once(client, 'connect');
    client.write(UPGRADE_REQUEST);
    await new Promise((r) => setTimeout(r, 50));
    client.destroy();
    const deadline = Date.now() + 1_500;
    while (!upstreamSocketClosed && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(upstreamSocketClosed, true, 'upstream socket outlived client disconnect');
  } finally {
    await proxy.close();
    await closeServer(upstream);
  }
});

test('ws-proxy closes the client socket when upstream answers non-101 instead of upgrading', async () => {
  const upstream = http.createServer();
  upstream.on('upgrade', (_req, socket) => {
    socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
  });
  const upstreamPort = await listen(upstream);
  const proxy = await startProxyServer(`http://127.0.0.1:${upstreamPort}`);
  const proxyPort = (proxy.server.address() as AddressInfo).port;
  try {
    const result = await new Promise<{ data: string; closed: boolean }>((resolve, reject) => {
      const client = net.connect(proxyPort, '127.0.0.1');
      let data = '';
      client.on('connect', () => client.write(UPGRADE_REQUEST));
      client.on('data', (chunk) => {
        data += chunk.toString('utf8');
      });
      client.on('close', () => resolve({ data, closed: true }));
      client.on('error', () => {});
      client.setTimeout(2_000, () => reject(new Error('client socket never closed on non-101')));
    });
    assert.equal(result.closed, true);
    assert.ok(!result.data.startsWith('HTTP/1.1 101'));
  } finally {
    await proxy.close();
    await closeServer(upstream);
  }
});

test('ws-proxy handles malformed internalUrl and upstream connection errors without leaking client sockets', async () => {
  // Closed ephemeral port: bind then close so the port is (very likely) free.
  const temp = http.createServer();
  const closedPort = await listen(temp);
  await closeServer(temp);

  for (const internalUrl of ['not-a-valid-url', `http://127.0.0.1:${closedPort}`]) {
    const client = new PassThrough();
    const done = once(client, 'close');
    proxyWsUpgrade(
      {
        headers: { host: 'localhost:3001' },
        url: '/api/x',
        method: 'GET',
      } as unknown as http.IncomingMessage,
      client,
      Buffer.alloc(0),
      { internalUrl, publicHost: '127.0.0.1', publicPort: 3001 }
    );
    await done;
    assert.equal(client.destroyed, true);
  }
});

test('ws-proxy drops upstream upgrade if client socket is already destroyed, and defaults Upgrade header', async () => {
  const sockets = new Set<Socket>();
  let sawUpgradeHeader = '';
  const upstream = http.createServer();
  upstream.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  const upgradeSockets: Duplex[] = [];
  let clientDestroyedAtUpgrade = false;
  upstream.on('upgrade', (req, socket) => {
    upgradeSockets.push(socket);
    sawUpgradeHeader = String(req.headers.upgrade || '');
    socket.on('end', () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.resume();
    if (clientDestroyedAtUpgrade) fakeDestroyed = true;
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'
    );
  });
  const upstreamPort = await listen(upstream);

  // 1) Client destroyed in the narrow window between upstream writing 101 and
  // the proxy's 'upgrade' callback running: proxy writes nothing to the dead
  // client socket and destroys the upstream connection.
  let fakeDestroyed = false;
  clientDestroyedAtUpgrade = true;
  const deadClient = new PassThrough();
  Object.defineProperty(deadClient, 'destroyed', { get: () => fakeDestroyed });
  let wroteToDeadClient = false;
  const origWrite = deadClient.write.bind(deadClient);
  (deadClient as unknown as { write: unknown }).write = (...args: unknown[]) => {
    wroteToDeadClient = true;
    return (origWrite as (...a: unknown[]) => boolean)(...args);
  };
  proxyWsUpgrade(
    {
      headers: { host: 'localhost:3001', upgrade: 'websocket' },
      url: '/harness/api/x',
      method: 'GET',
    } as unknown as http.IncomingMessage,
    deadClient,
    Buffer.alloc(0),
    { internalUrl: `http://127.0.0.1:${upstreamPort}`, publicHost: '127.0.0.1', publicPort: 3001 }
  );
  const deadline = Date.now() + 2_000;
  while (!upgradeSockets[0]?.destroyed && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  clientDestroyedAtUpgrade = false;
  assert.equal(upgradeSockets.length, 1);
  assert.equal(
    wroteToDeadClient,
    false,
    '101 must not be written to an already-destroyed client socket'
  );
  assert.equal(
    upgradeSockets[0].destroyed,
    true,
    'upstream socket destroyed when client already gone'
  );

  // 2) Missing Upgrade header in req defaults to 'websocket' and bridges head + upstreamHead.
  const liveClient = new PassThrough();
  const writes: Buffer[] = [];
  liveClient.on('data', (c: Buffer) => writes.push(c));
  proxyWsUpgrade(
    {
      headers: { host: 'localhost:3001' },
      url: '/harness/api/x',
      method: 'GET',
    } as unknown as http.IncomingMessage,
    liveClient,
    Buffer.from('client-early'),
    { internalUrl: `http://127.0.0.1:${upstreamPort}`, publicHost: '127.0.0.1', publicPort: 3001 }
  );
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(sawUpgradeHeader, 'websocket');
  assert.ok(Buffer.concat(writes).toString('utf8').startsWith('HTTP/1.1 101'));
  liveClient.destroy();
  for (const s of sockets) s.destroy();
  await closeServer(upstream);
});
