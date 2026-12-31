'use strict';
/**
 * Файловые операции: move_file, copy_file, delete_file, make_dir, find_files.
 * Работают в рабочей папке сессии. Защита ядра INFINITY-AGENT действует, когда рабочая папка — сам INFINITY-AGENT.
 * delete_file удаляет в корзину Windows или Linux (если доступна) и снимает снапшот для отката; требует подтверждения.
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { execFile } = require('child_process');

const PROTECTED_CORE = ['server.js', 'package.json', 'src/', 'public/', 'test/'];
const SKIP_DIRS = new Set(['node_modules', '.git', '.next', 'dist', 'build', '__pycache__']);

function isProtectedCore(root, abs, appRoot) {
  if (!appRoot) return false;
  if (path.resolve(root) !== path.resolve(appRoot)) return false;
  const rel = path.relative(root, abs).replace(/\\/g, '/');
  if (!rel || rel === '..') return false;
  return PROTECTED_CORE.some((p) => {
    const plain = p.endsWith('/') ? p.slice(0, -1) : p;
    return rel === plain || rel.startsWith(p);
  });
}

function resolveInside(root, p, label = 'Путь') {
  const abs = path.resolve(root, p || '.');
  const rel = path.relative(root, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`${label} «${p}» вне рабочей папки ${root}`);
  return abs;
}
function relPosix(root, abs) { return path.relative(root, abs).replace(/\\/g, '/'); }
function assertNotProtected(ctx, abs) {
  if (isProtectedCore(ctx.root, abs, ctx.appRoot)) {
    throw new Error(`«${relPosix(ctx.root, abs)}» — защищённое ядро INFINITY-AGENT: операция запрещена.`);
  }
}
async function lstatOrNull(p) { try { return await fsp.lstat(p); } catch { return null; } }
function fmtSize(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} Б`;
  if (v < 1048576) return `${(v / 1024).toFixed(1)} КБ`;
  if (v < 1073741824) return `${(v / 1048576).toFixed(1)} МБ`;
  return `${(v / 1073741824).toFixed(2)} ГБ`;
}

/** Перевод glob-шаблона в регулярное выражение (*, ?, **). */
function globToRegExp(glob) {
  const g = String(glob || '').trim().replace(/\\/g, '/');
  if (!g) return null;
  let out = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        out += '.*';
        i++;
        if (g[i + 1] === '/') i++; // "**/" — ноль или больше каталогов
      } else out += '[^/]*';
    } else if (c === '?') out += '[^/]';
    else if ('\\^$.|+()[]{}'.includes(c)) out += '\\' + c;
    else out += c;
  }
  return new RegExp('^' + out + '$', 'i');
}

/** Удаление в корзину Windows (Microsoft.VisualBasic.FileIO). Возвращает true при успехе. */
function recycleWindows(target, isDir) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve(false);
    const method = isDir ? 'DeleteDirectory' : 'DeleteFile';
    const script = `Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::${method}($env:FERST_DEL_TARGET, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin)`;
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      timeout: 25000, windowsHide: true, env: { ...process.env, FERST_DEL_TARGET: target },
    }, (err) => resolve(!err));
  });
}

/** Удаление в корзину FreeDesktop (Linux: ~/.local/share/Trash/files + info/*.trashinfo). */
async function recycleLinux(target, isDir) {
  if (process.platform !== 'linux') return false;
  const os = require('os');
  const dataHome = process.env.XDG_DATA_HOME ? path.resolve(process.env.XDG_DATA_HOME) : path.join(os.homedir(), '.local', 'share');
  const trash = path.join(dataHome, 'Trash');
  const filesDir = path.join(trash, 'files');
  const infoDir = path.join(trash, 'info');
  await fsp.mkdir(filesDir, { recursive: true });
  await fsp.mkdir(infoDir, { recursive: true });
  const baseName = path.basename(target) || 'file';
  let name = baseName;
  for (let i = 1; fs.existsSync(path.join(filesDir, name)) || fs.existsSync(path.join(infoDir, name + '.trashinfo')); i++) name = `${baseName}.${i}`;
  const dst = path.join(filesDir, name);
  let moved = false;
  try {
    try { await fsp.rename(target, dst); }
    catch (e) {
      if (e && e.code === 'EXDEV') {
        await fsp.cp(target, dst, { recursive: true, force: true });
        await fsp.rm(target, { recursive: true, force: true });
      } else throw e;
    }
    moved = true;
    const d = new Date();
    const p2 = (n) => String(n).padStart(2, '0');
    const dateStr = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}T${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
    const absOrig = path.resolve(target);
    const info = `[Trash Info]\nPath=${encodeURIComponent(absOrig).replace(/%2F/g, '/')}\nDeletionDate=${dateStr}\n`;
    await fsp.writeFile(path.join(infoDir, name + '.trashinfo'), info, 'utf8');
    return true;
  } catch (e) {
    if (moved) { try { await fsp.rename(dst, target); } catch { /* */ } }
    throw e;
  }
}

