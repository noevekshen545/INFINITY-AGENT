'use strict';
/**
 * RPC-скрипты: Python-скрипт вместо цепочки tool-calls.
 *
 * Модель делает один вызов run_rpc_script, скрипт внутри вызывает любые
 * инструменты через `from ferst_rpc import call, try_call, list_tools`.
 * Вложенные вызовы проходят разрешения/подтверждения/хуки/аудит, но их
 * результаты не попадают в messages диалога — в контекст модели возвращается
 * только exit_code/stdout/stderr и краткая сводка RPC-вызовов.
 * Обычные tool-calls при этом остаются доступны без изменений.
 */
const fsp = require('fs').promises;
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const runtimeTools = require('../runtime-tools');
const { startRpcBridge } = require('../rpc-bridge');
const { sliceSafe } = require('../textsafe');

const HELPER_DIR = path.resolve(__dirname, '..', '..', 'tools', 'rpc');
const MAX_CODE = 200000;
const MAX_STDOUT = 20000;
const MAX_STDERR = 10000;
const STREAM_CAP = 1024 * 1024;
const TIMEOUT_DEFAULT = 120000;
const TIMEOUT_MAX = 600000;
const MAX_CALLS_DEFAULT = 100;
const MAX_CALLS_LIMIT = 500;

function killChildTree(child) {
  if (!child) return;
  try {
    if (process.platform === 'win32' && child.pid) {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.on('error', () => { try { child.kill(); } catch { /* */ } });
    } else if (child.pid) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* */ } }
    } else {
      try { child.kill('SIGKILL'); } catch { /* */ }
    }
  } catch { try { child.kill(); } catch { /* */ } }
}

function cutText(s, n) {
  const text = String(s || '');
  if (text.length <= n) return text;
  return sliceSafe(text, n) + `\n… [обрезано, всего ${text.length} символов]`;
}

function pluralCalls(n) {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return 'вызов';
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return 'вызова';
  return 'вызовов';
}

