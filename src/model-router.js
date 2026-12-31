'use strict';
/**
 * Маршрутизация моделей: резервные цепочки (primary → fallback1 → …), бюджеты
 * (дневной/сессионный лимит стоимости) и предохранитель перерасхода.
 * Используется поверх существующего Engine; при выключенных бюджетах/резервах
 * возвращается обычный Engine.
 */

function num(v, min, max, fb) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fb;
}

function normalizeBudgetConfig(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    dailyUsd: Math.round(num(r.dailyUsd, 0, 100000, 0) * 10000) / 10000,
    sessionUsd: Math.round(num(r.sessionUsd, 0, 100000, 0) * 10000) / 10000,
    warnPercent: Math.round(num(r.warnPercent, 10, 100, 80)),
    cheapModelId: r.cheapModelId ? String(r.cheapModelId).trim().slice(0, 120) : '',
    autoDowngrade: r.autoDowngrade !== false,
  };
}

function todayKey(ts = Date.now()) {
  return new Date(ts).toISOString().slice(0, 10);
}

class BudgetManager {
  constructor({ getTokenStats = () => null, getSettings = () => ({}) } = {}) {
    this.getTokenStats = typeof getTokenStats === 'function' ? getTokenStats : () => null;
    this.getSettings = typeof getSettings === 'function' ? getSettings : () => ({});
  }

  config() {
    let st = {};
    try { st = this.getSettings() || {}; } catch { st = {}; }
    return normalizeBudgetConfig(st.budget);
  }

  spentToday() {
    const ts = this.getTokenStats();
    if (!ts || typeof ts.costOf !== 'function') return 0;
    const day = todayKey();
    const rec = ts.data && ts.data.byDay ? ts.data.byDay[day] : null;
    if (!rec) return 0;
    return Number(ts.costOf(rec.prompt || 0, rec.completion || 0, rec.cachedPrompt || 0)) || 0;
  }

  spentSession(sessionId) {
    if (!sessionId) return 0;
    const ts = this.getTokenStats();
    if (!ts || typeof ts.session !== 'function') return 0;
    try { return Number(ts.session(String(sessionId)).costUsd) || 0; } catch { return 0; }
  }

  status(sessionId = null) {
    const cfg = this.config();
    const day = this.spentToday();
    const sess = sessionId ? this.spentSession(sessionId) : 0;
    const parts = [];
    let exceeded = false, warning = false, maxPercent = 0;
    if (cfg.dailyUsd > 0) {
      const pct = (day / cfg.dailyUsd) * 100;
      maxPercent = Math.max(maxPercent, pct);
      if (day >= cfg.dailyUsd) exceeded = true;
      else if (pct >= cfg.warnPercent) warning = true;
      parts.push({ scope: 'daily', spentUsd: Math.round(day * 1e6) / 1e6, limitUsd: cfg.dailyUsd, percent: Math.round(pct * 10) / 10 });
    }
    if (cfg.sessionUsd > 0 && sessionId) {
      const pct = (sess / cfg.sessionUsd) * 100;
      maxPercent = Math.max(maxPercent, pct);
      if (sess >= cfg.sessionUsd) exceeded = true;
      else if (pct >= cfg.warnPercent) warning = true;
      parts.push({ scope: 'session', sessionId, spentUsd: Math.round(sess * 1e6) / 1e6, limitUsd: cfg.sessionUsd, percent: Math.round(pct * 10) / 10 });
    }
    return {
      ok: true,
      configured: cfg.dailyUsd > 0 || cfg.sessionUsd > 0,
      exceeded, warning, percent: Math.round(maxPercent * 10) / 10,
      dailyUsd: cfg.dailyUsd, sessionUsd: cfg.sessionUsd, spentTodayUsd: Math.round(day * 1e6) / 1e6, spentSessionUsd: Math.round(sess * 1e6) / 1e6,
      warnPercent: cfg.warnPercent, cheapModelId: cfg.cheapModelId, autoDowngrade: cfg.autoDowngrade,
      scopes: parts,
      message: exceeded ? 'Лимит бюджета исчерпан' : (warning ? `Бюджет израсходован на ${Math.round(maxPercent)}%` : ''),
    };
  }

