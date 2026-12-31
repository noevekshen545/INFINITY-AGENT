'use strict';
/**
 * Долгосрочные цели (/goal) — «Ralph loop» в стиле Hermes:
 * цель хранится в session.goal; после каждого хода судья (отдельный вызов модели)
 * решает, достигнута ли цель; если нет и бюджет ходов не исчерпан — агент
 * автоматически продолжает работу следующим ходом в том же потоке.
 */
const { sliceSafe, tailSafe } = require('./textsafe');
const { parseJsonLoose } = require('./reflection');

const DEFAULT_GOAL_MAX_TURNS = 20;
const MAX_GOAL_MAX_TURNS = 100;
const MAX_CRITERIA = 12;

function cleanText(v, max) {
  return sliceSafe(String(v === undefined || v === null ? '' : v).replace(/\s+/g, ' ').trim(), max);
}

function newGoalId() {
  return 'goal-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
}

function normalizeCriteria(list) {
  const out = [];
  for (const v of (Array.isArray(list) ? list : [])) {
    const c = sliceSafe(String(v || '').trim(), 240);
    if (c && !out.includes(c)) out.push(c);
    if (out.length >= MAX_CRITERIA) break;
  }
  return out;
}

function clampMaxTurns(v, fallback = DEFAULT_GOAL_MAX_TURNS) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(MAX_GOAL_MAX_TURNS, Math.max(1, n));
}

/** Создать новую цель (для /goal <текст>). */
function createGoal(text, { maxTurns = DEFAULT_GOAL_MAX_TURNS, criteria = [] } = {}) {
  const t = sliceSafe(String(text || '').trim(), 2000);
  if (!t) throw new Error('Текст цели пустой');
  const now = Date.now();
  return {
    id: newGoalId(), text: t, criteria: normalizeCriteria(criteria), status: 'active',
    turns: 0, maxTurns: clampMaxTurns(maxTurns), createdAt: now, updatedAt: now, finishedAt: null, lastJudge: null,
  };
}

/** Привести цель из файла сессии к каноническому виду (или null). */
function normalizeGoal(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const text = sliceSafe(String(raw.text || '').trim(), 2000);
  if (!text) return null;
  const status = ['active', 'paused', 'done'].includes(raw.status) ? raw.status : 'active';
  const turns = Math.max(0, Math.round(Number(raw.turns) || 0));
  const maxTurns = clampMaxTurns(raw.maxTurns);
  let lastJudge = null;
  if (raw.lastJudge && typeof raw.lastJudge === 'object') {
    lastJudge = {
      at: Number(raw.lastJudge.at) || 0,
      done: !!raw.lastJudge.done,
      progress: cleanText(raw.lastJudge.progress, 300),
      reason: cleanText(raw.lastJudge.reason, 400),
      nextStep: cleanText(raw.lastJudge.nextStep, 400),
    };
  }
  return {
    id: String(raw.id || newGoalId()), text, criteria: normalizeCriteria(raw.criteria), status,
    turns, maxTurns, createdAt: Number(raw.createdAt) || Date.now(), updatedAt: Number(raw.updatedAt) || Date.now(),
    finishedAt: Number(raw.finishedAt) || null, lastJudge,
  };
}

/** Безопасная копия цели для UI / API (без внутренних полей). */
function publicGoal(goal) {
  if (!goal) return null;
  return {
    id: goal.id, text: goal.text, criteria: (goal.criteria || []).slice(), status: goal.status,
    turns: goal.turns, maxTurns: goal.maxTurns, createdAt: goal.createdAt, updatedAt: goal.updatedAt,
    finishedAt: goal.finishedAt || null,
    lastJudge: goal.lastJudge ? { ...goal.lastJudge } : null,
  };
}

function statusLabel(goal) {
  if (goal.status === 'done') return 'достигнута';
  if (goal.status === 'paused') return 'на паузе';
  return 'активна';
}

