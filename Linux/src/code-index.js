'use strict';
/**
 * Локальный лексический индекс кодовой базы:
 *   - обход workspace и извлечение символов (функции/классы/методы/интерфейсы/типы);
 *   - поиск по файлам, символам и истории git;
 *   - компактная repo-map (дерево файлов + ключевые символы + ветка и последние коммиты);
 *   - атомарное хранение индекса в dataDir/code-index/<sha1(workspace).slice(0,12)>.json.
 * Только встроенные модули Node.js (>=18).
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const INDEX_VERSION = 1;
const DEFAULT_MAX_AGE_MS = 300000;
const HEAD_CHARS = 1200;
const MAX_TREE_DEPTH = 40;
const SKIP_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', 'data', 'out', 'release',
  '__pycache__', 'vendor', 'target', '.next', '.cache', '.venv', 'venv', 'coverage',
  // локальные/служебные каталоги, не относящиеся к исходникам проекта
  'hermesbackend', 'runtime', 'screenshots', 'downloads', 'visualizations', 'ref', 'refs', 'solidcraft', 'os',
]);
const KIND_SHORT = {
  function: 'fn', class: 'class', method: 'method', interface: 'interface', type: 'type',
};

const CONTROL_WORDS = new Set([
  'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'default', 'break', 'continue',
  'return', 'throw', 'try', 'catch', 'finally', 'function', 'class', 'new', 'delete',
  'typeof', 'instanceof', 'void', 'in', 'of', 'this', 'super', 'import', 'export',
  'const', 'let', 'var', 'await', 'yield', 'with', 'debugger', 'true', 'false', 'null',
  'undefined', 'sizeof', 'alignof', 'decltype', 'static_assert', 'foreach', 'lock',
  'using', 'synchronized', 'assert', 'until', 'when', 'match', 'then', 'fi', 'done',
  'esac', 'select', 'time', 'coproc',
]);

/* ------------------------------------------------------------------ */
/* Общие утилиты                                                       */
/* ------------------------------------------------------------------ */

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const i = Math.floor(n);
  if (i < min) return min;
  if (i > max) return max;
  return i;
}

