// Плагин unkernel-tools · инструмент unkernel_fs_read · создано агентом INFINITY-AGENT 2026-12-24T17:56:40.118Z
'use strict';
const fs = require('fs');
const path = require('path');
const PUBLIC = path.resolve(__dirname, '..', '..', 'os', 'public');

module.exports = {
  name: 'unkernel_fs_read',
  description: 'Читает файл из раздаваемой Unkernel OS папки (public/). Путь относительно public/. base64=true — вернуть base64.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Путь относительно public/' },
      base64: { type: 'boolean', description: 'true — вернуть base64' }
    },
    required: ['path']
  },
  async execute(args) {
    let rel = String(args.path || '').replace(/^\/+/g, '');
    const full = path.join(PUBLIC, rel);
    if (!full.startsWith(path.resolve(PUBLIC))) throw new Error('Выход за пределы public/ запрещён');
    if (!fs.existsSync(full)) throw new Error('Файл не найден: ' + full);
    const st = fs.statSync(full);
    if (st.isDirectory()) {
      const items = fs.readdirSync(full).map(n => {
        const s = fs.statSync(path.join(full, n));
        return (s.isDirectory() ? 'd ' : 'f ') + n + ' (' + s.size + ')';
      });
      return 'Папка ' + full + ':\n' + items.join('\n');
    }
    const buf = fs.readFileSync(full);
    if (args.base64) return buf.toString('base64');
    const text = buf.toString('utf8');
    return `Файл: ${full} (${st.size} байт)\n---\n${text}`;
  }
};