'use strict';
/**
 * Незавершённые рабочие задачи INFINITY-AGENT (data/work-tasks.json).
 *
 * Используется для автоматического продолжения работы после перезапуска сервера/приложения
 * (в стиле OpenCode): если ход агента или элемент очереди не был завершён, задача сохраняется
 * и после рестарта продолжается автоматически. Явная остановка пользователем (кнопка «Стоп»,
 * /stop, «Отправить сейчас» с заменой) помечает задачу stopped/stoppedByUser — такие задачи
 * больше не возобновляются.
 *
 * Формат файла:
 * { version: 1, tasks: [...], pausedSessions: { [sessionId]: { at, reason } } }
 */
const fsp = require('fs').promises;
const path = require('path');
const crypto = require('crypto');

const ACTIVE_STATUSES = ['running', 'interrupted', 'queued'];
const TERMINAL_STATUSES = ['done', 'error', 'stopped', 'superseded', 'paused'];
const PRUNE_MS = 7 * 24 * 3600 * 1000;

function newId() {
  return 'wt-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
}
function cleanStatus(s) {
  const v = String(s || '').trim().toLowerCase();
  return ACTIVE_STATUSES.includes(v) || TERMINAL_STATUSES.includes(v) ? v : 'interrupted';
}

class WorkTaskStore {
  constructor(root) {
    this.root = root;
    this.file = path.join(root, 'data', 'work-tasks.json');
    this.tasks = [];
    this.pausedSessions = {};
    this._saveChain = Promise.resolve();
  }

  async init() {
    try {
      const raw = JSON.parse(await fsp.readFile(this.file, 'utf8'));
      const arr = Array.isArray(raw) ? raw : (Array.isArray(raw && raw.tasks) ? raw.tasks : []);
      this.tasks = arr.filter((t) => t && typeof t === 'object' && t.id);
      const paused = raw && raw.pausedSessions && typeof raw.pausedSessions === 'object' ? raw.pausedSessions : {};
      this.pausedSessions = {};
      for (const [sid, info] of Object.entries(paused)) {
        if (!sid) continue;
        this.pausedSessions[sid] = {
          at: Number(info && info.at) || Date.now(),
          reason: String((info && info.reason) || 'user').slice(0, 60),
        };
      }
    } catch {
      this.tasks = [];
      this.pausedSessions = {};
    }
    const now = Date.now();
    let changed = false;
    // Незавершённые при прошлом запуске задачи становятся interrupted и подлежат возобновлению.
    for (const t of this.tasks) {
      if (!t || typeof t !== 'object' || !t.id) continue;
      if (!t.status) t.status = 'running';
      if (t.status === 'running' || t.status === 'queued') {
        t.status = 'interrupted';
        t.interruptedAt = now;
        t.updatedAt = now;
        changed = true;
      }
      if (!t.request || typeof t.request !== 'object') t.request = {};
    }
    // Чистим старые завершённые записи (активные и недавние сохраняем).
    const before = this.tasks.length;
    this.tasks = this.tasks.filter((t) => {
      if (ACTIVE_STATUSES.includes(t.status)) return true;
      const ts = Number(t.finishedAt || t.updatedAt || t.createdAt) || 0;
      return !ts || now - ts < PRUNE_MS;
    });
    if (this.tasks.length !== before) changed = true;
    if (changed) await this.save();
    return this.resumable();
  }

  async save() {
    const snapshot = JSON.stringify({
      version: 1,
      tasks: this.tasks,
      pausedSessions: this.pausedSessions,
    }, null, 2);
    const file = this.file;
    const tmp = file + '.tmp-' + process.pid + '-' + Date.now().toString(36);
    this._saveChain = this._saveChain.then(async () => {
      await fsp.mkdir(path.dirname(file), { recursive: true });
      try {
        await fsp.writeFile(tmp, snapshot, 'utf8');
        await fsp.rename(tmp, file);
      } catch {
        try { await fsp.unlink(tmp); } catch { /* */ }
        await fsp.writeFile(file, snapshot, 'utf8');
      }
    }).catch(() => {});
    return this._saveChain;
  }

  get(id) {
    return this.tasks.find((t) => t && t.id === String(id || '')) || null;
  }

  list() {
    return this.tasks.map((t) => this.public(t));
  }

  public(t) {
    if (!t) return null;
    const req = t.request || {};
    return {
      id: t.id,
      sessionId: t.sessionId || null,
      kind: t.kind || 'chat',
      status: t.status,
      stoppedByUser: !!t.stoppedByUser,
      stopReason: t.stopReason || null,
      attempts: Number(t.attempts) || 0,
      userSaved: !!t.userSaved,
      createdAt: t.createdAt || 0,
      updatedAt: t.updatedAt || 0,
      startedAt: t.startedAt || 0,
      finishedAt: t.finishedAt || null,
      interruptedAt: t.interruptedAt || null,
      lastError: t.lastError || null,
      messagePreview: String(req.displayMessage || req.message || '').replace(/\s+/g, ' ').slice(0, 200),
      goal: !!(req.goalSet || req.goalRun),
      mode: req.mode === 'plan' ? 'plan' : 'chat',
    };
  }

