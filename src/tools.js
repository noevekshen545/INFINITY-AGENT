'use strict';
/**
 * Реестр инструментов INFINITY-AGENT.
 * Встроенные: src/builtin/*.js
 * Пользовательские: tools/*.js (JavaScript) и tools/*.py (Python) —
 * создаются агентом через create_tool, подхватываются на лету.
 *
 * Формат JS-модуля инструмента:
 *   module.exports = {
 *     name: 'tool_name',
 *     description: 'Что делает и когда использовать',
 *     parameters: { type:'object', properties:{...}, required:[...] },
 *     async execute(args, ctx) { return 'результат (строка)'; }
 *   };
 *
 * Формат Python-инструмента (tools/*.py):
 *   # FERSTAGENT-TOOL: {"name": "...", "description": "...", "parameters": {...}}
 *   def execute(args: dict) -> str: ...
 *   аргументы приходят в sys.argv[1] как JSON; результат — stdout.
 */
const fsp = require('fs').promises;
const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');
const { previewArgs, matchTextFor } = require('./permissions');
const { sliceSafe } = require('./textsafe');
const { buildChangePreview } = require('./diff-preview');
const { languageOf } = require('./lsp');

const BUILTIN_DIR = path.join(__dirname, 'builtin');
const CUSTOM_DIR = 'tools';
const MAX_RESULT = 30000;
const PYTHON_TIMEOUT = 60000;
// Инструменты, меняющие файлы: для карточки в чате собираем diff (добавленные строки — зелёные, удалённые — красные)
const DIFF_PREVIEW_TOOLS = new Set(['write_file', 'edit_file', 'multi_edit']);
const AUTO_VERIFY_LANGS = new Set(['javascript', 'typescript', 'python', 'json', 'go', 'rust', 'c', 'cpp', 'java', 'ruby', 'php', 'shell']);
const DIFF_PREVIEW_MAX_BYTES = 512 * 1024;
const AUTO_VERIFY_TIMEOUT_MS = 6000;

/** Автопроверка правки кода через LSP/статическую диагностику: ошибки сразу возвращаются модели. */
async function autoVerifyEdit({ lsp, abs, rel, root, settings }) {
  if (!lsp || typeof lsp.diagnostics !== 'function') return '';
  if (settings && settings.lsp && settings.lsp.enabled === false) return '';
  const lang = languageOf(abs);
  if (!AUTO_VERIFY_LANGS.has(lang)) return '';
  try { if (!fs.statSync(abs).isFile()) return ''; } catch { return ''; }
  let timer = null;
  let res = null;
  try {
    res = await Promise.race([
      lsp.diagnostics(abs, { root }),
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), AUTO_VERIFY_TIMEOUT_MS); if (timer.unref) timer.unref(); }),
    ]);
  } catch { res = null; }
  finally { if (timer) clearTimeout(timer); }
  const all = res && Array.isArray(res.diagnostics) ? res.diagnostics : [];
  const errors = all.filter((d) => d && (d.severity === 'error' || Number(d.severity) === 1)).slice(0, 15);
  if (!errors.length) return '';
  const lines = errors.map((d) => `${rel}:${d.line || 1}:${d.column || 1}: ${String(d.message || 'ошибка').slice(0, 300)}`);
  return `\n\n[Автопроверка после правки (${(res && res.source) || 'lsp'}) — ошибок: ${errors.length}. Исправь их до завершения задачи.]\n` + lines.join('\n');
}

async function readDiffFile(abs) {
  try {
    const st = await fsp.stat(abs);
    if (!st.isFile() || st.size > DIFF_PREVIEW_MAX_BYTES) return { ok: false };
    const text = await fsp.readFile(abs, 'utf8');
    if (text.slice(0, 4096).includes('\u0000')) return { ok: false };
    return { ok: true, text, existed: true };
  } catch (e) {
    if (e && e.code === 'ENOENT') return { ok: true, text: '', existed: false };
    return { ok: false };
  }
}

