'use strict';
/**
 * Повторные попытки при сетевых сбоях и временных ошибках сервера.
 * Используется клиентом движка, Hermes-клиентом и агентскими запросами:
 * экспоненциальная задержка, поддержка Retry-After, отмена по AbortSignal.
 */

const DEFAULT_RETRY = Object.freeze({
  maxRetries: 9,       // 10 попыток всего: 1 с, 2 с, 4 с, 8 с, далее по 15 с
  baseDelayMs: 1000,
  maxDelayMs: 15000,
});

/** Повторы для проверки подключения (listModels): 5 попыток с короткими паузами. */
const CONNECTION_RETRY = Object.freeze({
  maxRetries: 4,
  baseDelayMs: 500,
  maxDelayMs: 3000,
});

const RETRYABLE_NET_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'ESOCKETTIMEDOUT',
  'ENETUNREACH', 'ENETDOWN', 'ENETRESET', 'EHOSTUNREACH', 'EHOSTDOWN',
  'EPIPE', 'EAI_AGAIN', 'ENOTFOUND', 'EADDRNOTAVAIL', 'ENOBUFS', 'EAGAIN',
  'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT', 'UND_ERR_CLOSED',
]);

const NON_RETRYABLE_NET_CODES = /^(?:ERR_TLS|ERR_SSL|CERT_|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_INVALID_URL|ERR_INVALID_ARG|ERR_HTTP_INVALID)/i;

function makeAbortError(message = 'Aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

function isAbortError(err, signal) {
  if (signal && signal.aborted) return true;
  if (!err) return false;
  if (err.name === 'AbortError') return true;
  if (err.code === 'ABORT_ERR' || err.code === 'ERR_CANCELED') return true;
  const c = err.cause;
  if (c && (c.name === 'AbortError' || c.code === 'ABORT_ERR' || c.code === 'ERR_CANCELED')) return true;
  return false;
}

function isRetryableStatus(status) {
  const s = Number(status);
  if (!Number.isFinite(s) || s <= 0) return false;
  if (s === 408 || s === 425 || s === 429) return true;
  if (s >= 500 && s <= 599 && s !== 501 && s !== 505) return true;
  return false;
}

/** Разобрать заголовок Retry-After (секунды или HTTP-дата) в миллисекунды. */
function parseRetryAfter(value) {
  if (value === null || value === undefined) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  if (/^\d+(?:[.,]\d+)?$/.test(raw)) {
    const sec = Number(raw.replace(',', '.'));
    if (Number.isFinite(sec)) return Math.max(0, Math.round(sec * 1000));
  }
  const at = Date.parse(raw);
  if (Number.isFinite(at)) return Math.max(0, at - Date.now());
  return null;
}

function normalizeRetryPolicy(policy = {}) {
  const src = policy && typeof policy === 'object' ? policy : {};
  const num = (v, fb, min, max) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : fb;
  };
  const maxRetries = Math.round(num(src.maxRetries, DEFAULT_RETRY.maxRetries, 0, 20));
  const baseDelayMs = Math.round(num(src.baseDelayMs, DEFAULT_RETRY.baseDelayMs, 0, 60000));
  const maxDelayMs = Math.round(num(src.maxDelayMs, DEFAULT_RETRY.maxDelayMs, 0, 120000));
  return { maxRetries, baseDelayMs, maxDelayMs: Math.max(baseDelayMs, maxDelayMs) };
}

function resolveRetryPolicy(base, override) {
  return normalizeRetryPolicy({
    ...(base && typeof base === 'object' ? base : {}),
    ...(override && typeof override === 'object' ? override : {}),
  });
}

function computeRetryDelay(retryIndex, policy, retryAfterMs = null) {
  const p = normalizeRetryPolicy(policy);
  const idx = Math.max(0, Math.round(Number(retryIndex) || 0));
  let delay = Math.min(p.maxDelayMs, p.baseDelayMs * Math.pow(2, idx));
  if (Number.isFinite(retryAfterMs) && retryAfterMs >= 0) delay = Math.max(delay, retryAfterMs);
  return Math.round(Math.min(p.maxDelayMs, delay));
}

function collectErrorCodes(err) {
  const out = [];
  const seen = new Set();
  let cur = err;
  for (let depth = 0; cur && depth < 6; depth++) {
    if (typeof cur !== 'object') break;
    if (seen.has(cur)) break;
    seen.add(cur);
    for (const key of ['code', 'errno']) {
      const c = cur[key];
      if (typeof c === 'string' && c && !out.includes(c)) out.push(c);
    }
    const errs = Array.isArray(cur.errors) ? cur.errors : null;
    if (errs && errs.length) {
      for (const e of errs) {
        for (const c of collectErrorCodes(e)) if (!out.includes(c)) out.push(c);
      }
    }
    cur = cur.cause;
  }
  return out;
}

