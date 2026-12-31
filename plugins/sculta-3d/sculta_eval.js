// Плагин sculta-3d · инструмент sculta_eval · создано агентом INFINITY-AGENT 2026-12-27T18:24:17.257Z
const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');

module.exports = {
  name: 'sculta_eval',
  description: '3D-моделирование на языке Sculta-Pipe (движок Sculta, Rust): примитивы (box, cyl, sphere, torus, gear, loft, revolve, thread, text3d, sweep), операции (add/cut/intersect, bevel, shell, subsurf, mirror, radial, deform, smooth_add/cut), материалы. Сохраняет .glb/.stl/.step/.3mf/… и рендерит PNG-превью без GPU.',
  parameters: {
    type: 'object',
    properties: {
      script: { type: 'string', description: 'Код на Sculta-Pipe' },
      name: { type: 'string', description: 'Базовое имя файлов (по умолчанию model)' },
      outputs: { type: 'array', items: { type: 'string' }, description: 'Форматы экспорта, по умолчанию ["glb"]' },
      render: { type: 'string', description: 'Путь PNG-превью относительно рабочей папки' },
      view: { type: 'string', enum: ['quad', 'front', 'back', 'right', 'left', 'top', 'iso'], description: 'Ракурс превью (по умолчанию iso)' },
      mode: { type: 'string', enum: ['shaded', 'section', 'wire', 'scale'], description: 'Режим рендера' },
      size: { type: 'number', description: 'Размер PNG в пикселях (по умолчанию 800)' },
      aa: { type: 'boolean', description: 'Сглаживание 2x' },
      scene: { type: 'boolean', description: 'Все именованные части' },
      strict: { type: 'boolean', description: 'Строгая проверка герметичности (по умолчанию true)' },
      unit: { type: 'string', description: 'Единица модели: m|cm|mm|um|in|ft' },
    },
    required: ['script'],
  },
  async execute(args, ctx) {
    const root = (ctx && ctx.root) ? ctx.root : process.cwd();
    const bin = path.join(__dirname, 'bin', process.platform === 'win32' ? 'sculta.exe' : 'sculta');
    if (!fs.existsSync(bin)) return 'ОШИБКА: не найден бинарник sculta: ' + bin;
    const base = String(args.name || 'model').replace(/[^\w.\-]+/g, '_');
    const scriptPath = path.join(root, base + '.sculta');
    fs.writeFileSync(scriptPath, String(args.script || ''), 'utf8');

    const argv = [bin, 'eval', args.strict === false ? '--no-strict' : '--strict'];
    if (args.unit) argv.push('--unit', String(args.unit));
    if (args.scene) argv.push('--scene');

    const exts = (Array.isArray(args.outputs) && args.outputs.length) ? args.outputs : ['glb'];
    const meshOuts = exts.map((e) => path.join(root, base + '.' + String(e).replace(/^\./, '')));
    const png = args.render ? path.resolve(root, String(args.render)) : null;
    const all = meshOuts.slice();
    if (png) { all.push(png); argv.push('--render', png, '--view', args.view || 'iso', '--size', String(args.size || 800)); if (args.aa !== false) argv.push('--aa'); if (args.mode) argv.push('--mode', String(args.mode)); }
    argv.push('--out', all.join(','));
    argv.push(scriptPath);

    const r = spawnSync(argv[0], argv.slice(1), { cwd: root, encoding: 'utf8', timeout: 180000, windowsHide: true });
    const out = ((r.stdout || '') + '\n' + (r.stderr || '')).trim();
    const lines = [];
    lines.push('exit_code=' + r.status);
    if (r.error) lines.push('spawn_error=' + r.error.message);
    lines.push('script: ' + path.relative(root, scriptPath));
    for (const f of all) {
      try { const st = fs.statSync(f); lines.push('file: ' + path.relative(root, f) + '  ' + (st.size / 1024).toFixed(1) + ' KB'); }
      catch (e) { lines.push('file: ' + path.relative(root, f) + '  (нет)'); }
    }
    lines.push('--- вывод sculta ---');
    lines.push(out.length > 9000 ? out.slice(0, 9000) + '\n…(обрезано)' : out);
    return lines.join('\n');
  },
};
