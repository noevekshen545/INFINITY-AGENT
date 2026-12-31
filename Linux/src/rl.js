'use strict';
/**
 * RL-окружения INFINITY-AGENT: среды с reset()/step(action)/reward для обучения и оценки агентов.
 *
 * Встроенные среды:
 *  - math     — арифметические/линейные задачи, ответ числом; мгновенная награда 1/0.
 *  - shell    — задачи в изолированной временной папке (создать файл / выполнить команду),
 *               действие — shell-команда или объект {command|write|read}; проверка по файлам.
 *  - code_fix — исправление бага в JS-файле в песочнице; проверка запуском test.js.
 *
 * Все песочницы создаются во временной папке ОС и удаляются в close().
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

function hashSeed(seed) {
  const s = String(seed == null ? '0' : seed);
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
function makeRng(seed) {
  let a = hashSeed(seed);
  return function rng() {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function randInt(rng, min, max) { return min + Math.floor(rng() * (max - min + 1)); }
function sleep0() { return new Promise((r) => setImmediate(r)); }

function safeSandboxPath(root, rel) {
  const base = path.resolve(root);
  const abs = path.resolve(base, String(rel || '').replace(/^[/\\]+/, ''));
  const r = path.relative(base, abs);
  if (!r || r.startsWith('..') || path.isAbsolute(r)) return null;
  return abs;
}

function parseAnswerNumber(action) {
  if (action && typeof action === 'object') {
    for (const k of ['answer', 'value', 'number', 'result']) if (action[k] !== undefined && action[k] !== null) action = action[k];
    if (typeof action === 'object') return null;
  }
  if (typeof action === 'number' && Number.isFinite(action)) return action;
  const s = String(action == null ? '' : action).replace(/,/g, '.').replace(/\s+/g, ' ').trim();
  if (!s) return null;
  if (/^[+-]?\d+(?:\.\d+)?$/.test(s)) return Number(s);
  const eq = /[-+]?\d+(?:\.\d+)?\s*$/.exec(s);
  if (eq) return Number(eq[0].replace(/\s+/g, ''));
  return null;
}
function approxEq(a, b, eps = 1e-6) { return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= eps; }

class BaseEnv {
  constructor({ seed = 1, maxSteps = 5, timeoutMs = 10000 } = {}) {
    this.seed = seed;
    this.maxSteps = Math.max(1, Math.min(100, Math.round(Number(maxSteps) || 5)));
    this.timeoutMs = Math.max(1000, Math.min(120000, Math.round(Number(timeoutMs) || 10000)));
    this.rng = makeRng(seed);
    this.steps = 0;
    this.done = false;
    this.totalReward = 0;
    this.task = null;
    this.sandbox = null;
    this._closed = false;
  }
  _ensureOpen() { if (this._closed) throw new Error('Окружение закрыто'); }
  async reset() { this._ensureOpen(); this.steps = 0; this.done = false; this.totalReward = 0; this.task = this._generate(); return { observation: this._observe(), task: this._taskInfo(), done: false }; }
  _observe() { return this._lastObservation != null ? this._lastObservation : (this.task && this.task.prompt ? String(this.task.prompt) : ''); }
  _taskInfo() { return { id: this.task && this.task.id, prompt: this.task && this.task.prompt, maxSteps: this.maxSteps }; }
  _generate() { throw new Error('not implemented'); }
  _validate() { return { reward: 0, success: false, detail: 'not implemented' }; }
  async _act() { return { observation: 'no-op', info: {} }; }
  async step(action) {
    this._ensureOpen();
    if (this.done) return { observation: 'Эпизод завершён. Вызовите reset().', reward: 0, done: true, info: { terminated: true, truncated: false, steps: this.steps } };
    this.steps++;
    let actRes;
    try { actRes = await this._act(action); }
    catch (e) { actRes = { observation: `Ошибка действия: ${e.message || e}`, info: { error: e.message || String(e) } }; }
    const v = this._validate(actRes);
    const reward = Number.isFinite(v.reward) ? v.reward : 0;
    this.totalReward += reward;
    const success = !!v.success;
    const truncated = !success && this.steps >= this.maxSteps;
    this.done = success || truncated;
    this._lastObservation = actRes.observation != null ? String(actRes.observation) : '';
    return {
      observation: this._lastObservation,
      reward,
      done: this.done,
      info: {
        steps: this.steps, success, truncated, terminated: success,
        totalReward: this.totalReward, ...(v.detail ? { detail: v.detail } : {}), ...(actRes.info || {}),
      },
    };
  }
  baselineAction() { return null; }
  close() {
    if (this._closed) return;
    this._closed = true;
    if (this.sandbox) { try { fs.rmSync(this.sandbox, { recursive: true, force: true }); } catch { /* */ } this.sandbox = null; }
  }
}

