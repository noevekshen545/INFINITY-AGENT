'use strict';
/**
 * Заметки INFINITY-AGENT — порт модуля заметок InfinitySearch (Aurora: список + редактор)
 * на Node.js без внешних зависимостей.
 *
 * Хранилище — на профиль (ctx.dataDir):
 *   data/notes/<id>.json                    — заметки (папка = подкаталог, inbox = корень)
 *   data/notes/_trash/…                     — корзина (мягкое удаление)
 *   data/notes/_attachments/<id>/…          — вложения заметок
 *   data/notes/_plugins/notes_templates.json — шаблоны заметок
 *   data/notes-tree.json                    — дерево папок для сайдбара
 *   data/notes-versions/<id>.json           — история версий (до 50)
 *   data/notes-comments/<id>.json           — комментарии к выделенному тексту
 *   data/notes-exports/                     — экспорт заметок
 *   data/quick-notes.json                   — быстрые заметки
 *
 * Формат заметки совместим с InfinitySearch: id, title, content, folder, tags,
 * favorite, pinned, archived, trashed, frontmatter, links, daily, created, updated,
 * order, scene (Excalidraw), sheet (Luckysheet).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const TRASH_DIR = '_trash';
const ATTACH_DIR = '_attachments';
const PLUGINS_DIR = '_plugins';
const DEFAULT_FOLDER = 'inbox';

// Системные папки: не показываются в списках/дереве/тегах (как в InfinitySearch).
const SYSTEM_FOLDERS = new Set([
  '_trash', '_attachments', '_plugins', '_exports', '_ai_answers', '_chat_sessions',
  '_memory', '_workspaces', '_book_categories', '_artifacts_',
]);

const DESC_LIMIT = 200;
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MAX_VERSIONS = 50;

const MIME_TYPES = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.bmp': 'image/bmp', '.ico': 'image/x-icon',
  '.pdf': 'application/pdf', '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8', '.json': 'application/json; charset=utf-8', '.xml': 'application/xml; charset=utf-8',
  '.log': 'text/plain; charset=utf-8', '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
  '.flac': 'audio/flac', '.aac': 'audio/aac', '.m4a': 'audio/mp4', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.mov': 'video/quicktime', '.avi': 'video/x-msvideo', '.mkv': 'video/x-matroska',
  '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.rtf': 'application/rtf', '.odt': 'application/vnd.oasis.opendocument.text',
  '.zip': 'application/zip', '.rar': 'application/vnd.rar', '.7z': 'application/x-7z-compressed',
  '.tar': 'application/x-tar', '.gz': 'application/gzip',
};
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.ico']);
const TEXT_EXT = new Set(['.txt', '.md', '.csv', '.json', '.xml', '.log', '.js', '.ts', '.py', '.html', '.css', '.yml', '.yaml']);
const ALLOWED_EXT = new Set([...Object.keys(MIME_TYPES)]);
const BOOL_FIELDS = ['favorite', 'pinned', 'archived', 'trashed'];
const EDITABLE_FIELDS = ['title', 'content', 'folder', 'tags', 'frontmatter', 'links', 'daily', 'order', 'scene', 'sheet', ...BOOL_FIELDS];

const LINK_TYPE_COLORS = {
  wiki: '#a78bfa', tag_pair: '#fbbf24', folder: '#818cf8', tag: '#34d399', backlink: '#f472b6', semantic: '#60a5fa',
};
const FOLDER_PALETTE = [
  ['#6366f1', '📘'], ['#ec4899', '📕'], ['#14b8a6', '📗'], ['#f59e0b', '📙'], ['#8b5cf6', '📔'], ['#ef4444', '📓'],
  ['#0ea5e9', '📒'], ['#22c55e', '📗'], ['#a855f7', '📘'], ['#f97316', '📙'], ['#06b6d4', '📔'], ['#eab308', '📒'],
];

const DEFAULT_TEMPLATES = [
  {
    id: 'meeting', name: '📋 Совещание', icon: '📋',
    content: '# Совещание\n\n**Дата:** {{date}}\n**Участники:** \n\n## Повестка\n\n\n## Решения\n\n\n## Задачи\n- [ ] \n',
  },
  {
    id: 'daily', name: '📅 Ежедневный отчёт', icon: '📅',
    content: '# {{title}}\n\n**Дата:** {{date}}\n\n## Сделано\n\n\n## В процессе\n\n\n## Планы на завтра\n',
  },
  {
    id: 'research', name: '🔬 Исследование', icon: '🔬',
    content: '# Исследование: \n\n**Дата:** {{date}}\n**Тема:** \n\n## Вопрос\n\n\n## Методология\n\n\n## Результаты\n\n\n## Выводы\n',
  },
  {
    id: 'idea', name: '💡 Идея', icon: '💡',
    content: '---\nstatus: idea\n---\n\n# Идея\n\n**Дата:** {{date}}\n\n## Суть\n\n\n## Почему это важно\n\n\n## Что дальше\n',
  },
  {
    id: 'project', name: '🛠 Проект', icon: '🛠',
    content: '---\nstatus: active\n---\n\n# Проект\n\n**Дата:** {{date}}\n**Дедлайн:** \n\n## Цель\n\n\n## Задачи\n- [ ] \n\n## Заметки\n',
  },
  {
    id: 'literature', name: '📚 Литература', icon: '📚',
    content: '---\nstatus: reading\n---\n\n# {{title}}\n\n**Автор:** \n**Год:** \n\n## О чём\n\n\n## Цитаты\n> \n\n## Выводы\n',
  },
];

/* ───────────────────────────── утилиты ───────────────────────────── */

