'use strict';
/** Preload для оверлея выделения области экрана (region picker). */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('regionAPI', {
  onImage: (cb) => { if (typeof cb === 'function') ipcRenderer.on('ferst:region-image', (_e, dataUrl) => cb(dataUrl)); },
  done: (rect) => ipcRenderer.send('ferst:region-done', rect && typeof rect === 'object' ? { x: rect.x, y: rect.y, w: rect.w, h: rect.h } : null),
  cancel: () => ipcRenderer.send('ferst:region-cancel'),
});
