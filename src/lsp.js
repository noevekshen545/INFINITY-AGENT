'use strict';
/**
 * LSP / code intelligence для INFINITY-AGENT (без внешних зависимостей).
 *
 * - LspManager запускает внешние language server'ы по stdio (LSP JSON-RPC с Content-Length)
 *   для диагностики, hover, definition, references, symbols, rename, formatting.
 * - Если language server не установлен/не настроен — работает встроенный fallback:
 *   статическая проверка JS/JSON/Python, извлечение символов по регуляркам, базовый форматтер,
 *   автоопределение внешних форматтеров (prettier, biome, black, ruff, gofmt, rustfmt, clang-format, shfmt).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const SEVERITY = { error: 1, warning: 2, info: 3, hint: 4 };
const SEVERITY_NAME = { 1: 'error', 2: 'warning', 3: 'info', 4: 'hint' };
const LANG_BY_EXT = {
  '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'javascript',
  '.ts': 'typescript', '.tsx': 'typescript', '.mts': 'typescript', '.cts': 'typescript',
  '.py': 'python', '.pyw': 'python',
  '.go': 'go', '.rs': 'rust', '.c': 'c', '.h': 'c', '.cc': 'cpp', '.cpp': 'cpp', '.cxx': 'cpp', '.hpp': 'cpp',
  '.java': 'java', '.rb': 'ruby', '.php': 'php', '.sh': 'shell', '.bash': 'shell',
  '.json': 'json', '.md': 'markdown', '.css': 'css', '.scss': 'scss', '.html': 'html', '.yaml': 'yaml', '.yml': 'yaml',
};

const FORMATTERS = [
  { id: 'prettier', langs: ['javascript', 'typescript', 'json', 'css', 'scss', 'html', 'markdown', 'yaml'], cmd: 'prettier', args: (file) => ['--stdin-filepath', file], input: true },
  { id: 'biome', langs: ['javascript', 'typescript', 'json'], cmd: 'biome', args: (file) => ['format', '--stdin-file-path', file], input: true },
  { id: 'black', langs: ['python'], cmd: 'black', args: () => ['-q', '-'], input: true },
  { id: 'ruff', langs: ['python'], cmd: 'ruff', args: () => ['format', '-'], input: true },
  { id: 'gofmt', langs: ['go'], cmd: 'gofmt', args: () => [], input: true },
  { id: 'rustfmt', langs: ['rust'], cmd: 'rustfmt', args: () => ['--emit', 'stdout'], input: true },
  { id: 'clang-format', langs: ['c', 'cpp', 'java'], cmd: 'clang-format', args: () => ['--assume-filename', 'file'], input: true },
  { id: 'shfmt', langs: ['shell'], cmd: 'shfmt', args: () => [], input: true },
];

const DEFAULT_SERVERS = [
  { id: 'typescript', language: 'typescript', command: 'typescript-language-server', args: ['--stdio'], langs: ['javascript', 'typescript'] },
  { id: 'pyright', language: 'python', command: 'pyright-langserver', args: ['--stdio'], langs: ['python'] },
  { id: 'pylsp', language: 'python', command: 'pylsp', args: [], langs: ['python'] },
  { id: 'clangd', language: 'cpp', command: 'clangd', args: [], langs: ['c', 'cpp'] },
  { id: 'gopls', language: 'go', command: 'gopls', args: ['serve'], langs: ['go'] },
  { id: 'rust-analyzer', language: 'rust', command: 'rust-analyzer', args: [], langs: ['rust'] },
];

const DEFAULT_LSP_CONFIG = {
  enabled: true,
  autoDetect: true,
  timeoutMs: 4000,
  diagnosticsWaitMs: 1200,
  maxDiagnostics: 200,
  servers: [],
};

function normalizeLspConfig(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const clampInt = (v, min, max, def) => { const n = Number(v); return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : def; };
  const servers = [];
  const src = Array.isArray(r.servers) ? r.servers : (r.servers && typeof r.servers === 'object' ? Object.values(r.servers) : []);
  for (const s of src) {
    if (!s || typeof s !== 'object') continue;
    const command = String(s.command || '').trim();
    if (!command) continue;
    const langs = Array.isArray(s.langs) ? s.langs.map((x) => String(x || '').trim()).filter(Boolean) : (s.language ? [String(s.language)] : []);
    servers.push({
      id: String(s.id || path.basename(command)).slice(0, 80),
      language: String(s.language || langs[0] || '').slice(0, 40),
      langs,
      command,
      args: Array.isArray(s.args) ? s.args.map((x) => String(x)) : (typeof s.args === 'string' ? s.args.split(/\s+/).filter(Boolean) : []),
      env: s.env && typeof s.env === 'object' ? s.env : {},
      initializationOptions: s.initializationOptions && typeof s.initializationOptions === 'object' ? s.initializationOptions : undefined,
      enabled: s.enabled !== false,
      rootPatterns: Array.isArray(s.rootPatterns) ? s.rootPatterns.map(String) : [],
    });
  }
  return {
    enabled: r.enabled !== false,
    autoDetect: r.autoDetect !== false,
    timeoutMs: clampInt(r.timeoutMs, 500, 60000, DEFAULT_LSP_CONFIG.timeoutMs),
    diagnosticsWaitMs: clampInt(r.diagnosticsWaitMs, 100, 10000, DEFAULT_LSP_CONFIG.diagnosticsWaitMs),
    maxDiagnostics: clampInt(r.maxDiagnostics, 1, 2000, DEFAULT_LSP_CONFIG.maxDiagnostics),
    servers,
  };
}

function languageOf(file) {
  return LANG_BY_EXT[path.extname(String(file || '')).toLowerCase()] || 'plaintext';
}

function normalizeFsPath(p) { return path.resolve(p).replace(/\\/g, '/'); }

function commandExists(cmd) {
  const c = String(cmd || '').trim();
  if (!c) return false;
  if (path.isAbsolute(c)) { try { return fs.statSync(c).isFile(); } catch { return false; } }
  try {
    if (process.platform === 'win32') {
      const r = spawnSync('where', [c], { windowsHide: true, timeout: 3000 });
      return r.status === 0;
    }
    const r = spawnSync('sh', ['-c', `command -v "${c.replace(/"/g, '')}"`], { timeout: 3000 });
    return r.status === 0;
  } catch { return false; }
}

/** Идентификатор под курсором (1-based character) в строке. */
function wordAtPosition(lineText, character = 1) {
  const s = String(lineText || '');
  if (!s) return '';
  const isWord = (ch) => !!ch && /[\w$]/.test(ch);
  let idx = Math.max(0, Math.min(s.length, (Number(character) || 1) - 1));
  if (!isWord(s[idx]) && idx > 0 && isWord(s[idx - 1])) idx--;
  if (!isWord(s[idx])) return '';
  let a = idx, b = idx;
  while (a > 0 && isWord(s[a - 1])) a--;
  while (b < s.length && isWord(s[b])) b++;
  return s.slice(a, b);
}

