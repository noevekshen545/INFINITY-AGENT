'use strict';
/**
 * Режим «Custom» заметок INFINITY-AGENT (порт custom_mode_module.py из InfinitySearch).
 *
 * ИИ превращает текст заметки в переиспользуемое интерактивное HTML-приложение.
 * Готовые шаблоны режимов (таблица, карточки, чек-лист, канбан, статистика)
 * лежат в public/notes-app/custom-templates; пользовательские шаблоны и
 * артефакты — в папке профиля (data/custom_modes и notes/_artifacts_).
 *
 * Безопасность: разметка, которую пишет ИИ или пользователь, очищается до
 * сохранения (вырезаются внешние ресурсы, сетевые вызовы, доступ к родителю,
 * localStorage/cookie и т. п.). iframe показывается с sandbox без same-origin.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA = require('./custom-mode-data.json');

const ARTIFACT_DIRNAME = '_artifacts_';
const MAX_ARTIFACT_BYTES = 512 * 1024;
const MAX_SOURCE_CHARS = 20000;
const MAX_PROMPT_CHARS = 4000;
const ARTIFACT_MAX_TOKENS = 50000;
const MODE_TEMPLATES = DATA.MODE_TEMPLATES;
const BUILTIN_TEMPLATES_DIR = path.join(__dirname, '..', 'public', 'notes-app', 'custom-templates');

const TRANSLIT = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y',
  к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f',
  х: 'h', ц: 'c', ч: 'ch', ш: 'sh', щ: 'sch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
};

/** Безопасное ASCII-имя файла (латиница/цифры/дефис), уникальное за счёт хэша при пустом результате. */
function slugify(text) {
  let raw = String(text == null ? '' : text);
  try { raw = raw.normalize('NFKC'); } catch { /* старые Node */ }
  raw = raw.trim().toLowerCase();
  if (!raw) raw = 'art';
  let s = '';
  for (const ch of raw) s += Object.prototype.hasOwnProperty.call(TRANSLIT, ch) ? TRANSLIT[ch] : ch;
  s = s.replace(/[^0-9a-z]+/g, '-').replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/g, '');
  if (!s) s = 'art-' + crypto.createHash('md5').update(raw, 'utf8').digest('hex').slice(0, 8);
  return s;
}

const MARKER_RE = /\[CUSTOM\]([A-Za-z0-9_-]+)/g;
function marker(slug) { return '[CUSTOM]' + slugify(slug); }
function findMarkers(text) {
  const out = [];
  const re = new RegExp(MARKER_RE.source, 'g');
  let m;
  while ((m = re.exec(String(text || '')))) { if (!out.includes(m[1])) out.push(m[1]); }
  return out;
}

/* ───────────────────────── промпты ───────────────────────── */

function buildPrompt(modeName, modePrompt, sourceText, templateHtml = '') {
  const mp = String(modePrompt || '').trim().slice(0, MAX_PROMPT_CHARS)
    || 'Сделай из текста заметки структурированное интерактивное приложение.';
  const src = String(sourceText || '').trim().slice(0, MAX_SOURCE_CHARS);
  const tpl = String(templateHtml || '').trim();
  if (tpl) {
    return 'Название режима: ' + (modeName || 'Custom') + '.\n\n'
      + 'ОПИСАНИЕ РЕЖИМА:\n' + mp + '\n\n'
      + DATA.TEMPLATE_INSTRUCTION + tpl
      + DATA.TEMPLATE_FOOTER + src;
  }
  return 'Название режима: ' + (modeName || 'Custom') + '.\n\n'
    + 'ОПИСАНИЕ РЕЖИМА (что нужно сделать):\n' + mp + '\n\n'
    + 'ТЕКСТ ЗАМЕТКИ (материал):\n' + src + '\n\n'
    + DATA.ARTIFACT_INSTRUCTION;
}

function buildTextPrompt(modeName, modePrompt, sourceText) {
  const mp = String(modePrompt || '').trim().slice(0, MAX_PROMPT_CHARS)
    || 'Приведи текст в порядок, не меняя смысла.';
  const src = String(sourceText || '').trim().slice(0, MAX_SOURCE_CHARS);
  return 'Название режима: ' + (modeName || 'Custom') + '.\n\n'
    + DATA.TEXT_INSTRUCTION + mp + '\n\n'
    + 'ТЕКСТ ЗАМЕТКИ:\n' + src;
}

