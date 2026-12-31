'use strict';
/**
 * HTTP-адаптер модуля «Книги» INFINITY-AGENT (совместимый с API книжного модуля InfinitySearch).
 * Маршруты: /api/books/*, /api/book-folders*, /api/book-categories*, /api/achievements*,
 * /api/stats/recommendations/{books,concrete,ai}, /api/stats/track (для книг), /api/config (заглушка),
 * /api/collection/* (заглушки коллекции Flibusta). Модуль подключается лениво — только при первом запросе.
 */
const fs = require('fs');
const path = require('path');
const { EDITABLE_FIELDS, sniffImageMime } = require('./books');

const RECOMMENDATION_PATHS = new Set([
  '/api/stats/recommendations/books',
  '/api/stats/recommendations/concrete',
  '/api/stats/recommendations/ai',
]);

function isBooksApiPath(pathname) {
  const p = String(pathname || '');
  return p === '/api/books' || p.startsWith('/api/books/') ||
    p === '/api/book-folders' || p.startsWith('/api/book-folders/') ||
    p === '/api/book-categories' || p.startsWith('/api/book-categories/') ||
    p === '/api/achievements' || p.startsWith('/api/achievements/') ||
    p === '/api/stats/track' || RECOMMENDATION_PATHS.has(p) ||
    p === '/api/config' ||
    p.startsWith('/api/collection/');
}

