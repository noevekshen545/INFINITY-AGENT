'use strict';
/**
 * Управление компьютером INFINITY-AGENT для Linux (X11/XWayland и частично Wayland), zero-dependency.
 * Использует стандартные утилиты: xdotool, xprop, xrandr, wmctrl, scrot/gnome-screenshot/spectacle/import/grim/maim,
 * ImageMagick convert (обрезка области), tesseract (OCR), xclip/xsel/wl-clipboard, notify-send, xdg-open.
 * Полный набор (окна, мышь, клавиатура, скриншоты, OCR) — в сессии X11/Xorg; в Wayland доступно то, что умеют wtype/grim/wl-clipboard.
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { execFile, spawn } = require('child_process');

const HAS_DISPLAY = () => !!(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const toolCache = new Map();

function run(cmd, args = [], timeout = 8000, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, {
      timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024, encoding: opts.encoding || 'utf8',
      env: { ...process.env, ...(opts.env || {}) },
    }, (err, stdout, stderr) => {
      resolve({
        ok: !err, cmd,
        code: err ? (typeof err.code === 'number' ? err.code : -1) : 0,
        notFound: !!(err && err.code === 'ENOENT'),
        killed: !!(err && err.killed),
        stdout: String(stdout || ''), stderr: String(stderr || ''), error: err ? (err.message || String(err)) : '',
      });
    });
  });
}

async function hasTool(name) {
  if (toolCache.has(name)) return toolCache.get(name);
  const r = await run('/bin/sh', ['-c', 'command -v "$1" >/dev/null 2>&1', 'sh', name], 3000);
  toolCache.set(name, r.ok);
  return r.ok;
}
async function pickTool(names) {
  for (const n of names) if (await hasTool(n)) return n;
  return '';
}
async function xdo(args, timeout = 8000) {
  const r = await run('xdotool', args, timeout);
  if (!r.ok) throw new Error('xdotool: ' + (r.stderr.trim() || r.error || 'ошибка выполнения'));
  return r.stdout;
}
function ensureX11() {
  if (!HAS_DISPLAY()) throw new Error('Нет графической сессии: переменные DISPLAY/WAYLAND_DISPLAY не заданы (запусти INFINITY-AGENT в графическом окружении Linux).');
}

function parseShellKV(out) {
  const o = {};
  for (const line of String(out || '').split(/\r?\n/)) {
    const m = line.match(/^([A-Z_]+)=(-?\d+)$/);
    if (m) o[m[1]] = Number(m[2]);
  }
  return o;
}
function hexId(xid) {
  const n = Number(xid);
  return Number.isFinite(n) ? '0x' + n.toString(16).toLowerCase() : String(xid);
}
function xidOf(hwnd) {
  const s = String(hwnd || '').trim();
  if (/^0x[0-9a-f]+$/i.test(s)) return parseInt(s, 16);
  const n = Number(s);
  if (Number.isFinite(n) && n > 0) return Math.round(n);
  return 0;
}
async function procName(pid) {
  const p = Number(pid);
  if (!p) return '';
  try { return (await fsp.readFile(`/proc/${p}/comm`, 'utf8')).trim(); } catch { /* */ }
  try {
    const cmd = (await fsp.readFile(`/proc/${p}/cmdline`, 'utf8')).split('\0').filter(Boolean);
    return cmd[0] ? path.basename(cmd[0]) : '';
  } catch { return ''; }
}

