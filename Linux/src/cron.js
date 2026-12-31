'use strict';
// Cron-планировщик (data/cron/jobs.json).
// Расписание: cron-выражение из 5 полей (минута час день месяц день_недели,
// пример: "*/30 * * * *" или "0 9 * * 1-5") либо интервал ("every:10m").
// Типы задач: prompt (агент выполняет инструкцию) | command (команда терминала).
const fsp = require('fs').promises;
const path = require('path');
const crypto = require('crypto');

const DOW_ALIASES = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
const MIN_INTERVAL_MS = 10000;

function parseField(field, min, max) {
  const set = new Set();
  for (const part of String(field).split(',')) {
    const p = part.trim();
    if (!p) throw new Error('пустой элемент поля');
    let m;
    if (p === '*') {
      for (let i = min; i <= max; i++) set.add(i);
      continue;
    }
    if ((m = p.match(/^\*\/(\d+)$/))) {
      const step = +m[1];
      if (step < 1) throw new Error('шаг должен быть ≥ 1');
      for (let i = min; i <= max; i += step) set.add(i);
      continue;
    }
    if ((m = p.match(/^(\d+)-(\d+)(?:\/(\d+))?$/))) {
      const a = +m[1];
      const b = +m[2];
      const step = m[3] ? +m[3] : 1;
      if (a > b) throw new Error(`диапазон ${a}-${b} некорректен`);
      if (step < 1) throw new Error('шаг должен быть ≥ 1');
      for (let i = a; i <= b; i += step) set.add(Math.min(i, max));
      continue;
    }
    if ((m = p.match(/^(\d+)$/))) {
      const v = +m[1];
      if (v < min || v > max) throw new Error(`значение ${v} вне диапазона [${min}; ${max}]`);
      set.add(v);
      continue;
    }
    throw new Error(`не распознан элемент поля «${p}»`);
  }
  if (!set.size) throw new Error('пустое поле');
  return set;
}

class CronSchedule {
  constructor(expr) {
    const parts = String(expr).trim().split(/\s+/);
    if (parts.length !== 5) {
      throw new Error('cron-выражение должно быть из 5 полей: минута час день месяц день_недели (пример «*/5 * * * *» или «0 9 * * 1-5», пн=1…вс=0/7)');
    }
    this.expr = parts.join(' ');
    this.mi = parseField(parts[0], 0, 59);
    this.h = parseField(parts[1], 0, 23);
    this.dom = parseField(parts[2], 1, 31);
    this.mon = parseField(parts[3], 1, 12);
    const dowField = parts[4].toLowerCase().replace(/[a-z]+/g, (w) => (w in DOW_ALIASES ? DOW_ALIASES[w] : w));
    this.dow = parseField(dowField, 0, 7);
    if (this.dow.has(7)) { this.dow.delete(7); this.dow.add(0); }
  }
  matches(date) {
    return this.mi.has(date.getMinutes()) &&
      this.h.has(date.getHours()) &&
      this.dom.has(date.getDate()) &&
      this.mon.has(date.getMonth() + 1) &&
      this.dow.has(date.getDay());
  }
}

function parseInterval(str) {
  const m = String(str).trim().match(/^every:(\d+(?:\.\d+)?)\s*([smhd])$/i);
  if (!m) return null;
  const mult = { s: 1000, m: 60000, h: 3600000, d: 86400000 }[m[2].toLowerCase()];
  const ms = Math.round(+m[1] * mult);
  if (ms < MIN_INTERVAL_MS) throw new Error('интервал должен быть не меньше 10 секунд (пример «every:5m»)');
  return ms;
}

