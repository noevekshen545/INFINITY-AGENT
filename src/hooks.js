'use strict';
// HookManager: локальные хуки на события агента (data/hooks.json).
// Хук — команда оболочки: получает JSON события в stdin и FERST_HOOK_EVENT в env.
// Без внешних зависимостей.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const HOOK_EVENTS = [
  'pre_tool', 'post_tool', 'session_start', 'session_end',
  'turn_start', 'turn_end', 'file_change', 'git_commit',
  'command_result', 'test_result', 'build_result', 'webhook',
];

const DEFAULT_TIMEOUT_MS = 30000;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 120000;
const MAX_OUTPUT = 8000;
const KILL_GRACE_MS = 500;

function clampTimeout(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_TIMEOUT_MS;
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(n)));
}

function truncate(text, max = MAX_OUTPUT) {
  const s = String(text === undefined || text === null ? '' : text);
  return s.length > max ? s.slice(0, max) : s;
}

function appendLimited(current, chunk, max = MAX_OUTPUT) {
  if (current.length >= max) return current;
  let s;
  if (typeof chunk === 'string') s = chunk;
  else if (Buffer.isBuffer(chunk)) s = chunk.toString('utf8');
  else s = String(chunk);
  const next = current + s;
  return next.length > max ? next.slice(0, max) : next;
}

function normalizeGlobPath(p) {
  let s = String(p).replace(/\\/g, '/');
  if (s.startsWith('./')) s = s.slice(2);
  return s;
}

function globToRegExp(pattern, { pathMode = false } = {}) {
  let p = String(pattern);
  if (pathMode) p = normalizeGlobPath(p);
  const esc = p
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp('^' + esc + '$', 'i');
}

function globMatch(pattern, value, { pathMode = false } = {}) {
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
    p = normalizeGlobPath(p);
    v = normalizeGlobPath(v);
  }
  if (p === '*') return true;
  return globToRegExp(p).test(v);
}

function normalizeMatch(match) {
  if (match === undefined || match === null) return undefined;
  if (typeof match === 'string') {
    const s = match.trim();
    return s || undefined;
  }
  if (Array.isArray(match)) {
    const arr = match.map(normalizeMatch).filter((v) => v !== undefined);
    return arr.length ? arr : undefined;
  }
  if (typeof match !== 'object') {
    const s = String(match).trim();
    return s || undefined;
  }
  const out = {};
  for (const [k, v] of Object.entries(match)) {
    if (v === undefined || v === null) continue;
    if (typeof v === 'string') {
      const s = v.trim();
      if (s) out[k] = s;
    } else if (typeof v === 'number' || typeof v === 'boolean') {
      out[k] = v;
    } else if (Array.isArray(v)) {
      const arr = v.map((x) => String(x).trim()).filter(Boolean);
      if (arr.length) out[k] = arr;
    } else {
      out[k] = String(v);
    }
  }
  return Object.keys(out).length ? out : undefined;
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function firstPresent(...values) {
  for (const v of values) {
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v)) {
      if (v.length) return v.join(' ');
      continue;
    }
    return v;
  }
  return undefined;
}