async function monitors() {
  const list = [];
  const lr = await run('xrandr', ['--listmonitors'], 5000);
  if (lr.ok) {
    for (const line of lr.stdout.split('\n')) {
      const m = line.match(/^\s*(\d+):\s+([+*]*)(\S+)\s+(\d+)\/\d+x(\d+)\/\d+\+(-?\d+)\+(-?\d+)/);
      if (!m) continue;
      list.push({
        index: list.length + 1, name: m[3],
        primary: m[2].includes('+') && m[2].includes('*'), // xrandr: "+*NAME" — primary
        width: Number(m[4]), height: Number(m[5]), x: Number(m[6]), y: Number(m[7]),
      });
    }
    if (list.length && !list.some((m) => m.primary)) {
      const q = await run('xrandr', ['--query'], 5000);
      const pm = q.stdout.match(/^(\S+)\s+connected\s+primary\b/m);
      if (pm) { const hit = list.find((m) => m.name === pm[1]); if (hit) hit.primary = true; }
      if (!list.some((m) => m.primary)) list[0].primary = true;
    }
  }
  if (!list.length) {
    const q = await run('xrandr', ['--query'], 5000);
    if (q.ok) {
      for (const line of q.stdout.split('\n')) {
        const m = line.match(/^(\S+)\s+connected\b(\s+primary)?\s+(\d+)x(\d+)\+(-?\d+)\+(-?\d+)/);
        if (!m) continue;
        list.push({ index: list.length + 1, name: m[1], primary: !!m[2], width: Number(m[3]), height: Number(m[4]), x: Number(m[5]), y: Number(m[6]) });
      }
    }
  }
  if (!list.length) {
    const d = await run('xdpyinfo', [], 5000);
    const dm = d.stdout.match(/dimensions:\s+(\d+)x(\d+)\s+pixels/);
    if (dm) list.push({ index: 1, name: 'display', primary: true, width: Number(dm[1]), height: Number(dm[2]), x: 0, y: 0 });
  }
  if (list.length && !list.some((m) => m.primary)) list[0].primary = true;
  return list;
}

async function cursorPos() {
  const r = await run('xdotool', ['getmouselocation', '--shell'], 4000);
  if (r.ok) {
    const kv = parseShellKV(r.stdout);
    if (kv.X !== undefined && kv.Y !== undefined) return { x: kv.X, y: kv.Y };
  }
  return null;
}

async function windowInfoDecimal(xid, activeId = 0) {
  const idHex = hexId(xid);
  const [nameR, geomR, pidR, xpR] = await Promise.all([
    run('xdotool', ['getwindowname', String(xid)], 4000),
    run('xdotool', ['getwindowgeometry', '--shell', String(xid)], 4000),
    run('xdotool', ['getwindowpid', String(xid)], 4000),
    run('xprop', ['-id', idHex, '_NET_WM_STATE', '_NET_WM_WINDOW_TYPE'], 4000),
  ]);
  const kv = parseShellKV(geomR.stdout);
  if (kv.WIDTH === undefined || kv.HEIGHT === undefined) return null;
  const state = xpR.stdout || '';
  const typeM = state.match(/_NET_WM_WINDOW_TYPE\(ATOM\)\s*=\s*([^\n]+)/);
  const typeText = typeM ? typeM[1] : '';
  if (/_(DESKTOP|DOCK|TOOLTIP|NOTIFICATION|POPUP_MENU|DND)\b/.test(typeText)) return null;
  const pid = Number((pidR.stdout || '').trim()) || 0;
  const title = (nameR.stdout || '').trim();
  return {
    hwnd: idHex, title, pid, process: await procName(pid),
    x: kv.X || 0, y: kv.Y || 0, width: kv.WIDTH || 0, height: kv.HEIGHT || 0,
    active: Number(xid) === Number(activeId),
    minimized: /_NET_WM_STATE_HIDDEN/.test(state),
    maximized: /_NET_WM_STATE_MAXIMIZED_(VERT|HORZ)/.test(state),
  };
}

async function activeWindowRaw() {
  if (!(await hasTool('xdotool'))) return { id: 0, info: null };
  const r = await run('xdotool', ['getactivewindow'], 4000);
  const id = parseInt((r.stdout || '').trim(), 10);
  if (!r.ok || !Number.isFinite(id) || id <= 0) return { id: 0, info: null };
  const info = await windowInfoDecimal(id, id);
  if (info) info.active = true;
  return { id, info };
}

