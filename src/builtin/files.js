'use strict';
/** Файловые инструменты: read_file, write_file, edit_file, list_dir, search_files */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { sliceSafe } = require('../textsafe');

const SKIP_DIRS = new Set(['node_modules', '.git', '.next', 'dist', 'build', '__pycache__']);

/** Защищённое ядро: агент может читать, но не писать напрямую — только через propose_change. */
const PROTECTED_CORE = ['server.js', 'package.json', 'src/', 'public/', 'test/'];

function assertWritable(root, abs, appRoot) {
  // Защита ядра INFINITY-AGENT действует только когда рабочая папка — сам INFINITY-AGENT
  // (в чужих проектах пользователя папки src/, test/ и т. п. редактировать можно).
  if (appRoot && path.resolve(root) !== path.resolve(appRoot)) return;
  const rel = path.relative(root, abs).replace(/\\/g, '/');
  if (!rel || rel === '..') return;
  for (const p of PROTECTED_CORE) {
    const plain = p.endsWith('/') ? p.slice(0, -1) : p;
    if (rel === plain || rel.startsWith(p)) {
      throw new Error(
        `«${rel}» — защищённое ядро агента, запись напрямую запрещена. ` +
        `Читать исходники можно (read_file), а изменять — только через propose_change ` +
        `(пользователь одобрит в панели «Эволюция»).`
      );
    }
  }
}

/** Корень для чтения: scope:'agent' — файлы самого INFINITY-AGENT (только чтение), иначе рабочая папка сессии. */
function readRootFor(ctx, args) {
  if (args && args.scope === 'agent') {
    return (ctx && (ctx.appRoot || (ctx.registry && ctx.registry.root))) || ctx.root;
  }
  return ctx.root;
}
/* В scope:"agent" доступны исходники, навыки, плагины и инструменты INFINITY-AGENT,
   но не data/ (память, сессии, заметки, настройки и другие профили), не agent.md
   и не служебные секреты. Иначе агент чистого профиля мог бы прочитать чужую
   память через scope:"agent". */
const AGENT_SCOPE_DENY_TOP = new Set(['data', 'node_modules', '.git', 'logs', 'downloads', 'screenshots', 'os', 'HermesBackend']);
function isAgentScopeDenied(root, abs) {
  const rel = path.relative(root, abs).replace(/\\/g, '/');
  if (!rel) return false;
  const segs = rel.split('/');
  if (AGENT_SCOPE_DENY_TOP.has(segs[0])) return true;
  if (segs.length === 1 && /^agent\.md$/i.test(segs[0])) return true;
  if (/(^|\/)\.env(\.|$)/i.test(rel)) return true;
  return false;
}
const SCOPE_PROP = { type: 'string', enum: ['workspace', 'agent'], description: 'Где искать: workspace — рабочая папка сессии (по умолчанию), agent — файлы самого INFINITY-AGENT (ядро, навыки, плагины, инструменты) только для чтения, даже если сессия работает в другой папке' };

function makeResolver(root) {
  return (p) => {
    const abs = path.resolve(root, p || '.');
    const rel = path.relative(root, abs);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`Путь «${p}» вне рабочей папки ${root}`);
    }
    return abs;
  };
}

async function readText(abs) {
  const st = await fsp.stat(abs);
  if (st.size > 5 * 1024 * 1024) throw new Error(`Файл слишком большой (${st.size} байт)`);
  const text = await fsp.readFile(abs, 'utf8');
  if (text.slice(0, 4096).includes('\u0000')) throw new Error('Файл бинарный — текстовое чтение недоступно');
  return text;
}

function globMatch(fileName, pattern) {
  if (!pattern) return true;
  const p = String(pattern).trim();
  if (p.startsWith('*')) return fileName.toLowerCase().endsWith(p.slice(1).toLowerCase());
  return fileName.toLowerCase().includes(p.toLowerCase());
}

async function* walk(dir, root, depth = 0, opts = {}) {
  if (depth > 6) return;
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (opts && typeof opts.skip === 'function' && opts.skip(full)) continue;
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      yield* walk(full, root, depth + 1, opts);
    } else if (e.isFile()) {
      yield full;
    }
  }
}

