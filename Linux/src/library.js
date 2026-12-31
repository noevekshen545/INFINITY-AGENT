'use strict';
/**
 * Библиотека — база знаний пользователя (книги, документы, офлайн-вики ZIM).
 * Zero-dependency извлечение текста: TXT/MD/HTML/XML/FB2/RTF/PDF/EPUB/DOCX/DOC/ODT/MOBI/AZW/ZIP/ZIM.
 * Включённые файлы индексируются TF-IDF (src/vector.js) и доступны агенту через library_search.
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { VectorStore } = require('./vector');
const { sliceSafe, sliceRangeSafe } = require('./textsafe');
const searchUtils = require('./search-utils');

const SUPPORTED_EXTS = ['txt', 'text', 'md', 'markdown', 'csv', 'tsv', 'json', 'log', 'ini', 'yml', 'yaml',
  'html', 'htm', 'xhtml', 'xml', 'fb2', 'rtf', 'pdf', 'epub', 'docx', 'doc', 'odt', 'mobi', 'azw', 'azw3', 'prc', 'pdb', 'zip', 'zim'];
const MAX_TEXT_CHARS = 4000000;
const MAX_CHUNKS_PER_FILE = 4000;

/* ---------- Кодировки ---------- */
const CP1251_HIGH = 'ЂЃ‚ѓ„…†‡€‰Љ‹ЊЌЋЏђ‘’“”•–—™љ›њќћџ \u00a0ЎўЃ¤Ґ¦§Ё©Є«¬\u00ad®Ї°±Ііґµ¶·ё№є»јЅѕї';
function cp1251Byte(b) {
  if (b < 0x80) return String.fromCharCode(b);
  if (b >= 0xc0) return String.fromCharCode(0x0410 + b - 0xc0);
  const c = CP1251_HIGH[b - 0x80];
  return c || ' ';
}
function decodeCp1251(buf) {
  let out = '';
  for (let i = 0; i < buf.length; i++) out += cp1251Byte(buf[i]);
  return out;
}
function decodeBuffer(buf) {
  if (!buf || !buf.length) return '';
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.slice(3).toString('utf8');
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.slice(2).toString('utf16le');
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const tmp = Buffer.from(buf.slice(2));
    if (tmp.length % 2) { const b2 = Buffer.alloc(tmp.length + 1); tmp.copy(b2); return b2.toString('utf16le'); }
    for (let i = 0; i + 1 < tmp.length; i += 2) { const t = tmp[i]; tmp[i] = tmp[i + 1]; tmp[i + 1] = t; }
    return tmp.toString('utf16le');
  }
  // UTF-16LE без BOM: много нулевых старших байтов
  const n = Math.min(buf.length, 4000);
  let zeroOdd = 0, zeroEven = 0;
  for (let i = 0; i < n; i++) if (buf[i] === 0) { if (i % 2) zeroOdd++; else zeroEven++; }
  if (zeroOdd > n * 0.15 && zeroOdd > zeroEven * 3) return buf.toString('utf16le');
  const s = buf.toString('utf8');
  let bad = 0;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 0xfffd) bad++;
  if (bad > Math.max(2, s.length * 0.005)) return decodeCp1251(buf);
  return s;
}

/* ---------- Очистка текста ---------- */
function normalizeText(t) {
  return String(t || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function decodeEntities(s) {
  return String(s)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch { return ''; } })
    .replace(/&#(\d+);/g, (m, d) => { try { return String.fromCodePoint(parseInt(d, 10)); } catch { return ''; } })
    .replace(/&amp;/gi, '&');
}

function htmlToText(html) {
  let s = String(html || '');
  s = s.replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<head[\s\S]*?<\/head>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|tr|section|article|blockquote|pre|table|ul|ol|title|header|footer)>/gi, '\n')
    .replace(/<(p|div|h[1-6]|li|tr|section|article|blockquote|pre|table|ul|ol|title|header|footer)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  return normalizeText(decodeEntities(s));
}

/* ---------- FB2 / XML ---------- */
function fb2ToText(xml) {
  let s = String(xml || '').replace(/<binary[\s\S]*?<\/binary>/gi, ' ');
  s = s.replace(/<title[\s\S]*?>([\s\S]*?)<\/title>/gi, (m, inner) => '\n\n' + inner + '\n\n');
  s = s.replace(/<(p|v|subtitle|text-author|td|th)(?:\s[^>]*)?>/gi, '\n')
    .replace(/<empty-line\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  return normalizeText(decodeEntities(s));
}

/* ---------- RTF ---------- */
function rtfToText(buf) {
  const s = buf.toString('latin1');
  const stack = [{ skip: false, uc: 1 }];
  let skipNext = 0;
  let out = '';
  const dests = new Set(['fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object', 'themedata',
    'colorschememapping', 'latentstyles', 'datastore', 'xmlnstbl', 'listtable', 'listoverridetable',
    'rsidtbl', 'generator', 'filetbl', 'revtbl', 'fldinst', 'header', 'footer', 'footnote']);
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    const st = stack[stack.length - 1];
    if (c === '{') { stack.push({ ...st }); continue; }
    if (c === '}') { if (stack.length > 1) stack.pop(); continue; }
    if (st.skip) continue;
    if (skipNext > 0) { skipNext--; continue; }
    if (c === '\\') {
      const n = s[i + 1];
      if (n === undefined) break;
      if (n === "'") {
        const hex = s.slice(i + 2, i + 4);
        if (/^[0-9a-f]{2}$/i.test(hex)) out += cp1251Byte(parseInt(hex, 16));
        i += 3;
        continue;
      }
      if (n === '*') { st.skip = true; i += 1; continue; }
      if (/[a-zA-Z]/.test(n)) {
        let j = i + 1;
        let word = '';
        while (j < s.length && /[a-zA-Z]/.test(s[j])) { word += s[j]; j++; }
        let numStr = '';
        while (j < s.length && /[-0-9]/.test(s[j])) { numStr += s[j]; j++; }
        if (s[j] === ' ') j++;
        i = j - 1;
        if (dests.has(word)) { st.skip = true; continue; }
        if (word === 'par' || word === 'line' || word === 'sect' || word === 'page') { out += '\n'; continue; }
        if (word === 'tab') { out += '\t'; continue; }
        if (word === 'uc') { st.uc = parseInt(numStr || '1', 10) || 1; continue; }
        if (word === 'u') {
          let code = parseInt(numStr || '0', 10);
          if (code < 0) code += 65536;
          out += String.fromCharCode(code);
          skipNext = st.uc;
          continue;
        }
        if (word === 'emdash') { out += '—'; continue; }
        if (word === 'endash') { out += '–'; continue; }
        if (word === 'bullet') { out += '•'; continue; }
        continue;
      }
      if (n === '\\' || n === '{' || n === '}') { out += n; i += 1; continue; }
      if (n === '~') { out += ' '; i += 1; continue; }
      if (n === '-' || n === '_') { i += 1; continue; }
      i += 1;
      continue;
    }
    if (c === '\r' || c === '\n') continue;
    const code = c.charCodeAt(0);
    out += code >= 128 ? cp1251Byte(code) : c;
  }
  return normalizeText(out);
}

/* ---------- ZIP (EPUB / DOCX / ODT / FB2.ZIP / ZIP) ---------- */
function readZip(buf) {
  const sig = 0x06054b50;
  let eocd = -1;
  const min = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === sig) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('ZIP: не найден центральный каталог');
  const total = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = [];
  for (let n = 0; n < total && p + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;
    if (!name || name.endsWith('/')) continue;
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) continue;
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const comp = buf.slice(dataStart, dataStart + compSize);
    let data = null;
    if (method === 0) data = comp;
    else if (method === 8) { try { data = zlib.inflateRawSync(comp); } catch { continue; } }
    else continue;
    entries.push({ name, data });
  }
  return entries;
}