module.exports = [
  {
    name: 'run_rpc_script',
    description:
      'Выполнить Python RPC-скрипт, который может вызывать инструменты агента через локальный RPC: ' +
      '`from ferst_rpc import call, call_tool, try_call, list_tools`. ' +
      'call("имя_инструмента", {"аргумент": "значение"}) возвращает результат инструмента строкой (при ошибке/отказе — ToolError), ' +
      'try_call(...) возвращает словарь {ok, result|error, denied, code, ms}, list_tools() — список инструментов. ' +
      'Промежуточные вызовы и их результаты НЕ добавляются в контекст диалога: модель получает только exit_code, stdout/stderr скрипта и краткую сводку RPC-вызовов — один tool-call вместо цепочки (zero-context-cost turns). ' +
      'Используй для циклов, пакетной обработки, обхода файлов, парсинга/агрегации и многократных вызовов, когда промежуточные результаты не нужны модели; для одного простого действия вызывай инструмент напрямую. ' +
      'Все вложенные вызовы проходят те же разрешения, подтверждения пользователя, хуки, снапшоты и аудит, что и обычные инструменты; вложенный run_rpc_script запрещён. ' +
      'Нужен Python (обычно доступен). Пример: `from ferst_rpc import call; data = call("read_file", {"path": "package.json"}); print(len(data))`.',
    parameters: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'Python-код для выполнения (UTF-8). Укажи code или script (что-то одно).' },
        script: { type: 'string', description: 'Путь к существующему .py-файлу внутри рабочей папки (например, scripts/check.py). Альтернатива code.' },
        args: { description: 'Аргументы командной строки для скрипта: массив строк (или одна строка). Доступны в sys.argv[1:].', items: { type: 'string' }, type: 'array' },
        cwd: { type: 'string', description: 'Рабочий каталог внутри рабочей папки (необязательно; по умолчанию — корень рабочей папки).' },
        timeout: { type: 'number', description: 'Таймаут в мс (по умолчанию 120000, максимум 600000). При превышении процесс останавливается.' },
        max_calls: { type: 'number', description: 'Максимум вложенных RPC-вызовов инструментов (по умолчанию 100, максимум 500).' },
      },
      required: [],
    },
    async execute(args, ctx) {
      args = args || {};
      const registry = ctx && ctx.registry;
      if (!registry || typeof registry.execute !== 'function') throw new Error('RPC-скрипт: реестр инструментов недоступен');
      const py = registry.pythonInfo;
      if (!py || !py.cmd) throw new Error('Python не найден на этой машине — установи Python 3 и перезапусти приложение');
      const root = (ctx && ctx.root) || process.cwd();

      let cwd = root;
      if (args.cwd !== undefined && args.cwd !== null && String(args.cwd).trim()) {
        const abs = path.resolve(root, String(args.cwd));
        const relCwd = path.relative(root, abs);
        if (relCwd.startsWith('..') || path.isAbsolute(relCwd)) throw new Error('cwd вне рабочей папки');
        let stCwd = null;
        try { stCwd = await fsp.stat(abs); } catch { throw new Error('Рабочий каталог не найден: ' + String(args.cwd)); }
        if (!stCwd.isDirectory()) throw new Error('cwd не является каталогом: ' + String(args.cwd));
        cwd = abs;
      }

      const rawCode = typeof args.code === 'string' ? args.code : '';
      const rawScript = typeof args.script === 'string' ? args.script.trim() : '';
      if (rawCode && rawScript) throw new Error('Укажи что-то одно: code (код) или script (путь к .py-файлу)');
      if (!rawCode && !rawScript) throw new Error('Нужен Python-код в code или путь к .py-файлу в script');
      if (rawCode.length > MAX_CODE) throw new Error(`code слишком длинный (${rawCode.length} > ${MAX_CODE} символов)`);

      let tmpDir = '';
      let scriptPath = '';
      if (rawScript) {
        const abs = path.resolve(root, rawScript);
        const rel = path.relative(root, abs);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('script вне рабочей папки');
        let stScript = null;
        try { stScript = await fsp.stat(abs); } catch { throw new Error('Скрипт не найден: ' + rawScript); }
        if (!stScript.isFile()) throw new Error('script не является файлом: ' + rawScript);
        if (!/\.pyw?$/i.test(abs)) throw new Error('script должен быть .py-файлом');
        scriptPath = abs;
      } else {
        tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ferst-rpc-'));
        scriptPath = path.join(tmpDir, 'script.py');
        await fsp.writeFile(scriptPath, rawCode, 'utf8');
      }

      const timeout = Math.min(Math.max(Number(args.timeout) || TIMEOUT_DEFAULT, 1000), TIMEOUT_MAX);
      const maxCalls = Math.min(Math.max(Math.floor(Number(args.max_calls) || MAX_CALLS_DEFAULT), 1), MAX_CALLS_LIMIT);
      let scriptArgs = [];
      if (Array.isArray(args.args)) scriptArgs = args.args.map((x) => String(x)).slice(0, 200);
      else if (typeof args.args === 'string' && args.args.trim()) scriptArgs = [args.args];

      let bridge = null;
      try {
        bridge = await startRpcBridge({
          registry, ctx, maxCalls,
          parentToolCallId: (ctx && ctx.toolCallId) ? String(ctx.toolCallId) : '',
        });
        const env = runtimeTools.augmentEnv(process.env);
        const prevPyPath = env.PYTHONPATH || env.PythonPath || '';
        env.PYTHONPATH = HELPER_DIR + (prevPyPath ? path.delimiter + prevPyPath : '');
        env.PYTHONIOENCODING = 'utf-8';
        env.PYTHONUTF8 = '1';
        env.PYTHONUNBUFFERED = '1';
        env.FERST_RPC_URL = bridge.url;
        env.FERST_RPC_TOKEN = bridge.token;
        env.FERST_RPC_TIMEOUT = String(Math.ceil(timeout / 1000) + 10);

        const run = await new Promise((resolve) => {
          let stdout = '';
          let stderr = '';
          let outLen = 0;
          let errLen = 0;
          let outTrunc = false;
          let errTrunc = false;
          let settled = false;
          let timedOut = false;
          let aborted = false;
          const child = spawn(py.cmd, ['-u', scriptPath, ...scriptArgs], {
            cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
            detached: process.platform !== 'win32',
          });
          const finish = (code, signal) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (ctx && ctx.signal) { try { ctx.signal.removeEventListener('abort', onAbort); } catch { /* */ } }
            resolve({ code, signal, stdout, stderr, timedOut, aborted, outTrunc, errTrunc });
          };
          const kill = () => { try { killChildTree(child); } catch { /* */ } };
          const timer = setTimeout(() => { timedOut = true; kill(); }, timeout);
          const onAbort = () => { aborted = true; kill(); };
          if (ctx && ctx.signal) {
            if (ctx.signal.aborted) onAbort();
            else ctx.signal.addEventListener('abort', onAbort, { once: true });
          }
          try { child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8'); } catch { /* */ }
          child.stdout.on('data', (s) => {
            if (outLen >= STREAM_CAP) { outTrunc = true; return; }
            const part = outLen + s.length > STREAM_CAP ? s.slice(0, STREAM_CAP - outLen) : s;
            stdout += part;
            outLen += part.length;
            if (part.length < s.length) outTrunc = true;
          });
          child.stderr.on('data', (s) => {
            if (errLen >= STREAM_CAP) { errTrunc = true; return; }
            const part = errLen + s.length > STREAM_CAP ? s.slice(0, STREAM_CAP - errLen) : s;
            stderr += part;
            errLen += part.length;
            if (part.length < s.length) errTrunc = true;
          });
          child.on('error', (e) => {
            stderr += (stderr ? '\n' : '') + (e && e.message ? e.message : String(e));
            finish(-1, null);
          });
          child.on('close', (code, signal) => finish(code, signal));
        });

        const lines = [`exit_code: ${run.code === null || run.code === undefined ? -1 : run.code}`];
        if (run.timedOut) lines.push(`ВНИМАНИЕ: превышен таймаут (${timeout} мс), процесс остановлен`);
        if (run.aborted) lines.push('ВНИМАНИЕ: скрипт остановлен пользователем');
        if (run.signal && !run.timedOut && !run.aborted) lines.push(`signal: ${run.signal}`);
        if (run.stdout) lines.push('--- stdout ---\n' + cutText(run.stdout, MAX_STDOUT) + (run.outTrunc ? '\n… [поток обрезан]' : ''));
        if (run.stderr) lines.push('--- stderr ---\n' + cutText(run.stderr, MAX_STDERR) + (run.errTrunc ? '\n… [поток обрезан]' : ''));
        if (run.code !== 0 && !run.stdout && !run.stderr && !run.timedOut && !run.aborted) {
          lines.push('Скрипт завершился с ошибкой и не вывел диагностику.');
        }
        if (bridge.totalCalls > 0) {
          const list = bridge.calls.slice(-30);
          const names = list.map((c) => `${c.name}${c.ok ? '' : (c.denied ? ' (отказ)' : ' (ошибка)')}`).join(', ');
          const more = bridge.totalCalls > list.length ? `, … ещё ${bridge.totalCalls - list.length}` : '';
          lines.push(`RPC: ${bridge.totalCalls} ${pluralCalls(bridge.totalCalls)}${names ? ' — ' + names : ''}${more}`);
        }
        return lines.join('\n');
      } finally {
        if (bridge) { try { bridge.close(); } catch { /* */ } }
        if (tmpDir) {
          try { await fsp.rm(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* */ }
        }
      }
    },
  },
];
