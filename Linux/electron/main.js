'use strict';
/**
 * INFINITY-AGENT — Electron dock-обёртка.
 * Плавающее фреймless-окно (прозрачное, поверх других окон), трей-иконка,
 * глобальный хоткей вызова, автозапуск server.js при старте.
 * Запуск: npm run dock  (или npx electron electron/main.js)
 */
const { app, BrowserWindow, Tray, Menu, globalShortcut, ipcMain, shell, nativeImage, screen, dialog, webContents, desktopCapturer, clipboard, session } = require('electron');
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const { createDesktopShortcut } = require('./shortcut');
const { registerRegionCapture } = require('./region-capture');
const { readClipboardFiles } = require('./clipboard-files');
const { Updater } = require('./updater');
const runtimeTools = require('../src/runtime-tools');

/**
 * Доступ к микрофону для голосового ввода и голосового ассистента (getUserMedia / SpeechRecognition):
 * разрешаем media/audioCapture только страницам локального сервера INFINITY-AGENT (127.0.0.1 / localhost).
 */
function installVoicePermissions(ses) {
  if (!ses || ses.__ferstVoicePermissions) return;
  ses.__ferstVoicePermissions = true;
  const isLocalAppUrl = (raw) => {
    try {
      const u = new URL(String(raw || ''));
      return (u.protocol === 'http:' || u.protocol === 'https:') && ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(u.hostname);
    } catch { return false; }
  };
  try {
    ses.setPermissionCheckHandler((wc, permission, requestingOrigin, details) => {
      if (permission === 'media' || permission === 'audioCapture') {
        const origin = requestingOrigin || (details && details.requestingUrl) || (wc && wc.getURL && wc.getURL()) || '';
        return isLocalAppUrl(origin);
      }
      return true;
    });
  } catch { /* старые версии Electron */ }
  try {
    ses.setPermissionRequestHandler((wc, permission, callback, details) => {
      if (permission === 'media' || permission === 'audioCapture') {
        const origin = (details && details.requestingUrl) || (wc && wc.getURL && wc.getURL()) || '';
        callback(isLocalAppUrl(origin));
        return;
      }
      callback(true);
    });
  } catch { /* */ }
}

// Имя и AppUserModelID — чтобы приложение и его окна корректно отображались в панели задач Windows
app.setName('INFINITY-AGENT');
if (process.platform === 'win32') app.setAppUserModelId('com.infinityagent.app');

// Linux: запуск без sandbox (если root/нет setuid-chrome-sandbox) и PipeWire-захват экрана в Wayland
if (process.platform === 'linux') {
  if (process.env.FERST_NO_SANDBOX === '1') {
    try { app.commandLine.appendSwitch('no-sandbox'); } catch { /* */ }
  }
  if (String(process.env.XDG_SESSION_TYPE || '').toLowerCase() === 'wayland') {
    try { app.commandLine.appendSwitch('enable-features', 'WebRTCPipeWireCapturer'); } catch { /* */ }
  }
}


// Совместимость с прежним именем FerstAgent: если в старом каталоге данных есть рабочий runtime/data,
// используем его, чтобы сохранить настройки, сессии, память и мини-приложения после ребрендинга.
(function preserveLegacyUserData() {
  try {
    const appData = app.getPath('appData');
    const legacy = path.join(appData, 'FerstAgent');
    const current = path.join(appData, 'INFINITY-AGENT');
    if (fs.existsSync(path.join(legacy, 'runtime', 'data')) && !fs.existsSync(path.join(current, 'runtime', 'data'))) {
      app.setPath('userData', legacy);
    }
  } catch { /* используем каталог по умолчанию */ }
})();

const DEV_ROOT = path.join(__dirname, '..');
const APP_VERSION = (() => {
  try { return String(require(path.join(DEV_ROOT, 'package.json')).version || '0.0.0'); } catch { return '0.0.0'; }
})();

/** Скопировать дерево файлов (onlyMissing — не перезаписывать существующие файлы). */
function copyTreeFiles(src, dst, { onlyMissing = false } = {}) {
  let copied = 0;
  const walk = (from, to) => {
    let entries = [];
    try { entries = fs.readdirSync(from, { withFileTypes: true }); } catch { return; }
    try { fs.mkdirSync(to, { recursive: true }); } catch { /* */ }
    for (const ent of entries) {
      if (ent.name === '.git' || ent.name === 'node_modules' || ent.name === '__pycache__') continue;
      const s = path.join(from, ent.name);
      const d = path.join(to, ent.name);
      if (ent.isDirectory()) { walk(s, d); continue; }
      if (!ent.isFile()) continue;
      try {
        const st = fs.statSync(s);
        if (onlyMissing) { if (fs.existsSync(d)) continue; }
        else {
          let same = false;
          try {
            const dt = fs.statSync(d);
            same = dt.isFile() && dt.size === st.size && Math.abs(dt.mtimeMs - st.mtimeMs) < 2000;
          } catch { same = false; }
          if (same) continue;
        }
        fs.mkdirSync(path.dirname(d), { recursive: true });
        fs.copyFileSync(s, d);
        try { fs.utimesSync(d, st.atime, st.mtime); } catch { /* */ }
        copied++;
      } catch { /* отдельный файл не критичен */ }
    }
  };
  walk(src, dst);
  return copied;
}

/**
 * Упакованная сборка: resources/app (и AppImage) доступны только для чтения, а серверу и плагинам нужен
 * записываемый корень с data/, plugins/, skills/, tools/. Держим рабочий runtime в userData/runtime:
 * код приложения обновляется при смене версии/сборки, пользовательские данные и файлы сохраняются.
 */