function buildEditPrompt(editRequest, currentHtml) {
  const req = String(editRequest || '').trim().slice(0, MAX_PROMPT_CHARS)
    || 'Улучши приложение, не меняя его назначение.';
  const html = String(currentHtml || '').trim();
  return DATA.EDIT_INSTRUCTION + req + '\n\nТЕКУЩИЙ HTML ПРИЛОЖЕНИЯ:\n' + html;
}

function stripAnswerWrapper(raw) {
  if (!raw) return '';
  let text = String(raw).trim();
  const fence = /^```[a-zA-Z0-9_-]*\s*\n([\s\S]*?)\n?```\s*$/.exec(text);
  if (fence) return fence[1].trim();
  if (text.startsWith('```')) {
    text = text.replace(/^```[a-zA-Z0-9_-]*\s*\n?/, '').replace(/\n?```\s*$/, '');
    return text.trim();
  }
  const lines = text.split('\n');
  if (lines.length > 1) {
    const first = lines[0].trim();
    if (first.endsWith(':') && first.length < 120) return lines.slice(1).join('\n').trim();
  }
  return text;
}

/* ───────────────────── разбор ответа модели ───────────────────── */

function titleGuess(html) {
  const s = String(html || '');
  let m = /<h1[^>]*>([^<]{1,80})<\/h1>/i.exec(s);
  if (!m) m = /<title[^>]*>([^<]{1,80})<\/title>/i.exec(s);
  if (m) return m[1].trim();
  return 'Приложение';
}

function extractHtmlDocument(text) {
  const low = String(text || '').toLowerCase();
  let start = low.indexOf('<!doctype html');
  if (start === -1) start = low.indexOf('<html');
  if (start === -1) return '';
  let end = low.lastIndexOf('</html>');
  if (end === -1) end = text.length;
  else end += '</html>'.length;
  let doc = text.slice(start, end);
  const fence = doc.indexOf('```');
  if (fence !== -1) doc = doc.slice(0, fence);
  return doc.trim();
}

function braceBalance(text) {
  let depth = 0, inStr = false, esc = false;
  for (const ch of String(text || '')) {
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') depth--;
  }
  return depth;
}

function firstJsonObject(text) {
  const s = String(text || '');
  let start = s.indexOf('{');
  while (start !== -1) {
    let depth = 0, inStr = false, esc = false, broke = false;
    for (let i = start; i < s.length; i++) {
      const ch = s[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          try {
            const obj = JSON.parse(s.slice(start, i + 1));
            if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj;
          } catch { /* пробуем следующий объект */ }
          broke = true;
          break;
        }
      }
    }
    start = s.indexOf('{', start + 1);
    if (broke) continue;
  }
  return null;
}

function parseArtifact(raw) {
  if (!raw) return { artifact: null, error: 'Пустой ответ модели' };
  const text = String(raw).trim();
  const candidates = [];
  const fence = /```(?:json|html|javascript|js)?\s*([\s\S]*?)```/i.exec(text);
  if (fence) candidates.push(fence[1].trim());
  candidates.push(text);
  for (const cand of candidates) {
    const obj = firstJsonObject(cand);
    if (obj && typeof obj === 'object') {
      const html = obj.html || obj.code || obj.body || '';
      if (typeof html === 'string' && html.includes('<')) {
        return {
          artifact: {
            title: String(obj.title || titleGuess(html)).slice(0, 120),
            type: String(obj.type || 'custom').slice(0, 32),
            html,
          },
          error: '',
        };
      }
    }
  }
  const doc = extractHtmlDocument(text);
  if (doc) return { artifact: { title: titleGuess(doc).slice(0, 120), type: 'custom', html: doc }, error: '' };
  return { artifact: null, error: 'Не удалось разобрать ответ модели как JSON с полем html' };
}

const UNAVAILABLE_MARKERS = [
  'winerror 10061', 'winerror 10060', 'connection refused',
  'подключение не установлено', 'connectionerror', 'connection aborted',
  'недоступен', 'unreachable', 'timed out', 'таймаут',
  'fetch failed', 'econnrefused', 'enotfound', 'failed to fetch', 'network error',
];
function looksUnavailable(raw) {
  const low = String(raw || '').toLowerCase();
  if (!low) return false;
  if (low.length > 400) return false;
  if (low.includes('<html') || low.includes('<!doctype')) return false;
  return UNAVAILABLE_MARKERS.some((m) => low.includes(m));
}

function looksTruncated(raw) {
  const text = String(raw || '');
  if (!text.trim()) return true;
  const low = text.toLowerCase();
  if (low.includes('<!doctype html') || low.includes('<html')) return !low.includes('</html>');
  return braceBalance(text) > 0;
}

/* ───────────────────── очистка разметки ───────────────────── */

