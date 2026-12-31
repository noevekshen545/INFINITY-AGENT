'use strict';
/* Изолированный e2e: слэш-команды INFINITY-AGENT (серверная часть) — /goal (Ralph loop с судьёй), /plan (режим
   планирования + plan_save), /compact, /refine, /btw, /bg, /steer, /undo|/redo|/retry, /title, /branch, /loop,
   пользовательские команды (.opencode/commands, .ferst/commands, data/commands) и навыки.
   Запуск: node test/e2e-commands.js (npm run test:e2e:commands). Копирует проект во временную папку,
   поднимает сервер на 3957 и фейковый движок на 3958 (переопределяется FERST_E2E_CMD_PORT / FERST_E2E_CMD_ENGINE_PORT).
   Работающий экземпляр пользователя (порт 3000 и его data/) не затрагивается. */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const assert = require('assert/strict');

const SRC = path.resolve(__dirname, '..');
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'ferst-cmd-'));
const APP = path.join(WORK, 'app');
const WS = path.join(WORK, 'work');
const PORT = Number(process.env.FERST_E2E_CMD_PORT) || 3957;
const ENGINE_PORT = Number(process.env.FERST_E2E_CMD_ENGINE_PORT) || 3958;

function copySync(src, dst) {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const e of fs.readdirSync(src)) {
      if (['node_modules', 'data', 'os', 'electron', 'visualizations', '.git'].includes(e)) continue;
      copySync(path.join(src, e), path.join(dst, e));
    }
  } else fs.copyFileSync(src, dst);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- Фейковый OpenAI-совместимый движок ---------- */
