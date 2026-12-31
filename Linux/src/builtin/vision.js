'use strict';
/**
 * Зрение для мультимодальных моделей: view_image прикрепляет изображение к сообщению
 * инструмента в формате OpenAI (image_url с base64). Если модель не поддерживает
 * изображения, агент автоматически повторит запрос без них (см. src/agent.js).
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
};
const MAX_IMAGE_BYTES = 6 * 1024 * 1024;

function resolveImagePath(ctx, p) {
  const raw = String(p || '').trim();
  if (!raw) throw new Error('Укажи path к изображению');
  const candidates = [];
  if (path.isAbsolute(raw)) candidates.push(path.resolve(raw));
  else candidates.push(path.resolve(ctx.root, raw));
  // Вложения чата лежат в data/attachments папки профиля — разрешаем только их
  // (у неосновного профиля это его собственный профиль, а не корень INFINITY-AGENT).
  const profileRoot = (ctx.registry && (ctx.registry.profileRoot || ctx.registry.root)) || ctx.profileRoot || null;
  if (raw.startsWith('data/attachments/') && profileRoot) candidates.push(path.resolve(profileRoot, raw));
  const allowed = [path.resolve(ctx.root)];
  if (profileRoot) allowed.push(path.resolve(profileRoot, 'data', 'attachments'));
  for (const abs of candidates) {
    const inAllowed = allowed.some((root) => {
      const rel = path.relative(root, abs);
      return rel && !rel.startsWith('..') && !path.isAbsolute(rel);
    });
    if (inAllowed) return abs;
  }
  throw new Error(`Путь «${raw}» вне рабочей папки (изображения можно брать из рабочей папки и data/attachments)`);
}

/** Прочитать изображение и вернуть объект для мультимодального tool-сообщения. */
async function loadImageForModel(abs, { maxBytes = MAX_IMAGE_BYTES } = {}) {
  const st = await fsp.stat(abs);
  if (!st.isFile()) throw new Error('это не файл');
  const mime = MIME_BY_EXT[path.extname(abs).toLowerCase()];
  if (!mime) throw new Error(`Формат изображения не поддерживается (${path.extname(abs) || 'без расширения'}). Доступны: PNG, JPG, WEBP, GIF, BMP.`);
  if (st.size > maxBytes) throw new Error(`Изображение слишком большое (${Math.round(st.size / 1024)} КБ, максимум ${Math.round(maxBytes / 1024)} КБ). Уменьши или обрежь его.`);
  const buf = await fsp.readFile(abs);
  return { mime, data: buf.toString('base64'), bytes: st.size };
}

module.exports = [
  {
    name: 'view_image',
    description: 'Посмотреть изображение (PNG/JPG/WEBP/GIF/BMP) из рабочей папки или вложений: прикрепляет картинку к сообщению инструмента, чтобы мультимодальная модель могла её увидеть. Полезно для скриншотов (screenshots/*.png от pc_screenshot или browser_screenshot), схем, фото ошибок. Для текстового OCR скриншотов экрана используй pc_screenshot с ocr:true.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Путь к изображению относительно рабочей папки (или абсолютный внутри неё / data/attachments)' },
      },
      required: ['path'],
    },
    async execute(args, ctx) {
      const abs = resolveImagePath(ctx, args.path);
      const img = await loadImageForModel(abs);
      const rel = path.relative(ctx.root, abs).replace(/\\/g, '/');
      const kb = Math.max(1, Math.round(img.bytes / 1024));
      return {
        __ferst_images: [{ mime: img.mime, data: img.data, name: rel }],
        text: `Изображение «${rel}» (${kb} КБ, ${img.mime}) прикреплено к сообщению — рассмотри его и опиши/проанализируй то, что нужно пользователю. Если изображение не отображается (модель без поддержки картинок), используй OCR: pc_screenshot с ocr:true или ocr_image.`,
      };
    },
  },
];

module.exports.loadImageForModel = loadImageForModel;
module.exports.MIME_BY_EXT = MIME_BY_EXT;
