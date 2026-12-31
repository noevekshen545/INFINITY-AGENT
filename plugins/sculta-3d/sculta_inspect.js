// Плагин sculta-3d · инструмент sculta_inspect · создано агентом INFINITY-AGENT 2026-12-27T18:24:17.257Z
const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');

module.exports = {
  name: 'sculta_inspect',
  description: 'Анализ 3D-файла: герметичность, объём, габариты, число граней, плоскости, отверстия, толщина стенок.',
  parameters: {
    type: 'object',
    properties: {
      file: { type: 'string', description: 'Файл модели в рабочей папке' },
      json: { type: 'boolean', description: 'Полный JSON-отчёт' },
    },
    required: ['file'],
  },
  async execute(args, ctx) {
    const root = (ctx && ctx.root) ? ctx.root : process.cwd();
    const bin = path.join(__dirname, 'bin', process.platform === 'win32' ? 'sculta.exe' : 'sculta');
    const f = path.resolve(root, String(args.file || ''));
    if (!fs.existsSync(f)) return 'ОШИБКА: файл не найден: ' + args.file;
    const argv = [bin, 'inspect', f];
    if (args.json) argv.push('--json');
    const r = spawnSync(argv[0], argv.slice(1), { cwd: root, encoding: 'utf8', timeout: 60000, windowsHide: true });
    const out = ((r.stdout || '') + '\n' + (r.stderr || '')).trim();
    return out.length > 12000 ? out.slice(0, 12000) + '\n…(обрезано)' : out;
  },
};
