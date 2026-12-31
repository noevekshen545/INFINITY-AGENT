'use strict';
/**
 * Клиент локального движка (OpenAI-совместимый API, Basalt и подобные).
 * Стриминг SSE, отдельные потоки reasoning_content и content, tool_calls.
 * Сетевые сбои и временные ошибки (408/425/429/5xx) повторяются с backoff;
 * если поток оборвался уже после первых токенов, частичный ответ возвращается
 * как interrupted — агент продолжает его без дублирования текста.
 */
const crypto = require('crypto');
const { safeJsonStringify, sanitizeSurrogates } = require('./textsafe');
const {
  isAbortError, isTransientError, describeRetryReason, parseRetryAfter, resolveRetryPolicy,
  computeRetryDelay, waitBeforeRetry, CONNECTION_RETRY,
} = require('./retry');

/** Нормализовать базовый URL OpenAI-совместимого API (без хвостового / и без /v1 — его добавим сами). */
function normalizeBaseUrl(url) {
  let u = String(url || '').trim().replace(/\/+$/, '');
  if (/\/v1$/i.test(u)) u = u.slice(0, -3);
  return u;
}

const ANTHROPIC_VERSION = '2023-06-01';

/**
 * Проверить значение HTTP-заголовка перед fetch: Node/undici требует ByteString (Latin-1).
 * Кириллица в API-ключе иначе даёт непонятную ошибку «Cannot convert argument to a ByteString».
 */
function headerValueSafe(label, value) {
  const s = String(value == null ? '' : value);
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 32 || code > 255) {
      const err = new Error(`${label} содержит недопустимый символ «${s[i]}» (код ${code}). Нужны только латинские буквы, цифры и ASCII-символы — проверьте значение в настройках модели.`);
      err.code = 'invalid_header';
      err.status = 400;
      err.nonRetryable = true;
      throw err;
    }
  }
  return s;
}

