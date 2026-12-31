import {
  app,
  BrowserWindow,
  dialog,
  nativeTheme,
  screen,
  session,
  shell,
  systemPreferences,
} from 'electron';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { FileLogger } from './logger';
import { resolveRuntimePaths, type RuntimePaths } from './paths';
import { isStartupCancelled, ServerManager, type ServerStatus } from './server-manager';
import { needsServerNavigation } from './server-navigation';
import {
  clampBounds,
  createWindowStateTracker,
  loadWindowState,
  type WindowStateTracker,
} from './window-state';
import { registerIpc } from './ipc';
import {
  allowsCodeMicrophone,
  classifyNavigation,
  externalHttpUrl,
  isPermissionAllowed,
  WindowRecoveryBudget,
} from './navigation-policy';
import { buildAppMenu } from './menu';

const DESKTOP_ROOT = path.resolve(__dirname, '..');

app.setName('HLabs');
let fusion: { show(): void; confirm(): boolean; close(): Promise<void> } | undefined;

let mainWindow: BrowserWindow | null = null;
/** Incremented whenever a ready server change triggers the port-follow reload. */
let serverOriginNavigationCount = 0;
let splashWindow: BrowserWindow | null = null;
let windowStateTracker: WindowStateTracker | null = null;
let manager: ServerManager | null = null;
let mainLogger: FileLogger | null = null;
let paths: RuntimePaths | null = null;
let logsDir = '';
let dataDir = '';
let shuttingDown = false;
let shutdownPromise: Promise<void> | null = null;

function openExternalSafely(rawUrl: string): void {
  const safeUrl = externalHttpUrl(rawUrl);
  if (!safeUrl) {
    mainLogger?.warn(`已拒绝打开非 http(s) 外部链接：${rawUrl}`);
    return;
  }
  void shell.openExternal(safeUrl).catch((err: unknown) => {
    mainLogger?.warn(`打开外部链接失败：${err instanceof Error ? err.message : String(err)}`);
  });
}

