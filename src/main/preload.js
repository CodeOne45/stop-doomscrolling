const { contextBridge, ipcRenderer } = require('electron');

const on = (channel) => (fn) => {
  const handler = (_e, payload) => fn(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
};

contextBridge.exposeInMainWorld('sds', {
  platform: process.platform,

  // alert source (local file, YouTube link, or built-in)
  getSource: () => ipcRenderer.invoke('source:get'),
  chooseFile: () => ipcRenderer.invoke('source:chooseFile'),
  setYouTube: (link) => ipcRenderer.invoke('source:setYouTube', link),
  resetSource: () => ipcRenderer.invoke('source:reset'),

  // overlay control (main window)
  showOverlay: (opts) => ipcRenderer.send('overlay:show', opts),
  getOverlayMode: () => ipcRenderer.invoke('overlay:getMode'),
  setOverlayMode: (mode) => ipcRenderer.invoke('overlay:setMode', mode),
  hideOverlay: () => ipcRenderer.send('overlay:hide'),
  onOverlayDismissed: on('overlay:dismissed'),

  // overlay page
  ready: () => ipcRenderer.send('overlay:ready'),
  onLoad: on('overlay:load'),
  onPlay: on('overlay:play'),
  onStop: on('overlay:stop'),
  dismiss: () => ipcRenderer.send('overlay:dismissed'),

  openCameraSettings: () => ipcRenderer.invoke('camera:openSettings'),
});