/** Endpoint нативного Anthropic Messages API (база, .../v1 или полный .../messages). */
function anthropicEndpoint(baseUrl) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (/\/messages$/i.test(base)) return base;
  if (/\/v1$/i.test(base)) return base + '/messages';
  return base + '/v1/messages';
}
/** Endpoint OpenAI Responses API (Codex/Responses): база, .../v1, .../codex или полный .../responses. */
function responsesEndpoint(baseUrl) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (/\/responses$/i.test(base)) return base;
  if (/\/v1$/i.test(base)) return base + '/responses';
  if (/\/codex$/i.test(base)) return base + '/responses';
  return base + '/v1/responses';
}
function stableCacheKey(prefix, messages, tools) {
  try {
    const sys = Array.isArray(messages) ? messages.filter((m) => m && (m.role === 'system' || m.role === 'developer')).map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content || ''))).join('\n') : '';
    const firstUser = Array.isArray(messages) ? messages.find((m) => m && m.role === 'user') : null;
    const u = firstUser ? (typeof firstUser.content === 'string' ? firstUser.content : JSON.stringify(firstUser.content || '')) : '';
    const tn = Array.isArray(tools) ? tools.map((t) => (t && t.function && t.function.name) || (t && t.name) || '').join(',') : '';
    return prefix + '-' + crypto.createHash('sha1').update(sys + '\n' + u.slice(0, 2000) + '\n' + tn).digest('hex').slice(0, 32);
  } catch { return prefix + '-default'; }
}
function flattenTextContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : String(content);
  return content.map((p) => {
    if (typeof p === 'string') return p;
    if (!p || typeof p !== 'object') return '';
    if (p.type === 'text' || p.type === 'input_text' || p.type === 'output_text') return String(p.text || '');
    if (p.type === 'image_url' || p.type === 'input_image') return '[изображение]';
    return String(p.text || p.content || '');
  }).filter(Boolean).join('\n');
}
function parseImageDataUrl(url) {
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(String(url || ''));
  if (!m) return null;
  return { mediaType: m[1] || 'image/png', data: m[2] };
}
/** Сообщения OpenAI-формата → Anthropic Messages API. */
function toAnthropicRequest({ messages, tools, maxTokens, temperature, promptCaching }) {
  const systemParts = [];
  const out = [];
  const pushMsg = (role, blocks) => {
    if (!blocks.length) return;
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: blocks });
  };
  const toolResults = [];
  const flushToolResults = () => {
    if (!toolResults.length) return;
    pushMsg('user', toolResults.splice(0));
  };
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || typeof m !== 'object') continue;
    if (m.role === 'system' || m.role === 'developer') {
      const txt = flattenTextContent(m.content);
      if (txt.trim()) systemParts.push(txt);
      continue;
    }
    if (m.role === 'tool') {
      const txt = flattenTextContent(m.content);
      const content = [{ type: 'text', text: txt || '(пусто)' }];
      toolResults.push({ type: 'tool_result', tool_use_id: String(m.tool_call_id || ''), content });
      continue;
    }
    flushToolResults();
    if (m.role === 'user') {
      const blocks = [];
      const c = m.content;
      if (Array.isArray(c)) {
        for (const p of c) {
          if (typeof p === 'string') { if (p.trim()) blocks.push({ type: 'text', text: p }); continue; }
          if (!p || typeof p !== 'object') continue;
          if (p.type === 'text') { if (p.text) blocks.push({ type: 'text', text: String(p.text) }); }
          else if (p.type === 'image_url') {
            const raw = p.image_url && (p.image_url.url || p.image_url);
            const data = parseImageDataUrl(raw);
            if (data) blocks.push({ type: 'image', source: { type: 'base64', media_type: data.mediaType, data: data.data } });
            else if (/^https?:\/\//i.test(String(raw || ''))) blocks.push({ type: 'image', source: { type: 'url', url: String(raw) } });
          }
        }
      } else {
        const txt = flattenTextContent(c);
        if (txt) blocks.push({ type: 'text', text: txt });
      }
      if (blocks.length) pushMsg('user', blocks);
      continue;
    }
    if (m.role === 'assistant') {
      const blocks = [];
      const txt = flattenTextContent(m.content);
      if (txt && txt.trim()) blocks.push({ type: 'text', text: txt });
      const calls = Array.isArray(m.tool_calls) ? m.tool_calls : [];
      for (let i = 0; i < calls.length; i++) {
        const tc = calls[i] || {};
        const fn = tc.function || {};
        let input = {};
        try { input = fn.arguments ? JSON.parse(fn.arguments) : {}; } catch { input = { raw: String(fn.arguments || '') }; }
        if (!input || typeof input !== 'object' || Array.isArray(input)) input = { value: input };
        blocks.push({ type: 'tool_use', id: String(tc.id || `toolu_${i}_${Date.now()}`).slice(0, 80), name: String(fn.name || 'tool'), input });
      }
      if (blocks.length) pushMsg('assistant', blocks);
    }
  }
  flushToolResults();
  let systemSystem = null;
  if (promptCaching) {
    // Anthropic prompt caching: до 4 контрольных точек (system, tools, последний блок пользователя).
    if (systemParts.length) {
      const blocks = systemParts.map((text) => ({ type: 'text', text }));
      blocks[blocks.length - 1].cache_control = { type: 'ephemeral' };
      systemSystem = blocks;
    }
    for (let i = out.length - 1; i >= 0; i--) {
      if (out[i].role === 'user' && Array.isArray(out[i].content) && out[i].content.length) {
        const lastBlock = out[i].content[out[i].content.length - 1];
        if (lastBlock && lastBlock.type === 'text') lastBlock.cache_control = { type: 'ephemeral' };
        break;
      }
    }
  }
  const req = {
    model: undefined, // заполняется вызывающим
    max_tokens: Math.max(256, Math.round(Number(maxTokens) || 8192)),
    messages: out,
    stream: true,
  };
  if (systemParts.length) req.system = systemSystem || systemParts.join('\n\n');
  if (typeof temperature === 'number') req.temperature = Math.max(0, Math.min(1, temperature));
  if (Array.isArray(tools) && tools.length) {
    const list = [];
    for (const t of tools) {
      const fn = t && t.function ? t.function : t;
      if (!fn || !fn.name) continue;
      list.push({ name: String(fn.name), description: String(fn.description || ''), input_schema: fn.parameters || { type: 'object', properties: {} } });
    }
    if (list.length) {
      if (promptCaching) list[list.length - 1].cache_control = { type: 'ephemeral' };
      req.tools = list;
    }
  }
  return req;
}
function anthropicUsage(u = {}) {
  const inp = Number(u.input_tokens) || 0;
  const out = Number(u.output_tokens) || 0;
  const cw = Number(u.cache_creation_input_tokens) || 0;
  const cr = Number(u.cache_read_input_tokens) || 0;
  return {
    prompt_tokens: inp + cw + cr,
    completion_tokens: out,
    total_tokens: inp + cw + cr + out,
    prompt_tokens_details: { cached_tokens: cr },
    cache_creation_input_tokens: cw,
    cache_read_input_tokens: cr,
    input_tokens: inp,
    output_tokens: out,
  };
}
function anthropicStopReason(sr) {
  if (sr === 'tool_use') return 'tool_calls';
  if (sr === 'max_tokens') return 'length';
  if (sr === 'end_turn' || sr === 'stop_sequence') return 'stop';
  return sr || null;
}
function fromAnthropicJson(j) {
  const blocks = Array.isArray(j && j.content) ? j.content : [];
  let content = '';
  let reasoning = '';
  const toolCalls = [];
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text') content += String(b.text || '');
    else if (b.type === 'thinking') reasoning += String(b.thinking || '');
    else if (b.type === 'tool_use') toolCalls.push({ id: String(b.id || ''), type: 'function', function: { name: String(b.name || ''), arguments: JSON.stringify(b.input && typeof b.input === 'object' ? b.input : {}) } });
  }
  return { content, reasoning, toolCalls, finishReason: anthropicStopReason(j && j.stop_reason), usage: anthropicUsage(j && j.usage) };
}
/** Сообщения OpenAI-формата → Responses API input + instructions. */
function toResponsesRequest({ messages, tools, maxTokens, temperature, model, effort, promptCaching }) {
  const instructions = [];
  const input = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || typeof m !== 'object') continue;
    if (m.role === 'system' || m.role === 'developer') {
      const txt = flattenTextContent(m.content);
      if (txt.trim()) instructions.push(txt);
      continue;
    }
    if (m.role === 'tool') {
      input.push({ type: 'function_call_output', call_id: String(m.tool_call_id || ''), output: flattenTextContent(m.content) || '(пусто)' });
      continue;
    }
    if (m.role === 'user') {
      const parts = [];
      const c = m.content;
      if (Array.isArray(c)) {
        for (const p of c) {
          if (typeof p === 'string') { if (p) parts.push({ type: 'input_text', text: p }); continue; }
          if (!p || typeof p !== 'object') continue;
          if (p.type === 'text') { if (p.text) parts.push({ type: 'input_text', text: String(p.text) }); }
          else if (p.type === 'image_url') {
            const raw = p.image_url && (p.image_url.url || p.image_url);
            if (raw) parts.push({ type: 'input_image', image_url: String(raw) });
          }
        }
      } else {
        const txt = flattenTextContent(c);
        if (txt) parts.push({ type: 'input_text', text: txt });
      }
      if (parts.length) input.push({ role: 'user', content: parts });
      continue;
    }
    if (m.role === 'assistant') {
      const txt = flattenTextContent(m.content);
      if (txt && txt.trim()) input.push({ role: 'assistant', content: [{ type: 'output_text', text: txt }] });
      const calls = Array.isArray(m.tool_calls) ? m.tool_calls : [];
      for (let i = 0; i < calls.length; i++) {
        const tc = calls[i] || {};
        const fn = tc.function || {};
        input.push({ type: 'function_call', call_id: String(tc.id || `call_${i}`), name: String(fn.name || 'tool'), arguments: String(fn.arguments || '{}') });
      }
    }
  }
  const req = {
    model: model || undefined,
    input,
    stream: true,
    max_output_tokens: Math.max(256, Math.round(Number(maxTokens) || 16384)),
    store: false,
  };
  if (instructions.length) req.instructions = instructions.join('\n\n');
  if (typeof temperature === 'number' && !/^(o[1-9]|gpt-5|.*codex)/i.test(String(model || ''))) req.temperature = temperature;
  if (Array.isArray(tools) && tools.length) {
    req.tools = tools.map((t) => {
      const fn = t && t.function ? t.function : t;
      return fn && fn.name ? { type: 'function', name: String(fn.name), description: String(fn.description || ''), parameters: fn.parameters || { type: 'object', properties: {} } } : null;
    }).filter(Boolean);
    if (req.tools.length) req.tool_choice = 'auto';
  }
  const eff = String(effort || '').toLowerCase();
  if (eff && eff !== 'none' && eff !== 'auto' && /^(o[1-9]|gpt-5|.*codex)/i.test(String(model || ''))) {
    const mapped = (eff === 'minimal' || eff === 'low') ? 'low' : (eff === 'medium' ? 'medium' : 'high');
    req.reasoning = { effort: mapped };
  }
  if (promptCaching) req.prompt_cache_key = stableCacheKey('ferst-resp', messages, tools);
  return req;
}
function responsesUsage(u = {}) {
  const inp = Number(u.input_tokens) || 0;
  const out = Number(u.output_tokens) || 0;
  const cached = Number(u.input_tokens_details && u.input_tokens_details.cached_tokens) || 0;
  const reasoning = Number(u.output_tokens_details && u.output_tokens_details.reasoning_tokens) || 0;
  return {
    prompt_tokens: inp, completion_tokens: out, total_tokens: Number(u.total_tokens) || inp + out,
    prompt_tokens_details: { cached_tokens: cached },
    completion_tokens_details: { reasoning_tokens: reasoning },
    input_tokens: inp, output_tokens: out,
  };
}
function fromResponsesJson(j) {
  let content = '';
  let reasoning = '';
  const toolCalls = [];
  for (const item of Array.isArray(j && j.output) ? j.output : []) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'message') {
      for (const part of Array.isArray(item.content) ? item.content : []) {
        if (part && (part.type === 'output_text' || part.type === 'text')) content += String(part.text || '');
      }
    } else if (item.type === 'function_call') {
      toolCalls.push({ id: String(item.call_id || item.id || ''), type: 'function', function: { name: String(item.name || ''), arguments: String(item.arguments || '{}') } });
    } else if (item.type === 'reasoning') {
      for (const part of Array.isArray(item.summary) ? item.summary : (Array.isArray(item.content) ? item.content : [])) {
        if (part && part.text) reasoning += String(part.text);
      }
    }
  }
  const status = j && j.status;
  const inc = j && j.incomplete_details && j.incomplete_details.reason;
  const finishReason = status === 'incomplete' ? (inc === 'content_filter' ? 'content_filter' : 'length') : 'stop';
  return { content, reasoning, toolCalls, finishReason, usage: responsesUsage(j && j.usage), incomplete: status === 'incomplete' };
}