function xmlDocxToText(xml) {
  let s = String(xml || '')
    .replace(/<w:tab\s*\/>/gi, '\t')
    .replace(/<\/w:p>/gi, '\n')
    .replace(/<\/w:tr>/gi, '\n')
    .replace(/<w:br\s*\/>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  return normalizeText(decodeEntities(s));
}
function xmlOdtToText(xml) {
  let s = String(xml || '')
    .replace(/<text:tab\s*\/>/gi, '\t')
    .replace(/<\/text:(p|h|list-item)>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  return normalizeText(decodeEntities(s));
}

function extractZipBook(entries, ext) {
  const xml = (name, test) => {
    const e = entries.find((x) => test(x.name.toLowerCase()));
    return e && e.data ? decodeBuffer(e.data) : null;
  };
  if (ext === 'epub') {
    let docs = entries.filter((e) => /\.(xhtml|html|htm)$/i.test(e.name) && !/META-INF/i.test(e.name));
    if (!docs.length) docs = entries.filter((e) => /\.(xhtml|html|htm|xml)$/i.test(e.name) && !/META-INF/i.test(e.name));
    docs.sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
    const parts = [];
    for (const d of docs) {
      if (/\.xml$/i.test(d.name) && !/\.xhtml$/i.test(d.name)) continue; // OPF/NCX — метаданные
      const t = htmlToText(decodeBuffer(d.data));
      if (t && t.length > 30) parts.push(t);
    }
    const text = normalizeText(parts.join('\n\n'));
    if (!text) throw new Error('EPUB: не найдено текстовых глав');
    return text;
  }
  if (ext === 'docx') {
    const doc = xml('', (n) => n === 'word/document.xml' || n.endsWith('/word/document.xml') || n.endsWith('word/document.xml'));
    if (!doc) throw new Error('DOCX: не найден word/document.xml');
    const text = xmlDocxToText(doc);
    if (!text) throw new Error('DOCX: документ не содержит текста');
    return text;
  }
  if (ext === 'odt') {
    const c = xml('', (n) => n.endsWith('content.xml'));
    if (!c) throw new Error('ODT: не найден content.xml');
    const text = xmlOdtToText(c);
    if (!text) throw new Error('ODT: документ не содержит текста');
    return text;
  }
  // .zip: собираем текстовые/книжные файлы внутри
  const parts = [];
  for (const e of entries) {
    const lower = e.name.toLowerCase();
    if (/\.(fb2)$/.test(lower)) { const t = fb2ToText(decodeBuffer(e.data)); if (t) parts.push(`[${e.name}]\n${t}`); }
    else if (/\.(txt|text|md|markdown)$/.test(lower)) { const t = normalizeText(decodeBuffer(e.data)); if (t) parts.push(`[${e.name}]\n${t}`); }
    else if (/\.(html|htm|xhtml)$/.test(lower)) { const t = htmlToText(decodeBuffer(e.data)); if (t) parts.push(`[${e.name}]\n${t}`); }
    else if (/\.rtf$/.test(lower)) { const t = rtfToText(e.data); if (t) parts.push(`[${e.name}]\n${t}`); }
    else if (/\.(xml)$/.test(lower)) { const t = htmlToText(decodeBuffer(e.data)); if (t) parts.push(t); }
  }
  const text = normalizeText(parts.join('\n\n'));
  if (!text) throw new Error('ZIP: внутри не найдено текстовых или книжных файлов (поддерживаются fb2, txt, html, rtf)');
  return text;
}

/* ---------- PDF (best-effort извлечение текстового слоя) ---------- */
function pdfDecodeLiteral(str) {
  const bytes = [];
  for (let i = 0; i < str.length; i++) {
    const c = str[i];
    if (c !== '\\') { bytes.push(c.charCodeAt(0) & 0xff); continue; }
    i++;
    const n = str[i];
    if (n === undefined) break;
    if (n === 'n') bytes.push(10);
    else if (n === 'r') bytes.push(13);
    else if (n === 't') bytes.push(9);
    else if (n === 'b') bytes.push(8);
    else if (n === 'f') bytes.push(12);
    else if (n === '(' || n === ')' || n === '\\') bytes.push(n.charCodeAt(0));
    else if (n === '\r') { if (str[i + 1] === '\n') i++; }
    else if (n === '\n') { /* line continuation */ }
    else if (/[0-7]/.test(n)) {
      let oct = n;
      while (oct.length < 3 && /[0-7]/.test(str[i + 1] || '')) { oct += str[++i]; }
      bytes.push(parseInt(oct, 8) & 0xff);
    } else bytes.push(n.charCodeAt(0) & 0xff);
  }
  return bytes;
}
function pdfHexBytes(hex) {
  let h = hex.replace(/[^0-9a-f]/gi, '');
  if (h.length % 2) h += '0';
  const out = [];
  for (let i = 0; i < h.length; i += 2) out.push(parseInt(h.slice(i, i + 2), 16));
  return out;
}
function hexToUnicode(hex) {
  let h = hex.replace(/[^0-9a-f]/gi, '');
  if (h.length % 4) h = h.padEnd(Math.ceil(h.length / 4) * 4, '0');
  let s = '';
  for (let i = 0; i < h.length; i += 4) s += String.fromCharCode(parseInt(h.slice(i, i + 4), 16));
  return s;
}
function parseToUnicode(txt, cmap) {
  const bfchar = /beginbfchar([\s\S]*?)endbfchar/g;
  let m;
  while ((m = bfchar.exec(txt))) {
    const re = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g;
    let p;
    while ((p = re.exec(m[1]))) cmap.set(p[1].toUpperCase(), hexToUnicode(p[2]));
  }
  const bfrange = /beginbfrange([\s\S]*?)endbfrange/g;
  while ((m = bfrange.exec(txt))) {
    const re = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(<[0-9a-fA-F]+>|\[[^\]]*\])/g;
    let p;
    while ((p = re.exec(m[1]))) {
      const sHex = p[1].toUpperCase();
      const eHex = p[2].toUpperCase();
      const start = parseInt(sHex, 16);
      const end = parseInt(eHex, 16);
      if (end < start || end - start > 65535) continue;
      if (p[3][0] === '[') {
        const arr = p[3].match(/<([0-9a-fA-F]+)>/g) || [];
        for (let k = 0; k <= end - start && k < arr.length; k++) {
          const code = (start + k).toString(16).toUpperCase().padStart(sHex.length, '0');
          cmap.set(code, hexToUnicode(arr[k].slice(1, -1)));
        }
      } else {
        const dstBase = hexToUnicode(p[3].slice(1, -1));
        const baseCode = dstBase.charCodeAt(dstBase.length - 1);
        for (let k = 0; k <= end - start; k++) {
          const code = (start + k).toString(16).toUpperCase().padStart(sHex.length, '0');
          const prefix = dstBase.slice(0, -1);
          cmap.set(code, prefix + String.fromCharCode(baseCode + k));
        }
      }
    }
  }
}
function decodePdfBytes(bytes, cmap, keyLen) {
  let out = '';
  if (keyLen === 4) {
    for (let i = 0; i < bytes.length; i += 2) {
      if (i + 1 >= bytes.length) { const b = bytes[i]; out += b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : cp1251Byte(b); break; }
      const hex = bytes[i].toString(16).padStart(2, '0') + bytes[i + 1].toString(16).padStart(2, '0');
      const mapped = cmap.get(hex.toUpperCase());
      if (mapped !== undefined) out += mapped;
      else if (bytes[i] >= 0x20 && bytes[i] < 0x7f && bytes[i + 1] >= 0x20 && bytes[i + 1] < 0x7f) out += String.fromCharCode(bytes[i], bytes[i + 1]);
    }
    return out;
  }
  for (const b of bytes) {
    const hex = b.toString(16).padStart(2, '0').toUpperCase();
    const mapped = cmap.get(hex);
    if (mapped !== undefined) out += mapped;
    else out += cp1251Byte(b);
  }
  return out;
}
function pdfContentText(txt, cmap, keyLen) {
  if (!/BT\s/.test(txt) && !/BT\r?\n/.test(txt)) return '';
  if (/beginbfchar|beginbfrange|begincmap/.test(txt)) return '';
  const tokRe = /\((?:\\[\s\S]|[^\\()])*\)|<[0-9A-Fa-f\s]+>|\[|\]|-?\d*\.?\d+|Tj|TJ|T\*|TD|Td|Tm|ET|BT|'|"/g;
  let out = '';
  let last = null;
  let arr = null;
  let inArr = false;
  let t;
  while ((t = tokRe.exec(txt))) {
    const tok = t[0];
    if (tok === '[') { inArr = true; arr = []; continue; }
    if (tok === ']') { inArr = false; continue; }
    if (tok[0] === '(') {
      const s = decodePdfBytes(pdfDecodeLiteral(tok.slice(1, -1)), cmap, keyLen);
      if (inArr) arr.push(s); else last = s;
      continue;
    }
    if (tok[0] === '<' && tok !== '<<' && tok[1] !== '<') {
      const s = decodePdfBytes(pdfHexBytes(tok.slice(1, -1)), cmap, keyLen);
      if (inArr) arr.push(s); else last = s;
      continue;
    }
    if (tok === 'Tj' || tok === "'" || tok === '"') {
      if (last !== null) { out += last; if (tok !== 'Tj') out += '\n'; last = null; }
      continue;
    }
    if (tok === 'TJ') {
      if (arr) { out += arr.join(''); arr = null; }
      continue;
    }
    if (tok === 'T*' || tok === 'TD' || tok === 'ET') { out += '\n'; continue; }
    if (tok === 'Td' || tok === 'Tm') { out += ' '; continue; }
    if (/^-?\d/.test(tok)) {
      if (inArr && arr && parseFloat(tok) < -150) arr.push(' ');
      continue;
    }
  }
  return out;
}
function extractPdf(buf) {
  const s = buf.toString('latin1');
  const streams = [];
  const re = /stream\r?\n/g;
  let m;
  while ((m = re.exec(s))) {
    const start = m.index + m[0].length;
    const end = s.indexOf('endstream', start);
    if (end < 0) { re.lastIndex = start; continue; }
    let dataEnd = end;
    if (s[dataEnd - 1] === '\n') dataEnd--;
    if (s[dataEnd - 1] === '\r') dataEnd--;
    const dictStart = s.lastIndexOf('<<', m.index);
    const dict = dictStart >= 0 ? s.slice(dictStart, m.index) : '';
    streams.push({ dict, raw: buf.subarray(start, dataEnd) });
    re.lastIndex = end + 9;
  }
  const decoded = [];
  for (const st of streams) {
    if (/\/Image|\/DCTDecode|\/JPXDecode|\/JBIG2Decode|\/CCITTFaxDecode/.test(st.dict)) continue;
    let data = st.raw;
    if (/\/FlateDecode/.test(st.dict)) {
      try { data = zlib.inflateSync(st.raw); }
      catch { try { data = zlib.inflateRawSync(st.raw); } catch { continue; } }
    } else if (!/\/Filter/.test(st.dict)) {
      // без фильтра: возможно content stream или CMap
    } else if (/ASCIIHexDecode/.test(st.dict)) {
      try { data = Buffer.from(st.raw.toString('latin1').replace(/>[\s\S]*$/, '').replace(/[^0-9a-f]/gi, ''), 'hex'); } catch { continue; }
    } else continue;
    decoded.push(data.toString('latin1'));
  }
  const cmap = new Map();
  for (const t of decoded) if (t.includes('beginbfchar') || t.includes('beginbfrange')) parseToUnicode(t, cmap);
  let keyLen = 2;
  if (cmap.size) {
    let c2 = 0, c4 = 0;
    for (const k of cmap.keys()) { if (k.length === 2) c2++; else if (k.length === 4) c4++; }
    keyLen = c4 > c2 ? 4 : 2;
  }
  const parts = [];
  for (const t of decoded) {
    if (!/Tj|TJ/.test(t)) continue;
    const txt = pdfContentText(t, cmap, keyLen);
    if (txt && txt.replace(/\s+/g, '').length > 2) parts.push(txt);
  }
  let text = normalizeText(parts.join('\n'));
  // если совсем пусто и есть cmap с 2-байтными кодами — пробуем как есть
  if (!text.replace(/\s+/g, '')) {
    throw new Error('PDF: не удалось извлечь текст (сканы без текстового слоя или нестандартная кодировка)');
  }
  return text;
}

/* ---------- MOBI / AZW / PDB (PalmDOC) ---------- */
function palmDocDecompress(data) {
  const out = [];
  let i = 0;
  while (i < data.length) {
    const c = data[i++];
    if (c === 0 || (c >= 9 && c <= 0x7f)) { out.push(c); continue; }
    if (c >= 1 && c <= 8) {
      for (let k = 0; k < c && i < data.length; k++) out.push(data[i++]);
      continue;
    }
    if (c >= 0x80) {
      if (i >= data.length) break;
      const pair = (c << 8) | data[i++];
      const dist = (pair >> 3) & 0x7ff;
      let len = (pair & 7) + 3;
      if (len === 10) { if (i >= data.length) break; len = data[i++] + 3; }
      if (dist === 0 || dist > out.length) break;
      for (let k = 0; k < len; k++) out.push(out[out.length - dist]);
    }
  }
  return Buffer.from(out);
}
function extractMobi(buf) {
  if (buf.length < 100) throw new Error('MOBI: файл слишком мал');
  const numRecords = buf.readUInt16BE(76);
  if (!numRecords || 78 + numRecords * 8 > buf.length) throw new Error('MOBI: некорректный PDB-заголовок');
  const offs = [];
  for (let i = 0; i < numRecords; i++) offs.push(buf.readUInt32BE(78 + i * 8));
  const rec = (i) => {
    const start = offs[i];
    const end = i + 1 < numRecords ? offs[i + 1] : buf.length;
    return buf.subarray(start, Math.min(end, buf.length));
  };
  const r0 = rec(0);
  if (r0.length < 16) throw new Error('MOBI: пустой заголовок');
  const compression = r0.readUInt16BE(0);
  const textLength = r0.readUInt32BE(4);
  const textRecords = r0.readUInt16BE(8);
  if (compression !== 1 && compression !== 2) {
    throw new Error('MOBI/AZW: сжатие этого файла не поддерживается (HUFF/CDIC) — попробуй EPUB или TXT');
  }
  const parts = [];
  for (let i = 1; i <= textRecords && i < numRecords; i++) {
    let d = rec(i);
    if (compression === 2) d = palmDocDecompress(d);
    parts.push(d);
  }
  let textBuf = Buffer.concat(parts);
  if (textLength > 0 && textLength < textBuf.length) textBuf = textBuf.subarray(0, textLength);
  const html = textBuf.toString('latin1');
  const stripped = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<\s*\/\s*(p|div|h[1-6]|li|tr|section)\s*>/gi, '\n')
    .replace(/<\s*br\s*\/?\s*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  const text = normalizeText(decodeEntities(decodeBuffer(Buffer.from(stripped, 'latin1'))));
  if (!text) throw new Error('MOBI/AZW: не удалось извлечь текст');
  return text;
}

/* ---------- Старый .doc (эвристика: читаемые фрагменты cp1251 / UTF-16LE) ---------- */
function extractLegacyDoc(buf) {
  // UTF-16LE прогоны
  const runs16 = [];
  let cur16 = '';
  for (let i = 0; i + 1 < buf.length; i += 2) {
    const code = buf[i] | (buf[i + 1] << 8);
    const ok = (code >= 0x20 && code < 0x7f) || code === 0x0d || code === 0x0a || code === 0x09 || (code >= 0x0410 && code <= 0x044f) || code === 0x0401 || code === 0x0451 || code === 0x2014 || code === 0x2013 || code === 0x00ab || code === 0x00bb || code === 0x2116;
    if (ok) cur16 += String.fromCharCode(code);
    else { if (cur16.length >= 20) runs16.push(cur16); cur16 = ''; }
  }
  if (cur16.length >= 20) runs16.push(cur16);
  // cp1251/ASCII прогоны
  const runs8 = [];
  let cur8 = '';
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    const ok = (b >= 0x20 && b < 0x7f) || b === 0x0d || b === 0x0a || b === 0x09 || b >= 0xc0 || (b >= 0xa8 && b <= 0xbf && b !== 0xb3 && b !== 0xaa);
    if (ok) cur8 += cp1251Byte(b);
    else { if (cur8.length >= 40 && /[а-яё]{4}/i.test(cur8) || cur8.length >= 60) runs8.push(cur8); cur8 = ''; }
  }
  if (cur8.length >= 40) runs8.push(cur8);
  const words = (t) => (t.match(/[а-яёa-z]{3,}/gi) || []).length;
  const score = (arr) => arr.reduce((a, s) => a + words(s), 0);
  const best = score(runs16) >= score(runs8) ? runs16 : runs8;
  const text = normalizeText(best.join('\n'));
  if (text.replace(/\s+/g, '').length < 20) {
    throw new Error('DOC: не удалось извлечь текст — сохрани документ как .docx или .txt');
  }
  return text;
}

