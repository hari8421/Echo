'use strict';

const { contextBridge, ipcRenderer } = require('electron');

/** A narrow, typed-by-convention bridge. The renderer never sees Node APIs. */
contextBridge.exposeInMainWorld('echo', Object.freeze({
  platform: process.platform,

  info: () => ipcRenderer.invoke('echo:info'),
  setupInfo: (options) => ipcRenderer.invoke('echo:setup-info', options),
  saveSetup: (values) => ipcRenderer.invoke('echo:setup-save', values),
  startBackend: () => ipcRenderer.invoke('echo:backend-start'),
  api: (apiPath, body) => ipcRenderer.invoke('echo:api', apiPath, body),
  stream: (id, apiPath, body) => ipcRenderer.invoke('echo:api-stream', id, apiPath, body),
  cancelStream: (id) => ipcRenderer.send('echo:api-stream-cancel', id),
  notify: (payload) => ipcRenderer.invoke('echo:notify', payload),
  badge: (value) => ipcRenderer.invoke('echo:badge', value),
  pickFiles: () => ipcRenderer.invoke('echo:pick-files'),
  log: () => ipcRenderer.invoke('echo:log'),
  openFolder: (folder) => ipcRenderer.invoke('echo:open-folder', folder),
  openExternal: (url) => ipcRenderer.invoke('echo:open-external', url),

  onStream: (callback) => {
    const listener = (_event, message) => callback(message);
    ipcRenderer.on('echo:stream-event', listener);
    return () => ipcRenderer.removeListener('echo:stream-event', listener);
  },

  onAction: (callback) => {
    const listener = (_event, action) => callback(action);
    ipcRenderer.on('echo:action', listener);
    return () => ipcRenderer.removeListener('echo:action', listener);
  },
}));
