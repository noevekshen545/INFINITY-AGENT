'use strict';
/**
 * Пользовательские слэш-команды в стиле OpenCode: markdown-файлы с frontmatter.
 * Ищутся в:
 *   <profileDataDir>/commands/**\/*.md          — глобальные команды профиля (низший приоритет)
 *   <workspace>/.opencode/commands/**\/*.md     — проектные команды OpenCode
 *   <workspace>/.opencode/command/**\/*.md      — legacy-папка OpenCode
 *   <workspace>/.ferst/commands/**\/*.md        — проектные команды INFINITY-AGENT (высший приоритет)
 * Имя команды — путь файла без .md (вложенные папки → /team/review).
 * В теле поддерживаются: $ARGUMENTS, $1..$N (последний забирает остаток аргументов),
 * shell-блоки !`команда` (выполняются в рабочей папке, вывод подставляется) и fallback:
 * если плейсхолдеров нет — аргументы дописываются в конец промпта.
 */
const fs = require('fs');
const path = require('path');
const { sliceSafe } = require('./textsafe');

const CMD_NAME_RE = /^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*$/i;
const FRONT_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;
const MAX_COMMANDS = 200;

function unquote(v) {
  let s = String(v === undefined || v === null ? '' : v).trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  } else {
    // незакавыченное значение: убираем комментарий " # ..."
    const i = s.search(/\s+#/);
    if (i >= 0) s = s.slice(0, i).trim();
  }
  return s;
}

function parseFrontmatterBlock(block) {
  const meta = {};
  for (const line of String(block || '').split(/\r?\n/)) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    meta[m[1].toLowerCase()] = unquote(m[2]);
  }
  return meta;
}

function boolValue(v, def = false) {
  if (v === undefined || v === null || v === '') return def;
  const s = String(v).trim().toLowerCase();
  if (['true', 'yes', '1', 'on', 'да'].includes(s)) return true;
  if (['false', 'no', '0', 'off', 'нет'].includes(s)) return false;
  return def;
}

/** Разобрать markdown-файл команды (frontmatter + шаблон). */
function parseCommandMarkdown(text, fallbackName = '') {
  const src = String(text || '').replace(/^\uFEFF/, '');
  let meta = {};
  let body = src;
  const fm = FRONT_RE.exec(src);
  if (fm) {
    meta = parseFrontmatterBlock(fm[1]);
    body = src.slice(fm[0].length);
  }
  const sub = meta.subagent !== undefined ? meta.subagent : meta.subtask;
  const agent = String(meta.agent || '').trim().toLowerCase();
  return {
    name: String(fallbackName || '').toLowerCase(),
    description: sliceSafe(meta.description || '', 200),
    agent: agent === 'plan' ? 'plan' : '',
    model: sliceSafe(meta.model || '', 120),
    subagent: boolValue(sub, false),
    argsHint: sliceSafe(meta['argument-hint'] || meta.args || '', 80),
    template: body.replace(/^\s+|\s+$/g, ''),
    meta,
  };
}

/** Каталоги команд в порядке возрастания приоритета (поздние перекрывают ранние). */
function commandDirs({ dataDir = null, workspace = null } = {}) {
  const dirs = [];
  if (dataDir) dirs.push({ dir: path.join(dataDir, 'commands'), scope: 'profile' });
  if (workspace) {
    dirs.push({ dir: path.join(workspace, '.opencode', 'commands'), scope: 'project' });
    dirs.push({ dir: path.join(workspace, '.opencode', 'command'), scope: 'project' });
    dirs.push({ dir: path.join(workspace, '.ferst', 'commands'), scope: 'project' });
  }
  return dirs;
}

function walkMd(dir, base = '', out = []) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    if (out.length >= MAX_COMMANDS) break;
    if (e.name.startsWith('.')) continue;
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'node_modules') continue;
      walkMd(abs, base ? base + '/' + e.name : e.name, out);
    } else if (e.isFile() && e.name.toLowerCase().endsWith('.md')) {
      const rel = (base ? base + '/' + e.name : e.name).replace(/\.md$/i, '').replace(/\\/g, '/').toLowerCase();
      if (rel.length <= 64 && CMD_NAME_RE.test(rel)) out.push({ name: rel, file: abs });
    }
  }
  return out;
}

