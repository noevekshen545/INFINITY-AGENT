'use strict';
/**
 * Модуль «Книги» INFINITY-AGENT — адаптация книжного модуля InfinitySearch (page_books).
 *
 * Хранилище профиля: <dataDir>/books (файлы книг), sidecar-метаданные
 * books-meta.json, обложки books-covers/, прогресс books-progress.json,
 * аудио-прогресс books-audio-progress.json, папки book-folders.json,
 * категории book-categories.json, статистика/достижения.
 *
 * Читалка работает без внешних npm-зависимостей: FB2/EPUB/TXT/HTML/RTF/DOCX/ODT/
 * MOBI/PDF разбираются встроенными средствами (src/library.js + парсеры ниже),
 * аудиокниги идут через <audio> + /api/books/stream (Range), комиксы CBZ — через
 * встроенный ZIP-ридер. Функции Calibre (конвертация в проприетарные форматы,
 * полировка, извлечение метаданных из файла) заменены понятными заглушками или
 * встроенными аналогами (TXT/HTML/FB2/EPUB, sidecar-метаданные, обложки).
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { extractText, readZip, decodeBuffer } = require('./library');

/* ─────────────────────────── константы и утилиты ─────────────────────────── */

const BOOK_EXTS = {
  '.epub': 'epub', '.fb2': 'fb2', '.mobi': 'mobi', '.azw3': 'azw3', '.azw': 'azw',
  '.pdf': 'pdf', '.djvu': 'djvu', '.djv': 'djvu', '.docx': 'docx', '.doc': 'doc',
  '.rtf': 'rtf', '.txt': 'txt', '.text': 'txt', '.md': 'md', '.markdown': 'md',
  '.zip': 'zip', '.html': 'html', '.htm': 'html', '.xhtml': 'html', '.odt': 'odt',
  '.cbz': 'cbz', '.cbr': 'cbr', '.cb7': 'cb7', '.cbt': 'cbt', '.cba': 'cba',
  '.mp3': 'mp3', '.m4b': 'm4b', '.m4a': 'm4a', '.m4r': 'm4a', '.aac': 'aac',
  '.ogg': 'ogg', '.oga': 'ogg', '.opus': 'opus', '.flac': 'flac', '.wav': 'wav',
  '.wma': 'wma', '.aiff': 'aiff', '.aif': 'aiff', '.ape': 'ape', '.alac': 'alac',
  '.wv': 'wv', '.mka': 'mka', '.mpc': 'mpc', '.dsf': 'dsf', '.dff': 'dff', '.amr': 'amr', '.ac3': 'ac3',
};

const AUDIO_EXTS = new Set([
  '.mp3', '.m4b', '.m4a', '.m4r', '.aac', '.ogg', '.oga', '.opus', '.flac', '.wav',
  '.wma', '.aiff', '.aif', '.aifc', '.ape', '.alac', '.wv', '.mpc', '.mka', '.dsf', '.dff', '.amr', '.ac3', '.m4p',
]);
const COMIC_EXTS = new Set(['.cbz', '.cbr', '.cb7', '.cbt', '.cba']);
const MANGA_HINTS = ['manga', 'манга', 'манхв', 'manhwa', 'manhua', 'маньхуа'];
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.avif', '.jxl', '.tif', '.tiff', '.svg']);
const IMAGE_MIME = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif',
  '.webp': 'image/webp', '.bmp': 'image/bmp', '.avif': 'image/avif', '.svg': 'image/svg+xml',
  '.tif': 'image/tiff', '.tiff': 'image/tiff', '.jxl': 'image/jxl',
};
const AUDIO_MIME = {
  '.mp3': 'audio/mpeg', '.m4b': 'audio/mp4', '.m4a': 'audio/mp4', '.m4r': 'audio/mp4',
  '.m4p': 'audio/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.oga': 'audio/ogg',
  '.opus': 'audio/ogg', '.flac': 'audio/flac', '.wav': 'audio/wav', '.wma': 'audio/x-ms-wma',
  '.aiff': 'audio/aiff', '.aif': 'audio/aiff', '.aifc': 'audio/aiff', '.ape': 'audio/x-ape',
  '.alac': 'audio/mp4', '.wv': 'audio/x-wavpack', '.mpc': 'audio/x-musepack', '.mka': 'audio/x-matroska',
  '.dsf': 'audio/dsf', '.dff': 'audio/dff', '.amr': 'audio/amr', '.ac3': 'audio/ac3',
};
const EDITABLE_FIELDS = ['title', 'author', 'genre', 'tags', 'series', 'series_index', 'publisher', 'year', 'language', 'isbn', 'description', 'rating'];