/** Текстовый отчёт о цели (для /goal status и карточек). */
function formatGoalStatus(goal) {
  if (!goal) return 'Цель не задана. Поставить: /goal <текст>.';
  const lines = [];
  lines.push(`🎯 Цель: ${goal.text}`);
  lines.push(`Статус: ${statusLabel(goal)} · ходов: ${goal.turns} / ${goal.maxTurns}`);
  if (goal.criteria && goal.criteria.length) {
    lines.push('Критерии готовности:');
    goal.criteria.forEach((c, i) => lines.push(`${i + 1}. ${c}`));
  }
  if (goal.lastJudge) {
    const j = goal.lastJudge;
    lines.push(`Последняя оценка судьи${j.at ? ' (' + new Date(j.at).toLocaleTimeString('ru-RU') + ')' : ''}: ${j.done ? 'цель достигнута' : 'ещё не достигнута'}`);
    if (j.progress) lines.push(`  Прогресс: ${j.progress}`);
    if (j.reason) lines.push(`  Причина: ${j.reason}`);
    if (j.nextStep) lines.push(`  Следующий шаг: ${j.nextStep}`);
  }
  if (goal.status === 'active') lines.push('Управление: /goal pause · /goal add <критерий> · /goal clear');
  else if (goal.status === 'paused') lines.push(`Продолжить: /goal resume${goal.turns >= goal.maxTurns ? ' 10' : ''} (или /goal continue — один ход) · /goal clear`);
  else lines.push('Поставить новую цель: /goal <текст>');
  return lines.join('\n');
}

/** Добавить критерий готовности. Возвращает { ok, criteria?, message?, error? }. */
function addCriterion(goal, text) {
  if (!goal) return { ok: false, error: 'Цель не задана — сначала /goal <текст>' };
  const c = sliceSafe(String(text || '').trim(), 240);
  if (!c) return { ok: false, error: 'Укажи критерий: /goal add <критерий>' };
  const criteria = (goal.criteria || []).slice();
  if (criteria.some((x) => x.toLowerCase() === c.toLowerCase())) return { ok: true, criteria, message: `Критерий уже есть: «${c}».` };
  if (criteria.length >= MAX_CRITERIA) return { ok: false, error: `Слишком много критериев (максимум ${MAX_CRITERIA})` };
  criteria.push(c);
  return { ok: true, criteria, message: `Критерий добавлен: «${c}».` };
}

/** Удалить критерий по номеру (1..N) или all. Возвращает { ok, criteria?, message?, error? }. */
function removeCriterion(goal, spec) {
  if (!goal) return { ok: false, error: 'Цель не задана' };
  const criteria = (goal.criteria || []).slice();
  if (!criteria.length) return { ok: false, error: 'Критериев нет' };
  const s = String(spec === undefined || spec === null ? '' : spec).trim().toLowerCase();
  if (s === 'all' || s === '*' || s === 'все') return { ok: true, criteria: [], message: 'Все критерии удалены.' };
  const n = Number(s);
  if (!Number.isInteger(n) || n < 1 || n > criteria.length) {
    return { ok: false, error: `Укажи номер критерия (1..${criteria.length}) или all` };
  }
  const [removed] = criteria.splice(n - 1, 1);
  return { ok: true, criteria, message: `Критерий удалён: «${removed}».` };
}

/** Продлить бюджет так, чтобы у цели был хотя бы один ход (учитывает extraTurns). */
function ensureTurnBudget(goal, extraTurns = 0) {
  const n = Math.max(0, Math.round(Number(extraTurns) || 0));
  let maxTurns = goal.maxTurns;
  if (n > 0) maxTurns = Math.max(maxTurns, goal.turns) + n;
  if (goal.turns >= maxTurns) maxTurns = goal.turns + (n > 0 ? n : DEFAULT_GOAL_MAX_TURNS);
  return Math.min(MAX_GOAL_MAX_TURNS, Math.max(maxTurns, goal.turns + 1));
}

/**
 * Выполнить действие над целью (мутирует goal; для clear возвращает goal: null).
 * Действия: status|show, pause, resume {extraTurns?}, clear, add {text}, remove {spec|index},
 * budget {maxTurns}. Возвращает { ok, goal, message?, error? }.
 */
