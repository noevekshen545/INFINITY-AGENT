'use strict';
/**
 * Клиент OpenAI-совместимого API Hermes Agent (streaming SSE) для INFINITY-AGENT.
 * Понимает стандартные чанки chat.completions (content/reasoning_content/usage),
 * а также кастомные события Hermes: hermes.tool.progress, hermes.status, approval.request.
 * Подключение и временные HTTP-ошибки (408/425/429/5xx) повторяются с backoff.
 */
const { parseRetryAfter, resolveRetryPolicy, withRetries } = require('./retry');

function normalizeHermesUsage(u) {
  if (!u || typeof u !== 'object') return null;
  const pt = Number(u.prompt_tokens ?? u.input_tokens ?? 0);
  const ct = Number(u.completion_tokens ?? u.output_tokens ?? 0);
  const tt = Number(u.total_tokens ?? (pt + ct));
  if (!Number.isFinite(pt) && !Number.isFinite(ct)) return null;
  const out = {
    prompt_tokens: Number.isFinite(pt) ? Math.max(0, Math.round(pt)) : 0,
    completion_tokens: Number.isFinite(ct) ? Math.max(0, Math.round(ct)) : 0,
    total_tokens: Number.isFinite(tt) ? Math.max(0, Math.round(tt)) : 0,
  };
  return out;
}

function hermesApiErrorText(status, text) {
  const t = String(text || '').trim();
  try {
    const j = JSON.parse(t);
    const e = j && (j.error || j);
    if (e) {
      if (typeof e === 'string') return e.slice(0, 500);
      if (e.message) return String(e.message).slice(0, 500);
    }
  } catch { /* не JSON */ }
  return (t || `HTTP ${status}`).slice(0, 500);
}

/**
 * Отправить ход в Hermes API и стримить события.
 * Возвращает { content, reasoning, usage, finishReason, error, completionId, durationMs }.
 * Колбэки: onContent(text), onReasoning(text), onToolProgress(payload),
 *          onApproval(payload), onStatus(payload), onStart(meta).
 */
