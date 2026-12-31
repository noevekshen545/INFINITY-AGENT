'use strict';
/**
 * HTTP-адаптер модуля заметок INFINITY-AGENT (совместимый с API InfinitySearch Notes).
 * Все ответы — JSON, кроме выдачи вложений/инлайн-картинок.
 */
const fs = require('fs');
const path = require('path');
const { parseMultipart } = require('./notes');

let _customMode = null;
function customModeModule() { return _customMode || (_customMode = require('./custom-mode')); }

/** Спросить модель для режима Custom: лестница бюджетов ответа (как в InfinitySearch). */
async function askCustomMode(engineChat, prompt, wantOut) {
  const cm = customModeModule();
  if (typeof engineChat !== 'function') {
    return { answer: '', error: { error: 'AI-движок недоступен: активная модель не настроена', status: 503 } };
  }
  const want = Math.min(200000, Math.max(512, Number(wantOut) || cm.ARTIFACT_MAX_TOKENS));
  const ladder = [want];
  for (const smaller of [16384, 8192, 4096]) if (!ladder.includes(smaller)) ladder.push(smaller);
  let lastErr = '';
  for (const outBudget of ladder) {
    let answer = '';
    try {
      const messages = [
        { role: 'system', content: 'Ты — ИИ-помощник INFINITY-AGENT для работы с заметками. Строго следуй инструкциям пользователя и возвращай только запрошенный результат, без лишних пояснений.' },
        { role: 'user', content: prompt },
      ];
      answer = String(await engineChat(messages, { temperature: 0.2, maxTokens: outBudget }) || '');
    } catch (e) {
      lastErr = (e && e.message) ? e.message : String(e);
      if (cm.looksUnavailable(lastErr)) break;
      continue;
    }
    if (!answer.trim()) { lastErr = 'Модель вернула пустой ответ'; continue; }
    if (cm.looksUnavailable(answer)) {
      return { answer: '', error: { error: 'AI-движок недоступен. Проверьте, что модель подключена и отвечает.', detail: answer.slice(0, 500), status: 503 } };
    }
    return { answer, error: null };
  }
  return { answer: '', error: { error: 'AI-движок не ответил. Проверьте, что модель подключена и доступна.', detail: String(lastErr).slice(0, 500), status: 503 } };
}

/** Заметки папки для холста: полный текст, режим, признак сцены и вложения. */
function workspaceNotesFor(store, folderRaw) {
  const folder = String(folderRaw || 'inbox').trim() || 'inbox';
  const isAll = folder === 'all' || folder === 'inbox';
  let list = [];
  try { list = store.listNotes({ folder: isAll ? 'all' : folder, sort: 'date', view: 'active' }) || {}; } catch { list = {}; }
  const out = [];
  for (const n of (list.articles || [])) {
    const content = String(n.content || '');
    const scenePresent = !!(n.scene && typeof n.scene === 'object' && Array.isArray(n.scene.elements));
    const trimmed = content.trimStart();
    let mode = 'markdown';
    if (scenePresent) mode = 'excalidraw';
    else if (n.sheet) mode = 'luckysheet';
    else if (trimmed.startsWith('{"type":"luckysheet"')) mode = 'luckysheet';
    else if (trimmed.startsWith('{"type":"excalidraw"')) mode = 'excalidraw';
    let attachments = [];
    try {
      attachments = (store.listAttachments(n.id).attachments || []).map((a) => ({
        filename: a.filename, ext: a.ext, size: a.size, url: a.url, is_image: !!a.is_image,
      }));
    } catch { attachments = []; }
    out.push({
      id: n.id, title: n.title || 'Без названия', folder: n.folder || 'inbox',
      content, mode, created: n.created || 0, updated: n.updated || 0, tags: n.tags || [],
      scene_present: scenePresent, attachments,
    });
  }
  out.sort((a, b) => (Number(b.updated) || 0) - (Number(a.updated) || 0));
  return out;
}

function workspaceStatePaths(store, folderRaw) {
  const folder = String(folderRaw || 'inbox').trim() || 'inbox';
  const safe = folder.replace(/\\/g, '/').split('/')
    .map((s) => s.replace(/[^\w.\-а-яёА-ЯЁ ]+/g, '_').replace(/^\.+$/, '_'))
    .filter(Boolean).join('__').slice(0, 120) || 'inbox';
  const dir = path.join(store.notesDir, '_workspaces');
  return { folder, dir, file: path.join(dir, safe + '.json') };
}

function sendJson(res, status, obj) {
  try {
    const buf = Buffer.from(JSON.stringify(obj === undefined ? null : obj), 'utf8');
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': buf.length });
    res.end(buf);
  } catch { try { res.end(); } catch { /* */ } }
}

function readRaw(req, limit = 24 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0, done = false;
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > limit) { done = true; reject(new Error('Слишком большой запрос')); try { req.destroy(); } catch { /* */ } return; }
      chunks.push(c);
    });
    req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks)); } });
    req.on('error', (e) => { if (!done) { done = true; reject(e); } });
  });
}

async function readJson(req) {
  try {
    const raw = await readRaw(req, 4 * 1024 * 1024);
    if (!raw.length) return {};
    const s = raw.toString('utf8').replace(/^\uFEFF/, '');
    if (!s.trim()) return {};
    const j = JSON.parse(s);
    return j && typeof j === 'object' ? j : {};
  } catch { return {}; }
}