const NETWORK_PATTERNS = [
  ['\\bfetch\\s*\\(', 'fetch()'],
  ['\\bXMLHttpRequest\\b', 'XMLHttpRequest'],
  ['\\bWebSocket\\b', 'WebSocket'],
  ['\\bEventSource\\b', 'EventSource'],
  ['\\bnavigator\\s*\\.\\s*sendBeacon\\b', 'sendBeacon'],
  ['\\bimport\\s*\\(', 'динамический import()'],
  ['\\bnew\\s+Worker\\b', 'Web Worker'],
  ['\\bnew\\s+SharedWorker\\b', 'SharedWorker'],
  ['\\bdocument\\s*\\.\\s*cookie\\b', 'document.cookie'],
  ['\\blocalStorage\\b', 'localStorage'],
  ['\\bsessionStorage\\b', 'sessionStorage'],
  ['\\bindexedDB\\b', 'indexedDB'],
  ['\\btop\\s*\\.\\s*location\\b', 'top.location'],
  ['\\bparent\\s*\\.\\s*postMessage\\b', 'parent.postMessage'],
  ['\\bwindow\\s*\\.\\s*opener\\b', 'window.opener'],
  ['\\bwindow\\s*\\.\\s*top\\b', 'window.top'],
  ['\\bpostMessage\\s*\\(', 'postMessage()'],
  ['\\bsrcdoc\\b', 'srcdoc'],
];
const REMOTE_SRC_RE = /<\s*(script|iframe|link|img|embed|object|source)\b[^>]*?\b(src|href|data)\s*=\s*["']?\s*(?:https?:|\/\/|javascript:)/gi;
const REMOTE_IMPORT_RE = /<\s*script\b[^>]*\bsrc\s*=\s*["'][^"']+["']/gi;

function sanitizeHtml(html) {
  if (typeof html !== 'string') return { html: '', blocked: ['html не строка'] };
  let out = html;
  const blocked = [];
  out = out.replace(REMOTE_IMPORT_RE, () => { blocked.push('внешний <script src>'); return '<script>/* внешний скрипт удалён */'; });
  out = out.replace(REMOTE_SRC_RE, (m, tag) => { blocked.push('внешний ресурс (' + String(tag).toLowerCase() + ')'); return '<' + tag + ' data-blocked-src="1"'; });
  for (const [pattern, label] of NETWORK_PATTERNS) {
    if (new RegExp(pattern, 'i').test(out)) {
      blocked.push(label);
      out = out.replace(new RegExp(pattern, 'gi'), '/*заблокировано*/');
    }
  }
  out = out.replace(/@import\s+[^;]+;?/gi, '');
  out = out.trim();
  const buf = Buffer.from(out, 'utf8');
  if (buf.length > MAX_ARTIFACT_BYTES) {
    out = buf.subarray(0, MAX_ARTIFACT_BYTES).toString('utf8').replace(/\uFFFD+$/g, '');
    blocked.push('обрезано по размеру');
  }
  return { html: out, blocked };
}

/* ───────────────────── хранилище артефактов ───────────────────── */

function artifactsRoot(notesDir) { return path.join(notesDir, ARTIFACT_DIRNAME); }
function artifactDir(notesDir, noteId) { return path.join(artifactsRoot(notesDir), slugify(noteId || 'note')); }

function saveArtifact(notesDir, noteId, slug, title, html) {
  const s = slugify(slug) || 'artifact';
  const dir = artifactDir(notesDir, noteId);
  fs.mkdirSync(dir, { recursive: true });
  let doc = String(html || '');
  if (!/<!DOCTYPE/i.test(doc.slice(0, 200))) {
    doc = '<!DOCTYPE html>\n<html lang="ru"><head><meta charset="utf-8"></head><body>\n' + doc + '\n</body></html>';
  }
  fs.writeFileSync(path.join(dir, s + '.html'), doc, 'utf8');
  fs.writeFileSync(path.join(dir, s + '.json'), JSON.stringify({
    title: title || s,
    slug: s,
    note_id: String(noteId || ''),
    updated: Date.now() / 1000,
  }, null, 2), 'utf8');
  return s;
}

function readArtifact(notesDir, noteId, slug) {
  const s = slugify(slug);
  const fp = path.join(artifactDir(notesDir, noteId), s + '.html');
  try {
    if (!fs.statSync(fp).isFile()) return null;
    return fs.readFileSync(fp, 'utf8');
  } catch { return null; }
}

function listArtifacts(notesDir, noteId) {
  const dir = artifactDir(notesDir, noteId);
  const out = [];
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort(); } catch { return out; }
  for (const name of names) {
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      if (meta && typeof meta === 'object') out.push(meta);
    } catch { /* пропускаем битый метафайл */ }
  }
  // Последний в списке — самый свежий артефакт (его и показывает HTML-режим).
  out.sort((a, b) => (Number(a.updated) || 0) - (Number(b.updated) || 0) || String(a.slug || '').localeCompare(String(b.slug || '')));
  return out;
}