async function streamHermesCompletion({
  apiUrl, apiKey, messages, signal = undefined, fetchImpl = null,
  retry = undefined, onRetry = null,
  onContent = null, onReasoning = null, onToolProgress = null, onApproval = null, onStatus = null, onStart = null,
} = {}) {
  const base = String(apiUrl || '').replace(/\/+$/, '');
  if (!base) throw new Error('Не указан адрес Hermes API');
  if (!Array.isArray(messages) || !messages.length) throw new Error('Пустая история сообщений для Hermes');
  const doFetch = fetchImpl || ((...args) => fetch(...args));
  const policy = resolveRetryPolicy(null, retry || {});
  const t0 = Date.now();
  const res = await withRetries(async () => {
    const r = await doFetch(base + '/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream, application/json',
        Authorization: 'Bearer ' + String(apiKey || ''),
      },
      body: JSON.stringify({ model: 'hermes-agent', messages, stream: true }),
      signal,
    });
    if (!r.ok) {
      const text = await r.text().catch(() => '');
      const err = new Error('Hermes API ' + r.status + ': ' + hermesApiErrorText(r.status, text));
      err.status = r.status;
      const ra = parseRetryAfter(r.headers.get('retry-after'));
      if (ra !== null) err.retryAfterMs = ra;
      throw err;
    }
    return r;
  }, { signal, policy, onRetry });
  const ctype = String(res.headers.get('content-type') || '').toLowerCase();
  let completionId = '';
  let content = '';
  let reasoning = '';
  let usage = null;
  let finishReason = null;
  let errorMessage = '';
  let hermesInfo = null;
  let tokenEvents = 0;
  let firstTokenAt = 0;
  let lastTokenAt = 0;
  const emitContent = (txt) => {
    if (!txt) return;
    const now = Date.now();
    if (!firstTokenAt) firstTokenAt = now;
    lastTokenAt = now;
    tokenEvents++;
    content += txt;
    if (onContent) { try { onContent(txt); } catch { /* */ } }
  };
  const emitReasoning = (txt) => {
    if (!txt) return;
    const now = Date.now();
    if (!firstTokenAt) firstTokenAt = now;
    lastTokenAt = now;
    tokenEvents++;
    reasoning += txt;
    if (onReasoning) { try { onReasoning(txt); } catch { /* */ } }
  };
  const handlePayload = (payload) => {
    if (!payload || typeof payload !== 'object') return;
    if (payload.id && !completionId) completionId = String(payload.id);
    if (payload.usage) {
      const u = normalizeHermesUsage(payload.usage);
      if (u) usage = u;
    }
    if (payload.hermes && typeof payload.hermes === 'object') hermesInfo = payload.hermes;
    if (payload.error) {
      const e = payload.error;
      errorMessage = String(typeof e === 'string' ? e : (e.message || JSON.stringify(e))).slice(0, 800);
    }
    const ch = Array.isArray(payload.choices) ? payload.choices[0] : null;
    if (!ch) return;
    const d = ch.delta || {};
    if (d.reasoning_content) emitReasoning(String(d.reasoning_content));
    if (d.reasoning && !d.reasoning_content) emitReasoning(String(d.reasoning));
    if (d.content) emitContent(String(d.content));
    if (ch.finish_reason) finishReason = String(ch.finish_reason);
  };

  if ((ctype.includes('application/json') && !ctype.includes('text/event-stream')) || !res.body) {
    const j = await res.json().catch(() => null);
    if (!j) throw new Error('Hermes API вернул некорректный JSON');
    if (j.error) throw new Error('Hermes API: ' + (typeof j.error === 'string' ? j.error : (j.error.message || JSON.stringify(j.error))).slice(0, 500));
    const msg = (j.choices && j.choices[0] && j.choices[0].message) || {};
    if (msg.reasoning_content) emitReasoning(String(msg.reasoning_content));
    if (msg.content) emitContent(String(msg.content));
    const u = normalizeHermesUsage(j.usage);
    if (u) usage = u;
    finishReason = (j.choices && j.choices[0] && j.choices[0].finish_reason) || 'stop';
    if (j.id) completionId = String(j.id);
    return buildResult();
  }

  function buildResult() {
    const tEnd = Date.now();
    let decodeMs = 0;
    if (firstTokenAt && lastTokenAt > firstTokenAt) decodeMs = lastTokenAt - firstTokenAt;
    return {
      content, reasoning, usage, finishReason: finishReason || 'stop', error: errorMessage || null,
      hermes: hermesInfo, completionId, durationMs: Math.max(1, tEnd - t0), decodeMs: Math.max(0, decodeMs), tokenEvents,
    };
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let eventName = '';
  let dataLines = [];
  let seenDone = false;

  const dispatch = (dataRaw, ev) => {
    const raw = String(dataRaw || '').trim();
    const evName = String(ev || '').trim();
    if (!raw) return;
    if (raw === '[DONE]') { seenDone = true; return; }
    if (evName !== 'hermes.tool.progress' && raw === ': keepalive') return;
    let payload;
    try { payload = JSON.parse(raw); } catch {
      // Некоторые события могут быть не JSON — пропускаем
      return;
    }
    if (evName === 'hermes.tool.progress') {
      if (onToolProgress) { try { onToolProgress(payload); } catch { /* */ } }
      return;
    }
    if (evName === 'hermes.status') {
      if (onStatus) { try { onStatus(payload); } catch { /* */ } }
      return;
    }
    if (evName === 'approval.request') {
      if (onApproval) { try { onApproval(payload); } catch { /* */ } }
      return;
    }
    handlePayload(payload);
  };

  const processEvent = () => {
    if (!dataLines.length) { eventName = ''; return; }
    const dataRaw = dataLines.join('\n');
    const ev = eventName;
    dataLines = [];
    eventName = '';
    dispatch(dataRaw, ev);
  };

  const handleLine = (line) => {
    const l = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (l === '') { processEvent(); return; }
    if (l.startsWith(':')) return; // комментарий/keepalive
    if (l.startsWith('event:')) { eventName = l.slice(6).trim(); return; }
    if (l.startsWith('data:')) {
      let d = l.slice(5);
      if (d.startsWith(' ')) d = d.slice(1);
      dataLines.push(d);
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      handleLine(line);
    }
  }
  buf += decoder.decode();
  if (buf) handleLine(buf);
  processEvent();

  if (!finishReason && !seenDone && !content && !reasoning) {
    throw new Error('Hermes API: поток завершился без ответа');
  }
  if (!finishReason) finishReason = errorMessage ? 'error' : 'stop';
  return buildResult();
}

module.exports = { streamHermesCompletion, normalizeHermesUsage };