function preparePackagedRoot() {
  const bundled = DEV_ROOT;
  const runtime = process.env.FERST_RUNTIME_DIR
    ? path.resolve(process.env.FERST_RUNTIME_DIR)
    : path.join(app.getPath('userData'), 'runtime');
  try {
    fs.mkdirSync(runtime, { recursive: true });
    let stamp = APP_VERSION;
    try {
      const st = fs.statSync(path.join(bundled, 'server.js'));
      stamp = `${APP_VERSION}:${st.size}:${Math.round(st.mtimeMs)}`;
    } catch { /* */ }
    let currentStamp = '';
    try { currentStamp = fs.readFileSync(path.join(runtime, '.runtime-stamp'), 'utf8').trim(); } catch { /* первый запуск */ }
    const hasServer = fs.existsSync(path.join(runtime, 'server.js'));
    if (!hasServer || currentStamp !== stamp) {
      try { fs.rmSync(path.join(runtime, 'public'), { recursive: true, force: true }); } catch { /* */ }
      try { fs.rmSync(path.join(runtime, 'src'), { recursive: true, force: true }); } catch { /* */ }
      copyTreeFiles(path.join(bundled, 'public'), path.join(runtime, 'public'));
      copyTreeFiles(path.join(bundled, 'src'), path.join(runtime, 'src'));
      for (const f of ['server.js', 'package.json']) {
        try { fs.copyFileSync(path.join(bundled, f), path.join(runtime, f)); } catch { /* */ }
      }
      // Встроенные плагины/навыки/инструменты кладём при первом запуске; существующие не перезаписываем.
      for (const dir of ['plugins', 'skills', 'tools']) copyTreeFiles(path.join(bundled, dir), path.join(runtime, dir), { onlyMissing: true });
      try { fs.writeFileSync(path.join(runtime, '.runtime-stamp'), stamp, 'utf8'); } catch { /* */ }
    }
    try { fs.mkdirSync(path.join(runtime, 'data'), { recursive: true }); } catch { /* */ }
    return runtime;
  } catch { return runtime; }
}

let APP_ROOT = DEV_ROOT;
if (app.isPackaged) {
  try { APP_ROOT = preparePackagedRoot(); } catch { APP_ROOT = path.join(app.getPath('userData'), 'runtime'); }
}
const MAIN_LOG_FILE = path.join(APP_ROOT, 'data', 'logs', 'electron.log');

/**
 * Состояние док-панели (свёрнута/развёрнута) между запусками приложения.
 * По умолчанию — РАЗВЁРНУТА; при выходе сохраняется последнее состояние.
 */
let dockCollapsedPref = false;
let dockCollapsedLoaded = false;
function dockStateFile() {
  try { return path.join(app.getPath('userData'), 'dock-state.json'); } catch { return path.join(APP_ROOT, 'data', 'dock-state.json'); }
}
function loadDockCollapsedPref() {
  if (dockCollapsedLoaded) return dockCollapsedPref;
  dockCollapsedLoaded = true;
  try {
    const raw = JSON.parse(fs.readFileSync(dockStateFile(), 'utf8'));
    dockCollapsedPref = !!(raw && raw.collapsed === true);
  } catch {
    dockCollapsedPref = false; // первый запуск / нет файла — запускаемся развёрнутыми
  }
  return dockCollapsedPref;
}
function saveDockCollapsedPref(collapsed) {
  dockCollapsedPref = !!collapsed;
  dockCollapsedLoaded = true;
  try {
    const file = dockStateFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const payload = JSON.stringify({ version: 1, collapsed: dockCollapsedPref }, null, 2);
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, payload, 'utf8');
      fs.renameSync(tmp, file);
    } catch {
      try { fs.unlinkSync(tmp); } catch { /* */ }
      fs.writeFileSync(file, payload, 'utf8');
    }
  } catch { /* состояние не критично для запуска */ }
}

/** Ошибка «сломанной трубы» stdout/stderr (Electron запущен без консоли или родитель закрыл поток). */
function isBrokenPipeError(err) {
  if (!err) return false;
  const code = String(err.code || '');
  const msg = String(err.message || err);
  return code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED' || code === 'ERR_STREAM_WRITE_AFTER_END' ||
    /EPIPE|broken pipe|write after end/i.test(msg);
}
function logMainError(where, err) {
  try {
    fs.mkdirSync(path.dirname(MAIN_LOG_FILE), { recursive: true });
    const text = `[${new Date().toISOString()}] ${where}: ${(err && (err.stack || err.message)) || String(err)}\n`;
    try {
      if (fs.statSync(MAIN_LOG_FILE).size > 1024 * 1024) fs.truncateSync(MAIN_LOG_FILE, 0);
    } catch { /* ещё нет файла */ }
    fs.appendFileSync(MAIN_LOG_FILE, text, 'utf8');
  } catch { /* лог не должен ронять main-процесс */ }
}
function installMainProcessGuards() {
  // Без консоли / после закрытия pipe console.log/console.error в Electron падали с EPIPE и
  // показывали окно «A JavaScript error occurred in the main process». Глушим только обрыв трубы.
  for (const stream of [process.stdout, process.stderr]) {
    try {
      if (stream && typeof stream.on === 'function') {
        stream.on('error', (err) => { if (!isBrokenPipeError(err)) logMainError('stream', err); });
      }
    } catch { /* */ }
  }
  for (const method of ['log', 'info', 'warn', 'error', 'debug']) {
    const orig = typeof console[method] === 'function' ? console[method].bind(console) : null;
    if (!orig) continue;
    console[method] = (...args) => {
      try { orig(...args); } catch (err) { if (!isBrokenPipeError(err)) logMainError('console.' + method, err); }
    };
  }
  // Ошибки main-процесса пишем в data/logs/electron.log, а не в системное окно ошибки.
  process.on('uncaughtException', (err) => {
    if (isBrokenPipeError(err)) return;
    logMainError('uncaughtException', err);
  });
  process.on('unhandledRejection', (reason) => {
    if (isBrokenPipeError(reason)) return;
    logMainError('unhandledRejection', reason);
  });
}
installMainProcessGuards();

// Порт сервера можно переопределить (FERST_PORT) — удобно для переносимых копий и тестовых запусков.
const APP_PORT = Number(process.env.FERST_PORT) || 3000;
const BASE_URL = `http://localhost:${APP_PORT}`;
const WEB_URL = `${BASE_URL}/?dock=1`;
const FULL_URL = BASE_URL;
const WIN_W = 440;
const COLLAPSED_H = 196;    // свёрнутая высота: полоска + иконки + поле ввода (с запасом)
const EXPANDED_H = 680;     // высота с развёрнутым чатом
const BROWSER_PANEL_W = 448; // ширина, на которую расширяется окно при открытии панели браузера

