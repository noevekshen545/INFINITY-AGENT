'use strict';
/** Инструменты базы знаний: поиск/чтение «Библиотеки» (книги, документы, ZIM-архивы). */

function coverageFooter(detailed) {
  const parts = [];
  const warnings = Array.isArray(detailed && detailed.warnings) ? detailed.warnings.filter(Boolean) : [];
  const cov = Array.isArray(detailed && detailed.coverage) ? detailed.coverage.filter(Boolean) : [];
  if (warnings.length) parts.push('Предупреждения:\n' + warnings.map((w) => '! ' + w).join('\n'));
  if (cov.length) {
    const shown = cov.slice(0, 8);
    const lines = shown.map((l) => '• ' + l);
    if (cov.length > shown.length) lines.push(`• … и ещё ${cov.length - shown.length} файл(ов)`);
    parts.push('Покрытие индекса:\n' + lines.join('\n'));
  }
  return parts.length ? '\n\n' + parts.join('\n') : '';
}

function formatSearchResults(detailed) {
  const results = (detailed && detailed.results) || [];
  if (!results.length) {
    return 'Ничего не найдено.' + coverageFooter(detailed);
  }
  const blocks = results.map((r, i) => {
    const head = [`[${i + 1}] ${r.file}`];
    if (r.source === 'zim') {
      head.push(`статья «${r.title || 'без названия'}»`);
      if (r.part) head.push(`${r.part}/${r.total}`);
      if (r.path) head.push(`path: ${r.path}`);
    } else {
      head.push(`часть ${r.part}/${r.total}`);
    }
    head.push(`релевантность ${r.score}`);
    if (Array.isArray(r.matched) && r.matched.length) head.push(`совпало: ${r.matched.join(', ')}`);
    if (r.titleMatch) head.push('совпадение в заголовке');
    return head.join(' · ') + (r.snippet ? '\n' + r.snippet : '');
  });
  const first = results[0] || {};
  const readHint = first.source === 'zim'
    ? `Полный текст статьи — library_read file="${first.file}", part=${first.part || 1} (или path="${first.path || ''}") либо zim_article file="${first.file}", path="${first.path || ''}".`
    : `Полный текст фрагмента или документа — library_read: file="${first.file}", part=${first.part || 1} или offset/limit.`;
  return blocks.join('\n\n') + '\n\n(' + readHint + ' Это сниппеты вокруг лучших совпадений; для ZIM заголовки проиндексированы полностью, полный текст статей ищется по запросу с ограничением времени.)' + coverageFooter(detailed);
}