function applyGoalAction(goal, action, payload = {}) {
  const act = String(action === undefined || action === null || action === '' ? 'status' : action).trim();
  if (act === 'status' || act === 'show') {
    return { ok: true, goal: goal || null, message: formatGoalStatus(goal) };
  }
  if (!goal) return { ok: false, error: 'Цель не задана — сначала /goal <текст>' };
  const now = Date.now();
  if (act === 'pause') {
    if (goal.status === 'done') return { ok: false, error: 'Цель уже достигнута — поставь новую: /goal <текст>' };
    goal.status = 'paused';
    goal.updatedAt = now;
    return { ok: true, goal, message: '⏸ Цель на паузе. Продолжить: /goal resume (или /goal continue — один ход).' };
  }
  if (act === 'resume') {
    if (goal.status === 'done') return { ok: false, error: 'Цель уже достигнута — поставь новую: /goal <текст>' };
    const extra = Math.max(0, Math.round(Number(payload.extraTurns) || 0));
    const before = goal.maxTurns;
    goal.maxTurns = ensureTurnBudget(goal, extra);
    goal.status = 'active';
    goal.updatedAt = now;
    const added = goal.maxTurns - before;
    return {
      ok: true, goal,
      message: `▶️ Цель возобновлена (ходов ${goal.turns}/${goal.maxTurns}${added > 0 ? `, бюджет +${added}` : ''}).`,
    };
  }
  if (act === 'clear') {
    return { ok: true, goal: null, message: 'Цель очищена.' };
  }
  if (act === 'add' || act === 'addCriterion') {
    const r = addCriterion(goal, payload.text);
    if (r.ok && r.criteria) { goal.criteria = r.criteria; goal.updatedAt = now; }
    return { ...r, goal };
  }
  if (act === 'remove' || act === 'removeCriterion') {
    const r = removeCriterion(goal, payload.spec !== undefined ? payload.spec : payload.index);
    if (r.ok && r.criteria) { goal.criteria = r.criteria; goal.updatedAt = now; }
    return { ...r, goal };
  }
  if (act === 'budget' || act === 'setBudget' || act === 'turns') {
    const raw = payload.maxTurns !== undefined ? payload.maxTurns : payload.turns;
    const n = Math.round(Number(raw));
    if (!Number.isFinite(n) || n < 1 || n > MAX_GOAL_MAX_TURNS) {
      return { ok: false, error: `Бюджет ходов: целое число от 1 до ${MAX_GOAL_MAX_TURNS}` };
    }
    goal.maxTurns = n;
    goal.updatedAt = now;
    return { ok: true, goal, message: `Бюджет цели: ${goal.maxTurns} ходов (сделано ${goal.turns}).` };
  }
  return { ok: false, error: `Неизвестное действие цели: ${act}` };
}

/* ---------- Промпты для агента и судьи ---------- */

function criteriaBlock(goal) {
  return goal.criteria && goal.criteria.length
    ? '\nКритерии готовности:\n' + goal.criteria.map((c, i) => `${i + 1}. ${c}`).join('\n')
    : '';
}

function buildGoalKickPrompt(goal) {
  return `🎯 Цель: ${goal.text}${criteriaBlock(goal)}\n\nБюджет: до ${goal.maxTurns} ходов. Сейчас ход 1.\n\n` +
    'Начни работать над достижением цели. Составь план (todo), выполняй шаги инструментами и проверяй результаты. ' +
    'Не останавливайся на промежуточном сообщении — доведи работу до результата. Когда цель достигнута, напиши краткий итог.';
}

function buildGoalContinuationPrompt(goal, judge, { manual = false } = {}) {
  const lines = [];
  lines.push(`🎯 Продолжение работы над целью (ход ${goal.turns} из ${goal.maxTurns}): ${goal.text}`);
  if (goal.criteria && goal.criteria.length) lines.push(`Критерии готовности: ${goal.criteria.join('; ')}`);
  const j = judge || goal.lastJudge || null;
  if (j) {
    if (j.progress) lines.push(`Что уже сделано (оценка судьи): ${j.progress}`);
    if (j.reason) lines.push(`Почему цель ещё не достигнута: ${j.reason}`);
    if (j.nextStep) lines.push(`Следующий шаг: ${j.nextStep}`);
  }
  if (manual) lines.push('Пользователь просит продолжить работу над целью.');
  lines.push('Продолжай с того места, где остановился: не повторяй уже сделанное, проверяй результаты инструментами. ' +
    'Если считаешь, что цель уже достигнута — подтверди это проверкой и напиши финальный итог.');
  return lines.join('\n');
}

function buildGoalSystem(goal) {
  const crit = goal.criteria && goal.criteria.length ? `\n- Критерии готовности: ${goal.criteria.join('; ')}.` : '';
  return `## Долгосрочная цель (goal mode)\n- Цель: ${goal.text}.${crit}\n` +
    `- Ходов сделано: ${goal.turns} из ${goal.maxTurns}. После каждого хода независимый судья оценивает, достигнута ли цель; если нет и бюджет не исчерпан — ты автоматически продолжишь следующим ходом.\n` +
    '- Работай самостоятельно: используй инструменты, проверяй результат, не останавливайся на промежуточных сообщениях и не задавай пользователю вопросов, если можно действовать разумно. Когда цель достигнута — напиши финальный итог.';
}

