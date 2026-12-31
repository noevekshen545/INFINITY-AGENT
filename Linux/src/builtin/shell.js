'use strict';
/** Выполнение команд в оболочке: run_command (cmd) и run_ps1 (PowerShell-скрипты). */
const { exec, spawn, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { runSandboxed } = require('../shell-sandbox');
const TEST_CMD_RE = /(^|[\s;&|])(npm|pnpm|yarn|bun)\s+(run\s+)?test\b|pytest\b|jest\b|vitest\b|mocha\b|node\s+--test\b|cargo\s+test\b|go\s+test\b|dotnet\s+test\b|mvn\s+test\b|gradle\s+test\b/i;
const BUILD_CMD_RE = /(^|[\s;&|])(npm|pnpm|yarn|bun)\s+(run\s+)?build\b|tsc\b|vite\s+build\b|webpack\b|rollup\b|make\b|cargo\s+build\b|go\s+build\b|dotnet\s+build\b|mvn\s+package\b|gradle\s+build\b|electron-builder\b/i;
function emitShellEvents(ctx, payload) {
  try { if (ctx && typeof ctx.emitTriggerEvent === 'function') { const r = ctx.emitTriggerEvent('command_result', payload); if (r && r.catch) r.catch(() => {}); } } catch { /* */ }
  try {
    if (ctx && ctx.hooks && typeof ctx.hooks.run === 'function') {
      const cmd = String(payload.command || '');
      const p = ctx.hooks.run('command_result', payload); if (p && p.catch) p.catch(() => {});
      if (TEST_CMD_RE.test(cmd)) { const t = ctx.hooks.run('test_result', payload); if (t && t.catch) t.catch(() => {}); }
      if (BUILD_CMD_RE.test(cmd)) { const b = ctx.hooks.run('build_result', payload); if (b && b.catch) b.catch(() => {}); }
    }
  } catch { /* */ }
}

let _winOemDecoder;
function winOemDecoder() {
  if (_winOemDecoder !== undefined) return _winOemDecoder;
  _winOemDecoder = null;
  if (process.platform !== 'win32') return null;
  try {
    const out = execFileSync('cmd.exe', ['/c', 'chcp'], { windowsHide: true, timeout: 3000, encoding: 'buffer' });
    const m = /(\d{3,5})\s*\.?\s*$/.exec(out.toString('latin1').trim());
    const cp = m ? Number(m[1]) : 866;
    const label = cp === 65001 ? 'utf-8' : cp === 866 ? 'ibm866' : cp === 1251 ? 'windows-1251' : cp === 437 ? 'ibm437' : cp === 850 ? 'ibm850' : null;
    if (label) { try { _winOemDecoder = new TextDecoder(label); } catch { _winOemDecoder = null; } }
  } catch { _winOemDecoder = null; }
  return _winOemDecoder;
}

/** Декодировать вывод Windows PowerShell: UTF-8/UTF-16 с BOM, валидный UTF-8, иначе OEM-кодировка консоли (CP866 и т. п.). */
function decodePsBuffer(buf) {
  if (!buf || !buf.length) return '';
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) return buf.subarray(3).toString('utf8');
  if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) return buf.subarray(2).toString('utf16le');
  if (buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF) {
    const swapped = Buffer.from(buf.subarray(2));
    for (let i = 0; i + 1 < swapped.length; i += 2) { const t = swapped[i]; swapped[i] = swapped[i + 1]; swapped[i + 1] = t; }
    return swapped.toString('utf16le');
  }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { /* не UTF-8 */ }
  try { const d = winOemDecoder(); if (d) return d.decode(buf); } catch { /* */ }
  try { return new TextDecoder('ibm866').decode(buf); } catch { /* */ }
  return buf.toString('utf8');
}

/** Разбить строку аргументов на токены с учётом кавычек: -Path "a b" -Force. */
function splitPsArgs(raw) {
  const out = [];
  let cur = '';
  let quote = null;
  const s = String(raw || '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) { quote = null; continue; }
      if (ch === '\\' && quote === '"' && s[i + 1] === '"') { cur += '"'; i++; continue; }
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = ''; }
      continue;
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

function killChildTree(child) {
  if (!child) return;
  try {
    if (process.platform === 'win32' && child.pid) {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => { try { child.kill(); } catch { /* */ } });
    } else {
      try { child.kill('SIGKILL'); } catch { /* */ }
    }
  } catch { try { child.kill(); } catch { /* */ } }
}

