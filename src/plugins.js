'use strict';
/**
 * PluginStore — система плагинов INFINITY-AGENT.
 * Плагин — папка plugins/<slug>/ с plugin.json (name, version, description, tools, enabled)
 * и файлами инструментов .js/.py в корне папки. Загрузку выполняет ToolRegistry.loadCustom().
 *
 * Возможности: список/просмотр, включение/выключение (manifest.enabled), удаление,
 * создание плагина агентом (create_plugin): принимает массив инструментов с кодом,
 * валидирует, атомарно пишет в plugins/<slug>/, перезагружает реестр и при ошибке
 * откатывает предыдущую версию.
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const MAX_TOOLS = 12;
const MAX_CODE = 200 * 1024;
const MAX_TOTAL_CODE = 800 * 1024;
const UI_MAX_FILE = 400 * 1024;
const UI_MAX_TOTAL = 1536 * 1024;
const UI_MAX_FILES = 32;
const TOOL_NAME_RE = /^[a-z][a-z0-9_]{1,40}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,40}$/;

function slugify(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
}
function cleanLine(s, max) {
  return String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, max);
}
function safeToolFile(name, lang) {
  return `${name}.${lang === 'python' ? 'py' : 'js'}`;
}
function jsTemplate(name, description, parameters, code) {
  const body = String(code || '').replace(/\r\n/g, '\n');
  if (body.includes('module.exports')) return body;
  return (
    `// Инструмент плагина INFINITY-AGENT: ${name}\n` +
    `module.exports = {\n` +
    `  name: ${JSON.stringify(name)},\n` +
    `  description: ${JSON.stringify(String(description || ''))},\n` +
    `  parameters: ${JSON.stringify(parameters || { type: 'object', properties: {}, required: [] }, null, 2)},\n` +
    `  async execute(args, ctx) {\n${body.split('\n').map((l) => '    ' + l).join('\n')}\n  },\n` +
    `};\n`
  );
}
/** Проверка JS-модуля инструмента (верхний уровень + module.exports) до записи. */
function validateJsTool(code, expectedName) {
  const moduleStub = { exports: {} };
  // eslint-disable-next-line no-new-func
  const fn = new Function('module', 'exports', 'require', code);
  fn(moduleStub, moduleStub.exports, require);
  const mod = moduleStub.exports;
  if (!mod || typeof mod !== 'object') throw new Error('Код должен присваивать module.exports = {...}');
  if (typeof mod.name !== 'string' || mod.name !== expectedName) {
    throw new Error(`Имя в коде («${mod.name || '—'}») должно совпадать с именем инструмента «${expectedName}»`);
  }
  if (typeof mod.execute !== 'function') throw new Error('В module.exports нет execute(args, ctx)');
  if (typeof mod.description !== 'string' || !mod.description.trim()) throw new Error('В module.exports нет description');
  if (mod.parameters !== undefined && (typeof mod.parameters !== 'object' || mod.parameters === null)) {
    throw new Error('parameters должен быть JSON-схемой (object)');
  }
  return mod;
}
function validatePythonSyntax(cmd, code) {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, ['-c', 'import sys; compile(sys.stdin.read(), "plugin", "exec")'], { timeout: 15000, windowsHide: true }, (err, _so, se) => {
      if (err) reject(new Error(String(se || err.message || 'ошибка синтаксиса Python').trim().slice(0, 500)));
      else resolve();
    });
    child.stdin.end(code);
  });
}
function pythonToolCode({ name, description, parameters, code }) {
  let pyCode = String(code || '').replace(/\r\n/g, '\n');
  if (!pyCode.includes('FERSTAGENT-TOOL')) {
    if (!pyCode.includes('def execute')) {
      pyCode = `def execute(args: dict) -> str:\n    return ${JSON.stringify(String(description || 'ok'))}\n`;
    }
    if (!pyCode.includes('__main__')) {
      pyCode += '\n\nif __name__ == "__main__":\n'
        + '    try:\n'
        + '        data = json.loads(sys.argv[1]) if len(sys.argv) > 1 else {}\n'
        + '    except Exception:\n'
        + '        data = {}\n'
        + '    print(execute(data))\n';
    }
    const meta = { name, description: String(description || '').replace(/\r?\n/g, ' ').slice(0, 300), parameters: parameters || { type: 'object', properties: {}, required: [] } };
    pyCode = `# FERSTAGENT-TOOL: ${JSON.stringify(meta)}\nimport json\nimport sys\n\n` + pyCode;
  }
  return pyCode;
}