/** Короткий журнал работы над целью (с момента постановки) для судьи. */
function buildGoalTranscript(session, goal, maxChars = 12000) {
  const since = (goal && goal.createdAt ? Number(goal.createdAt) : 0) - 1500;
  const msgs = (session && Array.isArray(session.messages) ? session.messages : [])
    .filter((m) => m && (Number(m.ts) || 0) >= since);
  const lines = [];
  for (const m of msgs.slice(-24)) {
    if (m.role === 'user') {
      if (m.hidden) continue;
      lines.push(`Пользователь: ${sliceSafe(String(m.content || ''), 700)}`);
    } else if (m.role === 'assistant') {
      if (m.hidden) continue;
      const txt = sliceSafe(String(m.content || '').trim(), 900);
      const tcs = Array.isArray(m.toolCalls) && m.toolCalls.length
        ? ' [инструменты: ' + m.toolCalls.map((t) =>
          `${t.name}${t.ok === false ? ' (ошибка)' : ''}: ${sliceSafe(String(t.resultPreview || '').replace(/\s+/g, ' '), 160)}`).join(' | ') + ']'
        : '';
      if (txt || tcs) lines.push(`Ассистент: ${txt}${tcs}`);
    }
  }
  return tailSafe(lines.join('\n\n'), maxChars) || 'нет';
}

const GOAL_JUDGE_SYSTEM = `Ты — независимый судья цели (goal judge). По цели и журналу работы агента реши, достигнута ли цель.
Правила:
- done=true только если цель реально достигнута и подтверждена результатами (ответы, результаты инструментов, проверки), а критерии готовности выполнены. Обещания «сделаю позже» без результата — не достигнута.
- Если цель не достигнута — done=false; кратко опиши progress (что уже сделано), reason (почему ещё не готово), next_step (конкретный следующий шаг).
- Не придирайся к мелочам, но не засчитывай недоделанную работу. Пиши по-русски, кратко.
Верни СТРОГО JSON без пояснений: {"done": true|false, "progress": "...", "reason": "...", "next_step": "..."}`;

function buildGoalJudgeMessages(goal, transcript) {
  const crit = goal.criteria && goal.criteria.length ? goal.criteria.map((c, i) => `${i + 1}. ${c}`).join('\n') : 'нет';
  const user = `Цель: ${goal.text}\nКритерии готовности:\n${crit}\n\n` +
    `Ходов сделано: ${goal.turns} из ${goal.maxTurns}.\n\n` +
    `Журнал работы над целью (последние сообщения и инструменты):\n${transcript}\n\n` +
    'Оцени, достигнута ли цель. Верни JSON.';
  return [
    { role: 'system', content: GOAL_JUDGE_SYSTEM },
    { role: 'user', content: user },
  ];
}

/** Разобрать ответ судьи. Возвращает { done, progress, reason, nextStep } или null. */
function parseGoalJudge(text) {
  const obj = parseJsonLoose(text);
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  if (!('done' in obj)) return null;
  const truthy = obj.done === true || obj.done === 'true' || obj.done === 1 || obj.done === '1' || obj.done === 'да';
  return {
    done: truthy,
    progress: cleanText(obj.progress, 300),
    reason: cleanText(obj.reason, 400),
    nextStep: cleanText(obj.next_step !== undefined ? obj.next_step : obj.nextStep, 400),
  };
}

/** Спросить судью у движка профиля. Бросает при сетевой ошибке/отмене; null при неразобранном ответе. */
async function judgeGoal({ engine, session, goal, signal }) {
  const transcript = buildGoalTranscript(session, goal);
  const res = await engine.chat({
    messages: buildGoalJudgeMessages(goal, transcript),
    tools: null,
    signal,
    temperature: 0.1,
    maxTokens: 500,
    reasoningEffort: 'low',
  });
  return parseGoalJudge(res && res.content);
}

module.exports = {
  DEFAULT_GOAL_MAX_TURNS, MAX_GOAL_MAX_TURNS, MAX_CRITERIA,
  createGoal, normalizeGoal, publicGoal, formatGoalStatus, statusLabel,
  addCriterion, removeCriterion, ensureTurnBudget, applyGoalAction,
  buildGoalKickPrompt, buildGoalContinuationPrompt, buildGoalSystem, buildGoalTranscript,
  buildGoalJudgeMessages, parseGoalJudge, judgeGoal, GOAL_JUDGE_SYSTEM,
};