async function listWindows() {
  if (!(await hasTool('xdotool'))) throw new Error('Не установлен xdotool (нужен для окон/мыши/клавиатуры): sudo apt install xdotool');
  const ar = await run('xdotool', ['search', '--onlyvisible', '--name', '.*'], 6000);
  const ids = [...new Set(String(ar.stdout || '').split(/\s+/).map((s) => parseInt(s, 10)).filter((n) => Number.isFinite(n) && n > 0))];
  const active = await activeWindowRaw();
  const out = [];
  // небольшими партиями, чтобы не создавать сотни процессов сразу
  for (let i = 0; i < ids.length && out.length < 100; i += 12) {
    const batch = ids.slice(i, i + 12);
    const infos = await Promise.all(batch.map((id) => windowInfoDecimal(id, active.id)));
    for (const info of infos) if (info) out.push(info);
  }
  out.sort((a, b) => (Number(b.active) - Number(a.active)) || a.title.localeCompare(b.title, 'ru'));
  return out;
}

async function resolveWindow(spec) {
  const s = String(spec || '').trim();
  let xid = 0;
  if (!s || /^active$/i.test(s)) {
    const a = await activeWindowRaw();
    if (!a.id) throw new Error('Нет активного окна');
    if (a.info) return { xid: a.id, info: a.info };
    xid = a.id;
  } else if (/^0x[0-9a-f]+$/i.test(s) || /^\d+$/.test(s)) {
    xid = /^0x/i.test(s) ? parseInt(s, 16) : parseInt(s, 10);
    if (!Number.isFinite(xid) || xid <= 0) throw new Error('Некорректный hwnd окна: ' + s);
  } else {
    const wins = await listWindows();
    const q = s.toLowerCase();
    const hit = wins.find((w) => (w.title || '').toLowerCase().includes(q)) || wins.find((w) => (w.process || '').toLowerCase().includes(q));
    if (!hit) throw new Error(`Окно «${s}» не найдено. Список окон — pc_windows.`);
    return { xid: xidOf(hit.hwnd), info: hit };
  }
  const active = await activeWindowRaw();
  const info = await windowInfoDecimal(xid, active.id);
  if (!info) {
    // окно могло быть скрыто/без геометрии — пробуем wmctrl -ia для фокуса, но вернём хотя бы id
    return { xid, info: { hwnd: hexId(xid), title: s, pid: 0, process: '', x: 0, y: 0, width: 0, height: 0, active: false, minimized: false, maximized: false } };
  }
  return { xid, info };
}

async function cmdInfo() {
  ensureX11();
  const [mons, cursor, active, wins] = await Promise.all([
    monitors(), cursorPos(), activeWindowRaw(),
    hasTool('xdotool') ? run('xdotool', ['search', '--onlyvisible', '--name', '.*'], 5000).then((r) => r.stdout.split(/\s+/).filter(Boolean).length) : Promise.resolve(0),
  ]);
  const vs = mons.length
    ? { x: Math.min(...mons.map((m) => m.x)), y: Math.min(...mons.map((m) => m.y)), width: Math.max(...mons.map((m) => m.x + m.width)) - Math.min(...mons.map((m) => m.x)), height: Math.max(...mons.map((m) => m.y + m.height)) - Math.min(...mons.map((m) => m.y)) }
    : { x: 0, y: 0, width: 0, height: 0 };
  return { ok: true, monitors: mons, virtualScreen: vs, cursor, activeWindow: active.info, windowsCount: wins };
}

async function cmdWindows(args) {
  ensureX11();
  let list = await listWindows();
  const filter = String(args.filter || '').trim().toLowerCase();
  if (filter) list = list.filter((w) => (w.title || '').toLowerCase().includes(filter) || (w.process || '').toLowerCase().includes(filter));
  const limit = Math.max(1, Math.min(100, Math.round(Number(args.limit) || 40)));
  list = list.slice(0, limit);
  return { ok: true, windows: list, count: list.length };
}

