'use strict';
/** Уточняющие вопросы пользователю: ask_user (пауза агента до ответа). */

module.exports = [
  {
    name: 'ask_user',
    description: 'Задать пользователю уточняющий вопрос и дождаться ответа, не завершая задачу. Используй, когда задача неоднозначна, не хватает важных параметров (папка, файл, формат, вариант, срок) или нужно подтвердить выбор перед необратимым действием. Задавай один чёткий конкретный вопрос за раз; options — необязательные готовые варианты ответа (до 8). Не задавай вопрос, если можешь разумно предположить сам; сначала быстро проверь доступные данные.',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'Чёткий уточняющий вопрос пользователю' },
        options: { type: 'array', items: { type: 'string' }, description: 'Готовые варианты ответа (необязательно, до 8)' },
      },
      required: ['question'],
    },
    async execute(args, ctx) {
      const question = String(args.question || '').trim();
      if (!question) throw new Error('question пустой');
      if (typeof ctx.askUser !== 'function') {
        throw new Error('Уточняющие вопросы недоступны в этом режиме (нет пользователя онлайн: cron/суб-агент). Прими разумное допущение и продолжи без вопроса.');
      }
      const options = Array.isArray(args.options)
        ? args.options.map((x) => String(x).trim()).filter(Boolean).slice(0, 8)
        : [];
      const answer = await ctx.askUser({ question: question.slice(0, 4000), options });
      return `Ответ пользователя: ${answer}`;
    },
  },
];
