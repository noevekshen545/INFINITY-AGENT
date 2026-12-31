'use strict';
// MCP-клиент (Model Context Protocol, stdio-транспорт): src/mcp.js
// Подключает внешние MCP-серверы (data/mcp.json) и мостит их инструменты в реестр агента.
// Протокол: JSON-RPC 2.0 построчно через stdin/stdout процесса сервера.
const fs = require('fs');
const fsp = require('fs').promises;
const path = require('path');
const { spawn } = require('child_process');
const { tailSafe, safeJsonStringify } = require('./textsafe');

const PROTOCOL_VERSION = '2024-11-05';
const CLIENT_INFO = { name: 'INFINITY-AGENT', version: '1.3.0' };

const DEFAULT_CONFIG = {
  servers: [
    {
      name: 'filesystem-example',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', '${ROOT}'],
      description: 'Пример: официальный MCP-сервер файловой системы (нужны npx и интернет). Включи, чтобы попробовать.',
      enabled: false,
    },
  ],
};

function bridgeName(server, tool) {
  const s = String(server).replace(/[^a-z0-9]+/gi, '_').toLowerCase().replace(/^_+|_+$/g, '').slice(0, 20) || 'srv';
  const t = String(tool).replace(/[^a-z0-9]+/gi, '_').toLowerCase().replace(/^_+|_+$/g, '').slice(0, 32) || 'tool';
  const name = `mcp__${s}__${t}`;
  return name.length > 64 ? name.slice(0, 64) : name;
}

class McpServer {
  constructor({ name, command, args = [], env = {} }) {
    this.name = name;
    this.command = command;
    this.args = args;
    this.env = env;
    this.proc = null;
    this.buf = '';
    this.pending = new Map();
    this.nextId = 1;
    this.tools = [];
    this.serverInfo = null;
    this.dead = false;
    this._stderrTail = '';
  }

  connect(timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      let proc;
      try {
        proc = spawn(this.command, this.args, {
          env: { ...process.env, ...this.env },
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (e) {
        return reject(new Error(`не удалось запустить «${this.command}»: ${e.message}`));
      }
      this.proc = proc;
      this.dead = false;
      this._stderrTail = '';

      proc.stdout.on('data', (d) => this._onData(d));
      proc.stderr.on('data', (d) => { this._stderrTail = tailSafe(this._stderrTail + d.toString(), 2000); });
      proc.on('error', (e) => {
        this.dead = true;
        this._failAll(new Error(`ошибка запуска MCP «${this.name}»: ${e.message}`));
      });
      proc.on('close', (code) => {
        this.dead = true;
        this._failAll(new Error(`MCP-сервер «${this.name}» завершился (код ${code})${this._stderrTail ? ': ' + tailSafe(this._stderrTail, 300) : ''}`));
      });

      const killTimer = setTimeout(() => {
        try { proc.kill(); } catch { /* */ }
        reject(new Error(`MCP-сервер «${this.name}» не ответил за ${Math.round(timeoutMs / 1000)} с${this._stderrTail ? ': ' + tailSafe(this._stderrTail, 200) : ''}`));
      }, timeoutMs);

      (async () => {
        try {
          const init = await this.send('initialize', {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: CLIENT_INFO,
          }, timeoutMs);
          this.serverInfo = init.serverInfo || null;
          this.notify('notifications/initialized', {});

          const tools = [];
          let cursor;
          for (let page = 0; page < 5; page++) {
            const res = await this.send('tools/list', cursor ? { cursor } : {}, 15000);
            tools.push(...(res.tools || []));
            cursor = res.nextCursor;
            if (!cursor) break;
          }
          this.tools = tools;
          clearTimeout(killTimer);
          resolve();
        } catch (e) {
          clearTimeout(killTimer);
          try { proc.kill(); } catch { /* */ }
          reject(e);
        }
      })();
    });
  }

  _failAll(err) {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  _onData(chunk) {
    this.buf += chunk.toString('utf8');
    let nl;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (!line) continue;
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      if (m.id !== undefined && (m.result !== undefined || m.error !== undefined)) {
        const p = this.pending.get(m.id);
        if (p) {
          this.pending.delete(m.id);
          clearTimeout(p.timer);
          if (m.error) p.reject(new Error(`MCP: ${m.error.message || JSON.stringify(m.error)}`));
          else p.resolve(m.result);
        }
      } else if (m.method && m.id !== undefined) {
        // запрос от сервера к клиенту: ping отвечаем пусто, остальное — не поддерживаем
        if (m.method === 'ping') this._rawWrite({ jsonrpc: '2.0', id: m.id, result: {} });
        else this._rawWrite({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'client does not support server requests' } });
      }
      // уведомления без id игнорируем
    }
  }

  _rawWrite(obj) {
    if (this.proc && this.proc.stdin && this.proc.stdin.writable) {
      try { this.proc.stdin.write(safeJsonStringify(obj) + '\n'); } catch { /* */ }
    }
  }

