'use strict';
/**
 * Память INFINITY-AGENT — SQLite FTS5 + структурированные факты + дерево саммари + HRR/VSA.
 *
 * Уровни:
 *   1. Рабочий диалог (session.messages в JSON сессии).
 *   2. Архив событий: все сообщения, вызовы инструментов с аргументами и результатами
 *      (events) + .md-логи сессий для обратной совместимости.
 *   3. Долговременная память: .md-заметки (memory/*.md), таблица фактов с версионированием
 *      (facts: active/superseded/retracted), дерево саммари (summaries: ход → сессия → тема)
 *      и HRR/VSA-индекс ассоциаций поверх фактов.
 *
 * Поиск: SQLite FTS5 (BM25, unicode61, префиксы по стемам) по заметкам/событиям/фактам/саммари
 * + кандидаты HRR (проверяются по точным фактам в SQLite). Без внешних зависимостей и моделей.
 * На Node без node:sqlite (например Node 18) работает прежний TF-IDF-фолбэк по .md.
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { VectorStore, tokenize } = require('./vector');
const { HRRIndex } = require('./hrr');
const { cosine } = require('./embeddings');
const { sliceSafe } = require('./textsafe');

const CHUNK_SIZE = 700;
const CHUNK_OVERLAP = 120;
const DB_VERSION = 1;
const MEMORY_SEED = `# Долговременная память INFINITY-AGENT

_Агент ведёт этот файл сам через инструмент memory_write: постоянные факты о
пользователе, проектах, принятых решениях. Формат записи — раздел
«## дата · теги» и короткий текст. Структурированные факты, саммари и архив
событий хранятся в data/memory.db (SQLite FTS5 + HRR/VSA)._

## инициализация · система
INFINITY-AGENT инициализирован. Память: SQLite FTS5 (заметки, события, факты, саммари),
структурированные факты с версионированием и HRR/VSA-ассоциации без внешних моделей.
`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS sources (
  rel TEXT PRIMARY KEY, kind TEXT, abs TEXT, mtime REAL, size INTEGER, hash TEXT, updated_at INTEGER
);
CREATE TABLE IF NOT EXISTS chunks (
  id TEXT PRIMARY KEY, rel TEXT, kind TEXT, heading TEXT, text TEXT, ts INTEGER, hash TEXT, updated_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_chunks_rel ON chunks(rel);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dedupe_key TEXT UNIQUE, session_id TEXT, role TEXT, kind TEXT,
  content TEXT, ts INTEGER, meta TEXT, hidden INTEGER DEFAULT 0,
  workspace TEXT, source TEXT, created_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_events_session ON events(session_id, ts);
CREATE INDEX IF NOT EXISTS idx_events_source ON events(source);
CREATE TABLE IF NOT EXISTS facts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subject TEXT NOT NULL, attribute TEXT NOT NULL, value TEXT,
  tags TEXT DEFAULT '[]', confidence REAL DEFAULT 0.8,
  status TEXT DEFAULT 'active',
  valid_from INTEGER, valid_to INTEGER, superseded_by INTEGER,
  source TEXT, source_event_id INTEGER, session_id TEXT, reason TEXT,
  created_at INTEGER, updated_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_facts_key ON facts(subject COLLATE NOCASE, attribute COLLATE NOCASE, status);
CREATE TABLE IF NOT EXISTS summaries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT UNIQUE, level TEXT, session_id TEXT, title TEXT, content TEXT,
  from_ts INTEGER, to_ts INTEGER, event_from INTEGER, event_to INTEGER,
  source TEXT, meta TEXT, created_at INTEGER, updated_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_summaries_session ON summaries(session_id, level);
CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  entity UNINDEXED, ref UNINDEXED, title, body,
  tokenize='unicode61 remove_diacritics 2'
);
CREATE TABLE IF NOT EXISTS embeddings (
  entity TEXT NOT NULL, ref TEXT NOT NULL, model TEXT NOT NULL, hash TEXT, dim INTEGER, vec BLOB,
  updated_at INTEGER, PRIMARY KEY (entity, ref, model)
);
`;

/** Разбивает markdown-текст на чанки с учётом заголовков. */
function chunkMarkdown(text, sourceInfo) {
  const lines = text.split(/\r?\n/);
  const chunks = [];
  let current = [];
  let heading = '';
  let size = 0;

  const flush = () => {
    if (!current.length) return;
    const body = current.join('\n').trim();
    if (body) {
      chunks.push({
        text: (heading ? heading + '\n' : '') + body,
        meta: {
          kind: sourceInfo.kind,
          file: sourceInfo.rel,
          heading: heading || sourceInfo.rel,
          ts: sourceInfo.ts || null,
          preview: sliceSafe(body, 220).replace(/\s+/g, ' '),
        },
      });
    }
    const tail = body.slice(-CHUNK_OVERLAP);
    current = tail ? [tail] : [];
    size = tail.length;
  };

  for (const line of lines) {
    const h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) {
      flush();
      heading = h[2].trim();
      continue;
    }
    if (size + line.length + 1 > CHUNK_SIZE && current.length) flush();
    current.push(line);
    size += line.length + 1;
  }
  flush();
  return chunks;
}

function normSpace(s) {
  return String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
}
function cleanText(s, max) {
  return normSpace(s).slice(0, max);
}
function cleanTags(tags, max = 8) {
  const src = Array.isArray(tags) ? tags : String(tags || '').split(',');
  const out = [];
  const seen = new Set();
  for (const t of src) {
    const v = normSpace(t).slice(0, 32);
    if (!v) continue;
    const k = v.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(v);
    if (out.length >= max) break;
  }
  return out;
}
function parseTags(raw) {
  if (Array.isArray(raw)) return cleanTags(raw);
  const s = String(raw || '').trim();
  if (!s) return [];
  if (s.startsWith('[')) {
    try { return cleanTags(JSON.parse(s)); } catch { /* fallthrough */ }
  }
  return cleanTags(s.split(','));
}
function ftsNorm(s) {
  return String(s == null ? '' : s).replace(/\u0000/g, '').replace(/ё/g, 'е').replace(/Ё/g, 'Е');
}
function escapeLike(s) {
  return String(s).replace(/[\\%_]/g, (m) => '\\' + m);
}
function factRow(row) {
  if (!row) return null;
  return {
    id: row.id, subject: row.subject, attribute: row.attribute, value: row.value,
    tags: parseTags(row.tags), confidence: row.confidence,
    status: row.status, validFrom: row.valid_from, validTo: row.valid_to,
    supersededBy: row.superseded_by, source: row.source, sourceEventId: row.source_event_id,
    sessionId: row.session_id, reason: row.reason, createdAt: row.created_at, updatedAt: row.updated_at,
  };
}
function summaryRow(row) {
  if (!row) return null;
  return {
    id: row.id, key: row.key, level: row.level, sessionId: row.session_id,
    title: row.title, content: row.content, fromTs: row.from_ts, toTs: row.to_ts,
    eventFrom: row.event_from, eventTo: row.event_to, source: row.source,
    meta: (() => { try { return JSON.parse(row.meta || '{}'); } catch { return {}; } })(),
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}
function eventRow(row) {
  if (!row) return null;
  let meta = {};
  try { meta = JSON.parse(row.meta || '{}'); } catch { /* */ }
  return {
    id: row.id, sessionId: row.session_id, role: row.role, kind: row.kind,
    content: row.content, ts: row.ts, meta, hidden: !!row.hidden,
    workspace: row.workspace, source: row.source, createdAt: row.created_at,
  };
}
function hashText(s) {
  return crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 16);
}
function eventRoleLabel(kind, meta) {
  if (kind === 'tool_result') return 'инструмент ' + (meta.tool || meta.name || '?');
  if (kind === 'assistant_step') return 'шаг агента';
  return kind || 'событие';
}
function eventTitleFor(kind, meta) {
  if (kind === 'tool_result') return `${meta.tool || 'tool'}${meta.ok === false ? ' (ошибка)' : ''}`;
  return '';
}

class Memory {
  constructor(root, opts = {}) {
    this.root = root;
    this.getWorkspace = typeof opts.getWorkspace === 'function' ? opts.getWorkspace : () => root;
    this.dataDir = path.join(root, 'data');
    this.memoryDir = path.join(this.dataDir, 'memory');
    this.sessionsDir = path.join(this.dataDir, 'sessions');
    this.dbFile = opts.dbFile ? path.resolve(opts.dbFile) : path.join(this.dataDir, 'memory.db');
    this.fallbackFile = path.join(this.dataDir, 'memory-structured.json');
    this.allowSqlite = opts.sqlite !== false;
    this.db = null;
    this.sqlite = false;
    this.sqliteError = null;
    this.store = new VectorStore(); // TF-IDF фолбэк для Node без node:sqlite
    this.hrr = new HRRIndex();
    this.chunkCount = 0;
    this.fileCount = 0;
    this._reindexTimer = null;
    this._lastNotesSync = 0;
    this._fallback = { facts: [], summaries: [], nextFactId: 1, nextSummaryId: 1 };
    // Семантический слой (опционально): сервер назначает memory.embedder = new Embedder(...)
    this.embedder = null;
    this._embChain = Promise.resolve();
    // Сторонний векторный движок (опционально): сервер назначает memory.vectorEngine = new VectorEngine(...)
    this.vectorEngine = null;
    this._vectorChain = Promise.resolve();
  }

  // ---------------------------------------------------------------- init

  async init() {
    await fsp.mkdir(this.memoryDir, { recursive: true });
    await fsp.mkdir(this.sessionsDir, { recursive: true });
    const main = path.join(this.memoryDir, 'MEMORY.md');
    if (!fs.existsSync(main)) await fsp.writeFile(main, MEMORY_SEED, 'utf8');
    if (this.allowSqlite) {
      try { this._openDb(); } catch (e) {
        this.sqliteError = e.message || String(e);
        this.sqlite = false;
        try { if (this.db) this.db.close(); } catch { /* */ }
        this.db = null;
      }
    }
    if (this.sqlite) {
      // Инкрементально: неизменённые .md (mtime+size) не переиндексируем — полный FTS-rebuild
      // на каждом старте замедлял запуск сервера (и таймаут Electron 30с).
      this._syncNotesIndex(false);
      this._bootstrapEvents();
      this._rebuildHrr();
    } else {
      this._loadFallback();
      await this._buildVectorIndex();
      this._rebuildHrr();
    }
  }

  _openDb() {
    // node:sqlite доступен в Node 22.5+; на Node 18 сработает TF-IDF-фолбэк.
    // eslint-disable-next-line global-require
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(this.dbFile);
    db.exec('PRAGMA journal_mode=WAL;');
    db.exec('PRAGMA synchronous=NORMAL;');
    db.exec('PRAGMA busy_timeout=5000;');
    db.exec(SCHEMA);
    const cur = db.prepare('SELECT value FROM meta WHERE key=?').get('schema_version');
    if (!cur) db.prepare('INSERT INTO meta(key,value) VALUES (?,?)').run('schema_version', String(DB_VERSION));
    this.db = db;
    this.sqlite = true;
  }

  close() {
    if (this._reindexTimer) { clearTimeout(this._reindexTimer); this._reindexTimer = null; }
    try { if (this.db) this.db.close(); } catch { /* */ }
    this.db = null;
  }

