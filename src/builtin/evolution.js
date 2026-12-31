'use strict';
/** Инструменты самосовершенствования: learn_skill (навыки) + propose_change (предложения) */

module.exports = [
  {
    name: 'learn_skill',
    description: 'Выучить и сохранить переиспользуемый навык: процедуру в skills/*.md (name, description, keywords, markdown-тело). Используй, когда пользователь научил тебя что-то делать, ты нашёл эффективное решение повторяющейся задачи или завершил сложный многошаговый план. Релевантные навыки автоматически подставляются в твой промпт.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Имя навыка: латиница, snake_case/дефис, напр. weekly_report' },
        description: { type: 'string', description: 'Когда применять навык (одно предложение)' },
        keywords: { type: 'array', items: { type: 'string' }, description: 'Ключевые слова для поиска навыка' },
        body: { type: 'string', description: 'Markdown-процедура: пошаговая инструкция' },
      },
      required: ['name', 'description', 'body'],
    },
    async execute(args, ctx) {
      if (!ctx.skillStore) throw new Error('Хранилище навыков недоступно');
      const res = await ctx.skillStore.write({
        name: args.name,
        description: args.description,
        keywords: Array.isArray(args.keywords) ? args.keywords : String(args.keywords || '').split(','),
        body: args.body,
      });
      return `Навык «${res.name}» сохранён: ${res.file} (${res.bytes} байт). Индекс обновлён — навык будет подставляться автоматически, когда он релевантен запросу.`;
    },
  },
  {
    name: 'propose_change',
    description: 'Предложить улучшение себя. Предложение уходит пользователю на одобрение (панель «Эволюция» в UI). Типы: prompt_extension (доп. инструкции себе, markdown), skill (полный .md навыка с frontmatter), tool (JS-код нового инструмента). Ядро кода менять напрямую нельзя — только через предложения. Каждое предложение — маленькое, с обоснованием.',
    parameters: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['prompt_extension', 'skill', 'tool'], description: 'Тип предложения' },
        title: { type: 'string', description: 'Короткое название (что и зачем)' },
        rationale: { type: 'string', description: 'Обоснование: какую проблему решает, какой эффект' },
        content: { type: 'string', description: 'Содержимое: markdown инструкций / полный .md навыка / JS-код инструмента' },
      },
      required: ['type', 'title', 'content'],
    },
    async execute(args, ctx) {
      if (!ctx.proposals) throw new Error('Хранилище предложений недоступно');
      const rec = await ctx.proposals.create({
        type: args.type,
        title: args.title,
        rationale: args.rationale,
        content: args.content,
      });
      const evo = (ctx.settings && ctx.settings.evolution) || {};
      if (evo.autoAccept === true) {
        try {
          const applied = await ctx.proposals.apply(rec.id, { safeCheck: evo.safeCheck !== false, auto: true });
          return `Предложение ${applied.id} (тип: ${applied.type}) автоматически применено: авто-принятие эволюции включено в настройках. При необходимости его можно откатить в панели «Эволюция».`;
        } catch (e) {
          return `Предложение ${rec.id} (тип: ${rec.type}) создано, но авто-применение не удалось: ${e.message}. Изменения откатаны, предложение ждёт решения пользователя в панели «Эволюция».`;
        }
      }
      return `Предложение ${rec.id} (тип: ${rec.type}) создано и ждёт решения пользователя в панели «Эволюция». Если пользователь отклонит — учти причину и предложи другой вариант.`;
    },
  },
];