async function cmdWindow(args) {
  ensureX11();
  const act = String(args.action2 || '').toLowerCase();
  const found = await resolveWindow(args.window);
  const idDec = String(found.xid);
  const idHex = hexId(found.xid);
  const hasWmctrl = await hasTool('wmctrl');
  if (act === 'focus' || act === 'activate') {
    let ok = false;
    if (hasWmctrl) ok = (await run('wmctrl', ['-i', '-a', idHex], 6000)).ok;
    if (!ok) { try { await xdo(['windowactivate', '--sync', idDec], 6000); ok = true; } catch { ok = false; } }
    if (!ok) { try { await xdo(['windowraise', idDec], 4000); ok = true; } catch { /* */ } }
    await sleep(180);
    const active = await activeWindowRaw();
    const focused = !!(active.info && (active.id === found.xid || active.info.hwnd === idHex));
    return { ok: true, window: active.info && active.id === found.xid ? active.info : (await windowInfoDecimal(found.xid, active.id)) || found.info, activeWindow: active.info, focused };
  }
  if (act === 'minimize') {
    let ok = false;
    if (hasWmctrl) ok = (await run('wmctrl', ['-i', '-r', idHex, '-b', 'add,hidden'], 5000)).ok;
    if (!ok) { try { await xdo(['windowminimize', idDec], 5000); ok = true; } catch { ok = false; } }
    if (!ok) throw new Error('Не удалось свернуть окно (нужен wmctrl или оконный менеджер EWMH): sudo apt install wmctrl');
  } else if (act === 'maximize') {
    const r = hasWmctrl ? await run('wmctrl', ['-i', '-r', idHex, '-b', 'add,maximized_vert,maximized_horz'], 5000) : { ok: false };
    if (!r.ok) throw new Error('Не удалось развернуть окно (нужен wmctrl): sudo apt install wmctrl');
  } else if (act === 'restore') {
    let r = hasWmctrl ? await run('wmctrl', ['-i', '-r', idHex, '-b', 'remove,maximized_vert,maximized_horz,hidden'], 5000) : { ok: false };
    try { await xdo(['windowmap', idDec], 4000); } catch { /* */ }
    if (hasWmctrl) { try { await run('wmctrl', ['-i', '-a', idHex], 4000); } catch { /* */ } }
    if (!r.ok) throw new Error('Не удалось восстановить окно (нужен wmctrl): sudo apt install wmctrl');
  } else if (act === 'close') {
    let ok = false;
    if (hasWmctrl) ok = (await run('wmctrl', ['-i', '-c', idHex], 5000)).ok;
    if (!ok) { try { await xdo(['windowclose', idDec], 5000); ok = true; } catch { ok = false; } }
    if (!ok) throw new Error('Не удалось закрыть окно (нужен wmctrl или xdotool)');
    await sleep(120);
    return { ok: true, hwnd: idHex, title: found.info.title, closed: true };
  } else if (act === 'move') {
    if (Number.isFinite(args.x) && Number.isFinite(args.y) && args.x !== null && args.y !== null) {
      await xdo(['windowmove', idDec, String(Math.round(args.x)), String(Math.round(args.y))], 5000);
    }
    if (Number.isFinite(args.width) && Number.isFinite(args.height) && args.width !== null && args.height !== null && args.width > 0 && args.height > 0) {
      await xdo(['windowsize', idDec, String(Math.round(args.width)), String(Math.round(args.height))], 5000);
    }
    await sleep(120);
  } else throw new Error('Неизвестное действие окна: ' + act);
  await sleep(120);
  const active = await activeWindowRaw();
  const w = (await windowInfoDecimal(found.xid, active.id)) || found.info;
  return { ok: true, window: w, activeWindow: active.info, title: w.title, hwnd: idHex };
}

