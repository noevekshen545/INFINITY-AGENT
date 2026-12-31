'use strict';
/**
 * Изоляция исполнения INFINITY-AGENT: локальный shell, Docker, SSH, Modal, Daytona, Singularity.
 *
 * Настройки профиля settings.execution: { backend, docker:{...}, ssh:{...}, modal:{...}, daytona:{...}, singularity:{...} }.
 * Локальный backend — поведение по умолчанию (как раньше). Остальные используются инструментом run_command
 * (после обычной политики подтверждений) и серверными API /api/execution/*.
 */
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const BACKENDS = ['local', 'docker', 'ssh', 'modal', 'daytona', 'singularity'];
const MODAL_SCRIPT = path.join(__dirname, '..', 'tools', 'sandbox', 'modal_exec.py');

function trimStr(v, max = 500) { return String(v == null ? '' : v).trim().slice(0, max); }
function clampNum(v, min, max, fallback) { const n = Number(v); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback; }

const DEFAULT_EXECUTION = {
  backend: 'local',
  docker: {
    command: 'docker', image: 'node:22-bookworm', network: '', volumes: '', env: '', workdir: '/workspace', extraArgs: '',
  },
  ssh: {
    command: 'ssh', host: '', port: 22, user: '', keyPath: '', remoteDir: '', strictHostKey: false, extraArgs: '',
  },
  modal: {
    command: 'modal', tokenId: '', tokenSecret: '', appName: 'ferst-agent', image: 'python:3.12-slim',
    workdir: '/workspace', mountWorkspace: true, extraArgs: '', timeoutSec: 300,
  },
  daytona: {
    baseUrl: 'https://app.daytona.io/api', apiKey: '', sandboxId: '', language: 'python', createIfMissing: true,
    deleteAfter: false, workdir: '/workspace', createPath: '/sandbox', executePath: '/toolbox/{sandboxId}/toolbox/process/execute',
    stopPath: '/sandbox/{sandboxId}', timeoutSec: 180,
  },
  singularity: {
    command: 'singularity', image: '', bindWorkspace: true, fakeroot: false, writableTmpfs: false, workdir: '/workspace', extraArgs: '',
  },
};

function normalizeExecutionConfig(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const backend = BACKENDS.includes(String(r.backend || '').toLowerCase()) ? String(r.backend).toLowerCase() : 'local';
  const sec = (src, def) => {
    const s = src && typeof src === 'object' ? src : {};
    return { ...def, ...s };
  };
  const d = sec(r.docker, DEFAULT_EXECUTION.docker);
  const s = sec(r.ssh, DEFAULT_EXECUTION.ssh);
  const m = sec(r.modal, DEFAULT_EXECUTION.modal);
  const day = sec(r.daytona, DEFAULT_EXECUTION.daytona);
  const sg = sec(r.singularity, DEFAULT_EXECUTION.singularity);
  return {
    backend,
    docker: {
      command: trimStr(d.command, 200) || 'docker',
      image: trimStr(d.image, 300) || 'node:22-bookworm',
      network: trimStr(d.network, 120),
      volumes: trimStr(d.volumes, 4000),
      env: trimStr(d.env, 4000),
      workdir: trimStr(d.workdir, 200) || '/workspace',
      extraArgs: trimStr(d.extraArgs, 1000),
    },
    ssh: {
      command: trimStr(s.command, 200) || 'ssh',
      host: trimStr(s.host, 300),
      port: Math.round(clampNum(s.port === undefined || s.port === '' ? 22 : s.port, 1, 65535, 22)),
      user: trimStr(s.user, 120),
      keyPath: trimStr(s.keyPath, 500),
      remoteDir: trimStr(s.remoteDir, 500),
      strictHostKey: s.strictHostKey === true,
      extraArgs: trimStr(s.extraArgs, 1000),
    },
    modal: {
      command: trimStr(m.command, 200) || 'modal',
      tokenId: trimStr(m.tokenId, 200),
      tokenSecret: trimStr(m.tokenSecret, 1200),
      appName: trimStr(m.appName, 100) || 'ferst-agent',
      image: trimStr(m.image, 300) || 'python:3.12-slim',
      workdir: trimStr(m.workdir, 200) || '/workspace',
      mountWorkspace: m.mountWorkspace !== false,
      extraArgs: trimStr(m.extraArgs, 1000),
      timeoutSec: Math.round(clampNum(m.timeoutSec === undefined || m.timeoutSec === '' ? 300 : m.timeoutSec, 10, 3600, 300)),
    },
    daytona: {
      baseUrl: trimStr(day.baseUrl, 500) || 'https://app.daytona.io/api',
      apiKey: trimStr(day.apiKey, 1200),
      sandboxId: trimStr(day.sandboxId, 200),
      language: trimStr(day.language, 60) || 'python',
      createIfMissing: day.createIfMissing !== false,
      deleteAfter: day.deleteAfter === true,
      workdir: trimStr(day.workdir, 200) || '/workspace',
      createPath: trimStr(day.createPath, 200) || '/sandbox',
      executePath: trimStr(day.executePath, 300) || '/toolbox/{sandboxId}/toolbox/process/execute',
      stopPath: trimStr(day.stopPath, 300) || '/sandbox/{sandboxId}',
      timeoutSec: Math.round(clampNum(day.timeoutSec === undefined || day.timeoutSec === '' ? 180 : day.timeoutSec, 5, 3600, 180)),
    },
    singularity: {
      command: trimStr(sg.command, 200) || 'singularity',
      image: trimStr(sg.image, 500),
      bindWorkspace: sg.bindWorkspace !== false,
      fakeroot: sg.fakeroot === true,
      writableTmpfs: sg.writableTmpfs === true,
      workdir: trimStr(sg.workdir, 200) || '/workspace',
      extraArgs: trimStr(sg.extraArgs, 1000),
    },
  };
}

