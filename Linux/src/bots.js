'use strict';
/**
 * Боты INFINITY-AGENT: пользовательские роли для чатов (data/bots.json).
 * Бот — это имя, описание, цвет/иконка и роль (системная инструкция),
 * которая подмешивается в системный промпт чатов, к которым он прикреплён.
 * Боты не меняют движок/модель и не отменяют базовые правила безопасности.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const COLORS = ['#0071e3', '#34c759', '#ff9500', '#af52de', '#ff2d55', '#5856d6', '#00c7be', '#ff6482'];
const ICONS = ['sparkles', 'pen', 'search', 'terminal', 'sigma', 'book', 'globe', 'users', 'wrench', 'database'];
const MAX_NAME = 60;
const MAX_DESC = 200;
const MAX_ROLE = 8000;

function cleanLine(s, max) {
  return String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, max);
}
function cleanRole(s) {
  return String(s == null ? '' : s).replace(/\u0000/g, '').replace(/\r\n/g, '\n').trim().slice(0, MAX_ROLE);
}
function normalizeBot(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    id: String(src.id || '').trim(),
    name: cleanLine(src.name, MAX_NAME),
    description: cleanLine(src.description, MAX_DESC),
    role: cleanRole(src.role),
    color: COLORS.includes(String(src.color || '')) ? String(src.color) : COLORS[0],
    icon: ICONS.includes(String(src.icon || '')) ? String(src.icon) : ICONS[0],
    createdAt: Number(src.createdAt) || Date.now(),
    updatedAt: Number(src.updatedAt) || Number(src.createdAt) || Date.now(),
  };
}

class BotStore {
  constructor(root) {
    this.root = root;
    this.file = path.join(root, 'data', 'bots.json');
    this.bots = [];
  }

  async init() {
    try {
      const raw = JSON.parse(await fs.promises.readFile(this.file, 'utf8'));
      const list = Array.isArray(raw) ? raw : (Array.isArray(raw && raw.bots) ? raw.bots : []);
      this.bots = list.map(normalizeBot).filter((b) => b.id && b.name);
    } catch { this.bots = []; }
    return this.list();
  }

  _save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp-${process.pid}-${Date.now()}`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, bots: this.bots }, null, 2), 'utf8');
      try { fs.renameSync(tmp, this.file); }
      catch { fs.writeFileSync(this.file, JSON.stringify({ version: 1, bots: this.bots }, null, 2), 'utf8'); try { fs.unlinkSync(tmp); } catch { /* */ } }
    } catch { /* запись не должна ронять UI; в памяти список остаётся */ }
  }

  _assertName(name, exceptId = null) {
    if (!name) throw new Error('Укажи имя бота');
    if (name.length > MAX_NAME) throw new Error(`Имя бота длиннее ${MAX_NAME} символов`);
    const low = name.toLowerCase();
    const dup = this.bots.find((b) => b.id !== exceptId && b.name.toLowerCase() === low);
    if (dup) throw new Error(`Бот с именем «${name}» уже есть`);
  }

  list() {
    return this.bots
      .slice()
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || a.name.localeCompare(b.name, 'ru'))
      .map((b) => ({ ...b }));
  }

  get(id) {
    const key = String(id || '');
    const b = this.bots.find((x) => x.id === key);
    return b ? { ...b } : null;
  }

  async create(input = {}) {
    const name = cleanLine(input.name, MAX_NAME);
    this._assertName(name);
    const now = Date.now();
    const bot = normalizeBot({
      id: 'bot-' + crypto.randomBytes(5).toString('hex'),
      name,
      description: input.description,
      role: input.role,
      color: input.color,
      icon: input.icon,
      createdAt: now,
      updatedAt: now,
    });
    this.bots.push(bot);
    this._save();
    return { ...bot };
  }

  async update(id, patch = {}) {
    const key = String(id || '');
    const idx = this.bots.findIndex((x) => x.id === key);
    if (idx < 0) throw new Error('Бот не найден');
    const cur = this.bots[idx];
    const next = { ...cur };
    if ('name' in patch) {
      const name = cleanLine(patch.name, MAX_NAME);
      this._assertName(name, cur.id);
      next.name = name;
    }
    if ('description' in patch) next.description = cleanLine(patch.description, MAX_DESC);
    if ('role' in patch) next.role = cleanRole(patch.role);
    if ('color' in patch) next.color = COLORS.includes(String(patch.color || '')) ? String(patch.color) : cur.color;
    if ('icon' in patch) next.icon = ICONS.includes(String(patch.icon || '')) ? String(patch.icon) : cur.icon;
    next.id = cur.id;
    next.createdAt = cur.createdAt;
    next.updatedAt = Date.now();
    this.bots[idx] = normalizeBot(next);
    this._save();
    return { ...this.bots[idx] };
  }

  async remove(id) {
    const key = String(id || '');
    const idx = this.bots.findIndex((x) => x.id === key);
    if (idx < 0) return false;
    this.bots.splice(idx, 1);
    this._save();
    return true;
  }

  stats() {
    return { count: this.bots.length };
  }
}

module.exports = { BotStore, BOT_COLORS: COLORS, BOT_ICONS: ICONS, MAX_ROLE };
