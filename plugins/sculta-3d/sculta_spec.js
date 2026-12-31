// Плагин sculta-3d · инструмент sculta_spec · создано агентом INFINITY-AGENT 2026-12-27T18:24:17.257Z
const path = require('path');
const { spawnSync } = require('child_process');

module.exports = {
  name: 'sculta_spec',
  description: 'Справка по языку Sculta-Pipe: полная спецификация или тема (patterns, deform, curves, uv, remesh, scene, stdlib, limits).',
  parameters: {
    type: 'object',
    properties: {
      topic: { type: 'string', description: 'Тема спецификации' },
      gbnf: { type: 'boolean', description: 'Грамматика GBNF' },
    },
    required: [],
  },
  async execute(args, ctx) {
    const bin = path.join(__dirname, 'bin', process.platform === 'win32' ? 'sculta.exe' : 'sculta');
    const argv = [bin, 'spec'];
    if (args.topic) argv.push('--topic', String(args.topic));
    if (args.gbnf) argv.push('--gbnf');
    const r = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', timeout: 30000, windowsHide: true });
    const out = ((r.stdout || '') + '\n' + (r.stderr || '')).trim();
    return out.length > 14000 ? out.slice(0, 14000) + '\n…(обрезано)' : out;
  },
};
