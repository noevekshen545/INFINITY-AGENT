'use strict';
/**
 * Учёт расхода токенов и оценки стоимости (data/token-usage.json).
 * Считает prompt/completion по каждому вызову модели: всего, по моделям, по сессиям и по дням.
 * Оценка стоимости — по настраиваемым ценам settings.pricing (за 1M токенов), по умолчанию 0.
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

function emptyData() {
  return {
    total: { prompt: 0, completion: 0, requests: 0, estimated: 0, cachedPrompt: 0, cacheWrite: 0 },
    byModel: {},
    bySession: {},
    byDay: {},
  };
}

class TokenStats {
  constructor(root, { getPricing = () => ({ inputPer1M: 0, outputPer1M: 0 }), file = null } = {}) {
    this.file = file || path.join(root, 'data', 'token-usage.json');
    this.getPricing = typeof getPricing === 'function' ? getPricing : () => ({ inputPer1M: 0, outputPer1M: 0 });
    this.data = emptyData();
    this._timer = null;
  }

  async init() {
    try {
      const raw = JSON.parse(await fsp.readFile(this.file, 'utf8'));
      const base = emptyData();
      this.data = {
        total: { ...base.total, ...(raw.total || {}) },
        byModel: raw.byModel && typeof raw.byModel === 'object' ? raw.byModel : {},
        bySession: raw.bySession && typeof raw.bySession === 'object' ? raw.bySession : {},
        byDay: raw.byDay && typeof raw.byDay === 'object' ? raw.byDay : {},
      };
    } catch { this.data = emptyData(); }
    return this.data;
  }

  _bump(obj, p, c, estimated, ts, cached = 0, cacheWrite = 0) {
    obj.prompt = (Number(obj.prompt) || 0) + p;
    obj.completion = (Number(obj.completion) || 0) + c;
    obj.requests = (Number(obj.requests) || 0) + 1;
    if (estimated) obj.estimated = (Number(obj.estimated) || 0) + 1;
    if (cached) obj.cachedPrompt = (Number(obj.cachedPrompt) || 0) + cached;
    if (cacheWrite) obj.cacheWrite = (Number(obj.cacheWrite) || 0) + cacheWrite;
    obj.updatedAt = ts;
  }

  record({ sessionId = null, model = 'unknown', promptTokens = 0, completionTokens = 0, estimated = false, cachedTokens = 0, cacheCreationTokens = 0, ts = Date.now() } = {}) {
    const p = Math.max(0, Math.round(Number(promptTokens) || 0));
    const c = Math.max(0, Math.round(Number(completionTokens) || 0));
    if (!p && !c) return null;
    const cached = Math.min(p, Math.max(0, Math.round(Number(cachedTokens) || 0)));
    const cacheWrite = Math.min(Math.max(0, p - cached), Math.max(0, Math.round(Number(cacheCreationTokens) || 0)));
    const t = Number(ts) || Date.now();
    const m = String(model || 'unknown').slice(0, 120);
    this._bump(this.data.total, p, c, estimated, t, cached, cacheWrite);
    if (!this.data.byModel[m]) this.data.byModel[m] = { prompt: 0, completion: 0, requests: 0, estimated: 0, cachedPrompt: 0, cacheWrite: 0 };
    this._bump(this.data.byModel[m], p, c, estimated, t, cached, cacheWrite);
    if (sessionId) {
      const sid = String(sessionId).slice(0, 120);
      if (!this.data.bySession[sid]) this.data.bySession[sid] = { prompt: 0, completion: 0, requests: 0, estimated: 0, cachedPrompt: 0, cacheWrite: 0, createdAt: t };
      this._bump(this.data.bySession[sid], p, c, estimated, t, cached, cacheWrite);
      // держим последние 300 сессий
      const keys = Object.keys(this.data.bySession);
      if (keys.length > 300) {
        keys.sort((a, b) => (this.data.bySession[a].updatedAt || 0) - (this.data.bySession[b].updatedAt || 0));
        for (const k of keys.slice(0, keys.length - 300)) delete this.data.bySession[k];
      }
    }
    const day = new Date(t).toISOString().slice(0, 10);
    if (!this.data.byDay[day]) this.data.byDay[day] = { prompt: 0, completion: 0, requests: 0, estimated: 0, cachedPrompt: 0, cacheWrite: 0 };
    this._bump(this.data.byDay[day], p, c, estimated, t, cached, cacheWrite);
    this._scheduleSave();
    return { prompt: p, completion: c, cachedPrompt: cached, cacheWrite };
  }

  _scheduleSave() {
    if (this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      this.save().catch(() => {});
    }, 400);
    if (typeof this._timer.unref === 'function') this._timer.unref();
  }

  async save() {
    try {
      await fsp.mkdir(path.dirname(this.file), { recursive: true });
      await fsp.writeFile(this.file, JSON.stringify(this.data, null, 2), 'utf8');
    } catch { /* учёт не должен ломать работу */ }
  }

  _pricing() {
    let pr = {};
    try { pr = this.getPricing() || {}; } catch { pr = {}; }
    const cachedRaw = Number(pr.cachedInputPer1M);
    return {
      inputPer1M: Math.max(0, Number(pr.inputPer1M) || 0),
      outputPer1M: Math.max(0, Number(pr.outputPer1M) || 0),
      cachedInputPer1M: Number.isFinite(cachedRaw) && cachedRaw > 0 ? cachedRaw : 0,
    };
  }

  costOf(prompt, completion, cachedPrompt = 0) {
    const { inputPer1M, outputPer1M, cachedInputPer1M } = this._pricing();
    const cached = Math.min(Math.max(0, Number(cachedPrompt) || 0), Math.max(0, Number(prompt) || 0));
    const cachedPrice = cachedInputPer1M > 0 ? cachedInputPer1M : inputPer1M;
    const normal = Math.max(0, (Number(prompt) || 0) - cached);
    return (normal / 1e6) * inputPer1M + (cached / 1e6) * cachedPrice + ((Number(completion) || 0) / 1e6) * outputPer1M;
  }

  session(sessionId) {
    const s = this.data.bySession[String(sessionId || '')];
    if (!s) return { prompt: 0, completion: 0, requests: 0, estimated: 0, cachedPrompt: 0, cacheWrite: 0, totalTokens: 0, costUsd: 0 };
    const costUsd = this.costOf(s.prompt, s.completion, s.cachedPrompt || 0);
    return { ...s, totalTokens: (s.prompt || 0) + (s.completion || 0), costUsd: Math.round(costUsd * 1e6) / 1e6 };
  }

  summary() {
    const t = this.data.total || {};
    const pricing = this._pricing();
    const cost = this.costOf(t.prompt, t.completion, t.cachedPrompt || 0);
    const cachedCount = Number(t.cachedPrompt) || 0;
    const cachedPrice = pricing.cachedInputPer1M > 0 ? pricing.cachedInputPer1M : pricing.inputPer1M;
    const cacheSavingsUsd = ((cachedCount / 1e6) * Math.max(0, pricing.inputPer1M - cachedPrice));
    const sessions = Object.entries(this.data.bySession || {})
      .map(([id, s]) => ({
        sessionId: id, prompt: s.prompt || 0, completion: s.completion || 0, requests: s.requests || 0,
        cachedPrompt: s.cachedPrompt || 0, cacheWrite: s.cacheWrite || 0,
        totalTokens: (s.prompt || 0) + (s.completion || 0), updatedAt: s.updatedAt || null,
        costUsd: Math.round(this.costOf(s.prompt, s.completion, s.cachedPrompt || 0) * 1e6) / 1e6,
      }))
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .slice(0, 12);
    return {
      total: {
        prompt: t.prompt || 0, completion: t.completion || 0, requests: t.requests || 0,
        estimated: t.estimated || 0, cachedPrompt: cachedCount, cacheWrite: Number(t.cacheWrite) || 0,
        totalTokens: (t.prompt || 0) + (t.completion || 0),
      },
      byModel: this.data.byModel,
      byDay: this.data.byDay,
      recentSessions: sessions,
      pricing,
      costUsd: Math.round(cost * 1e6) / 1e6,
      cacheSavingsUsd: Math.round(cacheSavingsUsd * 1e6) / 1e6,
    };
  }

  async reset() {
    this.data = emptyData();
    await this.save();
  }
}

module.exports = { TokenStats };