/** Разрешение позиции: строка/символ 1-based в файле или 0-based offset из текста. */
function resolvePosition(text, { line = null, character = null, offset = null } = {}) {
  const s = String(text || '');
  if (offset != null && Number.isFinite(Number(offset))) {
    const off = Math.max(0, Math.min(s.length, Number(offset)));
    let l = 1, c = 1;
    for (let i = 0; i < off; i++) { if (s[i] === '\n') { l++; c = 1; } else c++; }
    return { line: l, character: c };
  }
  return { line: Math.max(1, Number(line) || 1), character: Math.max(1, Number(character) || 1) };
}

/** Статическая диагностика без language server: JSON, JS (node --check), Python (ast.parse). */
function staticDiagnostics(file, text, { timeoutMs = 6000, maxDiagnostics = 200 } = {}) {
  const src = String(text == null ? '' : text);
  const lang = languageOf(file);
  const out = [];
  const push = (line, column, message, severity = 'error', code = null) => {
    if (out.length >= maxDiagnostics) return;
    out.push({ file: normalizeFsPath(file), line: Math.max(1, line || 1), column: Math.max(1, column || 1), severity, source: 'ferst-static', code, message: String(message || '').slice(0, 500) });
  };
  const posFromIndex = (idx) => {
    const before = src.slice(0, Math.max(0, idx));
    const lines = before.split('\n');
    return { line: lines.length, column: lines[lines.length - 1].length + 1 };
  };
  if (lang === 'json') {
    if (src.trim()) {
      try { JSON.parse(src); } catch (e) {
        const m = /position (\d+)/i.exec(String(e.message || ''));
        const pos = m ? posFromIndex(Number(m[1])) : { line: 1, column: 1 };
        push(pos.line, pos.column, e.message || 'Некорректный JSON', 'error', 'json-parse');
      }
    }
    return out;
  }
  if (lang === 'javascript' || lang === 'typescript') {
    if (lang === 'typescript') {
      // Простая эвристика: незакрытые скобки/кавычки не проверяем агрессивно — только грубые ошибки
      return out;
    }
    let tmpFile = null;
    try {
      tmpFile = path.join(os.tmpdir(), `ferst-lsp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${path.extname(file) || '.js'}`);
      fs.writeFileSync(tmpFile, src, 'utf8');
      const r = spawnSync(process.execPath, ['--check', tmpFile], { encoding: 'utf8', timeout: timeoutMs, windowsHide: true });
      if (r.status !== 0) {
        const errText = String(r.stderr || r.stdout || '');
        const first = errText.split(/\r?\n/).find((l) => l.trim()) || 'Синтаксическая ошибка';
        const m = new RegExp(tmpFile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ':(\\d+)').exec(errText);
        const line = m ? Number(m[1]) : 1;
        const cm = /SyntaxError:\s*(.*)/.exec(errText);
        push(line, 1, cm ? cm[1] : first, 'error', 'js-syntax');
      }
    } catch (e) {
      push(1, 1, `Проверка не удалась: ${e.message || e}`, 'warning', 'static-check');
    } finally {
      try { if (tmpFile) fs.unlinkSync(tmpFile); } catch { /* */ }
    }
    return out;
  }
  if (lang === 'python') {
    let py = null;
    try { py = require('./runtime-tools').findPython ? require('./runtime-tools').findPython() : null; } catch { /* */ }
    const candidates = [];
    if (py && py.cmd) candidates.push({ cmd: py.cmd, args: py.args || [] });
    else {
      candidates.push({ cmd: 'python', args: [] }, { cmd: 'python3', args: [] });
    }
    const script = 'import ast,sys\nsrc=open(sys.argv[1],encoding="utf-8").read()\ntry:\n ast.parse(src)\nexcept SyntaxError as e:\n print(f"SYNTAXERR:{e.lineno}:{e.offset or 1}:{e.msg}")\n sys.exit(2)\n';
    let tmpFile = null;
    try {
      tmpFile = path.join(os.tmpdir(), `ferst-lsp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.py`);
      fs.writeFileSync(tmpFile, src, 'utf8');
      for (const c of candidates) {
        if (!commandExists(c.cmd) && !path.isAbsolute(c.cmd)) continue;
        const r = spawnSync(c.cmd, [...c.args, '-c', script, tmpFile], { encoding: 'utf8', timeout: timeoutMs, windowsHide: true });
        if (r.error && r.error.code === 'ENOENT') continue;
        if (r.status === 2) {
          const m = /SYNTAXERR:(\d+):(\d+):(.*)/.exec(String(r.stdout || r.stderr || ''));
          if (m) push(Number(m[1]), Number(m[2]), m[3].trim(), 'error', 'python-syntax');
          else push(1, 1, String(r.stderr || r.stdout || 'Синтаксическая ошибка Python').trim().split(/\r?\n/).pop(), 'error', 'python-syntax');
        }
        break;
      }
    } catch { /* python недоступен — пропускаем */ } finally {
      try { if (tmpFile) fs.unlinkSync(tmpFile); } catch { /* */ }
    }
    return out;
  }
  return out;
}

