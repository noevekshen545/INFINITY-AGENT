#!/usr/bin/env node
'use strict';
/**
 * CLI запуска RL-окружений INFINITY-AGENT.
 * Примеры:
 *   node scripts/rl-run.js --env math --episodes 5 --seed 42
 *   node scripts/rl-run.js --env shell --episodes 4 --parallel 2 --trajectory --json
 *   node scripts/rl-run.js --env code_fix --episodes 2 --policy agent --log data/rl/runs.jsonl
 */
const fs = require('fs');
const path = require('path');
const { RLManager } = require('../src/rl');
const { runAgentEpisodes } = require('../src/rl-agent');

function parseArgs(argv) {
  const out = {
    env: 'math', episodes: 1, seed: 1, maxSteps: null, policy: 'baseline',
    parallel: 1, trajectory: false, json: false, log: null, maxTokens: 600,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--env' || a === '-e') out.env = argv[++i];
    else if (a === '--episodes' || a === '-n') out.episodes = Number(argv[++i]) || 1;
    else if (a === '--seed') out.seed = Number(argv[++i]) || 1;
    else if (a === '--max-steps') out.maxSteps = Number(argv[++i]) || null;
    else if (a === '--policy') out.policy = String(argv[++i] || 'baseline').toLowerCase();
    else if (a === '--parallel' || a === '-p') out.parallel = Number(argv[++i]) || 1;
    else if (a === '--max-tokens') out.maxTokens = Number(argv[++i]) || 600;
    else if (a === '--log') out.log = argv[++i];
    else if (a === '--trajectory') out.trajectory = true;
    else if (a === '--json') out.json = true;
    else if (a === '--help' || a === '-h') {
      process.stdout.write(`INFINITY-AGENT RL-runner
  --env math|logic|shell|code_fix  окружение (по умолчанию math)
  --episodes N                    число эпизодов
  --seed N                        начальное зерно
  --max-steps N                   лимит шагов
  --policy baseline|noop|agent    политика (agent — модель INFINITY-AGENT из профиля)
  --parallel N                    параллельных эпизодов (1..32)
  --max-tokens N                  лимит токенов ответа агента (policy=agent)
  --trajectory                    включить траекторию в результат/лог
  --log FILE                      записать результаты эпизодов в JSONL-файл
  --json                          вывод JSON
`);
      process.exit(0);
    }
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const mgr = new RLManager();
  let r;
  let ctx = null;
  try {
    if (args.policy === 'agent') {
      const { createHeadlessContext } = require('../src/headless');
      ctx = await createHeadlessContext({ permissionMode: 'readonly', memory: false });
      r = await runAgentEpisodes({
        rl: mgr, engine: ctx.engine, envId: args.env, episodes: args.episodes, seed: args.seed,
        maxSteps: args.maxSteps, parallel: args.parallel, includeTrajectory: args.trajectory,
        maxTokens: args.maxTokens,
      });
    } else {
      r = await mgr.runEpisodes({
        envId: args.env, episodes: args.episodes, seed: args.seed, maxSteps: args.maxSteps,
        policy: args.policy, parallel: args.parallel, includeTrajectory: args.trajectory,
      });
    }
  } finally {
    if (ctx) { try { ctx.dispose(); } catch { /* */ } }
  }
  if (args.log) {
    const file = path.resolve(args.log);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const lines = r.episodes.map((ep) => JSON.stringify({ envId: r.envId, policy: r.policy || args.policy, seed: ep.seed, steps: ep.steps, totalReward: ep.totalReward, success: ep.success, truncated: ep.truncated, ...(ep.error ? { error: ep.error } : {}), ...(ep.trajectory ? { trajectory: ep.trajectory } : {}) })).join('\n') + '\n';
    fs.appendFileSync(file, lines, 'utf8');
    if (!args.json) process.stdout.write(`Лог эпизодов дописан: ${file}\n`);
  }
  if (args.json) {
    process.stdout.write(JSON.stringify(r, null, 2) + '\n');
    return;
  }
  process.stdout.write(`RL env=${r.envId} policy=${r.policy || args.policy} episodes=${r.episodes.length} parallel=${r.parallel || 1} meanReward=${r.meanReward.toFixed(3)} successRate=${(r.successRate * 100).toFixed(1)}%${r.model ? ` model=${r.model}` : ''}\n`);
  for (let i = 0; i < r.episodes.length; i++) {
    const e = r.episodes[i];
    process.stdout.write(`  #${i + 1} seed=${e.seed} steps=${e.steps} reward=${e.totalReward} ${e.success ? 'success' : e.truncated ? 'truncated' : 'fail'}${e.error ? ' error=' + e.error : ''}\n`);
  }
}

main().catch((e) => { process.stderr.write('rl-run: ' + (e && e.message || e) + '\n'); process.exit(1); });
