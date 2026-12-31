'use strict';
/** Инструменты LSP / code intelligence: диагностика, hover, определения, ссылки, символы, переименование, форматирование. */
const fs = require('fs');
const path = require('path');
const { LspManager, languageOf } = require('../lsp');

function getLsp(ctx) {
  if (ctx && ctx.lsp && typeof ctx.lsp.diagnostics === 'function') return ctx.lsp;
  const holder = (ctx && (ctx.registry || ctx)) || null;
  if (holder && holder.__lspFallback) return holder.__lspFallback;
  const mgr = new LspManager({
    getConfig: () => (ctx && ctx.settings && ctx.settings.lsp) || {},
    getRoot: () => (ctx && ctx.root) || process.cwd(),
  });
  if (holder) holder.__lspFallback = mgr;
  return mgr;
}

function resolvePathInRoot(ctx, rel) {
  const root = (ctx && ctx.root) || process.cwd();
  if (!rel) throw new Error('Не указан путь к файлу (path)');
  const abs = path.resolve(root, String(rel));
  const r = path.relative(root, abs);
  if (r.startsWith('..') || path.isAbsolute(r)) throw new Error('Путь вне рабочей папки: ' + rel);
  return abs;
}

function fmtDiag(d) {
  return `${d.file}:${d.line}:${d.column}: ${d.severity || 'error'}${d.code ? ' [' + d.code + ']' : ''} ${d.message}`;
}

function formatApplyEdits(text, changes) {
  const edits = (Array.isArray(changes) ? changes : []).slice().sort((a, b) =>
    (b.line - a.line) || ((b.column || 1) - (a.column || 1)));
  const lines = String(text).split('\n');
  for (const e of edits) {
    const li = Math.max(0, (Number(e.line) || 1) - 1);
    const col = Math.max(0, (Number(e.column) || 1) - 1);
    if (!lines[li]) continue;
    if (e.endLine && Number(e.endLine) === li + 1 && e.endColumn) {
      const endCol = Math.max(0, Number(e.endColumn) - 1);
      lines[li] = lines[li].slice(0, col) + String(e.newText || '') + lines[li].slice(Math.max(col, endCol));
    } else {
      lines[li] = lines[li].slice(0, col) + String(e.newText || '') + lines[li].slice(col);
    }
  }
  return lines.join('\n');
}

async function scanWorkspaceDiagnostics(ctx, lsp, maxFiles = 30) {
  const root = (ctx && ctx.root) || process.cwd();
  const exts = new Set(['.js', '.mjs', '.cjs', '.json', '.py']);
  const files = [];
  const walk = (dir, depth) => {
    if (depth > 3 || files.length >= maxFiles) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (files.length >= maxFiles) break;
      if (ent.name.startsWith('.') || ['node_modules', 'data', 'dist', 'build', 'ferstagent-build'].includes(ent.name)) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full, depth + 1);
      else if (exts.has(path.extname(ent.name).toLowerCase())) files.push(full);
    }
  };
  walk(root, 0);
  const report = [];
  for (const f of files) {
    try {
      const r = await lsp.diagnostics(f, { root });
      if (r.diagnostics && r.diagnostics.length) report.push({ file: path.relative(root, f).replace(/\\/g, '/'), diagnostics: r.diagnostics });
    } catch { /* пропускаем битые/нечитаемые */ }
  }
  return report;
}