function nowSec() { return Date.now() / 1000; }
function pad2(n) { return String(n).padStart(2, '0'); }
function todayLocal(d = new Date()) { return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; }
function dateLocal(ts) {
  if (!ts) return '';
  const d = new Date(ts * 1000);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
function timeHM(d = new Date()) { return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`; }
function sha1(s) { return crypto.createHash('sha1').update(String(s), 'utf8').digest('hex'); }
function isSystemFolder(name) { return !name || SYSTEM_FOLDERS.has(name) || name.startsWith('_') || name.startsWith('.'); }

function safeId(raw) {
  const id = String(raw == null ? '' : raw).trim();
  if (!id || id === '.' || id === '..' || id.length > 160) return '';
  if (/[\\/\0]/.test(id) || id.includes('..')) return '';
  return id;
}

function normFolder(raw) {
  let f = String(raw == null ? '' : raw).replace(/\\/g, '/').trim();
  f = f.replace(/^\/+|\/+$/g, '');
  if (!f || f === 'all' || f === DEFAULT_FOLDER) return DEFAULT_FOLDER;
  const segs = f.split('/').map((s) => s.trim()).filter((s) => s && s !== '.' && s !== '..');
  if (!segs.length) return DEFAULT_FOLDER;
  if (segs.some((s) => isSystemFolder(s))) return DEFAULT_FOLDER;
  return segs.join('/');
}

function safeFilename(name) {
  let s = String(name || '').replace(/[\\/:*?"<>|\0]/g, '_').replace(/\s+/g, ' ').trim();
  s = s.replace(/^\.+/, '');
  if (s.length > 140) {
    const ext = path.extname(s).slice(0, 16);
    s = s.slice(0, 140 - ext.length) + ext;
  }
  return s || 'file';
}

function cleanTitle(v) {
  const s = String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
  return s || 'Без названия';
}

function isDir(p) { try { return fs.statSync(p).isDirectory(); } catch { return false; } }
function isFile(p) { try { return fs.statSync(p).isFile(); } catch { return false; } }

function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function readJsonSafe(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function description(content) {
  if (!content) return '';
  const s = String(content).replace(/\s+/g, ' ').trim();
  return s.slice(0, DESC_LIMIT);
}

/* ───────────────────── markdown: заголовки, ссылки, теги ───────────────────── */

function parseHeadings(content) {
  if (!content) return [];
  const out = [];
  const used = new Map();
  const lines = String(content).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = /^(#{1,6})\s+(.+?)\s*#*$/.exec(lines[i]);
    if (!m) continue;
    const level = m[1].length;
    const text = m[2].trim();
    if (!text) continue;
    let slug = text.toLowerCase().replace(/[^\p{L}\p{N}_\- ]+/gu, '').trim().replace(/\s+/g, '-');
    slug = slug.replace(/-{2,}/g, '-') || 'section';
    const n = used.get(slug) || 0;
    used.set(slug, n + 1);
    if (n) slug = `${slug}-${n}`;
    out.push({ level, text, slug, line: i + 1 });
  }
  return out;
}

function rawLinkTargets(content, extraLinks) {
  const targets = [];
  const re = /\[\[([^\[\]]+?)\]\]/g;
  let m;
  while ((m = re.exec(content || ''))) {
    const t = m[1].split('|')[0].split('#')[0].trim();
    if (t) targets.push(t);
  }
  if (Array.isArray(extraLinks)) {
    for (const item of extraLinks) {
      const t = (item && typeof item === 'object') ? String(item.target || item.id || '').trim() : String(item || '').trim();
      if (t) targets.push(t);
    }
  }
  return targets;
}

function outgoingLinks(content, extraLinks) {
  const seen = new Set(), out = [];
  for (const t of rawLinkTargets(content, extraLinks)) {
    const k = t.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k); out.push(t);
  }
  return out;
}

function tagsInText(content) {
  const out = [];
  const re = /(?:^|\s)#([\p{L}\p{N}_/-]+)/gu;
  let m;
  while ((m = re.exec(content || ''))) out.push(m[1]);
  return [...new Set(out)];
}

function extractTags(art, content) {
  const tags = Array.isArray(art && art.tags) ? art.tags : [];
  if (tags.length) return [...new Set(tags.map((t) => String(t).trim()).filter(Boolean))];
  return tagsInText(content || '');
}

function detectNoteMode(art, content) {
  const raw = art && typeof art === 'object' ? art : {};
  if (raw.scene && typeof raw.scene === 'object' && Array.isArray(raw.scene.elements)) return 'excalidraw';
  if (raw.sheet) return 'luckysheet';
  const head = String(content || '').trimStart();
  if (head.startsWith('{"type":"luckysheet"')) return 'luckysheet';
  if (head.startsWith('{"type":"excalidraw"')) return 'excalidraw';
  return 'markdown';
}

function normalizeNote(art, folder, fname) {
  const nid = String(art.id || String(fname || '').replace(/\.json$/, '') || '');
  const content = typeof art.content === 'string' ? art.content : String(art.content == null ? '' : art.content);
  const tags = extractTags(art, content);
  const updated = Number(art.updated || art.created || 0) || 0;
  const created = Number(art.created || 0) || 0;
  const words = content.trim() ? content.trim().split(/\s+/).length : 0;
  return {
    id: nid,
    title: String(art.title || 'Без названия'),
    content,
    folder,
    tags,
    order: Number(art.order || 0) || 0,
    created,
    updated,
    modified: updated ? dateLocal(updated) : '',
    word_count: words,
    description: description(content),
    favorite: !!art.favorite,
    pinned: !!art.pinned,
    archived: !!art.archived,
    trashed: !!art.trashed,
    frontmatter: art.frontmatter && typeof art.frontmatter === 'object' && !Array.isArray(art.frontmatter) ? art.frontmatter : {},
    links: Array.isArray(art.links) ? art.links : [],
    daily: art.daily || '',
    trashed_at: art.trashed_at || 0,
    trash_path: art.trash_path || '',
    outgoing: outgoingLinks(content, art.links),
    headings: parseHeadings(content),
    scene: art.scene || null,
    sheet: art.sheet || null,
  };
}

/* ───────────────────── frontmatter (YAML-подмножество) ───────────────────── */

function coerceScalar(v) {
  const low = String(v).trim().toLowerCase();
  if (low === 'true' || low === 'yes' || low === 'да') return true;
  if (low === 'false' || low === 'no' || low === 'нет') return false;
  if (low === 'null' || low === 'none' || low === '~' || low === '') return null;
  const s = String(v).trim();
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(',').map((x) => coerceScalar(x.trim()));
  }
  if (/^-?\d+$/.test(s)) { const n = Number(s); if (Number.isSafeInteger(n)) return n; }
  if (/^-?\d+\.\d+$/.test(s)) { const n = Number(s); if (Number.isFinite(n)) return n; }
  return s.replace(/^["']|["']$/g, '');
}

function parseFrontmatter(content) {
  if (!content) return { props: {}, body: content || '' };
  const text = String(content).replace(/^\uFEFF/, '');
  if (!text.startsWith('---')) return { props: {}, body: content };
  const lines = text.split('\n');
  if (!lines.length || lines[0].trim() !== '---') return { props: {}, body: content };
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---' || lines[i].trim() === '...') { end = i; break; }
  }
  if (end < 0) return { props: {}, body: content };
  const data = {};
  let key = null;
  for (const raw of lines.slice(1, end)) {
    if (!raw.trim()) continue;
    const stripped = raw.trim();
    if (stripped.startsWith('- ') && key) {
      if (!Array.isArray(data[key])) data[key] = [];
      data[key].push(coerceScalar(stripped.slice(2).trim()));
      continue;
    }
    const idx = raw.indexOf(':');
    if (idx < 0) continue;
    key = raw.slice(0, idx).trim();
    const v = raw.slice(idx + 1).trim();
    data[key] = v === '' ? [] : coerceScalar(v);
  }
  const body = lines.slice(end + 1).join('\n');
  return { props: data, body };
}

function dumpFrontmatter(props, body = '') {
  const keys = Object.keys(props || {});
  if (!keys.length) return body || '';
  const out = ['---'];
  for (const k of keys) {
    const v = props[k];
    if (Array.isArray(v)) {
      out.push(`${k}:`);
      if (v.length) for (const item of v) out.push(`  - ${item}`);
    } else if (typeof v === 'boolean') {
      out.push(`${k}: ${v ? 'true' : 'false'}`);
    } else if (v !== null && v !== undefined && typeof v === 'object') {
      out.push(`${k}: ${JSON.stringify(v)}`);
    } else {
      out.push(`${k}: ${v === null || v === undefined ? '' : v}`);
    }
  }
  out.push('---');
  return out.join('\n') + '\n' + (body || '');
}

function splitProps(note) {
  const body = note.content || '';
  let props = { ...(note.frontmatter || {}) };
  const parsed = parseFrontmatter(body);
  if (!Object.keys(props).length) props = parsed.props;
  return { props, body: parsed.body };
}

function renderTemplate(content, title) {
  const now = new Date();
  const subs = {
    '{{date}}': todayLocal(now),
    '{{time}}': timeHM(now),
    '{{datetime}}': `${todayLocal(now)} ${timeHM(now)}`,
    '{{title}}': title || 'Без названия',
  };
  let out = String(content || '');
  for (const [k, v] of Object.entries(subs)) out = out.split(k).join(v);
  return out;
}

/* ───────────────────────────── класс хранилища ───────────────────────────── */

class NotesStore {
  constructor(dataDir, { apiToken = '', notesDir = null } = {}) {
    this.dataDir = dataDir;
    this.apiToken = apiToken || '';
    this.notesDir = notesDir || path.join(dataDir, 'notes');
    this.trashDir = path.join(this.notesDir, TRASH_DIR);
    this.attachDir = path.join(this.notesDir, ATTACH_DIR);
    this.treeFile = path.join(dataDir, 'notes-tree.json');
    this.versionsDir = path.join(dataDir, 'notes-versions');
    this.commentsDir = path.join(dataDir, 'notes-comments');
    this.exportsDir = path.join(dataDir, 'notes-exports');
    this.templatesFile = path.join(this.notesDir, PLUGINS_DIR, 'notes_templates.json');
    this.quickFile = path.join(dataDir, 'quick-notes.json');
    fs.mkdirSync(this.notesDir, { recursive: true });
    fs.mkdirSync(this.attachDir, { recursive: true });
  }

  apiUrl(u) {
    if (!this.apiToken || typeof u !== 'string' || !u.startsWith('/api/')) return u;
    if (/[?&]token=/.test(u)) return u;
    return u + (u.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(this.apiToken);
  }

  /* ── пути и обход ── */

  folderPath(folder) {
    const f = normFolder(folder);
    if (f === DEFAULT_FOLDER) return this.notesDir;
    const p = path.resolve(this.notesDir, ...f.split('/'));
    const root = path.resolve(this.notesDir);
    if (p !== root && !p.startsWith(root + path.sep)) return null;
    return p;
  }

  _walkRaw() {
    const rows = [];
    const walk = (dir, rel, inTrash) => {
      let ents;
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      ents.sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of ents) {
        if (ent.isDirectory()) {
          if (inTrash) { /* корзина плоская, но обойдём и вложенные */ }
          else if (isSystemFolder(ent.name)) continue;
          walk(path.join(dir, ent.name), rel ? rel + '/' + ent.name : ent.name, inTrash);
        } else if (ent.isFile() && ent.name.endsWith('.json') && !ent.name.startsWith('_')) {
          const fp = path.join(dir, ent.name);
          let art;
          try { art = JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { continue; }
          if (!art || typeof art !== 'object' || Array.isArray(art)) continue;
          if (inTrash) {
            if (!art.trashed) continue;
            rows.push({ art, folder: normFolder(art.folder || DEFAULT_FOLDER), fname: ent.name, filepath: fp, inTrash: true });
          } else {
            rows.push({ art, folder: rel || DEFAULT_FOLDER, fname: ent.name, filepath: fp, inTrash: false });
          }
        }
      }
    };
    walk(this.notesDir, '', false);
    if (isDir(this.trashDir)) walk(this.trashDir, '', true);
    return rows;
  }

  _iter(opts = {}) {
    const includeArchived = !!opts.includeArchived;
    const includeTrashed = !!opts.includeTrashed;
    return this._walkRaw().filter((r) => {
      if (!includeTrashed && (r.inTrash || r.art.trashed)) return false;
      if (!includeArchived && r.art.archived) return false;
      return true;
    });
  }

  _newId() {
    let id = String(Date.now());
    let n = 1;
    while (this._findFile(id)) id = `${Date.now()}_${n++}`;
    return id;
  }

  _findFile(id) {
    const sid = safeId(id);
    if (!sid) return null;
    const target = `${sid}.json`;
    const rows = this._walkRaw();
    const hit = rows.find((r) => r.fname === target || String(r.art.id || '') === sid);
    return hit || null;
  }

  /* ── чтение заметок ── */

  getRaw(id) {
    const hit = this._findFile(id);
    if (!hit) return null;
    const raw = { ...hit.art };
    raw.id = String(raw.id || hit.fname.replace(/\.json$/, ''));
    raw.folder = hit.inTrash ? normFolder(raw.folder || DEFAULT_FOLDER) : hit.folder;
    return raw;
  }

  getNote(id) {
    const hit = this._findFile(id);
    if (!hit) return null;
    const n = normalizeNote(hit.art, hit.folder, hit.fname);
    n._raw = hit.art;
    n._filepath = hit.filepath;
    n._folder = hit.folder;
    n._inTrash = hit.inTrash;
    return n;
  }

  _cardFields(note) {
    const content = note.content || '';
    let preview = content.slice(0, 200);
    const head = preview.trimStart();
    if (head.startsWith('{') && head.includes('"excalidraw"')) preview = 'Рисунок Excalidraw';
    else if (head.startsWith('{') && head.includes('"luckysheet"')) preview = 'Таблица';
    else if (!preview.trim() && note.scene) preview = 'Рисунок Excalidraw';
    else if (!preview.trim() && note.sheet) preview = 'Таблица';
    return {
      ...note,
      preview,
      mode: detectNoteMode(note, content),
      scene_present: !!(note.scene && typeof note.scene === 'object' && Array.isArray(note.scene.elements)),
      image_url: this._cardImageUrl(note.id, content),
    };
  }

  _cardImageUrl(nid, content) {
    const m = /!\[[^\]]*\]\(([^)]+)\)/.exec(content || '');
    if (!m) return '';
    const raw = m[1].trim();
    const dm = /^(data:image\/[a-z0-9.+-]+);base64,(.+)$/is.exec(raw);
    if (dm) {
      const b64 = dm[2].replace(/\s+/g, '');
      const h = sha1(b64).slice(0, 16);
      return this.apiUrl(`/api/notes/inline-image?note=${encodeURIComponent(nid)}&h=${h}`);
    }
    if (raw.startsWith('/api/notes/attachment')) return this.apiUrl(raw);
    return raw;
  }

  /* ── списки и поиск ── */

  _sortNotes(rows, sort) {
    const pin = (n) => (n.pinned ? 0 : 1);
    const cmp = (a, b) => {
      const p = pin(a) - pin(b); if (p) return p;
      if (sort === 'title') return String(a.title).toLowerCase().localeCompare(String(b.title).toLowerCase(), 'ru');
      if (sort === 'folder') {
        const f = String(a.folder).localeCompare(String(b.folder), 'ru'); if (f) return f;
        return String(a.title).toLowerCase().localeCompare(String(b.title).toLowerCase(), 'ru');
      }
      if (sort === 'created') return (b.created || 0) - (a.created || 0);
      if (sort === 'size') return (b.word_count || 0) - (a.word_count || 0);
      if (sort === 'manual') {
        const ao = Number(a.order || 0), bo = Number(b.order || 0);
        if ((ao === 0) !== (bo === 0)) return ao === 0 ? 1 : -1;
        if (ao !== bo) return ao - bo;
        return (b.updated || 0) - (a.updated || 0);
      }
      return (b.updated || 0) - (a.updated || 0);
    };
    return rows.sort(cmp);
  }

  listNotes({ folder = '', sort = 'date', view = 'active', tag = '', query = '', limit = null } = {}) {
    const viewName = String(view || 'active');
    const includeArchived = ['archived', 'all', 'favorites', 'pinned'].includes(viewName);
    const includeTrashed = ['trashed', 'all'].includes(viewName);
    const rows = [];
    for (const r of this._iter({ includeArchived: true, includeTrashed: true })) {
      const n = normalizeNote(r.art, r.folder, r.fname);
      const trashed = r.inTrash || !!r.art.trashed;
      if (viewName === 'active' && (n.archived || trashed)) continue;
      if (viewName === 'favorites' && !n.favorite) continue;
      if (viewName === 'pinned' && !n.pinned) continue;
      if (viewName === 'archived' && !n.archived) continue;
      if (viewName === 'trashed' && !trashed) continue;
      if (!['trashed', 'all'].includes(viewName) && trashed) continue;
      if (!includeArchived && n.archived) { /* уже отфильтровано выше для active */ }
      if (folder && folder !== 'all' && r.folder !== folder) continue;
      if (tag) {
        const t = String(tag).toLowerCase().replace(/^#/, '');
        if (!n.tags.some((x) => String(x).toLowerCase() === t)) continue;
      }
      if (query) {
        const hay = (n.title + ' ' + n.content).toLowerCase();
        if (!hay.includes(String(query).toLowerCase())) continue;
      }
      // как в InfinitySearch: поля карточки + полный набор полей заметки
      const card = this._cardFields(n);
      rows.push(card);
    }
    const sorted = this._sortNotes(rows, sort);
    const total = sorted.length;
    const articles = limit ? sorted.slice(0, Math.max(0, Number(limit) || 0)) : sorted;
    return { articles, total: limit ? articles.length : total };
  }

  listArticles(folder = '', sort = 'date') {
    const f = folder && folder !== 'all' ? normFolder(folder) : '';
    const rows = [];
    for (const r of this._iter({ includeArchived: true, includeTrashed: false })) {
      if (f && r.folder !== f) continue;
      const n = normalizeNote(r.art, r.folder, r.fname);
      const card = this._cardFields(n);
      delete card.content;
      rows.push(card);
    }
    const sorted = this._sortNotes(rows, sort);
    return { articles: sorted };
  }

  listByTag(tag) {
    const t = String(tag || '').toLowerCase().replace(/^#/, '');
    const rows = [];
    for (const r of this._iter({ includeArchived: true, includeTrashed: false })) {
      const n = normalizeNote(r.art, r.folder, r.fname);
      if (!n.tags.some((x) => String(x).toLowerCase() === t)) continue;
      rows.push(this._cardFields(n));
    }
    this._sortNotes(rows, 'date');
    return { articles: rows };
  }

  listTags() {
    const counts = new Map();
    for (const r of this._iter({ includeArchived: true, includeTrashed: false })) {
      for (const t of extractTags(r.art, r.art.content || '')) counts.set(t, (counts.get(t) || 0) + 1);
    }
    const tags = [...counts.entries()].map(([name, count]) => ({ name, count }))
      .sort((a, b) => (b.count - a.count) || a.name.toLowerCase().localeCompare(b.name.toLowerCase(), 'ru'));
    return { tags, total: tags.length };
  }

  renameTag(oldTag, newTag) {
    const oldN = String(oldTag || '').replace(/^#/, '').trim();
    const newN = String(newTag || '').replace(/^#/, '').trim();
    if (!oldN) return { error: 'Пустое имя тега' };
    if (!newN) return { error: 'Пустое новое имя тега' };
    let changed = 0;
    const re = new RegExp(`(^|\\s)#${oldN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[\\s.,;:!?])`, 'g');
    for (const r of this._iter({ includeArchived: true, includeTrashed: false })) {
      const art = { ...r.art };
      const tags = Array.isArray(art.tags) ? art.tags : [];
      const newTags = tags.map((t) => (String(t).toLowerCase() === oldN.toLowerCase() ? newN : String(t)));
      const body = String(art.content || '');
      const bodyNew = body.replace(re, (m, pre) => `${pre}#${newN}`);
      if (JSON.stringify(newTags) !== JSON.stringify(tags) || bodyNew !== body) {
        art.tags = newTags; art.content = bodyNew; art.updated = nowSec();
        writeJsonAtomic(r.filepath, art);
        changed++;
      }
    }
    return { ok: true, changed, tag: newN };
  }

  search(query) {
    const q = String(query || '').trim().toLowerCase();
    const results = [];
    if (!q) return { results };
    for (const r of this._iter({ includeArchived: true, includeTrashed: false })) {
      const text = `${r.art.title || ''} ${r.art.content || ''}`;
      if (!text.toLowerCase().includes(q)) continue;
      const n = normalizeNote(r.art, r.folder, r.fname);
      results.push(this._cardFields(n));
    }
    this._sortNotes(results, 'date');
    return { results };
  }

  searchAll(query, limit = 30) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return { notes: [], tags: [], folders: [], total: 0 };
    const rows = [];
    const folders = new Set();
    for (const r of this._iter({ includeArchived: true, includeTrashed: false })) {
      const n = normalizeNote(r.art, r.folder, r.fname);
      if (!(n.title + ' ' + n.content).toLowerCase().includes(q)) continue;
      rows.push({
        id: n.id, title: n.title, folder: n.folder, snippet: n.description, tags: n.tags,
        pinned: n.pinned, favorite: n.favorite, updated: n.updated, created: n.created,
      });
      folders.add(n.folder);
    }
    this._sortNotes(rows, 'date');
    const notes = limit ? rows.slice(0, Math.max(1, Number(limit) || 30)) : rows;
    const tags = [];
    const counts = new Map();
    for (const r of this._iter({ includeArchived: true, includeTrashed: false })) {
      for (const t of extractTags(r.art, r.art.content || '')) {
        if (String(t).toLowerCase().includes(q)) counts.set(t, (counts.get(t) || 0) + 1);
      }
    }
    for (const [tag, count] of counts) tags.push({ tag, count });
    tags.sort((a, b) => (b.count - a.count) || a.tag.localeCompare(b.tag));
    return { notes, tags: tags.slice(0, 20), folders: [...folders].sort(), total: notes.length };
  }

  /* ── сохранение / патч / корзина ── */

  saveNote(data = {}) {
    try {
      data = data && typeof data === 'object' ? data : {};
      let nid = String(data.id || '').trim();
      if (nid && !safeId(nid)) return { error: 'Недопустимый идентификатор заметки' };
      const existing = nid ? this.getNote(nid) : null;
      let art, folder;
      if (existing) {
        art = { ...existing._raw };
        folder = ('folder' in data && data.folder != null) ? normFolder(data.folder) : normFolder(existing._folder);
      } else {
        art = {};
        if (!nid) nid = this._newId();
        folder = normFolder('folder' in data ? data.folder : DEFAULT_FOLDER);
      }
      if ('title' in data) art.title = String(data.title == null ? '' : data.title) || 'Без названия';
      if (!art.title) art.title = String(data.title || 'Без названия');
      art.content = 'content' in data ? String(data.content == null ? '' : data.content) : String(art.content || '');
      art.folder = folder;
      art.id = nid;
      if ('tags' in data && data.tags !== undefined && data.tags !== null) {
        art.tags = Array.isArray(data.tags) ? data.tags.map((t) => String(t).trim()).filter(Boolean) : [];
      } else if (!Array.isArray(art.tags)) {
        art.tags = extractTags(art, art.content);
      }
      for (const f of BOOL_FIELDS) if (f in data) art[f] = !!data[f];
      for (const f of BOOL_FIELDS) if (art[f] === undefined) art[f] = false;
      if ('scene' in data) {
        const sc = data.scene;
        if (sc && typeof sc === 'object' && Array.isArray(sc.elements)) art.scene = sc;
        else if (sc === null || (typeof sc === 'object' && sc && !Object.keys(sc).length)) delete art.scene;
        else if (sc !== undefined) return { error: 'scene: нужен объект сцены с elements' };
      }
      if ('sheet' in data) {
        const sh = data.sheet;
        if (Array.isArray(sh) && sh.length && sh.every((x) => x && typeof x === 'object')) art.sheet = sh;
        else if (sh === null || (Array.isArray(sh) && !sh.length)) delete art.sheet;
        else if (sh !== undefined) return { error: 'sheet: нужен список листов' };
      }
      if ('frontmatter' in data && data.frontmatter && typeof data.frontmatter === 'object' && !Array.isArray(data.frontmatter)) {
        art.frontmatter = data.frontmatter;
      }
      if (!art.frontmatter || typeof art.frontmatter !== 'object' || Array.isArray(art.frontmatter)) art.frontmatter = {};
      if ('links' in data && Array.isArray(data.links)) art.links = data.links;
      if (!Array.isArray(art.links)) art.links = [];
      if ('daily' in data && data.daily) art.daily = String(data.daily);
      if (!art.daily) art.daily = '';
      if ('order' in data && Number.isFinite(Number(data.order))) art.order = Number(data.order);
      if (!Number.isFinite(Number(art.created)) || !Number(art.created)) art.created = nowSec();
      if (data.created && !existing && !art.created) art.created = Number(data.created) || nowSec();
      art.updated = nowSec();
      art.trashed = !!art.trashed;

      let targetPath;
      if (art.trashed) {
        targetPath = existing && existing._inTrash ? existing._filepath : path.join(this.trashDir, `${nid}.json`);
        art.trashed_at = art.trashed_at || nowSec();
      } else {
        const dir = this.folderPath(folder);
        if (!dir) return { error: 'Недопустимая папка' };
        targetPath = path.join(dir, `${nid}.json`);
        delete art.trashed_at; delete art.trash_path;
      }
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      writeJsonAtomic(targetPath, art);
      if (existing && existing._filepath && path.resolve(existing._filepath) !== path.resolve(targetPath)) {
        try { fs.unlinkSync(existing._filepath); } catch { /* уже нет */ }
      }
      return { ok: true, id: nid, folder: art.trashed ? normFolder(art.folder) : folder, updated: art.updated };
    } catch (e) {
      return { error: e.message || String(e) };
    }
  }

  patchNote(id, patch = {}) {
    if (!id) return { error: 'Не указан id заметки' };
    const note = this.getNote(id);
    if (!note) return { error: 'Заметка не найдена' };
    const data = { id };
    for (const k of EDITABLE_FIELDS) if (k in patch && k !== 'id') data[k] = patch[k];
    return this.saveNote(data);
  }

  moveNote(id, folder) {
    const note = this.getNote(id);
    if (!note) return { error: 'Заметка не найдена' };
    if (note._inTrash) return { error: 'Заметка в корзине' };
    const f = normFolder(folder);
    const dir = this.folderPath(f);
    if (!dir) return { error: 'Недопустимая папка' };
    const art = { ...note._raw, folder: f, updated: nowSec() };
    const target = path.join(dir, `${note.id}.json`);
    fs.mkdirSync(dir, { recursive: true });
    writeJsonAtomic(target, art);
    if (path.resolve(target) !== path.resolve(note._filepath)) { try { fs.unlinkSync(note._filepath); } catch { /* */ } }
    return { ok: true, id: note.id, folder: f, updated: art.updated };
  }

  trashNote(id) {
    const note = this.getNote(id);
    if (!note) return { error: 'Заметка не найдена' };
    if (note._inTrash) return { ok: true, id: note.id, trashed: true };
    fs.mkdirSync(this.trashDir, { recursive: true });
    const dest = path.join(this.trashDir, `${note.id}.json`);
    const art = { ...note._raw, trashed: true, trashed_at: nowSec(), trash_path: dest, folder: note._folder || DEFAULT_FOLDER };
    writeJsonAtomic(dest, art);
    try { fs.unlinkSync(note._filepath); } catch { /* */ }
    return { ok: true, id: note.id, trash_path: dest };
  }

  restoreNote(id) {
    const note = this.getNote(id);
    if (!note) return { error: 'Заметка не найдена' };
    if (!note._inTrash && !note.trashed) return { ok: true, id: note.id, folder: note._folder };
    let folder = normFolder(note._raw.folder || note._folder || DEFAULT_FOLDER);
    if (folder === TRASH_DIR) folder = DEFAULT_FOLDER;
    const dir = this.folderPath(folder);
    if (!dir) return { error: 'Недопустимая папка' };
    const art = { ...note._raw, trashed: false, folder, updated: nowSec() };
    delete art.trashed_at; delete art.trash_path;
    const target = path.join(dir, `${note.id}.json`);
    fs.mkdirSync(dir, { recursive: true });
    writeJsonAtomic(target, art);
    if (path.resolve(note._filepath) !== path.resolve(target)) { try { fs.unlinkSync(note._filepath); } catch { /* */ } }
    return { ok: true, id: note.id, folder };
  }

  emptyTrash() {
    let removed = 0;
    if (!isDir(this.trashDir)) return { ok: true, removed: 0 };
    for (const name of fs.readdirSync(this.trashDir)) {
      try {
        fs.rmSync(path.join(this.trashDir, name), { recursive: true, force: true });
        removed++;
      } catch { /* */ }
    }
    return { ok: true, removed };
  }

  deleteNoteForever(id) {
    const note = this.getNote(id);
    if (!note) return { error: 'Заметка не найдена' };
    try { fs.unlinkSync(note._filepath); } catch { /* */ }
    return { ok: true, id: note.id };
  }

  reorderNotes(ids) {
    const pos = new Map();
    (Array.isArray(ids) ? ids : []).forEach((id, i) => pos.set(String(id), i + 1));
    let changed = 0;
    for (const r of this._iter({ includeArchived: true, includeTrashed: false })) {
      const nid = String(r.art.id || r.fname.replace(/\.json$/, ''));
      if (!pos.has(nid)) continue;
      const val = pos.get(nid);
      if (r.art.order === val) continue;
      writeJsonAtomic(r.filepath, { ...r.art, order: val });
      changed++;
    }
    return { ok: true, changed };
  }

  mergeNotes(sourceId, targetId, separator = '\n\n---\n\n', trashSource = true) {
    const src = this.getNote(sourceId), dst = this.getNote(targetId);
    if (!src || !dst) return { error: 'Заметка не найдена' };
    if (src.id === dst.id) return { error: 'Нельзя слить заметку саму с собой' };
    const sep = typeof separator === 'string' ? separator : '\n\n---\n\n';
    const body = (dst.content || '').replace(/\s+$/, '');
    const extra = (src.content || '').trim();
    const content = body && extra ? body + sep + extra : (body || extra);
    const tags = [];
    const seen = new Set();
    for (const t of [...(dst.tags || []), ...(src.tags || [])]) {
      const k = String(t).toLowerCase();
      if (k && !seen.has(k)) { seen.add(k); tags.push(String(t)); }
    }
    const links = [];
    for (const ln of [...(dst.links || []), ...(src.links || [])]) if (!links.some((x) => JSON.stringify(x) === JSON.stringify(ln))) links.push(ln);
    const fm = { ...(src.frontmatter || {}) };
    for (const [k, v] of Object.entries(dst.frontmatter || {})) fm[k] = v;
    const saved = this.saveNote({ id: dst.id, title: dst.title, content, folder: dst._folder, tags, frontmatter: fm, links });
    if (saved.error) return saved;
    let trashed = false;
    if (trashSource) trashed = !!this.trashNote(src.id).ok;
    return { ok: true, id: dst.id, source: src.id, trashed_source: trashed, words: content.trim() ? content.trim().split(/\s+/).length : 0 };
  }

  /* ── папки и дерево ── */

  listFolders() {
    const folders = ['all', DEFAULT_FOLDER];
    const walk = (dir, rel) => {
      let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const ent of ents) {
        if (!ent.isDirectory()) continue;
        if (isSystemFolder(ent.name)) continue;
        const r = rel ? rel + '/' + ent.name : ent.name;
        if (!folders.includes(r)) folders.push(r);
        walk(path.join(dir, ent.name), r);
      }
    };
    walk(this.notesDir, '');
    return { folders };
  }

  createFolder(name) {
    const raw = String(name || '').replace(/\\/g, '/').trim();
    if (!raw || raw === 'all' || raw === DEFAULT_FOLDER) return { error: 'Недопустимое имя' };
    const f = normFolder(raw);
    if (f === DEFAULT_FOLDER && raw !== DEFAULT_FOLDER) return { error: 'Недопустимое имя папки' };
    const dir = this.folderPath(f);
    if (!dir) return { error: 'Недопустимое имя папки' };
    fs.mkdirSync(dir, { recursive: true });
    return { ok: true, folder: f };
  }

  deleteFolder(name) {
    const raw = String(name || '').replace(/\\/g, '/').trim();
    if (!raw || raw === 'all' || raw === DEFAULT_FOLDER) return { error: 'Недопустимое имя папки' };
    const f = normFolder(raw);
    const dir = f === DEFAULT_FOLDER ? null : this.folderPath(f);
    if (!dir || !isDir(dir)) return { error: 'Папка не найдена' };
    // Заметки не удаляем: переносим во «Входящие», как обещает интерфейс.
    let moved = 0;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
      const fp = path.join(dir, ent.name);
      const art = readJsonSafe(fp, null);
      if (!art || typeof art !== 'object') continue;
      art.folder = DEFAULT_FOLDER;
      writeJsonAtomic(path.join(this.notesDir, ent.name), art);
      try { fs.unlinkSync(fp); } catch { /* */ }
      moved++;
    }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* */ }
    this._removeTreeFolder(f);
    return { ok: true, moved };
  }

  renameFolder(oldName, newName) {
    const oldF = normFolder(oldName), newF = normFolder(newName);
    if (oldF === DEFAULT_FOLDER || newF === DEFAULT_FOLDER || oldName === 'all' || newName === 'all') return { error: 'Нельзя переименовать системную папку' };
    const src = this.folderPath(oldF), dst = this.folderPath(newF);
    if (!src || !dst || !isDir(src)) return { error: 'Папка не найдена' };
    if (isDir(dst)) return { error: 'Папка с таким именем уже существует' };
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.renameSync(src, dst);
    // Обновляем поле folder у заметок (включая вложенные).
    const fix = (dir, rel) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) fix(p, rel ? rel + '/' + ent.name : ent.name);
        else if (ent.isFile() && ent.name.endsWith('.json')) {
          const art = readJsonSafe(p, null);
          if (art && typeof art === 'object') { art.folder = rel || newF; writeJsonAtomic(p, art); }
        }
      }
    };
    fix(dst, newF);
    this._renameTreeFolder(oldF, newF);
    return { ok: true };
  }

  moveFolder(folderName, targetParent) {
    const f = normFolder(folderName);
    if (f === DEFAULT_FOLDER || !folderName || folderName === 'all') return { error: 'Нельзя переместить системную папку' };
    const src = this.folderPath(f);
    if (!src || !isDir(src)) return { error: 'Папка не найдена' };
    const parent = normFolder(targetParent || '');
    if (parent !== DEFAULT_FOLDER && (parent === f || parent.startsWith(f + '/'))) return { error: 'Нельзя переместить папку в саму себя' };
    const base = f.split('/').pop();
    const newF = parent === DEFAULT_FOLDER ? base : parent + '/' + base;
    const dst = this.folderPath(newF);
    if (!dst) return { error: 'Недопустимая папка назначения' };
    if (isDir(dst)) return { error: 'Папка с таким именем уже существует' };
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.renameSync(src, dst);
    const fix = (dir, rel) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) fix(p, rel ? rel + '/' + ent.name : ent.name);
        else if (ent.isFile() && ent.name.endsWith('.json')) {
          const art = readJsonSafe(p, null);
          if (art && typeof art === 'object') { art.folder = rel || newF; writeJsonAtomic(p, art); }
        }
      }
    };
    fix(dst, newF);
    return { ok: true, folder: newF };
  }

  /* ── дерево папок (сайдбар) ── */

  _loadTree() {
    let data = readJsonSafe(this.treeFile, null);
    if (!data || typeof data !== 'object' || !Array.isArray(data.tree)) {
      data = { tree: [{ id: 'inbox', name: 'Входящие', icon: 'fa-inbox', children: [] }] };
    }
    if (!data.tree.some((n) => n && n.id === 'inbox')) data.tree.unshift({ id: 'inbox', name: 'Входящие', icon: 'fa-inbox', children: [] });
    return data;
  }

  _saveTree(data) { writeJsonAtomic(this.treeFile, data); }

  _treeIdFor(name, tree) {
    let base = String(name || '').trim().toLowerCase().replace(/\s+/g, '_').replace(/[\\/]+/g, '_');
    base = base.replace(/[^\p{L}\p{N}_-]+/gu, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '');
    if (!base || base === 'all' || base === DEFAULT_FOLDER || isSystemFolder(base)) base = 'folder_' + base;
    const ids = new Set();
    const collect = (nodes) => { for (const n of nodes || []) { if (n && n.id) ids.add(n.id); collect(n.children || []); } };
    collect(tree.tree || []);
    let id = base, i = 2;
    while (ids.has(id) || isDir(path.join(this.notesDir, id))) id = `${base}_${i++}`;
    return id;
  }

  _countNotesInDir(dir) {
    try {
      return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.json') && !e.name.startsWith('_')).length;
    } catch { return 0; }
  }

  treeGet() {
    const data = this._loadTree();
    const count = (nodes) => {
      for (const n of nodes || []) {
        if (!n || typeof n !== 'object') continue;
        if (n.id === 'inbox') n.count = this._countNotesInDir(this.notesDir);
        else if (n.id === 'all') n.count = this._iter({ includeArchived: false, includeTrashed: false }).length;
        else n.count = this._countNotesInDir(path.join(this.notesDir, ...String(n.id).split('/')));
        if (Array.isArray(n.children)) count(n.children);
      }
    };
    count(data.tree);
    return { tree: data.tree };
  }

  treeCreate(name, parentId = null, icon = '') {
    const nm = String(name || '').trim();
    if (!nm) return { error: 'Введите название' };
    const data = this._loadTree();
    const id = this._treeIdFor(nm, data);
    const node = { id, name: nm, icon: icon || 'fa-folder', children: [], created: nowSec() };
    if (parentId) {
      let found = false;
      const add = (nodes) => {
        for (const n of nodes || []) {
          if (n.id === parentId) { if (!Array.isArray(n.children)) n.children = []; n.children.push(node); found = true; return true; }
          if (add(n.children || [])) return true;
        }
        return false;
      };
      add(data.tree);
      if (!found) return { error: 'Родительская папка не найдена' };
    } else {
      data.tree.push(node);
    }
    fs.mkdirSync(path.join(this.notesDir, id), { recursive: true });
    this._saveTree(data);
    return { ok: true, id };
  }

  treeDelete(folderId) {
    const id = String(folderId || '');
    if (!id || id === 'inbox' || id === 'all') return { error: 'Нельзя удалить системную папку' };
    const data = this._loadTree();
    let removed = null;
    const rm = (nodes) => {
      for (let i = 0; i < (nodes || []).length; i++) {
        if (nodes[i].id === id) { removed = nodes[i]; nodes.splice(i, 1); return true; }
        if (rm(nodes[i].children || [])) return true;
      }
      return false;
    };
    rm(data.tree);
    if (!removed) return { error: 'Папка не найдена' };
    this._saveTree(data);
    return { ok: true };
  }

  treeRename(folderId, newName) {
    const nm = String(newName || '').trim();
    if (!nm) return { error: 'Введите название' };
    const data = this._loadTree();
    let found = false;
    const ren = (nodes) => {
      for (const n of nodes || []) {
        if (n.id === folderId) { n.name = nm; found = true; return true; }
        if (ren(n.children || [])) return true;
      }
      return false;
    };
    ren(data.tree);
    if (!found) return { error: 'Папка не найдена' };
    this._saveTree(data);
    return { ok: true };
  }

  treeMove(folderId, newParentId) {
    const id = String(folderId || '');
    if (!id) return { error: 'Папка не найдена' };
    if (id === String(newParentId || '')) return { error: 'Нельзя переместить в саму себя' };
    const data = this._loadTree();
    let removed = null;
    const rm = (nodes) => {
      for (let i = 0; i < (nodes || []).length; i++) {
        if (nodes[i].id === id) { removed = nodes[i]; nodes.splice(i, 1); return true; }
        if (rm(nodes[i].children || [])) return true;
      }
      return false;
    };
    rm(data.tree);
    if (!removed) return { error: 'Папка не найдена' };
    const add = (nodes) => {
      for (const n of nodes || []) {
        if (n.id === newParentId) { if (!Array.isArray(n.children)) n.children = []; n.children.push(removed); return true; }
        if (add(n.children || [])) return true;
      }
      return false;
    };
    if (newParentId) {
      if (!add(data.tree)) data.tree.push(removed);
    } else {
      data.tree.push(removed);
    }
    this._saveTree(data);
    return { ok: true };
  }

  _removeTreeFolder(folderId) { this.treeDelete(folderId); }
  _renameTreeFolder(oldId, newId) {
    const data = this._loadTree();
    const baseName = newId.split('/').pop();
    const ren = (nodes) => {
      for (const n of nodes || []) {
        if (n.id === oldId) { n.id = newId; n.name = baseName; return true; }
        if (ren(n.children || [])) return true;
      }
      return false;
    };
    if (ren(data.tree)) this._saveTree(data);
  }

  /* ── свойства (frontmatter) ── */

  getProperties(id) {
    const n = this.getNote(id);
    if (!n) return { error: 'Заметка не найдена' };
    const { props } = splitProps(n);
    return { id: n.id, title: n.title, properties: props, headings: n.headings };
  }

  setProperty(id, key, value) {
    const n = this.getNote(id);
    if (!n) return { error: 'Заметка не найдена' };
    const k = String(key || '').trim();
    if (!k) return { error: 'Не указано имя свойства' };
    const { props, body } = splitProps(n);
    if (value === null || value === undefined) delete props[k]; else props[k] = value;
    const res = this.saveNote({ id, frontmatter: props, content: dumpFrontmatter(props, body) });
    if (res.error) return res;
    const fresh = this.getProperties(id);
    return { ...res, properties: fresh.properties || {}, headings: fresh.headings || [] };
  }

  outline(id) {
    const n = this.getNote(id);
    if (!n) return { error: 'Заметка не найдена' };
    return { id: n.id, title: n.title, outline: n.headings, headings: n.headings };
  }

  /* ── ежедневные заметки и шаблоны ── */

  dailyNote(date = '', folder = 'inbox') {
    const d = String(date || todayLocal());
    const title = `Ежедневная — ${d}`;
    for (const r of this._iter({ includeArchived: true, includeTrashed: false })) {
      if (r.art.daily === d) return { ok: true, id: String(r.art.id || r.fname.replace(/\.json$/, '')), created: false, title };
      if (!r.art.daily && String(r.art.title || '') === title) return { ok: true, id: String(r.art.id || r.fname.replace(/\.json$/, '')), created: false, title };
    }
    let tpl = '';
    try { tpl = fs.readFileSync(path.join(this.dataDir, 'daily_template.md'), 'utf8'); } catch { tpl = ''; }
    if (!tpl) {
      tpl = '# {{date}}\n\n## Сделано\n\n\n## В процессе\n\n\n## Заметки и мысли\n\n\n## Планы на завтра\n';
    }
    tpl = tpl.split('{{date}}').join(d).split('{{title}}').join(title);
    const res = this.saveNote({ title, content: tpl, folder: normFolder(folder), tags: ['daily'], daily: d });
    if (res.error) return res;
    return { ...res, created: true, title };
  }

  listTemplates() {
    if (!isFile(this.templatesFile)) {
      try { writeJsonAtomic(this.templatesFile, DEFAULT_TEMPLATES); } catch { /* */ }
      return { templates: DEFAULT_TEMPLATES.map((t) => ({ ...t })) };
    }
    const data = readJsonSafe(this.templatesFile, null);
    if (Array.isArray(data)) return { templates: data };
    if (data && Array.isArray(data.templates)) return { templates: data.templates };
    return { templates: DEFAULT_TEMPLATES.map((t) => ({ ...t })), error: 'Файл шаблонов повреждён' };
  }

  saveTemplates(templates) {
    if (!Array.isArray(templates)) return { error: 'Нужен список шаблонов' };
    writeJsonAtomic(this.templatesFile, templates);
    return { ok: true, count: templates.length };
  }

  deleteTemplate(id) {
    const cur = this.listTemplates().templates || [];
    const rest = cur.filter((t) => String(t.id) !== String(id));
    if (rest.length === cur.length) return { error: 'Шаблон не найден' };
    writeJsonAtomic(this.templatesFile, rest);
    return { ok: true, count: rest.length };
  }

  createFromTemplate(tplId, folder = 'inbox', title = null) {
    const tpl = (this.listTemplates().templates || []).find((t) => String(t.id) === String(tplId));
    if (!tpl) return { error: 'Шаблон не найден' };
    const noteTitle = title || tpl.name || 'Без названия';
    const body = renderTemplate(tpl.content || '', noteTitle);
    return this.saveNote({ title: noteTitle, content: body, folder: normFolder(folder), tags: [`template:${tplId}`] });
  }

  /* ── граф, обратные ссылки, неразрешённые ссылки ── */

  _graphIndex() {
    const notes = [];
    const exact = new Map(), lower = new Map();
    for (const r of this._iter({ includeArchived: true, includeTrashed: false })) {
      const n = normalizeNote(r.art, r.folder, r.fname);
      notes.push(n);
      exact.set(n.id, n.id);
      lower.set(n.id.toLowerCase(), n.id);
      if (n.title && !exact.has(n.title)) exact.set(n.title, n.id);
      const tl = n.title.toLowerCase();
      if (tl && !lower.has(tl)) lower.set(tl, n.id);
      if (!lower.has(n.id.toLowerCase())) lower.set(n.id.toLowerCase(), n.id);
    }
    const resolve = (target) => {
      const t = String(target || '').trim();
      if (!t) return null;
      if (exact.has(t)) return exact.get(t);
      if (lower.has(t.toLowerCase())) return lower.get(t.toLowerCase());
      return null;
    };
    const unresolved = new Map();
    for (const n of notes) {
      for (const target of n.outgoing) {
        if (resolve(target)) continue;
        if (!unresolved.has(target)) unresolved.set(target, []);
        unresolved.get(target).push(n.id);
      }
    }
    return { notes, byId: new Map(notes.map((n) => [n.id, n])), resolve, unresolved };
  }

  backlinks(id, ctxChars = 160) {
    const idx = this._graphIndex();
    const note = idx.byId.get(id) || null;
    const incoming = [];
    for (const n of idx.notes) {
      if (n.id === id) continue;
      const targets = rawLinkTargets(n.content, n.links);
      for (const target of targets) {
        if (idx.resolve(target) !== id) continue;
        let context = '';
        const idxPos = n.content.toLowerCase().indexOf(String(target).toLowerCase());
        if (idxPos >= 0) {
          const start = Math.max(0, idxPos - ctxChars);
          const end = Math.min(n.content.length, idxPos + String(target).length + ctxChars);
          context = (start > 0 ? '…' : '') + n.content.slice(start, end).replace(/\s+/g, ' ').trim() + (end < n.content.length ? '…' : '');
        }
        incoming.push({ from_id: n.id, title: n.title, folder: n.folder, context });
        break;
      }
    }
    const outgoingUnresolved = note ? note.outgoing.filter((t) => !idx.resolve(t)) : [];
    return { note: note || {}, incoming, outgoing_unresolved: outgoingUnresolved, count: incoming.length };
  }

  unresolvedLinks() {
    const idx = this._graphIndex();
    const unresolved = [...idx.unresolved.entries()].map(([target, sources]) => ({
      target, count: sources.length,
      sources: sources.map((sid) => { const n = idx.byId.get(sid); return { id: sid, title: n ? n.title : sid }; }),
    })).sort((a, b) => a.target.localeCompare(b.target));
    return { unresolved };
  }

  graphData() {
    const idx = this._graphIndex();
    const notes = idx.notes;
    const nodes = [], links = [], seen = new Set();
    const addEdge = (src, dst, ltype, weight) => {
      const key = src <= dst ? `${src}\u0000${dst}` : `${dst}\u0000${src}`;
      if (seen.has(key)) return;
      seen.add(key);
      links.push({ source: src, target: dst, type: ltype, linkType: ltype, weight });
    };
    const folderStyle = new Map();
    const styleOf = (folder) => {
      if (!folderStyle.has(folder)) {
        let h = 0;
        for (let i = 0; i < folder.length; i++) h = (h * 31 + folder.charCodeAt(i)) >>> 0;
        folderStyle.set(folder, FOLDER_PALETTE[h % FOLDER_PALETTE.length]);
      }
      return folderStyle.get(folder);
    };
    for (const n of notes) {
      const [color, emoji] = styleOf(n.folder);
      nodes.push({
        id: n.id, kind: 'note', title: n.title, section: n.folder, color, emoji,
        size: 1 + Math.min(4, Math.floor(n.word_count / 200)), word_count: n.word_count,
        description: n.description, content: n.content, tags: n.tags, updated: n.updated,
        modified: n.modified, favorite: n.favorite, pinned: n.pinned, filepath: '',
      });
    }
    const folders = new Map();
    for (const n of notes) { if (!folders.has(n.folder)) folders.set(n.folder, []); folders.get(n.folder).push(n); }
    for (const [folder, members] of [...folders.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const [color, emoji] = styleOf(folder);
      const gid = `folder:${folder}`;
      nodes.push({
        id: gid, kind: 'group', group_kind: 'folder', title: folder, section: folder, color, emoji,
        size: Math.max(2, Math.min(6, Math.floor(members.length / 3) + 1)), count: members.length,
        description: `Папка: ${members.length} заметок`, members: members.map((m) => m.id),
      });
      for (const m of members) addEdge(gid, m.id, 'folder', 0.8);
    }
    const tagGroups = new Map();
    for (const n of notes) for (const t of n.tags) { if (!tagGroups.has(t)) tagGroups.set(t, []); tagGroups.get(t).push(n); }
    for (const [tag, members] of [...tagGroups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      if (members.length < 2) continue;
      const gid = `tag:${tag}`;
      nodes.push({
        id: gid, kind: 'group', group_kind: 'tag', title: '#' + tag, section: 'Теги', color: '#f59e0b', emoji: '#',
        size: Math.max(2, Math.min(5, Math.floor(members.length / 2) + 1)), count: members.length,
        description: `Тег: ${members.length} заметок`, members: members.map((m) => m.id),
      });
      for (const m of members) addEdge(gid, m.id, 'tag', 0.9);
      if (members.length <= 25) {
        for (let i = 0; i < members.length; i++) {
          for (let j = i + 1; j < members.length; j++) addEdge(members[i].id, members[j].id, 'tag_pair', 1.2);
        }
      }
    }
    for (const n of notes) {
      for (const target of n.outgoing) {
        const tid = idx.resolve(target);
        if (tid && tid !== n.id) addEdge(n.id, tid, 'wiki', 2.0);
      }
    }
    const unresolvedNodes = [];
    for (const [target, sources] of [...idx.unresolved.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const gid = `unresolved:${target}`;
      unresolvedNodes.push({
        id: gid, kind: 'unresolved', title: target, section: 'Неразрешённые', color: '#ef4444', emoji: '⚠',
        size: 2, count: sources.length, description: `Заметки «${target}» ещё нет`, sources, target,
      });
      for (const sid of sources) addEdge(gid, sid, 'unresolved', 1.4);
    }
    const sections = {};
    for (const n of notes) {
      if (!sections[n.folder]) {
        const [color, emoji] = styleOf(n.folder);
        sections[n.folder] = { label: n.folder, color, emoji, nodes: [], count: 0, group_id: `folder:${n.folder}` };
      }
      sections[n.folder].nodes.push(n.id);
      sections[n.folder].count++;
    }
    const stats = {
      total_nodes: notes.length, total_links: links.length,
      total_words: notes.reduce((s, n) => s + n.word_count, 0),
      sections: Object.keys(sections).length,
      groups: folders.size + [...tagGroups.values()].filter((m) => m.length >= 2 && m.length <= 25).length,
      tags: tagGroups.size, unresolved: unresolvedNodes.length,
      orphans: notes.filter((n) => !n.outgoing.length && !n.tags.length).length,
      archived: 0, favorites: notes.filter((n) => n.favorite).length,
      semantic_groups: 0, semantic_enabled: false, semantic_ready: false, semantic_stale: false, semantic_generated: 0,
    };
    return {
      metadata: { source: 'notes', generated: nowSec() }, stats, sections,
      nodes: nodes.concat(unresolvedNodes), links,
      unresolved: Object.fromEntries(idx.unresolved), link_colors: LINK_TYPE_COLORS,
      semantic: { enabled: false, ready: false, stale: false, groups: 0, generated: 0 },
    };
  }

  /* ── вложения ── */

  _noteAttachDir(noteId) {
    const id = String(noteId || '').trim();
    if (!id || /[\\/\0]/.test(id) || id.includes('..')) return null;
    return path.join(this.attachDir, id);
  }

  _attUrl(noteId, filename) {
    return this.apiUrl(`/api/notes/attachment?note=${encodeURIComponent(noteId)}&file=${encodeURIComponent(filename)}`);
  }

  uploadAttachment(noteId, filename, buffer) {
    const id = String(noteId || '').trim();
    if (!id || !safeId(id)) return { error: 'Недопустимый идентификатор заметки' };
    const original = String(filename || 'file');
    const ext = path.extname(original).toLowerCase();
    if (!ALLOWED_EXT.has(ext)) return { error: `Недопустимый формат: ${ext || '(без расширения)'}` };
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
    if (buf.length > MAX_ATTACHMENT_BYTES) return { error: 'Файл слишком большой (макс. 20MB)' };
    const dir = this._noteAttachDir(id);
    if (!dir) return { error: 'Недопустимый идентификатор заметки' };
    fs.mkdirSync(dir, { recursive: true });
    const safe = safeFilename(original);
    const base = safe.slice(0, safe.length - path.extname(safe).length) || 'file';
    let finalName = `${base}_${Date.now()}${ext}`;
    let i = 1;
    while (isFile(path.join(dir, finalName))) finalName = `${base}_${Date.now()}_${i++}${ext}`;
    fs.writeFileSync(path.join(dir, finalName), buf);
    return {
      ok: true, filename: finalName, url: this._attUrl(id, finalName), size: buf.length,
      ext, mime: MIME_TYPES[ext] || 'application/octet-stream', is_image: IMAGE_EXT.has(ext),
    };
  }

  listAttachments(noteId) {
    const dir = this._noteAttachDir(noteId);
    const attachments = [];
    if (!dir || !isDir(dir)) return { attachments };
    const files = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name).sort();
    for (const f of files) {
      const fp = path.join(dir, f);
      let st; try { st = fs.statSync(fp); } catch { continue; }
      const ext = path.extname(f).toLowerCase();
      attachments.push({
        filename: f, url: this._attUrl(noteId, f), size: st.size, ext,
        mime: MIME_TYPES[ext] || 'application/octet-stream', is_image: IMAGE_EXT.has(ext),
      });
    }
    return { attachments };
  }

  listAllAttachments() {
    const out = [];
    if (!isDir(this.attachDir)) return { attachments: out };
    const titles = new Map();
    for (const r of this._walkRaw()) {
      const id = String(r.art.id || r.fname.replace(/\.json$/, ''));
      if (!titles.has(id)) titles.set(id, String(r.art.title || id));
    }
    for (const ent of fs.readdirSync(this.attachDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const noteId = ent.name;
      const dir = path.join(this.attachDir, noteId);
      for (const f of fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name).sort()) {
        const fp = path.join(dir, f);
        let st; try { st = fs.statSync(fp); } catch { continue; }
        const ext = path.extname(f).toLowerCase();
        out.push({
          note_id: noteId, note_title: titles.get(noteId) || noteId, filename: f,
          url: this._attUrl(noteId, f), size: st.size, ext,
          mime: MIME_TYPES[ext] || 'application/octet-stream', is_image: IMAGE_EXT.has(ext),
        });
      }
    }
    return { attachments: out };
  }

  attachmentPath(noteId, filename) {
    const dir = this._noteAttachDir(noteId);
    if (!dir) return null;
    const name = path.basename(String(filename || ''));
    if (!name || name !== String(filename || '')) return null;
    const fp = path.resolve(dir, name);
    if (!fp.startsWith(path.resolve(dir) + path.sep)) return null;
    if (!isFile(fp)) return null;
    const ext = path.extname(name).toLowerCase();
    return { path: fp, filename: name, mime: MIME_TYPES[ext] || 'application/octet-stream', ext, size: fs.statSync(fp).size };
  }

  deleteAttachment(noteId, filename) {
    const info = this.attachmentPath(noteId, filename);
    if (!info) return { error: 'Файл не найден' };
    try { fs.unlinkSync(info.path); } catch { return { error: 'Не удалось удалить файл' }; }
    return { ok: true };
  }

  attachmentText(noteId, filename) {
    const info = this.attachmentPath(noteId, filename);
    if (!info) return { ok: false, error: 'Файл не найден' };
    if (!TEXT_EXT.has(info.ext) && !(info.mime || '').startsWith('text/')) return { ok: false, error: 'Просмотр текста доступен только для текстовых файлов' };
    if (info.size > 2 * 1024 * 1024) return { ok: false, error: 'Файл слишком большой для предпросмотра (макс. 2MB)' };
    let text = fs.readFileSync(info.path, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return { ok: true, content: text, encoding: 'UTF-8' };
  }

  inlineImage(noteId) {
    const raw = this.getRaw(noteId);
    if (!raw) return null;
    const m = /!\[[^\]]*\]\(([^)]+)\)/.exec(raw.content || '');
    if (!m) return null;
    const dm = /^(data:image\/[a-z0-9.+-]+);base64,(.+)$/is.exec(m[1].trim());
    if (!dm) return null;
    try {
      const buf = Buffer.from(dm[2].replace(/\s+/g, ''), 'base64');
      return { buffer: buf, mime: dm[1] };
    } catch { return null; }
  }

  /* ── версии ── */

  _versionsFile(noteId) {
    const id = safeId(noteId);
    return id ? path.join(this.versionsDir, `${id}.json`) : '';
  }

  _readVersions(noteId) {
    const f = this._versionsFile(noteId);
    if (!f) return [];
    const data = readJsonSafe(f, []);
    return Array.isArray(data) ? data.filter((v) => v && typeof v === 'object') : [];
  }

  _writeVersions(noteId, versions) {
    const f = this._versionsFile(noteId);
    if (!f) return false;
    versions.forEach((v, i) => { v.num = i + 1; });
    writeJsonAtomic(f, versions);
    return true;
  }

  versionSave(noteId, title = '', content = '', folder = DEFAULT_FOLDER) {
    if (!this._versionsFile(noteId)) return { error: 'Недопустимый id' };
    const versions = this._readVersions(noteId);
    const last = versions[versions.length - 1];
    if (last && last.title === title && last.content === content && last.folder === folder) {
      return { ok: true, version: last.num, skipped: true };
    }
    versions.push({ num: versions.length + 1, title: String(title || ''), content: String(content || ''), folder: String(folder || DEFAULT_FOLDER), time: nowSec() });
    while (versions.length > MAX_VERSIONS) versions.shift();
    this._writeVersions(noteId, versions);
    return { ok: true, version: versions[versions.length - 1].num };
  }

  versionList(noteId) {
    const versions = this._readVersions(noteId);
    return { versions: versions.map((v) => ({ num: v.num, time: v.time, title: v.title || '', content_len: String(v.content || '').length })) };
  }

  versionGet(noteId, num) {
    const versions = this._readVersions(noteId);
    const v = versions.find((x) => Number(x.num) === Number(num));
    if (!v) return { error: 'Версия не найдена' };
    return { num: v.num, time: v.time, title: v.title || '', content: v.content || '', folder: v.folder || DEFAULT_FOLDER };
  }

  versionRestore(noteId, num) {
    const v = this.versionGet(noteId, num);
    if (v.error) return v;
    const n = this.getNote(noteId);
    if (!n) return { error: 'Заметка не найдена' };
    const res = this.saveNote({ id: noteId, title: v.title || 'Без названия', content: v.content || '', folder: v.folder || n._folder || DEFAULT_FOLDER });
    if (res.error) return res;
    return { ok: true, restored_to: Number(num), id: noteId, title: v.title || 'Без названия', content: v.content || '' };
  }

  versionDelete(noteId, num) {
    const versions = this._readVersions(noteId);
    const rest = versions.filter((v) => Number(v.num) !== Number(num));
    if (rest.length === versions.length) return { error: 'Версия не найдена' };
    this._writeVersions(noteId, rest);
    return { ok: true };
  }

  /* ── комментарии ── */

  _commentsFile(noteId) {
    const id = safeId(noteId);
    return id ? path.join(this.commentsDir, `${id}.json`) : '';
  }

  _readComments(noteId) {
    const f = this._commentsFile(noteId);
    if (!f) return [];
    const data = readJsonSafe(f, []);
    return Array.isArray(data) ? data.filter((c) => c && typeof c === 'object') : [];
  }

  commentList(noteId) {
    return { comments: this._readComments(noteId) };
  }

  commentSave(noteId, selectedText = '', comment = '', anchorId = '') {
    const f = this._commentsFile(noteId);
    if (!f) return { ok: false, error: 'Недопустимый id заметки' };
    const text = String(comment || '').trim();
    if (!text) return { ok: false, error: 'Пустой комментарий' };
    const list = this._readComments(noteId);
    const now = nowSec();
    const item = {
      id: 'c-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex'),
      selected_text: String(selectedText || ''), comment: text, anchor_id: String(anchorId || ''),
      created: now, updated: now,
    };
    list.push(item);
    writeJsonAtomic(f, list);
    return { ok: true, comment: item };
  }

  commentUpdate(noteId, commentId, newText) {
    const f = this._commentsFile(noteId);
    if (!f) return { ok: false, error: 'Недопустимый id заметки' };
    const list = this._readComments(noteId);
    const item = list.find((c) => String(c.id) === String(commentId));
    if (!item) return { ok: false, error: 'Комментарий не найден' };
    const text = String(newText || '').trim();
    if (!text) return { ok: false, error: 'Пустой комментарий' };
    item.comment = text; item.updated = nowSec();
    writeJsonAtomic(f, list);
    return { ok: true, comment: item };
  }

  commentDelete(noteId, commentId) {
    const f = this._commentsFile(noteId);
    if (!f) return { ok: false, error: 'Недопустимый id заметки' };
    const list = this._readComments(noteId);
    const rest = list.filter((c) => String(c.id) !== String(commentId));
    if (rest.length === list.length) return { ok: false, error: 'Комментарий не найден' };
    writeJsonAtomic(f, rest);
    return { ok: true };
  }

  /* ── экспорт / импорт ── */

  _safeFileBase(title) {
    return String(title || 'export').replace(/[\\/:*?"<>|\0]/g, '_').slice(0, 50) || 'export';
  }

  _exportContent(format, title, content) {
    if (format === 'markdown' || format === 'md') return { ext: '.md', data: `# ${title}\n\n${content}` };
    if (format === 'html') {
      const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      return {
        ext: '.html',
        data: `<!DOCTYPE html>\n<html><head><meta charset="UTF-8"><title>${esc(title)}</title>\n<style>body{font-family:system-ui,max-width:800px;margin:0 auto;padding:20px}pre{background:#f5f5f5;padding:16px;border-radius:8px}code{background:#f5f5f5;padding:2px 6px;border-radius:4px}</style>\n</head><body><h1>${esc(title)}</h1><div>${esc(content).replace(/\n/g, '<br>')}</div></body></html>`,
      };
    }
    if (format === 'txt' || format === 'text') return { ext: '.txt', data: `${title}\n\n${content}` };
    return null;
  }

  exportNote(nid, format = 'markdown') {
    const note = this.getNote(nid);
    if (!note) return { error: 'Заметка не найдена' };
    if (format === 'json') {
      const raw = this.getRaw(nid) || {};
      fs.mkdirSync(this.exportsDir, { recursive: true });
      const filename = `${this._safeFileBase(note.title)}_${Math.floor(Date.now() / 1000)}.json`;
      const fp = path.join(this.exportsDir, filename);
      fs.writeFileSync(fp, JSON.stringify(raw, null, 2), 'utf8');
      return { ok: true, path: fp, filename };
    }
    const e = this._exportContent(format, note.title, note.content);
    if (!e) return { error: 'Неизвестный формат (поддерживаются markdown, html, json, txt)' };
    fs.mkdirSync(this.exportsDir, { recursive: true });
    const filename = `${this._safeFileBase(note.title)}_${Math.floor(Date.now() / 1000)}${e.ext}`;
    const fp = path.join(this.exportsDir, filename);
    fs.writeFileSync(fp, e.data, 'utf8');
    return { ok: true, path: fp, filename };
  }

  exportAll(format = 'markdown', targetPath = '') {
    let dir = this.exportsDir;
    const rawPath = String(targetPath || '').trim();
    if (rawPath) {
      let p = rawPath;
      if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) p = path.join(require('os').homedir(), p.slice(1));
      dir = path.resolve(p);
    }
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { return { ok: false, error: `Не удалось создать папку экспорта: ${e.message}` }; }
    let count = 0, errors = 0;
    const ts = Math.floor(Date.now() / 1000);
    for (const r of this._iter({ includeArchived: true, includeTrashed: false })) {
      const title = r.art.title || 'Без названия';
      const content = r.art.content || '';
      try {
        const safe = this._safeFileBase(title);
        if (format === 'json') {
          fs.writeFileSync(path.join(dir, `${safe}_${ts}_${count}.json`), JSON.stringify(r.art, null, 2), 'utf8');
        } else {
          const e = this._exportContent(format, title, content);
          if (!e) return { error: 'Неизвестный формат (поддерживаются markdown, html, json)' };
          fs.writeFileSync(path.join(dir, `${safe}_${ts}_${count}${e.ext}`), e.data, 'utf8');
        }
        count++;
      } catch { errors++; }
    }
    if (!count) return { ok: true, count: 0, errors, path: path.resolve(dir), warning: 'Не найдено заметок для экспорта.' };
    return { ok: true, count, errors, path: path.resolve(dir) };
  }

  importNote(filename, content, folder = null, isBinary = false) {
    const original = String(filename || 'file');
    let title = path.basename(original, path.extname(original));
    let text = '';
    let attachment = null;
    if (isBinary) {
      let buf;
      try { buf = Buffer.from(String(content || ''), 'base64'); } catch { return { error: 'Некорректные бинарные данные' }; }
      const ext = path.extname(original).toLowerCase();
      if (ext === '.pdf' || ext === '.docx' || ext === '.doc' || ext === '.xlsx' || ext === '.pptx') {
        text = `[Импортирован файл: ${original}]`;
      } else if (ext === '.txt' || ext === '.md') {
        text = buf.toString('utf8');
      } else {
        text = `[Импортирован файл: ${original}]`;
      }
      attachment = { name: original, buffer: buf };
    } else {
      text = String(content == null ? '' : content);
      if (/\.html?$/i.test(original)) text = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      if (/\.(md|markdown)$/i.test(original)) {
        const nl = text.indexOf('\n');
        const first = nl >= 0 ? text.slice(0, nl) : text;
        if (first.startsWith('# ')) {
          title = first.slice(2).trim() || title;
          text = nl >= 0 ? text.slice(nl + 1) : '';
        }
      }
    }
    const saved = this.saveNote({ title, content: text.trim(), folder: normFolder(folder || DEFAULT_FOLDER), tags: [] });
    if (saved.error) return saved;
    if (attachment) {
      const up = this.uploadAttachment(saved.id, attachment.name, attachment.buffer);
      if (up.ok) {
        const note = this.getRaw(saved.id);
        if (note) {
          const body = (note.content || '') + `\n\n[📎 ${up.filename}](${up.url})\n`;
          this.saveNote({ id: saved.id, content: body });
        }
      }
    }
    return { ok: true, id: saved.id, title };
  }

  /* ── быстрые заметки ── */

  _readQuick() {
    const data = readJsonSafe(this.quickFile, null);
    return data && Array.isArray(data.notes) ? data.notes : [];
  }

  _writeQuick(notes) { writeJsonAtomic(this.quickFile, { notes }); }

  _quickOut(n) {
    return {
      id: String(n.id || ''), text: String(n.text || ''), color: String(n.color || ''),
      pinned: !!n.pinned, created: Number(n.created || 0), updated: Number(n.updated || 0),
    };
  }

  quickList() {
    const rows = this._readQuick().map((n) => this._quickOut(n));
    rows.sort((a, b) => (Number(b.pinned) - Number(a.pinned)) || (b.updated - a.updated));
    return { ok: true, notes: rows };
  }

  quickSave(payload = {}) {
    const text = String(payload.text == null ? '' : payload.text).replace(/\r\n?/g, '\n').slice(0, 100000);
    const id = String(payload.id || '').trim();
    const notes = this._readQuick();
    const now = nowSec();
    const colors = ['yellow', 'green', 'blue', 'pink', 'purple', 'orange', ''];
    if (id) {
      const item = notes.find((n) => String(n.id) === id);
      if (!item) return { ok: false, error: 'Заметка не найдена' };
      if ('text' in payload) item.text = text;
      if ('color' in payload && colors.includes(payload.color)) item.color = payload.color;
      if ('pinned' in payload) item.pinned = !!payload.pinned;
      item.updated = now;
      this._writeQuick(notes);
      return { ok: true, note: this._quickOut(item) };
    }
    if (!text.trim()) return { ok: false, error: 'Пустая заметка' };
    if (notes.length >= 500) return { ok: false, error: 'Слишком много быстрых заметок' };
    const item = {
      id: crypto.randomBytes(6).toString('hex'), text, color: colors.includes(payload.color) ? payload.color : '',
      pinned: !!payload.pinned, created: now, updated: now,
    };
    notes.push(item);
    this._writeQuick(notes);
    return { ok: true, note: this._quickOut(item) };
  }

  quickDelete(id) {
    const notes = this._readQuick();
    const left = notes.filter((n) => String(n.id) !== String(id));
    if (left.length === notes.length) return { ok: false, error: 'Заметка не найдена' };
    this._writeQuick(left);
    return { ok: true };
  }

  quickToNote(id, keep = false) {
    const item = this._readQuick().find((n) => String(n.id) === String(id));
    if (!item) return { ok: false, error: 'Заметка не найдена' };
    const text = String(item.text || '');
    const firstLine = text.split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';
    const title = (firstLine || 'Быстрая заметка').slice(0, 80);
    const res = this.saveNote({ title, content: text, folder: DEFAULT_FOLDER, tags: ['quick'] });
    if (res.error) return { ok: false, error: res.error };
    if (!keep) this.quickDelete(id);
    return { ok: true, result: res };
  }

  /* ── автоматические связи (как notes_auto_links в InfinitySearch) ── */

  autoLinks() {
    const rows = this._iter({ includeArchived: true, includeTrashed: false });
    const articles = new Map();
    for (const r of rows) {
      const id = String(r.art.id || r.fname.replace(/\.json$/, ''));
      articles.set(id, { ...r.art, id, _fp: r.filepath });
    }
    if (articles.size < 2) return { ok: true, links_added: 0, total_links: 0, message: 'Нужно минимум 2 заметки' };
    const links = [];
    const tagGroups = new Map();
    for (const [id, art] of articles) {
      for (const tag of extractTags(art, art.content || '')) {
        const k = String(tag).toLowerCase();
        if (!tagGroups.has(k)) tagGroups.set(k, []);
        tagGroups.get(k).push(id);
      }
    }
    for (const [tag, ids] of tagGroups) {
      if (ids.length < 2 || ids.length > 12) continue;
      for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) links.push({ source: ids[i], target: ids[j] });
    }
    const list = [...articles.entries()];
    const wordsOf = (art) => new Set((String(art.title || '') + ' ' + String(art.content || '').slice(0, 2000)).toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) || []);
    const wordSets = list.map(([, art]) => wordsOf(art));
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        let overlap = 0;
        for (const w of wordSets[i]) if (wordSets[j].has(w)) { overlap++; if (overlap >= 3) break; }
        if (overlap >= 3) links.push({ source: list[i][0], target: list[j][0] });
      }
    }
    const seen = new Set();
    const unique = [];
    for (const l of links) {
      const k = l.source < l.target ? l.source + '\u0000' + l.target : l.target + '\u0000' + l.source;
      if (seen.has(k)) continue;
      seen.add(k); unique.push(l);
    }
    let linksAdded = 0;
    for (const l of unique) {
      const src = articles.get(l.source), dst = articles.get(l.target);
      if (!src || !dst) continue;
      const tgtTitle = String(dst.title || '');
      if (!tgtTitle) continue;
      const marker = `[[${tgtTitle}]]`;
      if (String(src.content || '').includes(marker)) continue;
      src.content = String(src.content || '') + `\n\n${marker}`;
      src.updated = nowSec();
      const out = { ...src }; delete out._fp;
      writeJsonAtomic(src._fp, out);
      linksAdded++;
    }
    return { ok: true, links_added: linksAdded, total_links: unique.length };
  }
}