function btnNum(button) {
  const b = String(button || 'left').toLowerCase();
  return b === 'right' ? 3 : b === 'middle' || b === 'middle_click' ? 2 : 1;
}
async function mouseMove(x, y) {
  await xdo(['mousemove', '--sync', String(Math.round(Number(x))), String(Math.round(Number(y)))], 5000);
}
async function cmdMouse(args) {
  ensureX11();
  if (!(await hasTool('xdotool'))) throw new Error('Не установлен xdotool (управление мышью): sudo apt install xdotool');
  const act = String(args.action2 || '').toLowerCase();
  const hasX = args.x !== undefined && args.x !== null && Number.isFinite(Number(args.x));
  const hasY = args.y !== undefined && args.y !== null && Number.isFinite(Number(args.y));
  const btn = btnNum(args.button);
  if (act === 'move') await mouseMove(args.x, args.y);
  else if (act === 'click' || act === 'double_click' || act === 'right_click' || act === 'middle_click') {
    if (hasX && hasY) await mouseMove(args.x, args.y);
    const b = act === 'right_click' ? 3 : (act === 'middle_click' ? 2 : btn);
    if (act === 'double_click') await xdo(['click', '--repeat', '2', '--delay', '80', String(b)], 5000);
    else await xdo(['click', String(b)], 5000);
  } else if (act === 'down') await xdo(['mousedown', String(btn)], 5000);
  else if (act === 'up') await xdo(['mouseup', String(btn)], 5000);
  else if (act === 'drag') {
    const dur = Math.max(80, Math.min(5000, Math.round(Number(args.duration) || 400)));
    await mouseMove(args.x, args.y);
    await xdo(['mousedown', String(btn)], 5000);
    const steps = Math.max(2, Math.min(24, Math.round(dur / 35)));
    const x0 = Number(args.x), y0 = Number(args.y), x1 = Number(args.to_x), y1 = Number(args.to_y);
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      await xdo(['mousemove', String(Math.round(x0 + (x1 - x0) * t)), String(Math.round(y0 + (y1 - y0) * t))], 4000);
      await sleep(Math.max(1, Math.floor(dur / steps / 2)));
    }
    await xdo(['mouseup', String(btn)], 5000);
  } else if (act === 'scroll') {
    if (hasX && hasY) await mouseMove(args.x, args.y);
    const amt = Math.round(Number(args.amount) || 0);
    if (amt) {
      const button = amt > 0 ? '4' : '5';
      await xdo(['click', '--repeat', String(Math.min(50, Math.abs(amt))), '--delay', '18', button], 8000);
    }
  } else throw new Error('Неизвестное действие мыши: ' + args.action2);
  await sleep(60);
  return { ok: true, cursor: await cursorPos() };
}

const KEYMAP = {
  enter: 'Return', return: 'Return', esc: 'Escape', escape: 'Escape', tab: 'Tab', backspace: 'BackSpace',
  delete: 'Delete', del: 'Delete', insert: 'Insert', ins: 'Insert', space: 'space', spacebar: 'space',
  up: 'Up', down: 'Down', left: 'Left', right: 'Right', home: 'Home', end: 'End',
  pageup: 'Prior', pgup: 'Prior', pagedown: 'Next', pgdn: 'Next', printscreen: 'Print', print: 'Print',
  pause: 'Pause', capslock: 'Caps_Lock', numlock: 'Num_Lock', scrolllock: 'Scroll_Lock', menu: 'Menu',
  win: 'Super_L', super: 'Super_L', meta: 'Super_L', cmd: 'Super_L', command: 'Super_L',
  ctrl: 'ctrl', control: 'ctrl', alt: 'Alt_L', option: 'Alt_L', shift: 'Shift_L', fn: 'XF86WakeUp',
  minus: 'minus', equal: 'equal', plus: 'plus', comma: 'comma', period: 'period', dot: 'period', slash: 'slash',
  backslash: 'backslash', semicolon: 'semicolon', apostrophe: 'apostrophe', grave: 'grave', bracketleft: 'bracketleft', bracketright: 'bracketright',
};
function mapKey(tok) {
  const raw = String(tok || '').trim();
  const low = raw.toLowerCase();
  if (KEYMAP[low]) return KEYMAP[low];
  if (/^f([1-9]|1[0-2])$/.test(low)) return low.toUpperCase();
  if (raw.length === 1) return raw;
  return raw;
}
function keyTokens(keys) {
  if (Array.isArray(keys)) return keys.map((x) => String(x || '').trim()).filter(Boolean);
  return String(keys || '').split('+').map((s) => s.trim()).filter(Boolean);
}
async function cmdKeyboard(args) {
  ensureX11();
  const act = String(args.action2 || '').toLowerCase();
  const hasXdo = await hasTool('xdotool');
  const hasWtype = await hasTool('wtype');
  if (act === 'type') {
    const text = String(args.text === undefined || args.text === null ? '' : args.text);
    if (!text) throw new Error('Пустой text');
    if (hasXdo) {
      const parts = text.split('\n');
      for (let i = 0; i < parts.length; i++) {
        if (parts[i]) await xdo(['type', '--clearmodifiers', '--delay', '8', '--', parts[i]], Math.max(10000, text.length * 120));
        if (i < parts.length - 1) await xdo(['key', 'Return'], 4000);
      }
      return { ok: true, chars: text.length };
    }
    if (hasWtype) {
      const r = await run('wtype', ['--', text], Math.max(10000, text.length * 120));
      if (!r.ok) throw new Error('wtype: ' + (r.stderr.trim() || r.error));
      return { ok: true, chars: text.length };
    }
    throw new Error('Для ввода текста установи xdotool (X11): sudo apt install xdotool, либо wtype (Wayland)');
  }
  if (act === 'press') {
    const toks = keyTokens(args.keys !== undefined ? args.keys : args.key);
    if (!toks.length) throw new Error('Пустой keys');
    if (hasXdo) {
      const combo = toks.map(mapKey).join('+');
      await xdo(['key', '--clearmodifiers', combo], 8000);
      return { ok: true, keys: toks.join('+') };
    }
    if (hasWtype) {
      const wtArgs = [];
      const mods = { ctrl: 'ctrl', control: 'ctrl', alt: 'alt', shift: 'shift', super: 'logo', win: 'logo', meta: 'logo' };
      const modsUsed = [];
      let key = '';
      for (const t of toks) { const low = t.toLowerCase(); if (mods[low]) { wtArgs.push('-M', mods[low]); modsUsed.push(mods[low]); } else key = mapKey(t); }
      if (!key) throw new Error('Не указана основная клавиша');
      wtArgs.push('-k', key); for (const m of modsUsed) wtArgs.push('-m', m);
      const r = await run('wtype', wtArgs, 8000);
      if (!r.ok) throw new Error('wtype: ' + (r.stderr.trim() || r.error));
      return { ok: true, keys: toks.join('+') };
    }
    throw new Error('Для нажатия клавиш установи xdotool (X11) или wtype (Wayland)');
  }
  if (act === 'down' || act === 'up') {
    const key = mapKey(args.key || '');
    if (!key) throw new Error('Пустой key');
    if (!hasXdo) throw new Error('Удержание клавиш доступно через xdotool (X11): sudo apt install xdotool');
    await xdo([act === 'down' ? 'keydown' : 'keyup', key], 5000);
    return { ok: true, key: String(args.key || key) };
  }
  throw new Error('Неизвестное действие клавиатуры: ' + args.action2);
}

