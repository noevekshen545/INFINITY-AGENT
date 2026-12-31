'use strict';
/**
 * Вложения чата: нормализация метаданных (включая описание от пользователя)
 * и сборка текстовых блоков для LLM. Используется handleChat и handleHermesBackendChat.
 */

/** Нормализовать массив вложений из тела запроса (не больше limit, только с именем). */
function normalizeChatAttachments(list, { sliceSafe, limit = 5 } = {}) {
  const cut = typeof sliceSafe === 'function' ? sliceSafe : (s, n) => String(s == null ? '' : s).slice(0, n);
  const pickDescription = (a) => {
    if (!a) return '';
    for (const key of ['description', 'desc', 'caption']) {
      const v = a[key];
      if (v !== undefined && v !== null && String(v).trim()) return cut(String(v).trim(), 1000);
    }
    return '';
  };
  return (Array.isArray(list) ? list : [])
    .slice(0, limit)
    .map((a) => ({
      name: String((a && a.name) || '').slice(0, 120),
      path: String((a && a.path) || '').slice(0, 200),
      size: Number(a && a.size) || 0,
      text: a && a.text ? cut(String(a.text), 50000) : '',
      description: pickDescription(a),
    }))
    .filter((a) => a.name);
}

/**
 * Текстовые блоки вложений для сообщения пользователя.
 * opts: { fmtSize(n), imgMimeByExt, hermes: boolean }
 */
function buildAttachmentBlocks(attachments, opts = {}) {
  const fmtSize = typeof opts.fmtSize === 'function' ? opts.fmtSize : (n) => String(Number(n) || 0);
  const imgMimeByExt = opts.imgMimeByExt || {};
  const hermes = !!opts.hermes;
  const attachmentExt = (a) => (String(a && a.name || '').split('.').pop() || '').toLowerCase();
  return (Array.isArray(attachments) ? attachments : []).map((a, i) => {
    let b = `[Вложение ${i + 1}: ${a.name}${a.size ? ` — ${fmtSize(a.size)}` : ''}, путь: ${a.path || 'не передан'}]`;
    if (a.description) b += `\nОписание вложения от пользователя: ${a.description}`;
    if (a.text) {
      b += `\nСодержимое файла:\n\`\`\`\n${a.text}\n\`\`\``;
    } else if (imgMimeByExt[attachmentExt(a)]) {
      b += hermes
        ? '\nЭто изображение: оно прикреплено к сообщению.'
        : '\nЭто изображение: оно прикреплено к сообщению для мультимодальной модели (если модель не поддерживает картинки — используй OCR: ocr_image или pc_screenshot с ocr).';
    } else {
      b += hermes
        ? '\nПуть к файлу можно прочитать инструментами.'
        : '\nПри необходимости прочитай файл через read_file (путь относительно рабочей папки).';
    }
    return b;
  });
}

module.exports = { normalizeChatAttachments, buildAttachmentBlocks };
