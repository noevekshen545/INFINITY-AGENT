'use strict';
/**
 * Предложения самосовершенствования: data/proposals/*.json.
 * Типы: prompt_extension | skill | tool.
 * Применяются ТОЛЬКО с одобрения пользователя (панель «Эволюция» / API) либо автоматически,
 * если в настройках включено evolution.autoAccept (по умолчанию выключено).
 *
 * Безопасный режим проверки (evolution.safeCheck, по умолчанию включён):
 *  - перед применением сохраняется снимок затрагиваемых файлов в записи предложения;
 *  - после применения проверяется, что инструмент/навык реально загружен и не добавил ошибок;
 *  - при любой ошибке файлы восстанавливаются, предложение остаётся pending с текстом ошибки.
 * Любое применённое предложение можно откатить методом rollback(id) / POST /api/proposals/:id/rollback.
 */
const fsp = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const { parseSkill } = require('./skills');

const TYPES = ['prompt_extension', 'skill', 'tool'];
const SAFE_RESTORE_ATTEMPTS = 1;

async function readFileSnapshot(abs) {
  try {
    const st = await fsp.stat(abs);
    if (!st.isFile()) return { path: abs, existed: false, content: '' };
    const content = await fsp.readFile(abs, 'utf8');
    return { path: abs, existed: true, content };
  } catch {
    return { path: abs, existed: false, content: '' };
  }
}

async function restoreFiles(files) {
  let lastErr = null;
  for (const f of Array.isArray(files) ? files : []) {
    if (!f || !f.path) continue;
    try {
      if (f.existed) {
        await fsp.mkdir(path.dirname(f.path), { recursive: true });
        await fsp.writeFile(f.path, String(f.content == null ? '' : f.content), 'utf8');
      } else {
        await fsp.unlink(f.path).catch((e) => { if (e && e.code !== 'ENOENT') throw e; });
      }
    } catch (e) { lastErr = e; }
  }
  if (lastErr) throw lastErr;
}

class ProposalStore {
  constructor(root, { registry = null, skillStore = null } = {}) {
    this.root = root;
    this.dir = path.join(root, 'data', 'proposals');
    this.extDir = path.join(root, 'data', 'extensions');
    this.registry = registry;
    this.skillStore = skillStore;
    this.verify = null; // необязательный доп. хук проверки (задаётся сервером)
  }

  async init() {
    await fsp.mkdir(this.dir, { recursive: true });
    await fsp.mkdir(this.extDir, { recursive: true });
  }

  async _file(id) {
    if (!/^[a-z0-9-]{4,40}$/i.test(String(id))) throw new Error('Некорректный id предложения');
    return path.join(this.dir, `${id}.json`);
  }

  async _load(id) {
    try {
      return JSON.parse(await fsp.readFile(await this._file(id), 'utf8'));
    } catch {
      throw new Error('Предложение не найдено');
    }
  }

  async _save(rec) {
    await fsp.writeFile(await this._file(rec.id), JSON.stringify(rec, null, 2), 'utf8');
  }

  async create({ type, title, rationale, content }) {
    if (!TYPES.includes(type)) {
      throw new Error(`Неизвестный тип «${type}». Доступны: ${TYPES.join(', ')}`);
    }
    if (!String(title || '').trim()) throw new Error('title обязательно');
    if (!String(content || '').trim()) throw new Error('content обязательно');
    const id = 'p-' + Date.now().toString(36) + '-' + crypto.randomBytes(2).toString('hex');
    const rec = {
      id,
      type,
      title: String(title).slice(0, 140),
      rationale: String(rationale || '').slice(0, 2000),
      content: String(content).slice(0, 60000),
      status: 'pending',
      createdAt: Date.now(),
      decidedAt: null,
    };
    await this._save(rec);
    return rec;
  }

  async list() {
    let files = [];
    try { files = (await fsp.readdir(this.dir)).filter((f) => f.endsWith('.json')); } catch { /* пусто */ }
    const out = [];
    for (const f of files) {
      try { out.push(JSON.parse(await fsp.readFile(path.join(this.dir, f), 'utf8'))); } catch { /* битый */ }
    }
    out.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return out.slice(0, 200);
  }