let win = null;
let welcomeWin = null;      // отдельное окно приветствия первого запуска (welcome)
let mainStarted = false;    // основное dock-окно и трей уже запущены
let onboardingDone = false; // приветствие завершено в этом запуске
let bootChecked = false;    // сервер поднят и состояние первого запуска проверено
let tray = null;
let serverProc = null;
let serverStartedByUs = false;
let quitting = false;
let browserOpen = false; // открыта ли панель браузера (окно расширено)
let baseWidth = WIN_W;   // ширина dock-панели без панели браузера (запоминается при растягивании)
let appFull = false;     // полноэкранный режим приложения (окно занимает весь дисплей)
let preFullBounds = null; // границы окна до входа в полноэкранный режим
let browserMax = false;  // просмотрщик развёрнут на весь экран
let preMaxBounds = null; // границы окна до разворота
const miniWindows = new Map(); // slug → BrowserWindow (отдельные окна мини-приложений)
const MINIAPP_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,60}$/;

/* ---------- Иконка трейки (генерируемый PNG 32×32: синий скруглённый квадрат + молния) ---------- */
function makeTrayIcon() {
  try {
    const src = realAppIconSource();
    if (src) {
      const img = nativeImage.createFromPath(src);
      if (img && !img.isEmpty()) return img.resize({ width: 32, height: 32 });
    }
  } catch { /* fallback ниже */ }
  const S = 32;
  const raw = Buffer.alloc(S * (1 + S * 4)); // фильтровый байт 0 на строку
  // Знак бесконечности: лемниската Жероно (запасной вариант, если файл иконки недоступен)
  const pts = [];
  for (let k = 0; k <= 180; k++) {
    const t = (k / 180) * Math.PI * 2;
    pts.push([16 + Math.cos(t) * 9.2, 16 + Math.sin(t) * Math.cos(t) * 10.5]);
  }
  const inside = (x, y) => {
    for (const [px, py] of pts) {
      const dx = x - px, dy = y - py;
      if (dx * dx + dy * dy <= 4.8) return true;
    }
    return false;
  };
  const m = 2, rr = 8;
  for (let y = 0; y < S; y++) {
    raw[y * (1 + S * 4)] = 0;
    for (let x = 0; x < S; x++) {
      const o = y * (1 + S * 4) + 1 + x * 4;
      const inBox = x >= m && x < S - m && y >= m && y < S - m;
      let rrIn = false;
      if (inBox) {
        const left = x < m + rr, right = x >= S - m - rr;
        const top = y < m + rr, bottom = y >= S - m - rr;
        let ccx, ccy;
        if (top && left) { ccx = m + rr; ccy = m + rr; }
        else if (top && right) { ccx = S - m - rr; ccy = m + rr; }
        else if (bottom && left) { ccx = m + rr; ccy = S - m - rr; }
        else if (bottom && right) { ccx = S - m - rr; ccy = S - m - rr; }
        rrIn = ccx === undefined ? true : (x - ccx) ** 2 + (y - ccy) ** 2 <= rr * rr;
      }
      if (rrIn) {
        if (inside(x + 0.5, y + 0.5)) { raw[o] = 255; raw[o + 1] = 255; raw[o + 2] = 255; raw[o + 3] = 255; }
        else {
          const t = (x + y) / (2 * S);
          raw[o] = Math.round(51 + (0 - 51) * t);
          raw[o + 1] = Math.round(149 + (113 - 149) * t);
          raw[o + 2] = Math.round(255 + (227 - 255) * t);
          raw[o + 3] = 255;
        }
      } // иначе альфа 0
    }
  }
  // PNG-энкодер (минимальный: IHDR + IDAT + IEND)
  const crcTable = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(S, 0);
  ihdr.writeUInt32BE(S, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  return nativeImage.createFromBuffer(png);
}

/** Аргумент --miniapp=<slug> (или --miniapp <slug>) из командной строки/ярлыка. */
function getMiniappArg(argv) {
  const args = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i] || '');
    if (a === '--miniapp' && args[i + 1]) return String(args[i + 1]).trim();
    if (a.startsWith('--miniapp=')) return a.slice('--miniapp='.length).trim();
  }
  return null;
}

/** Настоящая многомасштабная иконка приложения (есть в сборке/репозитории). */
function realAppIconSource() {
  const names = process.platform === 'linux' ? ['icon.png', 'icon.ico'] : ['icon.ico', 'icon.png'];
  const candidates = [];
  for (const n of names) {
    candidates.push(path.join(__dirname, n));          // electron/icon.* — всегда попадает в упаковку
    candidates.push(path.join(DEV_ROOT, 'build', n));
    candidates.push(path.join(process.resourcesPath || '', 'app', 'build', n));
  }
  for (const p of candidates) {
    try { if (p && fs.statSync(p).isFile() && fs.statSync(p).size > 1000) return p; } catch { /* следующий */ }
  }
  return '';
}

/** Иконка приложения: Windows — .ico (окно/панель задач/ярлык), Linux — .png. */
function ensureAppIconFile() {
  try {
    const linux = process.platform === 'linux';
    const out = path.join(APP_ROOT, 'data', linux ? 'infinity-agent.png' : 'infinity-agent.ico');
    fs.mkdirSync(path.dirname(out), { recursive: true });
    const real = realAppIconSource();
    if (real) {
      let same = false;
      try {
        const a = fs.statSync(real);
        const b = fs.statSync(out);
        same = a.size === b.size && Math.abs(a.mtimeMs - b.mtimeMs) < 2000;
      } catch { same = false; }
      if (!same) fs.copyFileSync(real, out);
      return out;
    }
    const png = makeTrayIcon().toPNG();
    if (linux) {
      fs.writeFileSync(out, png);
      return out;
    }
    const ico = Buffer.alloc(22);
    ico.writeUInt16LE(0, 0);   // reserved
    ico.writeUInt16LE(1, 2);   // type: icon
    ico.writeUInt16LE(1, 4);   // count
    ico[6] = 32; ico[7] = 32; ico[8] = 0; ico[9] = 0;
    ico.writeUInt16LE(1, 10);  // planes
    ico.writeUInt16LE(32, 12); // bpp
    ico.writeUInt32LE(png.length, 14);
    ico.writeUInt32LE(22, 18); // offset
    fs.writeFileSync(out, Buffer.concat([ico, png]));
    return out;
  } catch { return null; }
}

let appIconPathCache = null;
/** Путь к .ico-иконке приложения (для окна, панели задач и ярлыков). */
function appIconForWindow() {
  if (!appIconPathCache) appIconPathCache = ensureAppIconFile() || '';
  return appIconPathCache || makeTrayIcon();
}

