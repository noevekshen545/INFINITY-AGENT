'use strict';
/**
 * Клиентский SDK для мини-приложений INFINITY-AGENT.
 * Сервер автоматически подключает его к HTML мини-приложения (/miniapp-api/sdk.js)
 * и передаёт window.FERST_MINIAPP = { slug, profileId, token, apiBase }.
 *
 * Доступно в мини-приложении:
 *   await ferst.ask('вопрос')                 → строка ответа агента
 *   await ferst.agent.ask('вопрос', opts)     → { ok, text, model, usage, ms, sessionId }
 *   await ferst.agent.askStream('вопрос', { onDelta, onEvent, system, history, tools, signal })
 *   await ferst.agent.sendToChat({ message, sessionId?, title? })
 *   await ferst.agent.info()
 * opts.ask: { system?, history?: [{role:'user'|'assistant', content}], tools?: boolean }
 * opts.askStream: дополнительно onDelta(text, event), onReasoning, onNote, onEvent, signal.
 */
const MINIAPP_SDK = String.raw`(function () {
  'use strict';
  var cfg = (typeof window !== 'undefined' && window.FERST_MINIAPP) || {};
  var slug = String(cfg.slug || '');
  var profileId = String(cfg.profileId || '');
  var token = String(cfg.token || '');
  var apiBase = String(cfg.apiBase || '/miniapp-api').replace(/\/+$/, '');

  function headers(extra) {
    var h = { 'X-Ferst-Miniapp-Slug': slug, 'X-Ferst-Miniapp-Token': token };
    if (profileId) h['X-Ferst-Profile'] = profileId;
    if (extra) {
      for (var k in extra) {
        if (Object.prototype.hasOwnProperty.call(extra, k)) h[k] = extra[k];
      }
    }
    return h;
  }

  function parseJsonSafe(text) {
    try { return JSON.parse(text); } catch (e) { return null; }
  }

  async function readError(res) {
    var text = '';
    try { text = await res.text(); } catch (e) { /* */ }
    var j = parseJsonSafe(text);
    return (j && (j.error || j.message)) || String(text || '').slice(0, 300) || ('HTTP ' + res.status);
  }

  async function request(path, opts) {
    opts = opts || {};
    var url = apiBase + (String(path || '').startsWith('/') ? path : '/' + String(path || ''));
    var init = { method: opts.method || 'GET', headers: headers(opts.headers), cache: 'no-store' };
    if (opts.body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    if (opts.signal) init.signal = opts.signal;
    var res = await fetch(url, init);
    var text = await res.text();
    var j = parseJsonSafe(text);
    if (!res.ok || (j && j.ok === false)) throw new Error((j && (j.error || j.message)) || text.slice(0, 300) || ('HTTP ' + res.status));
    return j || {};
  }

  function buildAskBody(prompt, opts) {
    opts = opts || {};
    var body = { prompt: String(prompt === undefined || prompt === null ? '' : prompt) };
    if (opts.system) body.system = String(opts.system);
    if (Array.isArray(opts.history)) {
      body.history = opts.history.slice(-20).map(function (m) {
        return { role: m && m.role === 'assistant' ? 'assistant' : 'user', content: String((m && m.content) || '') };
      });
    }
    if (opts.tools === true) body.tools = true;
    return body;
  }

  async function info(opts) {
    opts = opts || {};
    return request('/info', { signal: opts.signal });
  }

  async function ask(prompt, opts) {
    opts = opts || {};
    var body = buildAskBody(prompt, opts);
    var res;
    try {
      res = await fetch(apiBase + '/ask', {
        method: 'POST',
        headers: headers({ 'Content-Type': 'application/json', 'Accept': 'application/json' }),
        body: JSON.stringify(body),
        signal: opts.signal,
      });
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
      throw new Error('Сетевая ошибка: ' + (e && e.message ? e.message : e));
    }
    if (!res.ok) throw new Error(await readError(res));
    var j = parseJsonSafe(await res.text());
    if (!j || j.ok === false) throw new Error((j && j.error) || 'Пустой ответ сервера');
    return j;
  }

  async function askStream(prompt, opts) {
    opts = opts || {};
    var body = buildAskBody(prompt, opts);
    body.stream = true;
    var res;
    try {
      res = await fetch(apiBase + '/ask', {
        method: 'POST',
        headers: headers({ 'Content-Type': 'application/json', 'Accept': 'text/event-stream' }),
        body: JSON.stringify(body),
        signal: opts.signal,
      });
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
      throw new Error('Сетевая ошибка: ' + (e && e.message ? e.message : e));
    }
    if (!res.ok) throw new Error(await readError(res));
    var ct = String(res.headers.get('content-type') || '');
    if (ct.indexOf('text/event-stream') === -1) {
      var jsonText = await res.text();
      var j = parseJsonSafe(jsonText);
      if (j && j.ok !== false) return j;
      throw new Error((j && j.error) || jsonText.slice(0, 300) || 'Неожиданный ответ сервера');
    }
    var accumulated = '';
    var result = null;
    var reportedError = null;
    function dispatch(frame) {
      var lines = String(frame || '').split(/\r?\n/);
      var data = [];
      for (var i = 0; i < lines.length; i++) {
        var line = lines[i];
        if (line.indexOf('data:') === 0) data.push(line.slice(5).replace(/^\s/, ''));
      }
      if (!data.length) return;
      var ev = parseJsonSafe(data.join('\n'));
      if (!ev) return;
      if (typeof opts.onEvent === 'function') { try { opts.onEvent(ev); } catch (e) { /* */ } }
      if (ev.type === 'delta') {
        var piece = String(ev.text || '');
        accumulated += piece;
        if (typeof opts.onDelta === 'function') { try { opts.onDelta(piece, ev); } catch (e) { /* */ } }
      } else if (ev.type === 'reasoning') {
        if (typeof opts.onReasoning === 'function') { try { opts.onReasoning(String(ev.text || ''), ev); } catch (e) { /* */ } }
      } else if (ev.type === 'note') {
        if (typeof opts.onNote === 'function') { try { opts.onNote(String(ev.text || ''), ev); } catch (e) { /* */ } }
      } else if (ev.type === 'error') {
        reportedError = new Error(String(ev.error || 'Ошибка агента'));
      } else if (ev.type === 'done') {
        result = {
          ok: true,
          text: String(ev.text !== undefined && ev.text !== null ? ev.text : accumulated),
          model: ev.model || null,
          usage: ev.usage || null,
          ms: Number(ev.ms) || 0,
          sessionId: ev.sessionId || null,
        };
      }
    }
    if (res.body && typeof res.body.getReader === 'function') {
      var reader = res.body.getReader();
      var decoder = new TextDecoder();
      var buffer = '';
      try {
        while (true) {
          var chunk = await reader.read();
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true }).replace(/\r\n/g, '\n');
          var idx;
          while ((idx = buffer.indexOf('\n\n')) >= 0) {
            var frame = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            dispatch(frame);
            if (reportedError) throw reportedError;
          }
        }
        if (buffer.trim()) { dispatch(buffer); if (reportedError) throw reportedError; }
      } finally {
        try { reader.releaseLock(); } catch (e) { /* */ }
      }
    } else {
      var whole = await res.text();
      var frames = whole.replace(/\r\n/g, '\n').split('\n\n');
      for (var fi = 0; fi < frames.length; fi++) {
        dispatch(frames[fi]);
        if (reportedError) throw reportedError;
      }
    }
    if (reportedError) throw reportedError;
    if (result) return result;
    if (accumulated) return { ok: true, text: accumulated, model: null, usage: null, ms: 0, sessionId: null };
    throw new Error('Поток завершился без ответа агента');
  }

  async function sendToChat(input, opts) {
    opts = opts || {};
    var body = typeof input === 'string' ? { message: input } : (input && typeof input === 'object' ? input : {});
    if (!body.message) body.message = String(input || '');
    return request('/chat/send', { method: 'POST', body: body, signal: opts.signal });
  }

  var agent = {
    info: info,
    ask: ask,
    askStream: askStream,
    sendToChat: sendToChat,
    send: sendToChat,
  };
  var ferst = {
    version: '1.0',
    slug: slug,
    profileId: profileId,
    agent: agent,
    info: info,
    ask: function (prompt, opts) {
      return ask(prompt, opts).then(function (r) { return r && typeof r.text === 'string' ? r.text : ''; });
    },
    askStream: askStream,
    sendToChat: sendToChat,
    request: request,
  };
  if (typeof window !== 'undefined') {
    window.ferst = ferst;
    if (!window.FerstMiniApp) window.FerstMiniApp = ferst;
  }
})();`;

module.exports = { MINIAPP_SDK };
