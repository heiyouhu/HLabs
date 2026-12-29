import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pidFilePath, reapStaleChild } from '../src/services/dsh/reaper.js';

/**
 * The identity probe is the only thing standing between a recorded pid and a
 * signal. These drive its three answers directly: a host that cannot inspect
 * processes must not lose the anchor (that used to leak the orphan forever),
 * and a recycled pid must be dropped without being signalled.
 */

/** A live stand-in for the harness child. */
async function liveChild(): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
  });
  await new Promise((resolve) => child.once('spawn', resolve));
  assert.ok(child.pid !== undefined);
  return child;
}

/** An isolated home whose pidfile names `pid`, owned by a process that exited. */
async function homeWithRecord(pid: number): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), 'hlabs-reaper-test-'));
  const deadOwner = spawnSync(process.execPath, ['-e', '']).pid;
  assert.ok(deadOwner !== undefined);
  await writeFile(
    pidFilePath(home),
    `${JSON.stringify({ pid, owner: deadOwner, instance: 'test' })}\n`,
    'utf-8'
  );
  return home;
}

/** Poll a predicate until truthy or the deadline passes. */
async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor: condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('an unverifiable pid is left alone and keeps its anchor', async (t) => {
  const child = await liveChild();
  assert.ok(child.pid !== undefined);
  const home = await homeWithRecord(child.pid);
  t.after(() => {
    child.kill('SIGKILL');
    void rm(home, { recursive: true, force: true });
  });

  const outcome = await reapStaleChild(home, '/nonexistent/dsh-bin.js', {
    identify: async () => 'unknown',
  });

  assert.deepEqual(outcome, {});
  assert.equal(child.exitCode, null, 'an unverified pid must not be signalled');
  assert.ok(existsSync(pidFilePath(home)), 'the anchor must survive for a later start');
});

test('a pid that no longer runs the harness is dropped without a signal', async (t) => {
  const child = await liveChild();
  assert.ok(child.pid !== undefined);
  const home = await homeWithRecord(child.pid);
  t.after(() => {
    child.kill('SIGKILL');
    void rm(home, { recursive: true, force: true });
  });

  const outcome = await reapStaleChild(home, '/nonexistent/dsh-bin.js', {
    identify: async () => 'other',
  });

  assert.deepEqual(outcome, {});
  assert.equal(child.exitCode, null, 'a recycled pid must not be signalled');
  assert.equal(existsSync(pidFilePath(home)), false, 'a stale anchor is removed');
});

test('a live owner makes the record foreign: nothing is signalled', async (t) => {
  const child = await liveChild();
  assert.ok(child.pid !== undefined);
  const home = await mkdtemp(path.join(tmpdir(), 'hlabs-reaper-test-'));
  await writeFile(
    pidFilePath(home),
    `${JSON.stringify({ pid: child.pid, owner: process.pid, startedAt: '2026-01-01T00:00:00Z' })}\n`,
    'utf-8'
  );
  t.after(() => {
    child.kill('SIGKILL');
    void rm(home, { recursive: true, force: true });
  });

  const outcome = await reapStaleChild(home, '/nonexistent/dsh-bin.js', {
    identify: async () => 'harness',
  });

  assert.equal(outcome.foreign?.pid, process.pid);
  assert.equal(outcome.foreign?.startedAt, '2026-01-01T00:00:00Z');
  assert.equal(child.exitCode, null, "another instance's harness must not be killed");
  assert.ok(existsSync(pidFilePath(home)), 'the other instance still owns the anchor');
});

test('a missing or torn pidfile is a no-op', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'hlabs-reaper-test-'));
  t.after(() => void rm(home, { recursive: true, force: true }));

  assert.deepEqual(
    await reapStaleChild(home, '/nonexistent/dsh-bin.js', { identify: async () => 'harness' }),
    {}
  );

  await writeFile(pidFilePath(home), '{not json', 'utf-8');
  assert.deepEqual(
    await reapStaleChild(home, '/nonexistent/dsh-bin.js', { identify: async () => 'harness' }),
    {}
  );
});

test('a bare pid written by an older build is still parsed', async (t) => {
  const child = await liveChild();
  assert.ok(child.pid !== undefined);
  const home = await mkdtemp(path.join(tmpdir(), 'hlabs-reaper-test-'));
  await writeFile(pidFilePath(home), `${child.pid}\n`, 'utf-8');
  t.after(() => {
    child.kill('SIGKILL');
    void rm(home, { recursive: true, force: true });
  });

  assert.deepEqual(
    await reapStaleChild(home, '/nonexistent/dsh-bin.js', { identify: async () => 'other' }),
    {}
  );
  assert.equal(existsSync(pidFilePath(home)), false);
});

test('a verified harness is signalled and its anchor cleared after the grace', async (t) => {
  const child = await liveChild();
  assert.ok(child.pid !== undefined);
  const home = await homeWithRecord(child.pid);
  t.after(() => {
    child.kill('SIGKILL');
    void rm(home, { recursive: true, force: true });
  });
  const exited = new Promise((resolve) => child.once('exit', resolve));

  assert.deepEqual(
    await reapStaleChild(home, '/nonexistent/dsh-bin.js', {
      identify: async () => 'harness',
      sigkillDelayMs: 20,
    }),
    {}
  );
  await exited;
  assert.notEqual(child.signalCode, null, 'the stale child must have been terminated');
  // The anchor outlives the signal (a shutdown that is itself killed must stay
  // reapable) and is dropped once the escalation timer has run.
  await waitFor(() => !existsSync(pidFilePath(home)), 1_000);
});

test('the real identity probe never signals a pid it cannot classify', async (t) => {
  // No injected identity: this exercises ps, the /proc fallback and the
  // "unverifiable" answer. A plain node process is either 'other' (ps works)
  // or 'unknown' (ps denied, no /proc) — never 'harness', so nothing may be
  // signalled either way.
  const child = await liveChild();
  assert.ok(child.pid !== undefined);
  const home = await homeWithRecord(child.pid);
  t.after(() => {
    child.kill('SIGKILL');
    void rm(home, { recursive: true, force: true });
  });

  const outcome = await reapStaleChild(home, '/nonexistent/dsh-bin.js');

  assert.deepEqual(outcome, {});
  assert.equal(child.exitCode, null, 'an unclassified pid must not be signalled');
});
