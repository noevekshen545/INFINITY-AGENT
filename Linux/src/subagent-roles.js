'use strict';
/**
 * Именованные переиспользуемые суб-агенты (аналог .claude/agents и agent.<name> в OpenCode).
 *
 * Файлы: `<workspace>/.ferst/agents/<name>.md` (приоритет), `<dataDir>/agents/<name>.md` (глобальные профиля),
 * встроенные роли (reviewer, researcher, tester, coder) используются, если файла с таким именем нет.
 *
 * Формат:
 * ---
 * name: reviewer
 * description: Проверяет код и находит баги
 * model: m-... или название сохранённой модели
 * tools: read_file, search_files, run_command
 * max_steps: 20
 * isolation: worktree
 * ---
 * Системный промпт роли...
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,48}$/i;

const BUILTIN_ROLES = [
  {
    name: 'reviewer',
    description: 'Ревью кода: ищет баги, риски, нарушения стиля и предлагает конкретные исправления',
    tools: ['read_file', 'list_dir', 'search_files', 'git_status', 'git_diff', 'git_log', 'lsp_diagnostics', 'read_document'],
    maxSteps: 30,
    prompt: 'Ты — внимательный code reviewer. Изучи изменения и связанный код, найди реальные баги, риски безопасности, проблемы производительности и несоответствия стилю проекта. Не меняй файлы без явной необходимости. Верни структурированный отчёт: критичные проблемы, замечания, что проверено, конкретные рекомендации с путями и строками.',
  },
  {
    name: 'researcher',
    description: 'Исследователь: собирает факты из интернета, библиотеки и памяти, сверяет источники',
    tools: ['web_search', 'fetch_url', 'http_request', 'library_search', 'library_read', 'memory_search', 'recall', 'read_file'],
    maxSteps: 40,
    prompt: 'Ты — исследователь. Собери проверенные факты по задаче из доступных источников, сравни несколько источников, отделяй факты от предположений. Верни краткий структурированный отчёт с выводами, ссылками/источниками и списком нерешённых вопросов.',
  },
  {
    name: 'tester',
    description: 'Тестировщик: изучает проект, пишет и запускает тесты, анализирует падения',
    tools: ['read_file', 'list_dir', 'search_files', 'write_file', 'edit_file', 'run_command', 'read_background', 'list_background'],
    maxSteps: 50,
    prompt: 'Ты — инженер по тестированию. Изучи проект и существующие тесты, добавь или исправь тесты под задачу, запусти их и проанализируй результат. Не скрывай падения: опиши причину, вывод и что именно исправлено. Возвращай итог с командами запуска и статусом.',
  },
  {
    name: 'coder',
    description: 'Разработчик: реализует изменения в коде и проверяет результат',
    maxSteps: 60,
    prompt: 'Ты — senior-разработчик. Сначала изучи контекст проекта, затем внеси минимальные необходимые изменения, проверь их тестами/сборкой и верни итог: что изменено, какие файлы затронуты, как проверено, что осталось.',
  },
];

function parseFrontmatter(text) {
  const raw = String(text || '').replace(/^\uFEFF/, '');
  const m = raw.match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n?([\s\S]*)$/);
  if (!m) return { meta: {}, body: raw.trim() };
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const mm = line.match(/^\s*([A-Za-z0-9_-]+)\s*:\s*(.*)\s*$/);
    if (!mm) continue;
    let val = mm[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    meta[mm[1].toLowerCase()] = val;
  }
  return { meta, body: m[2].trim() };
}

function parseListValue(v) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  if (!s) return null;
  if (s.startsWith('[') && s.endsWith(']')) {
    return s.slice(1, -1).split(',').map((x) => x.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
  }
  return s.split(',').map((x) => x.trim()).filter(Boolean);
}

function parseRoleText(text, fallbackName = '') {
  const { meta, body } = parseFrontmatter(text);
  const name = String(meta.name || fallbackName || '').trim().toLowerCase();
  if (!name || !NAME_RE.test(name)) throw new Error('Некорректное имя роли суб-агента');
  const tools = parseListValue(meta.tools);
  const maxStepsRaw = Number(meta.max_steps || meta.maxSteps);
  const model = String(meta.model || '').trim() || null;
  const isolation = ['worktree', 'none'].includes(String(meta.isolation || '').toLowerCase()) ? String(meta.isolation).toLowerCase() : null;
  return {
    name,
    description: String(meta.description || '').replace(/\s+/g, ' ').trim().slice(0, 300),
    model,
    tools: tools && tools.length ? tools.slice(0, 80) : null,
    maxSteps: Number.isFinite(maxStepsRaw) && maxStepsRaw > 0 ? Math.min(Math.round(maxStepsRaw), 200) : 0,
    isolation,
    prompt: String(body || '').trim().slice(0, 12000),
    source: 'file',
  };
}

function roleDirs({ appRoot = null, dataDir = null, workspace = null } = {}) {
  const dirs = [];
  if (workspace) dirs.push({ dir: path.join(workspace, '.ferst', 'agents'), scope: 'workspace', writable: true });
  if (dataDir) dirs.push({ dir: path.join(dataDir, 'agents'), scope: 'profile', writable: true });
  if (appRoot) dirs.push({ dir: path.join(appRoot, '.ferst', 'agents'), scope: 'app', writable: false });
  return dirs;
}

function listSubagentRoles(opts = {}) {
  const map = new Map();
  for (const r of BUILTIN_ROLES) map.set(r.name, { ...r, source: 'builtin', scope: 'builtin' });
  for (const { dir, scope, writable } of roleDirs(opts)) {
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.md')); } catch { continue; }
    for (const f of files) {
      try {
        const text = fs.readFileSync(path.join(dir, f), 'utf8');
        const role = parseRoleText(text, path.basename(f, '.md'));
        role.scope = scope;
        role.writable = !!writable;
        role.file = path.join(dir, f);
        map.set(role.name, role);
      } catch { /* битый файл роли пропускаем */ }
    }
  }
  return [...map.values()].sort((a, b) => (a.scope === 'builtin' ? 1 : 0) - (b.scope === 'builtin' ? 1 : 0) || a.name.localeCompare(b.name));
}

