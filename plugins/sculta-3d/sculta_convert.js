// Плагин sculta-3d · инструмент sculta_convert · создано агентом INFINITY-AGENT 2026-12-27T18:24:17.257Z
const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');

module.exports = {
  name: 'sculta_convert',
  description: 'Конвертирует 3D/2D-файлы между 20 форматами через Sculta (glb, gltf, obj, stl, 3mf, step, ply, off, usda, usdz, dae, amf, x3d, wrl, fbx, vox, dxf, svg, png), умеет 2D→3D экструзию и сечения.',
  parameters: {
    type: 'object',
    properties: {
      input: { type: 'string', description: 'Входной файл в рабочей папке' },
      outputs: { type: 'array', items: { type: 'string' }, description: 'Выходные файлы' },
      view: { type: 'string', enum: ['quad', 'front', 'back', 'right', 'left', 'top', 'iso'], description: 'Ракурс PNG' },
      size: { type: 'number', description: 'Размер PNG в пикселях' },
      from_unit: { type: 'string', description: 'Единица исходника' },
      to_unit: { type: 'string', description: 'Единица результата' },
      section: { type: 'number', description: 'Z-плоскость сечения' },
      extrude: { type: 'number', description: 'Глубина экструзии 2D' },
      repair: { type: 'boolean', description: 'Починить топологию' },
      merge: { type: 'boolean', description: 'Слить части' },
    },
    required: ['input', 'outputs'],
  },
  async execute(args, ctx) {
    const root = (ctx && ctx.root) ? ctx.root : process.cwd();
    const bin = path.join(__dirname, 'bin', process.platform === 'win32' ? 'sculta.exe' : 'sculta');
    const input = path.resolve(root, String(args.input || ''));
    if (!fs.existsSync(input)) return 'ОШИБКА: файл не найден: ' + args.input;
    const outs = (Array.isArray(args.outputs) ? args.outputs : [String(args.outputs || '')]).filter(Boolean).map((o) => path.resolve(root, String(o)));
    const argv = [bin, 'convert', input, '--out', outs.join(',')];
    if (args.from_unit) argv.push('--from-unit', String(args.from_unit));
    if (args.to_unit) argv.push('--to-unit', String(args.to_unit));
    if (args.view) argv.push('--view', String(args.view));
    if (args.size) argv.push('--size', String(args.size));
    if (args.section !== undefined && args.section !== null) argv.push('--section', String(args.section));
    if (args.extrude !== undefined && args.extrude !== null) argv.push('--extrude', String(args.extrude));
    if (args.repair) argv.push('--repair');
    if (args.merge) argv.push('--merge');
    const r = spawnSync(argv[0], argv.slice(1), { cwd: root, encoding: 'utf8', timeout: 180000, windowsHide: true });
    const out = ((r.stdout || '') + '\n' + (r.stderr || '')).trim();
    const lines = ['exit_code=' + r.status];
    for (const f of outs) {
      try { const st = fs.statSync(f); lines.push('file: ' + path.relative(root, f) + '  ' + (st.size / 1024).toFixed(1) + ' KB'); }
      catch (e) { lines.push('file: ' + path.relative(root, f) + '  (нет)'); }
    }
    lines.push('--- вывод sculta ---');
    lines.push(out.length > 6000 ? out.slice(0, 6000) + '\n…(обрезано)' : out);
    return lines.join('\n');
  },
};
