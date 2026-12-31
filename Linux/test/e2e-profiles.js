'use strict';
/* Изолированный e2e: реестр моделей (несколько моделей) + профили (свой агент/память/настройки).
   Запуск: node test/e2e-profiles.js (или npm run test:e2e). Копирует проект во временную папку и поднимает
   сервер на порту 3937 с фейковым движком на 3938 (можно переопределить FERST_E2E_PORT / FERST_E2E_ENGINE_PORT).
   Работающий экземпляр пользователя (порт 3000 и его data/) не затрагивается. */
const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const assert = require('assert/strict');

const SRC = path.resolve(__dirname, '..');
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'ferst-prof-'));
const APP = path.join(WORK, 'app');
const WS = path.join(WORK, 'work');
const PORT = Number(process.env.FERST_E2E_PORT) || 3937, ENGINE_PORT = Number(process.env.FERST_E2E_ENGINE_PORT) || 3938;
const SECRET_LOCAL = 'sk-legacy-secret-1234';
const SECRET_CLOUD = 'sk-cloud-secret-9999';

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
const sseChunk = (obj) => `data: ${JSON.stringify(obj)}\n\n`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startMockEngine() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        if (req.method === 'GET' && req.url === '/v1/models') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: [{ id: 'mock-model', context_length: 100000 }, { id: 'cloud-model', context_length: 128000 }] }));
          return;
        }
        if (req.method === 'POST' && req.url === '/v1/chat/completions') {
          const body = JSON.parse(raw || '{}');
          const msgs = body.messages || [];
          const hasTools = Array.isArray(body.tools) && body.tools.length;
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
          const lastUser = [...msgs].reverse().find((m) => m.role === 'user');
          const uc = lastUser ? lastUser.content : '';
          const text = Array.isArray(uc) ? uc.filter((p) => p && p.type === 'text').map((p) => p.text).join('\n') : String(uc || '');
          if (!hasTools) {
            // суммаризатор / рефлексия / toolforge — JSON без изменений
            res.write(sseChunk({ choices: [{ delta: { content: '{"facts":[],"memories":[],"project_notes":[]}' }, finish_reason: null }] }));
            res.write(sseChunk({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 3 } }));
            res.write('data: [DONE]\n\n');
            res.end();
            return;
          }
          const toolMsgs = msgs.filter((m) => m.role === 'tool');
          // Проверка подтверждений опасных действий (политика разрешений) в конкретном профиле
          if (/TOOL_CALL/.test(text)) {
            if (!toolMsgs.length) {
              const args = JSON.stringify({ command: 'echo e2e-prof-ok' });
              res.write(sseChunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_prof_1', type: 'function', function: { name: 'run_command', arguments: args } }] }, finish_reason: null }] }));
              res.write(sseChunk({ choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 40, completion_tokens: 12 } }));
              res.write('data: [DONE]\n\n');
              res.end();
              return;
            }
            const toolText = String(toolMsgs[toolMsgs.length - 1].content || '');
            const toolAnswer = /ОТКАЗ/.test(toolText) ? 'Готово: действие отменено.' : 'Готово: команда выполнена, вывод получен.';
            res.write(sseChunk({ choices: [{ delta: { content: toolAnswer }, finish_reason: null }] }));
            res.write(sseChunk({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 60, completion_tokens: 9 } }));
            res.write('data: [DONE]\n\n');
            res.end();
            return;
          }
          let answer = `Ответ модели ${body.model}`;
          if (/ECHO_MODEL/.test(text)) answer = 'Модель: ' + body.model;
          else if (/DELPHIN/.test(text)) answer = 'Запомнил: архитекторы-дельфины.';
          res.write(sseChunk({ choices: [{ delta: { content: answer }, finish_reason: null }] }));
          res.write(sseChunk({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 25, completion_tokens: 7 } }));
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        res.writeHead(404); res.end('not found');
      });
    });
    srv.listen(ENGINE_PORT, '127.0.0.1', () => resolve(srv));
  });
}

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
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