/** Открыть мини-приложение в отдельном обычном окне Electron (одно окно на slug). */
function openMiniAppWindow(rawSlug, title = '', profileId = '') {
  const slug = String(rawSlug || '').trim();
  if (!MINIAPP_SLUG_RE.test(slug)) return { ok: false, error: 'Некорректный slug мини-приложения' };
  const existing = miniWindows.get(slug);
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore();
    existing.show();
    existing.focus();
    return { ok: true, existing: true };
  }
  const mw = new BrowserWindow({
    width: 1000,
    height: 760,
    minWidth: 420,
    minHeight: 300,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#ffffff',
    title: String(title || slug).slice(0, 120),
    icon: appIconForWindow(),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  mw.setMenuBarVisibility(false);
  mw.once('ready-to-show', () => { if (!mw.isDestroyed()) { mw.show(); mw.focus(); } });
  mw.on('closed', () => { if (miniWindows.get(slug) === mw) miniWindows.delete(slug); });
  const prof = /^[\w-]{1,80}$/.test(String(profileId || '')) ? `?profile=${encodeURIComponent(String(profileId))}` : '';
  mw.loadURL(`${FULL_URL}/miniapps/${encodeURIComponent(slug)}/${prof}`);
  miniWindows.set(slug, mw);
  return { ok: true, created: true };
}

/** Пройдена ли первоначальная настройка (data/onboarding.json пишет server.js при старте). */
function isOnboardingComplete() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'data', 'onboarding.json'), 'utf8'));
    return !!(raw && raw.completed === true);
  } catch {
    // Файла нет (старый сервер/не успел создать) — не блокируем обычный запуск приложения.
    return true;
  }
}

/** Отдельное обычное окно приветствия первого запуска (тема, язык, подключение модели). */
function openWelcomeWindow() {
  if (welcomeWin && !welcomeWin.isDestroyed()) {
    welcomeWin.show();
    welcomeWin.focus();
    return;
  }
  const wa = screen.getPrimaryDisplay().workArea;
  const width = Math.min(1000, Math.max(720, wa.width - 80));
  const height = Math.min(760, Math.max(560, wa.height - 80));
  const ww = new BrowserWindow({
    width,
    height,
    minWidth: 680,
    minHeight: 540,
    frame: true,
    backgroundColor: '#0b0f16',
    show: false,
    center: true,
    autoHideMenuBar: true,
    resizable: true,
    maximizable: true,
    title: 'INFINITY-AGENT — первый запуск',
    icon: appIconForWindow(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  welcomeWin = ww;
  try { ww.setMenuBarVisibility(false); } catch { /* */ }
  try { ww.setIcon(appIconForWindow()); } catch { /* */ }
  ww.once('ready-to-show', () => {
    if (!ww.isDestroyed()) { ww.show(); ww.focus(); }
  });
  ww.on('closed', () => {
    if (welcomeWin === ww) welcomeWin = null;
    if (!mainStarted && !onboardingDone) {
      // Окно приветствия закрыли, не завершив настройку: выходим, чтобы не остался процесс без окон.
      quitting = true;
      app.quit();
    }
  });
  ww.loadURL(`${FULL_URL}/welcome/`);
}

/** Запуск основного dock-приложения (после приветствия или сразу, если настройка уже пройдена). */
function startMainApp() {
  if (mainStarted) return;
  mainStarted = true;
  createWindow();
  if (launchMiniSlug) {
    // Запуск по ярлыку мини-приложения: dock-панель остаётся скрытой (доступна из трея / Alt+Z),
    // а мини-приложение открывается отдельным окном.
    const mini = openMiniAppWindow(launchMiniSlug);
    if (!mini.ok) console.log('[electron] miniapp:', mini.error);
  } else {
    win.once('ready-to-show', () => showWindow());
    // Страховка: если страница почему-то не прислала ready-to-show, всё равно показываем окно.
    setTimeout(() => {
      if (!launchMiniSlug && win && !win.isDestroyed() && !win.isVisible()) showWindow();
    }, 6000);
  }

  tray = new Tray(makeTrayIcon());
  tray.setToolTip('INFINITY-AGENT — локальный AI-агент');
  const rebuildMenu = () => {
    const visible = win && !win.isDestroyed() && win.isVisible();
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: visible ? 'Скрыть панель' : 'Показать панель', click: () => (visible ? win.hide() : showWindow()) },
      { label: 'Открыть полный интерфейс', click: () => shell.openExternal(FULL_URL) },
      { type: 'separator' },
      { label: 'Выход', click: () => { quitting = true; app.quit(); } },
    ]));
  };
  rebuildMenu();
  tray.on('click', () => toggleWindow());

  const shortcuts = ['Alt+Z', 'Control+Shift+Space'];
  for (const acc of shortcuts) {
    try {
      if (globalShortcut.register(acc, toggleWindow)) break;
    } catch { /* попробуем следующий */ }
  }
}

/* ---------- Окно ---------- */
function createWindow() {
  appFull = false;
  preFullBounds = null;
  const startCollapsed = loadDockCollapsedPref();
  const startHeight = startCollapsed ? COLLAPSED_H : EXPANDED_H;
  win = new BrowserWindow({
    width: WIN_W,
    height: startHeight,
    minWidth: 380,
    minHeight: 140,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false, // без квадратной полупрозрачной рамки/тени окна вокруг dock-панели
    alwaysOnTop: true,
    skipTaskbar: false, // окно приложения видно в панели задач Windows (иконка + имя INFINITY-AGENT)
    resizable: true,
    maximizable: false,
    fullscreenable: false,
    show: false,
    title: 'INFINITY-AGENT', // заголовок для панели задач; на самом окне он не рисуется (frame: false)
    icon: appIconForWindow(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      backgroundThrottling: false, // голосовой ассистент слушает микрофон и в фоне/свёрнутом окне
      webviewTag: true, // панель браузера агента: настоящие webview, а не iframe
    },
  });
  win.loadURL(WEB_URL);
  // Явно задаём иконку окна и панели задач (frameless+transparent на Windows иногда не подхватывает icon из опций).
  try { win.setIcon(appIconForWindow()); } catch { /* */ }
  try { win.setSkipTaskbar(false); } catch { /* */ }
  // закрываем документ-тайтл окна: сверху не висит лишняя надпись
  win.on('page-title-updated', (e) => e.preventDefault());
  // закрытие окна прячет панель в трей, приложение остаётся живым
  win.on('close', (e) => {
    if (!quitting) {
      e.preventDefault();
      win.hide();
    }
  });
  win.on('closed', () => { win = null; });

  // старт: панель у нижнего края рабочего экрана в сохранённом виде (по умолчанию развёрнута)
  const wa = screen.getPrimaryDisplay().workArea;
  const startH = Math.min(startHeight, wa.height - 40);
  win.setBounds({
    x: Math.max(wa.x, Math.round(wa.x + (wa.width - WIN_W) / 2)),
    y: Math.max(wa.y, wa.y + wa.height - startH - 24),
    width: WIN_W,
    height: startH,
  });
}