function sendFile(res, info, cache = 'no-store') {
  let buf;
  try { buf = require('fs').readFileSync(info.path); } catch { return sendJson(res, 404, { error: 'Файл не найден' }); }
  const headers = {
    'Content-Type': info.mime || 'application/octet-stream',
    'Content-Length': buf.length,
    'Cache-Control': cache,
    'Accept-Ranges': 'none',
    'X-Content-Type-Options': 'nosniff',
  };
  // PDF/картинки/аудио/видео открываются прямо в панели, html-вложения — как текст (без исполнения).
  if (/html/i.test(info.mime || '')) { headers['Content-Type'] = 'text/plain; charset=utf-8'; headers['Content-Disposition'] = 'inline'; }
  res.writeHead(200, headers);
  res.end(buf);
}

const isNotesPath = (pathname) => (
  pathname.startsWith('/api/notes/') ||
  pathname === '/api/notes' ||
  pathname === '/api/quick-notes' || pathname.startsWith('/api/quick-notes/') ||
  pathname === '/api/workspace/notes' || pathname === '/api/workspace/attachments' || pathname === '/api/workspace/folders' ||
  pathname === '/api/workspace/state' || pathname === '/api/workspace/save' || pathname === '/api/workspace/ai-query' ||
  pathname === '/api/collab/status' || pathname.startsWith('/api/collab/') ||
  pathname.startsWith('/api/share/') ||
  pathname === '/api/offline/notes' ||
  pathname.startsWith('/api/custom-mode/') ||
  pathname === '/api/stt/transcribe' ||
  pathname === '/api/config/language' ||
  pathname === '/api/i18n/catalog' ||
  pathname === '/api/coordination/peers' ||
  pathname === '/api/ask' ||
  pathname === '/api/ask-database' ||
  pathname === '/api/translate'
);

/**
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 * @param {URL} url
 * @param {import('./notes').NotesStore} store
 * @param {{ engineChat?: Function, uiLang?: string }} deps
 * @returns {Promise<boolean>}
 */
