'use strict';
/**
 * Hermes Agent как внешний backend для INFINITY-AGENT.
 *
 * Папка HermesBackend/ в корне проекта:
 *   hermes-agent/  — исходники Hermes Agent (последний релиз NousResearch/hermes-agent)
 *   venv/          — Python-окружение Hermes (Python 3.14 через uv sync)
 *   home/          — изолированный HERMES_HOME: config.yaml, .env, state.db, память, навыки
 *   logs/          — backend.log (stdout/stderr Hermes gateway)
 *   install.json   — версия/дата установки
 *
 * При включении INFINITY-AGENT генерирует home/config.yaml и home/.env под активную модель
 * INFINITY-AGENT и запускает headless `hermes gateway run` (API-сервер Hermes на 127.0.0.1).
 * Hermes Desktop не используется. Отключение останавливает процесс и возвращает нативный движок.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, spawnSync, execFile } = require('child_process');
const { normalizeBaseUrl } = require('./engine');

const REPO_SLUG = 'NousResearch/hermes-agent';
const GITHUB_API = 'https://api.github.com';
const RAW_BASE = 'https://raw.githubusercontent.com';
const UV_RELEASE = 'https://github.com/astral-sh/uv/releases/latest/download';
const DEFAULT_START_TIMEOUT_MS = 90 * 1000;
const DOWNLOAD_CONCURRENCY = 12;
// Каталоги репозитория, не нужные headless-бэкенду (desktop, тесты, сайт, каталог плагинов, TUI).
const SKIP_TOP_DIRS = new Set([
  'apps', 'tests', 'tests-js', 'evals', 'website', 'optional-skills',
  'plugin-catalog', 'ui-tui', '.github', 'contributors', '.git', 'venv', 'node_modules',
]);

function sha256(text) { return crypto.createHash('sha256').update(String(text)).digest('hex'); }
function nowIso() { return new Date().toISOString(); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function redactSecrets(text) {
  return String(text || '')
    .replace(/\b(sk-[A-Za-z0-9_-]{8,})\b/g, 'sk-***')
    .replace(/\b(ks_[A-Za-z0-9_-]{8,})\b/g, 'ks_***')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1***')
    .replace(/((?:api[_-]?key|token|secret|password)\s*[:=]\s*["']?)[^\s"',;]{8,}/gi, '$1***')
    .replace(/(API_SERVER_KEY=)[^\s]+/g, '$1***');
}

function readTail(file, maxBytes = 10000) {
  try {
    const st = fs.statSync(file);
    const start = Math.max(0, st.size - maxBytes);
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(st.size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      return buf.toString('utf8');
    } finally { try { fs.closeSync(fd); } catch { /* */ } }
  } catch { return ''; }
}

function appendFileSafe(file, text) {
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.appendFileSync(file, text, 'utf8'); } catch { /* */ }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const net = require('net');
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      try { srv.close(() => resolve(port)); } catch { resolve(port); }
    });
  });
}

function runProcess(file, args, { cwd = undefined, env = undefined, timeoutMs = 0, onOutput = null, killTree = true } = {}) {
  return new Promise((resolve) => {
    let out = '';
    let timedOut = false;
    let child;
    try {
      child = spawn(file, args, {
        cwd, env, windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
    } catch (e) {
      resolve({ ok: false, code: -1, out: '', err: e.message || String(e), timedOut, error: e.message || String(e) });
      return;
    }
    let timer = null;
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try { killTreeProcess(child, killTree); } catch { /* */ }
      }, timeoutMs);
    }
    const push = (d) => {
      const s = d.toString('utf8');
      out += s;
      if (out.length > 60000) out = out.slice(-50000);
      if (onOutput) { try { onOutput(s); } catch { /* */ } }
    };
    child.stdout.on('data', push);
    child.stderr.on('data', push);
    child.on('error', (e) => {
      if (timer) clearTimeout(timer);
      resolve({ ok: false, code: -1, out, err: e.message || String(e), timedOut, error: e.message || String(e) });
    });
    child.on('close', (code, signal) => {
      if (timer) clearTimeout(timer);
      resolve({ ok: code === 0 && !timedOut, code: code === null ? -1 : code, signal: signal || null, out, err: timedOut ? 'таймаут' : '', timedOut });
    });
  });
}

function killTreeProcess(child, tree = true) {
  if (!child || !child.pid) return;
  try {
    if (process.platform === 'win32') {
      if (tree) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      else child.kill();
    } else if (tree) {
      try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch { /* */ } }
      setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* */ } }, 1500).unref();
    } else {
      try { child.kill('SIGTERM'); } catch { /* */ }
    }
  } catch { /* */ }
}

function redactAndTrim(text, max = 2000) {
  const s = redactSecrets(String(text || '')).trim();
  return s.length > max ? s.slice(-max) : s;
}

function yamlScalar(v) {
  // JSON-строка — валидный YAML double-quoted scalar (экранирует \\ и \").
  return JSON.stringify(String(v === undefined || v === null ? '' : v));
}