/* ── служебный экспорт для HTTP-слоя ── */
function parseMultipart(buffer, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(String(contentType || ''));
  if (!m) return null;
  const boundary = '--' + (m[1] || m[2]).trim();
  const bbuf = Buffer.from(boundary, 'utf8');
  const fields = {};
  const files = {};
  let start = buffer.indexOf(bbuf);
  if (start < 0) return { fields, files };
  start += bbuf.length;
  while (start < buffer.length) {
    // конец части: \r\n перед следующим boundary
    let next = buffer.indexOf(bbuf, start);
    if (next < 0) break;
    let part = buffer.slice(start, next);
    // отрезаем завершающие CRLF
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
          let fname = fileM[1];
          try { fname = Buffer.from(fname, 'latin1').toString('utf8'); } catch { /* */ }
          files[name] = { filename: fname, content: body, contentType: (/content-type:\s*([^\r\n]+)/i.exec(head) || [])[1] || 'application/octet-stream' };
        } else {
          fields[name] = body.toString('utf8');
        }
      }
    }
    start = next + bbuf.length;
    if (buffer.slice(start, start + 2).toString() === '--') break;
  }
  return { fields, files };
}

module.exports = {
  NotesStore, parseMultipart, normalizeNote, parseFrontmatter, dumpFrontmatter,
  DEFAULT_TEMPLATES, SYSTEM_FOLDERS,
};