function pngSize(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(24);
    fs.readSync(fd, buf, 0, 24, 0);
    fs.closeSync(fd);
    if (buf.slice(0, 8).toString('hex') !== '89504e470d0a1a0a') return null;
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  } catch { return null; }
}
function removeQuiet(file) { try { fs.unlinkSync(file); } catch { /* */ } }

async function captureFull(outFile) {
  const candidates = [
    ['scrot', ['-o', outFile]],
    ['gnome-screenshot', ['-f', outFile]],
    ['spectacle', ['-b', '-n', '-o', outFile]],
    ['import', ['-window', 'root', outFile]],
    ['grim', [outFile]],
    ['maim', [outFile]],
    ['xfce4-screenshooter', ['-f', '-s', outFile]],
  ];
  const errors = [];
  for (const [cmd, args] of candidates) {
    if (!(await hasTool(cmd))) continue;
    removeQuiet(outFile);
    const r = await run(cmd, args, 15000);
    try { if (fs.existsSync(outFile) && fs.statSync(outFile).size > 100) return { ok: true, tool: cmd }; } catch { /* */ }
    errors.push(`${cmd}: ${(r.stderr || r.error || '').trim().slice(0, 120) || 'нет файла'}`);
  }
  throw new Error('Не удалось сделать скриншот. Установи scrot, gnome-screenshot, spectacle, imagemagick или grim. ' + (errors.join('; ') || 'нет подходящей утилиты'));
}