function makeEngineHttpError(status, text, path = '', retryAfterHeader = null) {
  let msg;
  if (path) {
    msg = `Движок ${status} ${path}: ${String(text || '').slice(0, 300)}`;
  } else {
    msg = `Движок вернул HTTP ${status}`;
    try {
      const j = JSON.parse(text);
      if (j && j.error && j.error.message) msg += `: ${j.error.message}`;
      else if (text) msg += `: ${String(text).slice(0, 300)}`;
    } catch {
      if (text) msg += `: ${String(text).slice(0, 300)}`;
    }
  }
  const err = new Error(msg);
  err.status = status;
  err.bodySnippet = String(text || '').slice(0, 500);
  const ms = parseRetryAfter(retryAfterHeader);
  if (ms !== null) err.retryAfterMs = ms;
  return err;
}

/** Итоговая ошибка чата после всех попыток: понятный текст, статус и признак retryable для агента. */
/** Ошибка, пришедшая внутри JSON/SSE-ответа движка (иногда с HTTP 200). */
function makePayloadError(rawError) {
  const em = typeof rawError === 'string' ? rawError : (rawError && (rawError.message || JSON.stringify(rawError)) || 'неизвестная ошибка');
  const err = new Error('Ошибка движка: ' + String(em).slice(0, 500));
  if (rawError && typeof rawError === 'object') {
    const st = Number(rawError.status || rawError.status_code || rawError.code);
    if (Number.isFinite(st) && st >= 400 && st <= 599) err.status = st;
  }
  if (/rate.?limit|too many requests|overloaded|temporar|timeout|try again|unavailable|429|500|502|503|504/i.test(String(em))) {
    err.retryable = true;
  }
  return err;
}

function finalizeChatFailure(err, attempts) {
  const n = Math.max(1, Number(attempts) || 1);
  if (!err || typeof err !== 'object') {
    return new Error(`Не удалось выполнить запрос к движку (попыток: ${n}): ${String(err)}`);
  }
  if (isAbortError(err)) return err;
  const status = Number(err.status);
  if (Number.isFinite(status) && status > 0) {
    if (n > 1 && !/после \d+ попыт/.test(err.message || '')) err.message = `${err.message} (после ${n} попыток)`;
    err.attempts = n;
    return err;
  }
  if (isTransientError(err)) {
    const wrapped = new Error(`Не удалось связаться с движком: ${describeRetryReason(err)} (попыток: ${n})`);
    wrapped.cause = err;
    wrapped.attempts = n;
    wrapped.retryable = true;
    wrapped.retryExhausted = true;
    if (err.code) wrapped.code = err.code;
    return wrapped;
  }
  err.attempts = n;
  return err;
}

