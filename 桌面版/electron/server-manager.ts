import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { readFile, unlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { parseEnvFile } from './env-file';
import type { FileLogger } from './logger';
import type { RuntimePaths } from './paths';

const execFileAsync = promisify(execFile);

export type ServerState = 'idle' | 'starting' | 'ready' | 'restarting' | 'error' | 'stopped';

export interface ServerStatus {
  state: ServerState;
  port: number;
  baseUrl: string;
  /** True when the preferred port was taken and a different one was chosen. */
  portChanged: boolean;
  restarts: number;
  error?: string;
}

export interface ServerManagerOptions {
  paths: RuntimePaths;
  logger: FileLogger;
  /** Electron userData directory; hosts server.pid and the optional .env. */
  dataDir: string;
  dshHome: string;
  /** Writable default project offered to the harness workspace picker. */
  defaultWorkspace: string;
  /** Port to try first; `undefined` on a fresh install means the built-in default. */
  preferredPort?: number;
  /**
   * Re-read the stored preference every time a port is chosen.
   *
   * The shell writes the preference file and immediately calls `restart()`, so a
   * value captured in the constructor would make that restart use the port the
   * app booted with instead of the one the user just pinned. Reading is all this
   * does: a fallback port is still never written back (see `choosePort`).
   */
  preferredPortProvider?: () => number | undefined;
  envFile?: string;
  spawnImpl?: typeof spawn;
  fetchImpl?: typeof fetch;
  healthTimeoutMs?: number;
  stopTimeoutMs?: number;
  maxRestarts?: number;
  restartWindowMs?: number;
  now?: () => number;
  /**
   * Receives the pidfile commit immediately after `spawn` returns.
   * The default runs it synchronously (temp file, then rename). A test can
   * hold the callback and call it after `stop()` to prove a stale generation
   * does not recreate the pidfile.
   */
  publishPidFile?: (commit: () => void) => void;
  /** How long reclaim waits after SIGTERM before it considers SIGKILL. */
  reclaimGraceMs?: number;
  /** Test seams for stale-server reclaim. Production uses `ps` and real signals. */
  reclaimPidAlive?: (pid: number) => boolean;
  reclaimPidCommand?: (pid: number) => Promise<string>;
  reclaimSignal?: (pid: number, signal: NodeJS.Signals) => void;
}

// Leave 3001 available to the standalone web app, even when desktop starts first.
const DEFAULT_PORT = 3002;
const MIN_AGENT_TOKEN_LENGTH = 16;

/** `start()` rejects with this when `stop()` wins the race. It is not a launch failure. */
export function isStartupCancelled(err: unknown): boolean {
  return err instanceof Error && err.name === 'StartupCancelledError';
}

function startupCancelled(): Error {
  const error = new Error('服务启动已取消');
  error.name = 'StartupCancelledError';
  return error;
}

/** A bad `.env` (short token, remote without a bearer). Must not spend the restart budget. */
class ServerConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ServerConfigError';
  }
}
const DEFAULT_HEALTH_TIMEOUT_MS = 30_000;
const DEFAULT_STOP_TIMEOUT_MS = 8_000;
const DEFAULT_MAX_RESTARTS = 3;
const DEFAULT_RESTART_WINDOW_MS = 5 * 60_000;
const HEALTH_POLL_INTERVAL_MS = 250;

export interface HealthPayload {
  version?: string;
  status?: string;
  dsh?: string;
  /** Echoed by our own child only; a stranger's HLabs-shaped payload has none. */
  nonce?: string;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Can this port be bound right now?
 *
 * The wildcard is probed next to the loopback address: macOS grants
 * `127.0.0.1` even while another process holds `0.0.0.0` (measured), so a
 * loopback-only probe calls a port free that somebody else already serves on —
 * and that stranger is the one answering whenever our own child is not bound.
 */
export async function isPortFree(port: number, host = '127.0.0.1'): Promise<boolean> {
  const addresses = host === '0.0.0.0' ? [host] : [host, '0.0.0.0'];
  for (const address of addresses) {
    if (!(await canBind(port, address))) return false;
  }
  return true;
}

function canBind(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.unref();
    probe.once('error', () => resolve(false));
    probe.listen({ port, host, exclusive: true }, () => {
      probe.close(() => resolve(true));
    });
  });
}

