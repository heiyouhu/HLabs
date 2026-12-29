import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';

/**
 * Minimal renderer surface. The page itself is the unmodified HLabs web UI;
 * these helpers only expose shell-level actions (status/restart/logs/data).
 */
const api = {
  getInfo: (): Promise<unknown> => ipcRenderer.invoke('hlabs:get-info'),
  getState: (): Promise<unknown> => ipcRenderer.invoke('hlabs:get-state'),
  restartServer: (): Promise<unknown> => ipcRenderer.invoke('hlabs:restart-server'),
  /**
   * Pin the server port and restart onto it.
   *
   * The port determines the browser origin, and IndexedDB is partitioned by
   * origin — so a session that fell back to a different port shows an empty
   * conversation list. This is the user's way back to their data, and without it
   * the fallback is effectively permanent.
   */
  setPreferredPort: (port: number): Promise<unknown> =>
    ipcRenderer.invoke('hlabs:set-preferred-port', port),
  openLogs: (): Promise<unknown> => ipcRenderer.invoke('hlabs:open-logs'),
  openDataDir: (): Promise<unknown> => ipcRenderer.invoke('hlabs:open-data'),
  quit: (): Promise<unknown> => ipcRenderer.invoke('hlabs:quit'),
  onState: (callback: (status: unknown) => void): (() => void) => {
    const listener = (_event: IpcRendererEvent, status: unknown): void => callback(status);
    ipcRenderer.on('hlabs:state', listener);
    return () => {
      ipcRenderer.removeListener('hlabs:state', listener);
    };
  },
};

contextBridge.exposeInMainWorld('hlabsDesktop', api);
