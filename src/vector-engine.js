'use strict';
/**
 * Сторонние векторные движки для памяти INFINITY-AGENT (опционально).
 *
 * Встроенная память (SQLite FTS5 + HRR + локальные embeddings) остаётся основной и работает
 * всегда. Если пользователь подключил внешний сервис, он используется дополнительно:
 *  - поиск: результаты внешнего движка объединяются с локальными (searchHybrid);
 *  - запись: новые/изменённые факты, заметки (чанки) и саммари зеркалируются во внешний сервис;
 *  - кнопка «Синхронизировать» загружает всю локальную память во внешний движок.
 *
 * Поддерживаются Qdrant, Chroma, Weaviate, Pinecone и произвольный HTTP-сервис (протокол INFINITY-AGENT Vector HTTP).
 * Векторы для запросов/записи берутся из Embedder (OpenAI-совместимый /v1/embeddings). Chroma/Weaviate/
 * custom умеют работать и без эмбеддера (текстовый запрос), если сервис сам умеет векторизовать текст.
 */
const crypto = require('crypto');
const { sanitizeSurrogates, sliceSafe } = require('./textsafe');

const VECTOR_ENGINE_TYPES = ['qdrant', 'chroma', 'weaviate', 'pinecone', 'custom'];
const DEFAULT_VECTOR_ENGINE = {
  enabled: false,
  type: 'qdrant',
  baseUrl: '',
  apiKey: '',
  collection: 'ferst_memory',
  apiPath: '',
  namespace: '',
  syncWrites: true,
  useInSearch: true,
  timeoutMs: 15000,
  upsertPath: '/upsert',
  searchPath: '/search',
  deletePath: '/delete',
};

