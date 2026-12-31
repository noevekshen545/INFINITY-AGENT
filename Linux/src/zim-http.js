'use strict';
/**
 * HTTP-адаптер ZIM-читателя INFINITY-AGENT (совместимый с API ZIM из InfinitySearch).
 *
 * Маршруты:
 *   /api/zim/files, /api/zim/entry, /api/zim/list, /api/zim/search, /api/zim/random, /api/zim/stream
 *   /api/ask-stream (SSE), /api/bookmarks (GET), /api/bookmarks/add|remove|read,
 *   /api/stats/track, /api/tts/voices, /api/tts, /api/tts/install-*
 *
 * Параметр f — id ZIM-файла в «Библиотеке» текущего профиля (INFINITY-AGENT),
 * p — путь записи ZIM (namespace/url), в т.ч. ссылки MediaWiki (/wiki/…, ./…).
 */
const fs = require('fs');
const path = require('path');
const { getZimArchive, isHtmlMime } = require('./zim-reader');

function isZimApiPath(pathname) {
  return pathname === '/api/zim/files' || pathname.startsWith('/api/zim/') ||
    pathname === '/api/ask-stream' ||
    pathname === '/api/bookmarks' || pathname.startsWith('/api/bookmarks/') ||
    pathname === '/api/stats/track' ||
    pathname === '/api/tts/voices' || pathname === '/api/tts' || pathname.startsWith('/api/tts/install-');
}

function sendJson(res, status, obj) {
  try {
    const buf = Buffer.from(JSON.stringify(obj === undefined ? null : obj), 'utf8');
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': buf.length });
    res.end(buf);
  } catch { try { res.end(); } catch { /* */ } }
}

function readRaw(req, limit = 1024 * 1024) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0, done = false;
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
  const raw = await readRaw(req);
  if (!raw.length) return {};
  try { const j = JSON.parse(raw.toString('utf8')); return j && typeof j === 'object' ? j : {}; } catch { return {}; }
}

function zimSourceFor(ctx, f) {
  const lib = ctx && ctx.library;
  const id = String(f || '').trim();
  if (!lib || !id) return null;
  const entry = (lib.entries || []).find((e) => e && (e.id === id || e.name === id));
  if (!entry || String(entry.ext || '').toLowerCase() !== 'zim') return null;
  let file = '';
  try {
    const stored = path.join(lib.filesDir || '', `${entry.id}.${entry.ext}`);
    if (fs.statSync(stored).isFile()) file = stored;
  } catch { /* */ }
  if (!file && entry.sourcePath) {
    try { if (fs.statSync(entry.sourcePath).isFile()) file = entry.sourcePath; } catch { /* */ }
  }
  if (!file) return null;
  return { lib, entry, file };
}

function decodeText(blob, mime) {
  const mm = /charset=([\w-]+)/i.exec(String(mime || ''));
  const cs = mm ? mm[1].toLowerCase().replace(/[^a-z0-9]/g, '') : '';
  if (cs && cs !== 'utf8' && (cs === 'iso88591' || cs === 'latin1' || cs === 'windows1252' || cs === 'cp1252')) {
    return blob.toString('latin1');
  }
  return blob.toString('utf8');
}

function canonical(archive, rawPath) {
  const ent = archive.findEntry(rawPath);
  if (!ent) return null;
  let canon = null;
  try { canon = archive.resolveEntry(ent); } catch { canon = null; }
  return { raw: ent, canon: canon || ent };
}

function entryPath(e) {
  return `${e.namespace}/${e.url}`;
}

/* ───────────── закладки (JSON в data профиля) ───────────── */
function bookmarksFile(ctx) {
  return path.join(ctx.dataDir || path.join(ctx.root || '.', 'data'), 'zim-bookmarks.json');
}
function loadBookmarks(ctx) {
  try {
    const d = JSON.parse(fs.readFileSync(bookmarksFile(ctx), 'utf8'));
    return Array.isArray(d && d.bookmarks) ? d.bookmarks : [];
  } catch { return []; }
}
function saveBookmarks(ctx, list) {
  const f = bookmarksFile(ctx);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ bookmarks: list }, null, 2), 'utf8');
  fs.renameSync(tmp, f);
}