class MathEnv extends BaseEnv {
  _generate() {
    const rng = this.rng;
    const kind = rng() < 0.5 ? 'expr' : 'linear';
    const idx = String(Math.floor(rng() * 1e9)).slice(0, 6);
    if (kind === 'expr') {
      const a = randInt(rng, 2, 30), b = randInt(rng, 2, 20), c = randInt(rng, 1, 12);
      const t = randInt(rng, 0, 2);
      let expr, answer;
      if (t === 0) { expr = `${a} + ${b} * ${c}`; answer = a + b * c; }
      else if (t === 1) { expr = `(${a} + ${b}) * ${c} - ${randInt(rng, 1, 9)}`; const d = Number(expr.split('- ')[1]); answer = (a + b) * c - d; }
      else { expr = `${a * c} / ${c} + ${b}`; answer = a + b; }
      return { id: 'math-expr-' + idx, prompt: `Вычисли значение выражения и напиши только число: ${expr}`, answer, kind };
    }
    const a = randInt(rng, 2, 9), x = randInt(rng, 1, 12), b = randInt(rng, 1, 20);
    const c = a * x + b;
    return { id: 'math-linear-' + idx, prompt: `Реши уравнение и напиши только значение x: ${a}x + ${b} = ${c}`, answer: x, kind };
  }
  async _act(action) {
    const num = parseAnswerNumber(action);
    if (num == null) return { observation: 'Не удалось распознать число в ответе. Напиши число, например: 42', info: { parsed: null } };
    return { observation: `Получен ответ: ${num}`, info: { parsed: num } };
  }
  _validate(actRes) {
    const parsed = actRes && actRes.info ? actRes.info.parsed : null;
    if (parsed == null) return { reward: 0, success: false, detail: 'ответ не распознан' };
    const ok = approxEq(parsed, this.task.answer);
    return { reward: ok ? 1 : 0, success: ok, detail: ok ? 'верно' : 'неверно' };
  }
  baselineAction() { return String(this.task ? this.task.answer : ''); }
}

class LogicEnv extends BaseEnv {
  _generate() {
    const rng = this.rng;
    const kind = Math.floor(rng() * 3);
    const idx = String(Math.floor(rng() * 1e9)).slice(0, 6);
    if (kind === 0) {
      const start = randInt(rng, 1, 12), step = randInt(rng, 2, 9);
      const terms = [0, 1, 2, 3].map((i) => start + i * step);
      return { id: 'logic-arith-' + idx, prompt: `Продолжи арифметическую последовательность и напиши только следующее число: ${terms.join(', ')}, ?`, answer: start + 4 * step, kind };
    }
    if (kind === 1) {
      const start = randInt(rng, 1, 5), mult = randInt(rng, 2, 3);
      const terms = [0, 1, 2, 3].map((i) => start * Math.pow(mult, i));
      return { id: 'logic-geom-' + idx, prompt: `Продолжи последовательность и напиши только следующее число: ${terms.join(', ')}, ?`, answer: start * Math.pow(mult, 4), kind };
    }
    const a = randInt(rng, 2, 9), b = randInt(rng, 2, 9);
    const terms = [a, a + b, a + 2 * b, a + 3 * b];
    return { id: 'logic-step-' + idx, prompt: `Найди закономерность и напиши только следующее число: ${terms.join(', ')}, ?`, answer: a + 4 * b, kind };
  }
  async _act(action) {
    const num = parseAnswerNumber(action);
    if (num == null) return { observation: 'Не удалось распознать число. Напиши только число.', info: { parsed: null } };
    return { observation: `Получен ответ: ${num}`, info: { parsed: num } };
  }
  _validate(actRes) {
    const parsed = actRes && actRes.info ? actRes.info.parsed : null;
    if (parsed == null) return { reward: 0, success: false, detail: 'ответ не распознан' };
    const ok = approxEq(parsed, this.task.answer);
    return { reward: ok ? 1 : 0, success: ok, detail: ok ? 'верно' : 'неверно' };
  }
  baselineAction() { return String(this.task ? this.task.answer : ''); }
}

