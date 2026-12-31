'use strict';
/**
 * Состояние первого запуска INFINITY-AGENT (data/onboarding.json): пройден ли экран приветствия,
 * выбранные язык (ru/en) и тема (light/dark), последняя подключённая модель.
 * Файл общий для установки (не per-profile): приветствие показывается один раз.
 */
const fsp = require('fs').promises;
const path = require('path');

const LANGS = ['ru', 'en'];
const THEMES = ['light', 'dark'];

class OnboardingStore {
  constructor(root, { file = null } = {}) {
    this.root = root || process.cwd();
    this.file = file || path.join(this.root, 'data', 'onboarding.json');
    this.state = { version: 1, completed: false, language: 'ru', theme: 'light', modelId: null, migrated: false, createdAt: Date.now(), updatedAt: Date.now(), completedAt: null };
    this.loaded = false;
  }

  _normalize(raw) {
    const s = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const now = Date.now();
    return {
      version: 1,
      completed: !!s.completed,
      language: LANGS.includes(String(s.language || '').toLowerCase()) ? String(s.language).toLowerCase() : 'ru',
      theme: THEMES.includes(String(s.theme || '').toLowerCase()) ? String(s.theme).toLowerCase() : 'light',
      modelId: s.modelId ? String(s.modelId) : null,
      migrated: !!s.migrated,
      createdAt: Number(s.createdAt) || now,
      updatedAt: Number(s.updatedAt) || now,
      completedAt: Number(s.completedAt) || null,
    };
  }

  async _save() {
    await fsp.mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    try {
      await fsp.writeFile(tmp, JSON.stringify(this.state, null, 2), 'utf8');
      await fsp.rename(tmp, this.file);
    } catch (e) {
      try { await fsp.unlink(tmp); } catch { /* уже нет */ }
      throw e;
    }
  }

  /**
   * Загрузить состояние. Если файла ещё нет:
   *  - legacy: установка уже использовалась (есть модели/сессии) — помечаем пройденной;
   *  - иначе это первый запуск: completed=false, язык ru, тема из текущего состояния UI.
   */
  async init({ legacy = false, initialTheme = 'light' } = {}) {
    let raw = null;
    try { raw = JSON.parse(await fsp.readFile(this.file, 'utf8')); } catch { raw = null; }
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && Object.prototype.hasOwnProperty.call(raw, 'completed')) {
      this.state = this._normalize(raw);
      this.loaded = true;
      return this.get();
    }
    const now = Date.now();
    this.state = this._normalize({
      completed: !!legacy,
      language: 'ru',
      theme: THEMES.includes(initialTheme) ? initialTheme : 'light',
      modelId: null,
      migrated: !!legacy,
      createdAt: now,
      updatedAt: now,
      completedAt: legacy ? now : null,
    });
    await this._save();
    this.loaded = true;
    return this.get();
  }

  get() { return { ...this.state }; }
  isComplete() { return !!this.state.completed; }

  async setTheme(theme) {
    const t = String(theme || '').toLowerCase();
    if (!THEMES.includes(t)) throw new Error('Тема должна быть light или dark');
    this.state.theme = t;
    this.state.updatedAt = Date.now();
    await this._save();
    return this.get();
  }

  async setLanguage(language) {
    const l = String(language || '').toLowerCase();
    if (!LANGS.includes(l)) throw new Error('Язык должен быть ru или en');
    this.state.language = l;
    this.state.updatedAt = Date.now();
    await this._save();
    return this.get();
  }

  async complete({ theme, language, modelId } = {}) {
    if (theme !== undefined) {
      const t = String(theme || '').toLowerCase();
      if (!THEMES.includes(t)) throw new Error('Тема должна быть light или dark');
      this.state.theme = t;
    }
    if (language !== undefined) {
      const l = String(language || '').toLowerCase();
      if (!LANGS.includes(l)) throw new Error('Язык должен быть ru или en');
      this.state.language = l;
    }
    if (modelId !== undefined) this.state.modelId = modelId ? String(modelId) : null;
    const now = Date.now();
    this.state.completed = true;
    this.state.completedAt = now;
    this.state.updatedAt = now;
    await this._save();
    return this.get();
  }
}

module.exports = { OnboardingStore, LANGS, THEMES };
