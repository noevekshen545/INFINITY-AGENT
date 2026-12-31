'use strict';
/**
 * Git-инструменты агента: статус, diff, лог, инициализация, добавление и коммит.
 * Работают в рабочей папке сессии; git вызывается через execFile без shell-инъекций.
 */
const { execFile } = require('child_process');
const { previewArgs } = require('../permissions');

/** Проверка имени ветки/ref: буквы/цифры/._/- (включая кириллицу), без ведущего дефиса и «..». */
function validRefName(name, label = 'Имя') {
  const n = String(name || '').trim();
  if (!n) throw new Error(`${label}: пустое значение`);
  if (n.startsWith('-') || n.includes('..') || !/^[A-Za-z0-9А-Яа-яЁё._\/-]{1,100}$/.test(n)) {
    throw new Error(`${label} «${n}»: недопустимое имя (разрешены буквы, цифры, _ . / -, без ведущего дефиса и «..»)`);
  }
  return n;
}

/** Внутреннее подтверждение для разрушительных git-операций, когда инструмент в целом не «рискованный». */
async function askConfirm(ctx, tool, args, reason) {
  if (typeof ctx.confirm !== 'function') {
    throw new Error(`Действие «${tool}» (${reason}) требует подтверждения пользователя, но пользователь не онлайн (cron/фон). Выполни его вручную в чате.`);
  }
  const ans = await ctx.confirm({
    tool, argsPreview: previewArgs(tool, args), reason,
    sessionId: (ctx.session && ctx.session.id) || null,
  });
  if (!ans || ans.decision === 'deny') {
    throw new Error(`ОТКАЗ ПОЛЬЗОВАТЕЛЯ: пользователь не разрешил «${tool}» (${reason}). Не повторяй это действие.`);
  }
  return ans;
}

function runGit(args, cwd, timeout = 30000) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      const out = String(stdout || '');
      const errText = String(stderr || '');
      if (err && err.code === 'ENOENT') {
        resolve({ ok: false, missing: true, code: -1, out, err: 'Git не найден на этой машине (установи Git for Windows и перезапусти INFINITY-AGENT).' });
        return;
      }
      if (err && err.killed) {
        resolve({ ok: false, code: -1, out, err: 'Команда git превысила таймаут.' });
        return;
      }
      resolve({ ok: !err, code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, out, err: errText });
    });
  });
}

async function ensureRepo(cwd) {
  const r = await runGit(['rev-parse', '--is-inside-work-tree'], cwd, 10000);
  if (r.missing) return { repo: false, missing: true, message: r.err };
  if (!r.ok || !/true/i.test(r.out)) return { repo: false, missing: false, message: 'Рабочая папка не является git-репозиторием. Создай репозиторий инструментом git_init.' };
  return { repo: true, missing: false, message: '' };
}

function clip(text, max = 20000) {
  const s = String(text || '');
  return s.length > max ? s.slice(0, max) + `\n… [обрезано, всего ${s.length} символов]` : s;
}

function fmtResult(r, emptyText) {
  const parts = [];
  if (r.out && r.out.trim()) parts.push(clip(r.out.trimEnd()));
  if (r.err && r.err.trim()) parts.push((parts.length ? '--- stderr ---\n' : '') + clip(r.err.trimEnd(), 6000));
  if (!parts.length) return emptyText;
  if (!r.ok) return `git завершился с кодом ${r.code}:\n` + parts.join('\n');
  return parts.join('\n');
}

