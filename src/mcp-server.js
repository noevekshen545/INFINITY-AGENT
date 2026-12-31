'use strict';
/**
 * MCP-сервер INFINITY-AGENT (Model Context Protocol): отдаёт инструменты реестра агента,
 * ресурсы рабочей папки и встроенные промпты внешним MCP-клиентам.
 *
 * Транспорт: stdio (построчный JSON-RPC 2.0, scripts/mcp-server.js) и HTTP JSON-RPC
 * (POST /api/mcp/server/rpc внутри server.js).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PROTOCOL_VERSION = '2024-11-05';
const SUPPORTED_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18'];
const SERVER_INFO = { name: 'infinity-agent', version: '1.9.0' };

function jsonRpcError(id, code, message, data) {
  return { jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message: String(message || 'Ошибка'), ...(data !== undefined ? { data } : {}) } };
}
function jsonRpcResult(id, result) { return { jsonrpc: '2.0', id, result }; }

function toolList(registry) {
  if (!registry || typeof registry.schemas !== 'function') return [];
  const schemas = registry.schemas() || [];
  return schemas.map((s) => {
    const fn = s && s.function ? s.function : s;
    if (!fn || !fn.name) return null;
    return {
      name: String(fn.name),
      description: String(fn.description || ''),
      inputSchema: fn.parameters && typeof fn.parameters === 'object' ? fn.parameters : { type: 'object', properties: {} },
    };
  }).filter(Boolean);
}

function safeWorkspacePath(root, rel) {
  const base = path.resolve(root || process.cwd());
  const abs = path.resolve(base, String(rel || '').replace(/^[/\\]+/, ''));
  const r = path.relative(base, abs);
  if (r.startsWith('..') || path.isAbsolute(r)) return null;
  return abs;
}

function listWorkspaceResources(root, { limit = 200 } = {}) {
  const base = path.resolve(root || process.cwd());
  const out = [];
  const walk = (dir, depth) => {
    if (out.length >= limit || depth > 4) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (out.length >= limit) break;
      if (ent.name.startsWith('.') || ['node_modules', 'data', 'ferstagent-build', 'dist', 'build', '.git'].includes(ent.name)) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) { walk(full, depth + 1); continue; }
      let st = null;
      try { st = fs.statSync(full); } catch { continue; }
      if (st.size > 2 * 1024 * 1024) continue;
      const rel = path.relative(base, full).replace(/\\/g, '/');
      const ext = path.extname(ent.name).toLowerCase();
      const mime = ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.py', '.json', '.md', '.txt', '.html', '.css', '.yml', '.yaml', '.sh', '.ps1', '.xml', '.csv'].includes(ext)
        ? (ext === '.json' ? 'application/json' : ext === '.md' ? 'text/markdown' : 'text/plain') : 'application/octet-stream';
      out.push({
        uri: `ferst://workspace/${rel}`,
        name: rel,
        description: `Файл рабочей папки (${st.size} байт)`,
        mimeType: mime,
      });
    }
  };
  walk(base, 0);
  return out;
}

const PROMPTS = [
  {
    name: 'plan_task',
    description: 'Составить пошаговый план выполнения задачи в рабочей папке INFINITY-AGENT',
    arguments: [{ name: 'task', description: 'Задача пользователя', required: true }],
    build: (args) => `Составь короткий пошаговый план (3–7 шагов) для задачи: ${String((args && args.task) || '').trim() || '(не указана)'}. Укажи, какие файлы нужно прочитать и какие инструменты использовать. Пока ничего не меняй.`,
  },
  {
    name: 'review_changes',
    description: 'Проверить текущие изменения в проекте (git diff) на ошибки и риски',
    arguments: [{ name: 'focus', description: 'На что обратить внимание (необязательно)', required: false }],
    build: (args) => `Проверь текущие изменения в рабочей папке: посмотри git_status и git_diff, найди ошибки, регрессии и риски.${args && args.focus ? ` Особое внимание: ${String(args.focus).slice(0, 300)}.` : ''} Ничего не коммить без запроса.`,
  },
  {
    name: 'workspace_summary',
    description: 'Кратко описать структуру и назначение проекта в рабочей папке',
    arguments: [],
    build: () => 'Изучи рабочую папку (list_dir, agent.md, README, package.json) и кратко опиши структуру проекта, стек и основные команды запуска/тестов.',
  },
];

class McpServer {
  constructor({ registry, version = SERVER_INFO.version, name = SERVER_INFO.name, getRoot = null, resources = null, prompts = PROMPTS } = {}) {
    this.registry = registry;
    this.version = version || SERVER_INFO.version;
    this.name = name || SERVER_INFO.name;
    this.getRoot = typeof getRoot === 'function' ? getRoot : (() => (registry && (registry.workRoot || registry.root)) || process.cwd());
    this.extraResources = resources;
    this.prompts = Array.isArray(prompts) ? prompts : PROMPTS;
    this.initialized = false;
    this.clientInfo = null;
    this.stats = { requests: 0, toolCalls: 0, errors: 0, notifications: 0, startedAt: Date.now() };
    this.subscribers = new Set();
  }

  /** Подписка на серверные уведомления (SSE-транспорт): fn({method, params}). */
  subscribe(fn) {
    if (typeof fn !== 'function') return () => {};
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  }

  /** Разослать JSON-RPC уведомление подписчикам (Streamable HTTP/SSE). */
  emitNotification(method, params = {}) {
    const msg = { jsonrpc: '2.0', method: String(method || ''), params: params && typeof params === 'object' ? params : {} };
    if (!msg.method) return 0;
    this.stats.notifications++;
    let sent = 0;
    for (const fn of [...this.subscribers]) {
      try { fn(msg); sent++; } catch { /* подписчик отвалился */ }
    }
    return sent;
  }

  serverInfo() {
    return { name: this.name, version: this.version, protocolVersion: PROTOCOL_VERSION, capabilities: { tools: { listChanged: true }, resources: { subscribe: false, listChanged: false }, prompts: { listChanged: false }, logging: {} } };
  }

  async handleRequest(method, params = {}) {
    switch (method) {
      case 'initialize': {
        const requested = params && typeof params.protocolVersion === 'string' ? params.protocolVersion : null;
        const protocolVersion = requested && SUPPORTED_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSION;
        this.initialized = true;
        this.clientInfo = (params && params.clientInfo) || null;
        return {
          protocolVersion,
          capabilities: { tools: { listChanged: true }, resources: { subscribe: false, listChanged: false }, prompts: { listChanged: false }, logging: {} },
          serverInfo: { name: this.name, version: this.version },
          instructions: 'INFINITY-AGENT MCP-сервер: инструменты агента (файлы, поиск, память, терминал, LSP, браузер и др.), ресурсы рабочей папки (ferst://workspace/...) и встроенные промпты. Рискованные инструменты подчиняются политике разрешений INFINITY-AGENT.',
        };
      }
      case 'ping': return {};
      case 'tools/list': {
        return { tools: toolList(this.registry) };
      }
      case 'tools/call': {
        const name = params && params.name ? String(params.name) : '';
        const args = params && params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
        if (!name) throw Object.assign(new Error('Не указано имя инструмента (name)'), { rpcCode: -32602 });
        const tool = this.registry && this.registry.tools ? this.registry.tools.get(name) : null;
        if (!tool) return { content: [{ type: 'text', text: `Инструмент «${name}» не найден в реестре INFINITY-AGENT.` }], isError: true };
        this.stats.toolCalls++;
        let out;
        try {
          out = await this.registry.execute(name, JSON.stringify(args), { session: null, signal: null, toolCallId: 'mcp-' + crypto.randomBytes(4).toString('hex') });
        } catch (e) {
          out = { ok: false, error: e.message || String(e) };
        }
        const content = [];
        if (out && out.ok) {
          content.push({ type: 'text', text: String(out.result == null ? '' : out.result) });
          if (Array.isArray(out.screenshots)) {
            for (const s of out.screenshots.slice(0, 4)) {
              const p = typeof s === 'string' ? s : s && s.path;
              if (p) content.push({ type: 'text', text: `[скриншот: ${p}]` });
            }
          }
        } else {
          content.push({ type: 'text', text: String((out && out.error) || 'Ошибка инструмента') });
        }
        if (Array.isArray(out && out.images)) {
          for (const img of out.images.slice(0, 4)) {
            if (img && img.data) content.push({ type: 'image', data: img.data, mimeType: img.mime || 'image/png' });
          }
        }
        return { content, ...(out && out.ok ? {} : { isError: true }) };
      }
      case 'resources/list': {
        const root = this.getRoot();
        const files = listWorkspaceResources(root);
        const extra = typeof this.extraResources === 'function' ? (this.extraResources() || []) : [];
        return { resources: [...files, ...extra] };
      }
      case 'resources/templates/list': {
        return { resourceTemplates: [{ uriTemplate: 'ferst://workspace/{path}', name: 'workspace-file', description: 'Файл рабочей папки INFINITY-AGENT', mimeType: 'text/plain' }] };
      }
      case 'resources/read': {
        const uri = params && params.uri ? String(params.uri) : '';
        const prefix = 'ferst://workspace/';
        if (!uri.startsWith(prefix)) throw Object.assign(new Error('Неподдерживаемый URI ресурса: ' + uri), { rpcCode: -32602 });
        const rel = decodeURIComponent(uri.slice(prefix.length));
        const abs = safeWorkspacePath(this.getRoot(), rel);
        if (!abs) throw Object.assign(new Error('Путь вне рабочей папки'), { rpcCode: -32602 });
        let st = null;
        try { st = fs.statSync(abs); } catch { throw Object.assign(new Error('Ресурс не найден: ' + rel), { rpcCode: -32002 }); }
        if (!st.isFile()) throw Object.assign(new Error('Ресурс не является файлом'), { rpcCode: -32602 });
        if (st.size > 2 * 1024 * 1024) throw Object.assign(new Error('Файл больше 2 МБ — используйте инструмент read_file'), { rpcCode: -32602 });
        const text = fs.readFileSync(abs, 'utf8');
        return { contents: [{ uri, mimeType: 'text/plain', text }] };
      }
      case 'prompts/list': {
        return { prompts: this.prompts.map((p) => ({ name: p.name, description: p.description || '', arguments: p.arguments || [] })) };
      }
      case 'prompts/get': {
        const name = params && params.name ? String(params.name) : '';
        const p = this.prompts.find((x) => x.name === name);
        if (!p) throw Object.assign(new Error('Промпт не найден: ' + name), { rpcCode: -32602 });
        const args = params && params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
        const text = typeof p.build === 'function' ? p.build(args) : String(p.text || '');
        return { description: p.description || '', messages: [{ role: 'user', content: { type: 'text', text } }] };
      }
      case 'completion/complete': return { completion: { values: [], total: 0, hasMore: false } };
      case 'logging/setLevel': return {};
      case 'roots/list': return { roots: [] };
      default: {
        const err = new Error('Метод не найден: ' + method);
        err.rpcCode = -32601;
        throw err;
      }
    }
  }

  /** Обработка одного JSON-RPC сообщения; возвращает ответ или null для уведомления. */
  async handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return jsonRpcError(null, -32600, 'Некорректный JSON-RPC запрос');
    if (Array.isArray(msg)) {
      const out = [];
      for (const m of msg) { const r = await this.handleMessage(m); if (r) out.push(r); }
      return out.length ? out : null;
    }
    this.stats.requests++;
    const isNotification = msg.id === undefined || msg.id === null;
    const method = msg && typeof msg.method === 'string' ? msg.method : '';
    if (!method) {
      if (isNotification) return null;
      return jsonRpcError(msg.id, -32600, 'Не указан method');
    }
    if (isNotification) {
      if (method === 'notifications/initialized' || method === 'notifications/cancelled') this.initialized = true;
      return null;
    }
    try {
      const result = await this.handleRequest(method, msg.params || {});
      return jsonRpcResult(msg.id, result);
    } catch (e) {
      this.stats.errors++;
      return jsonRpcError(msg.id, (e && e.rpcCode) || -32603, (e && e.message) || String(e));
    }
  }
}

/** stdio-транспорт: построчный JSON-RPC (как MCP stdio spec и клиент INFINITY-AGENT). */
function serveStdio(server, { input = process.stdin, output = process.stdout } = {}) {
  let buf = '';
  let chain = Promise.resolve();
  const write = (obj) => { try { output.write(JSON.stringify(obj) + '\n'); } catch { /* */ } };
  input.setEncoding('utf8');
  input.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      chain = chain.then(async () => {
        let msg;
        try { msg = JSON.parse(line); } catch {
          write(jsonRpcError(null, -32700, 'Ошибка разбора JSON'));
          return;
        }
        const out = await server.handleMessage(msg);
        if (out) write(out);
      }).catch(() => {});
    }
  });
  return chain;
}

module.exports = { McpServer, serveStdio, PROTOCOL_VERSION, SUPPORTED_VERSIONS, SERVER_INFO, PROMPTS, toolList, listWorkspaceResources, safeWorkspacePath, jsonRpcError, jsonRpcResult };
