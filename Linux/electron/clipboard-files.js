'use strict';
/**
 * Чтение изображения или скопированных файлов из системного буфера обмена (Electron 44+ Clipboard API).
 * Возвращает { ok, files: [{ name, type, size, dataBase64 }], errors: [string] }.
 * Используется IPC ferst:readClipboardFiles (Ctrl+V в чате).
 */
const fs = require('fs');
const path = require('path');
const { fileURLToPath } = require('url');

const CLIPBOARD_MAX_FILES = 5;
const CLIPBOARD_MAX_BYTES = 10 * 1024 * 1024;
const CLIPBOARD_IMG_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/bmp': 'bmp' };
const CLIPBOARD_MIME_BY_EXT = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp',
  svg: 'image/svg+xml', pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', json: 'application/json', zip: 'application/zip',
};

/** Пути локальных файлов из текста text/uri-list (file:// URI, по одному на строку). */
function clipboardPathsFromText(text) {
  const out = [];
  for (const part of String(text || '').split(/\0|\r?\n/)) {
    const s = part.trim();
    if (!s || s.startsWith('#')) continue;
    try {
      const u = new URL(s);
      if (u.protocol !== 'file:') continue;
      const p = fileURLToPath(u);
      if (p && !out.includes(p)) out.push(p);
    } catch { /* не file:// URI */ }
  }
  return out;
}

async function clipboardItemText(item, type) {
  const blob = await item.getType(type);
  if (blob && typeof blob.text === 'function') return blob.text();
  if (Buffer.isBuffer(blob)) return blob.toString('utf8');
  return String(blob || '');
}

async function clipboardItemBuffer(item, type) {
  const blob = await item.getType(type);
  if (Buffer.isBuffer(blob)) return blob;
  if (blob && typeof blob.arrayBuffer === 'function') return Buffer.from(await blob.arrayBuffer());
  return Buffer.from(String(blob || ''), 'binary');
}

async function readClipboardFiles(clipboard) {
  const files = [];
  const errors = [];
  if (!clipboard || typeof clipboard.read !== 'function') {
    return { ok: false, files, errors: ['Буфер обмена недоступен'] };
  }
  let items = [];
  try {
    const res = await clipboard.read();
    items = Array.isArray(res) ? res : (res ? [res] : []);
  } catch (e) {
    return { ok: false, files, errors: ['Не удалось прочитать буфер обмена' + (e && e.message ? ': ' + e.message : '')] };
  }

  // 1) Скопированные файлы: text/uri-list (кроссплатформенно) или сырой FileName/FileNameW на Windows.
  const paths = [];
  for (const item of items) {
    const types = Array.isArray(item && item.types) ? item.types : [];
    for (const type of types) {
      if (!/^text\/uri-list$/i.test(type) && !/public\.file-url/i.test(type)) continue;
      try {
        const text = await clipboardItemText(item, type);
        for (const p of clipboardPathsFromText(text)) if (!paths.includes(p)) paths.push(p);
      } catch { /* формат недоступен */ }
    }
  }
  if (!paths.length) {
    for (const item of items) {
      const types = Array.isArray(item && item.types) ? item.types : [];
      const rawType = types.find((t) => /format="FileNameW?"/i.test(String(t)));
      if (!rawType) continue;
      try {
        const text = await clipboardItemText(item, rawType);
        for (const p of clipboardPathsFromText(text)) if (!paths.includes(p)) paths.push(p);
      } catch { /* формат недоступен */ }
    }
  }
  for (const p of paths) {
    if (files.length >= CLIPBOARD_MAX_FILES) break;
    const name = path.basename(p);
    try {
      const st = fs.statSync(p);
      if (!st.isFile()) continue;
      if (st.size > CLIPBOARD_MAX_BYTES) { errors.push(`Файл «${name}» больше 10 МБ`); continue; }
      const buf = fs.readFileSync(p);
      const ext = path.extname(name).slice(1).toLowerCase();
      files.push({ name, type: CLIPBOARD_MIME_BY_EXT[ext] || '', size: st.size, dataBase64: buf.toString('base64') });
    } catch {
      errors.push(`Не удалось прочитать файл «${name}» из буфера обмена`);
    }
  }
  if (files.length || paths.length) return { ok: true, files, errors };

  // 2) Изображение в буфере (скриншот, копия картинки): image/png и др.
  for (const item of items) {
    const types = Array.isArray(item && item.types) ? item.types : [];
    const imgType = Object.keys(CLIPBOARD_IMG_EXT).find((t) => types.includes(t));
    if (!imgType) continue;
    try {
      const buf = await clipboardItemBuffer(item, imgType);
      if (buf.length > CLIPBOARD_MAX_BYTES) { errors.push('Изображение из буфера обмена больше 10 МБ'); break; }
      if (buf.length) files.push({ name: '', type: imgType, size: buf.length, dataBase64: buf.toString('base64') });
    } catch {
      errors.push('Не удалось прочитать изображение из буфера обмена');
    }
    break;
  }
  return { ok: true, files, errors };
}

module.exports = { readClipboardFiles, clipboardPathsFromText, CLIPBOARD_MAX_FILES, CLIPBOARD_MAX_BYTES };