function roundScore(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

function countSymbols(records) {
  let total = 0;
  for (const rec of records || []) {
    if (rec && Array.isArray(rec.symbols)) total += rec.symbols.length;
  }
  return total;
}

function splitLines(text) {
  return String(text == null ? '' : text).split(/\r?\n/);
}

function clipText(text, max = 240) {
  const s = String(text == null ? '' : text);
  if (s.length <= max) return s;
  return s.slice(0, Math.max(0, max - 1)) + '…';
}

function clipSnippet(line, terms, maxLen = 240) {
  const s = String(line == null ? '' : line).replace(/\s+/g, ' ').trim();
  if (s.length <= maxLen) return s;
  const lower = s.toLowerCase();
  let idx = -1;
  for (const t of terms || []) {
    const p = lower.indexOf(t);
    if (p !== -1 && (idx === -1 || p < idx)) idx = p;
  }
  if (idx < 0) return s.slice(0, Math.max(0, maxLen - 1)) + '…';
  const room = Math.max(10, maxLen - 2);
  let start = Math.max(0, idx - Math.floor(room * 0.35));
  start = Math.min(start, Math.max(0, s.length - room));
  const end = Math.min(s.length, start + room);
  return (start > 0 ? '…' : '') + s.slice(start, end) + (end < s.length ? '…' : '');
}

/* ------------------------------------------------------------------ */
/* Токенизация и оценка совпадений                                     */
/* ------------------------------------------------------------------ */

function tokenize(query) {
  const raw = String(query == null ? '' : query).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const long = raw.filter((t) => t.length >= 2);
  const picked = long.length ? long : raw;
  return Array.from(new Set(picked));
}

const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;

/**
 * Чистая оценка совпадения набора терминов с текстом.
 * Возвращает 0 при отсутствии совпадений; больше — лучше.
 */
function scoreMatch(queryTerms, text) {
  const terms = Array.isArray(queryTerms)
    ? queryTerms.map((t) => String(t == null ? '' : t).toLowerCase().trim()).filter(Boolean)
    : tokenize(queryTerms);
  if (!terms.length) return 0;
  const hay = String(text == null ? '' : text).toLowerCase();
  if (!hay) return 0;
  const uniq = Array.from(new Set(terms));
  let score = 0;
  let matched = 0;
  for (const term of uniq) {
    const first = hay.indexOf(term);
    if (first === -1) continue;
    matched++;
    let count = 0;
    let idx = first;
    while (idx !== -1 && count < 16) {
      count++;
      idx = hay.indexOf(term, idx + term.length);
    }
    let s = 10 + Math.min(count, 8) * 2;
    const before = first > 0 ? hay[first - 1] : '';
    const afterIdx = first + term.length;
    const after = afterIdx < hay.length ? hay[afterIdx] : '';
    if (!(before && WORD_CHAR_RE.test(before)) && !(after && WORD_CHAR_RE.test(after))) s += 3;
    score += s;
  }
  if (!matched) return 0;
  if (matched === uniq.length && uniq.length > 1) score += 6;
  return score;
}

/* ------------------------------------------------------------------ */
/* Извлечение символов                                                 */
/* ------------------------------------------------------------------ */

function dedupeSymbols(list) {
  const seen = new Set();
  const out = [];
  for (const s of list || []) {
    if (!s || !s.name) continue;
    const key = `${s.line}:${s.kind}:${s.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name: s.name, kind: s.kind, line: s.line });
  }
  return out;
}

/** Приблизительный подсчёт фигурных скобок в строке (без строк и //-комментариев). */
function braceDelta(line) {
  let d = 0;
  let quote = null;
  let esc = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '/' && line[i + 1] === '/') break;
    if (ch === '{') d++;
    else if (ch === '}') d--;
  }
  return d;
}

function createScopeTracker() {
  const stack = [];
  let depth = 0;
  return {
    enter() { stack.push(depth + 1); },
    inScope() { return stack.length > 0 && depth >= stack[stack.length - 1]; },
    direct() { return stack.length > 0 && depth === stack[stack.length - 1]; },
    advance(line) {
      depth += braceDelta(line);
      if (depth < 0) depth = 0;
      while (stack.length && depth < stack[stack.length - 1]) stack.pop();
    },
  };
}

/* --- JavaScript / TypeScript --- */

const RE_JS_CLASS = /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:declare\s+)?class\s+([A-Za-z_$][\w$]*)/;
const RE_JS_FUNCTION = /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/;
const RE_JS_ARROW = /^\s*(?:export\s+)?(?:declare\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:<[^>]*>\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>/;
const RE_JS_FUNC_EXPR = /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?function\b/;
const RE_JS_INTERFACE = /^\s*(?:export\s+)?(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)/;
const RE_JS_TYPE = /^\s*(?:export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)\b[^=]*=/;
const RE_JS_ENUM = /^\s*(?:export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/;
const RE_JS_METHOD = /^\s*(?:(?:public|private|protected|static|async|get|set|override|readonly|abstract|declare)\s+)*\*?\s*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\([^;]*\)\s*(?::\s*[^{};]+?)?\s*\{/;

function extractJsSymbols(text) {
  const out = [];
  const scopes = createScopeTracker();
  const lines = splitLines(text);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;
    let m;
    if ((m = RE_JS_CLASS.exec(line))) {
      out.push({ name: m[1], kind: 'class', line: lineNo });
      scopes.enter();
      scopes.advance(line);
      continue;
    }
    if (scopes.direct()) {
      m = RE_JS_METHOD.exec(line);
      if (m && !CONTROL_WORDS.has(m[1])) {
        out.push({ name: m[1], kind: 'method', line: lineNo });
        scopes.advance(line);
        continue;
      }
    }
    if ((m = RE_JS_FUNCTION.exec(line))) {
      out.push({ name: m[1], kind: 'function', line: lineNo });
    } else if ((m = RE_JS_ARROW.exec(line))) {
      out.push({ name: m[1], kind: 'function', line: lineNo });
    } else if ((m = RE_JS_FUNC_EXPR.exec(line))) {
      out.push({ name: m[1], kind: 'function', line: lineNo });
    } else if ((m = RE_JS_INTERFACE.exec(line))) {
      out.push({ name: m[1], kind: 'interface', line: lineNo });
    } else if ((m = RE_JS_TYPE.exec(line))) {
      out.push({ name: m[1], kind: 'type', line: lineNo });
    } else if ((m = RE_JS_ENUM.exec(line))) {
      out.push({ name: m[1], kind: 'type', line: lineNo });
    }
    scopes.advance(line);
  }
  return dedupeSymbols(out);
}

/* --- Python --- */

function pyIndent(line) {
  let n = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === ' ') n++;
    else if (ch === '\t') n += 4;
    else break;
  }
  return n;
}

function extractPythonSymbols(text) {
  const out = [];
  const stack = []; // { indent, kind: 'class' | 'def' }
  const lines = splitLines(text);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = pyIndent(raw);
    while (stack.length && indent <= stack[stack.length - 1].indent) stack.pop();
    let m;
    if ((m = /^\s*class\s+([A-Za-z_]\w*)/.exec(raw))) {
      out.push({ name: m[1], kind: 'class', line: i + 1 });
      stack.push({ indent, kind: 'class' });
      continue;
    }
    if ((m = /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\(/.exec(raw))) {
      const inClass = stack.length > 0 && stack[stack.length - 1].kind === 'class';
      out.push({ name: m[1], kind: inClass ? 'method' : 'function', line: i + 1 });
      stack.push({ indent, kind: 'def' });
    }
  }
  return dedupeSymbols(out);
}

/* --- Go --- */

const RE_GO_METHOD = /^\s*func\s*\([^)]*\)\s*([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\(/;
const RE_GO_FUNC = /^\s*func\s+([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\(/;
const RE_GO_TYPE = /^\s*type\s+([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s+(struct|interface)\b/;
const RE_GO_ALIAS = /^\s*type\s+([A-Za-z_]\w*)\b/;

function extractGoSymbols(text) {
  const out = [];
  const lines = splitLines(text);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;
    let m;
    if ((m = RE_GO_METHOD.exec(line))) {
      out.push({ name: m[1], kind: 'method', line: lineNo });
    } else if ((m = RE_GO_FUNC.exec(line))) {
      out.push({ name: m[1], kind: 'function', line: lineNo });
    } else if ((m = RE_GO_TYPE.exec(line))) {
      out.push({ name: m[1], kind: m[2] === 'interface' ? 'interface' : 'type', line: lineNo });
    } else if ((m = RE_GO_ALIAS.exec(line))) {
      out.push({ name: m[1], kind: 'type', line: lineNo });
    }
  }
  return dedupeSymbols(out);
}

/* --- Rust --- */

const RE_RS_IMPL = /^\s*(?:unsafe\s+)?impl\b/;
const RE_RS_TRAIT = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?trait\s+([A-Za-z_]\w*)/;
const RE_RS_STRUCT = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|union|enum)\s+([A-Za-z_]\w*)/;
const RE_RS_TYPE = /^\s*(?:pub(?:\([^)]*\))?\s+)?type\s+([A-Za-z_]\w*)/;
const RE_RS_FN = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+(?:"[^"]*"\s+)?)?fn\s+([A-Za-z_]\w*)/;

function extractRustSymbols(text) {
  const out = [];
  const scopes = createScopeTracker();
  const lines = splitLines(text);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;
    let m;
    if ((m = RE_RS_TRAIT.exec(line))) {
      out.push({ name: m[1], kind: 'interface', line: lineNo });
      scopes.enter();
      scopes.advance(line);
      continue;
    }
    if (RE_RS_IMPL.test(line)) {
      scopes.enter();
      scopes.advance(line);
      continue;
    }
    if ((m = RE_RS_STRUCT.exec(line))) {
      out.push({ name: m[1], kind: 'type', line: lineNo });
    } else if ((m = RE_RS_TYPE.exec(line))) {
      out.push({ name: m[1], kind: 'type', line: lineNo });
    } else if ((m = RE_RS_FN.exec(line))) {
      out.push({ name: m[1], kind: scopes.direct() ? 'method' : 'function', line: lineNo });
    }
    scopes.advance(line);
  }
  return dedupeSymbols(out);
}

/* --- Java / C# --- */

const RE_JVM_TYPE = /^\s*(?:(?:public|private|protected|internal|static|final|abstract|sealed|partial|open|data|file|strictfp|unsafe|ref|readonly|new)\s+)*(class|interface|enum|record|struct)\s+([A-Za-z_]\w*)/;
const RE_JVM_METHOD = /^\s*(?:(?:public|private|protected|internal|static|final|abstract|synchronized|native|default|strictfp|virtual|override|async|sealed|extern|unsafe|new|partial|readonly)\s+)*(?:<[^>]+>\s+)?([A-Za-z_][\w.<>\[\],?]*)\s+([A-Za-z_]\w*)\s*\([^;]*\)\s*(?:throws\s+[\w.,\s]+)?\{/;
const RE_JVM_CTOR = /^\s*(?:(?:public|private|protected|internal)\s+)([A-Z]\w*)\s*\([^;]*\)\s*(?:throws\s+[\w.,\s]+)?\{/;

function extractJvmSymbols(text) {
  const out = [];
  const scopes = createScopeTracker();
  const lines = splitLines(text);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;
    let m;
    if ((m = RE_JVM_TYPE.exec(line))) {
      const kind = m[1] === 'interface' ? 'interface' : m[1] === 'class' || m[1] === 'record' ? 'class' : 'type';
      out.push({ name: m[2], kind, line: lineNo });
      scopes.enter();
      scopes.advance(line);
      continue;
    }
    if ((m = RE_JVM_METHOD.exec(line))) {
      const retOk = m[1] === 'void' || !CONTROL_WORDS.has(m[1]);
      if (retOk && !CONTROL_WORDS.has(m[2])) {
        out.push({ name: m[2], kind: scopes.inScope() ? 'method' : 'function', line: lineNo });
      }
    } else if ((m = RE_JVM_CTOR.exec(line))) {
      if (scopes.inScope()) out.push({ name: m[1], kind: 'method', line: lineNo });
    }
    scopes.advance(line);
  }
  return dedupeSymbols(out);
}

/* --- C / C++ --- */

const RE_C_ENUM_CLASS = /^\s*enum\s+(?:class|struct)\s+([A-Za-z_]\w*)/;
const RE_C_TYPE = /^\s*(?:template\s*<[^>]*>\s*)?(?:typedef\s+)?(class|struct|union|enum)\s+([A-Za-z_]\w*)[^;{]*\{/;
const RE_C_FUNC = /^\s*(?:template\s*<[^>]*>\s*)?(?:(?:static|inline|virtual|explicit|friend|extern|constexpr|consteval|constinit|__forceinline|__inline|mutable)\s+)*(?:[A-Za-z_][\w:<>,.*&\s]*?[\s*&]+)?[*&\s]*([A-Za-z_~]\w*(?:::[A-Za-z_~]\w*)*)\s*\([^;{}]*\)\s*(?:const\s*)?(?:noexcept(?:\s*\([^)]*\))?\s*)?(?:override\s*)?(?:final\s*)?(?::\s*[^{;]+)?\{/;

function extractCSymbols(text) {
  const out = [];
  const scopes = createScopeTracker();
  const lines = splitLines(text);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;
    if (/^\s*#/.test(line)) continue;
    let m;
    if ((m = RE_C_ENUM_CLASS.exec(line))) {
      out.push({ name: m[1], kind: 'type', line: lineNo });
      scopes.enter();
      scopes.advance(line);
      continue;
    }
    if ((m = RE_C_TYPE.exec(line))) {
      out.push({ name: m[2], kind: m[1] === 'class' ? 'class' : 'type', line: lineNo });
      scopes.enter();
      scopes.advance(line);
      continue;
    }
    if ((m = RE_C_FUNC.exec(line))) {
      if (!CONTROL_WORDS.has(m[1])) {
        out.push({ name: m[1], kind: scopes.direct() ? 'method' : 'function', line: lineNo });
      }
    }
    scopes.advance(line);
  }
  return dedupeSymbols(out);
}

/* --- PHP --- */

const RE_PHP_TYPE = /^\s*(?:(?:abstract|final|readonly)\s+)*(class|interface|trait)\s+([A-Za-z_]\w*)/;
const RE_PHP_FUNC = /^\s*(?:(?:public|private|protected|static|abstract|final)\s+)*function\s+&?\s*([A-Za-z_]\w*)\s*\(/;

function extractPhpSymbols(text) {
  const out = [];
  const scopes = createScopeTracker();
  const lines = splitLines(text);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;
    let m;
    if ((m = RE_PHP_TYPE.exec(line))) {
      out.push({ name: m[2], kind: m[1] === 'interface' ? 'interface' : 'class', line: lineNo });
      scopes.enter();
      scopes.advance(line);
      continue;
    }
    if ((m = RE_PHP_FUNC.exec(line))) {
      out.push({ name: m[1], kind: scopes.direct() ? 'method' : 'function', line: lineNo });
    }
    scopes.advance(line);
  }
  return dedupeSymbols(out);
}

/* --- Ruby --- */

function extractRubySymbols(text) {
  const out = [];
  const stack = [];
  const lines = splitLines(text);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = pyIndent(raw);
    while (stack.length && indent <= stack[stack.length - 1]) stack.pop();
    let m;
    if ((m = /^\s*(?:class|module)\s+([A-Z]\w*(?:::[A-Z]\w*)*)/.exec(raw))) {
      out.push({ name: m[1], kind: 'class', line: i + 1 });
      stack.push(indent);
      continue;
    }
    if ((m = /^\s*def\s+(?:self\.)?([A-Za-z_]\w*[!?=]?)/.exec(raw))) {
      out.push({ name: m[1], kind: stack.length ? 'method' : 'function', line: i + 1 });
    }
  }
  return dedupeSymbols(out);
}

/* --- Shell --- */

const RE_SH_FUNCTION = /^\s*function\s+([A-Za-z_][\w-]*)\s*(?:\(\s*\))?\s*\{?/;
const RE_SH_POSIX = /^\s*([A-Za-z_][\w-]*)\s*\(\s*\)\s*\{?/;

function extractShellSymbols(text) {
  const out = [];
  const lines = splitLines(text);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*#/.test(line)) continue;
    let m;
    if ((m = RE_SH_FUNCTION.exec(line)) || (m = RE_SH_POSIX.exec(line))) {
      if (!CONTROL_WORDS.has(m[1])) out.push({ name: m[1], kind: 'function', line: i + 1 });
    }
  }
  return dedupeSymbols(out);
}

/**
 * Чистое извлечение символов из текста файла.
 * @returns {Array<{name:string, kind:string, line:number}>}
 */
function extractSymbols(text, ext) {
  const e = String(ext == null ? '' : ext).toLowerCase().replace(/^\./, '');
  const src = text == null ? '' : String(text);
  switch (e) {
    case 'js': case 'mjs': case 'cjs': case 'jsx': case 'ts': case 'tsx':
      return extractJsSymbols(src);
    case 'py':
      return extractPythonSymbols(src);
    case 'go':
      return extractGoSymbols(src);
    case 'rs':
      return extractRustSymbols(src);
    case 'java': case 'cs':
      return extractJvmSymbols(src);
    case 'cpp': case 'c': case 'h': case 'hpp': case 'cc': case 'cxx': case 'hh':
      return extractCSymbols(src);
    case 'php':
      return extractPhpSymbols(src);
    case 'rb':
      return extractRubySymbols(src);
    case 'sh':
      return extractShellSymbols(src);
    default:
      return [];
  }
}

/* ------------------------------------------------------------------ */
/* Git                                                                 */
/* ------------------------------------------------------------------ */

function runGit(args, cwd, timeout = 15000) {
  return new Promise((resolve) => {
    try {
      execFile('git', args, { cwd, timeout, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
        resolve({ ok: !err, out: String(stdout == null ? '' : stdout) });
      });
    } catch (_) {
      resolve({ ok: false, out: '' });
    }
  });
}

function parseGitLog(out) {
  const commits = [];
  let cur = null;
  const push = () => {
    if (!cur) return;
    cur.body = String(cur.body || '').trim();
    commits.push(cur);
    cur = null;
  };
  for (const line of String(out || '').split(/\r?\n/)) {
    const m = /^([0-9a-f]{40})\t([^\t]*)\t([^\t]*)\t(.*)$/.exec(line);
    if (m) {
      push();
      cur = { hash: m[1], date: m[2], subject: m[3], body: m[4] || '' };
    } else if (cur) {
      cur.body += (cur.body ? '\n' : '') + line;
    }
  }
  push();
  return commits;
}

async function collectGit(workspace) {
  const log = await runGit(['log', '-n', '200', '--pretty=format:%H%x09%aI%x09%s%x09%b'], workspace, 20000);
  const commits = log.ok ? parseGitLog(log.out) : [];
  let branch = '';
  let head = '';
  if (log.ok || commits.length) {
    const b = await runGit(['branch', '--show-current'], workspace, 5000);
    branch = b.ok ? b.out.trim() : '';
    if (!branch) {
      const b2 = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], workspace, 5000);
      if (b2.ok) branch = b2.out.trim();
    }
    if (branch === 'HEAD') branch = 'HEAD (detached)';
    const h = await runGit(['rev-parse', 'HEAD'], workspace, 5000);
    head = h.ok ? h.out.trim() : '';
  }
  if (!head && commits.length) head = commits[0].hash;
  return {
    commits,
    branch,
    head,
    isRepo: Boolean(commits.length || branch || head),
  };
}

async function quickGitHead(workspace) {
  const r = await runGit(['rev-parse', 'HEAD'], workspace, 4000);
  return r.ok ? r.out.trim() : '';
}

/* ------------------------------------------------------------------ */
/* Файлы                                                               */
/* ------------------------------------------------------------------ */

function looksBinary(buf) {
  if (!buf || !buf.length) return false;
  if (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) return true;
  const len = Math.min(buf.length, 8192);
  let suspicious = 0;
  for (let i = 0; i < len; i++) {
    const b = buf[i];
    if (b === 0) return true;
    if (b < 7 || (b > 13 && b < 32 && b !== 27)) suspicious++;
  }
  return suspicious > Math.max(8, len * 0.05);
}

async function readSample(full, size, maxBytes) {
  const limit = Math.max(0, Math.min(size, maxBytes));
  if (limit <= 0) return { buf: Buffer.alloc(0), clipped: size > 0 };
  if (size <= maxBytes) {
    const buf = await fsp.readFile(full);
    return { buf: buf.length > maxBytes ? buf.subarray(0, maxBytes) : buf, clipped: buf.length > maxBytes };
  }
  let fh = null;
  try {
    fh = await fsp.open(full, 'r');
    const buf = Buffer.alloc(limit);
    const res = await fh.read(buf, 0, limit, 0);
    const bytesRead = res && Number.isFinite(res.bytesRead) ? res.bytesRead : 0;
    return { buf: buf.subarray(0, bytesRead), clipped: true };
  } finally {
    if (fh) { try { await fh.close(); } catch (_) { /* ignore */ } }
  }
}

function formatTopSymbols(symbols, max = 4) {
  if (!Array.isArray(symbols) || !symbols.length) return '';
  const picked = [];
  for (const s of symbols) {
    if (!s || !s.name) continue;
    const label = `${KIND_SHORT[s.kind] || s.kind || 'symbol'} ${s.name}`;
    if (!picked.includes(label)) picked.push(label);
    if (picked.length >= max) break;
  }
  return picked.join(', ');
}

const REPO_SCAN_MAX_CHARS = 12 * 1024 * 1024;
const REPO_NAME_RE = /[A-Za-z_$][A-Za-z0-9_$]{1,80}/g;
// Слишком общие имена методов/полей не должны забивать ключевые символы и рёбра графа.
const GENERIC_SYMBOL_NAMES = new Set([
  'get', 'set', 'has', 'add', 'remove', 'delete', 'clear', 'push', 'pop', 'shift', 'unshift',
  'slice', 'splice', 'concat', 'join', 'split', 'trim', 'replace', 'match', 'search', 'includes', 'indexof',
  'map', 'filter', 'reduce', 'foreach', 'some', 'every', 'find', 'findindex', 'sort', 'reverse',
  'open', 'close', 'read', 'write', 'load', 'save', 'run', 'start', 'stop', 'init', 'update', 'render',
  'format', 'parse', 'stringify', 'print', 'log', 'warn', 'error', 'info', 'debug', 'trace',
  'create', 'list', 'reset', 'apply', 'call', 'bind', 'send', 'emit', 'on', 'off', 'once', 'then', 'catch', 'finally',
  'resolve', 'reject', 'next', 'test', 'expect', 'exec', 'keys', 'values', 'entries', 'assign', 'clone', 'copy',
  'merge', 'wait', 'sleep', 'random', 'round', 'floor', 'ceil', 'min', 'max', 'abs', 'pow', 'sqrt', 'now',
  'default', 'constructor', 'tostring', 'valueof', 'length', 'name', 'value', 'type', 'data', 'result', 'item',
  'items', 'options', 'config', 'state', 'props', 'context', 'event', 'events', 'message', 'messages', 'text',
  'path', 'file', 'files', 'index', 'count', 'size', 'id', 'key', 'status', 'ok', 'done', 'current', 'all', 'new',
  'listener', 'handler', 'callback', 'fn', 'cb', 'args', 'params', 'opts', 'err', 'res', 'req', 'ctx', 'val', 'arr',
  'obj', 'str', 'num', 'buf', 'node', 'nodes', 'edge', 'edges', 'link', 'links', 'label', 'title', 'description',
  'position', 'translate', 'rgba', 'box', 'card', 'hover', 'settings', 'mode', 'meta', 'className', 'style', 'class',
  'width', 'height', 'left', 'right', 'top', 'bottom', 'color', 'background', 'display', 'content', 'children', 'parent',
]);
function isGenericSymbolName(name) {
  const s = String(name || '').toLowerCase();
  return !s || s.length < 3 || GENERIC_SYMBOL_NAMES.has(s);
}
const REPO_KIND_WEIGHT = {
  function: 1.6, class: 1.9, method: 1.15, interface: 1.35, type: 1.25, enum: 1.1,
  const: 0.85, let: 0.8, var: 0.75,
};

/**
 * Ранжирование repo-map по связности: считаем упоминания символов в других файлах
 * (аналог graph ranking aider, без tree-sitter и внешних зависимостей).
 */
function rankRepoMap(records) {
  const defs = new Map(); // имя символа → [{ path, line, kind }]
  for (const rec of records) {
    for (const sym of rec.symbols || []) {
      if (!sym || !sym.name) continue;
      const name = String(sym.name);
      let arr = defs.get(name);
      if (!arr) { arr = []; defs.set(name, arr); }
      if (arr.length < 6) arr.push({ path: rec.path, line: sym.line || 0, kind: sym.kind || 'symbol' });
    }
  }
  const refs = new Map();
  const externalRefs = new Map();
  const edgesMap = new Map(); // "source\x00target" → { source, target, weight, symbols: Map(name→count) }
  let scanned = 0;
  for (const rec of records) {
    if (scanned >= REPO_SCAN_MAX_CHARS) break;
    const text = String(rec.content || rec.head || '');
    const part = text.length > 80000 ? text.slice(0, 80000) : text;
    scanned += part.length;
    REPO_NAME_RE.lastIndex = 0;
    let m;
    while ((m = REPO_NAME_RE.exec(part))) {
      const name = m[0];
      const arr = defs.get(name);
      if (!arr || isGenericSymbolName(name)) continue;
      refs.set(name, (refs.get(name) || 0) + 1);
      if (!arr.some((d) => d.path === rec.path)) {
        externalRefs.set(name, (externalRefs.get(name) || 0) + 1);
        for (const d of arr) {
          if (!d.path || d.path === rec.path) continue;
          const key = rec.path + '\x00' + d.path;
          let edge = edgesMap.get(key);
          if (!edge) {
            edge = { source: rec.path, target: d.path, weight: 0, symbols: new Map() };
            edgesMap.set(key, edge);
          }
          edge.weight += 1;
          edge.symbols.set(name, (edge.symbols.get(name) || 0) + 1);
        }
      }
    }
  }
  const scored = records.map((rec) => {
    const syms = Array.isArray(rec.symbols) ? rec.symbols : [];
    let ext = 0;
    let total = 0;
    const rankedSym = syms.map((s) => {
      const r = refs.get(s.name) || 0;
      const ex = externalRefs.get(s.name) || 0;
      const kw = REPO_KIND_WEIGHT[s.kind] || 1;
      ext += ex * kw;
      total += r * kw * 0.2;
      return { ...s, _refs: r, _ext: ex };
    });
    rankedSym.sort((a, b) => (b._ext - a._ext) || (b._refs - a._refs) || String(a.name).localeCompare(String(b.name)));
    const depth = String(rec.path || '').split('/').length;
    const base = path.basename(String(rec.path || '')).toLowerCase();
    let score = ext * 2.2 + total + Math.min(6, rankedSym.length * 0.4) + Math.min(3, Math.log10((rec.lines || 0) + 1));
    if (depth === 1) score += 1.2;
    else if (depth === 2) score += 0.5;
    if (/^(index|main|app|server|cli|agent|core|api)\.(js|ts|py|go|rs|java|rb|php|c|cpp)$/.test(base)) score += 1.5;
    if (/^Linux\//i.test(String(rec.path || ''))) score *= 0.6;
    if (/(^|\/)(vendor|static|monaco|excalidraw|luckysheet|plotly|winbox)\//i.test(String(rec.path || '')) || /\.min\.(js|css)$/i.test(String(rec.path || ''))) score *= 0.25;
    if (/(^|\/)(tests?|__tests__|specs?)\//i.test(rec.path) || /\.(test|spec)\.[^.]+$/i.test(rec.path)) score *= 0.45;
    if (/\.(md|markdown|txt|rst)$/i.test(rec.path)) score *= 0.55;
    return { rec, score, rankedSym };
  });
  scored.sort((a, b) => (b.score - a.score) || String(a.rec.path).localeCompare(String(b.rec.path)));
  const keySymbols = [];
  for (const [name, arr] of defs) {
    if (isGenericSymbolName(name)) continue;
    const ex = externalRefs.get(name) || 0;
    const total = refs.get(name) || 0;
    if (total < 2 && ex < 1) continue;
    const d = arr[0];
    if (d.kind === 'method') continue;
    const kw = REPO_KIND_WEIGHT[d.kind] || 1;
    keySymbols.push({ name, path: d.path, line: d.line, kind: d.kind, ext: ex, score: ex * 3 + total + kw * 2 });
  }
  keySymbols.sort((a, b) => (b.score - a.score) || (b.ext - a.ext) || a.name.localeCompare(b.name));
  const edges = Array.from(edgesMap.values()).map((e) => ({
    source: e.source,
    target: e.target,
    weight: e.weight,
    symbols: Array.from(e.symbols.entries())
      .sort((a, b) => (b[1] - a[1]) || String(a[0]).localeCompare(String(b[0])))
      .slice(0, 8)
      .map(([name, count]) => ({ name, count })),
  })).sort((a, b) => (b.weight - a.weight) || String(a.source).localeCompare(String(b.source)) || String(a.target).localeCompare(String(b.target)));
  return { scored, keySymbols, edges };
}

/* ------------------------------------------------------------------ */
/* CodeIndex                                                           */
/* ------------------------------------------------------------------ */

class CodeIndex {
  constructor({ root = process.cwd(), dataDir = null, getWorkspace = null } = {}) {
    this.root = path.resolve(String(root || process.cwd()));
    this.dataDir = dataDir ? path.resolve(String(dataDir)) : path.join(this.root, 'data');
    this.getWorkspace = typeof getWorkspace === 'function' ? getWorkspace : null;
  }

  workspace() {
    let ws = null;
    if (this.getWorkspace) {
      try { ws = this.getWorkspace(); } catch (_) { ws = null; }
    }
    if (!ws) ws = this.root;
    return path.resolve(this.root, String(ws));
  }

  _indexPath(workspace) {
    const digest = crypto.createHash('sha1').update(String(workspace)).digest('hex').slice(0, 12);
    return path.join(this.dataDir, 'code-index', `${digest}.json`);
  }

  async _load() {
    const ws = this.workspace();
    const file = this._indexPath(ws);
    try {
      const raw = await fsp.readFile(file, 'utf8');
      const data = JSON.parse(raw);
      if (!data || data.version !== INDEX_VERSION || data.workspace !== ws || !Array.isArray(data.files)) return null;
      return data;
    } catch (_) {
      return null;
    }
  }

  async _save(index) {
    const file = this._indexPath(index.workspace);
    const dir = path.dirname(file);
    await fsp.mkdir(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(index), 'utf8');
    try {
      await fsp.rename(tmp, file);
    } catch (err) {
      try {
        await fsp.unlink(file);
        await fsp.rename(tmp, file);
      } catch (err2) {
        try { await fsp.unlink(tmp); } catch (_) { /* ignore */ }
        throw err2 || err;
      }
    }
  }

  async _isStale(index, maxAgeMs = DEFAULT_MAX_AGE_MS) {
    if (!index) return true;
    const builtMs = Date.parse(index.builtAt || '');
    if (!Number.isFinite(builtMs)) return true;
    const limit = Number.isFinite(Number(maxAgeMs)) ? Number(maxAgeMs) : DEFAULT_MAX_AGE_MS;
    const age = Date.now() - builtMs;
    if (limit <= 0 || age > limit || age < -60000) return true;
    if (index.isRepo) {
      const head = await quickGitHead(index.workspace);
      if ((index.head || '') !== head) return true;
    }
    return false;
  }

  async build({ force = false, maxFiles = 4000, maxFileBytes = 160000 } = {}) {
    const workspace = this.workspace();
    const builtAt = new Date().toISOString();
    const limitFiles = clampInt(maxFiles, 1, 100000, 4000);
    const limitBytes = clampInt(maxFileBytes, 0, 20 * 1024 * 1024, 160000);

    let st = null;
    try { st = await fsp.stat(workspace); } catch (_) { st = null; }
    if (!st || !st.isDirectory()) {
      return {
        ok: false, workspace, files: 0, indexed: 0, symbols: 0, commits: 0,
        builtAt, truncated: false, error: `Рабочая папка не найдена: ${workspace}`,
      };
    }

    const prev = force ? null : await this._load();
    const prevByPath = new Map();
    if (prev && Array.isArray(prev.files)) {
      for (const rec of prev.files) {
        if (rec && typeof rec.path === 'string') prevByPath.set(rec.path, rec);
      }
    }

    const dataDirResolved = path.resolve(this.dataDir);
    const found = [];
    let truncated = false;

    const visit = async (dir, depth) => {
      if (depth > MAX_TREE_DEPTH) return;
      if (found.length >= limitFiles) { truncated = true; return; }
      let entries;
      try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch (_) { return; }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const ent of entries) {
        if (found.length >= limitFiles) { truncated = true; return; }
        const full = path.join(dir, ent.name);
        if (ent.isSymbolicLink()) continue;
        if (ent.isDirectory()) {
          if (SKIP_DIRS.has(ent.name.toLowerCase())) continue;
          if (path.resolve(full) === dataDirResolved) continue;
          await visit(full, depth + 1);
        } else if (ent.isFile()) {
          found.push(full);
        }
      }
    };
    await visit(workspace, 0);

    const records = [];
    for (const full of found) {
      let rel;
      try { rel = path.relative(workspace, full).split(path.sep).join('/'); } catch (_) { continue; }
      if (!rel) continue;
      let stat;
      try { stat = await fsp.stat(full); } catch (_) { continue; }
      if (!stat.isFile()) continue;

      const ext = path.extname(rel).toLowerCase();
      const cached = prevByPath.get(rel);
      if (
        cached &&
        cached.mtimeMs === stat.mtimeMs &&
        cached.bytes === stat.size &&
        typeof cached.content === 'string' &&
        Array.isArray(cached.symbols)
      ) {
        records.push(cached);
        continue;
      }

      let sample;
      try { sample = await readSample(full, stat.size, limitBytes); } catch (_) { continue; }
      if (looksBinary(sample.buf)) continue;

      let text = sample.buf.toString('utf8');
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
      const lines = text.length ? text.split(/\r?\n/).length : 0;
      const symbols = extractSymbols(text, ext).map((s) => ({
        name: s.name, kind: s.kind, line: s.line, path: rel,
      }));
      if (sample.clipped) truncated = true;

      records.push({
        path: rel,
        ext,
        bytes: stat.size,
        mtimeMs: stat.mtimeMs,
        lines,
        symbols,
        head: text.slice(0, HEAD_CHARS),
        content: text,
      });
    }

    const git = await collectGit(workspace);
    const index = {
      version: INDEX_VERSION,
      workspace,
      builtAt,
      truncated,
      branch: git.branch || '',
      head: git.head || '',
      isRepo: git.isRepo,
      files: records,
      commits: git.commits,
    };

    const summary = {
      ok: true,
      workspace,
      files: records.length,
      indexed: records.length,
      symbols: countSymbols(records),
      commits: git.commits.length,
      builtAt,
      truncated,
    };

    try {
      await this._save(index);
    } catch (err) {
      return { ...summary, ok: false, error: `Не удалось сохранить индекс: ${err && err.message ? err.message : err}` };
    }
    return summary;
  }

  async ensureFresh({ maxAgeMs = DEFAULT_MAX_AGE_MS } = {}) {
    const index = await this._load();
    if (!index || await this._isStale(index, maxAgeMs)) {
      const res = await this.build();
      return { ...res, built: true };
    }
    const records = Array.isArray(index.files) ? index.files : [];
    return {
      ok: true,
      built: false,
      workspace: index.workspace,
      files: records.length,
      indexed: records.length,
      symbols: countSymbols(records),
      commits: Array.isArray(index.commits) ? index.commits.length : 0,
      builtAt: index.builtAt || null,
      path: this._indexPath(index.workspace),
    };
  }

  async status() {
    const ws = this.workspace();
    const file = this._indexPath(ws);
    const index = await this._load();
    if (!index) {
      return {
        ok: true, indexed: 0, workspace: ws, files: 0, symbols: 0,
        commits: 0, builtAt: null, path: file, stale: true,
      };
    }
    const records = Array.isArray(index.files) ? index.files : [];
    return {
      ok: true,
      indexed: records.length,
      workspace: ws,
      files: records.length,
      symbols: countSymbols(records),
      commits: Array.isArray(index.commits) ? index.commits.length : 0,
      builtAt: index.builtAt || null,
      path: file,
      stale: await this._isStale(index, DEFAULT_MAX_AGE_MS),
    };
  }

  async search(query, { limit = 10, includeGit = true } = {}) {
    const workspace = this.workspace();
    const terms = tokenize(query);
    const lim = Number(limit);
    const max = Number.isFinite(lim) && lim > 0 ? Math.min(100, Math.floor(lim)) : 10;

    let index = await this._load();
    if (!index) {
      try { await this.build(); } catch (_) { /* ignore */ }
      index = await this._load();
    }
    if (!index) return { ok: false, workspace, results: [] };
    if (!terms.length) return { ok: true, workspace, results: [] };

    const results = [];
    for (const rec of index.files || []) {
      if (!rec || !rec.path) continue;
      const content = typeof rec.content === 'string' ? rec.content : (rec.head || '');
      const pathScore = scoreMatch(terms, rec.path) * 3;
      const contentScore = content ? scoreMatch(terms, content) : 0;
      let fileScore = pathScore + contentScore;
      let bestLine = 0;
      let bestLineText = '';
      let lines = null;

      if (contentScore > 0) {
        lines = content.split(/\r?\n/);
        let bestS = 0;
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          if (!line) continue;
          const low = line.toLowerCase();
          let any = false;
          for (const t of terms) {
            if (low.includes(t)) { any = true; break; }
          }
          if (!any) continue;
          const s = scoreMatch(terms, line);
          if (s > bestS) {
            bestS = s;
            bestLine = i + 1;
            bestLineText = line;
          }
        }
        if (bestLine > 0) fileScore += 2 + Math.min(bestS, 30) * 0.15;
      }

      if (fileScore > 0) {
        results.push({
          type: 'file',
          path: rec.path,
          line: bestLine,
          name: path.basename(rec.path),
          kind: 'file',
          snippet: bestLine > 0 ? clipSnippet(bestLineText, terms, 240) : '',
          score: roundScore(fileScore),
        });
      }

      for (const sym of rec.symbols || []) {
        if (!sym || !sym.name) continue;
        const symMatch = scoreMatch(terms, sym.name);
        if (symMatch <= 0) continue;
        let symScore = symMatch * 3.2;
        if (pathScore > 0) symScore += Math.min(pathScore, 20) * 0.25;
        let code = '';
        if (sym.line > 0) {
          if (!lines) lines = content ? content.split(/\r?\n/) : [];
          const l = lines[sym.line - 1];
          if (l) code = clipSnippet(l, terms, 240);
        }
        results.push({
          type: 'symbol',
          path: rec.path,
          line: sym.line || 0,
          name: sym.name,
          kind: sym.kind || 'symbol',
          snippet: code || `${sym.kind || 'symbol'} ${sym.name}`,
          score: roundScore(symScore),
        });
      }
    }

    if (includeGit) {
      const hashTerms = terms.filter((t) => /^[0-9a-f]{3,40}$/.test(t));
      for (const c of index.commits || []) {
        if (!c) continue;
        const hash = String(c.hash || '');
        const hashLower = hash.toLowerCase();
        const subject = String(c.subject || '');
        const body = String(c.body || '');
        const msgScore = scoreMatch(terms, `${subject}\n${body}`) * 1.4;
        let hashScore = 0;
        for (const t of hashTerms) {
          if (hashLower.startsWith(t)) hashScore += t.length >= 7 ? 60 : 35;
          else if (t.length >= 4 && hashLower.includes(t)) hashScore += 15;
        }
        const score = msgScore + hashScore;
        if (score <= 0) continue;
        const short = hash.slice(0, 7);
        const date = String(c.date || '').slice(0, 10);
        let snippet = `${short}${date ? ' ' + date : ''} — ${subject}`;
        const bodyFlat = body.replace(/\s+/g, ' ').trim();
        if (bodyFlat) snippet += `\n${clipText(bodyFlat, 240)}`;
        results.push({
          type: 'commit',
          path: '',
          line: 0,
          name: subject || short,
          kind: 'commit',
          snippet: snippet.slice(0, 420),
          score: roundScore(score),
          hash,
        });
      }
    }

    results.sort((a, b) => (
      b.score - a.score ||
      String(a.path || '').localeCompare(String(b.path || '')) ||
      (a.line || 0) - (b.line || 0) ||
      String(a.name || '').localeCompare(String(b.name || ''))
    ));
    return { ok: true, workspace, results: results.slice(0, max) };
  }

  async repoMap({ maxChars = 6000, rebuild = false } = {}) {
    const workspace = this.workspace();
    const limit = clampInt(maxChars, 1, 200000, 6000);
    if (rebuild) await this.build({ force: true });
    else await this.ensureFresh();

    const index = await this._load();
    const basename = path.basename(workspace) || workspace;
    if (!index) return clipText(`${basename} — индекс кодовой базы недоступен`, limit);

    const records = (index.files || []).slice().sort((a, b) => String(a.path || '').localeCompare(String(b.path || '')));
    const ranking = rankRepoMap(records);
    const totalSymbols = countSymbols(records);
    const lines = [`${basename} — ${records.length} файлов, ${totalSymbols} символов`];

    if (index.isRepo || index.branch || (Array.isArray(index.commits) && index.commits.length)) {
      lines.push(`Ветка: ${index.branch || '—'}`);
      const commits = (index.commits || []).slice(0, 5);
      if (commits.length) {
        lines.push('Последние коммиты:');
        for (const c of commits) {
          const date = String(c.date || '').slice(0, 10);
          lines.push(`  ${String(c.hash || '').slice(0, 7)}${date ? ' ' + date : ''} ${clipText(c.subject || '', 100)}`);
        }
      }
    }

    if (ranking.keySymbols.length) {
      lines.push('Ключевые символы (по связности):');
      for (const s of ranking.keySymbols.slice(0, 10)) {
        lines.push(`  ${KIND_SHORT[s.kind] || s.kind || 'symbol'} ${s.name} — ${s.path}${s.line ? ':' + s.line : ''} (ссылок: ${s.ext})`);
      }
    }

    lines.push('Файлы (по важности):');
    for (const item of ranking.scored) {
      const rec = item.rec;
      const syms = formatTopSymbols(item.rankedSym, 4);
      lines.push(syms ? `${rec.path} — ${syms}` : `${rec.path}`);
    }
    if (!records.length) lines.push('  (файлы не найдены)');

    let out = lines.join('\n');
    if (out.length > limit) {
      out = out.slice(0, Math.max(0, limit - 1)).replace(/\s+$/, '') + '…';
    }
    return out;
  }

  /** Структурированные данные для визуализации карты кода (узлы-файлы, рёбра ссылок, ключевые символы). */
  async repoGraph({ maxNodes = 120, maxLinks = 360, rebuild = false } = {}) {
    const workspace = this.workspace();
    const nodeLimit = clampInt(maxNodes, 5, 800, 120);
    const linkLimit = clampInt(maxLinks, 10, 4000, 360);
    if (rebuild) await this.build({ force: true });
    else await this.ensureFresh();
    const index = await this._load();
    if (!index) {
      return {
        workspace, builtAt: null,
        stats: { workspace, files: 0, symbols: 0, nodes: 0, links: 0, totalLinks: 0, commits: 0, branch: '', isRepo: false, truncated: false, maxNodes: nodeLimit, generatedAt: Date.now() },
        nodes: [], links: [], keySymbols: [],
      };
    }
    const records = Array.isArray(index.files) ? index.files : [];
    const ranking = rankRepoMap(records);
    const totalSymbols = countSymbols(records);
    const picked = ranking.scored.slice(0, nodeLimit);
    const nodes = picked.map((item, idx) => {
      const rec = item.rec || {};
      const rawPath = String(rec.path || '');
      const segs = rawPath.split('/');
      return {
        id: rawPath,
        path: rawPath,
        name: path.basename(rawPath),
        dir: path.dirname(rawPath).replace(/\\/g, '/').replace(/^\.$/, ''),
        topDir: segs.length > 1 ? segs[0] : '(root)',
        ext: rec.ext || path.extname(rawPath),
        lines: Number(rec.lines) || 0,
        bytes: Number(rec.bytes) || 0,
        score: roundScore(item.score),
        rank: idx + 1,
        incoming: 0,
        outgoing: 0,
        symbols: (item.rankedSym || [])
          .filter((s) => !isGenericSymbolName(s.name))
          .slice(0, 12)
          .map((s) => ({
            name: s.name, kind: s.kind || 'symbol', line: Number(s.line) || 0,
            refs: Number(s._refs) || 0, external: Number(s._ext) || 0,
          })),
      };
    });
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const allShownLinks = [];
    for (const edge of ranking.edges || []) {
      if (!byId.has(edge.source) || !byId.has(edge.target)) continue;
      allShownLinks.push(edge);
    }
    const links = allShownLinks.slice(0, linkLimit);
    for (const l of links) {
      const s = byId.get(l.source);
      const t = byId.get(l.target);
      if (s) s.outgoing += 1;
      if (t) t.incoming += 1;
    }
    const keySymbols = (ranking.keySymbols || []).slice(0, 24).map((s) => ({
      name: s.name, path: s.path, line: s.line, kind: s.kind, ext: s.ext, refs: s.score,
    }));
    return {
      workspace: index.workspace || workspace,
      builtAt: index.builtAt || null,
      stats: {
        workspace: index.workspace || workspace,
        files: records.length,
        symbols: totalSymbols,
        nodes: nodes.length,
        links: links.length,
        totalLinks: allShownLinks.length,
        commits: Array.isArray(index.commits) ? index.commits.length : 0,
        branch: index.branch || '',
        isRepo: !!index.isRepo,
        truncated: !!index.truncated,
        maxNodes: nodeLimit,
        generatedAt: Date.now(),
      },
      nodes,
      links,
      keySymbols,
    };
  }
}

module.exports = { CodeIndex, extractSymbols, scoreMatch, rankRepoMap };