class PluginStore {
  constructor({ root, registry, onChange = null }) {
    this.root = root;
    this.registry = registry;
    this.pluginsDir = path.join(root, 'plugins');
    this.onChange = typeof onChange === 'function' ? onChange : null;
  }

  /** Уведомить подписчиков (SSE → UI) об изменении состава/состояния плагинов. */
  notifyChange(reason = 'changed') {
    try { if (typeof this.onChange === 'function') this.onChange({ reason, at: Date.now() }); } catch { /* UI-события не должны ломать плагины */ }
  }

  /**
   * UI-файлы плагина: plugins/<slug>/ui/ (авто) либо manifest.ui { css:[], js:[], inlineCss?, inlineJs? }.
   * Возвращает { files: [{path,type,content,bytes}], warnings: [] } только для существующего плагина.
   */
  _collectUiFiles(slug) {
    const dir = path.join(this.pluginsDir, slug);
    const files = [];
    const warnings = [];
    let manifest = {};
    try { manifest = this._readManifest(slug); } catch { return { files, warnings }; }
    let total = 0;
    const addContent = (rel, content) => {
      const ext = path.extname(rel).toLowerCase();
      if (ext !== '.css' && ext !== '.js') return;
      const text = String(content == null ? '' : content);
      const bytes = Buffer.byteLength(text, 'utf8');
      if (files.length >= UI_MAX_FILES) { warnings.push('слишком много UI-файлов (максимум ' + UI_MAX_FILES + ')'); return; }
      if (bytes > UI_MAX_FILE) { warnings.push(`${rel}: файл больше ${Math.round(UI_MAX_FILE / 1024)} КБ — пропущен`); return; }
      if (total + bytes > UI_MAX_TOTAL) { warnings.push(`${rel}: превышен общий лимит UI (${Math.round(UI_MAX_TOTAL / 1024)} КБ)`); return; }
      total += bytes;
      files.push({ path: rel, type: ext === '.css' ? 'css' : 'js', content: text, bytes });
    };
    const addFile = (relRaw) => {
      const rel = String(relRaw || '').replace(/\\/g, '/').replace(/^\/+/, '');
      if (!rel || rel.split('/').some((s) => !s || s === '.' || s === '..' || s.startsWith('.'))) {
        warnings.push(`${relRaw}: недопустимый путь UI-файла`); return;
      }
      const abs = path.resolve(dir, rel);
      const chk = path.relative(dir, abs);
      if (chk.startsWith('..') || path.isAbsolute(chk)) { warnings.push(`${relRaw}: путь вне папки плагина`); return; }
      const ext = path.extname(rel).toLowerCase();
      if (ext !== '.css' && ext !== '.js') { warnings.push(`${relRaw}: поддерживаются только .css и .js`); return; }
      try {
        const st = fs.statSync(abs);
        if (!st.isFile()) { warnings.push(`${relRaw}: не файл`); return; }
        addContent(rel, fs.readFileSync(abs, 'utf8'));
      } catch { warnings.push(`${relRaw}: файл не найден`); }
    };
    const ui = manifest.ui;
    const listOf = (v) => (Array.isArray(v) ? v : (typeof v === 'string' ? [v] : []));
    if (ui && typeof ui === 'object' && !Array.isArray(ui)) {
      for (const rel of listOf(ui.css)) addFile(rel);
      for (const rel of listOf(ui.styles)) addFile(rel);
      for (const rel of listOf(ui.js)) addFile(rel);
      for (const rel of listOf(ui.scripts)) addFile(rel);
      if (typeof ui.inlineCss === 'string' && ui.inlineCss.trim()) addContent('inline.css', ui.inlineCss);
      if (typeof ui.inlineJs === 'string' && ui.inlineJs.trim()) addContent('inline.js', ui.inlineJs);
    } else if (Array.isArray(ui)) {
      for (const rel of ui) addFile(rel);
    } else {
      // автообнаружение: plugins/<slug>/ui/ (файлы .css и .js, до 3 уровней вложенности)
      const walk = (relDir, depth) => {
        if (depth > 3) return;
        let ents = [];
        try { ents = fs.readdirSync(path.join(dir, relDir), { withFileTypes: true }); } catch { return; }
        for (const ent of ents.sort((a, b) => a.name.localeCompare(b.name))) {
          if (ent.name.startsWith('.') || ent.name.includes('.bak-')) continue;
          const rel = relDir ? relDir + '/' + ent.name : ent.name;
          if (ent.isDirectory()) walk(rel, depth + 1);
          else if (ent.isFile()) addFile(rel);
        }
      };
      walk('ui', 0);
    }
    // CSS всегда раньше JS (стабильный порядок внутри типов)
    files.sort((a, b) => (a.type === b.type ? a.path.localeCompare(b.path) : (a.type === 'css' ? -1 : 1)));
    return { files, warnings };
  }

