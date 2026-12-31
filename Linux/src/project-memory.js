'use strict';
/**
 * Проектная память: файл agent.md в рабочей папке пользователя.
 * Создаётся автоматически, дополняется агентом (project_note), авторефлексией
 * и подставляется в системный промпт. Индексируется в общей памяти (kind: project).
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { sliceSafe, tailSafe } = require('./textsafe');

class ProjectNotes {
  constructor({ root, getWorkspace }) {
    this.root = root;
    this.getWorkspace = typeof getWorkspace === 'function' ? getWorkspace : () => root;
  }

  get workspace() {
    let w = null;
    try { w = this.getWorkspace(); } catch { /* */ }
    return (w && typeof w === 'string') ? w : this.root;
  }

  /** Рабочая папка: переданная (сессия) или глобальная по умолчанию. */
  resolveWorkspace(ws = null) {
    return (ws && typeof ws === 'string') ? ws : this.workspace;
  }

  filePathFor(ws = null) {
    return path.join(this.resolveWorkspace(ws), 'agent.md');
  }

  get filePath() {
    return this.filePathFor(null);
  }

  get label() {
    return 'agent.md';
  }

  template(ws = null) {
    const base = this.resolveWorkspace(ws);
    const name = path.basename(base) || base;
    return (
      `# agent.md — заметки по проекту\n\n` +
      `_Этот файл ведёт AI-агент INFINITY-AGENT автоматически: архитектура, команды запуска, ` +
      `принятые решения, изменения и открытые задачи. Можно дополнять вручную._\n\n` +
      `## О проекте\n` +
      `- Рабочая папка: ${name}\n` +
      `- Создано: ${new Date().toLocaleString('ru-RU')}\n\n` +
      `## Заметки\n`
    );
  }

  /** Гарантировать существование agent.md (не перезаписывает существующий). */
  async ensure(ws = null) {
    const base = this.resolveWorkspace(ws);
    const file = path.join(base, 'agent.md');
    try {
      await fsp.mkdir(base, { recursive: true });
      try { await fsp.access(file); }
      catch { await fsp.writeFile(file, this.template(ws), 'utf8'); }
      return file;
    } catch {
      return null;
    }
  }

  async read(ws = null) {
    await this.ensure(ws);
    try { return await fsp.readFile(this.filePathFor(ws), 'utf8'); }
    catch { return ''; }
  }

  /** Текст для системного промпта: целиком или начало + свежий хвост, если длинный. */
  async readForPrompt(max = 4000, ws = null) {
    const text = (await this.read(ws)).trim();
    if (!text) return '';
    if (text.length <= max) return text;
    const headLen = Math.min(900, Math.floor(max * 0.25));
    const tailLen = Math.max(200, max - headLen - 60);
    return sliceSafe(text, headLen) + '\n… [середина опущена; полный файл: agent.md]\n' + tailSafe(text, tailLen);
  }

  _words(s) {
    return new Set((String(s).toLowerCase().replace(/ё/g, 'е').match(/[a-zа-я0-9]{4,}/g) || []));
  }

  _similar(text, content) {
    const norm = (s) => String(s).toLowerCase().replace(/\s+/g, ' ').trim();
    const probe = norm(content).slice(0, 120);
    if (probe.length >= 20 && norm(text).includes(probe)) return true;
    const cw = this._words(content);
    if (cw.size < 3) return false;
    const sections = String(text).split(/\n## /).slice(1);
    for (const sec of sections) {
      const sw = this._words(sec);
      if (!sw.size) continue;
      let inter = 0;
      for (const w of cw) if (sw.has(w)) inter++;
      const jaccard = inter / (cw.size + sw.size - inter);
      if (jaccard >= 0.55) return true;
    }
    return false;
  }

  /** Добавить заметку в конец agent.md (с проверкой дублей). workspace — папка сессии (необязательно). */
  async addNote({ title = 'Заметка', content = '', tags = [], workspace = null } = {}) {
    const body = String(content || '').trim();
    if (!body) throw new Error('content пустой');
    const file = this.filePathFor(workspace);
    await this.ensure(workspace);
    let text = '';
    try { text = await fsp.readFile(file, 'utf8'); }
    catch { text = this.template(workspace); }
    if (this._similar(text, body)) {
      return { file: 'agent.md', skipped: true, bytes: 0, path: file };
    }
    const cleanTitle = String(title || 'Заметка').replace(/\s+/g, ' ').trim().slice(0, 90) || 'Заметка';
    const cleanTags = (Array.isArray(tags) ? tags : []).map((t) => String(t).trim().slice(0, 24)).filter(Boolean).slice(0, 4);
    const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
    const tagStr = cleanTags.length ? ' · ' + cleanTags.join(', ') : '';
    const section = `\n## ${stamp} · ${cleanTitle}${tagStr}\n${body.slice(0, 4000)}\n`;
    const out = (text.trimEnd() + '\n' + section).replace(/\n{3,}$/, '\n');
    await fsp.writeFile(file, out, 'utf8');
    return { file: 'agent.md', skipped: false, bytes: Buffer.byteLength(section), path: file };
  }
}

module.exports = { ProjectNotes };
