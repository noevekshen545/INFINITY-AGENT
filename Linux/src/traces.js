'use strict';
/**
 * Хранилище трасс ходов агента (data/traces/<id>.json).
 * Одна трасса — один JSON: метаданные старта, события хода и итоговое саммари.
 * События копятся в памяти и сбрасываются на диск с троттлингом (400 мс, unref),
 * а finish() принудительно и атомарно сохраняет файл.
 */
const fsp = require('fs').promises;
const path = require('path');
const crypto = require('crypto');

const TRACE_ID_RE = /^tr-[a-z0-9-]+$/;
const USER_MESSAGE_LIMIT = 2000;
const EVENT_FIELD_LIMIT = 4000;
const STREAM_FIELD_LIMIT = 8000;
const SAVE_DELAY_MS = 400;

function isValidTraceId(id) {
  return typeof id === 'string' && TRACE_ID_RE.test(id);
}

function assertValidTraceId(id) {
  if (!isValidTraceId(id)) {
    const err = new Error(`Invalid trace id: ${id}`);
    err.code = 'EINVAL';
    throw err;
  }
}

function notFoundError(id) {
  const err = new Error(`Trace not found: ${id}`);
  err.code = 'ENOENT';
  return err;
}

function truncateText(value, max) {
  const s = value === null || value === undefined ? '' : String(value);
  return s.length > max ? s.slice(0, max) : s;
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function newTraceId() {
  return 'tr-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
}

/** Добавляет ts и обрезает длинные строковые поля события. */
function sanitizeEvent(event) {
  const src = event && typeof event === 'object' && !Array.isArray(event) ? event : {};
  const out = { ts: Date.now(), ...src };
  if (out.ts === undefined || out.ts === null) out.ts = Date.now();
  const stream = src.type === 'content' || src.type === 'reasoning';
  for (const key of ['text', 'content', 'args', 'result', 'error']) {
    const value = out[key];
    if (typeof value !== 'string') continue;
    const max = stream && (key === 'text' || key === 'content') ? STREAM_FIELD_LIMIT : EVENT_FIELD_LIMIT;
    if (value.length > max) out[key] = value.slice(0, max);
  }
  return out;
}

/**
 * Сводка по трассе: счётчики событий, вызовы модели/инструментов, ошибки,
 * токены из model_usage, длительность, шаги, инструменты и модели.
 */
function summarizeTrace(trace) {
  const events = Array.isArray(trace && trace.events) ? trace.events : [];
  const byType = {};
  const tools = {};
  const modelSet = new Set();
  if (trace && trace.model !== null && trace.model !== undefined && String(trace.model)) {
    modelSet.add(String(trace.model));
  }

  let modelStarts = 0;
  let modelUsageEvents = 0;
  let toolCalls = 0;
  let errors = 0;
  let prompt = 0;
  let completion = 0;

  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    const type = typeof ev.type === 'string' && ev.type ? ev.type : 'unknown';
    byType[type] = (byType[type] || 0) + 1;

    if (ev.model !== null && ev.model !== undefined && String(ev.model)) {
      modelSet.add(String(ev.model));
    }

    if (type === 'tool_call') {
      toolCalls++;
      const name = ev.name !== null && ev.name !== undefined && String(ev.name) ? String(ev.name) : 'unknown';
      tools[name] = (tools[name] || 0) + 1;
    } else if (type === 'error') {
      errors++;
    } else if (type === 'model_start') {
      modelStarts++;
    } else if (type === 'model_usage') {
      modelUsageEvents++;
      const u = ev.usage && typeof ev.usage === 'object' ? ev.usage : {};
      const p = Number(u.prompt_tokens ?? u.input_tokens ?? u.promptTokens ?? 0);
      const c = Number(u.completion_tokens ?? u.output_tokens ?? u.completionTokens ?? 0);
      if (Number.isFinite(p) && p > 0) prompt += p;
      if (Number.isFinite(c) && c > 0) completion += c;
    }
  }

  const modelCalls = Math.max(modelStarts, modelUsageEvents);
  const steps = modelCalls;

  const startedAt = Number(trace && trace.startedAt);
  const endedRaw = trace ? trace.endedAt : null;
  const endedAt = endedRaw === null || endedRaw === undefined ? null : Number(endedRaw);
  let durationMs = 0;
  if (Number.isFinite(startedAt) && startedAt > 0) {
    const end = endedAt !== null && Number.isFinite(endedAt) ? endedAt : Date.now();
    durationMs = Math.max(0, end - startedAt);
  }

  return {
    byType,
    modelCalls,
    toolCalls,
    errors,
    tokens: { prompt, completion },
    durationMs,
    steps,
    tools,
    models: Array.from(modelSet),
  };
}

class TraceStore {
  constructor({ root = process.cwd(), dir = null, maxTraces = 200 } = {}) {
    this.root = root;
    this.dir = dir
      ? (path.isAbsolute(dir) ? dir : path.resolve(root, dir))
      : path.join(root, 'data', 'traces');
    const mt = Number(maxTraces);
    this.maxTraces = Number.isFinite(mt) && mt > 0 ? Math.max(1, Math.floor(mt)) : 200;

    this._traces = new Map();
    this._dirty = new Set();
    this._timers = new Map();
    this._pending = new Map();
    this._seq = new Map();
    this._seqCounter = 0;
  }

