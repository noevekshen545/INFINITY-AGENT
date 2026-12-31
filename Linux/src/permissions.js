'use strict';
/**
 * Политика разрешений для «опасных» инструментов.
 *
 * Режимы (settings.permissions.mode):
 *   ask      — спрашивать пользователя перед каждым рискованным вызовом (по умолчанию);
 *   auto     — разрешать всё без вопросов (прежнее поведение);
 *   readonly — запрещать все рискованные инструменты (только чтение).
 *
 * Правила (settings.permissions.rules): [{ tool: 'run_command', action: 'allow'|'deny', pattern?: 'regex' }].
 * deny-правила проверяются раньше allow; без pattern правило действует на весь инструмент.
 * Если пользователя нет онлайн (cron, фон) и режим ask — рискованный вызов запрещается,
 * пока на него нет явного allow-правила.
 */
/** Инструменты с побочными эффектами вне рабочей папки/с повышенным риском. */
const RISKY_TOOLS = {
  run_command: 'выполнение команды в терминале',
  run_background: 'запуск фонового процесса',
  run_ps1: 'выполнение PowerShell-скрипта (.ps1)',
  run_rpc_script: 'выполнение Python RPC-скрипта (может вызывать инструменты агента)',
  pc_mouse: 'управление мышью',
  pc_keyboard: 'ввод с клавиатуры',
  pc_launch: 'запуск программы или открытие файла/URL',
  pc_window: 'управление окнами (фокус, закрытие, перемещение)',
  install_plugin: 'установка внешнего плагина (код получит права INFINITY-AGENT)',
  create_tool: 'создание или изменение инструмента (JS/Python-код с правами INFINITY-AGENT)',
  create_plugin: 'создание или изменение плагина (код с правами INFINITY-AGENT)',
  enable_plugin: 'включение плагина (загрузка его кода)',
  remove_plugin: 'удаление плагина',
  unkernel_fs_write: 'запись файлов в песочнице unkernel',
  unkernel_fs_delete: 'удаление файлов в песочнице unkernel',
  unkernel_guest_exec: 'выполнение команды в песочнице unkernel',
  git_commit: 'создание коммита в git',
  git_init: 'инициализация git-репозитория',
  cron_add: 'создание задачи по расписанию (она будет работать без пользователя)',
  delete_file: 'удаление файла или папки (в корзину или безвозвратно)',
  delete_skill: 'удаление навыка из skills/',
  archive_restore: 'восстановление инструмента или навыка из архива (код снова станет активным)',
  lsp_rename: 'переименование символа во всех файлах проекта (изменение кода)',
  rl_step: 'шаг RL-окружения (может выполнять shell-команды в песочнице)',
  rl_run: 'запуск RL-эпизодов с выполнением команд в песочнице',
};

const MODES = ['ask', 'auto', 'readonly'];
const ACTIONS = ['allow', 'deny'];

function normalizeMode(mode) {
  return MODES.includes(mode) ? mode : 'ask';
}

function normalizeRules(rules) {
  if (!Array.isArray(rules)) return [];
  const out = [];
  for (const r of rules) {
    if (!r || typeof r !== 'object') continue;
    const tool = String(r.tool || '').trim();
    const action = String(r.action || '').trim();
    if (!tool || !ACTIONS.includes(action)) continue;
    const rule = { tool: tool.slice(0, 80), action };
    if (r.pattern) rule.pattern = String(r.pattern).slice(0, 200);
    if (r.createdAt) rule.createdAt = Number(r.createdAt) || Date.now();
    out.push(rule);
  }
  return out.slice(0, 200);
}

/** Короткое описание аргументов для карточки подтверждения и правил. */
function previewArgs(tool, args) {
  if (!args || typeof args !== 'object') return String(args ?? '').slice(0, 300);
  const keysByTool = {
    run_command: ['command', 'cwd'],
    run_background: ['command', 'cwd'],
    run_ps1: ['script', 'args', 'params', 'cwd'],
    run_rpc_script: ['script', 'cwd', 'code'],
    pc_launch: ['target', 'args'],
    pc_window: ['window', 'action'],
    pc_mouse: ['action', 'x', 'y', 'button'],
    pc_keyboard: ['action', 'text', 'keys', 'key'],
    create_tool: ['name', 'language', 'description'],
    create_plugin: ['slug', 'name', 'description'],
    install_plugin: ['url', 'path'],
    enable_plugin: ['name'],
    remove_plugin: ['name'],
    git_commit: ['message'],
    git_init: [],
    cron_add: ['name', 'schedule', 'type', 'prompt', 'command'],
    unkernel_fs_write: ['path'],
    unkernel_fs_delete: ['path'],
    unkernel_guest_exec: ['cmd', 'command'],
    delete_file: ['path', 'recursive'],
    delete_skill: ['name'],
  };
  const keys = keysByTool[tool] || Object.keys(args);
  const parts = [];
  for (const k of keys) {
    if (args[k] === undefined || args[k] === null) continue;
    let v = typeof args[k] === 'string' ? args[k] : JSON.stringify(args[k]);
    if (v === undefined) continue;
    if (v.length > 220) v = v.slice(0, 220) + '…';
    if (k === 'code' || k === 'html') v = `[${v.length} симв.]`;
    parts.push(`${k}: ${v}`);
  }
  for (const [k, val] of Object.entries(args)) {
    if (keys.includes(k) || parts.length >= 8) continue;
    const s = String(typeof val === 'string' ? val : JSON.stringify(val)).slice(0, 120);
    parts.push(`${k}: ${s}`);
  }
  return parts.join(' · ').slice(0, 500);
}

