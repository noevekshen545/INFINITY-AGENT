'use strict';
/**
 * Экспериментальное улучшение памяти INFINITY-AGENT (включается settings.memoryExperimental).
 * Всё аддитивно: при выключенном переключателе существующая память и поиск не меняются.
 *
 * Возможности:
 *  - улучшенная сборка автоконтекста: важность/доступ/свежесть/доверие источника,
 *    дедупликация и MMR-разнообразие, бюджет символов, ссылки-источники;
 *  - метаданные памяти (importance/access_count/last_accessed/expires/scope/source_trust);
 *  - обнаружение возможных конфликтов фактов;
 *  - фоновая консолидация: авто-темы по субъектам, архивация просроченных, отчёт о дублях;
 *  - эпизодический handoff между сессиями (краткая сводка прошлого опыта);
 *  - история фактов на указанную дату (as_of);
 *  - обратная связь пользователя по воспоминаниям.
 */
const crypto = require('crypto');

const TRUST = { user: 1.15, curator: 1.06, reflection: 1.0, assistant: 0.92, tool: 0.86, web: 0.62 };
const STOP = new Set(['и', 'в', 'во', 'не', 'на', 'что', 'он', 'она', 'это', 'как', 'к', 'по', 'из', 'у', 'за', 'для', 'с', 'со', 'о', 'об', 'от', 'до', 'а', 'но', 'или', 'же', 'бы', 'ли', 'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'is', 'are']);

function words(s) {
  return String(s || '').toLowerCase().replace(/[^\p{L}\p{N}_-]+/gu, ' ').split(/\s+/).filter((w) => w.length >= 2 && !STOP.has(w));
}
function termsSet(s) { return new Set(words(s)); }
function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}
function hashKey(s) { return crypto.createHash('sha1').update(String(s || '')).digest('hex').slice(0, 16); }
function itemKey(r) {
  if (!r) return '';
  if (r.kind === 'fact') return 'fact:' + (r.factId ?? r.id ?? '');
  if (r.kind === 'summary') return 'summary:' + (r.summaryId ?? r.id ?? '');
  if (r.kind === 'event') return 'event:' + (r.eventId ?? r.id ?? '');
  return `${r.kind || 'note'}:${r.file || ''}:${r.heading || r.id || ''}`;
}
function itemText(r) {
  if (!r) return '';
  if (r.kind === 'fact') return `${r.subject || ''} ${r.attribute || ''} ${r.value || ''}`;
  return `${r.title || r.heading || ''} ${r.snippet || r.value || ''}`;
}
function itemTs(r) {
  return Number(r && (r.ts || r.updatedAt || r.createdAt)) || 0;
}
function trustOfSource(src) {
  const s = String(src || '').toLowerCase();
  if (TRUST[s]) return TRUST[s];
  if (/web|http|url|browser/.test(s)) return TRUST.web;
  if (/user/.test(s)) return TRUST.user;
  if (/curator/.test(s)) return TRUST.curator;
  if (/reflect/.test(s)) return TRUST.reflection;
  if (/tool/.test(s)) return TRUST.tool;
  return 0.9;
}

class MemoryEnhancer {
  constructor({ memory, getSettings = () => ({}) } = {}) {
    this.memory = memory;
    this.getSettings = typeof getSettings === 'function' ? getSettings : () => ({});
    this._schemaReady = false;
  }

  enabled() {
    try { const st = this.getSettings() || {}; return st.memoryExperimental === true; } catch { return false; }
  }

  _db() {
    const m = this.memory;
    if (!m || !m.sqlite || !m.db) return null;
    if (!this._schemaReady) {
      try {
        m.db.exec(`CREATE TABLE IF NOT EXISTS memory_meta (
          entity TEXT NOT NULL, ref TEXT NOT NULL,
          importance REAL DEFAULT 0.5, access_count INTEGER DEFAULT 0, last_accessed_at INTEGER,
          expires_at INTEGER, scope TEXT, source_trust REAL, updated_at INTEGER,
          PRIMARY KEY (entity, ref)
        );
        CREATE TABLE IF NOT EXISTS memory_feedback (
          id INTEGER PRIMARY KEY AUTOINCREMENT, entity TEXT, ref TEXT, helpful INTEGER, note TEXT, ts INTEGER
        );`);
      } catch { /* */ }
      this._schemaReady = true;
    }
    return m.db;
  }

  _metaGet(entity, ref) {
    const db = this._db();
    if (!db) return null;
    try { return db.prepare('SELECT * FROM memory_meta WHERE entity=? AND ref=?').get(String(entity), String(ref)) || null; } catch { return null; }
  }

  _metaUpsert(entity, ref, patch = {}) {
    const db = this._db();
    if (!db) return;
    const cur = this._metaGet(entity, ref) || { importance: 0.5, access_count: 0, last_accessed_at: null, expires_at: null, scope: null, source_trust: null };
    const next = {
      importance: patch.importance !== undefined ? Number(patch.importance) : cur.importance,
      access_count: patch.access_count !== undefined ? Number(patch.access_count) : cur.access_count,
      last_accessed_at: patch.last_accessed_at !== undefined ? patch.last_accessed_at : cur.last_accessed_at,
      expires_at: patch.expires_at !== undefined ? patch.expires_at : cur.expires_at,
      scope: patch.scope !== undefined ? patch.scope : cur.scope,
      source_trust: patch.source_trust !== undefined ? patch.source_trust : cur.source_trust,
    };
    try {
      db.prepare(`INSERT INTO memory_meta(entity, ref, importance, access_count, last_accessed_at, expires_at, scope, source_trust, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?)
        ON CONFLICT(entity, ref) DO UPDATE SET importance=excluded.importance, access_count=excluded.access_count,
          last_accessed_at=excluded.last_accessed_at, expires_at=excluded.expires_at, scope=excluded.scope,
          source_trust=excluded.source_trust, updated_at=excluded.updated_at`)
        .run(String(entity), String(ref), next.importance, Math.max(0, Math.round(next.access_count)), next.last_accessed_at, next.expires_at, next.scope, next.source_trust, Date.now());
    } catch { /* */ }
  }

  _entityOf(r) {
    if (!r) return { entity: '', ref: '' };
    if (r.kind === 'fact') return { entity: 'fact', ref: String(r.factId ?? r.id ?? '') };
    if (r.kind === 'summary') return { entity: 'summary', ref: String(r.summaryId ?? r.id ?? '') };
    if (r.kind === 'event') return { entity: 'event', ref: String(r.eventId ?? r.id ?? '') };
    return { entity: 'note', ref: String(r.id || `${r.file || ''}#${r.heading || ''}`) };
  }

  setMetaForItem(r, patch = {}) {
    if (!this.enabled() || !r) return;
    const { entity, ref } = this._entityOf(r);
    if (!entity || !ref) return;
    this._metaUpsert(entity, ref, patch);
  }

  setImportanceForFact(factId, importance, { scope = null, expiresAt = null } = {}) {
    if (!this.enabled() || factId === undefined || factId === null) return;
    this._metaUpsert('fact', String(factId), {
      importance: Math.max(0, Math.min(1, Number(importance) || 0)),
      scope: scope || null,
      expires_at: expiresAt || null,
    });
  }

  touch(results = []) {
    if (!this.enabled() || !Array.isArray(results) || !results.length) return;
    const now = Date.now();
    for (const r of results) {
      const { entity, ref } = this._entityOf(r);
      if (!entity || !ref) continue;
      const cur = this._metaGet(entity, ref);
      const imp = Math.min(1, (cur ? Number(cur.importance) || 0.5 : 0.5) + 0.02);
      this._metaUpsert(entity, ref, { access_count: (cur ? Number(cur.access_count) || 0 : 0) + 1, last_accessed_at: now, importance: imp });
    }
  }

  _scoreItem(r, now, queryTerms, accessMap) {
    const base = Number(r && r.score) || 0;
    let score = base;
    const ts = itemTs(r);
    const ageDays = ts ? Math.max(0, (now - ts) / 86400000) : 0;
    score += 0.06 * Math.exp(-ageDays / 30); // мягкий бонус свежести
    let source = r.source || (r.kind === 'fact' ? 'reflection' : '');
    let trust = trustOfSource(source);
    let confidence = 1;
    if (r.kind === 'fact') {
      confidence = Math.max(0.2, Math.min(1, Number(r.confidence) || 0.8));
      score += (confidence - 0.7) * 0.12;
    }
    const { entity, ref } = this._entityOf(r);
    const meta = accessMap && accessMap.get(entity + ':' + ref) || null;
    if (meta) {
      const imp = Math.max(0, Math.min(1, Number(meta.importance) || 0.5));
      score += (imp - 0.5) * 0.18;
      const acc = Math.min(20, Number(meta.access_count) || 0);
      score += Math.min(0.12, acc * 0.008);
      if (meta.source_trust) trust = Math.max(0.4, Math.min(1.2, Number(meta.source_trust)));
      if (meta.expires_at && Number(meta.expires_at) < now) score -= 0.35;
    }
    score *= trust;
    const qText = words(queryTerms.queryWords || '');
    const itText = words(itemText(r));
    if (qText.length && itText.length) {
      const itSet = new Set(itText);
      let hit = 0;
      for (const w of qText) if (itSet.has(w) || itText.some((x) => x.startsWith(w) || w.startsWith(x))) hit++;
      if (hit) score += Math.min(0.12, hit * 0.02);
    }
    return { score: Math.round(Math.max(0, score) * 1000) / 1000, trust, confidence, ageDays };
  }

  _loadAccessMap() {
    const map = new Map();
    const db = this._db();
    if (!db) return map;
    try {
      for (const r of db.prepare('SELECT * FROM memory_meta').all()) map.set(`${r.entity}:${r.ref}`, r);
    } catch { /* */ }
    return map;
  }

  detectConflicts(facts = []) {
    const active = facts.filter((f) => f && f.status !== 'retracted' && f.status !== 'superseded');
    const bySubj = new Map();
    for (const f of active) {
      const s = String(f.subject || '').trim().toLowerCase();
      if (!s) continue;
      if (!bySubj.has(s)) bySubj.set(s, []);
      bySubj.get(s).push(f);
    }
    const conflicts = [];
    for (const [, list] of bySubj) {
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          const a = list[i], b = list[j];
          const aa = String(a.attribute || '').toLowerCase().replace(/ё/g, 'е');
          const ba = String(b.attribute || '').toLowerCase().replace(/ё/g, 'е');
          if (!aa || !ba) continue;
          const sameAttr = aa === ba || aa.includes(ba) || ba.includes(aa);
          if (!sameAttr) continue;
          const av = String(a.value || '').trim().toLowerCase();
          const bv = String(b.value || '').trim().toLowerCase();
          if (!av || !bv || av === bv) continue;
          // Взаимоисключающие значения (напр. «любит X» / «не любит X»)
          const hasNeg = (s) => /(^|[\s,;:])не(?=[\s,;:]|$)/.test(s);
          const stripNeg = (s) => s.replace(/(^|[\s,;:])не(?=[\s,;:]|$)/g, '$1').replace(/\s+/g, ' ').trim();
          const neg = (x, y) => stripNeg(x) === stripNeg(y) && (hasNeg(x) !== hasNeg(y));
          if (neg(av, bv)) {
            conflicts.push({ subject: a.subject, attributeA: a.attribute, valueA: a.value, factIdA: a.id, attributeB: b.attribute, valueB: b.value, factIdB: b.id, reason: 'противоречащие значения' });
          }
        }
      }
    }
    return conflicts.slice(0, 20);
  }

  async buildContext(query, { k = 6, budgetChars = 2600, sessionId = null, workspace = null } = {}) {
    if (!this.enabled()) return { enabled: false, items: [], text: '', warnings: [] };
    const memory = this.memory;
    if (!memory) return { enabled: true, items: [], text: '', warnings: [] };
    let raw = [];
    try {
      raw = typeof memory.searchHybrid === 'function'
        ? await memory.searchHybrid(query, Math.max(k * 2, 10), { minScore: 0.03 })
        : memory.search(query, Math.max(k * 2, 10));
    } catch { raw = []; }
    raw = Array.isArray(raw) ? raw : [];
    const now = Date.now();
    const accessMap = this._loadAccessMap();
    const queryWords = words(query).join(' ');
    const scored = [];
    const seenKeys = new Set();
    for (const r of raw) {
      if (!r) continue;
      const key = itemKey(r);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const sc = this._scoreItem(r, now, { queryWords }, accessMap);
      scored.push({ item: r, score: sc.score, trust: sc.trust, confidence: sc.confidence, key, terms: termsSet(itemText(r)) });
    }
    scored.sort((a, b) => b.score - a.score);

    // Дедупликация по смыслу (Jaccard) + MMR-разнообразие
    const picked = [];
    const maxText = budgetChars;
    let used = 0;
    for (const cand of scored) {
      if (picked.length >= k) break;
      let maxSim = 0;
      for (const p of picked) maxSim = Math.max(maxSim, jaccard(cand.terms, p.terms));
      if (maxSim >= 0.78) continue;
      const mmr = cand.score - 0.12 * maxSim;
      if (mmr < 0.02 && picked.length > 0) continue;
      const snippet = String(cand.item.snippet || cand.item.value || '').replace(/\s+/g, ' ').trim().slice(0, 520);
      const line = this._formatItem(cand.item, snippet);
      if (used + line.length > maxText && picked.length > 0) continue;
      used += line.length + 1;
      picked.push({ ...cand, mmr, line });
    }
    const items = picked.map((p) => ({ ...p.item, _enhanced: true, score: p.score, _reason: `score=${p.score}, trust=${p.trust}` }));
    let text = '';
    if (items.length) {
      text = '## Воспоминания (улучшенная память, экспериментально)\n' +
        picked.map((p, i) => `${i + 1}. ${p.line}`).join('\n') +
        '\n\nИспользуй только релевантные воспоминания; при сомнениях проверяй источник.';
    }
    // Конфликты среди фактов, связанных с запросом
    let warnings = [];
    try {
      const facts = memory.listFacts ? memory.listFacts({ status: 'active', limit: 300 }) : [];
      const qTerms = termsSet(query);
      const relevantIds = new Set(items.filter((x) => x.kind === 'fact').map((x) => x.factId ?? x.id));
      const relevantSubjects = new Set(facts.filter((f) => relevantIds.has(f.id)).map((f) => String(f.subject || '').toLowerCase()));
      const conflicts = this.detectConflicts(facts.filter((f) => relevantSubjects.has(String(f.subject || '').toLowerCase()) || jaccard(termsSet(itemText({ subject: f.subject, attribute: f.attribute, value: f.value })), qTerms) > 0.2));
      if (conflicts.length) {
        warnings = conflicts.map((c) => `Возможный конфликт памяти: ${c.subject} · ${c.attributeA}=${c.valueA} / ${c.attributeB}=${c.valueB}`);
        text += '\n\n## Предупреждение о противоречиях памяти\n' + warnings.map((w) => '- ' + w).join('\n');
      }
    } catch { /* */ }
    if (items.length) {
      try { this.touch(items); } catch { /* */ }
    }
    return { enabled: true, items, text, warnings, tokensEstimate: Math.ceil(text.length / 4) };
  }

  _formatItem(r, snippet) {
    if (r.kind === 'fact') return `[факт #${r.factId ?? r.id ?? ''}: ${r.subject || ''} · ${r.attribute || ''}] = ${r.value || ''}${r.tags && r.tags.length ? ' · теги: ' + r.tags.join(', ') : ''} (score=${r.score || ''}${r.source ? ', источник: ' + r.source : ''})`;
    if (r.kind === 'summary') return `[саммари · ${r.level || 'topic'}: ${r.title || r.heading || ''}] ${snippet}`;
    if (r.kind === 'event') return `[событие #${r.eventId ?? r.id ?? ''}${r.tool ? ' · ' + r.tool : ''}] ${snippet}`;
    return `[${r.kind || 'память'} · ${r.file || ''}${r.heading ? ' · ' + r.heading : ''}] ${snippet}`;
  }

  async consolidate({ limit = 200 } = {}) {
    if (!this.enabled()) return { ok: false, error: 'Улучшенная память выключена' };
    const memory = this.memory;
    if (!memory) return { ok: false, error: 'Память недоступна' };
    const now = Date.now();
    const facts = memory.listFacts ? memory.listFacts({ status: 'active', limit: Math.max(50, Math.min(1000, limit)) }) : [];
    const metaMap = this._loadAccessMap();
    let archived = 0;
    for (const f of facts) {
      const meta = metaMap.get('fact:' + f.id);
      if (meta && meta.expires_at && Number(meta.expires_at) < now) {
        try {
          memory.upsertFact({ subject: f.subject, attribute: f.attribute, value: f.value, retract: true, reason: 'истёк срок хранения (улучшенная память)', source: 'curator' });
          archived++;
        } catch { /* */ }
      }
    }
    // Детерминированные авто-темы по субъектам с 2+ фактами
    const bySubj = new Map();
    for (const f of facts) {
      const s = String(f.subject || '').trim();
      if (!s) continue;
      if (!bySubj.has(s)) bySubj.set(s, []);
      bySubj.get(s).push(f);
    }
    const topics = [];
    for (const [subject, list] of bySubj) {
      if (list.length < 2) continue;
      const key = 'topic:auto:' + hashKey(subject.toLowerCase());
      const sorted = [...list].sort((a, b) => (b.confidence || 0) - (a.confidence || 0) || (b.updated_at || 0) - (a.updated_at || 0)).slice(0, 30);
      const content = sorted.map((f) => `- ${f.attribute}: ${f.value}${f.confidence ? ` (уверенность ${f.confidence})` : ''}`).join('\n');
      const title = `Автосводка: ${subject}`;
      try {
        const res = memory.saveSummary({ level: 'topic', key, title, content, source: 'enhancer', meta: { auto: true, subject } });
        topics.push({ subject, key, action: res && res.action || 'saved', facts: sorted.length });
      } catch { /* */ }
    }
    const conflicts = this.detectConflicts(facts);
    return { ok: true, at: now, facts: facts.length, archived, topics, conflicts, report: `Фактов: ${facts.length}, архивировано просроченных: ${archived}, авто-тем: ${topics.length}, конфликтов: ${conflicts.length}` };
  }

  async buildHandoff({ session = null, workspace = null, limit = 3 } = {}) {
    if (!this.enabled() || !this.memory) return { enabled: false, text: '' };
    const parts = [];
    try {
      const sums = this.memory.listSummaries ? this.memory.listSummaries({ level: 'session', limit, order: 'desc' }) : [];
      const topics = this.memory.listSummaries ? this.memory.listSummaries({ level: 'topic', limit: 2, order: 'desc' }) : [];
      const recent = [...sums, ...topics].filter((s) => s && s.content && (!session || s.session_id !== session.id)).slice(0, 4);
      if (recent.length) {
        parts.push('## Краткая сводка прошлых сессий (память)\n' + recent.map((s) => `- ${s.title || s.key || 'сессия'}: ${String(s.content).replace(/\s+/g, ' ').slice(0, 420)}`).join('\n'));
      }
      const facts = this.memory.listFacts ? this.memory.listFacts({ subject: 'Пользователь', limit: 6, status: 'active' }) : [];
      if (facts.length) parts.push('## Устойчивые предпочтения пользователя\n' + facts.map((f) => `- ${f.attribute}: ${f.value}`).join('\n'));
    } catch { /* */ }
    const text = parts.join('\n\n').slice(0, 1800);
    return { enabled: true, text };
  }

  history({ subject, attribute = null, asOf = null } = {}) {
    const memory = this.memory;
    if (!memory || typeof memory.factHistory !== 'function') return [];
    const rows = memory.factHistory(subject, attribute) || [];
    if (!asOf) return rows;
    const t = Number(asOf);
    return rows.filter((f) => {
      const from = Number(f.valid_from || f.created_at || 0);
      const to = Number(f.valid_to || 0);
      return from <= t && (!to || to > t);
    }).map((f) => ({
      ...f,
      historicalActive: f.status === 'active' || ((!f.valid_to || Number(f.valid_to) > t) && Number(f.valid_from || f.created_at || 0) <= t),
    }));
  }

  recordFeedback({ entity, ref, helpful, note = '' } = {}) {
    if (!this.enabled()) return { ok: false, error: 'Улучшенная память выключена' };
    const db = this._db();
    if (!db) return { ok: false, error: 'SQLite-память недоступна' };
    try {
      db.prepare('INSERT INTO memory_feedback(entity, ref, helpful, note, ts) VALUES (?,?,?,?,?)')
        .run(String(entity || ''), String(ref || ''), helpful ? 1 : 0, String(note || '').slice(0, 500), Date.now());
      if (helpful) {
        const cur = this._metaGet(String(entity || ''), String(ref || ''));
        this._metaUpsert(String(entity || ''), String(ref || ''), { importance: Math.min(1, (cur ? Number(cur.importance) || 0.5 : 0.5) + 0.08) });
      }
      return { ok: true };
    } catch (e) { return { ok: false, error: e.message || String(e) }; }
  }

  status() {
    const db = this._db();
    let metaCount = 0, feedback = 0, important = 0;
    if (db) {
      try { metaCount = db.prepare('SELECT COUNT(*) c FROM memory_meta').get().c || 0; } catch { /* */ }
      try { feedback = db.prepare('SELECT COUNT(*) c FROM memory_feedback').get().c || 0; } catch { /* */ }
      try { important = db.prepare('SELECT COUNT(*) c FROM memory_meta WHERE importance >= 0.7').get().c || 0; } catch { /* */ }
    }
    return { enabled: this.enabled(), metaCount, important, feedback, modes: ['ранжирование', 'дедупликация', 'бюджет контекста', 'жизненный цикл', 'консолидация', 'handoff', 'источники', 'конфликты', 'as_of'] };
  }
}

module.exports = { MemoryEnhancer, TRUST, trustOfSource, jaccard, words };
