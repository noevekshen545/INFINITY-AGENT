'use strict';
/**
 * Уведомления Windows (тосты): notify_user. Полезно, когда окно INFINITY-AGENT свёрнуто в трей,
 * задача длинная или результат пришёл от cron/фонового процесса.
 */
const { execFile } = require('child_process');

function showToast(title, text) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      resolve({ ok: false, error: 'Уведомления поддерживаются только в Windows' });
      return;
    }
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

module.exports = [
  {
    name: 'notify_user',
    description: 'Показать пользователю системное уведомление (тост Windows) с заголовком и текстом. Используй, когда пользователь может быть не в чате (окно свёрнуто в трей), для длинных задач, фоновых процессов и cron-напоминаний. Не злоупотребляй: одно короткое уведомление по важному событию.',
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
      if (!res.ok) throw new Error(`Не удалось показать уведомление: ${res.error}. Возможно, уведомления отключены в параметрах Windows или не найден AppId PowerShell.`);
      return `Уведомление показано: «${title}»${text ? ' — ' + text.slice(0, 120) : ''}`;
    },
  },
];