/** Fallback-символы файла (функции, классы, методы, заголовки markdown). */
function extractSymbols(file, text) {
  const src = String(text || '');
  const lang = languageOf(file);
  const lines = src.split(/\r?\n/);
  const out = [];
  const push = (name, kind, idx, extra = {}) => {
    const lineText = lines[idx] || '';
    const ch = Math.max(1, lineText.search(/\S/) + 1);
    out.push({ name: String(name || ''), kind, line: idx + 1, character: ch, ...extra });
  };
  if (lang === 'markdown') {
    lines.forEach((l, i) => { const m = /^(#{1,6})\s+(.+?)\s*#*$/.exec(l); if (m) push(m[2].trim(), 'heading', i, { level: m[1].length }); });
    return out;
  }
  const jsRe = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(function\*?|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/;
  const methodRe = /^\s*(?:public\s+|private\s+|protected\s+|static\s+|async\s+|get\s+|set\s+)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::[^{]+)?\{\s*$/;
  const pyRe = /^\s*(?:async\s+)?(def|class)\s+([A-Za-z_]\w*)/;
  const goRe = /^\s*(?:func|type)\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/;
  const rsRe = /^\s*(?:pub(?:\([^)]*\))?\s+)?(fn|struct|enum|trait|impl|mod)\s+([A-Za-z_]\w*)/;
  const simpleRe = /^\s*(?:public|private|protected|static|final|abstract|synchronized|native|\s)*(?:class|interface|enum|struct|void|[A-Za-z_][\w<>\[\],.\s]*)\s+([A-Za-z_]\w*)\s*\([^;]*\)\s*(?:\{|throws)/;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (lang === 'python') {
      const m = pyRe.exec(l);
      if (m) push(m[2], m[1] === 'class' ? 'class' : 'function', i);
      continue;
    }
    if (lang === 'go') { const m = goRe.exec(l); if (m) push(m[1], 'function', i); continue; }
    if (lang === 'rust') { const m = rsRe.exec(l); if (m) push(m[2], /struct|enum/.test(m[1]) ? 'class' : 'function', i); continue; }
    if (lang === 'javascript' || lang === 'typescript') {
      const m = jsRe.exec(l);
      if (m) {
        const kind = m[1] === 'class' ? 'class' : (m[1] === 'function' ? 'function' : (m[1] === 'interface' ? 'interface' : 'variable'));
        push(m[2], kind, i);
        continue;
      }
      const mm = /^(\s{2,})(?:async\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::[^{]+)?\{/.exec(l);
      if (mm) push(mm[2], 'method', i);
      continue;
    }
    if (lang === 'java' || lang === 'c' || lang === 'cpp') {
      const m = simpleRe.exec(l);
      if (m) push(m[1], 'function', i);
      else {
        const cm = /\b(class|struct|enum|interface)\s+([A-Za-z_]\w*)/.exec(l);
        if (cm) push(cm[2], 'class', i);
      }
    }
  }
  return out.slice(0, 500);
}

/** Базовое форматирование без внешних инструментов: пробелы в конце строк, финальный перевод строки, табы → пробелы для JS/TS/Python. */
function basicFormatText(file, text) {
  const src = String(text == null ? '' : text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lang = languageOf(file);
  let lines = src.split('\n').map((l) => l.replace(/[ \t]+$/g, ''));
  if (['javascript', 'typescript', 'json', 'css', 'scss', 'html'].includes(lang)) {
    lines = lines.map((l) => l.replace(/^\t+/, (tabs) => '  '.repeat(tabs.length)));
  }
  let out = lines.join('\n');
  out = out.replace(/\n{3,}/g, '\n\n');
  out = out.replace(/\n*$/, '\n');
  return out;
}

/** Найти внешний форматтер для файла и отформатировать текст. Возвращает { text, formatter } или null. */
function runExternalFormatter(file, text, { timeoutMs = 8000 } = {}) {
  const lang = languageOf(file);
  for (const f of FORMATTERS) {
    if (!f.langs.includes(lang)) continue;
    if (!commandExists(f.cmd)) continue;
    const r = spawnSync(f.cmd, f.args(file), { input: String(text), encoding: 'utf8', timeout: timeoutMs, windowsHide: true });
    if (r.error && r.error.code === 'ENOENT') continue;
    if (r.status === 0 && typeof r.stdout === 'string' && r.stdout.length) return { text: r.stdout, formatter: f.id };
    return null; // форматтер есть, но не смог отформатировать — не подменяем молча
  }
  return null;
}

/* ---------------- LSP JSON-RPC over stdio ---------------- */

class LspConnection {
  constructor(child, { onNotification = null, onRequest = null } = {}) {
    this.child = child;
    this.onNotification = onNotification;
    this.onRequest = onRequest;
    this.buf = Buffer.alloc(0);
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
    if (child.stdout) child.stdout.on('data', (chunk) => this._onData(chunk));
    child.on('exit', () => this._onClose(new Error('LSP-сервер завершился')));
    child.on('error', (e) => this._onClose(e));
  }
  _onClose(err) {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(err); }
    this.pending.clear();
  }
  _onData(chunk) {
    this.buf = Buffer.concat([this.buf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))]);
    while (true) {
      const headerEnd = this.buf.indexOf('\r\n\r\n');
      if (headerEnd < 0) break;
      const header = this.buf.subarray(0, headerEnd).toString('utf8');
      const m = /Content-Length:\s*(\d+)/i.exec(header);
      if (!m) { this.buf = this.buf.subarray(headerEnd + 4); continue; }
      const len = Number(m[1]);
      const total = headerEnd + 4 + len;
      if (this.buf.length < total) break;
      const body = this.buf.subarray(headerEnd + 4, total).toString('utf8');
      this.buf = this.buf.subarray(total);
      let msg;
      try { msg = JSON.parse(body); } catch { continue; }
      this._handleMessage(msg);
    }
  }
  _handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.id !== undefined && msg.method === undefined) {
      const p = this.pending.get(msg.id);
      if (p) {
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      }
      return;
    }
    if (msg.id !== undefined && msg.method) {
      if (this.onRequest) {
        try { const result = this.onRequest(msg.method, msg.params); this._send({ jsonrpc: '2.0', id: msg.id, result: result == null ? null : result }); }
        catch (e) { this._send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: e.message || 'Method not found' } }); }
      } else {
        this._send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
      }
      return;
    }
    if (msg.method && this.onNotification) {
      try { this.onNotification(msg.method, msg.params); } catch { /* */ }
    }
  }
  _send(obj) {
    if (this.closed || !this.child.stdin || this.child.stdin.destroyed) return false;
    const body = Buffer.from(JSON.stringify(obj), 'utf8');
    const head = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'utf8');
    try { this.child.stdin.write(Buffer.concat([head, body])); return true; } catch { return false; }
  }
  request(method, params, timeoutMs = 5000) {
    if (this.closed) return Promise.reject(new Error('LSP-соединение закрыто'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`LSP: таймаут ${method} (${timeoutMs} мс)`)); }, Math.max(200, timeoutMs));
      this.pending.set(id, { resolve, reject, timer });
      if (!this._send({ jsonrpc: '2.0', id, method, params })) {
        this.pending.delete(id); clearTimeout(timer); reject(new Error('LSP: не удалось записать запрос'));
      }
    });
  }
  notify(method, params) { this._send({ jsonrpc: '2.0', method, params }); }
}