  /** Снимок UI-модификаций всех включённых плагинов для мгновенного применения/отката в Electron/браузере. */
  uiBundle() {
    if (process.env.FERST_SAFE_MODE === '1') {
      return { ok: true, revision: 'safe-mode', plugins: [], warnings: ['Безопасный режим запуска: UI-плагины отключены'], at: Date.now() };
    }
    const plugins = [];
    const warnings = [];
    let list = [];
    try { list = this.list(); } catch { list = []; }
    for (const p of list) {
      if (!p.enabled) continue;
      const res = this._collectUiFiles(p.id);
      if (res.warnings.length) warnings.push(...res.warnings.map((w) => `${p.id}: ${w}`));
      if (!res.files.length) continue;
      plugins.push({
        id: p.id, name: p.name, version: p.version,
        files: res.files.map((f) => ({ path: f.path, type: f.type, content: f.content })),
      });
    }
    const revision = crypto.createHash('sha1').update(JSON.stringify(plugins)).digest('hex').slice(0, 16);
    return { ok: true, revision, plugins, warnings, at: Date.now() };
  }

  _validateSlug(slug) {
    const s = String(slug || '').trim().toLowerCase();
    if (!SLUG_RE.test(s)) {
      throw new Error('Некорректный slug плагина: латиница в нижнем регистре, цифры, - и _, от 2 до 41 символа (например: currency-tools)');
    }
    return s;
  }

  _readManifest(dir) {
    const file = path.join(this.pluginsDir, dir, 'plugin.json');
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  }

  _readFiles(dir) {
    try {
      return fs.readdirSync(path.join(this.pluginsDir, dir)).filter((f) => !f.startsWith('.')).sort();
    } catch { return []; }
  }

  /** Список установленных плагинов с их инструментами и статусом. */
  list() {
    if (!this.registry) return [];
    const out = [];
    let dirs = [];
    try {
      dirs = fs.readdirSync(this.pluginsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith('.') && !d.name.includes('.bak-'))
        .map((d) => d.name);
    } catch { return []; }
    const prefixOf = (dir) => `plugins/${dir}/`;
    for (const dir of dirs.sort((a, b) => a.localeCompare(b))) {
      const files = this._readFiles(dir);
      const loadedTools = this.registry.list()
        .filter((t) => t.custom && String(t.file || '').startsWith(prefixOf(dir)))
        .map((t) => t.name);
      let manifest = null;
      let error = '';
      try {
        manifest = this._readManifest(dir);
        if (!manifest || typeof manifest !== 'object') throw new Error('plugin.json не объект');
        if (!manifest.name) throw new Error('в plugin.json нет name');
      } catch (e) {
        error = 'нет или битый plugin.json: ' + (e.message || String(e));
        manifest = {};
      }
      const errs = (this.registry.errors || []).filter((e) => String(e).includes(prefixOf(dir)));
      const toolFiles = Array.isArray(manifest.tools) && manifest.tools.length
        ? manifest.tools.map(String)
        : files.filter((f) => /\.(js|py)$/i.test(f));
      out.push({
        id: dir, slug: dir,
        name: String(manifest.name || dir),
        version: String(manifest.version || ''),
        description: String(manifest.description || ''),
        author: String(manifest.author || ''),
        enabled: manifest.enabled !== false,
        tools: loadedTools,
        toolFiles,
        files,
        path: `plugins/${dir}`,
        uiFiles: this._collectUiFiles(dir).files.map((f) => f.path),
        error: error || errs.join('; '),
      });
    }
    return out;
  }

  get(slug) {
    const s = String(slug || '').trim();
    return this.list().find((p) => p.id === s) || null;
  }

  async reload() {
    await this.registry.loadCustom();
    this.notifyChange('reload');
    return this.list();
  }

  /** Включить/выключить плагин (plugin.json.enabled) и перезагрузить инструменты. */
  async toggle(slug, enabled) {
    const s = this._validateSlug(slug);
    const dir = path.join(this.pluginsDir, s);
    if (!fs.existsSync(path.join(dir, 'plugin.json'))) throw new Error(`Плагин «${s}» не найден`);
    const manifest = this._readManifest(s);
    manifest.enabled = !!enabled;
    manifest.updatedAt = Date.now();
    await fsp.writeFile(path.join(dir, 'plugin.json'), JSON.stringify(manifest, null, 2), 'utf8');
    await this.registry.loadCustom();
    this.notifyChange(enabled ? 'enabled:' + s : 'disabled:' + s);
    return this.get(s);
  }

