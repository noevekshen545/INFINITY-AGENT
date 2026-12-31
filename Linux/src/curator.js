'use strict';
/**
 * Куратор INFINITY-AGENT (v1.9) — «второй агент» для обслуживания и контроля первого.
 *
 * Возможности (настраиваются в разделе «Куратор» настроек):
 *  1. Инвентаризация собственных инструментов (tools/) и навыков (skills/, созданных агентом):
 *     если они не используются archiveAfterDays дней (по умолчанию 10) — файл переносится в
 *     tools/.archive или skills/.archive. Агент может обратиться к архиву (archive_list) и
 *     восстановить нужное (archive_restore).
 *  2. Аккуратная работа с памятью: перед изменениями делается резервная копия
 *     (data/curator/memory-*.json), .md-заметки очищаются от точных дублей, LLM-«архитектор памяти»
 *     предлагает тематические саммари и объединение/отзыв дубликатов фактов (без удаления:
 *     версии сохраняются в истории фактов, защищённые теги не отзываются).
 *  3. Анализ недавних сессий и повторяющихся операций: чего не хватает (навык/инструмент) —
 *     куратор создаёт недостающее (навык через SkillStore, JS-инструмент в tools/ с проверкой).
 *  4. Супервизор активной сессии (sessionEnabled): после ответа агента/бота проверяет,
 *     выполнена ли задача; если нет — подсказывает и принудительно продолжает выполнение
 *     (до 2 раундов). Сообщения куратора можно показывать в чате или скрывать (sessionVisible).
 *  5. Дополнительный системный промпт (systemPrompt): постоянные указания пользователя,
 *     которые добавляются к системным промптам всех LLM-задач куратора.
 *
 * Плановый запуск — раз в intervalMin минут (по умолчанию 1440 = раз в сутки); ручной запуск —
 * POST /api/curator/run. Состояние и инвентарь — data/curator.json (у каждого профиля свой).
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { createRequire } = require('module');
const { parseJsonLoose } = require('./reflection');
const { sliceSafe } = require('./textsafe');

const DAY = 86400000;
const MAX_ARCHIVE_BACKUPS = 5;
const DEFAULT_INTERVAL_MIN = 1440; // раз в сутки
const DEFAULT_ARCHIVE_AFTER_DAYS = 10;
const MAX_INTERVAL_MIN = 10080; // 7 дней
const MAX_ARCHIVE_AFTER_DAYS = 365;
const MAX_SYSTEM_PROMPT = 8000; // символов в дополнительном системном промпте куратора

// Навыки, поставляемые вместе с INFINITY-AGENT: куратор их не архивирует (они не «созданы агентом»)
const SHIPPED_SKILLS = new Set([
  'cli-support-check', 'code-review', 'debugging', 'diagnostics', 'git-workflow',
  'refactoring', 'sand-style-viz', 'security', 'testing', 'unkernel-sandbox',
]);

// Теги/атрибуты фактов, которые куратор никогда не отзывает
const PROTECTED_FACT_TAGS = new Set(['важно', 'important', 'защищено', 'protected', 'характер', 'persona', 'стиль', 'стиль_пользователя', 'не_трогать']);

const MEMORY_SYSTEM = `Ты — куратор памяти (архитектор памяти) AI-агента INFINITY-AGENT.
Твоя задача — аккуратно структурировать и суммировать долговременную память, не теряя важную информацию.
Правила:
- Факты не удаляются физически: можно только объединить дубликаты (merge_facts) или пометить устаревший/дублирующий факт отозванным (retract_facts) — история версий сохраняется.
- Отзывай только явные дубликаты или устаревшие значения (например, два похожих факта об одном и том же, или один факт заменяет другой). Сомневаешься — не трогай.
- Никогда не отзывай факты с тегами «важно», «защищено», «характер», «стиль».
- Тематические саммари (topics) — сжатые итоги по крупным темам (проекты, люди, договорённости, предпочтения, ход работ). Обновляй существующие по тому же key, не создавай дубли. Каждое саммари — до ~1500 символов; не более 3 topics за проход.
- merge_facts: объединяй близкие дубликаты в один факт (subject + attribute + value); в retract_ids перечисли id фактов, которые заменены объединением. Не более 8 merge_facts и 20 retract_facts за проход.
- Если изменений не нужно — верни пустые массивы.
Верни СТРОГО валидный JSON без markdown-обёртки:
{"topics":[{"key":"topic:...","title":"...","content":"..."}],"merge_facts":[{"subject":"...","attribute":"...","value":"...","tags":["..."],"confidence":0.9,"reason":"...","retract_ids":[1,2]}],"retract_facts":[{"id":3,"reason":"..."}]}`;

const MISSING_SYSTEM = `Ты — аналитик пробелов (куратор-аналитик) AI-агента INFINITY-AGENT.
По недавней активности пользователя и списку существующих инструментов/навыков определи, какого переиспользуемого навыка (процедуры) или инструмента не хватает.
Требования:
- Предлагай только реально полезное и переиспользуемое (не одноразовое), чего ещё нет среди активных и архивных.
- Не больше 2 позиций за проход. Если всё необходимое уже есть — верни {"missing":[]}.
- Навык: имя латиницей snake_case/дефис, описание, ключевые слова, пошаговое тело в markdown.
- Инструмент: имя snake_case (латиница, 2-41 символ), описание, JSON Schema параметров, полный JavaScript-код модуля вида:
  module.exports = { name: '...', description: '...', parameters: {...}, async execute(args, ctx) { ... return 'строка'; } };
  Доступны встроенные модули Node (fs, path, child_process и т.п.), ctx.root — рабочая папка пользователя. Без внешних пакетов, без деструктивных действий по умолчанию.
Верни СТРОГО валидный JSON без markdown-обёртки:
{"missing":[
 {"kind":"skill","name":"...","description":"...","keywords":["..."],"body":"...","why":"..."},
 {"kind":"tool","name":"...","description":"...","why":"...","language":"javascript","parameters":{"type":"object","properties":{},"required":[]},"code":"module.exports = {...}"}
]}`;

const SUPERVISOR_SYSTEM = `Ты — куратор-супервизор AI-агента INFINITY-AGENT. Ты наблюдаешь за ответом агента (или бота) в активной сессии и проверяешь, действительно ли задача пользователя выполнена.
Оцени по задаче пользователя, ответу агента, вызванным инструментам и контексту:
- "done" — задача выполнена по существу, либо это обычный вопрос/беседа и агент ответил по делу, либо агент задал уместный уточняющий вопрос. Не придирайся и не требуй лишней работы.
- "incomplete" — агент остановился раньше времени, обещал сделать/продолжить, но не сделал, ответ обрывается или задача явно не доведена до конца.
- "failed" — агент явно не справился или ошибся.
Если verdict не "done": force=true (заставить продолжить), в comment — кратко что не так, в hint — конкретная подсказка, что сделать дальше.
Если "done": force=false, comment — короткое замечание или пустая строка (не хвали пространно), hint — необязательный полезный совет.
Верни СТРОГО валидный JSON без markdown-обёртки:
{"verdict":"done|incomplete|failed","force":true|false,"comment":"...","hint":"..."}`;

function clampInt(v, def, min, max) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

/** Добавить дополнительные указания пользователя к системному промпту задачи куратора. */
function withExtraSystem(base, extra) {
  const add = String(extra || '').trim();
  if (!add) return base;
  return `${base}\n\nДополнительные постоянные указания пользователя (учитывай их при выполнении задачи; базовые правила выше и требуемый формат JSON обязательны):\n${add}`;
}

function normalizeCuratorConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const intervalMin = Number(src.intervalMin);
  const archiveAfterDays = Number(src.archiveAfterDays);
  const systemPrompt = typeof src.systemPrompt === 'string' ? src.systemPrompt.trim().slice(0, MAX_SYSTEM_PROMPT) : '';
  return {
    enabled: !!src.enabled,
    intervalMin: Number.isFinite(intervalMin) ? clampInt(intervalMin, DEFAULT_INTERVAL_MIN, 1, MAX_INTERVAL_MIN) : DEFAULT_INTERVAL_MIN,
    archiveAfterDays: Number.isFinite(archiveAfterDays) ? clampInt(archiveAfterDays, DEFAULT_ARCHIVE_AFTER_DAYS, 1, MAX_ARCHIVE_AFTER_DAYS) : DEFAULT_ARCHIVE_AFTER_DAYS,
    systemPrompt,
    memory: src.memory !== false,
    createMissing: src.createMissing !== false,
    sessionEnabled: !!src.sessionEnabled,
    sessionVisible: src.sessionVisible !== false,
  };
}

const DEFAULT_CURATOR = normalizeCuratorConfig({
  enabled: false, intervalMin: DEFAULT_INTERVAL_MIN, archiveAfterDays: DEFAULT_ARCHIVE_AFTER_DAYS,
  memory: true, createMissing: true, sessionEnabled: false, sessionVisible: true,
});

function normalizeSupervisorVerdict(parsed) {
  const src = parsed && typeof parsed === 'object' ? parsed : null;
  if (!src) return { verdict: 'done', force: false, comment: '', hint: '', error: 'не удалось разобрать вердикт' };
  const rawV = String(src.verdict || src.status || '').trim().toLowerCase();
  const verdict = ['done', 'incomplete', 'failed'].includes(rawV) ? rawV : 'done';
  const force = verdict !== 'done' && src.force !== false;
  return {
    verdict,
    force,
    comment: sliceSafe(String(src.comment || src.reason || src.message || '').replace(/\s+/g, ' ').trim(), 1200),
    hint: sliceSafe(String(src.hint || src.advice || '').replace(/\s+/g, ' ').trim(), 800),
  };
}

function formatCuratorMessage(verdict, { attempt = 0, force = false, botName = '' } = {}) {
  const who = botName ? ` (проверялся ${botName})` : '';
  if (!verdict || verdict.verdict === 'done') {
    let text = '✅ Куратор: задача выполнена.';
    if (verdict && verdict.comment) text += ' ' + verdict.comment;
    if (verdict && verdict.hint) text += `\nСовет: ${verdict.hint}`;
    return text;
  }
  let text = `🧭 Куратор${who}: задача выглядит незавершённой.`;
  if (verdict.comment) text += ' ' + verdict.comment;
  if (verdict.hint) text += `\nПодсказка: ${verdict.hint}`;
  if (force) text += attempt > 0 ? ' Продолжаю проверку после доработки…' : ' Продолжаю выполнение…';
  else text += ' Автопродолжение недоступно — проверь задачу вручную.';
  return text;
}

function buildCuratorForcePrompt(verdict) {
  return `[Куратор-супервизор: задача ещё не завершена]\n` +
    `Проверка куратора: ${(verdict && verdict.comment) || 'агент остановился до завершения задачи'}\n` +
    ((verdict && verdict.hint) ? `Подсказка: ${verdict.hint}\n` : '') +
    `Продолжи работу и доведи задачу пользователя до конца. Не повторяй уже сделанное; если не хватает данных — используй доступные инструменты. Когда закончишь, коротко отчитайся о результате.`;
}

function summarizeReport(r) {
  if (!r) return '';
  const parts = [];
  const a = r.archived || {};
  parts.push(`архив: инструментов ${(a.tools || []).length}, навыков ${(a.skills || []).length}`);
  if (r.memory && !r.memory.skipped && !r.memory.disabled) {
    parts.push(`память: дублей заметок ${r.memory.notesRemoved || 0}, фактов объединено ${r.memory.merged || 0}, отозвано ${r.memory.retracted || 0}, тем ${r.memory.topics || 0}`);
  }
  if (r.missing && !r.missing.skipped && !r.missing.disabled) {
    parts.push(`создано: навыков ${(r.missing.createdSkills || []).length}, инструментов ${(r.missing.createdTools || []).length}`);
  }
  if (r.error) parts.push(`ошибка: ${r.error}`);
  return parts.join(' · ');
}

function noteSectionKey(sectionLines) {
  const body = sectionLines.slice(1).join('\n').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
  return body;
}

function normTopicKey(raw, title) {
  let k = String(raw || '').trim().slice(0, 100);
  if (k) {
    if (!/^topic:/i.test(k)) k = 'topic:' + k.replace(/^\/+/, '');
    return k.toLowerCase();
  }
  return 'topic:' + crypto.createHash('sha1').update(String(title || '')).digest('hex').slice(0, 10);
}

function fileTimes(abs) {
  try {
    const st = fs.statSync(abs);
    const birth = Number(st.birthtimeMs);
    const mtime = Number(st.mtimeMs);
    return { createdAt: Math.round(birth > 0 ? birth : (mtime || Date.now())), mtime: Math.round(mtime || 0) };
  } catch { return null; }
}

class Curator {
  constructor({ root, appRoot = root, engine, resolveEngine = null, registry, memory, skillStore, usage = null, projectNotes = null, getSettings = () => ({}), sessionsDir = null, stateFile = null } = {}) {
    this.root = root;
    this.appRoot = appRoot;
    this.engine = engine;
    this.resolveEngine = typeof resolveEngine === 'function' ? resolveEngine : null;
    this.registry = registry;
    this.memory = memory;
    this.skillStore = skillStore;
    this.usage = usage;
    this.projectNotes = projectNotes;
    this.getSettings = typeof getSettings === 'function' ? getSettings : () => ({});
    this.sessionsDir = sessionsDir || path.join(root, 'data', 'sessions');
    this.stateFile = stateFile || path.join(root, 'data', 'curator.json');
    this.backupDir = path.join(root, 'data', 'curator');
    this.toolsDir = path.join(appRoot, 'tools');
    this.skillsDir = path.join(appRoot, 'skills');
    this.toolsArchiveDir = path.join(this.toolsDir, '.archive');
    this.skillsArchiveDir = path.join(this.skillsDir, '.archive');
    this.state = { version: 1, lastRunAt: 0, enabledAt: 0, lastRun: null, runs: [], inventory: { tools: {}, skills: {} } };
    this.running = false;
  }

