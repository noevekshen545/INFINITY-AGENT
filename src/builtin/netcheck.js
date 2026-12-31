'use strict';
/**
 * Проверка доступности сервисов:
 *   port_check  — TCP-порт открыт/закрыт (с латентностью), можно несколько портов сразу;
 *   health_ping — HTTP(S)-проверка «жив ли сервис»: статус, текст ответа, повторы с интервалом.
 * Без внешних зависимостей, только node:net и fetch.
 */
const net = require('net');

function fmtMs(ms) {
  const n = Math.max(0, Math.round(Number(ms) || 0));
  return n < 1000 ? `${n} мс` : `${(n / 1000).toFixed(n < 10000 ? 2 : 1)} с`;
}

function normalizePortList(args) {
  let host = String(args.host || '127.0.0.1').trim();
  if (!host) host = '127.0.0.1';
  const ports = [];
  let embeddedPort = null;
  const addPort = (raw) => {
    const s = String(raw === undefined || raw === null ? '' : raw).trim();
    if (!s) return;
    const n = Number(s);
    if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`Некорректный порт: ${raw} (нужно 1..65535)`);
    if (!ports.includes(n)) ports.push(n);
  };
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(host)) {
    let u;
    try { u = new URL(host); } catch { throw new Error('Некорректный host'); }
    if (!u.hostname) throw new Error('В host не найден хост');
    host = u.hostname;
    if (u.port) embeddedPort = Number(u.port);
    else if (args.port === undefined && args.ports === undefined) embeddedPort = u.protocol === 'https:' ? 443 : 80;
  } else if (/^\[[^\]]+\](?::\d+)?$/.test(host)) {
    const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(host);
    host = m[1];
    if (m[2]) embeddedPort = Number(m[2]);
  } else {
    const colons = (host.match(/:/g) || []).length;
    if (colons === 1) {
      const m = /^([^:]+):(\d+)$/.exec(host);
      if (m) { host = m[1]; embeddedPort = Number(m[2]); }
    }
  }
  if (!host || /\s/.test(host) || /[/?#]/.test(host)) throw new Error(`Некорректный host: ${args.host}`);
  if (args.port !== undefined && args.port !== null && args.port !== '') addPort(args.port);
  if (Array.isArray(args.ports)) {
    for (const p of args.ports) addPort(p);
  } else if (typeof args.ports === 'string' && args.ports.trim()) {
    for (const p of args.ports.split(/[,\s;]+/)) addPort(p);
  } else if (args.ports !== undefined && args.ports !== null && args.ports !== '') {
    addPort(args.ports);
  }
  if (embeddedPort && !ports.length) addPort(embeddedPort);
  if (!ports.length) throw new Error('Укажи port или ports (например, port: 3000 или ports: [3000, 8080])');
  if (ports.length > 32) throw new Error('Слишком много портов за один вызов (максимум 32)');
  return { host, ports };
}

function checkTcpPort(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const started = process.hrtime.bigint();
    let done = false;
    let socket = null;
    const finish = (open, code, error) => {
      if (done) return;
      done = true;
      const ms = Math.max(0, Math.round(Number(process.hrtime.bigint() - started) / 1e6));
      try { if (socket) socket.destroy(); } catch { /* */ }
      resolve({ host, port, open, code, error: error || '', ms });
    };
    try {
      socket = net.createConnection({ host, port });
    } catch (e) {
      finish(false, 'ERROR', e.message || String(e));
      return;
    }
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true, 'CONNECTED', ''));
    socket.once('timeout', () => finish(false, 'TIMEOUT', `таймаут ${timeoutMs} мс`));
    socket.once('error', (err) => finish(false, (err && err.code) || 'ERROR', (err && err.message) || String(err)));
  });
}

function closeReason(code) {
  const map = {
    ECONNREFUSED: 'соединение отклонено',
    TIMEOUT: 'таймаут',
    ENOTFOUND: 'хост не найден',
    EAI_AGAIN: 'DNS временно недоступен',
    EHOSTUNREACH: 'хост недоступен',
    ENETUNREACH: 'сеть недоступна',
    ECONNRESET: 'соединение сброшено',
    EACCES: 'доступ запрещён',
  };
  return map[code] || '';
}