function getSubagentRole(name, opts = {}) {
  const key = String(name || '').trim().toLowerCase();
  if (!key) return null;
  return listSubagentRoles(opts).find((r) => r.name === key) || null;
}

function publicRole(r) {
  if (!r) return null;
  return {
    name: r.name, description: r.description || '', model: r.model || null,
    tools: Array.isArray(r.tools) ? r.tools.slice() : null, maxSteps: r.maxSteps || 0,
    isolation: r.isolation || null, prompt: r.prompt || '', source: r.source || 'builtin', scope: r.scope || 'builtin',
    writable: !!r.writable,
  };
}

function formatRoleFile(input = {}) {
  const name = String(input.name || '').trim().toLowerCase();
  if (!name || !NAME_RE.test(name)) throw new Error('Имя роли: латиница, цифры, _ и - (до 49 символов)');
  const lines = ['---', `name: ${name}`];
  if (input.description) lines.push(`description: ${String(input.description).replace(/\s+/g, ' ').trim().slice(0, 300)}`);
  if (input.model) lines.push(`model: ${String(input.model).trim().slice(0, 160)}`);
  if (Array.isArray(input.tools) && input.tools.length) lines.push(`tools: ${input.tools.map((x) => String(x).trim()).filter(Boolean).slice(0, 80).join(', ')}`);
  if (Number(input.maxSteps) > 0) lines.push(`max_steps: ${Math.min(200, Math.round(Number(input.maxSteps)))}`);
  if (input.isolation === 'worktree' || input.isolation === 'none') lines.push(`isolation: ${input.isolation}`);
  lines.push('---', '');
  lines.push(String(input.prompt || '').trim());
  return lines.join('\n') + '\n';
}

async function saveSubagentRole(input = {}, opts = {}) {
  const workspace = opts.workspace || (opts.getWorkspace && opts.getWorkspace()) || null;
  const name = String(input.name || '').trim().toLowerCase();
  if (!name || !NAME_RE.test(name)) throw new Error('Имя роли: латиница, цифры, _ и - (до 49 символов)');
  const dir = workspace ? path.join(workspace, '.ferst', 'agents') : (opts.dataDir ? path.join(opts.dataDir, 'agents') : null);
  if (!dir) throw new Error('Не задана рабочая папка или dataDir для сохранения роли');
  await fsp.mkdir(dir, { recursive: true });
  const file = path.join(dir, `${name}.md`);
  await fsp.writeFile(file, formatRoleFile({ ...input, name }), 'utf8');
  return publicRole(getSubagentRole(name, { ...opts, workspace }) || { name, ...input, source: 'file', scope: workspace ? 'workspace' : 'profile' });
}

async function removeSubagentRole(name, opts = {}) {
  const key = String(name || '').trim().toLowerCase();
  if (!key || !NAME_RE.test(key)) return false;
  let removed = false;
  for (const { dir, writable } of roleDirs(opts)) {
    if (!writable) continue;
    const file = path.join(dir, `${key}.md`);
    try { await fsp.unlink(file); removed = true; } catch { /* */ }
  }
  return removed;
}

module.exports = {
  BUILTIN_ROLES, parseFrontmatter, parseRoleText, listSubagentRoles, getSubagentRole,
  publicRole, formatRoleFile, saveSubagentRole, removeSubagentRole,
};
