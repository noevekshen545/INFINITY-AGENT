// Плагин unkernel-tools · инструмент unkernel_fs_delete · создано агентом INFINITY-AGENT 2026-12-24T17:56:40.118Z
'use strict';
const fs = require('fs');
const path = require('path');
const PUBLIC = path.resolve(__dirname, '..', '..', 'os', 'public');

module.exports = {
  name: 'unkernel_fs_delete',
  description: 'Удаляет файл или папку из раздаваемой Unkernel OS папки (public/). Рекурсивно. Требует confirm=true.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Путь относительно public/' },
      confirm: { type: 'boolean', description: 'true — подтвердить удаление' }
    },
    required: ['path', 'confirm']
  },
  async execute(args) {
    if (!args.confirm) throw new Error('Нужен confirm=true');
    const rel = String(args.path || '').replace(/^\/+/g, '');
    const full = path.join(PUBLIC, rel);
    if (!full.startsWith(path.resolve(PUBLIC))) throw new Error('Выход за пределы public/ запрещён');
    if (!fs.existsSync(full)) throw new Error('Не найдено: ' + full);
    const st = fs.statSync(full);
    if (st.isDirectory()) fs.rmSync(full, { recursive: true });
    else fs.unlinkSync(full);
    return 'Удалено: ' + full;
  }
};