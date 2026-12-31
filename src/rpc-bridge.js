'use strict';
/**
 * Локальный RPC-мост для Python-скриптов (инструмент run_rpc_script).
 *
 * На время выполнения скрипта поднимается HTTP-сервер только на 127.0.0.1
 * со случайным портом и одноразовым 256-битным токеном. Скрипт вызывает
 * POST /rpc { tool, args } и GET /tools; каждый вложенный вызов проходит
 * через тот же ToolRegistry.execute (политика разрешений, подтверждения,
 * хуки, аудит, снапшоты), но не добавляется в messages диалога — в контекст
 * модели попадает только итоговый stdout самого скрипта.
 */
const http = require('http');
const crypto = require('crypto');

const SELF_TOOL = 'run_rpc_script';
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_CALLS_HARD = 500;
const MAX_CALLS_STORED = 500;

function safeTokenEqual(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length !== bb.length) return false;
  try { return crypto.timingSafeEqual(ba, bb); } catch { return false; }
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let failed = false;
    req.on('data', (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > limit) {
        failed = true;
        reject(Object.assign(new Error('RPC-запрос слишком большой'), { statusCode: 413 }));
        try { req.destroy(); } catch { /* */ }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!failed) resolve(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', (e) => { if (!failed) reject(e); });
  });
}

function sendJson(res, status, obj) {
  let body = '';
  try { body = JSON.stringify(obj); } catch { body = JSON.stringify({ ok: false, error: 'Ошибка сериализации RPC-ответа' }); }
  try {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
      Connection: 'close',
    });
    res.end(body);
  } catch { /* клиент уже отключился */ }
}

/**
 * Запустить локальный RPC-мост.
 * @returns {Promise<{url:string, token:string, calls:Array, totalCalls:number, maxCalls:number, close:Function}>}
 */