  get settings() {
    let raw = null;
    try { raw = (this.getSettings() || {}).curator; } catch { raw = null; }
    return normalizeCuratorConfig({ ...DEFAULT_CURATOR, ...(raw && typeof raw === 'object' ? raw : {}) });
  }

  /** Движок действия «Куратор» (может отличаться от основной модели). */
  _engine() {
    try { return (this.resolveEngine && this.resolveEngine()) || this.engine; } catch { return this.engine; }
  }

  /** Системный промпт задачи куратора + дополнительные указания пользователя. */
  _systemPrompt(base) {
    return withExtraSystem(base, this.settings.systemPrompt);
  }

  async init() {
    try {
      const loaded = JSON.parse(await fsp.readFile(this.stateFile, 'utf8'));
      if (loaded && typeof loaded === 'object') {
        this.state = { ...this.state, ...loaded };
        if (!Array.isArray(this.state.runs)) this.state.runs = [];
        if (!this.state.inventory || typeof this.state.inventory !== 'object') this.state.inventory = { tools: {}, skills: {} };
        if (!this.state.inventory.tools || typeof this.state.inventory.tools !== 'object') this.state.inventory.tools = {};
        if (!this.state.inventory.skills || typeof this.state.inventory.skills !== 'object') this.state.inventory.skills = {};
        this.state.lastRunAt = Number(this.state.lastRunAt) || 0;
        this.state.enabledAt = Number(this.state.enabledAt) || 0;
      }
    } catch { /* новый файл */ }
    // Включён куратор, но отметки включения ещё нет — не запускаем проверку мгновенно при старте
    const cfg = this.settings;
    if (cfg.enabled && !this.state.enabledAt && !this.state.lastRunAt) {
      this.state.enabledAt = Date.now();
      try { await this.save(); } catch { /* */ }
    }
  }

  async save() {
    try {
      await fsp.mkdir(path.dirname(this.stateFile), { recursive: true });
      await fsp.writeFile(this.stateFile, JSON.stringify(this.state, null, 2), 'utf8');
    } catch { /* состояние куратора не должно ломать сервер */ }
  }

  /** Реакция на смену настроек: при включении «с нуля» отсчёт интервала идёт с текущего момента. */
  onSettingsChange(prevCfg, nextCfg, now = Date.now()) {
    const prev = normalizeCuratorConfig(prevCfg);
    const next = normalizeCuratorConfig(nextCfg);
    if (next.enabled && !prev.enabled) {
      this.state.enabledAt = now;
      this.save().catch(() => {});
    } else if (!next.enabled) {
      this.state.enabledAt = 0;
      this.save().catch(() => {});
    }
  }

  scheduleBase() {
    return Math.max(Number(this.state.lastRunAt) || 0, Number(this.state.enabledAt) || 0);
  }

  isDue(now = Date.now()) {
    const cfg = this.settings;
    if (!cfg.enabled || this.running) return false;
    const base = this.scheduleBase();
    if (!base) return false;
    return now - base >= cfg.intervalMin * 60000;
  }

  nextRunAt() {
    const cfg = this.settings;
    if (!cfg.enabled) return null;
    const base = this.scheduleBase() || Date.now();
    return base + cfg.intervalMin * 60000;
  }

  async runIfDue({ now = Date.now(), signal } = {}) {
    if (!this.isDue(now)) return null;
    return this.run({ trigger: 'schedule', now, signal });
  }

  // ---------------------------------------------------------------- архив: индексы и файлы