  send(method, params = {}, timeout = 20000) {
    return new Promise((resolve, reject) => {
      if (this.dead || !this.proc || !this.proc.stdin || !this.proc.stdin.writable) {
        return reject(new Error(`MCP-сервер «${this.name}» не подключён`));
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP: таймаут ожидания ответа на «${method}»`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this._rawWrite({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method, params = {}) {
    this._rawWrite({ jsonrpc: '2.0', method, params });
  }

  async callTool(name, args) {
    const res = await this.send('tools/call', { name, arguments: args || {} }, 120000);
    const texts = (res.content || []).filter((c) => c.type === 'text').map((c) => c.text);
    if (res.isError) {
      return { ok: false, error: texts.join('\n') || 'инструмент вернул ошибку' };
    }
    if (res.structuredContent) {
      return { ok: true, result: JSON.stringify(res.structuredContent, null, 2) };
    }
    return { ok: true, result: texts.join('\n') || 'ok' };
  }

  async close() {
    this.dead = true;
    const p = this.proc;
    this.proc = null;
    this._failAll(new Error(`MCP-сервер «${this.name}» отключён`));
    if (!p) return;
    try { p.stdin.end(); } catch { /* */ }
    try { p.kill(); } catch { /* */ }
  }
}

class McpManager {
  constructor(root, { configFile = null } = {}) {
    this.root = root;
    this.file = configFile || path.join(root, 'data', 'mcp.json');
    this.servers = new Map(); // name -> {cfg, client, ok, error, tools, serverInfo}
  }

  async init() {
    await fsp.mkdir(path.dirname(this.file), { recursive: true });
    if (!fs.existsSync(this.file)) await fsp.writeFile(this.file, JSON.stringify(DEFAULT_CONFIG, null, 2), 'utf8');
    const cfg = await this._loadConfig();
    for (const s of cfg.servers || []) await this._connect(s);
  }

  async _loadConfig() {
    try {
      const cfg = JSON.parse(await fsp.readFile(this.file, 'utf8'));
      if (!Array.isArray(cfg.servers)) cfg.servers = [];
      return cfg;
    } catch {
      return { servers: [] };
    }
  }

  async _saveConfig(cfg) {
    await fsp.writeFile(this.file, JSON.stringify(cfg, null, 2), 'utf8');
  }

  _substitute(v) {
    if (typeof v === 'string') return v.split('${ROOT}').join(this.root);
    return v;
  }

  async _connect(cfg) {
    if (!cfg || !cfg.name || !cfg.command) return;
    await this._disconnect(cfg.name);
    const entry = { cfg, client: null, ok: false, error: null, tools: [], serverInfo: null };
    this.servers.set(cfg.name, entry);
    if (!cfg.enabled) {
      entry.error = 'выключен';
      return;
    }
    try {
      const client = new McpServer({
        name: cfg.name,
        command: this._substitute(cfg.command),
        args: (cfg.args || []).map((a) => this._substitute(a)),
        env: cfg.env && typeof cfg.env === 'object'
          ? Object.fromEntries(Object.entries(cfg.env).map(([k, v]) => [k, this._substitute(v)]))
          : {},
      });
      await client.connect(15000);
      entry.client = client;
      entry.ok = true;
      entry.tools = client.tools;
      entry.serverInfo = client.serverInfo;
    } catch (e) {
      entry.error = e.message;
    }
  }

  async _disconnect(name) {
    const entry = this.servers.get(name);
    this.servers.delete(name);
    if (entry && entry.client) {
      try { await entry.client.close(); } catch { /* */ }
    }
  }

  summary() {
    return [...this.servers.values()].map((e) => ({
      name: e.cfg.name,
      command: `${e.cfg.command} ${(e.cfg.args || []).join(' ')}`.trim(),
      description: e.cfg.description || '',
      enabled: !!e.cfg.enabled,
      ok: e.ok,
      error: e.error,
      serverInfo: e.serverInfo,
      tools: e.tools.map((t) => t.name),
    }));
  }

  /** Мост-инструменты для реестра агента. */
  bridgeTools() {
    const out = [];
    const seen = new Set();
    for (const [serverName, entry] of this.servers) {
      if (!entry.ok || !entry.client) continue;
      for (const t of entry.tools) {
        const name = bridgeName(serverName, t.name);
        if (seen.has(name)) continue;
        seen.add(name);
        out.push({
          name,
          description: `[MCP: ${serverName}] ${t.description || ''}`.trim(),
          parameters: (t.inputSchema && typeof t.inputSchema === 'object') ? t.inputSchema : { type: 'object', properties: {}, required: [] },
          _server: serverName,
          _tool: t.name,
        });
      }
    }
    return out;
  }

  findBridge(bridge) {
    for (const [serverName, entry] of this.servers) {
      if (!entry.ok || !entry.client) continue;
      if (entry.tools.some((t) => bridgeName(serverName, t.name) === bridge)) {
        const tool = entry.tools.find((t) => bridgeName(serverName, t.name) === bridge);
        return { serverName, entry, tool };
      }
    }
    return null;
  }

  async call(bridge, argsJson) {
    const found = this.findBridge(bridge);
    if (!found) {
      return { ok: false, error: `MCP-инструмент «${bridge}» не найден (сервер может быть отключён)` };
    }
    let args = {};
    if (argsJson && String(argsJson).trim()) {
      try { args = JSON.parse(argsJson); }
      catch (e) { return { ok: false, error: `некорректный JSON аргументов: ${e.message}` }; }
    }
    try {
      return await found.entry.client.callTool(found.tool.name, args);
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  async toggle(name, enabled) {
    const cfg = await this._loadConfig();
    const s = cfg.servers.find((x) => x.name === name);
    if (!s) throw new Error('сервер не найден в конфиге');
    s.enabled = !!enabled;
    await this._saveConfig(cfg);
    if (s.enabled) await this._connect(s);
    else await this._disconnect(name);
    return this.summary().find((x) => x.name === name) || null;
  }

  async reload() {
    for (const name of [...this.servers.keys()]) await this._disconnect(name);
    this.servers.clear();
    await this.init();
    return this.summary();
  }
}

module.exports = { McpManager, McpServer, bridgeName };