function cutPsOutput(s, n) {
  return s && s.length > n ? s.slice(0, n) + `\n… [обрезано, всего ${s.length} символов]` : (s || '');
}

module.exports = [
  {
    name: 'run_command',
    description: 'Выполнить команду в терминале (Linux: /bin/sh — bash-совместимые команды; Windows: cmd). Рабочая папка — корень проекта (Linux: ~/Desktop/INFINITY-AGENT или папка из настроек). Возвращает stdout/stderr и код выхода. ВАЖНО: деструктивные и необратимые операции (удаление, перезапись системных файлов) сначала согласуй с пользователем.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Команда для выполнения' },
        cwd: { type: 'string', description: 'Рабочий каталог внутри проекта (необязательно)' },
        timeout: { type: 'number', description: 'Таймаут в мс (по умолчанию 60000, максимум 300000)' },
      },
      required: ['command'],
    },
    async execute(args, ctx) {
      const path = require('path');
      let cwd = ctx.root;
      if (args.cwd) {
        const abs = path.resolve(ctx.root, args.cwd);
        const rel = path.relative(ctx.root, abs);
        if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('cwd вне рабочей папки');
        cwd = abs;
      }
      const timeout = Math.min(Math.max(args.timeout || 60000, 1000), 300000);
      const signal = ctx && ctx.signal;
      let sandboxNote = '';
      if (ctx && ctx.settings && ctx.settings.shellSandbox === true) {
        const sb = await runSandboxed(args.command, { cwd, timeout, signal });
        if (sb && sb.supported) {
          const cut = (x, n) => (x && x.length > n ? x.slice(0, n) + `\n… [обрезано, всего ${x.length}]` : x || '');
          const parts = [`exit_code: ${sb.exitCode}`, `sandbox: ${sb.backend}`];
          if (sb.timedOut) parts.push('ВНИМАНИЕ: превышен таймаут, процесс остановлен');
          if (sb.aborted) parts.push('ВНИМАНИЕ: команда остановлена пользователем');
          if (cut(sb.stdout, 20000)) parts.push('--- stdout ---\n' + cut(sb.stdout, 20000));
          if (cut(sb.stderr, 10000)) parts.push('--- stderr ---\n' + cut(sb.stderr, 10000));
          emitShellEvents(ctx, { command: args.command, cwd, exit_code: sb.exitCode, ok: !!sb.ok, stdout: String(sb.stdout || '').slice(0, 4000), stderr: String(sb.stderr || '').slice(0, 2000), sandbox: sb.backend });
          return parts.join('\n');
        }
        sandboxNote = `ВНИМАНИЕ: песочница недоступна (${(sb && sb.reason) || 'нет backend'}) — команда выполнена локально.`;
      }
      // Изоляция исполнения: если в настройках выбран не локальный backend — команду выполняет адаптер
      const execMgr = ctx && ctx.execution;
      if (execMgr && typeof execMgr.backend === 'function' && execMgr.backend() !== 'local') {
        const r = await execMgr.exec({
          command: args.command, cwd: args.cwd || '', timeout, signal, root: ctx.root,
        });
        const cut = (s, n) => (s && s.length > n ? s.slice(0, n) + `\n… [обрезано, всего ${s.length}]` : s || '');
        const parts = [`exit_code: ${r.code}`, `backend: ${r.backend || execMgr.backend()}`];
        if (r.timedOut) parts.push('ВНИМАНИЕ: превышен таймаут, процесс остановлен');
        if (r.aborted) parts.push('ВНИМАНИЕ: команда остановлена пользователем');
        if (cut(r.stdout, 20000)) parts.push('--- stdout ---\n' + cut(r.stdout, 20000));
        if (cut(r.stderr, 10000)) parts.push('--- stderr ---\n' + cut(r.stderr, 10000));
        emitShellEvents(ctx, { command: args.command, cwd, exit_code: r.code, ok: r.code === 0 && !r.timedOut && !r.aborted, stdout: String(r.stdout || '').slice(0, 4000), stderr: String(r.stderr || '').slice(0, 2000), backend: r.backend || execMgr.backend() });
        return parts.join('\n');
      }
      return new Promise((resolve) => {
        const proc = exec(args.command, { cwd, timeout, maxBuffer: 10 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
          if (signal) signal.removeEventListener('abort', onAbort);
          const cut = (s, n) => (s && s.length > n ? s.slice(0, n) + `\n… [обрезано, всего ${s.length}]` : s || '');
          const codeNum = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
          if (err && !stdout && !stderr) {
            emitShellEvents(ctx, { command: args.command, cwd, exit_code: codeNum, ok: false, stdout: '', stderr: String(err.message || '').slice(0, 2000), timedOut: !!err.killed });
            resolve((sandboxNote ? sandboxNote + '\n' : '') + `Ошибка выполнения: ${err.message}${err.killed ? ' (таймаут)' : ''}${signal && signal.aborted ? ' (остановлено пользователем)' : ''}`);
            return;
          }
          const parts = [`exit_code: ${codeNum}`];
          if (sandboxNote) parts.push(sandboxNote);
          if (err && err.killed) parts.push('ВНИМАНИЕ: превышен таймаут, процесс остановлен');
          if (signal && signal.aborted) parts.push('ВНИМАНИЕ: команда остановлена пользователем');
          if (cut(stdout, 20000)) parts.push('--- stdout ---\n' + cut(stdout, 20000));
          if (cut(stderr, 10000)) parts.push('--- stderr ---\n' + cut(stderr, 10000));
          emitShellEvents(ctx, { command: args.command, cwd, exit_code: codeNum, ok: codeNum === 0 && !(err && err.killed) && !(signal && signal.aborted), stdout: String(stdout || '').slice(0, 4000), stderr: String(stderr || '').slice(0, 2000), timedOut: !!(err && err.killed) });
          resolve(parts.join('\n'));
        });
        const onAbort = () => { try { proc.kill(); } catch { /* уже завершён */ } };
        if (signal) {
          if (signal.aborted) onAbort();
          else signal.addEventListener('abort', onAbort, { once: true });
        }
      });
    },
  },
  {
    name: 'run_ps1',
    description: 'Запустить свой PowerShell-скрипт .ps1 из рабочей папки без ручного набора «powershell -ExecutionPolicy Bypass -File …»: сам подставляет -NoProfile -ExecutionPolicy Bypass -File, таймаут и возвращает exit_code + stdout + stderr. Путь script — относительно рабочей папки (или cwd); только внутри рабочей папки. Аргументы: args (массив или строка «-Path "a b" -Force») и/или params (объект: {"Path":"a b","Force":true} → -Path "a b" -Force). Скрипты UTF-8 без BOM с не-ASCII символами автоматически запускаются через BOM-копию (Windows PowerShell 5.1), вывод декодируется из UTF-8/CP866. В режиме подтверждений требует разрешения пользователя (как run_command).',
    parameters: {
      type: 'object',
      properties: {
        script: { type: 'string', description: 'Путь к .ps1-скрипту внутри рабочей папки (например, cs_site\\_getimgs.ps1)' },
        args: { description: 'Аргументы скрипта: массив строк или строка с кавычками (например, "-Path data -Force")' },
        params: { type: 'object', description: 'Именованные параметры: {"Path":"data","Force":true} → -Path data -Force (false/null пропускаются, массив → повтор параметра)' },
        cwd: { type: 'string', description: 'Рабочий каталог внутри рабочей папки (необязательно; по умолчанию — корень рабочей папки)' },
        timeout: { type: 'number', description: 'Таймаут в мс (по умолчанию 120000, максимум 600000)' },
      },
      required: ['script'],
    },
    async execute(args, ctx) {
      args = args || {};
      const root = (ctx && ctx.root) || process.cwd();
      let cwd = root;
      if (args.cwd) {
        cwd = path.resolve(root, String(args.cwd));
        const relCwd = path.relative(root, cwd);
        if (relCwd.startsWith('..') || path.isAbsolute(relCwd)) throw new Error('cwd вне рабочей папки');
        let stCwd = null;
        try { stCwd = fs.statSync(cwd); } catch { throw new Error('Рабочий каталог не найден: ' + String(args.cwd)); }
        if (!stCwd.isDirectory()) throw new Error('cwd не является каталогом: ' + String(args.cwd));
      }
      const rawScript = String(args.script || args.path || '').trim();
      if (!rawScript) throw new Error('Укажи script — путь к .ps1-файлу внутри рабочей папки');
      const abs = path.isAbsolute(rawScript) ? path.resolve(rawScript) : path.resolve(cwd, rawScript);
      const relToRoot = path.relative(root, abs);
      if (!relToRoot || relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) throw new Error('script вне рабочей папки');
      if (!/\.ps1$/i.test(abs)) throw new Error('run_ps1 запускает только .ps1-скрипты');
      const display = relToRoot.replace(/\\/g, '/');
      let st = null;
      try { st = fs.statSync(abs); } catch { throw new Error('Скрипт не найден: ' + display); }
      if (!st.isFile()) throw new Error('Указанный путь не является файлом: ' + display);
      if (st.size > 5 * 1024 * 1024) throw new Error('Скрипт слишком большой (максимум 5 МБ)');
      const argList = [];
      if (Array.isArray(args.args)) {
        for (const a of args.args) if (a !== undefined && a !== null) argList.push(String(a));
      } else if (typeof args.args === 'string' && args.args.trim()) {
        argList.push(...splitPsArgs(args.args));
      }
      if (args.params && typeof args.params === 'object' && !Array.isArray(args.params)) {
        for (const [k, v] of Object.entries(args.params)) {
          if (v === undefined || v === null || v === false) continue;
          const flag = k.startsWith('-') ? k : '-' + k;
          if (v === true) argList.push(flag);
          else if (Array.isArray(v)) for (const item of v) { if (item !== undefined && item !== null) argList.push(flag, String(item)); }
          else argList.push(flag, String(v));
        }
      }
      if (argList.length > 100) throw new Error('Слишком много аргументов (максимум 100)');
      const timeout = Math.min(Math.max(Number(args.timeout) || 120000, 1000), 600000);

      // Изоляция исполнения: не локальный backend — запускаем PowerShell-команду в удалённой среде
      // (Docker/SSH/Modal/Singularity/Daytona; рабочая папка должна быть доступна в среде, напр. смонтирована).
      const execMgr = ctx && ctx.execution;
      if (execMgr && typeof execMgr.backend === 'function' && execMgr.backend() !== 'local') {
        const relToCwd = path.relative(cwd, abs).replace(/\\/g, '/');
        const scriptArg = relToCwd && !relToCwd.startsWith('..') ? relToCwd : display;
        const psCmd = `powershell -NoProfile -ExecutionPolicy Bypass -File ${JSON.stringify(scriptArg)}${argList.length ? ' ' + argList.map((a) => JSON.stringify(String(a))).join(' ') : ''}`;
        const r = await execMgr.exec({ command: psCmd, cwd: args.cwd || '', timeout: Math.min(timeout, 300000), root, signal: ctx && ctx.signal });
        const codeText = r.code === null || r.code === undefined ? '1' : String(r.code);
        const parts = [`PowerShell-скрипт (${execMgr.backend()}): ${display} · exit_code: ${codeText} · ${r.ms || 0} мс`, `backend: ${execMgr.backend()}`];
        if (r.timedOut) parts.push(`ВНИМАНИЕ: превышен таймаут ${timeout} мс, процесс остановлен`);
        if (r.aborted) parts.push('ВНИМАНИЕ: скрипт остановлен пользователем');
        if (r.stdout) parts.push(cutPsOutput(String(r.stdout), 20000));
        if (r.stderr) parts.push('--- stderr ---\n' + cutPsOutput(String(r.stderr), 10000));
        emitShellEvents(ctx, { command: 'run_ps1 ' + display, cwd, exit_code: r.code, ok: r.code === 0 && !r.timedOut && !r.aborted, stdout: String(r.stdout || '').slice(0, 4000), stderr: String(r.stderr || '').slice(0, 2000), backend: r.backend || execMgr.backend() });
        return parts.join('\n');
      }

      // Windows PowerShell 5.1 читает .ps1 без BOM как ANSI и ломает кириллицу.
      // Для валидного UTF-8 без BOM делаем временную копию с BOM рядом со скриптом.
      let execScript = abs;
      let tempScript = null;
      if (process.platform === 'win32') {
        try {
          const buf = fs.readFileSync(abs);
          const hasUtf8Bom = buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF;
          const hasUtf16Bom = buf.length >= 2 && ((buf[0] === 0xFF && buf[1] === 0xFE) || (buf[0] === 0xFE && buf[1] === 0xFF));
          let validUtf8 = false;
          if (!hasUtf8Bom && !hasUtf16Bom) {
            try { new TextDecoder('utf-8', { fatal: true }).decode(buf); validUtf8 = true; } catch { /* ANSI — оставляем как есть */ }
          }
          if (!hasUtf8Bom && !hasUtf16Bom && validUtf8 && buf.some((b) => b >= 0x80)) {
            const tmpPath = path.join(path.dirname(abs), `.ferst-ps1-${process.pid}-${Date.now().toString(36)}.ps1`);
            fs.writeFileSync(tmpPath, Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), buf]));
            tempScript = tmpPath;
            execScript = tmpPath;
          }
        } catch { tempScript = null; execScript = abs; }
      }
      const cleanupTemp = () => { if (tempScript) { try { fs.unlinkSync(tempScript); } catch { /* */ } tempScript = null; } };
      const candidates = process.platform === 'win32' ? ['powershell.exe', 'pwsh'] : ['pwsh', 'powershell'];
      const signal = ctx && ctx.signal;

      const runWith = (exe, idx) => new Promise((resolve, reject) => {
        const startedAt = Date.now();
        let child;
        try {
          child = spawn(exe, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', execScript, ...argList], {
            cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
          });
        } catch (e) { reject(e); return; }
        const outBufs = [], errBufs = [];
        let outLen = 0, errLen = 0;
        let timedOut = false, aborted = false, settled = false;
        const MAX_BUF = 2 * 1024 * 1024;
        const finish = (fn, val) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (signal) signal.removeEventListener('abort', onAbort);
          cleanupTemp();
          fn(val);
        };
        const onAbort = () => { aborted = true; killChildTree(child); };
        const timer = setTimeout(() => { timedOut = true; killChildTree(child); }, timeout);
        child.stdout.on('data', (c) => {
          if (outLen < MAX_BUF) { const b = c.length > MAX_BUF - outLen ? c.subarray(0, MAX_BUF - outLen) : c; outBufs.push(b); outLen += b.length; }
        });
        child.stderr.on('data', (c) => {
          if (errLen < MAX_BUF) { const b = c.length > MAX_BUF - errLen ? c.subarray(0, MAX_BUF - errLen) : c; errBufs.push(b); errLen += b.length; }
        });
        child.on('error', (err) => {
          if (err && err.code === 'ENOENT' && idx + 1 < candidates.length) {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (signal) signal.removeEventListener('abort', onAbort);
            resolve(runWith(candidates[idx + 1], idx + 1));
            return;
          }
          finish(reject, err && err.code === 'ENOENT' ? new Error('PowerShell не найден (нужен powershell.exe или pwsh)') : err);
        });
        child.on('close', (code, sig) => {
          const stdout = decodePsBuffer(Buffer.concat(outBufs));
          const stderr = decodePsBuffer(Buffer.concat(errBufs));
          const codeText = code === null || code === undefined ? (sig ? `сигнал ${sig}` : '1') : String(code);
          const parts = [`PowerShell-скрипт: ${display} · exit_code: ${codeText} · ${Date.now() - startedAt} мс${tempScript ? ' (UTF-8 BOM-копия)' : ''}`];
          if (timedOut) parts.push(`ВНИМАНИЕ: превышен таймаут ${timeout} мс, процесс остановлен`);
          if (aborted || (signal && signal.aborted)) parts.push('ВНИМАНИЕ: скрипт остановлен пользователем');
          const outCut = cutPsOutput(stdout, 20000);
          const errCut = cutPsOutput(stderr, 10000);
          if (outCut.trim()) parts.push('--- stdout ---\n' + outCut);
          if (errCut.trim()) parts.push('--- stderr ---\n' + errCut);
          if (!outCut.trim() && !errCut.trim()) parts.push('(вывод пуст)');
          emitShellEvents(ctx, { command: 'run_ps1 ' + display, cwd, exit_code: code === null || code === undefined ? 1 : code, ok: code === 0 && !timedOut && !aborted, stdout: stdout.slice(0, 4000), stderr: stderr.slice(0, 2000), timedOut, script: display });
          finish(resolve, parts.join('\n'));
        });
        if (signal) {
          if (signal.aborted) onAbort();
          else signal.addEventListener('abort', onAbort, { once: true });
        }
      });
      return runWith(candidates[0], 0);
    },
  },
];