module.exports = [
  {
    name: 'read_file',
    description: 'Прочитать текстовый файл из рабочей папки. Можно указать offset (строка начала) и limit (число строк). Возвращает текст с номерами строк. scope:"agent" — прочитать файл самого INFINITY-AGENT (исходники ядра, навыки skills/*.md, плагины) только для чтения, даже если рабочая папка сессии другая.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Путь к файлу относительно рабочей папки (или корня INFINITY-AGENT при scope:"agent")' },
        offset: { type: 'number', description: 'Номер первой строки (с 0)' },
        limit: { type: 'number', description: 'Максимум строк' },
        scope: SCOPE_PROP,
      },
      required: ['path'],
    },
    async execute(args, ctx) {
      const root = readRootFor(ctx, args);
      const abs = makeResolver(root)(args.path);
      if (args && args.scope === 'agent' && isAgentScopeDenied(root, abs)) {
        throw new Error(`Путь «${args.path}» недоступен в scope:"agent": данные профилей, память и секреты не читаются`);
      }
      const text = await readText(abs);
      const lines = text.split(/\r?\n/);
      const offset = Math.max(0, args.offset || 0);
      const limit = args.limit || 400;
      const slice = lines.slice(offset, offset + limit);
      const numbered = slice.map((l, i) => `${offset + i + 1}| ${l}`).join('\n');
      const truncated = lines.length > offset + limit;
      return `${numbered}${truncated ? `\n… [всего строк: ${lines.length}, показано ${slice.length} с строки ${offset + 1}]` : ''}`;
    },
  },
  {
    name: 'write_file',
    description: 'Создать или перезаписать текстовый файл (целиком). Для точечных правок существующего файла используй edit_file. Директории создаются автоматически.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Путь к файлу' },
        content: { type: 'string', description: 'Полное содержимое файла' },
        append: { type: 'boolean', description: 'Дописывать в конец вместо перезаписи' },
      },
      required: ['path', 'content'],
    },
    async execute(args, ctx) {
      const abs = makeResolver(ctx.root)(args.path);
      assertWritable(ctx.root, abs, ctx.appRoot);
      await fsp.mkdir(path.dirname(abs), { recursive: true });
      // Снапшот перед изменением (если файл уже был) — пользователь сможет откатить правку
      if (typeof ctx.snapshot === 'function') { try { await ctx.snapshot(abs, { tool: 'write_file' }); } catch { /* откат не должен блокировать запись */ } }
      if (args.append) await fsp.appendFile(abs, args.content, 'utf8');
      else await fsp.writeFile(abs, args.content, 'utf8');
      const stat = await fsp.stat(abs);
      return `Записано: ${path.relative(ctx.root, abs)} (${stat.size} байт, ${args.append ? 'допись' : 'перезапись'})`;
    },
  },
  {
    name: 'edit_file',
    description: 'Точечная правка файла: заменить точную подстроку old_string на new_string. old_string должен встречаться в файле ровно один раз (или укажи replace_all=true). Предпочтительный способ менять код — не перезаписывай файл целиком.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Путь к файлу' },
        old_string: { type: 'string', description: 'Точный фрагмент текста для замены (включая пробелы и переносы строк)' },
        new_string: { type: 'string', description: 'Новый текст' },
        replace_all: { type: 'boolean', description: 'Заменить все совпадения (по умолчанию — только первое, и то при уникальности)' },
      },
      required: ['path', 'old_string', 'new_string'],
    },
    async execute(args, ctx) {
      const abs = makeResolver(ctx.root)(args.path);
      assertWritable(ctx.root, abs, ctx.appRoot);
      const oldS = String(args.old_string ?? '');
      const newS = String(args.new_string ?? '');
      if (!oldS) throw new Error('old_string пустой');
      if (oldS === newS) throw new Error('old_string и new_string совпадают — правка бессмысленна');
      const text = await readText(abs);
      const count = text.split(oldS).length - 1;
      if (count === 0) {
        throw new Error('old_string не найден в файле. Прочитай файл (read_file) и используй точный фрагмент.');
      }
      if (count > 1 && !args.replace_all) {
        throw new Error(`Найдено ${count} совпадений old_string. Уточни фрагмент (добавь контекст) или поставь replace_all=true.`);
      }
      const updated = args.replace_all ? text.split(oldS).join(newS) : text.replace(oldS, newS);
      if (typeof ctx.snapshot === 'function') { try { await ctx.snapshot(abs, { tool: 'edit_file' }); } catch { /* откат не должен блокировать правку */ } }
      await fsp.writeFile(abs, updated, 'utf8');
      const applied = args.replace_all ? count : 1;
      return `Правка применена: ${path.relative(ctx.root, abs)} — заменено фрагментов: ${applied}, размер: ${Buffer.byteLength(updated)} байт`;
    },
  },
  {
    name: 'multi_edit',
    description: 'Несколько точечных правок одного файла за один вызов (предпочтительно вместо серии edit_file). edits — массив объектов { old_string, new_string, replace_all? }; правки применяются по порядку к тексту с учётом предыдущих. Атомарно: если хоть одна old_string не найдена или неоднозначна (без replace_all) — файл НЕ меняется и возвращается ошибка с номером правки. Перед записью снимается один снапшот на весь пакет (кнопка «Отменить» вернёт файл к состоянию до вызова).',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Путь к файлу относительно рабочей папки' },
        edits: {
          type: 'array',
          description: 'Список правок (до 50): [{ old_string, new_string, replace_all? }]',
          items: {
            type: 'object',
            properties: {
              old_string: { type: 'string', description: 'Точный фрагмент для замены (уникальный в файле, если replace_all не true)' },
              new_string: { type: 'string', description: 'Новый текст' },
              replace_all: { type: 'boolean', description: 'Заменить все совпадения (по умолчанию false)' },
            },
            required: ['old_string', 'new_string'],
          },
        },
      },
      required: ['path', 'edits'],
    },
    async execute(args, ctx) {
      const abs = makeResolver(ctx.root)(args.path);
      assertWritable(ctx.root, abs, ctx.appRoot);
      const edits = Array.isArray(args.edits) ? args.edits : [];
      if (!edits.length) throw new Error('edits пустой — передай массив правок [{old_string, new_string}]');
      if (edits.length > 50) throw new Error(`Слишком много правок за раз (${edits.length}, максимум 50)`);
      const original = await readText(abs);
      let text = original;
      const applied = [];
      for (let i = 0; i < edits.length; i++) {
        const e = edits[i] || {};
        const oldS = String(e.old_string ?? '');
        const newS = String(e.new_string ?? '');
        if (!oldS) throw new Error(`Правка #${i + 1}: old_string пустой. Ни одна правка не применена.`);
        if (oldS === newS) throw new Error(`Правка #${i + 1}: old_string и new_string совпадают. Ни одна правка не применена.`);
        const count = text.split(oldS).length - 1;
        if (count === 0) {
          throw new Error(`Правка #${i + 1}: old_string не найден в файле${i > 0 ? ' (после применения предыдущих правок)' : ''}. Ни одна правка не применена. Прочитай файл (read_file) и проверь точный фрагмент.`);
        }
        if (count > 1 && !e.replace_all) {
          throw new Error(`Правка #${i + 1}: найдено ${count} совпадений old_string. Добавь контекст для уникальности или поставь replace_all:true. Ни одна правка не применена.`);
        }
        text = e.replace_all ? text.split(oldS).join(newS) : text.replace(oldS, newS);
        applied.push(e.replace_all ? count : 1);
      }
      if (text === original) throw new Error('Текст файла не изменился. Ни одна правка не применена.');
      if (typeof ctx.snapshot === 'function') { try { await ctx.snapshot(abs, { tool: 'multi_edit' }); } catch { /* откат не должен блокировать правку */ } }
      await fsp.writeFile(abs, text, 'utf8');
      const total = applied.reduce((a, b) => a + b, 0);
      return `Применено правок: ${edits.length} (замен фрагментов: ${total}) в ${path.relative(ctx.root, abs)} — размер: ${Buffer.byteLength(text)} байт (было ${Buffer.byteLength(original)}). Правки атомарны; снапшот для отката сохранён.`;
    },
  },
  {
    name: 'list_dir',
    description: 'Список файлов и папок в каталоге рабочей папки (по умолчанию — корень). recursive=true — вложенно (до 6 уровней). scope:"agent" — посмотреть файлы самого INFINITY-AGENT (ядро, skills/, tools/, plugins/).',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Путь к каталогу (по умолчанию ".")' },
        recursive: { type: 'boolean', description: 'Рекурсивно ли' },
        scope: SCOPE_PROP,
      },
      required: [],
    },
    async execute(args, ctx) {
      const root = readRootFor(ctx, args);
      const abs = makeResolver(root)(args.path || '.');
      const isAgent = !!(args && args.scope === 'agent');
      const denied = (p) => isAgent && isAgentScopeDenied(root, p);
      if (denied(abs)) throw new Error(`Путь «${args.path || '.'}» недоступен в scope:"agent": данные профилей, память и секреты не читаются`);
      if (args.recursive) {
        const lines = [];
        let count = 0;
        for await (const file of walk(abs, root, 0, { skip: denied })) {
          if (count++ > 800) { lines.push(`… и ещё (лимит 800)`); break; }
          const st = await fsp.stat(file).catch(() => null);
          lines.push(`${path.relative(root, file)} (${st ? st.size : '?'} байт)`);
        }
        return lines.length ? lines.join('\n') : 'Каталог пуст';
      }
      let entries = await fsp.readdir(abs, { withFileTypes: true });
      if (isAgent) entries = entries.filter((e) => !denied(path.join(abs, e.name)));
      if (!entries.length) return 'Каталог пуст';
      const lines = [];
      let count = 0;
      for (const e of entries) {
        if (count++ > 500) { lines.push(`… и ещё ${entries.length - 500}`); break; }
        if (e.isDirectory()) { lines.push(`📁 ${e.name}/`); continue; }
        const st = await fsp.stat(path.join(abs, e.name)).catch(() => null);
        lines.push(`📄 ${e.name} (${st ? st.size : '?'} байт)`);
      }
      return lines.join('\n');
    },
  },
  {
    name: 'search_files',
    description: 'Поиск текста по файлам рабочей папки (как grep). Возвращает совпадения в формате путь:строка: текст. Можно ограничить типы файлов через file_pattern (напр. "*.js"). scope:"agent" — искать по исходникам самого INFINITY-AGENT.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Подстрока или регулярное выражение' },
        path: { type: 'string', description: 'Где искать (по умолчанию вся рабочая папка)' },
        isRegex: { type: 'boolean', description: 'Интерпретировать pattern как регулярное выражение' },
        file_pattern: { type: 'string', description: 'Фильтр по имени файла, напр. "*.js" или "server"' },
        scope: SCOPE_PROP,
      },
      required: ['pattern'],
    },
    async execute(args, ctx) {
      const root = readRootFor(ctx, args);
      const base = makeResolver(root)(args.path || '.');
      const isAgent = !!(args && args.scope === 'agent');
      const denied = (p) => isAgent && isAgentScopeDenied(root, p);
      if (denied(base)) throw new Error(`Путь «${args.path || '.'}» недоступен в scope:"agent": данные профилей, память и секреты не читаются`);
      const regex = args.isRegex ? new RegExp(args.pattern, 'i') : null;
      const needle = String(args.pattern).toLowerCase();
      const matches = [];
      let scanned = 0;
      for await (const file of walk(base, root, 0, { skip: denied })) {
        if (matches.length >= 100) break;
        if (!globMatch(path.basename(file), args.file_pattern)) continue;
        let st;
        try { st = await fsp.stat(file); } catch { continue; }
        if (st.size > 512 * 1024) continue;
        let text;
        try { text = await fsp.readFile(file, 'utf8'); } catch { continue; }
        if (text.includes('\u0000')) continue; // бинарный
        scanned++;
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          const hit = regex ? regex.test(lines[i]) : lines[i].toLowerCase().includes(needle);
          if (hit) {
            matches.push(`${path.relative(root, file).replace(/\\/g, '/')}:${i + 1}: ${sliceSafe(lines[i].trim(), 200)}`);
            if (matches.length >= 100) break;
          }
        }
      }
      if (!matches.length) return `Совпадений не найдено (просмотрено файлов: ${scanned})`;
      return matches.join('\n') + (matches.length >= 100 ? '\n… [показаны первые 100]' : '');
    },
  },
];
