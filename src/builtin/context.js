'use strict';
/** Инструмент работы со сжатой историей диалога: поиск/подтягивание деталей из эпох и исходных сообщений. */
module.exports = [
  {
    name: 'context_expand',
    description: 'Найти и подтянуть детали из сжатой части истории текущего диалога: по запросу (ключевые слова) или по номеру эпохи. Найденные фрагменты закрепляются и попадают в системный промпт (pin:true), либо просто возвращаются для просмотра (pin:false). Используй, если после сжатия контекста не хватает подробностей из ранней истории: пути к файлам, числа, выводы инструментов, прошлые решения.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Ключевые слова для поиска в сжатой истории (необязательно, если указан epoch)' },
        epoch: { type: 'number', description: 'Номер сохранённой эпохи сжатия (0 — первая; -1 — последняя)' },
        pin: { type: 'boolean', description: 'Закрепить найденные фрагменты в системном промпте (по умолчанию true)' },
        limit: { type: 'number', description: 'Сколько фрагментов вернуть (1–8, по умолчанию 3)' },
      },
    },
    async execute(args, ctx) {
      const session = ctx && ctx.session;
      if (!session) throw new Error('История диалога недоступна в этом контексте');
      const agent = ctx && ctx.registry && ctx.registry.agent;
      if (!agent || typeof agent.expandCompressed !== 'function') throw new Error('Компрессор контекста недоступен');
      return agent.expandCompressed(session, {
        query: args && args.query != null ? String(args.query) : '',
        epoch: args && args.epoch !== undefined ? args.epoch : null,
        pin: !(args && args.pin === false),
        limit: args && args.limit,
      });
    },
  },
];
