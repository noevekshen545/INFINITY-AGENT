'use strict';
/** Планирование: plan_save — сохранить итоговый план реализации (режим /plan). */
const path = require('path');
const { savePlan } = require('../plans');
const { sliceSafe } = require('../textsafe');

module.exports = [
  {
    name: 'plan_save',
    description: 'Сохранить итоговый план реализации (используется в режиме планирования /plan). Записывает markdown-план в файл профиля (data/plans/…) и закрепляет его за текущей сессией: потом план можно показать (/plan) или выполнить (/plan run). Вызывай один раз в конце планирования, когда план готов.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Короткое название плана (например: «Миграция API на v2»)' },
        content: { type: 'string', description: 'Полный текст плана в markdown: цель, текущее состояние, нумерованные шаги с файлами/функциями/командами, риски, проверка' },
        steps: { type: 'array', items: { type: 'string' }, description: 'Необязательный краткий список шагов (для карточки плана в интерфейсе)' },
      },
      required: ['title', 'content'],
    },
    async execute(args, ctx) {
      const title = sliceSafe(String(args.title || '').trim(), 120) || 'План';
      const content = String(args.content || '').trim();
      if (content.length < 20) throw new Error('План слишком короткий — опиши цель, шаги, файлы, риски и проверку');
      const plansDir = ctx.plansDir || path.join(ctx.appRoot || ctx.root || process.cwd(), 'data', 'plans');
      const rec = await savePlan(plansDir, { title, content, steps: args.steps });
      let relFile = rec.file;
      try {
        const rel = path.relative(ctx.appRoot || ctx.root || process.cwd(), rec.absFile).replace(/\\/g, '/');
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) relFile = rel;
      } catch { /* оставляем имя файла */ }
      if (ctx.session) {
        ctx.session.plan = {
          id: rec.id, title: rec.title, file: relFile, createdAt: rec.createdAt,
          content: rec.content, steps: rec.steps,
        };
      }
      return `План «${rec.title}» сохранён: ${relFile} (файл: ${rec.absFile}). План привязан к текущей сессии — показать: /plan, выполнить: /plan run, очистить: /plan clear.`;
    },
  },
];