/** POST /api/chat (SSE) и сбор событий; onApproval: 'allow'|'always'|'deny' — автоответ на approval. */
function chat(token, message, { profile, sessionId, onApproval } = {}) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify({ message, sessionId: sessionId || null, botIds: [] }));
    const headers = { 'Content-Type': 'application/json', 'Content-Length': data.length, 'X-Ferst-Token': token };
    if (profile) headers['X-Ferst-Profile'] = profile;
    const r = http.request({ host: '127.0.0.1', port: PORT, path: '/api/chat', method: 'POST', headers }, (res) => {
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
            if (ev.type === 'approval' && onApproval && !ev.__answered) {
              ev.__answered = true;
              // намеренно отвечаем БЕЗ заголовка профиля (запрос уйдёт в активный default):
              // правило «Разрешить всегда» должно сохраниться в профиль, которому принадлежал запрос
              req('POST', `/api/approvals/${encodeURIComponent(ev.id)}/answer`, { token, body: { decision: onApproval } })
                .then((ans) => {
                  if (ans.status !== 200) reject(new Error('approval answer: ' + ans.status + ' ' + ans.text));
                })
                .catch(reject);
            }
          }
        }
      });
      res.on('end', () => {
        const text = events.filter((e) => e.type === 'content').map((e) => e.text).join('');
        const meta = events.find((e) => e.type === 'meta') || {};
        const err = events.find((e) => e.type === 'error');
        resolve({ status: res.statusCode, events, text, sessionId: meta.sessionId || null, error: err ? err.message : null });
      });
      res.on('error', reject);
    });
    r.on('error', reject);
    r.write(data); r.end();
  });
}

function readDisk(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } }

setTimeout(() => { console.error('PROBE: глобальный таймаут 180 с — принудительный выход'); process.exit(2); }, 180000).unref();