function parseStatusExpect(raw) {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: (s) => s >= 200 && s < 400, label: '2xx–3xx' };
  }
  const parts = Array.isArray(raw) ? raw.map(String) : String(raw).split(/[,\s]+/);
  const tests = [];
  const labels = [];
  for (const part of parts) {
    const p = String(part || '').trim();
    if (!p) continue;
    const range = /^(\d{3})\s*[-–—]\s*(\d{3})$/.exec(p);
    if (range) {
      const a = Number(range[1]), b = Number(range[2]);
      if (a > b) throw new Error(`Некорректный диапазон expect_status: ${p}`);
      tests.push((s) => s >= a && s <= b);
      labels.push(p);
      continue;
    }
    if (/^\d{3}$/.test(p)) {
      const n = Number(p);
      tests.push((s) => s === n);
      labels.push(p);
      continue;
    }
    throw new Error(`Некорректный expect_status: ${p} (примеры: 200, «200-299», «200,204»)`);
  }
  if (!tests.length) return { ok: (s) => s >= 200 && s < 400, label: '2xx–3xx' };
  return { ok: (s) => tests.some((f) => f(s)), label: labels.join(', ') };
}

async function readTextCapped(res, maxBytes) {
  if (!res || !res.body) return '';
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || !value.length) continue;
      const buf = Buffer.from(value);
      if (total + buf.length > maxBytes) {
        chunks.push(buf.subarray(0, Math.max(0, maxBytes - total)));
        total = maxBytes;
        truncated = true;
        try { await reader.cancel(); } catch { /* */ }
        break;
      }
      chunks.push(buf);
      total += buf.length;
    }
  } catch { /* тело могло оборваться — используем то, что успели прочитать */ }
  return { text: Buffer.concat(chunks).toString('utf8'), truncated };
}