async function cropImage(src, dst, geom) {
  const x = Math.max(0, Math.round(geom.x)), y = Math.max(0, Math.round(geom.y));
  const w = Math.max(1, Math.round(geom.width)), h = Math.max(1, Math.round(geom.height));
  const im = (await hasTool('magick')) ? 'magick' : ((await hasTool('convert')) ? 'convert' : '');
  if (!im) throw new Error('Для скриншота области/окна установи ImageMagick (convert): sudo apt install imagemagick');
  const args = im === 'magick' ? ['convert', src, '-crop', `${w}x${h}+${x}+${y}`, '+repage', dst] : [src, '-crop', `${w}x${h}+${x}+${y}`, '+repage', dst];
  const r = await run(im, args, 15000);
  if (!r.ok) throw new Error('ImageMagick: ' + (r.stderr.trim() || r.error));
}

async function ocrImage(pngFile, offsetX = 0, offsetY = 0) {
  if (!(await hasTool('tesseract'))) return { ok: false, error: 'tesseract не установлен (sudo apt install tesseract-ocr tesseract-ocr-rus)' };
  const parse = (tsv, offX, offY) => {
    const lines = new Map();
    const rows = String(tsv || '').split(/\r?\n/);
    for (const row of rows.slice(1)) {
      const p = row.split('\t');
      if (p.length < 12) continue;
      const level = Number(p[0]);
      if (level !== 5) continue;
      const text = p.slice(11).join('\t').trim();
      if (!text) continue;
      const key = `${p[1]}-${p[2]}-${p[3]}-${p[4]}`;
      const left = Number(p[6]), top = Number(p[7]), w = Number(p[8]), h = Number(p[9]);
      if (!Number.isFinite(left) || !Number.isFinite(top)) continue;
      const cur = lines.get(key) || { words: [], minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
      cur.words.push(text);
      cur.minX = Math.min(cur.minX, left); cur.minY = Math.min(cur.minY, top);
      cur.maxX = Math.max(cur.maxX, left + w); cur.maxY = Math.max(cur.maxY, top + h);
      lines.set(key, cur);
    }
    const out = [];
    for (const l of lines.values()) {
      if (!l.words.length) continue;
      out.push({
        text: l.words.join(' '),
        cx: Math.round((l.minX + l.maxX) / 2 + offX),
        cy: Math.round((l.minY + l.maxY) / 2 + offY),
      });
    }
    return out;
  };
  for (const langs of ['rus+eng', 'eng', '']) {
    const args = [pngFile, 'stdout', '--psm', '3'];
    if (langs) { args.push('-l', langs); }
    args.push('tsv');
    const r = await run('tesseract', args, 45000);
    if (r.ok) return { ok: true, lines: parse(r.stdout, offsetX, offsetY) };
    if (r.stderr && /Failed to load|traineddata|not found|Error opening data file/i.test(r.stderr) && langs !== '') continue;
    return { ok: false, error: (r.stderr || r.error || 'ошибка tesseract').trim().slice(0, 400) };
  }
  return { ok: false, error: 'OCR не выполнен: нет языковых данных tesseract' };
}

async function cmdScreenshot(args) {
  ensureX11();
  const outPath = String(args.path || '').trim();
  if (!outPath) throw new Error('Не указан путь для сохранения скриншота');
  const scope = String(args.scope || 'all');
  const mons = await monitors();
  const active = await activeWindowRaw();
  let geom = null;
  let winInfo = null;
  if (scope === 'primary') {
    const m = mons.find((x) => x.primary) || mons[0];
    if (!m) throw new Error('Не удалось определить основной монитор (xrandr/xdpyinfo)');
    geom = { x: m.x, y: m.y, width: m.width, height: m.height };
  } else if (scope === 'monitor') {
    const idx = Math.max(1, Math.round(Number(args.monitor) || 1)) - 1;
    const m = mons[idx] || mons[0];
    if (!m) throw new Error('Монитор не найден');
    geom = { x: m.x, y: m.y, width: m.width, height: m.height };
  } else if (scope === 'active_window') {
    if (!active.info) throw new Error('Нет активного окна');
    winInfo = active.info;
    geom = { x: winInfo.x, y: winInfo.y, width: winInfo.width, height: winInfo.height };
  } else if (scope === 'window') {
    const w = await resolveWindow(args.window || '');
    winInfo = w.info;
    geom = { x: winInfo.x, y: winInfo.y, width: winInfo.width, height: winInfo.height };
  }
  await fsp.mkdir(path.dirname(outPath), { recursive: true });
  let tool = '';
  let tmpFull = null;
  try {
    if (!geom) {
      const cap = await captureFull(outPath);
      tool = cap.tool;
    } else {
      const full = outPath + '.full-' + process.pid + '.png';
      tmpFull = full;
      try {
        const cap = await captureFull(full);
        tool = cap.tool;
        await cropImage(full, outPath, geom);
      } catch (e) {
        // запасной путь: снимок активного окна специализированной утилитой
        if ((scope === 'active_window' || scope === 'window') && await hasTool('scrot')) {
          removeQuiet(outPath);
          const r = await run('scrot', ['-u', '-o', outPath], 15000);
          try { if (fs.existsSync(outPath) && fs.statSync(outPath).size > 100) { tool = 'scrot -u'; geom = null; } else throw e; } catch { throw e; }
        } else throw e;
      }
    }
    const dim = pngSize(outPath);
    if (!dim) throw new Error('Скриншот сохранён, но не удалось прочитать PNG: ' + outPath);
    const st = await fsp.stat(outPath);
    const originX = geom ? Math.max(0, Math.round(geom.x)) : 0;
    const originY = geom ? Math.max(0, Math.round(geom.y)) : 0;
    let ocr = null;
    if (args.ocr !== false) ocr = await ocrImage(outPath, originX, originY);
    return {
      ok: true, path: outPath, width: dim.width, height: dim.height, bytes: st.size,
      originX, originY, scope, tool, windowTitle: winInfo ? winInfo.title : '',
      activeWindow: active.info, cursor: await cursorPos(), ocr,
    };
  } finally {
    if (tmpFull) removeQuiet(tmpFull);
  }
}

async function cmdLaunch(args) {
  const target = String(args.target || '').trim();
  if (!target) throw new Error('Пустой target');
  const extra = String(args.args || '').trim();
  const isUrl = /^(https?:|mailto:|file:)/i.test(target);
  const isExisting = !isUrl && fs.existsSync(target);
  const openWith = async (what) => {
    const opener = await pickTool(['xdg-open', 'gio', 'kde-open5', 'kde-open', 'exo-open']);
    if (!opener) throw new Error('Не найден xdg-open (установи xdg-utils: sudo apt install xdg-utils)');
    const a = opener === 'gio' ? ['open', what] : [what];
    const child = spawn(opener, a, { detached: true, stdio: 'ignore', env: { ...process.env } });
    child.unref();
    return { ok: true, target: what, pid: child.pid || 0 };
  };
  if (isUrl || isExisting) return await openWith(target);
  // программа с аргументами: spawn без shell, если бинарник найден; иначе через sh (как в Start-Process)
  const argv = extra ? extra.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g).map((s) => s.replace(/^["']|["']$/g, '')) : [];
  if (!/[\s|&;<>()$`\\]/.test(target) && !extra) {
    const child = spawn(target, [], { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    await sleep(120);
    if (child.pid) { child.unref(); return { ok: true, target, pid: child.pid }; }
  }
  const cmdLine = extra ? `${target} ${extra}` : target;
  const child = spawn('/bin/sh', ['-c', `${cmdLine} >/dev/null 2>&1 & echo $!`], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  let out = '';
  child.stdout.on('data', (c) => { out += String(c); });
  child.unref();
  await sleep(180);
  const pid = parseInt(out.trim(), 10) || child.pid || 0;
  return { ok: true, target, pid };
}

async function runPc(args = {}, timeout = 30000) {
  ensureX11();
  const action = String(args.action || '').toLowerCase();
  if (action === 'info') return await cmdInfo();
  if (action === 'windows') return await cmdWindows(args);
  if (action === 'screenshot') return await cmdScreenshot(args);
  if (action === 'window') return await cmdWindow(args);
  if (action === 'mouse') return await cmdMouse(args);
  if (action === 'keyboard') return await cmdKeyboard(args);
  if (action === 'launch') return await cmdLaunch(args);
  throw new Error('Неизвестное действие PC-команды: ' + action);
}

module.exports = { runPc, mapKey, monitors, listWindows, pngSize, parseShellKV };