// Одноразовые расписания: «in:2h» (через 2 часа), «at:10:30» (ближайшее такое
// время), «at:2026-12-25 09:00» (абсолютное). Возвращает null, если не подошло.
function parseOnce(str) {
  const s = String(str).trim();
  let m;
  if ((m = s.match(/^in:(\d+(?:\.\d+)?)\s*([smhd])$/i))) {
    const mult = { s: 1000, m: 60000, h: 3600000, d: 86400000 }[m[2].toLowerCase()];
    const ms = Math.round(+m[1] * mult);
    if (ms < MIN_INTERVAL_MS) throw new Error('одноразовый отсчёт должен быть не меньше 10 секунд (пример «in:15m», «in:2h»)');
    return { kind: 'once', ms, nextRun: Date.now() + ms, text: s.toLowerCase() };
  }
  if ((m = s.match(/^at:(\d{1,2}):(\d{2})$/))) {
    const h = +m[1];
    const mi = +m[2];
    if (h > 23 || mi > 59) throw new Error('некорректное время в «at:HH:MM»');
    const now = new Date();
    const target = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, mi, 0, 0);
    if (target.getTime() <= now.getTime()) target.setDate(target.getDate() + 1);
    return { kind: 'once', ms: target.getTime() - now.getTime(), nextRun: target.getTime(), text: s.toLowerCase() };
  }
  if ((m = s.match(/^at:(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})$/))) {
    const t = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], 0, 0);
    if (isNaN(t.getTime())) throw new Error('некорректная дата в «at:ГГГГ-ММ-ДД ЧЧ:ММ»');
    if (t.getTime() <= Date.now()) throw new Error('это время уже прошло — используй «in:…» или «at:HH:MM»');
    return { kind: 'once', ms: t.getTime() - Date.now(), nextRun: t.getTime(), text: s.toLowerCase() };
  }
  return null;
}

function jobView(j) {
  return {
    id: j.id,
    name: j.name,
    type: j.type,
    enabled: j.enabled,
    completed: !!j.completed,
    schedule: j.schedule.text,
    kind: j.schedule.kind,
    prompt: j.type === 'prompt' ? String(j.prompt || '').slice(0, 300) : '',
    command: j.command || '',
    createdAt: j.createdAt,
    lastRun: j.lastRun,
    lastResult: j.lastResult,
    nextRun: j.schedule.kind === 'cron' ? null : j.schedule.nextRun,
    history: j.history || [],
    sessionId: j.sessionId || null,          // чат-источник (где создана задача)
    lastSessionId: j.lastSessionId || null,  // чат, куда лёг последний результат
  };
}

class CronStore {
  constructor(root) {
    this.root = root;
    this.dir = path.join(root, 'data', 'cron');
    this.file = path.join(this.dir, 'jobs.json');
    this.jobs = [];
    this._matchers = new Map(); // expr -> CronSchedule (кэш)
  }

  async init() {
    await fsp.mkdir(this.dir, { recursive: true });
    try {
      const loaded = JSON.parse(await fsp.readFile(this.file, 'utf8'));
      if (Array.isArray(loaded)) this.jobs = loaded;
    } catch { /* пусто */ }
  }

  async _save() {
    await fsp.writeFile(this.file, JSON.stringify(this.jobs, null, 2), 'utf8');
  }

  _matcher(expr) {
    if (!this._matchers.has(expr)) this._matchers.set(expr, new CronSchedule(expr));
    return this._matchers.get(expr);
  }

  list() {
    return this.jobs.map(jobView);
  }

  get(id) {
    return this.jobs.find((j) => j.id === id) || null;
  }