function buildHermesConfig(desired) {
  const lines = [
    '# Сгенерировано INFINITY-AGENT (Hermes backend). Файл перезаписывается при смене активной модели.',
    'model:',
    `  default: ${yamlScalar(desired.model)}`,
    `  provider: ${yamlScalar('custom')}`,
    `  base_url: ${yamlScalar(desired.baseUrl)}`,
    `  api_key: ${yamlScalar(desired.apiKey || 'sk-local')}`,
  ];
  if (desired.contextLength) lines.push(`  context_length: ${Math.round(Number(desired.contextLength))}`);
  if (/opencode\.ai\/inference\//i.test(String(desired.baseUrl || ''))) {
    lines.push('  default_headers:', '    User-Agent: "infinity-agent-hermes/1.9.0"', '    x-opencode-session: "ferst-hermes-session"');
  }
  lines.push(
    'terminal:',
    `  cwd: ${yamlScalar(desired.workspace || '.')}`,
    'approvals:',
    '  mode: "smart"',
    'agent:',
    '  max_turns: 60',
    '',
  );
  return lines.join('\n');
}

function buildHermesEnv(desired, apiKey) {
  return [
    '# Сгенерировано INFINITY-AGENT (Hermes backend).',
    'API_SERVER_ENABLED=true',
    'API_SERVER_HOST=127.0.0.1',
    `API_SERVER_PORT=${desired.apiPort}`,
    `API_SERVER_KEY=${apiKey}`,
    'API_SERVER_MODEL_NAME=hermes-agent',
    '',
  ].join('\n');
}

class HermesBackend {
  constructor({ rootDir, dataDir, appRoot = rootDir, fetchImpl = null, startTimeoutMs = DEFAULT_START_TIMEOUT_MS } = {}) {
    this.appRoot = appRoot;
    this.root = path.join(appRoot, 'HermesBackend');
    this.repoDir = path.join(this.root, 'hermes-agent');
    this.venvDir = path.join(this.root, 'venv');
    this.homeDir = path.join(this.root, 'home');
    this.logsDir = path.join(this.root, 'logs');
    this.binDir = path.join(this.root, 'bin');
    this.logFile = path.join(this.logsDir, 'backend.log');
    this.installLogFile = path.join(this.logsDir, 'install.log');
    this.metaFile = path.join(this.root, 'install.json');
    this.pidFile = path.join(this.logsDir, 'backend.pid');
    this.stateFile = path.join(dataDir, 'hermes-backend.json');
    this.fetchImpl = fetchImpl || ((...args) => fetch(...args));
    this.startTimeoutMs = startTimeoutMs;

    this.enabled = false;
    this.lastError = null;
    this.runtime = null; // { proc, pid, apiUrl, apiKey, configSig, modelId, startedAt, ready }
    this._serial = Promise.resolve();
    this._installPromise = null;
    this.installState = { running: false, stage: 'idle', percent: 0, message: '', error: null, startedAt: null, finishedAt: null };
    this._initialized = false;
  }

  initSync() {
    if (this._initialized) return;
    this._initialized = true;
    try {
      const st = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      this.enabled = st && st.enabled === true;
    } catch { this.enabled = false; }
  }

  async init() { this.initSync(); }

  hermesBin() {
    if (process.platform === 'win32') return path.join(this.venvDir, 'Scripts', 'hermes.exe');
    return path.join(this.venvDir, 'bin', 'hermes');
  }

  uvBinLocal() {
    return path.join(this.binDir, process.platform === 'win32' ? 'uv.exe' : 'uv');
  }

  isInstalled() {
    try {
      return fs.existsSync(this.hermesBin())
        && fs.existsSync(path.join(this.repoDir, 'pyproject.toml'))
        && fs.existsSync(path.join(this.repoDir, 'hermes_cli'))
        && fs.existsSync(path.join(this.repoDir, 'run_agent.py'));
    } catch { return false; }
  }

  readMeta() {
    try { return JSON.parse(fs.readFileSync(this.metaFile, 'utf8')); } catch { return null; }
  }

