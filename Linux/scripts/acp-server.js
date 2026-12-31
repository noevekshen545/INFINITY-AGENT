#!/usr/bin/env node
'use strict';
/**
 * ACP-сервер INFINITY-AGENT для IDE (Zed, Neovim и др.): JSON-RPC 2.0 поверх stdio (построчно).
 * Запуск: node scripts/acp-server.js [--data-dir путь] [--profile-root путь] [--workspace путь]
 * Протокол: initialize → session/new → session/prompt (session/update, session/request_permission) → session/cancel.
 */
const path = require('path');
const { createHeadlessContext } = require('../src/headless');
const { AcpServer, createAgentAcpRunner, serveAcpStdio } = require('../src/acp');

function parseArgs(argv) {
  const out = { workspace: null, dataDir: null, profileRoot: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--workspace' || a === '-w') out.workspace = argv[++i];
    else if (a === '--data-dir') out.dataDir = argv[++i];
    else if (a === '--profile-root') out.profileRoot = argv[++i];
    else if (a === '--help' || a === '-h') {
      process.stderr.write('INFINITY-AGENT ACP-сервер (stdio)\nИспользование: node scripts/acp-server.js [--data-dir DIR] [--profile-root DIR] [--workspace DIR]\n');
      process.exit(0);
    }
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const ctx = await createHeadlessContext({
    projectRoot: path.resolve(__dirname, '..'),
    dataDir: args.dataDir ? path.resolve(args.dataDir) : undefined,
    profileRoot: args.profileRoot ? path.resolve(args.profileRoot) : undefined,
    workspace: args.workspace ? path.resolve(args.workspace) : undefined,
    permissionMode: process.env.FERST_AGENT_PERMISSION_MODE || undefined,
  });
  const baseRunner = createAgentAcpRunner({ agent: ctx.agent, registry: ctx.registry });
  const runPrompt = async (params) => {
    // Смена модели через session/set_model: переключаем движок на модель из реестра
    if (params.session && params.session.modelId) {
      const m = ctx.modelStore.get(params.session.modelId);
      if (m) {
        ctx.engine.baseUrl = m.baseUrl;
        ctx.engine.model = m.model;
        ctx.engine.apiKey = m.apiKey || '';
        ctx.engine.protocol = m.protocol || 'openai';
        ctx.engine.promptCaching = !!m.promptCaching;
      }
    }
    return baseRunner(params);
  };
  const server = new AcpServer({
    runPrompt,
    version: require('../package.json').version,
    name: 'INFINITY-AGENT',
    sessionDir: path.join(ctx.dataDir, 'acp-sessions'),
  });
  const cleanup = () => { try { server.dispose(); } catch { /* */ } try { ctx.dispose(); } catch { /* */ } };
  process.on('SIGINT', () => { cleanup(); process.exit(0); });
  process.on('SIGTERM', () => { cleanup(); process.exit(0); });
  process.on('uncaughtException', (e) => { try { process.stderr.write('[acp-server] ' + (e && e.stack || e) + '\n'); } catch { /* */ } });
  serveAcpStdio(server, { onClose: () => { setTimeout(() => { cleanup(); process.exit(0); }, 50); } });
}

main().catch((e) => {
  try { process.stderr.write('[acp-server] ' + (e && e.message || e) + '\n'); } catch { /* */ }
  process.exit(1);
});
