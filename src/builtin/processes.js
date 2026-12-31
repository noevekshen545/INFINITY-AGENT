'use strict';
// Фоновые процессы: run_background / list_background / read_background / kill_background.
// Команды запускаются detached с логом в data/background/<id>.log и не держат цикл агента.
const { spawn } = require('child_process');
const fsp = require('fs').promises;
const fs = require('fs');
const path = require('path');
const { sliceSafe, tailSafe } = require('../textsafe');

const procs = new Map(); // id -> {id, name, command, pid, startedAt, logFile, alive, exitCode, sessionId, ...}
let counter = 0;
const completionQueue = [];        // события завершения, ещё не забранные агентом (drain)
const completionListeners = new Set(); // серверные слушатели (доставка в чат / авто-продолжение)

/** Читаемый текст вывода процесса (без служебной строки запуска). */
function readOutput(logFile, max = 4000) {
  try {
    const txt = fs.readFileSync(logFile, 'utf8');
    const lines = txt.split(/\r?\n/).filter((l) => !l.startsWith('=== запуск '));
    const out = lines.join('\n').trim();
    return out.length > max ? '…\n' + tailSafe(out, max) : out;
  } catch { return ''; }
}

/** Сформировать человекочитаемое описание завершения процесса (markdown). */
function formatCompletion(ev) {
  const ok = ev && ev.ok;
  const durMs = Math.max(0, Number(ev && ev.durationMs) || 0);
  const dur = durMs < 1000 ? `${durMs} мс` : `${(durMs / 1000).toFixed(1)} с`;
  let status;
  if (ok) status = 'успешно (код 0)';
  else if (ev && ev.killed) status = `остановлен${ev.signal ? ' (' + ev.signal + ')' : ''}`;
  else status = ev && ev.exitCode !== null && ev.exitCode !== undefined ? `код выхода ${ev.exitCode}` : 'завершён без кода выхода';
  const title = `Фоновый процесс ${ev.id}${ev.name ? ` «${ev.name}»` : ''} завершён: ${status} · ${dur}`;
  const cmd = ev.command ? `\nКоманда: \`${sliceSafe(String(ev.command), 200)}\`` : '';
  const out = ev.output
    ? `\n\nВывод:\n\`\`\`\n${tailSafe(String(ev.output), 3000)}\n\`\`\``
    : '\n\n(вывод пуст)';
  return title + cmd + out;
}

/** Забрать события завершения для сессии (или все, если sessionId не задан). */
function drainCompletions(sessionId) {
  if (sessionId === undefined || sessionId === null) return completionQueue.splice(0);
  const out = [];
  for (let i = 0; i < completionQueue.length;) {
    if (completionQueue[i].sessionId === sessionId) out.push(completionQueue.splice(i, 1)[0]);
    else i++;
  }
  return out;
}
function peekCompletions(sessionId) {
  return completionQueue.filter((e) => sessionId === undefined || sessionId === null || e.sessionId === sessionId);
}
/** Изъять конкретное событие из очереди (если оно уже доставлено в чат напрямую). */
function consumeCompletion(ev) {
  if (!ev) return false;
  const i = completionQueue.findIndex((e) => e.id === ev.id && e.finishedAt === ev.finishedAt);
  if (i < 0) return false;
  completionQueue.splice(i, 1);
  return true;
}
function onComplete(fn) {
  if (typeof fn === 'function') completionListeners.add(fn);
  return () => completionListeners.delete(fn);
}