  /** Проверить, что применённое изменение реально загружено и не сломало реестр/навыки. */
  async _verifyApplied(rec, { parsedSkill = null, toolMod = null, beforeErrors = [] } = {}) {
    if (rec.type === 'prompt_extension') {
      const abs = path.join(this.extDir, `${rec.id}.md`);
      const st = await fsp.stat(abs);
      if (!st.isFile() || st.size <= 0) throw new Error('файл расширения промпта не создан');
    } else if (rec.type === 'skill') {
      if (!this.skillStore || !this.skillStore.skills || !this.skillStore.skills.has(parsedSkill.name)) {
        throw new Error(`навык «${parsedSkill.name}» не проиндексирован после сохранения`);
      }
    } else if (rec.type === 'tool') {
      if (!this.registry || !this.registry.tools || !this.registry.tools.has(toolMod.name)) {
        throw new Error(`инструмент «${toolMod.name}» не загружен после сохранения`);
      }
      const errors = (this.registry.errors || []).filter((e) => !beforeErrors.includes(e));
      if (errors.length) throw new Error('ошибки загрузки инструментов: ' + errors.join('; '));
    }
    if (typeof this.verify === 'function') await this.verify(rec);
  }

  /**
   * Применить предложение (только если pending).
   * safeCheck=true — после применения выполнить проверку и при ошибке откатить изменения.
   * auto=true — применено автоматически (настройка авто-принятия эволюции).
   */
  async apply(id, { safeCheck = true, auto = false } = {}) {
    if (process.env.FERST_SAFE_MODE === '1') {
      throw new Error('Включён безопасный режим запуска (FERST_SAFE_MODE=1): изменения через эволюцию отключены');
    }
    const rec = await this._load(id);
    if (rec.status !== 'pending') {
      const label = rec.status === 'applied' ? 'применено' : rec.status === 'rolled_back' ? 'откачено' : 'отклонено';
      throw new Error(`Предложение уже ${label}`);
    }

    let files = [];
    let parsedSkill = null;
    let toolMod = null;
    if (rec.type === 'prompt_extension') {
      files = [await readFileSnapshot(path.join(this.extDir, `${rec.id}.md`))];
    } else if (rec.type === 'skill') {
      if (!this.skillStore) throw new Error('SkillStore недоступен');
      parsedSkill = parseSkill(rec.content, `${rec.id}.md`);
      if (!parsedSkill || !parsedSkill.body) throw new Error('Тело навыка пустое');
      files = [await readFileSnapshot(path.join(this.skillStore.dir, `${parsedSkill.name}.md`))];
    } else if (rec.type === 'tool') {
      if (!this.registry) throw new Error('ToolRegistry недоступен');
      toolMod = this._validateToolCode(rec.content, rec.id);
      files = [await readFileSnapshot(path.join(this.registry.customDir, `${toolMod.name}.js`))];
    }

    const beforeErrors = Array.isArray(this.registry && this.registry.errors) ? [...this.registry.errors] : [];
    const snapshot = {
      at: Date.now(),
      files,
      ...(toolMod ? { toolName: toolMod.name } : {}),
      ...(parsedSkill ? { skillName: parsedSkill.name } : {}),
    };
    rec.snapshot = snapshot;
    rec.lastError = null;
    await this._save(rec);

    try {
      if (rec.type === 'prompt_extension') {
        const header = `<!-- proposal: ${rec.id} | ${rec.title} | ${new Date(rec.createdAt).toISOString()} -->\n`;
        await fsp.writeFile(path.join(this.extDir, `${rec.id}.md`), header + rec.content.trim() + '\n', 'utf8');
      } else if (rec.type === 'skill') {
        await this.skillStore.write({
          name: parsedSkill.name,
          description: parsedSkill.description,
          keywords: parsedSkill.keywords,
          body: parsedSkill.body,
        });
      } else if (rec.type === 'tool') {
        const toolDir = this.registry.customDir;
        await fsp.mkdir(toolDir, { recursive: true });
        const file = path.join(toolDir, `${toolMod.name}.js`);
        const header = `// Предложение ${rec.id}: ${rec.title}\n`;
        await fsp.writeFile(file, header + rec.content, 'utf8');
        const loaded = await this.registry.loadCustom();
        if (!loaded.includes(toolMod.name)) {
          throw new Error(`инструмент не зарегистрирован: ${(this.registry.errors || []).join('; ')}`);
        }
        rec.toolName = toolMod.name;
      }
      if (safeCheck) await this._verifyApplied(rec, { parsedSkill, toolMod, beforeErrors });
    } catch (e) {
      // Откат частично применённых изменений
      for (let attempt = 0; attempt < SAFE_RESTORE_ATTEMPTS; attempt++) {
        try { await restoreFiles(files); break; } catch { /* пробуем ещё раз */ }
      }
      try {
        if (rec.type === 'tool' && this.registry) await this.registry.loadCustom();
        else if (rec.type === 'skill' && this.skillStore) await this.skillStore.reindex();
      } catch { /* */ }
      rec.status = 'pending';
      rec.lastError = String((e && e.message) || e || 'ошибка применения');
      rec.failedAt = Date.now();
      delete rec.snapshot;
      try { await this._save(rec); } catch { /* */ }
      const prefix = safeCheck ? 'Проверка не пройдена — изменения откатаны: ' : 'Не удалось применить — изменения откатаны: ';
      throw new Error(prefix + ((e && e.message) || String(e)));
    }

    rec.status = 'applied';
    rec.decidedAt = Date.now();
    rec.autoAccepted = !!auto;
    rec.applied = { ...snapshot, at: Date.now() };
    rec.lastError = null;
    rec.rolledBackAt = null;
    rec.rollbackError = null;
    delete rec.snapshot;
    await this._save(rec);
    return rec;
  }