/** Pick an OS-assigned free loopback port. */
export function findFreePort(host = '127.0.0.1'): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.unref();
    probe.once('error', reject);
    probe.listen({ port: 0, host }, () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => (port > 0 ? resolve(port) : reject(new Error('no free port'))));
    });
  });
}

/** Probe the HLabs health endpoint; returns the payload only for a ready app. */
export async function probeHealth(
  port: number,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 1_500,
  /**
   * Bearer to present. `/api/health` is behind `agentAuth`, and with
   * `HLABS_ALLOW_REMOTE=1` (and no `HLABS_TRUST_LOOPBACK=1`) even a loopback
   * request needs the token — without it the probe 401s and the shell reports
   * "server not ready" for a server that is running perfectly.
   */
  token?: string
): Promise<HealthPayload | null> {
  try {
    const response = await fetchImpl(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(timeoutMs),
      ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
    });
    if (!response.ok) return null;
    const data = (await response.json()) as HealthPayload | null;
    if (data && data.status === 'ok' && typeof data.version === 'string') return data;
    return null;
  } catch {
    return null;
  }
}

async function pidCommand(pid: number): Promise<string> {
  try {
    const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', 'command=']);
    return stdout;
  } catch {
    return '';
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * What a dsh pidfile says. The web app writes a JSON record (pid + the owner
 * HLabs server pid, so a live instance's harness is never reaped by a
 * sibling); older builds wrote a bare pid. Parsing must accept both —
 * `parseInt` on the JSON form yields NaN, which made the stale-harness sweep
 * delete the anchor and leave the orphaned harness running.
 */
function parseDshPidRecord(raw: string): { pid: number; owner?: number } | undefined {
  const text = raw.trim();
  if (/^\d+$/.test(text)) return { pid: Number.parseInt(text, 10) };
  try {
    const parsed = JSON.parse(text) as { pid?: unknown; owner?: unknown };
    if (typeof parsed.pid !== 'number' || !Number.isInteger(parsed.pid) || parsed.pid <= 0) {
      return undefined;
    }
    return {
      pid: parsed.pid,
      ...(typeof parsed.owner === 'number' && parsed.owner > 0 && { owner: parsed.owner }),
    };
  } catch {
    return undefined; // torn write or foreign content — nothing to act on
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // not a group leader (or already gone) — fall through to the bare pid
    }
  }
  try {
    process.kill(pid, signal);
  } catch {
    // already gone
  }
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const onExit = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      child.removeListener('exit', onExit);
      resolve(false);
    }, timeoutMs);
    child.once('exit', onExit);
  });
}

/**
 * Owns the bundled Node/Express child process: stable port selection, spawn,
 * health-gated readiness, bounded crash recovery, and group-kill shutdown
 * (including a stray-harness sweep via the dsh pidfile).
 */
export class ServerManager extends EventEmitter {
  private readonly paths: RuntimePaths;
  private readonly logger: FileLogger;
  private readonly dataDir: string;
  private readonly dshHome: string;
  private readonly defaultWorkspace: string;
  private readonly preferredPort: number;
  private readonly preferredPortProvider: (() => number | undefined) | undefined;
  private readonly envFile: string | undefined;
  private userEnv: Record<string, string>;
  private readonly spawnImpl: typeof spawn;
  private readonly fetchImpl: typeof fetch;
  private readonly healthTimeoutMs: number;
  private readonly stopTimeoutMs: number;
  private readonly maxRestarts: number;
  private readonly restartWindowMs: number;
  private readonly now: () => number;
  private readonly publishPidFile: (commit: () => void) => void;
  private readonly reclaimGraceMs: number;
  private readonly reclaimPidAlive: ((pid: number) => boolean) | undefined;
  private readonly reclaimPidCommand: ((pid: number) => Promise<string>) | undefined;
  private readonly reclaimSignal: ((pid: number, signal: NodeJS.Signals) => void) | undefined;

