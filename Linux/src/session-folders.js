'use strict';
/**
 * Папки сессий (персональная организация списка чатов в профиле).
 * Хранит только названия папок и привязку sessionId → folderId в
 * data/session-folders.json; сами сессии остаются в data/sessions/*.json.
 */
const fsp = require('fs').promises;
const path = require('path');
const crypto = require('crypto');

const MAX_FOLDERS = 100;
const NAME_MAX = 60;
const FOLDER_ID_RE = /^f-[a-z0-9]{4,24}$/i;
const SESSION_ID_RE = /^[\w-]{1,100}$/;

function cleanFolderName(raw) {
  return String(raw === undefined || raw === null ? '' : raw)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, NAME_MAX);
}

class SessionFolderStore {
  /** @param {{root?: string, file?: string}} opts */
  constructor({ root = '', file = '' } = {}) {
    this.root = root || process.cwd();
    this.file = file || path.join(this.root, 'data', 'session-folders.json');
    this.state = { folders: [], assignments: {} };
    this._loaded = false;
    this._chain = Promise.resolve();
  }

  async init() {
    if (this._loaded) return this;
    await this._load();
    return this;
  }

  async _load() {
    let raw = null;
    try {
      raw = JSON.parse(await fsp.readFile(this.file, 'utf8'));
    } catch { raw = null; }
    this.state = this._normalize(raw);
    this._loaded = true;
  }

  _normalize(raw) {
    const folders = [];
    const seenIds = new Set();
    const seenNames = new Set();
    const rawFolders = raw && Array.isArray(raw.folders) ? raw.folders : [];
    for (const item of rawFolders) {
      if (!item || typeof item !== 'object') continue;
      const id = String(item.id || '').trim();
      const name = cleanFolderName(item.name);
      if (!id || !FOLDER_ID_RE.test(id) || !name || seenIds.has(id) || seenNames.has(name.toLowerCase())) continue;
      if (folders.length >= MAX_FOLDERS) break;
      seenIds.add(id);
      seenNames.add(name.toLowerCase());
      folders.push({ id, name, createdAt: Number(item.createdAt) || Date.now() });
    }
    const folderIds = new Set(folders.map((f) => f.id));
    const assignments = {};
    const rawAssign = raw && raw.assignments && typeof raw.assignments === 'object' ? raw.assignments : {};
    let count = 0;
    for (const [sid, fid] of Object.entries(rawAssign)) {
      if (count >= 5000) break;
      if (!SESSION_ID_RE.test(String(sid || ''))) continue;
      const folderId = String(fid || '');
      if (!folderIds.has(folderId)) continue;
      assignments[String(sid)] = folderId;
      count++;
    }
    return { folders, assignments };
  }

  async _save() {
    await fsp.mkdir(path.dirname(this.file), { recursive: true });
    const payload = { version: 1, folders: this.state.folders, assignments: this.state.assignments };
    // Атомарная замена: сначала пишем во временный файл рядом, потом переименовываем.
    const tmp = `${this.file}.${process.pid}.tmp`;
    try {
      await fsp.writeFile(tmp, JSON.stringify(payload, null, 2), 'utf8');
      await fsp.rename(tmp, this.file);
    } catch (e) {
      try { await fsp.unlink(tmp); } catch { /* уже нет */ }
      throw e;
    }
  }

  /** Сериализовать изменения, чтобы параллельные запросы не перезаписывали друг друга. */
  _mutate(fn) {
    const run = this._chain.then(async () => {
      if (!this._loaded) await this._load();
      const out = await fn();
      await this._save();
      return out;
    });
    this._chain = run.catch(() => {});
    return run;
  }

  _cloneFolder(f) { return f ? { ...f } : null; }

  summary() {
    return {
      folders: this.state.folders.map((f) => ({ ...f })),
      assignments: { ...this.state.assignments },
    };
  }

  folders() { return this.state.folders.map((f) => ({ ...f })); }
  assignments() { return { ...this.state.assignments }; }

  getFolder(id) {
    const f = this.state.folders.find((x) => x.id === String(id || ''));
    return f ? { ...f } : null;
  }

  folderOf(sessionId) {
    const id = String(sessionId || '');
    return this.state.assignments[id] || null;
  }

  _checkName(rawName, exceptId = null) {
    const name = cleanFolderName(rawName);
    if (!name) throw new Error('Укажи название папки');
    const low = name.toLowerCase();
    if (this.state.folders.some((f) => f.id !== exceptId && f.name.toLowerCase() === low)) {
      throw new Error(`Папка «${name}» уже есть`);
    }
    return name;
  }

  async createFolder(rawName) {
    return this._mutate(() => {
      if (this.state.folders.length >= MAX_FOLDERS) throw new Error(`Слишком много папок (максимум ${MAX_FOLDERS})`);
      const name = this._checkName(rawName);
      let id = '';
      for (let i = 0; i < 20; i++) {
        id = 'f-' + crypto.randomBytes(4).toString('hex');
        if (!this.state.folders.some((f) => f.id === id)) break;
      }
      const folder = { id, name, createdAt: Date.now() };
      this.state.folders.push(folder);
      return this._cloneFolder(folder);
    });
  }

  async renameFolder(id, rawName) {
    return this._mutate(() => {
      const folder = this.state.folders.find((f) => f.id === String(id || ''));
      if (!folder) throw new Error('Папка не найдена');
      const name = this._checkName(rawName, folder.id);
      folder.name = name;
      return this._cloneFolder(folder);
    });
  }

  async removeFolder(id) {
    return this._mutate(() => {
      const fid = String(id || '');
      const idx = this.state.folders.findIndex((f) => f.id === fid);
      if (idx < 0) throw new Error('Папка не найдена');
      const [folder] = this.state.folders.splice(idx, 1);
      let moved = 0;
      for (const [sid, assigned] of Object.entries(this.state.assignments)) {
        if (assigned === fid) {
          delete this.state.assignments[sid];
          moved++;
        }
      }
      return { folder: this._cloneFolder(folder), moved };
    });
  }

  /**
   * Поместить сессию в папку (folderId) или вернуть в корень (null / '').
   * @returns {Promise<string|null>} итоговый folderId
   */
  async moveSession(sessionId, folderId) {
    return this._mutate(() => {
      const sid = String(sessionId || '').trim();
      if (!SESSION_ID_RE.test(sid)) throw new Error('Некорректный id сессии');
      const fid = folderId ? String(folderId).trim() : null;
      if (fid) {
        if (!this.state.folders.some((f) => f.id === fid)) throw new Error('Папка не найдена');
        this.state.assignments[sid] = fid;
        return fid;
      }
      delete this.state.assignments[sid];
      return null;
    });
  }

  /** Убрать привязку сессии (например, при удалении сессии). */
  async unassign(sessionId) {
    const sid = String(sessionId || '');
    if (!sid || !Object.prototype.hasOwnProperty.call(this.state.assignments, sid)) return false;
    return this._mutate(() => {
      if (!Object.prototype.hasOwnProperty.call(this.state.assignments, sid)) return false;
      delete this.state.assignments[sid];
      return true;
    });
  }
}

module.exports = { SessionFolderStore, cleanFolderName, MAX_FOLDERS, NAME_MAX };
