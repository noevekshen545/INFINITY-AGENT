'use strict';
/**
 * Режим планирования (/plan, аналог plan mode в Hermes/OpenCode):
 * агент только исследует проект и сохраняет подробный markdown-план (инструмент plan_save)
 * в <data профиля>/plans/; изменения файлов и опасные инструменты в этом режиме отключены.
 */
const fsp = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const { sliceSafe } = require('./textsafe');

/** Инструменты, доступные агенту в режиме планирования (только чтение/анализ + plan_save). */
const PLAN_MODE_TOOLS = [
  'read_file', 'list_dir', 'search_files', 'find_files', 'read_document',
  'recall', 'memory_search', 'library_search', 'library_read',
  'list_skills', 'read_skill', 'plan_save', 'todo', 'ask_user',
  'calc', 'datetime', 'git_status', 'git_diff', 'git_log', 'git_show',
  'web_search', 'fetch_url', 'view_image', 'list_miniapps', 'list_background', 'read_background',
];

const PLAN_MODE_PROMPT = `## Режим планирования (plan mode)
Ты работаешь в режиме планирования: сейчас нужен только подробный план, без выполнения изменений.
- Разрешены только инструменты чтения и анализа (файлы, поиск, git status/diff/log/show, память, навыки, библиотека, веб-поиск, просмотр изображений) и plan_save.
- Не изменяй файлы, не запускай команды, не создавай инструменты, плагины, мини-приложения и cron-задачи — для выполнения пользователь выйдет из режима планирования.
- Изучи проект и контекст (read_file, search_files, list_dir, git_diff и т. п.), затем сохрани план через plan_save {title, content, steps}:
  content — markdown: «Цель», «Текущее состояние», «Шаги» (нумерованные, конкретные файлы/функции/команды), «Риски и крайние случаи», «Проверка» (как убедиться, что готово), при необходимости «Открытые вопросы».
- После сохранения плана дай краткое резюме (3–6 пунктов) и укажи путь к файлу плана. Не задавай лишних вопросов — принимай разумные допущения и отмечай их в плане.`;

const MAX_PLAN_CONTENT = 60000;

function planSlug(title) {
  const s = String(title || '')
    .toLowerCase()
    .replace(/[^a-z0-9а-яё]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return s || 'plan';
}

function makePlanId() {
  return 'plan-' + Date.now().toString(36) + '-' + crypto.randomBytes(2).toString('hex');
}

/** Сохранить план в markdown-файл в plansDir; возвращает метаданные и содержимое. */
async function savePlan(plansDir, { title, content, steps = [] } = {}) {
  const cleanTitle = sliceSafe(String(title || '').replace(/\s+/g, ' ').trim(), 120) || 'План';
  let body = String(content || '').trim();
  if (body.length < 10) throw new Error('Текст плана пустой или слишком короткий');
  body = sliceSafe(body, MAX_PLAN_CONTENT);
  const cleanSteps = (Array.isArray(steps) ? steps : [])
    .map((s) => sliceSafe(String(s || '').replace(/\s+/g, ' ').trim(), 300))
    .filter(Boolean)
    .slice(0, 40);
  const id = makePlanId();
  const now = Date.now();
  const file = `${id}-${planSlug(cleanTitle)}.md`;
  const absFile = path.join(plansDir, file);
  await fsp.mkdir(plansDir, { recursive: true });
  const hasH1 = /^#\s+\S/.test(body);
  const md = (hasH1 ? body : `# ${cleanTitle}\n\n${body}`) +
    `\n\n---\n_План создан: ${new Date(now).toLocaleString('ru-RU')} · INFINITY-AGENT_\n`;
  await fsp.writeFile(absFile, md, 'utf8');
  return {
    id, title: cleanTitle, file, absFile, createdAt: now,
    content: sliceSafe(body, 20000), steps: cleanSteps,
  };
}

function buildPlanPrompt(task) {
  const t = sliceSafe(String(task || '').trim(), 4000);
  return `📋 Задача для планирования: ${t}\n\n` +
    'Изучи проект в рабочей папке и составь подробный пошаговый план реализации. Сейчас режим планирования: только чтение и анализ, без изменения файлов и запуска команд. ' +
    'В конце обязательно сохрани план через инструмент plan_save (title, content, steps): цели, текущее состояние, конкретные шаги (файлы/функции/команды), риски и проверка. Затем кратко резюмируй план.';
}

function buildPlanRunPrompt(plan, extra = '') {
  const ex = sliceSafe(String(extra || '').trim(), 2000);
  return `Выполни ранее составленный план «${plan.title}» (файл: ${plan.file}).\n\n` +
    `Текст плана:\n${sliceSafe(plan.content || '', 14000)}\n\n` +
    (ex ? `Дополнительные указания: ${ex}\n\n` : '') +
    'Действуй по плану: веди шаги в todo, проверяй результат, в конце отчитайся, что сделано.';
}

module.exports = { PLAN_MODE_TOOLS, PLAN_MODE_PROMPT, MAX_PLAN_CONTENT, planSlug, makePlanId, savePlan, buildPlanPrompt, buildPlanRunPrompt };