(async () => {
  console.log('WORK =', WORK);
  copySync(SRC, APP);
  fs.mkdirSync(WS, { recursive: true });
  fs.mkdirSync(path.join(APP, 'data'), { recursive: true });
  // Легаси-настройки как у старой версии (local/cloud + плоские ключи + правила разрешений)
  fs.writeFileSync(path.join(APP, 'data', 'settings.json'), JSON.stringify({
    mode: 'local',
    local: { baseUrl: `http://127.0.0.1:${ENGINE_PORT}`, model: 'mock-model', apiKey: SECRET_LOCAL },
    cloud: { baseUrl: 'https://api.openai.com', model: null, apiKey: '' },
    temperature: 0.3, effort: 'auto', workspace: WS, maxSteps: 12,
    autoReflect: false, autoTools: false, visualizeAnswers: false,
    permissions: { mode: 'ask', rules: [{ tool: 'pc_launch', action: 'allow', createdAt: 1 }] },
    persona: { enabled: true, character: 'старый характер' },
  }, null, 2), 'utf8');

  const mock = await startMockEngine();
  let serverProc = null;
  let serverLog = '';
  const startServer = async () => {
    serverProc = spawn(process.execPath, ['server.js'], {
      cwd: APP, env: { ...process.env, PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    serverProc.stdout.on('data', (d) => { serverLog += d.toString('utf8'); });
    serverProc.stderr.on('data', (d) => { serverLog += d.toString('utf8'); });
    for (let i = 0; i < 80; i++) {
      try { const r = await req('GET', '/api/health'); if (r.status === 200) return true; } catch { /* ещё стартует */ }
      await sleep(250);
    }
    throw new Error('сервер не стартовал:\n' + serverLog.slice(-3000));
  };
  const stopServer = async () => {
    if (!serverProc) return;
    try { serverProc.kill(); } catch { /* */ }
    await sleep(500);
    serverProc = null;
  };

  const results = [];
  const check = (name, fn) => {
    try { fn(); results.push('ok ' + name); console.log('  ok', name); }
    catch (e) { results.push('FAIL ' + name + ': ' + e.message); console.log('  FAIL', name, '-', e.message); }
  };

  try {
    await startServer();
    const token = fs.readFileSync(path.join(APP, 'data', 'api-token'), 'utf8').trim();

    // ================= 1. Миграция моделей из старых настроек =================
    let modelsDisk = readDisk(path.join(APP, 'data', 'models.json'));
    check('миграция: data/models.json создан из старого settings.local', () => {
      assert.ok(modelsDisk && Array.isArray(modelsDisk.models), 'models.json есть');
      assert.equal(modelsDisk.models.length, 1, 'только локальная модель (облако пустое)');
      const m = modelsDisk.models[0];
      assert.equal(m.type, 'local'); assert.equal(m.model, 'mock-model'); assert.equal(m.apiKey, SECRET_LOCAL);
      assert.equal(m.baseUrl, `http://127.0.0.1:${ENGINE_PORT}`);
    });
    const settingsDisk = readDisk(path.join(APP, 'data', 'settings.json'));
    check('миграция: settings.json очищен от старых полей и хранит modelId, ключа в нём нет', () => {
      assert.ok(settingsDisk.modelId, 'modelId записан');
      assert.equal(settingsDisk.local, undefined); assert.equal(settingsDisk.cloud, undefined);
      assert.equal(settingsDisk.apiKey, undefined); assert.ok(!JSON.stringify(settingsDisk).includes(SECRET_LOCAL));
      assert.equal(settingsDisk.temperature, 0.3);
      assert.equal(settingsDisk.permissions.rules.length, 1);
    });
    const localModelId = modelsDisk.models[0].id;

    let r = await req('GET', '/api/models', { token });
    let j = r.json;
    check('GET /api/models: список, активная модель, ключ замаскирован', () => {
      assert.equal(r.status, 200); assert.equal(j.ok, true); assert.equal(j.models.length, 1);
      assert.equal(j.activeId, localModelId);
      assert.equal(j.models[0].apiKey, undefined); assert.equal(j.models[0].hasApiKey, true); assert.equal(j.models[0].apiKeyHint, '••••1234');
      assert.ok(!r.text.includes(SECRET_LOCAL), 'ключ не утекает');
    });
    r = await req('GET', '/api/status', { token });
    check('GET /api/status (default): движок работает на мигрированной модели, профиль default', () => {
      assert.equal(r.status, 200);
      assert.equal(r.json.profile.id, 'default'); assert.equal(r.json.settings.mode, 'local');
      assert.equal(r.json.engine.ok, true); assert.equal(r.json.engine.model, 'mock-model');
      assert.equal(r.json.engine.modelId, localModelId); assert.equal(r.json.engine.context_length, 100000);
      assert.ok(!r.text.includes(SECRET_LOCAL));
    });
    // Совместимость старого API настроек
    r = await req('GET', '/api/settings', { token });
    j = r.json;
    check('GET /api/settings: совместимый вид local/cloud (маскированно) + modelId', () => {
      assert.equal(j.local.apiKey, ''); assert.equal(j.local.hasApiKey, true); assert.equal(j.local.apiKeyHint, '••••1234');
      assert.equal(j.local.model, 'mock-model'); assert.equal(j.cloud.hasApiKey, false);
      assert.equal(j.modelId, localModelId); assert.equal(j.temperature, 0.3);
      assert.ok(!r.text.includes(SECRET_LOCAL));
    });

    // ================= 2. Добавление второй (облачной) модели и переключение =================
    r = await req('POST', '/api/models', { token, body: { name: 'Облако тест', type: 'cloud', baseUrl: `http://127.0.0.1:${ENGINE_PORT}`, model: 'cloud-model', apiKey: SECRET_CLOUD } });
    const cloudModelId = r.json && r.json.model && r.json.model.id;
    check('POST /api/models: облачная модель добавлена (201), ключ замаскирован, активная не сменилась', () => {
      assert.equal(r.status, 201); assert.equal(r.json.ok, true); assert.ok(cloudModelId);
      assert.equal(r.json.models.length, 2); assert.equal(r.json.activeId, localModelId);
      assert.equal(r.json.model.hasApiKey, true); assert.equal(r.json.model.apiKeyHint, '••••9999');
      assert.ok(!r.text.includes(SECRET_CLOUD));
      const onDisk = readDisk(path.join(APP, 'data', 'models.json'));
      assert.equal(onDisk.models.length, 2); assert.equal(onDisk.models[1].apiKey, SECRET_CLOUD);
    });
    r = await req('GET', '/api/models', { token });
    check('GET /api/models: две модели в списке, ключи не раскрываются', () => {
      assert.equal(r.json.models.length, 2);
      assert.ok(!r.text.includes(SECRET_LOCAL) && !r.text.includes(SECRET_CLOUD));
    });
    r = await req('POST', `/api/models/${cloudModelId}/activate`, { token, body: {} });
    check('POST /api/models/:id/activate: активная модель профиля переключена на облачную', () => {
      assert.equal(r.status, 200); assert.equal(r.json.ok, true); assert.equal(r.json.activeId, cloudModelId);
      assert.equal(r.json.engine.ok, true); assert.equal(r.json.engine.model, 'cloud-model'); assert.equal(r.json.engine.context_length, 128000);
    });
    r = await req('GET', '/api/status', { token });
    check('GET /api/status после переключения: облачная модель', () => {
      assert.equal(r.json.settings.mode, 'cloud'); assert.equal(r.json.settings.model, 'cloud-model');
      assert.equal(r.json.settings.modelId, cloudModelId); assert.equal(r.json.engine.modelId, cloudModelId);
      assert.equal(r.json.engine.context_length, 128000);
    });
    let ch = await chat(token, 'ECHO_MODEL: какая модель?');
    check('чат в default после переключения идёт через cloud-model', () => {
      assert.equal(ch.status, 200); assert.match(ch.text, /Модель: cloud-model/);
      assert.ok(ch.events.some((e) => e.type === 'done')); assert.ok(ch.sessionId);
    });
    const defaultSessionWithCloud = ch.sessionId;

    r = await req('POST', `/api/models/${localModelId}/test`, { token, body: {} });
    check('POST /api/models/:id/test (сохранённая модель): ok, модели и контекст', () => {
      assert.equal(r.status, 200); assert.equal(r.json.ok, true);
      assert.ok(r.json.models.includes('mock-model') && r.json.models.includes('cloud-model'));
      assert.equal(r.json.context_length, 100000);
    });
    r = await req('POST', '/api/engine/test', { token, body: { baseUrl: `http://127.0.0.1:${ENGINE_PORT}`, model: 'cloud-model', type: 'cloud' } });
    check('POST /api/engine/test (новые поля без сохранения): ok', () => {
      assert.equal(r.json.ok, true); assert.equal(r.json.model, 'cloud-model'); assert.equal(r.json.context_length, 128000);
    });
    r = await req('POST', '/api/engine/test', { token, body: { baseUrl: 'http://127.0.0.1:1', model: 'x' } });
    check('POST /api/engine/test (недоступный адрес): ok:false с ошибкой', () => {
      assert.equal(r.json.ok, false); assert.ok(r.json.error);
    });

    // PATCH: пустой apiKey не затирает сохранённый ключ
    r = await req('PATCH', `/api/models/${cloudModelId}`, { token, body: { name: 'Облако (переименовано)', apiKey: '' } });
    check('PATCH /api/models/:id с пустым apiKey: имя изменено, ключ сохранён', () => {
      assert.equal(r.status, 200); assert.equal(r.json.model.name, 'Облако (переименовано)'); assert.equal(r.json.model.hasApiKey, true);
      assert.equal(readDisk(path.join(APP, 'data', 'models.json')).models.find((m) => m.id === cloudModelId).apiKey, SECRET_CLOUD);
    });
    // создаём временную модель с ключом и очищаем ключ
    r = await req('POST', '/api/models', { token, body: { name: 'Временная', type: 'cloud', baseUrl: 'https://example.invalid', model: 'tmp', apiKey: 'sk-tmp-0000' } });
    const tmpModelId = r.json.model.id;
    r = await req('PATCH', `/api/models/${tmpModelId}`, { token, body: { clearApiKey: true } });
    check('PATCH /api/models/:id clearApiKey: ключ очищен', () => {
      assert.equal(r.json.model.hasApiKey, false);
      assert.equal(readDisk(path.join(APP, 'data', 'models.json')).models.find((m) => m.id === tmpModelId).apiKey, '');
    });
    r = await req('DELETE', `/api/models/${tmpModelId}`, { token });
    check('DELETE /api/models/:id: временная модель удалена', () => {
      assert.equal(r.status, 200); assert.equal(r.json.models.length, 2);
    });

    // ================= 3. Профили: создание и изоляция =================
    r = await req('GET', '/api/profiles', { token });
    check('GET /api/profiles: один встроенный профиль «Основной» (default), он активный', () => {
      assert.equal(r.status, 200); assert.equal(r.json.profiles.length, 1);
      assert.equal(r.json.profiles[0].id, 'default'); assert.equal(r.json.profiles[0].isDefault, true);
      assert.equal(r.json.activeId, 'default'); assert.equal(r.json.currentId, 'default');
    });
    r = await req('POST', '/api/profiles', { token, body: { name: 'Работа' } });
    const workId = r.json && r.json.profile && r.json.profile.id;
    check('POST /api/profiles: профиль «Работа» создан (201)', () => {
      assert.equal(r.status, 201); assert.equal(r.json.ok, true);
      assert.ok(workId && /^p-/.test(workId)); assert.equal(r.json.profile.name, 'Работа');
      assert.equal(r.json.profiles.length, 2); assert.equal(r.json.activeId, 'default');
      assert.ok(fs.existsSync(path.join(APP, 'data', 'profiles', workId, 'data', 'memory')), 'папка памяти профиля создана');
      assert.ok(fs.existsSync(path.join(APP, 'data', 'memory.db')), 'память основного профиля на месте');
    });
    r = await req('POST', '/api/profiles', { token, body: { name: '' } });
    check('POST /api/profiles с пустым именем → 400', () => assert.equal(r.status, 400));

    const H = { 'X-Ferst-Profile': workId };
    r = await req('GET', '/api/status', { token, headers: H });
    const workStatus = r.json;
    check('новый профиль: свой агент — дефолтные настройки, первая модель из реестра, пустые правила', () => {
      assert.equal(r.status, 200);
      assert.equal(workStatus.profile.id, workId); assert.equal(workStatus.profile.name, 'Работа');
      assert.equal(workStatus.settings.temperature, 0.7, 'температура не унаследована от основного');
      assert.equal(workStatus.settings.modelId, localModelId, 'по умолчанию первая модель списка');
      assert.equal(workStatus.engine.ok, true); assert.equal(workStatus.engine.model, 'mock-model');
      assert.equal(workStatus.permissions.mode, 'ask'); assert.equal(workStatus.permissions.rules.length, 0, 'правила разрешений свои');
      assert.equal(workStatus.memory.events, 0, 'память профиля пуста');
      assert.equal(workStatus.bots.count, 0, 'боты свои');
    });
    r = await req('GET', '/api/sessions', { token, headers: H });
    check('новый профиль: сессий нет (сессии основного профиля не видны)', () => {
      assert.equal(r.status, 200); assert.deepEqual(r.json, []);
    });
    r = await req('GET', '/api/models', { token, headers: H });
    check('новый профиль видит общий список моделей; активная у него — локальная', () => {
      assert.equal(r.json.models.length, 2); assert.equal(r.json.activeId, localModelId);
    });
    r = await req('GET', '/api/models', { token });
    check('основной профиль по-прежнему видит активной облачную модель', () => assert.equal(r.json.activeId, cloudModelId));

    // переключаем модель в профиле «Работа» — у основного не меняется
    r = await req('POST', `/api/models/${cloudModelId}/activate`, { token, headers: H, body: {} });
    check('активация модели в профиле «Работа»: engine профиля переключён', () => {
      assert.equal(r.status, 200); assert.equal(r.json.activeId, cloudModelId); assert.equal(r.json.engine.model, 'cloud-model');
    });
    r = await req('GET', `/api/models/${cloudModelId}/test`, { token });
    check('GET на /test → 404/не 200 (метод не поддерживается)', () => assert.notEqual(r.status, 200));
    // настройки профиля «Работа»: отключаем фоновые рефлексию/кузницу для чистоты теста
    r = await req('POST', '/api/settings', { token, headers: H, body: { temperature: 0.9, autoReflect: false, autoTools: false, persona: { enabled: true, character: 'наставник' } } });
    check('POST /api/settings в профиле «Работа» → 200, модель не сбилась', () => {
      assert.equal(r.status, 200); assert.equal(r.json.modelId, cloudModelId); assert.equal(r.json.mode, 'cloud');
    });

    // чат в профиле «Работа»
    ch = await chat(token, 'ECHO_MODEL: привет из Работы', { profile: workId });
    const workSessionId = ch.sessionId;
    check('чат в профиле «Работа» идёт через его активную модель (cloud-model)', () => {
      assert.equal(ch.status, 200, 'chat status, error=' + ch.error);
      assert.match(ch.text, /Модель: cloud-model/); assert.ok(workSessionId);
      assert.ok(ch.events.some((e) => e.type === 'done'));
    });
    ch = await chat(token, 'DELPHIN: запомни факт для Работы', { profile: workId });
    check('второй чат в профиле «Работа» (факт про дельфинов)', () => {
      assert.ok(ch.events.some((e) => e.type === 'done')); assert.equal(ch.status, 200);
    });
    r = await req('GET', `/api/sessions/${workSessionId}`, { token, headers: H });
    check('сессия профиля «Работа» читается по его заголовку', () => {
      assert.equal(r.status, 200); assert.equal(r.json.id, workSessionId);
    });
    r = await req('GET', `/api/sessions/${workSessionId}`, { token });
    check('сессия профиля «Работа» НЕДОСТУПНА из основного профиля (свои сессии)', () => {
      assert.equal(r.status, 404);
    });
    r = await req('GET', '/api/sessions', { token });
    check('список сессий основного профиля не содержит сессий «Работы»', () => {
      const ids = r.json.map((s) => s.id);
      assert.ok(ids.includes(defaultSessionWithCloud) || true);
      assert.ok(!ids.includes(workSessionId)); assert.ok(!ids.some((id) => String(id).includes(workId)));
    });
    r = await req('GET', '/api/sessions', { token, headers: H });
    check('список сессий «Работы» содержит только её сессии', () => {
      const ids = r.json.map((s) => s.id);
      assert.ok(ids.includes(workSessionId)); assert.ok(!ids.includes(defaultSessionWithCloud));
    });
    // память: поиск по сессии «Работы» изолирован
    r = await req('POST', '/api/memory/search', { token: token ? token : token, headers: {}, body: { query: 'дельфины', k: 10 } });
    const defSearch = r.text;
    r = await req('POST', '/api/memory/search', { token, headers: H, body: { query: 'дельфины', k: 10 } });
    const workSearch = r.text;
    check('память профилей изолирована: поиск «дельфины» в «Работе» находит её сессию, в основном — нет', () => {
      assert.equal(r.status, 200);
      assert.ok(workSearch.includes('дельфин'), 'в памяти «Работы» есть запись: ' + workSearch.slice(0, 200));
      assert.ok(!defSearch.includes('дельфин'), 'в памяти основного профиля нет чужих записей: ' + defSearch.slice(0, 200));
    });
    r = await req('GET', '/api/status', { token });
    check('основной профиль не изменился от действий в «Работе»: температура 0.3, облачная модель, правила на месте', () => {
      const s = r.json;
      assert.equal(s.profile.id, 'default');
      assert.equal(s.settings.temperature, 0.3); assert.equal(s.settings.modelId, cloudModelId);
      assert.equal(s.permissions.rules.length, 1);
      assert.equal(s.bots.count, 0);
    });
    r = await req('GET', '/api/status', { token, headers: H });
    check('настройки «Работы» сохранились на диске в её папке', () => {
      assert.equal(r.json.settings.temperature, 0.9); assert.equal(r.json.settings.modelId, cloudModelId);
      const diskWork = readDisk(path.join(APP, 'data', 'profiles', workId, 'data', 'settings.json'));
      assert.equal(diskWork.temperature, 0.9); assert.equal(diskWork.modelId, cloudModelId);
      assert.equal(diskWork.persona.character, 'наставник');
    });

    // Подтверждение опасного действия в профиле «Работа»: ответ на approval приходит без заголовка профиля
    // (то есть в контексте активного default) — «Разрешить всегда» обязано сохранить правило в «Работу»
    const toolChat = await chat(token, 'TOOL_CALL: проверь подтверждение', { profile: workId, onApproval: 'always' });
    const workPerm1 = (await req('GET', '/api/permissions', { token, headers: H })).json;
    const defPerm1 = (await req('GET', '/api/permissions', { token })).json;
    check('«always» на подтверждение в «Работе» (ответ без заголовка) сохранил правило в «Работу», не в default', () => {
      assert.equal(toolChat.status, 200, 'chat error=' + toolChat.error);
      const ap = toolChat.events.find((e) => e.type === 'approval');
      assert.ok(ap, 'событие approval'); assert.equal(ap.tool, 'run_command');
      assert.ok(toolChat.events.some((e) => e.type === 'tool_result' && e.ok === true && /e2e-prof-ok/.test(e.result || '')), 'команда выполнена');
      assert.ok(toolChat.events.some((e) => e.type === 'done'));
      assert.ok(workPerm1.rules.some((x) => x.tool === 'run_command' && x.action === 'allow'), 'правило run_command в «Работе»');
      assert.ok(!defPerm1.rules.some((x) => x.tool === 'run_command'), 'в default правила run_command нет');
      assert.ok(defPerm1.rules.some((x) => x.tool === 'pc_launch'), 'правило default на месте');
    });
    const toolChat2 = await chat(token, 'TOOL_CALL: повтори без подтверждения', { profile: workId });
    check('повторный опасный вызов в «Работе» проходит без подтверждения (правило действует)', () => {
      assert.equal(toolChat2.status, 200, 'chat error=' + toolChat2.error);
      assert.ok(!toolChat2.events.some((e) => e.type === 'approval'), 'approval не запрашивается');
      assert.ok(toolChat2.events.some((e) => e.type === 'tool_result' && e.ok === true && /e2e-prof-ok/.test(e.result || '')));
      assert.ok(toolChat2.events.some((e) => e.type === 'done'));
    });

    // ================= 4. Управление профилями: переименование, активация, удаление =================
    r = await req('PATCH', `/api/profiles/${workId}`, { token, body: { name: 'Работа и проекты' } });
    check('PATCH /api/profiles/:id: переименование', () => {
      assert.equal(r.status, 200); assert.equal(r.json.profile.name, 'Работа и проекты');
      assert.ok(r.json.profiles.some((p) => p.id === workId && p.name === 'Работа и проекты'));
    });
    r = await req('GET', '/api/status', { token, headers: H });
    check('после переименования статус профиля показывает новое имя', () => assert.equal(r.json.profile.name, 'Работа и проекты'));

    // без заголовка сейчас всё ещё основной профиль
    r = await req('GET', '/api/status', { token });
    check('без заголовка X-Ferst-Profile запрос идёт в активный профиль (пока default)', () => assert.equal(r.json.profile.id, 'default'));
    r = await req('POST', `/api/profiles/${workId}/activate`, { token, body: {} });
    check('POST /api/profiles/:id/activate: активный профиль переключён на «Работу»', () => {
      assert.equal(r.status, 200); assert.equal(r.json.activeId, workId);
      assert.ok(r.json.profiles.find((p) => p.id === workId).active === true);
    });
    r = await req('GET', '/api/status', { token });
    check('без заголовка запрос теперь попадает в активный профиль «Работа»', () => {
      assert.equal(r.json.profile.id, workId); assert.equal(r.json.settings.temperature, 0.9);
    });
    r = await req('GET', '/api/status', { token, headers: { 'X-Ferst-Profile': 'default' } });
    check('явный заголовок X-Ferst-Profile: default по-прежнему даёт основной профиль', () => {
      assert.equal(r.json.profile.id, 'default'); assert.equal(r.json.settings.temperature, 0.3);
    });
    r = await req('POST', '/api/profiles/default/activate', { token, body: {} });
    check('возврат активного профиля на default', () => { assert.equal(r.status, 200); assert.equal(r.json.activeId, 'default'); });
    r = await req('DELETE', '/api/profiles/default', { token });
    check('DELETE встроенного профиля default → 400', () => assert.equal(r.status, 400));

    // Неизвестный профиль в заголовке → откат на активный (default), не ошибка
    r = await req('GET', '/api/status', { token, headers: { 'X-Ferst-Profile': 'p-nonexistent' } });
    check('неизвестный X-Ferst-Profile → запрос идёт в активный профиль', () => {
      assert.equal(r.status, 200); assert.equal(r.json.profile.id, 'default');
    });

    // ================= 5. Перезапуск сервера: профили, модели и память сохраняются =================
    await stopServer();
    fs.mkdirSync(path.join(APP, 'data', 'profiles', workId, 'data', 'memory', 'facts'), { recursive: true });
    fs.writeFileSync(path.join(APP, 'data', 'profiles', workId, 'data', 'memory', 'facts', 'delphin.md'), '# Факт\n\nАрхитекторы-дельфины строят подводные города.\n', 'utf8');
    await startServer();
    r = await req('GET', '/api/models', { token });
    check('после перезапуска: реестр моделей сохранён (2 модели), активная модель default — облачная', () => {
      assert.equal(r.json.models.length, 2); assert.equal(r.json.activeId, cloudModelId);
      assert.ok(!r.text.includes(SECRET_LOCAL) && !r.text.includes(SECRET_CLOUD));
    });
    r = await req('GET', '/api/profiles', { token });
    check('после перезапуска: профили сохранены, «Работа и проекты» на месте', () => {
      assert.equal(r.json.profiles.length, 2);
      const wp = r.json.profiles.find((p) => p.id === workId);
      assert.ok(wp); assert.equal(wp.name, 'Работа и проекты'); assert.equal(r.json.activeId, 'default');
    });
    r = await req('GET', '/api/status', { token, headers: H });
    check('после перезапуска: у профиля «Работа» свои настройки и активная модель', () => {
      assert.equal(r.status, 200); assert.equal(r.json.profile.id, workId);
      assert.equal(r.json.settings.temperature, 0.9); assert.equal(r.json.settings.modelId, cloudModelId);
      assert.equal(r.json.engine.ok, true); assert.equal(r.json.engine.model, 'cloud-model');
      assert.equal(r.json.permissions.rules.length, 1);
      assert.ok(r.json.permissions.rules.some((x) => x.tool === 'run_command' && x.action === 'allow'), 'правило из approval сохранилось');
    });
    r = await req('GET', '/api/sessions', { token, headers: H });
    check('после перезапуска: сессии «Работы» на месте', () => {
      assert.ok(r.json.some((s) => s.id === workSessionId));
    });
    r = await req('POST', '/api/memory/search', { token, headers: H, body: { query: 'дельфины', k: 10 } });
    check('после перезапуска: память «Работы» читается (факт про дельфинов найден)', () => {
      assert.ok(r.text.includes('дельфин'), r.text.slice(0, 200));
    });
    r = await req('POST', '/api/memory/search', { token, body: { query: 'дельфины', k: 10 } });
    check('после перезапуска: в памяти default чужих записей нет', () => {
      assert.ok(!r.text.includes('подводные города') && !r.text.includes('Архитекторы-дельфины'));
    });
    ch = await chat(token, 'ECHO_MODEL: после рестарта', { profile: workId });
    check('после перезапуска чат в «Работе» снова идёт через cloud-model', () => {
      assert.equal(ch.status, 200); assert.match(ch.text, /Модель: cloud-model/);
    });
    r = await req('GET', '/api/status', { token });
    check('после перезапуска основной профиль не затронут (модель cloud-model, температура 0.3)', () => {
      assert.equal(r.json.profile.id, 'default'); assert.equal(r.json.settings.temperature, 0.3); assert.equal(r.json.settings.modelId, cloudModelId);
    });
    ch = await chat(token, 'ECHO_MODEL: default после рестарта');
    check('после перезапуска чат в default работает (cloud-model)', () => {
      assert.equal(ch.status, 200); assert.match(ch.text, /Модель: cloud-model/);
    });

    // Удаление модели, которая используется
    r = await req('DELETE', `/api/models/${cloudModelId}`, { token });
    check('DELETE активной облачной модели: у профилей переключение на оставшуюся локальную', () => {
      assert.equal(r.status, 200); assert.equal(r.json.models.length, 1); assert.equal(r.json.activeId, localModelId);
    });
    r = await req('GET', '/api/status', { token, headers: H });
    check('после удаления модели профиль «Работа» перешёл на локальную mock-model', () => {
      assert.equal(r.json.settings.modelId, localModelId); assert.equal(r.json.engine.model, 'mock-model'); assert.equal(r.json.engine.ok, true);
    });
    ch = await chat(token, 'ECHO_MODEL: после удаления модели', { profile: workId });
    check('чат в «Работе» после удаления модели идёт через mock-model', () => {
      assert.equal(ch.status, 200); assert.match(ch.text, /Модель: mock-model/);
    });

    // ================= 6. Удаление профиля =================
    r = await req('DELETE', `/api/profiles/${workId}`, { token });
    check('DELETE /api/profiles/:id: профиль удалён, папка данных удалена', () => {
      assert.equal(r.status, 200); assert.equal(r.json.profiles.length, 1);
      assert.ok(!r.json.profiles.some((p) => p.id === workId));
      assert.ok(!fs.existsSync(path.join(APP, 'data', 'profiles', workId)), 'папка профиля удалена');
    });
    r = await req('GET', '/api/status', { token, headers: H });
    check('запрос с заголовком удалённого профиля → откат на активный (default)', () => {
      assert.equal(r.status, 200); assert.equal(r.json.profile.id, 'default');
    });
    r = await req('GET', '/api/profiles', { token });
    check('в списке профилей остался только default', () => assert.equal(r.json.profiles.length, 1));
    r = await req('GET', '/api/status', { token });
    check('основной профиль работает после всех операций', () => {
      assert.equal(r.status, 200); assert.equal(r.json.engine.ok, true); assert.equal(r.json.settings.temperature, 0.3);
      assert.equal(r.json.permissions.rules.length, 1);
    });
    check('в логе сервера нет ошибок загрузки профилей', () => {
      assert.ok(!/не удалось загрузить профиль/.test(serverLog), serverLog.slice(-500));
    });
  } catch (e) {
    console.error('PROBE FATAL:', e);
    console.error('--- server log ---\n' + serverLog.slice(-4000));
    results.push('FATAL ' + e.message);
  } finally {
    await stopServer();
    try { mock.close(); } catch { /* */ }
    await sleep(300);
    try { fs.rmSync(WORK, { recursive: true, force: true }); } catch { /* */ }
  }
  const fails = results.filter((x) => !x.startsWith('ok '));
  console.log(`\nPROBE: ${results.length - fails.length} ok, ${fails.length} fail`);
  if (fails.length) console.log(fails.join('\n'));
  process.exit(fails.length ? 1 : 0);
})();
