'use strict';
/**
 * Smoke-тест INFINITY-AGENT: `npm test` или `node test/smoke.js`.
 * Агент запускает его после изменений в инструментах/навыках (самопроверка).
 * Только чтение — пользовательские данные не затрагиваются.
 */
const path = require('path');
const os = require('os');

let pass = 0;
let fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ok  ${name} ${extra}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
};

(async () => {
  const ROOT = path.join(__dirname, '..');
  const { Engine } = require('../src/engine');
  const { Memory } = require('../src/memory');
  const { ToolRegistry } = require('../src/tools');
  const { SkillStore } = require('../src/skills');
  const { ProposalStore } = require('../src/proposals');
  const { Agent, estimateTokens, estimateMessages } = require('../src/agent');

  console.log('INFINITY-AGENT smoke test');

  // Загрузка модулей
  ok('модули загружаются', !!(Engine && Memory && ToolRegistry && SkillStore && ProposalStore && Agent));

  // Память тестируем во временной папке, чтобы не трогать пользовательскую data/memory.db
  const memoryRoot = path.join(os.tmpdir(), 'ferst-memory-smoke-' + Date.now());
  const memory = new Memory(memoryRoot, { getWorkspace: () => memoryRoot });
  await memory.init(); // идемпотентно
  const skillStore = new SkillStore(ROOT);
  await skillStore.init();
  const registry = new ToolRegistry({ root: ROOT, memory, skillStore });
  await registry.init();
  const proposals = new ProposalStore(ROOT, { registry, skillStore });
  await proposals.init();
  registry.proposals = proposals;
  const engine = new Engine({ baseUrl: 'http://localhost:8080' });
  const agent = new Agent({ engine, registry, memory, skillStore });
  ok('сервисы инициализированы', true);

  // Инструменты
  ok('инструментов >= 29', registry.tools.size >= 29, `(${registry.tools.size})`);
  for (const n of ['read_file', 'write_file', 'edit_file', 'run_command', 'web_search', 'memory_write', 'memory_search', 'create_tool', 'learn_skill', 'propose_change', 'calc', 'todo', 'delegate_task', 'cron_add', 'cron_list', 'cron_remove', 'cron_run', 'tool_stats', 'run_background', 'list_background', 'read_background', 'kill_background']) {
    ok(`инструмент ${n}`, registry.tools.has(n));
  }
  ok('python-детект работает', typeof registry.pythonStatus === 'function',
    JSON.stringify(registry.pythonStatus()));
  const ctSchema = registry.tools.get('create_tool');
  ok('create_tool поддерживает python', !!(ctSchema && ctSchema.parameters.properties.language));
  ok('суб-агент: runSub существует', typeof agent.runSub === 'function');

  // Функциональные проверки
  const calc = await registry.execute('calc', JSON.stringify({ expression: '(2+2)*3-1' }));
  ok('calc считает', calc.ok && calc.result.includes('= 11'), calc.result);
  const calcErr = await registry.execute('calc', JSON.stringify({ expression: '1/0' }));
  ok('calc ловит деление на ноль', !calcErr.ok);

  const guard1 = await registry.execute('write_file', JSON.stringify({ path: 'server.js', content: 'x' }));
  ok('запись в server.js заблокирована', !guard1.ok);
  const guard2 = await registry.execute('edit_file', JSON.stringify({ path: 'src/agent.js', old_string: 'a', new_string: 'b' }));
  ok('правка src/ заблокирована', !guard2.ok);
  const guard3 = await registry.execute('write_file', JSON.stringify({ path: 'data/memory/_smoke_probe.md', content: 'x' }));
  ok('запись в data/ разрешена', guard3.ok);
  require('fs').rmSync(path.join(ROOT, 'data', 'memory', '_smoke_probe.md'), { force: true });

  const todo = await registry.execute('todo', JSON.stringify({ action: 'add', text: 'smoke' }), { session: { messages: [] } });
  ok('todo работает', todo.ok && todo.result.includes('#1'));

  // Оценка токенов и сжатие
  ok('оценка токенов', estimateTokens('привет мир') >= 2 && estimateTokens('abcdef ghij') >= 3);
  const msgs = [{ role: 'user', content: 'тест'.repeat(100) }];
  ok('оценка сообщений', estimateMessages(msgs) > 50);

  // Навыки
  ok('навыки проиндексированы', skillStore.stats().skills >= 1, `(${skillStore.stats().skills})`);

  // Cron-парсер
  const { CronSchedule, parseInterval } = require('../src/cron');
  const s1 = new CronSchedule('*/5 * * * *');
  ok('cron */5 матчит :00 и :05', s1.matches(new Date(2026, 0, 5, 10, 0)) && s1.matches(new Date(2026, 0, 5, 10, 5)) && !s1.matches(new Date(2026, 0, 5, 10, 3)));
  const s2 = new CronSchedule('0 9 * * 1-5');
  const mon = new Date(2026, 11, 21, 9, 0); // понедельник
  ok('cron 0 9 * * 1-5 (будни 9:00)', s2.matches(mon) && !s2.matches(new Date(2026, 11, 20, 9, 0)));
  let cronErr = false;
  try { new CronSchedule('плохое выражение'); } catch { cronErr = true; }
  ok('cron валидирует выражения', cronErr);
  ok('parseInterval every:5m', parseInterval('every:5m') === 300000);
  let intErr = false;
  try { parseInterval('every:3s'); } catch { intErr = true; }
  ok('parseInterval ловит короткие интервалы', intErr);

  // Одноразовые расписания (in:/at:)
  const { parseOnce } = require('../src/cron');
  const once = parseOnce('in:2h');
  ok('parseOnce in:2h', !!once && once.kind === 'once' && Math.abs(once.ms - 7200000) < 5);
  const onceAt = parseOnce('at:23:59');
  ok('parseOnce at:HH:MM — будущее', !!onceAt && onceAt.kind === 'once' && onceAt.nextRun > Date.now());
  let pastErr = false;
  try { parseOnce('at:2020-01-01 10:00'); } catch { pastErr = true; }
  ok('parseOnce ловит прошедшее время', pastErr);
  ok('parseOnce не путает с cron/interval', parseOnce('*/5 * * * *') === null && parseOnce('every:5m') === null);

  // Одноразовая задача завершается после выполнения
  const { CronStore } = require('../src/cron');
  const smokeStore = new CronStore(path.join(os.tmpdir(), 'ferst-cron-smoke-' + Date.now()));
  await smokeStore.init();
  const job = await smokeStore.add({ name: 't', schedule: 'in:10s', type: 'command', command: 'echo x' });
  ok('once-задача создаётся', job.kind === 'once' && job.enabled === true);
  const due = smokeStore.dueJobs(Date.now() + 15000);
  ok('once-задача попадает в due после срока', due.length === 1 && due[0].id === job.id);
  await smokeStore.markRun(due[0], Date.now() + 15000, { ok: true, summary: 'x' }); // due[0] — реальный объект задачи
  const doneView = smokeStore.list().find((j) => j.id === job.id);
  ok('once-задача завершается после выполнения', doneView.completed === true && doneView.enabled === false);

  // Трекер использования (во временной директории, не трогает реальные данные)
  const { UsageTracker } = require('../src/usage');
  const usage = new UsageTracker(path.join(os.tmpdir(), 'ferst-smoke-' + Date.now()));
  usage.data = { calls: {}, patterns: [] };
  usage.record('run_command', { command: 'npm run build' });
  usage.record('run_command', { command: 'npm run build --silent' });
  usage.record('run_command', { command: 'npm run build' });
  usage.record('read_file', { path: 'x' });
  ok('трекер ловит повторения', usage.hints(3).length === 1 && usage.hints(3)[0].count === 3, JSON.stringify(usage.hints(3)));
  ok('трекер считает вызовы', usage.data.calls.read_file === 1 && usage.data.calls.run_command === 3);

  // Агент
  const sys = agent.buildSystemPrompt([], { messages: [] }, []);
  ok('системный промпт собирается', sys.length > 500 && sys.includes('INFINITY-AGENT'));

  // Фоновые процессы
  const bg1 = await registry.execute('run_background', JSON.stringify({ command: 'node -e "console.log(4242)"' }));
  ok('run_background запускается', bg1.ok && /bg-/.test(bg1.result || ''));
  const bgId = ((bg1.result || '').match(/bg-[a-z0-9-]+/) || [])[0];
  await new Promise((r) => setTimeout(r, 1200));
  const bg2 = await registry.execute('read_background', JSON.stringify({ id: bgId }));
  ok('лог фонового процесса capturing', bg2.ok && bg2.result.includes('4242'));
  const procMod = require('../src/builtin/processes');
  ok('реестр процессов доступен серверу', typeof procMod.stats === 'function' && procMod.stats().total >= 1);
  try { require('fs').rmSync(path.join(ROOT, 'data', 'background', `${bgId}.log`)); } catch { /* */ }

  // Плагин по манифесту (plugins/demo-utils): учитываем, включён ли он пользователем в панели «Плагины»
  let demoEnabled = true;
  try { demoEnabled = JSON.parse(require('fs').readFileSync(path.join(ROOT, 'plugins', 'demo-utils', 'plugin.json'), 'utf8')).enabled !== false; } catch { demoEnabled = false; }
  ok(`плагин demo-utils: word_count ${demoEnabled ? 'загружен' : 'выгружен (выключен пользователем)'}`, demoEnabled ? registry.tools.has('word_count') : !registry.tools.has('word_count'));

  // Браузер агента
  ok('инструмент open_browser', registry.tools.has('open_browser'));

  // MCP-мост с реальным тестовым сервером (stdio JSON-RPC)
  const { McpManager } = require('../src/mcp');
  const mcpCfgPath = path.join(os.tmpdir(), `ferst-mcp-smoke-${Date.now()}.json`);
  require('fs').writeFileSync(mcpCfgPath, JSON.stringify({
    servers: [{ name: 'echotest', command: process.execPath, args: [path.join(__dirname, 'mcp-test-server.js')], enabled: true }],
  }));
  const mcpMgr = new McpManager(ROOT, { configFile: mcpCfgPath });
  await mcpMgr.init();
  const mcpSummary = mcpMgr.summary();
  ok('MCP-сервер подключён', mcpSummary.length === 1 && mcpSummary[0].ok === true, JSON.stringify(mcpSummary.map((s) => ({ n: s.name, ok: s.ok, e: s.error }))));
  const bridges = mcpMgr.bridgeTools();
  ok('MCP-мост: инструмент проброшен', bridges.length === 1 && bridges[0].name === 'mcp__echotest__echo_test', bridges.map((b) => b.name).join(','));
  const mcpRes = await mcpMgr.call('mcp__echotest__echo_test', JSON.stringify({ text: 'привет' }));
  ok('MCP tools/call работает', mcpRes.ok && mcpRes.result.includes('эхо: привет'), mcpRes.result || mcpRes.error);
  // через реестр (роутинг mcp__)
  registry.mcp = mcpMgr;
  const viaRegistry = await registry.execute('mcp__echotest__echo_test', JSON.stringify({ text: 'реестр' }));
  ok('MCP через реестр', viaRegistry.ok && viaRegistry.result.includes('эхо: реестр'), viaRegistry.result || viaRegistry.error);
  await mcpMgr.reload();
  ok('MCP reload переподключает', mcpMgr.summary()[0].ok === true);
  try { require('fs').rmSync(mcpCfgPath); } catch { /* */ }

  try { memory.close(); require('fs').rmSync(memoryRoot, { recursive: true, force: true }); } catch { /* */ }
  console.log(`\nSMOKE: ${pass} ok, ${fail} fail`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('SMOKE FATAL:', e.message);
  process.exit(1);
});