function showWindow() {
  if (!win || win.isDestroyed()) createWindow();
  win.show();
  win.focus();
}

function toggleWindow() {
  if (!win || win.isDestroyed()) return showWindow();
  if (win.isVisible() && win.isFocused()) win.hide();
  else showWindow();
}

/* ---------- Сервер ---------- */
function pingServer(timeoutMs = 1200) {
  return new Promise((resolve) => {
    // /api/health не требует токена (в отличие от остального API) — только проверка «сервер жив»
    const req = http.get(`${FULL_URL}/api/health`, { timeout: timeoutMs }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

const SERVER_LOG = path.join(APP_ROOT, 'data', 'logs', 'server.log');
let serverStartError = '';

function tailServerLog(maxChars = 900) {
  try {
    const text = fs.readFileSync(SERVER_LOG, 'utf8').trim();
    if (!text) return '';
    return text.length > maxChars ? '…' + text.slice(-maxChars) : text;
  } catch { return ''; }
}

/** Текст ошибки запуска сервера с последними строками лога (чтобы причина была видна сразу). */
function serverFailText() {
  let msg = `Не удалось запустить сервер INFINITY-AGENT на ${FULL_URL}.`;
  if (serverStartError) msg += `\n${serverStartError}`;
  msg += `\nЛог сервера: ${SERVER_LOG}`;
  const tail = tailServerLog();
  if (tail) msg += `\n\nПоследние строки лога:\n${tail}`;
  msg += process.platform === 'win32'
    ? `\n\nПроверь, что порт ${APP_PORT} свободен, и запусти start.bat ещё раз.`
    : `\n\nПроверь, что порт ${APP_PORT} свободен (ss -ltnp | grep :${APP_PORT} или lsof -i :${APP_PORT}), и запусти ./start.sh ещё раз.`;
  return msg;
}

async function ensureServer() {
  if (await pingServer()) return true; // сервер уже запущен пользователем
  serverStartError = '';
  // Пишем вывод сервера в data/logs/server.log, чтобы при сбое была понятна причина.
  let logFd = null;
  try {
    fs.mkdirSync(path.dirname(SERVER_LOG), { recursive: true });
    try { if (fs.statSync(SERVER_LOG).size > 2 * 1024 * 1024) fs.truncateSync(SERVER_LOG, 0); } catch { /* новый файл */ }
    logFd = fs.openSync(SERVER_LOG, 'a');
  } catch { logFd = null; }
  // ELECTRON_RUN_AS_NODE=1 — запускаем server.js как обычный Node-процесс, без лишних окон Electron.
  // В упакованной сборке встроенные Python/ffmpeg/Tesseract лежат в resources/runtime.
  const baseEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1', PORT: String(APP_PORT) };
  if (app.isPackaged) baseEnv.FERST_TOOLS_DIR = path.join(process.resourcesPath, 'runtime');
  if (process.env.FERST_SAFE_MODE === '1' || process.argv.includes('--safe-mode')) baseEnv.FERST_SAFE_MODE = '1';
  serverProc = spawn(process.execPath, [path.join(APP_ROOT, 'server.js')], {
    cwd: APP_ROOT,
    windowsHide: true,
    env: runtimeTools.augmentEnv(baseEnv),
    // stdin — канал штатного завершения: Electron пишет "shutdown", сервер сбрасывает сессии на диск и выходит.
    stdio: ['pipe', logFd === null ? 'ignore' : logFd, logFd === null ? 'ignore' : logFd],
  });
  if (logFd !== null) { try { fs.closeSync(logFd); } catch { /* */ } }
  serverStartedByUs = true;
  serverProc.on('exit', (code, signal) => {
    if (!quitting) console.log('[electron] server.js завершился, код', code, signal || '');
  });
  // До 90 секунд: первый полный реиндекс памяти/план запуск на медленном диске может быть дольше 30с.
  const startedAt = Date.now();
  const waitMs = 90000;
  while (Date.now() - startedAt < waitMs) {
    if (await pingServer(1000)) return true;
    if (serverProc && serverProc.exitCode !== null) {
      serverStartError = `Сервер завершился при запуске (код ${serverProc.exitCode}).`;
      return false;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  serverStartError = `Сервер не ответил за ${Math.round(waitMs / 1000)} секунд.`;
  return false;
}

/* ---------- Автообновление ---------- */
let _updaterInstance = null;
function getUpdater() {
  if (_updaterInstance) return _updaterInstance;
  let userData = APP_ROOT;
  try { userData = app.getPath('userData'); } catch { /* */ }
  _updaterInstance = new Updater({
    app,
    downloadDir: path.join(userData, 'updates'),
    configFile: path.join(userData, 'update-config.json'),
    log: (msg) => { try { console.log('[updater]', msg); } catch { /* */ } },
  });
  return _updaterInstance;
}
async function checkUpdatesInBackground() {
  try {
    const u = getUpdater();
    if (!u.manifestUrl()) return;
    const res = await u.check();
    if (res && res.available && win && !win.isDestroyed()) {
      try { win.webContents.send('ferst:updateAvailable', res); } catch { /* */ }
    }
  } catch { /* автообновление не должно мешать запуску */ }
}

/* ---------- IPC ---------- */
// Обёртка ipcMain.handle: ошибка обработчика не должна превращаться в «Uncaught Exception /
// replyWithError» и окно JS-ошибки. Возвращаем безопасный для канала фолбэк и пишем в electron.log.
const IPC_ERROR_FALLBACKS = {
  'ferst:openExternal': () => false,
  'ferst:openPath': () => '',
  'ferst:capturePage': (err) => ({ ok: false, error: (err && (err.message || String(err))) || 'Не удалось снять скриншот страницы' }),
  'ferst:readClipboardFiles': () => ({ ok: false, files: [], errors: ['Не удалось прочитать буфер обмена'] }),
  'ferst:captureRegion': (err) => ({ ok: false, error: (err && (err.message || String(err))) || 'Не удалось снять область экрана' }),
  'ferst:miniappOpen': (err) => ({ ok: false, error: (err && (err.message || String(err))) || 'Не удалось открыть мини-приложение' }),
  'ferst:miniappShortcut': (err) => ({ ok: false, error: (err && (err.message || String(err))) || 'Не удалось создать ярлык' }),
  'ferst:getWidth': () => WIN_W,
  'ferst:getAppFullscreen': () => false,
  'ferst:toggleAppFullscreen': () => ({ ok: false, fullscreen: false }),
  'ferst:windowMinimize': () => ({ ok: false }),
  'ferst:windowClose': () => ({ ok: false }),
  'ferst:pickFolder': () => null,
  'ferst:pickFile': () => null,
  'ferst:onboardingDone': (err) => ({ ok: false, error: (err && (err.message || String(err))) || 'Не удалось завершить экран приветствия' }),
  'ferst:updaterStatus': () => ({ ok: false, configured: false, error: 'Автообновление недоступно' }),
  'ferst:updaterCheck': (err) => ({ ok: false, available: false, error: (err && (err.message || String(err))) || 'Ошибка проверки обновлений' }),
  'ferst:updaterDownload': (err) => ({ ok: false, error: (err && (err.message || String(err))) || 'Ошибка загрузки обновления' }),
  'ferst:updaterInstall': (err) => ({ ok: false, error: (err && (err.message || String(err))) || 'Ошибка запуска установщика' }),
};
const rawIpcHandle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, listener) => rawIpcHandle(channel, async (event, ...args) => {
  try {
    return await listener(event, ...args);
  } catch (err) {
    if (!isBrokenPipeError(err)) logMainError(`IPC ${channel}`, err);
    const fb = IPC_ERROR_FALLBACKS[channel];
    if (typeof fb === 'function') { try { return fb(err); } catch { return null; } }
    return fb === undefined ? null : fb;
  }
});

ipcMain.on('ferst:getDockCollapsedSync', (event) => {
  try { event.returnValue = !!loadDockCollapsedPref(); } catch { event.returnValue = false; }
});
ipcMain.handle('ferst:openExternal', (_e, url) => {
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) return shell.openExternal(url);
});
ipcMain.handle('ferst:openPath', (_e, p) => {
  if (typeof p === 'string' && p.trim()) {
    let abs = path.isAbsolute(p) ? p : null;
    if (!abs) {
      // путь может быть относительным от рабочей папки пользователя (settings.json), иначе — от папки INFINITY-AGENT
      let ws = null;
      try { ws = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'data', 'settings.json'), 'utf8')).workspace; } catch { /* нет настроек */ }
      const cand = ws ? path.join(ws, p) : null;
      if (cand && fs.existsSync(cand)) abs = cand;
      else abs = path.join(APP_ROOT, p);
    }
    return shell.openPath(abs);
  }
});
// Скриншот webview-страницы: захват в main-процессе (там доступен Buffer), рендерер получает PNG в base64
ipcMain.handle('ferst:capturePage', async (_e, id) => {
  try {
    const wc = webContents.fromId(Number(id));
    if (!wc || wc.isDestroyed()) return { ok: false, error: 'webview не найден (возможно, вкладка закрыта)' };
    const img = await wc.capturePage();
    const size = img.getSize();
    if (!size || !size.width || !size.height) return { ok: false, error: 'Пустой кадр страницы (вкладка ещё не отрисована)' };
    const png = img.toPNG();
    return { ok: true, base64: png.toString('base64'), width: size.width, height: size.height };
  } catch (e) {
    logMainError('IPC ferst:capturePage', e);
    return { ok: false, error: e.message || String(e) };
  }
});
/* ---------- Буфер обмена → вложения чата (картинка/скопированные файлы) ---------- */
ipcMain.handle('ferst:readClipboardFiles', async () => {
  try {
    return await readClipboardFiles(clipboard);
  } catch (e) {
    logMainError('IPC ferst:readClipboardFiles', e);
    return { ok: false, files: [], errors: ['Не удалось прочитать буфер обмена'] };
  }
});
/* ---------- Выделение области экрана → скриншот в чат ---------- */
registerRegionCapture({ ipcMain, BrowserWindow, desktopCapturer, screen, preloadPath: path.join(__dirname, 'region-preload.js') });

ipcMain.handle('ferst:toggle', () => toggleWindow());
ipcMain.handle('ferst:hide', () => { if (win && !win.isDestroyed()) win.hide(); });
// Экран приветствия первого запуска завершён: закрываем welcome-окно и запускаем основное приложение
ipcMain.handle('ferst:onboardingDone', (event) => {
  if (!welcomeWin || welcomeWin.isDestroyed() || event.sender !== welcomeWin.webContents) {
    return { ok: false, error: 'Окно приветствия уже закрыто' };
  }
  if (!isOnboardingComplete()) {
    return { ok: false, error: 'Настройка ещё не сохранена на сервере' };
  }
  onboardingDone = true;
  const ww = welcomeWin;
  welcomeWin = null;
  startMainApp();
  try { if (!ww.isDestroyed()) ww.close(); } catch { /* */ }
  return { ok: true };
});
// Мини-приложения: отдельное окно Electron и ярлык на рабочем столе
ipcMain.handle('ferst:miniappOpen', (_e, payload) => {
  return openMiniAppWindow(String((payload && payload.slug) || ''), String((payload && payload.title) || ''), String((payload && payload.profileId) || ''));
});
ipcMain.handle('ferst:miniappShortcut', async (_e, payload) => {
  const slug = String((payload && payload.slug) || '').trim();
  if (!MINIAPP_SLUG_RE.test(slug)) return { ok: false, error: 'Некорректный slug мини-приложения' };
  const title = String((payload && payload.title) || slug).trim() || slug;
  const args = app.isPackaged
    ? `--miniapp=${slug}`
    : `"${path.join(__dirname, 'main.js')}" --miniapp=${slug}`;
  return createDesktopShortcut({
    title,
    slug,
    targetPath: process.execPath,
    args,
    workingDir: APP_ROOT,
    description: `Мини-приложение INFINITY-AGENT: ${title}`,
    iconPath: ensureAppIconFile(),
  });
});
// Нативный выбор рабочей папки (диалог проводника)
ipcMain.handle('ferst:pickFolder', async () => {
  try {
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      title: 'Выбрать рабочую папку',
      buttonLabel: 'Выбрать',
      properties: ['openDirectory', 'createDirectory'],
    });
    return canceled || !filePaths.length ? null : filePaths[0];
  } catch { return null; }
});
// Выбор файла (например, ZIM) без копирования его содержимого через браузер
ipcMain.handle('ferst:pickFile', async (_e, opts) => {
  try {
    const exts = Array.isArray(opts && opts.extensions) ? opts.extensions.map((x) => String(x).replace(/^\./, '')).filter(Boolean) : [];
    const title = (opts && opts.title) ? String(opts.title) : 'Выбери файл';
    const filters = exts.length ? [{ name: exts.map((x) => x.toUpperCase()).join(' / '), extensions: exts }] : [];
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      title,
      buttonLabel: 'Подключить',
      properties: ['openFile'],
      filters,
    });
    return canceled || !filePaths.length ? null : filePaths[0];
  } catch { return null; }
});
// Свёрнутый режим: окно меняет высоту, прижимаясь нижним краем к экрану.
// В полноэкранном режиме размеры окна не трогаем — управляет только пользователь.
ipcMain.handle('ferst:setCollapsed', (_e, collapsed) => {
  const next = !!collapsed;
  // Запоминаем вид панели сразу при каждом переключении (и при выходе приложения состояние уже сохранено).
  saveDockCollapsedPref(next);
  if (!win || win.isDestroyed() || appFull) return;
  const wa = screen.getPrimaryDisplay().workArea;
  const b = win.getBounds();
  const targetH = Math.min(next ? COLLAPSED_H : EXPANDED_H, wa.height - 40);
  const bottom = b.y + b.height;
  const newY = Math.max(wa.y, Math.min(bottom - targetH, wa.y + wa.height - targetH));
  if (b.height !== targetH) win.setBounds({ x: b.x, y: newY, width: b.width, height: targetH });
});

