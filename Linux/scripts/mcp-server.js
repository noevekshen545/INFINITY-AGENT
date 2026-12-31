#!/usr/bin/env node
'use strict';
/**
 * MCP-сервер INFINITY-AGENT (stdio, JSON-RPC 2.0 построчно).
 * Запуск: node scripts/mcp-server.js [--workspace путь] [--data-dir путь] [--permission-mode ask|auto|readonly] [--no-memory]
 * Логи пишутся только в stderr; stdout — протокол MCP.
 */
const path = require('path');
const { createHeadlessContext } = require('../src/headless');
const { McpServer, serveStdio } = require('../src/mcp-server');

function parseArgs(argv) {
  const out = { workspace: null, dataDir: null, profileRoot: null, permissionMode: null, memory: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--workspace' || a === '-w') out.workspace = argv[++i];
    else if (a === '--data-dir') out.dataDir = argv[++i];
    else if (a === '--profile-root') out.profileRoot = argv[++i];
    else if (a === '--permission-mode') out.permissionMode = argv[++i];
    else if (a === '--no-memory') out.memory = false;
    else if (a === '--help' || a === '-h') {
      process.stderr.write('INFINITY-AGENT MCP-сервер (stdio)\nИспользование: node scripts/mcp-server.js [--workspace DIR] [--data-dir DIR] [--permission-mode ask|auto|readonly] [--no-memory]\n');
      process.exit(0);
    }
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const ctx = await createHeadlessContext({
    projectRoot: path.resolve(__dirname, '..'),
    workspace: args.workspace ? path.resolve(args.workspace) : undefined,
    dataDir: args.dataDir ? path.resolve(args.dataDir) : undefined,
    profileRoot: args.profileRoot ? path.resolve(args.profileRoot) : undefined,
    permissionMode: args.permissionMode || process.env.FERST_AGENT_PERMISSION_MODE || undefined,
    memory: args.memory,
  });
  const server = new McpServer({
    registry: ctx.registry,
    version: require('../package.json').version,
    getRoot: () => ctx.workspace,
  });
  const cleanup = () => { try { ctx.dispose(); } catch { /* */ } };
  process.on('SIGINT', () => { cleanup(); process.exit(0); });
  process.on('SIGTERM', () => { cleanup(); process.exit(0); });
  process.on('uncaughtException', (e) => { try { process.stderr.write('[mcp-server] ' + (e && e.stack || e) + '\n'); } catch { /* */ } });
  const chain = serveStdio(server);
  process.stdin.on('end', () => { chain.finally(() => { cleanup(); process.exit(0); }); });
}

main().catch((e) => {
  try { process.stderr.write('[mcp-server] ' + (e && e.message || e) + '\n'); } catch { /* */ }
  process.exit(1);
});
