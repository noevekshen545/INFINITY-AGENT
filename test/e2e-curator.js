'use strict';
/* Изолированный e2e: Куратор INFINITY-AGENT (v1.9) — настройки, инвентаризация и архивация неиспользуемых
   инструментов/навыков, восстановление из архива, аккуратная работа с памятью (бэкап, дедупликация
   заметок, темы, слияние/защита фактов), создание недостающих навыка и инструмента, а также
   супервизор активной сессии (скрытые/видимые сообщения, принудительное продолжение, боты, выключение).
   Запуск: node test/e2e-curator.js (npm run test:e2e:curator). Копирует проект во временную папку,
   поднимает сервер на 3977 и фейковый движок на 3978 (переопределяется FERST_E2E_CURATOR_PORT /
   FERST_E2E_CURATOR_ENGINE_PORT). Работающий экземпляр пользователя (порт 3000 и его data/) не затрагивается. */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const assert = require('assert/strict');

const SRC = path.resolve(__dirname, '..');
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'ferst-curator-'));
const APP = path.join(WORK, 'app');
const WS = path.join(WORK, 'work');
const PORT = Number(process.env.FERST_E2E_CURATOR_PORT) || 3977;
const ENGINE_PORT = Number(process.env.FERST_E2E_CURATOR_ENGINE_PORT) || 3978;
const DAY = 86400000;

function copySync(src, dst) {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const e of fs.readdirSync(src)) {
      if (['node_modules', 'data', 'os', 'electron', 'visualizations', '.git', 'tools'].includes(e)) continue;
      copySync(path.join(src, e), path.join(dst, e));
    }
  } else fs.copyFileSync(src, dst);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- Фейковый OpenAI-совместимый движок ---------- */
const mockState = {
  supervisorRequests: [],
  memorySystem: '',
  memoryPrompt: '',
  missingSystem: '',
  missingPrompt: '',
  mergeRetractId: null,
  protectedFactId: null,
  requests: 0,
};
const sseStart = (res) => res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
const sseSend = (res, obj) => res.write('data: ' + JSON.stringify(obj) + '\n\n');
function sseEnd(res, usage = { prompt_tokens: 20, completion_tokens: 6 }) {
  sseSend(res, { choices: [{ delta: {}, finish_reason: 'stop' }], usage });
  res.write('data: [DONE]\n\n');
  res.end();
}
function sseText(res, text) {
  sseStart(res);
  sseSend(res, { choices: [{ delta: { content: text }, finish_reason: null }] });
  sseEnd(res);
}
function sseToolCall(res, name, argsObj) {
  sseStart(res);
  sseSend(res, { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_' + name + '_' + Date.now(), type: 'function', function: { name, arguments: JSON.stringify(argsObj) } }] }, finish_reason: null }] });
  sseSend(res, { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 25, completion_tokens: 8 } });
  res.write('data: [DONE]\n\n');
  res.end();
}
function jsonRes(res, obj) {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

function startMockEngine() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        if (req.method === 'GET' && req.url === '/v1/models') {
          return jsonRes(res, { data: [{ id: 'cur-model', context_length: 100000 }] });
        }
        if (req.method !== 'POST' || req.url !== '/v1/chat/completions') { res.writeHead(404); res.end('not found'); return; }
        mockState.requests++;
        const body = JSON.parse(raw || '{}');
        const msgs = body.messages || [];
        const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
        const system = String((msgs.find((m) => m.role === 'system') || {}).content || '');
        const textOf = (m) => (m && typeof m.content === 'string' ? m.content : '');
        const lastUser = [...msgs].reverse().find((m) => m.role === 'user');
        const userText = textOf(lastUser);
        const toolMsgs = msgs.filter((m) => m.role === 'tool');
        const allText = msgs.map(textOf).join('\n');
        const noToolsJson = (content) => jsonRes(res, { choices: [{ message: { content: typeof content === 'string' ? content : JSON.stringify(content) }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 6 } });

        if (!hasTools) {
          // 1) Куратор-супервизор активной сессии
          if (/куратор-супервизор/.test(system)) {
            const keyMatch = /CURATOR_(FORCE|VISIBLE|BOT_TASK|DONE_ONLY|ALWAYS_BAD)/.exec(userText);
            const key = keyMatch ? keyMatch[1] : 'OTHER';
            const nMatch = /Попытка проверки: (\d+)/.exec(userText);
            const attempt = nMatch ? Number(nMatch[1]) : 1;
            mockState.supervisorRequests.push({ key, attempt, user: userText, system });
            if (key === 'ALWAYS_BAD') {
              return noToolsJson({ verdict: 'incomplete', force: true, comment: 'Всё ещё не готово', hint: 'Попробуй ещё раз' });
            }
            if (['FORCE', 'VISIBLE', 'BOT_TASK'].includes(key) && attempt === 1) {
              return noToolsJson({ verdict: 'incomplete', force: true, comment: 'Отчёт не готов', hint: 'Заверши отчёт и приложи итог' });
            }
            return noToolsJson({ verdict: 'done', force: false, comment: 'Теперь всё готово', hint: '' });
          }
          // 2) Куратор памяти (архитектор памяти)
          if (/архитектор памяти/.test(system)) {
            mockState.memorySystem = system;
            mockState.memoryPrompt = userText;
            return noToolsJson({
              topics: [{ key: 'topic:e2e', title: 'Тема E2E', content: 'Куратор E2E: тема сохранена, факты объединены.' }],
              merge_facts: [{
                subject: 'ПроектE2E', attribute: 'хранилище', value: 'SQLite FTS5', tags: ['стек'], confidence: 0.9,
                reason: 'e2e merge', retract_ids: mockState.mergeRetractId ? [mockState.mergeRetractId] : [],
              }],
              retract_facts: mockState.protectedFactId ? [{ id: mockState.protectedFactId, reason: 'попытка отозвать защищённый' }] : [],
            });
          }
          // 3) Куратор: аналитик пробелов
          if (/аналитик пробелов/.test(system)) {
            mockState.missingSystem = system;
            mockState.missingPrompt = userText;
            return noToolsJson({
              missing: [
                {
                  kind: 'skill', name: 'e2e_skill', description: 'Навык куратора E2E', keywords: ['e2e', 'куратор'],
                  body: '## Шаги\n1. Сделать раз\n2. Сделать два\n3. Проверить результат', why: 'повторяющаяся задача E2E',
                },
                {
                  kind: 'tool', name: 'e2e_tool', description: 'Инструмент куратора E2E', why: 'нужен переиспользуемый инструмент E2E',
                  parameters: { type: 'object', properties: {}, required: [] },
                  code: "module.exports = { name: 'e2e_tool', description: 'Инструмент куратора E2E', parameters: { type: 'object', properties: {}, required: [] }, async execute(args, ctx) { return 'e2e tool ok'; } };",
                },
              ],
            });
          }
          return noToolsJson('ok');
        }

        // --- основной агент / бот / суб-агент (tools переданы) ---
        if (/Куратор-супервизор: задача ещё не завершена/.test(allText) || /Продолжи работу и доведи задачу/.test(userText)) {
          return sseText(res, 'Задача выполнена полностью: отчёт готов.');
        }
        if (/CURATOR_FACT_SETUP/.test(userText)) {
          if (!toolMsgs.length) return sseToolCall(res, 'memory_update', { subject: 'ПроектE2E', attribute: 'стек', value: 'SQLite', tags: ['стек'], confidence: 0.9 });
          return sseText(res, 'Факт добавлен.');
        }
        if (/CURATOR_FACT_PROTECTED/.test(userText)) {
          if (!toolMsgs.length) return sseToolCall(res, 'memory_update', { subject: 'Пользователь', attribute: 'важное_правило', value: 'Не удалять данные', tags: ['важно'], confidence: 0.95 });
          return sseText(res, 'Защищённый факт добавлен.');
        }
        if (/CURATOR_(FORCE|VISIBLE|BOT_TASK|TASK|ALWAYS_BAD)/.test(userText)) {
          return sseText(res, 'Начал выполнение, отчёт будет позже.');
        }
        return sseText(res, 'Готово: ' + userText.replace(/\s+/g, ' ').slice(0, 80));
      });
    });
    srv.listen(ENGINE_PORT, '127.0.0.1', () => resolve(srv));
  });
}

