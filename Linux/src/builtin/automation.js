'use strict';
/** Автоматизация: cron-задачи + статистика использования инструментов */

module.exports = [
  {
    name: 'cron_add',
    description: 'Создать задачу по расписанию (cron). Расписания: интервал «every:10m» / «every:2h» (повторять); ОДНОРАЗОВОЕ «in:2h» (через 2 часа — напоминания!) или «at:10:30» / «at:2026-12-25 09:00» (одноразово в назначенное время); cron-выражение из 5 полей «минута час день месяц день_недели» («*/30 * * * *» — каждые 30 минут; «0 9 * * 1-5» — по будням в 9:00). Тип prompt — агент периодически/одноразово выполняет инструкцию; command — выполняется команда терминала. Результат выполнения приходит сообщением в чат, где создана задача.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Понятное имя задачи' },
        schedule: { type: 'string', description: 'Cron-выражение или every:10m' },
        type: { type: 'string', enum: ['prompt', 'command'], description: 'prompt — задача агенту; command — команда терминала' },
        prompt: { type: 'string', description: 'Текст поручения (для type=prompt)' },
        command: { type: 'string', description: 'Команда (для type=command)' },
      },
      required: ['name', 'schedule', 'type'],
    },
    async execute(args, ctx) {
      if (!ctx.cron) throw new Error('cron недоступен');
      const job = await ctx.cron.add({
        name: args.name,
        schedule: args.schedule,
        type: args.type,
        prompt: args.prompt,
        command: args.command,
        sessionId: (ctx.session && ctx.session.id) || null, // результат придёт в этот чат
      });
      return `Задача создана: «${job.name}» (${job.id}), расписание: ${job.schedule}, тип: ${job.type}. Задача активна; результат выполнения появится сообщением в этом чате. Управлять: cron_list, cron_remove, cron_run.`;
    },
  },
  {
    name: 'cron_list',
    description: 'Список cron-задач с расписанием, состоянием и историей запусков.',
    parameters: { type: 'object', properties: {}, required: [] },
    async execute(args, ctx) {
      if (!ctx.cron) throw new Error('cron недоступен');
      const jobs = ctx.cron.list();
      if (!jobs.length) return 'Задач нет. Создай через cron_add.';
      return jobs.map((j) => {
        const last = j.lastRun ? new Date(j.lastRun).toLocaleString('ru-RU') : 'не запускалась';
        const res = j.lastResult ? `${j.lastResult.ok ? 'успех' : 'ошибка'}: ${j.lastResult.summary.slice(0, 120)}` : '—';
        return `[${j.enabled ? 'активна' : 'пауза'}] ${j.name} (${j.id})\n  расписание: ${j.schedule} · тип: ${j.type}\n  последний запуск: ${last} · ${res}\n  ${j.type === 'prompt' ? 'поручение: ' + j.prompt.slice(0, 150) : 'команда: ' + j.command}`;
      }).join('\n\n');
    },
  },
  {
    name: 'cron_remove',
    description: 'Удалить cron-задачу по id.',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', description: 'id задачи (из cron_list)' } },
      required: ['id'],
    },
    async execute(args, ctx) {
      if (!ctx.cron) throw new Error('cron недоступен');
      const job = await ctx.cron.remove(String(args.id || '').trim());
      return `Задача «${job.name}» (${job.id}) удалена.`;
    },
  },
  {
    name: 'cron_run',
    description: 'Немедленно запустить cron-задачу один раз (не меняя расписание).',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', description: 'id задачи' } },
      required: ['id'],
    },
    async execute(args, ctx) {
      if (!ctx.cron) throw new Error('cron недоступен');
      const id = String(args.id || '').trim();
      const job = ctx.cron.get(id);
      if (!job) throw new Error('задача не найдена');
      ctx.cron.requestRun(id);
      return `Запуск задачи «${job.name}» запрошен — планировщик выполнит её в ближайшие секунды. Результат появится в истории задачи (cron_list).`;
    },
  },
  {
    name: 'tool_stats',
    description: 'Статистика использования инструментов: какие инструменты и как часто вызываются, какие операции повторяются (кандидаты на создание нового инструмента через create_tool).',
    parameters: { type: 'object', properties: {}, required: [] },
    async execute(args, ctx) {
      if (!ctx.usage) return 'Статистика недоступна';
      const s = ctx.usage.stats();
      const lines = ['Вызовы инструментов (топ):'];
      lines.push(s.calls.length ? s.calls.map((c) => '  ' + c).join('\n') : '  (пока пусто)');
      lines.push('', 'Повторяющиеся операции:');
      lines.push(s.repeated.length ? s.repeated.map((r) => `  «${r.command}» — ${r.count} раз(а)`).join('\n') : '  (нет)');
      if (s.repeated.length) {
        lines.push('', 'Если это повторяющиеся задачи и подходящего инструмента нет — создай свой через create_tool (JS или Python) и работай через него.');
      }
      return lines.join('\n');
    },
  },
];
