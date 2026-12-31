'use strict';
/**
 * Eval-харнесс: задачи с проверками (data/evals/tasks.json) и история прогонов
 * (data/evals/results.json). Оценка чистая (scoreTask), запуск — через runPrompt(task).
 */
const fsp = require('fs').promises;
const path = require('path');
const crypto = require('crypto');

const MAX_RUNS = 20;
const OUTPUT_LIMIT = 4000;

function toStrArray(value) {
  if (value === undefined || value === null) return undefined;
  const list = Array.isArray(value) ? value : [value];
  return list
    .filter((item) => item !== undefined && item !== null)
    .map((item) => String(item));
}

function normalizeTask(task, index = 0) {
  const src = task && typeof task === 'object' && !Array.isArray(task) ? task : {};
  const rawId = src.id === undefined || src.id === null ? '' : String(src.id).trim();
  const id = rawId || `task-${index + 1}`;
  const out = {
    id,
    name: src.name === undefined || src.name === null ? id : String(src.name),
    prompt: src.prompt === undefined || src.prompt === null ? '' : String(src.prompt),
  };

  const expectContains = toStrArray(src.expect_contains);
  if (expectContains !== undefined) out.expect_contains = expectContains;
  const expectRegex = toStrArray(src.expect_regex);
  if (expectRegex !== undefined) out.expect_regex = expectRegex;
  const forbidContains = toStrArray(src.forbid_contains);
  if (forbidContains !== undefined) out.forbid_contains = forbidContains;
  if (src.system !== undefined && src.system !== null) out.system = String(src.system);
  if (src.max_tokens !== undefined && src.max_tokens !== null && src.max_tokens !== '') {
    const mt = Number(src.max_tokens);
    if (Number.isFinite(mt) && mt > 0) out.max_tokens = Math.round(mt);
  }
  return out;
}

function asCheckList(value) {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return value.filter((item) => item !== undefined && item !== null);
  return [value];
}

/**
 * Чистая оценка ответа по проверкам задачи.
 * Возвращает { ok, score (0..1), failures, checks: [{ kind, value, pass }] }.
 */
function scoreTask(task, output) {
  const t = task && typeof task === 'object' ? task : {};
  const text = output === undefined || output === null ? '' : String(output);
  const haystack = text.toLowerCase();
  const checks = [];
  const failures = [];

  for (const raw of asCheckList(t.expect_contains)) {
    const value = String(raw);
    const pass = haystack.includes(value.toLowerCase());
    checks.push({ kind: 'expect_contains', value, pass });
    if (!pass) failures.push(`expect_contains failed: ${value}`);
  }

  for (const raw of asCheckList(t.forbid_contains)) {
    const value = String(raw);
    const pass = !haystack.includes(value.toLowerCase());
    checks.push({ kind: 'forbid_contains', value, pass });
    if (!pass) failures.push(`forbid_contains failed: ${value}`);
  }

  for (const raw of asCheckList(t.expect_regex)) {
    const value = raw instanceof RegExp ? raw.source : String(raw);
    let pass = false;
    let invalid = null;
    try {
      const re = raw instanceof RegExp
        ? new RegExp(raw.source, raw.flags.includes('i') ? raw.flags : raw.flags + 'i')
        : new RegExp(value, 'i');
      pass = re.test(text);
    } catch (err) {
      invalid = err && err.message ? err.message : String(err);
      pass = false;
    }
    checks.push({ kind: 'expect_regex', value, pass });
    if (!pass) {
      failures.push(invalid
        ? `expect_regex invalid: ${value} (${invalid})`
        : `expect_regex failed: ${value}`);
    }
  }

  if (!checks.length) {
    const ok = text.trim().length > 0;
    return {
      ok,
      score: ok ? 1 : 0,
      failures: ok ? [] : ['empty output'],
      checks,
    };
  }

  const passed = checks.reduce((n, check) => n + (check.pass ? 1 : 0), 0);
  return {
    ok: passed === checks.length,
    score: passed / checks.length,
    failures,
    checks,
  };
}

class EvalRunner {
  constructor({ root = process.cwd(), dataDir = null, runPrompt = null } = {}) {
    this.root = root;
    this.dataDir = dataDir
      ? (path.isAbsolute(dataDir) ? dataDir : path.resolve(root, dataDir))
      : path.join(root, 'data');
    this.evalsDir = path.join(this.dataDir, 'evals');
    this.tasksFile = path.join(this.evalsDir, 'tasks.json');
    this.resultsFile = path.join(this.evalsDir, 'results.json');
    this.runPrompt = runPrompt;
  }