  async add({ name, schedule, type, prompt, command, sessionId = null }) {
    const s = String(schedule || '').trim();
    if (!s) throw new Error('schedule пустой: cron-выражение («*/5 * * * *») или интервал («every:10m»)');
    if (!['prompt', 'command'].includes(type)) throw new Error('type должен быть prompt или command');

    let sched;
    const interval = /^every:/i.test(s) ? parseInterval(s) : null;
    if (interval) {
      sched = { kind: 'interval', ms: interval, text: s.toLowerCase(), nextRun: Date.now() + interval };
    } else {
      const once = parseOnce(s);
      if (once) {
        sched = once;
      } else {
        const c = new CronSchedule(s); // валидация прямо здесь
        sched = { kind: 'cron', expr: c.expr, text: c.expr };
      }
    }
    if (type === 'prompt' && !String(prompt || '').trim()) throw new Error('для type=prompt нужен prompt');
    if (type === 'command' && !String(command || '').trim()) throw new Error('для type=command нужен command');

    const job = {
      id: 'c-' + Date.now().toString(36) + '-' + crypto.randomBytes(2).toString('hex'),
      name: String(name || 'задача').slice(0, 80),
      type,
      schedule: sched,
      prompt: type === 'prompt' ? String(prompt).slice(0, 4000) : '',
      command: type === 'command' ? String(command).slice(0, 1000) : '',
      enabled: true,
      createdAt: Date.now(),
      sessionId: sessionId || null,        // сессия-источник: сюда придёт результат в чат
      lastSessionId: null,
      lastRun: null,
      lastResult: null,
      lastMinuteKey: 0,
      forceRun: false,
      history: [],
    };
    this.jobs.push(job);
    await this._save();
    return jobView(job);
  }

  async remove(id) {
    const i = this.jobs.findIndex((j) => j.id === id);
    if (i < 0) throw new Error('задача не найдена');
    const [j] = this.jobs.splice(i, 1);
    await this._save();
    return jobView(j);
  }

  async toggle(id, enabled) {
    const j = this.get(id);
    if (!j) throw new Error('задача не найдена');
    j.enabled = !!enabled;
    if (j.enabled) {
      j.lastMinuteKey = 0;
      if (j.schedule.kind === 'interval') j.schedule.nextRun = Date.now() + j.schedule.ms;
      if (j.schedule.kind === 'once') {
        // перезапуск одноразовой задачи: отсчёт заново
        j.completed = false;
        j.schedule.nextRun = Date.now() + (j.schedule.ms || 0);
      }
    }
    await this._save();
    return jobView(j);
  }

  /** Запрос немедленного запуска (cron_run). */
  requestRun(id) {
    const j = this.get(id);
    if (!j) throw new Error('задача не найдена');
    j.forceRun = true;
    j.enabled = true;
  }

  /** Задачи, которые пора выполнять (вызывается тиком планировщика). */
  dueJobs(now) {
    const out = [];
    for (const j of this.jobs) {
      if (!j.enabled) continue;
      if (j.forceRun) {
        j.forceRun = false;
        out.push(j);
        continue;
      }
      if (j.schedule.kind === 'cron') {
        const minuteKey = Math.floor(now / 60000);
        if (minuteKey !== j.lastMinuteKey && this._matcher(j.schedule.expr).matches(new Date(now))) {
          out.push(j);
        }
      } else {
        // interval | once
        if (now >= (j.schedule.nextRun || 0)) out.push(j);
      }
    }
    return out;
  }

  async markRun(job, now, result, scheduledAt = null) {
    job.lastRun = now;
    job.lastResult = { ok: !!(result && result.ok), summary: String((result && result.summary) || '').slice(0, 400), at: now };
    if (result && result.lastSessionId) job.lastSessionId = result.lastSessionId;
    // минуту берём по времени тика (а не завершения) — чтобы долгая задача не съела следующий тик
    job.lastMinuteKey = Math.floor((scheduledAt || now) / 60000);
    if (job.schedule.kind === 'interval') job.schedule.nextRun = now + job.schedule.ms;
    if (job.schedule.kind === 'once') {
      // одноразовая задача после выполнения завершается
      job.enabled = false;
      job.completed = true;
      job.completedAt = now;
    }
    if (!Array.isArray(job.history)) job.history = [];
    job.history.unshift({ at: now, ok: !!(result && result.ok), summary: String((result && result.summary) || '').slice(0, 300) });
    job.history = job.history.slice(0, 10);
    await this._save();
  }
}

module.exports = { CronStore, CronSchedule, parseInterval, parseOnce };