function maskSecret(key) {
  const k = String(key || '');
  return { has: !!k, hint: k ? '••••' + k.slice(-4) : '' };
}
function publicExecutionConfig(raw) {
  const c = normalizeExecutionConfig(raw);
  const m = maskSecret(c.modal.tokenSecret);
  const d = maskSecret(c.daytona.apiKey);
  return {
    ...c,
    modal: { ...c.modal, tokenSecret: '', hasTokenSecret: m.has, tokenSecretHint: m.hint },
    daytona: { ...c.daytona, apiKey: '', hasApiKey: d.has, apiKeyHint: d.hint },
  };
}
/** Слияние настроек (частичное обновление), секреты сохраняются при пустом поле; clear-флаги очищают. */
function mergeExecutionConfig(incoming, prev) {
  const p = normalizeExecutionConfig(prev);
  const r = incoming && typeof incoming === 'object' ? incoming : {};
  const mergeSec = (key, secretFields = []) => {
    const cur = p[key] || {};
    const src = r[key] && typeof r[key] === 'object' ? r[key] : {};
    const out = { ...cur, ...src };
    for (const field of secretFields) {
      const clearField = 'clear' + field.charAt(0).toUpperCase() + field.slice(1);
      if (String(src[field] || '').trim()) out[field] = String(src[field]).trim();
      else if (src[clearField] === true) out[field] = '';
      else out[field] = cur[field] || '';
      delete out[clearField];
    }
    return out;
  };
  return normalizeExecutionConfig({
    backend: r.backend !== undefined ? r.backend : p.backend,
    docker: mergeSec('docker'),
    ssh: mergeSec('ssh'),
    modal: mergeSec('modal', ['tokenSecret']),
    daytona: mergeSec('daytona', ['apiKey']),
    singularity: mergeSec('singularity'),
  });
}

