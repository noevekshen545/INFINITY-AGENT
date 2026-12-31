'use strict';
/**
 * Единые контрольные точки «файлы + сообщения».
 * Снимок сессии (JSON) + список snapshot-пакетов изменений файлов после точки.
 * Восстановление: сначала откатываются файловые снапшоты в обратном порядке, затем
 * сообщения/состояние сессии возвращаются к сохранённому снимку.
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

function safeId(v, fallback = 'default') {
  const s = String(v == null ? '' : v).replace(/[^\w.-]/g, '_').slice(0, 100);
  return s || fallback;
}

function cloneJson(v) {
  return JSON.parse(JSON.stringify(v));
}

function collectSnapshotIds(messages) {
  const out = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || !Array.isArray(m.toolCalls)) continue;
    for (const tc of m.toolCalls) if (tc && tc.snapshot) out.push(String(tc.snapshot));
  }
  return out;
}

class CheckpointStore {
  constructor({ root, dataDir = null, dir = null, maxPerSession = 20 } = {}) {
    this.root = root || process.cwd();
    this.dir = dir || path.join(dataDir || path.join(this.root, 'data'), 'checkpoints');
    this.maxPerSession = Math.max(1, Number(maxPerSession) || 20);
  }

  _sessionDir(sessionId) { return path.join(this.dir, safeId(sessionId)); }

  async _save(sessionId, record) {
    const dir = this._sessionDir(sessionId);
    await fsp.mkdir(dir, { recursive: true });
    const file = path.join(dir, `${safeId(record.id)}.json`);
    const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
    const payload = JSON.stringify(record, null, 2);
    try {
      await fsp.writeFile(tmp, payload, 'utf8');
      await fsp.rename(tmp, file);
    } catch {
      try { await fsp.unlink(tmp); } catch { /* */ }
      await fsp.writeFile(file, payload, 'utf8');
    }
    await this._prune(sessionId);
  }

  async _prune(sessionId) {
    const dir = this._sessionDir(sessionId);
    let files = [];
    try { files = (await fsp.readdir(dir)).filter((f) => f.endsWith('.json')); } catch { return; }
    if (files.length <= this.maxPerSession) return;
    const metas = [];
    for (const f of files) {
      try {
        const rec = JSON.parse(await fsp.readFile(path.join(dir, f), 'utf8'));
        metas.push({ f, at: Number(rec.at) || 0 });
      } catch { metas.push({ f, at: 0 }); }
    }
    metas.sort((a, b) => b.at - a.at);
    for (const m of metas.slice(this.maxPerSession)) {
      try { await fsp.unlink(path.join(dir, m.f)); } catch { /* */ }
    }
  }

  _meta(rec) {
    return {
      id: rec.id, sessionId: rec.sessionId, label: rec.label || '', at: rec.at,
      messageCount: rec.messageCount || 0, workspace: rec.workspace || null,
      snapshotIds: Array.isArray(rec.snapshotIds) ? rec.snapshotIds.slice() : [],
    };
  }

  async create({ sessionId, session, label = '', workspace = null } = {}) {
    const sid = String(sessionId || (session && session.id) || '').trim();
    if (!sid) throw new Error('Не указан id сессии');
    if (!session || typeof session !== 'object') throw new Error('Нет данных сессии для checkpoint');
    const now = Date.now();
    const id = 'cp-' + now.toString(36) + '-' + crypto.randomBytes(3).toString('hex');
    const clone = cloneJson(session);
    const rec = {
      version: 1, id, sessionId: sid, label: String(label || '').trim().slice(0, 160),
      at: now, messageCount: Array.isArray(clone.messages) ? clone.messages.length : 0,
      workspace: workspace || clone.workspace || null,
      snapshotIds: collectSnapshotIds(clone.messages),
      session: clone,
    };
    await this._save(sid, rec);
    return this._meta(rec);
  }

  async list(sessionId) {
    const dir = this._sessionDir(sessionId);
    let files = [];
    try { files = (await fsp.readdir(dir)).filter((f) => f.endsWith('.json')); } catch { return []; }
    const out = [];
    for (const f of files) {
      try {
        const rec = JSON.parse(await fsp.readFile(path.join(dir, f), 'utf8'));
        out.push(this._meta(rec));
      } catch { /* битый файл */ }
    }
    out.sort((a, b) => (b.at || 0) - (a.at || 0));
    return out;
  }

  async get(sessionId, id) {
    try {
      const rec = JSON.parse(await fsp.readFile(path.join(this._sessionDir(sessionId), `${safeId(id)}.json`), 'utf8'));
      return rec && rec.session ? rec : null;
    } catch { return null; }
  }

  async remove(sessionId, id) {
    try { await fsp.unlink(path.join(this._sessionDir(sessionId), `${safeId(id)}.json`)); return true; } catch { return false; }
  }

  /** Применить снимок сессии к текущему объекту (сохраняя ссылку на объект для активной сессии). */
  applySessionSnapshot(current, snapshot) {
    if (!current || !snapshot) return current;
    for (const k of Object.keys(current)) {
      if (!(k in snapshot) && k !== 'id') delete current[k];
    }
    for (const [k, v] of Object.entries(cloneJson(snapshot))) current[k] = v;
    return current;
  }

  /**
   * Восстановить checkpoint: откатить файловые снапшоты, созданные после точки, и вернуть снимок сессии.
   * Файлы, изменённые вне снапшотов (например shell), этим не откатываются — для них нужен git.
   */
  async restore({ sessionId, id, currentSession = null, snapshotStore = null } = {}) {
    const rec = await this.get(sessionId, id);
    if (!rec) return { ok: false, error: 'Контрольная точка не найдена' };
    const cp = rec.session;
    const curMsgs = currentSession && Array.isArray(currentSession.messages) ? currentSession.messages : [];
    const cpCount = Math.max(0, Number(rec.messageCount) || 0);
    const laterMsgs = curMsgs.slice(cpCount);
    const snapIds = collectSnapshotIds(laterMsgs).filter((x) => !rec.snapshotIds.includes(x));
    let restoredSnapshots = 0;
    const snapshotErrors = [];
    if (snapshotStore && typeof snapshotStore.restore === 'function') {
      for (const batchId of snapIds.reverse()) {
        try {
          const r = await snapshotStore.restore(batchId, { sessionId });
          if (r && r.ok) restoredSnapshots++;
          else snapshotErrors.push({ batchId, error: r && r.error || 'ошибка отката' });
        } catch (e) { snapshotErrors.push({ batchId, error: e.message || String(e) }); }
      }
    }
    let session = null;
    if (currentSession) {
      session = this.applySessionSnapshot(currentSession, cp);
    } else {
      session = cloneJson(cp);
    }
    return {
      ok: true, checkpoint: this._meta(rec), session,
      restoredSnapshots, snapshotErrors,
      filesRolledBack: restoredSnapshots,
      messageCount: cpCount,
    };
  }
}

module.exports = { CheckpointStore, collectSnapshotIds };