async function handleNotesApi(req, res, url, store, deps = {}) {
  const pathname = url.pathname;
  const q = (k, d = '') => { const v = url.searchParams.get(k); return v === null ? d : v; };
  const method = String(req.method || 'GET').toUpperCase();
  const engineChat = typeof deps.engineChat === 'function' ? deps.engineChat : null;

  try {
    /* ───────────── служебные / совместимость ───────────── */
    if (pathname === '/api/config/language' && method === 'GET') {
      sendJson(res, 200, { ok: true, language: deps.uiLang === 'en' ? 'en' : 'ru' });
      return true;
    }
    if (pathname === '/api/i18n/catalog' && method === 'GET') { sendJson(res, 200, {}); return true; }
    if (pathname === '/api/coordination/peers' && method === 'GET') { sendJson(res, 200, { peers: [] }); return true; }
    if (pathname === '/api/offline/notes' && method === 'GET') { sendJson(res, 200, { error: 'Офлайн-копия недоступна' }); return true; }
    if (pathname === '/api/stt/transcribe' && method === 'POST') { sendJson(res, 200, { ok: false, error: 'Распознавание речи недоступно в INFINITY-AGENT' }); return true; }
    if (pathname.startsWith('/api/custom-mode/')) {
      const cm = customModeModule();
      const dataDir = store.dataDir || path.dirname(store.notesDir);
      const notesDir = store.notesDir;
      const failAi = (errObj) => {
        const eo = errObj || {};
        sendJson(res, eo.status || 503, { error: eo.error || 'AI-движок недоступен', ...(eo.detail ? { detail: String(eo.detail).slice(0, 500) } : {}) });
      };
      if (pathname === '/api/custom-mode/templates' && method === 'GET') {
        sendJson(res, 200, { templates: cm.MODE_TEMPLATES });
        return true;
      }
      if (pathname === '/api/custom-mode/template' && method === 'GET') {
        const key = cm.slugify(q('key', ''));
        if (!key) { sendJson(res, 400, { error: 'Нужен ключ режима' }); return true; }
        const html = cm.readTemplate(dataDir, key);
        if (!html) { sendJson(res, 404, { error: 'Шаблон не найден', key }); return true; }
        sendJson(res, 200, { key, html });
        return true;
      }
      if (pathname === '/api/custom-mode/template/save' && method === 'POST') {
        const body = await readJson(req);
        const key = cm.slugify(String(body.key || ''));
        const html = body.html;
        if (!key) { sendJson(res, 400, { error: 'Нужен ключ режима' }); return true; }
        if (typeof html !== 'string' || !html.trim()) { sendJson(res, 400, { error: 'Пустой HTML' }); return true; }
        const clean = cm.sanitizeHtml(html);
        if (!clean.html.trim()) { sendJson(res, 422, { error: 'После очистки не осталось разметки' }); return true; }
        let savedKey;
        try { savedKey = cm.saveTemplate(dataDir, key, clean.html); }
        catch (e) { sendJson(res, 500, { error: 'Не удалось сохранить: ' + (e.message || e) }); return true; }
        sendJson(res, 200, { ok: true, key: savedKey, html: clean.html, blocked: clean.blocked });
        return true;
      }
      if (pathname === '/api/custom-mode/list' && method === 'GET') {
        const id = q('id', '');
        if (!id) { sendJson(res, 400, { error: 'Нужен id' }); return true; }
        sendJson(res, 200, { artifacts: cm.listArtifacts(notesDir, id) });
        return true;
      }
      if (pathname === '/api/custom-mode/artifact' && method === 'GET') {
        const id = q('id', '');
        const slug = cm.slugify(q('slug', ''));
        if (!id || !slug) { sendJson(res, 400, { error: 'Нужны id и slug' }); return true; }
        let html = cm.readArtifact(notesDir, id, slug);
        if (html === null || html === undefined || html === '') { sendJson(res, 404, { error: 'Артефакт не найден' }); return true; }
        if (q('edit', '') === '1') html = cm.injectEditHelper(html);
        const buf = Buffer.from(String(html), 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Length': buf.length,
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
        });
        res.end(buf);
        return true;
      }
      if (pathname === '/api/custom-mode/save' && method === 'POST') {
        const body = await readJson(req);
        const noteId = String(body.id || '').trim();
        const slug = cm.slugify(String(body.slug || ''));
        let html = body.html;
        if (!noteId || !slug) { sendJson(res, 400, { error: 'Нужны id и slug' }); return true; }
        if (typeof html !== 'string' || !html.trim()) { sendJson(res, 400, { error: 'Пустой HTML' }); return true; }
        html = html.replace(/<script[^>]*data-inf-edit-helper=[^>]*>[\s\S]*?<\/script>/gi, '');
        const clean = cm.sanitizeHtml(html);
        if (!clean.html.trim()) { sendJson(res, 422, { error: 'После очистки не осталось разметки' }); return true; }
        const saved = cm.saveArtifact(notesDir, noteId, slug, String(body.title || slug), clean.html);
        sendJson(res, 200, { ok: true, slug: saved, html: clean.html, blocked: clean.blocked });
        return true;
      }
      if (pathname === '/api/custom-mode/text' && method === 'POST') {
        const body = await readJson(req);
        const source = String(body.text || '');
        if (!source.trim()) { sendJson(res, 400, { error: 'Пустая заметка — нечего обрабатывать' }); return true; }
        const prompt = cm.buildTextPrompt(String(body.name || 'Custom'), String(body.prompt || ''), source);
        const r = await askCustomMode(engineChat, prompt, body.max_tokens || cm.ARTIFACT_MAX_TOKENS);
        if (r.error) { failAi(r.error); return true; }
        const text = cm.stripAnswerWrapper(r.answer);
        if (!text.trim()) {
          sendJson(res, 422, { error: 'Модель вернула пустой ответ. Попробуйте описать задачу конкретнее или уменьшить объём текста.', raw: r.answer.slice(0, 2000) });
          return true;
        }
        sendJson(res, 200, { ok: true, text });
        return true;
      }
      if (pathname === '/api/custom-mode/edit' && method === 'POST') {
        const body = await readJson(req);
        const noteId = String(body.id || '').trim();
        const slug = cm.slugify(String(body.slug || ''));
        const requestText = String(body.prompt || '');
        if (!noteId || !slug) { sendJson(res, 400, { error: 'Нужны id и slug' }); return true; }
        if (!requestText.trim()) { sendJson(res, 400, { error: 'Опишите, что изменить' }); return true; }
        const current = cm.readArtifact(notesDir, noteId, slug);
        if (current === null) { sendJson(res, 404, { error: 'Приложение не найдено' }); return true; }
        const t0 = Date.now();
        const r = await askCustomMode(engineChat, cm.buildEditPrompt(requestText, current), body.max_tokens || cm.ARTIFACT_MAX_TOKENS);
        if (r.error) { failAi(r.error); return true; }
        const parsed = cm.parseArtifact(r.answer);
        if (!parsed.artifact) { sendJson(res, 422, { error: parsed.error, raw: r.answer.slice(0, 2000) }); return true; }
        if (cm.looksTruncated(parsed.artifact.html)) {
          sendJson(res, 422, { error: 'Модель не дописала приложение и оборвалась на середине. Попробуйте описать правку короче или нажмите «ИИ» ещё раз.', truncated: true, raw: r.answer.slice(0, 4000) });
          return true;
        }
        const clean = cm.sanitizeHtml(parsed.artifact.html);
        const saved = cm.saveArtifact(notesDir, noteId, slug, String(parsed.artifact.title || body.title || slug), clean.html);
        sendJson(res, 200, { ok: true, slug: saved, title: parsed.artifact.title || slug, html: clean.html, blocked: clean.blocked, seconds: Math.round((Date.now() - t0) / 100) / 10 });
        return true;
      }
      if (pathname === '/api/custom-mode/build' && method === 'POST') {
        const body = await readJson(req);
        const noteId = String(body.id || '').trim();
        const source = String(body.text || '');
        const modePrompt = String(body.prompt || '');
        if (!source.trim()) { sendJson(res, 400, { error: 'Пустая заметка — нечего обрабатывать' }); return true; }
        if (!modePrompt.trim()) { sendJson(res, 400, { error: 'Опишите режим: что нужно сделать с текстом' }); return true; }
        if (!noteId) { sendJson(res, 400, { error: 'Нужен id заметки' }); return true; }
        let templateHtml = String(body.template_html || '');
        const templateKey = String(body.template_key || '');
        if (!templateHtml && templateKey) templateHtml = cm.readTemplate(dataDir, templateKey) || '';
        const prompt = cm.buildPrompt(String(body.name || 'Custom'), modePrompt, source, templateHtml);
        const maxTok = body.max_tokens || cm.ARTIFACT_MAX_TOKENS;
        let r = await askCustomMode(engineChat, prompt, maxTok);
        if (r.error) { failAi(r.error); return true; }
        let answer = r.answer;
        let parsed = cm.parseArtifact(answer);
        let artifact = parsed.artifact;
        let perr = parsed.error;
        if ((!artifact || cm.looksTruncated(artifact.html)) && answer.trim()) {
          const rep = await askCustomMode(engineChat, cm.REPAIR_INSTRUCTION + '\n\n' + answer, maxTok);
          if (rep.answer && !rep.error) {
            const p2 = cm.parseArtifact(rep.answer);
            if (p2.artifact && !cm.looksTruncated(p2.artifact.html)) { artifact = p2.artifact; perr = ''; }
          }
        }
        if (!artifact) { sendJson(res, 422, { error: perr || 'Не удалось разобрать ответ модели', raw: answer.slice(0, 2000) }); return true; }
        if (cm.looksTruncated(artifact.html)) {
          sendJson(res, 422, { error: 'Модель не дописала приложение и оборвалась на середине. Уменьшите объём данных в заметке (например, оставьте 10–15 записей вместо всех) и нажмите «Создать» ещё раз.', truncated: true, raw: answer.slice(0, 4000) });
          return true;
        }
        const clean = cm.sanitizeHtml(artifact.html);
        const slug = cm.saveArtifact(notesDir, noteId, artifact.title, artifact.title, clean.html);
        sendJson(res, 200, { ok: true, slug, marker: cm.marker(slug), title: artifact.title, type: artifact.type, html: clean.html, blocked: clean.blocked });
        return true;
      }
      if (method === 'POST') await readJson(req);
      sendJson(res, 404, { error: 'Неизвестный маршрут режима Custom' });
      return true;
    }
    if (pathname === '/api/collab/status') {
      if (method === 'POST') await readJson(req);
      sendJson(res, 200, { active: false, ok: true });
      return true;
    }
    if (pathname === '/api/collab/inbox') { sendJson(res, 200, { invites: [], ok: true }); return true; }
    if (pathname === '/api/collab/my-rooms') { sendJson(res, 200, { rooms: [], ok: true }); return true; }
    if (pathname.startsWith('/api/collab/')) {
      if (method === 'POST') await readJson(req);
      sendJson(res, 200, { ok: false, error: 'Совместный доступ недоступен в INFINITY-AGENT' });
      return true;
    }
    if (pathname.startsWith('/api/share/')) {
      if (method === 'POST') await readJson(req);
      sendJson(res, 200, { ok: false, error: 'Публикация заметок недоступна в INFINITY-AGENT' });
      return true;
    }

    /* ───────────── ИИ: /api/ask, /api/translate, ai-tags ───────────── */
    if ((pathname === '/api/ask' || pathname === '/api/ask-database') && method === 'POST') {
      const body = await readJson(req);
      const question = String(body.question || '').trim().slice(0, 4000);
      const article = String(body.article || '').slice(0, 12000);
      if (!question) { sendJson(res, 200, { ok: false, error: 'Пустой вопрос' }); return true; }
      if (!engineChat) { sendJson(res, 200, { ok: false, error: 'Модель недоступна' }); return true; }
      try {
        const messages = [{
          role: 'system',
          content: 'Ты — встроенный ИИ-помощник по заметкам INFINITY-AGENT. Отвечай по делу, кратко, на языке пользователя. Если передан текст заметки — опирайся на него. Не вызывай инструменты и не добавляй лишних вступлений.',
        }];
        if (Array.isArray(body.history)) {
          for (const m of body.history.slice(-10)) {
            if (!m || !m.role || typeof m.content !== 'string') continue;
            if (m.role !== 'user' && m.role !== 'assistant') continue;
            messages.push({ role: m.role, content: m.content.slice(0, 4000) });
          }
        }
        messages.push({ role: 'user', content: (article ? 'Текст заметки:\n' + article + '\n\n' : '') + 'Запрос: ' + question });
        const answer = String(await engineChat(messages, { temperature: 0.4, maxTokens: 2000 }) || '').trim();
        sendJson(res, 200, { ok: true, answer: answer || 'Нет ответа' });
      } catch (e) { sendJson(res, 200, { ok: false, error: e.message || String(e), answer: '' }); }
      return true;
    }
    if (pathname === '/api/translate' && method === 'POST') {
      const body = await readJson(req);
      const text = String(body.text || '').slice(0, 12000);
      const from = String(body.from || 'ru'), to = String(body.to || 'en');
      if (!text.trim()) { sendJson(res, 200, { error: 'Пустой текст' }); return true; }
      if (!engineChat) { sendJson(res, 200, { error: 'Модель недоступна' }); return true; }
      try {
        const out = await engineChat([
          { role: 'system', content: 'Ты — переводчик. Переведи текст пользователя и верни ТОЛЬКО перевод, без пояснений и кавычек.' },
          { role: 'user', content: `Переведи текст с языка «${from}» на язык «${to}»:\n\n${text}` },
        ], { temperature: 0.2, maxTokens: 3000 });
        sendJson(res, 200, { ok: true, translated: String(out || '').trim() });
      } catch (e) { sendJson(res, 200, { ok: false, error: e.message || String(e) }); }
      return true;
    }
    if (pathname === '/api/notes/ai-tags' && method === 'POST') {
      const body = await readJson(req);
      const vocab = (store.listTags().tags || []).map((t) => t.name).filter(Boolean);
      const current = [];
      if (body.id) {
        const raw = store.getRaw(String(body.id));
        if (raw) for (const t of (raw.tags || [])) current.push(String(t));
      }
      let text = String(body.text || '').trim();
      if (!text && body.id) { const raw = store.getRaw(String(body.id)); if (raw) text = (raw.title || '') + '\n' + String(raw.content || '').slice(0, 3000); }
      if (!text) { sendJson(res, 200, { error: 'Пустой текст заметки', tags: [] }); return true; }
      const candidates = vocab.filter((t) => !current.some((c) => c.toLowerCase() === t.toLowerCase())).slice(0, 60);
      if (!candidates.length) { sendJson(res, 200, { tags: [], hint: candidates.length ? 'Новых тегов не нашлось' : 'Пока нет тегов в других заметках — добавьте теги вручную' }); return true; }
      if (!engineChat) { sendJson(res, 200, { error: 'Модель недоступна', tags: [] }); return true; }
      try {
        const out = await engineChat([
          { role: 'system', content: 'Ты подбираешь теги для заметки. Верни строго JSON-массив из 1–4 тегов, выбранных ТОЛЬКО из предложенного списка. Без пояснений.' },
          { role: 'user', content: `Существующие теги: ${JSON.stringify(candidates)}\n\nТекст заметки:\n${text.slice(0, 4000)}\n\nВерни JSON-массив тегов:` },
        ], { temperature: 0.2, maxTokens: 300 });
        let picked = [];
        const m = /\[[\s\S]*?\]/.exec(String(out || ''));
        if (m) { try { const arr = JSON.parse(m[0]); if (Array.isArray(arr)) picked = arr.map(String); } catch { /* */ } }
        if (!picked.length) picked = String(out || '').split(/[,\n]/).map((s) => s.replace(/^[\s"'#\-*]+|[\s"'.,]+$/g, '')).filter(Boolean);
        const allowed = new Map(candidates.map((t) => [t.toLowerCase(), t]));
        const tags = [];
        const seen = new Set();
        for (const t of picked) {
          const real = allowed.get(String(t).toLowerCase());
          if (real && !seen.has(real.toLowerCase()) && !current.some((c) => c.toLowerCase() === real.toLowerCase())) { seen.add(real.toLowerCase()); tags.push({ tag: real }); }
          if (tags.length >= 4) break;
        }
        sendJson(res, 200, { tags, hint: tags.length ? '' : 'Подходящих тегов из словаря не нашлось' });
      } catch (e) { sendJson(res, 200, { error: e.message || String(e), tags: [] }); }
      return true;
    }

    /* ───────────── быстрые заметки ───────────── */
    if (pathname === '/api/quick-notes' && method === 'GET') { sendJson(res, 200, store.quickList()); return true; }
    if (pathname === '/api/quick-notes/save' && method === 'POST') {
      const r = store.quickSave(await readJson(req));
      sendJson(res, r.ok ? 200 : 400, r); return true;
    }
    if (pathname === '/api/quick-notes/delete' && method === 'POST') {
      const b = await readJson(req);
      const r = store.quickDelete(b.id);
      sendJson(res, 200, { ok: !!r.ok }); return true;
    }
    if (pathname === '/api/quick-notes/pin' && method === 'POST') {
      const b = await readJson(req);
      const r = store.quickSave({ id: String(b.id || ''), pinned: !!b.pinned });
      sendJson(res, r.ok ? 200 : 404, r); return true;
    }
    if (pathname === '/api/quick-notes/to-note' && method === 'POST') {
      const b = await readJson(req);
      sendJson(res, 200, store.quickToNote(String(b.id || ''), !!b.keep)); return true;
    }

    /* ───────────── workspace (холст заметок) ───────────── */
    if (pathname === '/api/workspace/notes' && method === 'GET') {
      const folder = String(q('folder', 'inbox') || 'inbox').trim() || 'inbox';
      const articles = workspaceNotesFor(store, folder);
      sendJson(res, 200, { ok: true, articles, notes: articles, total: articles.length });
      return true;
    }
    if (pathname === '/api/workspace/attachments' && method === 'GET') {
      const folder = String(q('folder', 'inbox') || 'inbox').trim() || 'inbox';
      const attachments = [];
      for (const n of workspaceNotesFor(store, folder)) {
        for (const a of (n.attachments || [])) attachments.push({ ...a, note_id: n.id, note_title: n.title });
      }
      sendJson(res, 200, { ok: true, attachments });
      return true;
    }
    if (pathname === '/api/workspace/folders' && method === 'GET') {
      sendJson(res, 200, { ok: true, folders: store.listFolders().folders }); return true;
    }
    if (pathname === '/api/workspace/state' && method === 'GET') {
      const folder = String(q('folder', 'inbox') || 'inbox').trim() || 'inbox';
      const wp = workspaceStatePaths(store, folder);
      let state = null;
      try { state = JSON.parse(fs.readFileSync(wp.file, 'utf8')); } catch { state = null; }
      if (!state || typeof state !== 'object' || Array.isArray(state)) state = { folder, updated: 0, tldraw_snapshot: null, note_windows: {} };
      if (!state.folder) state.folder = folder;
      if (!state.note_windows || typeof state.note_windows !== 'object') state.note_windows = {};
      sendJson(res, 200, state);
      return true;
    }
    if (pathname === '/api/workspace/save' && method === 'POST') {
      const body = await readJson(req);
      const folder = String(body.folder || '').trim();
      if (!folder) { sendJson(res, 200, { error: 'No folder specified' }); return true; }
      const wp = workspaceStatePaths(store, folder);
      const data = { ...body, folder, updated: Date.now() / 1000 };
      try {
        fs.mkdirSync(wp.dir, { recursive: true });
        const tmp = wp.file + '.' + process.pid + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
        fs.renameSync(tmp, wp.file);
        sendJson(res, 200, { ok: true });
      } catch (e) { sendJson(res, 200, { error: e.message || String(e) }); }
      return true;
    }
    if (pathname === '/api/workspace/ai-query' && method === 'POST') {
      const body = await readJson(req);
      const folder = String(body.folder || '').trim();
      const query = String(body.query || '').trim().slice(0, 4000);
      if (!folder || !query) { sendJson(res, 400, { error: 'folder and query required' }); return true; }
      if (!engineChat) { sendJson(res, 200, { ok: false, error: 'Модель недоступна' }); return true; }
      const articles = workspaceNotesFor(store, folder);
      let context = `Вот заметки из рабочей области «${folder}»:\n\n`;
      for (const n of articles) {
        const piece = `--- ${n.title} ---\n${String(n.content || '').slice(0, 2000)}\n\n`;
        if (context.length + piece.length > 60000) break;
        context += piece;
      }
      context += `\nВопрос пользователя: ${query}\n\nОтветь подробно на русском языке, используя информацию из заметок.`;
      try {
        const answer = String(await engineChat([
          { role: 'system', content: 'Ты помощник для работы с заметками. Отвечай на русском языке, используя контекст заметок.' },
          { role: 'user', content: context },
        ], { temperature: 0.4, maxTokens: 4096 }) || '').trim();
        sendJson(res, 200, { ok: true, response: answer || 'Нет ответа' });
      } catch (e) { sendJson(res, 200, { ok: false, error: e.message || String(e) }); }
      return true;
    }

    /* ───────────── /api/notes/* ───────────── */
    if (pathname === '/api/notes/folders' && method === 'GET') { sendJson(res, 200, store.listFolders()); return true; }
    if (pathname === '/api/notes/list' && method === 'GET') {
      const list = store.listArticles(q('folder', ''), q('sort', 'date'));
      // Совместимость: книжный модуль InfinitySearch читает d.notes, заметки INFINITY-AGENT — d.articles
      sendJson(res, 200, { ...list, notes: list.articles || [] });
      return true;
    }
    if (pathname === '/api/notes/get' && method === 'GET') {
      const raw = store.getRaw(q('id', ''));
      sendJson(res, 200, raw || { error: 'Статья не найдена' });
      return true;
    }
    if (pathname === '/api/notes/search' && method === 'GET') { sendJson(res, 200, store.search(q('q', ''))); return true; }
    if (pathname === '/api/notes/view' && method === 'GET') {
      sendJson(res, 200, store.listNotes({
        folder: q('folder', ''), sort: q('sort', 'date'), view: q('view', 'active'),
        tag: q('tag', ''), query: q('q', ''), limit: Number(q('limit', '0')) || null,
      }));
      return true;
    }
    if (pathname === '/api/notes/search-all' && method === 'GET') {
      sendJson(res, 200, store.searchAll(q('q', ''), Number(q('limit', '30')) || 30)); return true;
    }
    if (pathname === '/api/notes/save' && method === 'POST') { sendJson(res, 200, store.saveNote(await readJson(req))); return true; }
    if (pathname === '/api/notes/patch' && method === 'POST') {
      const b = await readJson(req);
      sendJson(res, 200, store.patchNote(String(b.id || ''), b)); return true;
    }
    if (pathname === '/api/notes/delete' && method === 'POST') {
      const b = await readJson(req);
      sendJson(res, 200, store.trashNote(String(b.id || ''))); return true;
    }
    if (pathname === '/api/notes/trash' && method === 'POST') {
      const b = await readJson(req);
      sendJson(res, 200, store.trashNote(String(b.id || ''))); return true;
    }
    if (pathname === '/api/notes/restore' && method === 'POST') {
      const b = await readJson(req);
      sendJson(res, 200, store.restoreNote(String(b.id || ''))); return true;
    }
    if (pathname === '/api/notes/trash/empty' && method === 'POST') { sendJson(res, 200, store.emptyTrash()); return true; }
    if (pathname === '/api/notes/move' && method === 'POST') {
      const b = await readJson(req);
      sendJson(res, 200, store.moveNote(String(b.id || ''), b.folder || '')); return true;
    }
    if (pathname === '/api/notes/reorder' && method === 'POST') {
      const b = await readJson(req);
      if (!Array.isArray(b.ids)) { sendJson(res, 400, { error: 'Нужен список ids' }); return true; }
      sendJson(res, 200, store.reorderNotes(b.ids)); return true;
    }
    if (pathname === '/api/notes/merge' && method === 'POST') {
      const b = await readJson(req);
      sendJson(res, 200, store.mergeNotes(String(b.source || ''), String(b.target || ''), b.separator || '\n\n---\n\n', b.trash_source !== false));
      return true;
    }
    if (pathname === '/api/notes/tags' && method === 'GET') { sendJson(res, 200, store.listTags()); return true; }
    if (pathname === '/api/notes/by-tag' && method === 'GET') { sendJson(res, 200, store.listByTag(q('tag', ''))); return true; }
    if (pathname === '/api/notes/tag/rename' && method === 'POST') {
      const b = await readJson(req);
      sendJson(res, 200, store.renameTag(b.old || b.old_name || '', b.new || b.new_name || '')); return true;
    }
    if (pathname === '/api/notes/auto-links' && method === 'POST') { await readJson(req); sendJson(res, 200, store.autoLinks()); return true; }
    if (pathname === '/api/notes/plugins' && method === 'GET') { sendJson(res, 200, { plugins: [] }); return true; }
    if (pathname === '/api/notes/plugin/execute' && method === 'POST') {
      await readJson(req);
      sendJson(res, 200, { ok: false, error: 'Плагины заметок не поддерживаются' }); return true;
    }
    if (pathname === '/api/notes/semantic/status' && method === 'GET') {
      sendJson(res, 200, { enabled: false, ready: false, stale: false, groups: 0, generated: 0 }); return true;
    }
    if (pathname === '/api/notes/semantic/rebuild' && method === 'POST') {
      await readJson(req);
      sendJson(res, 200, { ok: true, enabled: false, ready: false, stale: false, groups: 0, generated: 0 }); return true;
    }
    if (pathname === '/api/notes/debug-dirs' && method === 'GET') {
      sendJson(res, 200, { notes_dir: store.notesDir, notes_dir_exists: true }); return true;
    }

    /* свойства / граф / ссылки */
    if (pathname === '/api/notes/properties' && method === 'GET') { sendJson(res, 200, store.getProperties(q('id', ''))); return true; }
    if (pathname === '/api/notes/property' && method === 'POST') {
      const b = await readJson(req);
      sendJson(res, 200, store.setProperty(String(b.id || ''), String(b.key || ''), b.value === undefined ? null : b.value));
      return true;
    }
    if (pathname === '/api/notes/outline' && method === 'GET') { sendJson(res, 200, store.outline(q('id', ''))); return true; }
    if (pathname === '/api/notes/backlinks' && method === 'GET') { sendJson(res, 200, store.backlinks(q('id', ''))); return true; }
    if (pathname === '/api/notes/unresolved' && method === 'GET') { sendJson(res, 200, store.unresolvedLinks()); return true; }
    if (pathname === '/api/notes/graph' && method === 'GET') { sendJson(res, 200, store.graphData()); return true; }

    /* ежедневные заметки и шаблоны */
    if (pathname === '/api/notes/daily' && method === 'GET') { sendJson(res, 200, store.dailyNote(q('date', ''), q('folder', 'inbox') || 'inbox')); return true; }
    if (pathname === '/api/notes/templates' && method === 'GET') { sendJson(res, 200, store.listTemplates()); return true; }
    if (pathname === '/api/notes/templates' && method === 'POST') {
      const b = await readJson(req);
      const tpls = Array.isArray(b.templates) ? b.templates : (Array.isArray(b) ? b : []);
      sendJson(res, 200, store.saveTemplates(tpls)); return true;
    }
    if (pathname === '/api/notes/templates/delete' && method === 'POST') {
      const b = await readJson(req);
      sendJson(res, 200, store.deleteTemplate(String(b.id || ''))); return true;
    }
    if (pathname === '/api/notes/from-template' && method === 'POST') {
      const b = await readJson(req);
      sendJson(res, 200, store.createFromTemplate(String(b.template || b.id || ''), b.folder || 'inbox', b.title || null)); return true;
    }

    /* папки */
    if (pathname === '/api/notes/create-folder' && method === 'POST') {
      const b = await readJson(req);
      const name = String(b.name || '').trim();
      if (!name) { sendJson(res, 200, { error: 'Недопустимое имя' }); return true; }
      if (!name.includes('/') && !name.includes('\\')) {
        sendJson(res, 200, store.treeCreate(name, b.parent_id || null, b.icon || 'fa-folder')); return true;
      }
      sendJson(res, 200, store.createFolder(name)); return true;
    }
    if (pathname === '/api/notes/delete-folder' && method === 'POST') {
      const b = await readJson(req);
      sendJson(res, 200, store.deleteFolder(b.name || b.folder || '')); return true;
    }
    if (pathname === '/api/notes/rename-folder' && method === 'POST') {
      const b = await readJson(req);
      sendJson(res, 200, store.renameFolder(b.old_name || b.old || '', b.new_name || b.new || '')); return true;
    }
    if (pathname === '/api/notes/move-folder' && method === 'POST') {
      const b = await readJson(req);
      sendJson(res, 200, store.moveFolder(b.folder || b.name || '', b.target || b.parent || '')); return true;
    }
    if (pathname === '/api/notes/tree' && method === 'GET') { sendJson(res, 200, store.treeGet()); return true; }
    if (pathname === '/api/notes/tree/create' && method === 'POST') {
      const b = await readJson(req);
      sendJson(res, 200, store.treeCreate(b.name || '', b.parent_id || null, b.icon || 'fa-folder')); return true;
    }
    if (pathname === '/api/notes/tree/rename' && method === 'POST') {
      const b = await readJson(req);
      sendJson(res, 200, store.treeRename(String(b.id || ''), b.name || '')); return true;
    }
    if (pathname === '/api/notes/tree/delete' && method === 'POST') {
      const b = await readJson(req);
      sendJson(res, 200, store.treeDelete(String(b.id || ''))); return true;
    }
    if (pathname === '/api/notes/tree/move' && method === 'POST') {
      const b = await readJson(req);
      sendJson(res, 200, store.treeMove(String(b.id || ''), b.new_parent_id || null)); return true;
    }

    /* вложения */
    if (pathname === '/api/notes/attachments' && method === 'GET') {
      sendJson(res, 200, store.listAttachments(q('note', '') || q('id', ''))); return true;
    }
    if (pathname === '/api/notes/attachments-all' && method === 'GET') { sendJson(res, 200, store.listAllAttachments()); return true; }
    if (pathname === '/api/notes/attachment' && method === 'GET') {
      const info = store.attachmentPath(q('note', ''), q('file', ''));
      if (!info) { sendJson(res, 404, { error: 'Файл не найден' }); return true; }
      sendFile(res, info); return true;
    }
    if (pathname === '/api/notes/attachment-text' && method === 'GET') {
      sendJson(res, 200, store.attachmentText(q('note', ''), q('file', ''))); return true;
    }
    if (pathname === '/api/notes/inline-image' && method === 'GET') {
      const img = store.inlineImage(q('note', ''));
      if (!img) { sendJson(res, 404, { error: 'Картинка не найдена' }); return true; }
      res.writeHead(200, { 'Content-Type': img.mime, 'Content-Length': img.buffer.length, 'Cache-Control': 'public, max-age=31536000, immutable' });
      res.end(img.buffer);
      return true;
    }
    if (pathname === '/api/notes/upload' && method === 'POST') {
      const ct = String(req.headers['content-type'] || '');
      if (!/multipart\/form-data/i.test(ct)) { sendJson(res, 400, { error: 'Нужен multipart/form-data' }); return true; }
      const raw = await readRaw(req, 24 * 1024 * 1024);
      const parsed = parseMultipart(raw, ct);
      if (!parsed || !parsed.files.file) { sendJson(res, 400, { error: 'Файл не передан' }); return true; }
      const noteId = String(parsed.fields.note_id || '').trim();
      const f = parsed.files.file;
      sendJson(res, 200, store.uploadAttachment(noteId, f.filename, f.content));
      return true;
    }
    if (pathname === '/api/notes/delete-attachment' && method === 'POST') {
      const b = await readJson(req);
      sendJson(res, 200, store.deleteAttachment(String(b.note_id || ''), String(b.filename || ''))); return true;
    }

    /* версии */
    if (pathname === '/api/notes/version/list' && method === 'GET') { sendJson(res, 200, store.versionList(q('id', ''))); return true; }
    if (pathname === '/api/notes/version/list' && method === 'POST') {
      const b = await readJson(req); sendJson(res, 200, store.versionList(String(b.id || ''))); return true;
    }
    if (pathname === '/api/notes/version/get' && method === 'GET') {
      sendJson(res, 200, store.versionGet(q('id', ''), Number(q('v', '0')))); return true;
    }
    if (pathname === '/api/notes/version/get' && method === 'POST') {
      const b = await readJson(req); sendJson(res, 200, store.versionGet(String(b.id || ''), Number(b.v || b.version || 0))); return true;
    }
    if (pathname === '/api/notes/version/save' && method === 'POST') {
      const b = await readJson(req);
      sendJson(res, 200, store.versionSave(String(b.id || ''), b.title || '', b.content || '', b.folder || 'inbox')); return true;
    }
    if (pathname === '/api/notes/version/restore' && method === 'POST') {
      const b = await readJson(req);
      sendJson(res, 200, store.versionRestore(String(b.id || ''), Number(b.version !== undefined ? b.version : b.v))); return true;
    }
    if (pathname === '/api/notes/version/delete' && method === 'POST') {
      const b = await readJson(req);
      sendJson(res, 200, store.versionDelete(String(b.id || ''), Number(b.version !== undefined ? b.version : b.v))); return true;
    }

    /* комментарии */
    if (pathname === '/api/notes/comment/list' && method === 'GET') { sendJson(res, 200, store.commentList(q('note', '') || q('id', ''))); return true; }
    if (pathname === '/api/notes/comment/save' && method === 'POST') {
      const b = await readJson(req);
      sendJson(res, 200, store.commentSave(String(b.note_id || ''), b.selected_text || '', b.comment || '', b.anchor_id || '')); return true;
    }
    if (pathname === '/api/notes/comment/update' && method === 'POST') {
      const b = await readJson(req);
      sendJson(res, 200, store.commentUpdate(String(b.note_id || ''), String(b.comment_id || ''), b.comment || '')); return true;
    }
    if (pathname === '/api/notes/comment/delete' && method === 'POST') {
      const b = await readJson(req);
      sendJson(res, 200, store.commentDelete(String(b.note_id || ''), String(b.comment_id || ''))); return true;
    }

    /* экспорт / импорт */
    if (pathname === '/api/notes/export' && method === 'POST') {
      const b = await readJson(req);
      sendJson(res, 200, store.exportNote(String(b.id || ''), b.format || 'markdown')); return true;
    }
    if (pathname === '/api/notes/export-all' && method === 'POST') {
      const b = await readJson(req);
      sendJson(res, 200, store.exportAll(b.format || 'markdown', b.path || '')); return true;
    }
    if (pathname === '/api/notes/import' && method === 'POST') {
      const b = await readJson(req);
      sendJson(res, 200, store.importNote(b.filename || '', b.content || '', b.folder || null, !!b.is_binary)); return true;
    }

    sendJson(res, 404, { error: 'Неизвестный маршрут заметок: ' + pathname });
    return true;
  } catch (e) {
    try { sendJson(res, 500, { error: e.message || String(e) }); } catch { try { res.end(); } catch { /* */ } }
    return true;
  }
}

function normFolderClient(raw) {
  const s = String(raw || '').replace(/\\/g, '/').trim().replace(/^\/+|\/+$/g, '');
  if (!s || s === 'all' || s === 'inbox') return s === 'all' ? '' : 'inbox';
  return s;
}

module.exports = { handleNotesApi, isNotesPath };
