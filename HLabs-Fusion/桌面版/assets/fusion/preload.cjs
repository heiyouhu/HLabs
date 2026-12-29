const { ipcRenderer, contextBridge } = require('electron');
contextBridge.exposeInMainWorld('assistant', {
  act: (op, arg) => ipcRenderer.invoke('fusion:action', op, arg),
  connect: (update, draft) => {
    ipcRenderer.on('fusion:state', (_, state) => update(state));
    ipcRenderer.on('fusion:draft', (_, data) => draft(data));
  },
});
