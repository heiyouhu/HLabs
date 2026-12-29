import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FileLogger } from '../electron/logger';
import type { RuntimePaths } from '../electron/paths';
import {
  findFreePort,
  isPortFree,
  isStartupCancelled,
  ServerManager,
  type ServerManagerOptions,
} from '../electron/server-manager';

const FIXTURE = `
const http = require('node:http');
const fs = require('node:fs');
const mode = process.env.FIXTURE_MODE || 'ok';
if (mode === 'crash-once') {
  const marker = process.env.FIXTURE_MARKER;
  if (marker && !fs.existsSync(marker)) {
    fs.writeFileSync(marker, '1');
    process.exit(7);
  }
}
if (mode === 'always-crash') process.exit(9);
const port = Number(process.env.PORT);
const nonce = process.env.HLABS_LAUNCH_NONCE;
const server = http.createServer((req, res) => {
  if (req.url === '/api/health') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ version: 'test', status: 'ok', dsh: 'ready', ...(nonce ? { nonce } : {}) }));
    return;
  }
  res.statusCode = 404;
  res.end('not found');
});
// 'blackhole' stays alive without binding anything, so whoever else holds the
// port is the one that answers every probe.
if (mode !== 'blackhole') server.listen(port, '127.0.0.1');
const bye = () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
};
process.on('SIGTERM', bye);
process.on('SIGINT', bye);
if (mode === 'ignore-sigterm') {
  process.removeAllListeners('SIGTERM');
  process.on('SIGTERM', () => {});
}
setInterval(() => {}, 1000);
`;

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 8_000,
  intervalMs = 50
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error('waitFor: condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

interface Fixture {
  dir: string;
  serverEntry: string;
  makeManager: (overrides?: Partial<ServerManagerOptions>) => ServerManager;
  cleanup: () => Promise<void>;
}

async function makeFixture(t: { after: (fn: () => Promise<void>) => void }): Promise<Fixture> {
  const dir = await mkdtemp(path.join(tmpdir(), 'hlabs-desktop-test-'));
  const serverEntry = path.join(dir, 'server.cjs');
  await writeFile(serverEntry, FIXTURE, 'utf-8');
  const cleanup = async (): Promise<void> => {
    await rm(dir, { recursive: true, force: true });
  };
  t.after(cleanup);

  const paths: RuntimePaths = {
    desktopRoot: dir,
    runtimeRoot: dir,
    nodeBin: process.execPath,
    serverEntry,
    serverCwd: dir,
    dshBin: path.join(dir, 'dsh', 'apps', 'cli', 'lib', 'bin.js'),
    splashHtml: path.join(dir, 'splash.html'),
    isPackaged: false,
  };

  return {
    dir,
    serverEntry,
    makeManager: (overrides = {}) =>
      new ServerManager({
        paths,
        logger: new FileLogger(path.join(dir, 'test.log'), 'test'),
        dataDir: dir,
        dshHome: path.join(dir, 'dsh-home'),
        defaultWorkspace: path.join(dir, 'workspace'),
        healthTimeoutMs: 8_000,
        stopTimeoutMs: 3_000,
        ...overrides,
      }),
    cleanup,
  };
}

test('isPortFree detects a bound port; findFreePort returns a usable one', async (t) => {
  const port = await findFreePort();
  assert.ok(port > 0);
  assert.equal(await isPortFree(port), true);
  const blocker = createServer((_req, res) => {
    res.statusCode = 500;
    res.end('busy');
  });
  await new Promise<void>((resolve) => blocker.listen(port, '127.0.0.1', resolve));
  t.after(() => {
    blocker.closeAllConnections();
    blocker.close();
  });
  assert.equal(await isPortFree(port), false);
});

test('starts a healthy server, passes the runtime env, and stops it cleanly', async (t) => {
  const fixture = await makeFixture(t);
  const preferredPort = await findFreePort();
  const calls: { command: string; args: string[]; options: Record<string, unknown> }[] = [];
  const spawnImpl = ((command: string, args: string[], options: Record<string, unknown>) => {
    const child = spawn(command, args, options);
    calls.push({ command, args, options });
    return child;
  }) as unknown as typeof spawn;

  const userEnvFile = path.join(fixture.dir, 'user.env');
  await writeFile(userEnvFile, 'TAVILY_API_KEY=test-key\n', 'utf-8');
  process.env.HLABS_ALLOW_REMOTE = '1';

  const manager = fixture.makeManager({
    preferredPort,
    spawnImpl,
    envFile: userEnvFile,
  });
  t.after(async () => {
    delete process.env.HLABS_ALLOW_REMOTE;
    await manager.stop();
  });

  const status = await manager.start();
  assert.equal(status.state, 'ready');
  assert.equal(status.port, preferredPort);
  assert.equal(status.portChanged, false);
  assert.equal(manager.baseUrl(), `http://127.0.0.1:${preferredPort}`);

  const env = calls[0].options.env as NodeJS.ProcessEnv;
  assert.equal(calls[0].command, process.execPath);
  assert.deepEqual(calls[0].args, [fixture.serverEntry]);
  assert.equal(env.PORT, String(preferredPort));
  assert.equal(env.HOST, '127.0.0.1');
  assert.equal(env.NODE_ENV, 'production');
  assert.equal(env.TAVILY_API_KEY, 'test-key');
  assert.equal(env.HLABS_ALLOW_REMOTE, undefined);
  assert.equal(env.HLABS_DSH_HOME, path.join(fixture.dir, 'dsh-home'));
  assert.equal(env.HLABS_DSH_BIN, path.join(fixture.dir, 'dsh', 'apps', 'cli', 'lib', 'bin.js'));
  assert.equal(env.HLABS_DEFAULT_WORKSPACE, path.join(fixture.dir, 'workspace'));
  assert.equal(env.HLABS_DATA_HOME, path.join(fixture.dir, 'data'));
  assert.equal(env.HLABS_NODE_BIN, process.execPath);
  assert.ok(String(env.PATH).startsWith(path.dirname(process.execPath)));

  const pid = Number((await readFile(path.join(fixture.dir, 'server.pid'), 'utf-8')).trim());
  assert.ok(pid > 0);
  assert.equal(pidAlive(pid), true);

  await manager.stop();
  assert.equal(manager.getStatus().state, 'stopped');
  await waitFor(() => !pidAlive(pid));
  await assert.rejects(readFile(path.join(fixture.dir, 'server.pid'), 'utf-8'));
});

test('fails over to a free port when the preferred one is not an HLabs app', async (t) => {
  const fixture = await makeFixture(t);
  const occupied = await findFreePort();
  const blocker = createServer((_req, res) => {
    res.statusCode = 500;
    res.end('busy');
  });
  await new Promise<void>((resolve) => blocker.listen(occupied, '127.0.0.1', resolve));
  t.after(() => {
    blocker.closeAllConnections();
    blocker.close();
  });

  const manager = fixture.makeManager({ preferredPort: occupied });
  t.after(async () => manager.stop());

  const status = await manager.start();
  assert.equal(status.state, 'ready');
  assert.notEqual(status.port, occupied);
  assert.equal(status.portChanged, true);
  assert.ok(status.port > 0);
});

test('reclaims a stale HLabs server recorded in the pidfile', async (t) => {
  const fixture = await makeFixture(t);
  const port = await findFreePort();

  const stale = spawn(process.execPath, [fixture.serverEntry], {
    env: { ...process.env, PORT: String(port) },
    stdio: 'ignore',
    detached: true,
  }) as ChildProcess;
  t.after(() => {
    if (stale.pid && pidAlive(stale.pid)) {
      try {
        process.kill(-stale.pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  });
  await waitFor(async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`);
      return response.ok;
    } catch {
      return false;
    }
  });
  assert.ok(stale.pid);
  await writeFile(path.join(fixture.dir, 'server.pid'), String(stale.pid), 'utf-8');

  const manager = fixture.makeManager({ preferredPort: port });
  t.after(async () => manager.stop());

  const status = await manager.start();
  assert.equal(status.state, 'ready');
  assert.equal(status.port, port);
  assert.equal(status.portChanged, false);
  await waitFor(() => !pidAlive(stale.pid as number));
});

test('recovers automatically after a crash (bounded restart budget)', async (t) => {
  const fixture = await makeFixture(t);
  const preferredPort = await findFreePort();
  process.env.FIXTURE_MODE = 'crash-once';
  process.env.FIXTURE_MARKER = path.join(fixture.dir, 'crashed.marker');
  const manager = fixture.makeManager({ preferredPort });
  t.after(async () => {
    delete process.env.FIXTURE_MODE;
    delete process.env.FIXTURE_MARKER;
    await manager.stop();
  });

  const status = await manager.start();
  assert.equal(status.state, 'ready');
  assert.ok(status.restarts >= 1, 'the recovery was counted');
});

test('gives up after the restart budget is exhausted', async (t) => {
  const fixture = await makeFixture(t);
  const preferredPort = await findFreePort();
  process.env.FIXTURE_MODE = 'always-crash';
  const manager = fixture.makeManager({
    preferredPort,
    maxRestarts: 1,
    healthTimeoutMs: 4_000,
  });
  t.after(async () => {
    delete process.env.FIXTURE_MODE;
    await manager.stop();
  });

  await assert.rejects(manager.start(), /反复退出/);
  assert.equal(manager.getStatus().state, 'error');
  assert.match(manager.getStatus().error ?? '', /反复退出/);
});

test('stop() during a start does not leave an orphaned server behind', async (t) => {
  // The lifecycle mutex. `stop()` used to run while `doStart()` was still
  // choosing a port, so it saw `child === null`, killed nothing, and returned;
  // the in-flight start then finished and installed a live server that nothing
  // owned any more. In the app this surfaced as "restart left it dead / killed
  // the wrong process", recoverable only by hand.
  const fixture = await makeFixture(t);
  const preferredPort = await findFreePort();
  const manager = fixture.makeManager({ preferredPort });

  const starting = manager.start();
  // Land the stop inside the start's window (port choice + spawn + readiness).
  await new Promise((resolve) => setTimeout(resolve, 30));
  await manager.stop();

  const status = await starting.catch(() => manager.getStatus());
  assert.notEqual(status.state, 'ready', 'a stopped manager must not report ready');
  assert.equal(manager.getStatus().state, 'stopped');

  // Whatever the start spawned must be dead, and the port must be free again.
  const pidFile = path.join(fixture.dir, 'server.pid');
  let recorded: number | null = null;
  try {
    recorded = Number((await readFile(pidFile, 'utf-8')).trim());
  } catch {
    recorded = null;
  }
  if (recorded) {
    await waitFor(() => !pidAlive(recorded as number));
    assert.equal(pidAlive(recorded), false, 'the orphaned child must have been killed');
  }
  await waitFor(() => isPortFree(preferredPort));
});

test('two concurrent restart() calls settle into one healthy server', async (t) => {
  // Both the port dialog and the restart menu item call restart(); overlapping
  // stop/start pairs used to interleave so that the second stop killed the
  // first pair's freshly spawned child and the app ended in `error`.
  const fixture = await makeFixture(t);
  const preferredPort = await findFreePort();
  const manager = fixture.makeManager({ preferredPort });
  t.after(async () => manager.stop());

  await manager.start();

  const [a, b] = await Promise.all([manager.restart(), manager.restart()]);
  assert.equal(a.state, 'ready');
  assert.equal(b.state, 'ready');
  assert.equal(manager.getStatus().state, 'ready');

  // Exactly one server is alive, and it owns the port the manager reports.
  // (The port need not be `preferredPort`: the first child may still be
  // releasing it, and a reported fallback is legitimate, documented behaviour.)
  const pid = Number((await readFile(path.join(fixture.dir, 'server.pid'), 'utf-8')).trim());
  assert.equal(pidAlive(pid), true);
  const livePort = manager.getStatus().port;
  assert.ok(livePort, 'a ready manager must report its port');
  await waitFor(async () => !(await isPortFree(livePort as number)));
});

test('a stale dsh pidfile naming an UNRELATED process is not killed', async (t) => {
  // The identity test used to be `command.includes('bin.js')`, so any node
  // process whose path merely contained that substring satisfied it — and was
  // then SIGTERM/SIGKILLed as a process GROUP. Here the bystander is a file
  // named `my-bin.js`, which is exactly the shape that used to match.
  const fixture = await makeFixture(t);
  const bystanderScript = path.join(fixture.dir, 'my-bin.js');
  await writeFile(bystanderScript, 'setInterval(() => {}, 1000);\n', 'utf-8');

  const bystander = spawn(process.execPath, [bystanderScript], {
    stdio: 'ignore',
    detached: true,
  }) as ChildProcess;
  t.after(() => {
    if (bystander.pid && pidAlive(bystander.pid)) {
      try {
        process.kill(-bystander.pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  });
  assert.ok(bystander.pid);
  await waitFor(() => pidAlive(bystander.pid as number));

  const pidFile = path.join(fixture.dir, 'dsh-home', 'hlabs-dsh.pid');
  await mkdir(path.dirname(pidFile), { recursive: true });
  await writeFile(pidFile, String(bystander.pid), 'utf-8');

  const manager = fixture.makeManager({ preferredPort: await findFreePort() });
  await manager.start();
  await manager.stop();

  assert.equal(
    pidAlive(bystander.pid),
    true,
    'an unrelated process must survive the stale-harness sweep'
  );
  // The bogus anchor is dropped so later sweeps cannot act on a recycled pid.
  await waitFor(async () => {
    try {
      await readFile(pidFile, 'utf-8');
      return false;
    } catch {
      return true;
    }
  });
});

test('a stale dsh pidfile in JSON record form is parsed, not NaN-ignored', async (t) => {
  // The web side writes JSON ({pid, owner, ...}); `parseInt` of that text used
  // to yield NaN, so the sweep deleted the anchor and left a real orphan
  // running. A live bystander named in the JSON `pid` must survive (identity
  // gate) while the anchor is dropped — same semantics as the bare-pid form.
  const fixture = await makeFixture(t);
  const bystanderScript = path.join(fixture.dir, 'json-bystander.js');
  await writeFile(bystanderScript, 'setInterval(() => {}, 1000);\n', 'utf-8');
  const bystander = spawn(process.execPath, [bystanderScript], {
    stdio: 'ignore',
    detached: true,
  }) as ChildProcess;
  t.after(() => {
    if (bystander.pid && pidAlive(bystander.pid)) {
      try {
        process.kill(-bystander.pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  });
  assert.ok(bystander.pid);
  await waitFor(() => pidAlive(bystander.pid as number));

  const pidFile = path.join(fixture.dir, 'dsh-home', 'hlabs-dsh.pid');
  await mkdir(path.dirname(pidFile), { recursive: true });
  await writeFile(
    pidFile,
    JSON.stringify({ pid: bystander.pid, instance: 'i-test', startedAt: new Date().toISOString() }),
    'utf-8'
  );

  const manager = fixture.makeManager({ preferredPort: await findFreePort() });
  await manager.start();
  await manager.stop();

  assert.equal(
    pidAlive(bystander.pid),
    true,
    'a bystander named by a JSON record must survive the sweep'
  );
  await waitFor(async () => {
    try {
      await readFile(pidFile, 'utf-8');
      return false;
    } catch {
      return true;
    }
  });
});

test('a dsh pidfile whose owner is still alive is left for its owner', async (t) => {
  // `owner` names the HLabs instance that spawned the harness; while that
  // instance runs (shared-dsh-home setup) the sweep must neither kill the
  // harness nor delete an anchor its owner still points at.
  const fixture = await makeFixture(t);
  const spawnBystander = async (name: string): Promise<ChildProcess & { pid: number }> => {
    const script = path.join(fixture.dir, name);
    await writeFile(script, 'setInterval(() => {}, 1000);\n', 'utf-8');
    const child = spawn(process.execPath, [script], {
      stdio: 'ignore',
      detached: true,
    }) as ChildProcess;
    t.after(() => {
      if (child.pid && pidAlive(child.pid)) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // already gone
        }
      }
    });
    assert.ok(child.pid);
    await waitFor(() => pidAlive(child.pid as number));
    return child as ChildProcess & { pid: number };
  };
  const harness = await spawnBystander('harness-standin.js');
  const owner = await spawnBystander('hlabs-owner.js');

  const pidFile = path.join(fixture.dir, 'dsh-home', 'hlabs-dsh.pid');
  await mkdir(path.dirname(pidFile), { recursive: true });
  await writeFile(
    pidFile,
    JSON.stringify({ pid: harness.pid, owner: owner.pid, startedAt: new Date().toISOString() }),
    'utf-8'
  );

  const manager = fixture.makeManager({ preferredPort: await findFreePort() });
  await manager.start();
  await manager.stop();

  assert.equal(pidAlive(harness.pid), true, 'a live owner keeps its harness');
  const raw = await readFile(pidFile, 'utf-8');
  assert.equal(JSON.parse(raw).pid, harness.pid, 'the anchor a live owner points at stays');
});

test('restart() stops and boots a fresh healthy child on the same port', async (t) => {
  const fixture = await makeFixture(t);
  const preferredPort = await findFreePort();
  const manager = fixture.makeManager({ preferredPort });
  t.after(async () => manager.stop());

  const first = await manager.start();
  assert.equal(first.state, 'ready');
  const firstPid = Number((await readFile(path.join(fixture.dir, 'server.pid'), 'utf-8')).trim());

  const second = await manager.restart();
  assert.equal(second.state, 'ready');
  assert.equal(second.port, preferredPort);
  const secondPid = Number((await readFile(path.join(fixture.dir, 'server.pid'), 'utf-8')).trim());
  assert.notEqual(secondPid, firstPid);
  await waitFor(() => !pidAlive(firstPid));
  assert.equal(pidAlive(secondPid), true);
});

/**
 * Regression: a port conflict must not silently become permanent.
 *
 * The chosen port used to be written to config.json inside `choosePort`, i.e.
 * BEFORE spawn/readiness, and the write replaced the whole file. So one
 * transient conflict meanwhile (a dev server on 3001, another app instance)
 * permanently moved the app to a new origin — and since IndexedDB is
 * partitioned by host:port, the user's conversations appeared to vanish on
 * every subsequent launch with no way back.
 *
 * Two invariants are pinned here:
 *  1. ServerManager no longer exposes any persistence hook at all, so the
 *     automatic fallback path cannot write a preference.
 *  2. The fallback still REPORTS itself (`portChanged: true`) so the UI can tell
 *     the user their history lives under a different origin.
 */
test('a fallback port is reported but never persisted', async (t) => {
  const fixture = await makeFixture(t);
  const occupied = await findFreePort();
  const blocker = createServer((_req, res) => {
    res.statusCode = 500;
    res.end('busy');
  });
  await new Promise<void>((resolve) => blocker.listen(occupied, '127.0.0.1', resolve));
  t.after(() => {
    blocker.closeAllConnections();
    blocker.close();
  });

  const manager = fixture.makeManager({ preferredPort: occupied });
  t.after(async () => manager.stop());

  const status = await manager.start();
  assert.equal(status.state, 'ready');
  assert.equal(status.portChanged, true, 'the fallback must be visible to the user');

  // No persistence surface exists on the manager: the fallback cannot become
  // the stored preference no matter how many times it is chosen.
  const surface = manager as unknown as Record<string, unknown>;
  assert.equal(surface.savePort, undefined, 'ServerManager must not persist a port itself');
  assert.equal(
    typeof (manager as unknown as { setPreferredPort?: unknown }).setPreferredPort,
    'undefined'
  );
});

/**
 * The preference can change while the app runs: `hlabs:set-preferred-port`
 * writes the file and immediately restarts. The manager captured the port at
 * construction, so without a provider that restart went back to the port the app
 * booted with — i.e. the "switch back to my port" action could not move the app
 * onto the origin the user's conversations live under.
 */
test('restart() uses a preference changed after construction', async (t) => {
  const fixture = await makeFixture(t);
  const bootPort = await findFreePort();
  const pinnedPort = await findFreePort();
  let stored: number | undefined = bootPort;
  const manager = fixture.makeManager({
    preferredPort: bootPort,
    preferredPortProvider: () => stored,
  });
  t.after(async () => manager.stop());

  const started = await manager.start();
  assert.equal(started.port, bootPort);
  assert.equal(manager.getPreferredPort(), bootPort);

  stored = pinnedPort;
  const restarted = await manager.restart();
  assert.equal(restarted.state, 'ready');
  assert.equal(restarted.port, pinnedPort, 'the restart must use the new preference');
  assert.equal(restarted.portChanged, false);
  assert.equal(manager.getPreferredPort(), pinnedPort);
});

test('getPreferredPort falls back to the built-in default when nothing is stored', async (t) => {
  const fixture = await makeFixture(t);
  const manager = fixture.makeManager({ preferredPortProvider: () => undefined });
  t.after(async () => manager.stop());

  assert.equal(manager.getPreferredPort(), 3002);
  assert.equal(manager.baseUrl(), 'http://127.0.0.1:3002');
});

/**
 * Regression: a port held by somebody ELSE on the wildcard address.
 *
 * `isPortFree` probed only 127.0.0.1, and macOS grants that address while
 * another process holds 0.0.0.0 (measured: the second bind succeeds), so the
 * preferred port looked free. Readiness then asked nothing more than "does
 * anything HLabs-shaped answer on this port?", which a foreign server does
 * whenever our own child is not bound yet — and the shell opened that
 * stranger's UI over its own data directory, looking like lost conversations.
 *
 * Both halves are pinned here: the wildcard holder makes the port look taken,
 * and an answer that is not our own child's never counts as ready.
 */
test('a foreign server on 0.0.0.0 neither frees the port nor satisfies readiness', async (t) => {
  const fixture = await makeFixture(t);
  const occupied = await findFreePort();
  const stranger = { hits: 0 };
  const answerHealth = (req: IncomingMessage, res: ServerResponse): void => {
    stranger.hits += 1;
    if (req.url === '/api/health') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ version: 'test', status: 'ok', dsh: 'ready' }));
      return;
    }
    res.statusCode = 404;
    res.end('not found');
  };

  const foreign = createServer(answerHealth);
  await new Promise<void>((resolve) => foreign.listen(occupied, '0.0.0.0', resolve));
  t.after(() => {
    foreign.closeAllConnections();
    foreign.close();
  });

  // (1) A wildcard holder must make the port look taken, or it gets adopted.
  assert.equal(await isPortFree(occupied), false, '0.0.0.0 must be probed too');

  let launchedNonce: string | undefined;
  const manager = fixture.makeManager({
    preferredPort: occupied,
    spawnImpl: ((command: string, args: string[], options: Record<string, unknown>) => {
      launchedNonce = (options.env as NodeJS.ProcessEnv).HLABS_LAUNCH_NONCE;
      return spawn(command, args, options);
    }) as unknown as typeof spawn,
  });
  t.after(async () => manager.stop());

  const status = await manager.start();
  assert.equal(status.state, 'ready');
  assert.notEqual(status.port, occupied, 'that port belongs to a stranger');
  assert.equal(status.portChanged, true);
  // Readiness came from our own child: only it echoes this launch's nonce.
  assert.ok(launchedNonce, 'the launcher must inject a per-launch nonce');
  assert.equal(manager.getHealth()?.nonce, launchedNonce);

  // (2) A stranger can still end up owning the port the manager chose — it was
  // free when the port was picked, and it is the readiness gate that has to
  // refuse its answer. `blackhole` never binds, so every probe is answered by
  // the foreign server, exactly as in the window where our child is dead.
  const gatePort = await findFreePort();
  const latecomer = createServer(answerHealth);
  t.after(() => {
    latecomer.closeAllConnections();
    latecomer.close();
  });
  process.env.FIXTURE_MODE = 'blackhole';
  const gated = fixture.makeManager({
    preferredPort: gatePort,
    healthTimeoutMs: 1_500,
    spawnImpl: ((command: string, args: string[], options: Record<string, unknown>) => {
      latecomer.on('error', () => undefined);
      latecomer.listen(gatePort, '0.0.0.0');
      return spawn(command, args, options);
    }) as unknown as typeof spawn,
  });
  t.after(async () => {
    delete process.env.FIXTURE_MODE;
    await gated.stop();
  });

  await assert.rejects(gated.start(), /未就绪/);
  assert.ok(stranger.hits > 0, 'the foreign server really did answer the probes');
  assert.notEqual(gated.getStatus().state, 'ready');
});

/**
 * Regression: stop() inside the crash-recovery window.
 *
 * `doStart` parks in `waitForSettled` when the first child crashed, and that
 * helper only listens for state events. `doStop` set `stopping` and then
 * awaited the in-flight start, while `stopping` makes the recovery timer,
 * `recover()` and `waitForReady()` all return without emitting anything — so
 * nothing could settle the wait and stop()/restart() stayed stuck for
 * healthTimeoutMs × (maxRestarts + 2): 10 s with this test's numbers, 150 s
 * with the defaults.
 */
test('stop() during crash recovery settles at once instead of waiting out the timeout', async (t) => {
  const fixture = await makeFixture(t);
  process.env.FIXTURE_MODE = 'always-crash';
  const manager = fixture.makeManager({
    preferredPort: await findFreePort(),
    healthTimeoutMs: 2_000,
    maxRestarts: 3,
  });
  t.after(async () => {
    delete process.env.FIXTURE_MODE;
    await manager.stop();
  });

  const starting = manager.start();
  await waitFor(() => manager.getStatus().state === 'restarting');

  const began = Date.now();
  await manager.stop();
  const elapsed = Date.now() - began;
  assert.ok(elapsed < 2_000, `stop() waited ${elapsed} ms for a recovery that cannot happen`);
  assert.equal(manager.getStatus().state, 'stopped');
  await starting.catch(() => undefined);
});

test('a synchronous spawn failure is reported and a later start can recover', async (t) => {
  const fixture = await makeFixture(t);
  let mustFail = true;
  function spawnOnce(...args: Parameters<typeof spawn>) {
    if (mustFail) {
      mustFail = false;
      throw new Error('startup fixture failed to spawn');
    }
    return spawn(...args);
  }
  const manager = fixture.makeManager({
    preferredPort: await findFreePort(),
    spawnImpl: spawnOnce as typeof spawn,
  });
  t.after(() => manager.stop());

  await assert.rejects(manager.start(), /failed to spawn/);
  assert.equal(manager.getStatus().state, 'error');
  assert.match(manager.getStatus().error ?? '', /failed to spawn/);
  assert.equal(manager.getHealth(), null);

  assert.equal((await manager.start()).state, 'ready');
  assert.equal(manager.getHealth()?.version, 'test');
  await manager.stop();
  assert.equal(manager.getHealth(), null);
});

test('reclaim ignores a live process whose command only contains dist/server.js', async (t) => {
  // Identity used to accept any command matching /dist\/server\.js/, so a
  // bystander that merely lived at that relative path was SIGTERM'd.
  const fixture = await makeFixture(t);
  const port = await findFreePort();
  const foreignEntry = path.join(fixture.dir, 'other', 'dist', 'server.js');
  await mkdir(path.dirname(foreignEntry), { recursive: true });
  await writeFile(foreignEntry, FIXTURE, 'utf-8');

  const foreign = spawn(process.execPath, [foreignEntry], {
    env: { ...process.env, PORT: String(port), FIXTURE_MODE: 'ok' },
    stdio: 'ignore',
    detached: true,
  }) as ChildProcess;
  t.after(() => {
    if (foreign.pid && pidAlive(foreign.pid)) {
      try {
        process.kill(-foreign.pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  });
  await waitFor(async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`);
      return response.ok;
    } catch {
      return false;
    }
  });
  assert.ok(foreign.pid);
  const command = execFileSync('ps', ['-p', String(foreign.pid), '-o', 'command='], {
    encoding: 'utf-8',
  });
  assert.match(command, /dist[/\\]server\.js/);
  assert.equal(command.includes(fixture.serverEntry), false);

  await writeFile(path.join(fixture.dir, 'server.pid'), String(foreign.pid), 'utf-8');
  const manager = fixture.makeManager({ preferredPort: port });
  t.after(() => manager.stop());

  const status = await manager.start();
  assert.equal(status.state, 'ready');
  assert.notEqual(status.port, port, 'the bystander kept the preferred port');
  assert.equal(pidAlive(foreign.pid), true, 'reclaim must not kill a foreign dist/server.js');
  const log = await readFile(path.join(fixture.dir, 'test.log'), 'utf-8');
  assert.match(log, /尝试回收旧实例/);
});

test('does not SIGKILL a pid that belongs to someone else after SIGTERM', async (t) => {
  // After the grace period the pid may have been recycled. The harness sweep
  // re-checks the command line before SIGKILL; reclaim must do the same.
  const fixture = await makeFixture(t);
  const port = await findFreePort();
  const blocker = createServer((req, res) => {
    if (req.url === '/api/health') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ version: 'foreign', status: 'ok', dsh: 'ready' }));
      return;
    }
    res.statusCode = 404;
    res.end('no');
  });
  await new Promise<void>((resolve) => blocker.listen(port, '127.0.0.1', resolve));
  t.after(() => {
    blocker.closeAllConnections();
    blocker.close();
  });

  await writeFile(path.join(fixture.dir, 'server.pid'), '424242', 'utf-8');
  let terminated = false;
  const signals: string[] = [];
  const manager = fixture.makeManager({
    preferredPort: port,
    reclaimGraceMs: 200,
    reclaimPidAlive: () => true,
    reclaimPidCommand: async () =>
      terminated
        ? `node ${path.join(fixture.dir, 'unrelated', 'dist', 'server.js')}`
        : `node ${fixture.serverEntry}`,
    reclaimSignal: (_pid, signal) => {
      signals.push(signal);
      if (signal === 'SIGTERM') terminated = true;
    },
  });
  t.after(() => manager.stop());

  const status = await manager.start();
  assert.equal(status.state, 'ready');
  assert.notEqual(status.port, port);
  assert.deepEqual(signals, ['SIGTERM']);
});

