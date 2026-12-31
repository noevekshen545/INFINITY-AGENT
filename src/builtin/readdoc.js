'use strict';
/**
 * Чтение документов из рабочей папки (PDF, DOCX/DOC, ODT, EPUB, FB2, RTF, MOBI/AZW, HTML/XML,
 * CSV/TSV/JSON/TXT/MD, ZIP с книгами). Использует экстракторы src/library.js (zero-dep).
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { extractText, SUPPORTED_EXTS } = require('../library');

const MAX_FILE_BYTES = 80 * 1024 * 1024;

function fmtSize(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} Б`;
  if (v < 1048576) return `${(v / 1024).toFixed(1)} КБ`;
  return `${(v / 1048576).toFixed(1)} МБ`;
}

module.exports = [
  {
    name: 'read_document',
    description: 'Извлечь текст из документа в рабочей папке: PDF, DOCX/DOC, ODT, EPUB, FB2, RTF, MOBI/AZW, HTML/XML, CSV/TSV, JSON, TXT/MD, ZIP с книгами. В отличие от read_file работает с бинарными форматами (read_file для них бесполезен). Текст возвращается порциями: offset — с какого символа начать (по умолчанию 0), limit — размер порции (по умолчанию 20000, максимум 50000 символов). Если в ответе есть «есть продолжение», вызывай снова с offset из подсказки.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Путь к документу внутри рабочей папки' },
        offset: { type: 'number', description: 'С какого символа извлечённого текста начать (по умолчанию 0)' },
        limit: { type: 'number', description: 'Сколько символов вернуть (по умолчанию 20000, максимум 50000)' },
      },
      required: ['path'],
    },
    async execute(args, ctx) {
      const raw = String(args.path || '').trim();
      if (!raw) throw new Error('Укажи path к документу');
      const abs = path.resolve(ctx.root, raw);
      const rel = path.relative(ctx.root, abs);
      if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`Путь «${raw}» вне рабочей папки`);
      let st;
      try { st = await fsp.stat(abs); } catch { throw new Error(`Файл не найден: ${raw}`); }
      if (!st.isFile()) throw new Error(`Это не файл: ${raw}`);
      if (st.size > MAX_FILE_BYTES) throw new Error(`Документ слишком большой (${fmtSize(st.size)}, максимум ${fmtSize(MAX_FILE_BYTES)})`);
      const ext = path.extname(abs).toLowerCase().slice(1);
      if (!ext) throw new Error('У файла нет расширения — не могу определить формат. Поддерживаются: ' + SUPPORTED_EXTS.join(', '));
      const buf = await fsp.readFile(abs);
      let res;
      try { res = extractText(buf, ext, { path: abs }); }
      catch (e) { throw new Error(e.message || String(e)); }
      const text = String((res && res.text) || '');
      const relPosix = rel.replace(/\\/g, '/');
      const head = `Документ: ${relPosix} (${ext.toUpperCase()}, ${fmtSize(st.size)})${res && res.note ? ' · ' + res.note : ''}`;
      if (!text.trim()) {
        return `${head}\n\nТекст не извлечён (${text.length} символов): вероятно, это скан/изображения без текстового слоя или пустой документ. Для сканов попробуй OCR (ocr_image для картинок) или view_image с мультимодальной моделью.`;
      }
      const offset = Math.max(0, Math.round(Number(args.offset) || 0));
      const limit = Math.min(Math.max(Math.round(Number(args.limit) || 20000), 500), 50000);
      if (offset >= text.length && offset > 0) {
        return `${head}\nВсего извлечено символов: ${text.length}. offset=${offset} уже за концом текста — используй offset от 0 до ${Math.max(0, text.length - 1)}.`;
      }
      const slice = text.slice(offset, offset + limit);
      const end = offset + slice.length;
      const hasMore = end < text.length;
      const range = (offset > 0 || hasMore) ? ` · фрагмент ${offset}–${end} из ${text.length} символов` : ` · символов: ${text.length}`;
      return `${head}${range}\n\n${slice}${hasMore ? `\n\n… [есть продолжение: вызови read_document с offset=${end}]` : (offset > 0 ? '\n\n[конец документа]' : '')}`;
    },
  },
];