/* ───────────────────── шаблоны режимов ───────────────────── */

function profileTemplatesDir(dataDir) { return path.join(String(dataDir || ''), 'custom_modes'); }

function readTemplate(dataDir, key) {
  const s = slugify(key);
  if (!s) return null;
  for (const dir of [profileTemplatesDir(dataDir), BUILTIN_TEMPLATES_DIR]) {
    const fp = path.join(dir, s + '.html');
    try {
      if (fs.statSync(fp).isFile()) return fs.readFileSync(fp, 'utf8');
    } catch { /* ищем дальше */ }
  }
  return null;
}

function saveTemplate(dataDir, key, html) {
  const s = slugify(key);
  if (!s) throw new Error('Нужен ключ режима');
  const dir = profileTemplatesDir(dataDir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, s + '.html'), String(html || ''), 'utf8');
  return s;
}

/* ───────────────────── правка HTML в iframe ───────────────────── */

const EDIT_HELPER_JS = `
<script data-inf-edit-helper="1">
(function () {
  var on = false;

  function targets() {
    /* Элементы управления не делаем редактируемыми: кнопка и поле ввода
       внутри приложения должны продолжать работать, иначе поиск и
       сортировка сломаются ровно в тот момент, когда правят таблицу. */
    return Array.prototype.slice.call(
      document.querySelectorAll('input,select,textarea,button,a[href]')
    );
  }

  function turnOn() {
    if (on) return;
    on = true;
    document.body.setAttribute('contenteditable', 'true');
    document.body.style.outline = '2px dashed rgba(99,102,241,.7)';
    document.body.style.outlineOffset = '-6px';
    targets().forEach(function (n) { n.setAttribute('contenteditable', 'false'); });
  }

  function turnOff() {
    on = false;
    document.body.removeAttribute('contenteditable');
    document.body.style.outline = '';
  }

  function collect() {
    /* Служебный скрипт нужно убрать до отдачи: иначе он попадёт в файл и
       следующий раз приедет в составе приложения — и так на каждой правке. */
    document.querySelectorAll('[data-inf-edit-helper]').forEach(function (n) {
      n.parentNode && n.parentNode.removeChild(n);
    });
    if (on) turnOff();
    var html = '<!DOCTYPE html>\\n' + document.documentElement.outerHTML;
    parent.postMessage({ type: 'inf_edit_html', html: html }, '*');
  }

  window.addEventListener('message', function (ev) {
    var d = ev.data;
    if (!d) return;
    if (d.type === 'inf_edit_on') turnOn();
    else if (d.type === 'inf_edit_off') turnOff();
    else if (d.type === 'inf_edit_collect') collect();
  });
  parent.postMessage({ type: 'inf_edit_ready' }, '*');
}());
</script>
`;

function injectEditHelper(html) {
  const src = String(html || '');
  const low = src.toLowerCase();
  let close = low.lastIndexOf('</body>');
  if (close !== -1) return src.slice(0, close) + EDIT_HELPER_JS + src.slice(close);
  close = low.lastIndexOf('</html>');
  if (close !== -1) return src.slice(0, close) + EDIT_HELPER_JS + src.slice(close);
  return src + EDIT_HELPER_JS;
}

module.exports = {
  ARTIFACT_DIRNAME, MAX_ARTIFACT_BYTES, MAX_SOURCE_CHARS, MAX_PROMPT_CHARS, ARTIFACT_MAX_TOKENS,
  MODE_TEMPLATES, BUILTIN_TEMPLATES_DIR, REPAIR_INSTRUCTION: DATA.REPAIR_INSTRUCTION,
  slugify, marker, findMarkers,
  buildPrompt, buildTextPrompt, buildEditPrompt, stripAnswerWrapper,
  parseArtifact, titleGuess, extractHtmlDocument, braceBalance, firstJsonObject,
  looksUnavailable, looksTruncated, sanitizeHtml,
  artifactsRoot, artifactDir, saveArtifact, readArtifact, listArtifacts,
  profileTemplatesDir, readTemplate, saveTemplate,
  EDIT_HELPER_JS, injectEditHelper,
};
