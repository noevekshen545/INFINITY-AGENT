'use strict';
/**
 * ACP (Agent Client Protocol) сервер INFINITY-AGENT для IDE (Zed, Neovim и др. ACP-клиенты).
 * JSON-RPC 2.0 поверх stdio (построчный) или встроенного транспорта.
 *
 * Методы: initialize, authenticate, session/new, session/load, session/prompt, session/cancel,
 * session/set_mode, session/set_model, terminal/output?; исходящие уведомления session/update
 * (agent_message_chunk, agent_thought_chunk, tool_call, tool_call_update, plan) и запрос
 * session/request_permission для подтверждений опасных инструментов.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { PLAN_MODE_TOOLS } = require('./plans');

const ACP_PROTOCOL_VERSION = 1;
const TOOL_KIND = {
  read_file: 'read', list_dir: 'read', search_files: 'search', grep: 'search', glob: 'search',
  web_search: 'search', fetch_url: 'fetch', http_request: 'fetch', recall: 'search', memory_search: 'search',
  write_file: 'edit', edit_file: 'edit', apply_patch: 'edit', create_file: 'edit', delete_file: 'delete',
  move_file: 'edit', lsp_rename: 'edit', lsp_format: 'edit', format_file: 'edit', lsp_hover: 'read',
  lsp_diagnostics: 'read', lsp_definition: 'read', lsp_references: 'read', lsp_symbols: 'read', code_diagnostics: 'read',
  run_command: 'execute', run_ps1: 'execute', run_background: 'execute', read_background: 'read', list_background: 'read',
  browser_navigate: 'fetch', browser_screenshot: 'fetch', view_image: 'read', pc_screenshot: 'read',
};
function toolKind(name) { return TOOL_KIND[name] || 'other'; }

function fileUriToPath(uri) {
  try {
    let s = decodeURIComponent(String(uri || '').replace(/^file:\/\//i, ''));
    if (/^\/[A-Za-z]:/.test(s)) s = s.slice(1);
    return s.replace(/\//g, path.sep);
  } catch { return ''; }
}

function normalizePromptBlocks(prompt) {
  const blocks = Array.isArray(prompt) ? prompt : [];
  const texts = [];
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text' && b.text != null) texts.push(String(b.text));
    else if (b.type === 'resource_link' && b.uri) texts.push(`[Ресурс: ${b.name || ''} ${b.uri}]`);
    else if (b.type === 'resource' && b.resource) {
      const r = b.resource;
      if (r.text != null) texts.push(`[Файл ${r.uri || ''}]\n${String(r.text)}`);
      else if (r.uri) texts.push(`[Ресурс: ${r.uri}]`);
    } else if (b.type === 'image') texts.push('[изображение]');
    else if (b.type === 'audio') texts.push('[аудио]');
  }
  return texts.join('\n').trim();
}

class AcpServer {
  constructor({ runPrompt = null, version = '1.9.0', name = 'INFINITY-AGENT', send = null, autoApprove = false, sessionDir = null, onSessionChange = null } = {}) {
    this.runPrompt = runPrompt;
    this.version = version;
    this.name = name;
    this.sendFn = typeof send === 'function' ? send : null;
    this.autoApprove = autoApprove === true;
    this.sessions = new Map();
    this.pendingClient = new Map(); // id -> {resolve,reject,timer}
    this.nextOutId = 1;
    this.stats = { startedAt: Date.now(), prompts: 0, updates: 0, permissions: 0 };
    this._seq = 0;
    this.sessionDir = sessionDir ? path.resolve(String(sessionDir)) : null;
    this.onSessionChange = typeof onSessionChange === 'function' ? onSessionChange : null;
  }

  _sessionFile(sessionId) {
    if (!this.sessionDir) return null;
    const id = String(sessionId || '');
    if (!/^[A-Za-z0-9._-]{1,100}$/.test(id)) return null;
    return path.join(this.sessionDir, id + '.json');
  }
  _persistSession(session) {
    if (!session || !session.sessionId) return false;
    const file = this._sessionFile(session.sessionId);
    if (!file) return false;
    try {
      fs.mkdirSync(this.sessionDir, { recursive: true });
      const data = {
        sessionId: session.sessionId,
        cwd: session.cwd || null,
        modeId: session.modeId || 'default',
        modelId: session.modelId || null,
        messages: Array.isArray(session.messages) ? session.messages : [],
        createdAt: session.createdAt || Date.now(),
        updatedAt: Date.now(),
      };
      fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
      if (this.onSessionChange) { try { this.onSessionChange(session, data); } catch { /* */ } }
      return true;
    } catch { return false; }
  }
  _readPersistedSession(sessionId) {
    const file = this._sessionFile(sessionId);
    if (!file) return null;
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!raw || raw.sessionId !== sessionId) return null;
      const cwd = raw.cwd ? path.resolve(String(raw.cwd)) : '';
      if (!cwd || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) return null;
      return {
        sessionId,
        cwd,
        modeId: ['default', 'plan'].includes(raw.modeId) ? raw.modeId : 'default',
        modelId: raw.modelId || null,
        busy: false,
        controller: null,
        messages: Array.isArray(raw.messages) ? raw.messages : [],
        createdAt: Number(raw.createdAt) || Date.now(),
        mcpServers: [],
      };
    } catch { return null; }
  }

  setSender(fn) { this.sendFn = fn; }
  _rawSend(obj) {
    if (this.sendFn) this.sendFn(obj);
    return obj;
  }
  notify(method, params) {
    const msg = { jsonrpc: '2.0', method, params };
    this._rawSend(msg);
    return msg;
  }
  requestClient(method, params, timeoutMs = 600000) {
    const id = 'acp-srv-' + (this.nextOutId++);
    return new Promise((resolve, reject) => {
      if (!this.sendFn) return reject(new Error('ACP-транспорт не подключён'));
      const timer = setTimeout(() => {
        this.pendingClient.delete(id);
        reject(new Error(`Клиент ACP не ответил на ${method}`));
      }, Math.max(1000, timeoutMs));
      if (typeof timer.unref === 'function') timer.unref();
      this.pendingClient.set(id, { resolve, reject, timer, method });
      this._rawSend({ jsonrpc: '2.0', id, method, params });
    });
  }

  _err(id, code, message, data) {
    return { jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message: String(message || 'Ошибка'), ...(data !== undefined ? { data } : {}) } };
  }
  _result(id, result) { return { jsonrpc: '2.0', id, result: result === undefined ? null : result }; }

  emitUpdate(sessionId, update) {
    this.stats.updates++;
    this.notify('session/update', { sessionId, update });
  }

  async requestPermission(session, toolCall, timeoutMs = 600000) {
    if (this.autoApprove) return { allowed: true, optionId: 'allow', outcome: 'selected' };
    this.stats.permissions++;
    if (!this.sendFn) return { allowed: false, outcome: 'cancelled' };
    let res;
    try {
      res = await this.requestClient('session/request_permission', {
        sessionId: session.sessionId,
        toolCall: {
          toolCallId: String(toolCall.toolCallId || ('perm-' + Date.now())),
          title: String(toolCall.title || 'Опасное действие'),
          kind: toolCall.kind || 'other',
          status: 'pending',
          ...(toolCall.rawInput !== undefined ? { rawInput: toolCall.rawInput } : {}),
        },
        options: [
          { optionId: 'allow', name: 'Разрешить', kind: 'allow_once' },
          { optionId: 'reject', name: 'Отклонить', kind: 'reject_once' },
        ],
      }, timeoutMs);
    } catch {
      return { allowed: false, outcome: 'cancelled' };
    }
    const outcome = res && res.outcome ? res.outcome : {};
    if (outcome.outcome === 'selected') {
      const allowed = outcome.optionId === 'allow';
      return { allowed, optionId: outcome.optionId, outcome: 'selected' };
    }
    return { allowed: false, outcome: outcome.outcome || 'cancelled' };
  }

  async handleRequest(method, params = {}) {
    switch (method) {
      case 'initialize': {
        const pv = Number(params && params.protocolVersion);
        return {
          protocolVersion: Number.isFinite(pv) && pv > 0 ? Math.min(pv, ACP_PROTOCOL_VERSION) : ACP_PROTOCOL_VERSION,
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: false, audio: false, embeddedContext: true },
            mcpCapabilities: { http: false, sse: false },
          },
          authMethods: [],
          agentInfo: { name: this.name, version: this.version },
        };
      }
      case 'authenticate': return {};
      case 'session/new': {
        const cwd = params && params.cwd ? path.resolve(String(params.cwd)) : '';
        if (!cwd || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
          const e = new Error('Рабочая папка (cwd) не найдена или не является каталогом'); e.rpcCode = -32602; throw e;
        }
        const sessionId = 'sess_' + crypto.randomBytes(8).toString('hex');
        const session = {
          sessionId, cwd, modeId: 'default', modelId: null, busy: false, controller: null,
          messages: [], createdAt: Date.now(), mcpServers: Array.isArray(params.mcpServers) ? params.mcpServers : [],
        };
        this.sessions.set(sessionId, session);
        this._persistSession(session);
        return {
          sessionId,
          modes: {
            currentModeId: session.modeId,
            availableModes: [
              { id: 'default', name: 'Default', description: 'Обычный режим: все инструменты с подтверждениями' },
              { id: 'plan', name: 'Plan', description: 'Только чтение и планирование (без изменений файлов и команд)' },
            ],
          },
        };
      }
      case 'session/load': {
        const sid = params && params.sessionId ? String(params.sessionId) : '';
        let session = this.sessions.get(sid);
        if (!session) {
          session = this._readPersistedSession(sid);
          if (session) this.sessions.set(sid, session);
        }
        if (!session) { const e = new Error('Сессия не найдена: ' + sid); e.rpcCode = -32002; throw e; }
        if (params && params.cwd) {
          const cwd = path.resolve(String(params.cwd));
          if (fs.existsSync(cwd)) session.cwd = cwd;
        }
        this._persistSession(session);
        return { modes: this._sessionModes(session) };
      }
      case 'session/set_mode': {
        const session = this._sessionOf(params);
        const modeId = String((params && params.modeId) || 'default');
        if (!['default', 'plan'].includes(modeId)) { const e = new Error('Неизвестный режим: ' + modeId); e.rpcCode = -32602; throw e; }
        session.modeId = modeId;
        this._persistSession(session);
        return { modes: this._sessionModes(session) };
      }
      case 'session/set_model': {
        const session = this._sessionOf(params);
        session.modelId = params && params.modelId ? String(params.modelId) : null;
        this._persistSession(session);
        return {};
      }
      case 'session/prompt': {
        const session = this._sessionOf(params);
        const text = normalizePromptBlocks(params && params.prompt);
        if (!text) { const e = new Error('Пустой prompt: нужен хотя бы один текстовый блок'); e.rpcCode = -32602; throw e; }
        if (session.busy) { const e = new Error('Сессия уже выполняет запрос'); e.rpcCode = -32000; throw e; }
        if (typeof this.runPrompt !== 'function') { const e = new Error('ACP-раннер агента не настроен'); e.rpcCode = -32603; throw e; }
        session.busy = true;
        session.controller = new AbortController();
        this.stats.prompts++;
        const signal = session.controller.signal;
        const emit = (update) => { if (update && typeof update === 'object') this.emitUpdate(session.sessionId, update); };
        const requestPermission = (toolCall) => this.requestPermission(session, toolCall);
        try {
          const res = await this.runPrompt({ session, sessionId: session.sessionId, cwd: session.cwd, promptText: text, promptBlocks: params.prompt || [], modeId: session.modeId, signal, emit, requestPermission });
          let stopReason = (res && res.stopReason) || (signal.aborted ? 'cancelled' : 'end_turn');
          if (signal.aborted && stopReason === 'end_turn') stopReason = 'cancelled';
          return { stopReason };
        } catch (e) {
          if (e && e.name === 'AbortError') return { stopReason: 'cancelled' };
          if (signal.aborted) return { stopReason: 'cancelled' };
          const msg = (e && e.message) || String(e);
          emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Ошибка: ${msg}` } });
          return { stopReason: 'end_turn', error: msg };
        } finally {
          session.busy = false;
          session.controller = null;
          this._persistSession(session);
        }
      }
      case 'session/cancel': {
        this.cancelSession(params && params.sessionId);
        return {};
      }
      default: {
        const e = new Error('Метод не найден: ' + method); e.rpcCode = -32601; throw e;
      }
    }
  }

  _sessionOf(params) {
    const sid = params && params.sessionId ? String(params.sessionId) : '';
    const s = this.sessions.get(sid);
    if (!s) { const e = new Error('Сессия не найдена: ' + sid); e.rpcCode = -32002; throw e; }
    return s;
  }
  _sessionModes(session) {
    return {
      currentModeId: session.modeId,
      availableModes: [
        { id: 'default', name: 'Default' },
        { id: 'plan', name: 'Plan', description: 'Только чтение и план' },
      ],
    };
  }
  cancelSession(sessionId) {
    const s = this.sessions.get(String(sessionId || ''));
    if (!s) return false;
    if (s.controller) { try { s.controller.abort(); } catch { /* */ } return true; }
    return false;
  }

  /** Обработать входящее сообщение; вернуть ответ (или null для уведомления/ответа клиента). */
  async handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return this._err(null, -32600, 'Некорректный JSON-RPC запрос');
    // Ответ клиента на наш запрос (session/request_permission)
    if (msg.method === undefined && msg.id !== undefined) {
      const p = this.pendingClient.get(msg.id);
      if (p) {
        this.pendingClient.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      }
      return null;
    }
    const method = typeof msg.method === 'string' ? msg.method : '';
    const isNotification = msg.id === undefined || msg.id === null;
    if (!method) {
      if (isNotification) return null;
      return this._err(msg.id, -32600, 'Не указан method');
    }
    if (method === 'session/cancel') { this.cancelSession(msg.params && msg.params.sessionId); return null; }
    if (isNotification) return null;
    try {
      const result = await this.handleRequest(method, msg.params || {});
      return this._result(msg.id, result);
    } catch (e) {
      return this._err(msg.id, (e && e.rpcCode) || -32603, (e && e.message) || String(e));
    }
  }

  dispose() {
    for (const s of this.sessions.values()) {
      try { if (this.sessionDir) this._persistSession(s); } catch { /* */ }
      if (s.controller) { try { s.controller.abort(); } catch { /* */ } }
    }
    for (const p of this.pendingClient.values()) { clearTimeout(p.timer); try { p.reject(new Error('ACP-сервер остановлен')); } catch { /* */ } }
    this.pendingClient.clear();
  }
}

/** Адаптер агента INFINITY-AGENT → ACP-раннер (события агента → session/update, подтверждения → request_permission). */
function createAgentAcpRunner({ agent, registry = null }) {
  return async function runPrompt({ session, promptText, modeId, signal, emit, requestPermission }) {
    const acpSession = {
      id: `acp-${session.sessionId}`,
      title: 'ACP: ' + path.basename(session.cwd || 'workspace'),
      workspace: session.cwd,
      messages: session.messages || (session.messages = []),
      createdAt: session.createdAt || Date.now(),
    };
    const pendingToolCalls = new Map();
    const confirm = async (req) => {
      const title = `${req.tool}${req.argsPreview ? ': ' + String(req.argsPreview).slice(0, 200) : ''}`;
      const toolCallId = 'perm-' + crypto.randomBytes(4).toString('hex');
      const perm = await requestPermission({ toolCallId, title, kind: toolKind(req.tool), rawInput: req.argsPreview });
      return { decision: perm && perm.allowed ? 'allow' : 'deny' };
    };
    const onEvent = (ev) => {
      if (!ev || typeof ev !== 'object') return;
      switch (ev.type) {
        case 'content':
          if (ev.text) emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: String(ev.text) } });
          break;
        case 'reasoning':
          if (ev.text) emit({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: String(ev.text) } });
          break;
        case 'tool_call': {
          const id = String(ev.id || ('tool-' + Math.random().toString(36).slice(2, 10)));
          pendingToolCalls.set(ev.id, { id, name: ev.name });
          emit({
            sessionUpdate: 'tool_call', toolCallId: id,
            title: `${ev.name}${ev.args ? ': ' + String(ev.args).slice(0, 300) : ''}`,
            kind: toolKind(ev.name),
            status: 'in_progress',
            rawInput: ev.args || '',
          });
          break;
        }
        case 'tool_result': {
          const id = String(ev.id || '');
          const text = ev.ok ? String(ev.resultPreview || '') : String(ev.error || 'ошибка');
          emit({
            sessionUpdate: 'tool_call_update', toolCallId: id, status: ev.ok ? 'completed' : 'failed',
            content: [{ type: 'content', content: { type: 'text', text: text.slice(0, 4000) } }],
            rawOutput: { ok: !!ev.ok, ms: ev.ms || 0, ...(ev.screenshots ? { screenshots: ev.screenshots } : {}) },
          });
          break;
        }
        case 'note':
          if (ev.text) emit({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: String(ev.text) } });
          break;
        case 'error':
          if (ev.message) emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `\n⚠ ${ev.message}` } });
          break;
        default: break;
      }
    };
    const resultText = await agent.run({
      session: acpSession,
      userMessage: promptText,
      onEvent,
      emitRecall: false,
      signal,
      confirm,
      ...(modeId === 'plan' ? { allowedTools: PLAN_MODE_TOOLS } : {}),
    });
    return { stopReason: signal && signal.aborted ? 'cancelled' : 'end_turn', result: resultText };
  };
}

/** stdio-транспорт ACP: входящие обрабатываются конкурентно, чтобы session/cancel и ответы на permission не блокировались. */
function serveAcpStdio(server, { input = process.stdin, output = process.stdout, onClose = null } = {}) {
  server.setSender((obj) => {
    try { if (!output.destroyed) output.write(JSON.stringify(obj) + '\n'); } catch { /* */ }
  });
  let buf = '';
  input.setEncoding('utf8');
  input.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch {
        server._rawSend(server._err(null, -32700, 'Ошибка разбора JSON'));
        continue;
      }
      Promise.resolve(server.handleMessage(msg)).then((res) => {
        if (res) server._rawSend(res);
      }).catch((e) => {
        if (msg && msg.id !== undefined) server._rawSend(server._err(msg.id, -32603, (e && e.message) || String(e)));
      });
    }
  });
  input.on('end', () => { if (typeof onClose === 'function') { try { onClose(); } catch { /* */ } } });
}

module.exports = { AcpServer, createAgentAcpRunner, serveAcpStdio, normalizePromptBlocks, toolKind, ACP_PROTOCOL_VERSION };
