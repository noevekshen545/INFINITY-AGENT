// Плагин unkernel-tools · инструмент unkernel_fs_write · создано агентом INFINITY-AGENT 2026-12-24T17:56:40.118Z
'use strict';
const fs = require('fs');
const path = require('path');
const PUBLIC = path.resolve(__dirname, '..', '..', 'os', 'public');

module.exports = {
  name: 'unkernel_fs_write',
  description: 'Записывает файл в раздаваемую Unkernel OS папку (public/). Путь относительно public/. Создаёт промежуточные папки. base64=true — content это base64.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Путь относительно public/, напр. demo-project/index.html' },
      content: { type: 'string', description: 'Содержимое файла' },
      base64: { type: 'boolean', description: 'true — content это base64' }
    },
    required: ['path', 'content']
  },
  async execute(args) {
    let rel = String(args.path || '').replace(/^\/+/g, '');
    if (!rel) throw new Error('path обязателен');
    const full = path.join(PUBLIC, rel);
    if (!full.startsWith(path.resolve(PUBLIC))) throw new Error('Выход за пределы public/ запрещён');
    fs.mkdirSync(path.dirname(full), { recursive: true });
    const data = args.base64 ? Buffer.from(String(args.content), 'base64') : Buffer.from(String(args.content), 'utf8');
    fs.writeFileSync(full, data);
    const st = fs.statSync(full);
    const url = 'http://localhost:8082/' + rel.split('/').map(encodeURIComponent).join('/');
    return `Записано: ${full} (${st.size} байт). URL: ${url}`;
  }
};