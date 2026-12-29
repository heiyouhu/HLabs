const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const tick = () => new Promise((r) => setImmediate(r));

test('Jarvis releases cancelled warm-ups and recovers in place without relaunching chat', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hlabs-recovery-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const filename = require.resolve('../桌面版/assets/fusion/host.cjs');
  const local = createRequire(filename);
  const handlers = {};
  const processes = [];
  const leases = [];
  let panel;
  const electron = {
    app: Object.assign(new EventEmitter(), { isPackaged: true }),
    Menu: { getApplicationMenu: () => null },
    ipcMain: {
      handle(channel, handler) {
        handlers[channel] = handler;
      },
    },
    BrowserWindow: class extends EventEmitter {
      constructor() {
        super();
        panel = this;
        this.webContents = Object.assign(new EventEmitter(), {
          mainFrame: {},
          setWindowOpenHandler() {},
          send() {},
        });
      }
      isDestroyed() {
        return false;
      }
      loadFile(file) {
        this.webContents.mainFrame.url = pathToFileURL(file).href;
      }
    },
  };
  const spawn = () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      exitCode: null,
      kill() {
        this.exitCode = 0;
        this.emit('exit');
      },
    });
    processes.push(child);
    return child;
  };
  const mod = {};
  vm.runInNewContext(
    fs.readFileSync(filename, 'utf8'),
    {
      module: mod,
      process: { argv: [], env: {} },
      __dirname: path.dirname(filename),
      setInterval,
      clearInterval,
      setTimeout,
      AbortSignal,
      URL,
      require: (id) =>
        id === 'electron' ? electron : id === 'node:child_process' ? { spawn } : local(id),
      fetch: async (url, options) => {
        if (url.endsWith('/v1/listen')) leases.push(JSON.parse(options.body).active);
        return {
          ok: true,
          json: async () => ({
            app: 'vela-gateway',
            models: { asr: { state: 'sleeping' }, deskforge: { state: 'sleeping' } },
          }),
        };
      },
    },
    { filename },
  );
  const host = mod.exports({ dir: root, home: root, resources: root, window: () => null });
  t.after(() => host.close());
  await tick();
  host.show();
  const event = { sender: panel.webContents, senderFrame: panel.webContents.mainFrame };
  const reconnect = () => handlers['fusion:action'](event, 'reconnect');
  assert.equal(host.hub.status.failure, '本机服务配置异常');
  const assistant = path.join(root, 'assistant');
  for (const name of [
    'qwen3-asr-0.6b-8bit',
    'deskforge-gemma4-e4b',
    'Jarvis.app/Contents/MacOS/Jarvis',
  ])
    fs.mkdirSync(path.join(assistant, name), { recursive: true });
  fs.writeFileSync(
    path.join(assistant, 'runtime.json'),
    JSON.stringify({ python: process.execPath, llama: process.execPath, models: assistant }),
  );
  await Promise.all([reconnect(), reconnect()]);
  assert.equal(processes.length, 2);
  const packet = async (child, kind) => {
    child.stdout.write(JSON.stringify({ kind }) + '\n');
    await tick();
  };
  await packet(processes[1], 'ready');
  await packet(processes[1], 'warm');
  assert.equal(host.hub.status.warming, true);
  await packet(processes[1], 'muted');
  assert.deepEqual(leases, [true, false]);
  assert.equal(host.hub.status.warming, false);
  host.hub.record('test');
  processes[0].kill();
  assert.equal(host.hub.status.native, false);
  assert.equal(host.hub.status.failure, '模型服务已退出');
  await reconnect();
  assert.equal(processes.length, 4);
  await packet(processes[3], 'ready');
  await packet(processes[1], 'listening');
  assert.equal(host.hub.status.native, true);
  assert.equal(host.hub.status.mic, false);
  assert.equal(host.hub.status.failure, '');
  assert.equal(host.hub.data.tasks.length, 1);
  assert.deepEqual(leases, [true, false]);
});
