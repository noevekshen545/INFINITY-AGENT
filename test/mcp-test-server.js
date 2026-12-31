'use strict';
// Минимальный MCP-сервер для smoke-тестов INFINITY-AGENT (stdio JSON-RPC 2.0).
// Инструмент: echo_test — возвращает «эхо: <text>».
const readline = require('readline');

const rl = readline.createInterface({ input: process.stdin });

const send = (msg) => {
  try { process.stdout.write(JSON.stringify(msg) + '\n'); } catch { /* */ }
};

rl.on('line', (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.id === undefined) return; // уведомления не требуют ответа

  if (m.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: m.id,
      result: {
        protocolVersion: (m.params && m.params.protocolVersion) || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'ferst-test-mcp', version: '1.0.0' },
      },
    });
  } else if (m.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: m.id,
      result: {
        tools: [
          {
            name: 'echo_test',
            description: 'Эхо-инструмент для проверки MCP-моста',
            inputSchema: {
              type: 'object',
              properties: { text: { type: 'string', description: 'Текст для эха' } },
              required: ['text'],
            },
          },
        ],
      },
    });
  } else if (m.method === 'tools/call') {
    const name = m.params && m.params.name;
    const args = (m.params && m.params.arguments) || {};
    if (name === 'echo_test') {
      send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'эхо: ' + (args.text ?? '') }] } });
    } else {
      send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'unknown tool: ' + name } });
    }
  } else if (m.method === 'ping') {
    send({ jsonrpc: '2.0', id: m.id, result: {} });
  } else {
    send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'method not found: ' + m.method } });
  }
});
