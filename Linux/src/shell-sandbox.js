'use strict';
/**
 * Песочница для shell-команд (опционально, settings.shellSandbox).
 * Реальные OS-ограничения там, где доступен инструмент:
 *  - Linux: bubblewrap (bwrap) — read-only root, RW только рабочая папка, tmpfs /tmp, без сети;
 *  - macOS: sandbox-exec — запрет сети и записи вне рабочей папки/tmp;
 *  - Windows/Linux с Docker: контейнер node:22-bookworm с --network none, лимитами CPU/RAM/PIDs,
 *    смонтированной рабочей папкой и no-new-privileges;
 *  - если ничего нет — честный fallback на локальный запуск (sandboxed:false, reason).
 */
const { spawn, spawnSync } = require('child_process');
const path = require('path');

let _detectCache = null;

function hasCmd(cmd, args = ['--version']) {
  try {
    const r = spawnSync(cmd, args, { stdio: 'ignore', windowsHide: true, timeout: 4000 });
    return r.status === 0 || r.status === null;
  } catch { return false; }
}

function dockerAvailable() {
  try {
    const r = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    return r.status === 0 && !!(r.stdout || '').trim();
  } catch { return false; }
}

function detectSandbox({ force = false } = {}) {
  if (_detectCache && !force) return _detectCache;
  let res;
  if (process.platform === 'linux' && hasCmd('bwrap', ['--version'])) res = { supported: true, backend: 'bwrap', reason: '' };
  else if (process.platform === 'darwin' && hasCmd('sandbox-exec', ['-h'])) res = { supported: true, backend: 'sandbox-exec', reason: '' };
  else if (dockerAvailable()) res = { supported: true, backend: 'docker', reason: '' };
  else res = { supported: false, backend: 'none', reason: process.platform === 'win32' ? 'Нет Docker (AppContainer/Job Objects не подключены)' : 'Не найден bwrap/sandbox-exec/Docker' };
  _detectCache = res;
  return res;
}

function buildBwrapArgs(command, { cwd, network = false } = {}) {
  const wd = path.resolve(cwd || process.cwd());
  const args = ['--die-with-parent', '--unshare-all'];
  if (network) args.push('--share-net');
  args.push(
    '--ro-bind', '/', '/',
    '--dev', '/dev',
    '--proc', '/proc',
    '--tmpfs', '/tmp',
    '--bind', wd, wd,
    '--chdir', wd,
    '--setenv', 'HOME', '/tmp',
    '--', '/bin/bash', '-lc', String(command || ''),
  );
  return args;
}

function buildSandboxExecArgs(command, { cwd, network = false } = {}) {
  const wd = path.resolve(cwd || process.cwd());
  const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const profile = [
    '(version 1)',
    '(allow default)',
    !network ? '(deny network*)' : '',
    '(deny file-write*)',
    `(allow file-write* (subpath "${esc(wd)}") (subpath "/tmp") (subpath "/private/tmp"))`,
    '(allow process-fork)',
  ].filter(Boolean).join(' ');
  return ['-p', profile, '/bin/bash', '-lc', String(command || '')];
}

function buildDockerArgs(command, { cwd, network = false, image = 'node:22-bookworm' } = {}) {
  const wd = path.resolve(cwd || process.cwd()).replace(/\\/g, '/');
  return [
    'run', '--rm',
    '--network', network ? 'bridge' : 'none',
    '--cpus', '1', '--memory', '512m', '--pids-limit', '128',
    '--security-opt', 'no-new-privileges',
    '--cap-drop', 'ALL',
    '-v', `${wd}:/workspace`,
    '-w', '/workspace',
    '-e', 'HOME=/tmp',
    image, 'bash', '-lc', String(command || ''),
  ];
}

/** Подготовить команду песочницы. Возвращает { supported, backend, cmd, args, shell, reason }. */
function prepareSandboxedCommand(command, { cwd = process.cwd(), network = false, backend = 'auto', image = 'node:22-bookworm' } = {}) {
  const det = backend && backend !== 'auto'
    ? { supported: backend === 'bwrap' ? hasCmd('bwrap', ['--version']) : backend === 'sandbox-exec' ? hasCmd('sandbox-exec', ['-h']) : backend === 'docker' ? dockerAvailable() : false, backend, reason: '' }
    : detectSandbox();
  if (!det.supported) return { supported: false, backend: det.backend, reason: det.reason || 'Песочница недоступна' };
  if (det.backend === 'bwrap') return { supported: true, backend: 'bwrap', cmd: 'bwrap', args: buildBwrapArgs(command, { cwd, network }), shell: false };
  if (det.backend === 'sandbox-exec') return { supported: true, backend: 'sandbox-exec', cmd: 'sandbox-exec', args: buildSandboxExecArgs(command, { cwd, network }), shell: false };
  if (det.backend === 'docker') return { supported: true, backend: 'docker', cmd: 'docker', args: buildDockerArgs(command, { cwd, network, image }), shell: false };
  return { supported: false, backend: det.backend, reason: 'Неизвестный backend песочницы' };
}

function killTree(child) {
  if (!child) return;
  try {
    if (process.platform === 'win32' && child.pid) spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    else { try { child.kill('SIGKILL'); } catch { /* */ } }
  } catch { /* */ }
}

function runSandboxed(command, { cwd = process.cwd(), timeout = 60000, signal = null, network = false, backend = 'auto' } = {}) {
  return new Promise((resolve) => {
    const prep = prepareSandboxedCommand(command, { cwd, network, backend });
    if (!prep.supported) { resolve({ supported: false, backend: prep.backend, reason: prep.reason }); return; }
    const started = Date.now();
    let stdout = '', stderr = '', timedOut = false, aborted = false;
    let child;
    try {
      child = spawn(prep.cmd, prep.args, { cwd, windowsHide: true, env: { ...process.env, FERST_SANDBOX: prep.backend } });
    } catch (e) {
      resolve({ supported: true, backend: prep.backend, ok: false, exitCode: 1, stdout: '', stderr: e.message || String(e), timedOut: false, aborted: false, ms: Date.now() - started });
      return;
    }
    const cap = (s, chunk) => (s.length < 10 * 1024 * 1024 ? s + chunk.toString('utf8') : s);
    child.stdout.on('data', (d) => { stdout = cap(stdout, d); });
    child.stderr.on('data', (d) => { stderr = cap(stderr, d); });
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, Math.max(1000, Math.min(Number(timeout) || 60000, 300000)));
    const onAbort = () => { aborted = true; killTree(child); };
    if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }); }
    child.on('error', (e) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve({ supported: true, backend: prep.backend, ok: false, exitCode: 1, stdout, stderr: stderr + (e.message || String(e)), timedOut, aborted, ms: Date.now() - started });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve({ supported: true, backend: prep.backend, ok: code === 0 && !timedOut && !aborted, exitCode: code == null ? 1 : code, stdout, stderr, timedOut, aborted, ms: Date.now() - started });
    });
  });
}

module.exports = {
  detectSandbox, buildBwrapArgs, buildSandboxExecArgs, buildDockerArgs, prepareSandboxedCommand, runSandboxed,
  clearSandboxCache: () => { _detectCache = null; },
};