module.exports = [
  {
    name: 'git_status',
    description: 'Показать состояние git-репозитория в рабочей папке: текущая ветка, изменённые/новые/удалённые файлы (git status --short --branch).',
    parameters: { type: 'object', properties: {}, required: [] },
    async execute(args, ctx) {
      const chk = await ensureRepo(ctx.root);
      if (!chk.repo) return chk.message;
      const r = await runGit(['status', '--short', '--branch'], ctx.root);
      return fmtResult(r, 'Рабочее дерево чистое (изменений нет).');
    },
  },
  {
    name: 'git_diff',
    description: 'Показать различия изменений в git-репозитории (git diff). staged=true — только проиндексированные изменения; stat=true — краткая сводка по файлам; path — ограничить конкретным файлом/папкой.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Файл или папка (необязательно)' },
        staged: { type: 'boolean', description: 'Показать staged-изменения (git diff --staged)' },
        stat: { type: 'boolean', description: 'Только статистика (git diff --stat)' },
      },
      required: [],
    },
    async execute(args, ctx) {
      const chk = await ensureRepo(ctx.root);
      if (!chk.repo) return chk.message;
      const gitArgs = ['-c', 'core.quotepath=false', 'diff', '--no-color'];
      if (args.staged) gitArgs.push('--staged');
      if (args.stat) gitArgs.push('--stat');
      if (args.path) gitArgs.push('--', String(args.path));
      const r = await runGit(gitArgs, ctx.root);
      return fmtResult(r, args.staged ? 'Проиндексированных изменений нет.' : 'Незакоммиченных изменений нет.');
    },
  },
  {
    name: 'git_log',
    description: 'Показать последние коммиты репозитория (одной строкой: хеш, автор, дата, сообщение).',
    parameters: {
      type: 'object',
      properties: { limit: { type: 'number', description: 'Сколько коммитов показать (по умолчанию 15, максимум 100)' } },
      required: [],
    },
    async execute(args, ctx) {
      const chk = await ensureRepo(ctx.root);
      if (!chk.repo) return chk.message;
      const n = Math.max(1, Math.min(Math.round(Number(args.limit) || 15), 100));
      const r = await runGit(['-c', 'core.quotepath=false', 'log', `-n${n}`, '--date=short', '--pretty=format:%h %ad %an: %s'], ctx.root);
      if (!r.ok && /does not have any commits|unknown revision|bad default revision/i.test(r.err || '')) return 'В репозитории ещё нет коммитов.';
      return fmtResult(r, 'Коммитов пока нет.');
    },
  },
  {
    name: 'git_init',
    description: 'Инициализировать git-репозиторий в рабочей папке (git init) и создать .gitignore с типовыми исключениями (node_modules, .env, *.log и т. п.), если его нет.',
    parameters: { type: 'object', properties: {}, required: [] },
    async execute(args, ctx) {
      const chk = await ensureRepo(ctx.root);
      if (chk.repo) return 'Репозиторий уже инициализирован в этой папке.';
      if (chk.missing) return chk.message;
      const r = await runGit(['init'], ctx.root);
      if (!r.ok) return fmtResult(r, 'Не удалось инициализировать репозиторий.');
      let note = fmtResult(r, 'git init выполнен.');
      try {
        const fs = require('fs');
        const path = require('path');
        const gi = path.join(ctx.root, '.gitignore');
        if (!fs.existsSync(gi)) {
          fs.writeFileSync(gi, ['node_modules/', '.env', '.env.*', '*.log', 'dist/', 'build/', '__pycache__/', '.DS_Store', 'Thumbs.db', ''].join('\n'), 'utf8');
          note += '\nСоздан .gitignore (node_modules, .env, логи, сборки).';
        }
      } catch { /* необязательно */ }
      return note;
    },
  },
  {
    name: 'git_add',
    description: 'Проиндексировать изменения для коммита (git add). paths — список файлов/папок; по умолчанию добавить все изменения в рабочей папке (git add -A).',
    parameters: {
      type: 'object',
      properties: {
        paths: { type: 'array', items: { type: 'string' }, description: 'Файлы или папки для индексации (необязательно; по умолчанию все изменения)' },
      },
      required: [],
    },
    async execute(args, ctx) {
      const chk = await ensureRepo(ctx.root);
      if (!chk.repo) return chk.message;
      const paths = Array.isArray(args.paths) ? args.paths.map(String).filter(Boolean) : [];
      const gitArgs = ['-c', 'core.quotepath=false', 'add', '--'];
      if (paths.length) gitArgs.push(...paths); else gitArgs.push('-A');
      const r = await runGit(gitArgs, ctx.root);
      if (!r.ok) return fmtResult(r, 'git add не выполнен.');
      const st = await runGit(['status', '--short'], ctx.root);
      return 'Изменения проиндексированы.' + (st.out && st.out.trim() ? '\n' + clip(st.out.trimEnd(), 4000) : '');
    },
  },
  {
    name: 'git_commit',
    description: 'Создать коммит из проиндексированных изменений (git commit -m). add_all=true — сначала проиндексировать все изменения (git add -A). Требует подтверждения пользователя в режиме «Спрашивать». После коммита верни пользователю хеш и краткое описание.',
    parameters: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'Осмысленное сообщение коммита' },
        add_all: { type: 'boolean', description: 'Проиндексировать все изменения перед коммитом (git add -A)' },
      },
      required: ['message'],
    },
    async execute(args, ctx) {
      const chk = await ensureRepo(ctx.root);
      if (!chk.repo) return chk.message;
      const message = String(args.message || '').trim();
      if (!message) throw new Error('message пустой');
      if (args.add_all) {
        const add = await runGit(['-c', 'core.quotepath=false', 'add', '-A'], ctx.root);
        if (!add.ok) return fmtResult(add, 'git add -A не выполнен.');
      }
      const r = await runGit(['-c', 'core.quotepath=false', 'commit', '-m', message], ctx.root);
      if (!r.ok && /nothing to commit|no changes added/i.test(`${r.out}\n${r.err}`)) return 'Нечего коммитить: нет проиндексированных изменений (используй git_add или add_all=true).';
      if (!r.ok && /Please tell me who you are/i.test(`${r.out}\n${r.err}`)) {
        return 'Git не смог создать коммит: не настроены user.name / user.email. Выполни в терминале: git config --global user.name "Имя" и git config --global user.email "email@example.com", затем повтори коммит.';
      }
      if (!r.ok) return fmtResult(r, 'Коммит не создан.');
      const hash = await runGit(['rev-parse', '--short', 'HEAD'], ctx.root);
      const stat = await runGit(['show', '--stat', '--oneline', '--no-color', 'HEAD'], ctx.root);
      return `Коммит создан: ${(hash.out || '').trim()}\n${clip((stat.out || r.out || '').trimEnd(), 4000)}`;
    },
  },
  {
    name: 'git_show',
    description: 'Показать коммит/объект git (git show): метаданные, статистику и diff. ref — коммит, тег или ветка (по умолчанию HEAD); path — ограничить конкретным файлом/папкой; stat=true — только статистика изменений без полного diff.',
    parameters: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'Коммит/тег/ветка (по умолчанию HEAD)' },
        path: { type: 'string', description: 'Ограничить файлом или папкой (необязательно)' },
        stat: { type: 'boolean', description: 'Только статистика изменений (без diff)' },
      },
      required: [],
    },
    async execute(args, ctx) {
      const chk = await ensureRepo(ctx.root);
      if (!chk.repo) return chk.message;
      const ref = String(args.ref || '').trim() || 'HEAD';
      if (ref.startsWith('-')) throw new Error('ref не должен начинаться с дефиса');
      const gitArgs = ['-c', 'core.quotepath=false', 'show', '--no-color'];
      if (args.stat) gitArgs.push('--stat');
      gitArgs.push(ref);
      if (args.path) gitArgs.push('--', String(args.path));
      const r = await runGit(gitArgs, ctx.root);
      if (!r.ok && /does not have any commits|unknown revision|bad default revision|ambiguous argument/i.test(`${r.out}\n${r.err}`)) {
        return `Не удалось показать «${ref}»: ${(r.err || r.out || '').trim().split(/\r?\n/)[0] || 'объект не найден'}. Проверь ref через git_log.`;
      }
      return fmtResult(r, 'Пусто.');
    },
  },
  {
    name: 'git_branch',
    description: 'Работа с ветками git. action: "list" (по умолчанию) — список веток с последними коммитами; "create" — создать ветку name (без переключения); "switch" — переключиться на существующую ветку name; "delete" — удалить ветку name (force=true — удалить даже с неслитыми коммитами; требует подтверждения пользователя). Для создания и переключения сразу используй git_checkout {ref: name, create: true}.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'create', 'switch', 'delete'], description: 'Действие (по умолчанию list)' },
        name: { type: 'string', description: 'Имя ветки (для create/switch/delete)' },
        force: { type: 'boolean', description: 'Для delete: удалить силой (-D), даже если коммиты не слиты' },
      },
      required: [],
    },
    async execute(args, ctx) {
      const chk = await ensureRepo(ctx.root);
      if (!chk.repo) return chk.message;
      const action = ['list', 'create', 'switch', 'delete'].includes(args.action) ? args.action : 'list';
      if (action === 'list') {
        const r = await runGit(['-c', 'core.quotepath=false', 'branch', '-vv'], ctx.root);
        return fmtResult(r, 'Веток пока нет (возможно, в репозитории ещё нет коммитов).');
      }
      const name = validRefName(args.name, 'Имя ветки');
      if (action === 'create') {
        const r = await runGit(['branch', name], ctx.root);
        if (!r.ok) return fmtResult(r, 'Ветка не создана.');
        return `Ветка «${name}» создана. Переключиться: git_branch action:"switch" name:"${name}" (или git_checkout {ref:"${name}"}).`;
      }
      if (action === 'switch') {
        let r = await runGit(['switch', name], ctx.root);
        if (!r.ok && /invalid reference|not a valid|did not match/i.test(`${r.out}\n${r.err}`)) r = await runGit(['checkout', name], ctx.root);
        if (!r.ok && /local changes|would be overwritten/i.test(`${r.out}\n${r.err}`)) {
          return `Не удалось переключиться на «${name}»: есть незакоммиченные изменения, конфликтующие с переключением. Закоммить их (git_add → git_commit), спрячь (git_stash action:"push") или отмени (git_restore).\n\n` + fmtResult(r, '');
        }
        return fmtResult(r, `Переключились на ветку «${name}».`);
      }
      // delete
      const force = !!args.force;
      await askConfirm(ctx, 'git_branch', { action, name, force }, force ? `удаление ветки «${name}» силой (неслитые коммиты будут потеряны)` : `удаление ветки «${name}»`);
      const r = await runGit(['branch', force ? '-D' : '-d', name], ctx.root);
      if (!r.ok && /not fully merged/i.test(`${r.out}\n${r.err}`)) {
        return `Ветка «${name}» не удалена: в ней есть неслитые коммиты. Если они точно не нужны — повтори с force:true (потребуется подтверждение).`;
      }
      if (!r.ok) return fmtResult(r, `Ветка «${name}» не удалена.`);
      return `Ветка «${name}» удалена${force ? ' (force)' : ''}.${(r.out || r.err || '').trim() ? ' ' + (r.out || r.err || '').trim() : ''}`;
    },
  },
  {
    name: 'git_stash',
    description: 'Git stash для временного сохранения незакоммиченных изменений. action: "list" (по умолчанию) — список stash-записей; "push" — спрятать текущие изменения (message — описание; include_untracked=true — включая новые неотслеживаемые файлы); "pop" — вернуть последнюю запись и удалить её из stash; "apply" — вернуть, оставив в stash; "drop" — удалить последнюю запись из stash (требует подтверждения пользователя).',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'push', 'pop', 'apply', 'drop'], description: 'Действие (по умолчанию list)' },
        message: { type: 'string', description: 'Для push: сообщение stash-записи' },
        include_untracked: { type: 'boolean', description: 'Для push: включить новые неотслеживаемые файлы (-u)' },
      },
      required: [],
    },
    async execute(args, ctx) {
      const chk = await ensureRepo(ctx.root);
      if (!chk.repo) return chk.message;
      const action = ['list', 'push', 'pop', 'apply', 'drop'].includes(args.action) ? args.action : 'list';
      if (action === 'list') {
        const r = await runGit(['-c', 'core.quotepath=false', 'stash', 'list'], ctx.root);
        return fmtResult(r, 'Stash пуст.');
      }
      if (action === 'push') {
        const gitArgs = ['stash', 'push'];
        if (args.include_untracked) gitArgs.push('-u');
        if (args.message) gitArgs.push('-m', String(args.message).slice(0, 200));
        const r = await runGit(gitArgs, ctx.root);
        if (/No local changes to save/i.test(`${r.out}\n${r.err}`)) return 'Нечего прятать: в рабочем дереве нет изменений.';
        if (!r.ok) return fmtResult(r, 'Не удалось спрятать изменения.');
        const list = await runGit(['stash', 'list', '-n1'], ctx.root);
        return `Изменения спрятаны в stash.${list.out && list.out.trim() ? '\n' + list.out.trim() : ''}\nВернуть: git_stash action:"pop".`;
      }
      if (action === 'pop' || action === 'apply') {
        const r = await runGit(['stash', action], ctx.root);
        if (!r.ok && /No stash entries/i.test(`${r.out}\n${r.err}`)) return 'Stash пуст — возвращать нечего.';
        if (!r.ok && /conflict|CONFLICT/i.test(`${r.out}\n${r.err}`)) {
          return `При возврате stash возник конфликт — изменения нужно разрешить вручную (git status → git_diff), stash ${action === 'pop' ? 'остался в списке' : 'сохранён'}.\n\n` + fmtResult(r, '');
        }
        return fmtResult(r, action === 'pop' ? 'Последний stash применён и удалён из списка.' : 'Последний stash применён (запись осталась в stash).');
      }
      // drop
      await askConfirm(ctx, 'git_stash', { action: 'drop' }, 'удаление последней записи stash (изменения в ней будут потеряны)');
      const r = await runGit(['stash', 'drop'], ctx.root);
      if (!r.ok && /No stash entries/i.test(`${r.out}\n${r.err}`)) return 'Stash пуст — удалять нечего.';
      if (!r.ok) return fmtResult(r, 'Не удалось удалить запись stash.');
      return `Запись stash удалена.${(r.out || '').trim() ? ' ' + (r.out || '').trim() : ''}`;
    },
  },
  {
    name: 'git_restore',
    description: 'Отменить изменения в файлах (git restore). ВНИМАНИЕ: без staged=true незакоммиченные правки в указанных файлах будут ПОТЕРЯНЫ — действие всегда требует подтверждения пользователя. paths — список файлов/папок (обязательно). staged=true — только убрать файлы из индекса (git restore --staged), правки в файлах сохраняются. source — взять версию из указанного коммита/ветки (--source).',
    parameters: {
      type: 'object',
      properties: {
        paths: { type: 'array', items: { type: 'string' }, description: 'Файлы или папки относительно рабочей папки' },
        staged: { type: 'boolean', description: 'Только убрать из индекса (git restore --staged)' },
        source: { type: 'string', description: 'Источник версии: коммит/ветка/тег (--source)' },
      },
      required: ['paths'],
    },
    async execute(args, ctx) {
      const chk = await ensureRepo(ctx.root);
      if (!chk.repo) return chk.message;
      const paths = Array.isArray(args.paths) ? args.paths.map(String).filter(Boolean) : [];
      if (!paths.length) throw new Error('paths пустой — укажи файлы или папки');
      const gitArgs = ['-c', 'core.quotepath=false', 'restore'];
      if (args.staged) gitArgs.push('--staged');
      if (args.source) gitArgs.push('--source=' + validRefName(args.source, 'source'));
      const reason = args.staged
        ? 'убрать файлы из индекса git (git restore --staged)'
        : `отменить незакоммиченные изменения в файлах (${paths.slice(0, 5).join(', ')}${paths.length > 5 ? '…' : ''}) — они будут потеряны`;
      await askConfirm(ctx, 'git_restore', { paths, staged: !!args.staged, source: args.source || '' }, reason);
      gitArgs.push('--', ...paths);
      const r = await runGit(gitArgs, ctx.root);
      return fmtResult(r, args.staged ? 'Файлы убраны из индекса (правки в них сохранены).' : 'Изменения в файлах отменены.');
    },
  },
  {
    name: 'git_checkout',
    description: 'git checkout: переключиться на ветку/коммит/тег (ref) или создать ветку и переключиться на неё (create=true, git checkout -b). Если указан paths — восстановить эти файлы из ref (незакоммиченные правки в них будут потеряны; требует подтверждения пользователя).',
    parameters: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'Ветка, тег или коммит (или имя новой ветки при create:true)' },
        create: { type: 'boolean', description: 'Создать ветку ref и переключиться на неё (git checkout -b)' },
        paths: { type: 'array', items: { type: 'string' }, description: 'Файлы/папки, которые восстановить из ref (необязательно)' },
      },
      required: ['ref'],
    },
    async execute(args, ctx) {
      const chk = await ensureRepo(ctx.root);
      if (!chk.repo) return chk.message;
      const ref = validRefName(args.ref, 'ref');
      const paths = Array.isArray(args.paths) ? args.paths.map(String).filter(Boolean) : [];
      if (paths.length) {
        await askConfirm(ctx, 'git_checkout', { ref, paths }, `восстановить файлы (${paths.slice(0, 5).join(', ')}${paths.length > 5 ? '…' : ''}) из «${ref}» — незакоммиченные правки в них будут потеряны`);
        const r = await runGit(['-c', 'core.quotepath=false', 'checkout', ref, '--', ...paths], ctx.root);
        return fmtResult(r, `Файлы восстановлены из «${ref}».`);
      }
      const gitArgs = ['-c', 'core.quotepath=false', 'checkout'];
      if (args.create) gitArgs.push('-b');
      gitArgs.push(ref);
      const r = await runGit(gitArgs, ctx.root);
      if (!r.ok) {
        if (/local changes|would be overwritten/i.test(`${r.out}\n${r.err}`)) {
          return `Не удалось переключиться на «${ref}»: есть незакоммиченные изменения, конфликтующие с переключением. Закоммить их (git_add → git_commit), спрячь (git_stash action:"push") или отмени (git_restore).\n\n` + fmtResult(r, '');
        }
        return fmtResult(r, `Переключиться на «${ref}» не удалось.`);
      }
      const info = (r.err || r.out || '').trim();
      return `Переключились на «${ref}»${args.create ? ' (ветка создана)' : ''}.${info ? '\n' + info.split(/\r?\n/).slice(0, 6).join('\n') : ''}`;
    },
  },
];
