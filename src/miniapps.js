'use strict';
// Мини-приложения INFINITY-AGENT: самостоятельные HTML-страницы, которые создаёт агент.
// Хранятся в data/miniapps/<slug>/index.html (+ meta.json) и показываются в модалке miniapps.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,60}$/;
const MAX_HTML = 2 * 1024 * 1024; // 2 МБ на страницу
const DEFAULT_DIR = path.join(__dirname, '..', 'data', 'miniapps');

const TRANSLIT = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y',
  к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f',
  х: 'h', ц: 'c', ч: 'ch', ш: 'sh', щ: 'sch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
};

function slugify(value) {
  const src = String(value || '').toLowerCase();
  let out = '';
  for (const ch of src) out += Object.prototype.hasOwnProperty.call(TRANSLIT, ch) ? TRANSLIT[ch] : ch;
  return out
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50)
    .replace(/-+$/g, '');
}

function extractTitle(html) {
  const m = String(html || '').match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? m[1].replace(/\s+/g, ' ').trim().slice(0, 120) : '';
}

function escapeTitle(s) {
  return String(s || '').replace(/[<>&"]/g, '');
}

/** Иконка мини-приложения: эмодзи, имя встроенной иконки или URL картинки (без управляющих символов и угловых скобок). */
function cleanIcon(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/[\u0000-\u001f\u007f<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

/** Обернуть фрагмент в полноценный HTML-документ, если агент прислал не документ. */
function ensureHtmlDocument(html, title) {
  if (/<html[\s>]/i.test(html) || /<!doctype\s+html/i.test(html)) return html;
  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeTitle(title || 'Мини-приложение')}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; margin: 0; padding: 24px; background: #f5f5f7; color: #1d1d1f; }
</style>
</head>
<body>
${html}
</body>
</html>`;
}

function escapeHtmlAttr(v) {
  return String(v === undefined || v === null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function safeJsonForScript(obj) {
  return JSON.stringify(obj).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

/** HMAC-токен мини-приложения: привязан к API_TOKEN сервера, slug и профилю. */
function miniappToken(secret, slug, profileId) {
  return crypto.createHmac('sha256', String(secret || ''))
    .update('miniapp:' + String(slug || '') + ':' + String(profileId || ''))
    .digest('hex');
}

/** Вставить в HTML мини-приложения конфиг и SDK INFINITY-AGENT (window.ferst). */
function injectMiniappSdk(html, { slug = '', profileId = '', token = '', apiBase = '/miniapp-api' } = {}) {
  if (!html || typeof html !== 'string') return html;
  if (html.includes('window.FERST_MINIAPP=')) return html;
  const cfg = {
    slug: String(slug || ''),
    profileId: String(profileId || ''),
    token: String(token || ''),
    apiBase: String(apiBase || '/miniapp-api').replace(/\/+$/, ''),
  };
  const snippet = '<meta name="ferst-miniapp" content="' + escapeHtmlAttr(cfg.slug) + '">' +
    '<meta name="ferst-miniapp-token" content="' + escapeHtmlAttr(cfg.token) + '">' +
    '<script>window.FERST_MINIAPP=' + safeJsonForScript(cfg) + ';</script>' +
    '<script src="' + escapeHtmlAttr(cfg.apiBase) + '/sdk.js"></script>';
  if (/<head\b[^>]*>/i.test(html)) return html.replace(/<head\b[^>]*>/i, (m) => m + snippet);
  if (/<html\b[^>]*>/i.test(html)) return html.replace(/<html\b[^>]*>/i, (m) => m + '<head>' + snippet + '</head>');
  return snippet + html;
}

class MiniApps {
  constructor(baseDir = DEFAULT_DIR) {
    this.dir = baseDir;
    this.listeners = new Set();
  }

  async init() {
    await fsp.mkdir(this.dir, { recursive: true });
  }

  on(fn) {
    if (typeof fn === 'function') this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  _emit(type, payload) {
    for (const fn of [...this.listeners]) {
      try { fn({ type, ...payload }); } catch { /* слушатель не должен ломать сохранение */ }
    }
  }

  _dirFor(slug) {
    if (!SLUG_RE.test(String(slug || ''))) throw new Error('Некорректный slug мини-приложения');
    return path.join(this.dir, slug);
  }

  _item(slug, meta, st) {
    return {
      slug,
      title: meta.title || slug,
      description: meta.description || '',
      icon: meta.icon || '',
      createdAt: meta.createdAt || (st ? Math.round(st.birthtimeMs) : Date.now()),
      updatedAt: meta.updatedAt || (st ? Math.round(st.mtimeMs) : Date.now()),
      size: st ? st.size : 0,
      url: `/miniapps/${slug}/`,
    };
  }

  async list() {
    await fsp.mkdir(this.dir, { recursive: true });
    let entries = [];
    try { entries = await fsp.readdir(this.dir, { withFileTypes: true }); } catch { return []; }
    const out = [];
    for (const e of entries) {
      if (!e.isDirectory() || !SLUG_RE.test(e.name)) continue;
      try {
        const st = await fsp.stat(path.join(this.dir, e.name, 'index.html'));
        let meta = {};
        try { meta = JSON.parse(await fsp.readFile(path.join(this.dir, e.name, 'meta.json'), 'utf8')); } catch { /* нет meta */ }
        out.push(this._item(e.name, meta, st));
      } catch { /* не мини-приложение */ }
    }
    out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return out;
  }

  async get(slug) {
    const dir = this._dirFor(slug);
    const html = await fsp.readFile(path.join(dir, 'index.html'), 'utf8');
    let meta = {};
    try { meta = JSON.parse(await fsp.readFile(path.join(dir, 'meta.json'), 'utf8')); } catch { /* */ }
    const st = await fsp.stat(path.join(dir, 'index.html'));
    return { ...this._item(slug, meta, st), html };
  }

  async save({ title, description = '', slug = '', html, icon, overwrite = false }) {
    await fsp.mkdir(this.dir, { recursive: true });
    const rawHtml = String(html === undefined || html === null ? '' : html);
    if (!rawHtml.trim()) throw new Error('Пустой HTML мини-приложения');
    if (rawHtml.length > MAX_HTML) throw new Error('HTML больше 2 МБ — уменьши страницу');

    const finalTitle = String(title || '').trim().slice(0, 120) || extractTitle(rawHtml) || 'Мини-приложение';
    const explicitSlug = String(slug || '').trim().length > 0;
    let finalSlug = explicitSlug ? slugify(slug) : slugify(finalTitle);
    if (!finalSlug) {
      if (explicitSlug) throw new Error('Slug должен содержать латинские буквы или цифры');
      finalSlug = 'miniapp-' + Date.now().toString(36);
    }

    if (explicitSlug) {
      if (!SLUG_RE.test(finalSlug)) throw new Error('Некорректный slug: используй латиницу, цифры и дефис');
      if (!overwrite && fs.existsSync(path.join(this.dir, finalSlug, 'index.html'))) {
        throw new Error(`Мини-приложение «${finalSlug}» уже существует. Передай overwrite:true, чтобы обновить его.`);
      }
    } else if (!overwrite) {
      // авто-slug из названия: если занят — добавляем суффикс
      const base = finalSlug;
      let n = 2;
      while (fs.existsSync(path.join(this.dir, finalSlug, 'index.html'))) {
        finalSlug = `${base}-${n}`;
        n++;
      }
    }

    const dir = this._dirFor(finalSlug);
    await fsp.mkdir(dir, { recursive: true });
    let prev = {};
    try { prev = JSON.parse(await fsp.readFile(path.join(dir, 'meta.json'), 'utf8')); } catch { /* новое */ }
    const now = Date.now();
    const doc = ensureHtmlDocument(rawHtml, finalTitle);
    await fsp.writeFile(path.join(dir, 'index.html'), doc, 'utf8');
    // Иконку можно задать эмодзи, именем встроенной иконки или URL картинки; при обновлении без icon — сохраняем прежнюю
    const finalIcon = icon !== undefined && icon !== null ? cleanIcon(icon) : cleanIcon(prev.icon || '');
    const meta = {
      slug: finalSlug,
      title: finalTitle,
      description: String(description || '').trim().slice(0, 500),
      icon: finalIcon,
      createdAt: prev.createdAt || now,
      updatedAt: now,
    };
    await fsp.writeFile(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8');
    const st = await fsp.stat(path.join(dir, 'index.html'));
    const item = this._item(finalSlug, meta, st);
    this._emit('saved', { slug: finalSlug, miniapp: item });
    return item;
  }

  async remove(slug) {
    const dir = this._dirFor(slug);
    if (!fs.existsSync(dir)) throw new Error('Мини-приложение не найдено');
    await fsp.rm(dir, { recursive: true, force: true });
    this._emit('deleted', { slug });
    return { slug };
  }

  /** Абсолютный путь к файлу внутри папки мини-приложения (или null при выходе за пределы). */
  resolveFile(slug, rel = 'index.html') {
    if (!SLUG_RE.test(String(slug || ''))) return null;
    const base = path.join(this.dir, String(slug));
    let clean = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!clean) clean = 'index.html';
    if (clean === 'meta.json') return null;
    const abs = path.resolve(base, clean);
    const check = path.relative(base, abs);
    if (!check || check.startsWith('..') || path.isAbsolute(check)) return null;
    return abs;
  }
}

const miniapps = new MiniApps();

module.exports = { MiniApps, miniapps, slugify, extractTitle, ensureHtmlDocument, cleanIcon, miniappToken, injectMiniappSdk, DEFAULT_DIR, SLUG_RE };