  async init() {
    await fsp.mkdir(this.evalsDir, { recursive: true });
    await this._ensureJson(this.tasksFile, { tasks: [] });
    await this._ensureJson(this.resultsFile, { version: 1, runs: [] });
  }

  async listTasks() {
    const data = await this._readJson(this.tasksFile);
    const list = Array.isArray(data)
      ? data
      : (data && Array.isArray(data.tasks) ? data.tasks : []);
    return list
      .filter((item) => item && typeof item === 'object' && !Array.isArray(item))
      .map((item, index) => normalizeTask(item, index));
  }

  async saveTasks(tasks) {
    const raw = Array.isArray(tasks)
      ? tasks
      : (tasks && Array.isArray(tasks.tasks) ? tasks.tasks : []);
    const normalized = raw.map((task, index) => normalizeTask(task, index));
    await this._writeJson(this.tasksFile, { tasks: normalized });
    return normalized;
  }

  async run({ tasks = null, runPrompt = null, onProgress = null } = {}) {
    const promptFn = typeof runPrompt === 'function'
      ? runPrompt
      : (typeof this.runPrompt === 'function' ? this.runPrompt : null);
    if (!promptFn) throw new Error('runPrompt не задан');

    let list;
    if (tasks === null || tasks === undefined) {
      list = await this.listTasks();
    } else if (Array.isArray(tasks)) {
      list = tasks.slice();
    } else {
      throw new TypeError('tasks должен быть массивом');
    }

    const startedAt = Date.now();
    const id = 'eval-' + startedAt.toString(36) + '-' + crypto.randomBytes(3).toString('hex');
    const results = [];

    for (let i = 0; i < list.length; i++) {
      const task = list[i] && typeof list[i] === 'object' && !Array.isArray(list[i]) ? list[i] : {};
      const t0 = Date.now();
      let output = '';
      let error = null;

      try {
        const res = await promptFn(task);
        output = res === undefined || res === null ? '' : String(res);
      } catch (err) {
        error = err && err.message !== undefined ? String(err.message) : String(err);
        output = '';
      }

      const ms = Math.max(0, Date.now() - t0);
      const scored = scoreTask(task, output);
      const entry = {
        taskId: task.id === undefined || task.id === null ? '' : String(task.id),
        name: task.name === undefined || task.name === null ? '' : String(task.name),
        ok: scored.ok,
        score: scored.score,
        failures: scored.failures,
        output: output.slice(0, OUTPUT_LIMIT),
        ms,
        error,
      };
      results.push(entry);

      if (typeof onProgress === 'function') {
        try {
          await onProgress({ index: i, done: i + 1, total: list.length, task, result: entry });
        } catch { /* прогресс не должен ломать прогон */ }
      }
    }

    const finishedAt = Date.now();
    const total = results.length;
    const passed = results.filter((r) => r.ok).length;
    const failed = total - passed;
    const scoreSum = results.reduce((sum, r) => sum + (Number(r.score) || 0), 0);
    const run = {
      id,
      startedAt,
      finishedAt,
      total,
      passed,
      failed,
      scoreAvg: total ? scoreSum / total : 0,
      results,
    };

    const previous = await this._readResults();
    const runs = [run, ...previous.runs].slice(0, MAX_RUNS);
    await this._writeJson(this.resultsFile, { version: 1, runs });
    return run;
  }

  async _readResults() {
    const data = await this._readJson(this.resultsFile);
    if (Array.isArray(data)) return { version: 1, runs: data };
    if (data && typeof data === 'object' && Array.isArray(data.runs)) {
      return { version: 1, runs: data.runs };
    }
    return { version: 1, runs: [] };
  }

  async _readJson(file) {
    try {
      return JSON.parse(await fsp.readFile(file, 'utf8'));
    } catch {
      return null;
    }
  }

  async _ensureJson(file, fallback) {
    try {
      await fsp.access(file);
      return;
    } catch { /* файла ещё нет */ }
    await this._writeJson(file, fallback);
  }

  async _writeJson(file, data) {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      await fsp.writeFile(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
      await fsp.rename(tmp, file);
    } catch (err) {
      try { await fsp.unlink(tmp); } catch { /* */ }
      throw err;
    }
  }
}

module.exports = { EvalRunner, scoreTask };
