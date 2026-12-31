'use strict';
/**
 * Реестр суб-агентов (delegate_task): кто запущен, кем, сколько работает,
 * статус, шаги/инструменты, результат и события для live-просмотра сессии.
 * Хранится в памяти + data/subagents.json (последние N записей).
 */
const fsp = require('fs').promises;
const path = require('path');
const crypto = require('crypto');

const MAX_RECORDS = 60;
const MAX_EVENTS = 700;
const MAX_EVENT_TEXT = 12000;

class SubagentStore {
  constructor(root) {
    this.root = root;
    this.file = path.join(root, 'data', 'subagents.json');
    this.records = [];
    this.listeners = new Set();
    this._saveChain = Promise.resolve();
  }

  async init() {
    try {
      const data = JSON.parse(await fsp.readFile(this.file, 'utf8'));
      this.records = Array.isArray(data) ? data : (Array.isArray(data.agents) ? data.agents : []);
    } catch { this.records = []; }
    let changed = false;
    for (const r of this.records) {
      if (!r || typeof r !== 'object' || !r.id) continue;
      if (!Array.isArray(r.events)) r.events = [];
      if (r.status === 'running' || r.status === 'interrupted') {
        const now = Date.now();
        if (r.background === true && !r.stoppedByUser) {
          // Фоновые суб-агенты (delegate_task background / /bg) переживают перезапуск и возобновляются.
          if (r.status !== 'interrupted') {
            r.status = 'interrupted';
            r.interruptedAt = now;
            r.updatedAt = now;
            r.finishedAt = null;
            if (!r.events.some((e) => e && e.type === 'interrupted')) r.events.push({ type: 'interrupted', ts: now, message: 'Сервер перезапущен — задача будет продолжена автоматически' });
            changed = true;
          }
        } else if (r.status === 'running') {
          r.status = 'stopped';
          r.finishedAt = now;
          r.durationMs = Math.max(0, now - (r.startedAt || now));
          r.result = r.result || 'Сервер был перезапущен во время работы суб-агента.';
          if (!r.events.some((e) => e && e.type === 'stopped')) r.events.push({ type: 'stopped', ts: now });
          changed = true;
        }
      }
    }
    this.records = this.records.filter((r) => r && r.id);
    if (changed) this.save();
  }

  /** Вернуть прерванного фонового суб-агента в работу (та же запись, новая попытка выполнения). */
  async reopen(id) {
    const r = this.get(id);
    if (!r) return null;
    const now = Date.now();
    r.status = 'running';
    r.finishedAt = null;
    r.interruptedAt = null;
    r.resumedAt = now;
    r.stoppedByUser = false;
    r.lastError = null;
    r.steps = 0;
    r.result = '';
    if (!Array.isArray(r.events)) r.events = [];
    r.events.push({ type: 'resumed', ts: now });
    const pub = this.public(r);
    this._emit({ type: 'update', record: r, agent: pub });
    await this.save();
    return r;
  }

  /** Явная остановка суб-агента пользователем: запись больше не возобновляется. */
  async stop(id, { reason = 'user', result = '' } = {}) {
    const r = this.get(id);
    if (!r) return null;
    const now = Date.now();
    const wasRunning = r.status === 'running' || r.status === 'interrupted' || r.status === 'queued';
    r.status = 'stopped';
    r.stoppedByUser = true;
    r.stopReason = String(reason || 'user').slice(0, 60);
    if (wasRunning) r.finishedAt = now;
    r.result = result || r.result || 'Суб-агент остановлен пользователем.';
    r.updatedAt = now;
    if (!Array.isArray(r.events)) r.events = [];
    if (!r.events.some((e) => e && e.type === 'stopped' && e.ts >= now - 1)) r.events.push({ type: 'stopped', ts: now, message: r.result });
    const pub = this.public(r);
    this._emit({ type: 'update', record: r, agent: pub });
    await this.save();
    return pub;
  }

  async save() {
    const snapshot = JSON.stringify({ agents: this.records }, null, 2);
    this._saveChain = this._saveChain.then(async () => {
      await fsp.mkdir(path.dirname(this.file), { recursive: true });
      await fsp.writeFile(this.file, snapshot, 'utf8');
    }).catch(() => {});
    return this._saveChain;
  }