  /** Откатить ранее применённое предложение (восстановить файлы из снимка). */
  async rollback(id) {
    const rec = await this._load(id);
    if (rec.status === 'rolled_back') throw new Error('Предложение уже откачено');
    if (rec.status !== 'applied') throw new Error('Откатить можно только применённое предложение');
    let files = rec.applied && Array.isArray(rec.applied.files) ? rec.applied.files : null;
    if (!files) {
      // Совместимость с предложениями, применёнными до появления снимков
      if (rec.type === 'prompt_extension') {
        files = [{ path: path.join(this.extDir, `${rec.id}.md`), existed: false, content: '' }];
      } else if (rec.type === 'tool' && rec.toolName) {
        const dir = this.registry ? this.registry.customDir : path.join(this.root, 'tools');
        files = [{ path: path.join(dir, `${rec.toolName}.js`), existed: false, content: '' }];
      } else {
        throw new Error('Нет снимка изменений для отката этого предложения');
      }
    }
    try {
      await restoreFiles(files);
      if (rec.type === 'tool' && this.registry) await this.registry.loadCustom();
      else if (rec.type === 'skill' && this.skillStore) await this.skillStore.reindex();
      if (typeof this.verify === 'function') await this.verify(rec);
    } catch (e) {
      rec.rollbackError = String((e && e.message) || e || 'ошибка отката');
      try { await this._save(rec); } catch { /* */ }
      throw new Error('Не удалось откатить: ' + ((e && e.message) || String(e)));
    }
    rec.status = 'rolled_back';
    rec.rolledBackAt = Date.now();
    rec.rollbackError = null;
    await this._save(rec);
    return rec;
  }

  /** Отклонить предложение. */
  async reject(id) {
    const rec = await this._load(id);
    if (rec.status !== 'pending') throw new Error(`Предложение уже ${rec.status === 'applied' ? 'применено' : rec.status === 'rolled_back' ? 'откачено' : 'отклонено'}`);
    rec.status = 'rejected';
    rec.decidedAt = Date.now();
    await this._save(rec);
    return rec;
  }

  /** Валидация JS-кода инструмента (верхний уровень + форма module.exports). */
  _validateToolCode(code, id) {
    const text = String(code || '');
    if (!text.trim()) throw new Error('Код инструмента пустой');
    const modStub = { exports: {} };
    // eslint-disable-next-line no-new-func
    const fn = new Function('module', 'exports', text);
    fn(modStub, modStub.exports);
    const mod = modStub.exports;
    if (!mod || typeof mod !== 'object') throw new Error('Код должен присваивать module.exports = {...}');
    if (typeof mod.execute !== 'function') throw new Error('В module.exports нет execute(args, ctx)');
    if (typeof mod.description !== 'string' || !mod.description.trim()) throw new Error('Нет description');
    const name = String(mod.name || id).trim();
    if (!/^[a-z][a-z0-9_]{1,40}$/.test(name)) throw new Error(`Некорректное имя инструмента: ${name}`);
    if (this.registry && this.registry.tools.has(name)) throw new Error(`Инструмент «${name}» уже существует`);
    mod.name = name;
    return mod;
  }

  /** Одобренные расширения промпта (data/extensions/*.md). */
  async listExtensions() {
    const out = [];
    try {
      for (const f of (await fsp.readdir(this.extDir)).filter((x) => x.endsWith('.md'))) {
        const abs = path.join(this.extDir, f);
        const st = await fsp.stat(abs);
        const text = await fsp.readFile(abs, 'utf8');
        out.push({
          name: f,
          size: st.size,
          mtime: st.mtimeMs,
          preview: text.replace(/<!--[\s\S]*?-->/g, '').trim().slice(0, 160),
        });
      }
    } catch { /* пусто */ }
    return out;
  }

  async deleteExtension(name) {
    const base = path.basename(String(name || ''));
    await fsp.unlink(path.join(this.extDir, base));
  }
}

module.exports = { ProposalStore, TYPES, restoreFiles, readFileSnapshot };