function trimStr(v, max = 500) {
  return String(v == null ? '' : v).trim().slice(0, max);
}
function clampNum(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}
function normPath(p, fallback) {
  let s = trimStr(p, 300) || fallback;
  if (!s) return '';
  if (!s.startsWith('/')) s = '/' + s;
  return s.replace(/\/+$/, '') || '/';
}
function normalizeVectorEngineConfig(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const type = VECTOR_ENGINE_TYPES.includes(String(r.type || '').toLowerCase()) ? String(r.type).toLowerCase() : 'qdrant';
  const defaultCollection = type === 'weaviate' ? 'FerstMemory' : (type === 'pinecone' ? 'ferst-memory' : 'ferst_memory');
  let baseUrl = trimStr(r.baseUrl, 500).replace(/\/+$/, '');
  if (baseUrl && !/^https?:\/\//i.test(baseUrl)) baseUrl = 'http://' + baseUrl.replace(/^\/+/, '');
  return {
    enabled: r.enabled === true,
    type,
    baseUrl,
    apiKey: trimStr(r.apiKey, 1200),
    collection: trimStr(r.collection, 120) || defaultCollection,
    apiPath: trimStr(r.apiPath, 200),
    namespace: trimStr(r.namespace, 120),
    syncWrites: r.syncWrites !== false,
    useInSearch: r.useInSearch !== false,
    timeoutMs: Math.round(clampNum(r.timeoutMs === undefined || r.timeoutMs === '' ? 15000 : r.timeoutMs, 2000, 120000, 15000)),
    upsertPath: normPath(r.upsertPath, '/upsert'),
    searchPath: normPath(r.searchPath, '/search'),
    deletePath: normPath(r.deletePath, '/delete'),
  };
}
function publicVectorEngineConfig(raw) {
  const c = normalizeVectorEngineConfig(raw);
  return {
    ...c,
    apiKey: '',
    hasApiKey: !!c.apiKey,
    apiKeyHint: c.apiKey ? '••••' + c.apiKey.slice(-4) : '',
  };
}
/** Слияние настроек: пустой apiKey сохраняет прежний ключ, clearApiKey:true — очищает; частичные поля сохраняются. */
function mergeVectorEngineConfig(incoming, prev) {
  const p = normalizeVectorEngineConfig(prev);
  const r = incoming && typeof incoming === 'object' ? incoming : {};
  let apiKey = p.apiKey;
  if (String(r.apiKey || '').trim()) apiKey = String(r.apiKey).trim();
  else if (r.clearApiKey === true) apiKey = '';
  const merged = { ...p, ...r, apiKey };
  delete merged.clearApiKey;
  return normalizeVectorEngineConfig(merged);
}

function pointId(profileId, entity, ref) {
  const h = crypto.createHash('sha256').update(`ferst:${profileId || ''}:${entity || ''}:${String(ref == null ? '' : ref)}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}
function weaviateClass(collection) {
  const s = String(collection || 'FerstMemory').replace(/[^A-Za-z0-9]/g, '') || 'FerstMemory';
  return s[0].toUpperCase() + s.slice(1);
}
function flatMetadata(item, profileId) {
  const pl = item && item.payload && typeof item.payload === 'object' ? item.payload : {};
  const out = {
    profile: String(profileId || ''),
    entity: String(item && item.entity || pl.entity || ''),
    ref: String(item && item.ref != null ? item.ref : (pl.ref != null ? pl.ref : '')),
    kind: String(pl.kind || 'memory'),
    file: String(pl.file || 'external').slice(0, 400),
    heading: String(pl.heading || '').slice(0, 300),
    snippet: String(pl.snippet || '').slice(0, 600),
    text: String(item && item.text != null ? item.text : (pl.text || '')).slice(0, 1800),
    ts: Number(pl.ts) || 0,
  };
  return out;
}
function cleanTextItem(item, profileId) {
  const meta = flatMetadata(item, profileId);
  const text = sliceSafe(sanitizeSurrogates(`${meta.heading ? meta.heading + '\n' : ''}${item.text || meta.text || meta.snippet || ''}`.trim()), 4000);
  return { meta, text: text || meta.snippet || meta.ref || 'memory' };
}

class VectorEngine {
  constructor({ getConfig, getEmbedder, fetchImpl = null } = {}) {
    this.getConfig = typeof getConfig === 'function' ? getConfig : () => ({});
    this.getEmbedder = typeof getEmbedder === 'function' ? getEmbedder : () => null;
    this.fetchImpl = fetchImpl;
    this.lastError = null;
    this._downUntil = 0;
    this.calls = 0;
    this.lastSyncAt = 0;
    this.lastSyncResult = null;
    this._ensured = new Set();
  }

  config() {
    let raw = {};
    try { raw = this.getConfig() || {}; } catch { raw = {}; }
    const c = normalizeVectorEngineConfig(raw);
    c.profileId = trimStr(raw.profileId, 80);
    return c;
  }
  isEnabled() {
    const c = this.config();
    return c.enabled && !!c.baseUrl;
  }
  available() {
    return this.isEnabled() && Date.now() >= this._downUntil;
  }
  _embedder() {
    try { return this.getEmbedder ? this.getEmbedder() : null; } catch { return null; }
  }
  needsEmbedder(type) {
    const t = type || this.config().type;
    return t === 'qdrant' || t === 'pinecone' || t === 'weaviate';
  }
  pointId(entity, ref) {
    return pointId(this.config().profileId, entity, ref);
  }

  _headers(cfg, json = true) {
    const h = { Accept: 'application/json' };
    if (json) h['Content-Type'] = 'application/json';
    const key = cfg.apiKey;
    if (key) {
      if (cfg.type === 'qdrant') h['api-key'] = key;
      else if (cfg.type === 'pinecone') h['Api-Key'] = key;
      else if (cfg.type === 'chroma') { h.Authorization = 'Bearer ' + key; h['X-Chroma-Token'] = key; }
      else h.Authorization = 'Bearer ' + key;
    }
    return h;
  }

  async _fetch(url, { method = 'GET', headers = {}, body, timeoutMs } = {}) {
    const cfg = this.config();
    const ms = Math.max(1000, Number(timeoutMs || cfg.timeoutMs) || 15000);
    const doFetch = this.fetchImpl || fetch;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms);
    try {
      const res = await doFetch(url, {
        method,
        headers: { Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
        ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
        signal: ctrl.signal,
      });
      const text = await res.text().catch(() => '');
      let data = null;
      if (text) { try { data = JSON.parse(text); } catch { data = null; } }
      return { ok: !!res.ok, status: res.status, text, data, contentType: res.headers.get('content-type') || '' };
    } catch (e) {
      const msg = e && e.name === 'AbortError' ? `таймаут ${Math.round(ms / 1000)} с` : ((e && (e.cause && (e.cause.code || e.cause.message))) || (e && e.message) || String(e));
      const err = new Error(`Не удалось связаться с векторным движком (${url}): ${msg}`);
      err.network = true;
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  _errorFrom(res, what) {
    let detail = res.text || `HTTP ${res.status}`;
    try {
      const d = res.data;
      if (d && typeof d === 'object') {
        if (typeof d.status?.error === 'string') detail = d.status.error;
        else if (typeof d.error === 'string') detail = d.error;
        else if (d.error && typeof d.error.message === 'string') detail = d.error.message;
        else if (typeof d.message === 'string') detail = d.message;
        else if (typeof d.detail === 'string') detail = d.detail;
      }
    } catch { /* */ }
    return new Error(`${what}: HTTP ${res.status}: ${String(detail).slice(0, 400)}`);
  }

  _markError(e) {
    this.lastError = (e && e.message) || String(e);
    this._downUntil = Date.now() + 20000;
  }
  _markOk() {
    this.lastError = null;
    this._downUntil = 0;
  }

  async _embed(texts, required) {
    const emb = this._embedder();
    if (!emb) {
      if (required) throw new Error('Для этого векторного движка нужен эмбеддер: включите «Семантический поиск по памяти» (embeddings)');
      return null;
    }
    let available = false;
    try { available = typeof emb.available === 'function' ? emb.available() : true; } catch { available = false; }
    if (!available) {
      if (required) throw new Error('Эмбеддер недоступен: включите «Семантический поиск по памяти» или проверьте его настройки');
      return null;
    }
    const vectors = await emb.embed(texts);
    if (!Array.isArray(vectors) || vectors.length !== texts.length) throw new Error('Эмбеддер вернул некорректные векторы');
    return vectors;
  }

  _chromaPrefix(cfg) {
    let p = trimStr(cfg.apiPath, 200) || '/api/v1';
    if (!p.startsWith('/')) p = '/' + p;
    return p.replace(/\/+$/, '');
  }

  async _ensure(cfg, vectorSize) {
    const key = `${cfg.profileId}|${cfg.type}|${cfg.baseUrl}|${cfg.collection}|${cfg.apiPath}|${vectorSize || 0}`;
    if (this._ensured.has(key)) return;
    const base = cfg.baseUrl;
    const name = encodeURIComponent(cfg.collection);
    if (cfg.type === 'qdrant') {
      let res = await this._fetch(`${base}/collections/${name}`, { headers: this._headers(cfg), timeoutMs: cfg.timeoutMs });
      if (res.ok) { this._ensured.add(key); return; }
      if (res.status !== 404) throw this._errorFrom(res, 'Qdrant: проверка коллекции');
      if (!vectorSize) throw new Error('Qdrant: коллекция не найдена, а размер вектора неизвестен (нужен эмбеддер)');
      res = await this._fetch(`${base}/collections/${name}`, {
        method: 'PUT', headers: this._headers(cfg), timeoutMs: cfg.timeoutMs,
        body: { vectors: { size: Number(vectorSize), distance: 'Cosine' } },
      });
      if (!res.ok && res.status !== 409) throw this._errorFrom(res, 'Qdrant: создание коллекции');
      this._ensured.add(key);
      return;
    }
    if (cfg.type === 'chroma') {
      const prefix = this._chromaPrefix(cfg);
      let res = await this._fetch(`${base}${prefix}/collections/${name}`, { headers: this._headers(cfg), timeoutMs: cfg.timeoutMs });
      if (res.ok) { this._ensured.add(key); return; }
      if (res.status !== 404) throw this._errorFrom(res, 'Chroma: проверка коллекции');
      res = await this._fetch(`${base}${prefix}/collections`, {
        method: 'POST', headers: this._headers(cfg), timeoutMs: cfg.timeoutMs,
        body: { name: cfg.collection, metadata: { 'hnsw:space': 'cosine' }, get_or_create: true },
      });
      if (!res.ok && res.status !== 409) throw this._errorFrom(res, 'Chroma: создание коллекции');
      this._ensured.add(key);
      return;
    }
    if (cfg.type === 'weaviate') {
      const cls = weaviateClass(cfg.collection);
      let res = await this._fetch(`${base}/v1/schema/${encodeURIComponent(cls)}`, { headers: this._headers(cfg), timeoutMs: cfg.timeoutMs });
      if (res.ok) { this._ensured.add(key); return; }
      if (res.status !== 404) throw this._errorFrom(res, 'Weaviate: проверка класса');
      const schema = {
        class: cls,
        vectorizer: 'none',
        properties: [
          { name: 'profile', dataType: ['text'] }, { name: 'entity', dataType: ['text'] }, { name: 'ref', dataType: ['text'] },
          { name: 'kind', dataType: ['text'] }, { name: 'file', dataType: ['text'] }, { name: 'heading', dataType: ['text'] },
          { name: 'snippet', dataType: ['text'] }, { name: 'text', dataType: ['text'] }, { name: 'ts', dataType: ['number'] },
        ],
      };
      res = await this._fetch(`${base}/v1/schema`, { method: 'POST', headers: this._headers(cfg), timeoutMs: cfg.timeoutMs, body: schema });
      if (!res.ok && res.status !== 422) throw this._errorFrom(res, 'Weaviate: создание класса');
      this._ensured.add(key);
      return;
    }
    // Pinecone и custom: коллекция/индекс должны существовать (создаются владельцем сервиса)
  }

  async upsert(items, opts = {}) {
    const list = Array.isArray(items) ? items.filter(Boolean) : [];
    if (!list.length) return { ok: true, upserted: 0 };
    const cfg = this.config();
    if (!cfg.enabled || !cfg.baseUrl) throw new Error('Внешний векторный движок выключен или не указан адрес');
    const base = cfg.baseUrl;
    const profile = cfg.profileId;
    let upserted = 0;
    try {
      const EMB_BATCH = 32;
      for (let off = 0; off < list.length; off += EMB_BATCH) {
        const chunk = list.slice(off, off + EMB_BATCH);
        const cleaned = chunk.map((it) => cleanTextItem(it, profile));
        const texts = cleaned.map((c) => c.text);
        const needs = this.needsEmbedder(cfg.type);
        let vectors = null;
        try { vectors = await this._embed(texts, needs); } catch (e) { if (needs) throw e; vectors = null; }
        if (cfg.type === 'qdrant') {
          await this._ensure(cfg, vectors && vectors[0] ? vectors[0].length : 0);
          const points = chunk.map((it, i) => ({
            id: pointId(profile, it.entity, it.ref),
            vector: vectors[i],
            payload: { ...cleaned[i].meta, profile },
          }));
          const res = await this._fetch(`${base}/collections/${encodeURIComponent(cfg.collection)}/points?wait=true`, {
            method: 'PUT', headers: this._headers(cfg), timeoutMs: cfg.timeoutMs, body: { points },
          });
          if (!res.ok) throw this._errorFrom(res, 'Qdrant: запись точек');
          upserted += points.length;
        } else if (cfg.type === 'chroma') {
          await this._ensure(cfg, vectors && vectors[0] ? vectors[0].length : 0);
          const prefix = this._chromaPrefix(cfg);
          const ids = chunk.map((it) => pointId(profile, it.entity, it.ref));
          const metadatas = cleaned.map((c) => {
            const m = {};
            for (const [k, v] of Object.entries(c.meta)) {
              if (v === undefined || v === null || v === '') continue;
              m[k] = typeof v === 'number' ? v : String(v).slice(0, 1000);
            }
            return m;
          });
          const body = { ids, documents: texts, metadatas };
          if (vectors) body.embeddings = vectors;
          const res = await this._fetch(`${base}${prefix}/collections/${encodeURIComponent(cfg.collection)}/upsert`, {
            method: 'POST', headers: this._headers(cfg), timeoutMs: cfg.timeoutMs, body,
          });
          if (!res.ok) throw this._errorFrom(res, 'Chroma: запись документов');
          upserted += ids.length;
        } else if (cfg.type === 'weaviate') {
          await this._ensure(cfg, vectors && vectors[0] ? vectors[0].length : 0);
          const cls = weaviateClass(cfg.collection);
          for (let i = 0; i < chunk.length; i++) {
            const it = chunk[i];
            const id = pointId(profile, it.entity, it.ref);
            const props = {};
            for (const [k, v] of Object.entries({ ...cleaned[i].meta, profile })) {
              if (v === undefined || v === null || v === '') continue;
              props[k] = typeof v === 'number' ? v : String(v);
            }
            const body = { class: cls, id, properties: props, ...(vectors ? { vector: vectors[i] } : {}) };
            let res = await this._fetch(`${base}/v1/objects/${encodeURIComponent(cls)}/${id}`, {
              method: 'PUT', headers: this._headers(cfg), timeoutMs: cfg.timeoutMs, body,
            });
            if (res.status === 404) {
              res = await this._fetch(`${base}/v1/objects`, { method: 'POST', headers: this._headers(cfg), timeoutMs: cfg.timeoutMs, body });
            }
            if (!res.ok) throw this._errorFrom(res, 'Weaviate: запись объекта');
            upserted++;
          }
        } else if (cfg.type === 'pinecone') {
          if (!vectors) throw new Error('Для Pinecone нужен эмбеддер: включите семантический поиск по памяти');
          const vecs = chunk.map((it, i) => ({ id: pointId(profile, it.entity, it.ref), values: vectors[i], metadata: { ...cleaned[i].meta, profile } }));
          const body = { vectors: vecs, ...(cfg.namespace ? { namespace: cfg.namespace } : {}) };
          const res = await this._fetch(`${base}/vectors/upsert`, { method: 'POST', headers: this._headers(cfg), timeoutMs: cfg.timeoutMs, body });
          if (!res.ok) throw this._errorFrom(res, 'Pinecone: запись векторов');
          upserted += vecs.length;
        } else {
          // custom: единый HTTP-контракт INFINITY-AGENT Vector HTTP
          const body = {
            collection: cfg.collection, profileId: profile,
            points: chunk.map((it, i) => ({
              id: pointId(profile, it.entity, it.ref),
              entity: it.entity, ref: String(it.ref),
              text: texts[i], ...(vectors ? { vector: vectors[i] } : {}),
              payload: { ...cleaned[i].meta, profile },
            })),
          };
          const res = await this._fetch(`${base}${cfg.upsertPath}`, { method: 'POST', headers: this._headers(cfg), timeoutMs: cfg.timeoutMs, body });
          if (!res.ok) throw this._errorFrom(res, 'Векторный движок (custom): запись');
          upserted += body.points.length;
        }
      }
      this.calls++;
      this._markOk();
      return { ok: true, upserted };
    } catch (e) {
      this._markError(e);
      throw e;
    }
  }

  async deletePoints(ids) {
    const list = (Array.isArray(ids) ? ids : [ids]).map(String).filter(Boolean);
    if (!list.length) return { ok: true, deleted: 0 };
    const cfg = this.config();
    if (!cfg.enabled || !cfg.baseUrl) return { ok: true, deleted: 0 };
    const base = cfg.baseUrl;
    let deleted = 0;
    try {
      for (let off = 0; off < list.length; off += 256) {
        const batch = list.slice(off, off + 256);
        if (cfg.type === 'qdrant') {
          const res = await this._fetch(`${base}/collections/${encodeURIComponent(cfg.collection)}/points/delete?wait=true`, {
            method: 'POST', headers: this._headers(cfg), timeoutMs: cfg.timeoutMs, body: { points: batch },
          });
          if (!res.ok && res.status !== 404) throw this._errorFrom(res, 'Qdrant: удаление точек');
        } else if (cfg.type === 'chroma') {
          const prefix = this._chromaPrefix(cfg);
          const res = await this._fetch(`${base}${prefix}/collections/${encodeURIComponent(cfg.collection)}/delete`, {
            method: 'POST', headers: this._headers(cfg), timeoutMs: cfg.timeoutMs, body: { ids: batch },
          });
          if (!res.ok && res.status !== 404) throw this._errorFrom(res, 'Chroma: удаление документов');
        } else if (cfg.type === 'weaviate') {
          const cls = weaviateClass(cfg.collection);
          for (const id of batch) {
            const res = await this._fetch(`${base}/v1/objects/${encodeURIComponent(cls)}/${encodeURIComponent(id)}`, { method: 'DELETE', headers: this._headers(cfg), timeoutMs: cfg.timeoutMs });
            if (!res.ok && res.status !== 404) throw this._errorFrom(res, 'Weaviate: удаление объекта');
          }
        } else if (cfg.type === 'pinecone') {
          const res = await this._fetch(`${base}/vectors/delete`, {
            method: 'POST', headers: this._headers(cfg), timeoutMs: cfg.timeoutMs,
            body: { ids: batch, ...(cfg.namespace ? { namespace: cfg.namespace } : {}) },
          });
          if (!res.ok && res.status !== 404) throw this._errorFrom(res, 'Pinecone: удаление векторов');
        } else {
          const res = await this._fetch(`${base}${cfg.deletePath}`, {
            method: 'POST', headers: this._headers(cfg), timeoutMs: cfg.timeoutMs,
            body: { collection: cfg.collection, profileId: cfg.profileId, ids: batch },
          });
          if (!res.ok && res.status !== 404) throw this._errorFrom(res, 'Векторный движок (custom): удаление');
        }
        deleted += batch.length;
      }
      this._markOk();
      return { ok: true, deleted };
    } catch (e) {
      this._markError(e);
      throw e;
    }
  }

  _mapSearchRows(rows, cfg) {
    const out = [];
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row || typeof row !== 'object') continue;
      let rawScore = row.score != null ? row.score : (row.similarity != null ? row.similarity : (row.certainty != null ? row.certainty : (row.distance != null ? 1 - Number(row.distance) : 0)));
      const score = Math.max(0, Math.min(1, Number(rawScore) || 0));
      const payload = row.payload || row.metadata || row.meta || {};
      out.push({
        id: row.id != null ? String(row.id) : '',
        score,
        engine: cfg.type,
        payload: {
          entity: payload.entity || row.entity || '',
          ref: payload.ref != null ? String(payload.ref) : (row.ref != null ? String(row.ref) : ''),
          kind: payload.kind || row.kind || 'memory',
          file: payload.file || row.file || 'external',
          heading: payload.heading || row.heading || payload.title || row.title || '',
          snippet: payload.snippet || row.snippet || payload.text || row.text || '',
          ts: Number(payload.ts || row.ts) || 0,
          text: payload.text || row.text || '',
        },
      });
    }
    return out;
  }

  async search(query, k = 5, opts = {}) {
    const cfg = this.config();
    if (!cfg.enabled || !cfg.baseUrl || cfg.useInSearch === false) return [];
    if (Date.now() < this._downUntil) return [];
    const q = String(query || '').trim();
    if (!q) return [];
    const limit = Math.max(1, Math.min(50, Number(k) || 5));
    const base = cfg.baseUrl;
    const profile = cfg.profileId;
    try {
      const needs = this.needsEmbedder(cfg.type);
      let qvec = null;
      try { qvec = (await this._embed([sliceSafe(sanitizeSurrogates(q), 2000)], needs))?.[0] || null; } catch (e) { if (needs) throw e; qvec = null; }
      let rows = [];
      if (cfg.type === 'qdrant') {
        if (!qvec) throw new Error('Для поиска Qdrant нужен эмбеддер');
        await this._ensure(cfg, qvec.length);
        const body = { vector: qvec, limit, with_payload: true, with_vector: false };
        if (profile) body.filter = { must: [{ key: 'profile', match: { value: profile } }] };
        const res = await this._fetch(`${base}/collections/${encodeURIComponent(cfg.collection)}/points/search`, {
          method: 'POST', headers: this._headers(cfg), timeoutMs: cfg.timeoutMs, body,
        });
        if (!res.ok) throw this._errorFrom(res, 'Qdrant: поиск');
        const result = res.data && Array.isArray(res.data.result) ? res.data.result : (Array.isArray(res.data) ? res.data : []);
        rows = this._mapSearchRows(result.map((r) => ({ id: r.id, score: r.score, payload: r.payload })), cfg);
      } else if (cfg.type === 'chroma') {
        await this._ensure(cfg, qvec ? qvec.length : 0);
        const prefix = this._chromaPrefix(cfg);
        const body = { n_results: limit, include: ['documents', 'metadatas', 'distances'] };
        if (qvec) body.query_embeddings = [qvec]; else body.query_texts = [q];
        if (profile) body.where = { profile: { $eq: profile } };
        const res = await this._fetch(`${base}${prefix}/collections/${encodeURIComponent(cfg.collection)}/query`, {
          method: 'POST', headers: this._headers(cfg), timeoutMs: cfg.timeoutMs, body,
        });
        if (!res.ok) throw this._errorFrom(res, 'Chroma: поиск');
        const d = res.data || {};
        const ids = Array.isArray(d.ids) && Array.isArray(d.ids[0]) ? d.ids[0] : (Array.isArray(d.ids) ? d.ids : []);
        const docs = Array.isArray(d.documents) && Array.isArray(d.documents[0]) ? d.documents[0] : (Array.isArray(d.documents) ? d.documents : []);
        const metas = Array.isArray(d.metadatas) && Array.isArray(d.metadatas[0]) ? d.metadatas[0] : (Array.isArray(d.metadatas) ? d.metadatas : []);
        const dists = Array.isArray(d.distances) && Array.isArray(d.distances[0]) ? d.distances[0] : (Array.isArray(d.distances) ? d.distances : []);
        rows = this._mapSearchRows(ids.map((id, i) => ({ id, metadata: { ...(metas[i] || {}), text: docs[i] || '' }, score: 1 - (Number(dists[i]) || 0) })), cfg);
      } else if (cfg.type === 'weaviate') {
        await this._ensure(cfg, qvec ? qvec.length : 0);
        const cls = weaviateClass(cfg.collection);
        const fields = 'entity ref kind file heading snippet text profile ts _additional { id distance certainty }';
        let gql; let variables;
        const where = profile ? { path: ['profile'], operator: 'Equal', valueText: profile } : undefined;
        if (qvec) {
          gql = `query($vector:[Float!]!,$limit:Int${where ? ',$where:WhereFilter' : ''}){Get{${cls}(nearVector:{vector:$vector},limit:$limit${where ? ',where:$where' : ''}){${fields}}}}`;
          variables = { vector: qvec, limit, ...(where ? { where } : {}) };
        } else {
          gql = `query($query:String!,$limit:Int${where ? ',$where:WhereFilter' : ''}){Get{${cls}(nearText:{concepts:[$query]},limit:$limit${where ? ',where:$where' : ''}){${fields}}}}`;
          variables = { query: q, limit, ...(where ? { where } : {}) };
        }
        const res = await this._fetch(`${base}/v1/graphql`, { method: 'POST', headers: this._headers(cfg), timeoutMs: cfg.timeoutMs, body: { query: gql, variables } });
        if (!res.ok) throw this._errorFrom(res, 'Weaviate: поиск');
        if (res.data && Array.isArray(res.data.errors) && res.data.errors.length) throw new Error('Weaviate GraphQL: ' + (res.data.errors[0].message || JSON.stringify(res.data.errors[0])));
        const arr = (res.data && res.data.data && res.data.data.Get && Array.isArray(res.data.data.Get[cls])) ? res.data.data.Get[cls] : [];
        const mapped = arr.map((o) => {
          const add = o._additional || {};
          const sc = add.certainty != null ? add.certainty : (add.distance != null ? 1 - Number(add.distance) : 0);
          return { id: add.id || '', score: sc, payload: { ...o, entity: o.entity, ref: o.ref, kind: o.kind, file: o.file, heading: o.heading, snippet: o.snippet, text: o.text, ts: o.ts } };
        });
        rows = this._mapSearchRows(mapped, cfg);
      } else if (cfg.type === 'pinecone') {
        if (!qvec) throw new Error('Для поиска Pinecone нужен эмбеддер');
        const body = { vector: qvec, topK: limit, includeMetadata: true, ...(cfg.namespace ? { namespace: cfg.namespace } : {}) };
        if (profile) body.filter = { profile: { $eq: profile } };
        const res = await this._fetch(`${base}/query`, { method: 'POST', headers: this._headers(cfg), timeoutMs: cfg.timeoutMs, body });
        if (!res.ok) throw this._errorFrom(res, 'Pinecone: поиск');
        const matches = (res.data && (res.data.matches || (res.data.result && res.data.result.matches))) || [];
        rows = this._mapSearchRows(matches.map((m) => ({ id: m.id, score: m.score, metadata: m.metadata || {} })), cfg);
      } else {
        const body = {
          collection: cfg.collection, profileId: profile, query: q, limit,
          ...(qvec ? { vector: qvec } : {}), ...(Array.isArray(opts.kinds) ? { kinds: opts.kinds } : {}),
        };
        const res = await this._fetch(`${base}${cfg.searchPath}`, { method: 'POST', headers: this._headers(cfg), timeoutMs: cfg.timeoutMs, body });
        if (!res.ok) throw this._errorFrom(res, 'Векторный движок (custom): поиск');
        const arr = Array.isArray(res.data) ? res.data : ((res.data && (res.data.results || res.data.matches || res.data.points)) || []);
        rows = this._mapSearchRows(arr.map((r) => ({ id: r.id, score: r.score != null ? r.score : r.similarity, payload: r.payload || r.metadata || r, metadata: r.metadata || r.payload })), cfg);
      }
      this.calls++;
      this._markOk();
      return rows.sort((a, b) => b.score - a.score).slice(0, limit);
    } catch (e) {
      this._markError(e);
      return [];
    }
  }

  async sync(items, { profileId } = {}) {
    const cfg = this.config();
    if (!cfg.enabled || !cfg.baseUrl) throw new Error('Внешний векторный движок не включён или не указан адрес');
    const list = Array.isArray(items) ? items : [];
    let upserted = 0;
    try {
      for (let off = 0; off < list.length; off += 48) {
        const r = await this.upsert(list.slice(off, off + 48));
        upserted += r.upserted || 0;
      }
      this.lastSyncAt = Date.now();
      this.lastSyncResult = { ok: true, synced: upserted, total: list.length, at: this.lastSyncAt };
      return { ok: true, synced: upserted, total: list.length };
    } catch (e) {
      this.lastSyncAt = Date.now();
      this.lastSyncResult = { ok: false, synced: upserted, total: list.length, error: e.message || String(e), at: this.lastSyncAt };
      throw e;
    }
  }

  async testConnection(draftItems = []) {
    const cfg = this.config();
    if (!cfg.baseUrl) throw new Error('Не указан адрес векторного движка');
    const base = cfg.baseUrl;
    const t0 = Date.now();
    let detail = '';
    if (cfg.type === 'qdrant') {
      const res = await this._fetch(`${base}/collections`, { headers: this._headers(cfg), timeoutMs: cfg.timeoutMs });
      if (!res.ok) throw this._errorFrom(res, 'Qdrant: проверка связи');
      const cols = (res.data && Array.isArray(res.data.result && res.data.result.collections)) ? res.data.result.collections.map((x) => x.name) : [];
      detail = `Qdrant отвечает; коллекций: ${cols.length}${cols.includes(cfg.collection) ? `, «${cfg.collection}» найдена` : `, «${cfg.collection}» будет создана при первой записи`}`;
    } else if (cfg.type === 'chroma') {
      const prefix = this._chromaPrefix(cfg);
      let res = await this._fetch(`${base}${prefix}/heartbeat`, { headers: this._headers(cfg), timeoutMs: cfg.timeoutMs });
      if (!res.ok) res = await this._fetch(`${base}${prefix}/collections`, { headers: this._headers(cfg), timeoutMs: cfg.timeoutMs });
      if (!res.ok) throw this._errorFrom(res, 'Chroma: проверка связи');
      detail = `Chroma отвечает (${prefix})`;
    } else if (cfg.type === 'weaviate') {
      const res = await this._fetch(`${base}/v1/meta`, { headers: this._headers(cfg), timeoutMs: cfg.timeoutMs });
      if (!res.ok) throw this._errorFrom(res, 'Weaviate: проверка связи');
      detail = `Weaviate отвечает${res.data && res.data.version ? ' ' + res.data.version : ''}`;
    } else if (cfg.type === 'pinecone') {
      const res = await this._fetch(`${base}/describe_index_stats`, { method: 'POST', headers: this._headers(cfg), timeoutMs: cfg.timeoutMs, body: {} });
      if (!res.ok) throw this._errorFrom(res, 'Pinecone: проверка связи');
      const total = res.data && res.data.totalVectorCount != null ? res.data.totalVectorCount : null;
      detail = `Pinecone index отвечает${total != null ? `; векторов: ${total}` : ''}`;
    } else {
      const res = await this._fetch(`${base}${cfg.searchPath}`, {
        method: 'POST', headers: this._headers(cfg), timeoutMs: cfg.timeoutMs,
        body: { collection: cfg.collection, profileId: cfg.profileId, query: 'ping', limit: 1, ...(draftItems && draftItems.vector ? { vector: draftItems.vector } : {}) },
      });
      if (!res.ok) throw this._errorFrom(res, 'Векторный движок (custom): проверка связи');
      detail = `Сервис отвечает (${base}${cfg.searchPath})`;
    }
    this._markOk();
    return { ok: true, engine: cfg.type, collection: cfg.collection, ms: Date.now() - t0, detail };
  }

  status() {
    const cfg = this.config();
    let embedderAvailable = false;
    try { const emb = this._embedder(); embedderAvailable = !!(emb && typeof emb.available === 'function' && emb.available()); } catch { embedderAvailable = false; }
    return {
      enabled: cfg.enabled,
      type: cfg.type,
      baseUrl: cfg.baseUrl || null,
      collection: cfg.collection,
      apiPath: cfg.apiPath || '',
      namespace: cfg.namespace || '',
      syncWrites: cfg.syncWrites,
      useInSearch: cfg.useInSearch,
      timeoutMs: cfg.timeoutMs,
      available: this.available(),
      active: this.isEnabled() && this.available(),
      needsEmbedder: this.needsEmbedder(cfg.type),
      embedderAvailable,
      lastError: this.lastError,
      calls: this.calls,
      lastSyncAt: this.lastSyncAt,
      lastSyncResult: this.lastSyncResult,
      defaultCollection: cfg.type === 'weaviate' ? 'FerstMemory' : (cfg.type === 'pinecone' ? 'ferst-memory' : 'ferst_memory'),
    };
  }
}

module.exports = {
  VectorEngine,
  VECTOR_ENGINE_TYPES,
  DEFAULT_VECTOR_ENGINE,
  normalizeVectorEngineConfig,
  publicVectorEngineConfig,
  mergeVectorEngineConfig,
  pointId,
  weaviateClass,
  flatMetadata,
};