  // ---------------------------------------------------------------- notes / .md indexing

  _collectNoteFiles() {
    const files = [];
    for (const [dir, kind, rel] of [
      [this.memoryDir, 'memory', 'memory'],
      [this.sessionsDir, 'session', 'sessions'],
    ]) {
      let entries = [];
      try { entries = fs.readdirSync(dir); } catch { continue; }
      for (const f of entries) {
        if (!f.endsWith('.md')) continue;
        files.push({ abs: path.join(dir, f), rel: `${rel}/${f}`, kind });
      }
    }
    try {
      const ws = this.getWorkspace();
      const projectFile = path.join(ws, 'agent.md');
      if (fs.existsSync(projectFile)) files.push({ abs: projectFile, rel: 'project/agent.md', kind: 'project' });
    } catch { /* рабочая папка недоступна */ }
    return files;
  }

  /** Инкрементальная синхронизация .md → chunks + FTS5. */
  _syncNotesIndex(force = false) {
    if (!this.sqlite) return;
    const files = this._collectNoteFiles();
    const seen = new Set(files.map((f) => f.rel));
    const vecOn = this._vectorEnabled();
    const vecOldIds = [];
    const vecChangedRels = new Set();
    const qOldChunkIds = this.db.prepare('SELECT id FROM chunks WHERE rel=?');
    const qSource = this.db.prepare('SELECT mtime, size FROM sources WHERE rel=?');
    // Пакетное удаление FTS-записей файла ОДНИМ сканом. Раньше каждый чанк удалялся отдельным
    // `DELETE ... WHERE entity=? AND ref=?` — такой запрос сканирует всю таблицу memory_fts (~27мс
    // на вызов), и переиндексация одного большого файла (сотни чанков) раздувалась до минут и
    // блокировала старт сервера. Также вставка идёт без предварительного delete на каждый чанк.
    const delFtsByRel = this.db.prepare("DELETE FROM memory_fts WHERE entity='note' AND ref IN (SELECT id FROM chunks WHERE rel=?)");
    const delChunksByRel = this.db.prepare('DELETE FROM chunks WHERE rel=?');
    const insChunk = this.db.prepare('INSERT OR REPLACE INTO chunks(id, rel, kind, heading, text, ts, hash, updated_at) VALUES (?,?,?,?,?,?,?,?)');
    const insFts = this.db.prepare('INSERT INTO memory_fts(entity, ref, title, body) VALUES (?,?,?,?)');
    const insSource = this.db.prepare('INSERT OR REPLACE INTO sources(rel, kind, abs, mtime, size, hash, updated_at) VALUES (?,?,?,?,?,?,?)');
    const delSource = this.db.prepare('DELETE FROM sources WHERE rel=?');

    // Вся переиндексация — в одной транзакции: атомарно (нет частичного состояния при падении)
    // и быстро. SAVEPOINT (а не BEGIN) — чтобы быть безопасными при вложенном вызове.
    this.db.exec('SAVEPOINT ferst_notes_sync');
    try {
      for (const f of files) {
        let st;
        try { st = fs.statSync(f.abs); } catch { continue; }
        const prev = qSource.get(f.rel);
        if (!force && prev && prev.mtime === st.mtimeMs && prev.size === st.size) continue;
        let text = '';
        try { text = fs.readFileSync(f.abs, 'utf8'); } catch { continue; }
        // удалить старые чанки файла и их FTS-записи (пакетно, до вставки новых)
        if (vecOn) {
          try { for (const r of qOldChunkIds.all(f.rel)) vecOldIds.push(r.id); } catch { /* */ }
          vecChangedRels.add(f.rel);
        }
        delFtsByRel.run(f.rel);
        delChunksByRel.run(f.rel);
        const chunks = chunkMarkdown(text, { kind: f.kind, rel: f.rel, ts: st.mtimeMs });
        const now = Date.now();
        for (let i = 0; i < chunks.length; i++) {
          const c = chunks[i];
          const id = `${f.rel}#${hashText(c.text)}#${i}`;
          const heading = c.meta.heading || f.rel;
          insChunk.run(id, f.rel, f.kind, heading, c.text, st.mtimeMs, hashText(c.text), now);
          // старые FTS-записи этого файла уже удалены выше, а id новых чанков уникальны —
          // поэтому вставляем напрямую, без delete-on-insert (экономит полный скан на чанк).
          insFts.run('note', id, ftsNorm(heading), ftsNorm(c.text));
        }
        insSource.run(f.rel, f.kind, f.abs, st.mtimeMs, st.size, hashText(text), now);
      }
      // удалить чанки исчезнувших файлов (тоже пакетно)
      for (const s of this.db.prepare('SELECT rel FROM sources').all()) {
        if (seen.has(s.rel)) continue;
        if (vecOn) {
          try { for (const r of qOldChunkIds.all(s.rel)) vecOldIds.push(r.id); } catch { /* */ }
          vecChangedRels.add(s.rel);
        }
        delFtsByRel.run(s.rel);
        delChunksByRel.run(s.rel);
        delSource.run(s.rel);
      }
      this.db.exec('RELEASE ferst_notes_sync');
    } catch (e) {
      try { this.db.exec('ROLLBACK TO ferst_notes_sync'); } catch { /* */ }
      try { this.db.exec('RELEASE ferst_notes_sync'); } catch { /* */ }
      throw e;
    }
    try {
      this.fileCount = this.db.prepare('SELECT COUNT(*) c FROM sources').get().c;
      this.chunkCount = this.db.prepare('SELECT COUNT(*) c FROM chunks').get().c;
    } catch { /* */ }
    this._lastNotesSync = Date.now();
    if (vecOn && (vecOldIds.length || vecChangedRels.size)) this._vectorSyncNoteRels(vecOldIds, [...vecChangedRels]);
  }

  _refreshNotesIfStale() {
    if (!this.sqlite) return;
    if (Date.now() - this._lastNotesSync < 1200) return;
    try { this._syncNotesIndex(false); } catch { /* поиск не должен падать */ }
  }

  async _buildVectorIndex() {
    const files = this._collectNoteFiles();
    const chunks = [];
    for (const f of files) {
      let text = '';
      let ts = null;
      try {
        text = await fsp.readFile(f.abs, 'utf8');
        ts = (await fsp.stat(f.abs)).mtimeMs;
      } catch { continue; }
      for (const c of chunkMarkdown(text, { kind: f.kind, rel: f.rel, ts })) {
        chunks.push({ id: `${f.rel}#${chunks.length}`, text: c.text, meta: c.meta });
      }
    }
    this.store.build(chunks);
    this.chunkCount = chunks.length;
    this.fileCount = files.length;
  }

  /** Пересканировать .md и обновить индекс (инкрементально для SQLite). */
  async reindex() {
    if (this.sqlite) {
      this._syncNotesIndex(false);
      this._refreshHrrIfNeeded();
      return;
    }
    await this._buildVectorIndex();
  }

  scheduleReindex() {
    if (this.sqlite) return; // SQLite обновляется точечно и сразу
    if (this._reindexTimer) clearTimeout(this._reindexTimer);
    this._reindexTimer = setTimeout(() => {
      this._reindexTimer = null;
      this.reindex().catch(() => {});
    }, 400);
  }

  // ---------------------------------------------------------------- FTS helpers

  _ftsIndex(entity, ref, title, body) {
    if (!this.sqlite) return;
    const r = String(ref);
    this.db.prepare('DELETE FROM memory_fts WHERE entity=? AND ref=?').run(entity, r);
    this.db.prepare('INSERT INTO memory_fts(entity, ref, title, body) VALUES (?,?,?,?)')
      .run(entity, r, ftsNorm(title), ftsNorm(body));
    // Зеркалирование фактов и саммари во внешний векторный движок (если подключён)
    if (entity === 'fact' || entity === 'summary') this._vectorMirrorEntity(entity, ref);
  }

  _ftsUnindex(entity, ref) {
    if (!this.sqlite) return;
    this.db.prepare('DELETE FROM memory_fts WHERE entity=? AND ref=?').run(entity, String(ref));
    if (entity === 'fact' || entity === 'summary') this._vectorDeleteEntity(entity, ref);
  }

  // ---------------------------------------------------------------- archive events

  _insertEventRow(ev) {
    if (!this.sqlite) return null;
    const now = Date.now();
    const info = this.db.prepare(
      `INSERT INTO events(dedupe_key, session_id, role, kind, content, ts, meta, hidden, workspace, source, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`
    ).run(
      ev.dedupeKey || null, ev.sessionId || null, ev.role || 'system', ev.kind || 'message',
      String(ev.content == null ? '' : ev.content), ev.ts || now, JSON.stringify(ev.meta || {}),
      ev.hidden ? 1 : 0, ev.workspace || null, ev.source || 'runtime', now
    );
    const id = Number(info.lastInsertRowid);
    const meta = ev.meta || {};
    this._ftsIndex('event', id, ev.ftsTitle || eventTitleFor(ev.kind, meta), ev.ftsBody != null ? ev.ftsBody : ev.content);
    return id;
  }

  _upsertEventRow(ev) {
    if (!this.sqlite) return null;
    if (ev.dedupeKey) {
      const old = this.db.prepare('SELECT id FROM events WHERE dedupe_key=?').get(ev.dedupeKey);
      if (old) {
        const now = Date.now();
        this.db.prepare(
          `UPDATE events SET session_id=?, role=?, kind=?, content=?, ts=?, meta=?, hidden=?, workspace=?, source=?, created_at=? WHERE id=?`
        ).run(
          ev.sessionId || null, ev.role || 'system', ev.kind || 'message', String(ev.content == null ? '' : ev.content),
          ev.ts || now, JSON.stringify(ev.meta || {}), ev.hidden ? 1 : 0, ev.workspace || null, ev.source || 'runtime', now, old.id
        );
        const meta = ev.meta || {};
        this._ftsIndex('event', old.id, ev.ftsTitle || eventTitleFor(ev.kind, meta), ev.ftsBody != null ? ev.ftsBody : ev.content);
        return old.id;
      }
    }
    return this._insertEventRow(ev);
  }

  /** Записать событие в архив (синхронно, безопасно; при ошибке просто не пишет). */
  archiveEvent(ev) {
    if (!this.sqlite) return null;
    try { return this._upsertEventRow(ev || {}); } catch { return null; }
  }

  /** Полный вызов инструмента: аргументы и результат (до 30000 символов) в архив. */
  archiveToolCall({ sessionId = null, toolCallId = null, name = 'tool', args = null, result = '', ok = true, ms = 0, ts = Date.now(), workspace = null } = {}) {
    if (!this.sqlite) return null;
    try {
      const tool = cleanText(name || 'tool', 80);
      let argsText = '';
      let argsStored = null;
      if (typeof args === 'string') argsText = args.slice(0, 8000);
      else if (args && typeof args === 'object') {
        try { argsStored = JSON.parse(JSON.stringify(args)); } catch { argsStored = String(args); }
        try { argsText = JSON.stringify(argsStored).slice(0, 8000); } catch { argsText = String(argsStored).slice(0, 8000); }
      }
      const content = ok ? String(result == null ? '' : result) : ('ОШИБКА: ' + String(result == null ? '' : result));
      const dedupeKey = `tool:${sessionId || 'global'}:${toolCallId || hashText(tool + argsText + content + ts)}`;
      return this._upsertEventRow({
        dedupeKey, sessionId, role: 'tool', kind: 'tool_result', content,
        ts, meta: { tool, name: tool, args: argsStored != null ? argsStored : argsText, ok: !!ok, ms: Number(ms) || 0, callId: toolCallId || null },
        hidden: 0, workspace, source: 'runtime',
        ftsTitle: `${tool}${ok ? '' : ' ошибка'}`, ftsBody: `${content}\n${tool} ${argsText}`,
      });
    } catch { return null; }
  }

