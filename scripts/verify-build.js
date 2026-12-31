#!/usr/bin/env node
'use strict';
/**
 * Проверка готовых сборок INFINITY-AGENT (exe/portable и AppImage):
 *  - наличие артефактов, свежесть относительно исходников, размеры;
 *  - побайтовая сверка вложенных исходников (win: корень, linux: Linux/) с unpacked-каталогами;
 *  - наличие встроенных runtime (Python, ffmpeg, Tesseract) и ключевых маршрутов/маркеров;
 *  - опционально `--run`: запуск серверной части Windows-сборки (resources/app/server.js) на свободном
 *    порту с временным API-токеном и проверка /api/health, /api/status, новых маршрутов.
 *
 * Использование: node scripts/verify-build.js [--run] [--build-root путь]
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
let BUILD_ROOT = process.env.FERST_BUILD_ROOT ? path.resolve(process.env.FERST_BUILD_ROOT) : path.resolve(ROOT, '..', 'ferstagent-build');
const RI = args.indexOf('--build-root');
if (RI >= 0 && args[RI + 1]) BUILD_ROOT = path.resolve(args[RI + 1]);
const RUN = args.includes('--run');

let checks = 0;
const failures = [];
function check(name, cond, extra = '') {
  checks++;
  if (cond) console.log('  ok  ' + name + (extra ? ' ' + extra : ''));
  else { failures.push(name + (extra ? ': ' + extra : '')); console.log('  FAIL ' + name + (extra ? ' — ' + extra : '')); }
}
function sha(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
function walk(dir, out = [], rel = '') {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '__pycache__' || e.name.endsWith('.pyc') || e.name === '.DS_Store') continue;
    const p = path.join(dir, e.name);
    const r = rel ? rel + '/' + e.name : e.name;
    if (e.isDirectory()) walk(p, out, r); else out.push(r);
  }
  return out;
}
function compareTree(label, srcBase, appBase, subdirs, extraFiles = []) {
  let compared = 0, missing = [], diff = [];
  for (const sub of subdirs) {
    const files = walk(path.join(srcBase, sub));
    for (const rel of files) {
      const src = path.join(srcBase, sub, rel);
      const dst = path.join(appBase, sub, rel);
      compared++;
      if (!fs.existsSync(dst)) missing.push(sub + '/' + rel);
      else if (sha(src) !== sha(dst)) diff.push(sub + '/' + rel);
    }
  }
  for (const rel of extraFiles) {
    const src = path.join(srcBase, rel);
    const dst = path.join(appBase, rel);
    if (!fs.existsSync(src)) continue;
    compared++;
    if (!fs.existsSync(dst)) missing.push(rel);
    else if (sha(src) !== sha(dst)) diff.push(rel);
  }
  check(`${label}: файлы исходников совпадают (${compared})`, missing.length === 0 && diff.length === 0,
    missing.length ? 'нет: ' + missing.slice(0, 5).join(', ') : (diff.length ? 'отличаются: ' + diff.slice(0, 5).join(', ') : ''));
  return { compared, missing, diff };
}
function hasFiles(appBase, label, files) {
  const missing = files.filter((f) => !fs.existsSync(path.join(appBase, f)));
  check(`${label}: ключевые файлы/маршруты на месте`, missing.length === 0, missing.length ? 'нет: ' + missing.join(', ') : '');
}
function newestMtime(base, subdirs, extraFiles = []) {
  let max = 0;
  const bump = (p) => { try { max = Math.max(max, fs.statSync(p).mtimeMs); } catch { /* */ } };
  for (const sub of subdirs) {
    const files = walk(path.join(base, sub));
    for (const rel of files) bump(path.join(base, sub, rel));
  }
  for (const rel of extraFiles) bump(path.join(base, rel));
  return max;
}
function httpJson(port, urlPath, token) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: urlPath, headers: token ? { 'X-Ferst-Token': token } : {}, timeout: 8000 }, (res) => {
      let data = '';
      res.on('data', (d) => { data += d; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch { /* */ }
        resolve({ status: res.statusCode, json, text: data });
      });
    });
    req.on('error', (e) => resolve({ status: 0, error: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, error: 'timeout' }); });
  });
}

