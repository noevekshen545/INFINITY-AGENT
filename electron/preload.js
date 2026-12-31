'use strict';
/** Preload: минимальный мост между renderer и Electron main. */
const { contextBridge, ipcRenderer } = require('electron');

let initialDockCollapsed = false;
try { initialDockCollapsed = !!ipcRenderer.sendSync('ferst:getDockCollapsedSync'); } catch { initialDockCollapsed = false; }

contextBridge.exposeInMainWorld('ferstAPI', {
  isElectron: true,
  initialDockCollapsed,
  openExternal: (url) => ipcRenderer.invoke('ferst:openExternal', url),
  openPath: (p) => ipcRenderer.invoke('ferst:openPath', p),
  finishOnboarding: () => ipcRenderer.invoke('ferst:onboardingDone'),
  toggleWindow: () => ipcRenderer.invoke('ferst:toggle'),
  hideWindow: () => ipcRenderer.invoke('ferst:hide'),
  expandBrowser: (on) => ipcRenderer.invoke('ferst:expandBrowser', !!on),
  browserMaximize: (on) => ipcRenderer.invoke('ferst:browserMaximize', !!on),
  setCollapsed: (on) => ipcRenderer.invoke('ferst:setCollapsed', !!on),
  pickFolder: () => ipcRenderer.invoke('ferst:pickFolder'),
  pickFile: (opts) => ipcRenderer.invoke('ferst:pickFile', opts || {}),
  getWidth: () => ipcRenderer.invoke('ferst:getWidth'),
  resizeTo: (w) => ipcRenderer.invoke('ferst:resizeTo', w),
  minimizeWindow: () => ipcRenderer.invoke('ferst:windowMinimize'),
  closeWindow: () => ipcRenderer.invoke('ferst:windowClose'),
  getAppFullscreen: () => ipcRenderer.invoke('ferst:getAppFullscreen'),
  toggleAppFullscreen: (on) => ipcRenderer.invoke('ferst:toggleAppFullscreen', on === undefined ? undefined : !!on),
  onFullscreenChanged: (cb) => { if (typeof cb === 'function') ipcRenderer.on('ferst:fullscreenChanged', (_e, on) => cb(!!on)); },
  capturePage: (webContentsId) => ipcRenderer.invoke('ferst:capturePage', webContentsId),
  // Скриншот выделенной области экрана: полноэкранный оверлей в main-процессе → PNG data URL
  captureRegion: () => ipcRenderer.invoke('ferst:captureRegion'),
  // Картинка или скопированные файлы из системного буфера обмена (Ctrl+V в чате)
  readClipboardFiles: () => ipcRenderer.invoke('ferst:readClipboardFiles'),
  openMiniApp: (slug, title, profileId) => ipcRenderer.invoke('ferst:miniappOpen', { slug, title, profileId: profileId || '' }),
  createMiniAppShortcut: (slug, title) => ipcRenderer.invoke('ferst:miniappShortcut', { slug, title }),
  updaterStatus: () => ipcRenderer.invoke('ferst:updaterStatus'),
  updaterCheck: () => ipcRenderer.invoke('ferst:updaterCheck'),
  updaterDownload: (manifest) => ipcRenderer.invoke('ferst:updaterDownload', manifest),
  updaterInstall: (file) => ipcRenderer.invoke('ferst:updaterInstall', file),
  onUpdateAvailable: (cb) => { if (typeof cb === 'function') ipcRenderer.on('ferst:updateAvailable', (_e, info) => cb(info)); },
  onUpdateProgress: (cb) => { if (typeof cb === 'function') ipcRenderer.on('ferst:updateProgress', (_e, p) => cb(p)); },
});
