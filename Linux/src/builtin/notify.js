'use strict';
/**
 * Системные уведомления: notify_user.
 * Windows — тосты через WinRT; Linux — notify-send (libnotify), запасные варианты zenity/kdialog.
 */
const { execFile } = require('child_process');

function hasTool(cmd) {
  return new Promise((resolve) => {
    execFile('/bin/sh', ['-c', 'command -v "$1" >/dev/null 2>&1', 'sh', cmd], { timeout: 2500 }, (err) => resolve(!err));
  });
}
function runCmd(cmd, args, timeout = 8000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, windowsHide: true, encoding: 'utf8' }, (err, _stdout, stderr) => {
      resolve({ ok: !err, notFound: !!(err && err.code === 'ENOENT'), error: err ? (String(stderr || '').trim() || err.message || String(err)) : '' });
    });
  });
}

function showToastWin(title, text) {
  return new Promise((resolve) => {
    const script = [
      "$ErrorActionPreference='Stop'",
      '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
      '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null',
      '$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)',
      "$nodes = $xml.GetElementsByTagName('text')",
      '$nodes.Item(0).AppendChild($xml.CreateTextNode($env:FERST_NOTIFY_TITLE)) | Out-Null',
      '$nodes.Item(1).AppendChild($xml.CreateTextNode($env:FERST_NOTIFY_TEXT)) | Out-Null',
      '$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)',
      "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show($toast)",
    ].join('; ');
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      timeout: 15000, windowsHide: true,
      env: { ...process.env, FERST_NOTIFY_TITLE: String(title).slice(0, 80), FERST_NOTIFY_TEXT: String(text).slice(0, 400) },
    }, (err, _stdout, stderr) => {
      if (err) {
        const essence = String(stderr || err.message || '').trim().split(/\r?\n/).filter(Boolean).pop() || err.message;
        resolve({ ok: false, error: String(essence).slice(0, 300) });
        return;
      }
      resolve({ ok: true });
    });
  });
}

async function showToastLinux(title, text) {
  const t = String(title || 'INFINITY-AGENT').slice(0, 80);
  const body = String(text || '').slice(0, 400);
  if (await hasTool('notify-send')) {
    const args = ['-a', 'INFINITY-AGENT', '-i', 'dialog-information', '--urgency=normal'];
    if (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) args.push('--app-name=INFINITY-AGENT');
    args.push(t);
    if (body) args.push(body);
    const r = await runCmd('notify-send', args, 8000);
    if (r.ok) return { ok: true, via: 'notify-send' };
    if (!r.notFound) return { ok: false, error: r.error };
  }
  if (await hasTool('zenity')) {
    const r = await runCmd('zenity', ['--notification', `--text=${t}${body ? ' — ' + body : ''}`], 8000);
    if (r.ok || !r.notFound) return r.ok ? { ok: true, via: 'zenity' } : { ok: false, error: r.error };
  }
  if (await hasTool('kdialog')) {
    const r = await runCmd('kdialog', ['--title', t, '--passivepopup', body || t, '5'], 8000);
    if (r.ok || !r.notFound) return r.ok ? { ok: true, via: 'kdialog' } : { ok: false, error: r.error };
  }
  return { ok: false, error: 'не найдена утилита уведомлений: установи libnotify-bin (sudo apt install libnotify-bin) или zenity/kdialog' };
}

async function showToast(title, text) {
  if (process.platform === 'win32') return showToastWin(title, text);
  if (process.platform === 'linux') return showToastLinux(title, text);
  return { ok: false, error: 'Уведомления поддерживаются на Windows и Linux' };
}

module.exports = [
  {
    name: 'notify_user',
    description: 'Показать пользователю системное уведомление (Windows тост; Linux notify-send/zenity/kdialog). Используй, когда пользователь может быть не в чате (окно свёрнуто в трей), для длинных задач, фоновых процессов и cron-напоминаний. Не злоупотребляй: одно короткое уведомление по важному событию.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Заголовок уведомления (до 80 символов)' },
        text: { type: 'string', description: 'Текст уведомления (до 400 символов)' },
      },
      required: ['title'],
    },
    async execute(args) {
      const title = String(args.title || '').trim() || 'INFINITY-AGENT';
      const text = String(args.text || '').trim();
      const res = await showToast(title, text);
      if (!res.ok) throw new Error(`Не удалось показать уведомление: ${res.error}.`);
      return `Уведомление показано: «${title}»${text ? ' — ' + text.slice(0, 120) : ''}.`;
    },
  },
];