function startRpcBridge({ registry, ctx, maxCalls = 100, parentToolCallId = '' } = {}) {
  if (!registry || typeof registry.execute !== 'function') {
    return Promise.reject(new Error('RPC-мост: недоступен реестр инструментов'));
  }
  const token = crypto.randomBytes(32).toString('hex');
  const calls = [];
  let callSeq = 0;
  let closed = false;
  const limit = Math.min(Math.max(Math.floor(Number(maxCalls) || 100), 1), MAX_CALLS_HARD);
  const session = ctx && ctx.session ? ctx.session : null;
  const signal = ctx && ctx.signal ? ctx.signal : null;
  const extraBase = {
    session,
    askUser: ctx && typeof ctx.askUser === 'function' ? ctx.askUser : undefined,
    confirm: ctx && typeof ctx.confirm === 'function' ? ctx.confirm : undefined,
    signal: signal || undefined,
  };

  async function handleRpc(payload) {
    const body = payload && typeof payload === 'object' ? payload : {};
    const name = String(body.tool || body.name || '').trim();
    let args = body.args === undefined || body.args === null ? {} : body.args;
    if (typeof args === 'string') {
      try { args = JSON.parse(args); } catch { args = {}; }
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) args = {};
    const callNo = ++callSeq;
    if (!name || !/^[a-z][a-z0-9_]{1,60}$/.test(name)) {
      return { ok: false, error: 'RPC: некорректное имя инструмента', denied: false, ms: 0 };
    }
    if (name === SELF_TOOL) {
      return {
        ok: false,
        error: 'Вложенный run_rpc_script запрещён: RPC-скрипт не может запускать другой RPC-скрипт через RPC',
        denied: true, code: 'rpc_recursion', ms: 0,
      };
    }
    if (callSeq > limit) {
      return {
        ok: false,
        error: `RPC: превышен лимит вложенных вызовов (${limit}). Увеличь max_calls или раздели работу на несколько скриптов.`,
        denied: true, code: 'rpc_limit', ms: 0,
      };
    }
    if (signal && signal.aborted) {
      return { ok: false, error: 'RPC: выполнение остановлено пользователем', denied: true, code: 'aborted', ms: 0 };
    }
    let argsJson;
    try { argsJson = JSON.stringify(args); }
    catch (e) {
      return { ok: false, error: 'RPC: аргументы не сериализуются в JSON: ' + (e.message || e), denied: false, ms: 0 };
    }
    const toolCallId = parentToolCallId ? `${parentToolCallId}:rpc${callNo}` : `rpc${callNo}`;
    let res;
    try {
      res = await registry.execute(name, argsJson, {
        ...extraBase,
        toolCallId,
        rpc: true,
        rpcParentToolCallId: parentToolCallId || null,
      });
    } catch (e) {
      res = { ok: false, error: e.message || String(e), ms: 0, denied: false };
    }
    const ok = !!(res && res.ok);
    const ms = Math.max(0, Number(res && res.ms) || 0);
    const rec = { n: callNo, name, ok, ms, denied: !!(res && res.denied) };
    if (!ok) rec.error = String((res && res.error) || 'ошибка').slice(0, 240);
    calls.push(rec);
    if (calls.length > MAX_CALLS_STORED) calls.shift();
    try { if (ctx && ctx.usage && typeof ctx.usage.record === 'function') ctx.usage.record(name, args); } catch { /* не критично */ }
    if (ok) {
      return {
        ok: true,
        result: res.result === undefined || res.result === null ? '' : String(res.result),
        denied: false,
        ms,
      };
    }
    return {
      ok: false,
      error: String((res && res.error) || 'ошибка инструмента'),
      denied: !!(res && res.denied),
      code: res && res.code ? String(res.code) : null,
      ms,
    };
  }

  async function handleRequest(req, res) {
    try {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      const provided = String(req.headers['x-ferst-rpc-token'] || '');
      if (!safeTokenEqual(provided, token)) {
        return sendJson(res, 401, { ok: false, error: 'Неверный или отсутствующий RPC-токен' });
      }
      if (u.pathname === '/tools') {
        if (req.method !== 'GET' && req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'Метод не поддерживается' });
        const tools = (typeof registry.list === 'function' ? registry.list() : [])
          .filter((t) => t && t.name && t.name !== SELF_TOOL)
          .map((t) => ({ name: t.name, description: t.description || '', risky: !!t.risky, lang: t.lang || 'javascript' }));
        return sendJson(res, 200, { ok: true, tools });
      }
      if (u.pathname !== '/rpc') return sendJson(res, 404, { ok: false, error: 'Неизвестный RPC-маршрут' });
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'Метод не поддерживается' });
      const raw = await readBody(req, MAX_BODY_BYTES);
      let payload = {};
      if (raw) {
        try { payload = JSON.parse(raw); }
        catch { return sendJson(res, 400, { ok: false, error: 'Некорректный JSON RPC-запроса' }); }
      }
      const out = await handleRpc(payload);
      // Запрос мог прийти уже после остановки/закрытия моста — не даём запускать новые инструменты.
      if (closed) return sendJson(res, 503, { ok: false, error: 'RPC-мост уже закрыт', denied: true, code: 'closed', ms: 0 });
      return sendJson(res, 200, out);
    } catch (e) {
      sendJson(res, e && e.statusCode ? e.statusCode : 500, { ok: false, error: String((e && e.message) || e), denied: false, ms: 0 });
    }
  }

  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      handleRequest(req, res).catch(() => { try { res.destroy(); } catch { /* */ } });
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      let addr;
      try { addr = server.address(); } catch { addr = null; }
      if (!addr || !addr.port) {
        try { server.close(); } catch { /* */ }
        reject(new Error('RPC-мост: не удалось занять локальный порт'));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        token,
        calls,
        maxCalls: limit,
        get totalCalls() { return callSeq; },
        close() {
          if (closed) return;
          closed = true;
          try { if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); } catch { /* */ }
          try { server.close(); } catch { /* */ }
        },
      });
    });
  });
}

module.exports = { startRpcBridge, safeTokenEqual, SELF_TOOL };