function cancelReader(reader) {
  if (!reader || typeof reader.cancel !== 'function') return;
  try {
    const p = reader.cancel();
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch { /* поток уже закрыт */ }
}

class Engine {
  constructor({ baseUrl = 'http://localhost:8080', model = null, reasoningEffort = null, apiKey = '', contextLengthHint = null, retry = null, protocol = 'openai', promptCaching = false } = {}) {
    this.baseUrl = normalizeBaseUrl(baseUrl) || 'http://localhost:8080';
    this.model = model;
    this.reasoningEffort = reasoningEffort; // low | high | xhigh | none | auto
    this.apiKey = apiKey || '';             // Bearer-токен / x-api-key для движка (необязательно)
    this.protocol = ['openai', 'anthropic', 'responses'].includes(String(protocol || '').toLowerCase()) ? String(protocol).toLowerCase() : 'openai';
    this.promptCaching = promptCaching === true; // кэширование промпта (Anthropic cache_control / prompt_cache_key OpenAI)
    this.contextLength = null;              // окно контекста модели (из /v1/models или сохранённой подсказки)
    const hint = Number(contextLengthHint);
    this.contextLengthHint = Number.isFinite(hint) && hint > 0 ? Math.round(hint) : null; // напр. из конфигурации OpenCode
    this.retryPolicy = resolveRetryPolicy(null, retry || {});
    this._fallbackSessionId = crypto.randomBytes(8).toString('hex');
  }

  _authHeaders() {
    if (this.protocol === 'anthropic') return {};
    return this.apiKey ? { Authorization: `Bearer ${headerValueSafe('API-ключ', this.apiKey)}` } : {};
  }
  _anthropicHeaders(extra = {}) {
    const h = { 'anthropic-version': ANTHROPIC_VERSION, ...extra };
    if (this.apiKey) h['x-api-key'] = headerValueSafe('API-ключ', this.apiKey);
    return h;
  }

  /** Доп. заголовки для OpenCode Go/Console: обязательный x-opencode-session и User-Agent клиента. */
  _extraHeaders(sessionId = undefined) {
    const h = {};
    if (/^https?:\/\/opencode\.ai\/inference\//i.test(this.baseUrl || '')) {
      const sid = String(sessionId || '').trim().replace(/[^\w.-]/g, '').slice(0, 80) || this._fallbackSessionId;
      h['User-Agent'] = 'infinity-agent/1.9.0';
      h['x-opencode-session'] = 'ferst-' + sid;
    }
    return h;
  }

  async _request(path, options = {}) {
    const { sessionId = undefined, retry = undefined, onRetry = null, signal = undefined, ...fetchOpts } = options;
    const policy = resolveRetryPolicy(this.retryPolicy, retry);
    const maxAttempts = policy.maxRetries + 1;
    let attempt = 0;
    while (true) {
      if (signal && signal.aborted) {
        const ae = new Error('Aborted'); ae.name = 'AbortError'; throw ae;
      }
      try {
        const res = await fetch(this.baseUrl + path, {
          ...fetchOpts,
          ...(signal ? { signal } : {}),
          headers: { 'Content-Type': 'application/json', ...this._authHeaders(), ...this._extraHeaders(sessionId), ...(fetchOpts.headers || {}) },
        });
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          throw makeEngineHttpError(res.status, text, path, res.headers.get('retry-after'));
        }
        return res;
      } catch (e) {
        if (isAbortError(e, signal)) throw e;
        const transient = isTransientError(e);
        try { if (e && typeof e === 'object') e.attempts = attempt + 1; } catch { /* */ }
        if (!transient || attempt >= policy.maxRetries) {
          if (transient && e && typeof e === 'object') {
            try { e.retryExhausted = true; } catch { /* */ }
          }
          throw e;
        }
        await waitBeforeRetry(e, attempt, policy, { signal, onRetry, maxAttempts });
        attempt++;
      }
    }
  }

  /** Список моделей: /v1/models → [{id, context_length}] (для Anthropic — /v1/models с x-api-key). */
  async listModels(options = {}) {
    if (this.protocol === 'anthropic') {
      const { headers = {}, ...rest } = options || {};
      const res = await this._request('/v1/models', { ...rest, headers: this._anthropicHeaders(headers) });
      const data = await res.json();
      const arr = Array.isArray(data && data.data) ? data.data : (Array.isArray(data && data.models) ? data.models : []);
      return arr.map((m) => ({ id: m.id || m.name, context_length: m.context_length || null })).filter((m) => m.id);
    }
    const res = await this._request('/v1/models', options);
    const data = await res.json();
    const arr = data.data || data.models || [];
    return arr
      .map((m) => ({
        id: m.id || m.name,
        context_length: m.context_length || (m.meta && m.meta.n_ctx) || null,
      }))
      .filter((m) => m.id);
  }

  /** Автовыбор модели, если не задана. */
  async ensureModel() {
    if (this.model) return this.model;
    try {
      const models = await this.listModels();
      this.model = (models[0] && models[0].id) || (this.protocol === 'anthropic' ? 'claude-sonnet-4-5' : (this.protocol === 'responses' ? 'gpt-5-codex' : 'qwen4'));
      if (models[0] && models[0].context_length) this.contextLength = models[0].context_length;
    } catch {
      this.model = this.protocol === 'anthropic' ? 'claude-sonnet-4-5' : (this.protocol === 'responses' ? 'gpt-5-codex' : 'qwen4');
    }
    return this.model;
  }

  /** Нативный Anthropic Messages API (поток SSE events: content_block_delta и др.). */
  async _chatAnthropic({ messages, tools = null, signal, onDelta, temperature = 0.7, maxTokens = 32768, sessionId = undefined, retry = undefined, onRetry = null }) {
    await this.ensureModel();
    const reqBody = toAnthropicRequest({ messages, tools, maxTokens, temperature, promptCaching: this.promptCaching });
    reqBody.model = this.model;
    const url = anthropicEndpoint(this.baseUrl);
    const payload = safeJsonStringify(reqBody);
    const policy = resolveRetryPolicy(this.retryPolicy, retry);
    const maxAttempts = policy.maxRetries + 1;
    const tStart = performance.now();
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...this._anthropicHeaders() }, body: payload, signal });
      } catch (e) {
        if (isAbortError(e, signal)) throw e;
        if (isTransientError(e) && attempt < policy.maxRetries) { await waitBeforeRetry(e, attempt, policy, { signal, onRetry, maxAttempts }); continue; }
        throw finalizeChatFailure(e, attempt + 1);
      }
      const tHeaders = performance.now();
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        const e = makeEngineHttpError(res.status, text, '', res.headers.get('retry-after'));
        if (isTransientError(e) && attempt < policy.maxRetries) { await waitBeforeRetry(e, attempt, policy, { signal, onRetry, maxAttempts }); continue; }
        throw finalizeChatFailure(e, attempt + 1);
      }
      const ctype = String(res.headers.get('content-type') || '').toLowerCase();
      if (ctype.includes('application/json') && !ctype.includes('text/event-stream')) {
        const j = await res.json().catch(() => null);
        if (!j) throw new Error('Anthropic вернул некорректный JSON');
        if (j.error) throw finalizeChatFailure(makePayloadError(j.error), attempt + 1);
        const parsed = fromAnthropicJson(j);
        const tEnd = performance.now();
        return {
          content: sanitizeSurrogates(parsed.content), reasoning: sanitizeSurrogates(parsed.reasoning),
          tool_calls: parsed.toolCalls.map((tc) => ({ ...tc, function: { name: sanitizeSurrogates(tc.function.name), arguments: sanitizeSurrogates(tc.function.arguments) } })),
          finish_reason: parsed.finishReason, usage: parsed.usage,
          timing: { requestMs: Math.round(tHeaders - tStart), firstTokenMs: null, decodeMs: Math.max(1, Math.round(tEnd - tHeaders)), totalMs: Math.round(tEnd - tStart), tokenChunks: 0 },
          incomplete: false, interrupted: false,
        };
      }
      const blocks = [];
      const usageState = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
      let finishReason = null;
      let sawDone = false;
      let firstTokenAt = 0, lastTokenAt = 0, tokenChunks = 0;
      const markDelta = () => { const now = performance.now(); if (!firstTokenAt) firstTokenAt = now; lastTokenAt = now; tokenChunks++; };
      const handleData = (d) => {
        if (!d || typeof d !== 'object') return;
        const t = d.type;
        if (t === 'error') throw makePayloadError(d.error || d);
        if (t === 'message_start') {
          const u = (d.message && d.message.usage) || d.usage || {};
          for (const k of ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']) if (u[k] != null) usageState[k] = Number(u[k]) || 0;
          return;
        }
        if (t === 'content_block_start') {
          const cb = d.content_block || {};
          if (cb.type === 'tool_use') blocks[d.index] = { type: 'tool_use', id: String(cb.id || ''), name: String(cb.name || ''), args: '', input: cb.input && typeof cb.input === 'object' && Object.keys(cb.input).length ? cb.input : null };
          else if (cb.type === 'thinking' || cb.type === 'redacted_thinking') blocks[d.index] = { type: 'thinking', text: String(cb.thinking || '') };
          else blocks[d.index] = { type: 'text', text: String(cb.text || '') };
          return;
        }
        if (t === 'content_block_delta') {
          const b = blocks[d.index] || (blocks[d.index] = { type: 'text', text: '' });
          const dl = d.delta || {};
          if (dl.type === 'text_delta') {
            const text = String(dl.text || ''); b.text = (b.text || '') + text; markDelta();
            if (text && onDelta) onDelta({ type: 'content', text });
          } else if (dl.type === 'thinking_delta') {
            const text = String(dl.thinking || ''); b.text = (b.text || '') + text; markDelta();
            if (text && onDelta) onDelta({ type: 'reasoning', text });
          } else if (dl.type === 'input_json_delta') {
            b.args = (b.args || '') + String(dl.partial_json || ''); markDelta();
          }
          return;
        }
        if (t === 'content_block_stop') return;
        if (t === 'message_delta') {
          if (d.usage) for (const k of ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']) if (d.usage[k] != null) usageState[k] = Number(d.usage[k]) || 0;
          if (d.delta && d.delta.stop_reason) finishReason = d.delta.stop_reason;
          return;
        }
        if (t === 'message_stop') { sawDone = true; return; }
      };
      let reader = null;
      let streamErr = null;
      try {
        if (!res.body || typeof res.body.getReader !== 'function') { const ne = new Error('Anthropic вернул пустой поток'); ne.retryable = true; throw ne; }
        reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        const processLine = (line) => {
          const s = String(line || '').trim();
          if (!s.startsWith('data:')) return;
          const ps = s.slice(5).trim();
          if (!ps || ps === '[DONE]') return;
          let d; try { d = JSON.parse(ps); } catch { return; }
          handleData(d);
        };
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let nl;
          while ((nl = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, nl); buf = buf.slice(nl + 1); processLine(line); }
        }
        buf += dec.decode();
        if (buf.trim()) processLine(buf);
      } catch (e) {
        if (isAbortError(e, signal)) { cancelReader(reader); throw e; }
        const hasOutput = blocks.some((b) => b && ((b.text && b.text.length) || (b.args && b.args.length)));
        if (!hasOutput) {
          if (isTransientError(e) && attempt < policy.maxRetries) { cancelReader(reader); await waitBeforeRetry(e, attempt, policy, { signal, onRetry, maxAttempts }); continue; }
          throw finalizeChatFailure(e, attempt + 1);
        }
        if (!isTransientError(e)) throw finalizeChatFailure(e, attempt + 1);
        streamErr = e; cancelReader(reader);
      }
      let content = '', reasoning = '';
      const toolCalls = [];
      for (let i = 0; i < blocks.length; i++) {
        const b = blocks[i];
        if (!b) continue;
        if (b.type === 'text') content += b.text || '';
        else if (b.type === 'thinking') reasoning += b.text || '';
        else if (b.type === 'tool_use') {
          let args = b.args || '';
          if (!args && b.input && typeof b.input === 'object') args = JSON.stringify(b.input);
          toolCalls.push({ id: b.id || `toolu_${i}_${Math.random().toString(36).slice(2, 10)}`, type: 'function', function: { name: sanitizeSurrogates(b.name), arguments: sanitizeSurrogates(args || '{}') } });
        }
      }
      const tEnd = performance.now();
      let decodeMs = tokenChunks >= 2 && firstTokenAt && lastTokenAt > firstTokenAt ? lastTokenAt - firstTokenAt : tEnd - tHeaders;
      if (!Number.isFinite(decodeMs) || decodeMs < 1) decodeMs = Math.max(1, tEnd - tStart);
      const interrupted = !!streamErr;
      const calls = interrupted ? [] : toolCalls;
      const incomplete = interrupted || (!finishReason && !sawDone && (content.length > 0 || reasoning.length > 0 || calls.length > 0));
      const out = {
        content: sanitizeSurrogates(content), reasoning: sanitizeSurrogates(reasoning), tool_calls: calls,
        finish_reason: anthropicStopReason(finishReason), usage: anthropicUsage(usageState),
        timing: { requestMs: Math.round(tHeaders - tStart), firstTokenMs: firstTokenAt ? Math.round(firstTokenAt - tStart) : null, decodeMs: Math.round(decodeMs), totalMs: Math.round(tEnd - tStart), tokenChunks },
        incomplete, interrupted, protocol: 'anthropic',
      };
      if (interrupted) out.interrupt_reason = describeRetryReason(streamErr);
      return out;
    }
  }

  /** OpenAI Responses API / Codex protocol (input items, function_call, output_text, reasoning). */
  async _chatResponses({ messages, tools = null, signal, onDelta, temperature = 0.7, maxTokens = 32768, reasoningEffort = undefined, sessionId = undefined, retry = undefined, onRetry = null }) {
    await this.ensureModel();
    const eff = reasoningEffort !== undefined ? reasoningEffort : this.reasoningEffort;
    const reqBody = toResponsesRequest({ messages, tools, maxTokens, temperature, model: this.model, effort: eff, promptCaching: this.promptCaching });
    const url = responsesEndpoint(this.baseUrl);
    const payload = safeJsonStringify(reqBody);
    const policy = resolveRetryPolicy(this.retryPolicy, retry);
    const maxAttempts = policy.maxRetries + 1;
    const tStart = performance.now();
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...this._authHeaders(), ...this._extraHeaders(sessionId) }, body: payload, signal });
      } catch (e) {
        if (isAbortError(e, signal)) throw e;
        if (isTransientError(e) && attempt < policy.maxRetries) { await waitBeforeRetry(e, attempt, policy, { signal, onRetry, maxAttempts }); continue; }
        throw finalizeChatFailure(e, attempt + 1);
      }
      const tHeaders = performance.now();
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        const e = makeEngineHttpError(res.status, text, '', res.headers.get('retry-after'));
        if (isTransientError(e) && attempt < policy.maxRetries) { await waitBeforeRetry(e, attempt, policy, { signal, onRetry, maxAttempts }); continue; }
        throw finalizeChatFailure(e, attempt + 1);
      }
      const ctype = String(res.headers.get('content-type') || '').toLowerCase();
      if (ctype.includes('application/json') && !ctype.includes('text/event-stream')) {
        const j = await res.json().catch(() => null);
        if (!j) throw new Error('Responses API вернул некорректный JSON');
        if (j.error) throw finalizeChatFailure(makePayloadError(j.error), attempt + 1);
        const parsed = fromResponsesJson(j);
        const tEnd = performance.now();
        return {
          content: sanitizeSurrogates(parsed.content), reasoning: sanitizeSurrogates(parsed.reasoning),
          tool_calls: parsed.toolCalls.map((tc) => ({ ...tc, function: { name: sanitizeSurrogates(tc.function.name), arguments: sanitizeSurrogates(tc.function.arguments) } })),
          finish_reason: parsed.finishReason, usage: parsed.usage,
          timing: { requestMs: Math.round(tHeaders - tStart), firstTokenMs: null, decodeMs: Math.max(1, Math.round(tEnd - tHeaders)), totalMs: Math.round(tEnd - tStart), tokenChunks: 0 },
          incomplete: !!parsed.incomplete, interrupted: false, protocol: 'responses',
        };
      }
      let content = '', reasoning = '';
      let usage = null, finishReason = null, sawDone = false, incomplete = false;
      const items = new Map();
      let firstTokenAt = 0, lastTokenAt = 0, tokenChunks = 0;
      const itemKey = (d) => String((d && (d.item_id || (d.item && d.item.id) || (d.output_index != null ? 'idx:' + d.output_index : ''))) || '');
      const markDelta = () => { const now = performance.now(); if (!firstTokenAt) firstTokenAt = now; lastTokenAt = now; tokenChunks++; };
      const getItem = (d, create = true) => {
        const key = itemKey(d);
        if (!key) return null;
        let it = items.get(key);
        if (!it && create) { it = { type: 'function_call', id: key, call_id: key, name: '', args: '' }; items.set(key, it); }
        return it || null;
      };
      const handleData = (d) => {
        if (!d || typeof d !== 'object') return;
        const t = d.type;
        if (t === 'error') throw makePayloadError(d.error || d);
        if (t === 'response.output_item.added') {
          const item = d.item || {};
          const key = itemKey(d);
          if (!key) return;
          if (item.type === 'function_call') items.set(key, { type: 'function_call', id: String(item.id || key), call_id: String(item.call_id || item.id || key), name: String(item.name || ''), args: String(item.arguments || '') });
          else items.set(key, { type: item.type || 'message', id: String(item.id || key) });
          return;
        }
        if (t === 'response.output_text.delta') {
          const txt = String(d.delta || ''); if (!txt) return; content += txt; markDelta(); if (onDelta) onDelta({ type: 'content', text: txt }); return;
        }
        if (t === 'response.refusal.delta') return;
        if (t === 'response.reasoning_summary_text.delta' || t === 'response.reasoning_text.delta' || t === 'response.reasoning.delta') {
          const txt = String(d.delta || ''); if (!txt) return; reasoning += txt; markDelta(); if (onDelta) onDelta({ type: 'reasoning', text: txt }); return;
        }
        if (t === 'response.function_call_arguments.delta') {
          const it = getItem(d);
          if (it) it.args += String(d.delta || '');
          markDelta(); return;
        }
        if (t === 'response.function_call_arguments.done') {
          const it = getItem(d); if (it && d.arguments != null) it.args = String(d.arguments); return;
        }
        if (t === 'response.output_item.done') {
          const item = d.item || {};
          const key = itemKey(d) || String(item.id || '');
          if (!key) return;
          if (item.type === 'function_call') {
            const ex = items.get(key) || { type: 'function_call' };
            items.set(key, { ...ex, type: 'function_call', id: String(item.id || key), call_id: String(item.call_id || item.id || key), name: String(item.name || ex.name || ''), args: String(item.arguments != null ? item.arguments : (ex.args || '')) });
          }
          return;
        }
        if (t === 'response.completed' || t === 'response.incomplete') {
          const r = d.response || {};
          if (r.usage) usage = r.usage;
          if (t === 'response.incomplete') {
            incomplete = true;
            const reason = r.incomplete_details && r.incomplete_details.reason;
            finishReason = reason === 'content_filter' ? 'content_filter' : 'length';
          } else {
            finishReason = 'stop';
            sawDone = true;
            if (!content && !items.size && Array.isArray(r.output)) {
              const parsed = fromResponsesJson(r);
              if (parsed.content) content += parsed.content;
              if (parsed.reasoning) reasoning += parsed.reasoning;
              for (let i = 0; i < parsed.toolCalls.length; i++) { const tc = parsed.toolCalls[i]; items.set('final:' + i, { type: 'function_call', id: tc.id, call_id: tc.id, name: tc.function.name, args: tc.function.arguments }); }
            }
          }
          if (r.output && Array.isArray(r.output) && items.size) {
            for (const item of r.output) {
              if (item && item.type === 'function_call') {
                const key = String(item.id || item.call_id || '');
                const ex = items.get(key) || items.get('idx:' + (item.output_index ?? '')) || null;
                if (ex && item.arguments && !ex.args) ex.args = String(item.arguments);
              }
            }
          }
          return;
        }
        if (t === 'response.failed') {
          const r = d.response || {};
          throw makePayloadError(r.error || d.error || 'response.failed');
        }
      };
      let reader = null;
      let streamErr = null;
      try {
        if (!res.body || typeof res.body.getReader !== 'function') { const ne = new Error('Responses API вернул пустой поток'); ne.retryable = true; throw ne; }
        reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        const processLine = (line) => {
          const s = String(line || '').trim();
          if (!s.startsWith('data:')) return;
          const ps = s.slice(5).trim();
          if (!ps || ps === '[DONE]') { return; }
          let d; try { d = JSON.parse(ps); } catch { return; }
          handleData(d);
        };
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let nl;
          while ((nl = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, nl); buf = buf.slice(nl + 1); processLine(line); }
        }
        buf += dec.decode();
        if (buf.trim()) processLine(buf);
      } catch (e) {
        if (isAbortError(e, signal)) { cancelReader(reader); throw e; }
        const hasOutput = content.length > 0 || reasoning.length > 0 || [...items.values()].some((it) => it && it.type === 'function_call' && (it.args || '').length);
        if (!hasOutput) {
          if (isTransientError(e) && attempt < policy.maxRetries) { cancelReader(reader); await waitBeforeRetry(e, attempt, policy, { signal, onRetry, maxAttempts }); continue; }
          throw finalizeChatFailure(e, attempt + 1);
        }
        if (!isTransientError(e)) throw finalizeChatFailure(e, attempt + 1);
        streamErr = e; cancelReader(reader);
      }
      const toolCalls = [];
      for (const it of items.values()) {
        if (!it || it.type !== 'function_call') continue;
        toolCalls.push({ id: it.call_id || it.id, type: 'function', function: { name: sanitizeSurrogates(it.name || ''), arguments: sanitizeSurrogates(it.args || '{}') } });
      }
      const tEnd = performance.now();
      let decodeMs = tokenChunks >= 2 && firstTokenAt && lastTokenAt > firstTokenAt ? lastTokenAt - firstTokenAt : tEnd - tHeaders;
      if (!Number.isFinite(decodeMs) || decodeMs < 1) decodeMs = Math.max(1, tEnd - tStart);
      const interrupted = !!streamErr;
      const calls = interrupted ? [] : toolCalls;
      const isIncomplete = incomplete || interrupted || (!finishReason && !sawDone && (content.length > 0 || reasoning.length > 0 || calls.length > 0));
      const out = {
        content: sanitizeSurrogates(content), reasoning: sanitizeSurrogates(reasoning), tool_calls: calls,
        finish_reason: interrupted ? null : (finishReason || (sawDone ? 'stop' : null)), usage: responsesUsage(usage || {}),
        timing: { requestMs: Math.round(tHeaders - tStart), firstTokenMs: firstTokenAt ? Math.round(firstTokenAt - tStart) : null, decodeMs: Math.round(decodeMs), totalMs: Math.round(tEnd - tStart), tokenChunks },
        incomplete: isIncomplete, interrupted, protocol: 'responses',
      };
      if (interrupted) out.interrupt_reason = describeRetryReason(streamErr);
      return out;
    }
  }

  /**
   * Стриминговый чат.
   * options: { messages, tools, signal, onDelta({type:'reasoning'|'content', text}), temperature,
   *            retry?: {maxRetries, baseDelayMs, maxDelayMs}, onRetry(info) }
   * Возвращает: { content, reasoning, tool_calls, finish_reason, usage, timing, incomplete, interrupted }
   */
  async chat({
    messages, tools = null, signal, onDelta, temperature = 0.7, maxTokens = 32768,
    reasoningEffort = undefined, sessionId = undefined, retry = undefined, onRetry = null,
  }) {
    if (this.protocol === 'anthropic') {
      return this._chatAnthropic({ messages, tools, signal, onDelta, temperature, maxTokens, sessionId, retry, onRetry });
    }
    if (this.protocol === 'responses') {
      return this._chatResponses({ messages, tools, signal, onDelta, temperature, maxTokens, reasoningEffort, sessionId, retry, onRetry });
    }
    await this.ensureModel();
    const body = {
      model: this.model,
      messages,
      stream: true,
      temperature,
      max_tokens: maxTokens,
    };
    // Кэширование промпта в OpenAI-совместимых API: стабильный ключ кэша для системного промпта/инструментов
    if (this.promptCaching) body.prompt_cache_key = stableCacheKey('ferst-chat', messages, tools);
    // отдельный вызов может переопределить усилие (напр. авторефлексия — 'low')
    const effort = reasoningEffort !== undefined ? reasoningEffort : this.reasoningEffort;
    if (effort && effort !== 'none' && effort !== 'auto') body.reasoning_effort = effort;
    if (tools && tools.length) {
      body.tools = tools;
      body.tool_choice = 'auto';
    }

    const policy = resolveRetryPolicy(this.retryPolicy, retry);
    const maxAttempts = policy.maxRetries + 1;
    // Одиночные суррогаты в messages/tools заменяются на U+FFFD: Python-движки не принимают их в UTF-8
    const payload = safeJsonStringify(body);
    const tStart = performance.now();

    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await fetch(this.baseUrl + '/v1/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...this._authHeaders(), ...this._extraHeaders(sessionId) },
          body: payload,
          signal,
        });
      } catch (e) {
        if (isAbortError(e, signal)) throw e;
        if (isTransientError(e) && attempt < policy.maxRetries) {
          await waitBeforeRetry(e, attempt, policy, { signal, onRetry, maxAttempts });
          continue;
        }
        throw finalizeChatFailure(e, attempt + 1);
      }
      const tHeaders = performance.now();

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        const e = makeEngineHttpError(res.status, text, '', res.headers.get('retry-after'));
        if (isTransientError(e) && attempt < policy.maxRetries) {
          await waitBeforeRetry(e, attempt, policy, { signal, onRetry, maxAttempts });
          continue;
        }
        throw finalizeChatFailure(e, attempt + 1);
      }

      const ctype = String(res.headers.get('content-type') || '').toLowerCase();
      // Некоторые локальные серверы игнорируют stream:true и отвечают обычным JSON — поддерживаем оба формата.
      if (ctype.includes('application/json') && !ctype.includes('text/event-stream')) {
        let j;
        try {
          j = await res.json();
        } catch (e) {
          if (isAbortError(e, signal)) throw e;
          if (isTransientError(e) && attempt < policy.maxRetries) {
            await waitBeforeRetry(e, attempt, policy, { signal, onRetry, maxAttempts });
            continue;
          }
          if (isTransientError(e)) throw finalizeChatFailure(e, attempt + 1);
          throw new Error('Движок вернул некорректный JSON');
        }
        if (!j) throw new Error('Движок вернул некорректный JSON');
        if (j.error) {
          const pe = makePayloadError(j.error);
          if (isTransientError(pe) && attempt < policy.maxRetries) {
            await waitBeforeRetry(pe, attempt, policy, { signal, onRetry, maxAttempts });
            continue;
          }
          throw finalizeChatFailure(pe, attempt + 1);
        }
        const ch = (j.choices && j.choices[0]) || {};
        const msg = ch.message || {};
        const calls = (Array.isArray(msg.tool_calls) ? msg.tool_calls : []).map((tc, i) => ({
          id: tc.id || `call_${i}_${Math.random().toString(36).slice(2, 10)}`,
          type: 'function',
          function: { name: (tc.function && tc.function.name) || '', arguments: (tc.function && tc.function.arguments) || '{}' },
        }));
        let rtext = String(msg.reasoning_content || msg.reasoning || '');
        let ctext = String(msg.content || '');
        if (!rtext && ctext.includes('<think>')) {
          const m = ctext.match(/<think>([\s\S]*?)<\/think>/);
          if (m) rtext = m[1].trim();
        }
        const tEnd = performance.now();
        // Одиночные суррогаты (обрыв эмодзи в ответе движка) не должны попадать в сессию и следующие запросы
        const cleanCalls = calls.map((tc) => ({
          ...tc,
          function: { name: sanitizeSurrogates(tc.function.name), arguments: sanitizeSurrogates(tc.function.arguments) },
        }));
        return {
          content: sanitizeSurrogates(ctext), reasoning: sanitizeSurrogates(rtext), tool_calls: cleanCalls,
          finish_reason: ch.finish_reason || null, usage: j.usage || null,
          timing: { requestMs: Math.round(tHeaders - tStart), firstTokenMs: null, decodeMs: Math.max(1, Math.round(tEnd - tHeaders)), totalMs: Math.round(tEnd - tStart), tokenChunks: 0 },
          incomplete: false, interrupted: false,
        };
      }

      let reader = null;
      const decoder = new TextDecoder();
      let buf = '';
      let content = '';
      let reasoning = '';
      let finishReason = null;
      let sawDone = false;
      let usage = null;
      const toolCalls = [];
      // Точные замеры для скорости генерации: время до первого токена и время декодирования
      // (от первого токена до последнего), отдельно для каждого вызова модели.
      let firstTokenAt = 0;
      let lastTokenAt = 0;
      let tokenChunks = 0;

      const handleLine = (rawLine) => {
        const line = String(rawLine || '').trim();
        if (!line.startsWith('data:')) return;
        const payloadLine = line.slice(5).trim();
        if (!payloadLine) return;
        if (payloadLine === '[DONE]') { sawDone = true; return; }

        let d;
        try { d = JSON.parse(payloadLine); } catch { return; }
        if (d && d.error) {
          throw makePayloadError(d.error);
        }
        if (d.usage) usage = d.usage;
        const choice = d.choices && d.choices[0];
        if (!choice) return;
        const delta = choice.delta || {};

        let gotTokenDelta = false;
        if (delta.reasoning_content) {
          reasoning += delta.reasoning_content;
          gotTokenDelta = true;
          if (onDelta) onDelta({ type: 'reasoning', text: delta.reasoning_content });
        }
        if (delta.content) {
          content += delta.content;
          gotTokenDelta = true;
          if (onDelta) onDelta({ type: 'content', text: delta.content });
        }
        if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) {
          gotTokenDelta = true;
          for (const tc of delta.tool_calls) {
            const i = typeof tc.index === 'number' ? tc.index : toolCalls.length;
            if (!toolCalls[i]) toolCalls[i] = { id: '', type: 'function', function: { name: '', arguments: '' } };
            if (tc.id) toolCalls[i].id = tc.id;
            if (tc.function) {
              if (tc.function.name) toolCalls[i].function.name += tc.function.name;
              if (tc.function.arguments) toolCalls[i].function.arguments += tc.function.arguments;
            }
          }
        }
        if (gotTokenDelta) {
          const now = performance.now();
          if (!firstTokenAt) firstTokenAt = now;
          lastTokenAt = now;
          tokenChunks++;
        }
        if (choice.finish_reason) finishReason = choice.finish_reason;
      };

      let streamErr = null;
      try {
        if (!res.body || typeof res.body.getReader !== 'function') {
          const ne = new Error('Движок вернул пустой поток');
          ne.retryable = true;
          throw ne;
        }
        reader = res.body.getReader();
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
        if (buf.trim()) handleLine(buf); // последняя строка могла прийти без \n
      } catch (e) {
        if (isAbortError(e, signal)) { cancelReader(reader); throw e; }
        const hasOutput = content.length > 0 || reasoning.length > 0;
        if (!hasOutput) {
          // До первых токенов повтор безопасен: в UI ещё ничего не отправлено.
          if (isTransientError(e) && attempt < policy.maxRetries) {
            cancelReader(reader);
            await waitBeforeRetry(e, attempt, policy, { signal, onRetry, maxAttempts });
            continue;
          }
          throw finalizeChatFailure(e, attempt + 1);
        }
        if (!isTransientError(e)) throw finalizeChatFailure(e, attempt + 1);
        // Часть ответа уже ушла в UI — не дублируем её повторным запросом:
        // возвращаем частичный результат с interrupted, агент продолжит с места обрыва.
        streamErr = e;
        cancelReader(reader);
      }

      // Фолбэк: некоторые шаблоны кладут размышления в content как  thinking...</think>
      if (!reasoning && content.includes('<think>')) {
        const m = content.match(/<think>([\s\S]*?)<\/think>/);
        if (m) reasoning = m[1].trim();
      }

      const interrupted = !!streamErr;
      // При обрыве потока недоверенные tool_calls отбрасываем: аргументы могли прийти не полностью.
      const calls = interrupted ? [] : toolCalls.filter(Boolean).map((tc) => ({
        id: tc.id || `call_${Math.random().toString(36).slice(2, 10)}`,
        type: 'function',
        function: { name: sanitizeSurrogates(tc.function.name), arguments: sanitizeSurrogates(tc.function.arguments || '{}') },
      }));
      // Поток оборвался до finish_reason и без [DONE], но что-то уже пришло — это обрыв, а не конец ответа.
      const incomplete = interrupted || (!finishReason && !sawDone && (content.length > 0 || reasoning.length > 0 || calls.length > 0));

      const tEnd = performance.now();
      // Время декодирования: от первого полученного токена до последнего.
      // Если сервер присылает всё одним пакетом (несколько токенов в одном чанке),
      // используем время от заголовков до конца ответа. Это честнее, чем делить на всё время хода.
      let decodeMs;
      if (tokenChunks >= 2 && firstTokenAt && lastTokenAt > firstTokenAt) {
        decodeMs = lastTokenAt - firstTokenAt;
      } else {
        decodeMs = tEnd - tHeaders;
      }
      if (!Number.isFinite(decodeMs) || decodeMs < 1) decodeMs = Math.max(1, tEnd - tStart);
      const timing = {
        requestMs: Math.round(tHeaders - tStart),
        firstTokenMs: firstTokenAt ? Math.round(firstTokenAt - tStart) : null,
        decodeMs: Math.round(decodeMs),
        totalMs: Math.round(tEnd - tStart),
        tokenChunks,
      };

      const result = {
        content: sanitizeSurrogates(content), reasoning: sanitizeSurrogates(reasoning), tool_calls: calls,
        finish_reason: finishReason, usage, timing, incomplete, interrupted,
      };
      if (interrupted) {
        result.interrupt_reason = describeRetryReason(streamErr);
      }
      return result;
    }
  }
}