/* ---------- HTTP-клиент ---------- */
function req(method, urlPath, { token, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body !== undefined ? Buffer.from(JSON.stringify(body)) : null;
    const h = { ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}) };
    if (token) h['X-Ferst-Token'] = token;
    const r = http.request({ host: '127.0.0.1', port: PORT, path: urlPath, method, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* не JSON */ }
        resolve({ status: res.statusCode, text, json });
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

function chat(token, body) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body));
    const r = http.request({
      host: '127.0.0.1', port: PORT, path: '/api/chat', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': data.length, 'X-Ferst-Token': token },
    }, (res) => {
      const events = [];
      let buf = '';
      res.on('data', (c) => {
        buf += c.toString('utf8');
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
          for (const line of chunk.split('\n')) {
            if (!line.startsWith('data:')) continue;
            let ev; try { ev = JSON.parse(line.slice(5)); } catch { continue; }
            events.push(ev);
          }
        }
      });
      res.on('end', () => {
        const text = events.filter((e) => e.type === 'content').map((e) => e.text).join('');
        const meta = events.find((e) => e.type === 'meta') || {};
        const err = events.find((e) => e.type === 'error');
        let errMsg = err ? err.message : null;
        if (!errMsg && res.statusCode >= 400) {
          try { errMsg = JSON.parse(buf).error || ('HTTP ' + res.statusCode); } catch { errMsg = 'HTTP ' + res.statusCode; }
        }
        resolve({ status: res.statusCode, events, text, sessionId: meta.sessionId || null, error: errMsg });
      });
      res.on('error', reject);
    });
    r.on('error', reject);
    r.write(data); r.end();
  });
}

setTimeout(() => { console.error('E2E curator: глобальный таймаут 180 с — принудительный выход'); process.exit(2); }, 180000).unref();

const TOOL_SRC = (name, desc) => `module.exports = {\n  name: '${name}',\n  description: '${desc}',\n  parameters: { type: 'object', properties: {}, required: [] },\n  async execute(args, ctx) { return '${name} ok'; },\n};\n`;