class SandboxEnv extends BaseEnv {
  _makeSandbox() {
    const dir = path.join(os.tmpdir(), `ferst-rl-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
    fs.mkdirSync(dir, { recursive: true });
    this.sandbox = dir;
    return dir;
  }
  closeSandboxOnly() {
    if (this.sandbox) { try { fs.rmSync(this.sandbox, { recursive: true, force: true }); } catch { /* */ } this.sandbox = null; }
  }
  _runShell(command) {
    const r = spawnSync(String(command), {
      cwd: this.sandbox, shell: true, encoding: 'utf8', timeout: this.timeoutMs, windowsHide: true,
      env: { ...process.env, FERST_RL_SANDBOX: this.sandbox },
    });
    const out = `${r.stdout || ''}${r.stderr || ''}`.trim();
    return { code: r.status == null ? (r.error ? 127 : 1) : r.status, output: out.slice(-4000), error: r.error ? r.error.message : null };
  }
  async _act(action) {
    if (action && typeof action === 'object') {
      if (action.write && typeof action.write === 'object') {
        const abs = safeSandboxPath(this.sandbox, action.write.path);
        if (!abs) return { observation: 'Путь вне песочницы запрещён', info: { error: 'path' } };
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, String(action.write.content == null ? '' : action.write.content), 'utf8');
        return { observation: `Файл ${action.write.path} записан (${String(action.write.content || '').length} симв.)`, info: { written: action.write.path } };
      }
      if (action.read) {
        const abs = safeSandboxPath(this.sandbox, action.read);
        if (!abs || !fs.existsSync(abs)) return { observation: `Файл не найден: ${action.read}`, info: { error: 'not_found' } };
        return { observation: fs.readFileSync(abs, 'utf8').slice(0, 4000), info: { read: action.read } };
      }
      if (action.submit === true) return { observation: 'Проверка решения…', info: {} };
      if (action.command != null) {
        const r = this._runShell(action.command);
        return { observation: `exit_code: ${r.code}\n${r.output}`, info: r };
      }
      return { observation: 'Неизвестное действие. Используй строку-команду или {command|write|read|submit}.', info: {} };
    }
    if (action == null || String(action).trim() === '') return { observation: 'Пустое действие', info: {} };
    const r = this._runShell(action);
    return { observation: `exit_code: ${r.code}\n${r.output}`, info: r };
  }
}

class ShellEnv extends SandboxEnv {
  _generate() {
    this.closeSandboxOnly();
    const dir = this._makeSandbox();
    void dir;
    const rng = this.rng;
    const token = 'ferst-' + Math.floor(rng() * 1e6).toString(36) + '-' + this.seed;
    const variant = Math.floor(rng() * 2);
    if (variant === 0) {
      return {
        id: 'shell-file-' + Math.floor(rng() * 1e6), kind: 'file',
        prompt: `В рабочей папке песочницы создай файл answer.txt, содержащий ровно текст: ${token}`,
        file: 'answer.txt', expected: token,
      };
    }
    const nums = [randInt(rng, 1, 9), randInt(rng, 1, 9), randInt(rng, 1, 9)];
    return {
      id: 'shell-lines-' + Math.floor(rng() * 1e6), kind: 'lines',
      prompt: `В рабочей папке песочницы создай файл numbers.txt с тремя строками:\n${nums.join('\n')}`,
      file: 'numbers.txt', expected: nums.join('\n'),
      cmd: process.platform === 'win32' ? `(echo ${nums[0]}&echo ${nums[1]}&echo ${nums[2]})> numbers.txt` : `printf "${nums.join('\\n')}\\n" > numbers.txt`,
    };
  }
  baselineAction() {
    if (!this.task) return '';
    if (this.task.kind === 'file') return process.platform === 'win32' ? `echo ${this.task.expected}> answer.txt` : `printf '%s\\n' '${this.task.expected}' > answer.txt`;
    return this.task.cmd || `printf '${this.task.expected}\\n' > numbers.txt`;
  }
  _validate() {
    const abs = safeSandboxPath(this.sandbox, this.task.file);
    if (!abs || !fs.existsSync(abs)) return { reward: 0, success: false, detail: `нет файла ${this.task.file}` };
    const got = fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n').trim();
    const ok = got === String(this.task.expected).replace(/\r\n/g, '\n').trim();
    return { reward: ok ? 1 : 0, success: ok, detail: ok ? 'файл совпадает' : 'содержимое не совпадает' };
  }
}

class CodeFixEnv extends SandboxEnv {
  _generate() {
    this.closeSandboxOnly();
    const dir = this._makeSandbox();
    const rng = this.rng;
    const variant = Math.floor(rng() * 3);
    const a = randInt(rng, 2, 9), b = randInt(rng, 2, 9);
    let broken, fixed, test;
    if (variant === 0) {
      broken = `function add(a, b) { return a - b; }\nmodule.exports = { add };\n`;
      fixed = `function add(a, b) { return a + b; }\nmodule.exports = { add };\n`;
      test = `const { add } = require('./lib.js');\nif (add(${a}, ${b}) !== ${a + b}) { console.error('FAIL: add(${a}, ${b}) = ' + add(${a}, ${b})); process.exit(1); }\nconsole.log('PASS');\n`;
    } else if (variant === 1) {
      broken = `function maxOf(arr) { return Math.min(...arr); }\nmodule.exports = { maxOf };\n`;
      fixed = `function maxOf(arr) { return Math.max(...arr); }\nmodule.exports = { maxOf };\n`;
      test = `const { maxOf } = require('./lib.js');\nif (maxOf([${a}, ${b + 10}, ${b}]) !== ${b + 10}) { console.error('FAIL: maxOf'); process.exit(1); }\nconsole.log('PASS');\n`;
    } else {
      broken = `function repeat(str, n) { let out = ''; for (let i = 0; i < n - 1; i++) out += str; return out; }\nmodule.exports = { repeat };\n`;
      fixed = `function repeat(str, n) { let out = ''; for (let i = 0; i < n; i++) out += str; return out; }\nmodule.exports = { repeat };\n`;
      test = `const { repeat } = require('./lib.js');\nif (repeat('ab', ${a % 4 + 1}) !== 'ab'.repeat(${a % 4 + 1})) { console.error('FAIL: repeat'); process.exit(1); }\nconsole.log('PASS');\n`;
    }
    fs.writeFileSync(path.join(dir, 'lib.js'), broken, 'utf8');
    fs.writeFileSync(path.join(dir, 'test.js'), test, 'utf8');
    return { id: 'code-fix-' + Math.floor(rng() * 1e6), prompt: `В песочнице есть lib.js с ошибкой и test.js. Исправь баг в lib.js так, чтобы node test.js выводил PASS.`, files: { 'lib.js': broken, 'test.js': test }, fixed };
  }
  async reset() {
    const r = await super.reset();
    const filesTxt = Object.entries(this.task.files).map(([k, v]) => `--- ${k} ---\n${v}`).join('\n');
    this._lastObservation = `${this.task.prompt}\n\n${filesTxt}`;
    return { observation: this._lastObservation, task: this._taskInfo(), done: false };
  }
  _validate() {
    try {
      const r = spawnSync(process.execPath, ['test.js'], { cwd: this.sandbox, encoding: 'utf8', timeout: this.timeoutMs, windowsHide: true });
      const out = `${r.stdout || ''}${r.stderr || ''}`.trim();
      const ok = r.status === 0 && /PASS/.test(out);
      return { reward: ok ? 1 : 0, success: ok, detail: ok ? 'тесты прошли' : (out.slice(-200) || 'тесты не прошли') };
    } catch (e) { return { reward: 0, success: false, detail: e.message || String(e) }; }
  }
  baselineAction() { return { write: { path: 'lib.js', content: this.task.fixed } }; }
  _observeAfterWrite(action) {
    if (action && action.write && action.write.path === 'lib.js') return false;
    return false;
  }
}

const ENV_CLASSES = { math: MathEnv, logic: LogicEnv, shell: ShellEnv, code_fix: CodeFixEnv };
const ENV_INFO = [
  { id: 'math', name: 'Математика', description: 'Арифметические выражения и линейные уравнения; ответ числом, награда 1/0.', actionSpace: 'число или строка с ответом', observationSpace: 'текст задачи', maxStepsDefault: 3 },
  { id: 'logic', name: 'Логические последовательности', description: 'Продолжение арифметических/геометрических последовательностей и поиск закономерности; ответ числом.', actionSpace: 'число или строка с ответом', observationSpace: 'текст задачи', maxStepsDefault: 3 },
  { id: 'shell', name: 'Shell-песочница', description: 'Создание файлов командами в изолированной временной папке; действие — shell-команда или {write}/{read}/{command}.', actionSpace: 'shell-команда или объект действия', observationSpace: 'текст задачи + вывод команд', maxStepsDefault: 6 },
  { id: 'code_fix', name: 'Исправление кода', description: 'Поиск и исправление бага в JS-файле в песочнице; проверка запуском test.js.', actionSpace: 'shell-команда или {write}/{read}/{submit}', observationSpace: 'условие + файлы + вывод', maxStepsDefault: 8 },
];

class RLManager {
  constructor({ maxSessions = 64 } = {}) {
    this.maxSessions = Math.max(1, Number(maxSessions) || 64);
    this.sessions = new Map(); // id -> { env, envId, createdAt, seed }
  }
  listEnvironments() { return ENV_INFO.map((e) => ({ ...e })); }
  createEnv(envId, opts = {}) {
    const id = String(envId || '').toLowerCase();
    const Cls = ENV_CLASSES[id];
    if (!Cls) throw new Error('Неизвестное RL-окружение: ' + envId + ' (доступны: ' + Object.keys(ENV_CLASSES).join(', ') + ')');
    return new Cls(opts);
  }
  async reset(envId, opts = {}) {
    if (this.sessions.size >= this.maxSessions) {
      const oldest = this.sessions.keys().next().value;
      this.close(oldest);
    }
    const env = this.createEnv(envId, opts);
    const sessionId = 'rl_' + crypto.randomBytes(6).toString('hex');
    this.sessions.set(sessionId, { env, envId: String(envId).toLowerCase(), createdAt: Date.now(), seed: opts.seed != null ? opts.seed : 1, episodes: 0 });
    try {
      const r = await env.reset();
      return { ok: true, sessionId, envId: String(envId).toLowerCase(), ...r };
    } catch (e) {
      this.sessions.delete(sessionId);
      try { env.close(); } catch { /* */ }
      throw e;
    }
  }
  async step(sessionId, action) {
    const s = this.sessions.get(String(sessionId || ''));
    if (!s) throw new Error('RL-сессия не найдена: ' + sessionId);
    const r = await s.env.step(action);
    if (r.done && r.info && r.info.success) s.episodes++;
    return { ok: true, sessionId: s.sessionId, ...r };
  }
  async evaluate(sessionId) {
    const s = this.sessions.get(String(sessionId || ''));
    if (!s) throw new Error('RL-сессия не найдена');
    const v = s.env._validate && s.env._validate({ info: {} });
    return { ok: true, ...(v || {}) };
  }
  /** Сбросить эпизод в существующей сессии (новая задача). */
  async resetSession(sessionId, opts = {}) {
    const s = this.sessions.get(String(sessionId || ''));
    if (!s) throw new Error('RL-сессия не найдена');
    if (s.env.close) s.env.close();
    const env = this.createEnv(s.envId, { ...opts, seed: opts.seed != null ? opts.seed : s.seed });
    s.env = env;
    const r = await env.reset();
    return { ok: true, sessionId, envId: s.envId, ...r };
  }
  close(sessionId) {
    const s = this.sessions.get(String(sessionId || ''));
    if (!s) return false;
    try { s.env.close(); } catch { /* */ }
    this.sessions.delete(sessionId);
    return true;
  }
  closeAll() { for (const id of [...this.sessions.keys()]) this.close(id); }
  getSession(sessionId) {
    const s = this.sessions.get(String(sessionId || ''));
    if (!s) return null;
    return { sessionId, envId: s.envId, steps: s.env.steps, done: s.env.done, totalReward: s.env.totalReward, task: s.env._taskInfo() };
  }
  listSessions() {
    return [...this.sessions.entries()].map(([sessionId, s]) => ({
      sessionId, envId: s.envId, createdAt: s.createdAt, steps: s.env.steps, done: s.env.done,
      totalReward: s.env.totalReward, episodes: s.episodes, task: s.env._taskInfo(),
    }));
  }
  /**
   * Один эпизод в готовом окружении с политикой policy(observation, info) → action.
   * policy: функция | 'baseline' | 'noop'. onStep(action, result, stepIndex) — наблюдатель шага.
   */
  async runEnvEpisode(env, policy = 'baseline', { includeTrajectory = false, onStep = null } = {}) {
    const traj = [];
    let pol = policy;
    if (typeof pol === 'string' || pol == null) {
      if (pol === 'baseline' || pol == null) pol = () => env.baselineAction();
      else if (pol === 'noop') pol = () => ({ read: 'nonexistent.txt' });
      else throw new Error('Неизвестная политика: ' + policy);
    }
    try {
      const obs = await env.reset();
      let totalReward = 0, steps = 0, success = false, truncated = false;
      let observation = obs.observation;
      let info = { task: obs.task };
      while (env.steps < env.maxSteps) {
        const action = await pol(observation, info);
        const r = await env.step(action);
        steps++;
        totalReward += r.reward;
        success = !!(r.info && r.info.success);
        truncated = !!(r.info && r.info.truncated);
        const stepRec = { step: steps, action, reward: r.reward, observation: String(r.observation || '').slice(0, 1500), done: r.done, info: r.info || {} };
        if (includeTrajectory) traj.push(stepRec);
        if (typeof onStep === 'function') { try { await onStep(stepRec); } catch { /* наблюдатель не ломает эпизод */ } }
        observation = r.observation;
        info = r.info || {};
        if (r.done) break;
        await sleep0();
      }
      return { seed: env.seed, taskId: env.task && env.task.id || null, steps, totalReward, success, truncated, ...(includeTrajectory ? { trajectory: traj } : {}) };
    } finally {
      try { env.close(); } catch { /* */ }
    }
  }

  /**
   * Запустить эпизод (или несколько эпизодов) с политикой policy(observation, info) → action.
   * parallel — число одновременных эпизодов (1..32); результаты сохраняют порядок seed.
   * Возвращает { envId, episodes:[{seed,steps,totalReward,success,truncated,trajectory?}], meanReward, successRate }.
   */
  async runEpisodes({ envId, episodes = 1, seed = 1, maxSteps = null, policy = 'baseline', includeTrajectory = false, parallel = 1, onEpisode = null } = {}) {
    const n = Math.max(1, Math.min(1000, Math.round(Number(episodes) || 1)));
    const workers = Math.max(1, Math.min(32, Math.round(Number(parallel) || 1), n));
    const out = new Array(n);
    let nextIdx = 0;
    const runOne = async (i) => {
      const epSeed = (Number(seed) || 1) + i;
      const env = this.createEnv(envId, { seed: epSeed, ...(maxSteps ? { maxSteps } : {}) });
      const ep = await this.runEnvEpisode(env, policy, { includeTrajectory });
      ep.seed = epSeed;
      out[i] = ep;
      if (typeof onEpisode === 'function') { try { await onEpisode(ep, i); } catch { /* */ } }
      return ep;
    };
    const worker = async () => {
      for (;;) {
        const idx = nextIdx++;
        if (idx >= n) break;
        await runOne(idx);
      }
    };
    await Promise.all(Array.from({ length: workers }, () => worker()));
    const meanReward = out.reduce((a, e) => a + e.totalReward, 0) / out.length;
    const successRate = out.filter((e) => e.success).length / out.length;
    return { ok: true, envId, parallel: workers, episodes: out, meanReward, successRate };
  }
}

module.exports = { RLManager, ENV_CLASSES, ENV_INFO, MathEnv, LogicEnv, ShellEnv, CodeFixEnv, makeRng };