  private child: ChildProcess | null = null;
  private state: ServerState = 'idle';
  private port = 0;
  private portChangedFlag = false;
  private error: string | undefined;
  private health: HealthPayload | null = null;
  private restartTimes: number[] = [];
  private restartTimer: NodeJS.Timeout | null = null;
  private stopping = false;
  private generation = 0;
  private stopEpoch = 0;
  private pendingStops = 0;
  /** Fresh per spawn; the child must echo it back before readiness counts. */
  private launchNonce = '';
  private startPromise: Promise<ServerStatus> | null = null;
  /**
   * Tail of the lifecycle queue. `restart()` is reachable from three places at
   * once (the port dialog, the restart menu item, and the double-⌘Q path), and
   * two overlapping stop+start pairs would otherwise interleave: the second
   * stop could land between the first pair's stop and start, so the first
   * start's child is what gets killed and the app ends up in `error`.
   */
  private lifecycle: Promise<unknown> = Promise.resolve();

  constructor(options: ServerManagerOptions) {
    super();
    this.paths = options.paths;
    this.logger = options.logger;
    this.dataDir = options.dataDir;
    this.dshHome = options.dshHome;
    this.defaultWorkspace = options.defaultWorkspace;
    this.preferredPort = options.preferredPort ?? DEFAULT_PORT;
    this.preferredPortProvider = options.preferredPortProvider;
    this.spawnImpl = options.spawnImpl ?? spawn;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.healthTimeoutMs = options.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
    this.stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
    this.maxRestarts = options.maxRestarts ?? DEFAULT_MAX_RESTARTS;
    this.restartWindowMs = options.restartWindowMs ?? DEFAULT_RESTART_WINDOW_MS;
    this.now = options.now ?? Date.now;
    this.envFile = options.envFile;
    this.publishPidFile = options.publishPidFile ?? ((commit) => commit());
    this.reclaimGraceMs = options.reclaimGraceMs ?? 2_500;
    this.reclaimPidAlive = options.reclaimPidAlive;
    this.reclaimPidCommand = options.reclaimPidCommand;
    this.reclaimSignal = options.reclaimSignal;
    this.userEnv = this.loadUserEnv(options.envFile);
  }

  private loadUserEnv(envFile: string | undefined): Record<string, string> {
    if (!envFile) return {};
    try {
      const parsed = parseEnvFile(readFileSync(envFile, 'utf-8'));
      this.logger?.info(`已加载用户配置 ${envFile}（${Object.keys(parsed).length} 项）`);
      return parsed;
    } catch {
      return {};
    }
  }

  getStatus(): ServerStatus {
    return {
      state: this.state,
      port: this.port,
      baseUrl: this.baseUrl(),
      portChanged: this.portChangedFlag,
      restarts: this.restartTimes.length,
      ...(this.error !== undefined && { error: this.error }),
    };
  }

  baseUrl(): string {
    const port = this.port || this.currentPreferredPort();
    return `http://127.0.0.1:${port}`;
  }

  /** The saved preference or the dedicated desktop default. */
  getPreferredPort(): number {
    return this.currentPreferredPort();
  }

  private currentPreferredPort(): number {
    return this.preferredPortProvider?.() ?? this.preferredPort;
  }

  getHealth(): HealthPayload | null {
    return this.health;
  }