/* ---------- ZIM (OpenZIM / Kiwix офлайн-архивы) ---------- */
// Поддержка ZIM v5/v6: читаем заголовок, MIME-лист, таблицу URL-указателей и кластеры.
// Кластеры: 1 = без сжатия, 2 = zlib, 3 = bzip2 (через Python), 4 = LZMA2/XZ (через Python), 5 = zstd (встроенный zlib Node).
function zimOpenSource(input) {
  if (Buffer.isBuffer(input)) {
    return {
      size: input.length,
      read(off, len) {
        if (off < 0 || off >= input.length || len <= 0) return Buffer.alloc(0);
        return input.subarray(off, Math.min(input.length, off + len));
      },
      close() {},
    };
  }
  const fd = fs.openSync(String(input), 'r');
  const size = fs.fstatSync(fd).size;
  return {
    size,
    read(off, len) {
      if (off < 0 || off >= size || len <= 0) return Buffer.alloc(0);
      const n = Math.min(len, size - off);
      const b = Buffer.alloc(n);
      const got = fs.readSync(fd, b, 0, n, off);
      return got === n ? b : b.subarray(0, got);
    },
    close() { try { fs.closeSync(fd); } catch { /* */ } },
  };
}

function zimCString(rd, pos) {
  for (const size of [512, 4096, 65536]) {
    const b = rd.read(pos, size);
    const zero = b.indexOf(0);
    if (zero >= 0) return { value: b.subarray(0, zero).toString('utf8'), next: pos + zero + 1 };
    if (b.length < size) break;
  }
  throw new Error('ZIM: повреждённая строка в заголовке');
}

function zimReadDirent(rd, offset, mimes) {
  const tryParse = (b) => {
    if (!b || b.length < 12) return undefined;
    const mimeIdx = b.readUInt16LE(0);
    const paramLen = b[2];
    const namespace = String.fromCharCode(b[3]);
    let pos = 8; // revision (uint32)
    let redirect = false, redirectIndex = 0, clusterNumber = 0, blobNumber = 0;
    if (mimeIdx === 0xffff) {
      if (b.length < pos + 4) return undefined;
      redirect = true;
      redirectIndex = b.readUInt32LE(pos);
      pos += 4;
    } else {
      if (b.length < pos + 8) return undefined;
      clusterNumber = b.readUInt32LE(pos);
      blobNumber = b.readUInt32LE(pos + 4);
      pos += 8;
    }
    const z1 = b.indexOf(0, pos);
    if (z1 < 0) return undefined;
    const url = b.subarray(pos, z1).toString('utf8');
    pos = z1 + 1;
    const z2 = b.indexOf(0, pos);
    if (z2 < 0) return undefined;
    const title = b.subarray(pos, z2).toString('utf8');
    pos = z2 + 1 + paramLen;
    if (pos > b.length) return undefined;
    return {
      mimeIdx, mime: String(mimes[mimeIdx] || '').toLowerCase(), namespace,
      redirect, redirectIndex, clusterNumber, blobNumber, url, title: title || url,
    };
  };
  let r = tryParse(rd.read(offset, 1024));
  if (r !== undefined) return r;
  for (const size of [4096, 16384, 65536]) {
    r = tryParse(rd.read(offset, size));
    if (r !== undefined) return r;
  }
  return null;
}

function zimDecompressWithPython(body, kind) {
  const code = kind === 'bz2'
    ? 'import sys,bz2; sys.stdout.buffer.write(bz2.decompress(sys.stdin.buffer.read()))'
    : 'import sys,lzma; sys.stdout.buffer.write(lzma.decompress(sys.stdin.buffer.read()))';
  let lastErr = '';
  for (const exe of require('./runtime-tools').pythonCommands()) {
    let r;
    try {
      r = spawnSync(exe, ['-c', code], { input: body, maxBuffer: 256 * 1024 * 1024 });
    } catch (e) {
      lastErr = e.message;
      continue;
    }
    if (r.error && r.error.code === 'ENOENT') { lastErr = 'не найден'; continue; }
    if (r.status === 0 && r.stdout && r.stdout.length) return Buffer.from(r.stdout);
    lastErr = r.stderr ? r.stderr.toString('utf8').trim().slice(0, 160) : ('код выхода ' + r.status);
    break;
  }
  throw new Error(`ZIM: не удалось распаковать кластер (${kind === 'bz2' ? 'BZIP2' : 'LZMA2'}; нужен Python 3 с модулем ${kind === 'bz2' ? 'bz2' : 'lzma'}: ${lastErr || 'недоступен'})`);
}

function zimReadCluster(rd, clusterPtrPos, clusterCount, clusterNumber, checksumPos, cache) {
  if (cache && cache.has(clusterNumber)) return cache.get(clusterNumber);
  if (clusterNumber < 0 || clusterNumber >= clusterCount) throw new Error('ZIM: неверный номер кластера');
  const ptrPos = clusterPtrPos + clusterNumber * 8;
  const pbuf = rd.read(ptrPos, 8);
  if (pbuf.length < 8) throw new Error('ZIM: повреждена таблица кластеров');
  const start = Number(pbuf.readBigUInt64LE(0));
  let end;
  if (clusterNumber + 1 < clusterCount) {
    const nbuf = rd.read(ptrPos + 8, 8);
    end = nbuf.length === 8 ? Number(nbuf.readBigUInt64LE(0)) : rd.size;
  } else {
    end = checksumPos > start && checksumPos <= rd.size ? checksumPos : rd.size;
  }
  if (!(end > start) || end > rd.size) end = rd.size;
  const raw = rd.read(start, end - start);
  if (raw.length < 2) throw new Error('ZIM: пустой кластер');
  const comp = raw[0];
  const body = raw.subarray(1);
  let data;
  if (comp === 5) data = zlib.zstdDecompressSync(body);
  else if (comp === 4) data = zimDecompressWithPython(body, 'lzma');
  else if (comp === 3) data = zimDecompressWithPython(body, 'bz2');
  else if (comp === 2) {
    try { data = zlib.inflateSync(body); } catch { data = zlib.inflateRawSync(body); }
  } else if (comp === 0) {
    if (body.length >= 6 && body[0] === 0xfd && body[1] === 0x37 && body[2] === 0x7a) data = zimDecompressWithPython(body, 'lzma');
    else if (body.length >= 4 && body.readUInt32LE(0) === 0xfd2fb528) data = zlib.zstdDecompressSync(body);
    else data = body;
  } else {
    data = body; // comp === 1 — без сжатия (встречается в ZIM)
  }
  if (cache) {
    if (cache.size >= 6) cache.delete(cache.keys().next().value);
    cache.set(clusterNumber, data);
  }
  return data;
}