async function* walkFiles(dir, depth, maxDepth, skipTop = false) {
  if (depth > maxDepth) return;
  let entries = [];
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) {
      if (skipTop && SKIP_DIRS.has(e.name)) continue;
      yield* walkFiles(path.join(dir, e.name), depth + 1, maxDepth, true);
    } else if (e.isFile()) {
      yield path.join(dir, e.name);
    }
  }
}

module.exports = [
  {
    name: 'find_files',
    description: 'Найти файлы в рабочей папке по имени/маске (glob): * — любые символы в имени, ? — один символ, ** — вложенные папки (напр. "*.md", "src/**/*.js", "*report*2026*.xlsx"). Если в шаблоне нет «/», он применяется к имени файла в любой вложенной папке; если есть «/» — к пути относительно рабочей папки. Пропускает node_modules, .git, dist, build.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Glob-шаблон по имени или пути (по умолчанию "*")' },
        path: { type: 'string', description: 'Папка внутри рабочей, с которой начать поиск (по умолчанию вся рабочая папка)' },
        max_depth: { type: 'number', description: 'Максимальная глубина вложенности (по умолчанию 8, максимум 12)' },
        limit: { type: 'number', description: 'Сколько файлов вернуть (по умолчанию 200, максимум 1000)' },
      },
      required: [],
    },
    async execute(args, ctx) {
      const pattern = String(args.pattern || '*').trim() || '*';
      const re = globToRegExp(pattern);
      if (!re) throw new Error('пустой pattern');
      const base = resolveInside(ctx.root, args.path || '.', 'Папка');
      const st = await lstatOrNull(base);
      if (!st || !st.isDirectory()) throw new Error(`Папка не найдена: ${args.path}`);
      const maxDepth = Math.min(Math.max(Math.round(Number(args.max_depth) || 8), 1), 12);
      const limit = Math.min(Math.max(Math.round(Number(args.limit) || 200), 1), 1000);
      const matchByPath = pattern.replace(/\\/g, '/').includes('/');
      const found = [];
      let scanned = 0;
      for await (const file of walkFiles(base, 0, maxDepth, true)) {
        scanned++;
        const rel = relPosix(ctx.root, file);
        const hay = matchByPath ? rel : path.basename(file);
        if (!re.test(hay)) continue;
        let s = null; try { s = await fsp.stat(file); } catch { /* файл исчез */ }
        found.push({ rel, size: s ? s.size : 0 });
        if (found.length >= limit) break;
      }
      if (!found.length) return `Файлы не найдены (шаблон «${pattern}», просмотрено файлов: ${scanned}).`;
      found.sort((a, b) => a.rel.localeCompare(b.rel));
      const lines = found.map((f) => `${f.rel} (${fmtSize(f.size)})`);
      return lines.join('\n') + `\n\nНайдено файлов: ${found.length}${found.length >= limit ? ` (показаны первые ${limit}, увеличь limit или уточни шаблон)` : ''} · просмотрено: ${scanned}`;
    },
  },
  {
    name: 'make_dir',
    description: 'Создать папку (включая родительские) в рабочей папке.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Путь к папке относительно рабочей' } },
      required: ['path'],
    },
    async execute(args, ctx) {
      const abs = resolveInside(ctx.root, args.path, 'Путь');
      assertNotProtected(ctx, abs);
      const existed = !!(await lstatOrNull(abs));
      await fsp.mkdir(abs, { recursive: true });
      return `${existed ? 'Папка уже существует' : 'Папка создана'}: ${relPosix(ctx.root, abs) || '.'}`;
    },
  },
  {
    name: 'move_file',
    description: 'Переместить или переименовать файл/папку внутри рабочей папки. Если назначение существует — ошибка (overwrite:true заменяет файл; папки заменяются только при overwrite:true). Перед перемещением снимается снапшот исходного файла (кнопка «Отменить» вернёт исходник; цель перемещения при этом останется — её можно удалить отдельно).',
    parameters: {
      type: 'object',
      properties: {
        source: { type: 'string', description: 'Откуда (файл или папка внутри рабочей папки)' },
        destination: { type: 'string', description: 'Куда (новый путь)' },
        overwrite: { type: 'boolean', description: 'Заменить существующее назначение (по умолчанию false)' },
      },
      required: ['source', 'destination'],
    },
    async execute(args, ctx) {
      const src = resolveInside(ctx.root, args.source, 'Источник');
      const dst = resolveInside(ctx.root, args.destination, 'Назначение');
      if (path.resolve(src) === path.resolve(dst)) throw new Error('source и destination совпадают');
      if (path.resolve(src) === path.resolve(ctx.root)) throw new Error('Нельзя переместить корень рабочей папки');
      assertNotProtected(ctx, src); assertNotProtected(ctx, dst);
      const sst = await lstatOrNull(src);
      if (!sst) throw new Error(`Источник не найден: ${args.source}`);
      const dstRel = path.relative(dst, src);
      if (sst.isDirectory() && dstRel && !dstRel.startsWith('..') && !path.isAbsolute(dstRel)) throw new Error('Нельзя переместить папку внутрь самой себя');
      const dstStat = await lstatOrNull(dst);
      if (dstStat && !args.overwrite) throw new Error(`Назначение уже существует: ${relPosix(ctx.root, dst)}. Укажи overwrite:true, чтобы заменить.`);
      if (dstStat && sst.isDirectory() && !dstStat.isDirectory()) throw new Error('Назначение — файл, а источник — папка: замена невозможна');
      if (dstStat && !sst.isDirectory() && dstStat.isDirectory()) throw new Error('Назначение — папка, а источник — файл: укажи путь с именем файла');
      if (dstStat && sst.isFile() && typeof ctx.snapshot === 'function') { try { await ctx.snapshot(dst, { tool: 'move_file' }); } catch { /* */ } }
      if (sst.isFile() && typeof ctx.snapshot === 'function') { try { await ctx.snapshot(src, { tool: 'move_file' }); } catch { /* */ } }
      await fsp.mkdir(path.dirname(dst), { recursive: true });
      if (dstStat) await fsp.rm(dst, { recursive: true, force: true });
      try {
        await fsp.rename(src, dst);
      } catch (e) {
        if (e.code !== 'EXDEV') throw e;
        await fsp.cp(src, dst, { recursive: true });
        await fsp.rm(src, { recursive: true, force: true });
      }
      return `Перемещено: ${relPosix(ctx.root, src)} → ${relPosix(ctx.root, dst)}${sst.isDirectory() ? ' (папка)' : ''}.`;
    },
  },
  {
    name: 'copy_file',
    description: 'Скопировать файл или папку внутри рабочей папки. Если назначение существует — ошибка (overwrite:true заменяет; для существующего файла-назначения снимается снапшот для отката).',
    parameters: {
      type: 'object',
      properties: {
        source: { type: 'string', description: 'Что копировать (файл или папка)' },
        destination: { type: 'string', description: 'Куда копировать (новый путь)' },
        overwrite: { type: 'boolean', description: 'Заменить существующее назначение (по умолчанию false)' },
      },
      required: ['source', 'destination'],
    },
    async execute(args, ctx) {
      const src = resolveInside(ctx.root, args.source, 'Источник');
      const dst = resolveInside(ctx.root, args.destination, 'Назначение');
      if (path.resolve(src) === path.resolve(dst)) throw new Error('source и destination совпадают');
      assertNotProtected(ctx, dst);
      const sst = await lstatOrNull(src);
      if (!sst) throw new Error(`Источник не найден: ${args.source}`);
      const dstRel = path.relative(dst, src);
      if (sst.isDirectory() && dstRel && !dstRel.startsWith('..') && !path.isAbsolute(dstRel)) throw new Error('Нельзя скопировать папку внутрь самой себя');
      const dstStat = await lstatOrNull(dst);
      if (dstStat && !args.overwrite) throw new Error(`Назначение уже существует: ${relPosix(ctx.root, dst)}. Укажи overwrite:true, чтобы заменить.`);
      if (dstStat && dstStat.isFile() && typeof ctx.snapshot === 'function') { try { await ctx.snapshot(dst, { tool: 'copy_file' }); } catch { /* */ } }
      await fsp.mkdir(path.dirname(dst), { recursive: true });
      if (dstStat && dstStat.isDirectory() && sst.isFile()) throw new Error('Назначение — папка, а источник — файл: укажи путь с именем файла');
      await fsp.cp(src, dst, { recursive: true, force: !!args.overwrite, errorOnExist: false });
      let bytes = 0;
      if (sst.isFile()) { try { bytes = (await fsp.stat(dst)).size; } catch { /* */ } }
      return `Скопировано: ${relPosix(ctx.root, src)} → ${relPosix(ctx.root, dst)}${sst.isDirectory() ? ' (папка)' : ` (${fmtSize(bytes)})`}.`;
    },
  },
  {
    name: 'delete_file',
    description: 'Удалить файл или папку в рабочей папке. Файлы удаляются в системную корзину (Windows — Recycle Bin, Linux — FreeDesktop Trash ~/.local/share/Trash, если доступно), иначе безвозвратно; перед удалением файла снимается снапшот (кнопка «Отменить» в чате восстановит файл). Для папки нужен recursive:true. Опасное действие: в режиме подтверждений требует одобрения пользователя. Ядро INFINITY-AGENT удалить нельзя.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Путь к файлу или папке внутри рабочей папки' },
        recursive: { type: 'boolean', description: 'Удалить папку со всем содержимым (обязательно для папок)' },
      },
      required: ['path'],
    },
    async execute(args, ctx) {
      const target = resolveInside(ctx.root, args.path, 'Путь');
      if (path.resolve(target) === path.resolve(ctx.root)) throw new Error('Нельзя удалить корень рабочей папки');
      assertNotProtected(ctx, target);
      const st = await lstatOrNull(target);
      if (!st) throw new Error(`Не найдено: ${args.path}`);
      const rel = relPosix(ctx.root, target);
      const isDir = st.isDirectory();
      if (isDir && !args.recursive) throw new Error(`«${rel}» — папка. Укажи recursive:true, чтобы удалить её со всем содержимым.`);
      let snap = null;
      if (!isDir && typeof ctx.snapshot === 'function') { try { snap = await ctx.snapshot(target, { tool: 'delete_file' }); } catch { /* */ } }
      let recycled = false;
      // FERST_NO_RECYCLE=1 — не отправлять в корзину (тесты/автоматизация: удаление безвозвратное)
      if (process.platform === 'win32' && process.env.FERST_NO_RECYCLE !== '1') {
        try { recycled = await recycleWindows(target, isDir); } catch { recycled = false; }
      } else if (process.platform === 'linux' && process.env.FERST_NO_RECYCLE !== '1') {
        try { recycled = await recycleLinux(target, isDir); } catch { recycled = false; }
      }
      if (!recycled) {
        if (isDir) await fsp.rm(target, { recursive: true, force: true });
        else await fsp.unlink(target);
      }
      return `Удалено${isDir ? ' (папка со всем содержимым)' : ''}: ${rel}. Способ: ${recycled ? (process.platform === 'linux' ? 'корзина Linux (можно восстановить в файловом менеджере)' : 'корзина Windows (можно восстановить вручную)') : 'безвозвратно'}${snap && snap.batchId ? ` · снапшот ${snap.batchId} (кнопка «Отменить» в чате восстановит файл)` : ''}.`;
    },
  },
];