/**
 * Запросить список моделей с несколькими попытками подключения.
 * Каждая попытка ограничена timeoutMs; общее время можно ограничить totalTimeoutMs (0 — без лимита).
 * Временные сбои (сеть, таймаут, 408/425/429/5xx) повторяются по политике retry (по умолчанию CONNECTION_RETRY).
 */
async function listModelsWithRetry(engine, options = {}) {
  const { timeoutMs = 8000, totalTimeoutMs = 0, retry = null, signal = null, onRetry = null } = options || {};
  const policy = resolveRetryPolicy(CONNECTION_RETRY, retry || {});
  const maxAttempts = policy.maxRetries + 1;
  const perAttemptMs = Math.max(250, Math.round(Number(timeoutMs) || 8000));
  const totalMs = Number(totalTimeoutMs) > 0 ? Math.round(Number(totalTimeoutMs)) : 0;
  const deadline = totalMs ? Date.now() + totalMs : Infinity;
  let lastErr = null;

  const finalize = (err, attempts) => {
    if (!err || typeof err !== 'object') return err;
    try { err.attempts = attempts; } catch { /* */ }
    if (isTransientError(err)) {
      try { err.retryExhausted = true; } catch { /* */ }
      if (attempts > 1 && !/попыт[ао]к/i.test(String(err.message || ''))) {
        try { err.message = `${err.message} (попыток: ${attempts})`; } catch { /* */ }
      }
    }
    return err;
  };

  for (let attempt = 0; ; attempt++) {
    if (signal && signal.aborted) { const ae = new Error('Aborted'); ae.name = 'AbortError'; throw ae; }
    if (attempt > 0 && Date.now() >= deadline) throw finalize(lastErr, attempt);
    const remaining = deadline === Infinity ? perAttemptMs : Math.max(250, Math.min(perAttemptMs, deadline - Date.now()));
    const ac = new AbortController();
    const onAbort = () => { try { ac.abort(); } catch { /* */ } };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => { try { ac.abort(); } catch { /* */ } }, remaining);
    try {
      return await engine.listModels({ retry: { maxRetries: 0 }, signal: ac.signal });
    } catch (e) {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (signal && signal.aborted) { const ae = new Error('Aborted'); ae.name = 'AbortError'; throw ae; }
      let err = e;
      if (ac.signal.aborted) {
        err = new Error(`таймаут ${Math.max(1, Math.round(remaining / 1000))} с — сервер не ответил`);
        err.name = 'TimeoutError';
        err.code = 'ETIMEDOUT';
      }
      lastErr = err;
      if (!err || typeof err !== 'object') err = new Error(String(err));
      try { err.attempts = attempt + 1; } catch { /* */ }
      if (isAbortError(err, signal)) throw err;
      const transient = isTransientError(err);
      const canRetry = transient && attempt < policy.maxRetries;
      if (!canRetry) throw finalize(err, attempt + 1);
      const delayMs = computeRetryDelay(attempt, policy, err.retryAfterMs);
      if (deadline !== Infinity && Date.now() + delayMs + 250 > deadline) throw finalize(err, attempt + 1);
      await waitBeforeRetry(err, attempt, policy, { signal, onRetry, maxAttempts });
      continue;
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }
}

module.exports = { Engine, normalizeBaseUrl, listModelsWithRetry, CONNECTION_RETRY };