/** Основной текст аргумента для проверки правил-шаблонов (например, сама команда без префикса «command: »). */
function matchTextFor(tool, args) {
  if (!args || typeof args !== 'object') return '';
  const key = {
    run_command: 'command', run_background: 'command', git_commit: 'message',
    pc_launch: 'target', cron_add: 'command',
  }[tool];
  if (key && typeof args[key] === 'string') return args[key];
  if (tool === 'run_ps1') {
    const a = Array.isArray(args.args) ? args.args.join(' ') : (typeof args.args === 'string' ? args.args : '');
    const p = args.params && typeof args.params === 'object' && !Array.isArray(args.params)
      ? Object.entries(args.params).map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' ')
      : '';
    return [args.script || '', a, p].filter(Boolean).join(' ').trim();
  }
  if (tool === 'install_plugin') return String(args.url || args.path || '');
  if (tool === 'run_rpc_script') return [args.script || '', args.code || ''].join(' ').trim();
  if (tool === 'create_tool' || tool === 'create_plugin') return `${args.name || args.slug || ''} ${args.description || ''}`.trim();
  if (tool === 'cron_add' && typeof args.prompt === 'string') return args.prompt;
  return '';
}

class PermissionManager {
  /**
   * @param {object} opts.getSettings — () => settings (объект с полем permissions)
   * @param {function} [opts.onRulesChange] — сохранить rules (rules) => void
   */
  constructor({ getSettings, onRulesChange = null } = {}) {
    this.getSettings = typeof getSettings === 'function' ? getSettings : () => ({});
    this.onRulesChange = typeof onRulesChange === 'function' ? onRulesChange : null;
  }

  config() {
    let s = {};
    try { s = this.getSettings() || {}; } catch { s = {}; }
    const p = s.permissions && typeof s.permissions === 'object' ? s.permissions : {};
    return { mode: normalizeMode(p.mode), rules: normalizeRules(p.rules) };
  }

  mode() { return this.config().mode; }
  rules() { return this.config().rules; }

  isRisky(tool) {
    return Object.prototype.hasOwnProperty.call(RISKY_TOOLS, String(tool || ''));
  }
  reasonFor(tool) { return RISKY_TOOLS[String(tool || '')] || ''; }

  _ruleMatches(rule, tool, argsPreview, matchText = '') {
    if (rule.tool !== '*' && rule.tool !== tool) return false;
    if (rule.pattern) {
      try {
        const re = new RegExp(String(rule.pattern), 'i');
        return re.test(String(argsPreview || '')) || (!!matchText && re.test(String(matchText)));
      } catch { return false; }
    }
    return true;
  }

  /**
   * Решение без запроса пользователя.
   * @returns {{effect:'allow'|'deny'|'ask', code:string, message?:string, rule?:object}}
   */
  evaluate({ tool, argsPreview = '', matchText = '', interactive = true } = {}) {
    const name = String(tool || '');
    if (!this.isRisky(name)) return { effect: 'allow', code: 'safe' };
    const { mode, rules } = this.config();
    const why = RISKY_TOOLS[name];
    if (mode === 'readonly') {
      return { effect: 'deny', code: 'readonly', message: `Инструмент «${name}» (${why}) запрещён: в настройках включён режим «Только чтение».` };
    }
    for (const r of rules) {
      if (r.action === 'deny' && this._ruleMatches(r, name, argsPreview, matchText)) {
        return { effect: 'deny', code: 'rule', rule: r, message: `Инструмент «${name}» (${why}) запрещён правилом настроек${r.pattern ? ` (шаблон: ${r.pattern})` : ''}.` };
      }
    }
    if (mode === 'auto') return { effect: 'allow', code: 'auto' };
    for (const r of rules) {
      if (r.action === 'allow' && this._ruleMatches(r, name, argsPreview, matchText)) {
        return { effect: 'allow', code: 'rule', rule: r };
      }
    }
    if (!interactive) {
      return {
        effect: 'deny', code: 'unattended',
        message: `Инструмент «${name}» (${why}) требует подтверждения пользователя, но сейчас пользователя нет онлайн (cron/фон/суб-агент без чата). ` +
          'Попроси пользователя выполнить действие вручную или разреши инструмент в настройках (режим «Разрешать всё» или правило «Разрешать»).',
      };
    }
    return { effect: 'ask', code: 'ask' };
  }

  /** Добавить правило (возвращает true, если добавлено). */
  addRule(rule) {
    const tool = String((rule && rule.tool) || '').trim().slice(0, 80);
    const action = String((rule && rule.action) || '').trim();
    if (!tool || !ACTIONS.includes(action)) return false;
    const { rules } = this.config();
    const pattern = rule.pattern ? String(rule.pattern).slice(0, 200) : undefined;
    const exists = rules.some((r) => r.tool === tool && r.action === action && (r.pattern || '') === (pattern || ''));
    if (!exists) {
      rules.push({ tool, action, ...(pattern ? { pattern } : {}), createdAt: Date.now() });
      if (this.onRulesChange) {
        try { this.onRulesChange(rules); } catch { /* сохранение не должно ломать */ }
      }
    }
    return true;
  }

  removeRule(index) {
    const { rules } = this.config();
    const i = Number(index);
    if (!Number.isInteger(i) || i < 0 || i >= rules.length) return false;
    rules.splice(i, 1);
    if (this.onRulesChange) { try { this.onRulesChange(rules); } catch { /* */ } }
    return true;
  }

  /** Изменить режим (через onRulesChange-совместимый колбэк сервер делает сам; helper для тестов). */
  setMode(mode) {
    return normalizeMode(mode);
  }

  summary() {
    const { mode, rules } = this.config();
    return { mode, rules, riskyTools: Object.keys(RISKY_TOOLS) };
  }
}

module.exports = { PermissionManager, RISKY_TOOLS, MODES, normalizeMode, normalizeRules, previewArgs, matchTextFor };