function shutdown(code: number): Promise<void> {
  shuttingDown = true;
  if (shutdownPromise) return shutdownPromise;
  try {
    windowStateTracker?.save();
  } catch (err) {
    mainLogger?.warn(`保存窗口状态失败：${err instanceof Error ? err.message : String(err)}`);
  }
  shutdownPromise = (async () => {
    try {
      mainLogger?.info('正在退出：清理本地服务与 Harness');
      await fusion?.close().catch(() => mainLogger?.warn('任务中心退出异常'));
      await manager?.stop();
      mainLogger?.info('清理完成');
    } catch (err) {
      mainLogger?.error(`退出清理失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      app.exit(code);
    }
  })();
  return shutdownPromise;
}

/**
 * Deny-by-default permissions for the main window on the current server
 * origin, and no webviews. Popups from every webContents are denied; only
 * http(s) URLs from the main window are forwarded to the system browser.
 */
function hardenSession(): void {
  const isTrustedContents = (contents: Electron.WebContents | null): boolean =>
    contents !== null &&
    mainWindow !== null &&
    !mainWindow.isDestroyed() &&
    contents === mainWindow.webContents;

  const canUseMic = (
    contents: Electron.WebContents | null,
    details: Electron.PermissionRequest | Electron.PermissionCheckHandlerHandlerDetails,
    kinds: string[],
    origin?: string
  ) =>
    isTrustedContents(contents) &&
    manager !== null &&
    contents !== null &&
    allowsCodeMicrophone(contents.getURL(), manager.baseUrl(), details, kinds, origin);

  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    if (permission === 'media') {
      const kinds = ('mediaTypes' in details && details.mediaTypes) || [];
      if (!canUseMic(contents, details, kinds)) return callback(false);
      if (process.platform !== 'darwin') return callback(true);
      const status = systemPreferences.getMediaAccessStatus('microphone');
      if (status !== 'not-determined') return callback(status === 'granted');
      void systemPreferences.askForMediaAccess('microphone').then(
        (allowed) => callback(allowed && canUseMic(contents, details, kinds)),
        () => callback(false)
      );
      return;
    }
    callback(
      isTrustedContents(contents) &&
        manager !== null &&
        isPermissionAllowed(permission, contents?.getURL() ?? '', manager.baseUrl())
    );
  });
  session.defaultSession.setPermissionCheckHandler((contents, permission, origin, details) => {
    if (permission === 'media') {
      return (
        canUseMic(contents, details, [details.mediaType ?? 'unknown'], origin) &&
        (process.platform !== 'darwin' ||
          systemPreferences.getMediaAccessStatus('microphone') === 'granted')
      );
    }
    return (
      isTrustedContents(contents) &&
      manager !== null &&
      isPermissionAllowed(permission, contents?.getURL() ?? '', manager.baseUrl())
    );
  });
  app.on('web-contents-created', (_event, contents) => {
    contents.on('will-attach-webview', (event) => {
      event.preventDefault();
    });
    contents.setWindowOpenHandler(({ url }) => {
      if (contents === mainWindow?.webContents) {
        const action = classifyNavigation(url, manager?.baseUrl() ?? '');
        if (action === 'open-external') openExternalSafely(url);
      }
      return { action: 'deny' };
    });
  });
}

/**
 * Directory handed to Code mode as its default workspace.
 *
 * This used to mkdir `~/HLabs` in the user's home directory on first launch and
 * silently fall back to `$HOME` itself if that failed. Creating a visible folder
 * in someone's home without asking is not the app's call, and making all of
 * `$HOME` a model-readable workspace is worse — Code mode can read (and with
 * approval, write) whatever is in its workspace, and `~/.env`, `~/.ssh` and
 * `~/.aws` live there.
 *
 * The app's own data directory is the right default: it is clearly ours, it is
 * already excluded from version control, and it keeps the blast radius inside
 * application data.
 */
function ensureDefaultWorkspace(): string {
  const workspace = path.join(dataDir, 'workspace');
  try {
    mkdirSync(workspace, { recursive: true });
    return workspace;
  } catch (err) {
    // Degrade to the data directory itself rather than $HOME — still ours.
    mainLogger?.warn(
      `无法创建默认工作目录 ${workspace}：${err instanceof Error ? err.message : err}；改用应用数据目录`
    );
    return dataDir;
  }
}

/**
 * The saved server port lives in its own file.
 *
 * It used to be a key inside `config.json`, and the writer replaced that whole
 * file with `{ serverPort }` — so the first port write silently destroyed every
 * other setting stored there. A dedicated file removes the class of bug
 * entirely, and the write is atomic (tmp+rename) so a crash mid-write cannot
 * leave a truncated file that reads back as "no preference".
 */
function readConfigPort(file: string): number | undefined {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf-8')) as {
      serverPort?: unknown;
    };
    const port = Number(parsed.serverPort);
    return Number.isInteger(port) && port > 0 && port <= 65_535 ? port : undefined;
  } catch {
    return undefined;
  }
}

function writeConfigPort(file: string, port: number): void {
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ serverPort: port }, null, 2)}\n`, 'utf-8');
    renameSync(tmp, file);
  } catch (err) {
    mainLogger?.warn(`无法保存端口配置：${err instanceof Error ? err.message : err}`);
  }
}

/** 窗口底色跟随系统深浅色：与 splash.html 的 prefers-color-scheme 以及网页版
 *  theme.css 的 --bg-app-1/--text-1 对齐，避免深色系统下开窗先闪一帧白。
 *  渲染进程hlabs_theme 偏好在 localStorage 里、主进程读不到，所以这里只能按
 *  系统判据取色；显式选深色而系统是浅色时，首帧仍是一帧白（下一页主题就位）。 */
function windowBackgroundColor(): string {
  return nativeTheme.shouldUseDarkColors ? '#0f1115' : '#ffffff';
}

function createSplash(): void {
  if (!paths) return;
  splashWindow = new BrowserWindow({
    width: 420,
    height: 280,
    frame: false,
    resizable: false,
    center: true,
    show: true,
    alwaysOnTop: true,
    backgroundColor: windowBackgroundColor(),
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  });
  splashWindow.on('closed', () => {
    splashWindow = null;
  });
  splashWindow.webContents.on('will-navigate', (event) => {
    event.preventDefault();
  });
  void splashWindow.loadFile(paths.splashHtml);
}

function closeSplash(): void {
  if (splashWindow && !splashWindow.isDestroyed()) splashWindow.destroy();
  splashWindow = null;
}

function createMainWindow(): void {
  if (!manager || !paths || shuttingDown) return;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.show();
    mainWindow.focus();
    return;
  }
  const stateFile = path.join(dataDir, 'window-state.json');
  const workAreas = screen.getAllDisplays().map((display) => display.workArea);
  const saved = clampBounds(loadWindowState(stateFile), workAreas);

  const win = new BrowserWindow({
    width: saved.width,
    height: saved.height,
    ...(saved.x !== undefined && saved.y !== undefined ? { x: saved.x, y: saved.y } : {}),
    minWidth: 900,
    minHeight: 600,
    show: false,
    title: 'HLabs',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 16 },
    backgroundColor: windowBackgroundColor(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
      allowRunningInsecureContent: false,
    },
  });
  mainWindow = win;
  if (saved.maximized) win.maximize();

  const tracker = createWindowStateTracker(win, stateFile, () =>
    screen.getAllDisplays().map((display) => display.workArea)
  );
  windowStateTracker = tracker;
  const recoveryBudget = new WindowRecoveryBudget();
  let reloadTimer: NodeJS.Timeout | null = null;
  let waitingForServer = false;
  let pendingReason = '';

  const recoverLoad = (reason: string): void => {
    if (shuttingDown || win.isDestroyed() || win.webContents.isDestroyed()) return;
    if (reloadTimer) return;
    if (manager?.getStatus().state !== 'ready') {
      pendingReason = reason;
      if (!waitingForServer && manager) {
        waitingForServer = true;
        manager.on('state', onServerState);
      }
      return;
    }
    if (!recoveryBudget.allow()) {
      mainLogger?.error(`${reason}，超过自动恢复次数，退出应用`);
      void shutdown(1);
      return;
    }
    if (reloadTimer) clearTimeout(reloadTimer);
    const scheduledSeq = serverOriginNavigationCount;
    reloadTimer = setTimeout(() => {
      reloadTimer = null;
      if (shuttingDown || win.isDestroyed() || win.webContents.isDestroyed()) return;
      // The ready handler already followed the server to its new origin while
      // this window was waiting. Reloading again would abort that navigation
      // and log a spurious ERR_ABORTED; the port-follow load is the recovery.
      if (serverOriginNavigationCount !== scheduledSeq) return;
      const target = `${manager?.baseUrl()}/`;
      mainLogger?.warn(`重新加载主窗口（${reason}）：${target}`);
      void win.loadURL(target).catch((err: unknown) => {
        if ((err as { code?: string }).code === 'ERR_ABORTED') return;
        mainLogger?.error(
          `主窗口恢复加载失败：${err instanceof Error ? err.message : String(err)}`
        );
      });
    }, 1_000);
    reloadTimer.unref?.();
  };

  const onServerState = (status: ServerStatus): void => {
    if (status.state !== 'ready') return;
    manager?.removeListener('state', onServerState);
    waitingForServer = false;
    recoverLoad(pendingReason);
  };

  win.once('ready-to-show', () => {
    if (win.isDestroyed() || shuttingDown) return;
    mainLogger?.info(`主窗口可显示（进程启动后 ${Math.round(process.uptime() * 1000)} ms）`);
    closeSplash();
    win.show();
    mainLogger?.info(
      `图形加速 hardware=${app.isHardwareAccelerationEnabled()} compositing=${app.getGPUFeatureStatus().gpu_compositing}`,
    );
  });
  win.on('closed', () => {
    if (reloadTimer) clearTimeout(reloadTimer);
    reloadTimer = null;
    if (manager) manager.removeListener('state', onServerState);
    waitingForServer = false;
    tracker.dispose();
    if (windowStateTracker === tracker) windowStateTracker = null;
    if (mainWindow === win) mainWindow = null;
  });

  win.webContents.on('render-process-gone', (_event, details) => {
    if (shuttingDown || details.reason === 'clean-exit') return;
    mainLogger?.error(`渲染进程退出（reason=${details.reason}, exitCode=${details.exitCode}）`);
    recoverLoad(`渲染进程退出：${details.reason}`);
  });
  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, _url, isMainFrame) => {
    if (!isMainFrame || errorCode === -3 || shuttingDown) return;
    mainLogger?.error(`主窗口加载失败（${errorCode} ${errorDescription}）`);
    recoverLoad(`加载失败：${errorDescription}`);
  });
  win.webContents.on('unresponsive', () => {
    mainLogger?.warn('主窗口渲染进程无响应');
  });
  win.webContents.on('responsive', () => {
    mainLogger?.info('主窗口渲染进程已恢复响应');
  });

  // Session-wide setWindowOpenHandler also denies popups; this window handler
  // keeps the policy explicit if a custom session is ever used.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (classifyNavigation(url, manager?.baseUrl() ?? '') === 'open-external') {
      openExternalSafely(url);
    }
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    const action = classifyNavigation(url, manager?.baseUrl() ?? '');
    if (action === 'allow') return;
    event.preventDefault();
    if (action === 'open-external') openExternalSafely(url);
    else mainLogger?.warn(`已拦截非受信导航：${url}`);
  });
  // Server-side 3xx responses do not emit `will-navigate`; they arrive here.
  // Without this guard a redirect from the local server could load an external
  // page into the privileged window (preload and IPC sender checks stay in
  // place, but the origin boundary belongs to this policy too).
  win.webContents.on('will-redirect', (event, url, _isInPlace, isMainFrame) => {
    if (!isMainFrame) return;
    const action = classifyNavigation(url, manager?.baseUrl() ?? '');
    if (action === 'allow') return;
    event.preventDefault();
    if (action === 'open-external') openExternalSafely(url);
    else mainLogger?.warn(`已拦截非受信重定向：${url}`);
  });

  void win.loadURL(`${manager.baseUrl()}/`).catch((err: unknown) => {
    mainLogger?.error(`主窗口首次加载失败：${err instanceof Error ? err.message : String(err)}`);
  });
}

