'use strict';
/**
 * Инструменты памяти:
 *   memory_write — заметка в .md (обратная совместимость);
 *   memory_search — поиск по памяти (совместимый алиас);
 *   recall — гибридный поиск FTS5 + HRR по фактам, событиям, саммари и заметкам;
 *   memory_update — структурированные факты с версионированием;
 *   memory_summarize — дерево саммари (ход → сессия → тема).
 */

const KIND_LABEL = {
  fact: 'факт', event: 'событие архива', summary: 'саммари',
  memory: 'память', session: 'сессия', project: 'проект (agent.md)',
};

function formatResults(results) {
  const semMark = (r) => (r && String(r.via || '').includes('sem') ? ` · семантика${r.semSim != null ? ' ' + r.semSim : ''}` : '');
  return results.map((r, i) => {
    if (r.kind === 'fact') {
      const tags = (r.tags || []).length ? ` · теги: ${r.tags.join(', ')}` : '';
      const assoc = r.via && r.via.includes('hrr') ? ` · ассоциация HRR ${r.assocScore != null ? r.assocScore : ''}` : '';
      return `${i + 1}. [факт #${r.factId}: ${r.subject} · ${r.attribute}] = ${r.value}${tags} (score=${r.score}${assoc}${semMark(r)})\n   ${r.snippet}`;
    }
    if (r.kind === 'event') {
      const who = r.tool ? `инструмент ${r.tool}` : (r.role || 'событие');
      return `${i + 1}. [событие #${r.eventId} · ${who}${r.sessionId ? ' · сессия ' + r.sessionId : ''}] (score=${r.score})\n   ${r.snippet}`;
    }
    if (r.kind === 'summary') {
      const lvl = r.level === 'turn' ? 'ход' : r.level === 'session' ? 'сессия' : 'тема';
      return `${i + 1}. [саммари · ${lvl}: ${r.title || r.heading}${r.sessionId ? ' · сессия ' + r.sessionId : ''}] (score=${r.score}${semMark(r)})\n   ${r.snippet}`;
    }
    const label = KIND_LABEL[r.kind] || 'память';
    return `${i + 1}. [${label}: ${r.file} · ${r.heading}] score=${r.score}${semMark(r)}\n   ${r.snippet}`;
  }).join('\n');
}

