'use strict';
/** Инструменты RL-окружений: список сред, reset, step, run эпизодов, закрытие сессий. */
const { RLManager } = require('../rl');

function mgr(ctx) {
  if (ctx && ctx.rl && typeof ctx.rl.listEnvironments === 'function') return ctx.rl;
  const holder = (ctx && (ctx.registry || ctx)) || null;
  if (holder && typeof holder === 'object') {
    if (!holder.__rlFallback) holder.__rlFallback = new RLManager();
    return holder.__rlFallback;
  }
  return new RLManager();
}

module.exports = [
  {
    name: 'rl_environments',
    description: 'Список встроенных RL-окружений INFINITY-AGENT (math, shell, code_fix): описание, пространство действий, maxSteps, награда.',
    parameters: { type: 'object', properties: {} },
    async execute(args, ctx) {
      const m = mgr(ctx);
      const list = m.listEnvironments();
      return list.map((e) => `${e.id} — ${e.name}: ${e.description} · действия: ${e.actionSpace} · шагов по умолчанию: ${e.maxStepsDefault}`).join('\n');
    },
  },
  {
    name: 'rl_reset',
    description: 'Начать новый эпизод RL-окружения: возвращает sessionId, задачу (observation/task) и лимит шагов. Окружения: math, shell, code_fix.',
    parameters: {
      type: 'object',
      properties: {
        env: { type: 'string', description: 'ID окружения: math | shell | code_fix' },
        seed: { type: 'number', description: 'Зерно генерации задачи (по умолчанию 1)' },
        maxSteps: { type: 'number', description: 'Максимум шагов (по умолчанию у среды)' },
      },
      required: ['env'],
    },
    async execute(args, ctx) {
      const r = await mgr(ctx).reset(args.env, { seed: args.seed != null ? args.seed : 1, ...(args.maxSteps ? { maxSteps: args.maxSteps } : {}) });
      return JSON.stringify(r, null, 2);
    },
  },
  {
    name: 'rl_step',
    description: 'Сделать шаг в RL-окружении: action — строка (ответ для math, shell-команда для shell/code_fix) или объект {command|write:{path,content}|read:path|submit:true}. Возвращает observation, reward, done, info.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'ID RL-сессии из rl_reset' },
        action: { description: 'Действие: строка или объект (например {"write":{"path":"lib.js","content":"..."}})' },
      },
      required: ['sessionId', 'action'],
    },
    async execute(args, ctx) {
      const r = await mgr(ctx).step(args.sessionId, args.action);
      return JSON.stringify(r, null, 2);
    },
  },
  {
    name: 'rl_close',
    description: 'Закрыть RL-сессию и удалить её временную песочницу. Без sessionId — закрыть все сессии.',
    parameters: {
      type: 'object',
      properties: { sessionId: { type: 'string', description: 'ID сессии (необязательно)' } },
    },
    async execute(args, ctx) {
      const m = mgr(ctx);
      if (args.sessionId) return m.close(args.sessionId) ? `RL-сессия ${args.sessionId} закрыта.` : `RL-сессия не найдена: ${args.sessionId}`;
      m.closeAll();
      return 'Все RL-сессии закрыты.';
    },
  },
  {
    name: 'rl_run',
    description: 'Запустить один или несколько эпизодов RL-окружения со встроенной эталонной политикой (baseline) для проверки среды/бенчмарка. Возвращает награды и successRate.',
    parameters: {
      type: 'object',
      properties: {
        env: { type: 'string', description: 'ID окружения: math | shell | code_fix' },
        episodes: { type: 'number', description: 'Число эпизодов (по умолчанию 1, максимум 100)' },
        seed: { type: 'number', description: 'Начальное зерно' },
        maxSteps: { type: 'number', description: 'Лимит шагов' },
      },
      required: ['env'],
    },
    async execute(args, ctx) {
      const r = await mgr(ctx).runEpisodes({ envId: args.env, episodes: args.episodes || 1, seed: args.seed != null ? args.seed : 1, maxSteps: args.maxSteps || null, policy: 'baseline' });
      return JSON.stringify({ envId: r.envId, meanReward: r.meanReward, successRate: r.successRate, episodes: r.episodes }, null, 2);
    },
  },
];