module.exports = [
  {
    name: 'port_check',
    description: 'Проверить, открыт ли TCP-порт на хосте (быстрая замена ручному ping/проверке «жив ли сервис»). Можно проверить один порт (port) или сразу несколько (ports: [3000, 3001, 8080]) на одном хосте; host по умолчанию 127.0.0.1. Возвращает ОТКРЫТ/ЗАКРЫТ, причину (ECONNREFUSED, TIMEOUT, ENOTFOUND…) и время ответа в мс. Для HTTP-сервисов (проверить статус/текст ответа) используй health_ping.',
    parameters: {
      type: 'object',
      properties: {
        host: { type: 'string', description: 'Хост или IP (по умолчанию 127.0.0.1); можно с портом: «127.0.0.1:3000» или URL' },
        port: { type: 'number', description: 'Номер TCP-порта 1..65535' },
        ports: { description: 'Несколько портов: массив чисел или строка «3000, 3001, 8080»' },
        timeout_ms: { type: 'number', description: 'Таймаут на порт в мс (по умолчанию 1000, максимум 10000)' },
      },
      required: [],
    },
    async execute(args) {
      const { host, ports } = normalizePortList(args || {});
      const timeoutMs = Math.min(Math.max(Number(args && args.timeout_ms) || 1000, 50), 10000);
      const results = await Promise.all(ports.map((p) => checkTcpPort(host, p, timeoutMs)));
      const lines = [];
      const openCount = results.filter((r) => r.open).length;
      if (ports.length > 1) lines.push(`Проверка портов ${host}: открыто ${openCount} из ${ports.length}`);
      for (const r of results) {
        if (r.open) {
          lines.push(`${host}:${r.port}/tcp — ОТКРЫТ (${fmtMs(r.ms)})`);
        } else {
          const why = closeReason(r.code);
          const detail = [r.code, why].filter(Boolean).join(' — ');
          lines.push(`${host}:${r.port}/tcp — ЗАКРЫТ (${detail || r.error || 'нет соединения'}, ${fmtMs(r.ms)})`);
        }
      }
      if (ports.length === 1) {
        lines.unshift(openCount ? `${host}:${ports[0]}/tcp доступен` : `${host}:${ports[0]}/tcp недоступен`);
      }
      return lines.join('\n');
    },
  },
  {
    name: 'health_ping',
    description: 'Проверить «жив ли сервис» по HTTP(S): GET/HEAD-запрос к URL, проверка статуса (по умолчанию 2xx–3xx) и необязательного текста в ответе, с повторами до успеха (attempts + interval_ms — удобно вместо ручных пауз ping). Возвращает ✅/❌, HTTP-статус, время ответа, причину ошибки/несоответствия и фрагмент тела. Можно передать headers (например, Authorization). Для простой проверки TCP-порта используй port_check.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'http(s):// адрес проверки (например, http://127.0.0.1:3000/api/health)' },
        method: { type: 'string', enum: ['GET', 'HEAD'], description: 'HTTP-метод (по умолчанию GET)' },
        expect_status: { description: 'Ожидаемый статус: число (200), диапазон строкой «200-299» или список «200,204» (по умолчанию 2xx–3xx)' },
        expect_text: { type: 'string', description: 'Подстрока, которая должна быть в теле ответа (например, "ok" или "status":"UP")' },
        headers: { type: 'object', description: 'Дополнительные заголовки запроса (необязательно)' },
        attempts: { type: 'number', description: 'Сколько попыток (1..20, по умолчанию 1); при успехе останавливается досрочно' },
        interval_ms: { type: 'number', description: 'Пауза между попытками в мс (по умолчанию 500, максимум 10000)' },
        timeout_ms: { type: 'number', description: 'Таймаут одной попытки в мс (по умолчанию 5000, максимум 30000)' },
        max_chars: { type: 'number', description: 'Максимум символов тела в ответе (по умолчанию 1000, максимум 8000)' },
      },
      required: ['url'],
    },
    async execute(args) {
      args = args || {};
      let url;
      try { url = new URL(String(args.url || '').trim()); } catch { throw new Error('Некорректный URL'); }
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Только http/https');
      const method = String(args.method || 'GET').toUpperCase() === 'HEAD' ? 'HEAD' : 'GET';
      const expectStatus = parseStatusExpect(args.expect_status);
      const expectText = args.expect_text !== undefined && args.expect_text !== null ? String(args.expect_text) : '';
      const attempts = Math.min(Math.max(Math.round(Number(args.attempts) || 1), 1), 20);
      const rawInterval = args.interval_ms === undefined || args.interval_ms === null || args.interval_ms === '' ? 500 : Number(args.interval_ms);
      const intervalMs = Math.min(Math.max(Number.isFinite(rawInterval) ? Math.round(rawInterval) : 500, 0), 10000);
      const timeoutMs = Math.min(Math.max(Number(args.timeout_ms) || 5000, 100), 30000);
      const maxChars = Math.min(Math.max(Number(args.max_chars) || 1000, 100), 8000);
      const extraHeaders = args.headers && typeof args.headers === 'object' && !Array.isArray(args.headers) ? args.headers : {};
      let last = null;
      for (let attempt = 1; attempt <= attempts; attempt++) {
        const started = Date.now();
        try {
          const res = await fetch(url, {
            method,
            headers: { 'User-Agent': 'INFINITY-AGENT-health/1.9', 'Cache-Control': 'no-cache', ...extraHeaders },
            redirect: 'follow',
            signal: AbortSignal.timeout(timeoutMs),
          });
          let raw = '';
          let truncated = false;
          if (method !== 'HEAD') {
            const bodyRes = await readTextCapped(res, Math.max(64 * 1024, maxChars * 4));
            raw = bodyRes.text;
            truncated = bodyRes.truncated;
          }
          const ms = Date.now() - started;
          const statusOk = expectStatus.ok(res.status);
          const textOk = !expectText || raw.includes(expectText);
          const healthy = statusOk && textOk;
          last = { attempt, healthy, status: res.status, statusText: res.statusText || '', ms, raw, truncated, statusOk, textOk, error: '' };
          if (healthy) break;
        } catch (e) {
          const ms = Date.now() - started;
          const aborted = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
          const code = e && e.cause && e.cause.code ? e.cause.code : '';
          const reason = aborted ? `таймаут ${timeoutMs} мс` : (code ? `${code}: ${e.message}` : ((e && e.message) || String(e)));
          last = { attempt, healthy: false, status: 0, statusText: '', ms, raw: '', truncated: false, statusOk: false, textOk: true, error: reason };
        }
        if (attempt < attempts && intervalMs > 0) await new Promise((r) => setTimeout(r, intervalMs));
      }
      const r = last || { attempt: 1, healthy: false, status: 0, statusText: '', ms: 0, raw: '', error: 'нет попыток' };
      const attemptNote = attempts > 1 ? ` · попытка ${r.attempt}/${attempts}` : '';
      const lines = [];
      if (r.healthy) {
        lines.push(`✅ ${url.toString()} — сервис доступен: HTTP ${r.status}${r.statusText ? ' ' + r.statusText : ''} · ${fmtMs(r.ms)}${attemptNote}`);
      } else if (r.error) {
        lines.push(`❌ ${url.toString()} — сервис недоступен: ${r.error} · ${fmtMs(r.ms)}${attemptNote}`);
      } else {
        const why = [];
        if (!r.statusOk) why.push(`статус HTTP ${r.status}${r.statusText ? ' ' + r.statusText : ''} не соответствует ожидаемому (${expectStatus.label})`);
        if (!r.textOk) why.push(`в ответе нет текста «${expectText}»`);
        lines.push(`❌ ${url.toString()} — сервис недоступен: ${why.join('; ') || 'проверка не пройдена'} · ${fmtMs(r.ms)}${attemptNote}`);
      }
      if (r.raw && r.raw.trim()) {
        const snippet = r.raw.trim().slice(0, maxChars);
        const cut = r.raw.trim().length > maxChars || r.truncated;
        lines.push(`Ответ (${r.raw.length}${r.truncated ? '+' : ''} симв.): ${snippet}${cut ? '\n… [обрезано]' : ''}`);
      }
      return lines.join('\n');
    },
  },
];
