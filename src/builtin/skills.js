'use strict';
/**
 * Управление навыками агента (skills/*.md): list_skills / read_skill / delete_skill.
 * Создание/обновление — через learn_skill (эволюция) или write_skill-подобный learn_skill.
 */
const fsp = require('fs').promises;
const path = require('path');
const { sliceSafe } = require('../textsafe');

function normName(v) {
  return String(v || '').trim().toLowerCase().replace(/\.md$/i, '').replace(/[^a-z0-9_-]/g, '_');
}

module.exports = [
  {
    name: 'list_skills',
    description: 'Показать все навыки агента (skills/*.md): имя, описание, ключевые слова, файл. Навыки — проверенные процедуры, которые подставляются в промпт по релевантности; полный текст навыка читает read_skill.',
    parameters: { type: 'object', properties: {}, required: [] },
    async execute(args, ctx) {
      const ss = ctx.skillStore;
      if (!ss || !ss.skills) throw new Error('Хранилище навыков недоступно');
      const list = ss.list();
      if (!list.length) return 'Навыков пока нет. Создай первый через learn_skill.';
      return list.map((s, i) =>
        `${i + 1}. ${s.name} — ${s.description || '(без описания)'} · файл: skills/${s.file}${(s.keywords || []).length ? ' · ключевые слова: ' + s.keywords.join(', ') : ''}`
      ).join('\n');
    },
  },
  {
    name: 'read_skill',
    description: 'Прочитать полный текст навыка по имени (например diagnostics, code-review, git-workflow). Используй, когда нужна процедура навыка целиком или перед его изменением.',
    parameters: {
      type: 'object',
      properties: { name: { type: 'string', description: 'Имя навыка (латиница, дефис/подчёркивание), напр. diagnostics' } },
      required: ['name'],
    },
    async execute(args, ctx) {
      const ss = ctx.skillStore;
      if (!ss || !ss.skills) throw new Error('Хранилище навыков недоступно');
      const name = normName(args.name);
      if (!name) throw new Error('Укажи name навыка');
      const s = ss.skills.get(name);
      if (!s) throw new Error(`Навык «${name}» не найден. Доступные: ${[...ss.skills.keys()].join(', ') || '(нет)'}`);
      const body = String(s.body || '');
      return `Навык «${s.name}» (skills/${s.file})\nОписание: ${s.description || '—'}\nКлючевые слова: ${(s.keywords || []).join(', ') || '—'}\n\n${body.length > 20000 ? sliceSafe(body, 20000) + '\n… [обрезано]' : body}`;
    },
  },
  {
    name: 'delete_skill',
    description: 'Удалить навык по имени (файл skills/<name>.md) — необратимо. Используй, только если навык устарел/ошибочен и пользователь согласен. В режиме подтверждений требует одобрения пользователя.',
    parameters: {
      type: 'object',
      properties: { name: { type: 'string', description: 'Имя навыка для удаления' } },
      required: ['name'],
    },
    async execute(args, ctx) {
      const ss = ctx.skillStore;
      if (!ss || !ss.skills) throw new Error('Хранилище навыков недоступно');
      const name = normName(args.name);
      if (!name) throw new Error('Укажи name навыка');
      const s = ss.skills.get(name);
      if (!s) throw new Error(`Навык «${name}» не найден. Доступные: ${[...ss.skills.keys()].join(', ') || '(нет)'}`);
      const file = path.join(ss.dir, path.basename(String(s.file || `${name}.md`)));
      await fsp.unlink(file);
      await ss.reindex();
      return `Навык «${s.name}» удалён (skills/${path.basename(file)}). Индекс навыков обновлён (осталось: ${ss.skills.size}).`;
    },
  },
];
