'use strict';
/**
 * ToolForge — автономное создание инструментов (Hermes-style self-improvement).
 * В фоне смотрит на повторяющиеся операции (UsageTracker) и, если подходящего
 * инструмента нет, просит LLM написать новый инструмент, валидирует его через
 * create_tool (JS/Python) и сохраняет в tools/. Созданный инструмент сразу
 * регистрируется, попадает в системный промпт и в agent.md (проектная память).
 * Учёт обработанных паттернов — data/tool-forge.json.
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { parseJsonLoose } = require('./reflection');

const SYSTEM_PROMPT = `Ты — модуль автосоздания инструментов (ToolForge) AI-агента INFINITY-AGENT (аналог Hermes Agent).
Агент несколько раз вручную выполнял повторяющуюся операцию. Реши, стоит ли превратить её в переиспользуемый инструмент.
Если да — верни СТРОГО валидный JSON без markdown:
{"needed":true,"rationale":"зачем инструмент","name":"snake_case","description":"что делает и когда вызывать","language":"javascript","parameters":{"type":"object","properties":{},"required":[]},"code":"полный код модуля"}
Формат JavaScript-кода: module.exports = { name: '...', description: '...', parameters: {...}, async execute(args, ctx) { ... return 'строка'; } };
Доступны require('child_process'), require('fs'), require('path') и другие встроенные модули Node; ctx.root — рабочая папка пользователя. Внешние пакеты не использовать.
Не делай деструктивных действий по умолчанию; оформляй их параметрами. Имя не должно совпадать с существующими.
Если операция одноразовая/слишком специфичная или уже покрыта инструментом — верни {"needed":false,"reason":"почему"}.`;

function patternKey(command) {
  const tokens = String(command || '').toLowerCase().replace(/[^a-zа-яё0-9_./:-]+/gi, ' ').split(/\s+/).filter(Boolean).sort();
  return crypto.createHash('sha1').update(tokens.join(' ') || String(command || '')).digest('hex').slice(0, 12);
}

class ToolForge {
  constructor({ root, engine, resolveEngine = null, registry, usage, projectNotes = null }) {
    this.root = root;
    this.engine = engine;
    this.resolveEngine = typeof resolveEngine === 'function' ? resolveEngine : null;
    this.registry = registry;
    this.usage = usage;
    this.projectNotes = projectNotes;
    this.file = path.join(root, 'data', 'tool-forge.json');
    this.state = { done: {} };
  }

  /** Движок действия «ToolForge» (может отличаться от основной модели). */
  _engine() {
    try { return (this.resolveEngine && this.resolveEngine()) || this.engine; } catch { return this.engine; }
  }

  async init() {
    try {
      const loaded = JSON.parse(await fsp.readFile(this.file, 'utf8'));
      if (loaded && typeof loaded === 'object' && loaded.done && typeof loaded.done === 'object') this.state = loaded;
    } catch { /* новый файл */ }
    if (!this.state.done || typeof this.state.done !== 'object') this.state.done = {};
  }

  async save() {
    try {
      await fsp.mkdir(path.dirname(this.file), { recursive: true });
      await fsp.writeFile(this.file, JSON.stringify(this.state, null, 2), 'utf8');
    } catch { /* не критично */ }
  }

  existingCustomSummary() {
    const list = [...this.registry.tools.values()].filter((t) => t.custom);
    return list.length
      ? list.map((t) => `- ${t.name} (${t.lang || 'js'}${t.file ? ', ' + t.file : ''}) — ${String(t.description || '').replace(/\s+/g, ' ').slice(0, 140)}`).join('\n')
      : 'нет';
  }

  /**
   * Один проход: взять самый частый необработанный паттерн и попытаться создать инструмент.
   * Возвращает { ok, name?, description?, skipped?, error?, command } или null (нечего делать).
   */
  async maybeForge() {
    if (!this.usage || !this.registry) return null;
    let hints = [];
    try { hints = this.usage.hints(3) || []; } catch { return null; }
    if (!hints.length) return null;
    const hint = hints.find((h) => h && h.command && !this.state.done[patternKey(h.command)]);
    if (!hint) return null;
    const key = patternKey(hint.command);

    const allNames = [...this.registry.tools.keys()].slice(0, 120).join(', ');
    const prompt =
      `Повторяющаяся операция агента (выполнялась ${hint.count} раз):\n\`${hint.command}\`\n\n` +
      `Имена существующих инструментов: ${allNames}\n` +
      `Собственные инструменты:\n${this.existingCustomSummary()}\n\n` +
      `Реши, нужен ли новый инструмент, и верни JSON по формату.`;

    let res;
    try {
      res = await this._engine().chat({
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: prompt },
        ],
        tools: null,
        temperature: 0.2,
        maxTokens: 2200,
        reasoningEffort: 'low',
      });
    } catch (e) {
      // временная ошибка движка — не помечаем паттерн обработанным, попробуем в другой раз
      return { ok: false, error: 'движок: ' + e.message, command: hint.command };
    }

    const parsed = parseJsonLoose(res.content);
    if (!parsed || typeof parsed !== 'object') {
      this.state.done[key] = { at: Date.now(), command: hint.command, error: 'не удалось разобрать JSON' };
      await this.save();
      return { ok: false, error: 'не удалось разобрать JSON', command: hint.command };
    }
    if (!parsed.needed) {
      const reason = String(parsed.reason || parsed.rationale || 'операция не подходит для инструмента').slice(0, 200);
      this.state.done[key] = { at: Date.now(), command: hint.command, skipped: true, reason };
      await this.save();
      return { ok: false, skipped: true, command: hint.command, description: reason };
    }

    const name = String(parsed.name || '').trim().toLowerCase();
    if (!/^[a-z][a-z0-9_]{1,40}$/.test(name)) {
      const err = `некорректное имя инструмента: «${name}»`;
      this.state.done[key] = { at: Date.now(), command: hint.command, error: err };
      await this.save();
      return { ok: false, error: err, command: hint.command };
    }
    if (this.registry.tools.has(name)) {
      this.state.done[key] = { at: Date.now(), command: hint.command, existing: name };
      await this.save();
      return { ok: false, error: `имя «${name}» уже занято`, command: hint.command };
    }
    const language = (String(parsed.language || 'javascript').toLowerCase() === 'python') ? 'python' : 'javascript';
    const description = String(parsed.description || `Инструмент для операции: ${hint.command}`).replace(/\s+/g, ' ').trim().slice(0, 400);
    const parameters = (parsed.parameters && typeof parsed.parameters === 'object')
      ? parsed.parameters
      : { type: 'object', properties: {}, required: [] };
    const code = String(parsed.code || '');
    if (!code.trim()) {
      const err = 'модель не вернула код инструмента';
      this.state.done[key] = { at: Date.now(), command: hint.command, error: err };
      await this.save();
      return { ok: false, error: err, command: hint.command };
    }

    const out = await this.registry.execute('create_tool', JSON.stringify({ name, language, description, parameters, code }));
    if (!out.ok) {
      const err = out.error || 'ошибка create_tool';
      this.state.done[key] = { at: Date.now(), command: hint.command, error: err };
      await this.save();
      return { ok: false, error: err, name, command: hint.command };
    }

    const file = `tools/${name}.${language === 'python' ? 'py' : 'js'}`;
    this.state.done[key] = { at: Date.now(), command: hint.command, name, description, language, file };
    await this.save();

    // проектная память: чтобы агент и в будущем знал о новом инструменте
    try {
      if (this.projectNotes) {
        await this.projectNotes.addNote({
          title: `Новый инструмент: ${name}`,
          content: `${description} Создан автосозданием (ToolForge) для повторяющейся операции «${hint.command.slice(0, 140)}». Вызывается по имени ${name}; файл ${file}.`,
          tags: ['инструмент', 'автосоздание'],
        });
      }
    } catch { /* не критично */ }

    return { ok: true, name, description, language, file, command: hint.command };
  }
}

module.exports = { ToolForge, patternKey };
