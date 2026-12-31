'use strict';
/** Суб-агенты: delegate_task */

module.exports = [
  {
    name: 'delegate_task',
    description: 'Делегировать задачу суб-агенту: изолированная копия тебя (свежий диалог без истории основного чата), которая выполнит задачу инструментами и вернёт готовый результат. Используй для независимых подзадач, объёмных исследований (много вызовов инструментов) и всего, что не должно засорять основной диалог. Суб-агент не может делегировать дальше. Рискованные действия суб-агента (команды и т.п.) требуют подтверждения в чате родителя. Результат вернётся текстом.',
    parameters: {
      type: 'object',
      properties: {
        goal: { type: 'string', description: 'Чёткая формулировка задачи для суб-агента' },
        context: { type: 'string', description: 'Контекст: что уже известно, ограничения, пути' },
        tools: { type: 'array', items: { type: 'string' }, description: 'Ограничить набор инструментов суб-агента (по умолчанию — все, кроме delegate_task)' },
        max_steps: { type: 'number', description: 'Лимит шагов с инструментами (необязательно; по умолчанию без лимита, защита от зацикливания работает)' },
        background: { type: 'boolean', description: 'true — запустить суб-агента в фоне и сразу продолжить работу основного агента (можно запускать несколько параллельно; результат придёт автоматически отдельным сообщением). false/не указано — дождаться результата (несколько вызовов в одном шаге всё равно выполняются параллельно).' },
        model: { type: 'string', description: 'Необязательно: ID или название сохранённой модели для этого суб-агента (список — в разделе «Модели для делегирования» системного промпта). Если не указано — используется модель суб-агентов из настроек или основная.' },
        agent: { type: 'string', description: 'Необязательно: имя именованной роли суб-агента (reviewer, researcher, tester, coder или роль из .ferst/agents/<имя>.md). Роль задаёт системный промпт, инструменты, лимит шагов и модель.' },
        worktree: { type: 'boolean', description: 'true — выполнить суб-агента в изолированном git worktree (отдельная ветка); после завершения изменения автоматически вливаются в текущую ветку, при конфликте ветка сохраняется для ручного разбора. Требует git-репозиторий.' },
      },
      required: ['goal'],
    },
    async execute(args, ctx) {
      if (!ctx.agent) throw new Error('суб-агенты недоступны');
      const goal = String(args.goal || '').trim();
      if (!goal) throw new Error('goal пустой');
      const roleNameRaw = String(args.agent || args.role || '').trim();
      let role = null;
      if (roleNameRaw) {
        if (typeof ctx.resolveSubagentRole !== 'function') throw new Error('Роли суб-агентов недоступны');
        role = ctx.resolveSubagentRole(roleNameRaw, ctx.root);
        if (!role) throw new Error(`Роль суб-агента не найдена: ${roleNameRaw}`);
      }
      const rawModel = String(args.model || (role && role.model) || '').trim();
      let modelId = null;
      if (rawModel) {
        if (typeof ctx.resolveModelRef !== 'function') throw new Error('Выбор модели для суб-агента недоступен');
        modelId = ctx.resolveModelRef(rawModel);
        if (!modelId) throw new Error(`Модель для суб-агента не найдена: ${rawModel}`);
      }
      const rawSteps = Number(args.max_steps);
      const allowedTools = Array.isArray(args.tools) && args.tools.length
        ? args.tools.map(String)
        : (role && Array.isArray(role.tools) && role.tools.length ? role.tools.slice() : null);
      const maxSteps = rawSteps > 0 ? Math.min(Math.max(Math.round(rawSteps), 1), 200) : (Number(role && role.maxSteps) || 0);
      const useWorktree = args.worktree === true || (role && role.isolation === 'worktree');
      const roleName = role ? role.name : null;
      const rolePrompt = role ? role.prompt || '' : '';
      if (args.background === true && typeof ctx.launchBackgroundSubagent === 'function') {
        const rec = await ctx.launchBackgroundSubagent({
          goal,
          context: String(args.context || ''),
          allowedTools,
          maxSteps,
          modelId,
          roleName,
          rolePrompt,
          worktree: useWorktree,
          parentSession: ctx.session || null,
          workspace: ctx.root || null,
        });
        return `Суб-агент запущен в фоне (${rec.id}, статус: ${rec.status}${rec.roleName ? ', роль: ' + rec.roleName : ''}${rec.modelName ? ', модель: ' + rec.modelName : ''}). Продолжай свои шаги параллельно — результат фонового суб-агента придёт автоматически отдельным сообщением, когда он завершится.`;
      }
      let wt = null;
      if (useWorktree) {
        if (typeof ctx.createSubagentWorktree !== 'function') throw new Error('Worktree-изоляция недоступна');
        const id = 'sub-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
        wt = await ctx.createSubagentWorktree({ repoRoot: ctx.root, id });
        if (!wt || !wt.ok) throw new Error('Не удалось создать worktree: ' + ((wt && wt.error) || 'неизвестная ошибка'));
      }
      let res = null;
      try {
        res = await ctx.agent.runSub({
          goal,
          context: String(args.context || ''),
          allowedTools,
          maxSteps,
          modelId,
          roleName,
          rolePrompt,
          parentSession: ctx.session || null,
          signal: ctx.signal || undefined,
          workspace: wt ? wt.path : (ctx.root || null),
          // Подтверждения рискованных действий суб-агента показываются пользователю в чате родителя
          confirm: typeof ctx.confirm === 'function' ? ctx.confirm : null,
        });
      } finally {
        if (wt && typeof ctx.finishSubagentWorktree === 'function') {
          try {
            const merged = await ctx.finishSubagentWorktree({
              repoRoot: wt.repoRoot, worktree: wt,
              message: `INFINITY-AGENT subagent ${roleName || 'task'}: ${goal.slice(0, 72).replace(/\s+/g, ' ')}`,
            });
            if (res && typeof res === 'object') res.worktreeMerge = merged;
          } catch (e) { if (res && typeof res === 'object') res.worktreeMerge = { ok: false, error: e.message || String(e) }; }
        }
      }
      let head = `Суб-агент завершил работу за ${res.steps} ${res.steps === 1 ? 'шаг' : res.steps < 5 ? 'шага' : 'шагов'}:\n\n`;
      if (res.worktreeMerge) {
        const m = res.worktreeMerge;
        head += `[worktree: ${m.ok ? (m.merged ? 'изменения влиты в ' + (m.branch || 'ветку') + (m.diffStat ? '\n' + m.diffStat : '') : 'изменений нет') : (m.conflict ? 'конфликт слияния, ветка сохранена: ' + m.branch + '. ' + (m.hint || '') : 'ошибка merge: ' + (m.error || ''))}]\n\n`;
      }
      return head + (res.result || '(пустой ответ)');
    },
  },
];