function isInside(base, target) {
  const rel = path.relative(base, target);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

// cwd хука резолвится относительно рабочей папки и не может выйти за её пределы.
function resolveHookCwd(workspace, cwd) {
  const base = path.resolve(workspace || process.cwd());
  if (!cwd) return base;
  const resolved = path.resolve(base, String(cwd));
  return isInside(base, resolved) ? resolved : base;
}

function killChildTree(child, isWin) {
  if (!child) return;
  const pid = child.pid;
  if (isWin) {
    if (pid) {
      try {
        const tk = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        if (tk && typeof tk.on === 'function') tk.on('error', () => {});
        if (tk && typeof tk.unref === 'function') tk.unref();
      } catch { /* ignore */ }
    }
    try { if (typeof child.kill === 'function') child.kill(); } catch { /* ignore */ }
  } else {
    if (pid) {
      try { process.kill(-pid, 'SIGKILL'); return; } catch { /* fall through */ }
    }
    try { if (typeof child.kill === 'function') child.kill('SIGKILL'); } catch { /* ignore */ }
  }
}

function runHook({ hook, event, payloadJson, workspace, signal, spawnImpl }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const timeoutMs = clampTimeout(hook.timeoutMs);
    const isWin = process.platform === 'win32';
    const command = String(hook.command);
    const cwd = resolveHookCwd(workspace, hook.cwd);
    const env = { ...process.env, FERST_HOOK_EVENT: event };
    const stdio = ['pipe', 'pipe', 'pipe'];

    let spawnFile;
    let spawnArgs;
    let spawnOptions;
    if (isWin) {
      spawnFile = process.env.ComSpec || process.env.COMSPEC || 'cmd.exe';
      spawnArgs = ['/d', '/s', '/c', '"' + command + '"'];
      spawnOptions = { cwd, env, stdio, windowsHide: true, windowsVerbatimArguments: true };
    } else {
      spawnFile = '/bin/sh';
      spawnArgs = ['-c', command];
      spawnOptions = { cwd, env, stdio, windowsHide: true, detached: true };
    }

    let child;
    try {
      child = spawnImpl(spawnFile, spawnArgs, spawnOptions);
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      resolve({
        hookId: hook.id, name: hook.name, event, ok: false, code: null,
        timedOut: false, stdout: '', stderr: truncate(msg), ms: Date.now() - started, error: msg,
      });
      return;
    }
    if (!child || typeof child.on !== 'function') {
      const msg = 'spawn не вернул процесс';
      resolve({
        hookId: hook.id, name: hook.name, event, ok: false, code: null,
        timedOut: false, stdout: '', stderr: msg, ms: Date.now() - started, error: msg,
      });
      return;
    }

    let stdout = '';
    let stderr = '';
    let code = null;
    let timedOut = false;
    let aborted = false;
    let spawnError = null;
    let finished = false;
    let timeoutTimer = null;
    let killTimer = null;
    let exitFallback = null;

    const cleanup = () => {
      if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
      if (killTimer) { clearTimeout(killTimer); killTimer = null; }
      if (exitFallback) { clearTimeout(exitFallback); exitFallback = null; }
      if (signal) {
        try {
          if (typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort);
          else if (typeof signal.off === 'function') signal.off('abort', onAbort);
        } catch { /* ignore */ }
      }
    };

    const finish = () => {
      if (finished) return;
      finished = true;
      cleanup();
      const ok = !spawnError && !timedOut && !aborted && code === 0;
      const res = {
        hookId: hook.id,
        name: hook.name,
        event,
        ok,
        code: typeof code === 'number' ? code : null,
        timedOut,
        stdout: truncate(stdout),
        stderr: truncate(stderr),
        ms: Date.now() - started,
      };
      if (spawnError) res.error = spawnError;
      if (aborted) {
        res.aborted = true;
        if (!res.error) res.error = 'aborted';
      }
      resolve(res);
    };

    const armKillGrace = () => {
      if (killTimer || finished) return;
      killTimer = setTimeout(() => finish(), KILL_GRACE_MS);
    };

    const onAbort = () => {
      if (finished) return;
      aborted = true;
      killChildTree(child, isWin);
      armKillGrace();
    };

    child.on('error', (err) => {
      spawnError = err && err.message ? err.message : String(err);
      stderr = appendLimited(stderr, spawnError);
      finish();
    });

    child.on('exit', (c) => {
      if (typeof c === 'number') code = c;
      if (!exitFallback) exitFallback = setTimeout(() => finish(), 100);
    });

    child.on('close', (c) => {
      if (typeof c === 'number') code = c;
      finish();
    });

    const out = child.stdout;
    if (out && typeof out.on === 'function') {
      if (typeof out.setEncoding === 'function') {
        try { out.setEncoding('utf8'); } catch { /* ignore */ }
      }
      out.on('data', (chunk) => { stdout = appendLimited(stdout, chunk); });
    }

    const errStream = child.stderr;
    if (errStream && typeof errStream.on === 'function') {
      if (typeof errStream.setEncoding === 'function') {
        try { errStream.setEncoding('utf8'); } catch { /* ignore */ }
      }
      errStream.on('data', (chunk) => { stderr = appendLimited(stderr, chunk); });
    }

    const stdin = child.stdin;
    if (stdin) {
      if (typeof stdin.on === 'function') stdin.on('error', () => {});
      try {
        if (typeof stdin.write === 'function') {
          stdin.write(payloadJson);
          if (typeof stdin.end === 'function') stdin.end();
        } else if (typeof stdin.end === 'function') {
          stdin.end(payloadJson);
        }
      } catch { /* процесс уже завершился */ }
    }

    timeoutTimer = setTimeout(() => {
      if (finished) return;
      timedOut = true;
      killChildTree(child, isWin);
      armKillGrace();
    }, timeoutMs);

    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else if (typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true });
      } else if (typeof signal.once === 'function') {
        signal.once('abort', onAbort);
      }
    }
  });
}