/* ---------- Меню окна: свернуть / свернуть в док / закрыть и полный экран ---------- */
function notifyAppFullscreen() {
  try {
    if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
      win.webContents.send('ferst:fullscreenChanged', appFull);
    }
  } catch { /* окно уже закрывается */ }
}
ipcMain.handle('ferst:getAppFullscreen', () => !!(win && !win.isDestroyed() && appFull));
ipcMain.handle('ferst:toggleAppFullscreen', (_e, on) => {
  if (!win || win.isDestroyed()) return { ok: false, fullscreen: false };
  const want = on === undefined ? !appFull : !!on;
  if (want === appFull) return { ok: true, fullscreen: appFull, bounds: win.getBounds() };
  if (want) {
    preFullBounds = win.getBounds();
    const disp = screen.getDisplayMatching(preFullBounds) || screen.getPrimaryDisplay();
    const db = disp.bounds;
    appFull = true;
    win.setBounds({ x: db.x, y: db.y, width: db.width, height: db.height });
  } else {
    appFull = false;
    const prev = preFullBounds || win.getBounds();
    preFullBounds = null;
    const disp = screen.getDisplayMatching(prev) || screen.getPrimaryDisplay();
    const wa = disp.workArea;
    // При открытой панели браузера возвращаем окну достаточную ширину под неё
    const wantW = Math.round((baseWidth || WIN_W) + (browserOpen ? BROWSER_PANEL_W : 0));
    const targetW = Math.max(380, Math.min(wantW, wa.width));
    const targetH = Math.max(140, Math.min(Math.round(prev.height || EXPANDED_H), wa.height));
    const x = Math.max(wa.x, Math.min(prev.x, wa.x + wa.width - targetW));
    const y = Math.max(wa.y, Math.min(prev.y, wa.y + wa.height - targetH));
    win.setBounds({ x, y, width: targetW, height: targetH });
  }
  notifyAppFullscreen();
  return { ok: true, fullscreen: appFull, bounds: win.getBounds() };
});
ipcMain.handle('ferst:windowMinimize', () => {
  if (!win || win.isDestroyed()) return { ok: false };
  try { win.minimize(); return { ok: true }; } catch { return { ok: false }; }
});
ipcMain.handle('ferst:windowClose', () => {
  if (!win || win.isDestroyed()) return { ok: false };
  win.close(); // штатное закрытие окна: панель уходит в трей (как раньше)
  return { ok: true };
});