  /** Синхронизировать сообщения сессии в таблицу events (source='session'); ID событий стабильны, пока сообщение на месте. */
  _syncSessionEvents(session) {
    if (!this.sqlite) return;
    const sid = session && session.id ? String(session.id) : '';
    if (!sid) return;
    const oldRows = this.db.prepare("SELECT id, dedupe_key FROM events WHERE session_id=? AND source='session'").all(sid);
    const oldByKey = new Map(oldRows.map((r) => [r.dedupe_key, r.id]));
    const keep = new Set();

    const msgs = Array.isArray(session.messages) ? session.messages : [];
    const ws = session.workspace || null;
    const ins = this.db.prepare(
      `INSERT INTO events(dedupe_key, session_id, role, kind, content, ts, meta, hidden, workspace, source, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`
    );
    const upd = this.db.prepare(
      `UPDATE events SET role=?, kind=?, content=?, ts=?, meta=?, hidden=?, workspace=?, created_at=? WHERE id=?`
    );
    const now = Date.now();
    msgs.forEach((m, i) => {
      if (!m || m.hidden) return;
      let role = m.role;
      let kind = 'message';
      let content = '';
      let meta = { mid: m.mid || null, index: i };
      if (m.role === 'user') {
        role = 'user'; content = String(m.content || '');
        if (Array.isArray(m.attachments) && m.attachments.length) meta.attachments = m.attachments.map((a) => ({ name: a.name, size: a.size }));
      } else if (m.role === 'assistant') {
        role = 'assistant';
        if (m.toolCalls && m.toolCalls.length) {
          meta.toolCalls = m.toolCalls.map((tc) => ({ name: tc.name, ok: tc.ok, ms: tc.ms, resultPreview: sliceSafe(String(tc.resultPreview || ''), 400) }));
        }
        if (m.background) meta.background = true;
        if (m.cron) meta.cron = m.cron;
        if (m.content && String(m.content).trim()) {
          content = String(m.content);
          kind = 'message';
        } else if (m.toolCalls && m.toolCalls.length) {
          kind = 'assistant_step';
          content = m.toolCalls.map((tc) => `[${tc.name}${tc.ok === false ? ' — ошибка' : ''}] ${sliceSafe(String(tc.resultPreview || ''), 300)}`).join('\n');
        } else return;
      } else if (m.role === 'tool') {
        role = 'tool'; kind = 'tool_message'; content = String(m.content || '');
        meta.toolCallId = m.tool_call_id || null;
      } else return;
      const ts = Number(m.ts) || session.updatedAt || Date.now();
      const dedupeKey = `msg:${sid}:${m.mid || 'i' + i}:${i}`;
      keep.add(dedupeKey);
      const body = sliceSafe(content, 32000);
      const metaStr = JSON.stringify(meta);
      let id;
      if (oldByKey.has(dedupeKey)) {
        id = oldByKey.get(dedupeKey);
        upd.run(role, kind, body, ts, metaStr, 0, ws, now, id);
      } else {
        const info = ins.run(dedupeKey, sid, role, kind, body, ts, metaStr, 0, ws, 'session', now);
        id = Number(info.lastInsertRowid);
      }
      let ftsBody = body;
      if (kind === 'assistant_step' && meta.toolCalls) ftsBody += '\n' + meta.toolCalls.map((t) => t.name).join(' ');
      this._ftsIndex('event', id, '', ftsBody);
    });
    for (const r of oldRows) {
      if (keep.has(r.dedupe_key)) continue;
      this._ftsUnindex('event', r.id);
      this.db.prepare('DELETE FROM events WHERE id=?').run(r.id);
    }
  }

  /** При первом запуске наполнить архив событиями из существующих data/sessions/*.json. */
  _bootstrapEvents() {
    if (!this.sqlite) return;
    let files = [];
    try { files = fs.readdirSync(this.sessionsDir).filter((f) => f.endsWith('.json')); } catch { return; }
    for (const f of files) {
      try {
        const s = JSON.parse(fs.readFileSync(path.join(this.sessionsDir, f), 'utf8'));
        if (!s || !s.id || !Array.isArray(s.messages) || !s.messages.length) continue;
        const c = this.db.prepare("SELECT COUNT(*) c FROM events WHERE session_id=? AND source='session'").get(String(s.id));
        if (c && c.c > 0) continue;
        this._syncSessionEvents(s);
      } catch { /* битый файл сессии пропускаем */ }
    }
  }

  getEvent(id) {
    if (!this.sqlite) return null;
    const n = Number(id);
    if (!Number.isFinite(n)) return null;
    const row = this.db.prepare('SELECT * FROM events WHERE id=?').get(n);
    return eventRow(row);
  }

  listEvents({ sessionId = null, limit = 50 } = {}) {
    if (!this.sqlite) return [];
    const lim = Math.max(1, Math.min(Number(limit) || 50, 500));
    const rows = sessionId
      ? this.db.prepare('SELECT * FROM events WHERE session_id=? ORDER BY ts DESC, id DESC LIMIT ?').all(String(sessionId), lim)
      : this.db.prepare('SELECT * FROM events ORDER BY id DESC LIMIT ?').all(lim);
    return rows.map(eventRow);
  }

  // ---------------------------------------------------------------- facts (with versions)

