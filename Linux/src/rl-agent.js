'use strict';
/**
 * Агент-политика для RL-окружений INFINITY-AGENT: модель получает наблюдение и возвращает
 * одно JSON-действие ({answer}|{command}|{write}|{read}|{submit}). Работает через Engine.chat.
 */
const { RLManager } = require('./rl');

const AGENT_SYSTEM_PROMPT = `Ты — агент, решающий задачу в RL-окружении INFINITY-AGENT.
На каждом шаге ты видишь наблюдение (условие задачи, содержимое файлов, вывод предыдущих действий).
Верни РОВНО ОДНО действие в виде компактного JSON-объекта без пояснений и без markdown:
- {"answer": "число или ответ"} — для задач math/logic (можно просто число);
- {"command": "shell-команда"} — выполнить команду в песочнице (shell/code_fix);
- {"write": {"path": "относительный путь", "content": "полный текст файла"}} — записать файл в песочнице;
- {"read": "путь"} — прочитать файл песочницы;
- {"submit": true} — досрочно проверить решение.
Правила: пути только внутри песочницы; для math/logic отвечай только числом; для code_fix исправь файл целиком через write; не пиши несколько действий за шаг.`;

/** Разобрать ответ модели в действие RL-среды. */
function parseAgentAction(raw) {
  let s = String(raw == null ? '' : raw).trim();
  if (!s) return { answer: '' };
  // Снять markdown-ограждение ```json ... ```
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(s);
  if (fence) s = fence[1].trim();
  const tryJson = (text) => {
    try {
      const v = JSON.parse(text);
      if (typeof v === 'string' || typeof v === 'number') return v;
      if (v && typeof v === 'object' && !Array.isArray(v)) return v;
    } catch { /* не JSON */ }
    return undefined;
  };
  let parsed = tryJson(s);
  if (parsed !== undefined) return parsed;
  // JSON внутри текста: от первой { до последней }
  const first = s.indexOf('{'), last = s.lastIndexOf('}');
  if (first >= 0 && last > first) {
    parsed = tryJson(s.slice(first, last + 1));
    if (parsed !== undefined) return parsed;
  }
  // Если это одно число/простое выражение — вернём строку (MathEnv/LogicEnv распарсят число)
  if (/^[-+]?\d+(?:[.,]\d+)?$/.test(s)) return s.replace(',', '.');
  return { answer: s.slice(0, 500) };
}

/**
 * Политика на основе Engine: observation → action. Каждый вызов — отдельный запрос к модели
 * (без инструментов агента; действия выполняет сама среда RL).
 */
function createAgentPolicy({ engine, signal = null, maxTokens = 600, temperature = 0.1, onModelCall = null } = {}) {
  if (!engine || typeof engine.chat !== 'function') throw new Error('createAgentPolicy: нужен engine.chat');
  return async function agentPolicy(observation, info = {}) {
    const task = info && info.task ? `\nЗадача: ${info.task.prompt || info.task.id || ''}` : '';
    const messages = [
      { role: 'system', content: AGENT_SYSTEM_PROMPT },
      { role: 'user', content: `Наблюдение:\n${String(observation == null ? '' : observation).slice(0, 12000)}${task}\n\nВерни следующее действие JSON.` },
    ];
    if (typeof onModelCall === 'function') { try { onModelCall({ observation, messages }); } catch { /* */ } }
    const res = await engine.chat({
      messages, tools: null, temperature, maxTokens, signal: signal || undefined,
      reasoningEffort: 'low', sessionId: null,
    });
    const content = String((res && res.content) || '');
    const parsed = parseAgentAction(content);
    if (typeof onModelCall === 'function') { try { onModelCall({ observation, messages, response: res, action: parsed }); } catch { /* */ } }
    return parsed;
  };
}

/**
 * Запустить эпизоды с агентом-политикой (модель Engine). Возвращает тот же формат, что RLManager.runEpisodes,
 * плюс policy:'agent' и model.
 */
async function runAgentEpisodes({
  rl, engine, envId, episodes = 1, seed = 1, maxSteps = null, parallel = 1,
  includeTrajectory = false, signal = null, maxTokens = 600, onEpisode = null, model = null,
} = {}) {
  const manager = rl || new RLManager();
  const n = Math.max(1, Math.min(1000, Math.round(Number(episodes) || 1)));
  const workers = Math.max(1, Math.min(32, Math.round(Number(parallel) || 1), n));
  const out = new Array(n);
  let nextIdx = 0;
  const worker = async () => {
    for (;;) {
      const i = nextIdx++;
      if (i >= n) break;
      const epSeed = (Number(seed) || 1) + i;
      const env = manager.createEnv(envId, { seed: epSeed, ...(maxSteps ? { maxSteps } : {}) });
      const policy = createAgentPolicy({ engine, signal, maxTokens });
      try {
        const ep = await manager.runEnvEpisode(env, policy, { includeTrajectory });
        ep.seed = epSeed;
        ep.policy = 'agent';
        out[i] = ep;
        if (typeof onEpisode === 'function') { try { await onEpisode(ep, i); } catch { /* */ } }
      } catch (e) {
        out[i] = {
          seed: epSeed, steps: env.steps || 0, totalReward: env.totalReward || 0,
          success: false, truncated: false, policy: 'agent', error: (e && e.message) || String(e),
          ...(includeTrajectory ? { trajectory: [] } : {}),
        };
        if (e && e.name === 'AbortError') throw e;
      } finally {
        try { env.close(); } catch { /* */ }
      }
    }
  };
  await Promise.all(Array.from({ length: workers }, () => worker()));
  const meanReward = out.reduce((a, e) => a + (Number(e.totalReward) || 0), 0) / out.length;
  const successRate = out.filter((e) => e && e.success).length / out.length;
  return {
    ok: true, envId, policy: 'agent', model: model || (engine && engine.model) || null,
    parallel: workers, episodes: out, meanReward, successRate,
  };
}

module.exports = { parseAgentAction, createAgentPolicy, runAgentEpisodes, AGENT_SYSTEM_PROMPT };