test('a pid write that lands after stop() does not recreate the pidfile', async (t) => {
  const fixture = await makeFixture(t);
  const pidFile = path.join(fixture.dir, 'server.pid');
  let late: (() => void) | undefined;
  const gate: { manager?: ServerManager } = {};
  const manager = fixture.makeManager({
    preferredPort: await findFreePort(),
    healthTimeoutMs: 8_000,
    publishPidFile: (commit) => {
      late = commit;
    },
    fetchImpl: (async () => {
      const giveUp = Date.now() + 5_000;
      while (gate.manager?.getStatus().state === 'starting' && Date.now() < giveUp) {
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      return new Response(null, { status: 503 });
    }) as typeof fetch,
  });
  gate.manager = manager;

  const starting = manager.start();
  await waitFor(() => late !== undefined);
  await manager.stop();
  await starting.catch(() => undefined);
  assert.notEqual(manager.getStatus().state, 'ready');
  late?.();

  await assert.rejects(readFile(pidFile, 'utf-8'));
});

test('refuses remote-without-token before the health timeout and rereads .env', async (t) => {
  const fixture = await makeFixture(t);
  const envFile = path.join(fixture.dir, 'user.env');
  await writeFile(envFile, 'HLABS_ALLOW_REMOTE=1\n', 'utf-8');
  const spawned: NodeJS.ProcessEnv[] = [];
  const manager = fixture.makeManager({
    envFile,
    preferredPort: await findFreePort(),
    healthTimeoutMs: 20_000,
    spawnImpl: ((command: string, args: string[], options: { env?: NodeJS.ProcessEnv }) => {
      spawned.push(options.env ?? {});
      return spawn(command, args, options);
    }) as typeof spawn,
  });
  t.after(() => manager.stop());

  const began = Date.now();
  await assert.rejects(manager.start(), /HLABS_ALLOW_REMOTE/);
  const elapsed = Date.now() - began;
  assert.ok(elapsed < 2_000, `start() waited ${elapsed}ms instead of failing before spawn`);
  assert.equal(spawned.length, 0);
  assert.equal(manager.getStatus().state, 'error');

  await writeFile(
    envFile,
    'HLABS_ALLOW_REMOTE=1\nHLABS_TRUST_LOOPBACK=1\nTAVILY_API_KEY=from-second\n',
    'utf-8'
  );
  const status = await manager.start();
  assert.equal(status.state, 'ready');
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0]?.HLABS_ALLOW_REMOTE, '1');
  assert.equal(spawned[0]?.HLABS_TRUST_LOOPBACK, '1');
  assert.equal(spawned[0]?.TAVILY_API_KEY, 'from-second');
});