  persistEnabled() {
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      fs.writeFileSync(this.stateFile, JSON.stringify({ enabled: !!this.enabled, updatedAt: Date.now() }, null, 2), 'utf8');
    } catch { /* */ }
  }

  isEnabled() { this.initSync(); return this.enabled; }
  isRunning() { return !!(this.runtime && this.runtime.ready && this.runtime.proc && this.runtime.proc.exitCode === null); }

  computeDesired(modelInfo, workspaceOverride = null) {
    if (!modelInfo || !modelInfo.baseUrl) return null;
    const model = String(modelInfo.model || '').trim();
    if (!model) return null;
    const baseUrl = (normalizeBaseUrl(modelInfo.baseUrl) || '') + '/v1';
    let workspace = String(workspaceOverride || modelInfo.workspace || this.appRoot || '.');
    try { if (!fs.statSync(workspace).isDirectory()) workspace = this.appRoot; } catch { workspace = this.appRoot; }
    const apiKey = String(modelInfo.apiKey || '').trim();
    const contextLength = Number(modelInfo.contextLength) > 0 ? Math.round(Number(modelInfo.contextLength)) : null;
    const sig = sha256(JSON.stringify({
      model, baseUrl, apiKey: sha256(apiKey), workspace, contextLength,
      modelId: modelInfo.id || null, modelName: modelInfo.publicName || null,
    }));
    return {
      modelId: modelInfo.id || null, modelName: modelInfo.publicName || modelInfo.name || model,
      model, baseUrl, apiKey, contextLength, workspace, sig,
    };
  }

  /** Сгенерировать config.yaml и .env в HERMES_HOME под активную модель INFINITY-AGENT. */
  writeHermesConfig(desired, apiPort, apiKey) {
    fs.mkdirSync(this.homeDir, { recursive: true });
    fs.writeFileSync(path.join(this.homeDir, 'config.yaml'), buildHermesConfig(desired), 'utf8');
    fs.writeFileSync(path.join(this.homeDir, '.env'), buildHermesEnv({ ...desired, apiPort }, apiKey), 'utf8');
  }

  async _healthOk(apiUrl) {
    try {
      const r = await this.fetchImpl(apiUrl + '/health', { signal: AbortSignal.timeout(1200) });
      if (!r.ok) return false;
      const txt = await r.text();
      if (!txt) return true;
      try { const j = JSON.parse(txt); return j.status === 'ok' || !!j.platform; } catch { return true; }
    } catch { return false; }
  }

  async _apiReady(apiUrl, apiKey) {
    try {
      const r = await this.fetchImpl(apiUrl + '/v1/models', {
        headers: { Authorization: 'Bearer ' + apiKey }, signal: AbortSignal.timeout(2500),
      });
      return r.ok;
    } catch { return false; }
  }

  async _startRuntime(desired) {
    if (!this.isInstalled()) { const e = new Error('Hermes backend не установлен'); e.code = 'not_installed'; throw e; }
    const apiPort = await freePort();
    const gwPort = await freePort();
    const apiKey = crypto.randomBytes(24).toString('hex');
    this.writeHermesConfig(desired, apiPort, apiKey);
    fs.mkdirSync(this.logsDir, { recursive: true });
    try {
      if (fs.statSync(this.logFile).size > 4 * 1024 * 1024) fs.truncateSync(this.logFile, 0);
    } catch { /* новый файл */ }
    appendFileSafe(this.logFile, `\n[${nowIso()}] [INFINITY-AGENT] start Hermes backend: model=${desired.model} baseUrl=${desired.baseUrl} apiPort=${apiPort}\n`);
    const logFd = fs.openSync(this.logFile, 'a');
    let proc;
    try {
      proc = spawn(this.hermesBin(), ['gateway', 'run', '--no-supervise', '--listen', `127.0.0.1:${gwPort}`], {
        cwd: this.root,
        env: {
          ...process.env,
          HERMES_HOME: this.homeDir,
          PYTHONUNBUFFERED: '1',
          PYTHONIOENCODING: 'utf-8',
          PYTHONUTF8: '1',
          NO_COLOR: '1',
          HERMES_DESKTOP: '',
        },
        windowsHide: true,
        stdio: ['ignore', logFd, logFd],
        detached: process.platform !== 'win32',
      });
    } finally {
      try { fs.closeSync(logFd); } catch { /* */ }
    }
    const runtime = { proc, pid: proc.pid, apiUrl: `http://127.0.0.1:${apiPort}`, apiKey, configSig: desired.sig, modelId: desired.modelId, model: desired.model, modelName: desired.modelName, startedAt: Date.now(), ready: false };
    this.runtime = runtime;
    try { fs.writeFileSync(this.pidFile, String(proc.pid), 'utf8'); } catch { /* */ }
    let exited = null;
    proc.once('exit', (code, signal) => { exited = { code, signal }; if (this.runtime === runtime) runtime.ready = false; });
    const t0 = Date.now();
    const timeout = Math.max(10000, Number(this.startTimeoutMs) || DEFAULT_START_TIMEOUT_MS);
    while (Date.now() - t0 < timeout) {
      if (exited) break;
      if (await this._healthOk(runtime.apiUrl)) {
        if (await this._apiReady(runtime.apiUrl, apiKey)) {
          runtime.ready = true;
          appendFileSafe(this.logFile, `[${nowIso()}] [INFINITY-AGENT] Hermes backend ready (${Math.round((Date.now() - t0) / 100) / 10}s)\n`);
          return runtime;
        }
      }
      await sleep(300);
    }
    const tail = redactAndTrim(readTail(this.logFile, 4000), 1800);
    this._killRuntimeSync(runtime);
    this.runtime = null;
    const reason = exited ? `процесс Hermes завершился (код ${exited.code}${exited.signal ? ', ' + exited.signal : ''})` : `Hermes не ответил за ${Math.round(timeout / 1000)} с`;
    const err = new Error(`Не удалось запустить Hermes backend: ${reason}${tail ? '. Лог: ' + tail : ''}`);
    err.code = 'start_failed';
    throw err;
  }

  _killRuntimeSync(runtime = null) {
    const rt = runtime || this.runtime;
    if (!rt || !rt.proc || !rt.pid) return;
    try { killTreeProcess(rt.proc, true); } catch { /* */ }
    try { fs.rmSync(this.pidFile, { force: true }); } catch { /* */ }
  }

  async stopRuntime() {
    const rt = this.runtime;
    this.runtime = null;
    if (!rt || !rt.proc) return;
    const proc = rt.proc;
    try {
      if (proc.exitCode === null) {
        const exited = new Promise((resolve) => { proc.once('exit', resolve); setTimeout(resolve, 2500); });
        killTreeProcess(proc, true);
        await exited;
        if (proc.exitCode === null) killTreeProcess(proc, true);
      }
    } catch { /* */ }
    try { fs.rmSync(this.pidFile, { force: true }); } catch { /* */ }
  }

  killSync() {
    try { this._killRuntimeSync(this.runtime); } catch { /* */ }
    this.runtime = null;
    try { fs.rmSync(this.pidFile, { force: true }); } catch { /* */ }
  }

  async _ensureReadyUnlocked(desired) {
    if (this.runtime && this.isRunning() && this.runtime.configSig === desired.sig) return this.runtime;
    if (this.runtime) await this.stopRuntime();
    // Убить возможный осиротевший процесс от прошлого запуска
    try {
      const oldPid = Number(fs.readFileSync(this.pidFile, 'utf8').trim());
      if (oldPid > 0) {
        if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(oldPid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        else { try { process.kill(-oldPid, 'SIGKILL'); } catch { try { process.kill(oldPid, 'SIGKILL'); } catch { /* */ } } }
      }
    } catch { /* нет pid-файла */ }
    try { fs.rmSync(this.pidFile, { force: true }); } catch { /* */ }
    return this._startRuntime(desired);
  }

  /** Гарантировать запущенный Hermes с конфигом под текущую модель; при смене модели перезапустить. */
  ensureReady(modelInfo, workspace = null) {
    const desired = this.computeDesired(modelInfo, workspace);
    if (!desired) return Promise.reject(Object.assign(new Error('Нет активной модели с адресом API и именем модели для Hermes'), { code: 'no_model' }));
    const p = this._serial.catch(() => {}).then(() => this._ensureReadyUnlocked(desired));
    this._serial = p.catch(() => {});
    return p;
  }

  async enable(modelInfo, workspace = null) {
    const desired = this.computeDesired(modelInfo, workspace);
    if (!desired) throw Object.assign(new Error('Сначала выбери активную модель с адресом API и именем модели'), { code: 'no_model' });
    if (!this.isInstalled()) throw Object.assign(new Error('Hermes backend не установлен — скачай его в настройках'), { code: 'not_installed' });
    try {
      const rt = await this.ensureReady(modelInfo, workspace);
      this.enabled = true;
      this.lastError = null;
      this.persistEnabled();
      return rt;
    } catch (e) {
      this.lastError = e.message || String(e);
      throw e;
    }
  }

  async disable() {
    this.enabled = false;
    this.lastError = null;
    this.persistEnabled();
    await this._serial.catch(() => {});
    await this.stopRuntime();
  }

  /** Фоновое применение смены активной модели/рабочей папки, если Hermes включён. */
  scheduleApply(modelInfo, workspace = null) {
    if (!this.isEnabled() || !this.isInstalled()) return;
    const desired = this.computeDesired(modelInfo, workspace);
    if (!desired) return;
    if (this.runtime && this.isRunning() && this.runtime.configSig === desired.sig) return;
    this.ensureReady(modelInfo, workspace)
      .then(() => { if (this.enabled) this.lastError = null; })
      .catch((e) => { this.lastError = e.message || String(e); });
  }

  async autoStart(modelInfo, workspace = null) {
    this.initSync();
    if (!this.enabled) return;
    if (!this.isInstalled()) { this.lastError = 'Hermes backend не установлен'; return; }
    try {
      await this.ensureReady(modelInfo, workspace);
      this.lastError = null;
    } catch (e) { this.lastError = e.message || String(e); }
  }

  getLogs(maxBytes = 8000) { return redactSecrets(readTail(this.logFile, maxBytes)); }
  getInstallLog(maxBytes = 6000) { return redactSecrets(readTail(this.installLogFile, maxBytes)); }

  publicStatus(modelInfo = null, workspace = null) {
    this.initSync();
    const meta = this.readMeta();
    const installed = this.isInstalled();
    const desired = installed ? this.computeDesired(modelInfo, workspace) : null;
    const running = this.isRunning();
    const activeModel = desired ? {
      id: desired.modelId, name: desired.modelName, model: desired.model,
      baseUrl: desired.baseUrl, contextLength: desired.contextLength || null,
    } : (modelInfo ? {
      id: modelInfo.id || null, name: modelInfo.publicName || modelInfo.name || modelInfo.model || '',
      model: modelInfo.model || null, baseUrl: modelInfo.baseUrl || null, contextLength: modelInfo.contextLength || null,
    } : null);
    const needsApply = !!(this.enabled && installed && desired && (!running || this.runtime.configSig !== desired.sig));
    return {
      installed, enabled: !!this.enabled, running,
      ready: running,
      needsApply,
      version: meta && (meta.tag || meta.version) ? (meta.tag || meta.version) : (installed ? 'unknown' : null),
      installedAt: meta && meta.installedAt ? meta.installedAt : null,
      folder: 'HermesBackend',
      folderPath: this.root,
      install: {
        running: !!this.installState.running, stage: this.installState.stage || 'idle',
        percent: Math.max(0, Math.min(100, Math.round(Number(this.installState.percent) || 0))),
        message: this.installState.message || '', error: this.installState.error || null,
        startedAt: this.installState.startedAt || null, finishedAt: this.installState.finishedAt || null,
      },
      activeModel,
      appliedModel: running ? { id: this.runtime.modelId || null, model: this.runtime.model || null, name: this.runtime.modelName || this.runtime.model || '' } : null,
      apiUrl: running ? this.runtime.apiUrl : null,
      error: this.lastError || (this.installState.error || null),
      logTail: redactSecrets(readTail(this.logFile, 5000)),
      installLogTail: redactSecrets(readTail(this.installLogFile, 4000)),
    };
  }

  // ---------- Установка: скачивание последнего релиза Hermes из GitHub + uv sync ----------

  _setInstall(patch) {
    this.installState = { ...this.installState, ...patch };
  }

  startInstall({ force = false } = {}) {
    if (this.installState.running) return { started: false, running: true };
    if (this.isInstalled() && !force) return { started: false, running: false, installed: true };
    this._setInstall({ running: true, stage: 'starting', percent: 0, message: 'Подготовка…', error: null, startedAt: Date.now(), finishedAt: null });
    try { fs.mkdirSync(this.logsDir, { recursive: true }); fs.writeFileSync(this.installLogFile, '', 'utf8'); } catch { /* */ }
    this._installPromise = this._doInstall({ force })
      .then(() => { this._setInstall({ running: false, stage: 'done', percent: 100, message: 'Hermes backend установлен', finishedAt: Date.now(), error: null }); })
      .catch((e) => {
        const msg = redactAndTrim(e && e.message || e, 1500);
        this._setInstall({ running: false, stage: 'error', message: 'Ошибка установки', error: msg, finishedAt: Date.now() });
        appendFileSafe(this.installLogFile, `\n[ОШИБКА] ${msg}\n`);
      });
    return { started: true, running: true };
  }

  async installAndWait(opts = {}) {
    this.startInstall(opts);
    if (this._installPromise) await this._installPromise;
    if (this.installState.error) throw new Error(this.installState.error);
    return this.publicStatus(null, null);
  }

  _installLog(line) {
    appendFileSafe(this.installLogFile, line.endsWith('\n') ? line : line + '\n');
  }

  async _fetchJson(url, timeoutMs = 30000) {
    const r = await this.fetchImpl(url, {
      headers: { 'User-Agent': 'INFINITY-AGENT-HermesBackend', Accept: 'application/vnd.github+json', 'Accept-Encoding': 'gzip, br' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) {
      const txt = await r.text().catch(() => '');
      const err = new Error(`GitHub API ${r.status} ${url}: ${txt.slice(0, 200)}`);
      err.status = r.status;
      throw err;
    }
    return r.json();
  }

  async _resolveLatestTag() {
    // 1) GitHub API releases/latest (с повтором: первый запрос может быть медленным)
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const rel = await this._fetchJson(`${GITHUB_API}/repos/${REPO_SLUG}/releases/latest`, 30000);
        const tag = String(rel && (rel.tag_name || rel.name) || '').trim();
        if (tag) return tag;
      } catch (e) {
        this._installLog(`[release] releases/latest (попытка ${attempt + 1}): ${e.message}`);
      }
    }
    // 2) Редирект страницы последнего релиза (лёгкий запрос без API-лимита)
    try {
      const r = await this.fetchImpl(`https://github.com/${REPO_SLUG}/releases/latest`, {
        headers: { 'User-Agent': 'INFINITY-AGENT-HermesBackend' }, redirect: 'follow', signal: AbortSignal.timeout(30000),
      });
      const m = String(r.url || '').match(/\/releases\/tag\/([^/?#]+)/);
      if (m && m[1]) return decodeURIComponent(m[1]);
    } catch (e) { this._installLog(`[release] github releases/latest redirect: ${e.message}`); }
    // 3) Список релизов — только стабильные (не draft/prerelease)
    try {
      const list = await this._fetchJson(`${GITHUB_API}/repos/${REPO_SLUG}/releases?per_page=10`, 30000);
      const rel = Array.isArray(list) ? list.find((x) => x && !x.draft && !x.prerelease && x.tag_name) : null;
      if (rel) return String(rel.tag_name).trim();
    } catch (e) { this._installLog(`[release] releases list: ${e.message}`); }
    // 4) Теги только в формате vX.Y.Z
    try {
      const tags = await this._fetchJson(`${GITHUB_API}/repos/${REPO_SLUG}/tags?per_page=30`, 30000);
      const tag = Array.isArray(tags) ? (tags.map((t) => String(t && t.name || '').trim()).find((t) => /^v\d+\.\d+\.\d+$/.test(t)) || '') : '';
      if (tag) return tag;
    } catch (e) { this._installLog(`[release] tags: ${e.message}`); }
    throw new Error('Не удалось определить последнюю версию Hermes в GitHub — проверь интернет и повтори');
  }

  _shouldDownloadPath(p) {
    const s = String(p || '');
    if (!s || s.endsWith('/')) return false;
    const segs = s.split('/');
    const top = segs[0];
    if (SKIP_TOP_DIRS.has(top)) return false;
    if (segs.some((x) => x === '__pycache__' || x === 'node_modules' || x === '.git')) return false;
    if (/\.(pyc|pyo|so|dll|exe|pyd|png|jpg|jpeg|gif|webp|mp4|mov|zip|tar|gz|whl)$/i.test(s) && top !== 'assets' && top !== 'locales') return false;
    return true;
  }

  async _downloadRawTree(tag, destDir) {
    this._setInstall({ stage: 'tree', percent: 4, message: `Получение списка файлов Hermes ${tag}…` });
    const tree = await this._fetchJson(`${GITHUB_API}/repos/${REPO_SLUG}/git/trees/${encodeURIComponent(tag)}?recursive=1`, 60000);
    if (!tree || !Array.isArray(tree.tree)) throw new Error('GitHub вернул пустое дерево репозитория');
    if (tree.truncated) throw new Error('Список файлов репозитория слишком большой (truncated)');
    const files = tree.tree.filter((x) => x && x.type === 'blob' && this._shouldDownloadPath(x.path));
    if (!files.length) throw new Error('В релизе Hermes не найдено файлов для загрузки');
    const totalBytes = files.reduce((a, x) => a + (Number(x.size) || 0), 0) || 1;
    const totalFiles = files.length;
    this._installLog(`[download] ${tag}: файлов ${totalFiles}, ${Math.round(totalBytes / 1024 / 1024)} МБ (raw.githubusercontent.com)`);
    fs.mkdirSync(destDir, { recursive: true });
    let next = 0, done = 0, bytes = 0, lastUpdate = 0;
    const failures = [];
    let fatal = null;
    const setProgress = (force = false) => {
      const now = Date.now();
      if (!force && now - lastUpdate < 250) return;
      lastUpdate = now;
      const pct = 6 + Math.round((done / totalFiles) * 58);
      const mb = (bytes / 1024 / 1024).toFixed(1);
      this._setInstall({ stage: 'download', percent: pct, message: `Скачивание Hermes ${tag}: ${done}/${totalFiles} файлов (${mb} МБ)` });
    };
    setProgress(true);
    const worker = async () => {
      while (!fatal) {
        const i = next++;
        if (i >= files.length) return;
        const f = files[i];
        const rel = String(f.path);
        const url = `${RAW_BASE}/${REPO_SLUG}/${encodeURIComponent(tag)}/${rel.split('/').map(encodeURIComponent).join('/')}`;
        let ok = false;
        let lastErr = '';
        for (let attempt = 0; attempt < 3 && !fatal; attempt++) {
          try {
            const r = await this.fetchImpl(url, {
              headers: { 'User-Agent': 'INFINITY-AGENT-HermesBackend', 'Accept-Encoding': 'gzip, br' },
              signal: AbortSignal.timeout(30000),
            });
            if (!r.ok) { lastErr = `HTTP ${r.status}`; if (r.status === 404) break; }
            else {
              const buf = Buffer.from(await r.arrayBuffer());
              const out = path.join(destDir, ...rel.split('/'));
              fs.mkdirSync(path.dirname(out), { recursive: true });
              fs.writeFileSync(out, buf);
              bytes += buf.length;
              ok = true;
              break;
            }
          } catch (e) { lastErr = e.message || String(e); }
          await sleep(250 * (attempt + 1));
        }
        if (!ok) {
          failures.push(`${rel} (${lastErr || 'ошибка'})`);
          if (failures.length >= 8) fatal = new Error(`Не удалось скачать файлы Hermes: ${failures.slice(0, 8).join('; ')}`);
        }
        done++;
        setProgress();
      }
    };
    const workers = Array.from({ length: Math.min(DOWNLOAD_CONCURRENCY, files.length) }, () => worker());
    await Promise.all(workers);
    setProgress(true);
    if (fatal) throw fatal;
    if (failures.length) throw new Error(`Не удалось скачать файлы Hermes: ${failures.slice(0, 8).join('; ')}`);
    this._installLog(`[download] готово: ${done} файлов, ${(bytes / 1024 / 1024).toFixed(1)} МБ`);
    // Проверка обязательных файлов
    const essential = ['pyproject.toml', 'uv.lock', 'run_agent.py', 'hermes_cli/main.py', 'gateway/platforms/api_server.py'];
    const missing = essential.filter((f) => !fs.existsSync(path.join(destDir, ...f.split('/'))));
    if (missing.length) throw new Error('В скачанном Hermes отсутствуют файлы: ' + missing.join(', '));
  }

  async _downloadTarballFallback(tag, destDir) {
    this._setInstall({ stage: 'download', percent: 10, message: `Скачивание архива Hermes ${tag}…` });
    const url = `https://codeload.github.com/${REPO_SLUG}/tar.gz/refs/tags/${encodeURIComponent(tag)}`;
    const r = await this.fetchImpl(url, { headers: { 'User-Agent': 'INFINITY-AGENT-HermesBackend' }, signal: AbortSignal.timeout(600000) });
    if (!r.ok) throw new Error(`Не удалось скачать архив Hermes: HTTP ${r.status}`);
    const total = Number(r.headers.get('content-length')) || 0;
    const tmpFile = path.join(this.root, `.download-${Date.now()}.tar.gz`);
    fs.mkdirSync(path.dirname(tmpFile), { recursive: true });
    const reader = r.body.getReader();
    const ws = fs.createWriteStream(tmpFile);
    let got = 0, last = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        ws.write(Buffer.from(value));
        got += value.length;
        if (Date.now() - last > 400) {
          last = Date.now();
          const pct = total ? 10 + Math.round((got / total) * 45) : 20;
          this._setInstall({ percent: pct, message: `Скачивание архива Hermes: ${(got / 1048576).toFixed(1)}${total ? '/' + (total / 1048576).toFixed(1) : ''} МБ` });
        }
      }
    } finally {
      await new Promise((res) => { ws.end(res); });
    }
    this._setInstall({ stage: 'extract', percent: 56, message: 'Распаковка архива Hermes…' });
    const extractDir = path.join(this.root, `.extract-${Date.now()}`);
    fs.mkdirSync(extractDir, { recursive: true });
    const tarRes = await runProcess('tar', ['-xzf', tmpFile, '-C', extractDir], { timeoutMs: 300000 });
    try { fs.rmSync(tmpFile, { force: true }); } catch { /* */ }
    if (!tarRes.ok) { try { fs.rmSync(extractDir, { recursive: true, force: true }); } catch { /* */ } throw new Error('Не удалось распаковать архив Hermes: ' + redactAndTrim(tarRes.err || tarRes.out, 400)); }
    const top = fs.readdirSync(extractDir).map((n) => path.join(extractDir, n)).find((p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } });
    if (!top) throw new Error('Архив Hermes пуст или имеет неожиданную структуру');
    fs.mkdirSync(destDir, { recursive: true });
    for (const n of fs.readdirSync(top)) {
      if (SKIP_TOP_DIRS.has(n)) continue;
      fs.renameSync(path.join(top, n), path.join(destDir, n));
    }
    try { fs.rmSync(extractDir, { recursive: true, force: true }); } catch { /* */ }
  }

  _findUv() {
    const isWin = process.platform === 'win32';
    const name = isWin ? 'uv.exe' : 'uv';
    const candidates = [];
    if (process.env.FERST_UV_BIN) candidates.push(process.env.FERST_UV_BIN);
    candidates.push(this.uvBinLocal());
    for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
      if (dir) candidates.push(path.join(dir.replace(/^"|"$/g, ''), name));
    }
    if (isWin) {
      if (process.env.LOCALAPPDATA) candidates.push(path.join(process.env.LOCALAPPDATA, 'hermes', 'bin', 'uv.exe'));
      if (process.env.USERPROFILE) candidates.push(path.join(process.env.USERPROFILE, '.local', 'bin', 'uv.exe'), path.join(process.env.USERPROFILE, '.cargo', 'bin', 'uv.exe'));
    } else {
      const home = os.homedir();
      candidates.push(path.join(home, '.local', 'bin', 'uv'), path.join(home, '.cargo', 'bin', 'uv'), '/usr/local/bin/uv', '/usr/bin/uv');
    }
    for (const c of candidates) {
      try { if (c && fs.existsSync(c) && fs.statSync(c).isFile()) return path.resolve(c); } catch { /* */ }
    }
    return null;
  }

  async _ensureUv() {
    let uv = this._findUv();
    if (uv) return uv;
    this._setInstall({ stage: 'uv', percent: 66, message: 'Скачивание uv (менеджер Python-окружения)…' });
    const isWin = process.platform === 'win32';
    const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
    let asset;
    if (isWin) asset = `uv-${arch}-pc-windows-msvc.zip`;
    else if (process.platform === 'darwin') asset = `uv-${arch}-apple-darwin.tar.gz`;
    else asset = `uv-${arch}-unknown-linux-gnu.tar.gz`;
    const url = `${UV_RELEASE}/${asset}`;
    const r = await this.fetchImpl(url, { headers: { 'User-Agent': 'INFINITY-AGENT-HermesBackend' }, signal: AbortSignal.timeout(120000) });
    if (!r.ok) throw new Error(`Не удалось скачать uv (${r.status}). Установи uv вручную (https://docs.astral.sh/uv/) и повтори.`);
    const buf = Buffer.from(await r.arrayBuffer());
    fs.mkdirSync(this.binDir, { recursive: true });
    const archive = path.join(this.binDir, asset);
    fs.writeFileSync(archive, buf);
    const ex = await runProcess('tar', ['-xf', archive, '-C', this.binDir], { timeoutMs: 60000 });
    try { fs.rmSync(archive, { force: true }); } catch { /* */ }
    if (!ex.ok) throw new Error('Не удалось распаковать uv: ' + redactAndTrim(ex.err || ex.out, 300));
    // Иногда архив распаковывается в подпапку
    const candidates = [this.uvBinLocal(), path.join(this.binDir, 'uv', process.platform === 'win32' ? 'uv.exe' : 'uv')];
    let found = '';
    for (const dir of fs.readdirSync(this.binDir)) {
      const p = path.join(this.binDir, dir, process.platform === 'win32' ? 'uv.exe' : 'uv');
      if (fs.existsSync(p)) { candidates.push(p); break; }
    }
    for (const c of candidates) { try { if (fs.existsSync(c) && fs.statSync(c).isFile()) { found = path.resolve(c); break; } } catch { /* */ } }
    if (!found) throw new Error('uv скачан, но исполняемый файл не найден');
    uv = found;
    try { if (process.platform !== 'win32') fs.chmodSync(uv, 0o755); } catch { /* */ }
    return uv;
  }

  async _uvSync(uv) {
    this._setInstall({ stage: 'deps', percent: 72, message: 'Установка Python-окружения Hermes (Python 3.14, uv sync)…' });
    this._installLog('[deps] uv sync --frozen --no-dev --python 3.14');
    this._installLog(`[deps] проект: ${this.repoDir}`);
    this._installLog(`[deps] окружение: ${this.venvDir}`);
    const env = {
      ...process.env,
      UV_PROJECT_ENVIRONMENT: this.venvDir,
      UV_NO_PROGRESS: '1',
      PYTHONIOENCODING: 'utf-8',
      PYTHONUTF8: '1',
    };
    let lastPct = 72;
    const res = await runProcess(uv, ['sync', '--project', this.repoDir, '--frozen', '--no-dev', '--python', '3.14'], {
      cwd: this.repoDir, env, timeoutMs: 15 * 60 * 1000,
      onOutput: (chunk) => {
        const s = String(chunk || '');
        if (!s.trim()) return;
        this._installLog(s);
        // прогресс по строкам вида "+ package==version" / "Installed N packages"
        const lines = s.split(/\r?\n/).filter((l) => l.trim());
        if (lines.length) {
          lastPct = Math.min(95, lastPct + 1);
          this._setInstall({ percent: lastPct, message: `Установка зависимостей Hermes: ${redactAndTrim(lines[lines.length - 1], 90)}` });
        }
      },
    });
    if (!res.ok) {
      const tail = redactAndTrim((res.out || '') + '\n' + (res.err || ''), 1800);
      throw new Error(`uv sync завершился с ошибкой${res.timedOut ? ' (таймаут)' : ' (код ' + res.code + ')'}: ${tail}`);
    }
    if (!fs.existsSync(this.hermesBin())) throw new Error('После uv sync не найден hermes.exe/hermes в venv');
  }

  async _doInstall({ force = false } = {}) {
    this._installLog(`[${nowIso()}] Установка Hermes backend в ${this.root}`);
    fs.mkdirSync(this.root, { recursive: true });
    fs.mkdirSync(this.logsDir, { recursive: true });
    // Не даём работать старому процессу во время обновления
    try { await this.stopRuntime(); } catch { /* */ }
    const tag = await this._resolveLatestTag();
    this._installLog(`[release] последний релиз: ${tag}`);
    const srcTmp = path.join(this.root, `.src-${Date.now()}`);
    let sourceMethod = 'raw-tree';
    try {
      try {
        await this._downloadRawTree(tag, srcTmp);
      } catch (e) {
        if (e && /truncated|слишком большой/i.test(e.message || '')) {
          this._installLog(`[download] raw tree недоступен (${e.message}), пробую архив…`);
          try { fs.rmSync(srcTmp, { recursive: true, force: true }); } catch { /* */ }
          sourceMethod = 'tarball';
          await this._downloadTarballFallback(tag, srcTmp);
        } else {
          throw e;
        }
      }
      // Заменяем исходники (только нашу папку hermes-agent)
      if (fs.existsSync(this.repoDir)) {
        const stamp = Date.now();
        try { fs.renameSync(this.repoDir, path.join(this.root, `.old-repo-${stamp}`)); } catch { fs.rmSync(this.repoDir, { recursive: true, force: true }); }
        try { fs.rmSync(path.join(this.root, `.old-repo-${stamp}`), { recursive: true, force: true }); } catch { /* */ }
      }
      try { fs.renameSync(srcTmp, this.repoDir); } catch { fs.cpSync(srcTmp, this.repoDir, { recursive: true }); fs.rmSync(srcTmp, { recursive: true, force: true }); }
    } catch (e) {
      try { fs.rmSync(srcTmp, { recursive: true, force: true }); } catch { /* */ }
      throw e;
    }
    this._setInstall({ stage: 'uv', percent: 64, message: 'Подготовка uv…' });
    const uv = await this._ensureUv();
    // Для обновления окружение пересоздаём (чистая установка)
    if (force) { try { fs.rmSync(this.venvDir, { recursive: true, force: true }); } catch { /* */ } }
    await this._uvSync(uv);
    // Проверка запуска CLI (--version) в изолированном home
    try { fs.mkdirSync(this.homeDir, { recursive: true }); } catch { /* */ }
    this._setInstall({ stage: 'verify', percent: 97, message: 'Проверка Hermes CLI…' });
    const ver = await runProcess(this.hermesBin(), ['--version'], {
      cwd: this.root, env: { ...process.env, HERMES_HOME: this.homeDir, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', NO_COLOR: '1' }, timeoutMs: 60000,
    });
    if (!ver.ok) throw new Error('Hermes установлен, но не запускается: ' + redactAndTrim((ver.out || '') + '\n' + (ver.err || ''), 1000));
    const verLine = String(ver.out || '').split(/\r?\n/).find((l) => /Hermes/i.test(l)) || tag;
    const meta = {
      tag, source: sourceMethod, installedAt: nowIso(), versionLine: redactAndTrim(verLine, 160),
      python: '3.14', executable: path.relative(this.root, this.hermesBin()).replace(/\\/g, '/'),
    };
    fs.writeFileSync(this.metaFile, JSON.stringify(meta, null, 2), 'utf8');
    this._installLog(`[${nowIso()}] Готово: ${tag} (${sourceMethod}); ${verLine}`);
    this.lastError = null;
  }
}

module.exports = {
  HermesBackend,
  buildHermesConfig,
  buildHermesEnv,
  redactSecrets,
  readTail,
  yamlScalar,
};