  _file(id) {
    return path.join(this.dir, id + '.json');
  }

  async init() {
    await fsp.mkdir(this.dir, { recursive: true });
    await this._prune();
  }

  async start(opts = {}) {
    const {
      sessionId = null,
      profileId = null,
      model = null,
      userMessage = '',
      title = '',
    } = opts || {};

    let id;
    do {
      id = newTraceId();
    } while (this._traces.has(id));

    const trace = {
      id,
      sessionId: sessionId === null || sessionId === undefined ? null : String(sessionId),
      profileId: profileId === null || profileId === undefined ? null : String(profileId),
      model: model === null || model === undefined ? null : String(model),
      title: title === null || title === undefined ? '' : String(title),
      userMessage: truncateText(userMessage, USER_MESSAGE_LIMIT),
      startedAt: Date.now(),
      endedAt: null,
      ok: null,
      error: null,
      events: [],
      summary: null,
      version: 1,
    };

    this._traces.set(id, trace);
    this._seq.set(id, ++this._seqCounter);
    this._dirty.add(id);
    try {
      await this._queueSave(id);
    } catch (err) {
      this._traces.delete(id);
      this._dirty.delete(id);
      this._seq.delete(id);
      const timer = this._timers.get(id);
      if (timer) {
        clearTimeout(timer);
        this._timers.delete(id);
      }
      throw err;
    }

    try {
      await this._prune();
    } catch { /* prune не должен ломать старт трассы */ }
    return cloneJson(trace);
  }

  async append(id, event = {}) {
    assertValidTraceId(id);
    const trace = await this._getForWrite(id);
    const saved = sanitizeEvent(event);
    trace.events.push(saved);
    this._dirty.add(id);
    this._scheduleSave(id);
    return cloneJson(saved);
  }

  async finish(id, patch = {}) {
    assertValidTraceId(id);
    const trace = await this._getForWrite(id);
    const p = patch && typeof patch === 'object' ? patch : {};

    trace.endedAt = p.endedAt !== undefined && p.endedAt !== null && Number.isFinite(Number(p.endedAt))
      ? Number(p.endedAt)
      : Date.now();
    trace.ok = !!p.ok;
    trace.error = p.error === null || p.error === undefined ? null : String(p.error);
    const summary = summarizeTrace(trace);
    trace.summary = summary;

    const timer = this._timers.get(id);
    if (timer) {
      clearTimeout(timer);
      this._timers.delete(id);
    }
    this._dirty.add(id);
    await this._queueSave(id);
    return cloneJson(summary);
  }

  async get(id) {
    if (!isValidTraceId(id)) return null;
    if (this._traces.has(id)) return cloneJson(this._traces.get(id));
    try {
      const trace = await this._loadFromDisk(id);
      return trace ? cloneJson(trace) : null;
    } catch {
      return null;
    }
  }

  async list(opts = {}) {
    const { limit = 50, sessionId = null } = opts || {};
    const limNum = Number(limit);
    const max = limit === null || limit === undefined || limit === ''
      ? 50
      : (Number.isFinite(limNum) ? Math.max(0, Math.min(5000, Math.floor(limNum))) : 50);
    if (max === 0) return [];

    const ids = new Set();
    try {
      const names = await fsp.readdir(this.dir);
      for (const name of names) {
        if (!name.endsWith('.json')) continue;
        const id = name.slice(0, -5);
        if (isValidTraceId(id)) ids.add(id);
      }
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
    }
    for (const id of this._traces.keys()) ids.add(id);

    const items = [];
    for (const id of ids) {
      let trace = this._traces.get(id);
      let mtimeMs = 0;
      if (!trace) {
        try {
          const st = await fsp.stat(this._file(id));
          if (!st.isFile()) continue;
          mtimeMs = Number(st.mtimeMs) || 0;
          trace = await this._loadFromDisk(id);
        } catch {
          continue;
        }
      }
      if (!trace) continue;
      if (sessionId !== null && sessionId !== undefined && String(trace.sessionId) !== String(sessionId)) continue;

      const summary = summarizeTrace(trace);
      items.push({
        seq: this._seq.get(id) || 0,
        mtimeMs,
        entry: {
          id: trace.id || id,
          sessionId: trace.sessionId ?? null,
          title: trace.title ?? '',
          model: trace.model ?? null,
          startedAt: Number(trace.startedAt) || 0,
          endedAt: trace.endedAt ?? null,
          ok: trace.ok ?? null,
          error: trace.error ?? null,
          durationMs: summary.durationMs,
          eventsCount: Array.isArray(trace.events) ? trace.events.length : 0,
          toolCalls: summary.toolCalls,
          modelCalls: summary.modelCalls,
          tokens: summary.tokens,
          summary,
        },
      });
    }

    items.sort((a, b) =>
      (b.entry.startedAt - a.entry.startedAt) ||
      (b.seq - a.seq) ||
      (b.mtimeMs - a.mtimeMs) ||
      (a.entry.id < b.entry.id ? 1 : a.entry.id > b.entry.id ? -1 : 0)
    );
    return items.slice(0, max).map((it) => it.entry);
  }

