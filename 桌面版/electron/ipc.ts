import { app, ipcMain, shell, type BrowserWindow } from 'electron';
import type { ServerManager } from './server-manager';
import type { FileLogger } from './logger';

export interface IpcContext {
  manager: ServerManager;
  logger: FileLogger;
  logsDir: string;
  dataDir: string;
  /**
   * The shell's window, read at call time: the handlers are registered before the
   * window exists, and it is recreated after being closed.
   */
  getMainWindow: () => BrowserWindow | null;
  /**
   * Persist the user's preferred server port. Exposed so the port preference is
   * actually settable: the saved port was previously never written (the only
   * writer was unreachable), so a transient port conflict silently moved the app
   * to a new origin — and IndexedDB is partitioned by origin, so the user's
   * conversations appeared to vanish with no way to point the app back.
   */
  savePort: (port: number) => void;
  /**
   * The port the shell will try first (the stored preference, or the built-in
   * default when the user has never pinned one), for display in the renderer.
   */
  getPreferredPort: () => number | undefined;
  isShuttingDown?: () => boolean;
}

/**
 * Is this URL served by the embedded server itself?
 *
 * The preload bridge belongs to the window, not to the URL, so it stays exposed
 * to whatever the window ends up showing — and any loopback host used to count as
 * "local", which handed the whole shell surface to a page the shell does not
 * serve: quit, restart, and `setPreferredPort`, which is enough to make the shell
 * load that page again on every launch. A port is part of the origin, so scheme,
 * host and port all have to match the server the shell is actually running.
 *
 * Pure, so the IPC guard below and `will-navigate` in main.ts cannot drift apart,
 * and the rule is testable without an Electron runtime. Unlike
 * `needsServerNavigation`, which answers "should the window move?" and leaves the
 * window alone when it cannot tell, this fails closed.
 */
export function isServerOrigin(rawUrl: string, baseUrl: string): boolean {
  try {
    return new URL(rawUrl).origin === new URL(baseUrl).origin;
  } catch {
    return false;
  }
}

/**
 * Only the shell's own window, showing the page the embedded server serves, may
 * call these handlers. Anything else — a window that was navigated to another
 * port, a frame from somewhere else, a sender left over from a closed window — is
 * refused before it can touch the shell.
 */
export function isTrustedSender(
  event: Electron.IpcMainInvokeEvent,
  mainWindow: BrowserWindow | null,
  baseUrl: string
): boolean {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  if (event.sender !== mainWindow.webContents) return false;
  return isServerOrigin(event.senderFrame?.url ?? '', baseUrl);
}

export function registerIpc(context: IpcContext): void {
  const { manager, logger, logsDir, dataDir, getMainWindow, savePort, getPreferredPort } = context;

  function guard<T>(event: Electron.IpcMainInvokeEvent, handler: () => T | Promise<T>): Promise<T> {
    if (!isTrustedSender(event, getMainWindow(), manager.baseUrl())) {
      return Promise.reject(new Error('forbidden IPC sender'));
    }
    return Promise.resolve(handler());
  }

  ipcMain.handle('hlabs:get-info', (event) =>
    guard(event, () => ({
      version: app.getVersion(),
      platform: process.platform,
      isPackaged: app.isPackaged,
      logsDir,
      dataDir,
      /**
       * The port the shell will try first, which is what the renderer's "switch
       * back" action targets — it must exist on a first run too, where no
       * preference file has been written yet, so this falls back to the port the
       * manager itself would try (the built-in default).
       */
      preferredPort: getPreferredPort() ?? manager.getPreferredPort(),
      /**
       * True when this session could not use the stored port. The renderer shows
       * a persistent notice: a different port is a different IndexedDB origin,
       * so the user's history looks empty and they need to know why.
       */
      portChanged: manager.getStatus().portChanged,
      server: manager.getStatus(),
    }))
  );

  ipcMain.handle('hlabs:set-preferred-port', (event, rawPort: unknown) =>
    guard(event, async () => {
      if (context.isShuttingDown?.()) {
        return { ok: false, error: '应用正在退出', server: manager.getStatus() };
      }
      const port = Number(rawPort);
      if (!Number.isInteger(port) || port < 1024 || port > 65_535) {
        return { ok: false, error: '端口必须是 1024-65535 之间的整数' };
      }
      savePort(port);
      logger.info(`用户将首选端口设置为 ${port}，重启本地服务以生效`);
      try {
        const status = await manager.restart();
        return { ok: true, server: status };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          server: manager.getStatus(),
        };
      }
    })
  );

  ipcMain.handle('hlabs:get-state', (event) => guard(event, () => manager.getStatus()));

  ipcMain.handle('hlabs:restart-server', (event) =>
    guard(event, async () => {
      if (context.isShuttingDown?.()) {
        return { ok: false, error: '应用正在退出', server: manager.getStatus() };
      }
      logger.info('渲染进程请求重启本地服务');
      try {
        const status = await manager.restart();
        return { ok: true, server: status };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          server: manager.getStatus(),
        };
      }
    })
  );

  ipcMain.handle('hlabs:open-logs', (event) =>
    guard(event, async () => {
      const error = await shell.openPath(logsDir);
      return error ? { ok: false, error } : { ok: true };
    })
  );

  ipcMain.handle('hlabs:open-data', (event) =>
    guard(event, async () => {
      const error = await shell.openPath(dataDir);
      return error ? { ok: false, error } : { ok: true };
    })
  );

  ipcMain.handle('hlabs:quit', (event) =>
    guard(event, () => {
      app.quit();
    })
  );
}