  upsertFact(input = {}) {
    const subject = cleanText(input.subject, 160);
    const attribute = cleanText(input.attribute, 120);
    const value = cleanText(input.value, 600);
    const tags = cleanTags(input.tags, 8);
    let confidence = Number(input.confidence);
    if (!Number.isFinite(confidence)) confidence = 0.8;
    confidence = Math.max(0, Math.min(1, confidence));
    const now = Date.now();
    const source = cleanText(input.source || 'tool', 40) || 'tool';
    const sessionId = input.sessionId || input.session_id || null;
    const sourceEventId = Number.isFinite(Number(input.sourceEventId)) ? Number(input.sourceEventId) : null;
    const reason = cleanText(input.reason, 300);
    const retract = !!input.retract || String(input.status || '') === 'retracted' || (String(input.value || '').trim() === '' && !!(subject && attribute));
    if (!subject || !attribute) throw new Error('Нужны subject и attribute факта');
    if (!retract && !value) throw new Error('Нужно значение value (или retract:true, чтобы отозвать факт)');

    if (!this.sqlite) return this._fallbackUpsertFact({ subject, attribute, value, tags, confidence, source, sessionId, sourceEventId, reason, retract, now });

    const findActive = () => this.db.prepare(
      "SELECT * FROM facts WHERE lower(subject)=lower(?) AND lower(attribute)=lower(?) AND status='active' ORDER BY id DESC LIMIT 1"
    ).get(subject, attribute);

    if (retract) {
      const old = findActive();
      if (!old) return { action: 'not_found', fact: null, previous: null };
      this.db.prepare("UPDATE facts SET status='retracted', valid_to=?, updated_at=?, reason=? WHERE id=?")
        .run(now, now, reason || old.reason || '', old.id);
      this._ftsUnindex('fact', old.id);
      this._rebuildHrr();
      return { action: 'retracted', fact: factRow(this.db.prepare('SELECT * FROM facts WHERE id=?').get(old.id)), previous: factRow(old) };
    }

    const sameVal = (a, b) => normSpace(a).toLowerCase() === normSpace(b).toLowerCase();
    let result;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const old = findActive();
      if (old && sameVal(old.value, value)) {
        const mergedTags = tags.length ? tags : parseTags(old.tags);
        this.db.prepare('UPDATE facts SET tags=?, confidence=?, updated_at=?, reason=?, session_id=COALESCE(?,session_id) WHERE id=?')
          .run(JSON.stringify(mergedTags), Math.max(Number(old.confidence) || 0, confidence), now, reason || old.reason || '', sessionId, old.id);
        const fact = factRow(this.db.prepare('SELECT * FROM facts WHERE id=?').get(old.id));
        this._ftsIndex('fact', fact.id, `${fact.subject} · ${fact.attribute}`, this._factFtsBody(fact));
        result = { action: 'unchanged', fact, previous: null };
      } else if (old) {
        const info = this.db.prepare(
          `INSERT INTO facts(subject, attribute, value, tags, confidence, status, valid_from, source, source_event_id, session_id, reason, created_at, updated_at)
           VALUES (?,?,?,?,?,'active',?,?,?,?,?,?,?)`
        ).run(subject, attribute, value, JSON.stringify(tags), confidence, now, source, sourceEventId, sessionId, reason, now, now);
        const newId = Number(info.lastInsertRowid);
        this.db.prepare("UPDATE facts SET status='superseded', valid_to=?, superseded_by=?, updated_at=? WHERE id=?")
          .run(now, newId, now, old.id);
        const fact = factRow(this.db.prepare('SELECT * FROM facts WHERE id=?').get(newId));
        this._ftsUnindex('fact', old.id);
        this._ftsIndex('fact', fact.id, `${fact.subject} · ${fact.attribute}`, this._factFtsBody(fact));
        result = { action: 'superseded', fact, previous: factRow(old) };
      } else {
        const info = this.db.prepare(
          `INSERT INTO facts(subject, attribute, value, tags, confidence, status, valid_from, source, source_event_id, session_id, reason, created_at, updated_at)
           VALUES (?,?,?,?,?,'active',?,?,?,?,?,?,?)`
        ).run(subject, attribute, value, JSON.stringify(tags), confidence, now, source, sourceEventId, sessionId, reason, now, now);
        const newId = Number(info.lastInsertRowid);
        const fact = factRow(this.db.prepare('SELECT * FROM facts WHERE id=?').get(newId));
        this._ftsIndex('fact', fact.id, `${fact.subject} · ${fact.attribute}`, this._factFtsBody(fact));
        result = { action: 'added', fact, previous: null };
      }
      this.db.exec('COMMIT');
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch { /* */ }
      throw e;
    }
    this._rebuildHrr();
    return result;
  }

  _factFtsBody(f) {
    return `${f.value} ${f.subject} ${f.attribute} ${(f.tags || []).join(' ')}`;
  }

  getFact(id) {
    if (!this.sqlite) return this._fallback.facts.find((f) => f.id === Number(id)) || null;
    return factRow(this.db.prepare('SELECT * FROM facts WHERE id=?').get(Number(id)));
  }

  listFacts({ subject = null, attribute = null, q = null, status = 'active', sessionId = null, limit = 50 } = {}) {
    const lim = Math.max(1, Math.min(Number(limit) || 50, 100000));
    if (!this.sqlite) {
      let rows = this._fallback.facts.slice();
      if (status && status !== 'all') rows = rows.filter((f) => f.status === status);
      if (subject) rows = rows.filter((f) => normSpace(f.subject).toLowerCase().includes(String(subject).toLowerCase()));
      if (attribute) rows = rows.filter((f) => normSpace(f.attribute).toLowerCase().includes(String(attribute).toLowerCase()));
      if (sessionId) rows = rows.filter((f) => f.sessionId === sessionId);
      if (q) {
        const s = String(q).toLowerCase();
        rows = rows.filter((f) => `${f.subject} ${f.attribute} ${f.value} ${(f.tags || []).join(' ')}`.toLowerCase().includes(s));
      }
      rows.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0) || b.id - a.id);
      return rows.slice(0, lim);
    }
    const where = [];
    const params = [];
    if (status && status !== 'all') { where.push('status=?'); params.push(status); }
    if (subject) { where.push('lower(subject) LIKE lower(?) ESCAPE ?'); params.push('%' + escapeLike(subject) + '%', '\\'); }
    if (attribute) { where.push('lower(attribute) LIKE lower(?) ESCAPE ?'); params.push('%' + escapeLike(attribute) + '%', '\\'); }
    if (sessionId) { where.push('session_id=?'); params.push(sessionId); }
    if (q) {
      where.push("(lower(subject) LIKE lower(?) ESCAPE ? OR lower(attribute) LIKE lower(?) ESCAPE ? OR lower(value) LIKE lower(?) ESCAPE ? OR lower(tags) LIKE lower(?) ESCAPE ?)");
      const like = '%' + escapeLike(q) + '%';
      params.push(like, '\\', like, '\\', like, '\\', like, '\\');
    }
    const sql = `SELECT * FROM facts${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY updated_at DESC, id DESC LIMIT ?`;
    params.push(lim);
    return this.db.prepare(sql).all(...params).map(factRow);
  }

  factHistory(subject, attribute = null) {
    if (!this.sqlite) {
      return this._fallback.facts.filter((f) => f.subject.toLowerCase() === String(subject || '').toLowerCase()
        && (!attribute || f.attribute.toLowerCase() === String(attribute).toLowerCase()));
    }
    const rows = attribute
      ? this.db.prepare('SELECT * FROM facts WHERE lower(subject)=lower(?) AND lower(attribute)=lower(?) ORDER BY id ASC').all(String(subject || ''), String(attribute))
      : this.db.prepare('SELECT * FROM facts WHERE lower(subject)=lower(?) ORDER BY attribute COLLATE NOCASE ASC, id ASC').all(String(subject || ''));
    return rows.map(factRow);
  }

  _rebuildHrr() {
    let facts = [];
    try {
      facts = this.sqlite
        ? this.listFacts({ status: 'active', limit: 100000 })
        : this._fallback.facts.filter((f) => f.status === 'active');
    } catch { facts = []; }
    try { this.hrr.rebuild(facts); } catch { /* ассоциации не критичны */ }
  }

  _refreshHrrIfNeeded() {
    let n = 0;
    try {
      n = this.sqlite
        ? this.db.prepare("SELECT COUNT(*) c FROM facts WHERE status='active'").get().c
        : this._fallback.facts.filter((f) => f.status === 'active').length;
    } catch { return; }
    if (n !== this.hrr.facts.length) this._rebuildHrr();
  }

  hrrCandidates(query, limit = 8) {
    this._refreshHrrIfNeeded();
    let list = [];
    try { list = this.hrr.candidates(query, limit); } catch { list = []; }
    const out = [];
    for (const c of list) {
      const f = this.getFact(c.id);
      if (!f || f.status !== 'active') continue; // очистка/проверка по точным фактам SQLite
      out.push({ ...c, fact: f });
    }
    return out;
  }

  // ---------------------------------------------------------------- summaries

  _resolveEventRefs(sessionId, fromTs, toTs) {
    if (!this.sqlite || !sessionId) return { eventFrom: null, eventTo: null };
    let row;
    if (fromTs != null && toTs != null) {
      row = this.db.prepare('SELECT MIN(id) a, MAX(id) b FROM events WHERE session_id=? AND ts>=? AND ts<=?').get(String(sessionId), Number(fromTs), Number(toTs));
    } else {
      row = this.db.prepare('SELECT MIN(id) a, MAX(id) b FROM events WHERE session_id=?').get(String(sessionId));
    }
    return { eventFrom: row && row.a != null ? Number(row.a) : null, eventTo: row && row.b != null ? Number(row.b) : null };
  }

  saveSummary({ level = 'topic', sessionId = null, title = '', content = '', key = null, fromTs = null, toTs = null, source = 'tool', meta = {} } = {}) {
    const lvl = ['turn', 'session', 'topic'].includes(level) ? level : 'topic';
    const body = sliceSafe(String(content || '').trim(), 12000);
    if (!body) throw new Error('Содержимое саммари пустое');
    const cleanTitle = cleanText(title || (lvl === 'session' ? 'Сессия' : lvl === 'turn' ? 'Ход диалога' : 'Тема'), 200);
    const cleanKey = cleanText(key || `${lvl}:${sessionId || ''}:${cleanTitle.toLowerCase()}`, 200).slice(0, 200);
    const now = Date.now();
    const sid = sessionId ? String(sessionId) : null;

    if (!this.sqlite) {
      const list = this._fallback.summaries;
      let old = list.find((s) => s.key === cleanKey);
      if (old) {
        Object.assign(old, { level: lvl, sessionId: sid, title: cleanTitle, content: body, fromTs, toTs, source, meta, updatedAt: now });
        return { action: 'updated', summary: { ...old } };
      }
      const rec = {
        id: this._fallback.nextSummaryId++, key: cleanKey, level: lvl, sessionId: sid, title: cleanTitle,
        content: body, fromTs, toTs, eventFrom: null, eventTo: null, source, meta, createdAt: now, updatedAt: now,
      };
      list.push(rec);
      this._saveFallback();
      return { action: 'added', summary: { ...rec } };
    }

    const refs = this._resolveEventRefs(sid, fromTs, toTs);
    const old = this.db.prepare('SELECT * FROM summaries WHERE key=?').get(cleanKey);
    let id;
    let action;
    if (old) {
      this.db.prepare(
        `UPDATE summaries SET level=?, session_id=?, title=?, content=?, from_ts=?, to_ts=?, event_from=?, event_to=?, source=?, meta=?, updated_at=? WHERE id=?`
      ).run(lvl, sid, cleanTitle, body, fromTs, toTs, refs.eventFrom, refs.eventTo, source, JSON.stringify(meta || {}), now, old.id);
      id = old.id; action = 'updated';
    } else {
      const info = this.db.prepare(
        `INSERT INTO summaries(key, level, session_id, title, content, from_ts, to_ts, event_from, event_to, source, meta, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).run(cleanKey, lvl, sid, cleanTitle, body, fromTs, toTs, refs.eventFrom, refs.eventTo, source, JSON.stringify(meta || {}), now, now);
      id = Number(info.lastInsertRowid); action = 'added';
    }
    this._ftsIndex('summary', id, cleanTitle, `${body} ${lvl === 'topic' ? 'тема' : lvl === 'session' ? 'сессия' : 'ход'}`);
    return { action, summary: summaryRow(this.db.prepare('SELECT * FROM summaries WHERE id=?').get(id)) };
  }

  getSummary(id) {
    if (!this.sqlite) return this._fallback.summaries.find((s) => s.id === Number(id)) || null;
    return summaryRow(this.db.prepare('SELECT * FROM summaries WHERE id=?').get(Number(id)));
  }

  listSummaries({ level = null, sessionId = null, limit = 50, order = 'desc' } = {}) {
    const lim = Math.max(1, Math.min(Number(limit) || 50, 500));
    if (!this.sqlite) {
      let rows = this._fallback.summaries.slice();
      if (level) rows = rows.filter((s) => s.level === level);
      if (sessionId) rows = rows.filter((s) => s.sessionId === sessionId);
      rows.sort((a, b) => order === 'asc' ? (a.updatedAt - b.updatedAt) : (b.updatedAt - a.updatedAt));
      return rows.slice(0, lim);
    }
    const where = [];
    const params = [];
    if (level) { where.push('level=?'); params.push(level); }
    if (sessionId) { where.push('session_id=?'); params.push(sessionId); }
    params.push(lim);
    const dir = order === 'asc' ? 'ASC' : 'DESC';
    return this.db.prepare(`SELECT * FROM summaries${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY updated_at ${dir}, id ${dir} LIMIT ?`)
      .all(...params).map(summaryRow);
  }

  /** Обновить саммари сессии: сжатое саммари, иначе агрегация последних саммари ходов. */
  refreshSessionSummary(session) {
    if (!session || !session.id) return null;
    try {
      if (session.compression && session.compression.summary) {
        const msgs = Array.isArray(session.messages) ? session.messages : [];
        const stamps = msgs.map((m) => Number(m.ts)).filter((n) => Number.isFinite(n));
        return this.saveSummary({
          level: 'session', sessionId: session.id, key: `session:${session.id}`,
          title: `Сессия: ${session.title || session.id}`,
          content: String(session.compression.summary),
          fromTs: stamps.length ? Math.min(...stamps) : null,
          toTs: stamps.length ? Math.max(...stamps) : null,
          source: 'compression',
        }).summary;
      }
      const turns = this.listSummaries({ level: 'turn', sessionId: session.id, limit: 5, order: 'desc' });
      if (!turns.length) return null;
      const content = sliceSafe(turns.slice().reverse().map((t) => `• ${t.title}: ${t.content}`).join('\n'), 10000);
      const msgs = Array.isArray(session.messages) ? session.messages : [];
      const stamps = msgs.map((m) => Number(m.ts)).filter((n) => Number.isFinite(n));
      return this.saveSummary({
        level: 'session', sessionId: session.id, key: `session:${session.id}`,
        title: `Сессия: ${session.title || session.id}`, content,
        fromTs: stamps.length ? Math.min(...stamps) : null,
        toTs: stamps.length ? Math.max(...stamps) : null,
        source: 'turns',
      }).summary;
    } catch { return null; }
  }

  // ---------------------------------------------------------------- search / recall

  /** TF-IDF фолбэк (Node без SQLite): заметки + факты + HRR. */
  _fallbackSearch(query, k, opts = {}) {
    const now = Date.now();
    const raw = this.store.search(query, Math.max(k * 3, 10));
    const scored = raw.map((r) => {
      const ageDays = r.meta.ts ? Math.max(0, (now - r.meta.ts) / 86400000) : 45;
      const freshness = Math.exp(-ageDays / 45);
      return {
        file: r.meta.file, kind: r.meta.kind, heading: r.meta.heading,
        snippet: r.meta.preview, score: Math.round(r.score * (1 + 0.25 * freshness) * 1000) / 1000, via: 'tfidf',
      };
    });
    const qTerms = this._queryTerms(query);
    for (const f of this._fallback.facts) {
      if (f.status !== 'active') continue;
      const hay = `${f.subject} ${f.attribute} ${f.value} ${(f.tags || []).join(' ')}`.toLowerCase().replace(/ё/g, 'е');
      const cov = qTerms.length ? qTerms.filter((t) => hay.includes(t)).length / qTerms.length : 0;
      if (cov >= 0.3) {
        scored.push({
          kind: 'fact', file: 'memory.db', heading: `${f.subject} · ${f.attribute}`,
          snippet: `${f.value}${f.tags.length ? ' [' + f.tags.join(', ') + ']' : ''}`,
          score: Math.round((0.4 + 0.5 * cov) * 1000) / 1000, factId: f.id,
          subject: f.subject, attribute: f.attribute, value: f.value, tags: f.tags, via: 'tfidf',
        });
      }
    }
    for (const c of this.hrrCandidates(query, Math.max(8, k)) ) {
      const f = c.fact;
      const cur = scored.find((r) => r.kind === 'fact' && r.factId === f.id);
      if (cur) { cur.score = Math.round((cur.score + 0.12 * c.score) * 1000) / 1000; cur.via += '+hrr'; cur.assocScore = Math.round(c.score * 1000) / 1000; }
      else scored.push({
        kind: 'fact', file: 'memory.db', heading: `${f.subject} · ${f.attribute}`,
        snippet: `${f.value}${f.tags.length ? ' [' + f.tags.join(', ') + ']' : ''}`,
        score: Math.round((0.34 + 0.46 * c.score) * 1000) / 1000, factId: f.id,
        subject: f.subject, attribute: f.attribute, value: f.value, tags: f.tags, via: 'hrr', assocScore: Math.round(c.score * 1000) / 1000, assocReason: c.reason,
      });
    }
    let out = scored.filter((r) => r.score >= 0.05);
    out = this._filterResultKinds(out, opts);
    out.sort((a, b) => b.score - a.score);
    return out.slice(0, k);
  }

  _queryTerms(query) {
    let terms = [];
    try { terms = [...new Set(tokenize(String(query || '')))]; } catch { terms = []; }
    if (!terms.length) {
      const raw = String(query || '').toLowerCase().replace(/ё/g, 'е').match(/[a-zа-я0-9_]{2,}/g) || [];
      terms = [...new Set(raw)];
    }
    return terms.slice(0, 16);
  }

  _filterResultKinds(results, opts = {}) {
    let out = results;
    if (opts.sessionId) out = out.filter((r) => !r.sessionId || r.sessionId === opts.sessionId);
    if (opts.since) out = out.filter((r) => !r.ts || r.ts >= Number(opts.since));
    if (opts.before) out = out.filter((r) => !r.ts || r.ts <= Number(opts.before));
    const kinds = Array.isArray(opts.kinds) ? opts.kinds.map(String) : null;
    if (kinds && kinds.length && !kinds.includes('all')) {
      const allow = new Set();
      for (const k of kinds) {
        if (k === 'facts' || k === 'fact') allow.add('fact');
        else if (k === 'events' || k === 'event') allow.add('event');
        else if (k === 'summaries' || k === 'summary') allow.add('summary');
        else if (k === 'notes' || k === 'note') { allow.add('memory'); allow.add('session'); allow.add('project'); }
        else if (k === 'associations' || k === 'association' || k === 'hrr') allow.add('assoc');
        else if (['memory', 'session', 'project'].includes(k)) allow.add(k);
      }
      out = out.filter((r) => {
        if (kinds.includes('associations') || kinds.includes('association') || kinds.includes('hrr')) {
          if (r.kind === 'fact' && r.assocScore != null) return true;
        }
        if (r.kind === 'fact' && allow.has('fact')) return true;
        if (r.kind === 'event' && allow.has('event')) return true;
        if (r.kind === 'summary' && allow.has('summary')) return true;
        if ((r.kind === 'memory' || r.kind === 'session' || r.kind === 'project') && allow.has(r.kind)) return true;
        return false;
      });
    } else if (opts.kind && opts.kind !== 'all') {
      // обратная совместимость: kind: 'memory' | 'session' | 'project' | 'fact' | 'event' | 'summary'
      const map = { facts: 'fact', fact: 'fact', events: 'event', event: 'event', summaries: 'summary', summary: 'summary' };
      const want = map[opts.kind] || opts.kind;
      out = out.filter((r) => r.kind === want);
    }
    return out;
  }

  _searchSqlite(query, k, opts = {}) {
    if (opts._noRefresh !== true) this._refreshNotesIfStale();
    const terms = this._queryTerms(query);
    if (!terms.length) return [];
    // Короткие термины (wi, fi, io и т.п.) ищем точно, длинные — с префиксом по стему:
    // иначе «wi*» цепляет window, а «fi*» — file.
    const match = terms.map((t) => {
      const safe = t.replace(/"/g, '');
      return safe.length >= 4 ? `"${safe}"*` : `"${safe}"`;
    }).join(' OR ');
    const allowAll = !opts.kinds || !opts.kinds.length || opts.kinds.includes('all');
    const allowFacts = allowAll || opts.kinds.some((x) => ['facts', 'fact', 'associations', 'association', 'hrr'].includes(x));
    const allowEvents = allowAll || opts.kinds.some((x) => ['events', 'event'].includes(x));
    const allowSummaries = allowAll || opts.kinds.some((x) => ['summaries', 'summary'].includes(x));
    const allowNotes = allowAll || opts.kinds.some((x) => ['notes', 'note', 'memory', 'session', 'project'].includes(x));
    const queryStr = ftsNorm(query).toLowerCase();
    const now = Date.now();
    const results = [];
    const freshMult = (ts) => {
      if (!ts) return 1;
      const ageDays = Math.max(0, (now - ts) / 86400000);
      return 1 + 0.15 * Math.exp(-ageDays / 45);
    };
    const coverageOf = (title, body) => {
      const hay = ftsNorm(`${title || ''} ${body || ''}`).toLowerCase();
      let hit = 0;
      for (const t of terms) if (hay.includes(t)) hit++;
      return hit / terms.length;
    };
    const runEntity = (entity, limit) => {
      try {
        return this.db.prepare(
          `SELECT ref, title, body, bm25(memory_fts, 0, 0, 2.5, 1.0) AS rank,
                  snippet(memory_fts, 3, '[', ']', '…', 12) AS snip
           FROM memory_fts WHERE memory_fts MATCH ? AND entity = ? ORDER BY rank LIMIT ?`
        ).all(match, entity, limit);
      } catch { return []; }
    };
    const cleanSnip = (s) => sliceSafe(String(s || '').replace(/\s+/g, ' ').trim(), 360);

    // --- заметки .md (память/сессии/проект)
    if (allowNotes) {
      const rows = runEntity('note', 60);
      const info = new Map();
      for (const r of rows) {
        const c = this.db.prepare('SELECT id, rel, kind, heading, ts FROM chunks WHERE id=?').get(String(r.ref));
        if (c) info.set(String(r.ref), c);
      }
      const enriched = [];
      for (const r of rows) {
        const c = info.get(String(r.ref));
        if (!c) continue;
        const cov = coverageOf(r.title, r.body);
        if (cov < 0.3) continue;
        enriched.push({ r, c, cov, raw: Math.max(0, -Number(r.rank || 0)) });
      }
      const maxRaw = Math.max(0.0000001, ...enriched.map((e) => e.raw));
      for (const { r, c, cov, raw } of enriched) {
        const rel = raw / maxRaw;
        const base = 0.25 + 0.65 * (0.5 * rel + 0.5 * cov);
        const kw = c.kind === 'memory' ? 0.98 : c.kind === 'project' ? 0.95 : c.kind === 'session' ? 0.9 : 0.93;
        const score = Math.min(1.25, base * kw * freshMult(c.ts));
        results.push({
          kind: c.kind, file: c.rel, heading: c.heading, snippet: cleanSnip(r.snip), score: Math.round(score * 1000) / 1000,
          id: String(r.ref), ts: c.ts, via: 'fts',
        });
      }
    }

    // --- события архива
    if (allowEvents) {
      const rows = runEntity('event', 50);
      const infos = new Map();
      for (const r of rows) {
        const ev = this.db.prepare('SELECT * FROM events WHERE id=?').get(Number(r.ref));
        if (ev && !ev.hidden) infos.set(String(r.ref), ev);
      }
      const enriched = [];
      for (const r of rows) {
        const ev = infos.get(String(r.ref));
        if (!ev) continue;
        if (opts.sessionId && ev.session_id !== String(opts.sessionId)) continue;
        if (opts.since && (ev.ts || 0) < Number(opts.since)) continue;
        if (opts.before && (ev.ts || 0) > Number(opts.before)) continue;
        const cov = coverageOf(r.title, r.body);
        if (cov < 0.3) continue;
        let meta = {};
        try { meta = JSON.parse(ev.meta || '{}'); } catch { /* */ }
        enriched.push({ r, ev, meta, cov, raw: Math.max(0, -Number(r.rank || 0)) });
      }
      const maxRaw = Math.max(0.0000001, ...enriched.map((e) => e.raw));
      for (const { r, ev, meta, cov, raw } of enriched) {
        const rel = raw / maxRaw;
        const base = 0.25 + 0.65 * (0.5 * rel + 0.5 * cov);
        const score = Math.min(1.2, base * 0.84 * freshMult(ev.ts));
        results.push({
          kind: 'event', file: ev.session_id || 'archive',
          heading: `событие #${ev.id} · ${eventRoleLabel(ev.kind, meta)}`,
          snippet: cleanSnip(r.snip), score: Math.round(score * 1000) / 1000,
          eventId: ev.id, sessionId: ev.session_id, role: ev.role, eventKind: ev.kind,
          tool: meta.tool || null, ts: ev.ts, via: 'fts',
        });
      }
    }

    // --- факты
    const activeCache = new Map();
    if (allowFacts) {
      const rows = runEntity('fact', 40);
      const enriched = [];
      for (const r of rows) {
        const f = factRow(this.db.prepare('SELECT * FROM facts WHERE id=?').get(Number(r.ref)));
        if (!f || f.status !== 'active') continue;
        const cov = coverageOf(r.title, r.body);
        if (cov < 0.25) continue;
        activeCache.set(f.id, f);
        enriched.push({ r, f, cov, raw: Math.max(0, -Number(r.rank || 0)) });
      }
      const maxRaw = Math.max(0.0000001, ...enriched.map((e) => e.raw));
      for (const { r, f, cov, raw } of enriched) {
        const rel = raw / maxRaw;
        const base = 0.25 + 0.65 * (0.5 * rel + 0.5 * cov);
        // структурированные факты — приоритетный слой: они компактнее и точнее длинных фрагментов
        const score = Math.min(1.3, base * 1.28);
        results.push({
          kind: 'fact', file: 'memory.db', heading: `${f.subject} · ${f.attribute}`,
          snippet: cleanSnip(r.snip) || f.value, score: Math.round(score * 1000) / 1000,
          factId: f.id, subject: f.subject, attribute: f.attribute, value: f.value,
          tags: f.tags, confidence: f.confidence, ts: f.updatedAt, via: 'fts',
        });
      }
    }

    // --- саммари
    if (allowSummaries) {
      const rows = runEntity('summary', 30);
      const enriched = [];
      for (const r of rows) {
        const s = summaryRow(this.db.prepare('SELECT * FROM summaries WHERE id=?').get(Number(r.ref)));
        if (!s) continue;
        if (opts.sessionId && s.sessionId !== String(opts.sessionId)) continue;
        const cov = coverageOf(r.title, r.body);
        if (cov < 0.3) continue;
        enriched.push({ r, s, cov, raw: Math.max(0, -Number(r.rank || 0)) });
      }
      const maxRaw = Math.max(0.0000001, ...enriched.map((e) => e.raw));
      for (const { r, s, cov, raw } of enriched) {
        const rel = raw / maxRaw;
        const base = 0.25 + 0.65 * (0.5 * rel + 0.5 * cov);
        const kw = s.level === 'session' ? 0.94 : s.level === 'topic' ? 0.97 : 0.96;
        const score = Math.min(1.2, base * kw * freshMult(s.updatedAt));
        results.push({
          kind: 'summary', file: s.level === 'session' ? `sessions/${s.sessionId}` : s.level,
          heading: s.title, snippet: cleanSnip(r.snip), score: Math.round(score * 1000) / 1000,
          summaryId: s.id, level: s.level, sessionId: s.sessionId, ts: s.updatedAt, via: 'fts',
        });
      }
    }

    // --- HRR/VSA: ассоциативные кандидаты, проверенные по активным фактам
    if (allowFacts) {
      const cands = this.hrrCandidates(query, Math.max(10, k * 2));
      for (const c of cands) {
        const f = c.fact;
        activeCache.set(f.id, f);
        const existing = results.find((r) => r.kind === 'fact' && r.factId === f.id);
        if (existing) {
          existing.score = Math.round((existing.score + 0.12 * c.score) * 1000) / 1000;
          existing.via = existing.via + '+hrr';
          existing.assocScore = Math.round(c.score * 1000) / 1000;
          existing.assocReason = c.reason;
        } else {
          const score = (0.42 + 0.5 * c.score) * 1.05;
          results.push({
            kind: 'fact', file: 'memory.db', heading: `${f.subject} · ${f.attribute}`,
            snippet: `${f.value}${f.tags.length ? ' [' + f.tags.join(', ') + ']' : ''}`,
            score: Math.round(score * 1000) / 1000, factId: f.id,
            subject: f.subject, attribute: f.attribute, value: f.value, tags: f.tags,
            confidence: f.confidence, ts: f.updatedAt, via: 'hrr',
            assocScore: Math.round(c.score * 1000) / 1000, assocReason: c.reason,
          });
        }
      }
    }

    let out = this._filterResultKinds(results, opts);
    out.sort((a, b) => b.score - a.score);
    return out.slice(0, k);
  }

  /**
   * Гибридный поиск (FTS5 + HRR). Возвращает top-k с полями file/kind/heading/snippet/score
   * (совместимо с прежним API) + factId/eventId/summaryId/via для новых сущностей.
   */
  search(query, k = 5, opts = {}) {
    const n = Math.max(1, Math.min(Number(k) || 5, 50));
    const o = opts && typeof opts === 'object' ? opts : {};
    if (!this.sqlite) return this._fallbackSearch(String(query || ''), n, o);
    try { return this._searchSqlite(String(query || ''), n, o); } catch (e) {
      this.sqliteError = e.message || String(e);
      return [];
    }
  }

  // ---------------------------------------------------------------- семантический слой (embeddings, опционально)

  _embModel() {
    try { return this.embedder ? this.embedder.config().model : ''; } catch { return ''; }
  }

  _embModelCount(model) {
    if (!this.sqlite || !model) return 0;
    try { return this.db.prepare('SELECT COUNT(*) c FROM embeddings WHERE model=?').get(model).c || 0; } catch { return 0; }
  }

  /** Тексты-кандидаты для эмбеддингов: активные факты, чанки заметок, саммари. */
  _embCandidates(model) {
    const out = [];
    const existing = new Map();
    try {
      for (const r of this.db.prepare('SELECT entity, ref, hash FROM embeddings WHERE model=?').all(model)) {
        existing.set(r.entity + ':' + r.ref, r.hash || '');
      }
    } catch { /* нет таблицы */ }
    const pushIf = (entity, ref, text) => {
      const clean = sliceSafe(normSpace(String(text || '')), 2000);
      if (!clean) return;
      const h = hashText(clean);
      if (existing.get(entity + ':' + String(ref)) === h) return;
      out.push({ entity, ref: String(ref), text: clean, hash: h });
    };
    try {
      for (const f of this.db.prepare("SELECT id, subject, attribute, value, tags FROM facts WHERE status='active' ORDER BY id DESC LIMIT 500").all()) {
        let tags = []; try { tags = JSON.parse(f.tags || '[]'); } catch { /* */ }
        pushIf('fact', f.id, `${f.subject} ${f.attribute} ${f.value} ${(tags || []).join(' ')}`);
      }
      for (const c of this.db.prepare('SELECT id, heading, text FROM chunks ORDER BY updated_at DESC LIMIT 2000').all()) {
        pushIf('chunk', c.id, `${c.heading || ''}\n${c.text || ''}`);
      }
      for (const s of this.db.prepare('SELECT id, title, content FROM summaries ORDER BY updated_at DESC LIMIT 500').all()) {
        pushIf('summary', s.id, `${s.title || ''}\n${s.content || ''}`);
      }
    } catch { /* */ }
    return out;
  }

  async _ensureEmbeddingIndexNow(maxItems = 48) {
    if (!this.sqlite || !this.embedder || !this.embedder.available()) return 0;
    const model = this._embModel();
    if (!model) return 0;
    const cands = this._embCandidates(model);
    if (!cands.length) return 0;
    const take = cands.slice(0, Math.max(1, maxItems));
    const vectors = await this.embedder.embed(take.map((c) => c.text));
    if (!Array.isArray(vectors) || vectors.length !== take.length) return 0;
    const ins = this.db.prepare('INSERT OR REPLACE INTO embeddings(entity, ref, model, hash, dim, vec, updated_at) VALUES (?,?,?,?,?,?,?)');
    for (let i = 0; i < take.length; i++) {
      const v = vectors[i] || [];
      const buf = Buffer.from(new Float32Array(v).buffer);
      ins.run(take[i].entity, take[i].ref, model, take[i].hash, v.length, buf, Date.now());
    }
    return take.length;
  }

  /** Доиндексировать до maxItems текстов (сериализовано, чтобы не дублировать вызовы). */
  _ensureEmbeddingIndex(maxItems = 48) {
    const job = () => this._ensureEmbeddingIndexNow(maxItems);
    this._embChain = this._embChain.then(job, job);
    return this._embChain;
  }

  /** Проиндексировать все недостающие эмбеддинги (кнопка/API «Переиндексировать»). */
  async indexEmbeddingsAll({ maxItems = 5000 } = {}) {
    if (!this.sqlite) return { ok: false, indexed: 0, error: 'SQLite-память недоступна' };
    if (!this.embedder) return { ok: false, indexed: 0, error: 'embeddings не настроены' };
    if (!this.embedder.available()) {
      return { ok: false, indexed: 0, error: this.embedder.lastError || 'embeddings выключены в настройках или временно недоступны' };
    }
    let indexed = 0;
    try {
      while (indexed < maxItems) {
        const n = await this._ensureEmbeddingIndex(Math.min(64, maxItems - indexed));
        if (!n) break;
        indexed += n;
      }
      return { ok: true, indexed, total: this._embModelCount(this._embModel()) };
    } catch (e) {
      return { ok: false, indexed, error: e.message || String(e) };
    }
  }

  _vecFromBlob(blob) {
    try {
      const u = new Uint8Array(blob);
      return new Float32Array(u.buffer, u.byteOffset, Math.floor(u.byteLength / 4));
    } catch { return null; }
  }

  /** Семантические кандидаты (косинусная близость) по заметкам, фактам и саммари. */
  async _semanticCandidates(query, k = 5, opts = {}) {
    if (!this.sqlite || !this.embedder || !this.embedder.available()) return [];
    const q = String(query || '').trim();
    if (!q) return [];
    const model = this._embModel();
    if (!model) return [];
    try { await this._ensureEmbeddingIndex(48); } catch { return []; }
    let qvec, rows;
    try {
      qvec = (await this.embedder.embed([q]))[0];
      rows = this.db.prepare('SELECT entity, ref, vec FROM embeddings WHERE model=?').all(model);
    } catch { return []; }
    if (!qvec || !rows.length) return [];
    const scored = [];
    for (const r of rows) {
      const v = this._vecFromBlob(r.vec);
      if (!v || v.length !== qvec.length) continue;
      const sim = cosine(qvec, v);
      if (sim >= 0.25) scored.push({ entity: r.entity, ref: String(r.ref), sim });
    }
    scored.sort((a, b) => b.sim - a.sim);
    const allowAll = !opts.kinds || !opts.kinds.length || opts.kinds.includes('all');
    const allowFacts = allowAll || opts.kinds.some((x) => ['facts', 'fact', 'associations', 'association', 'hrr'].includes(x));
    const allowSummaries = allowAll || opts.kinds.some((x) => ['summaries', 'summary'].includes(x));
    const allowNotes = allowAll || opts.kinds.some((x) => ['notes', 'note', 'memory', 'session', 'project'].includes(x));
    const results = [];
    const now = Date.now();
    const freshMult = (ts) => {
      if (!ts) return 1;
      const ageDays = Math.max(0, (now - ts) / 86400000);
      return 1 + 0.15 * Math.exp(-ageDays / 45);
    };
    const cleanSnip = (s) => sliceSafe(String(s || '').replace(/\s+/g, ' ').trim(), 360);
    for (const s of scored.slice(0, Math.max(40, k * 8))) {
      if (results.length >= k * 3) break;
      const base = 0.3 + 0.55 * s.sim;
      const semSim = Math.round(s.sim * 1000) / 1000;
      if (s.entity === 'fact' && allowFacts) {
        const f = factRow(this.db.prepare('SELECT * FROM facts WHERE id=?').get(Number(s.ref)));
        if (!f || f.status !== 'active') continue;
        results.push({
          kind: 'fact', file: 'memory.db', heading: `${f.subject} · ${f.attribute}`,
          snippet: `${f.value}${f.tags.length ? ' [' + f.tags.join(', ') + ']' : ''}`,
          score: Math.round(Math.min(1.3, base * 1.2) * 1000) / 1000, factId: f.id,
          subject: f.subject, attribute: f.attribute, value: f.value, tags: f.tags,
          confidence: f.confidence, ts: f.updatedAt, via: 'sem', semSim,
        });
      } else if (s.entity === 'chunk' && allowNotes) {
        const c = this.db.prepare('SELECT id, rel, kind, heading, text, ts FROM chunks WHERE id=?').get(s.ref);
        if (!c) continue;
        const kw = c.kind === 'memory' ? 0.98 : c.kind === 'project' ? 0.95 : c.kind === 'session' ? 0.9 : 0.93;
        results.push({
          kind: c.kind, file: c.rel, heading: c.heading, snippet: cleanSnip(c.text),
          score: Math.round(Math.min(1.25, base * kw * freshMult(c.ts)) * 1000) / 1000,
          id: c.id, ts: c.ts, via: 'sem', semSim,
        });
      } else if (s.entity === 'summary' && allowSummaries) {
        const sm = summaryRow(this.db.prepare('SELECT * FROM summaries WHERE id=?').get(Number(s.ref)));
        if (!sm) continue;
        if (opts.sessionId && sm.sessionId !== String(opts.sessionId)) continue;
        results.push({
          kind: 'summary', file: sm.level === 'session' ? `sessions/${sm.sessionId}` : sm.level,
          heading: sm.title, snippet: cleanSnip(sm.content),
          score: Math.round(Math.min(1.2, base * (sm.level === 'topic' ? 0.97 : 0.95) * freshMult(sm.updatedAt)) * 1000) / 1000,
          summaryId: sm.id, level: sm.level, sessionId: sm.sessionId, ts: sm.updatedAt, via: 'sem', semSim,
        });
      }
    }
    return this._filterResultKinds(results, opts);
  }

  // ---------------------------------------------------------------- сторонний векторный движок (опционально)

  _vectorEnabled() {
    try { return !!(this.vectorEngine && typeof this.vectorEngine.isEnabled === 'function' && this.vectorEngine.isEnabled()); } catch { return false; }
  }
  _vectorQueue(job) {
    if (!this.vectorEngine) return;
    this._vectorChain = this._vectorChain.then(async () => {
      if (!this._vectorEnabled()) return;
      try {
        const cfg = this.vectorEngine.config();
        if (cfg.syncWrites === false) return;
      } catch { /* */ }
      await job();
    }).catch(() => {});
  }
  _vectorItemFromFact(f) {
    if (!f || f.status !== 'active') return null;
    return {
      entity: 'fact', ref: String(f.id),
      text: `${f.subject} ${f.attribute}: ${f.value}${f.tags && f.tags.length ? ' [' + f.tags.join(', ') + ']' : ''}`,
      payload: {
        kind: 'fact', file: 'memory.db', heading: `${f.subject} · ${f.attribute}`,
        snippet: sliceSafe(`${f.value}${f.tags && f.tags.length ? ' [' + f.tags.join(', ') + ']' : ''}`, 360),
        ts: Number(f.updatedAt) || 0, entity: 'fact', ref: String(f.id),
      },
    };
  }
  _vectorItemFromChunkRow(c) {
    if (!c || !c.id) return null;
    return {
      entity: 'chunk', ref: String(c.id),
      text: `${c.heading || ''}\n${c.text || ''}`.trim(),
      payload: {
        kind: c.kind || 'note', file: c.rel || 'memory', heading: c.heading || c.rel || '',
        snippet: sliceSafe(String(c.text || '').replace(/\s+/g, ' ').trim(), 360),
        ts: Number(c.ts) || 0, entity: 'chunk', ref: String(c.id),
      },
    };
  }
  _vectorItemFromSummary(sm) {
    if (!sm || !sm.id) return null;
    const file = sm.level === 'session' ? `sessions/${sm.sessionId || ''}` : String(sm.level || 'topic');
    return {
      entity: 'summary', ref: String(sm.id),
      text: `${sm.title || ''}\n${sm.content || ''}`.trim(),
      payload: {
        kind: 'summary', file, heading: sm.title || '', snippet: sliceSafe(String(sm.content || '').replace(/\s+/g, ' ').trim(), 360),
        ts: Number(sm.updatedAt) || 0, entity: 'summary', ref: String(sm.id),
      },
    };
  }
  _vectorItemFor(entity, ref) {
    if (!this.sqlite) return null;
    try {
      if (entity === 'fact') {
        const row = this.db.prepare('SELECT * FROM facts WHERE id=?').get(Number(ref));
        return row ? this._vectorItemFromFact(factRow(row)) : null;
      }
      if (entity === 'summary') {
        const row = this.db.prepare('SELECT * FROM summaries WHERE id=?').get(Number(ref));
        return row ? this._vectorItemFromSummary(summaryRow(row)) : null;
      }
      if (entity === 'chunk') {
        const row = this.db.prepare('SELECT id, rel, kind, heading, text, ts FROM chunks WHERE id=?').get(String(ref));
        return row ? this._vectorItemFromChunkRow(row) : null;
      }
    } catch { /* */ }
    return null;
  }
  _vectorMirrorEntity(entity, ref) {
    if (!this.sqlite || !this._vectorEnabled()) return;
    const item = this._vectorItemFor(entity, ref);
    if (!item) return;
    this._vectorQueue(() => this.vectorEngine.upsert([item]));
  }
  _vectorDeleteEntity(entity, ref) {
    if (!this.sqlite || !this._vectorEnabled()) return;
    const id = this.vectorEngine.pointId(entity, ref);
    this._vectorQueue(() => this.vectorEngine.deletePoints([id]));
  }
  _vectorSyncNoteRels(oldIds, rels) {
    if (!this.sqlite || !this._vectorEnabled()) return;
    const items = [];
    try {
      const q = this.db.prepare('SELECT id, rel, kind, heading, text, ts FROM chunks WHERE rel=?');
      for (const rel of rels || []) {
        for (const row of q.all(rel)) {
          const it = this._vectorItemFromChunkRow(row);
          if (it) items.push(it);
        }
      }
    } catch { /* */ }
    const oldPointIds = (oldIds || []).map((id) => this.vectorEngine.pointId('chunk', id));
    this._vectorQueue(async () => {
      if (oldPointIds.length) {
        try { await this.vectorEngine.deletePoints(oldPointIds); } catch { /* старые точки не критичны */ }
      }
      if (items.length) await this.vectorEngine.upsert(items);
    });
  }

  /** Полная синхронизация локальной памяти во внешний векторный движок (кнопка/API). */
  async syncVectorMemory() {
    if (!this.vectorEngine) return { ok: false, synced: 0, error: 'Внешний векторный движок не настроен' };
    if (!this._vectorEnabled()) return { ok: false, synced: 0, error: 'Внешний векторный движок не включён или не указан адрес' };
    if (!this.sqlite) return { ok: false, synced: 0, error: 'SQLite-память недоступна' };
    try {
      const items = [];
      for (const row of this.db.prepare("SELECT * FROM facts WHERE status='active' ORDER BY id DESC LIMIT 100000").all()) {
        const it = this._vectorItemFromFact(factRow(row));
        if (it) items.push(it);
      }
      for (const row of this.db.prepare('SELECT id, rel, kind, heading, text, ts FROM chunks ORDER BY updated_at DESC LIMIT 100000').all()) {
        const it = this._vectorItemFromChunkRow(row);
        if (it) items.push(it);
      }
      for (const row of this.db.prepare('SELECT * FROM summaries ORDER BY updated_at DESC LIMIT 10000').all()) {
        const it = this._vectorItemFromSummary(summaryRow(row));
        if (it) items.push(it);
      }
      const r = await this.vectorEngine.sync(items);
      return { ok: true, synced: r.synced, total: r.total, items: items.length, status: this.vectorEngine.status() };
    } catch (e) {
      return { ok: false, synced: 0, error: e.message || String(e), status: this.vectorEngine.status() };
    }
  }

  /** Кандидаты из внешнего векторного движка, приведённые к формату результатов памяти. */
  async _externalCandidates(query, k = 5, opts = {}) {
    if (!this._vectorEnabled()) return [];
    let rows = [];
    try {
      const cfg = this.vectorEngine.config();
      if (cfg.useInSearch === false) return [];
      rows = await this.vectorEngine.search(query, Math.max(k * 2, 8), { kinds: opts.kinds });
    } catch { return []; }
    if (!Array.isArray(rows) || !rows.length) return [];
    const cleanSnip = (s) => sliceSafe(String(s || '').replace(/\s+/g, ' ').trim(), 360);
    const out = [];
    for (const row of rows) {
      const p = row && row.payload ? row.payload : {};
      const sim = Math.max(0, Math.min(1, Number(row && row.score) || 0));
      if (sim < 0.18) continue;
      const entity = String(p.entity || '');
      const ref = p.ref != null && p.ref !== '' ? String(p.ref) : '';
      let res = null;
      if (entity === 'fact' && ref && this.sqlite) {
        const lf = this.getFact(Number(ref));
        if (lf && lf.status === 'active') {
          res = {
            kind: 'fact', file: 'memory.db', heading: `${lf.subject} · ${lf.attribute}`,
            snippet: `${lf.value}${lf.tags && lf.tags.length ? ' [' + lf.tags.join(', ') + ']' : ''}`,
            factId: lf.id, subject: lf.subject, attribute: lf.attribute, value: lf.value, tags: lf.tags,
            confidence: lf.confidence, ts: lf.updatedAt,
          };
        }
      } else if (entity === 'summary' && ref && this.sqlite) {
        const sm = this.getSummary(Number(ref));
        if (sm) {
          if (opts.sessionId && sm.sessionId !== String(opts.sessionId)) continue;
          res = {
            kind: 'summary', file: sm.level === 'session' ? `sessions/${sm.sessionId}` : sm.level,
            heading: sm.title, snippet: cleanSnip(sm.content), summaryId: sm.id, level: sm.level,
            sessionId: sm.sessionId, ts: sm.updatedAt,
          };
        }
      } else if (entity === 'chunk' && ref && this.sqlite) {
        const c = this.db.prepare('SELECT id, rel, kind, heading, text, ts FROM chunks WHERE id=?').get(ref);
        if (c) res = { kind: c.kind, file: c.rel, heading: c.heading, snippet: cleanSnip(c.text), id: c.id, ts: c.ts };
      }
      if (!res) {
        // Запись есть только во внешнем движке (или создана другим клиентом) — показываем как есть.
        res = {
          kind: p.kind || 'memory', file: p.file || 'external', heading: p.heading || '',
          snippet: cleanSnip(p.snippet || p.text), ts: Number(p.ts) || undefined,
        };
      }
      res.score = Math.round(Math.min(1.25, 0.3 + 0.55 * sim + (res.kind === 'fact' ? 0.03 : 0)) * 1000) / 1000;
      res.via = 'ext:' + (row.engine || 'vector');
      res.extEngine = row.engine || '';
      res.extId = row.id || '';
      res.extSim = Math.round(sim * 1000) / 1000;
      out.push(res);
      if (out.length >= k * 3) break;
    }
    return this._filterResultKinds(out, opts);
  }

  /**
   * Гибридный поиск: FTS5 + HRR + (если включены embeddings) семантика +
   * (если подключён) сторонний векторный движок. Встроенная память остаётся основной.
   */
  async searchHybrid(query, k = 5, opts = {}) {
    const n = Math.max(1, Math.min(Number(k) || 5, 50));
    const o = opts && typeof opts === 'object' ? { ...opts } : {};
    const minScore = o.minScore !== undefined ? Number(o.minScore) : 0.05;
    delete o.minScore;
    let fts = [];
    try { fts = this.search(query, Math.max(n * 2, n), o); } catch { fts = []; }
    let sem = [];
    try { sem = await this._semanticCandidates(query, n, o); } catch { sem = []; }
    let ext = [];
    if (o.useExternal !== false) {
      try { ext = await this._externalCandidates(query, n, o); } catch { ext = []; }
    }
    const keyOf = (r) => r.kind === 'fact' && r.factId != null ? 'fact:' + r.factId
      : r.kind === 'summary' && r.summaryId != null ? 'summary:' + r.summaryId
        : (r.id ? 'id:' + r.id : (r.kind === 'event' && r.eventId != null ? 'event:' + r.eventId
          : (r.extId ? `ext:${r.extEngine || ''}:${r.extId}` : `${r.kind}:${r.file}:${r.heading || ''}`)));
    const map = new Map();
    for (const r of fts) map.set(keyOf(r), { ...r });
    for (const s of sem) {
      const key = keyOf(s);
      const ex = map.get(key);
      if (ex) {
        const bonus = 0.08 + 0.15 * (Number(s.semSim) || 0);
        ex.score = Math.round(Math.min(1.45, Number(ex.score || 0) + bonus) * 1000) / 1000;
        if (!String(ex.via || '').includes('sem')) ex.via = String(ex.via || 'fts') + '+sem';
        ex.semSim = s.semSim;
      } else {
        map.set(key, s);
      }
    }
    for (const e of ext) {
      const key = keyOf(e);
      const ex = map.get(key);
      if (ex) {
        const bonus = 0.08 + 0.15 * (Number(e.extSim) || 0);
        ex.score = Math.round(Math.min(1.5, Number(ex.score || 0) + bonus) * 1000) / 1000;
        if (!String(ex.via || '').includes('ext')) ex.via = String(ex.via || 'fts') + '+ext';
        ex.extEngine = e.extEngine;
        ex.extId = e.extId;
        ex.extSim = e.extSim;
      } else {
        map.set(key, e);
      }
    }
    const out = [...map.values()].filter((r) => {
      const via = String(r.via || '');
      return Number(r.score) >= minScore || via.includes('sem') || via.includes('ext');
    });
    out.sort((a, b) => (b.score || 0) - (a.score || 0));
    return out.slice(0, n);
  }

  semanticStatus() {
    const emb = this.embedder ? this.embedder.status() : null;
    let indexed = 0;
    if (this.sqlite && emb && emb.model) indexed = this._embModelCount(emb.model);
    let vectorEngine = null;
    try { vectorEngine = this.vectorEngine ? this.vectorEngine.status() : null; } catch { vectorEngine = null; }
    return { embedder: emb, indexed, vectorEngine };
  }

  recall(query, opts = {}) { return this.search(query, opts.k || 8, opts); }

  // ---------------------------------------------------------------- .md notes / session log

  /** Сохранить заметку в .md (MEMORY.md или тематический файл) и обновить индекс. */
  async writeNote({ title, content, tags = [], file = 'MEMORY.md' }) {
    const cleanFile = path.basename(String(file || 'MEMORY.md')).replace(/[\\/:*?"<>|]/g, '_');
    const targetName = cleanFile.endsWith('.md') ? cleanFile : cleanFile + '.md';
    const target = path.join(this.memoryDir, targetName);
    let similar = null;
    try {
      const hits = this.search(String(content).slice(0, 400), 1, { kinds: ['memory'], _noRefresh: true });
      if (hits.length && hits[0].score >= 0.55) {
        similar = { file: hits[0].file, snippet: hits[0].snippet, score: hits[0].score };
      }
    } catch { /* индекс ещё не готов — не критично */ }

    const now = new Date();
    const stamp = now.toISOString().slice(0, 16).replace('T', ' ');
    const noteTags = cleanTags(tags, 6);
    const tagStr = noteTags.length ? ` · теги: ${noteTags.join(', ')}` : '';
    const section = `\n## ${stamp}${tagStr}${title ? ' · ' + title : ''}\n${String(content || '').trim()}\n`;

    let text = '';
    try { text = await fsp.readFile(target, 'utf8'); } catch { text = `# ${targetName.replace('.md', '')}\n`; }
    if (!text.includes('\n## ')) text = text.trimEnd() + '\n';
    await fsp.writeFile(target, text.trimEnd() + '\n' + section, 'utf8');
    if (this.sqlite) { try { this._syncNotesIndex(false); } catch { /* */ } }
    else this.scheduleReindex();
    return { file: path.relative(this.root, target), bytes: Buffer.byteLength(section), similar };
  }

  /** Перезаписать .md-лог сессии и синхронизировать события/саммари в SQLite. */
  async writeSessionLog(session) {
    const file = path.join(this.sessionsDir, `${session.id}.md`);
    const lines = [
      `# Сессия: ${session.title || session.id}`,
      ``,
      `ID: \`${session.id}\` · Создана: ${new Date(session.createdAt).toLocaleString('ru-RU')} · Сообщений: ${session.messages.length}`,
      ``,
    ];
    if (session.compression && session.compression.summary) {
      lines.push(
        `## Сжатое саммари ранней истории (${session.compression.coveredCount} сообщений)`,
        ``,
        session.compression.summary,
        ``,
      );
    }
    for (const m of session.messages) {
      if (m.hidden) continue;
      const t = new Date(m.ts || Date.now()).toLocaleTimeString('ru-RU');
      if (m.role === 'user') {
        lines.push(`## [${t}] Пользователь`, ``, m.content, ``);
        if (Array.isArray(m.attachments) && m.attachments.length) {
          lines.push(`Вложения: ${m.attachments.map((a) => `\`${a.name}\` (${a.size || 0} байт)`).join(', ')}`, ``);
        }
      } else if (m.role === 'assistant') {
        lines.push(`## [${t}] Ассистент`, ``);
        if (m.toolCalls && m.toolCalls.length) {
          const names = m.toolCalls.map((tc) => `\`${tc.name}\``).join(', ');
          lines.push(`_Выполнено: ${names}_`, ``);
        }
        if (m.content) lines.push(m.content, ``);
      }
    }
    await fsp.writeFile(file, lines.join('\n'), 'utf8');
    if (this.sqlite) {
      try { this._syncSessionEvents(session); } catch { /* архив не критичен */ }
      try { this._syncNotesIndex(false); } catch { /* */ }
      try { if (session.messages && session.messages.length) this.refreshSessionSummary(session); } catch { /* */ }
    } else this.scheduleReindex();
  }

  /** Удалить сессию из памяти: .md-лог, события и саммари (факты остаются как долговременные). */
  async deleteSessionLog(id) {
    try { await fsp.unlink(path.join(this.sessionsDir, `${id}.md`)); } catch { /* */ }
    if (this.sqlite) {
      try {
        const old = this.db.prepare('SELECT id FROM events WHERE session_id=?').all(String(id));
        for (const r of old) this._ftsUnindex('event', r.id);
        this.db.prepare('DELETE FROM events WHERE session_id=?').run(String(id));
        const sums = this.db.prepare('SELECT id FROM summaries WHERE session_id=?').all(String(id));
        for (const r of sums) this._ftsUnindex('summary', r.id);
        this.db.prepare('DELETE FROM summaries WHERE session_id=?').run(String(id));
        this._syncNotesIndex(false);
      } catch { /* */ }
    } else this.scheduleReindex();
  }

  // ---------------------------------------------------------------- fallback (Node без SQLite)

  _loadFallback() {
    try {
      const loaded = JSON.parse(fs.readFileSync(this.fallbackFile, 'utf8'));
      if (loaded && Array.isArray(loaded.facts)) this._fallback = loaded;
    } catch { /* новый */ }
    if (!Array.isArray(this._fallback.facts)) this._fallback.facts = [];
    if (!Array.isArray(this._fallback.summaries)) this._fallback.summaries = [];
    if (!this._fallback.nextFactId) this._fallback.nextFactId = this._fallback.facts.reduce((m, f) => Math.max(m, f.id || 0), 0) + 1;
    if (!this._fallback.nextSummaryId) this._fallback.nextSummaryId = this._fallback.summaries.reduce((m, s) => Math.max(m, s.id || 0), 0) + 1;
  }

  _saveFallback() {
    try {
      fs.mkdirSync(path.dirname(this.fallbackFile), { recursive: true });
      fs.writeFileSync(this.fallbackFile, JSON.stringify(this._fallback, null, 2), 'utf8');
    } catch { /* */ }
  }

  _fallbackUpsertFact({ subject, attribute, value, tags, confidence, source, sessionId, sourceEventId, reason, retract, now }) {
    const list = this._fallback.facts;
    const active = list.find((f) => f.status === 'active'
      && f.subject.toLowerCase() === subject.toLowerCase() && f.attribute.toLowerCase() === attribute.toLowerCase());
    if (retract) {
      if (!active) return { action: 'not_found', fact: null, previous: null };
      active.status = 'retracted'; active.validTo = now; active.updatedAt = now; active.reason = reason || active.reason;
      this._saveFallback(); this._rebuildHrr();
      return { action: 'retracted', fact: { ...active }, previous: { ...active } };
    }
    if (active && normSpace(active.value).toLowerCase() === normSpace(value).toLowerCase()) {
      if (tags.length) active.tags = tags;
      active.confidence = Math.max(active.confidence || 0, confidence);
      active.updatedAt = now;
      this._saveFallback(); this._rebuildHrr();
      return { action: 'unchanged', fact: { ...active }, previous: null };
    }
    if (active) {
      active.status = 'superseded'; active.validTo = now; active.updatedAt = now;
    }
    const id = this._fallback.nextFactId++;
    const fact = {
      id, subject, attribute, value, tags, confidence, status: 'active',
      validFrom: now, validTo: null, supersededBy: null, source, sourceEventId,
      sessionId, reason, createdAt: now, updatedAt: now,
    };
    if (active) active.supersededBy = id;
    list.push(fact);
    this._saveFallback(); this._rebuildHrr();
    return { action: active ? 'superseded' : 'added', fact: { ...fact }, previous: active ? { ...active } : null };
  }

  // ---------------------------------------------------------------- overview / stats

  overview() {
    return {
      ...this.stats(),
      activeFactList: this.listFacts({ limit: 40, status: 'active' }),
      summaryList: this.listSummaries({ limit: 30 }),
    };
  }

  stats() {
    if (!this.sqlite) {
      const active = this._fallback.facts.filter((f) => f.status === 'active').length;
      return {
        mode: 'tfidf-fallback', sqlite: false, files: this.fileCount || 0, chunks: this.chunkCount || 0,
        events: 0, facts: this._fallback.facts.length, activeFacts: active, summaries: this._fallback.summaries.length,
        hrr: this.hrr.stats(), embeddings: this.semanticStatus(), memoryDir: path.relative(this.root, this.memoryDir),
        sessionsDir: path.relative(this.root, this.sessionsDir),
        note: this.sqliteError ? `SQLite недоступен: ${this.sqliteError}` : 'нужен Node 22.5+ для структурированной памяти',
      };
    }
    let events = 0, facts = 0, activeFacts = 0, summaries = 0, chunks = 0, sources = 0;
    try {
      events = this.db.prepare('SELECT COUNT(*) c FROM events').get().c;
      const f = this.db.prepare("SELECT COUNT(*) total, SUM(CASE WHEN status='active' THEN 1 ELSE 0 END) active FROM facts").get();
      facts = f.total || 0; activeFacts = f.active || 0;
      summaries = this.db.prepare('SELECT COUNT(*) c FROM summaries').get().c;
      chunks = this.db.prepare('SELECT COUNT(*) c FROM chunks').get().c;
      sources = this.db.prepare('SELECT COUNT(*) c FROM sources').get().c;
    } catch { /* */ }
    this.chunkCount = chunks; this.fileCount = sources;
    return {
      mode: 'sqlite-fts5+hrr', sqlite: true, files: sources, chunks, events, facts, activeFacts, summaries,
      hrr: this.hrr.stats(), embeddings: this.semanticStatus(), db: path.relative(this.root, this.dbFile),
      memoryDir: path.relative(this.root, this.memoryDir), sessionsDir: path.relative(this.root, this.sessionsDir),
    };
  }
}

module.exports = { Memory, chunkMarkdown };