module.exports = [
  {
    name: 'library_search',
    description: 'Поиск по «Библиотеке» пользователя — включённым книгам, документам и офлайн-вики ZIM. Для ZIM сначала ищет по заголовкам/URL статей (AND, при отсутствии — OR с ранжированием), затем при необходимости по тексту статей с бюджетом времени; для книг — TF-IDF + точный/регулярный поиск. Возвращает сниппеты (несколько вокруг лучших совпадений), какие слова совпали, путь/часть и покрытие индекса. Параметры: exact:true — точная подстрока (регистронезависимо), regex:true — регулярное выражение в query, file — только этот файл (имя/id/часть имени), source:"zim" — только ZIM, title — фильтр по заголовку/названию файла, part_from/part_to — диапазон частей, time_budget_ms — бюджет полнотекстового прохода ZIM (по умолчанию 2200).',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Поисковый запрос: тема, вопрос, ключевые слова; при regex:true — регулярное выражение' },
        k: { type: 'number', description: 'Сколько результатов вернуть (по умолчанию 5, максимум 12)' },
        exact: { type: 'boolean', description: 'Точный поиск: искомая фраза как подстрока (регистронезависимо, если case_sensitive не true)' },
        regex: { type: 'boolean', description: 'Интерпретировать query как регулярное выражение JavaScript' },
        case_sensitive: { type: 'boolean', description: 'Учитывать регистр при exact/regex' },
        file: { type: 'string', description: 'Фильтр: имя или id файла библиотеки (можно часть имени)' },
        source: { type: 'string', description: 'Источник: "zim" — только ZIM-архивы, "text" — только книги/документы, иначе все' },
        title: { type: 'string', description: 'Фильтр по заголовку статьи/раздела или названию файла' },
        part_from: { type: 'number', description: 'Минимальный номер части/статьи' },
        part_to: { type: 'number', description: 'Максимальный номер части/статьи' },
        time_budget_ms: { type: 'number', description: 'Бюджет полнотекстового поиска ZIM в миллисекундах (по умолчанию 2200, максимум 15000)' },
        include_text: { type: 'boolean', description: 'Для ZIM: искать ли по текстам статей, если по заголовкам не нашлось (по умолчанию true)' },
      },
      required: ['query'],
    },
    async execute(args, ctx) {
      if (!ctx.library) throw new Error('Библиотека недоступна');
      if (ctx.library.enabled === false) {
        return 'Библиотека выключена пользователем общим выключателем — её файлы сейчас недоступны. Не используй содержимое библиотеки; если вопрос требует книг или документов, попроси пользователя включить библиотеку в панели «Библиотека».';
      }
      const query = String(args.query || '').trim();
      if (!query) throw new Error('Пустой запрос');
      const st = ctx.library.stats();
      if (!st.enabled) {
        return st.files
          ? 'В библиотеке нет включённых файлов (все выключены ползунком). Попроси пользователя включить нужные файлы в панели «Библиотека».'
          : 'Библиотека пуста. Попроси пользователя загрузить книги или документы в панели «Библиотека».';
      }
      const k = Math.min(Math.max(Number(args.k) || 5, 1), 12);
      const exact = !!args.exact;
      const regex = !!args.regex && !exact;
      const opts = {
        exact, regex,
        caseSensitive: !!args.case_sensitive,
        file: args.file || '',
        source: args.source || (args.zim === true ? 'zim' : ''),
        title: args.title || '',
        partFrom: args.part_from,
        partTo: args.part_to,
        timeBudgetMs: args.time_budget_ms,
        includeText: args.include_text !== false && args.include_text !== 'false',
      };
      const detailed = ctx.library.searchDetailed(query, k, 0.03, opts);
      if (!detailed.results.length) {
        const names = ctx.library.list().filter((f) => f.enabled).map((f) => f.name).slice(0, 12).join(', ');
        return `В библиотеке ничего не найдено по запросу «${query}». Включённые файлы: ${names || '—'}${coverageFooter(detailed)}`;
      }
      return formatSearchResults(detailed);
    },
  },
  {
    name: 'library_read',
    description: 'Прочитать текст из «Библиотеки»: для книги/документа — part (целый фрагмент из library_search) либо offset/limit (до 20000 символов за раз); для ZIM-архива — статью по path (из library_search/zim_search/library_toc), по title или part (номер статьи в оглавлении), с offset/limit. В ответе указано, есть ли продолжение и следующий offset.',
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Название файла в библиотеке (или его id)' },
        part: { type: 'number', description: 'Номер фрагмента (для книги) или номер статьи ZIM (1..total из library_toc)' },
        path: { type: 'string', description: 'Для ZIM: путь статьи, например C/Заголовок (из результатов поиска)' },
        title: { type: 'string', description: 'Для ZIM: заголовок статьи (если path неизвестен)' },
        offset: { type: 'number', description: 'Позиция в символах от начала документа/статьи (по умолчанию 0)' },
        limit: { type: 'number', description: 'Сколько символов вернуть (по умолчанию 4000 для книги, 12000 для ZIM; максимум 20000)' },
      },
      required: ['file'],
    },
    async execute(args, ctx) {
      if (!ctx.library) throw new Error('Библиотека недоступна');
      if (ctx.library.enabled === false) {
        return 'Библиотека выключена пользователем общим выключателем — её файлы сейчас недоступны.';
      }
      const file = String(args.file || '').trim();
      if (!file) throw new Error('Укажи файл (название или id)');
      const entry = ctx.library.findEntry(file);
      const isZim = !!(entry && String(entry.ext || '').toLowerCase() === 'zim');
      const pathArg = String(args.path || args.article || args.url || '').trim();
      const titleArg = String(args.title || '').trim();
      if (isZim) {
        const lim = Math.min(Math.max(Number(args.limit) || 12000, 100), 20000);
        const r = ctx.library.readZimArticle(file, { path: pathArg, title: titleArg, part: args.part, offset: args.offset, limit: lim });
        const tail = r.truncated ? `есть продолжение — следующий offset=${r.offset + r.returned}` : 'это конец статьи';
        return `[${r.file} · «${r.title}» · статья ${r.part}/${r.total}${r.path ? ' · ' + r.path : ''} · всего символов ${r.totalChars} · показано ${r.returned} с позиции ${r.offset} · ${tail}]\n${r.text}`;
      }
      if (args.part !== undefined && args.part !== null && args.part !== '') {
        const r = await ctx.library.readPart(file, args.part);
        return `[${r.file}${r.title ? ' · «' + r.title + '»' : ''} · фрагмент ${r.part}/${r.total} · символов ${r.text.length}${r.truncated ? ' · есть продолжение — используй offset/limit или library_read с path' : ''}]\n${r.text}`;
      }
      const r = await ctx.library.readDocument(file, args.offset, args.limit);
      const tail = r.truncated
        ? `есть продолжение — следующий offset=${r.offset + r.returned}`
        : 'это конец документа';
      return `[${r.file} · всего символов ${r.totalChars} · показано ${r.returned} с позиции ${r.offset} · ${tail}]\n${r.text}`;
    },
  },
  {
    name: 'library_toc',
    description: 'Оглавление «Библиотеки»: для ZIM-архива — список заголовков статей (полный индекс заголовков, быстрый поиск по подстроке/словам), для книги/документа — список фрагментов с заголовками/первыми строками. Используй для навигации по вики/ZIM и чтобы найти точный заголовок или path статьи. Параметры: file — конкретный файл (иначе по всем включённым), query — фильтр по заголовкам, limit (по умолчанию 50, максимум 200), offset.',
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Файл библиотеки (имя или id); без него — по всем включённым' },
        query: { type: 'string', description: 'Фильтр по заголовкам/разделам (подстрока или слова)' },
        limit: { type: 'number', description: 'Сколько пунктов вернуть (по умолчанию 50, максимум 200)' },
        offset: { type: 'number', description: 'Смещение в списке (по умолчанию 0)' },
      },
      required: [],
    },
    async execute(args, ctx) {
      if (!ctx.library) throw new Error('Библиотека недоступна');
      if (ctx.library.enabled === false) return 'Библиотека выключена пользователем общим выключателем — её файлы сейчас недоступны.';
      if (!ctx.library.stats().enabled) return 'В библиотеке нет включённых файлов. Попроси пользователя включить нужные файлы в панели «Библиотека».';
      const file = String(args.file || '').trim();
      const query = String(args.query || args.q || '').trim();
      const limit = Math.min(Math.max(Number(args.limit) || 50, 1), 200);
      const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
      const toc = ctx.library.toc({ file, query, limit, offset });
      const headerNote = (note) => (note ? ` · ${note}` : '');
      if (toc.file) {
        const head = `[${toc.file} · ${toc.kind === 'zim' ? 'заголовки статей ZIM' : 'оглавление'} · найдено ${toc.total}${headerNote(toc.note)}]`;
        if (!toc.items.length) return head + `\nПунктов не найдено${query ? ' по фильтру «' + query + '»' : ''}.`;
        const lines = toc.items.map((it) => toc.kind === 'zim'
          ? `${it.part}. ${it.title}${it.path ? ' · ' + it.path : ''}`
          : `${it.part}. ${it.title}${it.preview ? ' — ' + it.preview : ''}`);
        const tail = offset + toc.items.length < toc.total
          ? `\n… ещё ${toc.total - offset - toc.items.length}; следующий offset=${offset + toc.items.length}`
          : '';
        return head + '\n' + lines.join('\n') + tail;
      }
      if (!toc.groups.length) return `В оглавлении ничего не найдено${query ? ' по фильтру «' + query + '»' : ''}.`;
      const blocks = [];
      let count = 0;
      for (const g of toc.groups) {
        const lines = [`Файл: ${g.file} (${g.kind === 'zim' ? 'ZIM' : (g.ext || 'документ')} · найдено ${g.total}${headerNote(g.note)})`];
        for (const it of g.items) {
          lines.push(g.kind === 'zim' ? `  ${it.part}. ${it.title}${it.path ? ' · ' + it.path : ''}` : `  ${it.part}. ${it.title}${it.preview ? ' — ' + it.preview : ''}`);
          count++;
          if (count >= 80) break;
        }
        blocks.push(lines.join('\n'));
        if (count >= 80) { blocks.push('… показаны первые 80 пунктов; используй file/query/offset для продолжения.'); break; }
      }
      return blocks.join('\n\n');
    },
  },
  {
    name: 'zim_search',
    description: 'Поиск по ZIM-архивам «Библиотеки» (офлайн-вики Kiwix): сначала по заголовкам/URL статей (AND, при отсутствии — OR с ранжированием), затем при необходимости по тексту статей с бюджетом времени. Возвращает статьи с title, path, сниппетами, совпавшими словами и покрытием индекса. Для полного текста используй zim_article или library_read. Параметры: query, file (если несколько ZIM), limit, exact, regex, time_budget_ms.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Поисковый запрос по заголовкам и текстам статей ZIM' },
        file: { type: 'string', description: 'ZIM-файл библиотеки (имя или id); без него — по всем включённым ZIM' },
        limit: { type: 'number', description: 'Сколько статей вернуть (по умолчанию 10, максимум 40)' },
        exact: { type: 'boolean', description: 'Точная подстрока в заголовке/тексте' },
        regex: { type: 'boolean', description: 'query — регулярное выражение JavaScript' },
        time_budget_ms: { type: 'number', description: 'Бюджет полнотекстового прохода, мс (по умолчанию 2200, максимум 15000)' },
        include_text: { type: 'boolean', description: 'Искать по тексту статей, если по заголовкам не нашлось (по умолчанию true)' },
      },
      required: ['query'],
    },
    async execute(args, ctx) {
      if (!ctx.library) throw new Error('Библиотека недоступна');
      if (ctx.library.enabled === false) return 'Библиотека выключена пользователем общим выключателем — её файлы сейчас недоступны.';
      const query = String(args.query || args.q || '').trim();
      if (!query) throw new Error('Пустой запрос');
      const zimEntries = ctx.library.entries.filter((e) => e.enabled && String(e.ext || '').toLowerCase() === 'zim');
      if (!zimEntries.length) return 'В библиотеке нет включённых ZIM-архивов. Попроси пользователя подключить ZIM в панели «Библиотека» (кнопка «Подключить ZIM»).';
      const file = String(args.file || args.f || '').trim();
      if (file) {
        const one = ctx.library.findEntry(file);
        if (!one || String(one.ext || '').toLowerCase() !== 'zim') {
          return `ZIM-файл «${file}» не найден. Доступные ZIM: ${zimEntries.map((e) => e.name).join(', ')}`;
        }
      }
      const k = Math.min(Math.max(Number(args.limit || args.k) || 10, 1), 40);
      const exact = !!args.exact;
      const regex = !!args.regex && !exact;
      const detailed = ctx.library.searchDetailed(query, k, 0.03, {
        source: 'zim', file, exact, regex, caseSensitive: !!args.case_sensitive,
        timeBudgetMs: args.time_budget_ms, includeText: args.include_text !== false && args.include_text !== 'false',
      });
      if (!detailed.results.length) {
        return `В ZIM ничего не найдено по запросу «${query}».${detailed.warnings && detailed.warnings.length ? '\n' + detailed.warnings.map((w) => '! ' + w).join('\n') : ''}${coverageFooter(detailed)}`;
      }
      return 'ZIM-поиск: найдено статей: ' + detailed.results.length + '\n\n' + formatSearchResults(detailed);
    },
  },
  {
    name: 'zim_article',
    description: 'Прочитать статью ZIM-архива из «Библиотеки» по path (из zim_search/library_search/library_toc), title или part. Возвращает заголовок, путь, полный текст статьи (порциями до 20000 символов через offset/limit) и сведения о продолжении. Если в библиотеке один ZIM, file можно не указывать.',
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'ZIM-файл библиотеки (имя или id); необязателен, если ZIM один' },
        path: { type: 'string', description: 'Путь статьи, например C/Заголовок_статьи' },
        title: { type: 'string', description: 'Заголовок статьи (если path неизвестен)' },
        part: { type: 'number', description: 'Номер статьи в оглавлении (1..total из library_toc)' },
        offset: { type: 'number', description: 'Позиция в символах от начала статьи (по умолчанию 0)' },
        limit: { type: 'number', description: 'Сколько символов вернуть (по умолчанию 12000, максимум 20000)' },
      },
      required: [],
    },
    async execute(args, ctx) {
      if (!ctx.library) throw new Error('Библиотека недоступна');
      if (ctx.library.enabled === false) return 'Библиотека выключена пользователем общим выключателем — её файлы сейчас недоступны.';
      const zimEntries = ctx.library.entries.filter((e) => e.enabled && String(e.ext || '').toLowerCase() === 'zim');
      if (!zimEntries.length) return 'В библиотеке нет включённых ZIM-архивов.';
      let file = String(args.file || args.f || '').trim();
      if (!file) {
        if (zimEntries.length === 1) file = zimEntries[0].name;
        else return `Укажи file — доступные ZIM: ${zimEntries.map((e) => e.name).join(', ')}`;
      }
      const pathArg = String(args.path || '').trim();
      const titleArg = String(args.title || '').trim();
      const partArg = args.part !== undefined && args.part !== null && args.part !== '' ? args.part : undefined;
      if (!pathArg && !titleArg && partArg === undefined) throw new Error('Укажи path, title или part статьи ZIM');
      const lim = Math.min(Math.max(Number(args.limit) || 12000, 100), 20000);
      const r = ctx.library.readZimArticle(file, { path: pathArg, title: titleArg, part: partArg, offset: args.offset, limit: lim });
      const tail = r.truncated ? `есть продолжение — следующий offset=${r.offset + r.returned}` : 'это конец статьи';
      return `[${r.file} · «${r.title}» · статья ${r.part}/${r.total}${r.path ? ' · ' + r.path : ''} · всего символов ${r.totalChars} · показано ${r.returned} с позиции ${r.offset} · ${tail}]\n${r.text}`;
    },
  },
];