/** Ищем рабочий Python: env/встроенный в сборку → системный python/python3/py. */
function detectPython() {
  const runtimeTools = require('./runtime-tools');
  const tryCmd = (cmd) => new Promise((resolve) => {
    if (!cmd) return resolve(null);
    execFile(cmd, ['--version'], { timeout: 8000, windowsHide: true, env: runtimeTools.augmentEnv(process.env) }, (err, stdout, stderr) => {
      if (err) return resolve(null);
      resolve({ cmd, version: (stdout || stderr || '').trim() });
    });
  });
  return (async () => {
    for (const cmd of runtimeTools.pythonCommands()) {
      const found = await tryCmd(cmd);
      if (found) return found;
    }
    return null;
  })();
}

/** Метаданные Python-инструмента из комментария # FERSTAGENT-TOOL: {...} или docstring. */
function parsePythonMeta(file) {
  const text = fs.readFileSync(file, 'utf8');
  const base = path.basename(file, '.py').replace(/[^a-z0-9_]/gi, '_');
  const m = text.match(/#\s*FERSTAGENT-TOOL:\s*(\{[^\n]*\})/);
  if (m) {
    try {
      const meta = JSON.parse(m[1]);
      return {
        name: String(meta.name || base),
        description: String(meta.description || ''),
        parameters: meta.parameters && typeof meta.parameters === 'object' ? meta.parameters : null,
      };
    } catch (e) {
      throw new Error(`METADATA FERSTAGENT-TOOL невалидна: ${e.message}`);
    }
  }
  // фолбэк: имя из файла, описание из первой строки docstring
  const doc = text.match(/^\s*(?:#[^\n]*\n)*\s*(?:'''|""")\s*\n?([^\n'''"]+)/);
  return {
    name: base,
    description: doc ? doc[1].trim() : '',
    parameters: null,
  };
}

class ToolRegistry {
  constructor({ root, profileRoot = null, memory, skillStore = null, proposals = null, usage = null, cron = null, mcp = null, browser = null, library = null, projectNotes = null, notes = null, getSettings = () => ({}), permissions = null, audit = null, snapshots = null, tokenStats = null, execution = null, rl = null, lsp = null }) {
    this.root = root;
    // Папка профиля: рабочая папка по умолчанию у неосновного профиля своя,
    // чтобы агент чистого профиля не работал в корне INFINITY-AGENT и не видел чужие данные.
    this.profileRoot = profileRoot || root;
    this.dataDir = null; // выставляется server.js: папка data профиля (расширения и т. п.)
    this.memory = memory;
    this.skillStore = skillStore;
    this.proposals = proposals;
    this.usage = usage;
    this.cron = cron;
    this.mcp = mcp;
    this.browser = browser;
    this.library = library;
    this.projectNotes = projectNotes;
    this.notes = notes; // NotesStore профиля (заметки INFINITY-AGENT) — инструменты notes_*
    this.permissions = permissions; // PermissionManager (политика разрешений)
    this.audit = audit;             // AuditLog (журнал действий)
    this.snapshots = snapshots;     // SnapshotStore (откат правок файлов)
    this.tokenStats = tokenStats || null;
    this.execution = execution; // ExecutionManager: local/docker/ssh/modal/daytona/singularity
    this.rl = rl || null;       // RLManager: RL-окружения reset/step/reward
    this.lsp = lsp || null;     // LspManager: code intelligence / LSP
    this.hooks = null;          // HookManager: pre_tool/post_tool хуки
    this.codeIndex = null;      // CodeIndex: поиск по кодовой базе и git-истории
    this.agent = null; // ставится сервером после создания агента (для delegate_task)
    this.broadcastBgEvent = null; // выставляется server.js: отправка событий по общему SSE-каналу (используют плагины, напр. cat-pet)
    this.getSettings = getSettings;
    this.curator = null; // Куратор (src/curator.js): архив инструментов/навыков, память, супервизор сессий
    this.tools = new Map();
    this.errors = [];
    this.pythonInfo = null;
  }

  async init() {
    this.pythonInfo = await detectPython();
    for (const file of ['files.js', 'fileops.js', 'readdoc.js', 'shell.js', 'rpc-script.js', 'web.js', 'netcheck.js', 'media.js', 'memory-tools.js', 'project.js', 'ask.js', 'utils.js', 'evolution.js', 'agents.js', 'automation.js', 'processes.js', 'browser.js', 'library.js', 'toolmaker.js', 'miniapps.js', 'pc.js', 'plugins.js', 'git.js', 'vision.js', 'clipboard.js', 'notify.js', 'sysinfo.js', 'skills.js', 'plans.js', 'curator.js', 'notes.js', 'lsp.js', 'rl.js', 'context.js', 'codeindex.js']) {
      const mod = require(path.join(BUILTIN_DIR, file));
      for (const tool of mod) this._register(tool, { custom: false, lang: 'javascript' });
    }
    await this.loadCustom();
  }

  pythonStatus() {
    return this.pythonInfo
      ? { available: true, cmd: this.pythonInfo.cmd, version: this.pythonInfo.version }
      : { available: false };
  }

  _register(mod, { custom = false, file = null, lang = 'javascript' } = {}) {
    if (!mod || typeof mod.name !== 'string' || !/^[a-z][a-z0-9_]{1,40}$/.test(mod.name)) {
      throw new Error(`Некорректное имя инструмента: ${mod && mod.name}`);
    }
    if (typeof mod.execute !== 'function') throw new Error(`У инструмента ${mod.name} нет execute()`);
    if (typeof mod.description !== 'string') throw new Error(`У инструмента ${mod.name} нет description`);
    if (this.tools.has(mod.name)) {
      const old = this.tools.get(mod.name);
      if (!custom || old.custom) throw new Error(`Конфликт имён: ${mod.name}`);
    }
    this.tools.set(mod.name, {
      name: mod.name,
      description: mod.description,
      parameters: mod.parameters || { type: 'object', properties: {}, required: [] },
      execute: mod.execute,
      custom,
      file,
      lang,
    });
  }

  get customDir() {
    return path.join(this.root, CUSTOM_DIR);
  }

  /** Рабочая папка агента: выбранная пользователем (settings.workspace) или папка профиля. */
  get workRoot() {
    try {
      const w = this.getSettings() && this.getSettings().workspace;
      if (w && typeof w === 'string') return w;
    } catch { /* настройки недоступны */ }
    return this.profileRoot || this.root;
  }

  /** Рабочая папка конкретной сессии (session.workspace), иначе глобальная workRoot. */
  rootFor(session) {
    if (session && typeof session === 'object' && typeof session.workspace === 'string' && session.workspace.trim()) {
      return session.workspace;
    }
    return this.workRoot;
  }

  /** Запуск Python-инструмента: args уходят в argv[1] как JSON, результат — stdout. */
  _runPython(file, args) {
    return new Promise((resolve, reject) => {
      if (!this.pythonInfo) return reject(new Error('Python не найден на этой машине'));
      const child = spawn(this.pythonInfo.cmd, [file, JSON.stringify(args || {})], {
        cwd: this.root,
        windowsHide: true,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      });
      let out = '';
      let err = '';
      const timer = setTimeout(() => child.kill(), PYTHON_TIMEOUT);
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      child.on('error', (e) => { clearTimeout(timer); reject(e); });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) { resolve(out.trim() || 'ok'); return; }
        // из traceback берём последнюю строку — там суть исключения
        const raw = (err.trim() || out.trim() || `процесс завершился с кодом ${code}`);
        const lines = raw.split('\n').map((s) => s.trim()).filter(Boolean);
        const essence = lines.length ? lines[lines.length - 1] : raw;
        reject(new Error(essence.slice(0, 1000)));
      });
    });
  }

  /** Загрузить/перезагрузить пользовательские инструменты из tools/*.js и tools/*.py */
  async loadCustom() {
    this.errors = [];
    // Безопасный режим запуска: не подключаем пользовательские инструменты и плагины,
    // чтобы повреждённый/сломанный код не мешал открыть приложение и откатить изменения.
    if (process.env.FERST_SAFE_MODE === '1') {
      for (const [name, t] of [...this.tools.entries()]) if (t.custom) this.tools.delete(name);
      return [];
    }
    // сначала снимаем ранее загруженные пользовательские инструменты
    // (файл могли удалить — «призраков» в реестре быть не должно)
    for (const [name, t] of [...this.tools.entries()]) {
      if (t.custom) this.tools.delete(name);
    }
    const dir = this.customDir;
    await fsp.mkdir(dir, { recursive: true });
    let files = [];
    try { files = await fsp.readdir(dir); } catch {}
    const loaded = [];

    for (const f of files.filter((x) => x.endsWith('.js'))) {
      const full = path.join(dir, f);
      try {
        delete require.cache[require.resolve(full)];
        const mod = require(full);
        this._register(mod, { custom: true, file: f, lang: 'javascript' });
        loaded.push(mod.name);
      } catch (e) {
        this.errors.push(`${f}: ${e.message}`);
      }
    }

    for (const f of files.filter((x) => x.endsWith('.py'))) {
      const full = path.join(dir, f);
      try {
        const meta = parsePythonMeta(full);
        if (!this.pythonInfo) {
          this.errors.push(`${f}: Python не найден, инструмент пропущен`);
          continue;
        }
        if (!meta.description) throw new Error('нет описания (добавь # FERSTAGENT-TOOL: {...} или docstring)');
        this._register({
          name: meta.name,
          description: meta.description,
          parameters: meta.parameters,
          execute: (args) => this._runPython(full, args),
        }, { custom: true, file: f, lang: 'python' });
        loaded.push(meta.name);
      } catch (e) {
        this.errors.push(`${f}: ${e.message}`);
      }
    }

    // Плагины по манифесту: plugins/<имя>/plugin.json + *.js инструменты внутри
    const pluginsDir = path.join(this.root, 'plugins');
    let pluginDirs = [];
    try {
      pluginDirs = (await fsp.readdir(pluginsDir, { withFileTypes: true }))
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
    } catch { /* нет каталога */ }
    for (const dirName of pluginDirs) {
      if (dirName.startsWith('.') || dirName.includes('.bak-')) continue; // временные/резервные папки PluginStore
      const pdir = path.join(pluginsDir, dirName);
      let manifest = null;
      try {
        manifest = JSON.parse(await fsp.readFile(path.join(pdir, 'plugin.json'), 'utf8'));
      } catch {
        this.errors.push(`plugins/${dirName}: нет или битый plugin.json — пропущен`);
        continue;
      }
      if (!manifest.name) { this.errors.push(`plugins/${dirName}: plugin.json без name — пропущен`); continue; }
      if (manifest.enabled === false) continue; // выключен пользователем в панели «Плагины»
      let pfiles = [];
      try { pfiles = (await fsp.readdir(pdir)).filter((f) => f.endsWith('.js') || f.endsWith('.py')).sort(); } catch { continue; }
      for (const f of pfiles) {
        const full = path.join(pdir, f);
        if (f.endsWith('.py')) {
          try {
            const meta = parsePythonMeta(full);
            if (!this.pythonInfo) {
              this.errors.push(`plugins/${dirName}/${f}: Python не найден, инструмент пропущен`);
              continue;
            }
            if (!meta.description) throw new Error('нет описания (добавь # FERSTAGENT-TOOL: {...} или docstring)');
            this._register({
              name: meta.name,
              description: meta.description,
              parameters: meta.parameters || { type: 'object', properties: {}, required: [] },
              execute: (args) => this._runPython(full, args),
            }, { custom: true, file: `plugins/${dirName}/${f}`, lang: 'python' });
            loaded.push(meta.name);
          } catch (e) {
            this.errors.push(`plugins/${dirName}/${f}: ${e.message}`);
          }
          continue;
        }
        try {
          delete require.cache[require.resolve(full)];
          const mod = require(full);
          const tools = Array.isArray(mod) ? mod : [mod];
          for (const t of tools) {
            this._register(t, { custom: true, file: `plugins/${dirName}/${f}`, lang: 'javascript' });
            loaded.push(t.name);
          }
        } catch (e) {
          this.errors.push(`plugins/${dirName}/${f}: ${e.message}`);
        }
      }
    }
    return loaded;
  }

  list() {
    const out = [...this.tools.values()].map((t) => ({
      name: t.name,
      description: t.description,
      custom: t.custom,
      file: t.file,
      lang: t.lang,
      risky: !!(this.permissions && this.permissions.isRisky(t.name)),
    }));
    if (this.mcp) {
      for (const b of this.mcp.bridgeTools()) {
        out.push({ name: b.name, description: b.description, custom: false, lang: 'mcp', server: b._server, file: `MCP: ${b._server}` });
      }
    }
    return out;
  }

  schemas() {
    const out = [...this.tools.values()].map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }));
    if (this.mcp) {
      const known = new Set(out.map((t) => t.function.name));
      for (const b of this.mcp.bridgeTools()) {
        if (known.has(b.name)) continue;
        out.push({ type: 'function', function: { name: b.name, description: b.description, parameters: b.parameters } });
      }
    }
    return out;
  }

  /**
   * Проверка политики разрешений перед вызовом инструмента.
   * Возвращает { allowed:true, code, approval, argsPreview } или { allowed:false, code, error }.
   */
  async _authorize(name, args, extra = {}) {
    const argsPreview = previewArgs(name, args);
    const interactive = typeof extra.confirm === 'function';
    const session = extra.session || null;
    const auditBase = {
      sessionId: (session && session.id) || extra.sessionId || null,
      tool: name,
      args: args && typeof args === 'object' && Object.keys(args).length ? args : '',
      argsPreview,
      unattended: !interactive,
    };
    let perm = { effect: 'allow', code: 'safe' };
    if (this.permissions) {
      try {
        const matchText = matchTextFor(name, args);
        perm = this.permissions.evaluate({ tool: name, argsPreview, matchText, interactive });
      } catch { perm = { effect: 'allow', code: 'safe' }; }
    }
    if (perm.effect === 'deny') {
      const error = perm.message || `Инструмент «${name}» запрещён политикой разрешений.`;
      return { allowed: false, code: perm.code, error, argsPreview, auditBase };
    }
    if (perm.effect === 'ask') {
      let ans = null;
      try {
        ans = await extra.confirm({
          tool: name,
          argsPreview,
          reason: this.permissions ? this.permissions.reasonFor(name) : 'опасное действие',
          sessionId: (session && session.id) || null,
        });
      } catch (e) { ans = { decision: 'deny', error: e.message }; }
      const decision = ans && ans.decision === 'always' ? 'always' : ans && ans.decision === 'allow' ? 'allow' : 'deny';
      if (decision === 'deny') {
        const error = `ОТКАЗ ПОЛЬЗОВАТЕЛЯ: пользователь отклонил выполнение инструмента «${name}». Не повторяй это действие без явной просьбы пользователя; предложи альтернативу или спроси, что делать дальше.`;
        return { allowed: false, code: 'denied', error, argsPreview, auditBase, approval: 'deny' };
      }
      if (decision === 'always' && this.permissions) {
        const rule = { tool: name, action: 'allow' };
        if (ans && ans.pattern) rule.pattern = String(ans.pattern);
        this.permissions.addRule(rule);
      }
      return { allowed: true, code: 'approved', approval: decision, argsPreview, auditBase };
    }
    return { allowed: true, code: perm.code, approval: null, argsPreview, auditBase };
  }

  /** Выполнить инструмент. Возвращает { ok, result | error, ms, images?, snapshot?, denied? } */
  async execute(name, argsJson, extra = {}) {
    const started = Date.now();
    const finishAudit = (auth, ok, error, summary) => {
      if (!auth || !this.audit) return;
      try {
        this.audit.record({
          ...auth.auditBase,
          decision: auth.code,
          approval: auth.approval || null,
          ok,
          error: error || null,
          ms: Date.now() - started,
          summary: summary ? String(summary).slice(0, 300) : '',
        });
      } catch { /* журнал не должен ломать вызов */ }
    };
    const denied = (auth) => {
      if (this.audit) {
        try {
          this.audit.record({
            ...auth.auditBase,
            decision: auth.code,
            approval: auth.approval || null,
            ok: false,
            error: auth.error,
            ms: Date.now() - started,
            summary: '',
          });
        } catch { /* */ }
      }
      return { ok: false, error: auth.error, denied: true, code: auth.code, ms: Date.now() - started };
    };

    // MCP-мост: mcp__<сервер>__<инструмент>
    if (String(name).startsWith('mcp__')) {
      if (!this.mcp) return { ok: false, error: 'MCP-менеджер недоступен', ms: 0 };
      let mcpArgs = {};
      try { mcpArgs = argsJson && String(argsJson).trim() ? JSON.parse(argsJson) : {}; } catch { mcpArgs = {}; }
      const auth = await this._authorize(name, mcpArgs, extra);
      if (!auth.allowed) return denied(auth);
      const res = await this.mcp.call(name, argsJson);
      finishAudit(auth, !!res.ok, res.error || null, res.ok ? res.result : '');
      return { ...res, ms: Date.now() - started, denied: false };
    }

    const tool = this.tools.get(name);
    if (!tool) {
      return { ok: false, error: `Инструмент «${name}» не найден`, ms: 0 };
    }
    let args = {};
    if (argsJson && String(argsJson).trim()) {
      try { args = JSON.parse(argsJson); }
      catch (e) {
        return { ok: false, error: `Некорректный JSON аргументов: ${e.message}`, ms: 0 };
      }
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) args = {};
    const auth = await this._authorize(name, args, extra);
    if (!auth.allowed) return denied(auth);

    const session = extra.session || null;
    const root = this.rootFor(session); // файлы/терминал/процессы/agent.md работают в рабочей папке сессии (или глобальной)
    if (this.hooks && typeof this.hooks.run === 'function') {
      try {
        const hr = await this.hooks.run('pre_tool', { tool: name, args, sessionId: (session && session.id) || extra.sessionId || null, workspace: root }, { signal: extra.signal });
        const blocked = (hr || []).find((r) => r && r.blocked);
        if (blocked) {
          const msg = 'Заблокировано хуком pre_tool' + (blocked.name ? ' «' + blocked.name + '»' : '') + ': ' + String(blocked.error || blocked.stderr || blocked.stdout || 'ошибка хука').slice(0, 600);
          finishAudit(auth, false, msg, '');
          return { ok: false, error: msg, denied: false, hookBlocked: true, ms: Date.now() - started };
        }
      } catch { /* сбой хука не должен ломать инструмент */ }
    }
    const runPostHook = (ok, outText) => {
      if (!this.hooks || typeof this.hooks.run !== 'function') return;
      try {
        this.hooks.run('post_tool', { tool: name, ok: !!ok, result: String(outText || '').slice(0, 2000), sessionId: (session && session.id) || extra.sessionId || null, workspace: root }).catch(() => {});
      } catch { /* */ }
    };
    const snapshotsTaken = [];
    // Перед изменением файла запоминаем его содержимое, чтобы после вызова показать diff (зелёным — добавленное, красным — удалённое)
    let diffProbe = null;
    if (DIFF_PREVIEW_TOOLS.has(name) && typeof args.path === 'string' && args.path.trim()) {
      try {
        const abs = path.resolve(root, args.path);
        const rel = path.relative(root, abs);
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
          const before = await readDiffFile(abs);
          if (before.ok) diffProbe = { abs, rel: rel.replace(/\\/g, '/'), beforeText: before.text, existed: before.existed };
        }
      } catch { diffProbe = null; }
    }
    const ctx = {
      root,
      appRoot: this.root, // корень INFINITY-AGENT (для чтения своих файлов scope:"agent" и защиты ядра)
      profileRoot: this.profileRoot || this.root, // папка профиля (свои вложения/расширения)
      dataDir: this.dataDir || null,
      memory: this.memory,
      registry: this,
      skillStore: this.skillStore,
      proposals: this.proposals,
      usage: this.usage,
      cron: this.cron,
      mcp: this.mcp,
      browser: this.browser,
      library: this.library,
      execution: this.execution,
      rl: this.rl || null,
      lsp: this.lsp || null,
      projectNotes: this.projectNotes,
      get notes() { return this.registry && this.registry.notes; }, // лениво: NotesStore создаётся только для notes_*-инструментов
      agent: this.agent,
      settings: this.getSettings(),
      customDir: this.customDir,
      plansDir: this.plansDir || null,
      curator: this.curator || null,
      session,
      profileId: this.profileId || null,
      toolCallId: extra.toolCallId || null,
      signal: extra.signal || null,
      loadSession: typeof this.loadSession === 'function' ? this.loadSession : null,
      saveSession: typeof this.saveSession === 'function' ? this.saveSession : null,
      askUser: typeof extra.askUser === 'function' ? extra.askUser : null,
      confirm: typeof extra.confirm === 'function' ? extra.confirm : null,
      launchBackgroundSubagent: typeof this.launchBackgroundSubagent === 'function' ? this.launchBackgroundSubagent : null,
      resolveModelRef: typeof this.resolveModelRef === 'function' ? this.resolveModelRef : null,
      resolveSubagentRole: typeof this.resolveSubagentRole === 'function' ? this.resolveSubagentRole : null,
      createSubagentWorktree: typeof this.createSubagentWorktree === 'function' ? this.createSubagentWorktree : null,
      finishSubagentWorktree: typeof this.finishSubagentWorktree === 'function' ? this.finishSubagentWorktree : null,
      codeIndex: this.codeIndex || null,
      hooks: this.hooks || null,
      emitTriggerEvent: typeof this.emitTriggerEvent === 'function' ? this.emitTriggerEvent : null,
      interactive: typeof extra.confirm === 'function',
      /** Снять снапшот файла перед изменением (для отката). */
      snapshot: async (absPath, meta = {}) => {
        if (!this.snapshots) return null;
        const rec = await this.snapshots.record({
          sessionId: (session && session.id) || extra.sessionId || null,
          toolCallId: meta.toolCallId || extra.toolCallId || null,
          tool: meta.tool || name,
          absPath,
          rootDir: root,
        });
        if (rec) snapshotsTaken.push(rec);
        return rec;
      },
    };
    try {
      let result = await tool.execute(args, ctx);
      let images = null;
      let screenshots = null;
      if (result && typeof result === 'object') {
        let special = false;
        if (Array.isArray(result.__ferst_images)) {
          // Мультимодальный результат (view_image, pc_screenshot с to_model)
          images = result.__ferst_images.filter((x) => x && x.data).map((x) => ({ mime: x.mime || 'image/png', data: String(x.data), name: x.name || '' }));
          special = true;
        }
        if (Array.isArray(result.__ferst_screenshots)) {
          // Скриншоты для превью в чате (pc_screenshot, browser_screenshot): путь + рабочая папка + подпись
          screenshots = result.__ferst_screenshots
            .filter((x) => x && (typeof x === 'string' || (typeof x === 'object' && x.path)))
            .slice(0, 6)
            .map((x) => {
              const s = typeof x === 'string' ? { path: x } : x;
              return {
                path: String(s.path || '').replace(/\\/g, '/').slice(0, 400),
                workspace: String(s.workspace || '').slice(0, 500),
                title: String(s.title || 'Скриншот').slice(0, 140),
                width: Math.max(0, Math.round(Number(s.width) || 0)),
                height: Math.max(0, Math.round(Number(s.height) || 0)),
                bytes: Math.max(0, Math.round(Number(s.bytes) || 0)),
              };
            });
          if (!screenshots.length) screenshots = null;
          special = true;
        }
        if (special) result = result.text !== undefined ? result.text : 'ok';
      }
      if (result === null || result === undefined) result = 'ok';
      if (typeof result !== 'string') result = JSON.stringify(result, null, 2);
      let verifyNote = '';
      if (DIFF_PREVIEW_TOOLS.has(name) && typeof args.path === 'string' && args.path.trim() && this.lsp) {
        try {
          const abs = (diffProbe && diffProbe.abs) ? diffProbe.abs : path.resolve(root, args.path);
          const rel = path.relative(root, abs);
          if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
            verifyNote = await autoVerifyEdit({ lsp: this.lsp, abs, rel: rel.replace(/\\/g, '/'), root, settings: ctx.settings });
          }
        } catch { verifyNote = ''; }
      }
      if (verifyNote) {
        const room = Math.max(1200, MAX_RESULT - verifyNote.length);
        if (result.length > room) result = sliceSafe(result, room) + `\n… [обрезано, всего ${result.length} символов]`;
        result += verifyNote;
      } else if (result.length > MAX_RESULT) {
        result = sliceSafe(result, MAX_RESULT) + `\n… [обрезано, всего ${result.length} символов]`;
      }
      const out = { ok: true, result, ms: Date.now() - started, denied: false };
      if (images && images.length) out.images = images;
      if (screenshots && screenshots.length) out.screenshots = screenshots;
      if (snapshotsTaken.length) {
        out.snapshot = { batchId: snapshotsTaken[0].batchId, file: snapshotsTaken[0].file, existed: snapshotsTaken[0].existed };
      }
      if (diffProbe) {
        try {
          const after = await readDiffFile(diffProbe.abs);
          if (after.ok && after.existed) {
            const change = buildChangePreview({
              path: diffProbe.rel,
              tool: name,
              before: diffProbe.beforeText,
              after: after.text,
              existedBefore: diffProbe.existed,
            });
            if (change) out.change = change;
          }
        } catch { /* предпросмотр diff не должен ломать вызов инструмента */ }
      }
      finishAudit(auth, true, null, result);
      if (this.hooks && typeof this.hooks.run === 'function') {
        try {
          if (name === 'git_commit') {
            const hp = this.hooks.run('git_commit', { tool: name, args, result: String(result || '').slice(0, 1000), sessionId: (session && session.id) || null, workspace: root });
            if (hp && hp.catch) hp.catch(() => {});
          } else if (DIFF_PREVIEW_TOOLS.has(name) || ['move_file', 'copy_file', 'delete_file'].includes(name)) {
            const hp = this.hooks.run('file_change', { tool: name, path: String(args.path || args.source || args.from || ''), destination: String(args.destination || args.to || ''), sessionId: (session && session.id) || null, workspace: root });
            if (hp && hp.catch) hp.catch(() => {});
          }
        } catch { /* хуки не должны ломать инструмент */ }
      }
      runPostHook(true, result);
      return out;
    } catch (e) {
      const error = e.message || String(e);
      finishAudit(auth, false, error, '');
      runPostHook(false, error);
      return { ok: false, error, ms: Date.now() - started, denied: false };
    }
  }
}

module.exports = { ToolRegistry };
