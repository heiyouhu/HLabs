'use strict';
const { app, BrowserWindow, dialog, ipcMain, Menu } = require('electron');
const { spawn } = require('node:child_process');
const readline = require('node:readline'),
  fs = require('node:fs'),
  path = require('node:path'),
  net = require('node:net');
const { pathToFileURL } = require('node:url');
const { Hub, match } = require('./hub.cjs');
const { clean } = require('./privacy.cjs');
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}
const delay = (ms) => new Promise((r) => setTimeout(r, ms).unref());
async function stop(child, grace) {
  if (!child || child.exitCode !== null || child.signalCode) return;
  const exit = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  await Promise.race([exit, delay(grace)]);
  if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
}
module.exports = function install({ dir, home, main, base, window, resources }) {
  let panel,
    swift,
    gateway,
    port,
    closing = false,
    draft,
    heartbeat;
  const html = path.join(__dirname, 'center.html');
  const root = path.join(resources, app.isPackaged ? 'assistant' : '.assistant');
  const send = (kind, text = '') => {
    if (swift?.stdin.writable) swift.stdin.write(JSON.stringify({ kind, text }) + '\n');
  };
  let unavailable = '';
  let draining = Promise.resolve();
  function shutdownAssistant() {
    clearInterval(heartbeat);
    ++listenVersion;
    port = undefined;
    const previous = [swift, gateway];
    send('quit');
    swift = gateway = undefined;
    draining = Promise.allSettled([draining, stop(previous[0], 3500), stop(previous[1], 10000)]);
    return draining;
  }
  function offline(reason) {
    if (closing || unavailable) return;
    unavailable = reason;
    void shutdownAssistant();
    hub.status.native = hub.status.mic = hub.status.warming = false;
    hub.status.failure = reason;
    hub.status.voice = hub.status.vision = reason;
    hub.publish(false);
    if (pendingVoice) openVoice();
  }
  let pendingVoice = process.argv.includes('--jarvis-listen');
  function openVoice() {
    if (closing) return;
    if (unavailable) {
      pendingVoice = false;
      dialog.showErrorBox('Jarvis 暂不可用', unavailable + '。请在「任务中心」左下角中重新连接。');
      return;
    }
    if (!hub.status.native) {
      pendingVoice = true;
      return;
    }
    pendingVoice = false;
    send('voice');
  }
  app.on('second-instance', (_event, argv) => {
    if (argv.includes('--jarvis-listen')) openVoice();
  });
  let approvalID = '';
  const refresh = (s) => {
    const approved = s.tasks.find((t) => t.approval);
    const id = approved?.approval.id || '';
    if (id !== approvalID) {
      approvalID = id;
      if (swift?.stdin.writable)
        swift.stdin.write(
          JSON.stringify({
            kind: 'approval',
            id,
            text: approved ? approved.root + '\n' + approved.approval.reason : '',
          }) + '\n'
        );
    }
    const win = window();
    if (win && !win.isDestroyed())
      win.webContents.send('fusion:indicator', {
        mic: s.status.mic,
        busy: s.tasks.some((t) => !t.done),
        native: s.status.native,
        warming: s.status.warming,
      });
    if (panel && !panel.isDestroyed()) panel.webContents.send('fusion:state', s);
  };
  function show(next) {
    if (next) draft = next;
    if (!panel || panel.isDestroyed()) {
      panel = new BrowserWindow({
        width: 940,
        height: 694,
        minWidth: 760,
        minHeight: 540,
        show: false,
        title: 'HLabs · 任务中心',
        backgroundColor: '#f5f6f7',
        titleBarStyle: 'hiddenInset',
        webPreferences: {
          preload: path.join(__dirname, 'preload.cjs'),
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
        },
      });
      panel.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      panel.webContents.on('will-navigate', (e) => e.preventDefault());
      panel.once('ready-to-show', () => panel?.show());
      panel.on('closed', () => {
        panel = null;
      });
      panel.loadFile(html);
    } else {
      panel.show();
      panel.focus();
      if (draft) {
        panel.webContents.send('fusion:draft', draft);
        draft = null;
      }
    }
  }
  const hub = new Hub(dir, home, {
    base,
    refresh,
    show,
    native: send,
    consent: async (folder) =>
      (
        await dialog.showMessageBox({
          type: 'question',
          title: 'HLabs · 项目授权',
          message: '允许 Code 使用这个项目的必要内容？',
          detail:
            folder +
            '\n\n编程模型可能收到项目的代码片段、文件路径与命令输出。密钥过滤不能保证识别所有敏感信息。授权持续有效，可在任务中心撤销。不会自动发送录音或截图。',
          buttons: ['取消', '授权这个项目'],
          defaultId: 0,
          cancelId: 0,
        })
      ).response === 1,
  });
  // Swift can send "warm" before Python has opened its port. Serialize
  // changes, so a delayed warm-up cannot re-enable a muted microphone lease.
  let listenVersion = 0;
  let listenQueue = Promise.resolve();
  function listen(active) {
    const version = ++listenVersion;
    listenQueue = listenQueue.then(async () => {
      const deadline = Date.now() + 10000;
      while (port && !closing && version === listenVersion) {
        try {
          const response = await fetch('http://127.0.0.1:' + port + '/v1/listen', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ active }),
            signal: AbortSignal.timeout(3500),
          });
          await response.body?.cancel();
          if (response.ok) return;
        } catch {}
        if (Date.now() >= deadline) return;
        await delay(250);
      }
    });
    return listenQueue;
  }
  async function onPacket({ kind, path: file, text }) {
    if (closing) return;
    switch (kind) {
      case 'ready':
        hub.status.native = true;
        approvalID = '';
        if (pendingVoice) openVoice();
        break;
      case 'warm': {
        hub.status.warming = true;
        hub.publish(false);
        const warm = listen(true);
        const version = listenVersion;
        await warm;
        setTimeout(() => {
          if (version === listenVersion && !hub.status.mic && !closing) {
            hub.status.warming = false;
            hub.publish(false);
            void listen(false);
          }
        }, 24000).unref();
        return;
      }
      case 'allow':
      case 'deny':
        hub.decide(text, kind === 'allow');
        return;
      case 'listening':
      case 'muted':
        hub.status.warming = false;
        hub.status.mic = kind === 'listening';
        void listen(hub.status.mic);
        break;
      case 'quit':
        app.quit();
        return;
      case 'main':
        main();
        return;
      case 'open':
        show();
        return;
      case 'cancel':
        for (const h of hub.active.values()) void h.cancel();
        return;
      case 'reply':
        hub.record(text);
        return;
      case 'draft':
      case 'brief':
      case 'code': {
        const p = match(hub.data.projects, file);
        text = clean(text.replace(/^\/code\s+/i, ''));
        if (!p || kind === 'draft' || (kind === 'brief' && !p.cloud)) {
          show({
            text,
            root: p?.root || '',
            reason: !p ? '请指定项目，确认后再执行' : '请核对本机提炼的任务摘要',
          });
          send('done', '请在任务中心核对项目与任务');
        } else if (!(await hub.submit(text, p.root))) send('done', '未授权，未提交任务');
        return;
      }
    }
    hub.publish(false);
  }
  async function reconnect() {
    if (closing || (!unavailable && !hub.status.failure)) return;
    if (hub.status.mic || hub.status.warming) throw Error('请先停止聆听');
    if (!unavailable) {
      const answer = await dialog.showMessageBox(panel, {
        type: 'question',
        message: '重新连接本机助手？',
        detail: '进行中的语音或桌面操作会结束。聊天和 Code 任务将继续运行。',
        buttons: ['取消', '重新连接'],
        defaultId: 0,
        cancelId: 0,
      });
      if (
        answer.response !== 1 ||
        closing ||
        hub.status.mic ||
        hub.status.warming ||
        !hub.status.failure
      )
        return;
      void shutdownAssistant();
      hub.status.native = false;
    }
    unavailable = '';
    hub.status.failure = '';
    hub.status.voice = hub.status.vision = '连接中';
    hub.publish(false);
    await draining;
    if (!closing) await boot().catch(() => offline('本机服务配置异常'));
  }
  async function boot() {
    const runtime = JSON.parse(fs.readFileSync(path.join(root, 'runtime.json'), 'utf8'));
    const checks = [
      [runtime.python, '找不到本机 Python 环境'],
      [runtime.llama, '找不到 llama-server'],
      [path.join(runtime.models, 'qwen3-asr-0.6b-8bit'), '找不到语音模型'],
      [path.join(runtime.models, 'deskforge-gemma4-e4b'), '找不到桌面模型'],
      [path.join(root, 'Jarvis.app/Contents/MacOS/Jarvis'), '缺少 Jarvis 组件'],
    ];
    for (const [file, reason] of checks) {
      try {
        fs.accessSync(file, fs.constants.X_OK);
      } catch {
        offline(reason);
        return;
      }
    }
    port = await freePort();
    const llama = await freePort();
    if (closing) return;
    const env = {
      HOME: process.env.HOME,
      USER: process.env.USER,
      LANG: 'zh_CN.UTF-8',
      PATH: '/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin',
      TMPDIR: process.env.TMPDIR,
      HLABS_FUSION: '1',
      HLABS_VOICE_EAGER: process.env.HLABS_VOICE_EAGER || '0',
      VELA_EXTERNAL_SERVICE: '1',
      VELA_PROJECT_ROOT: root,
      VELA_GATEWAY_PORT: String(port),
      VELA_LLAMA_PORT: String(llama),
      VELA_LLAMA_SERVER: runtime.llama,
      VELA_MODELS_ROOT: runtime.models,
      PYTHONDONTWRITEBYTECODE: '1',
      HLABS_QA: process.env.HLABS_QA || '',
    };
    gateway = spawn(
      runtime.python,
      [path.join(root, 'service/vela_daemon.py'), '--port', String(port)],
      { cwd: root, env, stdio: 'ignore' }
    );
    const service = gateway;
    service.once('error', () => service === gateway && offline('模型服务启动失败'));
    service.once('exit', () => service === gateway && offline('模型服务已退出'));
    swift = spawn(path.join(root, 'Jarvis.app/Contents/MacOS/Jarvis'), [], {
      env,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const native = swift;
    native.stdin.on('error', () => {});
    native.once('error', () => native === swift && offline('原生助手启动失败'));
    native.once('exit', () => native === swift && offline('原生助手已退出'));
    readline.createInterface({ input: native.stdout }).on('line', (line) => {
      if (native !== swift) return;
      try {
        void onPacket(JSON.parse(line)).catch((e) => {
          if (native === swift) send('done', clean(e.message));
        });
      } catch {}
    });
    // Ignore late responses from the previous gateway after a reconnect.
    let misses = 0;
    const probe = async () => {
      const { voice, vision } = hub.status;
      let nextVoice, nextVision;
      try {
        const r = await fetch('http://127.0.0.1:' + port + '/health', {
          signal: AbortSignal.timeout(1600),
        });
        const { app, models } = await r.json();
        if (!r.ok || app !== 'vela-gateway') throw Error('网关未就绪');
        nextVoice = models.asr.state;
        nextVision = models.deskforge.state;
        misses = 0;
      } catch {
        if (service !== gateway || closing) return;
        ++misses;
        nextVoice = nextVision = 'offline';
      }
      if (service !== gateway || closing || unavailable) return;
      const failed = ['unavailable', 'error', 'failed'];
      const failure =
        misses >= 3
          ? '模型服务无响应'
          : failed.includes(nextVoice) || failed.includes(nextVision)
            ? '本机模型加载失败'
            : '';
      if (voice === nextVoice && vision === nextVision && hub.status.failure === failure) return;
      hub.status.failure = failure;
      hub.status.voice = nextVoice;
      hub.status.vision = nextVision;
      hub.publish(false);
    };
    heartbeat = setInterval(probe, 4000);
    void probe();
  }
  ipcMain.handle('fusion:open', (event, op) => {
    if (
      event.sender !== window()?.webContents ||
      event.senderFrame !== event.sender.mainFrame ||
      new URL(event.senderFrame.url).origin !== base()
    )
      return;
    if (op === 'voice') {
      if (hub.status.mic || hub.status.warming) send('toggle');
      else openVoice();
    } else if (op === 'back' || op === 'forward') {
      const nav = event.sender.navigationHistory;
      if (op === 'back' && nav.canGoBack()) nav.goBack();
      if (op === 'forward' && nav.canGoForward()) nav.goForward();
    } else if (op === 'open') show();
  });
  ipcMain.handle('fusion:action', async (event, op, arg = {}) => {
    if (
      event.sender !== panel?.webContents ||
      event.senderFrame !== event.sender.mainFrame ||
      event.senderFrame.url !== pathToFileURL(html).href
    )
      throw Error('拒绝未授权的窗口');
    switch (op) {
      case 'reconnect':
        return reconnect();
      case 'snapshot': {
        const initial = draft;
        draft = null;
        return { state: hub.snapshot(), draft: initial };
      }
      case 'add': {
        const picked = await dialog.showOpenDialog(panel, {
          title: '添加允许使用的项目',
          properties: ['openDirectory'],
        });
        if (!picked.canceled) return hub.add(picked.filePaths[0]);
        return;
      }
      case 'remove':
      case 'revoke':
        hub.revoke(arg.root, op === 'remove');
        return;
      case 'clear':
        hub.data.tasks = hub.data.tasks.filter((t) => !t.done);
        hub.publish();
        return;
      case 'model':
        hub.data.model =
          arg.provider && arg.model ? { provider: arg.provider, model: arg.model } : null;
        hub.publish();
        return;
      case 'cancel':
        return hub.active.get(arg.id)?.cancel();
      case 'approve':
        hub.decide(arg.id, arg.value);
        return;
      case 'submit':
        return hub.submit(arg.text, arg.root);
      case 'main':
      case 'code': {
        main();
        const win = window();
        if (op === 'code' && win) {
          const openCode = () => win.webContents.send('fusion:code');
          if (win.webContents.isLoading()) win.webContents.once('did-finish-load', openCode);
          else openCode();
        }
        panel?.hide();
        return;
      }
      case 'toggle':
      case 'settings':
      case 'select':
      case 'show':
      case 'stop':
        if (op === 'toggle' && !hub.status.mic && !hub.status.warming) return;
        if (!hub.status.native) return;
        if (op === 'stop') for (const h of hub.active.values()) void h.cancel();
        if (op === 'select') panel?.hide();
        send(op);
        return;
    }
  });
  const menu = Menu.getApplicationMenu();
  if (menu) {
    const { MenuItem } = require('electron');
    menu.insert(
      1,
      new MenuItem({
        label: 'Jarvis',
        submenu: [
          { label: '任务中心', accelerator: 'CmdOrCtrl+Shift+J', click: () => show() },
          { label: '语音与系统权限', click: () => send('settings') },
          { label: '打开主窗口', click: main },
        ],
      })
    );
    Menu.setApplicationMenu(menu);
  }
  void boot().catch(() => {
    offline('本机服务配置异常');
  });
  return {
    show,
    hub,
    confirm: () =>
      !hub.active.size ||
      dialog.showMessageBoxSync({
        type: 'warning',
        message: '仍有编程任务正在执行',
        detail: '退出会停止这些任务，已写入的文件将保留。',
        buttons: ['继续运行', '停止并退出'],
        cancelId: 0,
        defaultId: 0,
      }) === 1,
    async close() {
      closing = true;
      await Promise.allSettled([hub.close(), shutdownAssistant()]);
    },
  };
};