function zimClusterBlob(clusterData, blobNumber) {
  if (!clusterData || clusterData.length < 8) throw new Error('ZIM: пустые данные кластера');
  const tableBytes = clusterData.readUInt32LE(0);
  if (!tableBytes || tableBytes % 4 !== 0 || tableBytes > clusterData.length) throw new Error('ZIM: повреждена таблица смещений кластера');
  const vals = tableBytes / 4;
  if (blobNumber < 0 || blobNumber + 1 >= vals) throw new Error('ZIM: неверный индекс блоба');
  const start = clusterData.readUInt32LE(blobNumber * 4);
  const end = clusterData.readUInt32LE((blobNumber + 1) * 4);
  if (start > end || end > clusterData.length) throw new Error('ZIM: повреждённое смещение блоба');
  return clusterData.subarray(start, end);
}

function extractZim(input) {
  const rd = zimOpenSource(input);
  try {
    if (rd.size < 80) throw new Error('ZIM: файл слишком мал');
    const hdr = rd.read(0, 80);
    if (hdr.length < 80 || hdr.readUInt32LE(0) !== 0x044d495a) throw new Error('ZIM: неверный магический заголовок (это не ZIM-файл)');
    const major = hdr.readUInt16LE(4);
    const minor = hdr.readUInt16LE(6);
    if (major < 5) throw new Error(`ZIM: версия ${major} не поддерживается (поддерживаются ZIM v5 и v6)`);
    const articleCount = hdr.readUInt32LE(24);
    const clusterCount = hdr.readUInt32LE(28);
    const urlPtrPos = Number(hdr.readBigUInt64LE(32));
    const clusterPtrPos = Number(hdr.readBigUInt64LE(48));
    const mimeListPos = Number(hdr.readBigUInt64LE(56));
    const checksumPos = Number(hdr.readBigUInt64LE(72));
    if (articleCount < 1 || clusterCount < 1) throw new Error('ZIM: архив пуст');
    if (urlPtrPos >= rd.size || clusterPtrPos >= rd.size || mimeListPos >= rd.size) throw new Error('ZIM: повреждён заголовок');

    // MIME-лист: набор null-terminated строк, заканчивается пустой строкой
    const mimes = [];
    let mp = mimeListPos;
    for (let i = 0; i < 1024 && mp < rd.size; i++) {
      const cs = zimCString(rd, mp);
      mp = cs.next;
      if (!cs.value) break;
      mimes.push(cs.value);
    }

    // Выборка статей из таблицы URL (для больших ZIM — равномерная выборка,
    // для LZMA2/BZIP2 — последовательно, чтобы переиспользовать распакованные кластеры)
    const MAX_SCAN = 12000;
    const indices = [];
    if (articleCount <= MAX_SCAN) {
      for (let i = 0; i < articleCount; i++) indices.push(i);
    } else {
      let comp0 = 0;
      try {
        const c0 = rd.read(clusterPtrPos, 8);
        if (c0.length === 8) { const off0 = Number(c0.readBigUInt64LE(0)); comp0 = rd.read(off0, 1)[0] || 0; }
      } catch { /* */ }
      if (comp0 === 3 || comp0 === 4) {
        for (let i = 0; i < MAX_SCAN && i < articleCount; i++) indices.push(i);
      } else {
        const step = articleCount / MAX_SCAN;
        for (let k = 0; k < MAX_SCAN; k++) indices.push(Math.min(articleCount - 1, Math.floor(k * step)));
      }
    }

    const parts = [];
    const clusterCache = new Map();
    let chars = 0, outCount = 0, truncated = false, failures = 0;
    for (const idx of indices) {
      if (chars >= MAX_TEXT_CHARS) { truncated = true; break; }
      let ent;
      try {
        const pb = rd.read(urlPtrPos + idx * 8, 8);
        if (pb.length < 8) continue;
        const off = Number(pb.readBigUInt64LE(0));
        ent = zimReadDirent(rd, off, mimes);
      } catch { continue; }
      if (!ent || ent.redirect) continue;
      if (ent.namespace !== 'A' && ent.namespace !== 'C') continue;
      const mime = ent.mime || '';
      const isHtml = mime === 'text/html' || mime === 'application/xhtml+xml';
      const isPlain = mime === 'text/plain' || mime === 'text/markdown' || mime === 'text/x-markdown';
      if (!isHtml && !isPlain) continue;
      try {
        const cluster = zimReadCluster(rd, clusterPtrPos, clusterCount, ent.clusterNumber, checksumPos, clusterCache);
        const blob = zimClusterBlob(cluster, ent.blobNumber);
        if (!blob.length) continue;
        const raw = decodeBuffer(blob);
        const text = isHtml ? htmlToText(raw) : normalizeText(raw);
        if (!text || text.length < 2) continue;
        const title = String(ent.title || ent.url || '').replace(/\s+/g, ' ').trim().slice(0, 240) || '(без названия)';
        const block = `\n\n## ${title}\n${text}`;
        if (chars + block.length > MAX_TEXT_CHARS + 500) {
          const room = Math.max(0, MAX_TEXT_CHARS - chars);
          if (room > 200) parts.push(block.slice(0, room));
          truncated = true;
          break;
        }
        parts.push(block);
        chars += block.length;
        outCount++;
        if (outCount >= 2500) { truncated = true; break; }
      } catch (e) {
        failures++;
        // Если ни одной статьи не извлекли, а ошибка явно про сжатие/формат — сообщаем сразу
        if (outCount === 0 && failures >= 1 && /ZIM:/.test(String(e && e.message))) throw e;
      }
    }
    const text = normalizeText(parts.join('\n'));
    if (!text) throw new Error('ZIM: не найдено текстовых статей (возможно, архив содержит только изображения/данные или использует неподдерживаемое сжатие)');
    const note = `ZIM v${major}.${minor} · статей в архиве: ${articleCount} · проиндексировано: ${outCount}${truncated ? ' (лимит библиотеки)' : ''}`;
    return { text, note };
  } finally {
    try { rd.close(); } catch { /* */ }
  }
}

/* ---------- Главный экстрактор ---------- */
function extractText(buf, ext, opts = {}) {
  const e = String(ext || '').toLowerCase();
  if (['txt', 'text', 'md', 'markdown', 'csv', 'tsv', 'json', 'log', 'ini', 'yml', 'yaml'].includes(e)) {
    return { text: normalizeText(decodeBuffer(buf)) };
  }
  if (['html', 'htm', 'xhtml', 'xml'].includes(e)) {
    return { text: htmlToText(decodeBuffer(buf)) };
  }
  if (e === 'fb2') return { text: fb2ToText(decodeBuffer(buf)) };
  if (e === 'rtf') return { text: rtfToText(buf) };
  if (e === 'pdf') return { text: extractPdf(buf), note: 'PDF: извлечён текстовый слой' };
  if (['epub', 'docx', 'odt', 'zip'].includes(e)) {
    if (e === 'zip' && buf.slice(0, 2).toString('latin1') !== 'PK') throw new Error('ZIP: повреждённый файл');
    const entries = readZip(buf);
    return { text: extractZipBook(entries, e) };
  }
  if (['mobi', 'azw', 'azw3', 'prc', 'pdb'].includes(e)) {
    return { text: extractMobi(buf), note: 'MOBI/AZW: извлечён текст' };
  }
  if (e === 'doc') return { text: extractLegacyDoc(buf), note: 'DOC (старый формат): извлечён эвристически — для лучшего качества сохрани как .docx' };
  if (e === 'zim') return extractZim(opts && opts.path ? opts.path : buf);
  if (e === 'djvu' || e === 'djv') throw new Error('DJVU — это сканированные изображения, текстовый слой обычно отсутствует (нужен OCR)');
  throw new Error(`Формат .${e} не поддерживается. Поддерживаются: ${SUPPORTED_EXTS.join(', ')}`);
}

/* ---------- Нарезка на чанки и сниппеты ---------- */
function chunkText(text, size = 1400, overlap = 200) {
  const clean = String(text || '').replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').replace(/[ \t]{2,}/g, ' ').trim();
  if (!clean) return [];
  const chunks = [];
  let start = 0;
  while (start < clean.length && chunks.length < MAX_CHUNKS_PER_FILE) {
    let end = Math.min(clean.length, start + size);
    if (end < clean.length) {
      const cut = clean.lastIndexOf('\n', end);
      if (cut > start + size * 0.45) end = cut;
      else {
        const sp = clean.lastIndexOf(' ', end);
        if (sp > start + size * 0.45) end = sp;
      }
    }
    const part = clean.slice(start, end).trim();
    if (part) chunks.push(part);
    if (end >= clean.length) break;
    start = Math.max(end - overlap, start + 1);
  }
  return chunks;
}

/** Совместимая обёртка: несколько сниппетов вокруг лучших совпадений (см. search-utils). */
function makeSnippet(text, query, opts = {}) {
  const sn = searchUtils.bestSnippets(text, query, opts);
  return searchUtils.snippetText(sn) || sliceSafe(String(text || ''), 420);
}

function isZimEntry(e) { return !!e && String(e.ext || '').toLowerCase() === 'zim'; }

class Library {
  constructor(root) {
    this.root = root;
    this.dir = path.join(root, 'data', 'library');
    this.filesDir = path.join(this.dir, 'files');
    this.textDir = path.join(this.dir, 'text');
    this.titlesDir = path.join(this.dir, 'titles');
    this.metaFile = path.join(this.dir, 'meta.json');
    this.entries = [];
    this.enabled = true; // ОБЩИЙ выключатель библиотеки (true = включена; false = агент не видит ни один файл)
    this.chunkTexts = new Map();
    this.chunkMeta = new Map();
    this.chunksByEntry = new Map();
    this.zimIndexes = new Map(); // entry.id -> { archivePath, articles, meta, version, articleCount, htmlCount, coverage, error }
    this.index = new VectorStore();
    this.ready = false;
    this._metaDirty = false;
  }

  async init() {
    await fsp.mkdir(this.filesDir, { recursive: true });
    await fsp.mkdir(this.textDir, { recursive: true });
    await fsp.mkdir(this.titlesDir, { recursive: true });
    try {
      const data = JSON.parse(await fsp.readFile(this.metaFile, 'utf8'));
      this.entries = Array.isArray(data.entries) ? data.entries : [];
      this.enabled = data.enabled !== false; // старые meta без поля — библиотека включена
    } catch { this.entries = []; this.enabled = true; }
    await this.rebuildIndex();
    this.ready = true;
  }

  async saveMeta() {
    await fsp.mkdir(this.dir, { recursive: true });
    await fsp.writeFile(this.metaFile, JSON.stringify({ enabled: this.enabled, entries: this.entries }, null, 2), 'utf8');
  }