function extOf(fp) { return path.extname(String(fp || '')).toLowerCase(); }
function safeName(s) { return String(s || '').replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').trim(); }
function normPath(fp) { try { return path.normalize(path.resolve(String(fp || ''))); } catch { return String(fp || ''); } }
function normKey(fp) {
  const p = normPath(fp);
  return process.platform === 'win32' ? p.toLowerCase() : p;
}
function naturalCmp(a, b) {
  return String(a || '').localeCompare(String(b || ''), 'ru', { numeric: true, sensitivity: 'base' });
}
function splitList(v) {
  if (Array.isArray(v)) return v.map((x) => String(x || '').trim()).filter(Boolean);
  return String(v || '').split(/\s*[,;]\s*/).map((x) => x.trim()).filter(Boolean);
}
function normBool(v) { return v === true || v === 1 || /^(1|true|on|yes|да)$/i.test(String(v || '')); }
function decodeXmlEntities(s) {
  return String(s || '')
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch { return m; } })
    .replace(/&#(\d+);/g, (m, n) => { try { return String.fromCodePoint(parseInt(n, 10)); } catch { return m; } })
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ').replace(/&mdash;/g, '—').replace(/&ndash;/g, '–').replace(/&laquo;/g, '«').replace(/&raquo;/g, '»')
    .replace(/&hellip;/g, '…').replace(/&amp;/g, '&');
}
function stripTags(html) {
  return decodeXmlEntities(String(html || '')
    .replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|tr|section|blockquote|pre)>/gi, '\n')
    .replace(/<[^>]+>/g, ' '))
    .replace(/[ \t\u00a0]+/g, ' ').replace(/\n[ \t]+/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
function sniffImageMime(buf) {
  const b = Buffer.from(buf || []);
  if (!b.length) return '';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.slice(0, 3).toString('latin1') === 'GIF') return 'image/gif';
  if (b.slice(0, 4).toString('latin1') === 'RIFF' && b.slice(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (b.slice(0, 4).toString('latin1') === 'BM') return 'image/bmp';
  const head = b.slice(0, 400).toString('utf8').trim().toLowerCase();
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return 'image/svg+xml';
  return 'application/octet-stream';
}

function bookKind(fp) {
  const e = extOf(fp);
  if (AUDIO_EXTS.has(e)) return 'audiobook';
  if (COMIC_EXTS.has(e)) {
    const low = String(fp || '').toLowerCase().replace(/\\/g, '/');
    return MANGA_HINTS.some((h) => low.includes(h)) ? 'manga' : 'comic';
  }
  return 'book';
}
function isAudio(fp) { return bookKind(fp) === 'audiobook'; }
function isComic(fp) { return ['comic', 'manga'].includes(bookKind(fp)); }
function isBookExt(ext) { return Object.prototype.hasOwnProperty.call(BOOK_EXTS, String(ext || '').toLowerCase()); }

/** Заголовок и возможный автор из имени файла («Автор - Название.ext»). */
function parseFilename(fp) {
  const base = path.basename(String(fp || ''), path.extname(String(fp || '')));
  let title = base.replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
  let author = '';
  const m = /^(.{2,60}?)\s+[-–—]\s+(.+)$/.exec(title);
  if (m) { author = m[1].trim(); title = m[2].trim(); }
  return { title: title || base || 'Без названия', author };
}

/* ─────────────────────────── форматы книг ─────────────────────────── */

function fb2XmlToText(xml) {
  // Убираем бинарные вложения, чтобы не тащить base64 в текст.
  let s = String(xml || '').replace(/<binary\b[\s\S]*?<\/binary>/gi, ' ');
  s = s.replace(/<image\b[^>]*?(?:xlink:href|l:href|href)=["']#([^"']+)["'][^>]*\/?>/gi, ' {%img:$1%} ');
  s = s.replace(/<image\b[^>]*\/?>/gi, ' ');
  s = s.replace(/<\/?(?:strong|b|emphasis|em)\b[^>]*>/gi, '**');
  s = s.replace(/<\/?strikethrough\b[^>]*>/gi, '~~');
  s = s.replace(/<\/(?:p|subtitle|v|text-author|td|th|title)>/gi, '\n');
  s = s.replace(/<empty-line\s*\/?>/gi, '\n');
  s = s.replace(/<[^>]+>/g, ' ');
  return String(decodeXmlEntities(s)).replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function fb2InnerText(fragment) {
  return fb2XmlToText(fragment);
}

function fb2InlineText(elXml) {
  // Инлайн-разметка внутри абзаца FB2 → markdown-подобный текст.
  let s = String(elXml || '');
  s = s.replace(/<image\b[^>]*?(?:xlink:href|l:href|href)=["']#([^"']+)["'][^>]*\/?>/gi, ' {%img:$1%} ');
  s = s.replace(/<\/?(?:strong|b|emphasis|em)\b[^>]*>/gi, '**');
  s = s.replace(/<\/?strikethrough\b[^>]*>/gi, '~~');
  s = s.replace(/<[^>]+>/g, '');
  return String(decodeXmlEntities(s)).replace(/\s+/g, ' ').trim();
}

function fb2SectionText(sectionXml) {
  const parts = [];
  // Убираем вложенные секции — они станут отдельными главами.
  let flat = String(sectionXml || '');
  const nested = [];
  let depth = 0;
  // Простой парсер секций: вырезаем вложенные <section>…</section> по балансу тегов.
  const inner = flat.replace(/^<section\b[^>]*>/i, '').replace(/<\/section>$/i, '');
  let pos = 0, out = '';
  while (pos < inner.length) {
    const open = inner.indexOf('<section', pos);
    if (open < 0) { out += inner.slice(pos); break; }
    out += inner.slice(pos, open);
    let d = 0, i = open;
    for (; i < inner.length; i++) {
      if (inner.startsWith('<section', i)) { d++; i += 7; }
      else if (inner.startsWith('</section>', i)) { d--; if (d === 0) { i += 10; break; } }
    }
    nested.push(inner.slice(open, i));
    pos = i;
  }
  // Заголовок секции (<title>) обрабатывается отдельно в walk() — не дублируем его как абзац.
  out = out.replace(/<title\b[^>]*>[\s\S]*?<\/title>/gi, ' ');
  const re = /<(p|subtitle|poem|cite|empty-line|image)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/gi;
  let m;
  while ((m = re.exec(out))) {
    const tag = m[1].toLowerCase();
    if (tag === 'p') { const t = fb2InlineText(m[3] || ''); if (t) parts.push(t); }
    else if (tag === 'subtitle') { const t = fb2InlineText(m[3] || ''); if (t) parts.push('### ' + t); }
    else if (tag === 'poem' || tag === 'cite') { const t = fb2XmlToText(m[0]); if (t) parts.push((tag === 'cite' ? '> ' : '') + t); }
    else if (tag === 'empty-line') parts.push('');
    else if (tag === 'image') {
      const href = /(?:xlink:href|l:href|href)=["']#([^"']+)["']/i.exec(m[2] || '');
      if (href) parts.push('{%img:' + href[1] + '%}');
    }
  }
  return { text: parts.join('\n').replace(/\n{3,}/g, '\n\n').trim(), nested };
}

function parseFb2Buffer(buf) {
  let xml = Buffer.isBuffer(buf) ? decodeBuffer(buf) : String(buf || '');
  if (xml.charCodeAt(0) === 0xfeff) xml = xml.slice(1);
  const titleInfoM = /<title-info\b[^>]*>([\s\S]*?)<\/title-info>/i.exec(xml);
  const ti = titleInfoM ? titleInfoM[1] : xml;
  const titleFrom = (src, re) => { const m = re.exec(src); return m ? String(decodeXmlEntities(m[1] || '')).trim() : ''; };
  const bookTitle = titleFrom(ti, /<book-title\b[^>]*>([\s\S]*?)<\/book-title>/i);
  const authors = [];
  for (const am of ti.matchAll(/<author\b[^>]*>([\s\S]*?)<\/author>/gi)) {
    const a = am[1];
    const parts = ['first-name', 'middle-name', 'last-name'].map((t) => titleFrom(a, new RegExp('<' + t + '\\b[^>]*>([\\s\\S]*?)<\\/' + t + '>', 'i'))).filter(Boolean);
    if (parts.length) authors.push(parts.join(' '));
  }
  const translators = [];
  for (const am of ti.matchAll(/<translator\b[^>]*>([\s\S]*?)<\/translator>/gi)) {
    const a = am[1];
    const parts = ['first-name', 'middle-name', 'last-name'].map((t) => titleFrom(a, new RegExp('<' + t + '\\b[^>]*>([\\s\\S]*?)<\\/' + t + '>', 'i'))).filter(Boolean);
    if (parts.length) translators.push(parts.join(' '));
  }
  const genres = [...ti.matchAll(/<genre\b[^>]*>([\s\S]*?)<\/genre>/gi)].map((m) => decodeXmlEntities(m[1]).trim()).filter(Boolean);
  const annotationM = /<annotation\b[^>]*>([\s\S]*?)<\/annotation>/i.exec(ti);
  const annotation = annotationM ? fb2InnerText(annotationM[1]) : '';
  const lang = titleFrom(ti, /<lang\b[^>]*>([\s\S]*?)<\/lang>/i) || 'ru';
  const pubDate = titleFrom(ti, /<date\b[^>]*>([\s\S]*?)<\/date>/i);
  const keywords = titleFrom(ti, /<keywords\b[^>]*>([\s\S]*?)<\/keywords>/i);
  const seqM = /<sequence\b([^>]*)\/?>/i.exec(ti);
  let series = '', seqNumber = '';
  if (seqM) {
    const nm = /name=["']([^"']*)["']/i.exec(seqM[1]); const num = /number=["']([^"']*)["']/i.exec(seqM[1]);
    if (nm) series = decodeXmlEntities(nm[1]).trim(); if (num) seqNumber = num[1].trim();
  }
  const piM = /<publish-info\b[^>]*>([\s\S]*?)<\/publish-info>/i.exec(xml);
  const pi = piM ? piM[1] : '';
  const publisher = titleFrom(pi, /<publisher\b[^>]*>([\s\S]*?)<\/publisher>/i);
  const city = titleFrom(pi, /<city\b[^>]*>([\s\S]*?)<\/city>/i);
  const pubYear = titleFrom(pi, /<year\b[^>]*>([\s\S]*?)<\/year>/i);
  const isbn = titleFrom(pi, /<isbn\b[^>]*>([\s\S]*?)<\/isbn>/i);
  const diM = /<document-info\b[^>]*>([\s\S]*?)<\/document-info>/i.exec(xml);
  const di = diM ? diM[1] : '';
  const docId = titleFrom(di, /<id\b[^>]*>([\s\S]*?)<\/id>/i);
  const version = titleFrom(di, /<version\b[^>]*>([\s\S]*?)<\/version>/i);
  const programUsed = titleFrom(di, /<program-used\b[^>]*>([\s\S]*?)<\/program-used>/i);
  const docDate = titleFrom(di, /<date\b[^>]*>([\s\S]*?)<\/date>/i);

  // Главы: все <body>, секции рекурсивно.
  const chapters = [];
  const imagesMeta = {};
  for (const bm of xml.matchAll(/<binary\b([^>]*)>([\s\S]*?)<\/binary>/gi)) {
    const idM = /\bid=["']([^"']+)["']/i.exec(bm[1]);
    const ctM = /content-type=["']([^"']+)["']/i.exec(bm[1]);
    if (idM) imagesMeta[idM[1]] = { content_type: ctM ? ctM[1] : 'image/jpeg' };
  }
  let bodyIdx = 0;
  for (const bm of xml.matchAll(/<body\b([^>]*)>([\s\S]*?)<\/body>/gi)) {
    bodyIdx++;
    const attrs = bm[1] || '';
    const bodyName = (/\bname=["']([^"']+)["']/i.exec(attrs) || [])[1] || '';
    const body = bm[2];
    const bodyTitleM = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(body);
    const bodyTitle = bodyTitleM ? fb2XmlToText(bodyTitleM[1]) : '';
    const sections = [];
    // Верхнеуровневые section: вырезаем по балансу тегов.
    let pos = 0;
    while (pos < body.length) {
      const open = body.indexOf('<section', pos);
      if (open < 0) break;
      let d = 0, i = open;
      for (; i < body.length; i++) {
        if (body.startsWith('<section', i)) { d++; i += 7; }
        else if (body.startsWith('</section>', i)) { d--; if (d === 0) { i += 10; break; } }
      }
      sections.push(body.slice(open, i));
      pos = i;
    }
    const walk = (secXml, depth) => {
      const sec = fb2SectionText(secXml);
      const titleM = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(secXml.replace(/<section\b[^>]*>/i, ''));
      const secTitle = titleM ? fb2InlineText(titleM[1]) : '';
      let text = '';
      const chTitle = secTitle || (((bodyName === 'notes' || !chapters.length) && bodyTitle) ? bodyTitle : ('Раздел ' + (chapters.length + 1)));
      if (secTitle) text += '#'.repeat(Math.min(4, depth + 1)) + ' ' + secTitle + '\n\n';
      else if (chTitle && bodyName === 'notes') text += '# ' + chTitle + '\n\n';
      if (sec.text) text += sec.text;
      if (text.trim()) chapters.push({ title: chTitle, text: text.trim() });
      for (const nested of sec.nested) walk(nested, depth + 1);
    };
    if (sections.length) {
      for (const sec of sections) walk(sec, 0);
    } else {
      const t = fb2XmlToText(body);
      if (t.trim()) chapters.push({ title: bodyTitle || ('Часть ' + bodyIdx), text: t.trim() });
    }
  }
  if (!chapters.length) {
    const bodyM = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(xml);
    const t = bodyM ? fb2XmlToText(bodyM[1]) : '';
    if (t.trim()) chapters.push({ title: 'Текст', text: t.trim() });
  }
  // Обложка: <coverpage><image xlink:href="#id"/>
  const coverM = /<coverpage\b[^>]*>([\s\S]*?)<\/coverpage>/i.exec(xml);
  let coverId = '';
  if (coverM) { const im = /(?:xlink:href|l:href|href)=["']#([^"']+)["']/i.exec(coverM[1]); if (im) coverId = im[1]; }
  return {
    title: bookTitle || '',
    author: authors.join(', '), translator: translators.join(', '), annotation, genres,
    pub_date: pubDate, language: lang, keywords, series, seq_number: seqNumber,
    publisher, city, pub_year: pubYear, isbn, doc_id: docId, version, program_used: programUsed, doc_date: docDate,
    chapters, images_meta: imagesMeta, format: 'fb2', _coverId: coverId,
  };
}

function opfAttr(tag, name) {
  const m = new RegExp('\\b' + name + '\\s*=\\s*["\']([^"\']*)["\']', 'i').exec(tag || '');
  return m ? decodeXmlEntities(m[1]) : '';
}
function normZipName(n) { return String(n || '').replace(/\\/g, '/').replace(/^\.?\/+/, ''); }
function resolveZipPath(baseDir, href) {
  const clean = decodeURIComponent(String(href || '').split('#')[0].split('?')[0]);
  if (!clean) return '';
  if (clean.startsWith('/')) return normZipName(clean);
  const parts = (baseDir ? baseDir.split('/') : []).concat(clean.split('/'));
  const out = [];
  for (const p of parts) { if (!p || p === '.') continue; if (p === '..') out.pop(); else out.push(p); }
  return out.join('/');
}

function parseEpubBuffer(buf) {
  const entries = readZip(buf);
  const byName = new Map();
  for (const e of entries) byName.set(normZipName(e.name).toLowerCase(), e);
  const get = (name) => byName.get(normZipName(name).toLowerCase());
  let opfPath = '';
  const cont = get('META-INF/container.xml');
  if (cont) {
    const t = cont.data.toString('utf8');
    const m = /<rootfile\b[^>]*full-path=["']([^"']+)["']/i.exec(t);
    if (m) opfPath = normZipName(decodeXmlEntities(m[1]));
  }
  if (!opfPath || !get(opfPath)) {
    const opfEntry = entries.find((e) => /\.opf$/i.test(e.name));
    if (opfEntry) opfPath = normZipName(opfEntry.name);
  }
  if (!opfPath) throw new Error('EPUB: не найден OPF-файл');
  const opfEntry = get(opfPath);
  const opf = decodeBuffer(opfEntry.data);
  const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/')) : '';
  const meta = (tag) => {
    const m = new RegExp('<(?:dc:)?' + tag + '\\b[^>]*>([\\s\\S]*?)</(?:dc:)?' + tag + '>', 'i').exec(opf);
    return m ? decodeXmlEntities(m[1].replace(/<[^>]+>/g, '')).trim() : '';
  };
  const title = meta('title');
  const authors = [...opf.matchAll(/<(?:dc:)?creator\b[^>]*>([\s\S]*?)<\/(?:dc:)?creator>/gi)].map((m) => decodeXmlEntities(m[1].replace(/<[^>]+>/g, '')).trim()).filter(Boolean);
  const language = meta('language');
  const publisher = meta('publisher');
  const description = meta('description').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  const subjects = [...opf.matchAll(/<(?:dc:)?subject\b[^>]*>([\s\S]*?)<\/(?:dc:)?subject>/gi)].map((m) => decodeXmlEntities(m[1].replace(/<[^>]+>/g, '')).trim()).filter(Boolean);
  const isbn = (/urn:isbn:([0-9Xx-]+)/.exec(opf) || [])[1] || '';
  const pubDate = meta('date');

  const manifest = new Map();
  for (const m of opf.matchAll(/<item\b[^>]*\/?>/gi)) {
    const tag = m[0];
    const id = opfAttr(tag, 'id'); const href = opfAttr(tag, 'href');
    if (!id || !href) continue;
    manifest.set(id, { id, href: resolveZipPath(opfDir, href), mediaType: opfAttr(tag, 'media-type'), properties: opfAttr(tag, 'properties') });
  }
  const spine = [];
  for (const m of opf.matchAll(/<itemref\b[^>]*\/?>/gi)) {
    const idref = opfAttr(m[0], 'idref');
    if (idref && manifest.has(idref)) spine.push(manifest.get(idref));
  }
  const docs = spine.length ? spine : [...manifest.values()].filter((it) => /html|xhtml/i.test(it.mediaType || '') || /\.x?html?$/i.test(it.href));
  const chapters = [];
  for (const it of docs) {
    const e = get(it.href);
    if (!e) continue;
    let raw = decodeBuffer(e.data);
    const docDir = it.href.includes('/') ? it.href.slice(0, it.href.lastIndexOf('/')) : '';
    // Заголовок главы
    const hm = /<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]>/i.exec(raw) || /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(raw);
    const chTitle = hm ? stripTags(hm[1]).replace(/\s+/g, ' ').trim() : '';
    // Изображения EPUB → маркеры {%img:путь_в_архиве%}
    raw = raw.replace(/<img\b[^>]*>/gi, (tag) => {
      const src = opfAttr(tag, 'src');
      if (!src) return '';
      const resolved = resolveZipPath(docDir, src);
      return ' {%img:' + resolved + '%} ';
    });
    raw = raw.replace(/<svg\b[\s\S]*?<\/svg>/gi, ' ');
    let text = stripTags(raw);
    if (!text.trim()) continue;
    // Если заголовок уже есть в тексте — не дублируем в теле, он попадёт в title главы.
    chapters.push({ title: chTitle || ('Глава ' + (chapters.length + 1)), text });
  }
  let coverItem = [...manifest.values()].find((it) => /cover-image/i.test(it.properties || '')) || null;
  if (!coverItem) {
    const cm = /<meta\b[^>]*name=["']cover["'][^>]*content=["']([^"']+)["']/i.exec(opf);
    if (cm) coverItem = manifest.get(cm[1]) || null;
  }
  if (!coverItem) coverItem = [...manifest.values()].find((it) => /^image\//i.test(it.mediaType || '') && /cover|облож/i.test(it.href)) || null;
  const coverEntry = coverItem ? get(coverItem.href) : null;
  return {
    title, author: authors.join(', '), annotation: description, genres: subjects,
    language, publisher, isbn, pub_date: pubDate, chapters, images_meta: {},
    format: 'epub', _coverData: coverEntry ? coverEntry.data : null,
  };
}

function parseZipBookBuffer(buf, displayName) {
  let entries;
  try { entries = readZip(buf); } catch (e) { return { error: 'ZIP: ' + (e.message || e) }; }
  const fb2 = entries.find((e) => /\.fb2$/i.test(e.name));
  if (fb2) {
    const data = parseFb2Buffer(fb2.data);
    data.archive_name = fb2.name;
    data.format = 'fb2';
    return data;
  }
  const epub = entries.find((e) => /\.epub$/i.test(e.name));
  if (epub) {
    try { const data = parseEpubBuffer(epub.data); data.archive_name = epub.name; return data; } catch { /* */ }
  }
  const txt = entries.find((e) => /\.(txt|md|html|htm|rtf)$/i.test(e.name));
  if (txt) {
    const ext = extOf(txt.name).slice(1);
    return makeSimpleBook(decodeBuffer(txt.data), ext, displayName, txt.name);
  }
  return { error: 'В архиве нет поддерживаемых файлов книг' };
}

function splitTxtChapters(text) {
  const src = String(text || '').replace(/\r\n?/g, '\n').trim();
  if (!src) return [{ title: 'Текст', text: '' }];
  const lines = src.split('\n');
  const chapters = [];
  const headRe = /^\s*(?:глава|часть|раздел|chapter|part|book|книга)\s+[\dIVXLCа-яa-z]+(?:[.:)\s-].*)?$/i;
  let curTitle = 'Текст', cur = [];
  let split = false;
  for (const line of lines) {
    if (line.length <= 120 && headRe.test(line.trim())) {
      if (cur.join('\n').trim()) chapters.push({ title: curTitle, text: cur.join('\n').trim() });
      curTitle = line.trim(); cur = []; split = true;
    } else cur.push(line);
  }
  if (cur.join('\n').trim()) chapters.push({ title: curTitle, text: cur.join('\n').trim() });
  return split && chapters.length > 1 ? chapters : [{ title: 'Текст', text: src }];
}

function makeSimpleBook(text, ext, displayName, archiveName) {
  const e = String(ext || '').toLowerCase();
  const clean = String(text || '');
  let chapters;
  if (e === 'txt' || e === 'text' || e === 'md' || e === 'markdown') chapters = splitTxtChapters(clean);
  else chapters = [{ title: 'Документ', text: clean }];
  return { title: '', author: '', chapters, format: e === 'markdown' ? 'md' : e, images_meta: {}, ...(archiveName ? { archive_name: archiveName } : {}) };
}

function parseBookFile(fp, buf, extOverride) {
  const ext = String(extOverride || extOf(fp)).toLowerCase();
  const e = ext.replace(/^\./, '');
  try {
    if (e === 'fb2') return parseFb2Buffer(buf);
    if (e === 'epub') return parseEpubBuffer(buf);
    if (e === 'zip') {
      const data = parseZipBookBuffer(buf, fp);
      return data;
    }
    if (e === 'txt' || e === 'text' || e === 'md' || e === 'markdown' || e === 'html' || e === 'htm' || e === 'xhtml' || e === 'rtf' || e === 'docx' || e === 'odt' || e === 'pdf' || e === 'mobi' || e === 'azw' || e === 'azw3' || e === 'prc' || e === 'pdb' || e === 'doc') {
      const out = extractText(buf, e);
      return makeSimpleBook(out.text || '', e, fp);
    }
    if (e === 'djvu' || e === 'djv') return { error: 'DJVU — это сканированные изображения, текстовый слой обычно отсутствует (нужен OCR)' };
    return { error: `Формат .${e} не поддерживается встроенной читалкой. Доступны: FB2, EPUB, TXT, MD, HTML, RTF, DOCX, ODT, MOBI, PDF, ZIP с книгой.` };
  } catch (err) {
    return { error: (err && err.message) || String(err) };
  }
}

/* Простой ZIP-писатель (для редактирования EPUB и конвертации). */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1); t[n] = c >>> 0; }
  return t;
})();
function crc32(buf) { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function writeZip(entries) {
  const parts = []; const central = []; let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(String(e.name || '').replace(/\\/g, '/'), 'utf8');
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data || ''), 'utf8');
    const method = e.store ? 0 : 8;
    const comp = method === 0 ? data : zlib.deflateRawSync(data);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8); local.writeUInt16LE(0, 10); local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(comp.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
    parts.push(local, name, comp);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6); cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(method, 10); cen.writeUInt16LE(0, 12); cen.writeUInt16LE(0, 14);
    cen.writeUInt32LE(crc, 16); cen.writeUInt32LE(comp.length, 20); cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(name.length, 28); cen.writeUInt16LE(0, 30); cen.writeUInt16LE(0, 32);
    cen.writeUInt16LE(0, 34); cen.writeUInt16LE(0, 36); cen.writeUInt32LE(0, 38); cen.writeUInt32LE(offset, 42);
    central.push(cen, name);
    offset += local.length + name.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(0, 4); end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16); end.writeUInt16LE(0, 20);
  return Buffer.concat([...parts, cd, end]);
}

