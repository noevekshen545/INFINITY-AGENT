'use strict';
// TriggerManager: локальные триггеры INFINITY-AGENT (data/triggers.json).
// Типы: webhook, file_change, git_commit, command_result, test_result, build_result.
// Состояние срабатываний хранится отдельно (data/triggers-state.json) и пишется с троттлингом.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const TRIGGER_TYPES = ['webhook', 'file_change', 'git_commit', 'command_result', 'test_result', 'build_result'];
const ACTION_TYPES = ['prompt', 'command', 'webhook'];
const KINDS = ['test', 'build', 'any'];
const IGNORED_SEGMENTS = new Set(['data', 'node_modules', '.git', 'dist', 'build']);
const FILE_DEBOUNCE_MS = 400;
const STATE_THROTTLE_MS = 1000;

const TEST_COMMAND_RE = /(?:^|[\s;&|])(?:npm|yarn|pnpm|bun)\s+(?:run\s+)?test(?::[\w:-]+)?\b|\b(?:jest|vitest|mocha|jasmine|karma|ava|pytest|py\.test|unittest|nose|rspec|phpunit|playwright|cypress)\b|\b(?:cargo|go|dotnet|mix|zig|node|deno)\s+(?:--)?test\b|\b(?:npx|bunx)\s+(?:jest|vitest|mocha|playwright|cypress)\b|(?:^|[\s;&|/\\])test(?:\s|$)/i;

const BUILD_COMMAND_RE = /(?:^|[\s;&|])(?:npm|yarn|pnpm|bun)\s+(?:run\s+)?build(?::[\w:-]+)?\b|\b(?:webpack|rollup|esbuild|tsc|make|cmake|gradle|mvn|maven|parcel|turbo|nx|vite\s+build|next\s+build|nuxt\s+build|cargo\s+build|go\s+build|dotnet\s+build|docker\s+build|zig\s+build|compile)\b|(?:^|[\s;&|/\\])build(?:\s|$)/i;

function randomHex(bytes) {
  return crypto.randomBytes(bytes).toString('hex');
}

function truncate(text, max) {
  const s = String(text === undefined || text === null ? '' : text);
  return s.length > max ? s.slice(0, max) : s;
}

function normalizeRel(p) {
  let s = String(p === undefined || p === null ? '' : p).replace(/\\/g, '/');
  while (s.startsWith('./')) s = s.slice(2);
  return s;
}

function normalizeSubdir(p) {
  return normalizeRel(p).replace(/^\/+/, '').replace(/\/+$/, '');
}

function globToRegExp(pattern, { pathMode = true } = {}) {
  let p = String(pattern);
  if (pathMode) p = normalizeRel(p);
  const esc = p
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp('^' + esc + '$', 'i');
}

function globMatch(pattern, value, { pathMode = true } = {}) {
  if (pattern === undefined || pattern === null) return true;
  if (pattern instanceof RegExp) {
    try {
      pattern.lastIndex = 0;
      return pattern.test(String(value === undefined || value === null ? '' : value));
    } catch {
      return false;
    }
  }
  let p = String(pattern);
  if (!p) return true;
  if (value === undefined || value === null) return false;
  let v = String(value);
  if (pathMode) {
    p = normalizeRel(p);
    v = normalizeRel(v);
  }
  return globToRegExp(p, { pathMode: false }).test(v);
}

// pattern для file_change: glob при наличии * или ?, иначе подстрока (без учёта регистра).
function matchFilePattern(pattern, relPath) {
  if (pattern === undefined || pattern === null || pattern === '') return true;
  const p = normalizeRel(pattern);
  const v = normalizeRel(relPath);
  if (/[*?]/.test(p)) return globToRegExp(p, { pathMode: true }).test(v);
  return v.toLowerCase().includes(p.toLowerCase());
}

function isIgnoredPath(relPath) {
  const rel = normalizeRel(relPath);
  if (!rel) return false;
  return rel.split('/').some((seg) => IGNORED_SEGMENTS.has(seg.toLowerCase()));
}