  summary() {
    const active = this.tasks.filter((t) => ACTIVE_STATUSES.includes(t.status) && !t.stoppedByUser).length;
    const paused = Object.keys(this.pausedSessions).length;
    const running = this.tasks.filter((t) => t.status === 'running').length;
    return { total: this.tasks.length, active, running, paused, pausedSessions: { ...this.pausedSessions } };
  }

  async create({ sessionId = null, kind = 'chat', request = {}, status = 'running' } = {}) {
    const now = Date.now();
    const task = {
      id: newId(),
      sessionId: sessionId ? String(sessionId) : null,
      kind: String(kind || 'chat').slice(0, 40),
      status: cleanStatus(status),
      stoppedByUser: false,
      stopReason: null,
      attempts: 1,
      userSaved: false,
      createdAt: now,
      updatedAt: now,
      startedAt: now,
      finishedAt: null,
      interruptedAt: null,
      lastError: null,
      request: request && typeof request === 'object' ? { ...request } : {},
    };
    this.tasks.push(task);
    await this.save();
    return task;
  }

  async update(id, patch = {}) {
    const t = this.get(id);
    if (!t) return null;
    const p = patch && typeof patch === 'object' ? patch : {};
    for (const [k, v] of Object.entries(p)) {
      if (k === 'id' || k === 'request') continue;
      if (k === 'status') t.status = cleanStatus(v);
      else t[k] = v;
    }
    t.updatedAt = Date.now();
    await this.save();
    return t;
  }

  async markDone(id, extra = {}) {
    return this.update(id, { ...extra, status: 'done', finishedAt: Date.now(), lastError: null });
  }
  async markError(id, error, extra = {}) {
    return this.update(id, { ...extra, status: 'error', finishedAt: Date.now(), lastError: String(error || 'ошибка').slice(0, 600) });
  }
  async markInterrupted(id, reason = '') {
    return this.update(id, { status: 'interrupted', interruptedAt: Date.now(), lastError: reason ? String(reason).slice(0, 600) : null });
  }

  /** Задачи, которые нужно автоматически продолжить после запуска сервера. */
  resumable() {
    return this.tasks
      .filter((t) => t && !t.stoppedByUser && (t.status === 'running' || t.status === 'interrupted' || t.status === 'queued'))
      .sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0));
  }

  /**
   * Явная остановка пользователем: активные задачи сессии помечаются stopped и больше не возобновляются.
   * pauseQueue=true — очередь этой сессии не запускается автоматически до нового действия пользователя.
   */
  async stopSession(sessionId, { reason = 'user', pauseQueue = true } = {}) {
    const sid = String(sessionId || '');
    const now = Date.now();
    const stopped = [];
    for (const t of this.tasks) {
      if (!t || String(t.sessionId || '') !== sid) continue;
      if (!ACTIVE_STATUSES.includes(t.status)) continue;
      t.status = 'stopped';
      t.stoppedByUser = true;
      t.stopReason = String(reason || 'user').slice(0, 60);
      t.finishedAt = now;
      t.updatedAt = now;
      stopped.push(t);
    }
    if (pauseQueue) this.pausedSessions[sid] = { at: now, reason: String(reason || 'user').slice(0, 60) };
    else delete this.pausedSessions[sid];
    await this.save();
    return stopped;
  }

  /** Новый явный запрос пользователя в сессии снимает паузу очереди и закрывает прерванные задачи как замещённые. */
  async supersedeSession(sessionId) {
    const sid = String(sessionId || '');
    const now = Date.now();
    let changed = false;
    if (this.pausedSessions[sid]) { delete this.pausedSessions[sid]; changed = true; }
    for (const t of this.tasks) {
      if (!t || String(t.sessionId || '') !== sid) continue;
      if (!ACTIVE_STATUSES.includes(t.status) || t.stoppedByUser) continue;
      t.status = 'superseded';
      t.finishedAt = now;
      t.updatedAt = now;
      changed = true;
    }
    if (changed) await this.save();
  }

  async pauseQueue(sessionId, reason = 'user') {
    const sid = String(sessionId || '');
    if (!sid) return;
    this.pausedSessions[sid] = { at: Date.now(), reason: String(reason || 'user').slice(0, 60) };
    await this.save();
  }

  async clearQueuePaused(sessionId) {
    const sid = String(sessionId || '');
    if (!sid || !this.pausedSessions[sid]) return false;
    delete this.pausedSessions[sid];
    await this.save();
    return true;
  }

  isQueuePaused(sessionId) {
    return !!(sessionId && this.pausedSessions[String(sessionId)]);
  }

  async forgetSession(sessionId) {
    const sid = String(sessionId || '');
    let changed = false;
    if (this.pausedSessions[sid]) { delete this.pausedSessions[sid]; changed = true; }
    // При удалении сессии её незавершённые задачи больше не актуальны.
    for (const t of this.tasks) {
      if (t && String(t.sessionId || '') === sid && ACTIVE_STATUSES.includes(t.status)) {
        t.status = 'superseded';
        t.finishedAt = Date.now();
        t.updatedAt = t.finishedAt;
        changed = true;
      }
    }
    if (changed) await this.save();
  }
}

module.exports = { WorkTaskStore, ACTIVE_STATUSES, TERMINAL_STATUSES };