  /** Start the server and resolve once /api/health answers. Idempotent. */
  start(): Promise<ServerStatus> {
    if (this.stopping) return Promise.reject(startupCancelled());
    if (this.state === 'ready') return Promise.resolve(this.getStatus());
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.doStart().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async doStart(): Promise<ServerStatus> {
    this.stopping = false;
    this.error = undefined;
    this.userEnv = this.loadUserEnv(this.envFile);
    this.setState('starting');
    try {
      const { port, changed } = await this.choosePort();
      // Shutdown may have started while port probing was in flight. Reject
      // instead of handing back a status that looks like a finished launch —
      // the shell creates the main window when start() resolves.
      if (this.stopping) throw startupCancelled();
      this.port = port;
      this.portChangedFlag = changed;
      this.spawnServer();
      await this.waitForReady();
    } catch (err) {
      if (this.stopping) {
        await this.killServer();
        throw startupCancelled();
      }
      if (err instanceof ServerConfigError) {
        await this.killServer();
        this.setState('error', err.message);
        throw err;
      }
      // A crash right after spawn already scheduled a bounded recovery; wait
      // for it instead of failing the launch (only exhaustion is terminal).
      if (this.state === 'restarting') {
        try {
          await this.waitForSettled(this.healthTimeoutMs * (this.maxRestarts + 2));
        } catch (settleErr) {
          if (this.stopping) {
            await this.killServer();
            throw startupCancelled();
          }
          throw settleErr;
        }
        if (this.stopping) {
          await this.killServer();
          throw startupCancelled();
        }
        return this.getStatus();
      }
      await this.killServer();
      const message = err instanceof Error ? err.message : String(err);
      this.setState('error', message);
      throw err;
    }
    // A stop() that landed while we were starting has already claimed the
    // shutdown. Publishing `ready` here would hand the app a server that stop()
    // has finished cleaning up after, so retire this child and reject.
    if (this.stopping) {
      await this.killServer();
      throw startupCancelled();
    }
    this.setState('ready');
    return this.getStatus();
  }

  /** Resolve on 'ready', reject on 'error'/'stopped' or after the timeout. */
  private waitForSettled(timeoutMs: number): Promise<void> {
    if (this.state === 'ready') return Promise.resolve();
    if (this.state === 'error') return Promise.reject(new Error(this.error ?? '服务不可用'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(this.error ?? '等待服务恢复超时'));
      }, timeoutMs);
      const onState = (status: ServerStatus): void => {
        if (status.state === 'ready') {
          cleanup();
          resolve();
        } else if (status.state === 'error' || status.state === 'stopped') {
          cleanup();
          reject(new Error(status.error ?? '服务不可用'));
        }
      };
      const cleanup = (): void => {
        clearTimeout(timer);
        this.removeListener('state', onState);
      };
      this.on('state', onState);
    });
  }

  private setState(state: ServerState, error?: string): void {
    this.state = state;
    this.error = error;
    if (state !== 'ready') this.health = null;
    this.emit('state', this.getStatus());
  }

  /**
   * Prefer the persisted/default port so the browser origin (and therefore
   * IndexedDB) stays stable across launches. A port held by a stale HLabs
   * server is reclaimed via its pidfile; otherwise try the desktop default
   * and finally a free OS-assigned port.
   */
  private async choosePort(): Promise<{ port: number; changed: boolean }> {
    const preferred = this.currentPreferredPort();
    if (await isPortFree(preferred)) return { port: preferred, changed: false };

    const health = await probeHealth(preferred, this.fetchImpl, undefined, this.probeToken());
    if (health) {
      this.logger.warn(`端口 ${preferred} 上已有 HLabs 服务响应，尝试回收旧实例`);
      const reclaimed = await this.reclaimStaleServer();
      if (reclaimed && (await isPortFree(preferred))) {
        return { port: preferred, changed: false };
      }
      this.logger.warn(`端口 ${preferred} 被另一个 HLabs 实例占用，改用新端口`);
    } else {
      this.logger.warn(`端口 ${preferred} 已被其他程序占用，改用新端口`);
    }
    // A legacy preference may still point at the web port. Prefer a stable
    // desktop origin over a new IndexedDB partition on every restart.
    const free =
      preferred !== DEFAULT_PORT && (await isPortFree(DEFAULT_PORT))
        ? DEFAULT_PORT
        : await findFreePort();
    this.logger.info(`本次使用备用端口 ${free}，保留首选端口 ${preferred}`);
    return { port: free, changed: true };
  }

  private pidFile(): string {
    return path.join(this.dataDir, 'server.pid');
  }

  /** Kill a server recorded in our pidfile (a previous run that never cleaned up). */
  private async reclaimStaleServer(): Promise<boolean> {
    let pid: number;
    try {
      pid = Number.parseInt((await readFile(this.pidFile(), 'utf-8')).trim(), 10);
    } catch {
      return false;
    }
    if (!Number.isInteger(pid) || pid <= 0 || !this.reclaimAlive(pid)) return false;
    // The command line must contain this app's own entry. A stranger whose
    // argv merely mentions `dist/server.js` is not ours to kill.
    if (!(await this.isOurServerProcess(pid))) return false;
    this.logger.warn(`回收残留服务进程 pid ${pid}`);
    this.signalReclaim(pid, 'SIGTERM');
    const deadline = this.now() + this.reclaimGraceMs;
    while (this.now() < deadline) {
      if (!this.reclaimAlive(pid)) return true;
      await delay(100);
    }
    // Pids are recycled. Re-check identity before SIGKILL, same as the harness
    // sweep: after the grace period this number may belong to somebody else.
    if (this.reclaimAlive(pid) && (await this.isOurServerProcess(pid))) {
      this.signalReclaim(pid, 'SIGKILL');
      await delay(200);
    }
    return !this.reclaimAlive(pid);
  }

  private reclaimAlive(pid: number): boolean {
    return this.reclaimPidAlive ? this.reclaimPidAlive(pid) : pidAlive(pid);
  }

  private async reclaimCommand(pid: number): Promise<string> {
    return this.reclaimPidCommand ? this.reclaimPidCommand(pid) : pidCommand(pid);
  }

  private signalReclaim(pid: number, signal: NodeJS.Signals): void {
    if (this.reclaimSignal) {
      this.reclaimSignal(pid, signal);
      return;
    }
    signalGroup(pid, signal);
  }

  /** True only when `pid`'s command line contains this application's server entry. */
  private async isOurServerProcess(pid: number): Promise<boolean> {
    const command = (await this.reclaimCommand(pid)).trim();
    if (!command) return false;
    return command.includes(this.paths.serverEntry);
  }

  /**
   * Bearer to send with health probes.
   *
   * A user who follows the README and writes `HLABS_ALLOW_REMOTE=1` into
   * `~/Library/Application Support/HLabs/.env` makes the server demand a bearer
   * even for loopback requests (`agentAuth`: allowRemote && !trustLoopback), so
   * every probe 401s and the app reports "server not ready" while the server is
   * perfectly healthy. Sending the configured token fixes that; when the user
   * let the server generate one we cannot know it, which is why
   * `assertRunnableConfig` refuses that combination before spawn instead of
   * waiting out the health timeout.
   */
  private probeToken(): string | undefined {
    const token = String(
      this.userEnv.HLABS_AGENT_TOKEN || process.env.HLABS_AGENT_TOKEN || ''
    ).trim();
    return token || undefined;
  }

  private buildEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith('HLABS_')) delete env[key];
    }
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.NODE_OPTIONS;
    Object.assign(env, this.userEnv);
    env.NODE_ENV = 'production';
    env.HOST = '127.0.0.1';
    env.PORT = String(this.port);
    if (!env.LOG_LEVEL) env.LOG_LEVEL = 'info';
    env.HLABS_DSH_HOME = this.dshHome;
    env.HLABS_DSH_BIN = this.paths.dshBin;
    env.HLABS_DEFAULT_WORKSPACE = this.defaultWorkspace;
    // Shared Chat-data store (conversations/settings/memories/KB) so the web
    // app pointed at the same directory sees the same dataset.
    env.HLABS_DATA_HOME = path.join(this.dataDir, 'data');
    // Per-launch token, echoed by /api/health and required before readiness
    // counts: a stranger's HLabs-shaped answer on the same port must never stand
    // in for the child we spawned.
    env.HLABS_LAUNCH_NONCE = this.launchNonce;
    if (path.isAbsolute(this.paths.nodeBin)) {
      env.HLABS_NODE_BIN = this.paths.nodeBin;
      env.PATH = `${path.dirname(this.paths.nodeBin)}${path.delimiter}${env.PATH ?? ''}`;
    }
    return env;
  }

  /**
   * Refuse combinations the web server would 401 or exit(1) on.
   *
   * Thrown before spawn so the shell does not sit in the health poll, and so a
   * short token (the server treats that as fatal) is not counted as a crash.
   */
  private assertRunnableConfig(env: NodeJS.ProcessEnv): void {
    const token = String(env.HLABS_AGENT_TOKEN ?? '').trim();
    if (token && token.length < MIN_AGENT_TOKEN_LENGTH) {
      const message =
        `HLABS_AGENT_TOKEN 至少需要 ${MIN_AGENT_TOKEN_LENGTH} 个字符（当前 ${token.length} 个）。` +
        '这是配置错误，不会计入崩溃重启。';
      this.logger.error(message);
      throw new ServerConfigError(message);
    }
    if (env.HLABS_ALLOW_REMOTE === '1' && !token && env.HLABS_TRUST_LOOPBACK !== '1') {
      const message =
        'HLABS_ALLOW_REMOTE=1 需要同时设置 HLABS_AGENT_TOKEN 或 HLABS_TRUST_LOOPBACK=1：' +
        '否则服务器会要求 loopback 请求也带 bearer，桌面端界面与探活都会被 401 拒绝。' +
        '桌面版通常不需要 HLABS_ALLOW_REMOTE（它是给网页版远程部署用的）。';
      this.logger.error(message);
      throw new ServerConfigError(message);
    }
  }

  private spawnServer(): void {
    // The file can change between launches (and between a failed start and the
    // retry). Read it here, not from the constructor snapshot.
    this.userEnv = this.loadUserEnv(this.envFile);
    this.launchNonce = randomUUID();
    const env = this.buildEnv();
    this.assertRunnableConfig(env);
    this.logger.info(
      `启动本地服务：${this.paths.nodeBin} ${this.paths.serverEntry}（端口 ${this.port}）`
    );
    const generation = this.generation;
    const child = this.spawnImpl(this.paths.nodeBin, [this.paths.serverEntry], {
      cwd: this.paths.serverCwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    this.child = child;
    // Synchronous, as soon as spawn returns. `stop()` bumps `generation`; a
    // commit captured for this generation then becomes a no-op.
    this.publishPidFile(() => this.writePidFile(child.pid, generation));

    this.pipeLines(child.stdout, 'stdout');
    this.pipeLines(child.stderr, 'stderr');
    child.on('error', (err) => {
      this.logger.error(`服务进程 error：${err.message}`);
      this.handleExit(child, `spawn error: ${err.message}`);
    });
    child.on('exit', (code, signal) => {
      this.handleExit(child, signal ? `signal ${signal}` : `exit code ${code}`);
    });
  }

  /**
   * Publish `pid` only while this spawn's generation is still current.
   * Write a temp file and rename it so readers never see a torn pid. `stop()`
   * increments `generation` first; a commit that resumes after that bails out
   * and leaves the pidfile absent.
   */
  private writePidFile(pid: number | undefined, generation: number): void {
    if (!pid || pid <= 0) return;
    if (generation !== this.generation || this.stopping) return;
    const file = this.pidFile();
    const tmp = `${file}.${generation}.tmp`;
    try {
      mkdirSync(this.dataDir, { recursive: true });
      if (generation !== this.generation || this.stopping) return;
      writeFileSync(tmp, String(pid), { encoding: 'utf-8', mode: 0o600 });
      if (generation !== this.generation || this.stopping) {
        unlinkSync(tmp);
        return;
      }
      renameSync(tmp, file);
      if (generation !== this.generation || this.stopping) unlinkSync(file);
    } catch {
      try {
        unlinkSync(tmp);
      } catch {
        // already gone
      }
    }
  }

  private pipeLines(stream: NodeJS.ReadableStream | null, source: 'stdout' | 'stderr'): void {
    if (!stream) return;
    let buffer = '';
    stream.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf-8');
      let newline: number;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline).trimEnd();
        buffer = buffer.slice(newline + 1);
        if (line) this.logger.write(`[server:${source}] ${line}`);
      }
      if (buffer.length > 64 * 1024) buffer = buffer.slice(-64 * 1024);
    });
  }

  /**
   * Poll until OUR child answers /api/health.
   *
   * The port alone proves nothing. macOS lets a wildcard holder coexist with
   * our loopback bind, and while our child is not bound yet — the startup
   * window, or the gap after a crash — every probe is answered by that other
   * server. An HLabs-shaped reply used to be enough, so the shell adopted a
   * stranger's server (different data directory and harness) and loaded its UI.
   * The payload must carry this launch's nonce, and the child must still be
   * ours to have produced it.
   */
  private async waitForReady(): Promise<void> {
    const deadline = this.now() + this.healthTimeoutMs;
    let strangerLogged = false;
    while (this.now() < deadline) {
      if (this.stopping) throw startupCancelled();
      if (this.state !== 'starting') {
        throw new Error(this.error ?? '服务进程提前退出');
      }
      const health = await probeHealth(this.port, this.fetchImpl, undefined, this.probeToken());
      if (this.stopping) throw startupCancelled();
      if (health && this.child && health.nonce === this.launchNonce) {
        this.health = health;
        this.logger.info(
          `本地服务就绪：v${health.version ?? '?'}（端口 ${this.port}，harness ${health.dsh ?? '?'}）`
        );
        return;
      }
      // A healthy HLabs answer that is not our child's is worth naming once:
      // it is either another instance or a server built before the nonce
      // existed, and a bare "未就绪" timeout would not say which.
      if (health && !strangerLogged) {
        strangerLogged = true;
        this.logger.warn(
          `端口 ${this.port} 上响应的是另一个 HLabs 服务（nonce 不匹配），继续等待本次启动的子进程`
        );
      }
      await delay(HEALTH_POLL_INTERVAL_MS);
    }
    throw new Error(
      `服务在 ${Math.round(this.healthTimeoutMs / 1_000)}s 内未就绪；最近日志：\n${this.logger.tailText()}`
    );
  }

  private handleExit(child: ChildProcess, reason: string): void {
    if (this.child !== child) return;
    this.child = null;
    if (this.stopping) {
      this.setState('stopped');
      return;
    }
    this.logger.warn(`服务进程退出（${reason}）`);
    this.scheduleRecovery(reason);
  }

  private scheduleRecovery(reason: string): void {
    const now = this.now();
    this.restartTimes = this.restartTimes.filter((at) => now - at < this.restartWindowMs);
    if (this.restartTimes.length >= this.maxRestarts) {
      this.setState('error', `服务反复退出（${reason}），已停止自动重启；请查看日志后手动重启服务`);
      return;
    }
    this.restartTimes.push(now);
    const attempt = this.restartTimes.length;
    const backoffMs = Math.min(500 * 2 ** attempt, 5_000);
    this.logger.warn(`将在 ${(backoffMs / 1_000).toFixed(1)}s 后自动重启服务（第 ${attempt} 次）`);
    this.setState('restarting');
    const generation = ++this.generation;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.stopping || generation !== this.generation) return;
      void this.recover(generation);
    }, backoffMs);
    this.restartTimer.unref?.();
  }

  private async recover(generation: number): Promise<void> {
    if (this.stopping || generation !== this.generation) return;
    this.setState('starting');
    try {
      if (!(await isPortFree(this.port))) {
        const replacement = await findFreePort();
        if (this.stopping || generation !== this.generation) return;
        this.logger.warn(`端口 ${this.port} 在自动恢复时已不可用，改用空闲端口 ${replacement}`);
        this.port = replacement;
        this.portChangedFlag = this.port !== this.currentPreferredPort();
      }
      if (this.stopping || generation !== this.generation) return;
      this.spawnServer();
      await this.waitForReady();
      if (this.stopping || generation !== this.generation) return;
      this.logger.info('服务已自动重启并就绪');
      this.setState('ready');
    } catch (err) {
      if (this.stopping || generation !== this.generation) return;
      if (err instanceof ServerConfigError) {
        await this.killServer();
        if (this.stopping || generation !== this.generation) return;
        this.setState('error', err.message);
        return;
      }
      if (this.state === 'starting') {
        // Health timeout with a live child (or spawn failure): clean up and
        // count this attempt against the restart budget. A config error is
        // handled above and must not be counted.
        await this.killServer();
        if (this.stopping || generation !== this.generation) return;
        this.scheduleRecovery(err instanceof Error ? err.message : String(err));
      }
    }
  }

  /** Graceful shutdown; safe to call repeatedly. Cancellation starts synchronously. */
  stop(): Promise<void> {
    this.stopEpoch++;
    this.pendingStops++;
    this.beginStop();
    return this.serialize(async () => {
      try {
        await this.doStop();
      } finally {
        this.pendingStops--;
        if (this.pendingStops === 0 && this.state === 'stopped') this.stopping = false;
      }
    });
  }

  private beginStop(): void {
    this.stopping = true;
    this.generation++;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.state !== 'stopped') this.setState('stopped');
  }

  /**
   * The actual shutdown. Kept separate from `stop()` so the serialized
   * `restart()` can call it without re-entering the queue (which would
   * deadlock waiting on itself).
   */
  private async doStop(): Promise<void> {
    const managedPid = this.child?.pid;
    this.beginStop();

    const inFlight = this.startPromise;
    if (inFlight) await inFlight.catch(() => undefined);

    await this.killServer();
    await this.killStaleDsh(managedPid);
    await unlink(this.pidFile()).catch(() => undefined);
    if (this.pendingStops === 0) this.stopping = false;
    if (this.state !== 'stopped') this.setState('stopped');
  }

  /** Stop and start again on the same (persisted) port. */
  restart(): Promise<ServerStatus> {
    const stopEpochAtCall = this.stopEpoch;
    return this.serialize(async () => {
      await this.doStop();
      if (stopEpochAtCall !== this.stopEpoch) return this.getStatus();
      return this.start();
    });
  }

  /**
   * Run `operation` after every previously queued lifecycle operation, so
   * stop/start pairs never interleave. Rejections propagate to the caller but
   * do not poison the queue for later callers.
   */
  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.lifecycle.then(operation, operation);
    this.lifecycle = run.catch(() => undefined);
    return run;
  }

  private async killServer(): Promise<void> {
    const child = this.child;
    this.child = null;
    if (!child) return;
    if (child.exitCode !== null || child.signalCode !== null) return;
    if (!child.pid) {
      try {
        child.kill('SIGKILL');
      } catch {
        // already gone
      }
      return;
    }
    signalGroup(child.pid, 'SIGTERM');
    const exited = await waitForExit(child, this.stopTimeoutMs);
    if (!exited) {
      this.logger.warn('服务进程未在宽限期内退出，强制结束');
      signalGroup(child.pid, 'SIGKILL');
      if (!(await waitForExit(child, 1_500))) {
        this.logger.error(`服务进程 ${child.pid} 在 SIGKILL 后仍未确认退出`);
      }
    }
  }

  /**
   * The server's own shutdown stops the harness, but a SIGKILLed server can
   * leave it behind — sweep the dsh pidfile as a final guarantee.
   */
  private async killStaleDsh(managedPid?: number): Promise<void> {
    const pidFile = path.join(this.dshHome, 'hlabs-dsh.pid');
    let record: { pid: number; owner?: number } | undefined;
    try {
      record = parseDshPidRecord(await readFile(pidFile, 'utf-8'));
    } catch {
      return; // no pidfile — nothing recorded
    }
    if (record === undefined) {
      // No live process can ever be behind an unparseable anchor: drop it so
      // later sweeps stop re-reading content that means nothing.
      await unlink(pidFile).catch(() => undefined);
      return;
    }
    if (record.owner !== undefined && record.owner !== managedPid && pidAlive(record.owner)) {
      // The HLabs instance that spawned this harness is still running — the
      // documented shared-`dsh-home` setup. Its harness is not ours to kill,
      // and deleting the anchor would leave its harness unadopted by anyone.
      this.logger.warn(
        `dsh pidfile 属于仍在运行的 HLabs 实例（pid ${record.owner}），不回收其 Harness`
      );
      return;
    }
    const pid = record.pid;
    if (!pidAlive(pid)) {
      // No live process behind the anchor: drop it so later sweeps stop
      // re-reading a pid that now means nothing (or, worse, gets recycled).
      await unlink(pidFile).catch(() => undefined);
      return;
    }
    if (!(await this.isHlabsDshProcess(pid))) {
      this.logger.warn(`dsh pidfile 指向 pid ${pid}，但它不是 HLabs 的 Harness，已忽略`);
      await unlink(pidFile).catch(() => undefined);
      return;
    }
    this.logger.warn(`清理残留 Harness 子进程 pid ${pid}`);
    signalGroup(pid, 'SIGTERM');
    const deadline = this.now() + 2_000;
    while (this.now() < deadline) {
      if (!pidAlive(pid)) break;
      await delay(100);
    }
    // Re-verify identity before escalating. Pids are recycled, and after a ~2 s
    // wait this number may belong to somebody else entirely — SIGKILL on a
    // process GROUP is not something the victim can recover from.
    if (pidAlive(pid) && (await this.isHlabsDshProcess(pid))) {
      signalGroup(pid, 'SIGKILL');
      await delay(200);
    }
    await unlink(pidFile).catch(() => undefined);
  }

  /**
   * True only when `pid` is the embedded harness.
   *
   * The check used to be `command.includes('bin.js')`, so ANY node process whose
   * command line merely contained that substring — `node ./my-bin.js`, or even
   * an unrelated argument — satisfied it and then had its whole process group
   * SIGTERM/SIGKILLed. Compare against the real entry point instead, and demand
   * the harness's own `web` subcommand when the packaged path is unknown.
   */
  private async isHlabsDshProcess(pid: number): Promise<boolean> {
    const command = (await pidCommand(pid)).trim();
    if (!command) return false;
    const bin = this.paths.dshBin;
    if (bin && command.includes(bin)) return true;
    // Anchored fallback: a `bin.js` path component followed by the `web`
    // subcommand, plus evidence this is the harness (its own cli/apps path).
    return /(^|[\s/])bin\.js\s+web(\s|$)/.test(command) && /dsh|deepseek/i.test(command);
  }
}