  on(fn) {
    if (typeof fn === 'function') this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  _emit(obj) {
    for (const fn of [...this.listeners]) {
      try { fn(obj); } catch { /* слушатель не должен ломать суб-агента */ }
    }
  }

  newId() {
    return 'sub-' + Date.now().toString(36) + '-' + crypto.randomBytes(2).toString('hex');
  }

  public(r) {
    if (!r) return null;
    let toolCalls = 0;
    for (const e of (r.events || [])) if (e && e.type === 'tool_call') toolCalls++;
    const now = Date.now();
    const durationMs = r.finishedAt ? Math.max(0, r.finishedAt - (r.startedAt || r.finishedAt)) : Math.max(0, now - (r.startedAt || now));
    const res = String(r.result || '');
    return {
      id: r.id,
      parentSessionId: r.parentSessionId || null,
      parentSessionTitle: r.parentSessionTitle || '',
      goal: r.goal || '',
      context: r.context || '',
      status: r.status || 'running',
      background: !!r.background,
      notifyParent: !!r.notifyParent,
      resultDelivered: !!r.resultDelivered,
      stoppedByUser: !!r.stoppedByUser,
      stopReason: r.stopReason || null,
      startedAt: r.startedAt || 0,
      finishedAt: r.finishedAt || null,
      durationMs,
      steps: r.steps || 0,
      toolCalls,
      workspace: r.workspace || null,
      allowedTools: Array.isArray(r.allowedTools) ? r.allowedTools.slice() : null,
      maxSteps: Number(r.maxSteps) || 0,
      modelId: r.modelId || null,
      modelName: r.modelName || null,
      roleName: r.roleName || null,
      resultPreview: res ? res.replace(/\s+/g, ' ').slice(0, 240) : '',
    };
  }

  get(id) { return this.records.find((r) => r.id === id) || null; }

  list(sessionId) {
    let arr = this.records;
    if (sessionId !== undefined) {
      const sid = sessionId || null;
      arr = arr.filter((r) => (r.parentSessionId || null) === sid);
    }
    return [...arr].sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0)).map((r) => this.public(r));
  }

  detail(id) {
    const r = this.get(id);
    if (!r) return null;
    return { agent: this.public(r), events: r.events || [] };
  }

  async create({ parentSessionId = null, parentSessionTitle = '', goal = '', context = '', allowedTools = null, maxSteps = 0, workspace = null, background = false, notifyParent = false, modelId = null, modelName = null, roleName = null, rolePrompt = '' }) {
    const now = Date.now();
    const r = {
      id: this.newId(),
      parentSessionId: parentSessionId || null,
      parentSessionTitle: String(parentSessionTitle || '').slice(0, 120),
      goal: String(goal || '').slice(0, 4000),
      context: String(context || '').slice(0, 8000),
      allowedTools: Array.isArray(allowedTools) ? allowedTools.map(String) : null,
      maxSteps: Number(maxSteps) || 0,
      workspace: workspace || null,
      background: !!background,
      notifyParent: !!notifyParent,
      modelId: modelId ? String(modelId).slice(0, 80) : null,
      modelName: modelName ? String(modelName).slice(0, 120) : null,
      roleName: roleName ? String(roleName).slice(0, 60) : null,
      rolePrompt: rolePrompt ? String(rolePrompt).slice(0, 12000) : '',
      resultDelivered: false,
      stoppedByUser: false,
      stopReason: null,
      status: 'running',
      startedAt: now,
      finishedAt: null,
      steps: 0,
      result: '',
      events: [],
    };
    this.records.push(r);
    // ограничиваем историю: удаляем самые старые завершённые
    if (this.records.length > MAX_RECORDS) {
      const overflow = this.records.length - MAX_RECORDS;
      let removed = 0;
      for (let i = 0; i < this.records.length && removed < overflow;) {
        if (this.records[i].status !== 'running' && this.records[i].id !== r.id) { this.records.splice(i, 1); removed++; }
        else i++;
      }
    }
    await this.save();
    const pub = this.public(r);
    this._emit({ type: 'update', record: r, agent: pub });
    return pub;
  }

  async update(id, patch = {}) {
    const r = this.get(id);
    if (!r) return null;
    Object.assign(r, patch);
    const pub = this.public(r);
    this._emit({ type: 'update', record: r, agent: pub });
    return pub;
  }

  /** Добавить событие в ленту сессии суб-агента. Соседние дельты текста склеиваются для хранения. */
  addEvent(id, event) {
    const r = this.get(id);
    if (!r || !event) return;
    const ev = { ...event, ts: Date.now() };
    if (typeof ev.text === 'string' && ev.text.length > MAX_EVENT_TEXT) ev.text = ev.text.slice(0, MAX_EVENT_TEXT);
    if (typeof ev.resultPreview === 'string' && ev.resultPreview.length > 2000) ev.resultPreview = ev.resultPreview.slice(0, 2000);
    if (typeof ev.error === 'string' && ev.error.length > 2000) ev.error = ev.error.slice(0, 2000);
    if (typeof ev.message === 'string' && ev.message.length > 4000) ev.message = ev.message.slice(0, 4000);
    if (typeof ev.args === 'string' && ev.args.length > 1000) ev.args = ev.args.slice(0, 1000);
    // склейка подряд идущих дельт одного вида (для компактного хранения)
    const last = r.events[r.events.length - 1];
    if (ev.type === 'delta' && last && last.type === 'delta' && last.kind === ev.kind) {
      last.text = (last.text + ev.text);
      if (last.text.length > MAX_EVENT_TEXT) last.text = last.text.slice(-MAX_EVENT_TEXT);
    } else {
      r.events.push(ev);
      if (r.events.length > MAX_EVENTS) r.events.splice(0, r.events.length - MAX_EVENTS);
    }
    this._emit({ type: 'event', id: r.id, parentSessionId: r.parentSessionId || null, event: ev });
  }

  async finish(id, { status = 'done', result = '', steps = null, stoppedByUser = undefined } = {}) {
    const r = this.get(id);
    if (!r) return null;
    const now = Date.now();
    if (steps !== null && steps !== undefined) r.steps = steps;
    r.status = status;
    r.finishedAt = now;
    if (stoppedByUser !== undefined) r.stoppedByUser = !!stoppedByUser;
    r.result = String(result || '').slice(0, 16000);
    const pub = this.public(r);
    this._emit({ type: 'update', record: r, agent: pub });
    await this.save();
    return pub;
  }

  async remove(id) {
    const i = this.records.findIndex((r) => r.id === id);
    if (i < 0) return false;
    this.records.splice(i, 1);
    await this.save();
    this._emit({ type: 'removed', id });
    return true;
  }
}

module.exports = { SubagentStore };