module.exports = [
  {
    name: 'memory_write',
    description: 'Сохранить важную заметку в долговременную память (.md файл: MEMORY.md, USER.md, PROJECTS.md или тематический). Для структурированных фактов с обновлением/версиями используй memory_update; для итогов темы/сессии — memory_summarize. Не дублируй мелочи и секреты.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Короткий заголовок записи' },
        content: { type: 'string', description: 'Текст заметки (2-6 предложений)' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Теги, например ["проект", "предпочтения"]' },
        file: { type: 'string', description: 'Файл памяти в data/memory (по умолчанию MEMORY.md; можно тематический, напр. project-ferst.md)' },
      },
      required: ['content'],
    },
    async execute(args, ctx) {
      if (!args.content || !String(args.content).trim()) throw new Error('content пустой');
      const tags = Array.isArray(args.tags) ? args.tags.map(String).slice(0, 6) : [];
      const target = args.file || 'MEMORY.md';
      const res = await ctx.memory.writeNote({
        title: args.title || '',
        content: String(args.content),
        tags,
        file: target,
      });
      let msg = `Заметка сохранена в память: ${res.file} (${res.bytes} байт). FTS5-индекс обновлён.`;
      if (res.similar) {
        msg += `\n\nВНИМАНИЕ: есть похожая запись — ${res.similar.file} (score ${res.similar.score}): «${res.similar.snippet.slice(0, 140)}…». Если это обновление того же факта — проверь, не дублируешь ли; для структурированного факта используй memory_update.`;
      }
      return msg;
    },
  },
  {
    name: 'memory_search',
    description: 'Поиск по памяти (SQLite FTS5 + HRR): долговременные заметки .md, история сессий, agent.md, а также структурированные факты, события архива и саммари. Для расширенного поиска с фильтрами используй recall.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Поисковый запрос' },
        k: { type: 'number', description: 'Сколько результатов (по умолчанию 5)' },
        kind: { type: 'string', enum: ['all', 'memory', 'session', 'project', 'fact', 'event', 'summary'], description: 'Фильтр: все (all) или конкретный тип (по умолчанию all)' },
      },
      required: ['query'],
    },
    async execute(args, ctx) {
      const k = Math.min(Math.max(args.k || 5, 1), 20);
      const kind = ['all', 'memory', 'session', 'project', 'fact', 'event', 'summary'].includes(args.kind) ? args.kind : 'all';
      let results;
      const hybrid = typeof ctx.memory.searchHybrid === 'function';
      if (kind === 'all') results = hybrid ? await ctx.memory.searchHybrid(String(args.query || ''), k) : ctx.memory.search(String(args.query || ''), k);
      else {
        const map = { memory: ['notes'], session: ['notes'], project: ['notes'], fact: ['facts'], event: ['events'], summary: ['summaries'] };
        results = hybrid
          ? await ctx.memory.searchHybrid(String(args.query || ''), Math.max(k * 2, k), { kinds: map[kind] })
          : ctx.memory.search(String(args.query || ''), k, { kinds: map[kind] });
        if (kind === 'memory' || kind === 'session' || kind === 'project') results = results.filter((r) => r.kind === kind);
        results = results.slice(0, k);
      }
      if (!results.length) return 'Ничего не найдено в памяти и архиве.';
      return formatResults(results);
    },
  },
  {
    name: 'recall',
    description: 'Гибридный поиск по всей памяти (SQLite FTS5 + HRR/VSA): структурированные факты, архив событий (включая полные результаты инструментов), дерево саммари (ход/сессия/тема), заметки .md и agent.md. Используй в начале задачи, если нужны факты из прошлого, детали старого диалога или контекст проекта. HRR находит ассоциативные кандидатов по субъекту/атрибуту/тегу, затем они проверяются по точным фактам.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Поисковый запрос (вопрос своими словами)' },
        k: { type: 'number', description: 'Сколько результатов (по умолчанию 8, максимум 20)' },
        kinds: { type: 'array', items: { type: 'string', enum: ['all', 'facts', 'events', 'summaries', 'notes', 'associations'] }, description: 'Что искать: facts — факты, events — архив событий/инструментов, summaries — саммари, notes — .md-заметки и сессии, associations — только HRR-ассоциации, all — всё' },
        session_id: { type: 'string', description: 'Ограничить события/саммари конкретной сессией' },
        since: { type: 'number', description: 'Нижняя граница времени (unix ms), необязательно' },
        before: { type: 'number', description: 'Верхняя граница времени (unix ms), необязательно' },
      },
      required: ['query'],
    },
    async execute(args, ctx) {
      const k = Math.min(Math.max(args.k || 8, 1), 20);
      const kinds = Array.isArray(args.kinds) && args.kinds.length ? args.kinds.map(String) : ['all'];
      const recallOpts = {
        kinds,
        sessionId: args.session_id ? String(args.session_id) : null,
        since: Number.isFinite(Number(args.since)) && args.since !== undefined ? Number(args.since) : null,
        before: Number.isFinite(Number(args.before)) && args.before !== undefined ? Number(args.before) : null,
      };
      const results = typeof ctx.memory.searchHybrid === 'function'
        ? await ctx.memory.searchHybrid(String(args.query || ''), k, recallOpts)
        : ctx.memory.recall(String(args.query || ''), { k, ...recallOpts });
      if (!results.length) return 'Ничего не найдено в памяти, архиве событий и саммари.';
      return formatResults(results);
    },
  },
  {
    name: 'memory_update',
    description: 'Добавить, обновить или отозвать структурированный факт (subject — сущность, attribute — свойство/отношение, value — значение). Если для пары subject+attribute уже есть активный факт с другим значением, старое значение НЕ теряется: оно помечается superseded и остаётся в истории, а новое становится активным. Используй для устойчивых фактов о пользователе, проектах, решениях и договорённостях. retract:true отзывает активный факт.',
    parameters: {
      type: 'object',
      properties: {
        subject: { type: 'string', description: 'Сущность: «Пользователь», «INFINITY-AGENT», «Проект X» и т.п. (до 160 символов)' },
        attribute: { type: 'string', description: 'Свойство/отношение: «предпочитает», «любимый_язык», «работает_в», «статус» (до 120 символов)' },
        value: { type: 'string', description: 'Значение факта (до 600 символов). Не указывай при retract:true' },
        tags: { type: 'array', items: { type: 'string' }, description: 'До 8 тегов для ассоциативного поиска' },
        confidence: { type: 'number', description: 'Уверенность 0..1 (по умолчанию 0.8)' },
        retract: { type: 'boolean', description: 'true — отозвать (деактивировать) текущий факт по subject+attribute' },
        reason: { type: 'string', description: 'Почему факт изменён/отозван (для истории версий)' },
      },
      required: ['subject', 'attribute'],
    },
    async execute(args, ctx) {
      const res = await ctx.memory.upsertFact({
        subject: args.subject,
        attribute: args.attribute,
        value: args.value,
        tags: Array.isArray(args.tags) ? args.tags : [],
        confidence: args.confidence,
        retract: !!args.retract,
        reason: args.reason || '',
        source: 'agent',
        sessionId: (ctx.session && ctx.session.id) || null,
      });
      if (res.action === 'not_found') return `Активный факт «${args.subject} · ${args.attribute}» не найден — отзывать нечего.`;
      const f = res.fact;
      if (res.action === 'added') {
        return `Факт #${f.id} добавлен: ${f.subject} · ${f.attribute} = ${f.value}${f.tags.length ? ' [теги: ' + f.tags.join(', ') + ']' : ''}. Проиндексирован в FTS5 и HRR.`;
      }
      if (res.action === 'unchanged') {
        return `Факт #${f.id} уже актуален: ${f.subject} · ${f.attribute} = ${f.value}. Дубль не создан, теги/уверенность обновлены.`;
      }
      if (res.action === 'superseded') {
        const prev = res.previous;
        return `Факт обновлён (версия #${f.id}): ${f.subject} · ${f.attribute} = ${f.value}. Прежнее значение «${prev ? prev.value : ''}» помечено superseded (id #${prev ? prev.id : '?'}, valid_to=${new Date(prev ? prev.validTo : Date.now()).toLocaleString('ru-RU')}) и сохранено в истории. Активен только новый факт.`;
      }
      if (res.action === 'retracted') {
        return `Факт #${f.id} отозван (retracted): ${f.subject} · ${f.attribute}${f.value ? ' = ' + f.value : ''}. В активном поиске больше не участвует, история сохранена.`;
      }
      return `Готово: ${f.subject} · ${f.attribute} = ${f.value}`;
    },
  },
  {
    name: 'memory_summarize',
    description: 'Сохранить или обновить саммари в дереве памяти: turn — итог одного хода, session — итог сессии, topic — итог крупной темы/исследования (межсессионное). Саммари индексируется в FTS5 и связывается с исходными событиями сессии (event_from/event_to). Используй после завершения большой темы или важного этапа, чтобы будущие сессии могли быстро вспомнить суть.',
    parameters: {
      type: 'object',
      properties: {
        level: { type: 'string', enum: ['turn', 'session', 'topic'], description: 'Уровень дерева: turn (ход), session (сессия), topic (тема)' },
        title: { type: 'string', description: 'Короткий заголовок саммари (для topic — название темы)' },
        content: { type: 'string', description: 'Содержательный итог: суть, решения, выводы, ссылки на детали (до 12000 символов)' },
        key: { type: 'string', description: 'Необязательный стабильный ключ: одинаковый key обновляет существующее саммари (например topic:ferstagent-memory)' },
      },
      required: ['level', 'title', 'content'],
    },
    async execute(args, ctx) {
      const level = ['turn', 'session', 'topic'].includes(args.level) ? args.level : 'topic';
      const sessionId = (level === 'session' || level === 'turn') && ctx.session && ctx.session.id ? ctx.session.id : null;
      const res = ctx.memory.saveSummary({
        level, title: args.title, content: args.content, key: args.key || null, sessionId, source: 'agent',
      });
      const s = res.summary;
      const refs = s.eventFrom || s.eventTo ? ` Связано с событиями #${s.eventFrom || '?'}–#${s.eventTo || '?'}.` : '';
      return `Саммари (${s.level}) «${s.title}» ${res.action === 'added' ? 'сохранено' : 'обновлено'}, id #${s.id}.${refs} Доступно через recall.`;
    },
  },
];
