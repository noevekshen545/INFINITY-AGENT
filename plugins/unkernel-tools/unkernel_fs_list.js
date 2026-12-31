// Плагин unkernel-tools · инструмент unkernel_fs_list · создано агентом INFINITY-AGENT 2026-12-24T17:56:40.118Z
'use strict';
const fs = require('fs');
const path = require('path');
const PUBLIC = path.resolve(__dirname, '..', '..', 'os', 'public');

module.exports = {
  name: 'unkernel_fs_list',
  description: 'Списывает дерево файлов в раздаваемой Unkernel OS папке (public/). depth — глубина обхода (по умолчанию 2).',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Подпапка относительно public/ (по умолчанию корень)' },
      depth: { type: 'number', description: 'Глубина обхода (1-5, по умолчанию 2)' }
    },
    required: []
  },
  async execute(args) {
    const rel = String(args.path || '').replace(/^\/+/g, '').replace(/\/+$/, '');
    const root = path.join(PUBLIC, rel);
    if (!root.startsWith(path.resolve(PUBLIC))) throw new Error('Выход за пределы public/ запрещён');
    const maxDepth = Math.max(1, Math.min(5, Number(args.depth) || 2));
    const lines = [];
    function walk(dir, prefix, depth) {
      if (depth > maxDepth) return;
      let items;
      try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { lines.push(prefix + '[ошибка: ' + e.message + ']'); return; }
      items.sort((a, b) => (b.isDirectory() ? 1 : 0) - (a.isDirectory() ? 1 : 0) || a.name.localeCompare(b.name));
      for (const it of items) {
        const full = path.join(dir, it.name);
        if (it.isDirectory()) {
          lines.push(prefix + it.name + '/');
          walk(full, prefix + '  ', depth + 1);
        } else {
          const st = fs.statSync(full);
          lines.push(prefix + it.name + ' (' + st.size + ')');
        }
      }
    }
    lines.push('Дерево ' + root + ' (глубина ' + maxDepth + '):');
    walk(root, '', 1);
    return lines.join('\n');
  }
};