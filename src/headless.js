'use strict';
/**
 * Headless-контекст INFINITY-AGENT для CLI-интеграций (ACP-сервер для IDE, MCP-сервер, RL-раннер):
 * движок из реестра моделей профиля + ToolRegistry + память + изоляция исполнения + LSP.
 * HTTP-сервер (server.js) не требуется.
 */
const fs = require('fs');
const path = require('path');
const { Engine, normalizeBaseUrl } = require('./engine');
const { Memory } = require('./memory');
const { ToolRegistry } = require('./tools');
const { Agent } = require('./agent');
const { PermissionManager } = require('./permissions');
const { ModelStore } = require('./models');
const { ExecutionManager, normalizeExecutionConfig } = require('./execution');
const { LspManager, normalizeLspConfig } = require('./lsp');
const { RLManager } = require('./rl');
const { normalizeVectorEngineConfig, VectorEngine } = require('./vector-engine');
const { Embedder } = require('./embeddings');

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

/**
 * Создать headless-контекст.
 * opts: { projectRoot, profileRoot, dataDir, workspace, permissionMode, memory=true, modelId }
 */
async function createHeadlessContext(opts = {}) {
  const projectRoot = path.resolve(opts.projectRoot || path.resolve(__dirname, '..'));
  const profileRoot = path.resolve(opts.profileRoot || opts.root || projectRoot);
  const dataDir = path.resolve(opts.dataDir || path.join(profileRoot, 'data'));
  const settings = readJson(path.join(dataDir, 'settings.json'), {});
  const workspace = opts.workspace ? path.resolve(opts.workspace) : (settings.workspace ? path.resolve(settings.workspace) : profileRoot);

  const modelStore = new ModelStore(profileRoot, { file: path.join(dataDir, 'models.json') });
  await modelStore.init();
  const rawModels = readJson(path.join(dataDir, 'models.json'), {});
  const modelId = opts.modelId || settings.modelId || rawModels.activeId || null;
  const model = (modelId && modelStore.get(modelId)) || modelStore.first();

  const engine = new Engine({
    baseUrl: (model && model.baseUrl) || 'http://localhost:8080',
    model: model ? model.model : null,
    apiKey: (model && model.apiKey) || '',
    protocol: model ? (model.protocol || 'openai') : 'openai',
    promptCaching: !!(model && model.promptCaching),
    reasoningEffort: settings.effort || null,
  });

  const permMode = opts.permissionMode || process.env.FERST_AGENT_PERMISSION_MODE || (settings.permissions && settings.permissions.mode) || 'ask';
  const effSettings = {
    ...settings,
    workspace,
    permissions: { rules: [], ...(settings.permissions || {}), mode: ['ask', 'auto', 'readonly'].includes(permMode) ? permMode : 'ask' },
    execution: normalizeExecutionConfig(settings.execution),
    lsp: normalizeLspConfig(settings.lsp),
    vectorEngine: normalizeVectorEngineConfig(settings.vectorEngine),
  };

  const execution = new ExecutionManager({
    getConfig: () => effSettings.execution,
    getRoot: () => effSettings.workspace || profileRoot,
  });
  const lsp = new LspManager({
    getConfig: () => effSettings.lsp,
    getRoot: () => effSettings.workspace || profileRoot,
  });
  const permissions = new PermissionManager({ getSettings: () => effSettings });
  const rl = new RLManager();

  let memory = null;
  let embedder = null;
  let vectorEngine = null;
  if (opts.memory !== false) {
    try {
      memory = new Memory(profileRoot, { getWorkspace: () => effSettings.workspace || profileRoot });
      await memory.init();
      embedder = new Embedder({
        getConfig: () => {
          const e = effSettings.embeddings || {};
          return {
            enabled: !!e.enabled,
            model: e.model || 'text-embedding-3-small',
            baseUrl: e.baseUrl || (model && model.baseUrl) || '',
            apiKey: e.apiKey || (model && model.apiKey) || '',
          };
        },
      });
      memory.embedder = embedder;
      vectorEngine = new VectorEngine({ getConfig: () => ({ ...(effSettings.vectorEngine || {}), profileId: 'default' }), getEmbedder: () => embedder });
      memory.vectorEngine = vectorEngine;
    } catch { memory = null; }
  }

  const registry = new ToolRegistry({
    root: projectRoot,
    profileRoot,
    memory,
    getSettings: () => effSettings,
    permissions,
    execution,
    lsp,
    rl,
  });
  registry.profileId = 'default';
  registry.dataDir = dataDir;
  registry.execution = execution;
  registry.lsp = lsp;
  registry.rl = rl;
  await registry.init();
  const agent = new Agent({ engine, registry, memory });
  registry.agent = agent;

  return {
    projectRoot, profileRoot, dataDir, workspace, settings: effSettings, effSettings,
    modelStore, model, engine, memory, embedder, vectorEngine, execution, lsp, rl, permissions, registry, agent,
    dispose() {
      try { rl.closeAll(); } catch { /* */ }
      try { lsp.dispose(); } catch { /* */ }
      try { if (memory) memory.close(); } catch { /* */ }
    },
  };
}

module.exports = { createHeadlessContext, readJson };