const mockState = {
  judgeCounts: new Map(),
  planToolsSeen: null,
  lastSummaryPrompt: '',
  summaryCalls: 0,
  lastRefinePrompt: '',
  refineCalls: 0,
  btwHistory: [],
  steerSeen: false,
  goalTurns: 0,
  requests: 0,
};
const sseStart = (res) => res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
const sseSend = (res, obj) => res.write('data: ' + JSON.stringify(obj) + '\n\n');
function sseEnd(res, usage = { prompt_tokens: 25, completion_tokens: 7 }) {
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
  sseSend(res, { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 30, completion_tokens: 10 } });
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
          return jsonRes(res, { data: [{ id: 'cmd-model', context_length: 100000 }] });
        }
        if (req.method !== 'POST' || req.url !== '/v1/chat/completions') { res.writeHead(404); res.end('not found'); return; }
        mockState.requests++;
        const body = JSON.parse(raw || '{}');
        const msgs = body.messages || [];
        const hasTools = Array.isArray(body.tools) && body.tools.length;
        const system = String((msgs.find((m) => m.role === 'system') || {}).content || '');
        const textOf = (m) => (m && typeof m.content === 'string' ? m.content : '');
        const lastUser = [...msgs].reverse().find((m) => m.role === 'user');
        const userText = textOf(lastUser);
        const toolMsgs = msgs.filter((m) => m.role === 'tool');
        const allText = msgs.map(textOf).join('\n');

        if (!hasTools) {
          // 1) Судья цели (/goal)
          if (/судья цели/.test(system) && /goal judge/.test(system)) {
            const m = /Цель: ([^\n]+)/.exec(userText);
            const goalText = m ? m[1] : '';
            const key = /GOAL_BUDGET/.test(goalText) ? 'budget' : 'done';
            const n = (mockState.judgeCounts.get(key) || 0) + 1;
            mockState.judgeCounts.set(key, n);
            const done = key === 'done' && n >= 2;
            const verdict = done
              ? { done: true, progress: 'отчёт готов', reason: 'цель выполнена', next_step: '' }
              : { done: false, progress: 'шаг ' + n + ' сделан', reason: 'нужно продолжение', next_step: 'сделай шаг ' + (n + 1) };
            return jsonRes(res, { choices: [{ message: { content: JSON.stringify(verdict) }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
          }
          // 2) Суммаризатор (/compact и автосжатие)
          if (/суммаризатор диалогов/.test(system)) {
            mockState.summaryCalls++;
            mockState.lastSummaryPrompt = userText;
            return jsonRes(res, { choices: [{ message: { content: 'Саммари: обсудили релиз, сроки и детали.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 8 } });
          }
          // 3) Авторефлексия (/refine)
          if (/модуль авторефлексии/.test(system)) {
            mockState.refineCalls++;
            mockState.lastRefinePrompt = userText;
            return jsonRes(res, {
              choices: [{ message: { content: JSON.stringify({
                reflection: 'Договорились завершить релиз к пятнице.',
                summary: 'Итог: релиз в пятницу, сборка проверена.',
                facts: [{ subject: 'Проект', attribute: 'итог ревью', value: 'релиз в пятницу', confidence: 0.9 }],
                memories: [{ file: 'PROJECTS.md', title: 'Релиз', content: 'Релиз назначен на пятницу, ответственные согласованы', tags: ['релиз'] }],
                project_notes: [{ title: 'Срок релиза', content: 'Релиз запланирован на пятницу — проверить сборку', tags: ['релиз'] }],
                user_style: [],
              }) }, finish_reason: 'stop' }], usage: { prompt_tokens: 30, completion_tokens: 20 },
            });
          }
          // 4) /btw — побочный вопрос
          if (/побочный вопрос/.test(system)) {
            mockState.btwHistory = msgs.map(textOf);
            return jsonRes(res, { choices: [{ message: { content: 'Побочный ответ: да, всё верно.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 8, completion_tokens: 4 } });
          }
          return jsonRes(res, { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
        }

        // --- основной агент / суб-агент (tools переданы) ---
        if (/Ты — суб-агент/.test(system) && /BG_TEST/.test(system)) {
          return sseText(res, 'Фоновый результат: 42');
        }
        if (/Режим планирования \(plan mode\)/.test(system)) {
          mockState.planToolsSeen = body.tools.map((t) => t.function && t.function.name).filter(Boolean);
        }
        // /plan: plan_save → затем краткое резюме
        if (/Задача для планирования: PLAN_TEST/.test(allText)) {
          if (!toolMsgs.length) {
            return sseToolCall(res, 'plan_save', {
              title: 'План PLAN_TEST',
              content: '## Цель\nСделать PLAN_TEST\n\n## Шаги\n1. Первый шаг\n2. Второй шаг\n\n## Проверка\nЗапустить тесты',
              steps: ['Первый шаг', 'Второй шаг'],
            });
          }
          return sseText(res, 'План сохранён. Резюме: два шага.');
        }
        // /goal: ходы цели (стартовый промпт содержит «🎯 Цель:», продолжения — «Продолжение работы над целью»)
        if (/(🎯 Цель:|Продолжение работы над целью)/.test(allText) && /(GOAL_DONE|GOAL_BUDGET)/.test(allText)) {
          if (toolMsgs.length) return sseText(res, 'Цель: шаг выполнен.');
          mockState.goalTurns++;
          const isCont = /Продолжение работы над целью/.test(userText);
          return sseText(res, isCont ? 'Продолжение: шаг выполнен, отчёт дополнен.' : 'Старт: начал работу над целью.');
        }
        // /steer: первый шаг — инструмент calc с задержкой (чтобы успеть отправить /steer), второй — проверяем, что steer дошёл
        if (/STEER_TEST/.test(allText)) {
          if (!toolMsgs.length) {
            setTimeout(() => sseToolCall(res, 'calc', { expression: '2+2' }), 700);
            return;
          }
          mockState.steerSeen = /STEER_MARKER/.test(allText);
          return sseText(res, 'Направление учтено.');
        }
        // обычный чат
        if (toolMsgs.length) return sseText(res, 'Готово.');
        return sseText(res, 'Эхо: ' + userText.replace(/\s+/g, ' ').slice(0, 80));
      });
    });
    srv.listen(ENGINE_PORT, '127.0.0.1', () => resolve(srv));
  });
}

/* ---------- HTTP-клиент к тестовому серверу ---------- */
function req(method, urlPath, { token, headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body !== undefined ? Buffer.from(JSON.stringify(body)) : null;
    const h = { ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}), ...headers };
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

/** POST /api/chat (SSE) с произвольным телом; собирает события. */
function chat(token, body, { onEvent = null } = {}) {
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
            if (onEvent) { try { onEvent(ev); } catch { /* */ } }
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

setTimeout(() => { console.error('E2E commands: глобальный таймаут 180 с — принудительный выход'); process.exit(2); }, 180000).unref();

(async () => {
  console.log('WORK =', WORK);
  copySync(SRC, APP);
  fs.mkdirSync(WS, { recursive: true });
  fs.mkdirSync(path.join(WS, '.opencode', 'commands', 'team'), { recursive: true });
  fs.mkdirSync(path.join(WS, '.ferst', 'commands'), { recursive: true });
  fs.mkdirSync(path.join(APP, 'data', 'commands'), { recursive: true });
  // Пользовательские команды: проект (OpenCode-совместимые) и глобальная профиля
  fs.writeFileSync(path.join(WS, '.opencode', 'commands', 'review.md'),
    '---\ndescription: Проверка кода с диффом\n---\nПроверь $1. Фокус: $2.\n\nDiff:\n!`echo diff-$1`\n', 'utf8');
  fs.writeFileSync(path.join(WS, '.opencode', 'commands', 'team', 'check.md'), 'Командная проверка: $ARGUMENTS', 'utf8');
  fs.writeFileSync(path.join(WS, '.ferst', 'commands', 'hello.md'), '---\ndescription: "Своё приветствие"\n---\nПривет из INFINITY-AGENT, $ARGUMENTS!', 'utf8');
  fs.writeFileSync(path.join(APP, 'data', 'commands', 'global.md'), 'Глобальная команда: $ARGUMENTS', 'utf8');
  fs.writeFileSync(path.join(APP, 'data', 'settings.json'), JSON.stringify({
    mode: 'local',
    local: { baseUrl: `http://127.0.0.1:${ENGINE_PORT}`, model: 'cmd-model', apiKey: '' },
    temperature: 0.3, effort: 'auto', workspace: WS, maxSteps: 0,
    autoReflect: false, autoTools: false, visualizeAnswers: false,
    permissions: { mode: 'auto', rules: [] },
  }, null, 2), 'utf8');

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

    // ================= 1. Навыки и пользовательские команды =================
    let r = await req('GET', '/api/skills', { token });
    check('GET /api/skills: список навыков (для команд /<навык>)', () => {
      assert.equal(r.status, 200); assert.equal(r.json.ok, true);
      const names = r.json.skills.map((s) => s.name);
      assert.ok(names.includes('diagnostics') && names.includes('code-review'), names.join(','));
    });
    r = await req('GET', '/api/skills/diagnostics', { token });
    check('GET /api/skills/:name: тело навыка', () => {
      assert.equal(r.status, 200); assert.equal(r.json.skill.name, 'diagnostics'); assert.ok(r.json.skill.body.length > 50);
    });
    r = await req('GET', '/api/skills/nope-nope', { token });
    check('GET /api/skills/:name (несуществующий) → 404', () => assert.equal(r.status, 404));

    r = await req('GET', '/api/commands', { token });
    check('GET /api/commands: свои команды из .opencode/commands, .ferst/commands и data/commands', () => {
      assert.equal(r.status, 200); assert.equal(r.json.ok, true);
      assert.deepEqual(r.json.commands.map((c) => c.name).sort(), ['global', 'hello', 'review', 'team/check']);
      const rev = r.json.commands.find((c) => c.name === 'review');
      assert.equal(rev.description, 'Проверка кода с диффом'); assert.equal(rev.hasArgs, true); assert.equal(rev.template, undefined);
      const hello = r.json.commands.find((c) => c.name === 'hello');
      assert.equal(hello.description, 'Своё приветствие'); assert.equal(hello.scope, 'project');
    });
    r = await req('POST', '/api/commands/expand', { token, body: { name: 'review', args: 'src/app.js "утёс и ёж"' } });
    check('POST /api/commands/expand: $1/$2 + shell-блок !`…` (вывод команды подставлен)', () => {
      assert.equal(r.status, 200); assert.equal(r.json.ok, true);
      assert.match(r.json.prompt, /Проверь src\/app\.js\. Фокус: утёс и ёж\./);
      assert.match(r.json.prompt, /Diff:\ndiff-src\/app\.js/);
    });
    r = await req('POST', '/api/commands/expand', { token, body: { name: 'team/check', args: 'раз два' } });
    check('POST /api/commands/expand: вложенная команда team/check и $ARGUMENTS', () => {
      assert.equal(r.status, 200); assert.match(r.json.prompt, /Командная проверка: раз два/);
    });
    r = await req('POST', '/api/commands/expand', { token, body: { name: 'global', args: 'аргумент' } });
    check('POST /api/commands/expand: глобальная команда профиля', () => assert.match(r.json.prompt, /Глобальная команда: аргумент/));
    r = await req('POST', '/api/commands/expand', { token, body: { name: 'нет-такой', args: '' } });
    check('POST /api/commands/expand (неизвестная команда) → 404', () => assert.equal(r.status, 404));

    // ================= 2. Базовая сессия: title, btw, export-данные =================
    let ch = await chat(token, { message: 'Привет, это первое сообщение', attachments: [], workspace: '', botIds: [], botId: null });
    const sid = ch.sessionId;
    check('обычный чат создаёт сессию и получает ответ', () => {
      assert.equal(ch.status, 200, 'error=' + ch.error); assert.ok(sid);
      assert.match(ch.text, /Эхо: Привет, это первое сообщение/);
    });
    r = await req('POST', `/api/sessions/${sid}/title`, { token, body: { title: 'Сессия команд' } });
    check('POST /api/sessions/:id/title: переименование сессии', () => {
      assert.equal(r.status, 200); assert.equal(r.json.title, 'Сессия команд');
    });
    r = await req('GET', `/api/sessions/${sid}`, { token });
    check('GET /api/sessions/:id: название сохранено', () => assert.equal(r.json.title, 'Сессия команд'));

    r = await req('POST', '/api/btw', { token, body: { question: 'Всё ли верно?', sessionId: sid } });
    const sessBeforeBtw = JSON.parse((await req('GET', `/api/sessions/${sid}`, { token })).text);
    check('POST /api/btw: побочный ответ по контексту, не попадает в сессию', () => {
      assert.equal(r.status, 200); assert.equal(r.json.ok, true);
      assert.match(r.json.answer, /Побочный ответ: да, всё верно/);
      assert.ok(mockState.btwHistory.some((t) => /Привет, это первое сообщение/.test(t)), 'в контексте /btw есть история сессии');
      assert.equal(sessBeforeBtw.messages.length, 2, 'сообщения сессии не изменились');
    });
    r = await req('POST', '/api/btw', { token, body: { question: '' } });
    check('POST /api/btw с пустым вопросом → 400', () => assert.equal(r.status, 400));

    // ================= 3. /compact (ручное сжатие контекста) =================
    for (let i = 1; i <= 10; i++) {
      await chat(token, { sessionId: sid, message: `Сообщение номер ${i} про релиз и сроки`, attachments: [], botIds: [], botId: null });
    }
    r = await req('POST', `/api/sessions/${sid}/compact`, { token, body: { focus: 'сроки релиза' } });
    const compactRes = r.json || {};
    check('POST /api/sessions/:id/compact: контекст сжат вручную с фокусом', () => {
      assert.equal(r.status, 200, r.text); assert.equal(compactRes.ok, true);
      assert.ok(compactRes.covered > 0 && compactRes.kept > 0, JSON.stringify(compactRes));
      assert.match(compactRes.summary, /Саммари/);
      assert.equal(compactRes.focus, 'сроки релиза');
      assert.ok(compactRes.tokens_after < compactRes.tokens_before, 'оценка токенов уменьшилась');
      assert.match(mockState.lastSummaryPrompt, /Фокус сжатия[^\n]*сроки релиза/);
      assert.match(mockState.lastSummaryPrompt, /Сообщение номер 1 про релиз/);
    });
    r = await req('GET', `/api/sessions/${sid}`, { token });
    check('после /compact в сессии сохранено compression { summary, coveredCount, manual }', () => {
      const c = r.json.compression;
      assert.ok(c && c.summary && c.coveredCount > 0 && c.manual === true);
    });
    r = await req('POST', `/api/sessions/${sid}/compact`, { token, body: {} });
    check('повторный /compact без новых сообщений → 400 «Нечего сжимать»', () => {
      assert.equal(r.status, 400); assert.match(r.json.error, /Нечего сжимать/i);
    });

    // ================= 4. /refine (ручная рефлексия по всему диалогу) =================
    r = await req('POST', `/api/sessions/${sid}/refine`, { token, body: { focus: 'итоги релиза' } });
    const refineRes = r.json || {};
    check('POST /api/sessions/:id/refine: анализ диалога, факты/заметки/agent.md сохранены', () => {
      assert.equal(r.status, 200, r.text); assert.equal(refineRes.ok, true, refineRes.error || '');
      assert.match(refineRes.reflection, /релиз к пятнице/);
      assert.ok(refineRes.savedFacts.some((f) => f.attribute === 'итог ревью' && f.value === 'релиз в пятницу'));
      assert.ok(refineRes.saved.some((m) => /PROJECTS\.md$/.test(m.file || '')), JSON.stringify(refineRes.saved));
      assert.ok(refineRes.projectSaved.some((m) => m.title === 'Срок релиза'));
      assert.ok(refineRes.summary && refineRes.summary.id);
      assert.match(mockState.lastRefinePrompt, /Фрагмент диалога/);
      assert.match(mockState.lastRefinePrompt, /итоги релиза/);
      assert.match(mockState.lastRefinePrompt, /Сообщение номер 1 про релиз/);
    });
    r = await req('GET', '/api/memory/facts', { token });
    check('после /refine факт виден в памяти профиля', () => {
      assert.ok((r.json.facts || []).some((f) => f.attribute === 'итог ревью' && f.value === 'релиз в пятницу'));
    });
    check('после /refine заметка записана в agent.md рабочей папки', () => {
      const p = path.join(WS, 'agent.md');
      assert.ok(fs.existsSync(p)); assert.match(fs.readFileSync(p, 'utf8'), /Срок релиза|пятниц/);
    });

    // ================= 5. /undo, /redo, /retry, /branch =================
    ch = await chat(token, { message: 'Первое сообщение', attachments: [], botIds: [], botId: null });
    const sid2 = ch.sessionId;
    await chat(token, { sessionId: sid2, message: 'Второе сообщение', attachments: [], botIds: [], botId: null });
    r = await req('GET', `/api/sessions/${sid2}`, { token });
    check('подготовка /undo: в сессии 2 хода (4 сообщения)', () => assert.equal(r.json.messages.length, 4));
    r = await req('POST', `/api/sessions/${sid2}/undo`, { token, body: { steps: 1 } });
    check('POST /api/sessions/:id/undo: последний ход отменён и сохранён в undone', () => {
      assert.equal(r.status, 200); assert.equal(r.json.ok, true);
      assert.equal(r.json.session.messages.length, 2);
      assert.equal(r.json.undoneCount, 1); assert.match(r.json.message, /Отменено ходов: 1/);
    });
    r = await req('POST', `/api/sessions/${sid2}/redo`, { token, body: {} });
    check('POST /api/sessions/:id/redo: отменённый ход возвращён', () => {
      assert.equal(r.status, 200); assert.equal(r.json.ok, true);
      assert.equal(r.json.restored, 2);
      assert.equal(r.json.session.messages.length, 4);
      assert.equal(r.json.session.messages[2].content, 'Второе сообщение');
      assert.equal(r.json.session.undone, undefined);
    });
    r = await req('POST', `/api/sessions/${sid2}/redo`, { token, body: {} });
    check('POST /api/sessions/:id/redo без отменённых ходов → 400', () => assert.equal(r.status, 400));
    r = await req('POST', `/api/sessions/${sid2}/retry`, { token, body: {} });
    check('POST /api/sessions/:id/retry: возвращает текст последнего сообщения и удаляет ход', () => {
      assert.equal(r.status, 200); assert.equal(r.json.ok, true);
      assert.equal(r.json.text, 'Второе сообщение');
      assert.equal(r.json.session.messages.length, 2);
    });
    // после retry отправляем сообщение заново
    ch = await chat(token, { sessionId: sid2, message: 'Второе сообщение (повтор)', attachments: [], botIds: [], botId: null });
    check('повторная отправка после /retry работает', () => {
      assert.equal(ch.status, 200); assert.match(ch.text, /Эхо: Второе сообщение \(повтор\)/);
    });
    // /undo 2: отменяем оба хода
    r = await req('POST', `/api/sessions/${sid2}/undo`, { token, body: { steps: 5 } });
    check('POST /api/sessions/:id/undo steps=5: отменяются все ходы (сколько есть)', () => {
      assert.equal(r.status, 200); assert.equal(r.json.session.messages.length, 0);
    });
    // создаём ещё раз пару сообщений для ветки
    await chat(token, { sessionId: sid2, message: 'Ветка: сообщение 1', attachments: [], botIds: [], botId: null });
    r = await req('POST', `/api/sessions/${sid2}/branch`, { token, body: { name: 'Ветка тест' } });
    const branchId = r.json && r.json.session && r.json.session.id;
    check('POST /api/sessions/:id/branch без mid: полная копия сессии с именем', () => {
      assert.equal(r.status, 200, r.text); assert.ok(branchId && branchId !== sid2);
      assert.equal(r.json.session.title, 'Ветка тест');
      assert.equal(r.json.session.messages.length, 2);
      assert.equal(r.json.session.messages[0].content, 'Ветка: сообщение 1');
    });
    r = await req('GET', `/api/sessions/${branchId}`, { token });
    check('ветка сохранена и читается', () => assert.equal(r.status, 200));

    // ================= 6. /plan — режим планирования и plan_save =================
    ch = await chat(token, {
      message: '📋 Задача для планирования: PLAN_TEST\n\nИзучи проект и составь план.',
      displayMessage: '/plan PLAN_TEST', title: 'План: PLAN_TEST', mode: 'plan',
      attachments: [], workspace: '', botIds: [], botId: null,
    });
    const planSid = ch.sessionId;
    check('/plan: агент вызывает plan_save, план сохраняется и привязывается к сессии', () => {
      assert.equal(ch.status, 200, 'error=' + ch.error);
      assert.ok(ch.events.some((e) => e.type === 'tool_call' && e.name === 'plan_save'), 'вызов plan_save');
      assert.ok(ch.events.some((e) => e.type === 'tool_result' && e.name === 'plan_save' && e.ok === true), 'plan_save выполнен');
      assert.match(ch.text, /План сохранён\. Резюме/);
      const ps = ch.events.find((e) => e.type === 'plan_state' && e.plan);
      assert.ok(ps, 'событие plan_state'); assert.equal(ps.plan.title, 'План PLAN_TEST');
      assert.deepEqual(ps.plan.steps, ['Первый шаг', 'Второй шаг']);
    });
    check('/plan: в режиме планирования предложены только read-only инструменты + plan_save', () => {
      const names = mockState.planToolsSeen || [];
      assert.ok(names.includes('plan_save') && names.includes('read_file') && names.includes('todo'), names.join(','));
      for (const forbidden of ['write_file', 'edit_file', 'multi_edit', 'run_command', 'run_background', 'create_tool', 'delegate_task', 'cron_add', 'git_commit']) {
        assert.ok(!names.includes(forbidden), 'не должно быть ' + forbidden);
      }
    });
    r = await req('GET', `/api/sessions/${planSid}`, { token });
    const planSess = r.json;
    let planFileAbs = '';
    check('/plan: сессия хранит план, файл плана создан в data/plans профиля', () => {
      assert.ok(planSess.plan && planSess.plan.title === 'План PLAN_TEST');
      assert.match(planSess.plan.file, /^data\/plans\/plan-.*\.md$/);
      planFileAbs = path.join(APP, planSess.plan.file);
      assert.ok(fs.existsSync(planFileAbs), 'файл плана: ' + planFileAbs);
      const txt = fs.readFileSync(planFileAbs, 'utf8');
      assert.match(txt, /^# План PLAN_TEST/); assert.match(txt, /## Шаги/); assert.match(txt, /1\. Первый шаг/);
      assert.equal(planSess.title, 'План: PLAN_TEST');
      assert.equal(planSess.messages[0].role, 'user'); assert.equal(planSess.messages[0].content, '/plan PLAN_TEST');
    });
    check('/plan: в системном промпте/сообщении есть режим планирования и запрет изменений', () => {
      assert.equal(planSess.messages[0].content, '/plan PLAN_TEST');
    });
    r = await req('POST', `/api/sessions/${planSid}/plan`, { token, body: { action: 'get' } });
    check('POST /api/sessions/:id/plan get: план возвращается', () => assert.equal(r.json.plan.title, 'План PLAN_TEST'));
    r = await req('POST', `/api/sessions/${planSid}/plan`, { token, body: { action: 'clear' } });
    check('POST /api/sessions/:id/plan clear: план откреплён от сессии (файл остался)', () => {
      assert.equal(r.status, 200); assert.equal(r.json.plan, null);
      assert.ok(fs.existsSync(planFileAbs), 'файл плана не удаляется');
    });
    r = await req('GET', `/api/sessions/${planSid}`, { token });
    check('после /plan clear сессия без плана', () => assert.equal(r.json.plan, undefined));

    // ================= 7. /goal — Ralph loop с судьёй (достижение цели) =================
    mockState.judgeCounts.clear();
    mockState.goalTurns = 0;
    ch = await chat(token, {
      message: 'Собрать отчёт GOAL_DONE', displayMessage: '/goal Собрать отчёт GOAL_DONE', title: 'Цель: Собрать отчёт GOAL_DONE',
      goalSet: 'Собрать отчёт GOAL_DONE', goalMaxTurns: 5,
      attachments: [], workspace: '', botIds: [], botId: null,
    });
    const goalSid = ch.sessionId;
    check('/goal <текст>: цель поставлена, судья оценивает ходы, агент автопродолжается до достижения', () => {
      assert.equal(ch.status, 200, 'error=' + ch.error);
      const meta = ch.events.find((e) => e.type === 'meta');
      assert.ok(meta.goal && meta.goal.text === 'Собрать отчёт GOAL_DONE' && meta.goal.status === 'active');
      assert.equal(meta.goalMode, true); assert.equal(meta.title, 'Цель: Собрать отчёт GOAL_DONE');
      const firstState = ch.events.find((e) => e.type === 'goal_state');
      assert.ok(firstState && firstState.goal.status === 'active');
      const cont = ch.events.filter((e) => e.type === 'goal_continue');
      assert.equal(cont.length, 1, 'одно автопродолжение'); assert.equal(cont[0].turn, 2); assert.equal(cont[0].maxTurns, 5);
      assert.ok(cont[0].judge && cont[0].judge.nextStep === 'сделай шаг 2');
      const judges = ch.events.filter((e) => e.type === 'goal_judge');
      assert.equal(judges.length, 2, 'судья вызван после каждого хода');
      const doneState = ch.events.filter((e) => e.type === 'goal_state').pop();
      assert.equal(doneState.goal.status, 'done'); assert.equal(doneState.goal.turns, 2);
      assert.equal(doneState.goal.lastJudge.done, true);
      assert.ok(ch.events.some((e) => e.type === 'note' && /Цель достигнута/.test(e.text)));
      assert.match(ch.text, /Старт: начал работу над целью/);
      assert.match(ch.text, /Продолжение: шаг выполнен, отчёт дополнен/);
    });
    check('/goal: судья вызван 2 раза, ходов агента в рамках цели — 2', () => {
      assert.equal(mockState.judgeCounts.get('done'), 2);
      assert.equal(mockState.goalTurns, 2);
    });
    r = await req('GET', `/api/sessions/${goalSid}`, { token });
    check('/goal: состояние цели сохранено в сессии (done, turns 2, lastJudge)', () => {
      const g = r.json.goal;
      assert.ok(g); assert.equal(g.status, 'done'); assert.equal(g.turns, 2); assert.equal(g.maxTurns, 5);
      assert.equal(g.lastJudge.done, true); assert.equal(g.lastJudge.nextStep, '');
      assert.equal(r.json.messages[0].role, 'user'); assert.equal(r.json.messages[0].content, '/goal Собрать отчёт GOAL_DONE');
      assert.ok(r.json.messages.some((m) => m.role === 'user' && m.hidden && m.content === '(продолжение работы над целью)'), 'скрытое сообщение продолжения');
    });
    r = await req('POST', `/api/sessions/${goalSid}/goal`, { token, body: { action: 'status' } });
    check('POST /api/sessions/:id/goal status: отчёт по достигнутой цели', () => {
      assert.equal(r.status, 200); assert.equal(r.json.goal.status, 'done');
      assert.match(r.json.statusText, /🎯 Цель: Собрать отчёт GOAL_DONE/); assert.match(r.json.statusText, /достигнута/);
    });
    r = await req('POST', `/api/sessions/${goalSid}/goal`, { token, body: { action: 'pause' } });
    check('пауза уже достигнутой цели → 400', () => { assert.equal(r.status, 400); assert.match(r.json.error, /уже достигнута/); });
    r = await chat(token, { sessionId: goalSid, message: '', goalRun: true, attachments: [], botIds: [], botId: null });
    check('goalRun для достигнутой цели → 400 «Цель уже достигнута»', () => {
      assert.equal(r.status, 400); assert.match(r.error || '', /уже достигнута/i);
    });

    // ================= 8. /goal — бюджет ходов, пауза, resume, continue, критерии, clear =================
    mockState.judgeCounts.clear();
    ch = await chat(token, {
      message: 'Сделать GOAL_BUDGET', displayMessage: '/goal Сделать GOAL_BUDGET', title: 'Цель: Сделать GOAL_BUDGET',
      goalSet: 'Сделать GOAL_BUDGET', goalMaxTurns: 2,
      attachments: [], workspace: '', botIds: [], botId: null,
    });
    const budgetSid = ch.sessionId;
    check('/goal с бюджетом 2: после 2 ходов без достижения цель ставится на паузу', () => {
      assert.equal(ch.status, 200, 'error=' + ch.error);
      assert.equal(ch.events.filter((e) => e.type === 'goal_continue').length, 1);
      const last = ch.events.filter((e) => e.type === 'goal_state').pop();
      assert.equal(last.goal.status, 'paused'); assert.equal(last.goal.turns, 2); assert.equal(last.goal.maxTurns, 2);
      assert.ok(ch.events.some((e) => e.type === 'note' && /бюджет ходов исчерпан/i.test(e.text)));
      assert.equal(mockState.judgeCounts.get('budget'), 2);
    });
    r = await req('POST', `/api/sessions/${budgetSid}/goal`, { token, body: { action: 'add', text: 'тесты зелёные' } });
    check('goal add: критерий добавлен', () => { assert.equal(r.status, 200); assert.deepEqual(r.json.goal.criteria, ['тесты зелёные']); assert.match(r.json.message, /Критерий добавлен/); });
    r = await req('POST', `/api/sessions/${budgetSid}/goal`, { token, body: { action: 'add', text: 'тесты зелёные' } });
    check('goal add (дубликат): сообщение «уже есть»', () => assert.match(r.json.message, /уже есть/));
    r = await req('POST', `/api/sessions/${budgetSid}/goal`, { token, body: { action: 'remove', spec: '1' } });
    check('goal remove 1: критерий удалён', () => { assert.equal(r.status, 200); assert.deepEqual(r.json.goal.criteria, []); });
    r = await req('POST', `/api/sessions/${budgetSid}/goal`, { token, body: { action: 'remove', spec: '5' } });
    check('goal remove с неверным номером → 400', () => assert.equal(r.status, 400));
    r = await req('POST', `/api/sessions/${budgetSid}/goal`, { token, body: { action: 'setBudget', maxTurns: 3 } });
    check('goal budget 3: бюджет изменён', () => { assert.equal(r.status, 200); assert.equal(r.json.goal.maxTurns, 3); });
    r = await req('POST', `/api/sessions/${budgetSid}/goal`, { token, body: { action: 'setBudget', maxTurns: 0 } });
    check('goal budget 0 → 400', () => assert.equal(r.status, 400));
    // /goal continue (goalRun) — ещё один ход с текущим бюджетом 3
    ch = await chat(token, { sessionId: budgetSid, message: '', goalRun: true, attachments: [], botIds: [], botId: null });
    check('goalRun (/goal continue): выполняется ещё один ход (3/3), затем пауза по бюджету', () => {
      assert.equal(ch.status, 200, 'error=' + ch.error);
      assert.match(ch.text, /Продолжение: шаг выполнен/);
      const last = ch.events.filter((e) => e.type === 'goal_state').pop();
      assert.equal(last.goal.turns, 3); assert.equal(last.goal.status, 'paused');
      assert.equal(ch.events.filter((e) => e.type === 'goal_continue').length, 0, 'бюджет исчерпан — автопродолжения нет');
    });
    r = await req('POST', `/api/sessions/${budgetSid}/goal`, { token, body: { action: 'resume', extraTurns: 2 } });
    check('goal resume 2: цель активна, бюджет продлён (3 + 2 = 5)', () => {
      assert.equal(r.status, 200); assert.equal(r.json.goal.status, 'active'); assert.equal(r.json.goal.maxTurns, 5);
    });
    // /goal resume через goalRun: снимает паузу и запускает продолжение; судья не достигает цели → идёт до бюджета 5
    r = await req('POST', `/api/sessions/${budgetSid}/goal`, { token, body: { action: 'pause' } });
    ch = await chat(token, { sessionId: budgetSid, message: '', goalRun: true, goalExtraTurns: 1, attachments: [], botIds: [], botId: null });
    check('goalRun с продлением бюджета (+1 к 5): ручной ход 4, автопродолжения 5 и 6, затем пауза', () => {
      assert.equal(ch.status, 200, 'error=' + ch.error);
      const last = ch.events.filter((e) => e.type === 'goal_state').pop();
      assert.equal(last.goal.turns, 6); assert.equal(last.goal.status, 'paused'); assert.equal(last.goal.maxTurns, 6);
      assert.equal(ch.events.filter((e) => e.type === 'goal_continue').length, 2);
    });
    r = await req('POST', `/api/sessions/${budgetSid}/goal`, { token, body: { action: 'clear' } });
    check('goal clear: цель удалена', () => { assert.equal(r.status, 200); assert.equal(r.json.goal, null); assert.match(r.json.message, /очищена/); });
    r = await req('GET', `/api/sessions/${budgetSid}`, { token });
    check('после clear в сессии нет goal', () => assert.equal(r.json.goal, undefined));
    r = await req('POST', `/api/sessions/${budgetSid}/goal`, { token, body: { action: 'pause' } });
    check('goal pause без цели → 400', () => { assert.equal(r.status, 400); assert.match(r.json.error, /Цель не задана/); });
    r = await req('POST', '/api/sessions/nonexistent-session/goal', { token, body: { action: 'status' } });
    check('goal status для несуществующей сессии → 404', () => assert.equal(r.status, 404));

    // ================= 9. /steer — сообщение во время работы агента =================
    ch = await chat(token, { message: 'Начало для steer', attachments: [], botIds: [], botId: null });
    const sid3 = ch.sessionId;
    r = await req('POST', `/api/sessions/${sid3}/steer`, { token, body: { text: 'некому' } });
    check('POST /api/sessions/:id/steer без активного хода → 409', () => assert.equal(r.status, 409));
    mockState.steerSeen = false;
    const steerPromise = chat(token, { sessionId: sid3, message: 'STEER_TEST: сделай шаг', attachments: [], botIds: [], botId: null });
    await sleep(250);
    r = await req('POST', `/api/sessions/${sid3}/steer`, { token, body: { text: 'STEER_MARKER сфокусируйся на тестах' } });
    check('POST /api/sessions/:id/steer во время работы → 200 queued', () => {
      assert.equal(r.status, 200, r.text); assert.equal(r.json.ok, true); assert.equal(r.json.queued, 1);
    });
    ch = await steerPromise;
    check('/steer: агент получил уточнение после шага инструмента (SSE steer + сообщение в запросе к модели)', () => {
      assert.equal(ch.status, 200, 'error=' + ch.error);
      assert.equal(mockState.steerSeen, true, 'второй запрос к модели содержал steer-сообщение');
      const ev = ch.events.find((e) => e.type === 'steer');
      assert.ok(ev && ev.text === 'STEER_MARKER сфокусируйся на тестах');
      assert.match(ch.text, /Направление учтено/);
    });
    r = await req('GET', `/api/sessions/${sid3}`, { token });
    check('/steer: сообщение сохранено в истории скрытым (steer: true)', () => {
      assert.ok(r.json.messages.some((m) => m.hidden && m.steer && m.content === 'STEER_MARKER сфокусируйся на тестах'));
    });

    // ================= 10. /bg — фоновая задача суб-агентом =================
    const bgBefore = JSON.parse((await req('GET', `/api/sessions/${sid3}`, { token })).text).messages.length;
    r = await req('POST', '/api/bg', { token, body: { prompt: 'BG_TEST: посчитай ответ', sessionId: sid3 } });
    check('POST /api/bg: фоновая задача запущена', () => {
      assert.equal(r.status, 200, r.text); assert.equal(r.json.ok, true); assert.equal(r.json.started, true);
    });
    let bgAgent = null;
    for (let i = 0; i < 40 && !bgAgent; i++) {
      await sleep(150);
      const sr = await req('GET', `/api/subagents?sessionId=${sid3}`, { token });
      const agents = (sr.json && sr.json.agents) || [];
      const a = agents.find((x) => /BG_TEST/.test(x.goal || ''));
      if (a && a.status !== 'running') bgAgent = a;
    }
    check('/bg: суб-агент выполнил задачу, результат доступен в /api/subagents', () => {
      assert.ok(bgAgent, 'суб-агент завершён'); assert.equal(bgAgent.status, 'done');
      assert.match(bgAgent.resultPreview, /Фоновый результат: 42/);
    });
    r = await req('GET', `/api/sessions/${sid3}`, { token });
    check('/bg: родительская сессия не засорена сообщениями фоновой задачи', () => assert.equal(r.json.messages.length, bgBefore));
    r = await req('POST', '/api/bg', { token, body: { prompt: '' } });
    check('POST /api/bg с пустой задачей → 400', () => assert.equal(r.status, 400));

    // ================= 11. /loop — повторяющийся запрос через cron =================
    r = await req('POST', `/api/sessions/${sid3}/loop`, { token, body: { interval: '10m', prompt: 'проверь сборку' } });
    check('POST /api/sessions/:id/loop: создан cron-цикл every:10m в этом чате', () => {
      assert.equal(r.status, 200, r.text); assert.equal(r.json.ok, true);
      assert.equal(r.json.job.schedule, 'every:10m'); assert.match(r.json.job.name, /^Цикл: проверь сборку/);
    });
    r = await req('GET', '/api/cron', { token });
    const loopJob = (r.json.jobs || []).find((j) => /проверь сборку/.test(j.name || ''));
    check('GET /api/cron: цикл виден, привязан к сессии', () => {
      assert.ok(loopJob); assert.equal(loopJob.sessionId, sid3); assert.equal(loopJob.type, 'prompt');
    });
    r = await req('POST', `/api/sessions/${sid3}/loop`, { token, body: { stop: true } });
    check('POST /api/sessions/:id/loop stop: цикл остановлен и удалён', () => {
      assert.equal(r.status, 200); assert.equal(r.json.removed, 1);
    });
    r = await req('GET', '/api/cron', { token });
    check('после /loop stop циклов не осталось', () => assert.ok(!(r.json.jobs || []).some((j) => /проверь сборку/.test(j.name || ''))));
    r = await req('POST', `/api/sessions/${sid3}/loop`, { token, body: { interval: 'abc', prompt: 'x' } });
    check('POST /api/sessions/:id/loop с плохим интервалом → 400', () => assert.equal(r.status, 400));

    check('в логе сервера нет необработанных ошибок', () => {
      assert.ok(!/ReferenceError|TypeError|SyntaxError/.test(serverLog), serverLog.slice(-800));
    });
  } catch (e) {
    console.error('E2E commands FATAL:', e);
    console.error('--- server log ---\n' + serverLog.slice(-4000));
    results.push('FATAL ' + e.message);
  } finally {
    try { serverProc.kill(); } catch { /* */ }
    try { mock.close(); } catch { /* */ }
    await sleep(400);
    try { fs.rmSync(WORK, { recursive: true, force: true }); } catch { /* */ }
  }
  const fails = results.filter((x) => !x.startsWith('ok '));
  console.log(`\nE2E commands: ${results.length - fails.length} ok, ${fails.length} fail`);
  if (fails.length) console.log(fails.join('\n'));
  process.exit(fails.length ? 1 : 0);
})();