  _readArchive(dir) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8'));
      if (j && j.items && typeof j.items === 'object') return j;
    } catch { /* архива ещё нет */ }
    return { items: {} };
  }

  _writeArchive(dir, idx) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify(idx, null, 2), 'utf8');
  }

  listArchive() {
    const tIdx = this._readArchive(this.toolsArchiveDir);
    const sIdx = this._readArchive(this.skillsArchiveDir);
    const tools = Object.values(tIdx.items).map((e) => ({ ...e, kind: 'tool' })).sort((a, b) => (b.archivedAt || 0) - (a.archivedAt || 0));
    const skills = Object.values(sIdx.items).map((e) => ({ ...e, kind: 'skill' })).sort((a, b) => (b.archivedAt || 0) - (a.archivedAt || 0));
    return { tools, skills };
  }

  async _moveFile(src, dst) {
    await fsp.mkdir(path.dirname(dst), { recursive: true });
    try { await fsp.unlink(dst); } catch { /* назначения нет */ }
    try { await fsp.rename(src, dst); }
    catch (e) {
      if (e && e.code === 'EXDEV') { await fsp.copyFile(src, dst); await fsp.unlink(src); }
      else throw e;
    }
  }

  // ---------------------------------------------------------------- инвентаризация и архивация

  _toolCandidates() {
    const out = [];
    if (!this.registry || !this.registry.tools) return out;
    for (const t of this.registry.tools.values()) {
      if (!t || !t.custom || !t.file) continue;
      const file = String(t.file);
      if (file.startsWith('plugins/') || file.includes('\\') || file.includes('/')) continue; // плагины и вложенные — не собственные инструменты агента
      out.push({ name: t.name, file, description: t.description || '', lang: t.lang || 'javascript' });
    }
    return out;
  }

  _skillCandidates() {
    const out = [];
    if (!this.skillStore || !this.skillStore.skills) return out;
    for (const s of this.skillStore.skills.values()) {
      if (!s || !s.name || !s.file) continue;
      if (SHIPPED_SKILLS.has(s.name)) continue; // штатные навыки не архивируем
      out.push({ name: s.name, file: s.file, description: s.description || '' });
    }
    return out;
  }

  /** Обновить инвентарь: createdAt (первое появление/создание файла), lastUsedAt (трекер использования). */
  async scanInventory(now = Date.now()) {
    const inv = this.state.inventory;
    const prevTools = inv.tools || {};
    const prevSkills = inv.skills || {};
    const nextTools = {};
    const nextSkills = {};

    for (const t of this._toolCandidates()) {
      const prev = prevTools[t.name] || {};
      const times = fileTimes(path.join(this.toolsDir, t.file));
      const createdAt = Number(prev.createdAt) || (times ? times.createdAt : now);
      const used = this.usage && typeof this.usage.toolLastUsed === 'function' ? this.usage.toolLastUsed(t.name) : 0;
      const lastUsedAt = Math.max(Number(prev.lastUsedAt) || 0, Number(used) || 0, 0);
      nextTools[t.name] = { createdAt, lastUsedAt, file: t.file, description: t.description, lang: t.lang, origin: prev.origin || 'agent' };
    }
    for (const s of this._skillCandidates()) {
      const prev = prevSkills[s.name] || {};
      const times = fileTimes(path.join(this.skillsDir, s.file));
      const createdAt = Number(prev.createdAt) || (times ? times.createdAt : now);
      const used = this.usage && typeof this.usage.skillLastUsed === 'function' ? this.usage.skillLastUsed(s.name) : 0;
      const lastUsedAt = Math.max(Number(prev.lastUsedAt) || 0, Number(used) || 0, 0);
      nextSkills[s.name] = { createdAt, lastUsedAt, file: s.file, description: s.description, origin: prev.origin || 'agent' };
    }
    inv.tools = nextTools;
    inv.skills = nextSkills;
    return inv;
  }

  _isStale(entry, now, days) {
    const last = Math.max(Number(entry && entry.createdAt) || 0, Number(entry && entry.lastUsedAt) || 0);
    if (!last) return false;
    return now - last >= days * DAY;
  }

  /**
   * Перенести давно неиспользуемые собственные инструменты и навыки в архив.
   * Возвращает { tools: [...entries], skills: [...entries] } (для dryRun — только план).
   */
  async archiveStale({ now = Date.now(), archiveAfterDays = null, dryRun = false } = {}) {
    const cfg = this.settings;
    const days = clampInt(archiveAfterDays === null ? cfg.archiveAfterDays : archiveAfterDays, cfg.archiveAfterDays, 1, MAX_ARCHIVE_AFTER_DAYS);
    const inv = await this.scanInventory(now);
    const archived = { tools: [], skills: [] };
    const tIdx = this._readArchive(this.toolsArchiveDir);
    const sIdx = this._readArchive(this.skillsArchiveDir);
    let tChanged = false, sChanged = false;

    for (const [name, entry] of Object.entries({ ...inv.tools })) {
      if (!this._isStale(entry, now, days)) continue;
      const rec = {
        name, kind: 'tool', file: entry.file, description: entry.description || '', lang: entry.lang || 'javascript',
        createdAt: entry.createdAt || null, lastUsedAt: entry.lastUsedAt || 0, archivedAt: now,
        reason: `не использовался ${days}+ дн.`,
      };
      archived.tools.push(rec);
      if (dryRun) continue;
      const src = path.join(this.toolsDir, entry.file);
      const dst = path.join(this.toolsArchiveDir, entry.file);
      try {
        if (!fs.existsSync(src)) throw new Error('файл инструмента не найден: ' + entry.file);
        await this._moveFile(src, dst);
        tIdx.items[name] = rec;
        delete inv.tools[name];
        tChanged = true;
      } catch (e) {
        rec.error = e.message || String(e);
      }
    }
    if (tChanged && !dryRun) {
      this._writeArchive(this.toolsArchiveDir, tIdx);
      try { await this.registry.loadCustom(); } catch { /* */ }
    }
    // убрать из отчёта неудавшиеся переносы
    archived.tools = archived.tools.filter((r) => !r.error || dryRun);

    for (const [name, entry] of Object.entries({ ...inv.skills })) {
      if (!this._isStale(entry, now, days)) continue;
      const rec = {
        name, kind: 'skill', file: entry.file, description: entry.description || '',
        createdAt: entry.createdAt || null, lastUsedAt: entry.lastUsedAt || 0, archivedAt: now,
        reason: `не использовался ${days}+ дн.`,
      };
      archived.skills.push(rec);
      if (dryRun) continue;
      const src = path.join(this.skillsDir, entry.file);
      const dst = path.join(this.skillsArchiveDir, entry.file);
      try {
        if (!fs.existsSync(src)) throw new Error('файл навыка не найден: ' + entry.file);
        await this._moveFile(src, dst);
        sIdx.items[name] = rec;
        delete inv.skills[name];
        sChanged = true;
      } catch (e) {
        rec.error = e.message || String(e);
      }
    }
    if (sChanged && !dryRun) {
      this._writeArchive(this.skillsArchiveDir, sIdx);
      try { await this.skillStore.reindex(); } catch { /* */ }
    }
    archived.skills = archived.skills.filter((r) => !r.error || dryRun);
    if (!dryRun) await this.save();
    return archived;
  }

  /** Восстановить инструмент или навык из архива куратора. */
  async restoreFromArchive({ name, kind = 'all', now = Date.now() } = {}) {
    const rawName = String(name || '').trim();
    if (!rawName) throw new Error('Укажи имя инструмента или навыка');
    let k = String(kind || 'all').toLowerCase();
    if (!['tool', 'skill', 'all'].includes(k)) k = 'all';
    const all = this.listArchive();
    let entry = null;
    let entryKind = '';
    if (k !== 'skill') {
      entry = all.tools.find((t) => t.name === rawName) || all.tools.find((t) => t.name === rawName.toLowerCase()) || null;
      if (entry) entryKind = 'tool';
    }
    if (!entry && k !== 'tool') {
      entry = all.skills.find((s) => s.name === rawName.toLowerCase()) || null;
      if (entry) entryKind = 'skill';
    }
    if (!entry) {
      const what = k === 'skill' ? `навыка «${rawName}»` : k === 'tool' ? `инструмента «${rawName}»` : `«${rawName}» (ни инструмент, ни навык)`;
      throw new Error(`В архиве нет ${what}`);
    }
    const inv = this.state.inventory || (this.state.inventory = { tools: {}, skills: {} });
    if (!inv.tools) inv.tools = {};
    if (!inv.skills) inv.skills = {};

    if (entryKind === 'tool') {
      const idx = this._readArchive(this.toolsArchiveDir);
      const e = idx.items[entry.name];
      if (!e) throw new Error(`Запись архива инструмента «${entry.name}» не найдена`);
      const active = this.registry && this.registry.tools ? this.registry.tools.get(entry.name) : null;
      if (active && active.custom) throw new Error(`Инструмент «${entry.name}» уже активен`);
      const src = path.join(this.toolsArchiveDir, e.file);
      const dst = path.join(this.toolsDir, e.file);
      if (!fs.existsSync(src)) throw new Error(`Файл ${e.file} не найден в архиве`);
      await this._moveFile(src, dst);
      delete idx.items[entry.name];
      this._writeArchive(this.toolsArchiveDir, idx);
      await this.registry.loadCustom();
      if (!this.registry.tools.has(entry.name)) {
        // откат: инструмент не загрузился (битый код/конфликт) — вернём в архив
        try { await this._moveFile(dst, src); } catch { /* */ }
        idx.items[entry.name] = e;
        this._writeArchive(this.toolsArchiveDir, idx);
        try { await this.registry.loadCustom(); } catch { /* */ }
        throw new Error(`Не удалось загрузить инструмент «${entry.name}»: ${(this.registry.errors || []).join('; ') || 'неизвестная ошибка'}`);
      }
      inv.tools[entry.name] = {
        createdAt: Number(e.createdAt) || now, lastUsedAt: now, file: e.file,
        description: e.description || (this.registry.tools.get(entry.name).description || ''), lang: e.lang || 'javascript', origin: 'agent',
      };
      await this.save();
      return { ok: true, kind: 'tool', name: entry.name, file: `tools/${e.file}`, message: `tools/${e.file} возвращён из архива и снова доступен для вызова` };
    }

    const idx = this._readArchive(this.skillsArchiveDir);
    const e = idx.items[entry.name];
    if (!e) throw new Error(`Запись архива навыка «${entry.name}» не найдена`);
    if (this.skillStore.skills && this.skillStore.skills.has(entry.name)) throw new Error(`Навык «${entry.name}» уже активен`);
    const src = path.join(this.skillsArchiveDir, e.file);
    const dst = path.join(this.skillsDir, e.file);
    if (!fs.existsSync(src)) throw new Error(`Файл ${e.file} не найден в архиве`);
    await this._moveFile(src, dst);
    delete idx.items[entry.name];
    this._writeArchive(this.skillsArchiveDir, idx);
    await this.skillStore.reindex();
    if (!this.skillStore.skills.has(entry.name)) {
      try { await this._moveFile(dst, src); } catch { /* */ }
      idx.items[entry.name] = e;
      this._writeArchive(this.skillsArchiveDir, idx);
      try { await this.skillStore.reindex(); } catch { /* */ }
      throw new Error(`Не удалось загрузить навык «${entry.name}»`);
    }
    inv.skills[entry.name] = {
      createdAt: Number(e.createdAt) || now, lastUsedAt: now, file: e.file,
      description: e.description || '', origin: 'agent',
    };
    try { if (this.usage && typeof this.usage.recordSkill === 'function') this.usage.recordSkill(entry.name); } catch { /* */ }
    await this.save();
    return { ok: true, kind: 'skill', name: entry.name, file: `skills/${e.file}`, message: `skills/${e.file} возвращён из архива, навык снова в индексе` };
  }

  // ---------------------------------------------------------------- память: резервная копия, дедупликация заметок

  backupMemory(now = Date.now()) {
    fs.mkdirSync(this.backupDir, { recursive: true });
    let facts = [];
    let summaries = [];
    const notes = {};
    try { facts = this.memory.listFacts({ status: 'all', limit: 100000 }) || []; } catch { facts = []; }
    try { summaries = this.memory.listSummaries({ limit: 500 }) || []; } catch { summaries = []; }
    try {
      const dir = this.memory.memoryDir;
      if (dir && fs.existsSync(dir)) {
        for (const f of fs.readdirSync(dir)) {
          if (!f.endsWith('.md')) continue;
          try { notes[f] = fs.readFileSync(path.join(dir, f), 'utf8'); } catch { /* */ }
        }
      }
    } catch { /* */ }
    const payload = { at: now, facts, summaries, notes };
    const file = path.join(this.backupDir, `memory-${now}-${crypto.randomBytes(2).toString('hex')}.json`);
    fs.writeFileSync(file, JSON.stringify(payload, null, 2), 'utf8');
    // оставляем только последние MAX_ARCHIVE_BACKUPS резервных копий памяти
    try {
      const all = fs.readdirSync(this.backupDir).filter((f) => /^memory-.*\.json$/.test(f)).sort();
      while (all.length > MAX_ARCHIVE_BACKUPS) {
        const old = all.shift();
        try { fs.unlinkSync(path.join(this.backupDir, old)); } catch { /* */ }
      }
    } catch { /* */ }
    return path.relative(this.root, file).replace(/\\/g, '/');
  }

  /** Удалить точные дубликаты секций внутри .md-заметок памяти (первая остаётся, повторы убираются). */
  async dedupeNotes() {
    const result = { files: [], removed: 0 };
    const dir = this.memory && this.memory.memoryDir;
    if (!dir || !fs.existsSync(dir)) return result;
    let files = [];
    try { files = (await fsp.readdir(dir)).filter((f) => f.endsWith('.md')); } catch { return result; }
    for (const f of files) {
      const abs = path.join(dir, f);
      let text = '';
      try { text = await fsp.readFile(abs, 'utf8'); } catch { continue; }
      const lines = text.split(/\r?\n/);
      const preamble = [];
      const sections = [];
      let cur = null;
      for (const line of lines) {
        if (/^## /.test(line)) {
          if (cur) sections.push(cur);
          cur = [line];
        } else if (cur) cur.push(line);
        else preamble.push(line);
      }
      if (cur) sections.push(cur);
      if (sections.length < 2) continue;
      const seen = new Set();
      const kept = [];
      let removedHere = 0;
      for (const sec of sections) {
        const key = noteSectionKey(sec);
        if (key.length >= 20 && seen.has(key)) { removedHere++; continue; }
        if (key.length >= 20) seen.add(key);
        kept.push(sec);
      }
      if (!removedHere) continue;
      const before = Buffer.byteLength(text, 'utf8');
      const nextText = preamble.join('\n').trimEnd() + '\n\n' + kept.map((s) => s.join('\n').trimEnd()).join('\n\n') + '\n';
      await fsp.writeFile(abs, nextText, 'utf8');
      result.files.push({ file: f, removed: removedHere, before, after: Buffer.byteLength(nextText, 'utf8') });
      result.removed += removedHere;
    }
    return result;
  }

  _isProtectedFact(f) {
    if (!f) return true;
    const tags = Array.isArray(f.tags) ? f.tags.map((t) => String(t).toLowerCase()) : [];
    if (tags.some((t) => PROTECTED_FACT_TAGS.has(t))) return true;
    const attr = String(f.attribute || '').toLowerCase();
    if (/характер|стиль|persona/.test(attr)) return true;
    return false;
  }

  /** Аккуратно отозвать факт по id (только активный, не защищённый, с причиной). История сохраняется. */
  _retractFactById(id, reason) {
    const num = Number(id);
    if (!Number.isFinite(num)) return { ok: false, why: 'bad_id' };
    const fact = this.memory.getFact(num);
    if (!fact) return { ok: false, why: 'not_found' };
    if (fact.status !== 'active') return { ok: false, why: 'not_active' };
    if (this._isProtectedFact(fact)) return { ok: false, why: 'protected' };
    const why = String(reason || '').trim().slice(0, 240);
    if (why.length < 3) return { ok: false, why: 'no_reason' };
    const res = this.memory.upsertFact({
      subject: fact.subject, attribute: fact.attribute, retract: true,
      reason: 'куратор: ' + why, source: 'curator',
    });
    if (res && res.fact && Number(res.fact.id) === num && res.action === 'retracted') return { ok: true, fact: res.fact };
    return { ok: false, why: 'mismatch' };
  }

  async curateMemory({ now = Date.now(), signal } = {}) {
    const report = { backup: null, notesRemoved: 0, dedupeFiles: 0, topics: 0, merged: 0, retracted: 0, error: null };
    report.backup = this.backupMemory(now);
    const dedupe = await this.dedupeNotes();
    report.notesRemoved = dedupe.removed;
    report.dedupeFiles = dedupe.files.length;
    if (dedupe.removed && this.memory && typeof this.memory.reindex === 'function') {
      try { await this.memory.reindex(); } catch { /* */ }
    }

    let facts = [];
    let topics = [];
    try { facts = this.memory.listFacts({ status: 'active', limit: 150 }) || []; } catch { facts = []; }
    try { topics = this.memory.listSummaries({ level: 'topic', limit: 20 }) || []; } catch { topics = []; }
    const notesInfo = this._notesOutline();
    if (!facts.length && !topics.length && !notesInfo) return report;

    const dateStr = new Date(now).toLocaleString('ru-RU');
    const factLines = facts.map((f) => `#${f.id} · ${f.subject} · ${f.attribute} = ${sliceSafe(String(f.value || ''), 300)}${(f.tags || []).length ? ` [теги: ${f.tags.join(', ')}]` : ''} (уверенность ${f.confidence})`);
    const factBlock = sliceSafe(factLines.join('\n') || 'нет', 26000);
    const topicLines = topics.map((t) => `${t.key} · ${t.title} :: ${sliceSafe(String(t.content || '').replace(/\s+/g, ' '), 360)}`);
    const topicBlock = sliceSafe(topicLines.join('\n') || 'нет', 6000);
    const prompt =
      `Дата: ${dateStr}\n` +
      `Статистика памяти: фактов активно ${facts.length}, тематических саммари ${topics.length}.\n\n` +
      `Активные факты (id · subject · attribute = value):\n${factBlock}\n\n` +
      `Существующие тематические саммари (key · title :: начало):\n${topicBlock}\n\n` +
      `Заголовки .md-заметок памяти (файл: разделы):\n${notesInfo || 'нет'}\n\n` +
      `Аккуратно структурируй память: обнови/создай 1-3 тематических саммари (topics), при явных дубликатах — объедини факты (merge_facts) или отзови устаревшие (retract_facts). Верни JSON по формату.`;

    let res;
    try {
      res = await this._engine().chat({
        messages: [
          { role: 'system', content: this._systemPrompt(MEMORY_SYSTEM) },
          { role: 'user', content: prompt },
        ],
        tools: null, temperature: 0.1, maxTokens: 3600, reasoningEffort: 'low', signal,
      });
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
      report.error = 'движок: ' + (e.message || e);
      return report;
    }
    const parsed = parseJsonLoose(res && res.content);
    if (!parsed || typeof parsed !== 'object') { report.error = 'модель вернула не JSON'; return report; }

    const applyTopics = Array.isArray(parsed.topics)
      ? parsed.topics.filter((t) => t && typeof t === 'object' && sliceSafe(String(t.content || '').trim(), 6000).length >= 20).slice(0, 3)
      : [];
    for (const t of applyTopics) {
      if (!t || typeof t !== 'object') continue;
      const title = sliceSafe(String(t.title || '').replace(/\s+/g, ' ').trim(), 160);
      const content = sliceSafe(String(t.content || '').trim(), 6000);
      if (!title || content.length < 20) continue;
      const key = normTopicKey(t.key, title);
      try {
        this.memory.saveSummary({
          level: 'topic', key, title, content, source: 'curator',
          meta: { curator: true, runAt: now },
        });
        report.topics++;
      } catch { /* пропускаем некорректное саммари */ }
    }

    const applyMerges = Array.isArray(parsed.merge_facts) ? parsed.merge_facts.slice(0, 8) : [];
    for (const m of applyMerges) {
      if (!m || typeof m !== 'object') continue;
      const subject = sliceSafe(String(m.subject || '').replace(/\s+/g, ' ').trim(), 160);
      const attribute = sliceSafe(String(m.attribute || '').replace(/\s+/g, ' ').trim(), 120);
      const value = sliceSafe(String(m.value || '').replace(/\s+/g, ' ').trim(), 600);
      if (!subject || !attribute || !value) continue;
      const reason = sliceSafe(String(m.reason || 'объединение дубликатов').replace(/\s+/g, ' ').trim(), 200);
      try {
        const up = this.memory.upsertFact({
          subject, attribute, value,
          tags: Array.isArray(m.tags) ? m.tags.slice(0, 8) : [],
          confidence: Number.isFinite(Number(m.confidence)) ? Number(m.confidence) : 0.85,
          source: 'curator', reason: 'куратор: ' + reason,
        });
        report.merged++;
        const ids = Array.isArray(m.retract_ids) ? m.retract_ids.slice(0, 12) : [];
        for (const id of ids) {
          if (up && up.fact && Number(id) === Number(up.fact.id)) continue;
          const rr = this._retractFactById(id, reason);
          if (rr.ok) report.retracted++;
        }
      } catch { /* некорректный факт пропускаем */ }
    }

    const applyRetracts = Array.isArray(parsed.retract_facts) ? parsed.retract_facts.slice(0, 20) : [];
    for (const r of applyRetracts) {
      if (!r || typeof r !== 'object') continue;
      const rr = this._retractFactById(r.id, r.reason || r.why || '');
      if (rr.ok) report.retracted++;
    }
    try { if (typeof this.memory.reindex === 'function') await this.memory.reindex(); } catch { /* */ }
    return report;
  }

  _notesOutline() {
    const dir = this.memory && this.memory.memoryDir;
    if (!dir || !fs.existsSync(dir)) return '';
    const parts = [];
    try {
      for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.md')).slice(0, 8)) {
        const text = fs.readFileSync(path.join(dir, f), 'utf8');
        const heads = (text.match(/^## .+$/gm) || []).map((h) => h.replace(/^## /, '').trim());
        parts.push(`${f}: ${sliceSafe(heads.slice(-12).join('; ') || '(без разделов)', 500)}`);
      }
    } catch { /* */ }
    return sliceSafe(parts.join('\n'), 3000);
  }

  // ---------------------------------------------------------------- анализ пробелов и создание

  async collectRecentActivity(now = Date.now()) {
    const chunks = [];
    let files = [];
    try { files = (await fsp.readdir(this.sessionsDir)).filter((f) => f.endsWith('.json')); } catch { files = []; }
    const sessions = [];
    for (const f of files) {
      if (f.startsWith('cron-')) continue;
      try {
        const s = JSON.parse(await fsp.readFile(path.join(this.sessionsDir, f), 'utf8'));
        if (!s || !Array.isArray(s.messages) || !s.messages.length) continue;
        const upd = Number(s.updatedAt) || Number(s.createdAt) || 0;
        if (upd && now - upd > 60 * DAY) continue; // слишком старые сессии не показательны
        sessions.push({ s, upd });
      } catch { /* битая сессия */ }
    }
    sessions.sort((a, b) => b.upd - a.upd);
    for (const { s, upd } of sessions.slice(0, 6)) {
      const users = [];
      const replies = [];
      const tools = new Map();
      let errors = 0;
      for (const m of s.messages) {
        if (!m || m.hidden) continue;
        if (m.role === 'user' && !m.steer && m.content) {
          const t = typeof m.content === 'string' ? m.content : '';
          if (t.trim()) users.push(sliceSafe(t.replace(/\s+/g, ' ').trim(), 280));
        } else if (m.role === 'assistant') {
          if (m.content && String(m.content).trim() && !m.curator) replies.push(sliceSafe(String(m.content).replace(/\s+/g, ' ').trim(), 380));
          for (const tc of (Array.isArray(m.toolCalls) ? m.toolCalls : [])) {
            if (!tc || !tc.name) continue;
            tools.set(tc.name, (tools.get(tc.name) || 0) + 1);
            if (tc.ok === false) errors++;
          }
        }
      }
      if (!users.length && !replies.length) continue;
      const toolStr = [...tools.entries()].map(([n, c]) => `${n}×${c}`).join(', ');
      chunks.push(
        `Сессия «${sliceSafe(String(s.title || 'Чат'), 80)}» (${upd ? new Date(upd).toLocaleDateString('ru-RU') : '—'}):\n` +
        (users.length ? `  Запросы: ${users.slice(-4).join(' | ')}\n` : '') +
        (replies.length ? `  Ответы: ${replies.slice(-2).join(' | ')}\n` : '') +
        (toolStr ? `  Инструменты: ${toolStr}${errors ? ` (ошибок: ${errors})` : ''}\n` : ''),
      );
    }
    try {
      const pats = (this.usage && this.usage.data && Array.isArray(this.usage.data.patterns)) ? this.usage.data.patterns.slice().sort((a, b) => b.count - a.count).slice(0, 5) : [];
      const pLines = pats.filter((p) => p && p.count >= 2).map((p) => `- «${sliceSafe(String(p.command || ''), 160)}» — ${p.count} раз`);
      if (pLines.length) chunks.push('Повторяющиеся операции (run_command):\n' + pLines.join('\n'));
    } catch { /* */ }
    return { text: sliceSafe(chunks.join('\n'), 6500), sessions: sessions.length };
  }

  async createMissing({ now = Date.now(), signal } = {}) {
    const report = { createdSkills: [], createdTools: [], skipped: [], note: '', error: null };
    const activity = await this.collectRecentActivity(now);
    if (!activity.text.trim()) { report.note = 'недостаточно данных о недавней активности'; return report; }

    const toolList = this.registry ? [...this.registry.tools.values()] : [];
    const existingTools = sliceSafe(toolList.map((t) => `${t.name}${t.custom ? '*' : ''}: ${sliceSafe(String(t.description || '').replace(/\s+/g, ' '), 85)}`).join('\n'), 5500);
    const existingSkills = sliceSafe((this.skillStore ? this.skillStore.list() : []).map((s) => `${s.name}: ${sliceSafe(String(s.description || ''), 100)}`).join('\n') || 'нет', 2200);
    const arch = this.listArchive();
    const archNames = [...arch.tools.map((t) => `tool:${t.name}`), ...arch.skills.map((s) => `skill:${s.name}`)].join(', ') || 'нет';

    const prompt =
      `Недавняя активность пользователя и агента:\n${activity.text}\n\n` +
      `Активные инструменты (* — собственные, созданные агентом):\n${existingTools || 'нет'}\n\n` +
      `Активные навыки:\n${existingSkills}\n\n` +
      `Уже в архиве (не предлагай заново — их можно восстановить): ${archNames}\n\n` +
      `Определи, какого переиспользуемого навыка или инструмента не хватает, и верни JSON по формату.`;

    let res;
    try {
      res = await this._engine().chat({
        messages: [
          { role: 'system', content: this._systemPrompt(MISSING_SYSTEM) },
          { role: 'user', content: prompt },
        ],
        tools: null, temperature: 0.2, maxTokens: 3200, reasoningEffort: 'low', signal,
      });
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
      report.error = 'движок: ' + (e.message || e);
      return report;
    }
    const parsed = parseJsonLoose(res && res.content);
    if (!parsed || typeof parsed !== 'object') { report.error = 'модель вернула не JSON'; return report; }
    const items = Array.isArray(parsed.missing) ? parsed.missing.slice(0, 2) : [];
    if (!items.length) { report.note = 'недостающих навыков и инструментов не выявлено'; return report; }

    const archivedToolNames = new Set(arch.tools.map((t) => t.name));
    const archivedSkillNames = new Set(arch.skills.map((s) => s.name));
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const kind = String(item.kind || '').toLowerCase();
      if (kind === 'skill') {
        try {
          const name = String(item.name || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_');
          if (!/^[a-z][a-z0-9_-]{1,50}$/.test(name)) throw new Error('некорректное имя навыка');
          if (this.skillStore.skills.has(name)) throw new Error('навык уже существует');
          if (archivedSkillNames.has(name)) throw new Error('навык уже в архиве — используй archive_restore');
          const body = String(item.body || '').trim();
          if (body.length < 20) throw new Error('слишком короткое тело навыка');
          const description = sliceSafe(String(item.description || '').replace(/\s+/g, ' ').trim(), 200) || `Навык ${name}`;
          const keywords = Array.isArray(item.keywords) ? item.keywords.map(String).slice(0, 8) : [];
          await this.skillStore.write({ name, description, keywords, body: sliceSafe(body, 12000) });
          try { if (this.usage && typeof this.usage.recordSkill === 'function') this.usage.recordSkill(name); } catch { /* */ }
          this._rememberCreatedSkill(name, description);
          report.createdSkills.push({ name, description, why: sliceSafe(String(item.why || ''), 200) });
        } catch (e) {
          report.skipped.push({ kind: 'skill', name: String(item.name || ''), error: e.message || String(e) });
        }
      } else if (kind === 'tool') {
        try {
          const created = await this._createToolFromSpec(item, now);
          report.createdTools.push(created);
        } catch (e) {
          report.skipped.push({ kind: 'tool', name: String(item.name || ''), error: e.message || String(e) });
        }
      }
    }
    if (report.createdSkills.length || report.createdTools.length) await this.save();
    return report;
  }

  _rememberCreatedSkill(name, description) {
    const inv = this.state.inventory || (this.state.inventory = { tools: {}, skills: {} });
    if (!inv.skills) inv.skills = {};
    inv.skills[name] = { createdAt: Date.now(), lastUsedAt: Date.now(), file: `${name}.md`, description: description || '', origin: 'agent' };
  }

  _rememberCreatedTool(name, file, description = '', lang = 'javascript') {
    const inv = this.state.inventory || (this.state.inventory = { tools: {}, skills: {} });
    if (!inv.tools) inv.tools = {};
    inv.tools[name] = { createdAt: Date.now(), lastUsedAt: Date.now(), file, description: description || '', lang, origin: 'agent' };
  }

  _validateToolCode(code, expectedName, file) {
    const moduleStub = { exports: {} };
    const req = createRequire(file);
    // eslint-disable-next-line no-new-func
    const fn = new Function('module', 'exports', 'require', code);
    fn(moduleStub, moduleStub.exports, req);
    const mod = moduleStub.exports;
    if (!mod || typeof mod !== 'object') throw new Error('код должен присваивать module.exports = {...}');
    if (typeof mod.execute !== 'function') throw new Error('в module.exports нет execute(args, ctx)');
    if (typeof mod.description !== 'string' || !mod.description.trim()) throw new Error('нет описания (description)');
    if (mod.parameters !== undefined && (typeof mod.parameters !== 'object' || mod.parameters === null || Array.isArray(mod.parameters))) throw new Error('parameters должен быть JSON-схемой');
    if (!mod.name) mod.name = expectedName;
    if (mod.name !== expectedName) throw new Error(`имя в коде («${mod.name}») не совпадает с ожидаемым «${expectedName}»`);
    return mod;
  }

  async _createToolFromSpec(item, now = Date.now()) {
    const name = String(item.name || '').trim().toLowerCase();
    if (!/^[a-z][a-z0-9_]{1,40}$/.test(name)) throw new Error('некорректное имя инструмента (snake_case, латиница, 2-41 символ)');
    if (this.registry.tools.has(name)) throw new Error('инструмент уже существует');
    const arch = this.listArchive();
    if (arch.tools.some((t) => t.name === name)) throw new Error('инструмент уже в архиве — используй archive_restore');
    const code = String(item.code || '');
    if (!code.trim()) throw new Error('модель не вернула код инструмента');
    const description = sliceSafe(String(item.description || '').replace(/\s+/g, ' ').trim(), 400);
    if (!description) throw new Error('нет описания инструмента');
    const file = `${name}.js`;
    const abs = path.join(this.toolsDir, file);
    await fsp.mkdir(this.toolsDir, { recursive: true });
    // Проверяем код до записи (как create_tool), затем пишем и перезагружаем реестр
    let mod;
    try { mod = this._validateToolCode(code, name, abs); }
    catch (e) { throw new Error('код инструмента не прошёл проверку: ' + (e.message || e)); }
    let finalCode = code;
    if (!/description\s*:/.test(finalCode)) {
      finalCode = finalCode.replace('module.exports = {', `module.exports = {\n  description: ${JSON.stringify(description)},`);
    }
    await fsp.writeFile(abs, `// Создано куратором INFINITY-AGENT ${new Date(now).toISOString()}\n` + finalCode, 'utf8');
    try {
      await this.registry.loadCustom();
      if (!this.registry.tools.has(name)) throw new Error((this.registry.errors || []).join('; ') || 'инструмент не зарегистрирован');
    } catch (e) {
      try { await fsp.unlink(abs); } catch { /* */ }
      try { await this.registry.loadCustom(); } catch { /* */ }
      throw e;
    }
    const desc = description || (mod && mod.description) || '';
    this._rememberCreatedTool(name, file, desc, 'javascript');
    return { name, description: desc, file: `tools/${file}`, why: sliceSafe(String(item.why || ''), 200) };
  }

  // ---------------------------------------------------------------- супервизор активной сессии

  async reviewTurn({ taskText = '', replyText = '', botName = '', transcriptText = '', toolsSummary = '', attempt = 0, signal } = {}) {
    const user =
      `Задача пользователя:\n${sliceSafe(String(taskText || '(не указана)'), 2200)}\n\n` +
      `Ответ агента${botName ? ` (${botName})` : ''}:\n${sliceSafe(String(replyText || '(пусто)'), 4200)}\n\n` +
      `Инструменты, вызванные в этом ходе:\n${sliceSafe(String(toolsSummary || 'не вызывались'), 1500)}\n\n` +
      `Последние сообщения диалога (контекст):\n${sliceSafe(String(transcriptText || '—'), 3500)}\n\n` +
      `Попытка проверки: ${Number(attempt) + 1}. Верни JSON по формату.`;
    let res;
    try {
      res = await this._engine().chat({
        messages: [
          { role: 'system', content: this._systemPrompt(SUPERVISOR_SYSTEM) },
          { role: 'user', content: user },
        ],
        tools: null, temperature: 0.1, maxTokens: 700, reasoningEffort: 'low', signal,
      });
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
      return { verdict: 'done', force: false, comment: '', hint: '', skipped: true, error: 'движок: ' + (e.message || e) };
    }
    const parsed = parseJsonLoose(res && res.content);
    return normalizeSupervisorVerdict(parsed);
  }

  // ---------------------------------------------------------------- полный проход

  async run({ trigger = 'manual', now = Date.now(), signal } = {}) {
    if (this.running) return { ok: false, error: 'Куратор уже выполняется', running: true };
    this.running = true;
    const startedAt = now;
    const cfg = this.settings;
    const id = 'cur-' + Date.now().toString(36) + '-' + crypto.randomBytes(2).toString('hex');
    const report = { id, trigger, ok: true, startedAt, finishedAt: null, archived: { tools: [], skills: [] }, memory: null, missing: null, error: null };
    try {
      await this.scanInventory(now);
      const archived = await this.archiveStale({ now, archiveAfterDays: cfg.archiveAfterDays });
      report.archived = { tools: archived.tools.map((x) => x.name), skills: archived.skills.map((x) => x.name) };
      if (cfg.memory) {
        try { report.memory = await this.curateMemory({ now, signal }); }
        catch (e) { if (e && e.name === 'AbortError') throw e; report.memory = { error: e.message || String(e) }; }
      } else report.memory = { disabled: true };
      if (cfg.createMissing) {
        try { report.missing = await this.createMissing({ now, signal }); }
        catch (e) { if (e && e.name === 'AbortError') throw e; report.missing = { error: e.message || String(e) }; }
      } else report.missing = { disabled: true };
    } catch (e) {
      report.ok = false;
      report.error = e.message || String(e);
    } finally {
      report.finishedAt = now;
      this.running = false;
      this.state.lastRunAt = now;
      this.state.lastRun = report;
      if (!Array.isArray(this.state.runs)) this.state.runs = [];
      this.state.runs.unshift({ id, at: now, trigger, ok: !!report.ok, summary: summarizeReport(report) });
      this.state.runs = this.state.runs.slice(0, 20);
      await this.save();
    }
    return report;
  }

  publicSummary() {
    const cfg = this.settings;
    const lastRun = this.state.lastRun || null;
    return {
      enabled: cfg.enabled,
      intervalMin: cfg.intervalMin,
      archiveAfterDays: cfg.archiveAfterDays,
      memory: cfg.memory,
      createMissing: cfg.createMissing,
      sessionEnabled: cfg.sessionEnabled,
      sessionVisible: cfg.sessionVisible,
      running: this.running,
      lastRunAt: this.state.lastRunAt || 0,
      enabledAt: this.state.enabledAt || 0,
      nextRunAt: this.nextRunAt(),
      lastSummary: (this.state.runs && this.state.runs[0] && this.state.runs[0].summary) || '',
      lastRun,
    };
  }

  publicState() {
    return {
      ...this.publicSummary(),
      settings: this.settings,
      runs: (this.state.runs || []).slice(0, 5),
      archive: this.listArchive(),
    };
  }
}

module.exports = {
  Curator, normalizeCuratorConfig, normalizeSupervisorVerdict, formatCuratorMessage, buildCuratorForcePrompt,
  summarizeReport, withExtraSystem, DEFAULT_CURATOR, SHIPPED_SKILLS, PROTECTED_FACT_TAGS,
  _internals: { noteSectionKey, normTopicKey, clampInt },
};