  /** Общий выключатель: включить/выключить библиотеку целиком. */
  async setEnabled(on) {
    this.enabled = !!on;
    await this.saveMeta();
    return { active: this.enabled, ...this.stats() };
  }

  /* ───────────── ZIM: индекс заголовков и кэш ───────────── */

  zimArchivePath(entry) {
    if (!entry) return '';
    const stored = path.join(this.filesDir, `${entry.id}.zim`);
    try { if (fs.statSync(stored).isFile()) return stored; } catch { /* */ }
    if (entry.sourcePath) {
      try { if (fs.statSync(entry.sourcePath).isFile()) return entry.sourcePath; } catch { /* */ }
    }
    return '';
  }

  _markZimError(entry, err) {
    const total = Number(entry.totalEntries) || 0;
    const msg = err && err.message ? err.message : String(err);
    const note = `ZIM: не удалось построить индекс заголовков (${msg})${total ? ` · статей в архиве: ${total}` : ''}`;
    if (entry.indexMode !== 'zim-error' || entry.note !== note) this._metaDirty = true;
    entry.indexMode = 'zim-error';
    entry.note = note;
    entry.articles = 0;
    entry.chunks = 0;
    this.zimIndexes.set(entry.id, {
      entryId: entry.id, archivePath: this.zimArchivePath(entry), articles: [], meta: {},
      version: '', articleCount: total, htmlCount: 0, coverage: note, error: msg,
    });
  }

  /**
   * Загрузить/построить лёгкий индекс заголовков ZIM (без распаковки статей).
   * Кэш в data/library/titles/<id>.titles.json.gz переиспользуется, пока файл не изменился.
   */
  ensureZimIndex(entry) {
    const archivePath = this.zimArchivePath(entry);
    if (!archivePath) throw new Error('ZIM-файл не найден: ' + (entry.sourcePath || entry.name));
    let st;
    try { st = fs.statSync(archivePath); } catch { throw new Error('ZIM-файл недоступен: ' + archivePath); }
    if (!st.isFile()) throw new Error('Это не файл: ' + archivePath);
    const cacheFile = path.join(this.titlesDir, entry.id + '.titles.json.gz');
    let data = null;
    if (fs.existsSync(cacheFile)) {
      try {
        const cached = JSON.parse(zlib.gunzipSync(fs.readFileSync(cacheFile)).toString('utf8'));
        if (cached && Array.isArray(cached.articles) && cached.size === st.size && cached.mtimeMs === st.mtimeMs) data = cached;
      } catch { data = null; }
    }
    if (!data) {
      // Ленивая загрузка модуля ZIM-читателя: нужен только при работе с ZIM.
      const { getZimArchive } = require('./zim-reader');
      const archive = getZimArchive(archivePath);
      archive.loadIndex();
      const info = archive.getInfo();
      const articles = (archive.articles || []).map((a) => ({
        index: a.index, ns: a.ns, url: a.url, title: a.title, path: a.path, mime: a.mime || '', ordinal: a.ordinal,
      }));
      data = {
        version: info.version || '', path: archivePath, size: st.size, mtimeMs: st.mtimeMs,
        articleCount: Number(info.articleCount) || articles.length,
        htmlCount: articles.length,
        meta: { title: info.title || '', description: info.description || '', language: info.language || '' },
        articles,
      };
      try {
        fs.mkdirSync(this.titlesDir, { recursive: true });
        fs.writeFileSync(cacheFile, zlib.gzipSync(Buffer.from(JSON.stringify(data), 'utf8')));
      } catch { /* кэш не критичен */ }
    }
    const n = data.articles.length;
    const total = Number(data.articleCount) || n;
    const ver = data.version || '?';
    const note = `ZIM v${ver} · статей в архиве: ${total} · HTML-статей: ${n} · в индексе заголовков: ${n}/${n} · тексты статей загружаются по запросу (полнотекстовый поиск ограничен временем)`;
    const changed = entry.indexMode !== 'zim-titles' || entry.articles !== n || entry.totalEntries !== total
      || entry.note !== note || entry.zimSize !== st.size || entry.zimMtimeMs !== st.mtimeMs
      || entry.chars !== 0 || entry.chunks !== 0 || entry.truncated;
    entry.indexMode = 'zim-titles';
    entry.articles = n;
    entry.totalEntries = total;
    entry.zimVersion = ver;
    entry.zimSize = st.size;
    entry.zimMtimeMs = st.mtimeMs;
    entry.chars = 0;
    entry.chunks = 0;
    entry.note = note;
    delete entry.truncated;
    if (changed) this._metaDirty = true;
    const rec = {
      entryId: entry.id, archivePath, articles: data.articles, meta: data.meta || {},
      version: ver, articleCount: total, htmlCount: n, coverage: note, error: '',
    };
    this.zimIndexes.set(entry.id, rec);
    // Старый текстовый дамп ZIM (ограниченный 4 млн символов) больше не нужен.
    try {
      const oldTxt = path.join(this.textDir, entry.id + '.txt');
      if (fs.existsSync(oldTxt)) fs.unlinkSync(oldTxt);
    } catch { /* */ }
    return rec;
  }

  async rebuildIndex() {
    this.chunkTexts.clear();
    this.chunkMeta.clear();
    this.chunksByEntry.clear();
    this.zimIndexes.clear();
    const chunks = [];
    for (const e of this.entries) {
      if (!e.enabled) continue;
      if (isZimEntry(e)) {
        try { this.ensureZimIndex(e); }
        catch (err) { this._markZimError(e, err); }
        continue;
      }
      let text = '';
      try { text = await fsp.readFile(path.join(this.textDir, e.id + '.txt'), 'utf8'); } catch { /* файла нет */ }
      const parts = chunkText(text);
      e.chunks = parts.length;
      if (e.chars !== text.length) { e.chars = text.length; this._metaDirty = true; }
      const truncated = !!e.truncated || text.length >= MAX_TEXT_CHARS - 20 || /\[текст обрезан\]\s*$/.test(text);
      if (truncated && !e.truncated) { e.truncated = true; this._metaDirty = true; }
      this.chunksByEntry.set(e.id, parts);
      parts.forEach((p, i) => {
        const cid = `${e.id}:${i}`;
        const meta = { file: e.name, id: e.id, part: i + 1, total: parts.length };
        chunks.push({ id: cid, text: p, meta });
        this.chunkTexts.set(cid, p);
        this.chunkMeta.set(cid, meta);
      });
    }
    this.index.build(chunks);
    if (this._metaDirty) {
      this._metaDirty = false;
      try { await this.saveMeta(); } catch { /* */ }
    }
  }

  publicEntry(e) {
    const out = {
      id: e.id, name: e.name, ext: e.ext, size: e.size, chars: e.chars, chunks: e.chunks || 0,
      enabled: !!e.enabled, addedAt: e.addedAt, note: e.note || '',
      path: e.sourcePath || '',
    };
    if (isZimEntry(e)) {
      out.indexMode = e.indexMode || 'zim-titles';
      out.articles = Number(e.articles) || 0;
      out.totalArticles = Number(e.totalEntries) || 0;
      out.titles = Number(e.articles) || 0;
    }
    if (e.truncated) out.truncated = true;
    return out;
  }