  async remove(id) {
    if (!isValidTraceId(id)) return false;
    return this._removeInternal(id);
  }

  _scheduleSave(id) {
    if (this._timers.has(id)) return;
    const timer = setTimeout(() => {
      this._timers.delete(id);
      this._queueSave(id).catch(() => {});
    }, SAVE_DELAY_MS);
    if (typeof timer.unref === 'function') timer.unref();
    this._timers.set(id, timer);
  }

  _queueSave(id) {
    const prev = this._pending.get(id) || Promise.resolve();
    const run = prev.catch(() => {}).then(async () => {
      if (!this._dirty.has(id)) return;
      const trace = this._traces.get(id);
      if (!trace) {
        this._dirty.delete(id);
        return;
      }
      const json = JSON.stringify(trace);
      this._dirty.delete(id);
      try {
        await this._writeJson(id, json);
      } catch (err) {
        if (this._traces.has(id)) this._dirty.add(id);
        throw err;
      }
    });
    let tracked;
    tracked = run.finally(() => {
      if (this._pending.get(id) === tracked) this._pending.delete(id);
    });
    this._pending.set(id, tracked);
    return tracked;
  }

  async _writeJson(id, json) {
    await fsp.mkdir(this.dir, { recursive: true });
    const tmp = path.join(
      this.dir,
      `.${id}.${process.pid}.${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}.tmp`
    );
    try {
      await fsp.writeFile(tmp, json, 'utf8');
      await fsp.rename(tmp, this._file(id));
    } catch (err) {
      try { await fsp.unlink(tmp); } catch { /* */ }
      throw err;
    }
  }

  async _loadFromDisk(id) {
    let raw;
    try {
      raw = await fsp.readFile(this._file(id), 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') return null;
      throw err;
    }
    let trace;
    try {
      trace = JSON.parse(raw);
    } catch {
      const err = new Error(`Corrupted trace file: ${id}`);
      err.code = 'EIO';
      throw err;
    }
    if (!trace || typeof trace !== 'object' || Array.isArray(trace)) {
      const err = new Error(`Corrupted trace file: ${id}`);
      err.code = 'EIO';
      throw err;
    }
    if (!Array.isArray(trace.events)) trace.events = [];
    return trace;
  }

  async _getForWrite(id) {
    if (this._traces.has(id)) return this._traces.get(id);
    const trace = await this._loadFromDisk(id);
    if (!trace) throw notFoundError(id);
    this._traces.set(id, trace);
    this._seq.set(id, ++this._seqCounter);
    return trace;
  }

  async _removeInternal(id) {
    const timer = this._timers.get(id);
    if (timer) {
      clearTimeout(timer);
      this._timers.delete(id);
    }
    const pending = this._pending.get(id);
    if (pending) {
      try { await pending; } catch { /* */ }
    }
    const inMemory = this._traces.delete(id);
    this._dirty.delete(id);
    this._seq.delete(id);

    let existed = false;
    try {
      await fsp.unlink(this._file(id));
      existed = true;
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
    }
    return existed || inMemory;
  }

  async _prune() {
    let names;
    try {
      names = await fsp.readdir(this.dir);
    } catch (err) {
      if (err && err.code === 'ENOENT') return { removed: 0, kept: 0 };
      throw err;
    }

    const ids = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -5);
      if (isValidTraceId(id)) ids.push(id);
    }
    if (ids.length <= this.maxTraces) return { removed: 0, kept: ids.length };

    const items = [];
    for (const id of ids) {
      const file = this._file(id);
      let mtimeMs = 0;
      try {
        const st = await fsp.stat(file);
        if (!st.isFile()) continue;
        mtimeMs = Number(st.mtimeMs) || 0;
      } catch {
        continue;
      }
      let startedAt = 0;
      const mem = this._traces.get(id);
      if (mem) {
        startedAt = Number(mem.startedAt) || 0;
      } else {
        try {
          const trace = JSON.parse(await fsp.readFile(file, 'utf8'));
          startedAt = Number(trace && trace.startedAt) || 0;
        } catch {
          continue;
        }
      }
      items.push({ id, startedAt, mtimeMs, seq: this._seq.get(id) || 0 });
    }

    items.sort((a, b) =>
      (b.startedAt - a.startedAt) ||
      (b.seq - a.seq) ||
      (b.mtimeMs - a.mtimeMs) ||
      (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
    );

    let removed = 0;
    for (const it of items.slice(this.maxTraces)) {
      try {
        if (await this._removeInternal(it.id)) removed++;
      } catch { /* */ }
    }
    return { removed, kept: items.length - removed };
  }
}

module.exports = { TraceStore, summarizeTrace };