function splitArgs(raw) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(String(raw || '')))) out.push(m[1] !== undefined ? m[1] : (m[2] !== undefined ? m[2] : m[3]));
  return out;
}
function shellQuotePosix(s) {
  return "'" + String(s == null ? '' : s).replace(/'/g, `'\\''`) + "'";
}
function posixJoin(base, rel) {
  const b = String(base || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const r = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!r || r === '.') return b || '/';
  return (b || '') + '/' + r;
}
function relativeCwd(root, cwd) {
  const absRoot = path.resolve(root || process.cwd());
  const abs = cwd ? path.resolve(absRoot, String(cwd)) : absRoot;
  const rel = path.relative(absRoot, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('cwd вне рабочей папки');
  return { absRoot, absCwd: abs, relPosix: rel.replace(/\\/g, '/') };
}

/** Аргументы docker run (для тестов и реального запуска). */
function buildDockerArgs(cfg, { root, relCwd = '', command }) {
  const c = normalizeExecutionConfig(cfg).docker;
  const base = c.workdir || '/workspace';
  const args = ['run', '--rm', '-i'];
  if (c.network) args.push('--network', c.network);
  if (root) args.push('-v', `${path.resolve(root)}:${base}`);
  for (const line of String(c.volumes || '').split(/[\r\n;]+/).map((x) => x.trim()).filter(Boolean)) {
    // Формат: источник:назначение[:режим], например data:/data:ro или C:\work:/workspace
    const sep = /^[A-Za-z]:[\\/]/.test(line) ? line.indexOf(':', 2) : line.indexOf(':');
    const srcRaw = sep > 0 ? line.slice(0, sep) : line;
    const rest = sep > 0 ? line.slice(sep) : '';
    const src = /^[A-Za-z]:[\\/]/.test(srcRaw) || path.isAbsolute(srcRaw) ? srcRaw : path.resolve(root || '.', srcRaw);
    args.push('-v', src + rest);
  }
  for (const line of String(c.env || '').split(/[\r\n;]+/).map((x) => x.trim()).filter(Boolean)) {
    args.push('-e', line);
  }
  args.push('-w', posixJoin(base, relCwd));
  if (c.extraArgs) args.push(...splitArgs(c.extraArgs));
  args.push(c.image, 'sh', '-lc', command);
  return args;
}

/** Аргументы singularity/apptainer exec. */
function buildSingularityArgs(cfg, { root, relCwd = '', command }) {
  const c = normalizeExecutionConfig(cfg).singularity;
  const base = c.workdir || '/workspace';
  const args = ['exec', '--pwd', posixJoin(base, relCwd)];
  if (c.bindWorkspace && root) args.push('--bind', `${path.resolve(root)}:${base}`);
  if (c.fakeroot) args.push('--fakeroot');
  if (c.writableTmpfs) args.push('--writable-tmpfs');
  if (c.extraArgs) args.push(...splitArgs(c.extraArgs));
  args.push(c.image, 'sh', '-lc', command);
  return args;
}

/** Аргументы ssh для удалённого выполнения команды. */
function buildSshArgs(cfg, { relCwd = '', command }) {
  const c = normalizeExecutionConfig(cfg).ssh;
  if (!c.host) throw new Error('Не указан SSH-хост в настройках изоляции исполнения');
  const args = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-p', String(c.port)];
  args.push('-o', `StrictHostKeyChecking=${c.strictHostKey ? 'yes' : 'no'}`);
  if (c.keyPath) args.push('-i', c.keyPath);
  if (c.extraArgs) args.push(...splitArgs(c.extraArgs));
  const target = c.user ? `${c.user}@${c.host}` : c.host;
  args.push(target);
  let remoteDir = String(c.remoteDir || '').trim().replace(/\\/g, '/');
  let dir = remoteDir;
  if (relCwd) dir = remoteDir ? `${remoteDir.replace(/\/+$/, '')}/${relCwd}` : relCwd;
  const remoteCommand = dir && dir !== '.' ? `cd ${shellQuotePosix(dir)} && ${command}` : command;
  args.push(remoteCommand);
  return args;
}

/** Аргументы запуска Modal-песочницы через modal_exec.py. */
function buildModalArgs(cfg, { root, relCwd = '', command, timeoutSec = null }) {
  const c = normalizeExecutionConfig(cfg).modal;
  const remoteRoot = c.workdir || '/workspace';
  const remoteWorkdir = posixJoin(remoteRoot, relCwd);
  const tsec = Math.max(1, Math.min(c.timeoutSec || 300, Number(timeoutSec) || (c.timeoutSec || 300)));
  const args = ['run', MODAL_SCRIPT, '--command', command, '--workdir', remoteWorkdir, '--image-name', c.image || 'python:3.12-slim', '--remote-root', remoteRoot, '--timeout-sec', String(tsec)];
  if (c.mountWorkspace !== false) args.push('--mount-root', path.resolve(root || '.'));
  if (c.extraArgs) args.push(...splitArgs(c.extraArgs));
  const env = {};
  if (c.tokenId) env.MODAL_TOKEN_ID = c.tokenId;
  if (c.tokenSecret) env.MODAL_TOKEN_SECRET = c.tokenSecret;
  if (c.appName) env.FERST_MODAL_APP = c.appName;
  return { args, env, info: { app: c.appName, image: c.image } };
}

function parseResultMarkers(text) {
  const s = String(text || '');
  const m = /__FERST_MODAL_RESULT__([\s\S]*?)__FERST_MODAL_RESULT_END__/.exec(s);
  if (!m) return null;
  try { return JSON.parse(m[1]); } catch { return null; }
}

class ExecutionManager {
  constructor({ getConfig, getRoot = () => process.cwd(), spawnImpl = null, fetchImpl = null, env = null } = {}) {
    this.getConfig = typeof getConfig === 'function' ? getConfig : () => ({});
    this.getRoot = typeof getRoot === 'function' ? getRoot : () => process.cwd();
    this.spawnImpl = spawnImpl;
    this.fetchImpl = fetchImpl;
    this.env = env || null;
    this._cmdCache = new Map();
  }
  config() { return normalizeExecutionConfig(this.getConfig()); }
  backend() { return this.config().backend; }
  isRemote() { return this.backend() !== 'local'; }

  commandExists(cmd) {
    const c = String(cmd || '').trim();
    if (!c) return false;
    if (path.isAbsolute(c)) { try { return fs.statSync(c).isFile(); } catch { return false; } }
    const cacheKey = c + '|' + (process.env.PATH || '');
    const hit = this._cmdCache.get(cacheKey);
    if (hit && Date.now() - hit.at < 30000) return hit.ok;
    let ok = false;
    try {
      if (process.platform === 'win32') {
        const tool = /\.(exe|cmd|bat)$/i.test(c) ? c : c + '.exe';
        const r = spawnSync('where', [tool], { windowsHide: true, timeout: 3000 });
        ok = r.status === 0;
      } else {
        const r = spawnSync('sh', ['-c', `command -v ${shellQuotePosix(c)}`], { timeout: 3000 });
        ok = r.status === 0;
      }
    } catch { ok = false; }
    this._cmdCache.set(cacheKey, { at: Date.now(), ok });
    return ok;
  }

  _runProcess(cmd, args, { cwd, timeoutMs = 60000, signal, env = null, shell = false } = {}) {
    return new Promise((resolve) => {
      const spawnFn = this.spawnImpl || spawn;
      let child;
      const started = Date.now();
      try {
        child = spawnFn(cmd, args, {
          cwd: cwd || undefined, shell: !!shell, windowsHide: true,
          env: { ...(this.env || process.env), ...(env || {}) },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (e) {
        resolve({ code: -1, stdout: '', stderr: String(e.message || e), spawnError: e, timedOut: false, aborted: false, ms: 0 });
        return;
      }
      const out = [], err = [];
      let outLen = 0, errLen = 0;
      const MAX = 4 * 1024 * 1024;
      let settled = false, timedOut = false, aborted = false;
      const finish = (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal) { try { signal.removeEventListener('abort', onAbort); } catch { /* */ } }
        resolve({ ...res, timedOut, aborted, ms: Date.now() - started });
      };
      const kill = () => {
        if (!child) return;
        try {
          if (process.platform === 'win32' && child.pid) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 });
          else child.kill('SIGKILL');
        } catch { try { child.kill(); } catch { /* */ } }
      };
      const onAbort = () => { aborted = true; kill(); };
      const timer = setTimeout(() => { timedOut = true; kill(); }, Math.max(1000, Number(timeoutMs) || 60000));
      if (signal) {
        if (signal.aborted) { aborted = true; kill(); }
        else { try { signal.addEventListener('abort', onAbort, { once: true }); } catch { /* */ } }
      }
      if (child.stdout) child.stdout.on('data', (d) => { if (outLen < MAX) { const b = d.length > MAX - outLen ? d.subarray(0, MAX - outLen) : d; out.push(b); outLen += b.length; } });
      if (child.stderr) child.stderr.on('data', (d) => { if (errLen < MAX) { const b = d.length > MAX - errLen ? d.subarray(0, MAX - errLen) : d; err.push(b); errLen += b.length; } });
      child.on('error', (e) => finish({ code: -1, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') + '\n' + String(e.message || e), spawnError: e }));
      child.on('close', (code, sig) => finish({ code: code == null ? (sig ? 1 : 0) : code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), signal: sig || null }));
    });
  }

  async _runDaytona(cfg, { command, relCwd, timeout, env }) {
    const d = cfg.daytona;
    const fetchFn = this.fetchImpl || fetch;
    const base = String(d.baseUrl || '').replace(/\/+$/, '');
    if (!base) throw new Error('Daytona: не указан baseUrl');
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json', ...(d.apiKey ? { Authorization: 'Bearer ' + d.apiKey } : {}) };
    const req = async (method, p, body) => {
      let res;
      try {
        res = await fetchFn(base + p, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(Math.max(5000, timeout + 10000)) });
      } catch (e) { throw new Error('Daytona: ошибка связи: ' + ((e && e.message) || e)); }
      const text = await res.text().catch(() => '');
      let data = null; try { data = text ? JSON.parse(text) : null; } catch { data = null; }
      if (!res.ok) {
        const detail = data && (data.error || data.message || (typeof data.detail === 'string' ? data.detail : '')) || text.slice(0, 300);
        throw new Error(`Daytona HTTP ${res.status}: ${detail}`);
      }
      return data != null ? data : text;
    };
    let sandboxId = d.sandboxId;
    let created = false;
    if (!sandboxId) {
      if (!d.createIfMissing) throw new Error('Daytona: не указан sandboxId (и создание отключено)');
      const createdRes = await req('POST', d.createPath, { language: d.language, ...(d.snapshot ? { snapshot: d.snapshot } : {}) });
      sandboxId = String((createdRes && (createdRes.id || createdRes.sandboxId || (createdRes.result && createdRes.result.id) || (createdRes.data && createdRes.data.id))) || '');
      if (!sandboxId) throw new Error('Daytona: сервис не вернул id песочницы');
      created = true;
    }
    const workBase = d.workdir || '/workspace';
    const cwd = posixJoin(workBase, relCwd);
    const execPath = d.executePath.replace(/\{sandboxId\}/g, encodeURIComponent(sandboxId));
    let data;
    try {
      data = await req('POST', execPath, { command, cwd, timeout: Math.max(1, Math.ceil(timeout / 1000)) });
    } finally {
      if (created && d.deleteAfter) {
        try { await req('DELETE', d.stopPath.replace(/\{sandboxId\}/g, encodeURIComponent(sandboxId))); } catch { /* */ }
      }
    }
    const obj = data && typeof data === 'object' ? data : {};
    const inner = obj.result && typeof obj.result === 'object' ? obj.result : obj;
    let code = inner.exitCode ?? inner.exit_code ?? inner.code ?? obj.exitCode ?? obj.exit_code;
    if (code === undefined || code === null) code = 0;
    const stdout = inner.stdout ?? inner.output ?? inner.result ?? obj.stdout ?? (typeof data === 'string' ? data : '');
    const stderr = inner.stderr ?? obj.stderr ?? '';
    return { code: Number(code) || 0, stdout: typeof stdout === 'string' ? stdout : JSON.stringify(stdout), stderr: typeof stderr === 'string' ? stderr : JSON.stringify(stderr), sandboxId, created };
  }

  async exec({ command, cwd = '', timeout = 60000, signal, root = null, env = null } = {}) {
    const cfg = this.config();
    const backend = cfg.backend;
    const workRoot = root || this.getRoot() || process.cwd();
    const { relPosix } = relativeCwd(workRoot, cwd);
    const cmd = String(command == null ? '' : command);
    const ms = Math.max(1000, Math.min(Number(timeout) || 60000, 3600000));
    const started = Date.now();
    if (backend === 'local') {
      const r = await this._runProcess(cmd, [], { cwd: path.resolve(workRoot, cwd || '.'), timeoutMs: ms, signal, env, shell: true });
      return { ...r, backend, started };
    }
    if (backend === 'docker') {
      if (!this.commandExists(cfg.docker.image ? (cfg.docker.command || 'docker') : 'docker')) {
        const r0 = await this._runProcess(cfg.docker.command, ['--version'], { timeoutMs: 5000, env });
        if (r0.code !== 0) return { code: 127, stdout: '', stderr: `Docker не найден (${cfg.docker.command}): ${r0.stderr || r0.stdout || 'команда недоступна'}`, backend, started, spawnError: r0.spawnError };
      }
      const args = buildDockerArgs(cfg, { root: workRoot, relCwd: relPosix, command: cmd });
      const r = await this._runProcess(cfg.docker.command, args, { timeoutMs: ms, signal, env });
      return { ...r, backend, started, backendInfo: { image: cfg.docker.image, cwd: posixJoin(cfg.docker.workdir, relPosix) } };
    }
    if (backend === 'singularity') {
      if (!cfg.singularity.image) throw new Error('Singularity: не указан путь/URL образа (SIF/OCI)');
      const args = buildSingularityArgs(cfg, { root: workRoot, relCwd: relPosix, command: cmd });
      const r = await this._runProcess(cfg.singularity.command, args, { timeoutMs: ms, signal, env });
      return { ...r, backend, started, backendInfo: { image: cfg.singularity.image, cwd: posixJoin(cfg.singularity.workdir, relPosix) } };
    }
    if (backend === 'ssh') {
      const args = buildSshArgs(cfg, { relCwd: relPosix, command: cmd });
      const r = await this._runProcess(cfg.ssh.command, args, { timeoutMs: ms, signal, env });
      if (r.code !== 0 && /ENOENT|not found|не найден/i.test(String(r.stderr || '') + String(r.spawnError && r.spawnError.message || ''))) {
        return { ...r, stderr: `SSH-клиент не найден (${cfg.ssh.command}). Установите OpenSSH или укажите путь в настройках. ${r.stderr || ''}`, backend, started };
      }
      return { ...r, backend, started, backendInfo: { host: cfg.ssh.host, user: cfg.ssh.user, remoteDir: cfg.ssh.remoteDir } };
    }
    if (backend === 'modal') {
      if (!fs.existsSync(MODAL_SCRIPT)) throw new Error('Не найден скрипт Modal: ' + MODAL_SCRIPT);
      const m = cfg.modal;
      const built = buildModalArgs(cfg, { root: workRoot, relCwd: relPosix, command: cmd, timeoutSec: Math.max(1, Math.ceil(ms / 1000) + 60) });
      const args = built.args;
      const env2 = { ...(env || {}), ...built.env };
      const r = await this._runProcess(m.command || 'modal', args, { timeoutMs: Math.max(ms + 60000, 120000), signal, env: env2 });
      const combined = (r.stdout || '') + '\n' + (r.stderr || '');
      const parsed = parseResultMarkers(combined);
      if (parsed) {
        return { code: Number(parsed.code) || 0, stdout: String(parsed.stdout || ''), stderr: String(parsed.stderr || ''), backend, started, timedOut: r.timedOut, aborted: r.aborted, ms: Date.now() - started, backendInfo: { app: m.appName, image: m.image } };
      }
      if (r.spawnError) return { ...r, code: r.code === -1 ? 127 : r.code, stderr: `Modal CLI не найден (${m.command || 'modal'}). Установите: pip install modal && modal token new. ${r.stderr || ''}`, backend, started };
      return { ...r, backend, started, stderr: (r.stderr || '') + (r.code !== 0 ? '\n(Modal не вернул маркер результата)' : ''), backendInfo: { app: m.appName, image: m.image } };
    }
    if (backend === 'daytona') {
      try {
        const r = await this._runDaytona(cfg, { command: cmd, relCwd: relPosix, timeout: ms, env });
        return { ...r, timedOut: false, aborted: !!(signal && signal.aborted), backend, started, ms: Date.now() - started, backendInfo: { sandboxId: r.sandboxId, created: r.created } };
      } catch (e) {
        return { code: 1, stdout: '', stderr: e.message || String(e), backend, started, ms: Date.now() - started, error: e.message || String(e) };
      }
    }
    return { code: 1, stdout: '', stderr: 'Неизвестный backend изоляции: ' + backend, backend, started, ms: Date.now() - started };
  }

  /**
   * Параметры запуска фонового процесса в выбранном backend'е (для run_background).
   * Возвращает { kind:'process', cmd, args, env, cwd, backend } или { kind:'http', backend:'daytona' }.
   */
  buildBackgroundSpawn({ command, cwd = '', root = null, timeout = 3600000 } = {}) {
    const cfg = this.config();
    const backend = cfg.backend;
    if (backend === 'local') return null;
    const workRoot = root || this.getRoot() || process.cwd();
    const { relPosix } = relativeCwd(workRoot, cwd);
    const cmd = String(command == null ? '' : command);
    if (backend === 'docker') {
      return { kind: 'process', backend, cmd: cfg.docker.command, args: buildDockerArgs(cfg, { root: workRoot, relCwd: relPosix, command: cmd }), env: {}, cwd: workRoot };
    }
    if (backend === 'singularity') {
      if (!cfg.singularity.image) throw new Error('Singularity: не указан путь/URL образа (SIF/OCI)');
      return { kind: 'process', backend, cmd: cfg.singularity.command, args: buildSingularityArgs(cfg, { root: workRoot, relCwd: relPosix, command: cmd }), env: {}, cwd: workRoot };
    }
    if (backend === 'ssh') {
      return { kind: 'process', backend, cmd: cfg.ssh.command, args: buildSshArgs(cfg, { relCwd: relPosix, command: cmd }), env: {}, cwd: workRoot };
    }
    if (backend === 'modal') {
      if (!fs.existsSync(MODAL_SCRIPT)) throw new Error('Не найден скрипт Modal: ' + MODAL_SCRIPT);
      const built = buildModalArgs(cfg, { root: workRoot, relCwd: relPosix, command: cmd, timeoutSec: Math.min(3600, Math.max(60, Math.ceil((Number(timeout) || 3600000) / 1000))) });
      return { kind: 'process', backend, cmd: cfg.modal.command || 'modal', args: built.args, env: built.env, cwd: workRoot };
    }
    if (backend === 'daytona') {
      return { kind: 'http', backend, command: cmd, cwd, root: workRoot, timeout: Math.max(1000, Number(timeout) || 3600000) };
    }
    return null;
  }

  async test({ config = null, timeout = 20000, root = null } = {}) {
    const prev = this.getConfig;
    const cfg = config ? normalizeExecutionConfig(config) : this.config();
    const tmpMgr = config
      ? new ExecutionManager({ getConfig: () => cfg, getRoot: this.getRoot, spawnImpl: this.spawnImpl, fetchImpl: this.fetchImpl, env: this.env })
      : this;
    const t0 = Date.now();
    let r;
    try {
      r = await tmpMgr.exec({ command: process.platform === 'win32' && cfg.backend === 'local' ? 'echo ferst-exec-ok' : 'echo ferst-exec-ok', timeout, root: root || this.getRoot() });
    } catch (e) {
      return { ok: false, backend: cfg.backend, ms: Date.now() - t0, error: e.message || String(e) };
    }
    const out = String(r.stdout || '').trim();
    const ok = r.code === 0 && /ferst-exec-ok/.test(out);
    return {
      ok, backend: cfg.backend, ms: Date.now() - t0, code: r.code, timedOut: !!r.timedOut, aborted: !!r.aborted,
      stdout: out.slice(0, 1000), stderr: String(r.stderr || '').slice(0, 1000),
      detail: ok ? `Backend ${cfg.backend} выполнил тестовую команду${r.backendInfo ? ' (' + JSON.stringify(r.backendInfo) + ')' : ''}` : (String(r.stderr || '').trim().slice(0, 400) || 'команда завершилась с кодом ' + r.code),
    };
  }

  status() {
    const cfg = this.config();
    const b = cfg.backend;
    const cmd = b === 'docker' ? cfg.docker.command : b === 'ssh' ? cfg.ssh.command : b === 'modal' ? cfg.modal.command : b === 'singularity' ? cfg.singularity.command : '';
    let available = true;
    let note = '';
    if (b === 'docker' || b === 'ssh' || b === 'modal' || b === 'singularity') {
      available = this.commandExists(cmd);
      if (!available) note = `Команда «${cmd}» не найдена в PATH`;
      if (b === 'ssh' && !cfg.ssh.host) { available = false; note = 'Не указан SSH-хост'; }
      if (b === 'singularity' && !cfg.singularity.image) { available = false; note = 'Не указан образ Singularity'; }
    } else if (b === 'daytona') {
      available = !!cfg.daytona.baseUrl && !!cfg.daytona.sandboxId || !!cfg.daytona.createIfMissing;
      if (!cfg.daytona.baseUrl) { available = false; note = 'Не указан baseUrl Daytona'; }
    }
    return { backend: b, available, note, backends: BACKENDS.slice(), config: publicExecutionConfig(cfg) };
  }
}

module.exports = {
  ExecutionManager,
  BACKENDS,
  DEFAULT_EXECUTION,
  normalizeExecutionConfig,
  publicExecutionConfig,
  mergeExecutionConfig,
  buildDockerArgs,
  buildSingularityArgs,
  buildSshArgs,
  buildModalArgs,
  splitArgs,
};
