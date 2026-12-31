'use strict';
/**
 * Буфер обмена Windows (текст): clipboard_get / clipboard_set.
 * Реализация без зависимостей: PowerShell + System.Windows.Forms.Clipboard, передача текста
 * в base64 через переменные окружения (корректно с кириллицей, переносами строк и кавычками).
 */
const { execFile } = require('child_process');
const { sliceSafe } = require('../textsafe');

const MAX_CHARS = 200000;

function runPS(script, env = {}, timeout = 15000) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      resolve({ ok: false, error: 'Буфер обмена поддерживается только в Windows' });
      return;
    }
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

module.exports = [
  {
    name: 'clipboard_get',
    description: 'Прочитать текст из буфера обмена Windows (то, что пользователь скопировал). Возвращает текст (до 100 000 символов) или сообщение, что буфер пуст / содержит не текст (например, изображение).',
    parameters: { type: 'object', properties: {}, required: [] },
    async execute() {
      const script = 'Add-Type -AssemblyName System.Windows.Forms; $t = [System.Windows.Forms.Clipboard]::GetText(); if ($null -eq $t) { $t = \'\' }; if ($t.Length -gt 200000) { $t = $t.Substring(0,200000) }; [Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($t)))';
      const r = await runPS(script);
      if (!r.ok) throw new Error('Не удалось прочитать буфер обмена: ' + r.error);
      let text = '';
      try { text = Buffer.from(r.out.trim(), 'base64').toString('utf8'); } catch { text = ''; }
      if (!text) return 'Буфер обмена пуст или содержит не текст (изображение/файлы).';
      const truncated = text.length > 100000;
      return `Буфер обмена (${text.length} символов):\n${truncated ? sliceSafe(text, 100000) + '\n… [обрезано]' : text}`;
    },
  },
  {
    name: 'clipboard_set',
    description: 'Поместить текст в буфер обмена Windows (пользователь сможет вставить его сочетанием Ctrl+V в любом приложении).',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string', description: 'Текст для буфера обмена (до 200 000 символов)' } },
      required: ['text'],
    },
    async execute(args) {
      const text = String(args.text === undefined || args.text === null ? '' : args.text);
      if (text.length > MAX_CHARS) throw new Error(`Текст слишком длинный (${text.length} символов, максимум ${MAX_CHARS})`);
      const b64 = Buffer.from(text, 'utf8').toString('base64');
      const script = 'Add-Type -AssemblyName System.Windows.Forms; $t = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:FERST_CLIP_B64)); [System.Windows.Forms.Clipboard]::SetText($t)';
      const r = await runPS(script, { FERST_CLIP_B64: b64 });
      if (!r.ok) throw new Error('Не удалось записать в буфер обмена: ' + r.error);
      return `Текст помещён в буфер обмена (${text.length} символов). Пользователь может вставить его через Ctrl+V.`;
    },
  },
];