class LspClient {
  constructor({ server, root, timeoutMs = 5000 }) {
    this.server = server;
    this.root = root;
    this.timeoutMs = timeoutMs;
    this.conn = null;
    this.child = null;
    this.ready = false;
    this.diagnostics = new Map(); // uri -> [diag]
    this.diagWaiters = new Map();
    this.opened = new Map(); // uri -> { version, text }
    this.nextRequestId = 1;
    this.startPromise = null;
  }
  async start() {
    if (this.ready) return this;
    if (this.startPromise) return this.startPromise;
    this.startPromise = (async () => {
      const env = { ...process.env, ...(this.server.env || {}) };
      const child = spawn(this.server.command, this.server.args || [], { cwd: fs.existsSync(this.root) ? this.root : process.cwd(), env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      this.child = child;
      try { if (child.stderr) child.stderr.on('data', () => {}); } catch { /* */ }
      const conn = new LspConnection(child, {
        onNotification: (method, params) => {
          if (method === 'textDocument/publishDiagnostics' && params && params.uri) {
            const arr = (Array.isArray(params.diagnostics) ? params.diagnostics : []).map((d) => this._mapDiagnostic(params.uri, d));
            this.diagnostics.set(params.uri, arr);
            const waiters = this.diagWaiters.get(params.uri);
            if (waiters && waiters.length) { this.diagWaiters.delete(params.uri); for (const w of waiters) w(arr); }
          }
        },
        onRequest: (method) => {
          if (method === 'workspace/configuration') return [];
          if (method === 'workspace/workspaceFolders') return [{ uri: this._uri(this.root), name: path.basename(this.root) }];
          if (method === 'client/registerCapability' || method === 'client/unregisterCapability' || method === 'window/workDoneProgress/create') return null;
          return null;
        },
      });
      this.conn = conn;
      await conn.request('initialize', {
        processId: process.pid,
        rootUri: this._uri(this.root),
        rootPath: this.root,
        workspaceFolders: [{ uri: this._uri(this.root), name: path.basename(this.root) }],
        capabilities: {
          textDocument: {
            synchronization: { dynamicRegistration: false, didSave: true, willSave: false },
            hover: { contentFormat: ['markdown', 'plaintext'] },
            definition: { linkSupport: false },
            references: {},
            documentSymbol: { hierarchicalDocumentSymbolSupport: true },
            rename: { prepareSupport: false },
            formatting: {},
            publishDiagnostics: { relatedInformation: false, tagSupport: { valueSet: [1, 2] } },
          },
          workspace: { workspaceFolders: true, configuration: true, symbol: {} },
        },
        initializationOptions: this.server.initializationOptions || {},
      }, this.timeoutMs * 3);
      conn.notify('initialized', {});
      this.ready = true;
      return this;
    })();
    try { return await this.startPromise; } catch (e) { this.stop(); throw e; }
    finally { this.startPromise = null; }
  }
  _uri(file) {
    const p = normalizeFsPath(file);
    return p.startsWith('/') ? 'file://' + encodeURI(p).replace(/#/g, '%23') : 'file:///' + encodeURI(p).replace(/#/g, '%23');
  }
  _fileFromUri(uri) {
    try {
      let s = decodeURIComponent(String(uri || '').replace(/^file:\/\//i, ''));
      if (/^\/[A-Za-z]:/.test(s)) s = s.slice(1);
      return normalizeFsPath(s);
    } catch { return ''; }
  }
  _mapDiagnostic(uri, d) {
    const range = d.range || {};
    const sev = SEVERITY_NAME[Number(d.severity)] || 'error';
    const msg = typeof d.message === 'string' ? d.message : (d.message && typeof d.message === 'object' ? JSON.stringify(d.message) : String(d.message || ''));
    return {
      file: this._fileFromUri(uri), line: (range.start && range.start.line != null ? range.start.line + 1 : 1),
      column: (range.start && range.start.character != null ? range.start.character + 1 : 1),
      endLine: range.end && range.end.line != null ? range.end.line + 1 : undefined,
      endColumn: range.end && range.end.character != null ? range.end.character + 1 : undefined,
      severity: sev, source: d.source ? String(d.source) : this.server.id, code: d.code != null ? d.code : null, message: msg.slice(0, 1000),
    };
  }
  async openDocument(file, text) {
    const uri = this._uri(file);
    const prev = this.opened.get(uri);
    const version = prev ? prev.version + 1 : 1;
    this.opened.set(uri, { version, text });
    const langId = languageOf(file);
    if (!prev) {
      this.conn.notify('textDocument/didOpen', { textDocument: { uri, languageId: langId, version, text } });
    } else {
      this.conn.notify('textDocument/didChange', { textDocument: { uri, version }, contentChanges: [{ text }] });
    }
    return uri;
  }
  async pullDiagnostics(file, text) {
    const uri = await this.openDocument(file, text);
    this.conn.notify('textDocument/didSave', { textDocument: { uri } });
    const ready = this.diagnostics.get(uri) || null;
    // Ждём нового publishDiagnostics после didOpen/didChange, но не дольше diagnosticsWaitMs
    if (ready && this.opened.get(uri) && this.opened.get(uri).version === 1) {
      // didOpen мог уже дать диагностику синхронно/быстро; подождём короткое окно обновления
    }
    return await new Promise((resolve) => {
      const waiters = this.diagWaiters.get(uri) || [];
      let done = false;
      const finish = (arr) => { if (done) return; done = true; clearTimeout(timer); resolve(arr || this.diagnostics.get(uri) || []); };
      const timer = setTimeout(() => finish(this.diagnostics.get(uri) || []), 700);
      waiters.push(finish);
      this.diagWaiters.set(uri, waiters);
    });
  }
  async hover(file, text, line, character) {
    const uri = await this.openDocument(file, text);
    const r = await this.conn.request('textDocument/hover', { textDocument: { uri }, position: { line: Math.max(0, line - 1), character: Math.max(0, character - 1) } }, this.timeoutMs);
    if (!r) return null;
    const c = r.contents;
    if (typeof c === 'string') return c;
    if (c && typeof c === 'object' && !Array.isArray(c)) return c.value || JSON.stringify(c);
    if (Array.isArray(c)) return c.map((x) => (typeof x === 'string' ? x : (x && x.value) || '')).filter(Boolean).join('\n');
    return JSON.stringify(r);
  }
  async locations(method, file, text, line, character) {
    const uri = await this.openDocument(file, text);
    const r = await this.conn.request(method, { textDocument: { uri }, position: { line: Math.max(0, line - 1), character: Math.max(0, character - 1) }, ...(method === 'textDocument/references' ? { context: { includeDeclaration: true } } : {}) }, this.timeoutMs);
    const arr = Array.isArray(r) ? r : (r ? [r] : []);
    return arr.map((loc) => {
      const l = loc && (loc.targetUri ? loc.targetUri : loc.uri);
      const range = loc && (loc.targetRange || loc.range || loc.targetSelectionRange);
      return {
        file: this._fileFromUri(l),
        line: range && range.start ? range.start.line + 1 : 1,
        column: range && range.start ? range.start.character + 1 : 1,
      };
    }).filter((x) => x.file);
  }
  async documentSymbols(file, text) {
    const uri = await this.openDocument(file, text);
    const r = await this.conn.request('textDocument/documentSymbol', { textDocument: { uri } }, this.timeoutMs);
    const out = [];
    const walk = (list, container) => {
      for (const s of Array.isArray(list) ? list : []) {
        const range = s.selectionRange || s.range || s.location && s.location.range || {};
        const name = s.name || (s.text || '');
        if (name) out.push({ name, kind: this._symbolKind(s.kind), line: range.start ? range.start.line + 1 : 1, character: range.start ? range.start.character + 1 : 1, ...(container ? { containerName: container } : {}) });
        if (Array.isArray(s.children)) walk(s.children, name || container);
      }
    };
    walk(r);
    return out;
  }
  _symbolKind(k) {
    const map = { 1: 'file', 2: 'module', 3: 'namespace', 4: 'package', 5: 'class', 6: 'method', 7: 'property', 8: 'field', 9: 'constructor', 10: 'enum', 11: 'interface', 12: 'function', 13: 'variable', 14: 'constant', 15: 'string', 16: 'number', 17: 'boolean', 18: 'array', 19: 'object', 20: 'key', 21: 'null', 22: 'enumMember', 23: 'struct', 24: 'event', 25: 'operator', 26: 'typeParameter' };
    return map[Number(k)] || 'symbol';
  }
  async rename(file, text, line, character, newName) {
    const uri = await this.openDocument(file, text);
    const r = await this.conn.request('textDocument/rename', { textDocument: { uri }, position: { line: Math.max(0, line - 1), character: Math.max(0, character - 1) }, newName: String(newName || '') }, this.timeoutMs);
    const changes = [];
    const add = (u, edits) => {
      const f = this._fileFromUri(u);
      for (const e of Array.isArray(edits) ? edits : []) {
        changes.push({
          file: f, line: e.range && e.range.start ? e.range.start.line + 1 : 1, column: e.range && e.range.start ? e.range.start.character + 1 : 1,
          endLine: e.range && e.range.end ? e.range.end.line + 1 : undefined, endColumn: e.range && e.range.end ? e.range.end.character + 1 : undefined,
          newText: String(e.newText || ''),
        });
      }
    };
    if (r && r.changes && typeof r.changes === 'object') for (const [u, edits] of Object.entries(r.changes)) add(u, edits);
    if (r && Array.isArray(r.documentChanges)) for (const dc of r.documentChanges) { if (dc && dc.textDocument && dc.textDocument.uri) add(dc.textDocument.uri, dc.edits); }
    return changes;
  }
  async formatText(file, text, options = {}) {
    const uri = await this.openDocument(file, text);
    const r = await this.conn.request('textDocument/formatting', {
      textDocument: { uri },
      options: { tabSize: Number(options.tabSize) || 2, insertSpaces: options.insertSpaces !== false },
    }, this.timeoutMs);
    if (!Array.isArray(r) || !r.length) return String(text);
    const full = String(text);
    const lineStarts = [0];
    for (let i = 0; i < full.length; i++) if (full[i] === '\n') lineStarts.push(i + 1);
    const offsetOf = (pos) => {
      const ln = Math.max(0, Math.min(lineStarts.length - 1, Number(pos && pos.line) || 0));
      return lineStarts[ln] + Math.max(0, Number(pos && pos.character) || 0);
    };
    const edits = r.map((e) => ({
      start: offsetOf(e.range && e.range.start), end: offsetOf(e.range && e.range.end), newText: String(e.newText || ''),
    })).sort((a, b) => b.start - a.start);
    let out = full;
    for (const e of edits) out = out.slice(0, e.start) + e.newText + out.slice(Math.max(e.start, e.end));
    return out;
  }
  stop() {
    if (this.conn) { try { this.conn.notify('exit', null); } catch { /* */ } this.conn._onClose(new Error('stop')); }
    if (this.child) { try { this.child.kill(); } catch { /* */ } }
    this.child = null; this.conn = null; this.ready = false; this.startPromise = null;
  }
}

class LspManager {
  constructor({ getConfig = () => ({}), getRoot = () => process.cwd(), requestTimeoutMs = null } = {}) {
    this.getConfig = getConfig;
    this.getRoot = getRoot;
    this.requestTimeoutMs = requestTimeoutMs;
    this.clients = new Map(); // key -> LspClient (промис/объект)
    this._lastErrors = new Map();
  }
  config() { return normalizeLspConfig(this.getConfig()); }
  _allServers() {
    const cfg = this.config();
    const list = cfg.servers.filter((s) => s.enabled !== false).map((s) => ({ ...s }));
    if (cfg.autoDetect) {
      for (const p of DEFAULT_SERVERS) {
        if (!list.some((s) => s.id === p.id)) list.push({ ...p, enabled: true, auto: true });
      }
    }
    return list;
  }
  listServers() {
    const cfg = this.config();
    return this._allServers().map((s) => ({ id: s.id, language: s.language, langs: s.langs || [], command: s.command, args: s.args || [], auto: !!s.auto, available: commandExists(s.command) }));
  }
  availableFormatters() {
    return FORMATTERS.map((f) => ({ id: f.id, cmd: f.cmd, langs: f.langs.slice(), available: commandExists(f.cmd) }));
  }
  _clientKey(server, root) { return server.id + '|' + server.command + '|' + root; }
  async getClient(file, root) {
    const cfg = this.config();
    if (!cfg.enabled) return null;
    const lang = languageOf(file);
    const servers = this._allServers().filter((s) => (s.langs && s.langs.includes(lang)) || s.language === lang);
    if (!servers.length) return null;
    const wsRoot = root || this.getRoot() || process.cwd();
    for (const s of servers) {
      if (!commandExists(s.command)) continue;
      const key = this._clientKey(s, wsRoot);
      let entry = this.clients.get(key);
      if (!entry) {
        const client = new LspClient({ server: s, root: wsRoot, timeoutMs: this.requestTimeoutMs || cfg.timeoutMs });
        entry = { client, startPromise: null };
        this.clients.set(key, entry);
      }
      try {
        if (!entry.client.ready) {
          if (!entry.startPromise) entry.startPromise = entry.client.start();
          await entry.startPromise;
          entry.startPromise = null;
        }
        this._lastErrors.delete(key);
        return entry.client;
      } catch (e) {
        this._lastErrors.set(key, e.message || String(e));
        entry.startPromise = null;
        try { entry.client.stop(); } catch { /* */ }
        this.clients.delete(key);
      }
    }
    return null;
  }
  async withClient(file, root, fn) {
    const client = await this.getClient(file, root);
    if (!client) return { usedLsp: false, result: null };
    try { return { usedLsp: true, result: await fn(client) }; }
    catch (e) { return { usedLsp: false, result: null, error: e.message || String(e) }; }
  }
  _readFile(file) {
    const p = path.resolve(file);
    if (!fs.existsSync(p)) throw new Error('Файл не найден: ' + file);
    return fs.readFileSync(p, 'utf8');
  }
  async diagnostics(file, { text = null, root = null } = {}) {
    const cfg = this.config();
    const content = text != null ? String(text) : this._readFile(file);
    const rootDir = root || this.getRoot();
    const viaLsp = await this.withClient(file, rootDir, (c) => c.pullDiagnostics(file, content));
    let items = viaLsp.usedLsp && Array.isArray(viaLsp.result) ? viaLsp.result : null;
    if (!items) items = staticDiagnostics(file, content, { maxDiagnostics: cfg.maxDiagnostics }).map((d) => ({ ...d }));
    if (items.length > cfg.maxDiagnostics) items = items.slice(0, cfg.maxDiagnostics);
    return { file: normalizeFsPath(file), language: languageOf(file), diagnostics: items, source: viaLsp.usedLsp ? 'lsp' : 'static', count: items.length, error: viaLsp.error || null };
  }
  async hover(file, { line = 1, character = 1, offset = null, text = null, root = null } = {}) {
    const content = text != null ? String(text) : this._readFile(file);
    const pos = resolvePosition(content, { line, character, offset });
    const viaLsp = await this.withClient(file, root || this.getRoot(), (c) => c.hover(file, content, pos.line, pos.character));
    if (viaLsp.usedLsp && viaLsp.result) return { file: normalizeFsPath(file), line: pos.line, character: pos.character, hover: viaLsp.result, source: 'lsp' };
    // Fallback: слово под курсором и строка
    const lines = content.split(/\r?\n/);
    const lineText = lines[pos.line - 1] || '';
    const word = wordAtPosition(lineText, pos.character);
    const syms = extractSymbols(file, content).filter((s) => s.name === word);
    return {
      file: normalizeFsPath(file), line: pos.line, character: pos.character, word, source: 'fallback',
      hover: word ? `Символ «${word}»${syms.length ? ` определён в строке ${syms[0].line} (${syms[0].kind})` : ''}.` : '',
      lineText: lineText.slice(0, 300),
    };
  }
  async definition(file, { line = 1, character = 1, offset = null, text = null, root = null } = {}) {
    const content = text != null ? String(text) : this._readFile(file);
    const pos = resolvePosition(content, { line, character, offset });
    const viaLsp = await this.withClient(file, root || this.getRoot(), (c) => c.locations('textDocument/definition', file, content, pos.line, pos.character));
    if (viaLsp.usedLsp) return { file: normalizeFsPath(file), locations: viaLsp.result || [], source: 'lsp' };
    // Fallback: поиск определения символа по текущему workspace (ограниченно)
    const lines = content.split(/\r?\n/);
    const lt = lines[pos.line - 1] || '';
    const word = wordAtPosition(lt, pos.character);
    const locations = [];
    if (word) {
      const syms = extractSymbols(file, content).filter((s) => s.name === word);
      for (const s of syms) locations.push({ file: normalizeFsPath(file), line: s.line, column: s.character });
    }
    return { file: normalizeFsPath(file), word, locations, source: 'fallback' };
  }
  async references(file, { line = 1, character = 1, offset = null, text = null, root = null } = {}) {
    const content = text != null ? String(text) : this._readFile(file);
    const pos = resolvePosition(content, { line, character, offset });
    const viaLsp = await this.withClient(file, root || this.getRoot(), (c) => c.locations('textDocument/references', file, content, pos.line, pos.character));
    if (viaLsp.usedLsp) return { file: normalizeFsPath(file), locations: viaLsp.result || [], source: 'lsp' };
    const lines = content.split(/\r?\n/);
    const lt = lines[pos.line - 1] || '';
    const word = wordAtPosition(lt, pos.character);
    const locations = [];
    if (word) {
      const re = new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'g');
      lines.forEach((l, i) => { let m; while ((m = re.exec(l))) locations.push({ file: normalizeFsPath(file), line: i + 1, column: m.index + 1 }); });
    }
    return { file: normalizeFsPath(file), word, locations: locations.slice(0, 500), source: 'fallback' };
  }
  async symbols(file, { text = null, root = null } = {}) {
    const content = text != null ? String(text) : this._readFile(file);
    const viaLsp = await this.withClient(file, root || this.getRoot(), (c) => c.documentSymbols(file, content));
    if (viaLsp.usedLsp && Array.isArray(viaLsp.result) && viaLsp.result.length) return { file: normalizeFsPath(file), symbols: viaLsp.result, source: 'lsp' };
    return { file: normalizeFsPath(file), symbols: extractSymbols(file, content), source: 'fallback' };
  }
  async rename(file, { line = 1, character = 1, offset = null, newName = '', text = null, root = null } = {}) {
    if (!String(newName || '').trim()) throw new Error('Укажи новое имя (newName)');
    const content = text != null ? String(text) : this._readFile(file);
    const pos = resolvePosition(content, { line, character, offset });
    const viaLsp = await this.withClient(file, root || this.getRoot(), (c) => c.rename(file, content, pos.line, pos.character, newName));
    if (viaLsp.usedLsp) return { file: normalizeFsPath(file), changes: viaLsp.result || [], source: 'lsp', applied: false };
    // Fallback: переименовать слово под курсором в пределах файла
    const lines = content.split(/\r?\n/);
    const lt = lines[pos.line - 1] || '';
    const word = wordAtPosition(lt, pos.character);
    if (!word) return { file: normalizeFsPath(file), word: '', changes: [], source: 'fallback', applied: false };
    const re = new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'g');
    const changes = [];
    lines.forEach((l, i) => { let mm; while ((mm = re.exec(l))) changes.push({ file: normalizeFsPath(file), line: i + 1, column: mm.index + 1, endLine: i + 1, endColumn: mm.index + 1 + word.length, newText: String(newName) }); });
    return { file: normalizeFsPath(file), word, changes, source: 'fallback', applied: false };
  }
  async format(file, { text = null, root = null, write = false, tabSize = 2, insertSpaces = true } = {}) {
    const content = text != null ? String(text) : this._readFile(file);
    const viaLsp = await this.withClient(file, root || this.getRoot(), (c) => c.formatText(file, content, { tabSize, insertSpaces }));
    let formatted = null;
    let formatter = 'basic';
    if (viaLsp.usedLsp && typeof viaLsp.result === 'string' && viaLsp.result.length) {
      formatted = viaLsp.result; formatter = 'lsp';
    } else {
      const ext = runExternalFormatter(file, content, { timeoutMs: Math.max(2000, this.config().timeoutMs) });
      if (ext) { formatted = ext.text; formatter = ext.formatter; }
      else { formatted = basicFormatText(file, content); formatter = 'basic'; }
    }
    const changed = formatted !== content;
    if (write && text == null && changed) fs.writeFileSync(path.resolve(file), formatted, 'utf8');
    return { file: normalizeFsPath(file), formatter, formatted, changed, written: !!(write && text == null && changed), source: viaLsp.usedLsp ? 'lsp' : (formatter === 'basic' ? 'builtin' : 'external') };
  }
  status() {
    const cfg = this.config();
    return {
      enabled: cfg.enabled,
      autoDetect: cfg.autoDetect,
      timeoutMs: cfg.timeoutMs,
      servers: this.listServers(),
      formatters: this.availableFormatters(),
      activeClients: [...this.clients.entries()].map(([key, v]) => ({ key, ready: !!(v && v.client && v.client.ready) })),
      errors: Object.fromEntries(this._lastErrors),
    };
  }
  dispose() {
    for (const entry of this.clients.values()) { try { entry.client.stop(); } catch { /* */ } }
    this.clients.clear();
  }
}

module.exports = {
  LspManager, LspClient, LspConnection, DEFAULT_LSP_CONFIG, DEFAULT_SERVERS, FORMATTERS,
  normalizeLspConfig, languageOf, commandExists, resolvePosition, wordAtPosition, staticDiagnostics, extractSymbols,
  basicFormatText, runExternalFormatter,
};