// Ширина окна: запоминаем ширину dock-панели, умеем менять её из UI (ручка справа)
function clampDockWidth(w) {
  if (!win || win.isDestroyed()) return WIN_W;
  const wa = screen.getPrimaryDisplay().workArea;
  const b = win.getBounds();
  const maxW = Math.max(380, wa.x + wa.width - b.x - 8);
  // Когда панель браузера открыта, окно не должно стать уже, чем браузер + минимальный чат:
  // иначе .app (right: 462px) схлопывается и поле ввода становится недоступным.
  const minW = browserOpen ? WIN_W + BROWSER_PANEL_W : 380;
  const lo = Math.min(minW, maxW);
  return Math.max(lo, Math.min(Math.round(Number(w) || WIN_W), maxW));
}
ipcMain.handle('ferst:getWidth', () => {
  if (!win || win.isDestroyed()) return WIN_W;
  return win.getBounds().width;
});
ipcMain.handle('ferst:resizeTo', (_e, w) => {
  if (!win || win.isDestroyed() || appFull) return;
  const b = win.getBounds();
  const target = clampDockWidth(w);
  const nextBase = browserOpen ? Math.max(WIN_W, target - BROWSER_PANEL_W) : target;
  baseWidth = nextBase;
  if (target !== b.width) win.setBounds({ x: b.x, y: b.y, width: target, height: b.height });
});

// Разворот просмотрщика на весь экран: сохраняем границы окна и разворачиваем на дисплей
ipcMain.handle('ferst:browserMaximize', (_e, on) => {
  if (!win || win.isDestroyed()) return;
  if (on) {
    if (browserMax) return;
    browserMax = true;
    preMaxBounds = win.getBounds();
    const disp = screen.getDisplayMatching(preMaxBounds);
    win.setBounds({ x: disp.bounds.x, y: disp.bounds.y, width: disp.bounds.width, height: disp.bounds.height });
  } else if (browserMax) {
    browserMax = false;
    const b = preMaxBounds;
    preMaxBounds = null;
    if (b) win.setBounds(b);
  }
});