/**
 * Follow the server when it moves to another port.
 *
 * A restart can land somewhere else (the preferred port was taken and the app
 * fell back, or the user pinned a port and the fallback was replaced by it), and
 * the window would otherwise stay on the origin of the server that was just
 * stopped: every request fails, with no in-app way back. Re-navigating is the
 * whole recovery — same app, and the data lives under the port's origin.
 *
 * Called on every `ready` state, so the menu item, the overlay's restart button
 * and the port dialog are all covered by one rule; a same-origin restart (crash
 * recovery included) is a no-op.
 */
function followServerOrigin(): void {
  const win = mainWindow;
  if (!win || win.isDestroyed() || !manager) return;
  const baseUrl = manager.baseUrl();
  const currentUrl = win.webContents.getURL();
  if (!needsServerNavigation(currentUrl, baseUrl)) return;
  const target = `${baseUrl}/`;
  serverOriginNavigationCount += 1;
  mainLogger?.info(`本地服务端口变化，主窗口导航到 ${target}（原 ${currentUrl || 'about:blank'}）`);
  void win.loadURL(target).catch((err: unknown) => {
    // ERR_ABORTED is the expected outcome when the page navigated first: the port
    // notice's own `location.replace` targets this same URL, so the two attempts
    // are interchangeable rather than competing (verified end to end — the window
    // ends up on the new origin either way). Anything else is a real failure.
    if ((err as { code?: string }).code === 'ERR_ABORTED') return;
    mainLogger?.error(`主窗口导航失败：${err instanceof Error ? err.message : String(err)}`);
  });
}

