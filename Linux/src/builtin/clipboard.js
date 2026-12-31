'use strict';
/**
 * Буфер обмена (текст): clipboard_get / clipboard_set.
 * Windows — PowerShell + System.Windows.Forms.Clipboard.
 * Linux — wl-clipboard (Wayland: wl-paste/wl-copy) или xclip/xsel (X11/XWayland).
 */
const { execFile, spawn } = require('child_process');
const { sliceSafe } = require('../textsafe');

const MAX_CHARS = 200000;

function runPS(script, env = {}, timeout = 15000) {
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', script], {
      timeout, windowsHide: true, env: { ...process.env, ...env }, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024,
    }, (err, stdout, stderr) => {
      if (err) {
        const msg = String(stderr || err.message || 'ошибка PowerShell').trim().split(/\r?\n/).filter(Boolean).pop() || err.message;
        resolve({ ok: false, error: msg.slice(0, 400) });
        return;
      }
      resolve({ ok: true, out: String(stdout || '') });
    });
  });
}

function hasLinuxTool(cmd) {
  return new Promise((resolve) => {
    execFile('/bin/sh', ['-c', 'command -v "$1" >/dev/null 2>&1', 'sh', cmd], { timeout: 2500 }, (err) => resolve(!err));
  });
}
function runLinux(cmd, args, timeout = 5000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, windowsHide: true, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, notFound: !!(err && err.code === 'ENOENT'), out: String(stdout || ''), err: String(stderr || ''), error: err ? err.message : '' });
    });
  });
}
function writeStdin(cmd, args, text, timeout = 5000) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'], env: { ...process.env } });
    let errText = '';
    let done = false;
    const finish = (ok, error) => { if (done) return; done = true; clearTimeout(timer); resolve({ ok, error: error || '' }); };
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* */ } finish(false, 'таймаут записи в буфер обмена'); }, timeout);
    child.on('error', (e) => finish(false, e.code === 'ENOENT' ? 'утилита не найдена' : (e.message || String(e))));
    child.stderr.on('data', (c) => { errText += String(c); });
    child.on('close', (code) => finish(code === 0, errText.trim().slice(0, 300) || (code === 0 ? '' : 'код выхода ' + code)));
    try { child.stdin.end(text, 'utf8'); } catch (e) { finish(false, e.message || String(e)); }
  });
}

async function linuxGet() {
  const tries = [
    ['wl-paste', ['--no-newline', '--type', 'text/plain;charset=utf-8']],
    ['wl-paste', ['--no-newline']],
    ['xclip', ['-selection', 'clipboard', '-o']],
    ['xsel', ['--clipboard', '--output']],
  ];
  let found = false;
  for (const [cmd] of tries) if (await hasLinuxTool(cmd)) found = true;
  if (!found) return { ok: false, error: 'установи xclip (X11: sudo apt install xclip) или wl-clipboard (Wayland: sudo apt install wl-clipboard)' };
  let lastErr = '';
  for (const [cmd, args] of tries) {
    if (!(await hasLinuxTool(cmd))) continue;
    const r = await runLinux(cmd, args, 5000);
    if (r.ok) return { ok: true, out: r.out };
    if (!r.notFound) lastErr = (r.err || r.error || '').trim();
  }
  return { ok: false, error: lastErr || 'буфер обмена пуст или содержит не текст' };
}

async function linuxSet(text) {
  const wlOk = (await hasLinuxTool('wl-copy')) ? await writeStdin('wl-copy', ['--type', 'text/plain;charset=utf-8'], text, 4000) : null;
  if (wlOk && wlOk.ok) return { ok: true };
  if (await hasLinuxTool('xclip')) {
    const r = await writeStdin('xclip', ['-selection', 'clipboard', '-i'], text, 5000);
    if (r.ok) return { ok: true };
    return { ok: false, error: r.error || 'xclip не смог записать буфер' };
  }
  if (await hasLinuxTool('xsel')) {
    const r = await writeStdin('xsel', ['--clipboard', '--input'], text, 5000);
    if (r.ok) return { ok: true };
    return { ok: false, error: r.error || 'xsel не смог записать буфер' };
  }
  return { ok: false, error: 'установи xclip (X11: sudo apt install xclip) или wl-clipboard (Wayland: sudo apt install wl-clipboard)' };
}

module.exports = [
  {
    name: 'clipboard_get',
    description: 'Прочитать текст из системного буфера обмена (Windows Clipboard; Linux xclip/xsel или wl-paste). Возвращает текст (до 100 000 символов) или сообщение, что буфер пуст / содержит не текст.',
    parameters: { type: 'object', properties: {}, required: [] },
    async execute() {
      let text = '';
      if (process.platform === 'win32') {
        const script = 'Add-Type -AssemblyName System.Windows.Forms; $t = [System.Windows.Forms.Clipboard]::GetText(); if ($null -eq $t) { $t = \'\' }; if ($t.Length -gt 200000) { $t = $t.Substring(0,200000) }; [Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($t)))';
        const r = await runPS(script);
        if (!r.ok) throw new Error('Не удалось прочитать буфер обмена: ' + r.error);
        try { text = Buffer.from(r.out.trim(), 'base64').toString('utf8'); } catch { text = ''; }
      } else if (process.platform === 'linux') {
        const r = await linuxGet();
        if (!r.ok) {
          if (/не текст|пуст/i.test(r.error || '')) return 'Буфер обмена пуст или содержит не текст (изображение/файлы).';
          throw new Error('Не удалось прочитать буфер обмена: ' + r.error);
        }
        text = r.out;
      } else {
        throw new Error('Буфер обмена поддерживается на Windows и Linux');
      }
      if (!text) return 'Буфер обмена пуст или содержит не текст (изображение/файлы).';
      const truncated = text.length > 100000;
      return `Буфер обмена (${text.length} символов):\n${truncated ? sliceSafe(text, 100000) + '\n… [обрезано]' : text}`;
    },
  },
  {
    name: 'clipboard_set',
    description: 'Поместить текст в системный буфер обмена (Windows Clipboard; Linux xclip/xsel или wl-copy) — пользователь сможет вставить его сочетанием Ctrl+V в любом приложении.',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string', description: 'Текст для буфера обмена (до 200 000 символов)' } },
      required: ['text'],
    },
    async execute(args) {
      const text = String(args.text === undefined || args.text === null ? '' : args.text);
      if (text.length > MAX_CHARS) throw new Error(`Текст слишком длинный (${text.length} символов, максимум ${MAX_CHARS})`);
      if (process.platform === 'win32') {
        const b64 = Buffer.from(text, 'utf8').toString('base64');
        const script = 'Add-Type -AssemblyName System.Windows.Forms; $t = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:FERST_CLIP_B64)); [System.Windows.Forms.Clipboard]::SetText($t)';
        const r = await runPS(script, { FERST_CLIP_B64: b64 });
        if (!r.ok) throw new Error('Не удалось записать в буфер обмена: ' + r.error);
      } else if (process.platform === 'linux') {
        const r = await linuxSet(text);
        if (!r.ok) throw new Error('Не удалось записать в буфер обмена: ' + r.error);
      } else {
        throw new Error('Буфер обмена поддерживается на Windows и Linux');
      }
      return `Текст помещён в буфер обмена (${text.length} символов). Пользователь может вставить его через Ctrl+V.`;
    },
  },
];