function safeCwd(root, cwd) {
  if (!cwd) return root;
  const abs = path.resolve(root, cwd);
  const rel = path.relative(root, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('cwd вне рабочей папки');
  return abs;
}

function stats() {
  let running = 0;
  for (const p of procs.values()) if (p.alive) running++;
  return { total: procs.size, running };
}

function getProc(id) {
  return procs.get(id) || null;
}

module.exports = [
  {
    name: 'run_background',
    description: 'Запустить команду в фоновом процессе и сразу получить управление (не ждать завершения): сервер, длинный скрипт, наблюдатель, периодическая задача. Можно продолжать работать, пока процесс выполняется. Когда процесс завершится — агент автоматически получит уведомление с кодом выхода, длительностью и выводом (в этом же ходе или следующим сообщением в чате). Вывод также пишется в лог-файл. Управление: list_background, read_background, kill_background.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Команда для запуска' },
        name: { type: 'string', description: 'Понятное имя процесса (для списка)' },
        cwd: { type: 'string', description: 'Рабочий каталог внутри проекта (необязательно)' },
      },
      required: ['command'],
    },
    async execute(args, ctx) {
      const cwd = safeCwd(ctx.root, args.cwd);
      const dir = path.join(ctx.root, 'data', 'background');
      await fsp.mkdir(dir, { recursive: true });
      const id = 'bg-' + Date.now().toString(36) + '-' + (++counter);
      const logFile = path.join(dir, `${id}.log`);
      const execMgr = ctx && ctx.execution;
      const backend = execMgr && typeof execMgr.backend === 'function' ? execMgr.backend() : 'local';
      const fd = fs.openSync(logFile, 'a');
      fs.writeSync(fd, `\n=== запуск ${new Date().toLocaleString('ru-RU')} | ${sliceSafe(String(args.command), 200)} ===\n`);
      let rec = null;
      const finishRec = (code, signal) => {
        if (!rec || rec.finished) return;
        rec.finished = true;
        rec.alive = false;
        rec.exitCode = code;
        rec.finishedAt = Date.now();
        // формируем событие завершения (вывод читаем из лога асинхронно)
        setImmediate(() => {
          const ev = {
            id: rec.id,
            name: rec.name,
            command: rec.command,
            sessionId: rec.sessionId,
            profileId: rec.profileId || null,
            backend: rec.backend || 'local',
            exitCode: code,
            signal: signal || null,
            killed: !!rec.killed,
            ok: !rec.killed && code === 0,
            startedAt: rec.startedAt,
            finishedAt: rec.finishedAt,
            durationMs: rec.finishedAt - rec.startedAt,
            output: readOutput(rec.logFile, 4000),
          };
          rec.event = ev;
          completionQueue.push(ev);
          for (const fn of completionListeners) {
            try { fn(ev); } catch { /* слушатель не должен ломать процесс */ }
          }
        });
      };
      const trimProcs = () => {
        if (procs.size > 50) {
          for (const [oldId, oldP] of [...procs]) {
            if (procs.size <= 40) break;
            if (!oldP.alive) procs.delete(oldId);
          }
        }
      };
      const baseRec = () => ({
        id,
        name: String(args.name || '').slice(0, 60),
        command: String(args.command).slice(0, 300),
        pid: null,
        startedAt: Date.now(),
        logFile,
        cwd,
        sessionId: (ctx.session && ctx.session.id) || null,
        profileId: ctx.profileId || null,
        alive: true,
        exitCode: null,
        finishedAt: null,
        killed: false,
        finished: false,
        backend,
        _finish: finishRec,
      });

      // Удалённый backend: docker/ssh/modal/singularity — локальный дочерний процесс адаптера;
      // daytona — асинхронное выполнение через HTTP API.
      if (execMgr && backend !== 'local') {
        let spec;
        try { spec = execMgr.buildBackgroundSpawn({ command: args.command, cwd: args.cwd || '', root: ctx.root, timeout: 3600000 }); }
        catch (e) { try { fs.closeSync(fd); } catch { /* */ } throw e; }
        if (spec && spec.kind === 'process') {
          const child = spawn(spec.cmd, spec.args, {
            cwd: spec.cwd || cwd,
            env: { ...process.env, ...(spec.env || {}) },
            windowsHide: true,
            stdio: ['ignore', fd, fd],
          });
          fs.closeSync(fd);
          child.unref();
          rec = { ...baseRec(), pid: child.pid };
          procs.set(id, rec);
          child.on('exit', (code, signal) => finishRec(code, signal));
          child.on('error', (err) => {
            try { fs.appendFileSync(logFile, `\nОшибка запуска (${backend}): ${(err && err.message) || err}\n`); } catch { /* */ }
            finishRec(1, null);
          });
          trimProcs();
          return [
            `Фоновый процесс запущен: ${id}${rec.name ? ` («${rec.name}»)` : ''}`,
            `Backend: ${backend}`,
            `PID: ${child.pid}`,
            `Команда: ${rec.command}`,
            `Лог: ${path.relative(ctx.root, logFile)}`,
            `Ты можешь продолжать работу, пока процесс выполняется; когда он завершится, автоматически придёт уведомление с кодом выхода и выводом.`,
            `Ручные способы: read_background {id:"${id}"} · list_background · kill_background {id:"${id}"}`,
          ].join('\n');
        }
        if (spec && spec.kind === 'http') {
          try { fs.closeSync(fd); } catch { /* */ }
          rec = baseRec();
          procs.set(id, rec);
          (async () => {
            try {
              const r = await execMgr.exec({ command: args.command, cwd: args.cwd || '', timeout: 3600000, root: ctx.root });
              let extra = '';
              if (r && r.stdout) extra += String(r.stdout);
              if (r && r.stderr) extra += (extra && !extra.endsWith('\n') ? '\n' : '') + String(r.stderr);
              if (r && r.error) extra += `\nОшибка backend: ${r.error}`;
              if (extra) { try { fs.appendFileSync(logFile, extra + (extra.endsWith('\n') ? '' : '\n')); } catch { /* */ } }
              finishRec(r && r.code != null ? r.code : 1, null);
            } catch (e) {
              try { fs.appendFileSync(logFile, `\nОшибка backend: ${(e && e.message) || e}\n`); } catch { /* */ }
              finishRec(1, null);
            }
          })();
          trimProcs();
          return [
            `Фоновый процесс запущен: ${id}${rec.name ? ` («${rec.name}»)` : ''}`,
            `Backend: ${backend} (асинхронное выполнение через HTTP API)`,
            `ID: ${id}`,
            `Команда: ${rec.command}`,
            `Лог: ${path.relative(ctx.root, logFile)}`,
            `Когда выполнение завершится, автоматически придёт уведомление с кодом выхода и выводом.`,
            `Ручные способы: read_background {id:"${id}"} · list_background · kill_background {id:"${id}"}`,
          ].join('\n');
        }
        try { fs.closeSync(fd); } catch { /* */ }
        throw new Error('Backend «' + backend + '» не поддерживает фоновый запуск');
      }

      const child = spawn(String(args.command), {
        cwd,
        shell: true,
        // ВАЖНО: без detached — на Windows в связке shell:true+detached вывод
        // в fd-лог теряется. unref() даёт независимость от цикла событий сервера.
        windowsHide: true,
        stdio: ['ignore', fd, fd],
      });
      fs.closeSync(fd);
      child.unref();
      rec = { ...baseRec(), backend: 'local', pid: child.pid };
      procs.set(id, rec);
      child.on('exit', (code, signal) => finishRec(code, signal));
      child.on('error', (err) => {
        try { fs.appendFileSync(logFile, `\nОшибка запуска: ${(err && err.message) || err}\n`); } catch { /* */ }
        finishRec(1, null);
      });
      trimProcs();
      return [
        `Фоновый процесс запущен: ${id}${rec.name ? ` («${rec.name}»)` : ''}`,
        `PID: ${child.pid}`,
        `Команда: ${rec.command}`,
        `Лог: ${path.relative(ctx.root, logFile)}`,
        `Ты можешь продолжать работу, пока процесс выполняется; когда он завершится, автоматически придёт уведомление с кодом выхода и выводом.`,
        `Ручные способы: read_background {id:"${id}"} · list_background · kill_background {id:"${id}"}`,
      ].join('\n');
    },
  },
  {
    name: 'list_background',
    description: 'Список фоновых процессов: id, команда, PID, возраст, статус, хвост лога.',
    parameters: { type: 'object', properties: {}, required: [] },
    async execute() {
      if (!procs.size) return 'Фоновых процессов нет.';
      const rows = [];
      for (const p of procs.values()) {
        const up = Math.round((Date.now() - p.startedAt) / 1000);
        let tail = '';
        try {
          const txt = await fsp.readFile(p.logFile, 'utf8');
          tail = sliceSafe(txt.trim().split('\n').slice(-2).join(' | '), 140);
        } catch { /* лог пуст */ }
        rows.push(
          `${p.id} · ${p.alive ? 'выполняется' : `завершён (exit ${p.exitCode})`} · PID ${p.pid} · ${up} с\n` +
          `  ${p.command}${p.name ? ` («${p.name}»)` : ''}\n` +
          `  лог: ${tail || '(пусто)'}`
        );
      }
      return rows.join('\n');
    },
  },
  {
    name: 'read_background',
    description: 'Прочитать хвост лога фонового процесса (последние строки вывода).',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'id процесса (из run_background / list_background)' },
        tail_chars: { type: 'number', description: 'Сколько символов с конца лога (по умолчанию 4000, максимум 30000)' },
      },
      required: ['id'],
    },
    async execute(args) {
      const p = procs.get(String(args.id || '').trim());
      if (!p) throw new Error('Процесс не найден (список: list_background)');
      const n = Math.min(Math.max(Number(args.tail_chars) || 4000, 100), 30000);
      let txt = '';
      try { txt = await fsp.readFile(p.logFile, 'utf8'); } catch { return 'Лог пуст или недоступен.'; }
      const cut = txt.length > n ? '…\n' + txt.slice(-n) : txt;
      return `Лог ${p.id} (${p.alive ? 'выполняется' : 'завершён'}, всего ${txt.length} симв.):\n${cut}`;
    },
  },
  {
    name: 'kill_background',
    description: 'Остановить фоновый процесс по id.',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', description: 'id процесса' } },
      required: ['id'],
    },
    async execute(args) {
      const p = procs.get(String(args.id || '').trim());
      if (!p) throw new Error('Процесс не найден (список: list_background)');
      if (!p.alive) return `Процесс ${p.id} уже завершён (exit ${p.exitCode}).`;
      p.killed = true;
      if (p.pid) {
        try { process.kill(p.pid); } catch { /* уже мёртв */ }
        p.alive = false;
        return `Процесс ${p.id} (PID ${p.pid}) остановлен.`;
      }
      // Асинхронный HTTP-backend (Daytona): локального PID нет — помечаем завершённым
      try { if (typeof p._finish === 'function') p._finish(1, 'SIGTERM'); } catch { /* */ }
      p.alive = false;
      return `Процесс ${p.id} помечен остановленным (backend ${p.backend || 'remote'}).`;
    },
  },
];

// Дополнительно: доступ к реестру для сервера и агента (API панели «Процессы», доставка завершений)
module.exports.stats = stats;
module.exports.getProc = getProc;
module.exports.procs = procs;
module.exports.drainCompletions = drainCompletions;
module.exports.peekCompletions = peekCompletions;
module.exports.consumeCompletion = consumeCompletion;
module.exports.onComplete = onComplete;
module.exports.formatCompletion = formatCompletion;
module.exports.readOutput = readOutput;
