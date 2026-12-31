'use strict';
// Управление компьютером и «зрение» экрана (Windows и Linux, zero-dependency):
// pc_screen_info / pc_windows / pc_screenshot (PNG + OCR с координатами) /
// pc_window / pc_mouse / pc_keyboard / pc_launch.
// Windows: src/pc/pc.ps1 (Win32 P/Invoke + WinRT OCR). Linux: src/pc/pc-linux.js (xdotool/xprop/xrandr/wmctrl + scrot/ImageMagick/tesseract).
const path = require('path');
const fsp = require('fs').promises;
const fs = require('fs');
const { execFile } = require('child_process');

const PS1 = path.join(__dirname, '..', 'pc', 'pc.ps1');
const screenshotListeners = new Set(); // сервер: показать скриншот в UI

function onScreenshot(fn) {
  if (typeof fn === 'function') screenshotListeners.add(fn);
  return () => screenshotListeners.delete(fn);
}
function emitScreenshot(ev) {
  for (const fn of [...screenshotListeners]) {
    try { fn(ev); } catch { /* слушатель не должен ломать инструмент */ }
  }
}

function arr(v) {
  if (Array.isArray(v)) return v;
  return v === undefined || v === null ? [] : [v];
}

/** Запустить действие PowerShell-помощника с JSON-аргументами через base64. */
function runPc(args, timeout = 30000) {
  if (process.platform === 'linux') {
    return require('../pc/pc-linux').runPc(args, timeout);
  }
  if (process.platform !== 'win32') {
    return Promise.reject(new Error('Управление компьютером и экраном доступно на Windows и Linux'));
  }
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(args || {}), 'utf8').toString('base64');
    execFile(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS1, '-Payload', payload],
      { timeout, windowsHide: true, maxBuffer: 6 * 1024 * 1024, encoding: 'buffer' },
      (err, stdoutBuf, stderrBuf) => {
        const out = (stdoutBuf || Buffer.alloc(0)).toString('utf8');
        const lines = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        let json = null;
        for (let i = lines.length - 1; i >= 0; i--) {
          if (!lines[i].startsWith('{')) continue;
          try { json = JSON.parse(lines[i]); break; } catch { /* следующий */ }
        }
        if (json) {
          if (json.ok === false) { reject(new Error(json.error || 'Ошибка выполнения PC-команды')); return; }
          resolve(json);
          return;
        }
        const errText = (stderrBuf || Buffer.alloc(0)).toString('utf8').trim();
        if (err && err.killed) { reject(new Error('PC-команда превысила таймаут')); return; }
        reject(new Error((err && err.message ? err.message + ': ' : '') + (errText || out || 'нет ответа от PowerShell').slice(0, 1500)));
      },
    );
  });
}

function winShort(w) {
  if (!w) return 'нет';
  const parts = [`«${w.title || '(без названия)'}»`, `процесс ${w.process || '?'}`, `pid ${w.pid || '?'}`];
  const flags = [];
  if (w.minimized) flags.push('свёрнуто');
  if (w.maximized) flags.push('развёрнуто');
  if (flags.length) parts.push(flags.join(', '));
  return parts.join(' · ') + ` · hwnd ${w.hwnd}`;
}

function mouseActionLabel(a) {
  const map = {
    move: 'перемещение курсора', click: 'клик', double_click: 'двойной клик',
    right_click: 'правый клик', middle_click: 'средний клик', down: 'кнопка мыши нажата',
    up: 'кнопка мыши отпущена', drag: 'перетаскивание', scroll: 'прокрутка',
  };
  return map[a] || a;
}