/** Загрузить пользовательские команды (учитывая приоритет источников). */
function loadCustomCommands({ dataDir = null, workspace = null } = {}) {
  const found = new Map();
  for (const { dir, scope } of commandDirs({ dataDir, workspace })) {
    for (const f of walkMd(dir)) {
      try {
        const parsed = parseCommandMarkdown(fs.readFileSync(f.file, 'utf8'), f.name);
        if (!parsed.template) continue;
        found.set(f.name, { ...parsed, name: f.name, file: f.file, scope });
      } catch { /* битый файл пропускаем */ }
    }
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Публичное описание команды для API/автодополнения (без шаблона и абсолютных путей). */
function publicCommand(cmd) {
  if (!cmd) return null;
  return {
    name: cmd.name, description: cmd.description || '', argsHint: cmd.argsHint || '',
    hasArgs: /\$ARGUMENTS(?![A-Za-z0-9_])|\$\d+/.test(cmd.template || ''),
    agent: cmd.agent || '', model: cmd.model || '', subagent: !!cmd.subagent,
    scope: cmd.scope || 'project', file: path.basename(cmd.file || ''),
  };
}

/** Разбить строку аргументов на токены (кавычки группируют, кавычки убираются). */
function splitArgs(raw) {
  const s = String(raw === undefined || raw === null ? '' : raw).trim();
  if (!s) return [];
  const out = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) { quote = null; continue; }
      if (ch === '\\' && quote === '"' && i + 1 < s.length && (s[i + 1] === '"' || s[i + 1] === '\\')) { cur += s[++i]; continue; }
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = ''; }
      continue;
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

/** Подставить $ARGUMENTS и $1..$N (без запуска shell-блоков). */
function expandArgsText(template, argsRaw) {
  const raw = String(argsRaw === undefined || argsRaw === null ? '' : argsRaw).trim();
  let out = String(template || '');
  const namedRe = /\$ARGUMENTS(?![A-Za-z0-9_])/g;
  const hasNamed = namedRe.test(out);
  namedRe.lastIndex = 0;
  const nums = [];
  let m;
  const numRe = /\$(\d+)/g;
  while ((m = numRe.exec(out)) !== null) {
    const n = Number(m[1]);
    if (n >= 1) nums.push(n);
  }
  const hasNum = nums.length > 0;
  if (hasNamed) out = out.replace(namedRe, () => raw);
  if (hasNum) {
    const tokens = splitArgs(raw);
    const maxN = Math.max(...nums);
    const vals = {};
    for (let i = 1; i <= maxN; i++) {
      vals[i] = i < maxN ? (tokens[i - 1] || '') : tokens.slice(i - 1).join(' ');
    }
    out = out.replace(/\$(\d+)/g, (all, d) => {
      const n = Number(d);
      return n >= 1 && vals[n] !== undefined ? vals[n] : all;
    });
  }
  // Fallback OpenCode: нет плейсхолдеров, а аргументы есть — дописываем их в конец
  if (!hasNamed && !hasNum && raw) out = out.replace(/\s+$/, '') + '\n\n' + raw;
  return out;
}

/**
 * Развернуть шаблон команды: аргументы, затем shell-блоки !`команда` (если передан runShell).
 * runShell(cmd) → Promise<string> — вывод команды.
 */
async function expandTemplate(template, argsRaw, { runShell = null } = {}) {
  const out = expandArgsText(template, argsRaw);
  if (typeof runShell !== 'function' || !out.includes('!`')) return out;
  const re = /!`([^`]+)`/g;
  let result = '';
  let last = 0;
  let m;
  while ((m = re.exec(out)) !== null) {
    result += out.slice(last, m.index);
    const cmd = m[1].trim();
    let text = '';
    try {
      const r = await runShell(cmd);
      text = r === undefined || r === null ? '' : String(r);
    } catch (e) {
      text = `[ошибка команды: ${e.message || e}]`;
    }
    result += text;
    last = m.index + m[0].length;
  }
  result += out.slice(last);
  return result;
}

module.exports = {
  CMD_NAME_RE, parseCommandMarkdown, commandDirs, loadCustomCommands, publicCommand,
  splitArgs, expandArgsText, expandTemplate,
};
