'use strict';
/**
 * Система навыков (skills/*.md): переиспользуемые процедуры, которые агент учится.
 * Формат: frontmatter (name/description/keywords) + markdown-тело.
 * Поиск — TF-IDF по навыкам; релевантные навыки автоматически
 * инжектятся в системный промпт агента.
 */
const fsp = require('fs').promises;
const path = require('path');
const { VectorStore } = require('./vector');

function parseSkill(text, file) {
  const fallback = path.basename(file, '.md');
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return { name: fallback, description: '', keywords: [], body: text.trim() };
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([\w-]+):\s*(.*)$/);
    if (kv) meta[kv[1].toLowerCase()] = kv[2].trim();
  }
  return {
    name: String(meta.name || fallback).replace(/[^a-z0-9_-]/gi, '_').toLowerCase(),
    description: meta.description || '',
    keywords: String(meta.keywords || '').split(',').map((s) => s.trim()).filter(Boolean),
    body: m[2].trim(),
  };
}

class SkillStore {
  constructor(root) {
    this.root = root;
    this.dir = path.join(root, 'skills');
    this.skills = new Map(); // name -> {name, description, keywords, body, file}
    this.store = new VectorStore();
  }

  async init() {
    await fsp.mkdir(this.dir, { recursive: true });
    await this.reindex();
  }

  async reindex() {
    this.skills.clear();
    const chunks = [];
    let files = [];
    try { files = (await fsp.readdir(this.dir)).filter((f) => f.endsWith('.md')); } catch { /* нет каталога */ }
    for (const f of files) {
      let text = '';
      try { text = await fsp.readFile(path.join(this.dir, f), 'utf8'); } catch { continue; }
      const s = parseSkill(text, f);
      if (!s.name) continue;
      this.skills.set(s.name, { ...s, file: f });
      chunks.push({
        id: s.name,
        text: `${s.name.replace(/[_-]/g, ' ')} ${s.description} ${s.keywords.join(' ')}\n${s.body}`,
        meta: { name: s.name },
      });
    }
    this.store.build(chunks);
  }

  /** Релевантные навыки для запроса: [{name, description, score}] */
  search(query, k = 3, minScore = 0.03) {
    if (!this.store.N || !query) return [];
    return this.store.search(query, k, minScore).map((r) => {
      const s = this.skills.get(r.id) || {};
      return { name: r.id, description: s.description || '', score: Math.round(r.score * 1000) / 1000 };
    });
  }

  list() {
    return [...this.skills.values()].map((s) => ({
      name: s.name, description: s.description, keywords: s.keywords, file: s.file,
    }));
  }

  /** Записать навык (создать/обновить) и сразу переиндексировать. */
  async write({ name, description, keywords = [], body }) {
    const slug = String(name || '').trim().replace(/[^a-z0-9_-]/gi, '_').toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]{1,50}$/.test(slug)) {
      throw new Error(`Некорректное имя навыка «${name}» (латиница, дефис/подчёркивание, 2-51 символ)`);
    }
    if (!body || !String(body).trim()) throw new Error('Тело навыка пустое');
    const kw = Array.isArray(keywords) ? keywords.join(', ') : String(keywords || '');
    const desc = String(description || '').replace(/\r?\n/g, ' ').trim();
    const text = `---\nname: ${slug}\ndescription: ${desc}\nkeywords: ${kw}\n---\n\n${String(body).trim()}\n`;
    await fsp.writeFile(path.join(this.dir, `${slug}.md`), text, 'utf8');
    await this.reindex();
    return { name: slug, file: `skills/${slug}.md`, bytes: Buffer.byteLength(text) };
  }

  stats() {
    return { skills: this.skills.size };
  }
}

module.exports = { SkillStore, parseSkill };
