// Создано агентом INFINITY-AGENT 2026-12-24T09:13:33.360Z
// Создано агентом INFINITY-AGENT 2026-12-24T08:53:34.678Z
const fs = require('fs');
const path = require('path');

module.exports = {
  name: 'sandviz',
  description: 'Генератор песочных p5.js-визуализаций: оборачивает код сцены в HTML-шаблон с SandLib (визуализации/<slug>.html в рабочей папке сессии). Возвращает путь к файлу и готовую ссылку для открытия.',
  parameters: {
    type: 'object',
    properties: {
      slug: { type: 'string', description: 'Имя файла (латиница, дефисы): результат — visualizations/<slug>.html' },
      title: { type: 'string', description: 'Заголовок на сцене (по центру сверху)' },
      hint: { type: 'string', description: 'Подсказка внизу экрана (управление)' },
      code: { type: 'string', description: 'JS-код сцены: функции setup()/draw() и любые свои; доступны S (SandLib), p5, window' },
      bg: { type: 'string', description: 'Цвет фона #rrggbb (по умолчанию #070a14)' },
      workdir: { type: 'string', description: 'Корень рабочей папки сессии (куда положить visualizations/). По умолчанию — рабочая папка сессии (ctx)' }
    },
    required: ['slug', 'code']
  },
  async execute(args, ctx) {
    const slug = String(args.slug || 'scene').replace(/[^a-z0-9-]/gi, '-').toLowerCase();
    const bg = args.bg || '#070a14';
    const title = String(args.title || '').replace(/[<>]/g, '');
    const hint = String(args.hint || 'клик — действие · мышь — вращение · колесо — зум · R — сброс').replace(/[<>]/g, '');
    const code = String(args.code || '');

    // кэш-бастер: webview кэширует sand-lib.js между сессиями, файл может устареть
    const v = Date.now();

    const html = `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<title>${title || slug}</title>
<style>
html,body{margin:0;padding:0;background:${bg};overflow:hidden}
canvas{display:block;cursor:crosshair}
#err{position:fixed;left:10px;bottom:10px;color:#ff6b6b;font:12px monospace;white-space:pre-wrap;z-index:9;max-width:90vw}
</style>
<script src="http://localhost:3000/vendor/p5.min.js"></script>
<script src="sand-lib.js?v=${v}"></script>
</head>
<body>
<div id="err"></div>
<script>
window.onerror=function(m,s,l){document.getElementById('err').textContent='Ошибка: '+m+' (строка '+l+')';};
/* Код сцены: setup()/draw() и свои функции. S создаётся в setup() (p5-функции типа lerp доступны только после инициализации). */
let S = null;
${code}
new p5();
</script>
</body>
</html>`;

    const root = args.workdir
      ? path.resolve(args.workdir)
      : path.resolve((ctx && (ctx.cwd || ctx.workdir)) || process.cwd());
    const outDir = path.join(root, 'visualizations');
    fs.mkdirSync(outDir, { recursive: true });
    const outPath = path.join(outDir, slug + '.html');
    fs.writeFileSync(outPath, html, 'utf8');

    const rel = 'visualizations/' + slug + '.html';
    return { path: outPath, rel: rel, url: 'http://localhost:3000/' + rel, bytes: html.length };
  }
};