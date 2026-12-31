const { ipcRenderer, contextBridge } = require('electron');
contextBridge.exposeInMainWorld('taskCenter', {
  act: (op, arg) => ipcRenderer.invoke('fusion:action', op, arg),
  connect: (update) => {
    ipcRenderer.on('fusion:state', (_, state) => update(state));
  },
});