  /** Удалить плагин и выгрузить его инструменты. */
  async remove(slug) {
    const s = this._validateSlug(slug);
    const dir = path.join(this.pluginsDir, s);
    if (!fs.existsSync(dir)) {
      const list = this.list().map((p) => p.id).join(', ');
      throw new Error(`Плагин «${s}» не найден. Установленные: ${list || '—'}`);
    }
    await fsp.rm(dir, { recursive: true, force: true });
    await this.registry.loadCustom();
    this.notifyChange('removed:' + s);
    return { ok: true, id: s };
  }

  /**
   * Создать плагин из кода инструментов (агентский create_plugin).
   * Возвращает { plugin, tools } или бросает ошибку с откатом файлов и реестра.
   */
  async create(input = {}) {
    const rawSlug = input.slug || input.id || input.name;
    const slug = this._validateSlug(rawSlug);
    const name = cleanLine(input.name || slug, 80);
    if (!name) throw new Error('Укажи name плагина');
    const version = cleanLine(input.version || '1.0.0', 24) || '1.0.0';
    const description = cleanLine(input.description || '', 500);
    const author = cleanLine(input.author || 'INFINITY-AGENT', 80);
    const overwrite = !!input.overwrite;
    const defaultLang = String(input.language || 'javascript').toLowerCase() === 'python' ? 'python' : 'javascript';
    const rawTools = Array.isArray(input.tools) ? input.tools.slice(0, MAX_TOOLS) : [];
    if (!rawTools.length) throw new Error('Нужен массив tools (1–12 инструментов плагина)');

    const target = path.join(this.pluginsDir, slug);
    if (fs.existsSync(target) && !overwrite) {
      throw new Error(`Плагин «${slug}» уже существует (plugins/${slug}). Для обновления передай overwrite:true.`);
    }

    const names = new Set();
    const prepared = [];
    let totalCode = 0;
    // UI-модификации плагина (CSS/JS) из create_plugin: сохраняются в ui/style.css и ui/client.js
    const uiInput = input.ui && typeof input.ui === 'object' && !Array.isArray(input.ui) ? input.ui : null;
    const uiCss = uiInput && typeof uiInput.css === 'string' ? uiInput.css.trim() : '';
    const uiJs = uiInput && typeof uiInput.js === 'string' ? uiInput.js.trim() : '';
    if (uiCss.length > UI_MAX_FILE) throw new Error(`ui.css больше ${Math.round(UI_MAX_FILE / 1024)} КБ`);
    if (uiJs.length > UI_MAX_FILE) throw new Error(`ui.js больше ${Math.round(UI_MAX_FILE / 1024)} КБ`);
    if (Buffer.byteLength(uiCss, 'utf8') + Buffer.byteLength(uiJs, 'utf8') > UI_MAX_TOTAL) throw new Error('UI-код плагина слишком большой');
    for (let i = 0; i < rawTools.length; i++) {
      const raw = rawTools[i] && typeof rawTools[i] === 'object' ? rawTools[i] : {};
      const tname = String(raw.name || '').trim();
      if (!TOOL_NAME_RE.test(tname)) throw new Error(`tools[${i}]: некорректное имя «${tname}» (латиница, snake_case, 2–41 символ)`);
      if (names.has(tname)) throw new Error(`Инструмент «${tname}» указан в плагине дважды`);
      names.add(tname);
      const descriptionTool = cleanLine(raw.description || '', 500);
      if (!descriptionTool) throw new Error(`Инструмент «${tname}»: нужно описание description`);
      const parameters = raw.parameters && typeof raw.parameters === 'object' && !Array.isArray(raw.parameters)
        ? raw.parameters
        : { type: 'object', properties: {}, required: [] };
      const codeRaw = String(raw.code || '');
      if (!codeRaw.trim()) throw new Error(`Инструмент «${tname}»: пустой code`);
      if (codeRaw.length > MAX_CODE) throw new Error(`Инструмент «${tname}»: код больше ${Math.round(MAX_CODE / 1024)} КБ`);
      totalCode += codeRaw.length;
      if (totalCode > MAX_TOTAL_CODE) throw new Error('Суммарный код плагина слишком большой');
      const lang = String(raw.language || defaultLang).toLowerCase() === 'python' ? 'python' : 'javascript';
      let code;
      let filename;
      if (lang === 'python') {
        const py = this.registry.pythonInfo;
        if (!py) throw new Error(`Инструмент «${tname}»: Python не найден на машине — используй javascript`);
        code = pythonToolCode({ name: tname, description: descriptionTool, parameters, code: codeRaw });
        await validatePythonSyntax(py.cmd, code);
        filename = safeToolFile(tname, 'python');
      } else {
        code = jsTemplate(tname, descriptionTool, parameters, codeRaw);
        validateJsTool(code, tname);
        filename = safeToolFile(tname, 'javascript');
      }
      const existing = this.registry.tools.get(tname);
      if (existing) {
        const own = existing.custom && String(existing.file || '').startsWith(`plugins/${slug}/`);
        if (!overwrite || !own) {
          throw new Error(`Инструмент «${tname}» уже существует (${existing.file || 'встроенный'}) — выбери другое имя`);
        }
      }
      prepared.push({ name: tname, description: descriptionTool, parameters, language: lang, filename, code });
    }

    const now = Date.now();
    const manifest = {
      name, slug, version, description, author,
      enabled: true,
      tools: prepared.map((t) => t.filename),
      toolNames: prepared.map((t) => t.name),
      ...(uiCss || uiJs ? { ui: { ...(uiCss ? { css: ['ui/style.css'] } : {}), ...(uiJs ? { js: ['ui/client.js'] } : {}) } } : {}),
      createdBy: 'agent',
      createdAt: now, updatedAt: now,
    };

    await fsp.mkdir(this.pluginsDir, { recursive: true });
    const tmpDir = path.join(this.pluginsDir, `.tmp-${slug}-${crypto.randomBytes(3).toString('hex')}`);
    await fsp.rm(tmpDir, { recursive: true, force: true });
    await fsp.mkdir(tmpDir, { recursive: true });
    let backup = null;
    try {
      await fsp.writeFile(path.join(tmpDir, 'plugin.json'), JSON.stringify(manifest, null, 2), 'utf8');
      for (const t of prepared) {
        const note = t.language === 'python' ? '# ' : '// ';
        const header = t.code.startsWith('<?') ? '' : `${note}Плагин ${slug} · инструмент ${t.name} · создано агентом INFINITY-AGENT ${new Date(now).toISOString()}\n`;
        await fsp.writeFile(path.join(tmpDir, t.filename), header + t.code, 'utf8');
      }
      // UI-модификации интерфейса (применяются/откатываются хот-подпиской UI без перезагрузки)
      if (uiCss) {
        await fsp.mkdir(path.join(tmpDir, 'ui'), { recursive: true });
        await fsp.writeFile(path.join(tmpDir, 'ui', 'style.css'), uiCss + '\n', 'utf8');
      }
      if (uiJs) {
        await fsp.mkdir(path.join(tmpDir, 'ui'), { recursive: true });
        await fsp.writeFile(path.join(tmpDir, 'ui', 'client.js'), `// UI-модуль плагина ${slug} (INFINITY-AGENT): ferst API, автоматическая очистка при выключении\n${uiJs}\n`, 'utf8');
      }
      if (fs.existsSync(target)) {
        backup = path.join(this.pluginsDir, `${slug}.bak-${crypto.randomBytes(3).toString('hex')}`);
        await fsp.rename(target, backup);
      }
      await fsp.rename(tmpDir, target);
      await this.registry.loadCustom();
      const prefix = `plugins/${slug}/`;
      const own = this.registry.list().filter((t) => t.custom && String(t.file || '').startsWith(prefix));
      const loadedNames = new Set(own.map((t) => t.name));
      const missing = prepared.map((t) => t.name).filter((n) => !loadedNames.has(n));
      if (missing.length) {
        const errs = (this.registry.errors || []).filter((e) => String(e).includes(prefix)).join('; ');
        throw new Error(`Плагин записан, но инструменты не загрузились: ${missing.join(', ')}${errs ? ' (' + errs + ')' : ''}`);
      }
      if (backup) { try { await fsp.rm(backup, { recursive: true, force: true }); } catch { /* */ } backup = null; }
      this.notifyChange('created:' + slug);
      return { plugin: this.get(slug), tools: own.map((t) => t.name) };
    } catch (e) {
      try { await fsp.rm(target, { recursive: true, force: true }); } catch { /* */ }
      if (backup) {
        try { await fsp.rename(backup, target); } catch { /* */ }
      }
      try { await this.registry.loadCustom(); } catch { /* */ }
      throw e;
    } finally {
      try { await fsp.rm(tmpDir, { recursive: true, force: true }); } catch { /* */ }
    }
  }
}

module.exports = { PluginStore, slugify, validateJsTool };