// Панель браузера выдвигается наружу: окно расширяется вправо, панель — справа от dock
ipcMain.handle('ferst:expandBrowser', (_e, on) => {
  if (!win || win.isDestroyed()) return;
  if (appFull) {
    // В полноэкранном режиме окно уже занимает весь дисплей: панель браузера просто
    // занимает правую часть, размеры окна не меняем (baseWidth сохраняем для выхода).
    browserOpen = !!on;
    return;
  }
  const wa = screen.getPrimaryDisplay().workArea;
  let b = win.getBounds();
  if (on) {
    if (browserOpen) return;
    browserOpen = true;
    baseWidth = Math.max(WIN_W, b.width);
    const targetW = Math.min(baseWidth + BROWSER_PANEL_W, wa.width);
    const newX = Math.max(wa.x, Math.min(b.x, wa.x + wa.width - targetW));
    win.setBounds({ x: newX, y: b.y, width: targetW, height: b.height });
  } else {
    if (browserMax) {
      browserMax = false;
      const prev = preMaxBounds;
      preMaxBounds = null;
      if (prev) { win.setBounds(prev); b = prev; }
    }
    if (!browserOpen && b.width <= baseWidth) return;
    browserOpen = false;
    const restoreW = Math.min(baseWidth, wa.width);
    // подождём анимацию уезда панели, затем сузим окно обратно до запомненной ширины
    setTimeout(() => {
      if (win && !win.isDestroyed()) {
        const cur = win.getBounds();
        const newX = Math.max(wa.x, Math.min(cur.x, wa.x + wa.width - restoreW));
        win.setBounds({ x: newX, y: cur.y, width: restoreW, height: cur.height });
      }
    }, 260);
  }
});

ipcMain.handle('ferst:updaterStatus', () => {
  try { return getUpdater().status(); } catch (e) { return { ok: false, error: e.message || String(e) }; }
});
ipcMain.handle('ferst:updaterCheck', async () => {
  try { return await getUpdater().check(); } catch (e) { return { ok: false, available: false, error: e.message || String(e) }; }
});
ipcMain.handle('ferst:updaterDownload', async (event, manifest) => {
  try {
    const wc = event && event.sender;
    const res = await getUpdater().download(manifest, {
      onProgress: (p) => { try { if (wc && !wc.isDestroyed()) wc.send('ferst:updateProgress', p); } catch { /* */ } },
    });
    return res;
  } catch (e) { return { ok: false, error: e.message || String(e) }; }
});
ipcMain.handle('ferst:updaterInstall', async (_e, file) => {
  try { return await getUpdater().install(file, { shell, autoQuit: true }); }
  catch (e) { return { ok: false, error: e.message || String(e) }; }
});

/* ---------- Жизненный цикл ---------- */
const launchMiniSlug = getMiniappArg(process.argv);
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  // Второй экземпляр (например, запуск по ярлыку мини-приложения) передаёт аргументы первому и выходит
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    const slug = getMiniappArg(argv);
    if (slug) {
      ensureServer().then((up) => {
        if (!up) { dialog.showErrorBox('INFINITY-AGENT', serverFailText()); return; }
        if (!mainStarted) {
          if (welcomeWin && !welcomeWin.isDestroyed()) { welcomeWin.show(); welcomeWin.focus(); }
          return;
        }
        openMiniAppWindow(slug);
      }).catch(() => {});
      return;
    }
    if (welcomeWin && !welcomeWin.isDestroyed()) {
      welcomeWin.show();
      welcomeWin.focus();
      return;
    }
    // Сервер ещё стартует или вот-вот откроется окно приветствия — whenReady сам покажет нужное окно.
    if (!mainStarted) return;
    if (app.isReady()) showWindow();
    else app.whenReady().then(() => showWindow());
  });

  app.whenReady().then(async () => {
    try { installVoicePermissions(session.defaultSession); } catch { /* */ }
    const up = await ensureServer();
    if (!up) {
      // Без сервера окно всё равно не загрузится — показываем причину и выходим,
      // чтобы не оставался «мёртвый» значок в трее без окна.
      dialog.showErrorBox('INFINITY-AGENT', serverFailText());
      quitting = true;
      app.quit();
      return;
    }
    bootChecked = true;
    if (!isOnboardingComplete()) {
      // Первый запуск: отдельное окно приветствия вместо dock-окна (тема, язык, подключение модели).
      openWelcomeWindow();
      return;
    }
    startMainApp();
    setTimeout(() => { checkUpdatesInBackground(); }, 4000);
  });
}

app.on('activate', () => {
  if (welcomeWin && !welcomeWin.isDestroyed()) {
    welcomeWin.show();
    welcomeWin.focus();
    return;
  }
  if (!bootChecked) return; // сервер ещё стартует — whenReady сам откроет нужное окно
  if (!mainStarted) {
    openWelcomeWindow();
    return;
  }
  if (!win || win.isDestroyed()) createWindow();
  showWindow();
});

let quitFlushStarted = false;
let quitReady = false;
app.on('before-quit', (event) => {
  quitting = true;
  try { saveDockCollapsedPref(loadDockCollapsedPref()); } catch { /* */ }
  const proc = serverProc;
  if (quitReady || !serverStartedByUs || !proc || proc.exitCode !== null) return;
  // Не убиваем сервер сразу: просим его штатно сбросить последние сессии на диск (до 4 с), затем выходим.
  event.preventDefault();
  if (quitFlushStarted) return;
  quitFlushStarted = true;
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    try { if (proc && proc.exitCode === null) proc.kill(); } catch { /* */ }
    quitReady = true;
    setTimeout(() => { try { app.quit(); } catch { /* */ } }, 0);
  };
  const timer = setTimeout(finish, 4000);
  try { proc.once('exit', finish); } catch { /* */ }
  try {
    if (proc.stdin && !proc.stdin.destroyed) {
      proc.stdin.once('error', finish);
      proc.stdin.write('shutdown\n', (err) => { if (err) finish(); });
    } else {
      finish();
    }
  } catch {
    finish();
  }
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
});
