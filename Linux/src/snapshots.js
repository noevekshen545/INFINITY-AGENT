'use strict';
/**
 * Снапшоты файлов перед изменениями (write_file / edit_file) — основа отката.
 *
 * Каждый вызов инструмента, меняющий файл, получает «пакет» (batch):
 *   data/snapshots/<sessionId>/<batchId>/meta.json  — что менялось (absPath, existed, backup)
 *   data/snapshots/<sessionId>/<batchId>/0.bak      — содержимое файла до правки
 * Если файла до правки не было (existed:false), откат удаляет созданный файл.
 * Восстановление — restore(batchId): возвращает файлы к состоянию до вызова.
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const MAX_BATCHES = 300;
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_FILE_BYTES = 6 * 1024 * 1024;

class SnapshotStore {
  constructor(root, { maxBatches = MAX_BATCHES, maxAgeMs = MAX_AGE_MS, dir = null } = {}) {
    this.root = root;
    this.dir = dir || path.join(root, 'data', 'snapshots');
    this.maxBatches = maxBatches;
    this.maxAgeMs = maxAgeMs;
    this._recordsSincePrune = 0;
    this._pruning = null;
  }

  _safeId(v, fallback = 'default') {
    const s = String(v === null || v === undefined ? '' : v).replace(/[^\w.-]/g, '_').slice(0, 80);
    return s || fallback;
  }

  _newBatchId() {
    return 's-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
  }

  /**
   * Запомнить файл перед изменением. Возвращает { batchId, file } или null,
   * если файл слишком большой/недоступен (тогда снапшот не делается, но правка не блокируется).
   */
  async record({ sessionId = null, toolCallId = null, tool = '', absPath, rootDir = null } = {}) {
    if (!absPath) return null;
    const abs = path.resolve(String(absPath));
    let existed = false;
    let size = 0;
    try {
      const st = await fsp.stat(abs);
      if (st.isFile()) { existed = true; size = st.size; }
    } catch { existed = false; }
    if (existed && size > MAX_FILE_BYTES) return null;
    const root = rootDir ? path.resolve(String(rootDir)) : null;
    let relPath = path.basename(abs);
    if (root) {
      const rel = path.relative(root, abs);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) relPath = rel.replace(/\\/g, '/');
    }
    const batchId = this._newBatchId();
    const bdir = path.join(this.dir, this._safeId(sessionId), batchId);
    try {
      await fsp.mkdir(bdir, { recursive: true });
      let backup = null;
      if (existed) {
        backup = '0.bak';
        await fsp.copyFile(abs, path.join(bdir, backup));
      }
      const meta = {
        batchId,
        sessionId: sessionId ? String(sessionId) : null,
        toolCallId: toolCallId ? String(toolCallId) : null,
        tool: String(tool || ''),
        ts: Date.now(),
        root,
        files: [{ relPath, absPath: abs, existed, backup, bytesBefore: size }],
      };
      await fsp.writeFile(path.join(bdir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8');
      this._maybePrune();
      return { batchId, file: relPath, existed, size };
    } catch {
      try { await fsp.rm(bdir, { recursive: true, force: true }); } catch { /* */ }
      return null;
    }
  }

  /** Найти каталог пакета по batchId (с известной сессией — быстрее). */
  async _findBatchDir(batchId, sessionId = null) {
    const safe = this._safeId(batchId);
    if (!/^s-[\w.-]+$/.test(safe)) return null;
    if (sessionId) {
      const d = path.join(this.dir, this._safeId(sessionId), safe);
      if (fs.existsSync(path.join(d, 'meta.json'))) return { dir: d, sessionId: this._safeId(sessionId) };
    }
    let sessions = [];
    try { sessions = await fsp.readdir(this.dir, { withFileTypes: true }); } catch { return null; }
    for (const s of sessions) {
      if (!s.isDirectory()) continue;
      const d = path.join(this.dir, s.name, safe);
      if (fs.existsSync(path.join(d, 'meta.json'))) return { dir: d, sessionId: s.name };
    }
    return null;
  }

  async get(batchId, sessionId = null) {
    const found = await this._findBatchDir(batchId, sessionId);
    if (!found) return null;
    try {
      const meta = JSON.parse(await fsp.readFile(path.join(found.dir, 'meta.json'), 'utf8'));
      return { ...meta, dir: found.dir };
    } catch { return null; }
  }

  /** Список пакетов (новые первыми). sessionId=null → по всем сессиям. */
  async list({ sessionId = null, limit = 50 } = {}) {
    const out = [];
    let sessions = [];
    try { sessions = await fsp.readdir(this.dir, { withFileTypes: true }); } catch { return out; }
    for (const s of sessions) {
      if (!s.isDirectory()) continue;
      if (sessionId !== null && sessionId !== undefined && s.name !== this._safeId(sessionId)) continue;
      let batches = [];
      try { batches = await fsp.readdir(path.join(this.dir, s.name), { withFileTypes: true }); } catch { continue; }
      for (const b of batches) {
        if (!b.isDirectory()) continue;
        try {
          const meta = JSON.parse(await fsp.readFile(path.join(this.dir, s.name, b.name, 'meta.json'), 'utf8'));
          out.push({
            batchId: meta.batchId, sessionId: meta.sessionId, toolCallId: meta.toolCallId, tool: meta.tool,
            ts: meta.ts, files: (meta.files || []).map((f) => ({ relPath: f.relPath, existed: f.existed, bytesBefore: f.bytesBefore })),
          });
        } catch { /* битый пакет */ }
      }
    }
    out.sort((a, b) => (b.ts || 0) - (a.ts || 0));
    return out.slice(0, Math.max(1, Math.min(Number(limit) || 50, 500)));
  }

  /**
   * Откатить пакет: вернуть файлы к состоянию до вызова инструмента.
   * @returns {{ok:boolean, batchId:string, tool?:string, restored?:Array, error?:string}}
   */
  async restore(batchId, { sessionId = null } = {}) {
    const found = await this._findBatchDir(batchId, sessionId);
    if (!found) return { ok: false, batchId, error: 'Снапшот не найден (возможно, уже удалён по сроку хранения)' };
    let meta;
    try { meta = JSON.parse(await fsp.readFile(path.join(found.dir, 'meta.json'), 'utf8')); }
    catch { return { ok: false, batchId, error: 'Повреждён meta.json снапшота' }; }
    const restored = [];
    for (const f of [...(meta.files || [])].reverse()) {
      const abs = path.resolve(String(f.absPath || ''));
      // Защита: восстанавливаем только внутри корня, для которого снят снапшот
      if (meta.root) {
        const rel = path.relative(path.resolve(meta.root), abs);
        if (rel.startsWith('..') || path.isAbsolute(rel)) { restored.push({ path: f.relPath, action: 'skipped' }); continue; }
      }
      try {
        if (f.existed) {
          if (f.backup && fs.existsSync(path.join(found.dir, f.backup))) {
            await fsp.mkdir(path.dirname(abs), { recursive: true });
            await fsp.copyFile(path.join(found.dir, f.backup), abs);
            restored.push({ path: f.relPath, action: 'restored' });
          } else {
            restored.push({ path: f.relPath, action: 'missing_backup' });
          }
        } else {
          try { await fsp.unlink(abs); restored.push({ path: f.relPath, action: 'deleted' }); }
          catch (e) {
            if (e.code === 'ENOENT') restored.push({ path: f.relPath, action: 'already_absent' });
            else restored.push({ path: f.relPath, action: 'error', error: e.message });
          }
        }
      } catch (e) {
        restored.push({ path: f.relPath, action: 'error', error: e.message });
      }
    }
    return { ok: true, batchId, tool: meta.tool, toolCallId: meta.toolCallId, restored };
  }

  _maybePrune() {
    this._recordsSincePrune++;
    if (this._recordsSincePrune < 20 || this._pruning) return;
    this._recordsSincePrune = 0;
    this._pruning = this.prune().catch(() => {}).finally(() => { this._pruning = null; });
  }

  /** Удалить старые/лишние пакеты. */
  async prune() {
    const now = Date.now();
    const all = [];
    let sessions = [];
    try { sessions = await fsp.readdir(this.dir, { withFileTypes: true }); } catch { return { removed: 0 }; }
    for (const s of sessions) {
      if (!s.isDirectory()) continue;
      const sdir = path.join(this.dir, s.name);
      let batches = [];
      try { batches = await fsp.readdir(sdir, { withFileTypes: true }); } catch { continue; }
      for (const b of batches) {
        if (!b.isDirectory()) continue;
        const bdir = path.join(sdir, b.name);
        let ts = 0;
        try { ts = (await fsp.stat(path.join(bdir, 'meta.json'))).mtimeMs; } catch { ts = 0; }
        all.push({ sdir, bdir, ts });
      }
    }
    all.sort((a, b) => b.ts - a.ts);
    let removed = 0;
    for (let i = 0; i < all.length; i++) {
      const old = i >= this.maxBatches || (now - all[i].ts) > this.maxAgeMs;
      if (!old) continue;
      try { await fsp.rm(all[i].bdir, { recursive: true, force: true }); removed++; } catch { /* */ }
    }
    // подчистить пустые каталоги сессий
    for (const s of sessions) {
      if (!s.isDirectory()) continue;
      const sdir = path.join(this.dir, s.name);
      try { if (!(await fsp.readdir(sdir)).length) await fsp.rmdir(sdir); } catch { /* */ }
    }
    return { removed, kept: Math.min(all.length, this.maxBatches) };
  }
}

module.exports = { SnapshotStore };