(async () => {
  console.log('WORK =', WORK);
  copySync(SRC, APP);
  fs.mkdirSync(WS, { recursive: true });
  // Чистые собственные инструменты/навыки для теста (не копируем пользовательские tools/)
  fs.mkdirSync(path.join(APP, 'tools'), { recursive: true });
  fs.writeFileSync(path.join(APP, 'tools', 'stale_demo.js'), TOOL_SRC('stale_demo', 'Давний инструмент E2E'), 'utf8');
  fs.writeFileSync(path.join(APP, 'tools', 'recent_demo.js'), TOOL_SRC('recent_demo', 'Свежий инструмент E2E'), 'utf8');
  fs.writeFileSync(path.join(APP, 'skills', 'agent_old.md'), '---\nname: agent_old\ndescription: Давний навык E2E\nkeywords: e2e, старый\n---\n\n## Шаги\n1. Раз\n2. Два\n', 'utf8');
  fs.writeFileSync(path.join(APP, 'skills', 'agent_recent.md'), '---\nname: agent_recent\ndescription: Свежий навык E2E\nkeywords: e2e\n---\n\n## Шаги\n1. Раз\n2. Два\n', 'utf8');

  // Настройки: движок смотрит на фейковый движок, подтверждения auto
  fs.mkdirSync(path.join(APP, 'data'), { recursive: true });
  fs.writeFileSync(path.join(APP, 'data', 'settings.json'), JSON.stringify({
    mode: 'local',
    local: { baseUrl: `http://127.0.0.1:${ENGINE_PORT}`, model: 'cur-model', apiKey: '' },
    temperature: 0.3, effort: 'auto', workspace: WS, maxSteps: 0,
    autoReflect: false, autoTools: false, visualizeAnswers: false,
    permissions: { mode: 'auto', rules: [] },
  }, null, 2), 'utf8');
  fs.writeFileSync(path.join(APP, 'data', 'tool-usage.json'), JSON.stringify({ calls: {}, patterns: [], lastUsed: {}, skills: {} }), 'utf8');

  // Предзаполненный инвентарь куратора: stale_demo и agent_old давно не использовались, recent_demo — свежий
  const now0 = Date.now();
  fs.writeFileSync(path.join(APP, 'data', 'curator.json'), JSON.stringify({
    version: 1, lastRunAt: 0, enabledAt: 0, lastRun: null, runs: [],
    inventory: {
      tools: {
        stale_demo: { createdAt: now0 - 30 * DAY, lastUsedAt: now0 - 25 * DAY, file: 'stale_demo.js', description: 'Давний инструмент E2E', lang: 'javascript', origin: 'agent' },
        recent_demo: { createdAt: now0 - 2 * DAY, lastUsedAt: 0, file: 'recent_demo.js', description: 'Свежий инструмент E2E', lang: 'javascript', origin: 'agent' },
      },
      skills: {
        agent_old: { createdAt: now0 - 30 * DAY, lastUsedAt: now0 - 20 * DAY, file: 'agent_old.md', description: 'Давний навык E2E', origin: 'agent' },
      },
    },
  }, null, 2), 'utf8');

  // Заметки памяти с точным дублем секции (куратор должен убрать дубль, сохранив уникальное)
  fs.mkdirSync(path.join(APP, 'data', 'memory'), { recursive: true });
  fs.writeFileSync(path.join(APP, 'data', 'memory', 'MEMORY.md'), [
    '# Долговременная память E2E',
    '',
    '## 2026-01-01 · теги: e2e',
    'Проект E2E использует SQLite FTS5 для поиска по памяти и HRR для ассоциаций.',
    '',
    '## 2026-01-02 · теги: e2e',
    'Проект E2E использует SQLite FTS5 для поиска по памяти и HRR для ассоциаций.',
    '',
    '## 2026-01-03 · теги: релиз',
    'Уникальная заметка E2E про релиз в пятницу — её нельзя потерять.',
    '',
  ].join('\n'), 'utf8');

  const mock = await startMockEngine();
  const serverProc = spawn(process.execPath, ['server.js'], { cwd: APP, env: { ...process.env, PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let serverLog = '';
  serverProc.stdout.on('data', (d) => { serverLog += d.toString('utf8'); });
  serverProc.stderr.on('data', (d) => { serverLog += d.toString('utf8'); });

  const results = [];
  const check = (name, fn) => {
    try { fn(); results.push('ok ' + name); console.log('  ok', name); }
    catch (e) { results.push('FAIL ' + name + ': ' + e.message); console.log('  FAIL', name, '-', e.message); }
  };

  try {
    let up = false;
    for (let i = 0; i < 80; i++) {
      try { const r = await req('GET', '/api/health'); if (r.status === 200) { up = true; break; } } catch { /* стартует */ }
      await sleep(250);
    }
    if (!up) throw new Error('сервер не стартовал:\n' + serverLog.slice(-3000));
    const token = fs.readFileSync(path.join(APP, 'data', 'api-token'), 'utf8').trim();

    // ================= 1. Настройки и состояние куратора по умолчанию =================
    let r = await req('GET', '/api/settings', { token });
    check('GET /api/settings: блок curator со значениями по умолчанию (выкл, 1440 мин = сутки, 10 дней)', () => {
      assert.equal(r.status, 200);
      const c = r.json.curator;
      assert.ok(c, 'curator в настройках');
      assert.equal(c.enabled, false);
      assert.equal(c.intervalMin, 1440);
      assert.equal(c.archiveAfterDays, 10);
      assert.equal(c.memory, true);
      assert.equal(c.createMissing, true);
      assert.equal(c.sessionEnabled, false);
      assert.equal(c.sessionVisible, true);
      assert.equal(c.systemPrompt, '', 'доп. системный промпт по умолчанию пуст');
    });
    r = await req('GET', '/api/curator', { token });
    check('GET /api/curator: состояние, пустой архив, следующего запуска нет (выключен)', () => {
      assert.equal(r.status, 200); assert.equal(r.json.ok, true);
      assert.equal(r.json.enabled, false);
      assert.equal(r.json.nextRunAt, null);
      assert.deepEqual(r.json.archive.tools, []);
      assert.deepEqual(r.json.archive.skills, []);
    });
    r = await req('GET', '/api/status', { token });
    check('GET /api/status: версия 1.9.0, инструменты архива archive_list/archive_restore зарегистрированы', () => {
      assert.equal(r.status, 200);
      assert.equal(r.json.version, '1.9.0');
      const names = (r.json.tools || []).map((t) => t.name);
      assert.ok(names.includes('archive_list') && names.includes('archive_restore'), 'нет инструментов архива');
      assert.ok(r.json.settings.curator && r.json.settings.curator.intervalMin === 1440);
      assert.equal(r.json.curator.enabled, false);
    });

    // ================= 2. Валидация и сохранение настроек =================
    r = await req('POST', '/api/settings', { token, body: { curator: { intervalMin: 0 } } });
    check('POST /api/settings: intervalMin=0 → 400', () => { assert.equal(r.status, 400); assert.match(r.json.error, /Интервал куратора/); });
    r = await req('POST', '/api/settings', { token, body: { curator: { archiveAfterDays: 999 } } });
    check('POST /api/settings: archiveAfterDays=999 → 400', () => { assert.equal(r.status, 400); assert.match(r.json.error, /Архивация куратора/); });
    r = await req('POST', '/api/settings', { token, body: { curator: { enabled: true, intervalMin: 60, archiveAfterDays: 10, memory: true, createMissing: true, sessionEnabled: false, sessionVisible: true, systemPrompt: '  E2E_EXTRA_CURATOR_PROMPT: учитывай особенности проекта  ' } } });
    check('POST /api/settings: куратор включён (период 60 мин, архив 10 дней, доп. системный промпт)', () => {
      assert.equal(r.status, 200, r.text); assert.equal(r.json.ok, true);
    });
    r = await req('GET', '/api/settings', { token });
    check('GET /api/settings: сохранённые параметры куратора', () => {
      assert.equal(r.json.curator.enabled, true);
      assert.equal(r.json.curator.intervalMin, 60);
      assert.equal(r.json.curator.archiveAfterDays, 10);
      assert.equal(r.json.curator.sessionEnabled, false);
      assert.equal(r.json.curator.sessionVisible, true);
      assert.equal(r.json.curator.systemPrompt, 'E2E_EXTRA_CURATOR_PROMPT: учитывай особенности проекта');
    });
    r = await req('GET', '/api/curator', { token });
    check('GET /api/curator: включён, enabledAt/nextRunAt заданы (первый плановый запуск через интервал)', () => {
      assert.equal(r.json.enabled, true);
      assert.ok(r.json.enabledAt > 0, 'enabledAt');
      assert.ok(r.json.nextRunAt >= r.json.enabledAt + 59 * 60000, 'nextRunAt ≈ enabledAt + 60 мин');
      assert.equal(r.json.lastRunAt, 0, 'плановый запуск ещё не выполнялся');
    });
    const savedSettings = JSON.parse(fs.readFileSync(path.join(APP, 'data', 'settings.json'), 'utf8'));
    check('settings.json на диске содержит блок curator', () => {
      assert.equal(savedSettings.curator.enabled, true);
      assert.equal(savedSettings.curator.intervalMin, 60);
      assert.equal(savedSettings.curator.archiveAfterDays, 10);
      assert.equal(savedSettings.curator.systemPrompt, 'E2E_EXTRA_CURATOR_PROMPT: учитывай особенности проекта');
    });

    // ================= 3. Подготовка данных: активность сессий и факты =================
    let ch = await chat(token, { message: 'CURATOR_TASK: каждый день проверяй курс BTC и строй график', attachments: [], workspace: '', botIds: [], botId: null });
    check('подготовка: обычный чат для недавней активности (куратор выключен в сессии)', () => {
      assert.equal(ch.status, 200, ch.error || '');
      assert.match(ch.text, /Начал выполнение, отчёт будет позже/);
      assert.ok(!ch.events.some((e) => e.type === 'curator_review'), 'супервизор выключен — событий куратора нет');
    });
    ch = await chat(token, { message: 'CURATOR_FACT_SETUP: сохрани факт о стеке', attachments: [], workspace: '', botIds: [], botId: null });
    check('подготовка: факт «ПроектE2E · стек = SQLite» создан через memory_update', () => {
      assert.equal(ch.status, 200, ch.error || '');
      assert.match(ch.text, /Факт добавлен/);
    });
    r = await req('GET', '/api/memory/facts?subject=' + encodeURIComponent('ПроектE2E'), { token });
    const setupFact = (r.json.facts || [])[0];
    check('подготовка: факт виден в памяти, запоминаем его id', () => {
      assert.ok(setupFact && setupFact.attribute === 'стек' && setupFact.value === 'SQLite', JSON.stringify(r.json));
      mockState.mergeRetractId = setupFact.id;
    });
    ch = await chat(token, { message: 'CURATOR_FACT_PROTECTED: сохрани важное правило', attachments: [], workspace: '', botIds: [], botId: null });
    r = await req('GET', '/api/memory/facts?subject=' + encodeURIComponent('Пользователь'), { token });
    const protectedFact = (r.json.facts || []).find((f) => f.attribute === 'важное_правило');
    check('подготовка: защищённый факт «Пользователь · важное_правило» (тег важно) создан', () => {
      assert.equal(ch.status, 200, ch.error || '');
      assert.ok(protectedFact && protectedFact.tags.includes('важно'), JSON.stringify(r.json));
      mockState.protectedFactId = protectedFact.id;
    });

    // ================= 4. Ручной запуск куратора: архив, память, создание недостающего =================
    r = await req('POST', '/api/curator/run', { token, body: {} });
    const report = (r.json && r.json.report) || {};
    check('POST /api/curator/run: успешный проход, отчёт содержит все этапы', () => {
      assert.equal(r.status, 200, r.text); assert.equal(r.json.ok, true);
      assert.equal(report.ok, true, report.error || '');
      assert.equal(report.trigger, 'manual');
      assert.ok(report.archived && report.memory && report.missing, JSON.stringify(report));
    });
    check('архивация: stale_demo и agent_old перенесены, свежие recent_demo/agent_recent и штатные навыки остались', () => {
      assert.deepEqual(report.archived.tools, ['stale_demo']);
      assert.deepEqual(report.archived.skills, ['agent_old']);
      assert.ok(!fs.existsSync(path.join(APP, 'tools', 'stale_demo.js')), 'stale_demo.js перенесён');
      assert.ok(fs.existsSync(path.join(APP, 'tools', '.archive', 'stale_demo.js')), 'файл в tools/.archive');
      assert.ok(fs.existsSync(path.join(APP, 'tools', 'recent_demo.js')), 'свежий инструмент на месте');
      assert.ok(!fs.existsSync(path.join(APP, 'skills', 'agent_old.md')), 'agent_old.md перенесён');
      assert.ok(fs.existsSync(path.join(APP, 'skills', '.archive', 'agent_old.md')), 'файл в skills/.archive');
      assert.ok(fs.existsSync(path.join(APP, 'skills', 'agent_recent.md')), 'свежий навык на месте');
      assert.ok(fs.existsSync(path.join(APP, 'skills', 'code-review.md')), 'штатный навык не архивирован');
      const idx = JSON.parse(fs.readFileSync(path.join(APP, 'tools', '.archive', 'index.json'), 'utf8'));
      assert.ok(idx.items.stale_demo && /не использовался 10\+ дн/.test(idx.items.stale_demo.reason));
    });
    r = await req('GET', '/api/status', { token });
    check('после архивации: stale_demo исчез из активных инструментов, recent_demo и e2e_tool на месте', () => {
      const names = (r.json.tools || []).map((t) => t.name);
      assert.ok(!names.includes('stale_demo'), 'stale_demo не должен быть активен');
      assert.ok(names.includes('recent_demo'), 'recent_demo активен');
      assert.ok(names.includes('archive_list') && names.includes('archive_restore'));
    });
    r = await req('GET', '/api/skills', { token });
    check('после архивации: agent_old исчез из индекса навыков, agent_recent и code-review на месте', () => {
      const names = (r.json.skills || []).map((s) => s.name);
      assert.ok(!names.includes('agent_old'));
      assert.ok(names.includes('agent_recent') && names.includes('code-review'));
    });

    check('память: резервная копия создана, дубль заметки убран, уникальная заметка сохранена', () => {
      const mem = report.memory;
      assert.ok(mem.backup && fs.existsSync(path.join(APP, mem.backup)), 'файл бэкапа: ' + mem.backup);
      const bk = JSON.parse(fs.readFileSync(path.join(APP, mem.backup), 'utf8'));
      assert.ok(bk.notes && String(bk.notes['MEMORY.md'] || '').includes('2026-01-02'), 'в бэкапе обе секции-дубля');
      assert.equal(mem.notesRemoved, 1);
      const note = fs.readFileSync(path.join(APP, 'data', 'memory', 'MEMORY.md'), 'utf8');
      assert.equal((note.match(/SQLite FTS5 для поиска по памяти/g) || []).length, 1, 'дубль удалён');
      assert.match(note, /Уникальная заметка E2E про релиз в пятницу/);
      assert.match(mem.backup, /^data\/curator\/memory-/);
      assert.match(mockState.memorySystem, /архитектор памяти/);
      assert.match(mockState.memorySystem, /E2E_EXTRA_CURATOR_PROMPT: учитывай особенности проекта/, 'доп. системный промпт доходит до задачи памяти');
      assert.match(mockState.memoryPrompt, /ПроектE2E/);
    });
    check('память: тематическое саммари сохранено, факт объединён, старый отозван, защищённый не тронут', () => {
      assert.equal(report.memory.topics, 1, JSON.stringify(report.memory));
      assert.equal(report.memory.merged, 1);
      assert.equal(report.memory.retracted, 1, 'отозван только старый факт (защищённый пропущен)');
    });
    r = await req('GET', '/api/memory/summaries?level=topic', { token });
    check('GET /api/memory/summaries: тема topic:e2e от куратора', () => {
      const t = (r.json.summaries || []).find((x) => x.key === 'topic:e2e');
      assert.ok(t, JSON.stringify(r.json));
      assert.equal(t.source, 'curator');
      assert.match(t.content, /Куратор E2E/);
    });
    r = await req('GET', '/api/memory/facts?subject=' + encodeURIComponent('ПроектE2E') + '&status=all', { token });
    check('GET /api/memory/facts: новый факт «хранилище = SQLite FTS5» активен, прежний «стек = SQLite» отозван (история сохранена)', () => {
      const facts = r.json.facts || [];
      const fresh = facts.find((f) => f.attribute === 'хранилище');
      const old = facts.find((f) => f.attribute === 'стек');
      assert.ok(fresh && fresh.status === 'active' && fresh.value === 'SQLite FTS5', JSON.stringify(facts));
      assert.ok(old && old.status === 'retracted' && old.value === 'SQLite', 'прежний факт в истории как retracted');
    });
    r = await req('GET', '/api/memory/facts?subject=' + encodeURIComponent('Пользователь'), { token });
    check('GET /api/memory/facts: защищённый факт (тег «важно») остался активным', () => {
      const f = (r.json.facts || []).find((x) => x.attribute === 'важное_правило');
      assert.ok(f && f.status !== 'retracted' && f.value === 'Не удалять данные', JSON.stringify(r.json.facts));
    });

    check('создание недостающего: навык e2e_skill и инструмент e2e_tool созданы по анализу активности', () => {
      assert.equal(report.missing.error, null, report.missing.error || '');
      assert.deepEqual(report.missing.createdSkills.map((x) => x.name), ['e2e_skill']);
      assert.deepEqual(report.missing.createdTools.map((x) => x.name), ['e2e_tool']);
      assert.ok(fs.existsSync(path.join(APP, 'skills', 'e2e_skill.md')));
      assert.ok(fs.existsSync(path.join(APP, 'tools', 'e2e_tool.js')));
      assert.match(mockState.missingSystem, /аналитик пробелов/);
      assert.match(mockState.missingSystem, /E2E_EXTRA_CURATOR_PROMPT: учитывай особенности проекта/, 'доп. системный промпт доходит до анализа пробелов');
      assert.match(mockState.missingPrompt, /CURATOR_TASK: каждый день проверяй курс BTC/);
      assert.match(mockState.missingPrompt, /run_command|read_file/);
    });
    r = await req('GET', '/api/skills', { token });
    check('GET /api/skills: e2e_skill появился в индексе навыков', () => {
      assert.ok((r.json.skills || []).some((s) => s.name === 'e2e_skill'));
    });
    r = await req('GET', '/api/skills/e2e_skill', { token });
    check('GET /api/skills/e2e_skill: тело навыка доступно', () => {
      assert.equal(r.status, 200);
      assert.match(r.json.skill.body, /Сделать раз/);
    });
    r = await req('GET', '/api/status', { token });
    check('GET /api/status: e2e_tool зарегистрирован и сразу доступен агенту', () => {
      assert.ok((r.json.tools || []).some((t) => t.name === 'e2e_tool' && t.custom));
    });
    r = await req('GET', '/api/curator', { token });
    check('GET /api/curator: последний запуск, архив (stale_demo, agent_old), сохранённое состояние', () => {
      assert.equal(r.json.lastRun && r.json.lastRun.trigger, 'manual');
      assert.ok(r.json.lastRunAt > 0);
      assert.deepEqual(r.json.archive.tools.map((x) => x.name), ['stale_demo']);
      assert.deepEqual(r.json.archive.skills.map((x) => x.name), ['agent_old']);
      assert.ok(r.json.nextRunAt >= r.json.lastRunAt + 59 * 60000);
    });
    const stateDisk = JSON.parse(fs.readFileSync(path.join(APP, 'data', 'curator.json'), 'utf8'));
    check('data/curator.json: состояние и инвентарь сохранены на диск', () => {
      assert.ok(stateDisk.lastRunAt > 0);
      assert.ok(stateDisk.lastRun && stateDisk.lastRun.id);
      assert.ok(Array.isArray(stateDisk.runs) && stateDisk.runs.length === 1 && /архив: инструментов 1/.test(stateDisk.runs[0].summary));
      assert.ok(stateDisk.inventory.tools.recent_demo && !stateDisk.inventory.tools.stale_demo);
      assert.ok(stateDisk.inventory.skills.agent_recent && !stateDisk.inventory.skills.agent_old);
    });

    // ================= 5. Повторный запуск: идемпотентность =================
    r = await req('POST', '/api/curator/run', { token, body: {} });
    const report2 = (r.json && r.json.report) || {};
    check('повторный проход: ничего лишнего не архивировано и не создано повторно', () => {
      assert.equal(r.status, 200, r.text);
      assert.equal(report2.ok, true);
      assert.deepEqual(report2.archived.tools, []);
      assert.deepEqual(report2.archived.skills, []);
      assert.equal(report2.memory.notesRemoved, 0);
      assert.equal((report2.missing.createdSkills || []).length + (report2.missing.createdTools || []).length, 0);
      assert.equal((report2.missing.skipped || []).length, 2, 'дубли e2e_skill/e2e_tool пропущены');
      assert.ok(fs.existsSync(path.join(APP, 'tools', 'recent_demo.js')));
    });

    // ================= 6. Восстановление из архива =================
    r = await req('POST', '/api/curator/restore', { token, body: { name: 'stale_demo', kind: 'tool' } });
    check('POST /api/curator/restore: инструмент stale_demo возвращён из архива и снова активен', () => {
      assert.equal(r.status, 200, r.text); assert.equal(r.json.ok, true);
      assert.equal(r.json.restored.kind, 'tool');
      assert.equal(r.json.restored.name, 'stale_demo');
      assert.ok(fs.existsSync(path.join(APP, 'tools', 'stale_demo.js')));
      assert.ok(!fs.existsSync(path.join(APP, 'tools', '.archive', 'stale_demo.js')));
    });
    r = await req('GET', '/api/status', { token });
    check('после восстановления: stale_demo снова в списке инструментов', () => {
      assert.ok((r.json.tools || []).some((t) => t.name === 'stale_demo'));
    });
    r = await req('POST', '/api/curator/restore', { token, body: { name: 'agent_old', kind: 'skill' } });
    check('POST /api/curator/restore: навык agent_old возвращён из архива', () => {
      assert.equal(r.status, 200, r.text); assert.equal(r.json.restored.kind, 'skill');
      assert.ok(fs.existsSync(path.join(APP, 'skills', 'agent_old.md')));
      assert.ok(!fs.existsSync(path.join(APP, 'skills', '.archive', 'agent_old.md')));
    });
    r = await req('GET', '/api/skills', { token });
    check('после восстановления: agent_old снова в индексе навыков и доступен как команда', () => {
      assert.ok((r.json.skills || []).some((s) => s.name === 'agent_old'));
    });
    r = await req('GET', '/api/curator', { token });
    check('GET /api/curator: архив пуст после восстановления обоих элементов', () => {
      assert.deepEqual(r.json.archive.tools, []);
      assert.deepEqual(r.json.archive.skills, []);
    });
    r = await req('POST', '/api/curator/restore', { token, body: { name: 'no_such_item' } });
    check('POST /api/curator/restore неизвестного имени → 404', () => { assert.equal(r.status, 404); assert.match(r.json.error, /В архиве нет/); });

    // ================= 7. Супервизор активной сессии: скрытые сообщения =================
    r = await req('POST', '/api/settings', { token, body: { curator: { sessionEnabled: true, sessionVisible: false } } });
    check('POST /api/settings: супервизор сессии включён, сообщения куратора скрыты (sessionVisible=false)', () => {
      assert.equal(r.status, 200, r.text);
    });
    r = await req('GET', '/api/settings', { token });
    check('GET /api/settings: sessionEnabled=true, sessionVisible=false', () => {
      assert.equal(r.json.curator.sessionEnabled, true);
      assert.equal(r.json.curator.sessionVisible, false);
    });
    ch = await chat(token, { message: 'CURATOR_FORCE: сделай отчёт и запусти тесты', attachments: [], workspace: '', botIds: [], botId: null });
    const hidSid = ch.sessionId;
    const reviews = ch.events.filter((e) => e.type === 'curator_review');
    const conts = ch.events.filter((e) => e.type === 'curator_continue');
    check('супервизор (скрыто): агент остановился → куратор форсит продолжение до выполнения (SSE-события)', () => {
      assert.equal(ch.status, 200, ch.error || '');
      assert.equal(reviews.length, 2, 'две проверки куратора: до и после доработки');
      assert.equal(reviews[0].verdict, 'incomplete');
      assert.equal(reviews[0].force, true);
      assert.equal(reviews[0].visible, false);
      assert.match(reviews[0].message, /Куратор: задача выглядит незавершённой/);
      assert.match(reviews[0].message, /Отчёт не готов/);
      assert.match(reviews[0].message, /Подсказка: Заверши отчёт и приложи итог/);
      assert.equal(conts.length, 1);
      assert.equal(conts[0].attempt, 1);
      assert.equal(conts[0].visible, false);
      assert.equal(reviews[1].verdict, 'done');
      assert.equal(reviews[1].force, false);
      assert.match(reviews[1].message, /Куратор: задача выполнена/);
      assert.match(ch.text, /Начал выполнение, отчёт будет позже\./);
      assert.match(ch.text, /Задача выполнена полностью: отчёт готов\./);
    });
    const forceReqs = mockState.supervisorRequests.filter((x) => x.key === 'FORCE');
    check('супервизор: две проверки LLM, вторая видит финальный ответ после доработки, есть подсказка', () => {
      assert.ok(forceReqs.length >= 2, 'вызовов супервизора: ' + forceReqs.length);
      assert.equal(forceReqs[0].attempt, 1);
      assert.equal(forceReqs[forceReqs.length - 1].attempt, 2);
      assert.match(forceReqs[forceReqs.length - 1].user, /Задача выполнена полностью: отчёт готов\./);
      assert.match(forceReqs[0].user, /сделай отчёт и запусти тесты/);
      assert.match(forceReqs[0].system, /E2E_EXTRA_CURATOR_PROMPT: учитывай особенности проекта/, 'доп. системный промпт доходит до супервизора');
    });
    r = await req('GET', `/api/sessions/${hidSid}`, { token });
    check('сессия (скрытый режим): сообщения куратора сохранены с hidden:true, видимых сообщений куратора нет', () => {
      const msgs = r.json.messages || [];
      const curMsgs = msgs.filter((m) => m.curator);
      assert.equal(curMsgs.length, 2, 'два сообщения куратора (incomplete + done)');
      assert.ok(curMsgs.every((m) => m.hidden === true), 'все сообщения куратора скрыты');
      assert.ok(!msgs.some((m) => m.curator && !m.hidden), 'видимых сообщений куратора быть не должно');
      assert.ok(curMsgs[0].curatorMeta && curMsgs[0].curatorMeta.verdict === 'incomplete' && curMsgs[0].curatorMeta.force === true);
      assert.ok(curMsgs[1].curatorMeta && curMsgs[1].curatorMeta.verdict === 'done');
      const hiddenForceUser = msgs.find((m) => m.role === 'user' && m.hidden && /проверка куратора/.test(String(m.content || '')));
      assert.ok(hiddenForceUser, 'скрытое служебное сообщение о продолжении');
      const lastAssistant = [...msgs].reverse().find((m) => m.role === 'assistant' && m.content && !m.curator);
      assert.match(lastAssistant.content, /Задача выполнена полностью: отчёт готов\./);
    });
    const muEvents = ch.events.filter((e) => e.type === 'model_usage');
    check('model_usage: точные метрики каждого вызова модели приходят в SSE (токены, контекст, скорость)', () => {
      assert.ok(muEvents.length >= 2, 'событий model_usage: ' + muEvents.length);
      const last = muEvents[muEvents.length - 1];
      assert.ok(last.metrics && last.metrics.calls >= 1 && last.metrics.completionTokens > 0 && last.metrics.tps > 0 && last.metrics.contextTokens > 0, JSON.stringify(last.metrics));
      const doneEv = ch.events.find((e) => e.type === 'done');
      assert.ok(doneEv && doneEv.metrics && doneEv.metrics.calls >= 1 && Number.isFinite(doneEv.metrics.durationMs));
    });
    check('метрики хода сохраняются в сообщении сессии (статистика видна в истории после перезагрузки)', () => {
      const msgs = r.json.messages || [];
      const lastA = [...msgs].reverse().find((m) => m.role === 'assistant' && !m.curator && m.content && /Задача выполнена полностью/.test(m.content));
      assert.ok(lastA && lastA.metrics && lastA.metrics.calls >= 1 && lastA.metrics.completionTokens > 0 && lastA.metrics.tps > 0, JSON.stringify(lastA && lastA.metrics));
    });

    // ================= 8. Выключение супервизора =================
    r = await req('POST', '/api/settings', { token, body: { curator: { sessionEnabled: false, sessionVisible: false } } });
    ch = await chat(token, { message: 'CURATOR_FORCE: проверка при выключенном супервизоре', attachments: [], workspace: '', botIds: [], botId: null });
    check('супервизор выключен: куратор не вмешивается, событий curator_review нет, сессия без сообщений куратора', () => {
      assert.equal(r.status, 200, r.text);
      assert.equal(ch.status, 200, ch.error || '');
      assert.ok(!ch.events.some((e) => e.type === 'curator_review' || e.type === 'curator_continue'));
      assert.doesNotMatch(ch.text, /Задача выполнена полностью/);
    });
    r = await req('GET', `/api/sessions/${ch.sessionId}`, { token });
    check('супервизор выключен: в сессии нет сообщений куратора', () => {
      assert.ok(!(r.json.messages || []).some((m) => m.curator));
    });

    // ================= 9. Видимые сообщения куратора =================
    r = await req('POST', '/api/settings', { token, body: { curator: { sessionEnabled: true, sessionVisible: true } } });
    ch = await chat(token, { message: 'CURATOR_VISIBLE: собери выжимку и приложи итог', attachments: [], workspace: '', botIds: [], botId: null });
    const visSid = ch.sessionId;
    const visReviews = ch.events.filter((e) => e.type === 'curator_review');
    check('супервизор (видимый режим): события curator_review с visible:true, сообщения куратора показаны и сохранены в историю', () => {
      assert.equal(r.status, 200, r.text);
      assert.equal(ch.status, 200, ch.error || '');
      assert.equal(visReviews.length, 2);
      assert.ok(visReviews.every((e) => e.visible === true));
      assert.ok(visReviews[0].force === true && visReviews[1].verdict === 'done');
      assert.match(ch.text, /Задача выполнена полностью: отчёт готов\./);
    });
    r = await req('GET', `/api/sessions/${visSid}`, { token });
    check('сессия (видимый режим): сообщения куратора сохранены без hidden и содержат вердикт/подсказку', () => {
      const msgs = r.json.messages || [];
      const visCur = msgs.filter((m) => m.curator && !m.hidden);
      assert.equal(visCur.length, 2);
      assert.equal(visCur[0].curatorMeta.verdict, 'incomplete');
      assert.match(visCur[0].content, /Отчёт не готов/);
      assert.equal(visCur[1].curatorMeta.verdict, 'done');
      assert.match(visCur[1].content, /задача выполнена/);
    });

    // ================= 10. Супервизор и бот =================
    r = await req('POST', '/api/bots', { token, body: { name: 'Бот-исполнитель', description: 'Исполнитель E2E', role: 'Ты — исполнитель. Отвечай кратко.' } });
    const botId = r.json && r.json.bot && r.json.bot.id;
    check('POST /api/bots: бот для проверки супервизором создан', () => { assert.equal(r.status, 201, r.text); assert.ok(botId); });
    ch = await chat(token, { message: 'CURATOR_BOT_TASK: подготовь выжимку по проекту', attachments: [], workspace: '', botIds: [botId], botId });
    check('супервизор проверяет бота: заставляют доработать, события содержат имя бота, финальный ответ бота', () => {
      assert.equal(ch.status, 200, ch.error || '');
      const rev = ch.events.filter((e) => e.type === 'curator_review');
      assert.equal(rev.length, 2, JSON.stringify(ch.events.map((e) => e.type)));
      assert.equal(rev[0].force, true);
      assert.equal(rev[0].botName, 'Бот-исполнитель');
      assert.match(rev[0].message, /проверялся Бот-исполнитель/);
      assert.equal(rev[1].verdict, 'done');
      assert.match(ch.text, /Задача выполнена полностью: отчёт готов\./);
    });
    const botReqs = mockState.supervisorRequests.filter((x) => x.key === 'BOT_TASK');
    check('супервизор бота: два вызова проверки, второй видит доработку', () => {
      assert.ok(botReqs.length >= 2);
      assert.match(botReqs[botReqs.length - 1].user, /Задача выполнена полностью: отчёт готов\./);
    });
    r = await req('GET', `/api/sessions/${ch.sessionId}`, { token });
    check('сессия бота: сообщения куратора сохранили botName в curatorMeta', () => {
      const cur = (r.json.messages || []).filter((m) => m.curator);
      assert.equal(cur.length, 2);
      assert.equal(cur[0].curatorMeta.botName, 'Бот-исполнитель');
    });

    // ================= 11. Супервизор не зацикливается: не больше 2 раундов доработки =================
    ch = await chat(token, { message: 'CURATOR_ALWAYS_BAD: задача, которую невозможно доделать', attachments: [], workspace: '', botIds: [], botId: null });
    const badReviews = ch.events.filter((e) => e.type === 'curator_review');
    const badConts = ch.events.filter((e) => e.type === 'curator_continue');
    check('супервизор: всегда incomplete → ровно 2 принудительных раунда и 3 проверки, затем остановка с понятным сообщением', () => {
      assert.equal(ch.status, 200, ch.error || '');
      assert.equal(badReviews.length, 3, 'проверок: ' + badReviews.length);
      assert.deepEqual(badReviews.map((e) => e.force), [true, true, false], 'на третьем круге force уже false');
      assert.equal(badConts.length, 2, 'принудительных продолжений: ' + badConts.length);
      assert.match(badReviews[2].message, /Автопродолжение недоступно/);
      const badReqs = mockState.supervisorRequests.filter((x) => x.key === 'ALWAYS_BAD');
      assert.equal(badReqs.length, 3);
    });

    // ================= 12. Групповой чат (2 бота): проверяется основной бот раунда 1 =================
    r = await req('POST', '/api/bots', { token, body: { name: 'Бот-А', description: 'Первый', role: 'Ты — первый исполнитель.' } });
    const botA = r.json && r.json.bot && r.json.bot.id;
    r = await req('POST', '/api/bots', { token, body: { name: 'Бот-Б', description: 'Второй', role: 'Ты — второй участник.' } });
    const botB = r.json && r.json.bot && r.json.bot.id;
    check('POST /api/bots: два бота для группового чата созданы', () => assert.ok(botA && botB));
    ch = await chat(token, { message: 'CURATOR_BOT_TASK: групповая задача — подготовьте выжимку', attachments: [], workspace: '', botIds: [botA, botB], botId: botA });
    check('супервизор в групповом чате: проверяет и заставляет доработать основного бота раунда 1', () => {
      assert.equal(ch.status, 200, ch.error || '');
      const turns = ch.events.filter((e) => e.type === 'bot_turn');
      assert.equal(turns.length, 4, '2 бота × 2 раунда');
      const rev = ch.events.filter((e) => e.type === 'curator_review');
      assert.equal(rev.length, 2, JSON.stringify(ch.events.map((e) => e.type)));
      assert.equal(rev[0].force, true);
      assert.equal(rev[0].botName, 'Бот-А', 'проверяется основной бот, а не последний участник раунда 2');
      assert.equal(rev[1].verdict, 'done');
      assert.match(ch.text, /Задача выполнена полностью: отчёт готов\./);
    });

    // ================= 13. Супервизор работает независимо от фонового мониторинга (enabled=false) =================
    r = await req('POST', '/api/settings', { token, body: { curator: { enabled: false, sessionEnabled: true, sessionVisible: true } } });
    check('POST /api/settings: фоновый мониторинг выключен, супервизор сессии остаётся включён', () => assert.equal(r.status, 200, r.text));
    ch = await chat(token, { message: 'CURATOR_DONE_ONLY: просто ответь на вопрос', attachments: [], workspace: '', botIds: [], botId: null });
    check('супервизор работает при enabled=false: одна проверка, вердикт done, сообщение куратора видимо', () => {
      assert.equal(ch.status, 200, ch.error || '');
      const rev = ch.events.filter((e) => e.type === 'curator_review');
      assert.equal(rev.length, 1, JSON.stringify(ch.events.map((e) => e.type)));
      assert.equal(rev[0].verdict, 'done');
      assert.equal(rev[0].force, false);
      assert.equal(rev[0].visible, true);
      assert.equal(ch.events.filter((e) => e.type === 'curator_continue').length, 0);
      assert.ok(mockState.supervisorRequests.some((x) => x.key === 'DONE_ONLY'), 'супервизор вызван при выключенном фоновом мониторинге');
    });
    r = await req('GET', `/api/sessions/${ch.sessionId}`, { token });
    check('сессия (enabled=false, супервизор вкл): видимое сообщение куратора сохранено без hidden', () => {
      const cur = (r.json.messages || []).filter((m) => m.curator);
      assert.equal(cur.length, 1);
      assert.equal(!!cur[0].hidden, false);
      assert.equal(cur[0].curatorMeta.verdict, 'done');
    });
    r = await req('GET', '/api/curator', { token });
    check('GET /api/curator: enabled=false, sessionEnabled=true, lastRun на месте', () => {
      assert.equal(r.json.enabled, false);
      assert.equal(r.json.sessionEnabled, true);
      assert.ok(r.json.lastRun && r.json.lastRun.id);
    });

    check('в логе сервера нет необработанных ошибок', () => {
      assert.ok(!/ReferenceError|TypeError|SyntaxError/.test(serverLog), serverLog.slice(-1200));
    });
  } catch (e) {
    console.error('E2E curator FATAL:', e);
    console.error('--- server log ---\n' + serverLog.slice(-4000));
    results.push('FATAL ' + e.message);
  } finally {
    try { serverProc.kill(); } catch { /* */ }
    try { mock.close(); } catch { /* */ }
    await sleep(400);
    try { fs.rmSync(WORK, { recursive: true, force: true }); } catch { /* */ }
  }
  const fails = results.filter((x) => !x.startsWith('ok '));
  console.log(`\nE2E curator: ${results.length - fails.length} ok, ${fails.length} fail`);
  if (fails.length) console.log(fails.join('\n'));
  process.exit(fails.length ? 1 : 0);
})();
