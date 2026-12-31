'use strict';
/**
 * Профили INFINITY-AGENT (data/profiles.json).
 * Каждый профиль — отдельный агент со своими настройками, активной моделью, памятью, сессиями,
 * ботами, cron, библиотекой, живым общением и т. д.
 * Встроенный профиль `default` использует существующую папку data/ (обратная совместимость),
 * остальные профили хранятся в data/profiles/<id>/ (внутри — своя папка data/).
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const DEFAULT_PROFILE_ID = 'default';
const PROFILE_ID_RE = /^[a-z0-9][a-z0-9-]{1,40}$/;

function cleanProfileName(name) {
  return String(name === undefined || name === null ? '' : name)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40);
}

class ProfileStore {
  constructor(root, { file = null } = {}) {
    this.root = root;
    this.dir = path.join(root, 'data', 'profiles');
    this.file = file || path.join(root, 'data', 'profiles.json');
    this.profiles = [];
    this.activeId = DEFAULT_PROFILE_ID;
  }

  _defaultProfile() {
    return { id: DEFAULT_PROFILE_ID, name: 'Основной', isDefault: true, createdAt: Date.now() };
  }

  async init() {
    let raw = null;
    try { raw = JSON.parse(await fsp.readFile(this.file, 'utf8')); } catch { raw = null; }
    const arr = raw && Array.isArray(raw.profiles) ? raw.profiles : [];
    const list = [];
    const seen = new Set();
    for (const p of arr) {
      if (!p || typeof p !== 'object') continue;
      const id = String(p.id || '').trim();
      if (!PROFILE_ID_RE.test(id) || seen.has(id)) continue;
      seen.add(id);
      const name = cleanProfileName(p.name) || (id === DEFAULT_PROFILE_ID ? 'Основной' : id);
      list.push({ id, name, isDefault: id === DEFAULT_PROFILE_ID, createdAt: Number(p.createdAt) || Date.now() });
    }
    if (!seen.has(DEFAULT_PROFILE_ID)) list.unshift(this._defaultProfile());
    // default всегда первый
    list.sort((a, b) => (b.isDefault ? 1 : 0) - (a.isDefault ? 1 : 0) || (a.createdAt - b.createdAt));
    this.profiles = list;
    const wantActive = raw && typeof raw.activeId === 'string' ? raw.activeId : DEFAULT_PROFILE_ID;
    this.activeId = this.profiles.some((p) => p.id === wantActive) ? wantActive : DEFAULT_PROFILE_ID;
    await this.save();
    return this.profiles;
  }

  async save() {
    await fsp.mkdir(path.dirname(this.file), { recursive: true });
    await fsp.writeFile(this.file, JSON.stringify({
      activeId: this.activeId,
      profiles: this.profiles.map((p) => ({ id: p.id, name: p.name, createdAt: p.createdAt })),
    }, null, 2), 'utf8');
  }

  /** Корень профиля: default → корень приложения (data/ уже там), остальные → data/profiles/<id>. */
  rootFor(id) {
    if (id === DEFAULT_PROFILE_ID) return this.root;
    return path.join(this.dir, this._safeId(id));
  }

  _safeId(id) {
    const s = String(id || '').trim();
    if (!PROFILE_ID_RE.test(s)) throw new Error('Некорректный id профиля');
    return s;
  }

  get(id) {
    const s = String(id || '').trim();
    return this.profiles.find((p) => p.id === s) || null;
  }

  list() {
    return this.profiles.map((p) => ({ id: p.id, name: p.name, isDefault: !!p.isDefault, createdAt: p.createdAt, active: p.id === this.activeId }));
  }

  async add({ name } = {}) {
    const clean = cleanProfileName(name);
    if (clean.length < 1) throw new Error('Укажи название профиля');
    let id = '';
    do {
      id = 'p-' + Date.now().toString(36) + '-' + crypto.randomBytes(2).toString('hex');
    } while (this.get(id));
    const p = { id, name: clean, isDefault: false, createdAt: Date.now() };
    this.profiles.push(p);
    await this.save();
    return p;
  }

  async rename(id, name) {
    const p = this.get(id);
    if (!p) throw new Error('Профиль не найден');
    const clean = cleanProfileName(name);
    if (clean.length < 1) throw new Error('Укажи название профиля');
    p.name = clean;
    await this.save();
    return p;
  }

  async remove(id) {
    const s = String(id || '').trim();
    if (s === DEFAULT_PROFILE_ID) throw new Error('Встроенный профиль «Основной» удалить нельзя');
    const i = this.profiles.findIndex((p) => p.id === s);
    if (i < 0) throw new Error('Профиль не найден');
    const [removed] = this.profiles.splice(i, 1);
    if (this.activeId === s) this.activeId = DEFAULT_PROFILE_ID;
    await this.save();
    return removed;
  }

  async setActive(id) {
    const s = String(id || '').trim();
    if (!this.get(s)) throw new Error('Профиль не найден');
    this.activeId = s;
    await this.save();
    return this.get(s);
  }
}

module.exports = { ProfileStore, DEFAULT_PROFILE_ID, PROFILE_ID_RE, cleanProfileName };