  list() {
    return [...this.entries].sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0)).map((e) => this.publicEntry(e));
  }

  stats() {
    const enabled = this.entries.filter((e) => e.enabled);
    return {
      active: this.enabled, // общий выключатель
      files: this.entries.length,
      enabled: enabled.length,
      chunks: enabled.reduce((a, e) => a + (e.chunks || 0), 0),
      chars: enabled.reduce((a, e) => a + (e.chars || 0), 0),
      zimTitles: enabled.reduce((a, e) => a + (isZimEntry(e) ? (Number(e.articles) || 0) : 0), 0),
    };
  }

  async add(name, buf) {
    if (!buf || !buf.length) throw new Error('Пустой файл');
    const cleanName = path.basename(String(name || 'file')).slice(0, 160).replace(/[\\/:*?"<>|]+/g, '_').trim() || 'file';
    const ext = (path.extname(cleanName).slice(1) || '').toLowerCase();
    if (!SUPPORTED_EXTS.includes(ext)) {
      throw new Error(`Формат .${ext || '?'} не поддерживается. Поддерживаются: ${SUPPORTED_EXTS.join(', ')}`);
    }
    const id = Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
    if (ext === 'zim') {
      const fileName = cleanName.toLowerCase().endsWith('.zim') ? cleanName : cleanName + '.zim';
      await fsp.mkdir(this.filesDir, { recursive: true });
      await fsp.mkdir(this.titlesDir, { recursive: true });
      const dest = path.join(this.filesDir, `${id}.zim`);
      await fsp.writeFile(dest, buf);
      const entry = {
        id, name: fileName, ext: 'zim', size: buf.length, chars: 0, chunks: 0,
        enabled: true, addedAt: Date.now(), note: '',
      };
      try { this.ensureZimIndex(entry); }
      catch (err) {
        try { await fsp.unlink(dest); } catch { /* */ }
        try { await fsp.unlink(path.join(this.titlesDir, id + '.titles.json.gz')); } catch { /* */ }
        throw err;
      }
      this.entries.push(entry);
      await this.saveMeta();
      await this.rebuildIndex();
      return this.publicEntry(entry);
    }
    const { text: rawText, note } = extractText(buf, ext);
    const text = normalizeText(rawText);
    if (!text || text.length < 20) throw new Error(`Не удалось извлечь текст из ${cleanName} (файл пуст или текстовый слой отсутствует)`);
    const truncated = text.length > MAX_TEXT_CHARS;
    const storedText = truncated ? text.slice(0, MAX_TEXT_CHARS) + '\n… [текст обрезан]' : text;
    await fsp.mkdir(this.filesDir, { recursive: true });
    await fsp.mkdir(this.textDir, { recursive: true });
    await fsp.writeFile(path.join(this.filesDir, `${id}.${ext}`), buf);
    await fsp.writeFile(path.join(this.textDir, `${id}.txt`), storedText, 'utf8');
    const entry = {
      id, name: cleanName, ext, size: buf.length, chars: storedText.length,
      enabled: true, addedAt: Date.now(), note: note || '',
    };
    if (truncated) entry.truncated = true;
    this.entries.push(entry);
    await this.saveMeta();
    await this.rebuildIndex();
    return this.publicEntry(entry);
  }

  /**
   * Подключить ZIM-файл по локальному пути без копирования в data/library/files.
   * Индексируются только заголовки статей (лёгкий кэш), тексты читаются по запросу из архива.
   */
  async addZimPath(sourcePath, displayName = '') {
    const abs = path.resolve(String(sourcePath || '').trim());
    if (!abs) throw new Error('Не указан путь к ZIM-файлу');
    let st;
    try { st = await fsp.stat(abs); } catch { throw new Error(`ZIM-файл не найден: ${abs}`); }
    if (!st.isFile()) throw new Error(`Это не файл: ${abs}`);
    const baseName = path.basename(abs);
    if (path.extname(baseName).toLowerCase() !== '.zim') throw new Error('Подключить по пути можно только файл .zim');
    const cleanName = path.basename(String(displayName || baseName)).slice(0, 160).replace(/[\\/:*?"<>|]+/g, '_').trim() || baseName;
    const id = Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
    await fsp.mkdir(this.titlesDir, { recursive: true });
    const entry = {
      id, name: cleanName.toLowerCase().endsWith('.zim') ? cleanName : cleanName + '.zim',
      ext: 'zim', size: st.size, chars: 0, chunks: 0, enabled: true, addedAt: Date.now(), note: '', sourcePath: abs,
    };
    try { this.ensureZimIndex(entry); }
    catch (err) {
      try { await fsp.unlink(path.join(this.titlesDir, id + '.titles.json.gz')); } catch { /* */ }
      throw err;
    }
    this.entries.push(entry);
    await this.saveMeta();
    await this.rebuildIndex();
    return this.publicEntry(entry);
  }

  async toggle(id, enabled) {
    const e = this.entries.find((x) => x.id === id);
    if (!e) throw new Error('Файл библиотеки не найден');
    e.enabled = !!enabled;
    await this.saveMeta();
    await this.rebuildIndex();
    return this.publicEntry(e);
  }

  async remove(id) {
    const i = this.entries.findIndex((x) => x.id === id);
    if (i < 0) throw new Error('Файл библиотеки не найден');
    const [e] = this.entries.splice(i, 1);
    try { await fsp.unlink(path.join(this.filesDir, `${e.id}.${e.ext}`)); } catch { /* */ }
    try { await fsp.unlink(path.join(this.textDir, `${e.id}.txt`)); } catch { /* */ }
    try { await fsp.unlink(path.join(this.titlesDir, `${e.id}.titles.json.gz`)); } catch { /* */ }
    await this.saveMeta();
    await this.rebuildIndex();
    return true;
  }

  /* ───────────── покрытие индекса и диагностика ───────────── */

  entryCoverage(e) {
    if (!e) return null;
    if (isZimEntry(e)) {
      const info = this.zimIndexes.get(e.id);
      const indexed = info ? info.htmlCount : (Number(e.articles) || 0);
      const total = info ? info.htmlCount : (Number(e.articles) || Number(e.totalEntries) || 0);
      const archiveArticles = info ? info.articleCount : (Number(e.totalEntries) || 0);
      const note = (info && info.coverage) || e.note || 'ZIM: индекс заголовков ещё не построен';
      const partial = !!(info && info.error) || (!info && e.enabled);
      return {
        file: e.name, id: e.id, ext: 'zim', indexed, total, archiveArticles, unit: 'заголовков',
        partial, note, error: info && info.error ? info.error : '',
      };
    }
    const partial = !!e.truncated || Number(e.chars) >= MAX_TEXT_CHARS - 20;
    const note = e.note || (partial ? `текст обрезан лимитом ${MAX_TEXT_CHARS.toLocaleString('ru-RU')} символов — поиск по файлу неполный` : '');
    return {
      file: e.name, id: e.id, ext: e.ext || '', indexed: Number(e.chunks) || 0, total: Number(e.chunks) || 0,
      unit: 'фрагментов', partial, note, error: '',
    };
  }

  coverageSummary(entries = null) {
    const list = Array.isArray(entries) ? entries : this.entries.filter((e) => e.enabled);
    const items = list.map((e) => this.entryCoverage(e)).filter(Boolean);
    const lines = items.map((it) => {
      if (it.ext === 'zim') {
        return `«${it.file}»: ${it.note || 'ZIM'}${it.partial ? ' — индекс неполный/недоступен' : ''}`;
      }
      if (it.partial) return `«${it.file}»: ${it.note || 'индекс неполный'} (${it.indexed} фрагм.)`;
      return `«${it.file}»: проиндексировано фрагментов: ${it.indexed}`;
    });
    return { items, lines, partial: items.some((x) => x.partial) };
  }

  coverageLines(entries = null) {
    return this.coverageSummary(entries).lines;
  }

  /* ───────────── поиск ───────────── */

  _targetEntries(opts = {}) {
    let list = this.entries.filter((e) => e.enabled);
    const src = String(opts.source || '').trim().toLowerCase();
    if (src === 'zim') list = list.filter(isZimEntry);
    else if (src === 'text' || src === 'book' || src === 'books' || src === 'document' || src === 'documents') list = list.filter((e) => !isZimEntry(e));
    const file = String(opts.file || '').trim();
    if (file) {
      const one = this.findEntry(file);
      if (one) list = list.filter((e) => e.id === one.id);
      else {
        const low = file.toLowerCase();
        list = list.filter((e) => e.name.toLowerCase().includes(low) || e.id === file);
      }
    }
    return list;
  }

  _headingOf(text, fallback) {
    const lines = String(text || '').split('\n').map((s) => s.trim()).filter(Boolean);
    const h = lines.find((l) => l.length >= 2 && l.length <= 120);
    return h || fallback || '';
  }

  _zimArticleAnalysis(a) {
    if (!a._an) a._an = searchUtils.analyze(`${a.title || ''} ${String(a.url || '').replace(/_/g, ' ')}`);
    return a._an;
  }

  _searchZimTitles(entry, query, opts = {}) {
    const info = this.zimIndexes.get(entry.id);
    if (!info || !info.articles || !info.articles.length) return [];
    const rawQuery = String(query || '').trim();
    if (!rawQuery) return [];
    const parsed = searchUtils.parseQuery(rawQuery);
    const exact = !!opts.exact;
    const isRegex = !!opts.regex;
    const needle = searchUtils.normText(rawQuery);
    let re = null;
    if (isRegex) {
      try { re = new RegExp(rawQuery, opts.caseSensitive ? '' : 'i'); }
      catch (e) { throw new Error('Некорректное регулярное выражение: ' + (e.message || e)); }
    }
    const all = [];
    const partial = [];
    for (const a of info.articles) {
      const hay = `${a.title || ''} ${String(a.url || '').replace(/_/g, ' ')}`;
      if (exact) {
        const normHay = opts.caseSensitive ? hay : searchUtils.normText(hay);
        const nd = opts.caseSensitive ? rawQuery : needle;
        if (!nd || !normHay.includes(nd)) continue;
        all.push({ a, score: 1250 + (searchUtils.normText(a.title).startsWith(needle) ? 40 : 0), matched: [rawQuery], coverage: 1, kind: 'title' });
        continue;
      }
      if (re) {
        re.lastIndex = 0;
        if (!re.test(hay)) continue;
        all.push({ a, score: 1200, matched: [rawQuery], coverage: 1, kind: 'title' });
        continue;
      }
      const mq = searchUtils.matchQuery(this._zimArticleAnalysis(a), parsed);
      if (!mq.matchedCount) continue;
      const base = mq.all ? 1000 + 70 * mq.total : 350 + 180 * mq.coverage + 50 * mq.matchedCount;
      const score = base + (mq.phrase ? 160 : 0) + (searchUtils.normText(a.title).startsWith(parsed.raw) ? 30 : 0);
      const item = { a, score, matched: mq.matched, coverage: mq.coverage, kind: 'title' };
      if (mq.all) all.push(item); else partial.push(item);
    }
    let chosen;
    if (exact || isRegex) chosen = all;
    else if (all.length) chosen = all;
    else {
      let bestCov = 0;
      for (const it of partial) if (it.coverage > bestCov) bestCov = it.coverage;
      const minCov = parsed.terms.length > 1 ? Math.max(0.34, bestCov * 0.6) : 0;
      chosen = partial.filter((it) => it.coverage >= minCov);
      if (!chosen.length) chosen = partial;
    }
    chosen.sort((x, y) => y.score - x.score || x.a.title.localeCompare(y.a.title, 'ru', { numeric: true, sensitivity: 'base' }));
    return chosen;
  }

  _zimResult(entry, art, item, info) {
    const rawScore = Number(item.score) || 0;
    const score = Number(Math.min(0.99, 0.25 + rawScore / 2000).toFixed(3));
    const snippets = Array.isArray(item.snippets) && item.snippets.length ? item.snippets : [item.snippet || art.title || ''];
    const ordinal = art.ordinal || item.ordinal || 1;
    return {
      file: entry.name, id: entry.id, part: ordinal, total: (info && info.htmlCount) || 1,
      score, snippet: searchUtils.snippetText(snippets) || art.title || '', snippets,
      title: art.title || item.title || '', path: art.path || item.path || '', url: art.url || '',
      source: 'zim', matched: item.matched || [], titleMatch: !!item.titleMatch,
      coverage: (info && info.coverage) || entry.note || '',
    };
  }

  _searchZimEntry(entry, query, opts = {}) {
    const lim = Math.max(1, Math.min(50, Number(opts.limit) || 5));
    const info = this.zimIndexes.get(entry.id);
    if (!info) throw new Error(entry.note || 'Индекс заголовков ZIM не построен');
    if (info.error) throw new Error(info.error);
    const warnings = [];
    const mapped = [];
    const seen = new Set();
    const titleFilter = String(opts.title || '').trim();
    const tfParsed = titleFilter ? searchUtils.parseQuery(titleFilter) : null;
    const titleOk = (title) => !tfParsed || searchUtils.matchQuery(searchUtils.analyze(`${title || ''} ${entry.name || ''}`), tfParsed).matchedCount > 0;
    const titleItems = this._searchZimTitles(entry, query, opts);
    for (const it of titleItems) {
      if (mapped.length >= lim) break;
      if (seen.has(it.a.path)) continue;
      if (!titleOk(it.a.title)) continue;
      seen.add(it.a.path);
      mapped.push(this._zimResult(entry, it.a, {
        score: it.score, matched: it.matched, snippet: it.a.title, snippets: [it.a.title], titleMatch: true,
      }, info));
    }
    // Полнотекстовый проход нужен, когда по заголовкам ничего не нашлось (или для точного/регулярного
    // запроса): так поиск по огромному ZIM не тратит время на статьи, если заголовок уже совпал.
    const needText = opts.includeText !== false && (titleItems.length === 0 || opts.exact || opts.regex);
    if (mapped.length < lim && needText) {
      try {
        const { getZimArchive } = require('./zim-reader');
        const archive = getZimArchive(info.archivePath);
        const budget = Math.max(0, Math.min(15000, Number(opts.timeBudgetMs) || 2200));
        const meta = archive.searchArticlesDetailed(query, {
          limit: Math.max(lim, 10), timeBudgetMs: budget, skipTitles: true,
          exact: !!opts.exact, regex: !!opts.regex, caseSensitive: !!opts.caseSensitive,
          titleHitBudgetMs: opts.exact || opts.regex ? 400 : 350,
        });
        for (const item of meta.items) {
          if (mapped.length >= lim) break;
          const key = item.path || item.title;
          if (!key || seen.has(key)) continue;
          if (!titleOk(item.title)) continue;
          seen.add(key);
          const art = { path: item.path, title: item.title, url: item.url, ns: item.ns, ordinal: item.ordinal };
          mapped.push(this._zimResult(entry, art, item, info));
        }
        if (meta.truncatedByBudget) {
          warnings.push(`«${entry.name}»: полнотекстовый проход остановлен по бюджету ${meta.timeBudgetMs} мс после ${meta.scanned} статей — совпадения в непросмотренных текстах могли не попасть в выдачу (заголовки проверены все: ${info.htmlCount}).`);
        }
      } catch (e) {
        warnings.push(`«${entry.name}»: полнотекстовый поиск недоступен (${e.message || e}); поиск выполнен только по заголовкам.`);
      }
    }
    return { results: mapped, warnings, titleHits: titleItems.length };
  }

  _searchTextEntries(entries, query, k, minScore, opts = {}) {
    const results = [];
    const exact = !!opts.exact;
    const isRegex = !!opts.regex;
    const rawQuery = String(query || '').trim();
    const tfStr = String(opts.title || '').trim();
    const tfParsed = tfStr ? searchUtils.parseQuery(tfStr) : null;
    const titleOk = (title, file) => !tfParsed || searchUtils.matchQuery(searchUtils.analyze(`${title || ''} ${file || ''}`), tfParsed).matchedCount > 0;
    if (exact || isRegex) {
      let re = null;
      let needle = '';
      if (isRegex) {
        try { re = new RegExp(rawQuery, opts.caseSensitive ? 'g' : 'gi'); }
        catch (e) { throw new Error('Некорректное регулярное выражение: ' + (e.message || e)); }
      } else needle = opts.caseSensitive ? rawQuery : searchUtils.normText(rawQuery);
      for (const e of entries) {
        const parts = this.getEntryChunks(e);
        for (let i = 0; i < parts.length; i++) {
          const part = i + 1;
          const txt = parts[i];
          let sn = [];
          if (exact) {
            const hay = opts.caseSensitive ? txt : searchUtils.normText(txt);
            if (!needle || !hay.includes(needle)) continue;
            sn = searchUtils.snippetsForLiteral(txt, needle, { max: 2, before: 150, after: 400 });
          } else {
            re.lastIndex = 0;
            if (!re.test(txt)) continue;
            sn = searchUtils.snippetsForRegex(txt, re, { max: 2, before: 150, after: 400 });
          }
          const heading = this._headingOf(txt, e.name);
          if (!titleOk(heading, e.name)) continue;
          results.push({
            file: e.name, id: e.id, part, total: parts.length, score: exact ? 0.92 : 0.9,
            snippet: searchUtils.snippetText(sn), snippets: sn, title: heading,
            source: 'text', matched: [rawQuery],
          });
          if (results.length >= 200) break;
        }
        if (results.length >= 200) break;
      }
      return results;
    }
    const byId = new Map(entries.map((e) => [e.id, e]));
    const hits = this.index.search(query, Math.min(200, Math.max(k * 8, 60)), minScore, (doc) => byId.has(doc && doc.meta && doc.meta.id));
    const parsed = searchUtils.parseQuery(query);
    for (const h of hits) {
      const meta = this.chunkMeta.get(h.id) || h.meta || {};
      const e = byId.get(meta.id);
      if (!e) continue;
      const txt = this.chunkTexts.get(h.id) || '';
      const sn = searchUtils.bestSnippets(txt, parsed, { max: 2, before: 150, after: 400 });
      const mq = searchUtils.matchQuery(searchUtils.analyze(txt), parsed);
      const heading = this._headingOf(txt, meta.file || e.name);
      if (!titleOk(heading, meta.file || e.name)) continue;
      results.push({
        file: meta.file || e.name, id: meta.id, part: meta.part, total: meta.total,
        score: Number(h.score.toFixed(3)), snippet: searchUtils.snippetText(sn), snippets: sn,
        title: heading, source: 'text', matched: mq.matched,
      });
    }
    return results;
  }

  /**
   * Расширенный поиск по библиотеке. opts: exact, regex, caseSensitive, file, source ('zim'|'text'|'all'),
   * title, partFrom, partTo, timeBudgetMs, includeText.
   * Возвращает { results, coverage, coverageItems, warnings, info }.
   */
  searchDetailed(query, k = 5, minScore = 0.03, opts = {}) {
    if (!this.enabled) return { results: [], coverage: [], coverageItems: [], warnings: ['Библиотека выключена общим выключателем'], info: {} };
    const targets = this._targetEntries(opts);
    if (!targets.length) return { results: [], coverage: [], coverageItems: [], warnings: ['Нет включённых файлов по заданному фильтру'], info: {} };
    const rawQuery = String(query == null ? '' : query).trim();
    const cov = this.coverageSummary(targets);
    if (!rawQuery) return { results: [], coverage: cov.lines, coverageItems: cov.items, warnings: [], info: {} };
    if (rawQuery.length > 500) throw new Error('Слишком длинный поисковый запрос (максимум 500 символов)');
    const lim = Math.max(1, Math.min(50, Number(k) || 5));
    const exact = !!opts.exact;
    const isRegex = !!opts.regex;
    const timeBudgetMs = opts.timeBudgetMs !== undefined && opts.timeBudgetMs !== null && opts.timeBudgetMs !== ''
      ? Math.max(0, Math.min(15000, Number(opts.timeBudgetMs) || 0)) : 2200;
    const warnings = [];
    let results = [];
    const textTargets = targets.filter((e) => !isZimEntry(e));
    const zimTargets = targets.filter(isZimEntry);
    const titleFilter = String(opts.title || '').trim();
    if (textTargets.length) {
      results = results.concat(this._searchTextEntries(textTargets, rawQuery, lim, exact || isRegex ? 0 : minScore, { ...opts, title: titleFilter }));
    }
    for (const e of zimTargets) {
      try {
        const info = this.zimIndexes.get(e.id) || this.ensureZimIndex(e);
        if (!info) throw new Error(e.note || 'индекс заголовков не построен');
        if (info.error) throw new Error(info.error);
        const zr = this._searchZimEntry(e, rawQuery, {
          limit: lim, exact, regex: isRegex, caseSensitive: !!opts.caseSensitive,
          includeText: opts.includeText !== false, timeBudgetMs, title: titleFilter,
        });
        results = results.concat(zr.results);
        warnings.push(...zr.warnings);
      } catch (err) {
        if (isRegex) throw err;
        const item = this.entryCoverage(e);
        warnings.push(`«${e.name}»: поиск по ZIM недоступен (${err.message || err})${item && item.note ? ' · ' + item.note : ''}`);
      }
    }
    if (titleFilter) {
      const tp = searchUtils.parseQuery(titleFilter);
      results = results.filter((r) => searchUtils.matchQuery(searchUtils.analyze(`${r.title || ''} ${r.file || ''}`), tp).matchedCount > 0);
    }
    const pFrom = opts.partFrom !== undefined && opts.partFrom !== null && opts.partFrom !== '' ? Number(opts.partFrom) : null;
    const pTo = opts.partTo !== undefined && opts.partTo !== null && opts.partTo !== '' ? Number(opts.partTo) : null;
    if ((pFrom !== null && Number.isFinite(pFrom)) || (pTo !== null && Number.isFinite(pTo))) {
      results = results.filter((r) => {
        const p = Number(r.part);
        if (!Number.isFinite(p)) return false;
        if (pFrom !== null && Number.isFinite(pFrom) && p < pFrom) return false;
        if (pTo !== null && Number.isFinite(pTo) && p > pTo) return false;
        return true;
      });
    }
    results.sort((a, b) => (b.score || 0) - (a.score || 0)
      || (a.titleMatch === b.titleMatch ? 0 : a.titleMatch ? -1 : 1)
      || String(a.file).localeCompare(String(b.file), 'ru'));
    if (cov.partial) warnings.push('Внимание: индекс неполный — см. покрытие файлов; часть содержимого могла не попасть в поиск.');
    return {
      results: results.slice(0, lim), coverage: cov.lines, coverageItems: cov.items, warnings,
      info: { enabled: targets.length, exact, regex: isRegex, titleFilter, partFrom: pFrom, partTo: pTo, timeBudgetMs },
    };
  }

  /** Поиск по включённым файлам библиотеки (совместимый API: массив результатов). */
  search(query, k = 5, minScore = 0.03, opts = {}) {
    return this.searchDetailed(query, k, minScore, opts).results;
  }

  /** Оглавление: заголовки статей ZIM или фрагменты документа (с фильтром по подстроке/словам). */
  toc({ file = '', query = '', limit = 50, offset = 0 } = {}) {
    if (!this.enabled) throw new Error('Библиотека выключена общим выключателем');
    const lim = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)));
    const off = Math.max(0, Math.floor(Number(offset) || 0));
    const q = String(query || '').trim();
    const parsed = q ? searchUtils.parseQuery(q) : null;
    const fileKey = String(file || '').trim();
    let entries;
    if (fileKey) {
      const one = this.findEntry(fileKey);
      if (!one) throw new Error(`Файл «${fileKey}» не найден в библиотеке. Доступные файлы: ${this.entries.map((x) => x.name).join(', ') || '—'}`);
      if (!one.enabled) throw new Error(`Файл «${one.name}» выключен пользователем (ползунок в панели «Библиотека»)`);
      entries = [one];
    } else entries = this.entries.filter((e) => e.enabled);
    const groups = [];
    let totalGroups = 0;
    for (const e of entries) {
      if (isZimEntry(e)) {
        const info = this.zimIndexes.get(e.id) || this.ensureZimIndex(e);
        const arts = (info && info.articles) || [];
        const all = [];
        const partial = [];
        for (const a of arts) {
          if (parsed) {
            const mq = searchUtils.matchQuery(this._zimArticleAnalysis(a), parsed);
            if (!mq.matchedCount) continue;
            const item = { part: a.ordinal, title: a.title, path: a.path, url: a.url, _cov: mq.coverage };
            if (mq.all) all.push(item); else partial.push(item);
          } else all.push({ part: a.ordinal, title: a.title, path: a.path, url: a.url });
        }
        let filtered = all;
        if (parsed && !all.length) {
          let bestCov = 0;
          for (const it of partial) if (it._cov > bestCov) bestCov = it._cov;
          const minCov = parsed.terms.length > 1 ? Math.max(0.34, bestCov * 0.6) : 0;
          filtered = partial.filter((it) => it._cov >= minCov);
          if (!filtered.length) filtered = partial;
        }
        filtered = filtered.map((it) => ({ part: it.part, title: it.title, path: it.path, url: it.url }));
        const items = filtered.slice(off, off + lim);
        if (fileKey) {
          return { file: e.name, id: e.id, kind: 'zim', total: filtered.length, offset: off, limit: lim, note: (info && info.coverage) || e.note || '', items };
        }
        if (items.length || !q) {
          groups.push({ file: e.name, id: e.id, ext: 'zim', kind: 'zim', total: filtered.length, note: (info && info.coverage) || e.note || '', items: items.slice(0, Math.min(lim, 20)) });
          totalGroups++;
        }
      } else {
        const parts = this.getEntryChunks(e);
        const all = [];
        const partial = [];
        for (let i = 0; i < parts.length; i++) {
          const title = this._headingOf(parts[i], `Фрагмент ${i + 1}`);
          if (parsed) {
            const mq = searchUtils.matchQuery(searchUtils.analyze(`${title} ${parts[i].slice(0, 400)}`), parsed);
            if (!mq.matchedCount) continue;
            const item = { part: i + 1, title: title.slice(0, 120), preview: parts[i].replace(/\s+/g, ' ').slice(0, 180), _cov: mq.coverage };
            if (mq.all) all.push(item); else partial.push(item);
          } else all.push({ part: i + 1, title: title.slice(0, 120), preview: parts[i].replace(/\s+/g, ' ').slice(0, 180) });
        }
        let filtered = all;
        if (parsed && !all.length) {
          let bestCov = 0;
          for (const it of partial) if (it._cov > bestCov) bestCov = it._cov;
          const minCov = parsed.terms.length > 1 ? Math.max(0.34, bestCov * 0.6) : 0;
          filtered = partial.filter((it) => it._cov >= minCov);
          if (!filtered.length) filtered = partial;
        }
        filtered = filtered.map((it) => ({ part: it.part, title: it.title, preview: it.preview }));
        const items = filtered.slice(off, off + lim);
        const note = e.note || (e.truncated ? 'индекс неполный (текст обрезан лимитом)' : '');
        if (fileKey) {
          return { file: e.name, id: e.id, kind: 'text', total: filtered.length, offset: off, limit: lim, note, items };
        }
        if (items.length || !q) {
          groups.push({ file: e.name, id: e.id, ext: e.ext, kind: 'text', total: filtered.length, note, items: items.slice(0, Math.min(lim, 20)) });
          totalGroups++;
        }
      }
    }
    return { groups, offset: off, limit: lim, totalGroups };
  }

  /* ───────────── чтение ───────────── */

  /** Найти запись библиотеки по id или названию (точное / без расширения / частичное). */
  findEntry(nameOrId) {
    const key = String(nameOrId || '').trim();
    if (!key) return null;
    let e = this.entries.find((x) => x.id === key);
    if (e) return e;
    const lower = key.toLowerCase();
    e = this.entries.find((x) => x.name.toLowerCase() === lower);
    if (e) return e;
    const base = lower.replace(/\.[a-z0-9]+$/i, '');
    e = this.entries.find((x) => path.basename(x.name, path.extname(x.name)).toLowerCase() === base);
    if (e) return e;
    return this.entries.find((x) => x.name.toLowerCase().includes(lower)) || null;
  }

  getEntryChunks(e) {
    if (!e) return [];
    if (this.chunksByEntry.has(e.id)) return this.chunksByEntry.get(e.id);
    let text = '';
    try { text = fs.readFileSync(path.join(this.textDir, e.id + '.txt'), 'utf8'); } catch { /* */ }
    const parts = chunkText(text);
    this.chunksByEntry.set(e.id, parts);
    return parts;
  }

  async _textForRead(nameOrId) {
    if (!this.enabled) throw new Error('Библиотека выключена общим выключателем');
    const e = this.findEntry(nameOrId);
    if (!e) throw new Error(`Файл «${nameOrId}» не найден в библиотеке. Доступные файлы: ${this.entries.map((x) => x.name).join(', ') || '—'}`);
    if (!e.enabled) throw new Error(`Файл «${e.name}» выключен пользователем (ползунок в панели «Библиотека»)`);
    if (isZimEntry(e)) throw new Error(`«${e.name}» — ZIM-архив: чтение целиком не поддерживается. Используйте library_toc (заголовки) и library_read с path/title/part статьи, либо zim_search/zim_article.`);
    const text = await fsp.readFile(path.join(this.textDir, e.id + '.txt'), 'utf8');
    return { entry: e, text };
  }

  /** Прочитать текст статьи ZIM по path/title/part. */
  readZimArticle(nameOrId, opts = {}) {
    if (!this.enabled) throw new Error('Библиотека выключена общим выключателем');
    const e = this.findEntry(nameOrId);
    if (!e) throw new Error(`Файл «${nameOrId}» не найден в библиотеке. Доступные файлы: ${this.entries.map((x) => x.name).join(', ') || '—'}`);
    if (!e.enabled) throw new Error(`Файл «${e.name}» выключен пользователем (ползунок в панели «Библиотека»)`);
    if (!isZimEntry(e)) throw new Error(`Файл «${e.name}» не является ZIM-архивом (используйте library_read с part/offset)`);
    const info = this.zimIndexes.get(e.id) || this.ensureZimIndex(e);
    if (!info || info.error || !info.archivePath) throw new Error(`ZIM-файл «${e.name}» недоступен${info && info.error ? ': ' + info.error : ''}`);
    const { getZimArchive } = require('./zim-reader');
    const archive = getZimArchive(info.archivePath);
    let targetPath = String(opts.path || '').trim();
    let partOrd = null;
    if (!targetPath && opts.title) {
      const tq = searchUtils.parseQuery(String(opts.title));
      const normTitle = searchUtils.normText(opts.title);
      let best = null;
      let bestScore = -1;
      for (const a of info.articles) {
        const mq = searchUtils.matchQuery(this._zimArticleAnalysis(a), tq);
        if (!mq.matchedCount) continue;
        const an = searchUtils.normText(a.title);
        const sc = mq.matchedCount * 10 + (mq.phrase ? 5 : 0) + (an === normTitle ? 100 : an.includes(normTitle) ? 20 : 0);
        if (sc > bestScore) { best = a; bestScore = sc; }
      }
      if (best) { targetPath = best.path; partOrd = best.ordinal || null; }
    }
    if (!targetPath && opts.part !== undefined && opts.part !== null && opts.part !== '') {
      const total = info.articles.length;
      if (!total) throw new Error(`В ZIM «${e.name}» нет статей`);
      const n = Math.min(Math.max(1, Math.round(Number(opts.part) || 1)), total);
      const art = info.articles[n - 1];
      if (art) { targetPath = art.path; partOrd = n; }
    }
    if (!targetPath) throw new Error(`Укажите path, title или part статьи ZIM «${e.name}» (список заголовков — library_toc)`);
    if (partOrd === null) {
      const found = info.articles.find((a) => a.path === targetPath || a.url === targetPath);
      if (found) partOrd = found.ordinal || null;
    }
    const res = archive.readArticleByPath(targetPath, { offset: opts.offset, limit: opts.limit });
    if (!res) throw new Error(`Статья «${targetPath}» не найдена в ZIM «${e.name}»`);
    return { file: e.name, id: e.id, part: partOrd || res.ordinal || 1, total: info.htmlCount || res.totalArticles || 1, ...res, source: 'zim' };
  }

  readZimArticleByPart(entry, n, opts = {}) {
    const info = this.zimIndexes.get(entry.id) || this.ensureZimIndex(entry);
    const art = info && info.articles && info.articles[n - 1];
    if (!art) return null;
    return this.readZimArticle(entry.name, { path: art.path, offset: opts.offset, limit: opts.limit });
  }

  /** Прочитать полный текст документа: срез по offset/limit (до 20000 символов за раз). */
  async readDocument(nameOrId, offset = 0, limit = 4000) {
    const { entry, text } = await this._textForRead(nameOrId);
    const off = Math.min(Math.max(0, Math.floor(Number(offset) || 0)), text.length);
    const lim = Math.min(Math.max(100, Math.floor(Number(limit) || 4000)), 20000);
    const slice = text.slice(off, off + lim);
    return {
      file: entry.name, id: entry.id, totalChars: text.length, offset: off,
      returned: slice.length, truncated: off + slice.length < text.length, text: slice,
    };
  }

  /** Прочитать один пронумерованный фрагмент (chunk) целиком — как в результатах library_search. */
  async readPart(nameOrId, part = 1) {
    if (!this.enabled) throw new Error('Библиотека выключена общим выключателем');
    const e = this.findEntry(nameOrId);
    if (!e) throw new Error(`Файл «${nameOrId}» не найден в библиотеке. Доступные файлы: ${this.entries.map((x) => x.name).join(', ') || '—'}`);
    if (!e.enabled) throw new Error(`Файл «${e.name}» выключен пользователем (ползунок в панели «Библиотека»)`);
    if (isZimEntry(e)) {
      const info = this.zimIndexes.get(e.id) || this.ensureZimIndex(e);
      if (info.error) throw new Error(`ZIM «${e.name}» недоступен: ${info.error}`);
      const total = (info.articles && info.articles.length) || 1;
      const n = Math.min(Math.max(1, Math.round(Number(part) || 1)), total);
      const art = this.readZimArticleByPart(e, n, { limit: 12000 });
      if (!art) throw new Error(`Не удалось прочитать статью ${n} из «${e.name}»`);
      return {
        file: e.name, id: e.id, part: n, total, text: art.text, title: art.title, path: art.path,
        truncated: art.truncated, totalChars: art.totalChars, source: 'zim',
      };
    }
    const parts = this.getEntryChunks(e);
    if (!parts.length) throw new Error(`В файле «${e.name}» нет текста`);
    const n = Math.min(Math.max(1, Math.round(Number(part) || 1)), parts.length);
    return { file: e.name, id: e.id, part: n, total: parts.length, text: parts[n - 1] };
  }
}

module.exports = { Library, extractText, chunkText, makeSnippet, normalizeText, SUPPORTED_EXTS, readZip, extractPdf, decodeBuffer };
