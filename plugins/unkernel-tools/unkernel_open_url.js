// Плагин unkernel-tools · инструмент unkernel_open_url · создано агентом INFINITY-AGENT 2026-12-24T17:56:40.118Z
'use strict';

module.exports = {
  name: 'unkernel_open_url',
  description: 'Открывает URL или файл в панели-браузере пользователя. Используй для показа страниц Unkernel OS.',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'http(s)-адрес' },
      path: { type: 'string', description: 'Файл в рабочей папке' },
      title: { type: 'string', description: 'Название панели' }
    },
    required: []
  },
  async execute(args, ctx) {
    const { url, path: filePath, title } = args;
    if (ctx && ctx.browser && typeof ctx.browser.open === 'function') {
      await ctx.browser.open({ url, path: filePath, title });
      return url ? 'Открыто в браузере: ' + url : 'Открыт файл: ' + filePath;
    }
    return 'Инструмент browser недоступен в этом контексте. Открой вручную: ' + (url || filePath);
  }
};