function fileTriggerMatches(trigger, relPath) {
  const rel = normalizeRel(relPath);
  if (trigger.path) {
    const sub = normalizeSubdir(trigger.path).toLowerCase();
    if (sub && sub !== '.' && sub !== '*') {
      const r = rel.toLowerCase();
      if (!(r === sub || r.startsWith(sub + '/'))) return false;
    }
  }
  if (trigger.pattern && !matchFilePattern(trigger.pattern, rel)) return false;
  return true;
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a === undefined || a === null ? '' : a), 'utf8');
  const bb = Buffer.from(String(b === undefined || b === null ? '' : b), 'utf8');
  if (!ba.length || ba.length !== bb.length) return false;
  try {
    return crypto.timingSafeEqual(ba, bb);
  } catch {
    return false;
  }
}

function commandString(cmd) {
  if (cmd === undefined || cmd === null) return '';
  if (Array.isArray(cmd)) return cmd.map((x) => String(x)).join(' ');
  return String(cmd);
}

// match для command_result/test_result/build_result: RegExp, строка-regex (/.../flags или обычный regex) или подстрока.
function matchCommandPattern(pattern, command) {
  if (pattern === undefined || pattern === null || pattern === '') return true;
  const cmd = commandString(command);
  if (pattern instanceof RegExp) {
    try {
      pattern.lastIndex = 0;
      return pattern.test(cmd);
    } catch {
      return false;
    }
  }
  const p = String(pattern);
  const m = p.match(/^\/(.+)\/([a-z]*)$/i);
  if (m) {
    try {
      const flags = (m[2].includes('i') ? m[2] : m[2] + 'i').replace(/[^gimsuy]/g, '');
      return new RegExp(m[1], flags).test(cmd);
    } catch { /* fall through */ }
  }
  try {
    return new RegExp(p, 'i').test(cmd);
  } catch {
    return cmd.toLowerCase().includes(p.toLowerCase());
  }
}

function isPayloadSuccess(p) {
  if (!p || typeof p !== 'object') return true;
  const code = p.exit_code !== undefined ? p.exit_code : (p.exitCode !== undefined ? p.exitCode : p.code);
  if (code !== undefined && code !== null) return Number(code) === 0;
  if (p.ok !== undefined) return !!p.ok;
  if (p.success !== undefined) return !!p.success;
  if (p.passed !== undefined) return !!p.passed;
  return true;
}

function normalizeCommandPayload(payload) {
  let p;
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) p = { ...payload };
  else if (payload === undefined || payload === null) p = {};
  else p = { command: commandString(payload) };
  if (p.exit_code === undefined) {
    if (p.exitCode !== undefined) p.exit_code = p.exitCode;
    else if (p.code !== undefined) p.exit_code = p.code;
  }
  if (p.command === undefined) {
    if (p.cmd !== undefined) p.command = p.cmd;
    else if (p.commandLine !== undefined) p.command = p.commandLine;
  }
  return p;
}

function defaultTriggerName(type) {
  return `${type} trigger`;
}

function defaultKind(type) {
  if (type === 'test_result') return 'test';
  if (type === 'build_result') return 'build';
  return 'any';
}

function normalizeAction(a) {
  if (!a || typeof a !== 'object' || Array.isArray(a)) throw new Error('action должен быть объектом');
  const type = String(a.type || '').trim().toLowerCase();
  if (!ACTION_TYPES.includes(type)) {
    throw new Error("action.type должен быть 'prompt', 'command' или 'webhook'");
  }
  const act = { type };
  for (const k of ['prompt', 'command', 'url', 'sessionId', 'workspace']) {
    if (a[k] !== undefined && a[k] !== null && a[k] !== '') act[k] = a[k];
  }
  return act;
}

