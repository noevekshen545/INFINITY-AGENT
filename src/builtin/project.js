'use strict';
/** Инструменты проектной памяти: project_note — запись заметки в agent.md рабочей папки. */

module.exports = [
  {
    name: 'project_note',
    description: 'Добавить заметку в agent.md рабочей папки (проектная память). Пиши сюда важное о проекте: структура и архитектура, команды запуска/сборки/тестов, принятые решения и договорённости, что изменено, открытые задачи и следующие шаги. Не дублируй существующие заметки (файл подставляется в промпт блоком «Заметки проекта»); для крупной перестройки можно редактировать agent.md через read_file/edit_file.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Короткий заголовок заметки (до 90 символов)' },
        content: { type: 'string', description: 'Текст заметки: суть, факты, команды, решения (до 4000 символов)' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Теги, напр. ["архитектура", "команды"]' },
      },
      required: ['content'],
    },
    async execute(args, ctx) {
      if (!ctx.projectNotes) throw new Error('Проектная память недоступна');
      if (!args.content || !String(args.content).trim()) throw new Error('content пустой');
      const res = await ctx.projectNotes.addNote({
        title: args.title || 'Заметка',
        content: String(args.content),
        tags: Array.isArray(args.tags) ? args.tags : [],
        workspace: ctx.root, // рабочая папка текущей сессии (или глобальная по умолчанию)
      });
      if (res.skipped) {
        return `Заметка не добавлена: похожая уже есть в agent.md (${ctx.root}).`;
      }
      try { if (ctx.memory && ctx.memory.scheduleReindex) ctx.memory.scheduleReindex(); } catch { /* */ }
      return `Заметка добавлена в agent.md рабочей папки сессии (${ctx.root}, ${res.bytes} байт). Файл подставляется в промпт автоматически.`;
    },
  },
];