function sendJson(res, status, obj) {
  try {
    const buf = Buffer.from(JSON.stringify(obj === undefined ? null : obj), 'utf8');
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': buf.length });
    res.end(buf);
  } catch { try { res.end(); } catch { /* */ } }
}
function readRaw(req, limit = 300 * 1024 * 1024) {
  return new Promise((resolve) => {
    const chunks = []; let size = 0, done = false;
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > limit) { done = true; resolve(Buffer.alloc(0)); try { req.destroy(); } catch { /* */ } return; }
      chunks.push(c);
    });
    req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks)); } });
    req.on('error', () => { if (!done) { done = true; resolve(Buffer.alloc(0)); } });
  });
}
async function readJson(req) {
  const raw = await readRaw(req, 4 * 1024 * 1024);
  if (!raw.length) return {};
  try { const j = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, '')); return j && typeof j === 'object' ? j : {}; } catch { return {}; }
}
function parseMultipart(buffer, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(String(contentType || ''));
  if (!m) return null;
  const boundary = '--' + (m[1] || m[2]).trim();
  const bbuf = Buffer.from(boundary, 'utf8');
  const fields = {}, files = {};
  let start = buffer.indexOf(bbuf);
  if (start < 0) return { fields, files };
  start += bbuf.length;
  while (start < buffer.length) {
    let next = buffer.indexOf(bbuf, start);
    if (next < 0) break;
    let part = buffer.slice(start, next);
    if (part.length >= 2 && part[part.length - 2] === 13 && part[part.length - 1] === 10) part = part.slice(0, part.length - 2);
    if (part.length >= 2 && part[0] === 13 && part[1] === 10) part = part.slice(2);
    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd >= 0) {
      const head = part.slice(0, headerEnd).toString('utf8');
      const body = part.slice(headerEnd + 4);
      const disp = /content-disposition:\s*form-data;([^\r\n]*)/i.exec(head);
      const nameM = disp && /name="([^"]*)"/i.exec(disp[1]);
      const fileM = disp && /filename="([^"]*)"/i.exec(disp[1]);
      const name = nameM ? nameM[1] : '';
      if (name) {
        if (fileM) {
          // Заголовок уже декодирован из UTF-8 (fetch FormData шлёт имя файла в UTF-8);
          // повторное latin1→utf8 только портит кириллицу.
          const fname = String(fileM[1] || '');
          files[name] = { filename: fname, content: body, contentType: (/content-type:\s*([^\r\n]+)/i.exec(head) || [])[1] || 'application/octet-stream' };
        } else fields[name] = body.toString('utf8');
      }
    }
    start = next + bbuf.length;
    if (buffer.slice(start, start + 2).toString() === '--') break;
  }
  return { fields, files };
}
function serveBytes(res, data, mime, cache = 'no-store') {
  try {
    res.writeHead(200, { 'Content-Type': mime || 'application/octet-stream', 'Cache-Control': cache, 'Content-Length': data.length, 'X-Content-Type-Options': 'nosniff' });
    res.end(data);
  } catch { try { res.end(); } catch { /* */ } }
}
function serveFileRange(req, res, abs, mime) {
  let st; try { st = fs.statSync(abs); } catch { return sendJson(res, 404, { error: 'Файл не найден' }); }
  if (!st.isFile()) return sendJson(res, 404, { error: 'Файл не найден' });
  const total = st.size;
  const headers = { 'Content-Type': mime || 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache' };
  let start = 0, end = total - 1, code = 200;
  const range = req.headers && req.headers.range;
  if (range && total > 0) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
    if (m && (m[1] !== '' || m[2] !== '')) {
      if (m[1] === '') { const suffix = Number(m[2]); start = Math.max(0, total - suffix); end = total - 1; }
      else { start = Number(m[1]); end = m[2] === '' ? total - 1 : Math.min(Number(m[2]), total - 1); }
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start || start >= total) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}` }); res.end(); return;
      }
      code = 206;
      headers['Content-Range'] = `bytes ${start}-${end}/${total}`;
    }
  }
  headers['Content-Length'] = total === 0 ? 0 : end - start + 1;
  res.writeHead(code, headers);
  if (req.method === 'HEAD' || total === 0) { res.end(); return; }
  const stream = fs.createReadStream(abs, { start, end });
  stream.on('error', () => { try { res.end(); } catch { /* */ } });
  res.on('close', () => { try { stream.destroy(); } catch { /* */ } });
  stream.pipe(res);
}
function mimeForBookFile(abs) {
  const ext = path.extname(String(abs || '')).toLowerCase();
  const table = {
    '.mp3': 'audio/mpeg', '.m4b': 'audio/mp4', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.oga': 'audio/ogg',
    '.opus': 'audio/ogg', '.flac': 'audio/flac', '.wav': 'audio/wav', '.wma': 'audio/x-ms-wma', '.aiff': 'audio/aiff', '.aif': 'audio/aiff',
    '.ape': 'audio/x-ape', '.alac': 'audio/mp4', '.wv': 'audio/x-wavpack', '.mka': 'audio/x-matroska', '.pdf': 'application/pdf',
    '.epub': 'application/epub+zip', '.zip': 'application/zip', '.cbz': 'application/vnd.comicbook+zip', '.fb2': 'application/x-fictionbook+xml',
    '.txt': 'text/plain; charset=utf-8', '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
    '.djvu': 'image/vnd.djvu', '.djv': 'image/vnd.djvu',
  };
  return table[ext] || 'application/octet-stream';
}

function bookToMetaBase(store, fp) {
  const abs = store.resolveBookPath(fp);
  if (!abs) return null;
  // Берём реальные метаданные из файла (FB2/EPUB/аудио/комикс), а sidecar-правки накладываются сверху.
  let base = null;
  try {
    const data = store.readBook(abs);
    if (data && !data.error) base = data;
  } catch { /* */ }
  if (!base) {
    const all = store.listBooks();
    base = all.find((b) => path.resolve(b.path).toLowerCase() === path.resolve(abs).toLowerCase()) || store.enrichBook({ name: path.basename(abs), path: abs });
  }
  return store.metaPayload(abs, base);
}

/* ───────────── ИИ: вопросы по книге ───────────── */
async function askBook(store, engineChat, body) {
  const fp = String(body.book_path || body.path || '').trim();
  const question = String(body.question || '').trim().slice(0, 4000);
  if (!question) return { error: 'Нет вопроса' };
  if (!fp) return { error: 'Не указана книга' };
  if (!store.resolveBookPath(fp)) return { error: 'Книга не найдена или доступ запрещён' };
  if (!engineChat) return { answer: 'Модель не подключена — настройте модель в INFINITY-AGENT.', error: 'Модель не подключена' };
  const mode = String(body.mode || 'chapters');
  const book = store.readBook(fp);
  if (book.error) return { answer: 'Не удалось открыть книгу: ' + book.error, error: book.error };
  const chapters = (book.chapters || []).filter((c) => c.text || c.title);
  let ctxText = '';
  if (mode === 'chapters') {
    const cur = body.current_chapter !== undefined && body.current_chapter !== null ? Math.max(0, Math.floor(Number(body.current_chapter) || 0)) : 0;
    const win = Math.max(0, Math.min(10, Number(body.chapters_window) || 2));
    const from = Math.max(0, cur - win), to = Math.min(chapters.length, cur + win + 1);
    ctxText = chapters.slice(from, to).map((c, i) => `[Глава ${from + i + 1}: ${c.title || ''}]\n${c.text || ''}`).join('\n\n').slice(0, 16000);
  } else if (mode === 'free') {
    ctxText = '';
  } else {
    ctxText = chapters.map((c, i) => `[Глава ${i + 1}: ${c.title || ''}]\n${c.text || ''}`).join('\n\n').slice(0, 18000);
  }
  const sys = 'Ты — встроенный ИИ-помощник INFINITY-AGENT по чтению книг. Отвечай по-русски (или на языке вопроса), по делу и кратко. Если передан фрагмент книги — опирайся на него и указывай главы; не выдумывай факты. Не вызывай инструменты.';
  const messages = [{ role: 'system', content: sys }];
  if (Array.isArray(body.history)) {
    for (const m of body.history.slice(-8)) {
      if (!m || !m.role || typeof m.content !== 'string') continue;
      if (m.role !== 'user' && m.role !== 'assistant') continue;
      messages.push({ role: m.role, content: m.content.slice(0, 3000) });
    }
  }
  const userContent = (ctxText ? `Книга «${book.title || ''}»${book.author ? ', автор ' + book.author : ''}.\nФрагмент:\n${ctxText}\n\n` : '') + 'Вопрос: ' + question;
  messages.push({ role: 'user', content: userContent });
  try {
    const answer = String(await engineChat(messages, { temperature: body.temperature === undefined ? 0.5 : Number(body.temperature) || 0.5, maxTokens: 2200 }) || '').trim();
    return { answer: answer || 'Нет ответа', reasoning: '', session_id: String(body.session_id || ''), mode, from_cache: false, book_path: fp, research_steps: [] };
  } catch (e) {
    return { answer: 'Ошибка модели: ' + (e.message || e), error: e.message || String(e), mode, book_path: fp };
  }
}

async function aiSortCategories(store, engineChat) {
  const data = store.categoriesList();
  if (!data.categories.length) return { error: 'Сначала создайте категории' };
  const allBooks = store.listBooks();
  const assigned = new Set();
  for (const c of data.categories) for (const bp of (c.books || [])) assigned.add(String(bp).toLowerCase());
  const uncategorized = allBooks.filter((b) => !assigned.has(String(b.path).toLowerCase()));
  if (!uncategorized.length) return { ok: true, message: 'Все книги уже распределены', sorted: 0 };
  if (!engineChat) return { error: 'Модель не подключена' };
  const names = data.categories.map((c) => c.name);
  const list = uncategorized.slice(0, 120).map((b, i) => `${i + 1}. ${b.title || b.name}${b.author ? ' — ' + b.author : ''}`).join('\n');
  const prompt = `Распредели книги по категориям. Категории: ${JSON.stringify(names)}.\nКниги:\n${list}\n\nВерни строго JSON-объект вида {"номер книги": "название категории"} только для книг, которые уверенно подходят под одну из категорий. Без пояснений.`;
  try {
    let out = String(await engineChat([{ role: 'system', content: 'Ты сортируешь книги по категориям. Отвечай только валидным JSON.' }, { role: 'user', content: prompt }], { temperature: 0.2, maxTokens: 2000 }) || '');
    const m = /\{[\s\S]*\}/.exec(out); if (!m) return { error: 'Модель вернула не JSON' };
    let map; try { map = JSON.parse(m[0]); } catch { return { error: 'Не удалось разобрать ответ модели' }; }
    let sorted = 0;
    for (const [num, catName] of Object.entries(map || {})) {
      const idx = parseInt(num, 10) - 1;
      const b = uncategorized[idx];
      if (!b) continue;
      const cat = data.categories.find((c) => String(c.name).toLowerCase() === String(catName || '').trim().toLowerCase());
      if (!cat) continue;
      const r = store.categoriesAddBook(cat.id, b.path);
      if (r.ok) sorted++;
    }
    return { ok: true, sorted };
  } catch (e) { return { error: e.message || String(e) }; }
}

async function aiRecommendations(store, engineChat, count) {
  const n = Math.max(1, Math.min(20, Number(count) || 8));
  if (!engineChat) return { items: [] };
  const books = store.listBooks();
  if (!books.length) return { items: [] };
  const pref = store.recommendationsBooks(30);
  const readKeys = new Set(store.readBookmarks('read').map((b) => String(b.doc_id || '').toLowerCase()));
  const candidates = books.filter((b) => !readKeys.has(String(b.path).toLowerCase())).slice(0, 120);
  if (!candidates.length) return { items: [] };
  const list = candidates.map((b, i) => `${i + 1}. id=${b.path} | ${b.title || b.name}${b.author ? ' — ' + b.author : ''}${(b.genres || []).length ? ' [' + (b.genres || []).join(', ') + ']' : ''}`).join('\n');
  const prefText = (pref.genres.length ? 'Любимые жанры: ' + pref.genres.slice(0, 6).map((x) => x[0]).join(', ') + '. ' : '') + (pref.authors.length ? 'Любимые авторы: ' + pref.authors.slice(0, 5).map((x) => x[0]).join(', ') + '.' : '');
  const prompt = `${prefText ? prefText + '\n' : ''}Выбери до ${n} наиболее интересных книг из списка (верни их id).\n${list}\n\nОтветь строго JSON-массив id, например ["id1","id2"]. Без пояснений.`;
  try {
    const out = String(await engineChat([{ role: 'system', content: 'Ты рекомендуешь книги. Отвечай только JSON-массивом id.' }, { role: 'user', content: prompt }], { temperature: 0.4, maxTokens: 1200 }) || '');
    const m = /\[[\s\S]*?\]/.exec(out); let ids = [];
    if (m) { try { const arr = JSON.parse(m[0]); if (Array.isArray(arr)) ids = arr.map(String); } catch { /* */ } }
    const byPath = new Map(candidates.map((b) => [String(b.path), b]));
    const items = [];
    const seen = new Set();
    for (const id of ids) {
      const b = byPath.get(id) || candidates.find((x) => x.path.endsWith(id) || id.endsWith(x.name));
      if (b && !seen.has(b.path)) { seen.add(b.path); items.push(b); }
      if (items.length >= n) break;
    }
    return { items, based_on: pref.based_on || '' };
  } catch { return { items: [] }; }
}

/**
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 * @param {URL} url
 * @param {object} ctx — контекст профиля INFINITY-AGENT
 * @param {{ store?: import('./books').BooksStore, engineChat?: Function, booksStoreFor?: Function }} deps
 */
async function handleBooksApi(req, res, url, ctx, deps = {}) {
  const pathname = url.pathname;
  const q = (k, d = '') => { const v = url.searchParams.get(k); return v === null ? d : v; };
  const method = String(req.method || 'GET').toUpperCase();
  const engineChat = typeof deps.engineChat === 'function' ? deps.engineChat : null;
  const getStore = () => deps.store || (typeof deps.booksStoreFor === 'function' ? deps.booksStoreFor(ctx) : null);
  try {
    /* ── /api/config (совместимость для страницы книг) ── */
    if (pathname === '/api/config' && method === 'GET') {
      sendJson(res, 200, { ok: true, config: { stats: { ai_recommendations: false } } });
      return true;
    }

    /* ── Коллекция Flibusta в INFINITY-AGENT не подключена ── */
    if (pathname.startsWith('/api/collection/')) {
      if (pathname === '/api/collection/genres' && method === 'GET') { sendJson(res, 200, []); return true; }
      if (pathname === '/api/collection/authors' && method === 'GET') { sendJson(res, 200, { authors: [], total: 0, page: 1, pages: 0 }); return true; }
      if (pathname === '/api/collection/series' && method === 'GET') { sendJson(res, 200, { series: [], total: 0, page: 1, pages: 0 }); return true; }
      if (pathname === '/api/collection/books' && method === 'GET') { sendJson(res, 200, { books: [], total: 0, page: 1, pages: 0 }); return true; }
      if (pathname === '/api/collection/book/mark-has-images' && method === 'POST') { sendJson(res, 200, { ok: true }); return true; }
      if (method === 'POST') await readJson(req);
      sendJson(res, 200, { ok: false, error: 'Коллекция Flibusta не подключена в INFINITY-AGENT' });
      return true;
    }

    const store = getStore();
    if (!store) { sendJson(res, 503, { error: 'Модуль книг не инициализирован' }); return true; }

    /* ── список книг / поиск ── */
    if (pathname === '/api/books' && method === 'GET') {
      sendJson(res, 200, store.listBooks());
      return true;
    }
    if (pathname === '/api/books/search' && method === 'GET') {
      const query = String(q('q')).trim().toLowerCase();
      const books = store.listBooks();
      const results = [];
      if (query) {
        for (const b of books) {
          let type = '';
          if (String(b.title || '').toLowerCase().includes(query)) type = 'title';
          else if (String(b.author || '').toLowerCase().includes(query)) type = 'author';
          if (type) results.push({ file: b.rel_path || b.name, title: b.title, author: b.author, preview: b.title, type: 'book', match_type: type, book_path: b.path, format: b.format });
        }
        if (results.length < 20) {
          for (const b of books.slice(0, 15)) {
            if (results.some((r) => r.book_path === b.path)) continue;
            const data = store.readBook(b.path);
            const text = data.full_text || '';
            const idx = text.toLowerCase().indexOf(query);
            if (idx >= 0) results.push({ file: b.rel_path || b.name, title: b.title, author: b.author, preview: text.slice(Math.max(0, idx - 80), idx + 160).trim(), type: 'book', match_type: 'content', book_path: b.path, format: b.format });
          }
        }
      }
      sendJson(res, 200, { results });
      return true;
    }

    /* ── загрузка книги ── */
    if (pathname === '/api/books/upload' && method === 'POST') {
      const ctype = String(req.headers['content-type'] || '');
      const raw = await readRaw(req, 300 * 1024 * 1024);
      if (!raw.length) { sendJson(res, 400, { error: 'Пустой запрос' }); return true; }
      const mp = parseMultipart(raw, ctype);
      const file = mp && mp.files && (mp.files.file || Object.values(mp.files)[0]);
      if (!file) { sendJson(res, 400, { error: 'Файл не передан' }); return true; }
      const r = store.uploadBook(file.filename, file.content);
      sendJson(res, r.ok ? 200 : 400, r);
      return true;
    }

    /* ── чтение книги ── */
    if (pathname === '/api/books/read' && method === 'GET') {
      const fp = q('f');
      if (!fp) { sendJson(res, 200, { error: 'Не указан файл книги' }); return true; }
      const chRaw = q('ch');
      const ch = chRaw === '' ? null : Math.floor(Number(chRaw));
      sendJson(res, 200, store.readBook(fp, Number.isFinite(ch) ? ch : null));
      return true;
    }
    if (pathname === '/api/books/image' && method === 'GET') {
      const r = store.extractImage(q('f'), q('img'));
      if (!r) { sendJson(res, 404, { error: 'Изображение не найдено' }); return true; }
      serveBytes(res, r.data, r.mime, 'private, max-age=86400');
      return true;
    }
    if (pathname === '/api/books/cover' && method === 'GET') {
      const fp = q('f');
      if (!fp) { sendJson(res, 404, { error: 'no file' }); return true; }
      const r = store.getCover(fp);
      if (!r) { sendJson(res, 404, { error: 'cover not found' }); return true; }
      serveBytes(res, r.data, r.mime, 'private, max-age=3600');
      return true;
    }
    if (pathname === '/api/books/stream' && (method === 'GET' || method === 'HEAD')) {
      const abs = store.resolveBookPath(q('f'));
      if (!abs) { sendJson(res, 404, { error: 'Файл не найден или доступ запрещён' }); return true; }
      serveFileRange(req, res, abs, mimeForBookFile(abs));
      return true;
    }

    /* ── прогресс чтения ── */
    if (pathname === '/api/books/progress' && method === 'GET') {
      const abs = store.resolveBookPath(q('f'));
      sendJson(res, 200, abs ? store.getProgress(abs) : {});
      return true;
    }
    if (pathname === '/api/books/save-progress' && method === 'POST') {
      const b = await readJson(req);
      const abs = store.resolveBookPath(b.path || b.f || '');
      if (!abs) { sendJson(res, 403, { error: 'Книга не найдена или доступ запрещён' }); return true; }
      sendJson(res, 200, store.setProgress(abs, b.chapter, b.scroll));
      return true;
    }

    /* ── аудиокниги ── */
    if (pathname === '/api/books/audio/info' && method === 'GET') {
      const fp = q('f');
      const abs = store.resolveBookPath(fp);
      if (!abs) { sendJson(res, 200, { error: 'Аудиокнига не найдена или доступ запрещён' }); return true; }
      sendJson(res, 200, store.audioInfo(abs));
      return true;
    }
    if (pathname === '/api/books/audio/progress') {
      if (method === 'GET') { sendJson(res, 200, store.getAudioProgress(q('f'))); return true; }
      if (method === 'POST') {
        const b = await readJson(req);
        const abs = store.resolveBookPath(b.path || b.f || '');
        if (!abs) { sendJson(res, 403, { error: 'Книга не найдена или доступ запрещён' }); return true; }
        sendJson(res, 200, store.setAudioProgress(abs, b.position, b.duration, b.finished));
        return true;
      }
    }

    /* ── комиксы / манга ── */
    if (pathname === '/api/books/comic/pages' && method === 'GET') {
      const r = store.comicPages(q('f'));
      sendJson(res, r.error ? 400 : 200, r);
      return true;
    }
    if (pathname === '/api/books/comic/page' && method === 'GET') {
      const r = store.readComicPage(q('f'), q('i', '0'));
      if (r.error) { sendJson(res, r.status || 404, { error: r.error }); return true; }
      serveBytes(res, r.data, r.mime, 'private, max-age=3600');
      return true;
    }

    /* ── метаданные (sidecar) ── */
    if (pathname === '/api/books/meta' && method === 'GET') {
      const fp = q('f');
      if (!fp) { sendJson(res, 400, { error: 'Не указан файл' }); return true; }
      const base = bookToMetaBase(store, fp);
      if (!base) { sendJson(res, 403, { error: 'Forbidden' }); return true; }
      sendJson(res, 200, { ok: true, editable: [...EDITABLE_FIELDS], ...base });
      return true;
    }
    if (pathname === '/api/books/meta/set' && method === 'POST') {
      const b = await readJson(req);
      const abs = store.resolveBookPath(b.path || b.f || '');
      if (!abs) { sendJson(res, 403, { error: 'Forbidden' }); return true; }
      const rawFields = b.fields && typeof b.fields === 'object' ? b.fields : {};
      const norm = store.normalizeFields(rawFields);
      if (!Object.keys(norm).length) { sendJson(res, 400, { error: 'Нет полей для сохранения' }); return true; }
      const saved = store.setMeta(abs, norm);
      const base = bookToMetaBase(store, abs) || store.metaPayload(abs, {});
      sendJson(res, 200, { ok: true, meta: saved || {}, book: base });
      return true;
    }
    if (pathname === '/api/books/meta/reset' && method === 'POST') {
      const b = await readJson(req);
      const abs = store.resolveBookPath(b.path || b.f || '');
      if (!abs) { sendJson(res, 403, { error: 'Forbidden' }); return true; }
      store.resetMeta(abs);
      const base = bookToMetaBase(store, abs) || store.metaPayload(abs, {});
      sendJson(res, 200, { ok: true, book: base });
      return true;
    }

    /* ── обложки: загрузка/сброс/создание/установка ── */
    if (pathname === '/api/books/cover/upload' && method === 'POST') {
      const ctype = String(req.headers['content-type'] || '');
      const raw = await readRaw(req, 20 * 1024 * 1024);
      let fp = '', blob = Buffer.alloc(0), ext = '.jpg';
      if (/multipart\/form-data/i.test(ctype)) {
        const mp = parseMultipart(raw, ctype);
        const fields = (mp && mp.fields) || {}, files = (mp && mp.files) || {};
        fp = fields.path || fields.f || '';
        const f = files.file || files.image || Object.values(files)[0];
        if (f) { blob = f.content; ext = path.extname(String(f.filename || '')).toLowerCase() || '.jpg'; }
      } else {
        let b = {}; try { b = JSON.parse(raw.toString('utf8') || '{}'); } catch { b = {}; }
        fp = String(b.path || b.f || '');
        const b64 = String(b.data || b.base64 || b.image || '');
        if (b64) {
          let rawB64 = b64;
          if (b64.startsWith('data:') && b64.includes(',')) { const head = b64.split(',')[0]; rawB64 = b64.slice(b64.indexOf(',') + 1); const mm = /data:image\/([a-z0-9.+-]+)/i.exec(head); if (mm) ext = '.' + mm[1].replace('jpeg', 'jpg').split('+')[0]; }
          blob = Buffer.from(rawB64, 'base64');
        } else if (b.png_path) {
          const p = store.resolvePreview(b.png_path) || (fs.existsSync(b.png_path) ? b.png_path : null);
          if (p) { blob = fs.readFileSync(p); ext = path.extname(p).toLowerCase() || '.jpg'; }
        }
      }
      if (!fp) { sendJson(res, 400, { error: 'Не указан файл книги' }); return true; }
      const abs = store.resolveBookPath(fp);
      if (!abs) { sendJson(res, 403, { error: 'Forbidden' }); return true; }
      if (!blob.length) { sendJson(res, 400, { error: 'Пустая обложка' }); return true; }
      try {
        const mime = sniffImageMime(blob);
        if (mime === 'application/octet-stream') { sendJson(res, 400, { error: 'Файл не является изображением' }); return true; }
        const out = store.setCover(abs, blob, ext || '.jpg');
        sendJson(res, 200, { ok: true, cover_path: out, cover_url: '/api/books/cover?f=' + encodeURIComponent(abs) });
      } catch (e) { sendJson(res, 500, { error: e.message || String(e) }); }
      return true;
    }
    if (pathname === '/api/books/cover/reset' && method === 'POST') {
      const b = await readJson(req);
      const abs = store.resolveBookPath(b.path || b.f || '');
      if (!abs) { sendJson(res, 403, { error: 'Forbidden' }); return true; }
      store.removeCover(abs);
      sendJson(res, 200, { ok: true });
      return true;
    }
    if (pathname === '/api/books/cover/remove' && method === 'POST') {
      const b = await readJson(req);
      const abs = store.resolveBookPath(b.path || b.f || '');
      if (!abs) { sendJson(res, 403, { error: 'Forbidden' }); return true; }
      store.removeCover(abs);
      sendJson(res, 200, { ok: true });
      return true;
    }
    if (pathname === '/api/books/cover/create' && method === 'POST') {
      const b = await readJson(req);
      const r = await store.createCoverPreview({ mode: b.mode || 'gen', title: b.title, author: b.author, theme: b.theme, fmt: b.fmt, isbn: b.isbn });
      sendJson(res, r.error ? 400 : 200, r);
      return true;
    }
    if (pathname === '/api/books/cover/preview' && method === 'GET') {
      const p = store.resolvePreview(q('p'));
      if (!p) { sendJson(res, 404, { error: 'not allowed' }); return true; }
      try { const data = fs.readFileSync(p); serveBytes(res, data, sniffImageMime(data), 'no-cache'); }
      catch { sendJson(res, 404, { error: 'not found' }); }
      return true;
    }
    if (pathname === '/api/books/cover/set' && method === 'POST') {
      const b = await readJson(req);
      const r = store.setCoverFromPreview(b.path, b.png_path);
      sendJson(res, r.error ? 400 : 200, r);
      return true;
    }

    /* ── Calibre-совместимые метаданные / правка / конвертация ── */
    if (pathname === '/api/books/calibry' && method === 'GET') {
      sendJson(res, 200, store.calibryStatus());
      return true;
    }
    if (pathname === '/api/books/metadata/get' && method === 'POST') {
      const b = await readJson(req);
      const r = store.metadataGetLegacy(b.path || b.f || '');
      sendJson(res, r.error ? 400 : 200, r);
      return true;
    }
    if (pathname === '/api/books/metadata/set' && method === 'POST') {
      const b = await readJson(req);
      if (!b.path && !b.f) { sendJson(res, 400, { error: 'path обязателен' }); return true; }
      if (!store.resolveBookPath(b.path || b.f)) { sendJson(res, 403, { error: 'Forbidden' }); return true; }
      const r = store.metadataSetLegacy(b.path || b.f, b.fields || {});
      sendJson(res, r.error ? 400 : 200, r);
      return true;
    }
    if (pathname === '/api/books/fetch-metadata' && method === 'POST') {
      const b = await readJson(req);
      const r = await store.fetchMetadataOnline({ title: b.title, authors: b.authors, isbn: b.isbn });
      sendJson(res, r.error ? 404 : 200, r);
      return true;
    }
    if (pathname === '/api/books/convert' && method === 'POST') {
      const b = await readJson(req);
      if (!b.path) { sendJson(res, 400, { error: 'path обязателен' }); return true; }
      const r = store.convertBook(b.path, b.format, !!b.save);
      sendJson(res, r.error ? 400 : 200, r);
      return true;
    }
    if (pathname === '/api/books/polish' && method === 'POST') {
      await readJson(req);
      sendJson(res, 200, { error: 'Полировка Calibre недоступна в INFINITY-AGENT (нет внешнего Calibre). Метаданные и обложки можно менять во встроенных редакторах.' });
      return true;
    }
    if (pathname === '/api/books/edit' && method === 'GET') {
      const fp = q('f');
      if (!fp) { sendJson(res, 400, { error: 'path обязателен' }); return true; }
      if (!store.resolveBookPath(fp)) { sendJson(res, 403, { error: 'Forbidden' }); return true; }
      const r = store.readSource(fp, q('part') || null);
      sendJson(res, r.error ? 400 : 200, r);
      return true;
    }
    if (pathname === '/api/books/edit' && method === 'POST') {
      const b = await readJson(req);
      if (!b.path) { sendJson(res, 400, { error: 'path обязателен' }); return true; }
      const r = store.writeSource(b.path, b.text, b.part || null);
      sendJson(res, r.error ? 400 : 200, r);
      return true;
    }

    /* ── вопрос ИИ по книге ── */
    if (pathname === '/api/books/ask' && method === 'POST') {
      const b = await readJson(req);
      const r = await askBook(store, engineChat, b);
      if (r.error && !r.answer) sendJson(res, 400, r); else sendJson(res, 200, r);
      return true;
    }

    /* ── папки книг ── */
    if (pathname === '/api/book-folders' && method === 'GET') {
      const id = q('id');
      if (id) { const r = store.foldersGet(id); sendJson(res, r.error ? 404 : 200, r); }
      else sendJson(res, 200, store.foldersList());
      return true;
    }
    if (pathname === '/api/book-folders/create' && method === 'POST') {
      const b = await readJson(req); sendJson(res, 200, store.foldersCreate(b.name, b.parent_id || null, b.icon));
      return true;
    }
    if (pathname === '/api/book-folders/rename' && method === 'POST') {
      const b = await readJson(req); sendJson(res, 200, store.foldersRename(b.id, b.name));
      return true;
    }
    if (pathname === '/api/book-folders/move' && method === 'POST') {
      const b = await readJson(req); sendJson(res, 200, store.foldersMove(b.id, b.parent_id || null));
      return true;
    }
    if (pathname === '/api/book-folders/delete' && method === 'POST') {
      const b = await readJson(req); sendJson(res, 200, store.foldersDelete(b.id));
      return true;
    }
    if (pathname === '/api/book-folders/add-book' && method === 'POST') {
      const b = await readJson(req); sendJson(res, 200, store.foldersAddBook(b.folder_id, b.book_path));
      return true;
    }
    if (pathname === '/api/book-folders/remove-book' && method === 'POST') {
      const b = await readJson(req); sendJson(res, 200, store.foldersRemoveBook(b.folder_id, b.book_path));
      return true;
    }

    /* ── категории книг ── */
    if (pathname === '/api/book-categories' && method === 'GET') { sendJson(res, 200, store.categoriesList()); return true; }
    if (pathname === '/api/book-categories/create' && method === 'POST') {
      const b = await readJson(req); sendJson(res, 200, store.categoriesCreate(b.name, b.icon));
      return true;
    }
    if (pathname === '/api/book-categories/rename' && method === 'POST') {
      const b = await readJson(req); sendJson(res, 200, store.categoriesRename(b.id, b.name));
      return true;
    }
    if (pathname === '/api/book-categories/delete' && method === 'POST') {
      const b = await readJson(req); sendJson(res, 200, store.categoriesDelete(b.id));
      return true;
    }
    if (pathname === '/api/book-categories/add-book' && method === 'POST') {
      const b = await readJson(req); sendJson(res, 200, store.categoriesAddBook(b.cat_id, b.book_path));
      return true;
    }
    if (pathname === '/api/book-categories/remove-book' && method === 'POST') {
      const b = await readJson(req); sendJson(res, 200, store.categoriesRemoveBook(b.cat_id, b.book_path));
      return true;
    }
    if (pathname === '/api/book-categories/reorder' && method === 'POST') {
      const b = await readJson(req); sendJson(res, 200, store.categoriesReorder(b.cat_id, b.book_path, b.new_position));
      return true;
    }
    if (pathname === '/api/book-categories/ai-sort' && method === 'POST') {
      const r = await aiSortCategories(store, engineChat);
      // Поддержка структуры ответа страницы: d.ok + d.sorted или d.error
      if (r.error) sendJson(res, 200, { ok: false, error: r.error });
      else sendJson(res, 200, { ok: true, ...r });
      return true;
    }

    /* ── достижения ── */
    if (pathname === '/api/achievements' && method === 'GET') { sendJson(res, 200, { achievements: store.achievementsList() }); return true; }
    if (pathname === '/api/achievements/unlocked' && method === 'GET') { sendJson(res, 200, { achievements: store.achievementsList().filter((a) => a.unlocked) }); return true; }
    if (pathname === '/api/achievements/stats' && method === 'GET') {
      const all = store.achievementsList();
      sendJson(res, 200, { total: all.length, unlocked: all.filter((a) => a.unlocked).length });
      return true;
    }
    if (pathname === '/api/achievements/check' && method === 'POST') { await readJson(req); sendJson(res, 200, store.achievementsCheck()); return true; }
    if (pathname === '/api/achievements/reset' && method === 'POST') { await readJson(req); sendJson(res, 200, { ok: true }); store.achievementsReset(); return true; }

    /* ── статистика и рекомендации ── */
    if (pathname === '/api/stats/track' && method === 'POST') {
      const b = await readJson(req);
      if (/^books?$/i.test(String(b.module || ''))) store.recordStat(b);
      sendJson(res, 200, { ok: true });
      return true;
    }
    if (pathname === '/api/stats/recommendations/books' && method === 'GET') {
      sendJson(res, 200, store.recommendationsBooks(Number(q('days', '30')) || 30));
      return true;
    }
    if (pathname === '/api/stats/recommendations/concrete' && method === 'GET') {
      sendJson(res, 200, store.recommendationsConcrete(Number(q('limit', '15')) || 15));
      return true;
    }
    if (pathname === '/api/stats/recommendations/ai' && method === 'GET') {
      sendJson(res, 200, await aiRecommendations(store, engineChat, q('count', '8')));
      return true;
    }

    sendJson(res, 404, { error: 'Неизвестный маршрут книг: ' + pathname });
    return true;
  } catch (e) {
    try { sendJson(res, 500, { error: e.message || String(e) }); } catch { try { res.end(); } catch { /* */ } }
    return true;
  }
}

module.exports = { isBooksApiPath, handleBooksApi, parseMultipart };
