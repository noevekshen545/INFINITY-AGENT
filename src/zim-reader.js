'use strict';
/**
 * Потоковый читатель ZIM-архивов (OpenZIM v5/v6) для встроенного браузера.
 * Поддерживает:
 *  - заголовок, MIME-лист, таблицу URL-указателей, директории, редиректы;
 *  - кластеры: без сжатия, zlib, zstd (встроенный zlib Node), bzip2/LZMA2 (через Python);
 *  - список статей из X/listing/titleOrdered/v1 (или всех HTML-записей), метаданные M/*;
 *  - выдачу конкретной статьи/ресурса по namespace + URL и поиск по названиям.
 * Экземпляр архива кэшируется по пути файла (getZimArchive).
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');
const searchUtils = require('./search-utils');

const HTML_MIMES = new Set(['text/html', 'application/xhtml+xml']);

function isHtmlMime(mime) {
  const m = String(mime || '').toLowerCase().split(';')[0].trim();
  return HTML_MIMES.has(m);
}

function normText(s) {
  return String(s || '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
}

function encodeZimRoute(ns, url) {
  const enc = String(url || '').split('/').map((seg) => encodeURIComponent(seg)).join('/');
  return `${ns}/${enc}`;
}

function decodeUtf8(buf) {
  return Buffer.from(buf || []).toString('utf8');
}

function decodeHtmlEntities(s) {
  return String(s || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch { return ''; } })
    .replace(/&#(\d+);/g, (m, d) => { try { return String.fromCodePoint(parseInt(d, 10)); } catch { return ''; } })
    .replace(/&amp;/gi, '&');
}

/** HTML статьи ZIM → читаемый текст с абзацами. */
function htmlToReadable(html) {
  let s = String(html || '');
  s = s.replace(/<(script|style|noscript|template|head)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|tr|section|article|blockquote|pre|table|ul|ol|title|header|footer)>/gi, '\n')
    .replace(/<(p|div|h[1-6]|li|tr|section|article|blockquote|pre|table|ul|ol|title|header|footer)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  return decodeHtmlEntities(s)
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

class ZimArchive {
  constructor(filePath) {
    this.filePath = path.resolve(String(filePath || ''));
    this.fd = null;
    this.size = 0;
    this.stat = null;
    this.major = 0;
    this.minor = 0;
    this.articleCount = 0;
    this.clusterCount = 0;
    this.urlPtrPos = 0;
    this.clusterPtrPos = 0;
    this.mimeListPos = 0;
    this.checksumPos = 0;
    this.mimes = [];
    this.entries = [];
    this.byPath = new Map();
    this.articles = [];
    this.metadata = {};
    this.mainPage = null;
    this.illustrationPath = '';
    this.indexLoaded = false;
    this.indexError = null;
    this.clusterCache = new Map();
  }

  _ensureOpen() {
    if (this.fd !== null) return;
    this.fd = fs.openSync(this.filePath, 'r');
    this.stat = fs.fstatSync(this.fd);
    this.size = this.stat.size;
    this._readHeader();
  }

  _closeFd() {
    if (this.fd !== null) {
      try { fs.closeSync(this.fd); } catch { /* */ }
      this.fd = null;
    }
  }

  close() {
    this._closeFd();
    this.clusterCache.clear();
  }

  _read(off, len) {
    this._ensureOpen();
    const pos = Number(off);
    const n = Math.min(Math.max(0, Number(len) || 0), Math.max(0, this.size - pos));
    if (!(n > 0) || pos < 0 || pos >= this.size) return Buffer.alloc(0);
    const b = Buffer.alloc(n);
    let got = 0;
    try { got = fs.readSync(this.fd, b, 0, n, pos); } catch { got = 0; }
    return got === n ? b : b.subarray(0, Math.max(0, got));
  }

  _readCString(pos) {
    for (const size of [512, 4096, 65536]) {
      const b = this._read(pos, size);
      const zero = b.indexOf(0);
      if (zero >= 0) return { value: b.subarray(0, zero).toString('utf8'), next: pos + zero + 1 };
      if (b.length < size) break;
    }
    throw new Error('ZIM: повреждённая строка в заголовке');
  }

  _readHeader() {
    if (this.size < 80) throw new Error('ZIM: файл слишком мал');
    const hdr = this._read(0, 80);
    if (hdr.length < 80 || hdr.readUInt32LE(0) !== 0x044d495a) throw new Error('ZIM: неверный магический заголовок (это не ZIM-файл)');
    this.major = hdr.readUInt16LE(4);
    this.minor = hdr.readUInt16LE(6);
    if (this.major < 5) throw new Error(`ZIM: версия ${this.major} не поддерживается (поддерживаются ZIM v5 и v6)`);
    this.articleCount = hdr.readUInt32LE(24);
    this.clusterCount = hdr.readUInt32LE(28);
    this.urlPtrPos = Number(hdr.readBigUInt64LE(32));
    this.clusterPtrPos = Number(hdr.readBigUInt64LE(48));
    this.mimeListPos = Number(hdr.readBigUInt64LE(56));
    this.checksumPos = Number(hdr.readBigUInt64LE(72));
    if (this.articleCount < 1 || this.clusterCount < 1) throw new Error('ZIM: архив пуст');
    if (this.urlPtrPos >= this.size || this.clusterPtrPos >= this.size || this.mimeListPos >= this.size) throw new Error('ZIM: повреждён заголовок');
    this.mimes = [];
    let mp = this.mimeListPos;
    for (let i = 0; i < 1024 && mp < this.size; i++) {
      const cs = this._readCString(mp);
      mp = cs.next;
      if (!cs.value) break;
      this.mimes.push(cs.value);
    }
  }

  _parseDirent(b) {
    if (!b || b.length < 12) return undefined;
    const mimeIdx = b.readUInt16LE(0);
    const paramLen = b[2];
    const namespace = String.fromCharCode(b[3]);
    let pos = 8;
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
      mimeIdx, mime: String(this.mimes[mimeIdx] || '').toLowerCase(), namespace,
      redirect, redirectIndex, clusterNumber, blobNumber, url, title: title || url,
    };
  }

  _readDirentAt(offset) {
    for (const size of [512, 2048, 8192, 32768, 131072]) {
      const r = this._parseDirent(this._read(offset, size));
      if (r !== undefined) return r;
    }
    return null;
  }

  _decompressWithPython(body, kind) {
    const code = kind === 'bz2'
      ? 'import sys,bz2; sys.stdout.buffer.write(bz2.decompress(sys.stdin.buffer.read()))'
      : 'import sys,lzma; sys.stdout.buffer.write(lzma.decompress(sys.stdin.buffer.read()))';
    let lastErr = '';
    for (const exe of require('./runtime-tools').pythonCommands()) {
      let r;
      try { r = spawnSync(exe, ['-c', code], { input: body, maxBuffer: 256 * 1024 * 1024 }); }
      catch (e) { lastErr = e.message; continue; }
      if (r.error && r.error.code === 'ENOENT') { lastErr = 'не найден'; continue; }
      if (r.status === 0 && r.stdout && r.stdout.length) return Buffer.from(r.stdout);
      lastErr = r.stderr ? r.stderr.toString('utf8').trim().slice(0, 160) : ('код выхода ' + r.status);
      break;
    }
    throw new Error(`ZIM: не удалось распаковать кластер (${kind === 'bz2' ? 'BZIP2' : 'LZMA2'}; нужен Python 3: ${lastErr || 'недоступен'})`);
  }

  _readCluster(n) {
    if (!(n >= 0) || n >= this.clusterCount) throw new Error('ZIM: неверный номер кластера');
    if (this.clusterCache.has(n)) {
      const val = this.clusterCache.get(n);
      this.clusterCache.delete(n);
      this.clusterCache.set(n, val);
      return val;
    }
    const ptrPos = this.clusterPtrPos + n * 8;
    const pb = this._read(ptrPos, 8);
    if (pb.length < 8) throw new Error('ZIM: повреждена таблица кластеров');
    const start = Number(pb.readBigUInt64LE(0));
    let end;
    if (n + 1 < this.clusterCount) {
      const nb = this._read(ptrPos + 8, 8);
      end = nb.length === 8 ? Number(nb.readBigUInt64LE(0)) : this.size;
    } else {
      end = this.checksumPos > start && this.checksumPos <= this.size ? this.checksumPos : this.size;
    }
    if (!(end > start) || end > this.size) end = this.size;
    const raw = this._read(start, end - start);
    if (raw.length < 2) throw new Error('ZIM: пустой кластер');
    const comp = raw[0];
    const body = raw.subarray(1);
    let data;
    if (comp === 5) data = zlib.zstdDecompressSync(body);
    else if (comp === 4) data = this._decompressWithPython(body, 'lzma');
    else if (comp === 3) data = this._decompressWithPython(body, 'bz2');
    else if (comp === 2) {
      try { data = zlib.inflateSync(body); } catch { data = zlib.inflateRawSync(body); }
    } else if (comp === 0) {
      if (body.length >= 6 && body[0] === 0xfd && body[1] === 0x37 && body[2] === 0x7a) data = this._decompressWithPython(body, 'lzma');
      else if (body.length >= 4 && body.readUInt32LE(0) === 0xfd2fb528) data = zlib.zstdDecompressSync(body);
      else data = body;
    } else {
      data = body; // comp === 1 — без сжатия
    }
    this.clusterCache.set(n, data);
    while (this.clusterCache.size > 8) this.clusterCache.delete(this.clusterCache.keys().next().value);
    return data;
  }

  _clusterBlob(clusterData, blobNumber) {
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

  _resolve(ent) {
    let e = ent;
    for (let i = 0; i < 24 && e && e.redirect; i++) {
      e = this.entries[e.redirectIndex] || null;
    }
    return e && !e.redirect ? e : null;
  }

  loadIndex() {
    if (this.indexLoaded) return this;
    if (this.indexError) throw this.indexError;
    try {
      this._ensureOpen();
      const entries = new Array(this.articleCount);
      const byPath = new Map();
      const ptrBuf = this._read(this.urlPtrPos, this.articleCount * 8);
      if (ptrBuf.length < this.articleCount * 8) throw new Error('ZIM: повреждена таблица URL-указателей');
      for (let i = 0; i < this.articleCount; i++) {
        const off = Number(ptrBuf.readBigUInt64LE(i * 8));
        let e = null;
        try { e = this._readDirentAt(off); } catch { e = null; }
        if (!e) { entries[i] = null; continue; }
        e.index = i;
        entries[i] = e;
        const key = `${e.namespace}/${e.url}`;
        if (!byPath.has(key)) byPath.set(key, e);
      }
      this.entries = entries;
      this.byPath = byPath;

      // Список статей: X/listing/titleOrdered/v1 (или v0), иначе — все HTML-записи
      const articles = [];
      const seen = new Set();
      const addArticle = (rawEntry, titleOverride) => {
        const canon = this._resolve(rawEntry);
        if (!canon || seen.has(canon.index)) return;
        if (!isHtmlMime(canon.mime)) return;
        if (canon.namespace === 'M' || canon.namespace === 'X' || canon.namespace === 'W') return;
        seen.add(canon.index);
        const title = String(titleOverride || canon.title || canon.url || '').replace(/\s+/g, ' ').trim() || canon.url;
        const url = canon.url;
        const hay = normText(`${title} ${url.replace(/_/g, ' ')}`);
        articles.push({
          index: canon.index, ns: canon.namespace, url, title, mime: canon.mime,
          path: `${canon.namespace}/${url}`, hay,
        });
      };
      const listingEntry = byPath.get('X/listing/titleOrdered/v1') || byPath.get('X/listing/titleOrdered/v0');
      if (listingEntry) {
        try {
          const canon = this._resolve(listingEntry);
          const blob = canon ? this.readBlob(canon) : Buffer.alloc(0);
          for (let off = 0; off + 4 <= blob.length; off += 4) {
            const idx = blob.readUInt32LE(off);
            const rawEntry = entries[idx];
            if (rawEntry) addArticle(rawEntry, null);
          }
        } catch { /* попробуем полный перебор ниже */ }
      }
      if (!articles.length) {
        for (const e of entries) {
          if (!e || e.redirect) continue;
          if (isHtmlMime(e.mime)) addArticle(e, null);
        }
      }
      articles.sort((a, b) => a.title.localeCompare(b.title, 'ru', { numeric: true, sensitivity: 'base' }) || a.url.localeCompare(b.url));
      articles.forEach((a, i) => { a.ordinal = i + 1; });
      this.articles = articles;

      // Метаданные M/* (небольшие текстовые)
      const meta = {};
      for (const e of entries) {
        if (!e || e.redirect || e.namespace !== 'M') continue;
        const mime = String(e.mime || '').toLowerCase();
        if (mime.startsWith('text/') || mime === 'application/json' || mime === 'application/octet-stream') {
          try {
            const val = decodeUtf8(this.readBlob(e));
            if (val && val.length <= 4000) meta[e.url] = val.trim();
          } catch { /* метаданные не критичны */ }
        }
      }
      this.metadata = meta;
      this.illustrationPath = '';
      for (const e of entries) {
        if (!e || e.redirect || e.namespace !== 'M') continue;
        if (/^Illustration_/i.test(e.url) && /^image\//i.test(e.mime || '')) {
          this.illustrationPath = `${e.namespace}/${e.url}`;
          if (/48x48/.test(e.url)) break;
        }
      }
      const mainRaw = byPath.get('W/mainPage') || null;
      const mainCanon = mainRaw ? this._resolve(mainRaw) : null;
      this.mainPage = mainCanon ? `${mainCanon.namespace}/${mainCanon.url}` : (articles[0] ? articles[0].path : '');
      this.indexLoaded = true;
      return this;
    } catch (e) {
      this.indexError = e;
      throw e;
    }
  }

  readBlob(entry) {
    this._ensureOpen();
    const e = entry && entry.redirect ? this._resolve(entry) : entry;
    if (!e) throw new Error('ZIM: запись не найдена');
    const cluster = this._readCluster(e.clusterNumber);
    return this._clusterBlob(cluster, e.blobNumber);
  }

  getEntry(rawPath) {
    this.loadIndex();
    const s = String(rawPath || '').replace(/^\/+/, '');
    const slash = s.indexOf('/');
    if (slash <= 0) return null;
    const ns = s.slice(0, slash);
    const url = s.slice(slash + 1);
    let e = this.byPath.get(`${ns}/${url}`) || null;
    if (!e && ns === 'C') e = this.byPath.get(`A/${url}`) || null;
    if (!e && ns === 'A') e = this.byPath.get(`C/${url}`) || null;
    return e || null;
  }

  resolveEntry(entry) {
    this.loadIndex();
    return entry ? this._resolve(entry) : null;
  }

  /**
   * Найти запись по «сырому» пути из ссылки ZIM-страницы.
   * Понимает канонические C/Page, A/Page, ссылки MediaWiki (/wiki/Page, ./Page,
   * wiki/Page), URL-кодирование, пробелы/подчёркивания и якоря/query.
   */
  findEntry(rawPath) {
    this.loadIndex();
    let s = String(rawPath || '').trim();
    if (!s) return null;
    const hash = s.indexOf('#'); if (hash >= 0) s = s.slice(0, hash);
    const qm = s.indexOf('?'); if (qm >= 0) s = s.slice(0, qm);
    try { s = decodeURIComponent(s); } catch { /* как есть */ }
    s = s.replace(/^\/+/, '');
    if (!s) return null;
    const tries = [];
    const add = (v) => { if (v && !tries.includes(v)) tries.push(v); };
    add(s);
    if (/^wiki\//i.test(s)) add('C/' + s.slice(5));
    if (/^w\//i.test(s)) add('C/' + s.slice(2));
    if (/^index\.php\//i.test(s)) add('C/' + s.slice(10));
    add('C/' + s); add('A/' + s);
    for (const pre of ['wiki/', 'w/', 'index.php/', 'static/', 'images/', 'image/', 'media/', 'assets/', 'src/']) {
      if (s.toLowerCase().startsWith(pre)) {
        const rest = s.slice(pre.length);
        add(rest); add('C/' + rest); add('A/' + rest); add('I/' + rest);
      }
    }
    for (const t of tries) {
      const cands = [t, t.replace(/ /g, '_'), t.replace(/_/g, ' ')];
      for (const c of cands) {
        const e = this.byPath.get(c);
        if (e) return e;
        const lc = c.toLowerCase();
        for (const [k, v] of this.byPath) { if (k.toLowerCase() === lc) return v; }
      }
    }
    // Фолбэк: ищем по url записи (например, ссылка /images/foo.png без namespace)
    const low = s.toLowerCase();
    const bare = low.replace(/^(wiki|w|index\.php|static|images|image|media|assets|src)\//, '');
    const cand = this.entries.find((e) => e && !e.redirect && (String(e.url).toLowerCase() === low || String(e.url).toLowerCase() === bare));
    return cand || null;
  }

  _articleAnalysis(a) {
    if (!a._an) a._an = searchUtils.analyze(`${a.title || ''} ${String(a.url || '').replace(/_/g, ' ')}`);
    return a._an;
  }

  _plainText(article) {
    if (!this._textCache) this._textCache = new Map();
    const key = article && article.path;
    if (this._textCache.has(key)) return this._textCache.get(key);
    let text = '';
    try {
      const ent = this.getEntry(article.path);
      const buf = this.readBlob(ent);
      text = htmlToReadable(decodeUtf8(buf));
    } catch { text = ''; }
    if (text.length > 120000) text = text.slice(0, 120000);
    if (this._textCache.size > 1200) this._textCache.clear();
    this._textCache.set(key, text);
    return text;
  }

  /** Прочитать статью ZIM как текст (для инструментов агента и library_read). */
  readArticleByPath(rawPath, { offset = 0, limit = 12000 } = {}) {
    this.loadIndex();
    const raw = this.findEntry(rawPath) || this.getEntry(rawPath);
    if (!raw) return null;
    const canon = this.resolveEntry(raw) || raw;
    const p = `${canon.namespace}/${canon.url}`;
    const art = this.articles.find((a) => a.path === p) || null;
    const text = this._plainText({ path: p });
    const off = Math.max(0, Math.floor(Number(offset) || 0));
    const lim = Math.min(Math.max(100, Math.floor(Number(limit) || 12000)), 40000);
    const slice = text.slice(off, off + lim);
    return {
      path: p, title: (art && art.title) || canon.title || canon.url, ns: canon.namespace, url: canon.url,
      mime: canon.mime, ordinal: art ? art.ordinal : null, totalArticles: this.articles.length,
      text: slice, totalChars: text.length, offset: off, returned: slice.length, truncated: off + slice.length < text.length,
    };
  }

  /**
   * Поиск по архиву с диагностикой: заголовки/URL (AND, при отсутствии — OR с ранжированием),
   * затем полнотекстовый проход с бюджетом времени. exact/regex — точная подстрока/регулярка.
   */
  searchArticlesDetailed(query, opts = {}) {
    this.loadIndex();
    const lim = Math.max(1, Math.min(500, Number(opts.limit) || 100));
    const rawQuery = String(query == null ? '' : query).trim();
    const timeBudgetMs = Math.max(0, Math.min(30000, Number(opts.timeBudgetMs) || 2500));
    if (!rawQuery) {
      return {
        items: this.articles.slice(0, lim).map((a) => ({ path: a.path, title: a.title, ns: a.ns, url: a.url, snippet: '', snippets: [], score: 0, matched: [], titleMatch: true, ordinal: a.ordinal || null })),
        totalTitleMatches: this.articles.length, matchedBy: 'all', scanned: 0, truncatedByBudget: false, elapsedMs: 0, timeBudgetMs: 0,
      };
    }
    const tStart = Date.now();
    const parsed = searchUtils.parseQuery(rawQuery);
    const exact = !!opts.exact;
    const isRegex = !!opts.regex;
    const needle = searchUtils.normText(rawQuery);
    let re = null;
    if (isRegex) {
      try { re = new RegExp(rawQuery, opts.caseSensitive ? '' : 'i'); }
      catch (e) { throw new Error('Некорректное регулярное выражение: ' + (e.message || e)); }
    }
    const out = [];
    const byPath = new Set();
    let matchedBy = 'none';
    let titleCount = 0;
    if (!opts.skipTitles) {
      const allHits = [];
      const partialHits = [];
      for (const a of this.articles) {
        if (exact) {
          const hay = searchUtils.normText(`${a.title} ${String(a.url || '').replace(/_/g, ' ')}`);
          if (!needle || !hay.includes(needle)) continue;
          allHits.push({ a, score: 1250 + (searchUtils.normText(a.title).startsWith(needle) ? 40 : 0), matched: [rawQuery], snippet: a.title, snippets: [a.title], kind: 'title' });
          continue;
        }
        if (re) {
          re.lastIndex = 0;
          if (!re.test(`${a.title} ${String(a.url || '').replace(/_/g, ' ')}`)) continue;
          allHits.push({ a, score: 1200, matched: [rawQuery], snippet: a.title, snippets: [a.title], kind: 'title' });
          continue;
        }
        const mq = searchUtils.matchQuery(this._articleAnalysis(a), parsed);
        if (!mq.matchedCount) continue;
        const base = mq.all ? 1000 + 70 * mq.total : 350 + 180 * mq.coverage + 50 * mq.matchedCount;
        const score = base + (mq.phrase ? 160 : 0) + (searchUtils.normText(a.title).startsWith(parsed.raw) ? 30 : 0);
        const item = { a, score, matched: mq.matched, coverage: mq.coverage, snippet: a.title, snippets: [a.title], kind: 'title' };
        if (mq.all) allHits.push(item); else partialHits.push(item);
      }
      let chosen;
      if (exact) { chosen = allHits; matchedBy = 'exact'; }
      else if (re) { chosen = allHits; matchedBy = 'regex'; }
      else if (allHits.length) { chosen = allHits; matchedBy = 'all'; }
      else {
        // AND по заголовкам ничего не дал — берём OR, но отбрасываем явно слабые одиночные совпадения,
        // если есть варианты с большим покрытием запроса.
        let bestCov = 0;
        for (const it of partialHits) if (it.coverage > bestCov) bestCov = it.coverage;
        const minCov = parsed.terms.length > 1 ? Math.max(0.34, bestCov * 0.6) : 0;
        chosen = partialHits.filter((it) => it.coverage >= minCov);
        if (!chosen.length) chosen = partialHits;
        matchedBy = chosen.length ? 'partial' : 'none';
      }
      chosen.sort((x, y) => y.score - x.score || x.a.title.localeCompare(y.a.title, 'ru', { numeric: true, sensitivity: 'base' }));
      for (const item of chosen) {
        if (byPath.has(item.a.path)) continue;
        byPath.add(item.a.path);
        out.push(item);
        titleCount++;
      }
    }
    let scanned = 0;
    let truncatedByBudget = false;
    if (!opts.titlesOnly && out.length < lim) {
      const budgetMs = out.length ? Math.min(timeBudgetMs, Number(opts.titleHitBudgetMs) || 350) : timeBudgetMs;
      if (budgetMs > 0) {
        let textRe = null;
        if (isRegex) {
          try { textRe = new RegExp(rawQuery, (opts.caseSensitive ? '' : 'i') + 'g'); }
          catch { textRe = null; }
        }
        const t0 = Date.now();
        for (const a of this.articles) {
          if (out.length >= lim * 3) break;
          if (byPath.has(a.path)) continue;
          if (scanned > (out.length ? 5 : 30) && Date.now() - t0 > budgetMs) { truncatedByBudget = true; break; }
          scanned++;
          const raw = this._plainText(a);
          if (!raw) continue;
          let item = null;
          if (exact) {
            if (!needle) continue;
            const low = searchUtils.normText(raw);
            const pos = low.indexOf(needle);
            if (pos < 0) continue;
            const sn = searchUtils.snippetsForLiteral(raw, rawQuery, { max: 2, before: 140, after: 380 });
            item = { a, score: 420 + (pos < 200 ? 20 : 0), matched: [rawQuery], snippet: sn[0] || '', snippets: sn, kind: 'text' };
          } else if (isRegex && textRe) {
            textRe.lastIndex = 0;
            if (!textRe.test(raw)) continue;
            const sn = searchUtils.snippetsForRegex(raw, textRe, { max: 2, before: 140, after: 380 });
            item = { a, score: 400, matched: [rawQuery], snippet: sn[0] || '', snippets: sn, kind: 'text' };
          } else if (!isRegex) {
            const mq = searchUtils.matchQuery(searchUtils.analyze(raw), parsed);
            if (!mq.matchedCount) continue;
            const score = 80 + 170 * mq.coverage + 55 * mq.matchedCount + (mq.phrase ? 140 : 0);
            const sn = searchUtils.bestSnippets(raw, parsed, { max: 2, before: 140, after: 380 });
            item = { a, score, matched: mq.matched, coverage: mq.coverage, matchedCount: mq.matchedCount, snippet: sn[0] || '', snippets: sn, kind: 'text' };
          }
          if (!item) continue;
          byPath.add(item.a.path);
          out.push(item);
        }
      }
    }
    // Если заголовки уже дали совпадения, в полнотекстовом доборе для многокомпонентного
    // запроса оставляем только фрагменты, покрывающие хотя бы 2 слова (иначе шум вроде «13»).
    if (!isRegex && !exact && parsed.terms.length >= 2) {
      const need = Math.min(2, parsed.terms.length);
      const strongText = out.some((x) => x.kind === 'text' && (x.matchedCount || (x.matched || []).length) >= need);
      const filtered = out.filter((x) => x.kind !== 'text' || (x.matchedCount || (x.matched || []).length) >= need);
      if (filtered.length && (titleCount > 0 || strongText)) out.splice(0, out.length, ...filtered);
    }
    out.sort((x, y) => y.score - x.score || x.a.title.localeCompare(y.a.title, 'ru', { numeric: true, sensitivity: 'base' }));
    const items = out.slice(0, lim).map((x) => ({
      path: x.a.path, title: x.a.title, ns: x.a.ns, url: x.a.url,
      snippet: x.snippet || x.a.title, snippets: x.snippets || [x.snippet || x.a.title],
      score: Math.round(x.score), matched: x.matched || [], titleMatch: x.kind === 'title', ordinal: x.a.ordinal || null,
    }));
    return { items, totalTitleMatches: titleCount, matchedBy, scanned, truncatedByBudget, elapsedMs: Date.now() - tStart, timeBudgetMs };
  }

  /** Поиск по архиву (совместимый API): возвращает массив результатов. */
  searchArticles(query, opts = {}) {
    return this.searchArticlesDetailed(query, opts).items;
  }

  getInfo() {
    this.loadIndex();
    const meta = this.metadata || {};
    const mediaCount = this.entries.reduce((n, e) => {
      if (!e || e.redirect) return n;
      return n + (/^(image|audio|video)\//i.test(e.mime || '') ? 1 : 0);
    }, 0);
    return {
      title: meta.Title || meta.Name || path.basename(this.filePath, path.extname(this.filePath)),
      description: meta.Description || '',
      language: meta.Language || '',
      date: meta.Date || '',
      publisher: meta.Publisher || '',
      creator: meta.Creator || '',
      name: meta.Name || '',
      flavour: meta.Flavour || '',
      tags: meta.Tags || '',
      counter: meta.Counter || '',
      articleCount: this.articleCount,
      htmlCount: this.articles.length,
      assetCount: mediaCount,
      clusterCount: this.clusterCount,
      version: `${this.major}.${this.minor}`,
      size: this.size,
      mainPage: this.mainPage || '',
      illustrationPath: this.illustrationPath || '',
      fileName: path.basename(this.filePath),
    };
  }

  _searchArticles(q) {
    const query = normText(q);
    if (!query) return this.articles.slice();
    const parsed = searchUtils.parseQuery(q);
    if (!parsed.terms.length) return this.articles.slice();
    const all = [];
    const partial = [];
    for (const a of this.articles) {
      const mq = searchUtils.matchQuery(this._articleAnalysis(a), parsed);
      if (!mq.matchedCount) continue;
      const score = (mq.all ? 1000 + 70 * mq.total : 350 + 180 * mq.coverage + 50 * mq.matchedCount)
        + (mq.phrase ? 160 : 0) + (searchUtils.normText(a.title).startsWith(parsed.raw) ? 30 : 0);
      const item = { a, score, cov: mq.coverage };
      if (mq.all) all.push(item); else partial.push(item);
    }
    let chosen = all;
    if (!chosen.length) {
      let bestCov = 0;
      for (const it of partial) if (it.cov > bestCov) bestCov = it.cov;
      const minCov = parsed.terms.length > 1 ? Math.max(0.34, bestCov * 0.6) : 0;
      chosen = partial.filter((it) => it.cov >= minCov);
      if (!chosen.length) chosen = partial;
    }
    chosen.sort((x, y) => y.score - x.score || x.a.title.localeCompare(y.a.title, 'ru', { numeric: true, sensitivity: 'base' }));
    return chosen.map((x) => x.a);
  }

  listArticles({ q = '', offset = 0, limit = 80 } = {}) {
    this.loadIndex();
    const list = this._searchArticles(q);
    const total = list.length;
    const off = Math.max(0, Math.floor(Number(offset) || 0));
    const lim = Math.min(Math.max(1, Math.floor(Number(limit) || 80)), 200);
    return { total, offset: off, limit: lim, items: list.slice(off, off + lim) };
  }

  randomArticle() {
    this.loadIndex();
    if (!this.articles.length) return null;
    return this.articles[Math.floor(Math.random() * this.articles.length)];
  }
}

const ARCHIVE_CACHE = new Map(); // abs path -> { mtimeMs, size, archive }
const MAX_ARCHIVES = 4;

function getZimArchive(filePath) {
  const abs = path.resolve(String(filePath || ''));
  let st;
  try { st = fs.statSync(abs); } catch { throw new Error(`ZIM-файл не найден: ${abs}`); }
  if (!st.isFile()) throw new Error(`Это не файл: ${abs}`);
  const hit = ARCHIVE_CACHE.get(abs);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.archive;
  if (hit) { try { hit.archive.close(); } catch { /* */ } }
  const archive = new ZimArchive(abs);
  archive.stat = st;
  ARCHIVE_CACHE.set(abs, { mtimeMs: st.mtimeMs, size: st.size, archive });
  while (ARCHIVE_CACHE.size > MAX_ARCHIVES) {
    const oldest = ARCHIVE_CACHE.keys().next().value;
    const rec = ARCHIVE_CACHE.get(oldest);
    try { rec.archive.close(); } catch { /* */ }
    ARCHIVE_CACHE.delete(oldest);
  }
  return archive;
}

const ZIM_READER_CSS = `
/* INFINITY-AGENT: читательский режим для ZIM-страниц (убираем сайтовую обвязку Kiwix/MediaWiki) */
/* В этой сборке Electron webview может не иметь UA-стилей: скрываем служебные теги,
   иначе содержимое <style>/<script> отображается как текст (при этом CSS <style> продолжает работать). */
head, title, meta, link, base, style, script, template, noscript { display: none !important; }
html { background: #ffffff !important; }
body { margin: 0 !important; padding: 0 !important; background: #ffffff !important; overflow-x: hidden !important; }
.vector-header-container, .mw-header, .vector-sticky-header, .vector-column-start, .vector-column-end,
.vector-page-toolbar, .vector-skin-container > .vector-header-container, .mw-indicators, .mw-jump-link,
.mw-navigation, #mw-navigation, #mw-panel, .mw-panel, .mw-editsection, .printfooter, .catlinks, .navbox,
.sistersitebox, .mw-footer, .mw-page-tools, .vector-page-tools, .vector-appearance, .vector-user-links,
.mw-article-toolbar, .vector-toc, .vector-page-titlebar-toc { display: none !important; }
.mw-page-container, .mw-page-container-inner, .mw-content-container, .vector-body, .mw-body, #content {
  display: block !important; max-width: none !important; width: auto !important; margin: 0 !important;
  padding: 0 !important; border: 0 !important; background: transparent !important; box-shadow: none !important;
  min-height: 0 !important;
}
.mw-body-header, .vector-page-titlebar { max-width: 860px !important; margin: 0 auto !important; padding: 20px 24px 0 !important; }
#firstHeading, .mw-first-heading { font-family: -apple-system, "Segoe UI", Roboto, Arial, sans-serif !important; font-size: 28px !important; line-height: 1.25 !important; margin: 0 0 14px !important; padding-bottom: 10px !important; border-bottom: 1px solid #e7e9ee !important; color: #1d222b !important; font-weight: 700 !important; }
#bodyContent, #mw-content-text, .mw-parser-output { max-width: 860px !important; margin: 0 auto !important; }
#bodyContent { padding: 0 !important; }
#mw-content-text, .mw-parser-output { padding: 0 24px 40px !important; font-family: -apple-system, "Segoe UI", Roboto, Arial, sans-serif !important; font-size: 16px !important; line-height: 1.68 !important; color: #20242c !important; }
.mw-parser-output p { margin: 0.75em 0 !important; }
.mw-parser-output a { color: #0b63ce !important; text-decoration: none !important; }
.mw-parser-output a:hover { text-decoration: underline !important; }
.mw-parser-output img { max-width: 100% !important; height: auto !important; }
.mw-parser-output figure, .mw-parser-output .thumb, .mw-parser-output .gallery { max-width: 100% !important; }
.mw-parser-output table { max-width: 100% !important; display: block !important; overflow-x: auto !important; }
.mw-parser-output pre { max-width: 100% !important; overflow-x: auto !important; }
.mw-parser-output h1, .mw-parser-output h2, .mw-parser-output h3, .mw-parser-output h4 { font-family: -apple-system, "Segoe UI", Roboto, Arial, sans-serif !important; color: #1d222b !important; line-height: 1.3 !important; }
.mw-parser-output h2 { font-size: 22px !important; margin: 1.3em 0 0.5em !important; padding-bottom: 6px !important; border-bottom: 1px solid #eaecf0 !important; }
.mw-parser-output h3 { font-size: 18px !important; margin: 1.15em 0 0.4em !important; }
.zim-footer, .mw-content-footer { font-size: 12px !important; color: #6b7280 !important; border-top: 1px solid #eaecf0 !important; margin-top: 28px !important; padding-top: 12px !important; line-height: 1.55 !important; }
@media (max-width: 640px) {
  .mw-body-header, .vector-page-titlebar { padding: 16px 16px 0 !important; }
  #mw-content-text, .mw-parser-output { padding: 0 16px 32px !important; font-size: 15px !important; }
  #firstHeading, .mw-first-heading { font-size: 23px !important; }
}
`;

const ZIM_BRIDGE_SCRIPT = `
<script id="ferst-zim-bridge">
(function () {
  function send() {
    try {
      parent.postMessage({
        source: 'ferst-zim', type: 'loaded',
        path: location.pathname, search: location.search, hash: location.hash,
        title: document.title || ''
      }, '*');
    } catch (e) {}
  }
  window.addEventListener('load', function () { setTimeout(send, 0); });
  window.addEventListener('hashchange', send);
  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!a) return;
    var href = String(a.getAttribute('href') || '').trim();
    if (/^(https?:)?\\/\\//i.test(href)) {
      e.preventDefault();
      try { parent.postMessage({ source: 'ferst-zim', type: 'external', url: href }, '*'); } catch (_) {}
    } else if (/^mailto:/i.test(href)) {
      e.preventDefault();
      try { parent.postMessage({ source: 'ferst-zim', type: 'external', url: href }, '*'); } catch (_) {}
    }
  }, true);
  if (document.readyState === 'complete') setTimeout(send, 0);
})();
</script>`;

/** Переписать корневые ссылки/ресурсы ZIM-страницы под маршрут читателя и внедрить стили/мост. */
function injectZimReaderHtml(html, { viewBase = '/', ns = 'C' } = {}) {
  let out = String(html || '');
  const base = viewBase.endsWith('/') ? viewBase : viewBase + '/';
  const prefix = `${base}zim/${encodeURIComponent(ns)}/`;
  out = out.replace(/<base\b[^>]*>/gi, '');
  out = out.replace(/(\s(?:href|src|poster|action|data-src)=["'])(\/(?!\/)[^"']*)/gi, (m, attr, val) => {
    if (val.startsWith('/library-view/')) return m;
    return attr + prefix + val.replace(/^\/+/, '');
  });
  const injectHead = `<style id="ferst-zim-reader-css">${ZIM_READER_CSS}</style>`;
  if (/<\/head>/i.test(out)) out = out.replace(/<\/head>/i, `${injectHead}</head>`);
  else out = injectHead + out;
  if (/<\/body>/i.test(out)) out = out.replace(/<\/body>/i, `${ZIM_BRIDGE_SCRIPT}</body>`);
  else out += ZIM_BRIDGE_SCRIPT;
  return out;
}

module.exports = {
  ZimArchive, getZimArchive, encodeZimRoute, injectZimReaderHtml,
  isHtmlMime, decodeUtf8, ZIM_READER_CSS,
};