  check(sessionId = null, action = 'chat') {
    const st = this.status(sessionId);
    if (st.exceeded) {
      const err = new Error(`Лимит бюджета исчерпан (${st.message}). Увеличьте бюджет в настройках или дождитесь следующего дня.`);
      err.code = 'budget_exceeded';
      err.status = 402;
      err.retryable = false;
      err.action = action;
      throw err;
    }
    return st;
  }
}

/** Обёртка над одним или несколькими Engine: переключается на резерв при ошибке до первых токенов. */
class RoutedEngine {
  constructor({ engines = [], primary = null, fallbacks = [], budget = null, action = 'chat' } = {}) {
    const list = [];
    if (primary) list.push(primary);
    if (Array.isArray(engines)) list.push(...engines);
    if (Array.isArray(fallbacks)) list.push(...fallbacks);
    this._engines = list.filter(Boolean);
    this.budget = budget || null;
    this.action = action || 'chat';
    this._idx = 0;
  }

  get current() { return this._engines[Math.min(this._idx, Math.max(0, this._engines.length - 1))] || null; }
  get model() { return this.current && this.current.model || null; }
  get contextLength() { return this.current && this.current.contextLength || null; }
  set contextLength(v) { if (this.current) this.current.contextLength = v; }
  get contextLengthHint() { return this.current && this.current.contextLengthHint || null; }
  set contextLengthHint(v) { if (this.current) this.current.contextLengthHint = v; }
  get baseUrl() { return this.current && this.current.baseUrl || null; }
  get protocol() { return this.current && this.current.protocol || 'openai'; }
  get apiKey() { return this.current && this.current.apiKey || ''; }
  get reasoningEffort() { return this.current && this.current.reasoningEffort || null; }
  set reasoningEffort(v) { if (this.current) this.current.reasoningEffort = v; }
  get promptCaching() { return !!(this.current && this.current.promptCaching); }
  set promptCaching(v) { if (this.current) this.current.promptCaching = !!v; }
  get _ferstModelId() { return this.current && this.current._ferstModelId || null; }
  get _ferstModelName() { return this.current && this.current._ferstModelName || null; }

  async ensureModel() {
    for (const e of this._engines) if (e && typeof e.ensureModel === 'function') await e.ensureModel();
    return this.model;
  }

  async listModels(opts) {
    const cur = this.current;
    if (!cur) throw new Error('Нет доступных моделей');
    return cur.listModels(opts);
  }

  async chat(opts = {}) {
    if (!this._engines.length) throw new Error('Нет доступных моделей');
    const sessionId = opts && opts.sessionId ? String(opts.sessionId) : null;
    if (this.budget) {
      const b = this.budget.check(sessionId, this.action);
      if (b.warning && typeof opts.onNote === 'function') {
        try { opts.onNote(`⚠ ${b.message}. Лимит: день $${b.dailyUsd || '—'}, сессия $${b.sessionUsd || '—'}.`); } catch { /* */ }
      }
    }
    let lastErr = null;
    for (let i = 0; i < this._engines.length; i++) {
      const eng = this._engines[i];
      this._idx = i;
      let sawDelta = false;
      const origDelta = opts.onDelta;
      const callOpts = { ...opts };
      if (typeof origDelta === 'function') {
        callOpts.onDelta = (d) => { sawDelta = true; return origDelta(d); };
      }
      if (i > 0 && typeof opts.onNote === 'function') {
        try { opts.onNote(`↪ Основная модель не ответила, пробую резервную: ${eng.model || 'модель'}…`); } catch { /* */ }
      }
      try {
        const res = await eng.chat(callOpts);
        if (res && typeof res === 'object') {
          res._modelUsed = eng.model || null;
          res._fallbackIndex = i;
          res._modelId = eng._ferstModelId || null;
          if (i > 0) res._fallbackFrom = this._engines[0] && this._engines[0].model || null;
        }
        return res;
      } catch (e) {
        lastErr = e;
        if (e && e.name === 'AbortError') throw e;
        if (e && e.code === 'budget_exceeded') throw e;
        if (sawDelta) throw e; // уже начали получать ответ — не дублируем
        if (i >= this._engines.length - 1) throw e;
        // Пробуем следующую резервную модель
      }
    }
    throw lastErr || new Error('Не удалось получить ответ ни от одной модели');
  }
}

module.exports = { BudgetManager, RoutedEngine, normalizeBudgetConfig, todayKey };
