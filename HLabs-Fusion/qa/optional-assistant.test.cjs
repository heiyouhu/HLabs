const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');

// Exercise the actual host with temporary state, no Electron window or model process.
for (const [name, reason] of [
  ['missing runtime manifest', '本机服务配置异常'],
  ['unavailable Python', '找不到本机 Python 环境'],
]) {
  test(name + ' leaves the assistant offline without interrupting chat', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hlabs-optional-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    if (name === 'unavailable Python') {
      fs.mkdirSync(path.join(root, 'assistant'));
      fs.writeFileSync(
        path.join(root, 'assistant/runtime.json'),
        JSON.stringify({ python: path.join(root, 'missing'), models: root, llama: root }),
      );
    }
    const filename = require.resolve('../桌面版/assets/fusion/host.cjs');
    const local = createRequire(filename);
    const app = Object.assign(new EventEmitter(), { isPackaged: true });
    const errors = [];
    const electron = {
      app,
      Menu: { getApplicationMenu: () => null },
      ipcMain: { handle() {} },
      dialog: { showErrorBox: (...args) => errors.push(args) },
    };
    const mod = {};
    vm.runInNewContext(
      fs.readFileSync(filename, 'utf8'),
      {
        module: mod,
        process: { argv: [] },
        __dirname: path.dirname(filename),
        require: (id) => (id === 'electron' ? electron : local(id)),
        clearInterval,
      },
      { filename },
    );
    const host = mod.exports({
      dir: root,
      home: root,
      resources: root,
      window: () => null,
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(host.hub.status.voice, reason);
    assert.equal(host.hub.status.vision, reason);
    assert.equal(errors.length, 0);
    app.emit('second-instance', null, ['--jarvis-listen']);
    assert.equal(errors.length, 1);
    assert.ok(errors[0][1].includes(reason));
    assert.equal(host.confirm(), true);
    await host.close();
  });
}