async function startServerWithRetry(): Promise<boolean> {
  for (;;) {
    if (shuttingDown) return false;
    try {
      await manager?.start();
      return !shuttingDown;
    } catch (err) {
      // Quitting during launch rejects start(). That is not a failed boot, and
      // the exit path must not raise the "启动失败" dialog on the way out.
      if (isStartupCancelled(err) || shuttingDown) {
        mainLogger?.info('本地服务启动已取消');
        return false;
      }
      const message = err instanceof Error ? err.message : String(err);
      mainLogger?.error(`本地服务启动失败：${message}`);
      const choice = dialog.showMessageBoxSync({
        type: 'error',
        title: 'HLabs 启动失败',
        message: '本地服务未能启动',
        detail: `${message}\n\n日志：${logsDir}`,
        buttons: ['重试', '打开日志', '退出'],
        defaultId: 0,
        cancelId: 2,
      });
      if (choice === 1) {
        void shell.openPath(logsDir);
        continue;
      }
      if (choice === 2) {
        void shutdown(0);
        return false;
      }
    }
  }
}

async function bootstrap(): Promise<void> {
  dataDir = app.getPath('userData');
  logsDir = app.getPath('logs');
  mainLogger = new FileLogger(path.join(logsDir, 'main.log'), 'main');
  const serverLogger = new FileLogger(path.join(logsDir, 'server.log'), 'server');
  mainLogger.info(
    `HLabs ${app.getVersion()} 启动（Electron ${process.versions.electron} / Node ${process.versions.node}）`
  );

  paths = resolveRuntimePaths({
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    desktopRoot: DESKTOP_ROOT,
  });
  // Development must use the same project guard as the packaged task center.
  if (!app.isPackaged) {
    paths.dshBin = path.join(paths.runtimeRoot, 'dsh', 'apps', 'cli', 'lib', 'bin.js');
  }
  mainLogger.info(
    `运行模式：${app.isPackaged ? 'packaged' : 'development'}；runtime=${paths.runtimeRoot}`
  );

  const dshHome = path.join(dataDir, 'dsh-home');
  const defaultWorkspace = ensureDefaultWorkspace();
  // Dedicated file — see readConfigPort/writeConfigPort for why.
  const configFile = path.join(dataDir, 'server-port.json');
  const preferredPort = readConfigPort(configFile);

  manager = new ServerManager({
    paths,
    logger: serverLogger,
    dataDir,
    dshHome,
    defaultWorkspace,
    ...(preferredPort !== undefined && { preferredPort }),
    // Read the file again at each start: `hlabs:set-preferred-port` writes it and
    // immediately restarts, so the value captured above would be the one the app
    // booted with, not the one the user just pinned.
    preferredPortProvider: () => readConfigPort(configFile),
    envFile: path.join(dataDir, '.env'),
  });
  manager.on('state', (status: ServerStatus) => {
    const win = mainWindow;
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send('hlabs:state', status);
    }
    // A restart can land on another port; follow it instead of leaving the
    // window on the origin of the server that was just stopped.
    if (status.state === 'ready') followServerOrigin();
  });

  registerIpc({
    manager,
    logger: mainLogger,
    logsDir,
    dataDir,
    getMainWindow: () => mainWindow,
    savePort: (port) => writeConfigPort(configFile, port),
    getPreferredPort: () => readConfigPort(configFile),
    isShuttingDown: () => shuttingDown,
  });
  hardenSession();
  if (process.platform === 'darwin') {
    mainLogger?.info(
      `Code 麦克风系统授权状态 ${systemPreferences.getMediaAccessStatus('microphone')}`
    );
  }
  app.setAboutPanelOptions({
    applicationName: 'HLabs',
    applicationVersion: app.getVersion(),
    version: app.getVersion(),
    copyright: 'MIT License',
  });

  createSplash();
  const started = await startServerWithRetry();
  if (!started || shuttingDown) {
    if (!shuttingDown) void shutdown(1);
    return;
  }
  createMainWindow();

  buildAppMenu({
    isDev: !app.isPackaged,
    restartServer: () => {
      if (shuttingDown) return;
      void (async () => {
        try {
          mainLogger?.info('菜单请求重启本地服务');
          await manager?.restart();
        } catch (err) {
          if (!shuttingDown) {
            dialog.showErrorBox('重启失败', err instanceof Error ? err.message : String(err));
          }
        }
      })();
    },
    openLogs: () => void shell.openPath(logsDir),
    openData: () => void shell.openPath(dataDir),
  });

  // Chat and Code stay usable even if the task center or its local state cannot load.
  try {
    const install = await import(path.join(DESKTOP_ROOT, 'assets/fusion/host.cjs'));
    fusion = install.default({
      dir: dataDir,
      home: dshHome,
      main: createMainWindow,
      base: () => manager!.baseUrl(),
      window: () => mainWindow,
    });
  } catch (error) {
    mainLogger.warn(
      '任务中心初始化失败，聊天仍可使用：' +
        (error instanceof Error ? error.message : String(error))
    );
    dialog.showErrorBox('任务中心暂不可用', '请检查任务数据。聊天和 Code 仍可使用。');
  }
  mainLogger.info('桌面外壳就绪');
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (shuttingDown) return;
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    } else if (manager?.getStatus().state === 'ready') {
      createMainWindow();
    }
  });

  app.on('activate', () => {
    if (shuttingDown) return;
    if (!mainWindow && manager?.getStatus().state === 'ready') createMainWindow();
  });

  // Keep active Code tasks running when the user closes the workbench.
  app.on('window-all-closed', () => {
    if (!fusion) void shutdown(0);
  });

  app.on('before-quit', (event) => {
    event.preventDefault();
    if (!shuttingDown && fusion && !fusion.confirm()) return;
    void shutdown(0);
  });

  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    process.on(signal, () => {
      mainLogger?.warn(`收到 ${signal} 信号，正在退出`);
      void shutdown(0);
    });
  }

  process.on('uncaughtException', (err) => {
    mainLogger?.error(`主进程未捕获异常，正在退出：${err instanceof Error ? err.stack : err}`);
    void shutdown(1);
  });

  process.on('unhandledRejection', (reason) => {
    // A rejected promise is a bug but not necessarily a corrupted process, so
    // log it loudly and keep running; uncaughtException above handles the fatal
    // case.
    mainLogger?.error(
      `主进程未处理的 Promise 拒绝：${reason instanceof Error ? reason.stack : String(reason)}`
    );
  });

  // `bootstrap` is async and is invoked as a fire-and-forget promise chain at
  // the bottom of this file. Without a rejection handler, a throw anywhere in
  // it left the process alive with no window, no error dialog and a clean exit
  // code — the worst possible failure shape, because nothing tells the user or
  // the developer what happened. Surface it and exit non-zero.
  void app
    .whenReady()
    .then(bootstrap)
    .catch((err: unknown) => {
      const detail = err instanceof Error ? err.stack || err.message : String(err);
      mainLogger?.error(`启动失败：${detail}`);
      console.error('[main] bootstrap failed:', detail);
      try {
        dialog.showErrorBox(
          'HLabs 启动失败',
          `应用初始化时发生错误，无法继续。\n\n${
            err instanceof Error ? err.message : String(err)
          }\n\n日志目录：${logsDir ?? '(未知)'}`
        );
      } catch {
        // showErrorBox can fail before the app is ready — stderr already has it.
      }
      void shutdown(1);
    });
}
