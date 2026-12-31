'use strict';
// Мини-приложения агента: create_miniapp / list_miniapps / delete_miniapp.
const { miniapps } = require('../miniapps');

module.exports = [
  {
    name: 'create_miniapp',
    description: 'Создать или обновить мини-приложение — самостоятельную HTML-страницу (игра, калькулятор, дашборд, тренажёр, генератор, интерактивный инструмент) со встроенными CSS и JS в одном файле. Сохраняется в data/miniapps/<slug>/index.html и СРАЗУ появляется у пользователя в модальном окне «Мини-приложения» (кнопка miniapps) — без перезагрузки страницы. В развёрнутой версии приложения мини-приложение можно открыть как виджет на экране (перетаскивание, изменение размера) или в окне WinBox (свернуть, развернуть, на весь экран); его иконка показывается на карточке, в доке над чатом и в заголовке окна. ВСЕГДА используй этот инструмент, когда пользователь просит сделать мини-приложение, игру, интерактивную страницу или простой визуальный инструмент (не создавай его просто файлом в рабочей папке). HTML передавай полным документом: <!doctype html>, <html>, <head> со <style>, <body> со <script>; без внешних библиотек и сетевых запросов (всё внутри одного файла). Для обновления существующего приложения передай его slug и overwrite:true. В HTML автоматически доступен SDK window.ferst: ferst.ask("вопрос") — ответ агента, ferst.agent.ask(...), ferst.agent.askStream(...), ferst.agent.sendToChat({message}) — задача агенту в основной чат, ferst.agent.info().',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Название мини-приложения (показывается на карточке и в заголовке)' },
        html: { type: 'string', description: 'Полный HTML-документ приложения со встроенными CSS и JS' },
        description: { type: 'string', description: 'Короткое описание в одну строку — для карточки в панели miniapps' },
        icon: { type: 'string', description: 'Иконка приложения: эмодзи (например, 🧮, 🎮, ⏱, 📊), имя встроенной иконки (clock, sigma, sparkles, terminal, globe, book, zap, wrench, database, help, tasks, users, pen, code, search, folder, check, apps) или URL/data-URI картинки. Показывается на карточке, в доке запущенных приложений и в заголовке окна WinBox. При обновлении без icon прежняя иконка сохраняется.' },
        slug: { type: 'string', description: 'Идентификатор латиницей через дефис (например, tic-tac-toe). Если не указан — получится из названия' },
        overwrite: { type: 'boolean', description: 'true — обновить существующее приложение с тем же slug' },
      },
      required: ['title', 'html'],
    },
    async execute(args) {
      const item = await miniapps.save({
        title: args.title,
        description: args.description,
        html: args.html,
        icon: args.icon,
        slug: args.slug,
        overwrite: !!args.overwrite,
      });
      return [
        `${args.overwrite ? 'Мини-приложение обновлено' : 'Мини-приложение создано'}: «${item.title}»`,
        `Slug: ${item.slug}`,
        `Иконка: ${item.icon || '(по умолчанию)'}`,
        `Файл: data/miniapps/${item.slug}/index.html`,
        `Адрес: http://localhost:3000${item.url}`,
        'Оно уже показано пользователю в панели miniapps (без перезагрузки страницы). Пользователь может открыть его как виджет на экране, в окне WinBox (в развёрнутой версии) или во встроенном браузере. Если нужно — кратко опиши, что оно умеет.',
        'SDK в мини-приложении: window.ferst.ask("вопрос") / ferst.agent.ask(...) / ferst.agent.askStream(...) / ferst.agent.sendToChat({message}) / ferst.agent.info().',
      ].join('\n');
    },
  },
  {
    name: 'list_miniapps',
    description: 'Список мини-приложений, созданных агентом (панель miniapps): slug, название, иконка, описание, дата обновления.',
    parameters: { type: 'object', properties: {}, required: [] },
    async execute() {
      const list = await miniapps.list();
      if (!list.length) return 'Мини-приложений пока нет. Создай первое через create_miniapp.';
      return list.map((m) => `- ${m.slug} — «${m.title}»${m.icon ? ' · иконка: ' + m.icon : ''}${m.description ? ': ' + m.description : ''}`).join('\n');
    },
  },
  {
    name: 'delete_miniapp',
    description: 'Удалить мини-приложение из панели miniapps по его slug.',
    parameters: {
      type: 'object',
      properties: { slug: { type: 'string', description: 'Slug мини-приложения' } },
      required: ['slug'],
    },
    async execute(args) {
      const slug = String(args.slug || '').trim();
      await miniapps.remove(slug);
      return `Мини-приложение «${slug}» удалено.`;
    },
  },
];