/* ───────────── /api/ask-stream ───────────── */
function askMessages(question, article) {
  const messages = [{
    role: 'system',
    content: 'Ты — встроенный ИИ-помощник INFINITY-AGENT по чтению книг и статей (ZIM). Отвечай по делу, кратко, на языке пользователя. Если передан текст статьи — опирайся на него. Не вызывай инструменты.',
  }];
  messages.push({ role: 'user', content: (article ? 'Текст статьи:\n' + article + '\n\n' : '') + 'Запрос: ' + question });
  return messages;
}

/**
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 * @param {URL} url
 * @param {object} ctx — контекст профиля INFINITY-AGENT
 * @param {{ engineChat?: Function }} deps
 */
async function handleZimApi(req, res, url, ctx, deps = {}) {
  const pathname = url.pathname;
  const q = (k, d = '') => { const v = url.searchParams.get(k); return v === null ? d : v; };
  const method = String(req.method || 'GET').toUpperCase();
  const engineChat = typeof deps.engineChat === 'function' ? deps.engineChat : null;
  try {
    /* ── ZIM ── */
    if (pathname === '/api/zim/files' && method === 'GET') {
      const lib = (ctx && ctx.library) || null;
      const files = (lib ? lib.entries : []).filter((e) => e && String(e.ext || '').toLowerCase() === 'zim').map((e) => ({
        id: e.id, name: e.name, title: String(e.name || '').replace(/\.zim$/i, ''), size: e.size || 0, count: e.articles || e.chunks || null,
      }));
      sendJson(res, 200, { ok: true, files, items: files });
      return true;
    }
    if (pathname === '/api/zim/entry' && method === 'GET') {
      const src = zimSourceFor(ctx, q('f'));
      if (!src) { sendJson(res, 200, { error: 'ZIM-файл не найден в библиотеке профиля' }); return true; }
      let archive;
      try { archive = getZimArchive(src.file); } catch (e) { sendJson(res, 200, { error: 'Не удалось открыть ZIM: ' + (e.message || e) }); return true; }
      const found = canonical(archive, q('p'));
      if (!found) { sendJson(res, 200, { error: 'Статья не найдена в ZIM: ' + q('p') }); return true; }
      const canon = found.canon;
      const mime = String(canon.mime || 'text/html');
      let content = '';
      try {
        const blob = archive.readBlob(canon);
        if (isHtmlMime(mime) || /^(text\/|application\/(json|xml|javascript|xhtml))/i.test(mime)) content = decodeText(blob, mime);
      } catch (e) { sendJson(res, 200, { error: 'Не удалось прочитать запись ZIM: ' + (e.message || e) }); return true; }
      sendJson(res, 200, {
        ok: true, path: entryPath(canon), title: canon.title || canon.url || entryPath(canon), content,
        mimetype: mime, is_redirect: !!found.raw.redirect, namespace: canon.namespace, url: canon.url,
      });
      return true;
    }
    if (pathname === '/api/zim/list' && method === 'GET') {
      const src = zimSourceFor(ctx, q('f'));
      if (!src) { sendJson(res, 200, { error: 'ZIM-файл не найден в библиотеке профиля', items: [], total: 0, pages: 0, page: 1 }); return true; }
      let archive;
      try { archive = getZimArchive(src.file); } catch (e) { sendJson(res, 200, { error: e.message || String(e), items: [], total: 0, pages: 0, page: 1 }); return true; }
      const page = Math.max(1, Math.floor(Number(q('page', '1')) || 1));
      const per = Math.min(Math.max(Math.floor(Number(q('n', '50')) || 50), 5), 200);
      const data = archive.listArticles({ offset: (page - 1) * per, limit: per });
      const items = data.items.map((a, i) => ({ path: a.path, title: a.title, ns: a.ns, url: a.url, index: data.offset + i + 1 }));
      sendJson(res, 200, { ok: true, items, total: data.total, page, per_page: per, pages: Math.max(1, Math.ceil(data.total / per)) });
      return true;
    }
    if (pathname === '/api/zim/search' && method === 'GET') {
      const src = zimSourceFor(ctx, q('f'));
      if (!src) { sendJson(res, 200, { error: 'ZIM-файл не найден в библиотеке профиля', items: [], total: 0, page: 1, pages: 0 }); return true; }
      const query = String(q('q')).trim();
      if (!query) { sendJson(res, 200, { ok: true, items: [], total: 0, page: 1, per_page: 20, pages: 0 }); return true; }
      let archive;
      try { archive = getZimArchive(src.file); } catch (e) { sendJson(res, 200, { error: e.message || String(e), items: [], total: 0, page: 1, pages: 0 }); return true; }
      const page = Math.max(1, Math.floor(Number(q('p', '1')) || 1));
      const per = 20;
      const budget = Number(q('budget')) || undefined;
      const detailed = archive.searchArticlesDetailed(query, {
        limit: 300, timeBudgetMs: budget, exact: q('exact') === '1', regex: q('regex') === '1',
      });
      const all = detailed.items;
      const start = (page - 1) * per;
      const items = all.slice(start, start + per).map((r) => ({
        path: r.path, title: r.title, snippet: r.snippet || '', snippets: r.snippets || [], score: r.score, matched: r.matched || [],
        titleMatch: !!r.titleMatch, ordinal: r.ordinal || null,
      }));
      sendJson(res, 200, {
        ok: true, items, total: all.length, page, per_page: per, pages: Math.max(1, Math.ceil(all.length / per)),
        totalTitleMatches: detailed.totalTitleMatches, scanned: detailed.scanned, truncatedByBudget: detailed.truncatedByBudget,
      });
      return true;
    }
    if (pathname === '/api/zim/random' && method === 'GET') {
      const src = zimSourceFor(ctx, q('f'));
      if (!src) { sendJson(res, 200, { error: 'ZIM-файл не найден в библиотеке профиля' }); return true; }
      let archive;
      try { archive = getZimArchive(src.file); } catch (e) { sendJson(res, 200, { error: e.message || String(e) }); return true; }
      const a = archive.randomArticle();
      if (!a) { sendJson(res, 200, { error: 'В архиве нет статей' }); return true; }
      sendJson(res, 200, { ok: true, path: a.path, title: a.title });
      return true;
    }
    if (pathname === '/api/zim/stream' && (method === 'GET' || method === 'HEAD')) {
      const src = zimSourceFor(ctx, q('f'));
      if (!src) return sendJson(res, 404, { error: 'ZIM-файл не найден' }), true;
      let archive, found;
      try { archive = getZimArchive(src.file); found = canonical(archive, q('p')); } catch { found = null; }
      if (!found) return sendJson(res, 404, { error: 'Ресурс не найден в ZIM' }), true;
      const canon = found.canon;
      let blob;
      try { blob = archive.readBlob(canon); } catch (e) { return sendJson(res, 500, { error: e.message || String(e) }), true; }
      const mime = String(canon.mime || 'application/octet-stream');
      const total = blob.length;
      const baseHeaders = {
        'Content-Type': /html/i.test(mime) ? 'text/plain; charset=utf-8' : mime,
        'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff',
      };
      const range = req.headers.range;
      if (range) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
        if (m && (m[1] !== '' || m[2] !== '')) {
          let start, end;
          if (m[1] === '') { const suffix = Number(m[2]); start = Math.max(0, total - suffix); end = total - 1; }
          else { start = Number(m[1]); end = m[2] === '' ? total - 1 : Math.min(Number(m[2]), total - 1); }
          if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
            res.writeHead(416, { 'Content-Range': `bytes */${total}` }); res.end(); return true;
          }
          const chunk = blob.subarray(start, end + 1);
          res.writeHead(206, { ...baseHeaders, 'Content-Range': `bytes ${start}-${end}/${total}`, 'Content-Length': chunk.length });
          res.end(method === 'HEAD' ? undefined : chunk);
          return true;
        }
      }
      res.writeHead(200, { ...baseHeaders, 'Content-Length': total });
      res.end(method === 'HEAD' ? undefined : blob);
      return true;
    }
    if (pathname === '/api/zim/unknown') { sendJson(res, 404, { error: 'Неизвестный маршрут ZIM' }); return true; }

    /* ── закладки ── */
    if (pathname === '/api/bookmarks' && method === 'GET') {
      let list = loadBookmarks(ctx);
      const type = String(q('type')).trim();
      if (type) list = list.filter((b) => String(b.type || 'bookmark') === type || (type === 'bookmark' && !b.type));
      list.sort((a, b) => (Number(b.time) || 0) - (Number(a.time) || 0));
      sendJson(res, 200, { ok: true, bookmarks: list });
      return true;
    }
    if (pathname === '/api/bookmarks/add' && method === 'POST') {
      const b = await readJson(req);
      const docId = String(b.doc_id || '').trim();
      if (!docId) { sendJson(res, 400, { ok: false, error: 'Не указан doc_id' }); return true; }
      const list = loadBookmarks(ctx);
      const item = {
        doc_id: docId, title: String(b.title || ''), source: String(b.source || 'zim'),
        preview: String(b.preview || ''), url: String(b.url || ''), type: String(b.type || 'bookmark'),
        time: Math.floor(Date.now() / 1000),
      };
      const idx = list.findIndex((x) => String(x.doc_id) === docId && String(x.type || 'bookmark') === item.type);
      if (idx >= 0) { item.time = list[idx].time || item.time; list[idx] = item; } else list.unshift(item);
      saveBookmarks(ctx, list);
      sendJson(res, 200, { ok: true, bookmark: item });
      return true;
    }
    if (pathname === '/api/bookmarks/remove' && method === 'POST') {
      const b = await readJson(req);
      const docId = String(b.doc_id || '').trim();
      const type = String(b.type || 'bookmark');
      const list = loadBookmarks(ctx);
      const rest = list.filter((x) => !(String(x.doc_id) === docId && String(x.type || 'bookmark') === type));
      saveBookmarks(ctx, rest);
      sendJson(res, 200, { ok: true, removed: list.length - rest.length });
      return true;
    }
    if (pathname === '/api/bookmarks/read' && method === 'POST') {
      await readJson(req);
      sendJson(res, 200, { ok: true });
      return true;
    }

    /* ── статистика / TTS (совместимость с страницей ZIM-читателя) ── */
    if (pathname === '/api/stats/track' && method === 'POST') {
      await readJson(req);
      sendJson(res, 200, { ok: true });
      return true;
    }
    if (pathname === '/api/tts/voices' && method === 'GET') {
      sendJson(res, 200, { ok: true, silero: { speakers: [], version: '' }, piper: { voices: [] }, melo: { speakers: [], version: '' } });
      return true;
    }
    if (pathname === '/api/tts' && method === 'GET') {
      sendJson(res, 200, { ok: false, error: 'Серверный TTS не установлен — используется голос браузера', fallback: true });
      return true;
    }
    if (pathname.startsWith('/api/tts/install-') && method === 'POST') {
      await readJson(req);
      sendJson(res, 200, { ok: false, error: 'Установка TTS-движков недоступна в INFINITY-AGENT' });
      return true;
    }

    /* ── ИИ-поток (SSE) для ZIM-читателя ── */
    if (pathname === '/api/ask-stream' && method === 'GET') {
      const question = String(q('question')).trim().slice(0, 4000);
      const article = String(q('article')).slice(0, 12000);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
      });
      const send = (obj) => { try { res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch { /* */ } };
      if (!question || !engineChat) {
        // Пустой поток → клиент сам перейдёт на обычный /api/ask (fallback)
        try { res.end(); } catch { /* */ }
        return true;
      }
      try {
        let full = '';
        const text = await engineChat(askMessages(question, article), {
          temperature: 0.4, maxTokens: 2000,
          onDelta: (d) => { if (d && d.type === 'content' && d.text) { full += d.text; send({ delta: d.text }); } },
        });
        if (!full && text) send({ delta: text });
        send({ done: true });
      } catch {
        // Закрываем без done — страница сама вызовет /api/ask (fallback)
      }
      try { res.end(); } catch { /* */ }
      return true;
    }

    sendJson(res, 404, { error: 'Неизвестный маршрут ZIM API: ' + pathname });
    return true;
  } catch (e) {
    try { sendJson(res, 500, { error: e.message || String(e) }); } catch { try { res.end(); } catch { /* */ } }
    return true;
  }
}

module.exports = { isZimApiPath, handleZimApi };
