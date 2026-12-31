'use strict';
/**
 * Плагины INFINITY-AGENT: установка/список/удаление плагинов в папке plugins/.
 * Плагин — папка plugins/<slug>/ с plugin.json (name, version, description, tools)
 * и файлами инструментов .js/.py. После установки реестр перезагружается —
 * инструменты плагина сразу доступны агенту в следующем шаге.
 *
 * Источники установки: URL (raw .js/.py, .zip, GitHub-репозиторий или blob-ссылка),
 * локальный путь (файл .zip/.js/.py или папка плагина).
 */
const fsp = require('fs').promises;
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readZip } = require('../library');
const { PluginStore } = require('../plugins');

function pluginStoreFor(ctx) {
  if (!ctx || !ctx.registry) throw new Error('Реестр инструментов недоступен');
  if (!ctx.registry.plugins) {
    ctx.registry.plugins = new PluginStore({ root: ctx.registry.root || ctx.root, registry: ctx.registry });
  }
  return ctx.registry.plugins;
}

const MAX_DOWNLOAD = 40 * 1024 * 1024;
const MAX_PLUGIN_FILES = 200;
const MAX_PLUGIN_BYTES = 30 * 1024 * 1024;
const ALLOWED_EXT = new Set(['.js', '.py', '.json', '.md', '.txt', '.html', '.htm', '.css', '.svg', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.csv', '.yml', '.yaml', '.toml', '.xml', '.woff', '.woff2']);
const FORBIDDEN_EXT = new Set(['.exe', '.dll', '.node', '.msi', '.bat', '.cmd', '.ps1', '.vbs', '.scr', '.com', '.jar', '.so', '.dylib']);

function slugify(s) {
  return String(s || 'plugin').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'plugin';
}
function pluginsDir(ctx) {
  return path.join((ctx.registry && ctx.registry.root) || ctx.root, 'plugins');
}
function isSafeRel(rel) {
  const clean = String(rel || '').replace(/\\/g, '/');
  if (!clean || clean.startsWith('/') || /^[a-zA-Z]:/.test(clean)) return false;
  const parts = clean.split('/');
  return !parts.some((x) => x === '..' || x === '.' || x === '');
}
function extOf(name) { return path.extname(String(name || '')).toLowerCase(); }

async function fetchBuffer(url) {
  let u = String(url || '').trim();
  if (!/^https?:\/\//i.test(u)) throw new Error('URL должен начинаться с http:// или https://');
  // GitHub blob -> raw
  const blob = u.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/(.+)$/i);
  if (blob) u = `https://raw.githubusercontent.com/${blob[1]}/${blob[2]}/${blob[3]}`;
  const gh = u.match(/^https?:\/\/github\.com\/([^/]+)\/([^/#?]+)\/?(?:[#?].*)?$/i);
  if (gh) {
    const owner = gh[1];
    const repo = gh[2].replace(/\.git$/i, '');
    let lastErr = null;
    for (const branch of ['main', 'master']) {
      try {
        const res = await fetch(`https://codeload.github.com/${owner}/${repo}/zip/refs/heads/${branch}`, {
          redirect: 'follow', signal: AbortSignal.timeout(45000), headers: { 'User-Agent': 'INFINITY-AGENT' },
        });
        if (!res.ok) { lastErr = new Error(`HTTP ${res.status}`); continue; }
        const ab = await res.arrayBuffer();
        if (ab.byteLength > MAX_DOWNLOAD) throw new Error(`плагин больше ${Math.round(MAX_DOWNLOAD / 1024 / 1024)} МБ`);
        return { buf: Buffer.from(ab), filename: `${repo}.zip`, repoName: repo };
      } catch (e) { lastErr = e; }
    }
    throw new Error(`Не удалось скачать GitHub-репозиторий ${owner}/${repo}: ${lastErr ? lastErr.message : 'ошибка'}`);
  }
  let res;
  try {
    res = await fetch(u, { redirect: 'follow', signal: AbortSignal.timeout(45000), headers: { 'User-Agent': 'INFINITY-AGENT' } });
  } catch (e) { throw new Error('Не удалось скачать: ' + (e.message || e)); }
  if (!res.ok) throw new Error(`Сервер вернул HTTP ${res.status}`);
  const len = Number(res.headers.get('content-length') || 0);
  if (len > MAX_DOWNLOAD) throw new Error(`плагин больше ${Math.round(MAX_DOWNLOAD / 1024 / 1024)} МБ`);
  const ab = await res.arrayBuffer();
  if (ab.byteLength > MAX_DOWNLOAD) throw new Error(`плагин больше ${Math.round(MAX_DOWNLOAD / 1024 / 1024)} МБ`);
  let filename = '';
  try { filename = decodeURIComponent(new URL(res.url || u).pathname.split('/').filter(Boolean).pop() || ''); } catch { /* */ }
  let repoName = '';
  if (/^https?:\/\/(raw\.githubusercontent\.com|raw\.github\.com)/i.test(u)) {
    repoName = (filename || '').replace(/\.[^.]+$/, '');
  }
  return { buf: Buffer.from(ab), filename, repoName };
}

/** Записать файлы плагина из zip/папки во временный каталог с проверкой безопасности. */
async function stageFromZip(buf, destDir) {
  let entries;
  try { entries = readZip(buf); } catch (e) { throw new Error('Не удалось прочитать zip: ' + e.message); }
  if (!entries.length) throw new Error('Zip-архив пуст');
  // если все файлы лежат внутри одной корневой папки (типично для GitHub-архивов) — срезаем её
  const names = entries.map((e) => e.name.replace(/\\/g, '/'));
  const firstParts = new Set(names.map((n) => n.split('/')[0]));
  const commonRoot = firstParts.size === 1 && names.every((n) => n.includes('/')) ? [...firstParts][0] + '/' : '';
  const clean = [];
  for (let i = 0; i < entries.length; i++) {
    let name = names[i];
    if (commonRoot && name.startsWith(commonRoot)) name = name.slice(commonRoot.length);
    if (!name || name.endsWith('/')) continue;
    if (!isSafeRel(name)) continue; // защита от zip-slip
    const ext = extOf(name);
    if (FORBIDDEN_EXT.has(ext)) continue;
    if (ext && !ALLOWED_EXT.has(ext)) continue;
    clean.push({ rel: name, data: entries[i].data });
  }
  if (!clean.length) throw new Error('В zip-архиве нет подходящих файлов плагина');
  if (clean.length > MAX_PLUGIN_FILES) throw new Error(`Слишком много файлов в плагине (${clean.length}, максимум ${MAX_PLUGIN_FILES})`);
  let total = 0;
  for (const f of clean) {
    total += f.data.length;
    if (total > MAX_PLUGIN_BYTES) throw new Error(`Плагин слишком большой (максимум ${Math.round(MAX_PLUGIN_BYTES / 1024 / 1024)} МБ)`);
  }
  // если plugin.json лежит не в корне, а в единственной подпапке — поднимаем её содержимое
  const manifestRel = clean.map((f) => f.rel).filter((r) => /(^|\/)plugin\.json$/i.test(r)).sort((a, b) => a.split('/').length - b.split('/').length)[0];
  let base = '';
  if (manifestRel && manifestRel.includes('/')) base = manifestRel.slice(0, manifestRel.lastIndexOf('/') + 1);
  for (const f of clean) {
    if (base) {
      if (!f.rel.startsWith(base)) continue;
      f.rel = f.rel.slice(base.length);
    }
    const abs = path.join(destDir, ...f.rel.split('/'));
    const check = path.relative(destDir, abs);
    if (check.startsWith('..') || path.isAbsolute(check)) continue;
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.writeFile(abs, f.data);
  }
}

async function copyDirSafe(srcDir, destDir, depth = 0) {
  if (depth > 4) return;
  const entries = await fsp.readdir(srcDir, { withFileTypes: true });
  let count = 0;
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const src = path.join(srcDir, e.name);
    const dest = path.join(destDir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === '__pycache__') continue;
      await fsp.mkdir(dest, { recursive: true });
      const n = await copyDirSafe(src, dest, depth + 1);
      count += n;
      continue;
    }
    if (!e.isFile()) continue;
    const ext = extOf(e.name);
    if (FORBIDDEN_EXT.has(ext)) continue;
    if (ext && !ALLOWED_EXT.has(ext)) continue;
    const st = await fsp.stat(src);
    if (st.size > MAX_PLUGIN_BYTES) continue;
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await fsp.copyFile(src, dest);
    count++;
    if (count > MAX_PLUGIN_FILES) throw new Error(`Слишком много файлов в плагине (максимум ${MAX_PLUGIN_FILES})`);
  }
  return count;
}

async function ensureManifest(dir, fallbackName) {
  const manifestPath = path.join(dir, 'plugin.json');
  let manifest = null;
  try {
    manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
    if (!manifest || typeof manifest !== 'object') manifest = null;
  } catch { manifest = null; }
  const topFiles = (await fsp.readdir(dir)).filter((f) => !f.startsWith('.') && !f.startsWith('_'));
  if (!manifest) {
    const tools = topFiles.filter((f) => /\.(js|py)$/i.test(f));
    if (!tools.length) throw new Error('В плагине нет plugin.json и нет инструментов .js/.py в корне');
    manifest = {
      name: slugify(fallbackName),
      version: '1.0.0',
      description: 'Плагин INFINITY-AGENT (манифест создан автоматически)',
      tools,
    };
  }
  if (!manifest.name || typeof manifest.name !== 'string') manifest.name = slugify(fallbackName);
  if (!Array.isArray(manifest.tools) || !manifest.tools.length) {
    manifest.tools = topFiles.filter((f) => /\.(js|py)$/i.test(f));
  }
  manifest.tools = manifest.tools.map((f) => path.basename(String(f))).filter((f) => /\.(js|py)$/i.test(f));
  if (!manifest.tools.length) throw new Error('В plugin.json не указано ни одного инструмента .js/.py');
  for (const f of manifest.tools) {
    const p = path.join(dir, f);
    let st = null;
    try { st = await fsp.stat(p); } catch { /* */ }
    if (!st || !st.isFile()) throw new Error(`В плагине не найден файл инструмента: ${f}`);
  }
  await fsp.writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  return manifest;
}

async function installedPlugins(ctx) {
  const pdir = pluginsDir(ctx);
  const out = [];
  let dirs = [];
  try { dirs = (await fsp.readdir(pdir, { withFileTypes: true })).filter((d) => d.isDirectory() && !d.name.startsWith('.')).map((d) => d.name); } catch { /* */ }
  for (const dirName of dirs) {
    try {
      const m = JSON.parse(await fsp.readFile(path.join(pdir, dirName, 'plugin.json'), 'utf8'));
      out.push({
        id: dirName, name: String(m.name || dirName), version: String(m.version || ''),
        description: String(m.description || ''), author: String(m.author || ''),
        tools: Array.isArray(m.tools) ? m.tools.map(String) : [],
      });
    } catch {
      out.push({ id: dirName, name: dirName, version: '', description: '', tools: [], error: 'нет или битый plugin.json' });
    }
  }
  return out;
}

async function installPlugin(args, ctx) {
  const url = String(args.url || '').trim();
  const srcPathRaw = String(args.path || '').trim();
  if (!url && !srcPathRaw) throw new Error('Укажи url (ссылка на плагин/zip/GitHub) или path (локальный файл/папка плагина)');
  const registry = ctx.registry;
  const root = registry.root;
  const pdir = pluginsDir(ctx);
  await fsp.mkdir(pdir, { recursive: true });

  let sourceBuf = null, sourceExt = '', sourceFilename = '', sourceName = '', sourceDir = '';
  if (url) {
    const got = await fetchBuffer(url);
    sourceBuf = got.buf; sourceFilename = got.filename || ''; sourceName = got.repoName || sourceFilename.replace(/\.[^.]+$/, '');
    sourceExt = extOf(sourceFilename);
    if (sourceBuf.length >= 4 && sourceBuf.readUInt32LE(0) === 0x04034b50) sourceExt = '.zip';
    if (!['.zip', '.js', '.py'].includes(sourceExt)) {
      // сырой JS/PY без расширения в URL — считаем JS-плагином
      if (/^\s*(?:\/\/|\/\*|'use strict'|"use strict"|module\.exports|const |function )/.test(sourceBuf.slice(0, 200).toString('utf8'))) sourceExt = '.js';
      else throw new Error(`Неподдерживаемый тип плагина по URL (${sourceExt || 'без расширения'}). Нужен .zip, .js или .py`);
    }
  } else {
    let abs = path.resolve(ctx.root, srcPathRaw);
    if (!fs.existsSync(abs)) abs = path.resolve(root, srcPathRaw);
    if (!fs.existsSync(abs)) throw new Error(`Путь не найден: ${srcPathRaw}`);
    const st = await fsp.stat(abs);
    if (st.isDirectory()) {
      sourceDir = abs;
      sourceName = path.basename(abs);
    } else {
      sourceExt = extOf(abs);
      sourceFilename = path.basename(abs);
      sourceName = sourceFilename.replace(/\.[^.]+$/, '');
      if (!['.zip', '.js', '.py'].includes(sourceExt)) throw new Error('Локальный плагин должен быть .zip, .js, .py или папкой с plugin.json');
      if (st.size > MAX_DOWNLOAD) throw new Error(`Файл плагина больше ${Math.round(MAX_DOWNLOAD / 1024 / 1024)} МБ`);
      sourceBuf = await fsp.readFile(abs);
    }
  }

  const requestedSlug = args.name ? slugify(args.name) : '';
  const preferredSlug = requestedSlug || slugify(sourceName || sourceFilename.replace(/\.[^.]+$/, '') || 'plugin');
  const target = path.join(pdir, preferredSlug);
  if (fs.existsSync(target) && !args.overwrite) {
    throw new Error(`Плагин «${preferredSlug}» уже установлен (${path.relative(root, target)}). Для обновления передай overwrite:true.`);
  }
  const tmpDir = path.join(pdir, `.tmp-${preferredSlug}-${crypto.randomBytes(3).toString('hex')}`);
  await fsp.rm(tmpDir, { recursive: true, force: true });
  await fsp.mkdir(tmpDir, { recursive: true });
  let backup = null;
  try {
    if (sourceDir) {
      const copied = await copyDirSafe(sourceDir, tmpDir);
      if (!copied) throw new Error('В папке плагина нет подходящих файлов');
    } else if (sourceExt === '.zip') {
      await stageFromZip(sourceBuf, tmpDir);
    } else {
      // одиночный .js/.py инструмент — заворачиваем в плагин
      const fname = (sourceFilename && /^[a-zA-Z0-9._-]+$/.test(sourceFilename)) ? path.basename(sourceFilename) : `tool-${preferredSlug}${sourceExt}`;
      await fsp.writeFile(path.join(tmpDir, fname.endsWith(sourceExt) ? fname : `${preferredSlug}${sourceExt}`), sourceBuf, 'utf8');
    }
    const manifest = await ensureManifest(tmpDir, preferredSlug);
    // при желании пользователь может задать имя плагина явно — папку берём из name/slug
    const finalSlug = requestedSlug || preferredSlug;
    const finalTarget = path.join(pdir, finalSlug);
    if (finalSlug !== preferredSlug) {
      // временный каталог уже с правильным именем? переименуем цель
    }
    if (fs.existsSync(finalTarget)) {
      if (!args.overwrite) throw new Error(`Плагин «${finalSlug}» уже установлен. Для обновления передай overwrite:true.`);
      backup = `${finalTarget}.bak-${crypto.randomBytes(3).toString('hex')}`;
      await fsp.rename(finalTarget, backup);
    }
    await fsp.rename(tmpDir, finalTarget);
    // перезагружаем инструменты и проверяем, что плагин реально подключился
    const loaded = await registry.loadCustom();
    const prefix = `plugins/${finalSlug}/`;
    const pluginTools = registry.list().filter((t) => t.custom && String(t.file || '').startsWith(prefix));
    if (!pluginTools.length) {
      const errs = (registry.errors || []).filter((x) => String(x).includes(prefix)).join('; ');
      throw new Error(`Плагин установлен, но инструменты не загрузились: ${errs || 'нет зарегистрированных инструментов'}`);
    }
    if (backup) { try { await fsp.rm(backup, { recursive: true, force: true }); } catch { /* */ } backup = null; }
    const store = ctx && ctx.registry && ctx.registry.plugins;
    if (store && typeof store.notifyChange === 'function') store.notifyChange('installed:' + finalSlug);
    return {
      ok: true, slug: finalSlug, path: path.relative(root, finalTarget).replace(/\\/g, '/'),
      manifest, loaded, pluginTools: pluginTools.map((t) => t.name),
    };
  } catch (e) {
    try { await fsp.rm(tmpDir, { recursive: true, force: true }); } catch { /* */ }
    if (backup) {
      try {
        const finalSlug = requestedSlug || preferredSlug;
        const finalTarget = path.join(pdir, finalSlug);
        await fsp.rm(finalTarget, { recursive: true, force: true });
        await fsp.rename(backup, finalTarget);
        await registry.loadCustom().catch(() => {});
      } catch { /* */ }
    }
    throw e;
  }
}

function pluginSlugArg(args) {
  const a = args && typeof args === 'object' ? args : {};
  return String(a.name || a.slug || a.id || a.plugin || '').trim().toLowerCase();
}

/** Текст руководства по плагинам (plugins/README.md в корне INFINITY-AGENT). */
async function pluginGuideText(ctx) {
  const root = (ctx && ctx.registry && ctx.registry.root) || (ctx && ctx.root) || path.join(__dirname, '..', '..');
  try {
    const text = await fsp.readFile(path.join(root, 'plugins', 'README.md'), 'utf8');
    if (text.trim()) return text.trim();
  } catch { /* fallback ниже */ }
  return [
    '# Плагины INFINITY-AGENT — краткое руководство',
    'Плагин — папка plugins/<slug>/ с plugin.json (name, version, description, enabled, tools) и инструментами .js/.py в корне.',
    'JS-инструмент: module.exports = { name, description, parameters, async execute(args, ctx) { return "результат"; } };',
    'Python-инструмент: строка # FERSTAGENT-TOOL: {"name":"...","description":"...","parameters":{...}} и def execute(args): ...',
    'Создать/обновить: create_plugin { slug, name, description, overwrite?, tools:[{name, description, parameters, code}] }.',
    'Установить готовый: install_plugin { url | path, name?, overwrite? }. Включить/выключить: enable_plugin / disable_plugin { name }, список: list_plugins, файлы: read_plugin.',
    'Загрузка идёт на лету: новые инструменты доступны уже на следующем шаге этого же ответа, перезапуск и перезагрузка чата не нужны.',
  ].join('\n');
}

module.exports = [
  {
    name: 'create_plugin',
    description: 'Создать полноценный плагин INFINITY-AGENT и сразу расширить свой функционал. Плагин сохраняется в plugins/<slug>/ (plugin.json + файлы инструментов + необязательные UI-файлы ui/style.css и ui/client.js), валидируется, регистрируется без перезапуска и без перезагрузки чата — его инструменты доступны для вызова уже на следующем шаге этого же ответа, а UI-модификации применяются/откатываются в Electron сразу при включении/выключении. Перед первым созданием плагина прочитай архитектуру и примеры: plugin_guide. Используй, когда пользователь просит плагин, набор связанных инструментов или новую возможность, которую логично оформить как расширение. Каждый инструмент передавай как отдельный элемент tools: name (snake_case), description, parameters (JSON Schema), code. Для JavaScript code — либо полный модуль module.exports = { name, description, parameters, async execute(args, ctx) { ... } }, либо тело execute (например "return ...;"), тогда обёртка добавит module.exports сама. Для Python — полный скрипт с # FERSTAGENT-TOOL или функция execute(args). Для изменения интерфейса Electron/браузера передай ui: { css, js } (CSS инжектится в head, JS получает объект ferst с mount/injectStyle/onCleanup/on/setInterval/api; всё созданное откатывается при выключении плагина). Для обновления существующего плагина передай overwrite:true.',
    parameters: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: 'Идентификатор папки плагина: латиница в нижнем регистре, цифры, - и _ (например: currency-tools)' },
        name: { type: 'string', description: 'Название плагина для UI (например: «Конвертер валют»)' },
        description: { type: 'string', description: 'Что делает плагин и зачем он нужен' },
        version: { type: 'string', description: 'Версия плагина (по умолчанию 1.0.0)' },
        language: { type: 'string', enum: ['javascript', 'python'], description: 'Язык инструментов по умолчанию (можно переопределить у отдельного инструмента)' },
        overwrite: { type: 'boolean', description: 'Перезаписать существующий плагин с тем же slug (старая версия откатывается при ошибке)' },
        tools: {
          type: 'array',
          description: 'Инструменты плагина (1–12 штук)',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'Имя инструмента: латиница, snake_case (например: convert_currency)' },
              description: { type: 'string', description: 'Что делает инструмент и когда его вызывать' },
              parameters: { type: 'object', description: 'JSON Schema аргументов инструмента' },
              code: { type: 'string', description: 'Полный код модуля инструмента (JS: module.exports = {...}) или Python-скрипт' },
              language: { type: 'string', enum: ['javascript', 'python'], description: 'Необязательный язык конкретного инструмента' },
            },
            required: ['name', 'description', 'code'],
          },
        },
        ui: {
          type: 'object',
          description: 'Необязательные UI-модификации Electron/веб-интерфейса INFINITY-AGENT: применяются сразу при включении плагина и автоматически откатываются при выключении (без перезагрузки/перезапуска). CSS инжектится в head, JS выполняется один раз с объектом ferst (монтирование, стили, таймеры, onCleanup).',
          properties: {
            css: { type: 'string', description: 'CSS-текст модификации интерфейса (например, :root { --accent: ... } или стили новых элементов; до 400 КБ)' },
            js: { type: 'string', description: 'JS-код UI-модуля (до 400 КБ). Доступен параметр ferst: slug, mount(elOrHtml, target?), injectStyle(css), createRoot(), onCleanup(fn), on(target,type,fn,opts), setInterval/setTimeout, observe(...), toast(text,err?), api(path, opts?), document, window. Всё созданное через ferst удаляется при выключении; прямой DOM меняй через ferst.mount/onCleanup.' },
          },
        },
      },
      required: ['slug', 'name', 'description', 'tools'],
    },
    async execute(args, ctx) {
      const store = pluginStoreFor(ctx);
      const res = await store.create({
        slug: args.slug,
        name: args.name,
        description: args.description,
        version: args.version,
        language: args.language,
        overwrite: !!args.overwrite,
        tools: args.tools,
        ui: args.ui,
      });
      const plugin = res.plugin || {};
      const tlist = (res.tools || []).map((n) => `«${n}»`).join(', ');
      const me = (res.plugin && res.plugin.uiFiles) || [];
      const uiNote = me.length ? ` UI-модификации (${me.join(', ')}) применяются сразу и откатятся при выключении плагина.` : '';
      return `Плагин «${plugin.name || args.name}»${plugin.version ? ' v' + plugin.version : ''} создан в ${plugin.path || 'plugins/' + args.slug}/ и подключён без перезапуска. Загружены инструменты: ${tlist}.${uiNote} Они уже доступны для вызова на следующем шаге (опирайся на их description и parameters); проверь новый инструмент на тестовых данных. Плагин виден в панели «Плагины»; включить/выключить его можно через enable_plugin / disable_plugin или переключателем в панели.`;
    },
  },
  {
    name: 'install_plugin',
    description: 'Установить и подключить плагин INFINITY-AGENT: скачать/распаковать его в папку plugins/<slug>/ (plugin.json + инструменты .js/.py), сразу перезагрузить реестр и подключить инструменты без перезапуска и без перезагрузки чата — они доступны уже на следующем шаге. Источник: url (прямая ссылка на .zip/.js/.py, GitHub-репозиторий или blob-ссылка) или path (локальный .zip/.js/.py/папка с плагином, напр. вложение из чата). ВАЖНО: JS-плагины исполняют код с правами INFINITY-AGENT — устанавливай только то, что дал пользователь. Архитектура и формат плагина — plugin_guide.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Ссылка http(s) на плагин (.zip/.js/.py), GitHub-репозиторий или raw/blob-файл' },
        path: { type: 'string', description: 'Локальный путь к .zip/.js/.py или папке плагина (абсолютный или относительно чата/папки INFINITY-AGENT)' },
        name: { type: 'string', description: 'Необязательное имя папки плагина (латиница, цифры, - и _)' },
        overwrite: { type: 'boolean', description: 'Перезаписать существующий плагин с тем же именем' },
      },
      required: [],
    },
    async execute(args, ctx) {
      const res = await installPlugin(args, ctx);
      const tlist = res.pluginTools.map((n) => `«${n}»`).join(', ');
      return `Плагин «${res.manifest.name}»${res.manifest.version ? ' v' + res.manifest.version : ''} установлен в ${res.path}/ и подключён. Загружены инструменты: ${tlist}. Они уже доступны для вызова в следующем шаге (опирайся на их description/parameters).${res.manifest.description ? ' Описание: ' + res.manifest.description : ''}`;
    },
  },
  {
    name: 'list_plugins',
    description: 'Показать установленные плагины INFINITY-AGENT из папки plugins/: имя (slug), версия, описание, включён/выключен, загруженные инструменты и ошибки загрузки. Используй перед созданием плагина, чтобы проверить занятые имена и slug.',
    parameters: { type: 'object', properties: {}, required: [] },
    async execute(_args, ctx) {
      const store = ctx && ctx.registry && ctx.registry.plugins ? ctx.registry.plugins : null;
      const list = store ? store.list() : await installedPlugins(ctx);
      if (!list.length) return 'Установленных плагинов нет. Папка plugins/ пуста. Архитектура и примеры — в plugin_guide.';
      return list.map((p, i) => {
        const tools = p.tools || [];
        const disabled = p.enabled === false;
        const fileTools = Array.isArray(p.toolFiles) && p.toolFiles.length ? p.toolFiles : [];
        const enabled = disabled ? ' [выключен]' : '';
        const toolInfo = tools.length
          ? ' · инструменты: ' + tools.join(', ')
          : (disabled && fileTools.length ? ' · выгружены: ' + fileTools.join(', ') : '');
        return `${i + 1}. ${p.id} — ${p.name}${p.version ? ' v' + p.version : ''}${enabled}${p.error ? ' [ОШИБКА: ' + p.error + ']' : ''}${toolInfo}${p.description ? '\n   ' + p.description : ''}`;
      }).join('\n') + '\n\nПодсказка: plugin_guide — как создавать плагины; enable_plugin / disable_plugin — включить/выключить; read_plugin — посмотреть файлы; create_plugin / install_plugin — создать или установить.';
    },
  },
  {
    name: 'plugin_guide',
    description: 'Прочитать руководство по архитектуре плагинов INFINITY-AGENT (файл plugins/README.md): структура plugins/<slug>/, поля plugin.json, контракт JS- и Python-инструментов, что доступно в ctx, формат create_plugin/install_plugin, enable_plugin/disable_plugin, горячая перезагрузка без перезапуска, примеры кода и чек-лист. ВЫЗЫВАЙ ПЕРЕД тем, как создавать или изменять плагин, если ещё не читал руководство в этой сессии.',
    parameters: { type: 'object', properties: {}, required: [] },
    async execute(_args, ctx) {
      return await pluginGuideText(ctx);
    },
  },
  {
    name: 'read_plugin',
    description: 'Показать установленный плагин INFINITY-AGENT: манифест plugin.json, список файлов, статус и ошибки; если указан file — вернуть содержимое этого файла из корня плагина. Используй для изучения примеров (demo-utils) и отладки, почему плагин не загрузился.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Slug (имя папки) плагина, например demo-utils' },
        file: { type: 'string', description: 'Необязательно: имя файла в корне папки плагина (например plugin.json или tools.js), чтобы прочитать его содержимое' },
      },
      required: ['name'],
    },
    async execute(args, ctx) {
      const store = pluginStoreFor(ctx);
      const slug = pluginSlugArg(args);
      if (!slug) throw new Error('Укажи name — slug плагина (например demo-utils)');
      const plugin = store.get(slug);
      if (!plugin) {
        const list = store.list().map((p) => p.id).join(', ');
        throw new Error(`Плагин «${slug}» не найден. Установленные: ${list || '—'}`);
      }
      const root = (ctx.registry && ctx.registry.root) || ctx.root;
      const dir = path.join(root, 'plugins', plugin.id);
      const file = String(args.file || '').trim();
      if (!file) {
        let manifestText = '';
        try { manifestText = (await fsp.readFile(path.join(dir, 'plugin.json'), 'utf8')).trim(); } catch { manifestText = '(plugin.json отсутствует или не читается)'; }
        let entries = [];
        try {
          entries = (await fsp.readdir(dir, { withFileTypes: true }))
            .filter((e) => !e.name.startsWith('.'))
            .map((e) => e.name + (e.isDirectory() ? '/' : ''))
            .sort();
        } catch { /* */ }
        const lines = [
          `Плагин «${plugin.name || plugin.id}» (${plugin.id})${plugin.version ? ' v' + plugin.version : ''} — ${plugin.enabled ? 'включён' : 'выключен'}`,
        ];
        if (plugin.description) lines.push(`Описание: ${plugin.description}`);
        lines.push(`Папка: plugins/${plugin.id}/`);
        lines.push(`Загруженные инструменты: ${(plugin.tools || []).join(', ') || '—'}`);
        if (plugin.toolFiles && plugin.toolFiles.length) lines.push(`Файлы инструментов: ${plugin.toolFiles.join(', ')}`);
        if (plugin.error) lines.push(`Ошибка: ${plugin.error}`);
        lines.push('', 'plugin.json:', manifestText, '', `Файлы: ${entries.join(', ') || '—'}`);
        lines.push(`Прочитать файл: read_plugin { "name": "${plugin.id}", "file": "<имя файла>" }`);
        return lines.join('\n');
      }
      if (!/^[A-Za-z0-9._-]+$/.test(file) || file === '.' || file === '..') {
        throw new Error('file — имя файла в корне плагина, без слэшей и «..» (например tools.js)');
      }
      const abs = path.join(dir, file);
      const rel = path.relative(dir, abs);
      if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('Файл вне папки плагина');
      let st = null;
      try { st = await fsp.stat(abs); } catch { /* */ }
      if (!st || !st.isFile()) {
        const avail = (plugin.files || []).join(', ');
        throw new Error(`Файл «${file}» не найден в plugins/${plugin.id}/. Доступные: ${avail || '—'}`);
      }
      const buf = await fsp.readFile(abs);
      if (buf.subarray(0, 4096).includes(0)) return `Файл plugins/${plugin.id}/${file} — бинарный (${buf.length} байт), текстом не читается.`;
      const text = buf.toString('utf8');
      const max = 20000;
      const body = text.length > max ? text.slice(0, max) + `\n… [обрезано, всего ${text.length} символов]` : text;
      return `Файл plugins/${plugin.id}/${file} (${buf.length} байт):\n\`\`\`\n${body}\n\`\`\``;
    },
  },
  {
    name: 'enable_plugin',
    description: 'Включить ранее выключенный плагин INFINITY-AGENT (plugin.json.enabled = true) и сразу загрузить его инструменты без перезапуска сервера и без перезагрузки чата — они станут доступны уже на следующем шаге этого же ответа. Если плагин уже включён, сообщает об этом. Для нового плагина используй create_plugin или install_plugin.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Slug (имя папки) плагина, например demo-utils' },
      },
      required: ['name'],
    },
    async execute(args, ctx) {
      const store = pluginStoreFor(ctx);
      const slug = pluginSlugArg(args);
      if (!slug) throw new Error('Укажи name — slug плагина');
      const before = store.get(slug);
      if (!before) {
        const list = store.list().map((p) => p.id).join(', ');
        throw new Error(`Плагин «${slug}» не найден. Установленные: ${list || '—'}`);
      }
      if (before.enabled) {
        const tools = (before.tools || []).map((n) => `«${n}»`).join(', ');
        return `Плагин «${before.name || before.id}» (${before.id}) уже включён. Инструменты: ${tools || '—'}.${before.error ? ' Ошибки загрузки: ' + before.error : ''}`;
      }
      const plugin = await store.toggle(slug, true);
      const tools = Array.isArray(plugin.tools) ? plugin.tools : [];
      if (plugin.error) {
        return `Плагин «${plugin.name || plugin.id}» (${plugin.id}) включён, но загрузился с ошибками: ${plugin.error}. Доступные инструменты: ${tools.join(', ') || '—'}. Проверь файлы через read_plugin и исправь код (create_plugin с overwrite:true).`;
      }
      const tlist = tools.map((n) => `«${n}»`).join(', ');
      return `Плагин «${plugin.name || plugin.id}» (${plugin.id}) включён без перезапуска. Загружены инструменты: ${tlist || '—'}; они доступны уже на следующем шаге.`;
    },
  },
  {
    name: 'disable_plugin',
    description: 'Выключить плагин INFINITY-AGENT (plugin.json.enabled = false) и сразу выгрузить его инструменты без перезапуска сервера и без перезагрузки чата — агент больше не сможет их вызывать, история сообщений сохранится. Файлы плагина остаются на диске; включить обратно — enable_plugin.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Slug (имя папки) плагина, например demo-utils' },
      },
      required: ['name'],
    },
    async execute(args, ctx) {
      const store = pluginStoreFor(ctx);
      const slug = pluginSlugArg(args);
      if (!slug) throw new Error('Укажи name — slug плагина');
      const before = store.get(slug);
      if (!before) {
        const list = store.list().map((p) => p.id).join(', ');
        throw new Error(`Плагин «${slug}» не найден. Установленные: ${list || '—'}`);
      }
      if (before.enabled === false) {
        return `Плагин «${before.name || before.id}» (${before.id}) уже выключен. Файлы сохранены в plugins/${before.id}/; включить — enable_plugin.`;
      }
      const prevTools = Array.isArray(before.tools) && before.tools.length ? before.tools : (before.toolFiles || []);
      const plugin = await store.toggle(slug, false);
      return `Плагин «${plugin.name || plugin.id}» (${plugin.id}) выключен без перезапуска. Инструменты выгружены: ${prevTools.join(', ') || '—'}. Файлы сохранены в plugins/${plugin.id}/; включить обратно — enable_plugin, посмотреть код — read_plugin.`;
    },
  },
  {
    name: 'remove_plugin',
    description: 'Удалить установленный плагин из папки plugins/ и сразу отключить его инструменты без перезапуска. Использовать только по явной просьбе пользователя.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Имя папки плагина (slug), напр. demo-utils' },
      },
      required: ['name'],
    },
    async execute(args, ctx) {
      const slug = slugify(pluginSlugArg(args) || '');
      if (!slug) throw new Error('Укажи name — slug плагина');
      if (ctx && ctx.registry && ctx.registry.plugins) {
        await ctx.registry.plugins.remove(slug);
      } else {
        const pdir = pluginsDir(ctx);
        const target = path.join(pdir, slug);
        if (!fs.existsSync(target)) {
          const list = (await installedPlugins(ctx)).map((p) => p.id).join(', ');
          throw new Error(`Плагин «${slug}» не найден. Установленные: ${list || '—'}`);
        }
        await fsp.rm(target, { recursive: true, force: true });
        await ctx.registry.loadCustom();
      }
      return `Плагин «${slug}» удалён из plugins/ и отключён. Инструменты плагина больше не доступны.`;
    },
  },
];