/** Временная ли ошибка: сеть/таймаут/обрыв или HTTP 408/425/429/5xx. */
function isTransientError(err) {
  if (!err) return false;
  if (isAbortError(err)) return false;
  if (err.retryable === false) return false;
  const status = Number(err.status || err.statusCode);
  if (Number.isFinite(status) && status > 0) return isRetryableStatus(status);
  if (err.retryable === true) return true;
  if (err.name === 'TimeoutError') return true;
  const codes = collectErrorCodes(err);
  if (codes.some((c) => NON_RETRYABLE_NET_CODES.test(c))) return false;
  if (codes.some((c) => RETRYABLE_NET_CODES.has(c))) return true;
  const name = String(err.name || '');
  const msg = String(err.message || '');
  if (name === 'TypeError' && /fetch failed|terminated|network|socket|other side closed|body timeout|headers timeout/i.test(msg)) return true;
  if (/^(?:Error:\s*)?(?:fetch failed|socket hang up|terminated|other side closed|read ECONN|write ECONN|connect ECONN|getaddrinfo|EAI_AGAIN|ENOTFOUND|ETIMEDOUT|UND_ERR_)/i.test(msg)) return true;
  return false;
}

/** Короткая причина сбоя для сообщения пользователю. */
function describeRetryReason(err) {
  if (!err) return 'сбой';
  const status = Number(err.status || err.statusCode);
  if (Number.isFinite(status) && status > 0) return `HTTP ${status}`;
  if (err.name === 'TimeoutError') return 'таймаут';
  const codes = collectErrorCodes(err);
  const net = codes.find((c) => RETRYABLE_NET_CODES.has(c));
  if (net) return `сеть: ${net}`;
  const msg = String(err.message || '').replace(/\s+/g, ' ').trim();
  return (msg || String(err.name || 'сбой')).slice(0, 160);
}

function formatRetryDelay(ms) {
  const n = Math.max(0, Math.round(Number(ms) || 0));
  if (n < 1000) return `${n} мс`;
  const sec = n / 1000;
  return `${Number.isInteger(sec) ? sec : sec.toFixed(1).replace('.', ',')} с`;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) { reject(makeAbortError()); return; }
    let timer = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => { cleanup(); reject(makeAbortError()); };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => { cleanup(); resolve(); }, Math.max(0, Number(ms) || 0));
  });
}

/**
 * Выдержать паузу перед следующей попыткой и уведомить onRetry.
 * retryIndex — номер уже выполненных повторов, начиная с 0.
 */
async function waitBeforeRetry(error, retryIndex, policy, { signal = null, onRetry = null, maxAttempts = null } = {}) {
  const p = normalizeRetryPolicy(policy);
  const idx = Math.max(0, Math.round(Number(retryIndex) || 0));
  const delayMs = computeRetryDelay(idx, p, error && error.retryAfterMs);
  const status = Number(error && (error.status || error.statusCode));
  const info = {
    attempt: idx + 2,
    retry: idx + 1,
    maxAttempts: Number.isFinite(Number(maxAttempts)) && Number(maxAttempts) > 0 ? Math.round(Number(maxAttempts)) : p.maxRetries + 1,
    maxRetries: p.maxRetries,
    delayMs,
    status: Number.isFinite(status) && status > 0 ? status : null,
    reason: describeRetryReason(error),
    error,
  };
  if (typeof onRetry === 'function') {
    try { onRetry(info); } catch { /* уведомление не должно ломать повтор */ }
  }
  await sleep(delayMs, signal);
  return info;
}

/** Выполнить операцию с повторами для временных ошибок; AbortError не повторяется. */
async function withRetries(fn, { signal = null, policy = null, onRetry = null } = {}) {
  const p = normalizeRetryPolicy(policy || {});
  const maxAttempts = p.maxRetries + 1;
  let attempt = 0;
  while (true) {
    if (signal && signal.aborted) throw makeAbortError();
    try {
      return await fn(attempt);
    } catch (e) {
      if (isAbortError(e, signal)) throw e;
      const transient = isTransientError(e);
      try { if (e && typeof e === 'object') e.attempts = attempt + 1; } catch { /* */ }
      if (!transient || attempt >= p.maxRetries) {
        if (transient && e && typeof e === 'object') {
          try { e.retryExhausted = true; } catch { /* */ }
        }
        throw e;
      }
      await waitBeforeRetry(e, attempt, p, { signal, onRetry, maxAttempts });
      attempt++;
    }
  }
}

module.exports = {
  DEFAULT_RETRY,
  CONNECTION_RETRY,
  makeAbortError,
  isAbortError,
  isRetryableStatus,
  parseRetryAfter,
  normalizeRetryPolicy,
  resolveRetryPolicy,
  computeRetryDelay,
  isTransientError,
  describeRetryReason,
  formatRetryDelay,
  sleep,
  waitBeforeRetry,
  withRetries,
};