module.exports = [
  {
    name: 'lsp_diagnostics',
    description: 'Диагностика файла (ошибки/предупреждения) через LSP-сервер, если он установлен, иначе встроенная проверка (JS: node --check, JSON: JSON.parse, Python: ast.parse). Возвращает строки file:line:col: severity message.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Путь к файлу внутри рабочей папки' },
        text: { type: 'string', description: 'Необязательный текст для проверки без чтения файла' },
      },
      required: ['path'],
    },
    async execute(args, ctx) {
      const lsp = getLsp(ctx);
      const abs = resolvePathInRoot(ctx, args.path);
      const r = await lsp.diagnostics(abs, { text: args.text != null ? String(args.text) : null, root: ctx.root });
      if (!r.diagnostics.length) return `Диагностика ${args.path}: ошибок не найдено (${r.source}).`;
      return `Диагностика ${args.path} (${r.source}, ${r.count}):\n` + r.diagnostics.map(fmtDiag).join('\n');
    },
  },
  {
    name: 'code_diagnostics',
    description: 'Диагностика всего проекта (или указанного файла): находит синтаксические ошибки в JS/JSON/Python во вложенных папках (до 30 файлов) через LSP или встроенную проверку.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Необязательно: конкретный файл или подпапка; пусто — обзор проекта' },
      },
    },
    async execute(args, ctx) {
      const lsp = getLsp(ctx);
      if (args.path) {
        const abs = resolvePathInRoot(ctx, args.path);
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
          const r = await lsp.diagnostics(abs, { root: ctx.root });
          return r.diagnostics.length ? r.diagnostics.map(fmtDiag).join('\n') : `Ошибок не найдено (${args.path}, ${r.source}).`;
        }
      }
      const report = await scanWorkspaceDiagnostics(ctx, lsp);
      if (!report.length) return 'Диагностика проекта: ошибок не найдено.';
      const lines = [`Диагностика проекта: проблемных файлов ${report.length}`];
      for (const item of report) {
        lines.push(`\n## ${item.file}`);
        for (const d of item.diagnostics.slice(0, 30)) lines.push('  ' + fmtDiag(d));
      }
      return lines.join('\n');
    },
  },
  {
    name: 'lsp_hover',
    description: 'Hover-подсказка LSP в позиции файла (тип, документация символа). Если LSP-сервер не установлен — возвращает слово под курсором и информацию о символе из встроенного парсера.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        line: { type: 'number', description: 'Строка (1-based)' },
        character: { type: 'number', description: 'Колонка (1-based)' },
        offset: { type: 'number', description: 'Смещение в символах (альтернатива line/character)' },
      },
      required: ['path'],
    },
    async execute(args, ctx) {
      const lsp = getLsp(ctx);
      const abs = resolvePathInRoot(ctx, args.path);
      const r = await lsp.hover(abs, { line: args.line, character: args.character, offset: args.offset, root: ctx.root });
      return r.hover ? `Hover ${args.path}:${r.line}:${r.character} (${r.source}):\n${r.hover}` : `Пусто (${r.source}) в ${args.path}:${r.line}:${r.character}`;
    },
  },
  {
    name: 'lsp_definition',
    description: 'Перейти к определению символа в позиции (LSP textDocument/definition; fallback — поиск объявления символа в файле).',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        line: { type: 'number' },
        character: { type: 'number' },
        offset: { type: 'number' },
      },
      required: ['path'],
    },
    async execute(args, ctx) {
      const lsp = getLsp(ctx);
      const abs = resolvePathInRoot(ctx, args.path);
      const r = await lsp.definition(abs, { line: args.line, character: args.character, offset: args.offset, root: ctx.root });
      const locs = Array.isArray(r.locations) ? r.locations : [];
      if (!locs.length) return `Определение не найдено (${r.source}) для ${args.path}:${args.line || 1}:${args.character || 1}${r.word ? ' (' + r.word + ')' : ''}.`;
      const root = ctx.root || process.cwd();
      return `Определения (${r.source})` + (r.word ? ` для «${r.word}»:` : ':') + '\n' + locs.map((l) => {
        const rel = path.relative(root, l.file || '').replace(/\\/g, '/');
        return `${rel || l.file}:${l.line}:${l.column || 1}`;
      }).join('\n');
    },
  },
  {
    name: 'lsp_references',
    description: 'Найти все ссылки на символ в позиции (LSP textDocument/references; fallback — поиск слова в файле).',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        line: { type: 'number' },
        character: { type: 'number' },
        offset: { type: 'number' },
      },
      required: ['path'],
    },
    async execute(args, ctx) {
      const lsp = getLsp(ctx);
      const abs = resolvePathInRoot(ctx, args.path);
      const r = await lsp.references(abs, { line: args.line, character: args.character, offset: args.offset, root: ctx.root });
      const locs = Array.isArray(r.locations) ? r.locations : [];
      if (!locs.length) return `Ссылок не найдено (${r.source})${r.word ? ' для «' + r.word + '»' : ''}.`;
      const root = ctx.root || process.cwd();
      return `Ссылки (${r.source}, ${locs.length})` + (r.word ? ` «${r.word}»:` : ':') + '\n' + locs.slice(0, 200).map((l) => {
        const rel = path.relative(root, l.file || '').replace(/\\/g, '/');
        return `${rel || l.file}:${l.line}:${l.column || 1}`;
      }).join('\n');
    },
  },
  {
    name: 'lsp_symbols',
    description: 'Список символов файла (функции, классы, методы, переменные, заголовки Markdown) через LSP documentSymbol или встроенный парсер.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
    async execute(args, ctx) {
      const lsp = getLsp(ctx);
      const abs = resolvePathInRoot(ctx, args.path);
      const r = await lsp.symbols(abs, { root: ctx.root });
      if (!r.symbols.length) return `Символы ${args.path}: не найдены (${r.source}).`;
      return `Символы ${args.path} (${r.source}, ${r.symbols.length}):\n` + r.symbols.map((s) => `${s.line}:${s.character} ${s.kind} ${s.name}${s.containerName ? ' (' + s.containerName + ')' : ''}`).join('\n');
    },
  },
  {
    name: 'lsp_rename',
    description: 'Переименовать символ во всех его вхождениях (LSP textDocument/rename; fallback — переименование слова в файле). По умолчанию возвращает список правок (apply:false); apply:true применяет правки к файлам со снимком для отката.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        line: { type: 'number' },
        character: { type: 'number' },
        offset: { type: 'number' },
        newName: { type: 'string', description: 'Новое имя символа' },
        apply: { type: 'boolean', description: 'Применить правки к файлам (по умолчанию false — только показать)' },
      },
      required: ['path', 'newName'],
    },
    async execute(args, ctx) {
      const lsp = getLsp(ctx);
      const abs = resolvePathInRoot(ctx, args.path);
      const r = await lsp.rename(abs, { line: args.line, character: args.character, offset: args.offset, newName: args.newName, root: ctx.root });
      let changes = Array.isArray(r.changes) ? r.changes : [];
      if (!changes.length) return `Переименование: вхождений не найдено (${r.source})${r.word ? ' для «' + r.word + '»' : ''}.`;
      if (!args.apply) {
        return `Переименование (${r.source}, ${changes.length} правок; apply:true — применить):\n` + changes.slice(0, 200).map((c) => {
          const rel = path.relative(ctx.root, c.file || '').replace(/\\/g, '/');
          return `${rel || c.file}:${c.line}:${c.column} → ${c.newText}`;
        }).join('\n');
      }
      const byFile = new Map();
      for (const c of changes) {
        const f = c.file;
        if (!f) continue;
        const rf = path.relative(ctx.root, f);
        if (rf.startsWith('..') || path.isAbsolute(rf)) continue;
        if (!byFile.has(f)) byFile.set(f, []);
        byFile.get(f).push(c);
      }
      let appliedFiles = 0;
      for (const [file, edits] of byFile.entries()) {
        try {
          if (ctx.snapshot) await ctx.snapshot(file, { tool: 'lsp_rename' });
          const original = fs.readFileSync(file, 'utf8');
          const updated = formatApplyEdits(original, edits);
          if (updated !== original) { fs.writeFileSync(file, updated, 'utf8'); appliedFiles++; }
        } catch { /* пропускаем файл, который не удалось обновить */ }
      }
      return `Переименовано (${r.source}): правок ${changes.length}, изменено файлов ${appliedFiles}.`;
    },
  },
  {
    name: 'lsp_format',
    description: 'Отформатировать файл (LSP formatting → внешний форматтер Prettier/Biome/Black/Ruff/gofmt/rustfmt/clang-format/shfmt → встроенный базовый форматтер). По умолчанию только показывает результат; write:true записывает файл (со снимком для отката).',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        write: { type: 'boolean', description: 'Записать отформатированный текст в файл' },
        tabSize: { type: 'number', description: 'Размер отступа (для LSP)' },
      },
      required: ['path'],
    },
    async execute(args, ctx) {
      const lsp = getLsp(ctx);
      const abs = resolvePathInRoot(ctx, args.path);
      let before = '';
      try { before = fs.readFileSync(abs, 'utf8'); } catch { throw new Error('Файл не найден: ' + args.path); }
      const r = await lsp.format(abs, { write: false, tabSize: args.tabSize, root: ctx.root });
      if (args.write) {
        if (!r.changed) return `Файл ${args.path} уже отформатирован (${r.formatter}).`;
        if (ctx.snapshot) await ctx.snapshot(abs, { tool: 'lsp_format' });
        await lsp.format(abs, { write: true, tabSize: args.tabSize, root: ctx.root });
        return `Файл ${args.path} отформатирован (${r.formatter}, было ${before.length} симв. → стало ${r.formatted.length}).`;
      }
      if (!r.changed) return `Файл ${args.path} уже отформатирован (${r.formatter}).`;
      return `Форматирование ${args.path} (${r.formatter}, ${before.length} → ${r.formatted.length} симв.; write:true — записать):\n` + r.formatted;
    },
  },
  {
    name: 'format_file',
    description: 'Псевдоним lsp_format: форматирование файла внешним форматтером или встроенным базовым форматтером (write:true — записать).',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        write: { type: 'boolean' },
        tabSize: { type: 'number' },
      },
      required: ['path'],
    },
    async execute(args, ctx) {
      const tool = module.exports.find((t) => t.name === 'lsp_format');
      return tool.execute(args, ctx);
    },
  },
  {
    name: 'lsp_servers',
    description: 'Показать доступные LSP-серверы и форматтеры (настроенные + автоопределённые в PATH) и активные подключения.',
    parameters: { type: 'object', properties: {} },
    async execute(args, ctx) {
      const lsp = getLsp(ctx);
      const st = lsp.status();
      const lines = [`LSP: ${st.enabled ? 'включён' : 'выключен'}, автоопределение: ${st.autoDetect ? 'да' : 'нет'}`];
      lines.push('Серверы:');
      for (const s of st.servers) lines.push(`- ${s.id} (${(s.langs && s.langs.length ? s.langs : [s.language]).join('/')}): ${s.command} ${s.available ? '✓ доступен' : '✗ не найден'}${s.auto ? ' [авто]' : ''}`);
      lines.push('Форматтеры:');
      for (const f of st.formatters) if (f.available) lines.push(`- ${f.id}: ${f.cmd} ✓`);
      if (!st.formatters.some((f) => f.available)) lines.push('- внешние не найдены, используется встроенный базовый форматтер');
      return lines.join('\n');
    },
  },
];
