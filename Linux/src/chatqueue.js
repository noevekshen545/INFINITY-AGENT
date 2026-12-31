'use strict';
/**
 * Очередь сообщений чата (data/queue.json).
 * Сообщения, которые пользователь отправляет, пока агент работает, встают в очередь
 * своей сессии. Порядок элементов в массиве — порядок отправки.
 * Элемент: { id, sessionId, text, attachments, workspace, createdAt, updatedAt }
 */
const fsp = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const { sliceSafe } = require('./textsafe');

function normalizeAttachments(list) {
  return (Array.isArray(list) ? list : [])
    .slice(0, 5)
    .map((a) => ({
      name: sliceSafe(String((a && a.name) || ''), 120),
      path: sliceSafe(String((a && a.path) || ''), 200),
      size: Number(a && a.size) || 0,
      ...(a && a.text ? { text: sliceSafe(String(a.text), 50000) } : {}),
    }))
    .filter((a) => a.name);
}

class ChatQueue {
  constructor(root) {
    this.root = root;
    this.file = path.join(root, 'data', 'queue.json');
    this.items = [];
    this.listeners = new Set();
  }

  async init() {
    try {
      const data = JSON.parse(await fsp.readFile(this.file, 'utf8'));
      const arr = Array.isArray(data) ? data : (Array.isArray(data.items) ? data.items : []);
      this.items = arr.filter((t) => t && typeof t === 'object' && t.id && (t.text || (t.attachments && t.attachments.length)));
    } catch { this.items = []; }
  }

  async save() {
    await fsp.mkdir(path.dirname(this.file), { recursive: true });
    await fsp.writeFile(this.file, JSON.stringify({ items: this.items }, null, 2), 'utf8');
  }

  newId() {
    return 'q-' + Date.now().toString(36) + '-' + crypto.randomBytes(2).toString('hex');
  }

  on(fn) {
    if (typeof fn === 'function') this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  _emit(type, payload = {}) {
    for (const fn of [...this.listeners]) {
      try { fn({ type, ...payload }); } catch { /* слушатель не должен ломать очередь */ }
    }
  }

  public(t) {
    if (!t) return null;
    return {
      id: t.id,
      sessionId: t.sessionId || null,
      text: t.text || '',
      attachments: Array.isArray(t.attachments) ? t.attachments : [],
      workspace: t.workspace || null,
      createdAt: t.createdAt || Date.now(),
      updatedAt: t.updatedAt || t.createdAt || Date.now(),
    };
  }

  /** Все элементы (без фильтра) или очередь конкретной сессии (null — новый чат без id). */
  list(sessionId) {
    const arr = sessionId === undefined
      ? this.items
      : this.items.filter((t) => ((t.sessionId || null) === (sessionId || null)));
    return arr.map((t) => this.public(t));
  }

  get(id) { return this.items.find((t) => t.id === id) || null; }

  async add({ sessionId = null, text = '', attachments = [], workspace = null }) {
    const cleanText = sliceSafe(String(text || '').trim(), 8000);
    const atts = normalizeAttachments(attachments);
    if (!cleanText && !atts.length) throw new Error('Пустое сообщение');
    const now = Date.now();
    const item = {
      id: this.newId(),
      sessionId: sessionId ? String(sessionId) : null,
      text: cleanText,
      attachments: atts,
      workspace: workspace ? String(workspace) : null,
      createdAt: now,
      updatedAt: now,
    };
    this.items.push(item);
    await this.save();
    this._emit('added', { id: item.id, sessionId: item.sessionId, item: this.public(item) });
    return this.public(item);
  }

  async update(id, patch = {}) {
    const t = this.get(id);
    if (!t) return null;
    if ('text' in patch) {
      const v = sliceSafe(String(patch.text || '').trim(), 8000);
      if (!v && !(t.attachments && t.attachments.length)) throw new Error('Пустое сообщение');
      t.text = v;
    }
    if ('attachments' in patch) t.attachments = normalizeAttachments(patch.attachments);
    if ('sessionId' in patch) t.sessionId = patch.sessionId ? String(patch.sessionId) : null;
    t.updatedAt = Date.now();
    await this.save();
    this._emit('updated', { id: t.id, sessionId: t.sessionId || null, item: this.public(t) });
    return this.public(t);
  }

  async remove(id) {
    const i = this.items.findIndex((t) => t.id === id);
    if (i < 0) return false;
    const [removed] = this.items.splice(i, 1);
    await this.save();
    this._emit('removed', { id, sessionId: removed.sessionId || null, item: this.public(removed) });
    return true;
  }

  /**
   * Изменить порядок элементов сессии. ids — желаемый порядок id этой сессии.
   * Элементы других сессий остаются на своих местах.
   */
  async reorder(sessionId, ids) {
    const sid = sessionId || null;
    const sess = this.items.filter((t) => (t.sessionId || null) === sid);
    const byId = new Map(sess.map((t) => [t.id, t]));
    const ordered = [];
    for (const id of (Array.isArray(ids) ? ids : [])) {
      const t = byId.get(id);
      if (t && !ordered.includes(t)) ordered.push(t);
    }
    for (const t of sess) if (!ordered.includes(t)) ordered.push(t);
    // расставляем переупорядоченные элементы сессии по тем же позициям в общем массиве
    let k = 0;
    for (let i = 0; i < this.items.length; i++) {
      if ((this.items[i].sessionId || null) === sid) this.items[i] = ordered[k++];
    }
    await this.save();
    this._emit('reordered', { sessionId: sid });
    return this.list(sid);
  }

  /** Перенести элементы из одной сессии в другую (например, новый чат получил sessionId в meta). */
  async reassign(fromSessionId, toSessionId) {
    const from = fromSessionId || null;
    const to = toSessionId ? String(toSessionId) : null;
    if (!to) throw new Error('Нужен toSessionId');
    let changed = 0;
    for (const t of this.items) {
      if ((t.sessionId || null) === from) { t.sessionId = to; t.updatedAt = Date.now(); changed++; }
    }
    if (changed) {
      await this.save();
      this._emit('reassigned', { fromSessionId: from, sessionId: to });
    }
    return this.list();
  }

  async clear(sessionId) {
    const sid = sessionId || null;
    const before = this.items.length;
    this.items = this.items.filter((t) => (t.sessionId || null) !== sid);
    const removed = before - this.items.length;
    if (removed) {
      await this.save();
      this._emit('cleared', { sessionId: sid });
    }
    return removed;
  }

  stats() {
    const sessions = new Set();
    for (const t of this.items) if (t.sessionId) sessions.add(t.sessionId);
    return { total: this.items.length, queued: this.items.length, sessions: sessions.size };
  }
}

module.exports = { ChatQueue };