(async () => {
  console.log('INFINITY-AGENT verify-build: ' + BUILD_ROOT);
  const winDir = path.join(BUILD_ROOT, 'exe');
  const appDir = path.join(BUILD_ROOT, 'appimage');
  const setup = path.join(winDir, 'INFINITY-AGENT-1.9.0-setup.exe');
  const portable = path.join(winDir, 'INFINITY-AGENT-1.9.0-portable.exe');
  const appimage = path.join(appDir, 'INFINITY-AGENT-1.9.0-x86_64.AppImage');
  const winApp = path.join(winDir, 'win-unpacked', 'resources', 'app');
  const winRes = path.join(winDir, 'win-unpacked', 'resources');
  const linApp = path.join(appDir, 'linux-unpacked', 'resources', 'app');
  const linRes = path.join(appDir, 'linux-unpacked', 'resources');

  for (const [label, p, minMb] of [
    ['setup exe', setup, 100], ['portable exe', portable, 100], ['AppImage', appimage, 150],
  ]) {
    const st = fs.existsSync(p) ? fs.statSync(p) : null;
    check(`${label} существует и не меньше ${minMb} МБ`, !!st && st.size > minMb * 1048576, st ? `${(st.size / 1048576).toFixed(1)} МБ` : 'нет файла');
  }

  const commonFiles = [
    'server.js',
    'src/agent.js', 'src/engine.js', 'src/tools.js', 'src/models.js', 'src/execution.js', 'src/lsp.js', 'src/rl.js', 'src/rl-agent.js',
    'src/mcp-server.js', 'src/acp.js', 'src/headless.js', 'src/tokenstats.js', 'src/builtin/lsp.js', 'src/builtin/rl.js',
    'src/builtin/context.js', 'src/builtin/processes.js', 'src/builtin/shell.js',
    'src/voice.js', 'src/voice-install.js', 'src/worktasks.js', 'src/subagents.js', 'src/session-persistence.js',
    'src/secret-store.js', 'src/memory-enhancements.js', 'src/model-router.js', 'src/subagent-roles.js', 'src/worktrees.js', 'src/checkpoints.js', 'src/shell-sandbox.js',
    'src/code-index.js', 'src/builtin/codeindex.js', 'src/rpc-bridge.js', 'src/builtin/rpc-script.js', 'src/hooks.js', 'src/triggers.js', 'src/traces.js', 'src/eval-runner.js', 'src/miniapp-sdk.js', 'electron/updater.js',
    'electron/icon.ico', 'electron/icon.png',
    'public/app.js', 'public/index.html', 'public/voice-core.js', 'public/welcome.html', 'public/welcome.js', 'public/welcome.css', 'public/code-map-graph.js',
    'scripts/mcp-server.js', 'scripts/acp-server.js', 'scripts/rl-run.js',
    'tools/sandbox/modal_exec.py',
    'tools/rpc/ferst_rpc.py',
    'tools/voice/ferst_voice_env.py', 'tools/voice/pip_runner.py', 'tools/voice/download_whisper.py',
    'tools/voice/faster_whisper_stt.py', 'tools/voice/silero_tts.py',
  ];
  // Windows-сборка: всё совпадает с корнем
  compareTree('Windows', ROOT, winApp, ['src', 'public', 'scripts', 'tools/sandbox', 'tools/rpc', 'tools/voice'], ['server.js']);
  hasFiles(winApp, 'Windows', commonFiles);
  // Linux-сборка: совпадает с Linux/ (Linux-специфичные clipboard/fileops/notify/pc/shell/sysinfo)
  compareTree('Linux', path.join(ROOT, 'Linux'), linApp, ['src', 'public', 'scripts', 'tools/sandbox', 'tools/rpc', 'tools/voice'], ['server.js']);
  hasFiles(linApp, 'Linux', commonFiles);

  // Встроенные runtime
  const winRuntime = [
    'runtime/python/python.exe', 'runtime/ffmpeg/bin/ffmpeg.exe', 'runtime/tesseract/tesseract.exe',
  ];
  const linRuntime = [
    'runtime/python/bin/python3', 'runtime/ffmpeg/bin/ffmpeg', 'runtime/tesseract/bin/tesseract', 'runtime/tesseract/share/tessdata',
  ];
  hasFiles(winRes, 'Windows runtime (Python/ffmpeg/Tesseract)', winRuntime);
  hasFiles(linRes, 'Linux runtime (Python/ffmpeg/Tesseract)', linRuntime);

  // Маркеры новых возможностей внутри упаковок
  const requiredIn = (appBase, label) => {
    const read = (rel) => { try { return fs.readFileSync(path.join(appBase, rel), 'utf8'); } catch { return ''; } };
    const srv = read('server.js'), eng = read('src/engine.js'), app = read('public/app.js'), html = read('public/index.html');
    const agent = read('src/agent.js'), tok = read('src/tokenstats.js');
    check(label + ': маршруты/возможности в упаковке',
      srv.includes('/api/execution/test') && srv.includes('/api/lsp/diagnostics') && srv.includes('/api/mcp/server/rpc') &&
      srv.includes('/api/acp/info') && srv.includes('/api/rl/reset') && srv.includes('notifications/tools/list_changed') &&
      eng.includes('_chatAnthropic') && eng.includes('_chatResponses') && eng.includes('prompt_cache_key') &&
      app.includes('registerMonacoLspProviders') && app.includes('function refreshServerDiagnostics') && app.includes('executionDaytonaKeyClear') &&
      srv.includes('/api/voice/install') && srv.includes('/api/voice/install/status') &&
      srv.includes('/api/work/tasks') && srv.includes('resumeUnfinishedWork') && srv.includes('/stop') &&
      app.includes('voiceInstallHtml') && app.includes('/api/voice/install') && app.includes('Установить в один клик') &&
      app.includes('notifyServerSessionStop') && app.includes('vectorEngineTypeMenu') && app.includes('btnVectorEngineType') &&
      read('public/welcome.html').includes('wBtnSkip') && read('public/welcome.js').includes('skipModel') &&
      read('electron/main.js').includes('realAppIconSource') && read('src/engine.js').includes('headerValueSafe') &&
      eng.includes('listModelsWithRetry') && read('src/retry.js').includes('CONNECTION_RETRY') &&
      srv.includes('flushAllSessionState') && srv.includes('installShutdownChannel') &&
      read('src/session-persistence.js').includes('class SessionFileWriter') &&
      read('electron/main.js').includes('quitFlushStarted') && read('electron/main.js').includes("proc.stdin.write('shutdown\\n'") &&
      read('electron/main.js').includes('dock-state.json') && read('electron/preload.js').includes('initialDockCollapsed') &&
      app.includes('initialDockCollapsed') && app.includes("localStorage.setItem('ferst.dockCollapsed.v1'") &&
      srv.includes('actionModels: normalizeActionModels(s.actionModels)') && srv.includes('function engineForAction') &&
      html.includes('actionModelsList') && app.includes('function renderActionModelsUi()') && app.includes('ACTION_MODELS') &&
      srv.includes('/api/security/status') && srv.includes('/api/code-index/search') && srv.includes('/api/memory/consolidate') &&
      srv.includes('/api/checkpoints') && srv.includes('/api/traces') && srv.includes('/api/evals') &&
      srv.includes('memoryExperimental: s.memoryExperimental === true') && srv.includes('fallbackModels: Array.isArray(s.fallbackModels)') &&
      srv.includes('new TraceStore') && srv.includes('new HookManager') && srv.includes('new TriggerManager') && srv.includes('new CodeIndex') &&
      html.includes('setPaneAdvanced') && html.includes('setMemoryExperimental') && html.includes('setShellSandbox') && html.includes('setBudgetDaily') && html.includes('fallbackModelsList') &&
      app.includes('function renderFallbackModelsUi') && app.includes('function loadAdvancedPanel') &&
      srv.includes('/miniapp-api/ask') && srv.includes('/miniapp-api/chat/send') && srv.includes('handleMiniappApi') &&
      read('src/miniapp-sdk.js').includes('askStream') && read('src/miniapps.js').includes('injectMiniappSdk') &&
      app.includes('function miniappUrlWithProfile') && html.includes('ferst.ask(') &&
      read('electron/main.js').includes('ferst:updaterCheck') && read('electron/updater.js').includes('verifySha256') &&
      read('src/builtin/shell.js').includes('runSandboxed') && read('src/models.js').includes('secretStore') &&
      read('src/builtin/rpc-script.js').includes("name: 'run_rpc_script'") && read('src/rpc-bridge.js').includes('startRpcBridge') &&
      read('tools/rpc/ferst_rpc.py').includes('def try_call') && read('tools/rpc/ferst_rpc.py').includes('class ToolError') &&
      read('src/tools.js').includes('autoVerifyEdit') && read('src/tools.js').includes('Автопроверка после правки') &&
      agent.includes('{ split: true }') && agent.includes('Служебный контекст INFINITY-AGENT') &&
      read('src/code-index.js').includes('rankRepoMap') && read('src/code-index.js').includes('Ключевые символы (по связности)') &&
      srv.includes('/api/code-index/graph') && read('src/code-index.js').includes('async repoGraph(') &&
      read('public/code-map-graph.js').includes('class CodeMapGraphView') && read('public/code-map-graph.js').includes('_renderTreemap') &&
      html.includes('btnBrowserCodeMap') && html.includes('codeMapModal') && app.includes('function openCodeMapModal(') &&
      read('public/index.html').includes('code-map-graph.js') &&
      html.includes('btnCodeDiagnostics') && html.includes('setLspServers') && html.includes('setPriceCached') &&
      agent.includes('compressWorkingMessages') && agent.includes('expandCompressed') && tok.includes('cachedInputPer1M'));
  };
  requiredIn(winApp, 'Windows');
  requiredIn(linApp, 'Linux');

  // Свежесть артефактов относительно исходников
  check('electron-builder: поддержка сертификата подписи через окружение', fs.readFileSync(path.join(ROOT, 'electron-builder.config.js'), 'utf8').includes('FERST_WIN_CERT_FILE') && fs.readFileSync(path.join(ROOT, 'electron-builder.config.js'), 'utf8').includes('CSC_LINK'));
  const newestWinSrc = Math.max(
    newestMtime(ROOT, ['src', 'public', 'scripts', 'tools'], ['server.js']),
    fs.statSync(path.join(ROOT, 'electron-builder.config.js')).mtimeMs
  );
  const newestLinSrc = newestMtime(path.join(ROOT, 'Linux'), ['src', 'public', 'scripts', 'tools'], ['server.js']);
  for (const [label, file, srcTime] of [['setup exe', setup, newestWinSrc], ['portable exe', portable, newestWinSrc], ['AppImage', appimage, newestLinSrc]]) {
    if (!fs.existsSync(file)) { check(label + ': свежесть', false, 'нет файла'); continue; }
    const mt = fs.statSync(file).mtimeMs;
    check(`${label}: собран после последних изменений исходников`, mt + 1500 >= srcTime,
      `артефакт ${new Date(mt).toISOString()} / исходники ${new Date(srcTime).toISOString()}`);
  }

  // Опциональная серверная e2e-проверка Windows-сборки (resources/app/server.js)
  if (RUN) {
    const dataDir = path.join(winApp, 'data');
    const existed = fs.existsSync(dataDir);
    let backup = null;
    if (existed) {
      backup = dataDir + '.verify-bak-' + Date.now();
      try { fs.renameSync(dataDir, backup); } catch { backup = null; }
    }
    const port = 32000 + Math.floor(Math.random() * 1000);
    const token = 'verify-build-' + crypto.randomBytes(8).toString('hex');
    const child = spawn(process.execPath, [path.join(winApp, 'server.js')], {
      cwd: winApp,
      env: { ...process.env, PORT: String(port), FERST_API_TOKEN: token, FERST_SAFE_MODE: '1' },
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    try { child.stderr.on('data', (d) => { stderr = (stderr + d.toString()).slice(-2000); }); } catch { /* */ }
    let health = null;
    for (let i = 0; i < 60 && !health; i++) {
      await new Promise((r) => setTimeout(r, 500));
      const h = await httpJson(port, '/api/health');
      if (h.status === 200 && h.json && h.json.ok) health = h;
    }
    check('packaged server: /api/health отвечает', !!health, health ? '' : 'stderr: ' + stderr.slice(0, 300));
    if (health) {
      const st = await httpJson(port, '/api/status', token);
      check('packaged server: /api/status', st.status === 200 && st.json && st.json.version === '1.9.0' && Array.isArray(st.json.tools) && st.json.tools.length >= 120, st.status === 200 ? `tools=${st.json.tools && st.json.tools.length}` : `HTTP ${st.status}`);
      const checksApi = [
        ['/api/execution/status', (j) => j && j.ok && (j.backends || []).includes('daytona')],
        ['/api/lsp/status', (j) => j && j.ok && Array.isArray(j.servers)],
        ['/api/mcp/server', (j) => j && j.ok && j.tools > 100],
        ['/api/acp/info', (j) => j && j.ok && j.protocolVersion === 1],
        ['/api/rl/environments', (j) => j && j.ok && j.environments.some((e) => e.id === 'logic')],
        ['/api/voice/catalog', (j) => j && j.ok && j.install && j.install.silero && j.install.silero.latest === true && Array.isArray(j.install.whisper && j.install.whisper.models) && j.install.whisper.models.length >= 4],
        ['/api/voice/install/status', (j) => j && j.ok && Array.isArray(j.jobs)],
        ['/api/work/tasks', (j) => j && j.ok && Array.isArray(j.tasks) && j.summary && typeof j.summary.active === 'number'],
        ['/api/settings', (j) => j && j.execution && j.lsp && j.pricing && 'cachedInputPer1M' in j.pricing && j.memoryExperimental === false && j.shellSandbox === false && Array.isArray(j.fallbackModels) && j.budget && j.secretStore],
        ['/api/security/status', (j) => j && j.ok && j.secretStore && j.sandbox],
        ['/api/budget', (j) => j && j.ok && j.configured === false],
        ['/api/memory/enhanced', (j) => j && j.ok && j.enabled === false],
        ['/api/roles', (j) => j && j.ok && Array.isArray(j.roles) && j.roles.some((r) => r.name === 'reviewer')],
        ['/api/hooks', (j) => j && j.ok && Array.isArray(j.hooks) && Array.isArray(j.events)],
        ['/api/triggers', (j) => j && j.ok && Array.isArray(j.triggers) && Array.isArray(j.types)],
        ['/api/traces', (j) => j && j.ok && Array.isArray(j.traces)],
        ['/api/evals', (j) => j && j.ok && Array.isArray(j.tasks) && Array.isArray(j.runs)],
      ];
      for (const [p, pred] of checksApi) {
        const r = await httpJson(port, p, token);
        check(`packaged server: GET ${p}`, r.status === 200 && pred(r.json), r.status === 200 ? '' : `HTTP ${r.status} ${r.error || ''}`);
      }
      // MCP HTTP JSON-RPC + SSE-заголовки
      const init = await new Promise((resolve) => {
        const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
        const req = http.request({ host: '127.0.0.1', port, path: '/api/mcp/server/rpc', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'X-Ferst-Token': token }, timeout: 8000 }, (res) => {
          let data = ''; res.on('data', (d) => { data += d; });
          res.on('end', () => { let j = null; try { j = JSON.parse(data); } catch { /* */ } resolve({ status: res.statusCode, headers: res.headers, json: j }); });
        });
        req.on('error', (e) => resolve({ status: 0, error: e.message }));
        req.end(body);
      });
      check('packaged server: POST /api/mcp/server/rpc (initialize)', init.status === 200 && init.json && init.json.result && init.json.result.serverInfo && init.headers['mcp-session-id'], init.status === 200 ? '' : `HTTP ${init.status}`);
    }
    try { child.kill('SIGTERM'); } catch { /* */ }
    await new Promise((r) => setTimeout(r, 400));
    try { if (!child.killed) child.kill('SIGKILL'); } catch { /* */ }
    // Прибрать временные данные, созданные сервером
    try {
      if (!existed) { fs.rmSync(dataDir, { recursive: true, force: true }); }
      else if (backup) { fs.rmSync(dataDir, { recursive: true, force: true }); fs.renameSync(backup, dataDir); }
    } catch { /* */ }
  }

  console.log(`\nVERIFY: ${checks - failures.length} ok, ${failures.length} fail`);
  if (failures.length) {
    for (const f of failures) console.log('  FAILED: ' + f);
    process.exit(1);
  }
})().catch((e) => { console.error('verify-build error:', e && e.stack || e); process.exit(1); });
