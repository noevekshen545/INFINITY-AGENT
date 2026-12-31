'use strict';
/**
 * Установка локальных голосовых движков INFINITY-AGENT в один клик:
 *  - Whisper (faster-whisper): pip-пакеты + выбранная модель в data/voice-engines/whisper,
 *    автонастройка движка (python, siteDir, model, modelPath) и подключение как активного STT;
 *  - Silero (TTS): pip torch (CPU) + numpy, определение последней версии модели Silero,
 *    предзагрузка/проверка синтеза, автонастройка движка (python, siteDir, torchHome, model='latest')
 *    и подключение как активного TTS. Версия Silero всегда выбирается последняя.
 *
 * Прогресс/лог установки доступны через job-объекты (POST /api/voice/install + GET /status).
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const runtimeTools = require('./runtime-tools');
const voiceLib = require('./voice');

const HELPER_DIR = path.join(__dirname, '..', 'tools', 'voice');
const WHISPER_MODELS = ['tiny', 'base', 'small', 'medium', 'large-v3', 'large-v3-turbo'];
const DEFAULT_TORCH_INDEX = 'https://download.pytorch.org/whl/cpu';
const GET_PIP_URL = 'https://bootstrap.pypa.io/get-pip.py';

function trim(s, n = 500) { return String(s == null ? '' : s).trim().slice(0, n); }
function shortErr(res) {
  const t = String((res && (res.stderr || res.stdout)) || '').trim();
  const lines = t.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  return (lines.slice(-4).join(' | ') || ('код ' + (res && res.code))).slice(0, 600);
}
function cleanModelName(m) {
  const s = trim(m, 80).toLowerCase();
  return WHISPER_MODELS.includes(s) ? s : 'small';
}

class VoiceInstaller {
  constructor({ dataDir }) {
    this.dataDir = path.resolve(dataDir || path.join(process.cwd(), 'data'));
    this.root = path.join(this.dataDir, 'voice-engines');
    this.jobs = new Map();
  }

  _log(job, line) {
    const s = String(line == null ? '' : line).replace(/\s+$/, '');
    if (!s) return;
    for (const part of s.split(/\r?\n/)) {
      const l = part.trim();
      if (!l) continue;
      job.log.push(l.slice(0, 500));
      if (job.log.length > 300) job.log.splice(0, job.log.length - 300);
      job.lastLine = l.slice(0, 300);
    }
  }

  publicJob(job) {
    if (!job) return null;
    return {
      jobId: job.id,
      target: job.target,
      kind: job.kind,
      model: job.model || null,
      version: job.version || null,
      status: job.status,
      stage: job.stage,
      message: job.message,
      lastLine: job.lastLine || '',
      logTail: job.log.slice(-15).join('\n'),
      python: job.python || '',
      error: job.error || null,
      result: job.result || null,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt || null,
    };
  }

  getJob(id) {
    const job = this.jobs.get(String(id || ''));
    if (job) return this.publicJob(job);
    return null;
  }

  listJobs() {
    this._prune();
    return [...this.jobs.values()].map((j) => this.publicJob(j));
  }

  _prune() {
    const cutoff = Date.now() - 2 * 3600 * 1000;
    for (const [id, j] of this.jobs) {
      if (j.status !== 'running' && (j.finishedAt || j.startedAt) < cutoff) this.jobs.delete(id);
    }
  }

  /** Запустить установку; возвращает publicJob. */
  start({ ctx, kind, target, model, engineId, persist, explicitPython = '' } = {}) {
    this._prune();
    let tgt = trim(target, 20).toLowerCase();
    if (tgt === 'faster-whisper') tgt = 'whisper';
    if (!['whisper', 'silero'].includes(tgt)) throw new Error('Неизвестный движок для установки: ' + target);
    const k = tgt === 'silero' ? 'tts' : 'stt';
    if (kind && kind !== k) throw new Error('Несовпадение типа движка и цели установки');
    const running = [...this.jobs.values()].find((j) => j.status === 'running' && j.target === tgt);
    if (running) return this.publicJob(running);
    const job = {
      id: 'vi-' + crypto.randomBytes(6).toString('hex'),
      target: tgt, kind: k, model: tgt === 'whisper' ? cleanModelName(model) : null,
      status: 'running', stage: 'queued', message: 'Подготовка установки…', lastLine: '',
      log: [], startedAt: Date.now(), finishedAt: null, error: null, result: null, version: null,
    };
    this.jobs.set(job.id, job);
    const enginesList = ctx && ctx.settings && ctx.settings.voice && Array.isArray(ctx.settings.voice.engines) ? ctx.settings.voice.engines : [];
    const matching = enginesList.filter((e) => e && ((tgt === 'whisper' && e.type === 'faster-whisper') || (tgt === 'silero' && e.type === 'silero')));
    const byId = engineId ? matching.find((e) => e.id === String(engineId)) : null;
    const explicit = explicitPython || (byId && byId.python) || (matching.find((e) => e.python) || {}).python || '';
    this._runJob(job, { ctx, persist, engineId, explicitPython: explicit }).catch((e) => {
      job.status = 'error';
      job.stage = 'error';
      job.error = (e && e.message) || String(e);
      job.message = 'Ошибка установки: ' + job.error;
      job.finishedAt = Date.now();
      this._log(job, '[ERROR] ' + job.error);
    });
    return this.publicJob(job);
  }

  _siteEnv(siteDir, torchHome = '') {
    const env = runtimeTools.augmentEnv(process.env);
    env.FERST_VOICE_SITE = siteDir || '';
    env.PYTHONUTF8 = '1';
    env.PYTHONIOENCODING = 'utf-8';
    env.PIP_DISABLE_PIP_VERSION_CHECK = '1';
    const extraDirs = [];
    if (siteDir) {
      for (const rel of ['', 'torch/lib', 'torch/bin', 'ctranslate2', 'onnxruntime/capi', 'numpy.libs', 'av.libs', 'PyAV.libs']) {
        const d = rel ? path.join(siteDir, ...rel.split('/')) : siteDir;
        try { if (fs.existsSync(d) && fs.statSync(d).isDirectory() && !extraDirs.includes(d)) extraDirs.push(d); } catch { /* */ }
      }
      try {
        for (const name of fs.readdirSync(siteDir)) {
          if (/\.libs$/i.test(name)) {
            const d = path.join(siteDir, name);
            try { if (fs.statSync(d).isDirectory() && !extraDirs.includes(d)) extraDirs.push(d); } catch { /* */ }
          }
        }
      } catch { /* */ }
      if (process.platform === 'win32') {
        const key = Object.prototype.hasOwnProperty.call(env, 'Path') && !Object.prototype.hasOwnProperty.call(env, 'PATH') ? 'Path' : 'PATH';
        env[key] = [...extraDirs, String(env[key] || env.PATH || '')].filter(Boolean).join(path.delimiter);
      } else {
        env.LD_LIBRARY_PATH = [...extraDirs, String(env.LD_LIBRARY_PATH || '')].filter(Boolean).join(':');
        env.DYLD_LIBRARY_PATH = env.LD_LIBRARY_PATH;
      }
    }
    if (torchHome) env.TORCH_HOME = torchHome;
    return env;
  }

  _spawnCapture(cmd, args, { timeoutMs = 15000, env = null, cwd = null } = {}) {
    return new Promise((resolve) => {
      let child;
      try {
        child = spawn(cmd, args, {
          cwd: cwd || undefined, env: env || runtimeTools.augmentEnv(process.env),
          windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (e) {
        resolve({ code: -1, stdout: '', stderr: String(e.message || e) });
        return;
      }
      const out = [], err = [];
      let done = false;
      const finish = (r) => { if (done) return; done = true; clearTimeout(timer); resolve(r); };
      const timer = setTimeout(() => {
        try { if (process.platform === 'win32' && child.pid) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 3000 }); else child.kill(); } catch { /* */ }
        finish({ code: -2, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), timedOut: true });
      }, Math.max(1000, timeoutMs));
      child.stdout.on('data', (d) => { if (out.length < 64) out.push(d); });
      child.stderr.on('data', (d) => { if (err.length < 64) err.push(d); });
      child.on('error', (e) => finish({ code: -1, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') + String(e.message || e) }));
      child.on('close', (code) => finish({ code: code == null ? -1 : code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }));
    });
  }

  _runStream(job, cmd, args, { timeoutMs = 2400000, env = null, cwd = null } = {}) {
    return new Promise((resolve) => {
      let child;
      try {
        child = spawn(cmd, args, {
          cwd: cwd || undefined, env: env || runtimeTools.augmentEnv(process.env),
          windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (e) {
        resolve({ code: -1, stdout: '', stderr: String(e.message || e) });
        return;
      }
      const outChunks = [], errChunks = [];
      let outLen = 0, errLen = 0;
      const MAX = 4 * 1024 * 1024;
      let done = false;
      let lineCarry = '';
      const ingest = (buf, isErr) => {
        const text = buf.toString('utf8');
        if (!isErr) {
          if (outLen < MAX) { outChunks.push(buf); outLen += buf.length; }
        } else if (errLen < MAX) {
          errChunks.push(buf); errLen += buf.length;
        }
        lineCarry += text;
        const parts = lineCarry.split(/\r?\n|\r/);
        lineCarry = parts.pop() || '';
        for (const line of parts) if (line.trim()) this._log(job, line);
        if (lineCarry.length > 2000) { this._log(job, lineCarry.slice(-1000)); lineCarry = ''; }
      };
      const finish = (r) => {
        if (done) return; done = true; clearTimeout(timer);
        try { if (lineCarry.trim()) this._log(job, lineCarry); } catch { /* */ }
        resolve(r);
      };
      const timer = setTimeout(() => {
        try { if (process.platform === 'win32' && child.pid) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 3000 }); else child.kill('SIGKILL'); } catch { /* */ }
        finish({ code: -2, stdout: Buffer.concat(outChunks).toString('utf8'), stderr: Buffer.concat(errChunks).toString('utf8'), timedOut: true });
      }, Math.max(5000, timeoutMs));
      child.stdout.on('data', (d) => ingest(d, false));
      child.stderr.on('data', (d) => ingest(d, true));
      child.on('error', (e) => finish({ code: -1, stdout: Buffer.concat(outChunks).toString('utf8'), stderr: Buffer.concat(errChunks).toString('utf8') + String(e.message || e) }));
      child.on('close', (code) => finish({ code: code == null ? -1 : code, stdout: Buffer.concat(outChunks).toString('utf8'), stderr: Buffer.concat(errChunks).toString('utf8') }));
    });
  }

  _candidates(explicit = '') {
    const list = [];
    const seen = new Set();
    const add = (cmd, preArgs = [], source = 'system') => {
      const c = String(cmd || '').trim();
      if (!c) return;
      const key = c.toLowerCase() + '|' + preArgs.join(' ');
      if (seen.has(key)) return;
      seen.add(key);
      list.push({ cmd: c, preArgs, source });
    };
    add(explicit, [], 'explicit');
    add(process.env.FERST_VOICE_PYTHON, [], 'env');
    add(runtimeTools.pythonBundled(), [], 'bundled');
    if (process.platform === 'win32') {
      try {
        const r = spawnSync('py', ['-0p'], { encoding: 'utf8', windowsHide: true, timeout: 6000 });
        for (const line of String(r.stdout || '').split(/\r?\n/)) {
          const m = /([A-Za-z]:\\[^\r\n]*?python(?:\.exe)?)\s*$/i.exec(line.trim());
          if (m) add(m[1], [], 'system');
        }
      } catch { /* */ }
      if (process.env.LOCALAPPDATA) add(path.join(process.env.LOCALAPPDATA, 'Python', 'bin', 'python.exe'), [], 'system');
      add('python', [], 'system'); add('python3', [], 'system'); add('py', ['-3'], 'system');
    } else {
      add('python3', [], 'system'); add('python', [], 'system');
    }
    return list;
  }

  async _probePython(cand) {
    const code = [
      'import sys,json',
      'info={"exe":sys.executable,"vers":list(sys.version_info[:3]),"pip":False}',
      'try:',
      ' import importlib.util',
      ' info["pip"]=bool(importlib.util.find_spec("pip"))',
      'except Exception: pass',
      'print("FERST_PY="+json.dumps(info))',
    ].join('\n');
    const res = await this._spawnCapture(cand.cmd, [...cand.preArgs, '-c', code], { timeoutMs: 12000 });
    if (res.code !== 0) return null;
    const m = /FERST_PY=(\{.*\})/.exec(String(res.stdout || ''));
    if (!m) return null;
    try {
      const info = JSON.parse(m[1]);
      if (!info || !Array.isArray(info.vers) || info.vers.length < 2) return null;
      return { cmd: cand.cmd, preArgs: cand.preArgs, source: cand.source || 'system', exe: info.exe || cand.cmd, ver: info.vers, hasPip: !!info.pip };
    } catch { return null; }
  }

  async _resolvePython(explicit = '') {
    const cands = this._candidates(explicit);
    const found = [];
    for (const c of cands) {
      const p = await this._probePython(c);
      if (p) found.push(p);
    }
    if (!found.length) throw new Error('Python не найден. Установите Python 3.9–3.13 или укажите путь к python в настройках движка.');
    const compatible = found.filter((p) => p.ver[0] === 3 && p.ver[1] >= 9 && p.ver[1] <= 13);
    const pool = compatible.length ? compatible : found.filter((p) => p.ver[0] === 3 && p.ver[1] >= 9);
    if (!pool.length) throw new Error('Найден только неподходящий Python (' + found.map((p) => p.ver.join('.')).join(', ') + '). Нужен Python 3.9–3.13.');
    const score = (p) => {
      const m = p.ver[1];
      const verScore = m === 12 ? 100 : m === 11 ? 85 : m === 13 ? 70 : m === 10 ? 60 : 50;
      const srcScore = p.source === 'explicit' ? 60 : p.source === 'bundled' ? 45 : p.source === 'env' ? 30 : 0;
      return verScore + (p.hasPip ? 15 : 0) + srcScore;
    };
    pool.sort((a, b) => score(b) - score(a));
    return pool[0];
  }

  async _ensurePip(job, py, enginesDir) {
    if (py.hasPip) return { type: 'module' };
    const pipDir = path.join(enginesDir, 'pip');
    const runner = path.join(HELPER_DIR, 'pip_runner.py');
    let res = await this._spawnCapture(py.cmd, [...py.preArgs, runner, pipDir, '--version'], { timeoutMs: 30000 });
    if (res.code === 0 && /pip\s/i.test(res.stdout)) return { type: 'wrapper', pipDir, runner };
    job.stage = 'pip-bootstrap';
    job.message = 'Подготовка pip для встроенного Python…';
    await fsp.mkdir(pipDir, { recursive: true });
    const getPip = path.join(enginesDir, 'get-pip.py');
    let needDownload = true;
    try { const st = await fsp.stat(getPip); needDownload = !st.isFile() || st.size < 1000; } catch { needDownload = true; }
    if (needDownload) {
      this._log(job, 'Скачивание get-pip.py: ' + GET_PIP_URL);
      const r = await fetch(GET_PIP_URL, { signal: AbortSignal.timeout ? AbortSignal.timeout(120000) : undefined });
      if (!r.ok) throw new Error('Не удалось скачать get-pip.py: HTTP ' + r.status);
      const buf = Buffer.from(await r.arrayBuffer());
      await fsp.writeFile(getPip, buf);
    }
    res = await this._runStream(job, py.cmd, [...py.preArgs, getPip, '--no-warn-script-location', '--disable-pip-version-check', '--target', pipDir], { timeoutMs: 300000 });
    if (res.code !== 0) throw new Error('Не удалось установить pip: ' + shortErr(res));
    res = await this._spawnCapture(py.cmd, [...py.preArgs, runner, pipDir, '--version'], { timeoutMs: 30000 });
    if (res.code !== 0) throw new Error('pip не запустился после установки: ' + shortErr(res));
    this._log(job, 'pip установлен в ' + pipDir);
    return { type: 'wrapper', pipDir, runner };
  }

  _runPip(job, py, pip, args, env = null) {
    const baseEnv = env || runtimeTools.augmentEnv(process.env);
    baseEnv.PIP_DISABLE_PIP_VERSION_CHECK = '1';
    baseEnv.PYTHONUTF8 = '1';
    baseEnv.PYTHONIOENCODING = 'utf-8';
    if (pip.type === 'wrapper') {
      return this._runStream(job, py.cmd, [...py.preArgs, pip.runner, pip.pipDir, ...args], { timeoutMs: 2400000, env: baseEnv });
    }
    return this._runStream(job, py.cmd, [...py.preArgs, '-m', 'pip', ...args], { timeoutMs: 2400000, env: baseEnv });
  }

  _runPythonTool(job, py, scriptOrCode, args, { env = null, timeoutMs = 2400000, isCode = false } = {}) {
    const env2 = env || runtimeTools.augmentEnv(process.env);
    if (isCode) return this._runStream(job, py.cmd, [...py.preArgs, '-c', scriptOrCode, ...args], { timeoutMs, env: env2 });
    return this._runStream(job, py.cmd, [...py.preArgs, scriptOrCode, ...args], { timeoutMs, env: env2 });
  }

  _activateEngine({ ctx, kind, target, engineId, fields, persist }) {
    const current = voiceLib.normalizeVoiceConfig(ctx && ctx.settings ? ctx.settings.voice : undefined);
    const engines = current.engines.map((e) => ({ ...e }));
    const type = target === 'whisper' ? 'faster-whisper' : 'silero';
    let eng = null;
    const makeEngine = (id) => ({
      id, kind, type,
      name: type === 'faster-whisper' ? 'Whisper локально (faster-whisper)' : 'Silero локально (Python / torch)',
      language: 'ru',
    });
    if (engineId) {
      const byId = engines.find((e) => e.id === engineId && e.kind === kind);
      if (byId && byId.type === type) eng = byId;
      else {
        const wanted = String(engineId).trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
        if (wanted && !engines.some((e) => e.id === wanted)) {
          eng = makeEngine(wanted);
          engines.push(eng);
        }
      }
    }
    if (!eng) eng = engines.find((e) => e.kind === kind && e.type === type) || null;
    if (!eng) {
      const baseId = type === 'faster-whisper' ? 'faster-whisper-local' : 'silero-local';
      let id = baseId;
      let n = 2;
      while (engines.some((e) => e.id === id)) id = baseId + '-' + (n++);
      eng = makeEngine(id);
      engines.push(eng);
    }
    Object.assign(eng, fields);
    eng.id = eng.id || (type === 'faster-whisper' ? 'faster-whisper-local' : 'silero-local');
    eng.kind = kind;
    eng.type = type;
    const next = voiceLib.normalizeVoiceConfig({
      ...current,
      engines,
      input: kind === 'stt' ? { engineId: eng.id } : current.input,
      output: kind === 'tts' ? { ...current.output, engineId: eng.id } : current.output,
    });
    if (ctx && ctx.settings) ctx.settings.voice = next;
    if (typeof persist === 'function') { try { persist(ctx); } catch { /* */ } }
    const pub = voiceLib.publicVoiceConfig(next);
    return { engine: pub.engines.find((e) => e.id === eng.id) || null, voice: pub, engineId: eng.id };
  }

  async _runJob(job, { ctx, persist, engineId, explicitPython }) {
    await fsp.mkdir(this.root, { recursive: true });
    const target = job.target;
    const engineDir = path.join(this.root, target);
    const siteDir = path.join(engineDir, 'site');
    const torchHome = target === 'silero' ? path.join(engineDir, 'torch') : '';
    await fsp.mkdir(siteDir, { recursive: true });
    if (torchHome) await fsp.mkdir(torchHome, { recursive: true });
    const siteEnv = this._siteEnv(siteDir, torchHome);

    job.stage = 'python';
    job.message = 'Поиск подходящего Python (3.9–3.13)…';
    const py = await this._resolvePython(explicitPython);
    job.python = py.exe;
    this._log(job, `Python: ${py.exe} (${py.ver.join('.')}${py.hasPip ? ', pip есть' : ', pip будет установлен'})`);
    const pip = await this._ensurePip(job, py, this.root);

    if (target === 'whisper') {
      job.stage = 'pip';
      job.message = 'Установка faster-whisper (pip, может занять несколько минут)…';
      let res = await this._runPip(job, py, pip, [
        'install', '--upgrade', '--target', siteDir, '--disable-pip-version-check',
        '--no-warn-script-location', '--prefer-binary', 'faster-whisper', 'av<19',
      ], siteEnv);
      if (res.code !== 0) throw new Error('pip install faster-whisper: ' + shortErr(res));

      job.stage = 'downloading-model';
      job.message = `Скачивание модели Whisper «${job.model}»…`;
      const modelOutDir = path.join(engineDir, 'models', job.model.replace(/[^a-z0-9._-]/gi, '_'));
      await fsp.mkdir(modelOutDir, { recursive: true });
      res = await this._runPythonTool(job, py, path.join(HELPER_DIR, 'download_whisper.py'), [
        '--model', job.model, '--output-dir', modelOutDir,
      ], { env: siteEnv, timeoutMs: 2400000 });
      if (res.code !== 0) throw new Error('Скачивание модели Whisper: ' + shortErr(res));
      const mm = /MODEL_PATH=(.+)/.exec(res.stdout || '');
      const modelPath = (mm ? mm[1].trim() : modelOutDir);
      if (!fs.existsSync(modelPath)) throw new Error('Папка модели Whisper не найдена после скачивания: ' + modelPath);
      this._log(job, 'Модель Whisper сохранена: ' + modelPath);

      job.stage = 'verifying';
      job.message = 'Проверка установленного faster-whisper…';
      const verifyCode = 'import sys; sys.path.insert(0, ' + JSON.stringify(HELPER_DIR) + '); import ferst_voice_env, faster_whisper; print("faster-whisper OK", getattr(faster_whisper, "__version__", ""))';
      res = await this._runStream(job, py.cmd, [...py.preArgs, '-c', verifyCode], { timeoutMs: 120000, env: siteEnv });
      if (res.code !== 0) throw new Error('Проверка faster-whisper: ' + shortErr(res));
      this._log(job, 'Проверка faster-whisper: импорт пакета успешен');

      job.stage = 'configuring';
      job.message = 'Настройка и подключение Whisper…';
      const result = this._activateEngine({
        ctx, persist, engineId, kind: 'stt', target: 'whisper',
        fields: {
          python: py.exe,
          siteDir,
          model: job.model,
          modelPath,
          device: 'auto',
          computeType: 'auto',
          language: 'ru',
          timeoutMs: 600000,
        },
      });
      job.result = { ...result, target: 'whisper', model: job.model, modelPath, python: py.exe, siteDir, version: job.model };
      job.version = job.model;
      job.status = 'done';
      job.stage = 'done';
      job.message = `Whisper (${job.model}) установлен и подключён как активный движок распознавания`;
      job.finishedAt = Date.now();
      this._log(job, job.message + '; модель: ' + modelPath);
      return;
    }

    // Silero: всегда последняя версия
    job.stage = 'resolve-silero';
    job.message = 'Определение последней версии Silero…';
    const latestEnv = { ...this._siteEnv(siteDir, torchHome), FERST_SILERO_FRESH: '1', PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' };
    let latestRes = await this._runPythonTool(job, py, path.join(HELPER_DIR, 'silero_tts.py'), ['--print-latest-model', '--lang', 'ru'], { env: latestEnv, timeoutMs: 30000 });
    let latestVersion = '';
    if (latestRes.code === 0) {
      const lines = String(latestRes.stdout || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
      const v = lines[lines.length - 1] || '';
      if (/^v\d/i.test(v)) latestVersion = v;
    }
    if (!latestVersion) latestVersion = 'latest';
    job.version = latestVersion;
    this._log(job, 'Последняя версия Silero: ' + latestVersion);

    job.stage = 'pip-torch';
    job.message = 'Установка PyTorch (CPU) — может занять несколько минут…';
    const torchIndex = trim(process.env.FERST_TORCH_INDEX, 300) || DEFAULT_TORCH_INDEX;
    let res = await this._runPip(job, py, pip, [
      'install', '--upgrade', '--target', siteDir, '--disable-pip-version-check',
      '--no-warn-script-location', '--prefer-binary', '--index-url', torchIndex, 'torch',
    ], siteEnv);
    if (res.code !== 0) throw new Error('pip install torch: ' + shortErr(res));

    job.stage = 'pip-numpy';
    job.message = 'Установка numpy и omegaconf (зависимость Silero)…';
    res = await this._runPip(job, py, pip, [
      'install', '--upgrade', '--target', siteDir, '--disable-pip-version-check',
      '--no-warn-script-location', '--prefer-binary', 'numpy', 'omegaconf',
    ], siteEnv);
    if (res.code !== 0) throw new Error('pip install numpy/omegaconf: ' + shortErr(res));

    job.stage = 'downloading-model';
    job.message = `Загрузка и проверка Silero (${latestVersion})…`;
    const verifyOut = path.join(engineDir, 'verify-silero.wav');
    try { fs.unlinkSync(verifyOut); } catch { /* */ }
    res = await this._runPythonTool(job, py, path.join(HELPER_DIR, 'silero_tts.py'), [
      '--text', 'Проверка синтеза речи.', '--out', verifyOut, '--speaker', 'xenia', '--lang', 'ru', '--model', 'latest',
    ], { env: { ...siteEnv, TORCH_HOME: torchHome, FERST_SILERO_FRESH: '1' }, timeoutMs: 2400000 });
    if (res.code !== 0) throw new Error('Проверка Silero: ' + shortErr(res));
    let wavSize = 0;
    try { wavSize = fs.statSync(verifyOut).size; } catch { wavSize = 0; }
    if (wavSize <= 44) throw new Error('Silero не создал тестовый WAV');
    try { fs.unlinkSync(verifyOut); } catch { /* */ }
    this._log(job, `Silero проверен: тестовый WAV ${wavSize} байт`);

    job.stage = 'configuring';
    job.message = 'Настройка и подключение Silero…';
    const result = this._activateEngine({
      ctx, persist, engineId, kind: 'tts', target: 'silero',
      fields: {
        python: py.exe,
        siteDir,
        torchHome,
        model: 'latest',
        voice: 'xenia',
        language: 'ru',
        sampleRate: 48000,
        timeoutMs: 600000,
      },
    });
    job.result = { ...result, target: 'silero', version: latestVersion, python: py.exe, siteDir, torchHome };
    job.status = 'done';
    job.stage = 'done';
    job.message = `Silero (${latestVersion}) установлен и подключён как активный движок синтеза`;
    job.finishedAt = Date.now();
    this._log(job, job.message);
  }
}

module.exports = { VoiceInstaller, WHISPER_MODELS };
