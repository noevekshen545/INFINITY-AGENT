'use strict';
/**
 * Запись экрана (скринкаст) через ffmpeg, если он установлен.
 * Windows: gdigrab (desktop); Linux: x11grab (DISPLAY); macOS: avfoundation.
 * Без ffmpeg инструмент не падает молча, а возвращает понятную ошибку с подсказкой.
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const recordingListeners = new Set();
function onRecording(fn) {
  if (typeof fn === 'function') recordingListeners.add(fn);
  return () => recordingListeners.delete(fn);
}
function emitRecording(ev) {
  for (const fn of [...recordingListeners]) {
    try { fn(ev); } catch { /* слушатель не должен ломать инструмент */ }
  }
}

let _ffmpegCache;
function probeFfmpeg(cmd) {
  try {
    const r = spawnSync(cmd, ['-hide_banner', '-version'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    if (r && r.status === 0 && r.stdout) {
      const m = /ffmpeg version\s+([^\s]+)/i.exec(r.stdout);
      if (m) return m[1];
    }
  } catch { /* нет команды */ }
  return null;
}

/** Найти ffmpeg: FFMPEG_PATH → PATH → типичные места установки (WinGet, Program Files). */
function findFfmpeg() {
  if (_ffmpegCache !== undefined) return _ffmpegCache;
  const candidates = [];
  const runtimeTools = require('../runtime-tools');
  if (process.env.FFMPEG_PATH) candidates.push(String(process.env.FFMPEG_PATH));
  const bundledFf = runtimeTools.ffmpegBundled();
  if (bundledFf) candidates.push(bundledFf);
  candidates.push('ffmpeg');
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || '';
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    if (local) {
      candidates.push(path.join(local, 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe'));
      const pkgs = path.join(local, 'Microsoft', 'WinGet', 'Packages');
      try {
        for (const name of fs.readdirSync(pkgs)) {
          if (!/ffmpeg/i.test(name)) continue;
          const stack = [[path.join(pkgs, name), 0]];
          while (stack.length) {
            const [dir, depth] = stack.pop();
            let ents = [];
            try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
            for (const e of ents) {
              if (e.isFile() && /^ffmpeg\.exe$/i.test(e.name)) candidates.push(path.join(dir, e.name));
              else if (e.isDirectory() && depth < 4) stack.push([path.join(dir, e.name), depth + 1]);
            }
          }
        }
      } catch { /* нет каталога WinGet */ }
    }
    candidates.push(path.join(pf, 'ffmpeg', 'bin', 'ffmpeg.exe'), 'C:\\ffmpeg\\bin\\ffmpeg.exe');
  }
  for (const cmd of candidates) {
    if (!cmd) continue;
    if (cmd !== 'ffmpeg' && !fs.existsSync(cmd)) continue;
    const version = probeFfmpeg(cmd);
    if (version) { _ffmpegCache = { cmd, version }; return _ffmpegCache; }
  }
  _ffmpegCache = null;
  return null;
}

function parseRegion(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  let x, y, w, h;
  if (Array.isArray(raw)) {
    [x, y, w, h] = raw.map(Number);
  } else if (typeof raw === 'string') {
    const p = raw.trim().split(/[,\sxх:]+/).filter(Boolean).map(Number);
    [x, y, w, h] = p;
  } else if (typeof raw === 'object') {
    x = Number(raw.x); y = Number(raw.y);
    w = Number(raw.w !== undefined ? raw.w : raw.width);
    h = Number(raw.h !== undefined ? raw.h : raw.height);
  }
  if (![x, y, w, h].every(Number.isFinite)) throw new Error('Некорректный region: ожидается {x, y, w, h} (например, {"x":0,"y":0,"w":1280,"h":720})');
  x = Math.round(x); y = Math.round(y); w = Math.round(w); h = Math.round(h);
  if (w <= 0 || h <= 0) throw new Error('region: ширина и высота должны быть больше 0');
  if (w > 16384 || h > 16384) throw new Error('region слишком большой (максимум 16384×16384)');
  return { x, y, w, h };
}

/** Собрать аргументы ffmpeg (чистая функция — используется в тестах). */
function buildFfmpegArgs(opts = {}) {
  const platform = opts.platform || process.platform;
  const durationSec = Number(opts.durationSec) || 5;
  const fps = Number(opts.fps) || 15;
  const region = opts.region || null;
  const format = opts.format === 'gif' ? 'gif' : 'mp4';
  const output = opts.output;
  if (!output) throw new Error('buildFfmpegArgs: не указан output');
  const args = ['-y', '-hide_banner', '-loglevel', 'error'];
  const filters = [];
  if (platform === 'win32') {
    args.push('-f', 'gdigrab', '-framerate', String(fps), '-draw_mouse', opts.drawMouse === false ? '0' : '1');
    if (region) args.push('-offset_x', String(region.x), '-offset_y', String(region.y), '-video_size', `${region.w}x${region.h}`);
    args.push('-i', 'desktop');
  } else if (platform === 'darwin') {
    args.push('-f', 'avfoundation', '-framerate', String(fps), '-i', '1:none');
    if (region) filters.push(`crop=${region.w}:${region.h}:${region.x}:${region.y}`);
  } else {
    const disp = String(opts.display || process.env.DISPLAY || ':0.0');
    args.push('-f', 'x11grab', '-framerate', String(fps), '-draw_mouse', opts.drawMouse === false ? '0' : '1');
    if (region) {
      args.push('-video_size', `${region.w}x${region.h}`, '-i', `${disp}+${region.x},${region.y}`);
    } else {
      args.push('-i', disp);
    }
  }
  if (format === 'gif') {
    filters.push("fps=10,scale='min(960,iw)':-2:flags=lanczos");
    args.push('-t', String(durationSec), '-an', '-vf', filters.join(','), '-loop', '0', output);
  } else {
    filters.push('scale=trunc(iw/2)*2:trunc(ih/2)*2');
    args.push('-t', String(durationSec), '-an', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23', '-pix_fmt', 'yuv420p', '-vf', filters.join(','), '-movflags', '+faststart', output);
  }
  return args;
}

function killChild(child) {
  if (!child) return;
  try {
    if (process.platform === 'win32' && child.pid) {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => { try { child.kill(); } catch { /* */ } });
    } else {
      try { child.kill('SIGKILL'); } catch { /* */ }
    }
  } catch { try { child.kill(); } catch { /* */ } }
}

const mediaTools = [
  {
    name: 'screen_record',
    description: 'Записать скринкаст экрана (видео) через ffmpeg: mp4 (H.264) или gif, со звуком не работает (только видео). Нужен установленный ffmpeg (ищет в PATH, FFMPEG_PATH и WinGet-каталогах); если ffmpeg нет — вернёт понятную ошибку, для статичных снимков используй pc_screenshot. Параметры: duration_sec (по умолчанию 5, до 300), fps (по умолчанию 15, до 30), region {x,y,w,h} — только часть экрана, format mp4|gif, path — куда сохранить в рабочей папке (по умолчанию screenshots/screen-<время>.<формат>), show:true — сразу открыть запись в панели браузера. Windows: gdigrab, Linux: x11grab (DISPLAY), macOS: avfoundation.',
    parameters: {
      type: 'object',
      properties: {
        duration_sec: { type: 'number', description: 'Длительность записи в секундах (0.5..300, по умолчанию 5)' },
        fps: { type: 'number', description: 'Кадров в секунду (1..30, по умолчанию 15)' },
        region: { description: 'Область экрана: {x,y,w,h} или [x,y,w,h] (необязательно; по умолчанию весь экран)' },
        format: { type: 'string', enum: ['mp4', 'gif'], description: 'Формат: mp4 (по умолчанию) или gif' },
        path: { type: 'string', description: 'Путь сохранения относительно рабочей папки (по умолчанию screenshots/screen-<время>.<формат>)' },
        overwrite: { type: 'boolean', description: 'Перезаписать существующий файл (по умолчанию false)' },
        draw_mouse: { type: 'boolean', description: 'Показывать курсор мыши (по умолчанию true; поддерживается gdigrab/x11grab)' },
        show: { type: 'boolean', description: 'Сразу открыть готовую запись в панели браузера (по умолчанию false)' },
        timeout_ms: { type: 'number', description: 'Дополнительный таймаут сверх длительности записи (по умолчанию 30000)' },
      },
      required: [],
    },
    async execute(args, ctx) {
      args = args || {};
      const root = (ctx && ctx.root) || process.cwd();
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      let format = String(args.format || '').toLowerCase();
      let rel = String(args.path || '').trim();
      if (rel) rel = rel.replace(/\\/g, '/');
      const ext = path.extname(rel).toLowerCase();
      if (ext && ext !== '.mp4' && ext !== '.gif') throw new Error('screen_record поддерживает только .mp4 и .gif');
      if (!format) format = ext === '.gif' ? 'gif' : 'mp4';
      if (format !== 'mp4' && format !== 'gif') throw new Error('format: поддерживаются mp4 и gif');
      if (!rel) rel = `screenshots/screen-${stamp}.${format}`;
      else if (!ext) rel += '.' + format;
      else if (ext !== '.' + format) throw new Error(`Формат ${format} не совпадает с расширением файла ${ext}`);
      const abs = path.resolve(root, rel);
      const relCheck = path.relative(root, abs);
      if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) throw new Error('путь записи вне рабочей папки');
      const relPosix = relCheck.replace(/\\/g, '/');
      const overwrite = args.overwrite === true;
      if (!overwrite && fs.existsSync(abs)) throw new Error(`Файл уже существует: ${relPosix}. Укажи другое имя или overwrite:true.`);
      const durationSec = Math.min(Math.max(Number(args.duration_sec) || 5, 0.5), 300);
      const fps = Math.min(Math.max(Math.round(Number(args.fps) || 15), 1), 30);
      const region = parseRegion(args.region);
      const extraTimeout = Math.min(Math.max(Number(args.timeout_ms) || 30000, 5000), 60000);
      const timeoutMs = Math.min(durationSec * 1000 + extraTimeout, 380000);
      const ffmpeg = findFfmpeg();
      if (!ffmpeg) {
        throw new Error('ffmpeg не найден. Установи FFmpeg (например: winget install Gyan.FFmpeg) или задай FFMPEG_PATH; для статичных снимков используй pc_screenshot.');
      }
      await fsp.mkdir(path.dirname(abs), { recursive: true });
      const ffArgs = buildFfmpegArgs({ platform: process.platform, durationSec, fps, region, format, output: abs, drawMouse: args.draw_mouse !== false });
      const signal = ctx && ctx.signal;
      const { code, stderr, error } = await new Promise((resolve) => {
        let child;
        try {
          child = spawn(ffmpeg.cmd, ffArgs, { cwd: root, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
        } catch (e) { resolve({ code: -1, stderr: '', error: e }); return; }
        const errBufs = [];
        let errLen = 0;
        let timedOut = false, aborted = false, settled = false;
        const MAX_ERR = 256 * 1024;
        const finish = (val) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (signal) signal.removeEventListener('abort', onAbort);
          resolve(val);
        };
        const onAbort = () => { aborted = true; killChild(child); };
        const timer = setTimeout(() => { timedOut = true; killChild(child); }, timeoutMs);
        child.stderr.on('data', (c) => {
          if (errLen < MAX_ERR) { const b = c.length > MAX_ERR - errLen ? c.subarray(0, MAX_ERR - errLen) : c; errBufs.push(b); errLen += b.length; }
        });
        child.on('error', (err) => finish({ code: -1, stderr: '', error: err }));
        child.on('close', (exitCode, sig) => {
          let stderr = Buffer.concat(errBufs).toString('utf8');
          if (timedOut) stderr += `\n[превышен таймаут ${timeoutMs} мс — запись остановлена]`;
          if (aborted || (signal && signal.aborted)) stderr += '\n[запись остановлена пользователем]';
          finish({ code: exitCode === null || exitCode === undefined ? (sig ? 1 : 0) : exitCode, stderr });
        });
        if (signal) {
          if (signal.aborted) onAbort();
          else signal.addEventListener('abort', onAbort, { once: true });
        }
      });
      if (error) {
        if (error.code === 'ENOENT') throw new Error('ffmpeg не найден (команда не запустилась). Установи FFmpeg или задай FFMPEG_PATH.');
        throw new Error('Не удалось запустить ffmpeg: ' + (error.message || String(error)));
      }
      let size = 0;
      try { size = fs.statSync(abs).size; } catch { size = 0; }
      if (code !== 0 || size <= 0) {
        try { if (fs.existsSync(abs) && size === 0) fs.unlinkSync(abs); } catch { /* */ }
        const tail = String(stderr || '').trim().split(/\r?\n/).slice(-12).join('\n').slice(-1500);
        throw new Error(`ffmpeg не смог записать видео (код ${code})${tail ? ': ' + tail : ''}`);
      }
      const kb = Math.max(1, Math.round(size / 1024));
      const lines = [
        `Запись экрана сохранена: ${abs}`,
        `Путь в рабочей папке: ${relPosix} · ${durationSec} с · ${fps} fps · ${format} · ${kb} КБ`,
        `Область: ${region ? `${region.w}×${region.h} в (${region.x},${region.y})` : 'весь экран'} · ffmpeg ${ffmpeg.version}`,
      ];
      if (args.show) {
        const title = `Запись экрана — ${path.posix.basename(relPosix)}`;
        emitRecording({ path: relPosix, workspace: root, title });
        lines.push('Запись открыта в панели браузера.');
      } else {
        lines.push(`Открыть запись: open_browser {path:"${relPosix}"} (или передай show:true при записи).`);
      }
      return lines.join('\n');
    },
  },
];

module.exports = mediaTools;
module.exports.onRecording = onRecording;
module.exports.findFfmpeg = findFfmpeg;
module.exports.buildFfmpegArgs = buildFfmpegArgs;
module.exports.parseRegion = parseRegion;