test('a short agent token fails before spawn and does not spend the restart budget', async (t) => {
  const fixture = await makeFixture(t);
  const envFile = path.join(fixture.dir, 'user.env');
  await writeFile(envFile, 'HLABS_AGENT_TOKEN=too-short\n', 'utf-8');
  let spawns = 0;
  const manager = fixture.makeManager({
    envFile,
    preferredPort: await findFreePort(),
    healthTimeoutMs: 20_000,
    maxRestarts: 3,
    spawnImpl: ((...args: Parameters<typeof spawn>) => {
      spawns += 1;
      return spawn(...args);
    }) as typeof spawn,
  });
  t.after(() => manager.stop());

  const began = Date.now();
  await assert.rejects(manager.start(), /16/);
  assert.ok(Date.now() - began < 2_000);
  assert.equal(spawns, 0);
  assert.equal(manager.getStatus().restarts, 0);
  assert.equal(manager.getStatus().state, 'error');
});

test('start() rejects when stop() overlaps it, and the state is not ready', async (t) => {
  const fixture = await makeFixture(t);
  const gate: { manager?: ServerManager } = {};
  const manager = fixture.makeManager({
    preferredPort: await findFreePort(),
    healthTimeoutMs: 8_000,
    fetchImpl: (async () => {
      const giveUp = Date.now() + 5_000;
      while (gate.manager?.getStatus().state === 'starting' && Date.now() < giveUp) {
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      return new Response(null, { status: 503 });
    }) as typeof fetch,
  });
  gate.manager = manager;

  const starting = manager.start();
  await waitFor(() => manager.getStatus().state === 'starting');
  const stopped = manager.stop();
  await assert.rejects(starting, (err: unknown) => {
    assert.equal(isStartupCancelled(err), true);
    return true;
  });
  await stopped;
  assert.notEqual(manager.getStatus().state, 'ready');
});

test('stop() during restart cancels promptly and a later start still works', async (t) => {
  const fixture = await makeFixture(t);
  process.env.FIXTURE_MODE = 'ignore-sigterm';
  let spawns = 0;
  const manager = fixture.makeManager({
    preferredPort: await findFreePort(),
    healthTimeoutMs: 20_000,
    stopTimeoutMs: 300,
    spawnImpl: ((...args: Parameters<typeof spawn>) => {
      spawns += 1;
      return spawn(...args);
    }) as typeof spawn,
  });
  t.after(async () => {
    delete process.env.FIXTURE_MODE;
    await manager.stop();
  });

  const restarting = manager.restart().catch((err: unknown) => err);
  await waitFor(() => spawns >= 1 && manager.getStatus().state === 'starting');

  const began = Date.now();
  const stopping = manager.stop();
  await assert.rejects(manager.start(), (err: unknown) => isStartupCancelled(err));
  const restartResult = await restarting;
  await stopping;
  assert.ok(Date.now() - began < 4_000);
  assert.equal(manager.getStatus().state, 'stopped');
  if (restartResult instanceof Error) assert.equal(isStartupCancelled(restartResult), true);
  const settledSpawns = spawns;
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(spawns, settledSpawns);

  delete process.env.FIXTURE_MODE;
  assert.equal((await manager.start()).state, 'ready');
  await manager.stop();
});

test('crash recovery moves to a fresh port when the old port is taken meanwhile', async (t) => {
  const fixture = await makeFixture(t);
  const preferred = await findFreePort();
  let currentChild: ChildProcess | undefined;
  const manager = fixture.makeManager({
    preferredPort: preferred,
    healthTimeoutMs: 8_000,
    spawnImpl: ((...args: Parameters<typeof spawn>) => {
      currentChild = spawn(...args);
      return currentChild;
    }) as typeof spawn,
  });
  const blockerHolder: { server?: ReturnType<typeof createServer> } = {};
  t.after(async () => {
    blockerHolder.server?.closeAllConnections();
    blockerHolder.server?.close();
    await manager.stop();
  });

  const first = await manager.start();
  assert.equal(first.port, preferred);
  const oldPid = currentChild?.pid;
  assert.ok(oldPid);
  currentChild?.kill('SIGKILL');
  await waitFor(() => manager.getStatus().state === 'restarting');

  const blocker = createServer((_req, res) => {
    res.end('foreign');
  });
  blockerHolder.server = blocker;
  await new Promise<void>((resolve, reject) => {
    blocker.once('error', reject);
    blocker.listen(preferred, '127.0.0.1', () => resolve());
  });

  await waitFor(() => manager.getStatus().state === 'ready', 8_000);
  const recovered = manager.getStatus();
  assert.notEqual(recovered.port, preferred);
  assert.equal(recovered.portChanged, true);
  assert.equal(recovered.restarts, 1);
});
