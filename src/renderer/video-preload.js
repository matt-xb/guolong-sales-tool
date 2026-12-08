const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('videos', {
  list: () => ipcRenderer.invoke('video-library:list'),
  copy: id => ipcRenderer.invoke('video-library:copy', id),
  reveal: (id, download = false) => ipcRenderer.invoke('video-library:reveal', id, download),
  onDevice: listener => { ipcRenderer.on('video-library:device', (_event, device) => listener(device)); },
  onProgress: listener => { ipcRenderer.on('video-library:progress', (_event, progress) => listener(progress)); }
});
