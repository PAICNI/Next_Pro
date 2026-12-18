const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('nextPro', {
  call: (action, payload) => ipcRenderer.invoke('next-pro', action, payload)
});