function xmlEsc(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function htmlEsc(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function id3ApicCover(buf) {
  try {
    if (buf.length < 20 || buf.slice(0, 3).toString('latin1') !== 'ID3') return null;
    const ver = buf[3];
    const size = ((buf[6] & 0x7f) << 21) | ((buf[7] & 0x7f) << 14) | ((buf[8] & 0x7f) << 7) | (buf[9] & 0x7f);
    const end = Math.min(buf.length, 10 + size);
    let p = 10;
    const syncsafe = (o) => ((buf[o] & 0x7f) << 21) | ((buf[o + 1] & 0x7f) << 14) | ((buf[o + 2] & 0x7f) << 7) | (buf[o + 3] & 0x7f);
    while (p + 10 <= end) {
      const id = buf.slice(p, p + 4).toString('latin1');
      if (!/^[A-Z0-9]{4}$/.test(id)) break;
      const fsz = ver === 4 ? syncsafe(p + 4) : buf.readUInt32BE(p + 4);
      if (fsz <= 0 || p + 10 + fsz > buf.length) break;
      if (id === 'APIC') {
        let q = p + 10;
        const enc = buf[q++];
        const mimeEnd = buf.indexOf(0, q);
        if (mimeEnd < 0 || mimeEnd > p + 10 + fsz) break;
        let mime = buf.slice(q, mimeEnd).toString('latin1').trim().toLowerCase() || 'image/jpeg';
        if (mime === 'image/jpg' || mime === 'jpg') mime = 'image/jpeg';
        q = mimeEnd + 1;
        q++; // picture type
        // Описание: null-терминатор (2 байта для UTF-16)
        if (enc === 1 || enc === 2) {
          while (q + 1 < p + 10 + fsz && !(buf[q] === 0 && buf[q + 1] === 0)) q += 2;
          q += 2;
        } else {
          const dEnd = buf.indexOf(0, q);
          q = dEnd >= 0 ? dEnd + 1 : q;
        }
        if (q < p + 10 + fsz) {
          const data = buf.slice(q, p + 10 + fsz);
          const sn = sniffImageMime(data);
          return { data, mime: sn !== 'application/octet-stream' ? sn : mime };
        }
        break;
      }
      p += 10 + fsz;
    }
  } catch { /* */ }
  return null;
}

function epubCoverFromEntries(entries) {
  try {
    const byName = new Map();
    for (const e of entries) byName.set(normZipName(e.name).toLowerCase(), e);
    const get = (name) => byName.get(normZipName(name).toLowerCase());
    let opfPath = '';
    const cont = get('META-INF/container.xml');
    if (cont) { const m = /<rootfile\b[^>]*full-path=["']([^"']+)["']/i.exec(cont.data.toString('utf8')); if (m) opfPath = normZipName(decodeXmlEntities(m[1])); }
    if (!opfPath || !get(opfPath)) { const oe = entries.find((e) => /\.opf$/i.test(e.name)); if (oe) opfPath = normZipName(oe.name); }
    if (!opfPath) return null;
    const opf = decodeBuffer(get(opfPath).data);
    const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/')) : '';
    const manifest = new Map();
    for (const m of opf.matchAll(/<item\b[^>]*\/?>/gi)) {
      const id = opfAttr(m[0], 'id'), href = opfAttr(m[0], 'href');
      if (id && href) manifest.set(id, { id, href: resolveZipPath(opfDir, href), properties: opfAttr(m[0], 'properties'), mediaType: opfAttr(m[0], 'media-type') });
    }
    let it = [...manifest.values()].find((x) => /cover-image/i.test(x.properties || ''));
    if (!it) { const cm = /<meta\b[^>]*name=["']cover["'][^>]*content=["']([^"']+)["']/i.exec(opf); if (cm) it = manifest.get(cm[1]); }
    if (!it) it = [...manifest.values()].find((x) => /^image\//i.test(x.mediaType || '') && /cover|облож/i.test(x.href));
    if (!it) return null;
    const e = get(it.href);
    if (!e) return null;
    const mime = sniffImageMime(e.data);
    return { data: e.data, mime: mime !== 'application/octet-stream' ? mime : (IMAGE_MIME[extOf(it.href)] || 'image/jpeg') };
  } catch { return null; }
}

function parseFb2Cover(fp, buf) {
  try {
    let xml = decodeBuffer(buf);
    if (extOf(fp) === '.zip') {
      const entries = readZip(buf);
      const f = entries.find((e) => /\.fb2$/i.test(e.name));
      if (!f) return null;
      xml = decodeBuffer(f.data);
    }
    const coverM = /<coverpage\b[^>]*>([\s\S]*?)<\/coverpage>/i.exec(xml);
    let id = coverM ? (/<(?:image|p)\b[^>]*?(?:xlink:href|l:href|href)=["']#([^"']+)["']/i.exec(coverM[1]) || [])[1] : '';
    if (!id) {
      const bm = /<binary\b([^>]*)>/i.exec(xml);
      if (!bm) return null;
      const ct = (/content-type=["']([^"']+)["']/i.exec(bm[1]) || [])[1] || '';
      if (!/^image\//i.test(ct)) return null;
      const idm = /\bid=["']([^"']+)["']/i.exec(bm[1]);
      id = idm ? idm[1] : '';
    }
    if (!id) return null;
    const re = new RegExp('<binary\\b[^>]*\\bid=["\']' + id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '["\'][^>]*>([\\s\\S]*?)<\\/binary>', 'i');
    const m = re.exec(xml);
    if (!m) return null;
    const ct = (/content-type=["']([^"']+)["']/i.exec(m[0]) || [])[1] || '';
    const data = Buffer.from(String(m[1] || '').replace(/\s+/g, ''), 'base64');
    if (!data.length) return null;
    const sn = sniffImageMime(data);
    return { data, mime: sn !== 'application/octet-stream' ? sn : (ct || 'image/jpeg') };
  } catch { return null; }
}

/* ─────────────────────────── хранилище книг профиля ─────────────────────────── */

class BooksStore {
  constructor(dataDir, opts = {}) {
    this.dataDir = String(dataDir || '.');
    this.booksDir = path.join(this.dataDir, 'books');
    this.metaFile = path.join(this.dataDir, 'books-meta.json');
    this.coversDir = path.join(this.dataDir, 'books-covers');
    this.progressFile = path.join(this.dataDir, 'books-progress.json');
    this.audioProgressFile = path.join(this.dataDir, 'books-audio-progress.json');
    this.foldersFile = path.join(this.dataDir, 'book-folders.json');
    this.categoriesFile = path.join(this.dataDir, 'book-categories.json');
    this.statsFile = path.join(this.dataDir, 'books-stats.json');
    this.achFile = path.join(this.dataDir, 'books-achievements.json');
    this.backupDir = path.join(this.dataDir, 'books-backups');
    this.previewDir = path.join(this.dataDir, 'books-previews');
    this.convertedDir = path.join(this.dataDir, 'books-converted');
    this.extraSource = typeof opts.extraSource === 'function' ? opts.extraSource : null;
    this._cache = new Map();
    this._listCache = { at: 0, items: null };
    this._comicCache = new Map();
    this._coverMem = new Map();
  }

  _readJson(file, fallback) {
    try { const d = JSON.parse(fs.readFileSync(file, 'utf8')); return d && typeof d === 'object' ? d : fallback; }
    catch { return fallback; }
  }
  _writeJson(file, data) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
      fs.renameSync(tmp, file);
      return true;
    } catch { return false; }
  }
  _ensureBooksDir() { try { fs.mkdirSync(this.booksDir, { recursive: true }); } catch { /* */ } }
  _invalidateList() { this._listCache = { at: 0, items: null }; }
  _invalidateBook(fp) { this._cache.delete(normKey(fp)); }

  _isInside(root, p) {
    const rel = path.relative(path.resolve(root), path.resolve(p));
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  }
  _extraEntries() {
    if (!this.extraSource) return [];
    try { const a = this.extraSource(); return Array.isArray(a) ? a : []; } catch { return []; }
  }
  /** Проверенный абсолютный путь к книге (только каталог книг профиля или книги из библиотеки INFINITY-AGENT). */
  resolveBookPath(f) {
    const s = String(f || '').trim();
    if (!s) return null;
    if (s.startsWith('collection://')) return null;
    let abs = path.isAbsolute(s) ? path.resolve(s) : path.resolve(this.booksDir, s);
    if (isBookExt(extOf(abs)) && (this._isInside(this.booksDir, abs) || this._isInside(this.convertedDir, abs))) {
      try { if (fs.statSync(abs).isFile()) return abs; } catch { /* */ }
    }
    const k = normKey(abs);
    for (const e of this._extraEntries()) {
      if (e && e.path && normKey(e.path) === k) {
        try { if (fs.statSync(e.path).isFile()) return normPath(e.path); } catch { /* */ }
      }
    }
    return null;
  }

  parseFilename(fp) { return parseFilename(fp); }

  /* ── список книг ── */
  _scanDir(dir, baseDir, out, seen) {
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    ents.sort((a, b) => naturalCmp(a.name, b.name));
    for (const ent of ents) {
      if (ent.name.startsWith('.')) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) { this._scanDir(full, baseDir, out, seen); continue; }
      if (!ent.isFile()) continue;
      const ext = extOf(ent.name);
      if (!isBookExt(ext)) continue;
      const real = (() => { try { return fs.realpathSync(full); } catch { return full; } })();
      const rk = normKey(real);
      if (seen.has(rk)) continue;
      seen.add(rk);
      let size = 0; try { size = fs.statSync(full).size; } catch { /* */ }
      const rel = path.relative(baseDir, full);
      out.push({
        name: ent.name, path: normPath(full), rel_path: rel, folder: path.dirname(rel) === '.' ? '' : path.dirname(rel),
        size, format: ext.slice(1), type: 'book', origin: 'local',
      });
    }
  }
  listBooks() {
    const now = Date.now();
    if (this._listCache.items && now - this._listCache.at < 800) return this._listCache.items.map((b) => ({ ...b }));
    const out = []; const seen = new Set();
    this._scanDir(this.booksDir, this.booksDir, out, seen);
    for (const e of this._extraEntries()) {
      if (!e || !e.path || !isBookExt(extOf(e.path))) continue;
      const rk = normKey(e.path);
      if (seen.has(rk)) continue;
      try { if (!fs.statSync(e.path).isFile()) continue; } catch { continue; }
      seen.add(rk);
      let size = 0; try { size = fs.statSync(e.path).size || e.size || 0; } catch { /* */ }
      out.push({
        name: e.name, path: normPath(e.path), rel_path: e.rel_path || e.name, folder: '',
        size, format: extOf(e.path).slice(1), type: 'book', origin: e.origin || 'library',
      });
    }
    const enriched = out.map((b) => this.enrichBook(b));
    this._listCache = { at: now, items: enriched };
    return enriched.map((b) => ({ ...b }));
  }

  enrichBook(book) {
    const fp = book.path || '';
    const meta = this.getMeta(fp);
    const kind = bookKind(fp);
    const pf = parseFilename(book.name || fp);
    const has = (k) => Object.prototype.hasOwnProperty.call(meta, k);
    const b = { ...book, kind, format: String(book.format || extOf(fp).slice(1)).toLowerCase(), type: 'book' };
    b.name = book.name || path.basename(fp);
    b.size = Number(book.size || 0) || (() => { try { return fs.statSync(fp).size; } catch { return 0; } })();
    b.folder = book.folder || '';
    b.rel_path = book.rel_path || b.name;
    b.title = has('title') ? String(meta.title || '') : pf.title;
    if (!b.title) b.title = pf.title;
    b.author = has('author') ? String(meta.author || '') : pf.author;
    if (has('genres')) b.genres = splitList(meta.genre); else if (meta.genre) b.genres = splitList(meta.genre);
    if (meta.tags) b.keywords = meta.tags;
    if (meta.year) b.year = meta.year;
    if (has('genre')) b.genres = splitList(meta.genre);
    if (kind === 'audiobook') {
      const ap = this.getAudioProgress(fp);
      b.duration = Number(ap.duration || 0);
      if (ap.position) { b.audio_position = ap.position; b.progress_pct = b.duration ? Math.round(Math.min(1, ap.position / b.duration) * 100) : 0; }
    }
    b.meta_edited = Object.keys(meta).length > 0;
    b.has_cover = !!(this._findManualCover(fp) || this._findAutoCover(fp));
    return b;
  }

  /* ── sidecar-метаданные ── */
  _loadAllMeta() { return this._readJson(this.metaFile, {}); }
  getMeta(fp) {
    const all = this._loadAllMeta();
    const m = all[normKey(fp)];
    return m && typeof m === 'object' ? { ...m } : {};
  }
  normalizeFields(src) {
    const out = {};
    if (!src || typeof src !== 'object') return out;
    const map = {
      title: 'title', author: 'author', authors: 'author', 'author(s)': 'author',
      genre: 'genre', genres: 'genre', tags: 'tags', series: 'series',
      series_index: 'series_index', seq_number: 'series_index', publisher: 'publisher',
      year: 'year', pub_year: 'year', pubdate: 'year', language: 'language', languages: 'language',
      isbn: 'isbn', description: 'description', annotation: 'description', comments: 'description', rating: 'rating',
    };
    for (const [k, v] of Object.entries(src)) {
      const key = map[String(k).toLowerCase()];
      if (!key || v === undefined || v === null) continue;
      let val = Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean).join(', ') : String(v).trim();
      if (key === 'series_index' || key === 'year' || key === 'rating') {
        if (key === 'rating' && /^\d+$/.test(val)) val = String(Math.min(10, Math.max(1, Math.round(Number(val) / 2)))) + '/10';
        else if (!val) val = '';
      }
      out[key] = val;
    }
    return out;
  }
  setMeta(fp, fields, replace = false) {
    const norm = this.normalizeFields(fields);
    if (!Object.keys(norm).length) return null;
    const all = this._loadAllMeta();
    const k = normKey(fp);
    const prev = (!replace && all[k] && typeof all[k] === 'object') ? all[k] : {};
    const next = { ...prev, ...norm };
    // Удаляем пустые ключи? Нет: пустая строка в sidecar = «пользователь стёр значение».
    all[k] = next;
    this._writeJson(this.metaFile, all);
    this._invalidateList();
    return { ...next };
  }
  resetMeta(fp) {
    const all = this._loadAllMeta();
    delete all[normKey(fp)];
    this._writeJson(this.metaFile, all);
    this._invalidateList();
  }
  applyMeta(fp, data) {
    const meta = this.getMeta(fp);
    const out = { ...data };
    if (!Object.keys(meta).length) return out;
    if ('title' in meta) out.title = meta.title;
    if ('author' in meta) out.author = meta.author;
    if ('genre' in meta) out.genres = splitList(meta.genre);
    if ('tags' in meta) out.keywords = meta.tags;
    if ('series' in meta) out.series = meta.series;
    if ('series_index' in meta) out.seq_number = meta.series_index;
    if ('publisher' in meta) out.publisher = meta.publisher;
    if ('year' in meta) { out.pub_year = meta.year; out.year = meta.year; }
    if ('language' in meta) out.language = meta.language;
    if ('isbn' in meta) out.isbn = meta.isbn;
    if ('description' in meta) out.annotation = meta.description;
    if ('rating' in meta) out.rating = meta.rating;
    out.meta_edited = true;
    return out;
  }
  metaPayload(fp, data) {
    const abs = this.resolveBookPath(fp) || fp;
    const kind = bookKind(abs);
    const base = data && typeof data === 'object' ? { ...data } : {};
    const pf = parseFilename(abs);
    const out = {
      ...base,
      path: normPath(abs), kind, format: extOf(abs).slice(1),
      title: base.title || pf.title, author: base.author || '', annotation: base.annotation || '',
      genres: base.genres || [], keywords: base.keywords || '',
    };
    if (kind === 'audiobook' && !out.duration) {
      const info = this.audioInfo(abs);
      if (!out.title) out.title = info.title;
      if (!out.author) out.author = info.author;
      out.duration = info.duration; out.chapters = info.chapters; out.format = info.format;
    }
    const merged = this.applyMeta(abs, out);
    merged.meta = this.getMeta(abs);
    merged.meta_editable = true;
    merged.has_cover = !!(this._findManualCover(abs) || this._findAutoCover(abs));
    merged.genres = splitList(merged.genre || merged.genres);
    merged.seq_number = merged.seq_number || merged.series_index || '';
    merged.pub_year = merged.pub_year || merged.year || '';
    return merged;
  }

  /* ── прогресс чтения ── */
  getProgress(fp) {
    const all = this._readJson(this.progressFile, {});
    const p = all[normKey(fp)];
    return p && typeof p === 'object' ? p : {};
  }
  setProgress(fp, chapter, scroll) {
    const all = this._readJson(this.progressFile, {});
    all[normKey(fp)] = { chapter: Math.max(0, Math.floor(Number(chapter) || 0)), scroll: Math.max(0, Number(scroll) || 0), updated: Date.now() };
    this._writeJson(this.progressFile, all);
    return { ok: true };
  }
  getAudioProgress(fp) {
    const all = this._readJson(this.audioProgressFile, {});
    const p = all[normKey(fp)];
    return p && typeof p === 'object' ? p : {};
  }
  setAudioProgress(fp, position, duration, finished) {
    const all = this._readJson(this.audioProgressFile, {});
    all[normKey(fp)] = { position: Math.max(0, Number(position) || 0), duration: Math.max(0, Number(duration) || 0), finished: !!finished, updated: Date.now() };
    this._writeJson(this.audioProgressFile, all);
    this._invalidateList();
    return { ok: true };
  }

  /* ── обложки ── */
  _hash(fp) { return crypto.createHash('sha1').update(normKey(fp)).digest('hex').slice(0, 24); }
  _findCoverFile(prefix) {
    try {
      const names = fs.readdirSync(this.coversDir);
      const n = names.find((x) => x.startsWith(prefix + '.'));
      return n ? path.join(this.coversDir, n) : null;
    } catch { return null; }
  }
  _findManualCover(fp) { return this._findCoverFile(this._hash(fp)); }
  _findAutoCover(fp) { return this._findCoverFile('auto-' + this._hash(fp)); }
  setCover(fp, data, ext = '.jpg') {
    let e = String(ext || '.jpg').toLowerCase();
    if (e === '.jpeg') e = '.jpg';
    if (!IMAGE_EXTS.has('.' + e.replace(/^\./, ''))) e = '.' + (sniffImageMime(data) || 'image/jpeg').split('/')[1].replace('svg+xml', 'svg').replace('jpeg', 'jpg');
    if (!e.startsWith('.')) e = '.' + e;
    const hash = this._hash(fp);
    const old = this._findManualCover(fp); if (old) { try { fs.unlinkSync(old); } catch { /* */ } }
    fs.mkdirSync(this.coversDir, { recursive: true });
    const out = path.join(this.coversDir, hash + e);
    fs.writeFileSync(out, data);
    this._coverMem.delete(normKey(fp));
    this._invalidateList();
    return out;
  }
  removeCover(fp) {
    const old = this._findManualCover(fp); if (old) { try { fs.unlinkSync(old); } catch { /* */ } }
    const auto = this._findAutoCover(fp); if (auto) { try { fs.unlinkSync(auto); } catch { /* */ } }
    this._coverMem.delete(normKey(fp));
    this._invalidateList();
    return { ok: true };
  }
  _readFileBytes(p) { try { return fs.readFileSync(p); } catch { return null; } }
  extractCover(fp) {
    const abs = this.resolveBookPath(fp) || fp;
    const ext = extOf(abs);
    let buf = null; try { buf = fs.readFileSync(abs); } catch { return null; }
    let res = null;
    if (ext === '.fb2' || ext === '.zip') res = parseFb2Cover(abs, buf);
    if (!res && ext === '.epub') { try { res = epubCoverFromEntries(readZip(buf)); } catch { /* */ } }
    if (!res && ext === '.cbz') {
      try {
        const entries = readZip(buf).filter((e) => IMAGE_EXTS.has(extOf(e.name))).sort((a, b) => naturalCmp(a.name, b.name));
        if (entries.length) { const mime = IMAGE_MIME[extOf(entries[0].name)] || sniffImageMime(entries[0].data); res = { data: entries[0].data, mime }; }
      } catch { /* */ }
    }
    if (!res && ext === '.mp3') res = id3ApicCover(buf);
    if (res && res.data && res.data.length) {
      const mime = sniffImageMime(res.data);
      return { data: res.data, mime: mime !== 'application/octet-stream' ? mime : (res.mime || 'image/jpeg') };
    }
    return null;
  }
  getCover(fp) {
    const abs = this.resolveBookPath(fp);
    if (!abs) return null;
    const manual = this._findManualCover(abs);
    if (manual) { const data = this._readFileBytes(manual); if (data) return { data, mime: IMAGE_MIME[extOf(manual)] || sniffImageMime(data) || 'image/jpeg' }; }
    const key = normKey(abs);
    if (this._coverMem.has(key)) return this._coverMem.get(key);
    let auto = this._findAutoCover(abs);
    if (auto) { const data = this._readFileBytes(auto); if (data) { const r = { data, mime: IMAGE_MIME[extOf(auto)] || sniffImageMime(data) || 'image/jpeg' }; this._coverMem.set(key, r); return r; } }
    const res = this.extractCover(abs);
    if (res) {
      try {
        fs.mkdirSync(this.coversDir, { recursive: true });
        const e = res.mime === 'image/png' ? '.png' : res.mime === 'image/gif' ? '.gif' : res.mime === 'image/webp' ? '.webp' : res.mime === 'image/svg+xml' ? '.svg' : '.jpg';
        auto = path.join(this.coversDir, 'auto-' + this._hash(abs) + e);
        fs.writeFileSync(auto, res.data);
        this._invalidateList();
      } catch { /* */ }
      this._coverMem.set(key, res);
      return res;
    }
    this._coverMem.set(key, null);
    return null;
  }

  /* ── чтение книг ── */
  _parseCached(abs, ext, st) {
    const key = normKey(abs);
    const rec = this._cache.get(key);
    if (rec && rec.mtimeMs === st.mtimeMs && rec.size === st.size) return rec.data;
    const buf = fs.readFileSync(abs);
    const data = ext === '.zip' ? parseZipBookBuffer(buf, abs) : parseBookFile(abs, buf, ext);
    if (!data || data.error) return data || { error: 'Не удалось прочитать книгу' };
    this._cache.set(key, { mtimeMs: st.mtimeMs, size: st.size, data });
    while (this._cache.size > 6) this._cache.delete(this._cache.keys().next().value);
    return data;
  }

  audioInfo(fp) {
    const abs = this.resolveBookPath(fp) || fp;
    const ext = extOf(abs);
    const pf = parseFilename(abs);
    const meta = this.getMeta(abs);
    const has = (k) => Object.prototype.hasOwnProperty.call(meta, k);
    const prog = this.getAudioProgress(abs);
    const out = {
      title: has('title') ? String(meta.title || '') : pf.title,
      author: has('author') ? String(meta.author || '') : pf.author,
      genre: meta.genre || '', year: meta.year || '', description: meta.description || '',
      series: meta.series || '', series_index: meta.series_index || '', publisher: meta.publisher || '',
      language: meta.language || '', isbn: meta.isbn || '',
      duration: Number(prog.duration || 0), bitrate: 0,
      chapters: [{ title: 'Аудио', start: 0 }],
      mime: AUDIO_MIME[ext] || 'audio/mpeg', format: ext.slice(1),
      progress: prog && Object.keys(prog).length ? prog : {}, path: normPath(abs),
    };
    if (!out.title) out.title = pf.title;
    return out;
  }

  comicNames(abs) {
    if (extOf(abs) !== '.cbz') throw new Error('Встроенная читалка поддерживает комиксы в формате CBZ (ZIP с изображениями). Формат ' + extOf(abs).toUpperCase() + ' требует внешнего архиватора.');
    let st; try { st = fs.statSync(abs); } catch { throw new Error('Файл не найден'); }
    const hit = this._comicCache.get(normKey(abs));
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.names;
    const entries = readZip(fs.readFileSync(abs));
    const names = entries.filter((e) => IMAGE_EXTS.has(extOf(e.name))).map((e) => e.name).sort(naturalCmp);
    this._comicCache.set(normKey(abs), { mtimeMs: st.mtimeMs, size: st.size, names });
    while (this._comicCache.size > 10) this._comicCache.delete(this._comicCache.keys().next().value);
    return names;
  }
  comicPages(fp) {
    const abs = this.resolveBookPath(fp);
    if (!abs) return { error: 'Файл не найден или доступ запрещён' };
    try { const names = this.comicNames(abs); return { ok: true, pages: names.length, items: names.map((n, i) => ({ index: i, name: path.basename(n) })) }; }
    catch (e) { return { error: e.message || String(e) }; }
  }
  readComicPage(fp, idx) {
    const abs = this.resolveBookPath(fp);
    if (!abs) return { error: 'Файл не найден или доступ запрещён', status: 404 };
    try {
      const names = this.comicNames(abs);
      const i = Math.max(0, Math.min(names.length - 1, Math.floor(Number(idx) || 0)));
      if (!names.length) return { error: 'В архиве нет изображений', status: 404 };
      const entries = readZip(fs.readFileSync(abs));
      const ent = entries.find((e) => e.name === names[i]);
      if (!ent) return { error: 'Страница не найдена', status: 404 };
      const mime = IMAGE_MIME[extOf(names[i])] || sniffImageMime(ent.data) || 'image/jpeg';
      return { data: ent.data, mime, index: i, total: names.length };
    } catch (e) { return { error: e.message || String(e), status: 500 }; }
  }

  _mediaBookPayload(abs, kind) {
    if (kind === 'audiobook') {
      const info = this.audioInfo(abs);
      const chapters = [{ title: 'Аудио', text: '', text_preview: '', start: 0 }];
      const data = { ...info, kind: 'audiobook', chapters, full_text: '', total_chapters: chapters.length, images_meta: {},
        audio: { duration: info.duration, chapters, progress: info.progress }, mime: info.mime, file_size: (() => { try { return fs.statSync(abs).size; } catch { return 0; } })() };
      return this.applyMeta(abs, data);
    }
    let names = [];
    try { names = this.comicNames(abs); } catch (e) { return { error: e.message || String(e) }; }
    const chapters = names.map((n, i) => ({ title: 'Страница ' + (i + 1), text: '', text_preview: '', page: i }));
    const data = {
      title: parseFilename(abs).title, author: parseFilename(abs).author, format: extOf(abs).slice(1), kind,
      chapters, total_chapters: Math.max(1, names.length), comic: { pages: names.length }, full_text: '', images_meta: {},
      file_size: (() => { try { return fs.statSync(abs).size; } catch { return 0; } })(),
    };
    return this.applyMeta(abs, data);
  }

  readBook(fp, chapterIdx) {
    const abs = this.resolveBookPath(fp);
    if (!abs) return { error: 'Книга не найдена или доступ к файлу запрещён' };
    const kind = bookKind(abs);
    if (kind === 'audiobook' || kind === 'comic' || kind === 'manga') return this._mediaBookPayload(abs, kind);
    let st; try { st = fs.statSync(abs); } catch { return { error: 'Файл не найден' }; }
    const ext = extOf(abs);
    let raw;
    try { raw = this._parseCached(abs, ext, st); } catch (e) { return { error: 'Не удалось прочитать файл: ' + (e.message || e) }; }
    if (raw && raw.error) return { error: raw.error };
    raw = { ...raw, file_size: st.size, format: raw.format || ext.slice(1) };
    const data = this.applyMeta(abs, raw);
    const chapters = (data.chapters || []).filter((c) => c && (c.text || c.title));
    const pf = parseFilename(abs);
    const base = {
      title: data.title || pf.title, author: data.author || '', format: data.format || ext.slice(1),
      annotation: data.annotation || '', language: data.language || '', genres: data.genres || [],
      images_meta: data.images_meta || {}, file_size: st.size,
      translator: data.translator || '', keywords: data.keywords || '', series: data.series || '',
      seq_number: data.seq_number || '', publisher: data.publisher || '', city: data.city || '',
      pub_year: data.pub_year || '', isbn: data.isbn || '', doc_id: data.doc_id || '',
      program_used: data.program_used || '', doc_date: data.doc_date || '', version: data.version || '',
      archive_name: data.archive_name || '', meta_edited: !!data.meta_edited,
    };
    const chIdx = chapterIdx === null || chapterIdx === undefined || chapterIdx === '' ? null : Math.floor(Number(chapterIdx));
    if (chIdx !== null && Number.isFinite(chIdx) && chIdx >= 0 && chIdx < chapters.length) {
      const ch = chapters[chIdx];
      return {
        ...base, chapter: ch, chapter_idx: chIdx, total_chapters: chapters.length,
        chapters: chapters.map((c) => ({ title: c.title || '', text: c.text || '', text_preview: String(c.text || '').slice(0, 200) })),
      };
    }
    const fullText = chapters.map((c) => c.text || '').join('\n\n');
    return {
      ...base, full_text: fullText, total_chapters: chapters.length,
      chapters: chapters.map((c) => ({ title: c.title || '', text: c.text || '', text_preview: String(c.text || '').slice(0, 200) })),
    };
  }

  /* ── картинки FB2/EPUB ── */
  extractImage(fp, img) {
    const abs = this.resolveBookPath(fp);
    if (!abs || !img) return null;
    const ident = String(img || '').trim();
    if (!ident) return null;
    const ext = extOf(abs);
    let buf = null; try { buf = fs.readFileSync(abs); } catch { return null; }
    if (ext === '.fb2' || ext === '.zip') {
      let xml = decodeBuffer(buf);
      if (ext === '.zip') {
        try { const f = readZip(buf).find((e) => /\.fb2$/i.test(e.name)); if (!f) return null; xml = decodeBuffer(f.data); } catch { return null; }
      }
      const escId = ident.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp('<binary\\b([^>]*\\bid=["\']' + escId + '["\'][^>]*)>([\\s\\S]*?)<\\/binary>', 'i');
      const m = re.exec(xml);
      if (!m) return null;
      const ct = (/content-type=["']([^"']+)["']/i.exec(m[1]) || [])[1] || '';
      const data = Buffer.from(String(m[2] || '').replace(/\s+/g, ''), 'base64');
      if (!data.length) return null;
      const sn = sniffImageMime(data);
      return { data, mime: sn !== 'application/octet-stream' ? sn : (ct || 'image/jpeg') };
    }
    if (ext === '.epub') {
      let entries; try { entries = readZip(buf); } catch { return null; }
      const target = normZipName(decodeURIComponent(ident)).toLowerCase();
      const base = target.split('/').pop();
      let ent = entries.find((e) => normZipName(e.name).toLowerCase() === target);
      if (!ent) ent = entries.find((e) => normZipName(e.name).toLowerCase().endsWith('/' + target));
      if (!ent) ent = entries.find((e) => path.basename(normZipName(e.name)).toLowerCase() === base);
      if (!ent) return null;
      const mime = IMAGE_MIME[extOf(ent.name)] || sniffImageMime(ent.data) || 'image/jpeg';
      return { data: ent.data, mime };
    }
    return null;
  }

  /* ── загрузка книги ── */
  uploadBook(filename, buffer) {
    const orig = String(filename || '').replace(/\\/g, '/').split('/').pop() || '';
    const ext = extOf(orig);
    if (!isBookExt(ext)) return { error: `Формат ${ext || '(без расширения)'} не поддерживается для книг` };
    if (!buffer || !buffer.length) return { error: 'Пустой файл' };
    this._ensureBooksDir();
    const base = safeName(path.basename(orig, ext)) || 'book';
    let name = base + ext;
    let n = 1;
    while (fs.existsSync(path.join(this.booksDir, name))) { n++; name = `${base} (${n})${ext}`; }
    const dst = path.join(this.booksDir, name);
    fs.writeFileSync(dst, buffer);
    this._invalidateList();
    const entry = this.enrichBook({ name, path: normPath(dst), rel_path: name, folder: '', size: buffer.length, format: ext.slice(1), type: 'book', origin: 'local' });
    return { ok: true, file: entry };
  }

  /* ── папки книг ── */
  _loadFolders() {
    const d = this._readJson(this.foldersFile, { folders: [], books_in_folders: {} });
    if (!Array.isArray(d.folders)) d.folders = [];
    if (!d.books_in_folders || typeof d.books_in_folders !== 'object') d.books_in_folders = {};
    return d;
  }
  _saveFolders(d) { return this._writeJson(this.foldersFile, d); }
  foldersList() {
    const data = this._loadFolders();
    const folders = data.folders.map((f) => ({ ...f }));
    const map = data.books_in_folders || {};
    const collect = (fid, seen = new Set()) => {
      if (seen.has(fid)) return [];
      seen.add(fid);
      const list = Array.isArray(map[fid]) ? [...map[fid]] : [];
      for (const ch of folders) if (ch.parent_id === fid) list.push(...collect(ch.id, seen));
      return list;
    };
    for (const f of folders) f.book_count = collect(f.id).length;
    return { folders, books_in_folders: map };
  }
  foldersCreate(name, parentId = null, icon = '📁') {
    const nm = String(name || '').trim();
    if (!nm) return { error: 'Введите название папки' };
    const data = this._loadFolders();
    const id = 'bf_' + Date.now().toString(36) + Math.floor(Math.random() * 1000);
    const folder = { id, name: nm, icon: icon || '📁', parent_id: parentId || null, created: Date.now() };
    data.folders.push(folder);
    this._saveFolders(data);
    return { ok: true, id, folder };
  }
  foldersRename(id, name) {
    const nm = String(name || '').trim();
    if (!nm) return { error: 'Введите название' };
    const data = this._loadFolders();
    const f = data.folders.find((x) => x.id === id);
    if (!f) return { error: 'Папка не найдена' };
    f.name = nm;
    this._saveFolders(data);
    return { ok: true };
  }
  foldersMove(id, newParentId) {
    if (id === newParentId) return { error: 'Нельзя переместить папку в саму себя' };
    const data = this._loadFolders();
    const f = data.folders.find((x) => x.id === id);
    if (!f) return { error: 'Папка не найдена' };
    let p = newParentId || null;
    while (p) { if (p === id) return { error: 'Нельзя переместить папку в дочернюю' }; const pf = data.folders.find((x) => x.id === p); p = pf ? pf.parent_id : null; }
    f.parent_id = newParentId || null;
    this._saveFolders(data);
    return { ok: true };
  }
  foldersDelete(id) {
    if (['root', 'all', 'uncategorized'].includes(id)) return { error: 'Нельзя удалить системную папку' };
    const data = this._loadFolders();
    const target = data.folders.find((x) => x.id === id);
    if (!target) return { error: 'Папка не найдена' };
    const parent = target.parent_id || null;
    data.folders = data.folders.filter((f) => f.id !== id);
    for (const f of data.folders) if (f.parent_id === id) f.parent_id = parent;
    delete data.books_in_folders[id];
    this._saveFolders(data);
    return { ok: true };
  }
  foldersAddBook(folderId, bookPath) {
    if (!folderId || !bookPath) return { error: 'Выберите папку и книгу' };
    const data = this._loadFolders();
    if (!data.folders.some((f) => f.id === folderId)) return { error: 'Папка не найдена' };
    const abs = this.resolveBookPath(bookPath) || String(bookPath);
    if (!Array.isArray(data.books_in_folders[folderId])) data.books_in_folders[folderId] = [];
    if (!data.books_in_folders[folderId].includes(abs)) data.books_in_folders[folderId].push(abs);
    this._saveFolders(data);
    return { ok: true };
  }
  foldersRemoveBook(folderId, bookPath) {
    const data = this._loadFolders();
    const abs = this.resolveBookPath(bookPath) || String(bookPath);
    const k = normKey(abs);
    if (Array.isArray(data.books_in_folders[folderId])) {
      data.books_in_folders[folderId] = data.books_in_folders[folderId].filter((p) => normKey(p) !== k && normKey(p) !== normKey(bookPath));
      this._saveFolders(data);
    }
    return { ok: true };
  }
  foldersGet(id) {
    const data = this._loadFolders();
    const folder = data.folders.find((f) => f.id === id);
    if (!folder) return { error: 'Папка не найдена' };
    const collect = (fid, seen = new Set()) => {
      if (seen.has(fid)) return [];
      seen.add(fid);
      const list = Array.isArray(data.books_in_folders[fid]) ? [...data.books_in_folders[fid]] : [];
      for (const ch of data.folders) if (ch.parent_id === fid) list.push(...collect(ch.id, seen));
      return list;
    };
    const paths = collect(id);
    const all = this.listBooks();
    const byKey = new Map(all.map((b) => [normKey(b.path), b]));
    const books = [];
    const seen = new Set();
    for (const p of paths) {
      const k = normKey(p);
      if (seen.has(k)) continue;
      seen.add(k);
      const hit = byKey.get(k);
      if (hit) { books.push(hit); continue; }
      if (fs.existsSync(p)) books.push(this.enrichBook({ name: path.basename(p), path: normPath(p), rel_path: path.basename(p), folder: '', size: 0, format: extOf(p).slice(1), type: 'book' }));
    }
    return { ok: true, folder: { ...folder, book_count: books.length }, books };
  }

  /* ── категории книг ── */
  _loadCategories() {
    const d = this._readJson(this.categoriesFile, { categories: [], uncategorized: [] });
    if (!Array.isArray(d.categories)) d.categories = [];
    if (!Array.isArray(d.uncategorized)) d.uncategorized = [];
    for (const c of d.categories) if (!Array.isArray(c.books)) c.books = [];
    return d;
  }
  _saveCategories(d) { return this._writeJson(this.categoriesFile, d); }
  categoriesList() { return this._loadCategories(); }
  categoriesCreate(name, icon = '📚') {
    const nm = String(name || '').trim();
    if (!nm) return { error: 'Введите название' };
    const data = this._loadCategories();
    const id = 'cat_' + Date.now().toString(36) + Math.floor(Math.random() * 1000);
    data.categories.push({ id, name: nm, icon: icon || '📚', books: [], order: data.categories.length, created: Date.now() });
    this._saveCategories(data);
    return { ok: true, id };
  }
  categoriesRename(id, name) {
    const nm = String(name || '').trim();
    if (!nm) return { error: 'Введите название' };
    const data = this._loadCategories();
    const c = data.categories.find((x) => x.id === id);
    if (!c) return { error: 'Категория не найдена' };
    c.name = nm;
    this._saveCategories(data);
    return { ok: true };
  }
  categoriesDelete(id) {
    const data = this._loadCategories();
    const c = data.categories.find((x) => x.id === id);
    if (!c) return { error: 'Категория не найдена' };
    for (const bp of (c.books || [])) if (!data.uncategorized.includes(bp)) data.uncategorized.push(bp);
    data.categories = data.categories.filter((x) => x.id !== id);
    this._saveCategories(data);
    return { ok: true };
  }
  categoriesAddBook(catId, bookPath) {
    if (!catId || !bookPath) return { error: 'Не указана категория или книга' };
    const data = this._loadCategories();
    const abs = this.resolveBookPath(bookPath) || String(bookPath);
    for (const c of data.categories) c.books = (c.books || []).filter((p) => p !== bookPath && p !== abs);
    data.uncategorized = data.uncategorized.filter((p) => p !== bookPath && p !== abs);
    const c = data.categories.find((x) => x.id === catId);
    if (!c) return { error: 'Категория не найдена' };
    if (!c.books.includes(abs)) c.books.push(abs);
    this._saveCategories(data);
    return { ok: true };
  }
  categoriesRemoveBook(catId, bookPath) {
    const data = this._loadCategories();
    const c = data.categories.find((x) => x.id === catId);
    if (!c) return { error: 'Категория не найдена' };
    const abs = this.resolveBookPath(bookPath) || String(bookPath);
    c.books = (c.books || []).filter((p) => p !== bookPath && p !== abs);
    if (!data.uncategorized.includes(abs) && !data.uncategorized.includes(bookPath)) data.uncategorized.push(abs);
    this._saveCategories(data);
    return { ok: true };
  }
  categoriesReorder(catId, bookPath, newPos) {
    const data = this._loadCategories();
    const c = data.categories.find((x) => x.id === catId);
    if (!c) return { error: 'Категория не найдена' };
    const abs = this.resolveBookPath(bookPath) || String(bookPath);
    const idx = c.books.findIndex((p) => p === bookPath || p === abs);
    if (idx < 0) return { error: 'Книга не в категории' };
    const [item] = c.books.splice(idx, 1);
    const pos = Math.max(0, Math.min(c.books.length, Math.floor(Number(newPos) || 0)));
    c.books.splice(pos, 0, item);
    this._saveCategories(data);
    return { ok: true };
  }

  /* ── закладки/статистика/рекомендации/достижения ── */
  readBookmarks(type = '') {
    const d = this._readJson(path.join(this.dataDir, 'zim-bookmarks.json'), { bookmarks: [] });
    let list = Array.isArray(d.bookmarks) ? d.bookmarks : [];
    if (type) list = list.filter((b) => String(b.type || 'bookmark') === String(type));
    return list;
  }
  recordStat(body) {
    const data = this._readJson(this.statsFile, { books: {}, daily: {}, events: [] });
    if (!data.books || typeof data.books !== 'object') data.books = {};
    if (!data.daily || typeof data.daily !== 'object') data.daily = {};
    if (!Array.isArray(data.events)) data.events = [];
    const now = Date.now();
    const day = new Date(now).toISOString().slice(0, 10);
    const itemId = String(body.item_id || body.doc_id || '');
    const dur = Math.max(0, Number(body.duration_seconds) || 0);
    const module = String(body.module || '');
    data.events.push({ at: now, module, action_type: String(body.action_type || 'view'), item_id: itemId, item_title: String(body.item_title || ''), item_genre: String(body.item_genre || ''), item_author: String(body.item_author || ''), duration_seconds: dur });
    if (data.events.length > 600) data.events = data.events.slice(-500);
    if (module === 'book' || module === 'books') {
      const b = data.books[itemId] || { count: 0, time: 0, title: '', genre: '', author: '' };
      b.count += 1; b.time += dur; b.last = now;
      if (body.item_title) b.title = String(body.item_title);
      if (body.item_genre) b.genre = String(body.item_genre);
      if (body.item_author) b.author = String(body.item_author);
      data.books[itemId] = b;
      const dl = data.daily[day] || { time: 0, count: 0 };
      dl.time += dur; dl.count += 1; data.daily[day] = dl;
    }
    this._writeJson(this.statsFile, data);
    return { ok: true };
  }
  _statsFileData() { return this._readJson(this.statsFile, { books: {}, daily: {}, events: [] }); }
  recommendationsBooks(days = 30) {
    const books = this.listBooks();
    const byKey = new Map(books.map((b) => [normKey(b.path), b]));
    const reads = this.readBookmarks('read');
    const favs = this.readBookmarks('favorite');
    const stats = this._statsFileData();
    const genreMap = new Map(), authorMap = new Map();
    const add = (name, time, count = 1, weight = 1) => {
      const k = String(name || '').trim();
      if (!k) return;
      const cur = genreMap.get(k) || { time: 0, count: 0 };
      cur.time += time * weight; cur.count += count * weight; genreMap.set(k, cur);
    };
    const addAuthor = (name, count = 1, weight = 1) => {
      const k = String(name || '').trim();
      if (!k) return;
      const cur = authorMap.get(k) || { count: 0 };
      cur.count += count * weight; authorMap.set(k, cur);
    };
    for (const b of reads) {
      const bk = byKey.get(normKey(b.doc_id || b.url || '')) || books.find((x) => x.path === b.doc_id);
      if (!bk) continue;
      for (const g of (bk.genres || [])) add(g, 0, 1);
      if (bk.author) addAuthor(bk.author, 1);
    }
    for (const b of favs) {
      const bk = byKey.get(normKey(b.doc_id || '')) || books.find((x) => x.path === b.doc_id);
      if (!bk) continue;
      for (const g of (bk.genres || [])) add(g, 0, 1, 2);
      if (bk.author) addAuthor(bk.author, 1, 2);
    }
    for (const [id, rec] of Object.entries(stats.books || {})) {
      const bk = byKey.get(normKey(id));
      const genres = rec.genre ? splitList(rec.genre) : (bk ? (bk.genres || []) : []);
      for (const g of genres) add(g, Number(rec.time) || 0, Number(rec.count) || 1);
      if (rec.author) addAuthor(rec.author, Number(rec.count) || 1);
    }
    const genres = [...genreMap.entries()].sort((a, b) => (b[1].count - a[1].count) || (b[1].time - a[1].time));
    const authors = [...authorMap.entries()].sort((a, b) => b[1].count - a[1].count);
    const based = (genres.length || authors.length) ? 'На основе прочитанных книг, избранного и времени чтения' : '';
    return { genres, authors, based_on: based, days: Number(days) || 30 };
  }
  recommendationsConcrete(limit = 15) {
    const books = this.listBooks();
    const pref = this.recommendationsBooks(30);
    const topGenres = new Set(pref.genres.slice(0, 5).map((x) => String(x[0]).toLowerCase()));
    const topAuthors = new Set(pref.authors.slice(0, 5).map((x) => String(x[0]).toLowerCase()));
    const readKeys = new Set(this.readBookmarks('read').map((b) => normKey(b.doc_id || '')));
    const scored = [];
    for (const b of books) {
      if (b.kind === 'audiobook' || b.kind === 'comic' || b.kind === 'manga') { /* тоже можно рекомендовать */ }
      if (readKeys.has(normKey(b.path))) continue;
      let score = 0;
      for (const g of (b.genres || [])) if (topGenres.has(String(g).toLowerCase())) score += 2;
      if (b.author && topAuthors.has(String(b.author).toLowerCase())) score += 3;
      if (score > 0) scored.push({ b, score });
    }
    scored.sort((x, y) => y.score - x.score || naturalCmp(x.b.title, y.b.title));
    const items = scored.slice(0, Math.max(1, Math.min(50, Number(limit) || 15))).map((x) => x.b);
    const based = pref.based_on ? `Подбор по вашим предпочтениям: ${[...topGenres].slice(0, 3).join(', ')}${topAuthors.size ? '; авторы: ' + [...topAuthors].slice(0, 2).join(', ') : ''}` : '';
    return { items, based_on: based, total: scored.length };
  }
  achievementsDefinitions() {
    return [
      { id: 'books_1', name: 'Первая книга', desc: 'Прочитайте первую книгу', category: 'books', icon: 'fa-book-open', threshold: 1, kind: 'read' },
      { id: 'books_5', name: 'Книжный червь', desc: 'Прочитайте 5 книг', category: 'books', icon: 'fa-book', threshold: 5, kind: 'read' },
      { id: 'books_10', name: 'Библиофил', desc: 'Прочитайте 10 книг', category: 'books', icon: 'fa-bookmark', threshold: 10, kind: 'read' },
      { id: 'books_25', name: 'Знаток', desc: 'Прочитайте 25 книг', category: 'books', icon: 'fa-graduation-cap', threshold: 25, kind: 'read' },
      { id: 'fav_1', name: 'Есть любимая', desc: 'Добавьте книгу в избранное', category: 'favorites', icon: 'fa-star', threshold: 1, kind: 'fav' },
      { id: 'fav_5', name: 'Коллекционер', desc: '5 книг в избранном', category: 'favorites', icon: 'fa-star-half-stroke', threshold: 5, kind: 'fav' },
      { id: 'lib_10', name: 'Своя библиотека', desc: '10 книг в библиотеке', category: 'completion', icon: 'fa-layer-group', threshold: 10, kind: 'library' },
      { id: 'audio_1', name: 'Слушатель', desc: 'Откройте аудиокнигу', category: 'special', icon: 'fa-headphones', threshold: 1, kind: 'audio' },
      { id: 'comic_1', name: 'Мир комиксов', desc: 'Откройте комикс или мангу', category: 'special', icon: 'fa-images', threshold: 1, kind: 'comic' },
    ];
  }
  achievementsList() {
    const books = this.listBooks();
    const read = this.readBookmarks('read').length;
    const fav = this.readBookmarks('favorite').length;
    const audio = books.filter((b) => b.kind === 'audiobook').length;
    const comic = books.filter((b) => b.kind === 'comic' || b.kind === 'manga').length;
    const saved = this._readJson(this.achFile, { unlocked: {} }).unlocked || {};
    const values = { read, fav, library: books.length, audio, comic };
    return this.achievementsDefinitions().map((d) => {
      const cur = values[d.kind] || 0;
      return { ...d, current_value: cur, unlocked: !!(saved[d.id] || cur >= d.threshold) };
    });
  }
  achievementsCheck() {
    const items = this.achievementsList();
    const saved = this._readJson(this.achFile, { unlocked: {} });
    if (!saved.unlocked || typeof saved.unlocked !== 'object') saved.unlocked = {};
    const newly = [];
    for (const a of items) if (a.current_value >= a.threshold && !saved.unlocked[a.id]) { saved.unlocked[a.id] = Date.now(); newly.push(a); }
    if (newly.length) this._writeJson(this.achFile, saved);
    return { unlocked: newly, achievements: items };
  }
  achievementsReset() { try { fs.unlinkSync(this.achFile); } catch { /* */ } return { ok: true }; }

  /* ── редактирование исходного текста (TXT/HTML/FB2/EPUB) ── */
  _backupFile(abs) {
    try {
      fs.mkdirSync(this.backupDir, { recursive: true });
      const dst = path.join(this.backupDir, path.basename(abs) + '.' + Date.now() + '.bak');
      fs.copyFileSync(abs, dst);
      return normPath(dst);
    } catch { return ''; }
  }
  readSource(fp, part) {
    const abs = this.resolveBookPath(fp);
    if (!abs) return { error: 'Книга не найдена или доступ запрещён' };
    const ext = extOf(abs);
    if (ext === '.epub') {
      let entries; try { entries = readZip(fs.readFileSync(abs)); } catch (e) { return { error: 'EPUB: ' + (e.message || e) }; }
      const docs = entries.filter((e) => /\.(xhtml|html|htm)$/i.test(e.name) && !/META-INF/i.test(e.name));
      const files = docs.map((e, i) => {
        const t = decodeBuffer(e.data);
        const hm = /<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]>/i.exec(t) || /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(t);
        const label = hm ? stripTags(hm[1]).replace(/\s+/g, ' ').trim().slice(0, 80) : e.name.split('/').pop();
        return { name: e.name, label: (i + 1) + '. ' + (label || e.name) };
      });
      if (part) {
        const hit = docs.find((e) => e.name === part) || docs.find((e) => normKey(e.name) === normKey(part));
        if (!hit) return { error: 'Файл главы не найден в EPUB' };
        return { ok: true, part: hit.name, text: decodeBuffer(hit.data), epub_files: files };
      }
      if (!docs.length) return { error: 'В EPUB не найдены XHTML-главы' };
      return { ok: true, epub_files: files, part: docs[0].name, text: decodeBuffer(docs[0].data) };
    }
    if (!['.txt', '.text', '.md', '.markdown', '.html', '.htm', '.xhtml', '.fb2', '.rtf', '.xml'].includes(ext)) {
      return { error: `Редактирование исходного текста для формата ${ext.toUpperCase()} недоступно. Поддерживаются TXT, MD, HTML, FB2, EPUB.` };
    }
    try { return { ok: true, text: decodeBuffer(fs.readFileSync(abs)) }; }
    catch (e) { return { error: e.message || String(e) }; }
  }
  writeSource(fp, text, part) {
    const abs = this.resolveBookPath(fp);
    if (!abs) return { error: 'Книга не найдена или доступ запрещён' };
    if (typeof text !== 'string') return { error: 'Не передан текст' };
    const ext = extOf(abs);
    const backup = this._backupFile(abs);
    try {
      if (ext === '.epub') {
        if (!part) return { error: 'Для EPUB укажите файл главы (part)' };
        const entries = readZip(fs.readFileSync(abs));
        const idx = entries.findIndex((e) => normKey(e.name) === normKey(part) || e.name === part);
        if (idx < 0) return { error: 'Файл главы не найден в EPUB' };
        entries[idx] = { ...entries[idx], data: Buffer.from(text, 'utf8') };
        fs.writeFileSync(abs, writeZip(entries));
      } else if (['.txt', '.text', '.md', '.markdown', '.html', '.htm', '.xhtml', '.fb2', '.rtf', '.xml'].includes(ext)) {
        fs.writeFileSync(abs, Buffer.from(text, 'utf8'));
      } else {
        return { error: `Редактирование исходного текста для формата ${ext.toUpperCase()} недоступно.` };
      }
      this._invalidateBook(abs); this._invalidateList();
      return { ok: true, backup_path: backup };
    } catch (e) { return { error: e.message || String(e) }; }
  }

  /* ── конвертация (встроенная: TXT/HTML/FB2/EPUB/HTMLZ) ── */
  _buildHtml(title, author, chapters) {
    const render = (txt) => {
      const lines = String(txt || '').replace(/\r\n?/g, '\n').split('\n');
      const out = [];
      let inPre = false, para = [];
      const flush = () => { if (para.length) { out.push('<p>' + para.map((l) => htmlEsc(l)).join('<br>') + '</p>'); para = []; } };
      for (const line of lines) {
        if (/^```/.test(line.trim())) { flush(); inPre = !inPre; out.push(inPre ? '<pre>' : '</pre>'); continue; }
        if (inPre) { out.push(htmlEsc(line) + '\n'); continue; }
        const hm = /^(#{1,4})\s+(.+)$/.exec(line);
        if (hm) { flush(); const lv = Math.min(6, hm[1].length + 1); out.push(`<h${lv}>${htmlEsc(hm[2])}</h${lv}>`); continue; }
        if (/\{%img:[^%]+%\}/.test(line)) continue;
        if (!line.trim()) { flush(); continue; }
        para.push(line);
      }
      flush();
      return out.join('\n');
    };
    return `<!DOCTYPE html>\n<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${htmlEsc(title)}</title>\n<style>body{font-family:Georgia,'Times New Roman',serif;line-height:1.65;max-width:820px;margin:0 auto;padding:28px 18px;color:#1f2328;background:#fdfdfb}h1,h2,h3,h4{line-height:1.25}pre{background:#f3f4f6;padding:12px;border-radius:8px;overflow:auto}img{max-width:100%}</style></head><body>\n<h1>${htmlEsc(title)}</h1>${author ? `<p><em>${htmlEsc(author)}</em></p>` : ''}\n${chapters.map((c) => `<h2>${htmlEsc(c.title || '')}</h2>\n${render(c.text || '')}`).join('\n<hr>\n')}\n</body></html>`;
  }
  _buildFb2(title, author, chapters, data) {
    const authors = String(author || '').split(/\s*,\s*/).filter(Boolean).map((a) => {
      const p = a.split(/\s+/);
      return `<author><first-name>${xmlEsc(p[0] || a)}</first-name>${p.length > 1 ? `<last-name>${xmlEsc(p.slice(1).join(' '))}</last-name>` : ''}</author>`;
    }).join('');
    const genres = (data.genres || []).map((g) => `<genre>${xmlEsc(g)}</genre>`).join('');
    const body = chapters.map((c) => {
      const titleEl = c.title ? `<title><p>${xmlEsc(c.title)}</p></title>` : '';
      const paras = String(c.text || '').replace(/\{%img:[^%]+%\}/g, '').split(/\n{2,}/).map((p) => p.trim()).filter(Boolean)
        .map((p) => p.split('\n').map((l) => `<p>${xmlEsc(l)}</p>`).join('\n')).join('\n');
      return `<section>${titleEl}\n${paras}</section>`;
    }).join('\n');
    return `<?xml version="1.0" encoding="utf-8"?>\n<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.w3.org/1999/xlink">\n<description><title-info><book-title>${xmlEsc(title)}</book-title>${authors}${genres}<lang>${xmlEsc(data.language || 'ru')}</lang>${data.annotation ? `<annotation><p>${xmlEsc(data.annotation)}</p></annotation>` : ''}</title-info></description>\n<body>\n${body}\n</body>\n</FictionBook>`;
  }
  _buildEpub(title, author, chapters, data) {
    const uid = 'urn:uuid:' + crypto.randomUUID();
    const esc = htmlEsc;
    const css = "body{font-family:Georgia,'Times New Roman',serif;line-height:1.65;margin:0 auto;padding:1em 1.2em;max-width:44em}h1,h2,h3{line-height:1.25}pre{white-space:pre-wrap}";
    const chFiles = chapters.map((c, i) => {
      const body = String(c.text || '').replace(/\{%img:[^%]+%\}/g, '').replace(/\r\n?/g, '\n');
      const paras = body.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean).map((p) => {
        if (/^#{1,4}\s/.test(p)) { const m = /^(#{1,4})\s+(.+)$/.exec(p); return `<h${Math.min(6, m[1].length + 1)}>${esc(m[2])}</h${Math.min(6, m[1].length + 1)}>`; }
        return '<p>' + p.split('\n').map(esc).join('<br/>') + '</p>';
      }).join('\n');
      return {
        name: `OEBPS/ch${i + 1}.xhtml`,
        data: Buffer.from(`<?xml version="1.0" encoding="utf-8"?>\n<!DOCTYPE html>\n<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="${esc(data.language || 'ru')}" lang="${esc(data.language || 'ru')}"><head><meta charset="utf-8"/><title>${esc(c.title || title)}</title><link rel="stylesheet" type="text/css" href="style.css"/></head><body><h2>${esc(c.title || '')}</h2>\n${paras}\n</body></html>`, 'utf8'),
      };
    });
    const manifest = chFiles.map((_, i) => `<item id="ch${i + 1}" href="ch${i + 1}.xhtml" media-type="application/xhtml+xml"/>`).join('\n');
    const spine = chFiles.map((_, i) => `<itemref idref="ch${i + 1}"/>`).join('\n');
    const opf = `<?xml version="1.0" encoding="utf-8"?>\n<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="bookid">\n<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${esc(title)}</dc:title>${author ? `<dc:creator>${esc(author)}</dc:creator>` : ''}<dc:language>${esc(data.language || 'ru')}</dc:language><dc:identifier id="bookid">${uid}</dc:identifier></metadata>\n<manifest><item id="css" href="style.css" media-type="text/css"/>\n${manifest}\n</manifest>\n<spine>\n${spine}\n</spine>\n</package>`;
    return writeZip([
      { name: 'mimetype', data: Buffer.from('application/epub+zip', 'ascii'), store: true },
      { name: 'META-INF/container.xml', data: Buffer.from('<?xml version="1.0" encoding="utf-8"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>', 'utf8') },
      { name: 'OEBPS/content.opf', data: Buffer.from(opf, 'utf8') },
      { name: 'OEBPS/style.css', data: Buffer.from(css, 'utf8') },
      ...chFiles,
    ]);
  }
  convertBook(fp, format, save) {
    const abs = this.resolveBookPath(fp);
    if (!abs) return { error: 'Книга не найдена или доступ запрещён' };
    const fmt = String(format || '').toLowerCase().replace(/^\./, '');
    if (!['txt', 'html', 'fb2', 'epub', 'htmlz'].includes(fmt)) {
      return { error: `Конвертация в ${String(format || '?').toUpperCase()} недоступна без Calibre. Встроенная конвертация поддерживает: TXT, HTML, FB2, EPUB, HTMLZ.` };
    }
    const data = this.readBook(abs);
    if (data.error) return data;
    const chapters = (data.chapters || []).filter((c) => c.text || c.title);
    const title = data.title || parseFilename(abs).title;
    const author = data.author || '';
    let buf;
    try {
      if (fmt === 'txt') buf = Buffer.from(chapters.map((c) => (c.title ? '=== ' + c.title + ' ===\n' : '') + (c.text || '')).join('\n\n'), 'utf8');
      else if (fmt === 'html') buf = Buffer.from(this._buildHtml(title, author, chapters), 'utf8');
      else if (fmt === 'htmlz') buf = writeZip([{ name: 'index.html', data: Buffer.from(this._buildHtml(title, author, chapters), 'utf8') }]);
      else if (fmt === 'fb2') buf = Buffer.from(this._buildFb2(title, author, chapters, data), 'utf8');
      else buf = this._buildEpub(title, author, chapters, data);
    } catch (e) { return { error: 'Конвертация не удалась: ' + (e.message || e) }; }
    const dir = save ? path.dirname(abs) : this.convertedDir;
    try { fs.mkdirSync(dir, { recursive: true }); } catch { /* */ }
    const stem = path.basename(abs, path.extname(abs));
    let out = path.join(dir, `${stem}.${fmt}`);
    let n = 1;
    while (fs.existsSync(out) && normKey(out) !== normKey(abs)) { n++; out = path.join(dir, `${stem} (${n}).${fmt}`); }
    try { fs.writeFileSync(out, buf); } catch (e) { return { error: 'Не удалось сохранить файл: ' + (e.message || e) }; }
    this._invalidateList();
    return { ok: true, out_path: normPath(out), ...(save ? { saved_path: normPath(out) } : {}) };
  }

  /* ── генерация/загрузка обложек (Calibre-совместимый интерфейс) ── */
  _previewCleanup() {
    try {
      const names = fs.readdirSync(this.previewDir).map((n) => ({ n, t: fs.statSync(path.join(this.previewDir, n)).mtimeMs })).sort((a, b) => b.t - a.t);
      for (const x of names.slice(30)) { try { fs.unlinkSync(path.join(this.previewDir, x.n)); } catch { /* */ } }
    } catch { /* */ }
  }
  resolvePreview(p) {
    const s = String(p || '').trim();
    if (!s) return null;
    const abs = path.resolve(s);
    if (!this._isInside(path.resolve(this.previewDir), abs)) return null;
    const ext = extOf(abs);
    if (!IMAGE_EXTS.has(ext)) return null;
    try { if (!fs.statSync(abs).isFile()) return null; } catch { return null; }
    return abs;
  }
  async createCoverPreview({ mode = 'gen', title = '', author = '', theme = 'blue', fmt = '', isbn = '' } = {}) {
    fs.mkdirSync(this.previewDir, { recursive: true });
    this._previewCleanup();
    const stamp = Date.now().toString(36);
    if (mode === 'net') {
      const meta = await this.fetchMetadataOnline({ title, authors: author, isbn });
      if (!meta.ok) return { error: meta.error || 'Не удалось найти обложку в интернете' };
      if (!meta.cover_url) return { error: 'Обложка в интернете не найдена' };
      const img = await fetchImageUrl(meta.cover_url);
      if (!img) return { error: 'Не удалось скачать обложку' };
      const ext = img.mime === 'image/png' ? '.png' : img.mime === 'image/webp' ? '.webp' : img.mime === 'image/gif' ? '.gif' : '.jpg';
      const out = path.join(this.previewDir, `cover-${stamp}${ext}`);
      fs.writeFileSync(out, img.data);
      return { ok: true, out_path: normPath(out) };
    }
    const palettes = {
      blue: ['#1e3a8a', '#3b82f6', '#93c5fd'], purple: ['#4c1d95', '#7c3aed', '#c4b5fd'],
      green: ['#064e3b', '#059669', '#6ee7b7'], dark: ['#0f172a', '#334155', '#94a3b8'],
      red: ['#7f1d1d', '#dc2626', '#fca5a5'], gold: ['#78350f', '#d97706', '#fcd34d'],
      sunset: ['#7c2d12', '#ea580c', '#fdba74'], teal: ['#134e4a', '#0d9488', '#5eead4'],
    };
    const pal = palettes[String(theme || '').toLowerCase()] || palettes.blue;
    const t = String(title || 'Книга').trim();
    const lines = [];
    let cur = '';
    for (const word of t.split(/\s+/)) {
      if ((cur + ' ' + word).trim().length > 16) { if (cur) lines.push(cur); cur = word; } else cur = (cur + ' ' + word).trim();
      if (lines.length >= 5) break;
    }
    if (cur) lines.push(cur);
    const fmtBadge = String(fmt || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
    const titleSvg = lines.slice(0, 5).map((l, i) => `<text x="300" y="${300 + i * 62}" text-anchor="middle" font-family="Georgia, 'Times New Roman', serif" font-size="50" font-weight="700" fill="#ffffff">${xmlEsc(l)}</text>`).join('');
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="900" viewBox="0 0 600 900"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${pal[0]}"/><stop offset="0.6" stop-color="${pal[1]}"/><stop offset="1" stop-color="${pal[2]}"/></linearGradient></defs><rect width="600" height="900" fill="url(#g)"/><rect x="28" y="28" width="544" height="844" fill="none" stroke="rgba(255,255,255,0.45)" stroke-width="3" rx="14"/><line x1="110" y1="220" x2="490" y2="220" stroke="rgba(255,255,255,0.45)" stroke-width="2"/>${titleSvg}${author ? `<text x="300" y="${Math.min(700, 380 + lines.length * 62)}" text-anchor="middle" font-family="Georgia, serif" font-size="28" fill="rgba(255,255,255,0.88)">${xmlEsc(String(author).slice(0, 60))}</text>` : ''}${fmtBadge ? `<text x="300" y="820" text-anchor="middle" font-family="Arial, sans-serif" font-size="20" letter-spacing="4" fill="rgba(255,255,255,0.7)">${xmlEsc(fmtBadge)}</text>` : ''}</svg>`;
    const out = path.join(this.previewDir, `cover-${stamp}.svg`);
    fs.writeFileSync(out, svg, 'utf8');
    return { ok: true, out_path: normPath(out) };
  }
  setCoverFromPreview(fp, previewPath) {
    const src = this.resolvePreview(previewPath) || (() => { try { const a = path.resolve(String(previewPath || '')); if (fs.statSync(a).isFile() && IMAGE_EXTS.has(extOf(a))) return a; } catch { /* */ } return null; })();
    if (!src) return { error: 'Файл обложки не найден' };
    if (!this.resolveBookPath(fp)) return { error: 'Книга не найдена или доступ запрещён' };
    let data; try { data = fs.readFileSync(src); } catch { return { error: 'Не удалось прочитать обложку' }; }
    try { this.setCover(fp, data, extOf(src)); return { ok: true }; }
    catch (e) { return { error: e.message || String(e) }; }
  }

  /* ── Calibre-совместимые метаданные (sidecar) ── */
  metadataGetLegacy(fp) {
    const abs = this.resolveBookPath(fp);
    if (!abs) return { error: 'Книга не найдена или доступ запрещён' };
    const b = this.listBooks().find((x) => normKey(x.path) === normKey(abs)) || this.enrichBook({ name: path.basename(abs), path: normPath(abs) });
    const mp = this.metaPayload(abs);
    const ids = [];
    if (mp.isbn) ids.push('isbn:' + mp.isbn);
    if (mp.doc_id) ids.push('uuid:' + mp.doc_id);
    const metadata = {
      'Title': mp.title || '', 'Author(s)': mp.author || '', 'Tags': [...splitList(mp.genres), ...splitList(mp.keywords)].filter((v, i, a) => a.indexOf(v) === i).join(', '),
      'Publisher': mp.publisher || '', 'Series': mp.series ? (mp.series + (mp.seq_number ? ' #' + mp.seq_number : '')) : '',
      'Year': mp.pub_year || mp.year || '', 'Languages': mp.language || '', 'Comments': mp.annotation || '',
      'Rating': mp.rating || '', 'Identifiers': ids.join(', '), 'Format': String(mp.format || '').toUpperCase(),
    };
    return { ok: true, metadata, book: b };
  }
  metadataSetLegacy(fp, fields) {
    const abs = this.resolveBookPath(fp);
    if (!abs) return { error: 'Книга не найдена или доступ запрещён' };
    const src = fields && typeof fields === 'object' ? fields : {};
    const mapped = {};
    if ('Title' in src) mapped.title = src.Title;
    if ('Author(s)' in src) mapped.author = src['Author(s)'];
    if ('Authors' in src) mapped.author = src.Authors;
    if ('Tags' in src) mapped.genre = src.Tags;
    if ('Publisher' in src) mapped.publisher = src.Publisher;
    if ('Series' in src) {
      const sm = /^(.*?)\s*#\s*([\d.]+)\s*$/.exec(String(src.Series || ''));
      mapped.series = sm ? sm[1].trim() : src.Series;
      if (sm) mapped.series_index = sm[2];
    }
    if ('Year' in src) mapped.year = src.Year;
    if ('Languages' in src) mapped.language = src.Languages;
    if ('Comments' in src) mapped.description = src.Comments;
    if ('Rating' in src) mapped.rating = src.Rating;
    if ('Identifiers' in src) { const im = /(?:^|,\s*)isbn:([^,\s]+)/i.exec(String(src.Identifiers || '')); if (im) mapped.isbn = im[1]; }
    const saved = this.setMeta(abs, mapped);
    return { ok: true, meta: saved || {} };
  }
  async fetchMetadataOnline({ title = '', authors = '', isbn = '' } = {}) {
    const q = [];
    if (String(isbn || '').trim()) q.push('isbn:' + String(isbn).replace(/[^0-9Xx]/g, ''));
    if (String(title || '').trim()) q.push('intitle:' + String(title).trim());
    if (String(authors || '').trim()) q.push('inauthor:' + String(authors).trim().split(/\s*,\s*/)[0]);
    if (!q.length) return { error: 'Укажите название, автора или ISBN' };
    const j = await fetchJsonTimeout('https://www.googleapis.com/books/v1/volumes?q=' + encodeURIComponent(q.join('+')) + '&maxResults=1');
    const v = j && Array.isArray(j.items) && j.items[0] && j.items[0].volumeInfo;
    if (v) {
      const ids = Array.isArray(v.industryIdentifiers) ? v.industryIdentifiers.map((x) => `${String(x.type || '').toLowerCase()}:${x.identifier}`).join(', ') : '';
      const cover = v.imageLinks ? (v.imageLinks.thumbnail || v.imageLinks.smallThumbnail || '') : '';
      return {
        ok: true, cover_url: String(cover || '').replace(/^http:\/\//, 'https://').replace(/&zoom=\d+/, ''),
        metadata: {
          'Title': v.title || '', 'Author(s)': Array.isArray(v.authors) ? v.authors.join(', ') : '',
          'Publisher': v.publisher || '', 'Tags': Array.isArray(v.categories) ? v.categories.join(', ') : '',
          'Year': String(v.publishedDate || '').slice(0, 4), 'Comments': v.description || '',
          'Languages': v.language || '', 'Series': '', 'Identifiers': ids,
        },
      };
    }
    if (String(isbn || '').trim()) {
      const ol = await fetchJsonTimeout('https://openlibrary.org/isbn/' + encodeURIComponent(String(isbn).replace(/[^0-9Xx]/g, '')) + '.json');
      if (ol && (ol.title || ol.full_title)) {
        return {
          ok: true, cover_url: ol.covers && ol.covers[0] ? `https://covers.openlibrary.org/b/id/${ol.covers[0]}-L.jpg` : '',
          metadata: {
            'Title': ol.title || ol.full_title || '', 'Author(s)': '', 'Publisher': Array.isArray(ol.publishers) ? ol.publishers.join(', ') : '',
            'Tags': Array.isArray(ol.subjects) ? ol.subjects.slice(0, 8).join(', ') : '', 'Year': String(ol.publish_date || '').slice(-4),
            'Comments': typeof ol.description === 'string' ? ol.description : (ol.description && ol.description.value) || '',
            'Languages': Array.isArray(ol.languages) ? ol.languages.map((l) => l.key || '').join(', ').replace(/\/languages\//g, '') : '',
            'Series': '', 'Identifiers': 'isbn:' + String(isbn).replace(/[^0-9Xx]/g, ''),
          },
        };
      }
    }
    return { error: 'Книга не найдена в Google Books / OpenLibrary (проверьте подключение к интернету)' };
  }
  calibryStatus() {
    return { available: false, error: 'Calibre не подключён — используются встроенные конвертер, метаданные и обложки INFINITY-AGENT', formats: ['txt', 'html', 'fb2', 'epub', 'htmlz'] };
  }
}

async function fetchJsonTimeout(url, timeoutMs = 8000) {
  if (typeof fetch !== 'function') return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => { try { ctrl.abort(); } catch { /* */ } }, timeoutMs);
  try {
    const r = await fetch(url, { signal: ctrl.signal, headers: { 'Accept': 'application/json', 'User-Agent': 'INFINITY-AGENT/1.9' } });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
  finally { clearTimeout(timer); }
}
async function fetchImageUrl(url, timeoutMs = 10000) {
  if (typeof fetch !== 'function' || !url) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => { try { ctrl.abort(); } catch { /* */ } }, timeoutMs);
  try {
    const r = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'INFINITY-AGENT/1.9' } });
    if (!r.ok) return null;
    const ct = String(r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!/^image\//.test(ct)) return null;
    const data = Buffer.from(await r.arrayBuffer());
    if (!data.length || data.length > 12 * 1024 * 1024) return null;
    return { data, mime: ct };
  } catch { return null; }
  finally { clearTimeout(timer); }
}

module.exports = {
  BooksStore, BOOK_EXTS, AUDIO_EXTS, COMIC_EXTS, EDITABLE_FIELDS,
  bookKind, isAudio, isComic, isBookExt, parseFilename, parseBookFile, parseFb2Buffer, parseEpubBuffer, writeZip, sniffImageMime,
};
