'use strict';
/**
 * Трекер использования инструментов (data/tool-usage.json):
 * агент «замечает» повторяющиеся операции и автономно создаёт под них инструменты.
 * Хранит: calls — счётчики по именам инструментов;
 * patterns — группы похожих команд (жаккаард по токнам ≥ 0.7).
 */
const fsp = require('fs').promises;
const path = require('path');

const SIMILARITY = 0.7;      // порог «похожая команда»
const MAX_PATTERNS = 200;
const MIN_HINT_COUNT = 3;    // с чего начинать подсказывать

function tokensOf(cmd) {
  return String(cmd || '').toLowerCase().split(/[\s|&;]+/).filter((w) => w.length >= 3);
}

function jaccard(a, b) {
  if (!a.length || !b.length) return 0;
  const sa = new Set(a);
  const sb = new Set(b);
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter++;
  return inter / (sa.size + sb.size - inter);
}

class UsageTracker {
  constructor(root) {
    this.root = root;
    this.file = path.join(root, 'data', 'tool-usage.json');
    this.data = { calls: {}, patterns: [], lastUsed: {}, skills: {} };
    this._saveTimer = null;
  }

  async init() {
    try {
      const loaded = JSON.parse(await fsp.readFile(this.file, 'utf8'));
      if (loaded && typeof loaded === 'object') this.data = loaded;
    } catch { /* новый файл */ }
    if (!this.data.calls || typeof this.data.calls !== 'object') this.data.calls = {};
    if (!Array.isArray(this.data.patterns)) this.data.patterns = [];
    if (!this.data.lastUsed || typeof this.data.lastUsed !== 'object') this.data.lastUsed = {};
    if (!this.data.skills || typeof this.data.skills !== 'object') this.data.skills = {};
  }

  record(toolName, args = {}) {
    this.data.calls[toolName] = (this.data.calls[toolName] || 0) + 1;
    if (!this.data.lastUsed || typeof this.data.lastUsed !== 'object') this.data.lastUsed = {};
    this.data.lastUsed[toolName] = Date.now();
    if (toolName === 'run_command' && args && args.command) {
      const cmd = String(args.command).replace(/\s+/g, ' ').trim().slice(0, 300);
      const tokens = tokensOf(cmd);
      let group = null;
      for (const g of this.data.patterns) {
        if (jaccard(g.tokens, tokens) >= SIMILARITY) { group = g; break; }
      }
      if (group) {
        group.count++;
        group.command = cmd;
        group.lastUsed = Date.now();
        if (!group.examples.includes(cmd) && group.examples.length < 3) group.examples.push(cmd);
      } else {
        this.data.patterns.push({
          command: cmd,
          tokens,
          count: 1,
          examples: [cmd],
          lastUsed: Date.now(),
        });
        if (this.data.patterns.length > MAX_PATTERNS) {
          this.data.patterns.sort((a, b) => b.count - a.count);
          this.data.patterns = this.data.patterns.slice(0, MAX_PATTERNS);
        }
      }
    }
    this._scheduleSave();
  }

  _scheduleSave() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      fsp.writeFile(this.file, JSON.stringify(this.data), 'utf8').catch(() => {});
    }, 1500);
  }

  /** Записать использование навыка (куратор архивирует неиспользуемые навыки по lastUsed). */
  recordSkill(name) {
    const key = String(name || '').trim().toLowerCase();
    if (!key) return;
    if (!this.data.skills || typeof this.data.skills !== 'object') this.data.skills = {};
    const cur = this.data.skills[key] && typeof this.data.skills[key] === 'object' ? this.data.skills[key] : {};
    this.data.skills[key] = { ...cur, count: (Number(cur.count) || 0) + 1, lastUsed: Date.now() };
    this._scheduleSave();
  }

  toolLastUsed(name) {
    const v = Number(this.data.lastUsed && this.data.lastUsed[String(name || '')]);
    return Number.isFinite(v) ? v : 0;
  }

  skillLastUsed(name) {
    const s = this.data.skills && this.data.skills[String(name || '').toLowerCase()];
    const v = Number(s && s.lastUsed);
    return Number.isFinite(v) ? v : 0;
  }

  /** Немедленно сохранить данные (например, перед плановой остановкой/в тестах). */
  async flush() {
    if (this._saveTimer) { clearTimeout(this._saveTimer); this._saveTimer = null; }
    try {
      await fsp.mkdir(path.dirname(this.file), { recursive: true });
      await fsp.writeFile(this.file, JSON.stringify(this.data), 'utf8');
    } catch { /* не критично */ }
  }

  /** Повторяющиеся операции-кандидаты на создание инструмента. */
  hints(minCount = MIN_HINT_COUNT) {
    return this.data.patterns
      .filter((p) => p.count >= minCount)
      .sort((a, b) => b.count - a.count)
      .slice(0, 5)
      .map((p) => ({ command: p.command, count: p.count }));
  }

  stats() {
    const calls = Object.entries(this.data.calls)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12)
      .map(([name, n]) => `${name}: ${n}`);
    return { calls, repeated: this.hints() };
  }
}

module.exports = { UsageTracker, tokensOf, jaccard };
