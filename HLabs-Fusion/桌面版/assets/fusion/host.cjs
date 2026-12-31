'use strict';
const { BrowserWindow, dialog, ipcMain, Menu, MenuItem } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { Hub } = require('./hub.cjs');

module.exports = function install({ dir, home, main, base, window }) {
  let panel;
  const html = path.join(__dirname, 'center.html');
  function refresh(state) {
    if (panel && !panel.isDestroyed()) panel.webContents.send('fusion:state', state);
  }
  function show() {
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
    }
  }
  const hub = new Hub(dir, home, {
    base,
    refresh,
    show,
    consent: async (folder) =>
      (
        await dialog.showMessageBox({
          type: 'question',
          title: 'HLabs · 项目授权',
          message: '允许 Code 使用这个项目的必要内容？',
          detail:
            folder +
            '\n\n编程模型可能收到项目的代码片段、文件路径与命令输出。密钥过滤不能保证识别所有敏感信息。授权持续有效，可在任务中心撤销。',
          buttons: ['取消', '授权这个项目'],
          defaultId: 0,
          cancelId: 0,
        })
      ).response === 1,
  });
  ipcMain.handle('fusion:open', (event, op) => {
    if (
      event.sender !== window()?.webContents ||
      event.senderFrame !== event.sender.mainFrame ||
      new URL(event.senderFrame.url).origin !== base()
    )
      return;
    if (op === 'back' || op === 'forward') {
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
      case 'snapshot':
        return { state: hub.snapshot() };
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
      case 'stop':
        return Promise.allSettled([...hub.active.values()].map((task) => task.cancel()));
    }
  });
  const menu = Menu.getApplicationMenu();
  if (menu) {
    menu.insert(
      1,
      new MenuItem({
        label: '工作区任务',
        submenu: [
          { label: '任务中心', accelerator: 'CmdOrCtrl+Shift+J', click: () => show() },
          { label: '打开主窗口', click: main },
        ],
      })
    );
    Menu.setApplicationMenu(menu);
  }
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
    close: () => hub.close(),
  };
};
