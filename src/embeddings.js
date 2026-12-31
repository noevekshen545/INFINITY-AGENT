'use strict';
/**
 * Семантический слой памяти: эмбеддинги через OpenAI-совместимый /v1/embeddings.
 * Необязателен: если выключен или провайдер не поддерживает embeddings, поиск
 * работает как раньше (SQLite FTS5 + HRR). Векторы кэшируются в SQLite (Memory).
 */
const { normalizeBaseUrl } = require('./engine');
const { safeJsonStringify, sanitizeSurrogates, sliceSafe } = require('./textsafe');

/** Адрес OpenAI-совместимого /v1/embeddings: поддерживает базу, .../v1 и полный endpoint. */
function embeddingsEndpoint(baseUrl) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) return '';
  if (/\/embeddings$/i.test(base)) return base;
  if (/\/v\d+$/i.test(base)) return base + '/embeddings';
  return base + '/v1/embeddings';
}

function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i];
    dot += x * y; na += x * x; nb += y * y;
  }
  if (!na || !nb) return 0;
  return dot / Math.sqrt(na * nb);
}

class Embedder {
  /**
   * @param {object} opts.getConfig — () => { enabled, model, baseUrl, apiKey, timeoutMs }
   * @param {function} [opts.fetchImpl] — подмена fetch (для тестов)
   */
  constructor({ getConfig, fetchImpl = null } = {}) {
    this.getConfig = typeof getConfig === 'function' ? getConfig : () => ({});
    this.fetchImpl = fetchImpl;
    this.lastError = null;
    this._downUntil = 0;
    this.calls = 0;
  }

  config() {
    let c = {};
    try { c = this.getConfig() || {}; } catch { c = {}; }
    return {
      enabled: c.enabled === true,
      model: String(c.model || 'text-embedding-3-small').trim() || 'text-embedding-3-small',
      baseUrl: normalizeBaseUrl(String(c.baseUrl || '')) || '',
      apiKey: String(c.apiKey || ''),
      timeoutMs: Math.max(2000, Math.min(Number(c.timeoutMs) || 20000, 60000)),
    };
  }

  available() {
    const c = this.config();
    return c.enabled && !!c.baseUrl && Date.now() >= this._downUntil;
  }

  async embed(texts) {
    const cfg = this.config();
    if (!cfg.enabled) throw new Error('embeddings выключены в настройках');
    if (!cfg.baseUrl) throw new Error('не задан адрес API для embeddings');
    if (Date.now() < this._downUntil) throw new Error(this.lastError || 'embeddings временно недоступны');
    const list = (Array.isArray(texts) ? texts : [texts])
      .map((t) => sliceSafe(sanitizeSurrogates(String(t === null || t === undefined ? '' : t)), 4000));
    if (!list.length) return [];
    const doFetch = this.fetchImpl || fetch;
    const out = [];
    const BATCH = 32;
    for (let i = 0; i < list.length; i += BATCH) {
      const batch = list.slice(i, i + BATCH);
      try {
        const res = await doFetch(embeddingsEndpoint(cfg.baseUrl), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}) },
          body: safeJsonStringify({ model: cfg.model, input: batch }),
          signal: AbortSignal.timeout(cfg.timeoutMs),
        });
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
        }
        const json = await res.json();
        const data = Array.isArray(json && json.data) ? json.data.slice() : [];
        if (data.length !== batch.length) throw new Error('некорректный ответ /v1/embeddings (нет векторов)');
        data.sort((a, b) => (Number(a.index) || 0) - (Number(b.index) || 0));
        for (const d of data) {
          if (!Array.isArray(d.embedding) || !d.embedding.length) throw new Error('пустой вектор эмбеддинга');
          out.push(d.embedding.map(Number));
        }
        this.calls++;
      } catch (e) {
        this.lastError = e.message || String(e);
        this._downUntil = Date.now() + 60000; // пауза после ошибки, чтобы не тормозить каждый поиск
        throw e;
      }
    }
    return out;
  }

  status() {
    const c = this.config();
    return {
      enabled: c.enabled, model: c.model, baseUrl: c.baseUrl || null,
      available: this.available(), lastError: this.lastError, calls: this.calls,
    };
  }
}

module.exports = { Embedder, cosine, embeddingsEndpoint };