class HookManager {
  constructor({ root, dataDir = null, getWorkspace = null, spawnImpl = null, fsImpl = null } = {}) {
    this.root = root ? path.resolve(String(root)) : process.cwd();
    this.dataDir = dataDir ? path.resolve(String(dataDir)) : path.join(this.root, 'data');
    this.file = path.join(this.dataDir, 'hooks.json');
    this.getWorkspace = typeof getWorkspace === 'function' ? getWorkspace : null;
    this.spawnImpl = typeof spawnImpl === 'function' ? spawnImpl : null;
    this.fs = fsImpl || fs;
    this.fsp = (this.fs && this.fs.promises) ? this.fs.promises : this.fs;
    this.hooks = [];
  }

  async init() {
    try {
      await this.fsp.mkdir(this.dataDir, { recursive: true });
    } catch { /* ignore */ }
    try {
      const raw = await this.fsp.readFile(this.file, 'utf8');
      const parsed = JSON.parse(raw);
      const arr = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.hooks) ? parsed.hooks : []);
      const loaded = [];
      for (const item of arr) {
        if (!item || typeof item !== 'object' || !item.id || !item.event || !item.command) continue;
        const h = { ...item };
        h.id = String(h.id);
        h.name = String(h.name || h.id);
        h.event = String(h.event);
        h.command = String(h.command);
        h.enabled = item.enabled !== false;
        h.timeoutMs = clampTimeout(item.timeoutMs);
        h.blockOnError = !!item.blockOnError;
        if (h.match !== undefined) {
          const m = normalizeMatch(h.match);
          if (m !== undefined) h.match = m; else delete h.match;
        }
        if (h.cwd !== undefined && !h.cwd) delete h.cwd;
        loaded.push(h);
      }
      this.hooks = loaded;
    } catch {
      if (!Array.isArray(this.hooks)) this.hooks = [];
    }
    return this;
  }

  list() {
    return this.hooks.map((h) => clone(h));
  }

  get(id) {
    const h = this.hooks.find((x) => x.id === id);
    return h ? clone(h) : null;
  }

  async save() {
    await this.fsp.mkdir(this.dataDir, { recursive: true });
    await this.fsp.writeFile(this.file, JSON.stringify({ hooks: this.hooks }, null, 2), 'utf8');
  }

  async add(input = {}) {
    if (!input || typeof input !== 'object') throw new Error('add: ожидается объект хука');
    const event = String(input.event || '').trim();
    if (!HOOK_EVENTS.includes(event)) {
      throw new Error(`неизвестное событие хука: ${event || '(пусто)'}; допустимо: ${HOOK_EVENTS.join(', ')}`);
    }
    const command = String(input.command === undefined || input.command === null ? '' : input.command).trim();
    if (!command) throw new Error('command хука обязателен');

    const hook = {
      id: 'hook-' + crypto.randomBytes(6).toString('hex'),
      name: String(input.name || '').trim().slice(0, 120) || 'hook',
      event,
      command,
      timeoutMs: clampTimeout(input.timeoutMs),
      enabled: input.enabled !== false,
      blockOnError: !!input.blockOnError,
      createdAt: Date.now(),
    };
    const match = normalizeMatch(input.match);
    if (match !== undefined) hook.match = match;
    const cwd = input.cwd === undefined || input.cwd === null ? '' : String(input.cwd).trim();
    if (cwd) hook.cwd = cwd;

    this.hooks.push(hook);
    await this.save();
    return clone(hook);
  }

  async update(id, patch = {}) {
    const hook = this.hooks.find((x) => x.id === id);
    if (!hook) throw new Error('хук не найден');
    if (patch && typeof patch === 'object') {
      if (patch.event !== undefined) {
        const ev = String(patch.event || '').trim();
        if (!HOOK_EVENTS.includes(ev)) {
          throw new Error(`неизвестное событие хука: ${ev || '(пусто)'}; допустимо: ${HOOK_EVENTS.join(', ')}`);
        }
        hook.event = ev;
      }
      if (patch.command !== undefined) {
        const cmd = String(patch.command === null || patch.command === undefined ? '' : patch.command).trim();
        if (!cmd) throw new Error('command хука не может быть пустым');
        hook.command = cmd;
      }
      if (patch.name !== undefined) hook.name = String(patch.name || '').trim().slice(0, 120) || hook.name;
      if (patch.match !== undefined) {
        if (patch.match === null || patch.match === '') {
          delete hook.match;
        } else {
          const m = normalizeMatch(patch.match);
          if (m === undefined) delete hook.match; else hook.match = m;
        }
      }
      if (patch.cwd !== undefined) {
        const cwd = patch.cwd === null ? '' : String(patch.cwd).trim();
        if (cwd) hook.cwd = cwd; else delete hook.cwd;
      }
      if (patch.timeoutMs !== undefined) hook.timeoutMs = clampTimeout(patch.timeoutMs);
      if (patch.enabled !== undefined) hook.enabled = !!patch.enabled;
      if (patch.blockOnError !== undefined) hook.blockOnError = !!patch.blockOnError;
    }
    await this.save();
    return clone(hook);
  }

  async remove(id) {
    const i = this.hooks.findIndex((x) => x.id === id);
    if (i < 0) throw new Error('хук не найден');
    const [removed] = this.hooks.splice(i, 1);
    await this.save();
    return clone(removed);
  }

  // match: строка (glob по event/tool/name/path/command/cwd) или объект
  // { tool, path, command, event } — все заданные ключи должны совпасть.
  matchRule(match, payload) {
    const p = (payload && typeof payload === 'object') ? payload : {};
    if (match === undefined || match === null) return true;

    if (typeof match === 'string') {
      const s = match.trim();
      if (!s) return true;
      const candidates = [
        p.event, p.tool, p.name, p.path, p.file, p.filePath, p.file_path,
        p.command, p.cmd, p.commandLine, p.cwd,
      ].filter((v) => v !== undefined && v !== null && v !== '');
      if (!candidates.length) return false;
      return candidates.some((v) => globMatch(s, v, { pathMode: true }));
    }

    if (Array.isArray(match)) {
      if (!match.length) return true;
      return match.some((m) => this.matchRule(m, p));
    }

    if (typeof match !== 'object') return true;
    const keys = Object.keys(match).filter((k) => match[k] !== undefined && match[k] !== null && match[k] !== '');
    if (!keys.length) return true;

    for (const key of keys) {
      const expected = match[key];
      if (Array.isArray(expected) && !expected.length) continue;
      const k = key.toLowerCase();
      let value;
      let pathMode = false;
      switch (k) {
        case 'event':
          value = firstPresent(p.event);
          break;
        case 'tool':
          value = firstPresent(p.tool, p.name);
          break;
        case 'name':
          value = firstPresent(p.name, p.tool);
          break;
        case 'path':
          value = firstPresent(p.path, p.file, p.filePath, p.file_path, p.cwd);
          pathMode = true;
          break;
        case 'cwd':
          value = firstPresent(p.cwd, p.workspace);
          pathMode = true;
          break;
        case 'command':
          value = firstPresent(p.command, p.cmd, p.commandLine, p.command_line);
          break;
        default:
          value = firstPresent(p[key], p[k]);
          break;
      }
      if (value === undefined) return false;
      const patterns = Array.isArray(expected) ? expected : [expected];
      const ok = patterns.some((pat) => {
        if (pat === undefined || pat === null || pat === '') return true;
        return globMatch(pat, value, { pathMode });
      });
      if (!ok) return false;
    }
    return true;
  }

  async run(event, payload = {}, opts = {}) {
    const signal = opts && opts.signal ? opts.signal : null;
    const ev = String(event || '');
    const data = (payload && typeof payload === 'object') ? payload : (payload === undefined ? {} : { value: payload });
    let payloadJson;
    try {
      payloadJson = JSON.stringify(payload === undefined ? {} : payload);
    } catch {
      payloadJson = '{}';
    }
    if (payloadJson === undefined) payloadJson = '{}';
    const matchPayload = { ...data, event: ev };

    let workspace = this.root;
    if (this.getWorkspace) {
      try {
        const ws = await this.getWorkspace();
        if (ws) workspace = path.resolve(String(ws));
      } catch { /* root */ }
    }

    const results = [];
    const runner = this.spawnImpl || spawn;
    for (const hook of this.hooks) {
      if (hook.enabled === false) continue;
      if (hook.event !== ev) continue;
      if (!this.matchRule(hook.match, matchPayload)) continue;
      if (signal && signal.aborted) break;

      const res = await runHook({ hook, event: ev, payloadJson, workspace, signal, spawnImpl: runner });
      results.push(res);
      if (!res.ok && hook.blockOnError) {
        res.blocked = true;
        break;
      }
      if (res.aborted) break;
    }
    return results;
  }

  status() {
    return {
      file: this.file,
      count: this.hooks.length,
      enabled: this.hooks.filter((h) => h.enabled !== false).length,
      backend: 'local',
    };
  }
}

module.exports = {
  HookManager,
  HOOK_EVENTS,
  globToRegExp,
  globMatch,
  clampTimeout,
};