function gitHeadInfo(ws) {
  const run = (args) => {
    try {
      const r = spawnSync('git', args, {
        cwd: ws,
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      if (!r || r.error || r.status !== 0) return '';
      return String(r.stdout || '').trim();
    } catch {
      return '';
    }
  };
  const hash = run(['rev-parse', 'HEAD']);
  if (!hash) return null;
  const subject = run(['log', '-1', '--pretty=%s']);
  return { hash, subject };
}

class TriggerManager {
  constructor({ root, dataDir = null, getWorkspace = null, onFire = null, logger = console, watchImpl = null, intervalMs = 15000 } = {}) {
    this.root = root ? path.resolve(String(root)) : process.cwd();
    this.dataDir = dataDir ? path.resolve(String(dataDir)) : path.join(this.root, 'data');
    this.file = path.join(this.dataDir, 'triggers.json');
    this.stateFile = path.join(this.dataDir, 'triggers-state.json');
    this.getWorkspace = typeof getWorkspace === 'function' ? getWorkspace : null;
    this.onFire = typeof onFire === 'function' ? onFire : null;
    this.logger = logger || null;
    this.watchImpl = typeof watchImpl === 'function' ? watchImpl : fs.watch;
    const iv = Number(intervalMs);
    this.intervalMs = Number.isFinite(iv) && iv > 0 ? iv : 15000;

    this.triggers = [];
    this.state = {};
    this._running = false;
    this._workspace = null;
    this._watcher = null;
    this._watchTimer = null;
    this._pendingEvents = new Map();
    this._gitTimer = null;
    this._gitHash = null;
    this._gitSubject = null;
    this._gitWs = null;
    this._pollingGit = false;
    this._stateDirty = false;
    this._stateTimer = null;
    this._lastStateWrite = 0;
    this._stateWriteChain = Promise.resolve();
  }

  _log(level, ...args) {
    const l = this.logger;
    if (!l) return;
    const fn = typeof l[level] === 'function' ? l[level] : (typeof l.log === 'function' ? l.log : null);
    if (!fn) return;
    try { fn.apply(l, args); } catch { /* ignore */ }
  }

  _normalizeLoaded(t) {
    const out = { ...t };
    out.type = String(out.type);
    out.name = String(out.name || defaultTriggerName(out.type));
    out.enabled = out.enabled !== false;
    out.createdAt = out.createdAt || Date.now();
    if (out.type === 'webhook') {
      if (!out.token) out.token = randomHex(16);
      else out.token = String(out.token);
    } else if (out.type === 'command_result' || out.type === 'test_result' || out.type === 'build_result') {
      out.successOnly = !!out.successOnly;
      if (!KINDS.includes(out.kind)) out.kind = defaultKind(out.type);
      if (out.match instanceof RegExp) out.match = `/${out.match.source}/${out.match.flags}`;
      if (out.match === null || out.match === '') delete out.match;
      else if (out.match !== undefined) out.match = String(out.match);
    } else if (out.type === 'file_change') {
      if (out.pattern === null || out.pattern === '') delete out.pattern;
      else if (out.pattern !== undefined) out.pattern = String(out.pattern);
      if (out.path === null || out.path === '') delete out.path;
      else if (out.path !== undefined) out.path = normalizeSubdir(out.path);
    }
    if (out.action) {
      try {
        out.action = normalizeAction(out.action);
      } catch {
        delete out.action;
      }
    } else {
      delete out.action;
    }
    return out;
  }

  async init() {
    try {
      await fsp.mkdir(this.dataDir, { recursive: true });
    } catch { /* ignore */ }
    try {
      const raw = await fsp.readFile(this.file, 'utf8');
      const parsed = JSON.parse(raw);
      const arr = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.triggers) ? parsed.triggers : []);
      this.triggers = arr
        .filter((t) => t && typeof t === 'object' && t.id && TRIGGER_TYPES.includes(t.type))
        .map((t) => this._normalizeLoaded(t));
    } catch {
      if (!Array.isArray(this.triggers)) this.triggers = [];
    }
    try {
      const rawState = await fsp.readFile(this.stateFile, 'utf8');
      const parsedState = JSON.parse(rawState);
      if (parsedState && typeof parsedState === 'object' && !Array.isArray(parsedState)) {
        const map = (parsedState.state && typeof parsedState.state === 'object' && !Array.isArray(parsedState.state))
          ? parsedState.state
          : parsedState;
        const state = {};
        for (const [id, v] of Object.entries(map)) {
          if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
          if (v.fireCount === undefined && v.lastFiredAt === undefined && v.lastEvent === undefined && v.lastError === undefined) continue;
          state[id] = {
            lastFiredAt: v.lastFiredAt || null,
            lastEvent: v.lastEvent || null,
            lastError: v.lastError || null,
            fireCount: Number(v.fireCount) || 0,
          };
        }
        this.state = state;
      } else {
        this.state = {};
      }
    } catch {
      if (!this.state || typeof this.state !== 'object') this.state = {};
    }
    return this;
  }

  _view(t) {
    const st = this.state[t.id] || null;
    const view = {
      ...t,
      action: t.action ? { ...t.action } : null,
      lastFiredAt: st && st.lastFiredAt ? st.lastFiredAt : null,
      lastEvent: st ? (st.lastEvent || null) : null,
      lastError: st ? (st.lastError || null) : null,
      fireCount: st && st.fireCount ? st.fireCount : 0,
    };
    if (t.type === 'webhook') view.hasToken = !!t.token;
    return view;
  }

  list() {
    return this.triggers.map((t) => this._view(t));
  }

  get(id) {
    const t = this.triggers.find((x) => x.id === id);
    return t ? this._view(t) : null;
  }

  async save() {
    await fsp.mkdir(this.dataDir, { recursive: true });
    await fsp.writeFile(this.file, JSON.stringify({ triggers: this.triggers }, null, 2), 'utf8');
  }

  _writeState() {
    const data = JSON.stringify(this.state, null, 2);
    const dir = this.dataDir;
    const file = this.stateFile;
    const run = async () => {
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(file, data, 'utf8');
    };
    this._stateWriteChain = this._stateWriteChain.catch(() => {}).then(run);
    return this._stateWriteChain;
  }

  // Первое срабатывание пишет state сразу, последующие в пределах окна — одним отложенным write.
  _persistStateThrottled() {
    this._stateDirty = true;
    const now = Date.now();
    if (!this._stateTimer && (now - this._lastStateWrite) >= STATE_THROTTLE_MS) {
      this._lastStateWrite = now;
      this._stateDirty = false;
      return this._writeState();
    }
    if (!this._stateTimer) {
      const wait = Math.max(20, STATE_THROTTLE_MS - (now - this._lastStateWrite));
      this._stateTimer = setTimeout(() => {
        this._stateTimer = null;
        if (!this._stateDirty) return;
        this._lastStateWrite = Date.now();
        this._stateDirty = false;
        this._writeState().catch((err) => {
          this._log('warn', '[triggers] state save error:', err && err.message ? err.message : err);
        });
      }, wait);
      if (typeof this._stateTimer.unref === 'function') this._stateTimer.unref();
    }
    return null;
  }

  _applyFields(t, input, isNew) {
    if (t.type === 'webhook') {
      if (isNew || !t.token) {
        const given = typeof input.token === 'string' ? input.token.trim() : '';
        t.token = given || randomHex(16);
      }
    } else if (t.type === 'file_change') {
      if (input.pattern !== undefined) {
        const v = input.pattern === null ? '' : String(input.pattern).trim();
        if (v) t.pattern = v; else delete t.pattern;
      }
      if (input.path !== undefined) {
        const v = input.path === null ? '' : normalizeSubdir(input.path);
        if (v) t.path = v; else delete t.path;
      }
    } else if (t.type === 'git_commit') {
      // нет дополнительных полей
    } else {
      if (input.match !== undefined) {
        if (input.match === null || input.match === '') delete t.match;
        else if (input.match instanceof RegExp) t.match = `/${input.match.source}/${input.match.flags || ''}`;
        else {
          const v = String(input.match).trim();
          if (v) t.match = v; else delete t.match;
        }
      }
      if (input.successOnly !== undefined) t.successOnly = !!input.successOnly;
      else if (isNew) t.successOnly = false;
      if (input.kind !== undefined && input.kind !== null && input.kind !== '') {
        const k = String(input.kind).trim().toLowerCase();
        if (!KINDS.includes(k)) throw new Error("kind должен быть 'test', 'build' или 'any'");
        t.kind = k;
      } else if (isNew) {
        t.kind = defaultKind(t.type);
      } else if (input.kind === null || input.kind === '') {
        t.kind = defaultKind(t.type);
      }
    }
    if (input.action !== undefined) {
      if (input.action === null) delete t.action;
      else t.action = normalizeAction(input.action);
    }
  }

  async add(input = {}) {
    if (!input || typeof input !== 'object') throw new Error('add: ожидается объект триггера');
    const type = String(input.type || '').trim().toLowerCase();
    if (!TRIGGER_TYPES.includes(type)) {
      throw new Error(`неизвестный тип триггера: ${type || '(пусто)'}; допустимо: ${TRIGGER_TYPES.join(', ')}`);
    }
    const trig = {
      id: 'trg-' + randomHex(6),
      name: String(input.name || '').trim().slice(0, 120) || defaultTriggerName(type),
      type,
      enabled: input.enabled !== false,
      createdAt: Date.now(),
    };
    this._applyFields(trig, input, true);
    this.triggers.push(trig);
    await this.save();
    return this._view(trig);
  }

  async update(id, patch = {}) {
    const idx = this.triggers.findIndex((t) => t.id === id);
    if (idx < 0) throw new Error('триггер не найден');
    const p = (patch && typeof patch === 'object') ? patch : {};
    const draft = JSON.parse(JSON.stringify(this.triggers[idx]));
    let typeChanged = false;
    if (p.type !== undefined) {
      const nt = String(p.type || '').trim().toLowerCase();
      if (!TRIGGER_TYPES.includes(nt)) {
        throw new Error(`неизвестный тип триггера: ${nt || '(пусто)'}; допустимо: ${TRIGGER_TYPES.join(', ')}`);
      }
      if (nt !== draft.type) {
        for (const k of ['token', 'pattern', 'path', 'match', 'successOnly', 'kind']) delete draft[k];
        draft.type = nt;
        typeChanged = true;
      }
    }
    if (p.name !== undefined) draft.name = String(p.name || '').trim().slice(0, 120) || draft.name;
    if (p.enabled !== undefined) draft.enabled = !!p.enabled;
    this._applyFields(draft, p, typeChanged);
    this.triggers[idx] = draft;
    await this.save();
    return this._view(draft);
  }

  async remove(id) {
    const idx = this.triggers.findIndex((t) => t.id === id);
    if (idx < 0) throw new Error('триггер не найден');
    const [removed] = this.triggers.splice(idx, 1);
    const view = this._view(removed);
    delete this.state[id];
    await this.save();
    const pending = this._persistStateThrottled();
    if (pending) {
      try { await pending; } catch { /* ignore */ }
    }
    return view;
  }

  async _resolveWorkspace() {
    let ws = this.root;
    if (this.getWorkspace) {
      try {
        const v = await this.getWorkspace();
        if (v) ws = path.resolve(String(v));
      } catch { /* root */ }
    }
    return ws;
  }

  _startFileWatcher(ws) {
    if (this._watcher) return;
    const onChange = (eventType, filename) => this._onFsEvent(eventType, filename);
    let watcher = null;
    try {
      watcher = this.watchImpl(ws, { recursive: true }, onChange);
    } catch (err) {
      const code = err && err.code;
      const canFallback = code === 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM' || code === 'ERR_INVALID_ARG_VALUE' || err instanceof TypeError;
      if (canFallback) {
        try {
          watcher = this.watchImpl(ws, onChange);
        } catch (err2) {
          this._log('warn', '[triggers] fs.watch недоступен, file_change работает только через emit():', (err2 && err2.message) || String(err2));
          return;
        }
      } else {
        this._log('warn', '[triggers] fs.watch недоступен, file_change работает только через emit():', (err && err.message) || String(err));
        return;
      }
    }
    if (!watcher) return;
    if (typeof watcher.on === 'function') {
      watcher.on('error', (err) => {
        this._log('warn', '[triggers] watcher error:', err && err.message ? err.message : err);
        try { if (typeof watcher.close === 'function') watcher.close(); } catch { /* ignore */ }
        if (this._watcher === watcher) this._watcher = null;
      });
    }
    this._watcher = watcher;
  }

  _onFsEvent(eventType, filename) {
    if (!this._running) return;
    if (filename === null || filename === undefined) return;
    const name = Buffer.isBuffer(filename) ? filename.toString('utf8') : String(filename);
    const rel = normalizeRel(name);
    if (!rel) return;
    if (isIgnoredPath(rel)) return;
    this._pendingEvents.set(rel, eventType ? String(eventType) : 'change');
    if (this._watchTimer) clearTimeout(this._watchTimer);
    this._watchTimer = setTimeout(() => {
      this._watchTimer = null;
      this._flushFsEvents();
    }, FILE_DEBOUNCE_MS);
  }

  async _flushFsEvents() {
    if (!this._running || this._pendingEvents.size === 0) return;
    const batch = Array.from(this._pendingEvents.entries());
    this._pendingEvents.clear();
    const ws = this._workspace || this.root;
    for (const [rel, ev] of batch) {
      try {
        await this.emit('file_change', { path: rel, event: ev, cwd: ws });
      } catch (err) {
        this._log('warn', '[triggers] file_change error:', err && err.message ? err.message : err);
      }
    }
  }

  async _pollGit({ baseline = false } = {}) {
    if (this._pollingGit) return;
    this._pollingGit = true;
    try {
      const ws = await this._resolveWorkspace();
      const info = gitHeadInfo(ws);
      if (!info) {
        this._gitWs = ws;
        this._gitHash = null;
        this._gitSubject = null;
        return;
      }
      const sameWs = this._gitWs === ws;
      const prevHash = sameWs ? this._gitHash : null;
      this._gitWs = ws;
      this._gitHash = info.hash;
      this._gitSubject = info.subject;
      if (baseline || !sameWs || !prevHash) return;
      if (info.hash !== prevHash) {
        await this.emit('git_commit', {
          hash: info.hash,
          commit: info.hash,
          short: info.hash.slice(0, 7),
          subject: info.subject,
          message: info.subject,
          previousHash: prevHash,
          workspace: ws,
        });
      }
    } catch (err) {
      this._log('warn', '[triggers] git poll error:', err && err.message ? err.message : err);
    } finally {
      this._pollingGit = false;
    }
  }

  async start() {
    if (this._running) return this;
    this._running = true;
    try {
      const ws = await this._resolveWorkspace();
      if (!this._running) return this;
      this._workspace = ws;
      this._startFileWatcher(ws);
      await this._pollGit({ baseline: true });
    } catch (err) {
      this._log('warn', '[triggers] start error:', err && err.message ? err.message : err);
    }
    if (!this._running) return this;
    if (!this._gitTimer) {
      this._gitTimer = setInterval(() => {
        this._pollGit().catch(() => {});
      }, this.intervalMs);
      if (typeof this._gitTimer.unref === 'function') this._gitTimer.unref();
    }
    return this;
  }

  stop() {
    this._running = false;
    if (this._gitTimer) { clearInterval(this._gitTimer); this._gitTimer = null; }
    if (this._watchTimer) { clearTimeout(this._watchTimer); this._watchTimer = null; }
    if (this._pendingEvents) this._pendingEvents.clear();
    if (this._watcher) {
      try { if (typeof this._watcher.close === 'function') this._watcher.close(); } catch { /* ignore */ }
      this._watcher = null;
    }
    if (this._stateTimer) {
      clearTimeout(this._stateTimer);
      this._stateTimer = null;
      if (this._stateDirty) {
        this._stateDirty = false;
        this._lastStateWrite = Date.now();
        this._writeState().catch(() => {});
      }
    }
    return this;
  }

  async _emitWebhookEvent(payload) {
    const p = payload === undefined ? {} : payload;
    const obj = (p && typeof p === 'object' && !Array.isArray(p)) ? p : {};
    const wantedId = obj.triggerId || obj.trigger_id || null;
    const hasToken = obj.token !== undefined && obj.token !== null && obj.token !== '';
    const out = [];
    for (const trg of this.triggers) {
      if (trg.enabled === false || trg.type !== 'webhook') continue;
      if (wantedId && trg.id !== wantedId) continue;
      if (hasToken && !safeEqual(trg.token, obj.token)) continue;
      out.push(await this._fire(trg, 'webhook', p));
    }
    return out;
  }

  async _emitFileChange(payload) {
    let raw;
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) raw = { ...payload };
    else if (payload === undefined || payload === null) raw = {};
    else raw = { path: String(payload) };
    const rawPath = raw.path !== undefined ? raw.path : (raw.file !== undefined ? raw.file : raw.filename);
    if (rawPath === undefined || rawPath === null || rawPath === '') return [];
    const rawPathStr = String(rawPath);
    let rel = normalizeRel(rawPathStr);
    if (path.isAbsolute(rawPathStr)) {
      const ws = this._workspace || await this._resolveWorkspace();
      const r = path.relative(ws, rawPathStr);
      if (!r || r === '..' || r.startsWith('..' + path.sep) || r.startsWith('../') || path.isAbsolute(r)) return [];
      rel = normalizeRel(r);
    }
    if (!rel || rel === '..' || rel.startsWith('../')) return [];
    if (isIgnoredPath(rel)) return [];
    const eventPayload = { ...raw, path: rel };
    if (rawPathStr !== rel) eventPayload.absolutePath = rawPathStr;
    const out = [];
    for (const trg of this.triggers) {
      if (trg.enabled === false || trg.type !== 'file_change') continue;
      if (!fileTriggerMatches(trg, rel)) continue;
      out.push(await this._fire(trg, 'file_change', eventPayload));
    }
    return out;
  }

  async _emitCommandResult(payload) {
    const p = normalizeCommandPayload(payload);
    const cmd = commandString(p.command);
    const kindRaw = String(p.kind || '').trim().toLowerCase();
    const isTest = kindRaw === 'test' || (cmd ? TEST_COMMAND_RE.test(cmd) : false);
    const isBuild = kindRaw === 'build' || (cmd ? BUILD_COMMAND_RE.test(cmd) : false);
    const success = isPayloadSuccess(p);
    const out = [];
    for (const trg of this.triggers) {
      if (trg.enabled === false) continue;
      let applies = false;
      if (trg.type === 'command_result') {
        const k = trg.kind || 'any';
        if (k === 'test') applies = isTest;
        else if (k === 'build') applies = isBuild;
        else applies = true;
      } else if (trg.type === 'test_result') {
        applies = isTest;
      } else if (trg.type === 'build_result') {
        applies = isBuild;
      }
      if (!applies) continue;
      if (trg.successOnly && !success) continue;
      if (!matchCommandPattern(trg.match, p.command)) continue;
      out.push(await this._fire(trg, 'command_result', p));
    }
    return out;
  }

  async _emitResultEvent(type, payload) {
    const p = normalizeCommandPayload(payload);
    const success = isPayloadSuccess(p);
    const out = [];
    for (const trg of this.triggers) {
      if (trg.enabled === false || trg.type !== type) continue;
      if (trg.successOnly && !success) continue;
      if (!matchCommandPattern(trg.match, p.command)) continue;
      out.push(await this._fire(trg, type, p));
    }
    return out;
  }

  async _emitGeneric(type, payload) {
    const p = normalizeCommandPayload(payload);
    const success = isPayloadSuccess(p);
    const out = [];
    for (const trg of this.triggers) {
      if (trg.enabled === false || trg.type !== type) continue;
      if (trg.successOnly && !success) continue;
      if (trg.match !== undefined && !matchCommandPattern(trg.match, p.command)) continue;
      out.push(await this._fire(trg, type, p));
    }
    return out;
  }

  async emit(type, payload = {}) {
    const t = String(type || '').trim().toLowerCase();
    switch (t) {
      case 'webhook': return this._emitWebhookEvent(payload);
      case 'file_change': return this._emitFileChange(payload);
      case 'command_result': return this._emitCommandResult(payload);
      case 'test_result': return this._emitResultEvent('test_result', payload);
      case 'build_result': return this._emitResultEvent('build_result', payload);
      case 'git_commit': return this._emitGeneric('git_commit', payload);
      default: return this._emitGeneric(t, payload);
    }
  }

  async _fire(trigger, eventType, payload, opts = {}) {
    const now = Date.now();
    const p = payload === undefined ? {} : payload;
    const obj = (p && typeof p === 'object' && !Array.isArray(p)) ? p : {};
    const event = {
      ...obj,
      type: eventType,
      at: now,
      payload: p,
      triggerId: trigger.id,
      triggerName: trigger.name,
      triggerType: trigger.type,
    };
    if (opts && opts.test) event.test = true;

    let st = this.state[trigger.id];
    if (!st) {
      st = this.state[trigger.id] = { lastFiredAt: null, lastEvent: null, lastError: null, fireCount: 0 };
    }
    st.lastFiredAt = now;
    st.lastEvent = eventType;
    st.lastError = null;
    st.fireCount = (st.fireCount || 0) + 1;

    let ok = true;
    let error = null;
    try {
      if (this.onFire) await this.onFire(this._view(trigger), event);
      else this._log('debug', `[triggers] сработал ${trigger.id} (${eventType})`);
    } catch (err) {
      ok = false;
      error = err && err.message ? err.message : String(err);
      st.lastError = truncate(error, 500);
      this._log('warn', `[triggers] onFire error (${trigger.id}):`, error);
    }

    const pending = this._persistStateThrottled();
    if (pending) {
      try {
        await pending;
      } catch (err) {
        this._log('warn', '[triggers] state save error:', err && err.message ? err.message : err);
      }
    }

    const result = {
      ok,
      triggerId: trigger.id,
      triggerName: trigger.name,
      triggerType: trigger.type,
      event: eventType,
      at: now,
    };
    if (error) result.error = truncate(error, 500);
    if (opts && opts.test) result.test = true;
    return result;
  }

  async fireWebhook(id, token, payload = {}) {
    const trg = this.triggers.find((x) => x.id === id);
    if (!trg || trg.type !== 'webhook' || trg.enabled === false) return null;
    if (!trg.token || token === undefined || token === null || token === '') return null;
    if (!safeEqual(trg.token, token)) return null;
    return this._fire(trg, 'webhook', payload === undefined ? {} : payload);
  }

  async test(id) {
    const trg = this.triggers.find((x) => x.id === id);
    if (!trg) throw new Error('триггер не найден');
    let payload;
    switch (trg.type) {
      case 'webhook':
        payload = { test: true, message: 'test webhook' };
        break;
      case 'file_change': {
        const sub = normalizeSubdir(trg.path || '');
        payload = { test: true, path: (sub ? sub + '/' : '') + 'test.js', event: 'change' };
        break;
      }
      case 'git_commit':
        payload = { test: true, hash: '0000000', subject: 'Test commit' };
        break;
      case 'test_result':
        payload = { test: true, command: 'npm test', exit_code: 0, kind: 'test' };
        break;
      case 'build_result':
        payload = { test: true, command: 'npm run build', exit_code: 0, kind: 'build' };
        break;
      default:
        payload = { test: true, command: 'echo test', exit_code: 0, kind: 'any' };
    }
    return this._fire(trg, trg.type, payload, { test: true });
  }
}

module.exports = {
  TriggerManager,
  TRIGGER_TYPES,
  TEST_COMMAND_RE,
  BUILD_COMMAND_RE,
  globToRegExp,
  globMatch,
  matchFilePattern,
  matchCommandPattern,
  isIgnoredPath,
};
