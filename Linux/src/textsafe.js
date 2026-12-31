'use strict';
/**
 * Безопасная работа с суррогатами UTF-16 (эмодзи и другие символы вне BMP).
 *
 * 1. Обрезка строк по фиксированному числу кодовых единиц (slice(0, N) / slice(-N)) может
 *    разорвать суррогатную пару — в строке остаётся одиночный суррогат (\ud83d или \ude00).
 *    Если такая строка попадает в JSON-тело запроса к движку, Python-движки отвечают
 *    HTTP 400: «'utf-8' codec can't encode character '\ud83d': surrogates not allowed».
 *    Для обрезки текста используйте sliceSafe / tailSafe.
 * 2. Перед отправкой JSON в движок (и embeddings) одиночные суррогаты заменяются на U+FFFD
 *    (sanitizeDeep / safeJsonStringify) — это гарантирует валидный UTF-8 в теле запроса,
 *    даже если повреждённая строка пришла из старой сессии, инструмента или от модели.
 */

/** Есть ли в строке суррогатные кодовые единицы (валидные пары или одиночные). */
function hasSurrogates(value) {
  return /[\uD800-\uDFFF]/.test(String(value === null || value === undefined ? '' : value));
}

/** Заменить одиночные суррогаты на U+FFFD; валидные пары (эмодзи) сохраняются без изменений. */
function sanitizeSurrogates(value) {
  if (value === null || value === undefined) return value;
  const s = typeof value === 'string' ? value : String(value);
  if (!/[\uD800-\uDFFF]/.test(s)) return s;
  let out = '';
  let last = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xD800 && c <= 0xDBFF) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next >= 0xDC00 && next <= 0xDFFF) { i++; continue; } // валидная пара — не трогаем
      out += s.slice(last, i) + '\uFFFD';
      last = i + 1;
    } else if (c >= 0xDC00 && c <= 0xDFFF) {
      out += s.slice(last, i) + '\uFFFD';
      last = i + 1;
    }
  }
  return last === 0 ? s : out + s.slice(last);
}

/** Обрезать строку до n кодовых единиц, не разрывая суррогатную пару в конце среза. */
function sliceSafe(value, n) {
  const s = value === null || value === undefined ? '' : String(value);
  const limit = Number.isFinite(Number(n)) ? Math.max(1, Math.floor(Number(n))) : s.length;
  let end = Math.min(limit, s.length);
  if (end > 0 && end < s.length) {
    const c = s.charCodeAt(end - 1);
    if (c >= 0xD800 && c <= 0xDBFF) end -= 1; // высокий суррогат без младшего в срезе — отбрасываем
  }
  return s.slice(0, end);
}

/** Взять хвост строки из n кодовых единиц, не начиная с младшего суррогата без старшего. */
function tailSafe(value, n) {
  const s = value === null || value === undefined ? '' : String(value);
  const limit = Number.isFinite(Number(n)) ? Math.max(0, Math.floor(Number(n))) : s.length;
  if (limit <= 0) return '';
  let start = Math.max(0, s.length - limit);
  if (start > 0 && start < s.length) {
    const c = s.charCodeAt(start);
    if (c >= 0xDC00 && c <= 0xDFFF) start += 1; // младший суррогат без старшего — пропускаем
  }
  return s.slice(start);
}

/** Безопасный срез [start, end): не начинается с младшего суррогата и не заканчивается старшим. */
function sliceRangeSafe(value, start, end) {
  const s = value === null || value === undefined ? '' : String(value);
  let a = Math.max(0, Math.min(Math.floor(Number(start) || 0), s.length));
  let b = Math.max(a, Math.min(Math.floor(Number(end)), s.length));
  if (a > 0 && a < s.length) {
    const c = s.charCodeAt(a);
    if (c >= 0xDC00 && c <= 0xDFFF) a += 1;
  }
  if (b > a && b < s.length) {
    const c = s.charCodeAt(b - 1);
    if (c >= 0xD800 && c <= 0xDBFF) b -= 1;
  }
  return s.slice(a, Math.max(a, b));
}

/**
 * Рекурсивно заменить одиночные суррогаты в строках (значения объектов/массивов).
 * Возвращает новую структуру (исходный объект не мутируется). Ключи объектов не меняются.
 */
function sanitizeDeep(value) {
  if (typeof value === 'string') return sanitizeSurrogates(value);
  if (Array.isArray(value)) return value.map((x) => sanitizeDeep(x));
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value)) out[k] = sanitizeDeep(value[k]);
    return out;
  }
  return value;
}

/** JSON.stringify с предварительной заменой одиночных суррогатов — безопасно для UTF-8 движков. */
function safeJsonStringify(value) {
  return JSON.stringify(sanitizeDeep(value));
}

module.exports = { hasSurrogates, sanitizeSurrogates, sliceSafe, tailSafe, sliceRangeSafe, sanitizeDeep, safeJsonStringify };