module.exports = [
  {
    name: 'pc_screen_info',
    description: 'Состояние экрана компьютера: мониторы (координаты/размеры), виртуальный экран, позиция курсора, активное окно (заголовок, процесс, размеры) и количество видимых окон. Вызывай первым, чтобы понять обстановку перед pc_screenshot / pc_mouse / pc_keyboard.',
    parameters: { type: 'object', properties: {}, required: [] },
    async execute() {
      const res = await runPc({ action: 'info' }, 20000);
      const monitors = arr(res.monitors);
      const vs = res.virtualScreen || {};
      const lines = [];
      lines.push(`Экран: ${vs.width}×${vs.height} px, начало (${vs.x},${vs.y}) · мониторов: ${monitors.length}`);
      for (const m of monitors) {
        lines.push(`  Монитор ${m.index}${m.primary ? ' (основной)' : ''}: ${m.width}×${m.height} px, начало (${m.x},${m.y})`);
      }
      lines.push(`Курсор: x=${res.cursor ? res.cursor.x : '?'}, y=${res.cursor ? res.cursor.y : '?'}`);
      lines.push(`Активное окно: ${winShort(res.activeWindow)}`);
      if (res.activeWindow) lines.push(`  Позиция активного окна: x=${res.activeWindow.x}, y=${res.activeWindow.y}, ${res.activeWindow.width}×${res.activeWindow.height} px`);
      lines.push(`Видимых окон: ${res.windowsCount || 0}. Список окон — инструмент pc_windows.`);
      return lines.join('\n');
    },
  },
  {
    name: 'pc_windows',
    description: 'Список видимых окон на компьютере (заголовок, процесс, pid, hwnd, позиция и размер, активное/свёрнуто/развёрнуто). Можно фильтровать по части заголовка или имени процесса. hwnd или заголовок используй в pc_window (фокус, свернуть, развернуть, закрыть, переместить) и pc_screenshot scope=window.',
    parameters: {
      type: 'object',
      properties: {
        filter: { type: 'string', description: 'Фильтр по части заголовка или имени процесса (необязательно)' },
        limit: { type: 'number', description: 'Сколько окон показать (1..100, по умолчанию 40)' },
      },
      required: [],
    },
    async execute(args) {
      const res = await runPc({ action: 'windows', filter: String(args.filter || ''), limit: Number(args.limit) || 40 }, 25000);
      const list = arr(res.windows);
      if (!list.length) return 'Видимых окон не найдено.';
      const lines = [`Видимых окон: ${res.count || list.length}${args.filter ? ` (фильтр «${args.filter}»)` : ''}:`];
      list.forEach((w, i) => {
        const flags = [];
        if (w.active) flags.push('АКТИВНОЕ');
        if (w.minimized) flags.push('свёрнуто');
        if (w.maximized) flags.push('развёрнуто');
        lines.push(`${i + 1}. hwnd ${w.hwnd} · «${w.title}» — ${w.process || '?'} (pid ${w.pid}) · x=${w.x}, y=${w.y}, ${w.width}×${w.height}${flags.length ? ' · ' + flags.join(', ') : ''}`);
      });
      return lines.join('\n');
    },
  },
  {
    name: 'pc_screenshot',
    description: 'Посмотреть экран и сделать скриншот компьютера: сохраняет PNG в рабочую папку (по умолчанию screenshots/pc-<время>.png) и распознаёт текст на изображении (Windows WinRT или Linux tesseract, русский/английский) с координатами центра каждой строки. Превью скриншота автоматически показывается пользователю в чате — клик по нему открывает файл в панели браузера. OCR-текст работает с любой моделью; to_model=true дополнительно прикрепляет PNG к сообщению — мультимодальная модель увидит сам экран. scope: all — весь виртуальный экран (все мониторы, по умолчанию); primary — основной монитор; monitor — монитор № monitor; active_window — активное окно; window — окно по заголовку/hwnd (параметр window). Координаты в OCR — в пикселях экрана, их можно сразу передавать в pc_mouse (click x,y). show=true — сразу открыть скриншот в панели браузера. Linux: нужны scrot/gnome-screenshot/spectacle/import/grim и imagemagick (для области/окна), tesseract для OCR.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Куда сохранить PNG относительно рабочей папки (необязательно; по умолчанию screenshots/pc-<время>.png)' },
        scope: { type: 'string', enum: ['all', 'primary', 'monitor', 'active_window', 'window'], description: 'Что снимать (по умолчанию all — весь экран)' },
        window: { type: 'string', description: 'Для scope=window: hwnd из pc_windows или часть заголовка окна' },
        monitor: { type: 'number', description: 'Для scope=monitor: номер монитора (1..N)' },
        ocr: { type: 'boolean', description: 'Распознавать текст на скриншоте (по умолчанию true)' },
        show: { type: 'boolean', description: 'Сразу открыть скриншот в панели браузера (по умолчанию false — превью в чате, клик по нему открывает в браузере)' },
        to_model: { type: 'boolean', description: 'Прикрепить скриншот к сообщению, чтобы мультимодальная модель увидела изображение (по умолчанию false — только OCR-текст)' },
      },
      required: [],
    },
    async execute(args, ctx) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      let rel = String(args.path || '').trim() || `screenshots/pc-${stamp}.png`;
      if (!/\.png$/i.test(rel)) rel += '.png';
      const abs = path.resolve(ctx.root, rel);
      const check = path.relative(ctx.root, abs);
      if (check.startsWith('..') || path.isAbsolute(check)) throw new Error('путь скриншота вне рабочей папки');
      await fsp.mkdir(path.dirname(abs), { recursive: true });
      const scope = ['all', 'primary', 'monitor', 'active_window', 'window'].includes(String(args.scope || '')) ? String(args.scope) : 'all';
      if (scope === 'window' && !String(args.window || '').trim()) throw new Error('Для scope=window укажи window (hwnd или часть заголовка)');
      const req = {
        action: 'screenshot', path: abs, scope,
        window: args.window ? String(args.window) : '',
        monitor: Number(args.monitor) || 1,
        ocr: args.ocr !== false,
      };
      const res = await runPc(req, args.ocr === false ? 30000 : 60000);
      // Автономный OCR: встроенный Tesseract (rus+eng) вместо/поверх WinRT (Windows);
      // на Linux OCR уже выполнен pc-linux.js (tesseract из PATH/встроенного runtime).
      if (args.ocr !== false && process.platform === 'win32') {
        try {
          const ocrMod = require('../ocr');
          const tess = await ocrMod.runOcr(abs, {
            tsv: true, lang: 'rus+eng', timeoutMs: 45000,
            offsetX: Number(res.originX) || 0, offsetY: Number(res.originY) || 0,
          });
          if (tess && tess.ok) res.ocr = { ok: true, lines: tess.lines || [], text: tess.text || '', engine: 'tesseract' };
          else if (!res.ocr || !res.ocr.ok) res.ocr = { ok: false, error: (tess && tess.error) || 'ошибка OCR' };
        } catch { /* оставляем исходный OCR */ }
      }
      const kb = Math.max(1, Math.round((res.bytes || 0) / 1024));
      const relPosix = rel.replace(/\\/g, '/');
      const lines = [];
      lines.push(`Скриншот сохранён: ${abs} (${res.width}×${res.height} px, ${kb} КБ)`);
      lines.push(`Путь в рабочей папке: ${relPosix} · область: ${scope}${res.windowTitle ? ` («${res.windowTitle}»)` : ''} · начало (${res.originX},${res.originY})`);
      lines.push(`Активное окно: ${winShort(res.activeWindow)}`);
      if (res.cursor) lines.push(`Курсор: x=${res.cursor.x}, y=${res.cursor.y}`);
      const ocr = res.ocr;
      if (ocr && ocr.ok) {
        const ocrLines = arr(ocr.lines);
        if (!ocrLines.length) {
          lines.push('OCR: текст на экране не распознан (возможно, только графика или пустой экран).');
        } else {
          let total = 0;
          const out = [];
          for (let i = 0; i < ocrLines.length && i < 80; i++) {
            const l = ocrLines[i];
            const txt = String(l.text || '').replace(/\s+/g, ' ').trim();
            if (!txt) continue;
            const row = `[x=${l.cx}, y=${l.cy}] ${txt}`;
            if (total + row.length > 8500) { out.push(`… [OCR-текст обрезан, всего строк: ${ocrLines.length}]`); break; }
            out.push(row);
            total += row.length + 1;
          }
          lines.push(`Текст на экране (OCR, координаты центра строки в пикселях экрана — для pc_mouse click x,y):`);
          lines.push(...out);
        }
      } else if (ocr && !ocr.ok) {
        lines.push(`OCR недоступен: ${ocr.error || 'ошибка распознавания'} (скриншот сохранён).`);
      } else if (args.ocr === false) {
        lines.push('OCR отключён (ocr:false).');
      }
      const shotTitle = `Скриншот экрана${res.windowTitle ? ' — ' + res.windowTitle : ''}`;
      const screenshots = [{
        path: relPosix, workspace: ctx.root, title: shotTitle,
        width: Number(res.width) || 0, height: Number(res.height) || 0, bytes: Number(res.bytes) || 0,
      }];
      if (args.show) {
        emitScreenshot({ path: relPosix, workspace: ctx.root, title: shotTitle });
        lines.push('Скриншот показан пользователю в панели браузера и в чате (превью).');
      } else {
        lines.push('Превью скриншота показано пользователю в чате — клик по нему открывает файл в панели браузера.');
      }
      const text = lines.join('\n');
      if (args.to_model) {
        try {
          const { loadImageForModel } = require('./vision');
          const img = await loadImageForModel(abs);
          return {
            __ferst_images: [{ mime: img.mime, data: img.data, name: relPosix }],
            __ferst_screenshots: screenshots,
            text: text + '\nСкриншот прикреплён к сообщению — мультимодальная модель видит само изображение.',
          };
        } catch (e) {
          return { __ferst_screenshots: screenshots, text: text + `\nНе удалось прикрепить изображение к сообщению: ${e.message}` };
        }
      }
      return { __ferst_screenshots: screenshots, text };
    },
  },
  {
    name: 'pc_window',
    description: 'Управление окнами (Windows/Linux): focus/activate — вывести окно на передний план и дать фокус; minimize; maximize; restore; close — вежливо закрыть (WM_CLOSE / EWMH close); move — переместить/изменить размер (x, y, width, height — любые из них). window: hwnd из pc_windows, «active» или часть заголовка. Перед вводом текста/кликами по координатам убедись через pc_window focus / pc_screen_info, что нужно окно активно. Linux: xdotool + wmctrl (X11/XWayland).',
    parameters: {
      type: 'object',
      properties: {
        window: { type: 'string', description: 'hwnd (из pc_windows), «active» или часть заголовка окна' },
        action: { type: 'string', enum: ['focus', 'activate', 'minimize', 'maximize', 'restore', 'close', 'move'], description: 'Действие с окном' },
        x: { type: 'number', description: 'Для move: новая X-координата окна' },
        y: { type: 'number', description: 'Для move: новая Y-координата окна' },
        width: { type: 'number', description: 'Для move: новая ширина' },
        height: { type: 'number', description: 'Для move: новая высота' },
      },
      required: ['window', 'action'],
    },
    async execute(args) {
      const act = String(args.action || '').toLowerCase();
      if (!['focus', 'activate', 'minimize', 'maximize', 'restore', 'close', 'move'].includes(act)) throw new Error('Неизвестное действие окна: ' + args.action);
      const req = {
        action: 'window', action2: act, window: String(args.window || 'active'),
        x: args.x !== undefined ? Number(args.x) : null,
        y: args.y !== undefined ? Number(args.y) : null,
        width: args.width !== undefined ? Number(args.width) : null,
        height: args.height !== undefined ? Number(args.height) : null,
      };
      const res = await runPc(req, 25000);
      if (act === 'focus' || act === 'activate') {
        const w = res.window || {};
        const a = res.activeWindow || {};
        return `${res.focused ? 'Окно в фокусе' : 'Не удалось уверенно перевести фокус'}: «${w.title || '?'}» (${w.process || '?'}, hwnd ${w.hwnd || '?'}). Активное окно сейчас: ${winShort(res.activeWindow)}${res.focused ? '' : ' — попробуй кликнуть по заголовку или проверь pc_windows'}.`;
      }
      if (act === 'close') return `Окно «${res.title || '?'}» (hwnd ${res.hwnd || '?'}): отправлен запрос на закрытие (WM_CLOSE). Если у окна есть несохранённые данные, оно может спросить подтверждение — проверь pc_windows/pc_screenshot.`;
      const w = res.window || {};
      return `Окно «${w.title || '?'}» (${w.process || '?'}, hwnd ${w.hwnd || '?'}): ${act} выполнено · x=${w.x}, y=${w.y}, ${w.width}×${w.height}${w.minimized ? ' · свёрнуто' : ''}${w.maximized ? ' · развёрнуто' : ''}.`;
    },
  },
  {
    name: 'pc_mouse',
    description: 'Управление мышью компьютера (координаты в пикселях экрана; их даёт OCR из pc_screenshot в [x=.., y=..], либо pc_screen_info/pc_windows). Действия: move (x,y), click/double_click/right_click/middle_click (x,y — необязательно, по умолчанию текущая позиция курсора), down/up (нажать/отпустить кнопку, для перетаскивания/игр), drag (x,y → to_x,to_y, duration мс), scroll (amount>0 — вверх, <0 — вниз; x,y — где прокручивать, необязательно). После действия полезно сделать pc_screenshot, чтобы проверить результат.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['move', 'click', 'double_click', 'right_click', 'middle_click', 'down', 'up', 'drag', 'scroll'], description: 'Действие мыши' },
        x: { type: 'number', description: 'X-координата на экране (px)' },
        y: { type: 'number', description: 'Y-координата на экране (px)' },
        to_x: { type: 'number', description: 'Для drag: конечная X' },
        to_y: { type: 'number', description: 'Для drag: конечная Y' },
        button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Кнопка для down/up/drag (по умолчанию left)' },
        amount: { type: 'number', description: 'Для scroll: число «щелчков» колеса (положительное — вверх, отрицательное — вниз)' },
        duration: { type: 'number', description: 'Для drag: длительность в мс (80..5000, по умолчанию 400)' },
      },
      required: ['action'],
    },
    async execute(args) {
      const act = String(args.action || '').toLowerCase();
      const valid = ['move', 'click', 'double_click', 'right_click', 'middle_click', 'down', 'up', 'drag', 'scroll'];
      if (!valid.includes(act)) throw new Error('Неизвестное действие мыши: ' + args.action);
      const needXY = ['move', 'drag'].includes(act);
      if (needXY && (args.x === undefined || args.y === undefined)) throw new Error(`Для ${act} нужны x и y`);
      if (act === 'drag' && (args.to_x === undefined || args.to_y === undefined)) throw new Error('Для drag нужны to_x и to_y');
      const req = { action: 'mouse', action2: act };
      for (const k of ['x', 'y', 'to_x', 'to_y', 'amount', 'duration']) {
        if (args[k] !== undefined && args[k] !== null) req[k] = Number(args[k]);
      }
      if (args.button) req.button = String(args.button);
      const res = await runPc(req, 20000);
      const cur = res.cursor ? `курсор теперь x=${res.cursor.x}, y=${res.cursor.y}` : '';
      const extra = act === 'drag' ? ` (${args.x},${args.y} → ${args.to_x},${args.to_y})` : (args.x !== undefined && act !== 'scroll' ? ` в (${args.x},${args.y})` : '');
      return `Мышь: ${mouseActionLabel(act)}${extra} выполнено${cur ? ' · ' + cur : ''}.`;
    },
  },
  {
    name: 'pc_keyboard',
    description: 'Управление клавиатурой компьютера. action=type — напечатать текст (поддерживает кириллицу, латиницу, цифры, пробелы; перевод строки = Enter); action=press — нажать клавишу или комбинацию: "ENTER", "ESC", "TAB", "BACKSPACE", "DELETE", "F5", "UP"/"DOWN"/"LEFT"/"RIGHT", "ctrl+c", "ctrl+v", "ctrl+a", "alt+tab", "win+r", "ctrl+shift+esc" или массив ["ctrl","shift","esc"]; action=down/up — зажать/отпустить клавишу (key), например для игр/удержания Shift. Внимание: ввод идёт в активное окно — сначала проверь/сфокусируй нужное окно через pc_window focus.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['type', 'press', 'down', 'up'], description: 'Действие клавиатуры' },
        text: { type: 'string', description: 'Для action=type: текст для ввода' },
        keys: { type: 'string', description: 'Для action=press: клавиша или комбинация через +, например "ENTER", "ESC", "TAB", "F5", "ctrl+c", "ctrl+v", "alt+tab", "win+r", "ctrl+shift+esc"' },
        key: { type: 'string', description: 'Для action=down/up: имя клавиши' },
      },
      required: ['action'],
    },
    async execute(args) {
      const act = String(args.action || '').toLowerCase();
      if (!['type', 'press', 'down', 'up'].includes(act)) throw new Error('Неизвестное действие клавиатуры: ' + args.action);
      if (act === 'type') {
        const text = String(args.text === undefined || args.text === null ? '' : args.text);
        if (!text) throw new Error('Для action=type нужен text');
        if (text.length > 6000) throw new Error('Слишком длинный текст (максимум 6000 символов за раз)');
        const res = await runPc({ action: 'keyboard', action2: 'type', text }, 60000);
        return `Клавиатура: введено символов — ${res.chars}.`;
      }
      if (act === 'press') {
        const keys = args.keys !== undefined ? args.keys : args.key;
        if (keys === undefined || keys === null || (Array.isArray(keys) && !keys.length) || keys === '') throw new Error('Для action=press нужен keys (например "ENTER" или "ctrl+c")');
        const res = await runPc({ action: 'keyboard', action2: 'press', keys }, 20000);
        return `Клавиатура: нажато ${res.keys || ''}.`;
      }
      const key = String(args.key || '').trim();
      if (!key) throw new Error('Для down/up нужен key');
      const res = await runPc({ action: 'keyboard', action2: act, key }, 20000);
      return `Клавиатура: клавиша ${res.key} ${act === 'down' ? 'зажата' : 'отпущена'}.`;
    },
  },
  {
    name: 'pc_launch',
    description: 'Запустить программу, открыть файл/документ или URL на компьютере пользователя (Windows Start-Process; Linux xdg-open/запуск команды): target — имя команды (например "notepad.exe" в Windows, "gedit"/"xdg-open" в Linux), полный путь к программе/файлу или URL (https://…). args — необязательные аргументы командной строки. Возвращает PID. Для команд в терминале с выводом используй run_command.',
    parameters: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Программа, файл или URL' },
        args: { type: 'string', description: 'Аргументы командной строки (необязательно)' },
      },
      required: ['target'],
    },
    async execute(args) {
      const target = String(args.target || '').trim();
      if (!target) throw new Error('Не передан target');
      const res = await runPc({ action: 'launch', target, args: args.args ? String(args.args) : '' }, 20000);
      return `Запущено: ${res.target}${res.pid ? ` (PID ${res.pid})` : ''}. Если это окно приложения — найди его через pc_windows (через 1–2 с) и при необходимости сфокусируй pc_window action=focus.`;
    },
  },
];

// доступ для сервера: показать скриншот пользователю в панели браузера (show:true)
module.exports.onScreenshot = onScreenshot;
module.exports.runPc = runPc;
