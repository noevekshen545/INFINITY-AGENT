'use strict';
/** Веб-доступ: web_search (DuckDuckGo, без API-ключа) + fetch_url */
const { sliceSafe } = require('../textsafe');

/** Символ по числовому HTML-entity (корректно для эмодзи и других code point > 0xFFFF). */
function codePointChar(n) {
  const cp = Number(n);
  if (!Number.isFinite(cp) || cp < 0 || cp > 0x10FFFF) return '';
  try { return String.fromCodePoint(cp); } catch { return ''; }
}
function decodeEntities(s) {
  return String(s)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => codePointChar(n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => codePointChar(parseInt(n, 16)))
    .replace(/&amp;/g, '&');
}
function stripTags(s) {
  return decodeEntities(String(s).replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
}
function ddgDecodeHref(href) {
  try {
    const u = new URL(href.startsWith('//') ? 'https:' + href : href);
    return u.searchParams.get('uddg') || href;
  } catch { return href; }
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

/** Поиск через DuckDuckGo (html + lite как фолбэк). Возвращает [{title,url,snippet}] */
async function ddgSearch(query, maxResults) {
  const endpoints = [
    'https://html.duckduckgo.com/html/?q=',
    'https://lite.duckduckgo.com/lite/?q=',
  ];
  let lastErr = null;
  for (const base of endpoints) {
    try {
      const res = await fetch(base + encodeURIComponent(query), {
        headers: { 'User-Agent': UA, 'Accept': 'text/html' },
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) { lastErr = new Error('HTTP ' + res.status); continue; }
      const html = await res.text();
      const anchors = [...html.matchAll(/<a\b[^>]*class="result__a"[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g)];
      if (!anchors.length) { lastErr = new Error('пустая выдача'); continue; }
      const snippets = [...html.matchAll(/<a\b[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g)];
      const out = [];
      anchors.slice(0, maxResults).forEach((m, i) => {
        const url = ddgDecodeHref(m[1]);
        if (!/^https?:\/\//.test(url)) return;
        out.push({
          title: stripTags(m[2]),
          url,
          snippet: snippets[i] ? sliceSafe(stripTags(snippets[i][1]), 300) : '',
        });
      });
      if (out.length) return out;
      lastErr = new Error('нет внешних ссылок в выдаче');
    } catch (e) { lastErr = e; }
  }
  throw new Error(`Поиск не сработал (${lastErr ? lastErr.message : 'неизвестно'}). Если знаешь точный URL — используй fetch_url.`);
}

function htmlToText(html) {
  return decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ')
  ).replace(/\s+/g, ' ').trim();
}

/* ---------- Cookie-сессии для http_request (в памяти процесса INFINITY-AGENT) ---------- */
const COOKIE_JAR = new Map(); // session -> [{ name, value, domain, hostOnly, path, expires, secure, httpOnly }]
const COOKIE_MAX_SESSIONS = 50;
const COOKIE_MAX_PER_SESSION = 200;

function cookieSessionKey(raw) {
  return String(raw === undefined || raw === null ? '' : raw).trim().slice(0, 80) || 'default';
}

function defaultCookiePath(pathname) {
  const p = String(pathname || '/');
  if (!p.startsWith('/') || p === '/') return '/';
  const idx = p.lastIndexOf('/');
  return idx <= 0 ? '/' : p.slice(0, idx);
}

function parseSetCookie(line, reqUrl) {
  const parts = String(line || '').split(';');
  const first = parts.shift() || '';
  const eq = first.indexOf('=');
  if (eq <= 0) return null;
  const name = first.slice(0, eq).trim();
  const value = first.slice(eq + 1).trim();
  if (!name) return null;
  const host = reqUrl.hostname.toLowerCase();
  const cookie = {
    name, value, domain: host, hostOnly: true, path: defaultCookiePath(reqUrl.pathname),
    expires: null, secure: false, httpOnly: false,
  };
  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) continue;
    const i = part.indexOf('=');
    const k = (i >= 0 ? part.slice(0, i) : part).trim().toLowerCase();
    const v = i >= 0 ? part.slice(i + 1).trim() : '';
    if (k === 'domain' && v) {
      const d = v.replace(/^\./, '').toLowerCase();
      if (host === d || host.endsWith('.' + d)) { cookie.domain = d; cookie.hostOnly = false; }
    } else if (k === 'path' && v.startsWith('/')) {
      cookie.path = v;
    } else if (k === 'secure') {
      cookie.secure = true;
    } else if (k === 'httponly') {
      cookie.httpOnly = true;
    } else if (k === 'max-age') {
      const n = Number(v);
      if (Number.isFinite(n)) cookie.expires = Date.now() + n * 1000;
    } else if (k === 'expires' && cookie.expires === null) {
      const t = Date.parse(v);
      if (Number.isFinite(t)) cookie.expires = t;
    }
  }
  return cookie;
}

function storeResponseCookies(sessionKey, reqUrl, headers) {
  let lines = [];
  try { if (typeof headers.getSetCookie === 'function') lines = headers.getSetCookie(); } catch { lines = []; }
  if (!lines || !lines.length) {
    const one = headers.get && headers.get('set-cookie');
    if (one) lines = [one];
  }
  if (!lines || !lines.length) return [];
  let jar = COOKIE_JAR.get(sessionKey);
  if (!jar) {
    if (COOKIE_JAR.size >= COOKIE_MAX_SESSIONS) {
      const oldest = COOKIE_JAR.keys().next().value;
      if (oldest !== undefined) COOKIE_JAR.delete(oldest);
    }
    jar = [];
    COOKIE_JAR.set(sessionKey, jar);
  }
  const names = [];
  for (const line of lines) {
    const c = parseSetCookie(line, reqUrl);
    if (!c) continue;
    names.push(c.name);
    jar = jar.filter((x) => !(x.name === c.name && x.domain === c.domain && x.path === c.path));
    const expired = (c.expires !== null && c.expires <= Date.now()) || /(?:^|;)\s*max-age\s*=\s*0(?:\s*;|$)/i.test(String(line));
    if (!expired) jar.push(c);
  }
  const now = Date.now();
  jar = jar.filter((x) => x.expires === null || x.expires > now);
  if (jar.length > COOKIE_MAX_PER_SESSION) jar = jar.slice(jar.length - COOKIE_MAX_PER_SESSION);
  // Чистим сессию, если cookie не осталось (кроме явно созданной с нулём — не храним пустые)
  if (jar.length) COOKIE_JAR.set(sessionKey, jar); else COOKIE_JAR.delete(sessionKey);
  return names;
}

function cookiesForUrl(sessionKey, url) {
  const jar = COOKIE_JAR.get(sessionKey);
  if (!jar || !jar.length) return [];
  const host = url.hostname.toLowerCase();
  const reqPath = url.pathname || '/';
  const secure = url.protocol === 'https:';
  const now = Date.now();
  return jar.filter((c) => {
    if (c.expires !== null && c.expires <= now) return false;
    if (c.secure && !secure) return false;
    const hostOk = c.hostOnly ? host === c.domain : (host === c.domain || host.endsWith('.' + c.domain));
    if (!hostOk) return false;
    if (reqPath === c.path) return true;
    if (c.path === '/') return reqPath.startsWith('/');
    return reqPath.startsWith(c.path.endsWith('/') ? c.path : c.path + '/');
  }).sort((a, b) => b.path.length - a.path.length);
}

module.exports = [
  {
    name: 'http_request',
    description: 'HTTP-запрос произвольным методом (GET/POST/PUT/PATCH/DELETE) с заголовками и телом — для работы с API. Для чтения обычных страниц лучше fetch_url. Возвращает статус, заголовки и тело (текст/JSON, обрезанное). Поддерживает cookie-сессии: укажи session (имя сессии, по умолчанию "default") — Set-Cookie ответа сохраняются в памяти INFINITY-AGENT и автоматически отправляются на следующие запросы с тем же session (включая редиректы 301/302/303/307/308). Так можно войти (POST логина), затем обращаться к защищённым страницам/API без curl. Куки живут до перезапуска сервера; для разделения аккаунтов/сайтов используй разные session.',
    parameters: {
      type: 'object',
      properties: {
        method: { type: 'string', description: 'HTTP-метод (по умолчанию GET)' },
        url: { type: 'string', description: 'http(s):// адрес' },
        headers: { type: 'object', description: 'Заголовки, напр. {"Authorization": "Bearer ...", "Content-Type": "application/json"}' },
        body: { description: 'Тело запроса: строка или объект (будет отправлен как JSON)' },
        max_chars: { type: 'number', description: 'Максимум символов тела в ответе (по умолчанию 8000)' },
        session: { type: 'string', description: 'Имя cookie-сессии (по умолчанию "default"); куки сохраняются между вызовами http_request' },
        use_cookies: { type: 'boolean', description: 'Отправлять сохранённые куки сессии (по умолчанию true)' },
        save_cookies: { type: 'boolean', description: 'Сохранять Set-Cookie из ответа (по умолчанию true)' },
        clear_cookies: { type: 'boolean', description: 'Очистить cookie-сессию перед запросом (например, для выхода/нового логина)' },
      },
      required: ['url'],
    },
    async execute(args) {
      const initialUrl = new URL(args.url);
      if (!['http:', 'https:'].includes(initialUrl.protocol)) throw new Error('Только http/https');
      const initialMethod = String(args.method || 'GET').toUpperCase();
      const maxChars = Math.min(args.max_chars || 8000, 30000);
      const jarSession = cookieSessionKey(args.session);
      const useCookies = args.use_cookies !== false;
      const saveCookies = args.save_cookies !== false;
      if (args.clear_cookies) COOKIE_JAR.delete(jarSession);
      const baseHeaders = { 'User-Agent': UA, ...(args.headers && typeof args.headers === 'object' ? args.headers : {}) };
      let initialBody;
      if (args.body !== undefined && args.body !== null && initialMethod !== 'GET' && initialMethod !== 'HEAD') {
        if (typeof args.body === 'object') {
          initialBody = JSON.stringify(args.body);
          if (!baseHeaders['Content-Type'] && !baseHeaders['content-type']) baseHeaders['Content-Type'] = 'application/json';
        } else {
          initialBody = String(args.body);
        }
      }
      let curUrl = initialUrl;
      let curMethod = initialMethod;
      let curBody = initialBody;
      let res = null;
      let redirects = 0;
      const sentNames = new Set();
      const savedNames = [];
      const signal = AbortSignal.timeout(30000);
      while (true) {
        const h = { ...baseHeaders };
        if (useCookies) {
          const jarCookies = cookiesForUrl(jarSession, curUrl);
          if (jarCookies.length) {
            for (const c of jarCookies) sentNames.add(c.name);
            const ck = jarCookies.map((c) => `${c.name}=${c.value}`).join('; ');
            const existingKey = Object.keys(h).find((k) => k.toLowerCase() === 'cookie');
            if (existingKey) h[existingKey] = h[existingKey] + '; ' + ck;
            else h.Cookie = ck;
          }
        }
        res = await fetch(curUrl, { method: curMethod, headers: h, body: curBody, redirect: 'manual', signal });
        if (saveCookies) {
          const names = storeResponseCookies(jarSession, curUrl, res.headers);
          for (const n of names) savedNames.push(n);
        }
        const loc = res.headers.get('location');
        if (loc && [301, 302, 303, 307, 308].includes(res.status) && redirects < 10) {
          let nextUrl = null;
          try { nextUrl = new URL(loc, curUrl); } catch { nextUrl = null; }
          if (nextUrl && ['http:', 'https:'].includes(nextUrl.protocol)) {
            try { if (res.body && typeof res.body.cancel === 'function') await res.body.cancel(); } catch { /* */ }
            if (res.status === 303 || ((res.status === 301 || res.status === 302) && curMethod === 'POST')) {
              if (curMethod !== 'HEAD') curMethod = 'GET';
              curBody = undefined;
              for (const k of Object.keys(baseHeaders)) if (/^(content-type|content-length)$/i.test(k)) delete baseHeaders[k];
            }
            curUrl = nextUrl;
            redirects++;
            continue;
          }
        }
        break;
      }
      const ctype = res.headers.get('content-type') || '';
      let text;
      if (ctype.includes('text') || ctype.includes('json') || ctype.includes('xml') || !ctype) {
        text = await res.text();
        if (ctype.includes('html')) text = htmlToText(text);
      } else {
        const len = res.headers.get('content-length');
        text = `[бинарные данные, Content-Type: ${ctype}, размер: ${len || 'неизвестно'}]`;
      }
      const truncated = text.length > maxChars;
      if (truncated) text = text.slice(0, maxChars);
      const hdrs = [...res.headers.entries()].slice(0, 10).map(([k, v]) => `${k}: ${v}`).join('\n');
      const cookieInfo = [];
      if (args.clear_cookies) cookieInfo.push('jar очищен');
      if (sentNames.size) cookieInfo.push('отправлено: ' + [...sentNames].join(', '));
      if (savedNames.length) cookieInfo.push('сохранено: ' + [...new Set(savedNames)].join(', '));
      const cookieLine = cookieInfo.length ? `\nCookie-сессия «${jarSession}»: ${cookieInfo.join(' · ')}` : '';
      return `HTTP ${res.status} ${res.statusText} (${curMethod} ${curUrl.host}${curUrl.pathname})${cookieLine}\n${hdrs}\n\n${text}${truncated ? '\n… [обрезано]' : ''}`;
    },
  },
  {
    name: 'web_search',
    description: 'Поиск в интернете (DuckDuckGo): заголовки, ссылки и сниппеты. Используй, когда нужен новый факт из сети и ты не знаешь точный URL. Потом открой нужную страницу через fetch_url.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Поисковый запрос' },
        max_results: { type: 'number', description: 'Сколько результатов (по умолчанию 6, максимум 10)' },
      },
      required: ['query'],
    },
    async execute(args) {
      const q = String(args.query || '').trim();
      if (!q) throw new Error('query пустой');
      const max = Math.min(Math.max(Number(args.max_results) || 6, 1), 10);
      const results = await ddgSearch(q, max);
      return results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}${r.snippet ? '\n   ' + r.snippet : ''}`).join('\n\n');
    },
  },
  {
    name: 'fetch_url',
    description: 'Загрузить страницу или текст по URL (GET). Для HTML возвращает извлечённый текст. Используй для чтения документации, новостей, API-ответов.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'http(s):// адрес' },
        max_chars: { type: 'number', description: 'Максимум символов в ответе (по умолчанию 8000)' },
      },
      required: ['url'],
    },
    async execute(args) {
      const url = new URL(args.url);
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Только http/https');
      const maxChars = Math.min(args.max_chars || 8000, 30000);
      const res = await fetch(url, {
        redirect: 'follow',
        signal: AbortSignal.timeout(30000),
        headers: { 'User-Agent': UA },
      });
      const ctype = res.headers.get('content-type') || '';
      if (!ctype.includes('text') && !ctype.includes('json') && !ctype.includes('xml')) {
        const len = res.headers.get('content-length');
        return `HTTP ${res.status} ${res.statusText}\nContent-Type: ${ctype || 'неизвестно'}\nБинарные данные (размер: ${len || 'неизвестно'}) — не извлекаю текст.`;
      }
      let text = await res.text();
      if (ctype.includes('html')) text = htmlToText(text);
      const truncated = text.length > maxChars;
      if (truncated) text = text.slice(0, maxChars);
      return `HTTP ${res.status} ${res.statusText}\nContent-Type: ${ctype}\n\n${text}${truncated ? '\n… [обрезано]' : ''}`;
    },
  },
  {
    name: 'download_file',
    description: 'Скачать файл по http(s)-ссылке в рабочую папку (картинки, архивы, PDF, CSV, бинарники и т. п.). По умолчанию сохраняет в downloads/<имя из URL>; можно указать path. Лимит размера — max_size_mb (по умолчанию 50, максимум 200). Существующий файл не перезаписывается без overwrite:true. Возвращает путь, размер, Content-Type и итоговый URL.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'http(s):// адрес файла' },
        path: { type: 'string', description: 'Куда сохранить относительно рабочей папки (необязательно; по умолчанию downloads/<имя>)' },
        overwrite: { type: 'boolean', description: 'Перезаписать существующий файл (по умолчанию false)' },
        max_size_mb: { type: 'number', description: 'Максимальный размер в МБ (по умолчанию 50, максимум 200)' },
      },
      required: ['url'],
    },
    async execute(args, ctx) {
      const fs = require('fs');
      const fsp = fs.promises;
      const pathMod = require('path');
      const { Readable } = require('stream');
      const { pipeline } = require('stream/promises');
      let url;
      try { url = new URL(String(args.url || '').trim()); } catch { throw new Error('Некорректный URL'); }
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Только http/https');
      const maxMb = Math.min(Math.max(Number(args.max_size_mb) || 50, 0.1), 200);
      const maxBytes = Math.round(maxMb * 1024 * 1024);
      let rel = String(args.path || '').trim();
      if (!rel) {
        let base = '';
        try { base = decodeURIComponent(pathMod.posix.basename(url.pathname)); } catch { base = pathMod.posix.basename(url.pathname); }
        base = base.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').replace(/^\.+/, '').trim().slice(0, 120);
        if (!base) base = 'download-' + Date.now().toString(36);
        rel = 'downloads/' + base;
      }
      const abs = pathMod.resolve(ctx.root, rel);
      const relCheck = pathMod.relative(ctx.root, abs);
      if (relCheck.startsWith('..') || pathMod.isAbsolute(relCheck)) throw new Error('путь сохранения вне рабочей папки');
      // защита ядра INFINITY-AGENT (когда рабочая папка — сам INFINITY-AGENT)
      const appRoot = ctx.appRoot || (ctx.registry && ctx.registry.root) || null;
      if (appRoot && pathMod.resolve(ctx.root) === pathMod.resolve(appRoot)) {
        const relNorm = relCheck.replace(/\\/g, '/');
        const core = ['server.js', 'package.json', 'src/', 'public/', 'test/'];
        if (core.some((p) => relNorm === (p.endsWith('/') ? p.slice(0, -1) : p) || relNorm.startsWith(p))) {
          throw new Error('нельзя сохранить файл в защищённое ядро INFINITY-AGENT');
        }
      }
      if (fs.existsSync(abs) && !args.overwrite) throw new Error(`Файл уже существует: ${relCheck.replace(/\\/g, '/')}. Укажи overwrite:true или другое имя.`);
      let res;
      try {
        res = await fetch(url, { redirect: 'follow', headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(60000) });
      } catch (e) { throw new Error('Не удалось скачать: ' + (e.message || e)); }
      if (!res.ok) throw new Error(`Сервер вернул HTTP ${res.status} ${res.statusText}`);
      const ctype = res.headers.get('content-type') || 'application/octet-stream';
      const declared = Number(res.headers.get('content-length') || 0);
      if (declared && declared > maxBytes) throw new Error(`Файл слишком большой: ${Math.round(declared / 1048576)} МБ (лимит ${maxMb} МБ). Увеличь max_size_mb.`);
      await fsp.mkdir(pathMod.dirname(abs), { recursive: true });
      const tmp = abs + '.part-' + Date.now().toString(36);
      let size = 0;
      try {
        if (res.body && typeof Readable.fromWeb === 'function') {
          const nodeStream = Readable.fromWeb(res.body);
          nodeStream.on('data', (chunk) => {
            size += chunk.length;
            if (size > maxBytes) nodeStream.destroy(new Error(`Файл превысил лимит ${maxMb} МБ`));
          });
          await pipeline(nodeStream, fs.createWriteStream(tmp));
        } else {
          const buf = Buffer.from(await res.arrayBuffer());
          if (buf.length > maxBytes) throw new Error(`Файл превысил лимит ${maxMb} МБ`);
          size = buf.length;
          await fsp.writeFile(tmp, buf);
        }
        await fsp.rename(tmp, abs);
      } catch (e) {
        try { await fsp.unlink(tmp); } catch { /* */ }
        throw new Error('Скачивание прервано: ' + (e.message || e));
      }
      const relOut = pathMod.relative(ctx.root, abs).replace(/\\/g, '/');
      const kb = Math.max(1, Math.round(size / 1024));
      const hint = /text\/|json|xml|csv/.test(ctype)
        ? ' Это текст/JSON — можно прочитать через read_file.'
        : (/^image\//.test(ctype) || /\.(png|jpe?g|webp|gif|bmp)$/i.test(abs)
          ? ` Это изображение — можно посмотреть через view_image path="${relOut}".`
          : (/pdf|docx|epub/i.test(ctype) || /\.(pdf|docx|epub|fb2|rtf|odt)$/i.test(abs)
            ? ` Это документ — текст извлечёт read_document path="${relOut}".`
            : ''));
      return `Скачано: ${relOut} (${kb} КБ · ${ctype})${res.url && res.url !== url.toString() ? ' ← ' + res.url : ''}.${hint}`;
    },
  },
];
