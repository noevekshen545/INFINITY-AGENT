'use strict';
/**
 * Инструменты агента для встроенного редактора заметок INFINITY-AGENT (NotesStore профиля).
 * Заметки лежат в хранилище профиля (data/notes) и открываются в панели браузера (кнопка «Заметки»).
 */
// Ленивая загрузка хранилища заметок: схема инструментов доступна агенту сразу,
// а код NotesStore подключается только при реальном вызове notes_*.
const notesLib = () => require('../notes');
function dumpFrontmatter(...args) { return notesLib().dumpFrontmatter(...args); }
function parseFrontmatter(...args) { return notesLib().parseFrontmatter(...args); }

function requireStore(ctx) {
  if (!ctx.notes) throw new Error('Хранилище заметок недоступно');
  return ctx.notes;
}

function fmtDate(ts) {
  if (!ts) return '';
  const d = new Date(ts * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function flagsOf(n) {
  const f = [];
  if (n.favorite) f.push('избранное');
  if (n.pinned) f.push('закреплено');
  if (n.archived) f.push('архив');
  if (n.trashed) f.push('корзина');
  return f.length ? ' [' + f.join(', ') + ']' : '';
}

function findNoteId(store, args) {
  if (args.id) return String(args.id).trim();
  const title = String(args.title || '').trim();
  if (!title) return '';
  const tl = title.toLowerCase();
  const all = store.listNotes({ folder: 'all', sort: 'date', view: 'all' }).articles;
  const hit = all.find((n) => String(n.title || '').trim().toLowerCase() === tl) || all.find((n) => String(n.title || '').toLowerCase().includes(tl));
  return hit ? hit.id : '';
}

function findOccurrences(text, needle) {
  const s = String(text || '');
  const n = String(needle || '');
  if (!n) throw new Error('Пустой искомый фрагмент');
  const out = [];
  let i = 0;
  while (true) {
    const p = s.indexOf(n, i);
    if (p < 0) break;
    out.push(p);
    i = p + n.length;
  }
  return out;
}

function previewText(text, max = 600) {
  const s = String(text || '');
  return s.length > max ? s.slice(0, max) + `\n… [показано ${max} из ${s.length} символов — полностью через notes_read]` : s;
}

module.exports = [
  {
    name: 'notes_list',
    description: 'Список заметок пользователя из встроенного редактора заметок INFINITY-AGENT (панель «Заметки» в браузере). Можно фильтровать по папке, тегу, виду (active — обычные, favorites — избранные, pinned — закреплённые, archived — архив, trashed — корзина, all — все), сортировке и подстроке. Возвращает id, заголовок, папку, теги и дату.',
    parameters: {
      type: 'object',
      properties: {
        folder: { type: 'string', description: 'Папка (inbox — входящие, имя папки; не указано или all — все папки)' },
        tag: { type: 'string', description: 'Фильтр по тегу (без #)' },
        view: { type: 'string', enum: ['active', 'favorites', 'pinned', 'archived', 'trashed', 'all'], description: 'Вид списка (по умолчанию active)' },
        query: { type: 'string', description: 'Поиск подстроки в заголовке и тексте' },
        sort: { type: 'string', enum: ['date', 'title', 'folder', 'created', 'size', 'manual'], description: 'Сортировка (по умолчанию date)' },
        limit: { type: 'number', description: 'Максимум заметок (по умолчанию 50, максимум 200)' },
      },
    },
    async execute(args, ctx) {
      const store = requireStore(ctx);
      const limit = Math.min(Math.max(Number(args.limit) || 50, 1), 200);
      const res = store.listNotes({
        folder: String(args.folder || 'all'), sort: String(args.sort || 'date'), view: String(args.view || 'active'),
        tag: String(args.tag || ''), query: String(args.query || ''), limit,
      });
      if (!res.articles.length) return 'Заметок не найдено (проверь фильтры: папка/тег/вид/запрос).';
      const lines = res.articles.map((n, i) =>
        `${i + 1}. id=${n.id} · «${n.title}» · папка ${n.folder}${n.tags && n.tags.length ? ' · #' + n.tags.join(' #') : ''}${flagsOf(n)} · изменена ${fmtDate(n.updated)}`
      );
      return `Найдено заметок: ${res.articles.length}${res.total > res.articles.length ? ' (показаны первые ' + res.articles.length + ' из ' + res.total + ')' : ''}\n` + lines.join('\n');
    },
  },
  {
    name: 'notes_read',
    description: 'Прочитать заметку INFINITY-AGENT по id (или точному/частичному заголовку). Возвращает заголовок, папку, теги, свойства (frontmatter) и текст. Для длинных заметок можно читать частями через offset/limit.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'id заметки (из notes_list / notes_search)' },
        title: { type: 'string', description: 'Заголовок заметки (если id неизвестен)' },
        offset: { type: 'number', description: 'С какого символа читать (по умолчанию 0)' },
        limit: { type: 'number', description: 'Сколько символов вернуть (по умолчанию 24000, максимум 50000)' },
      },
    },
    async execute(args, ctx) {
      const store = requireStore(ctx);
      const id = findNoteId(store, args);
      if (!id) return 'Заметка не найдена: укажи id (посмотри notes_list или notes_search) или заголовок.';
      const raw = store.getRaw(id);
      if (!raw) return `Заметка с id=${id} не найдена.`;
      let props = raw.frontmatter && typeof raw.frontmatter === 'object' ? raw.frontmatter : {};
      const content = String(raw.content || '');
      if (!Object.keys(props).length) { const pf = parseFrontmatter(content); if (Object.keys(pf.props).length) props = pf.props; }
      const offset = Math.max(0, Number(args.offset) || 0);
      const limit = Math.min(Math.max(Number(args.limit) || 24000, 1), 50000);
      const part = content.slice(offset, offset + limit);
      const tail = offset + part.length < content.length ? `\n\n[текст обрезан: показано ${part.length} из ${content.length} символов; продолжение — offset=${offset + part.length}]` : '';
      const head = [
        `Заметка id=${raw.id} · «${raw.title || 'Без названия'}»`,
        `Папка: ${raw.folder || 'inbox'}${raw.trashed ? ' (в корзине)' : ''}${raw.archived ? ' (архив)' : ''}`,
        `Теги: ${(raw.tags || []).length ? (raw.tags || []).join(', ') : '—'}`,
        `Избранное: ${raw.favorite ? 'да' : 'нет'} · Закреплено: ${raw.pinned ? 'да' : 'нет'} · Изменена: ${fmtDate(raw.updated)}`,
        Object.keys(props).length ? 'Свойства: ' + JSON.stringify(props) : '',
        '--- текст заметки ---',
      ].filter(Boolean).join('\n');
      return `${head}\n${part}${tail}`;
    },
  },
  {
    name: 'notes_edit',
    description: 'Точечно отредактировать существующую заметку INFINITY-AGENT (по id или заголовку), не переписывая её целиком: operation=replace (old_text → new_text; при нескольких вхождениях укажи occurrence или replace_all:true), regex_replace (pattern/flags/new_text), insert_before / insert_after (по anchor + new_text), prepend / append (new_text + separator?), set (новый текст целиком). За один вызов можно также изменить title, folder, tags, favorite/pinned/archived и properties (frontmatter; null удаляет свойство). dry_run:true — показать изменения без сохранения. Возвращает список изменений, новую длину и фрагмент результата. Для чтения — notes_read, для новой заметки — notes_save.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'id заметки (из notes_list / notes_search)' },
        title: { type: 'string', description: 'Заголовок заметки для поиска (если id неизвестен)' },
        operation: { type: 'string', enum: ['replace', 'regex_replace', 'insert_before', 'insert_after', 'prepend', 'append', 'set'], description: 'Операция редактирования текста (если не указана: old_text → replace, pattern → regex_replace, anchor → insert_after)' },
        old_text: { type: 'string', description: 'replace: точный фрагмент, который нужно заменить' },
        new_text: { type: 'string', description: 'Новый текст / текст вставки / шаблон замены (для regex_replace поддерживает $1, $&)' },
        replace_all: { type: 'boolean', description: 'replace: заменить все вхождения (по умолчанию false — при нескольких вхождениях нужна ошибка/occurrence)' },
        occurrence: { type: 'number', description: 'replace/insert: номер вхождения (1..N), если фрагмент встречается несколько раз' },
        pattern: { type: 'string', description: 'regex_replace: регулярное выражение' },
        flags: { type: 'string', description: 'regex_replace: флаги RegExp (по умолчанию «g»)' },
        anchor: { type: 'string', description: 'insert_before / insert_after: фрагмент, до/после которого вставить new_text' },
        separator: { type: 'string', description: 'prepend/append: разделитель (по умолчанию два перевода строки)' },
        folder: { type: 'string', description: 'Новая папка заметки (переместить)' },
        tags: { description: 'Новые теги: массив строк или строка «тег1, тег2» (заменяет текущие)' },
        favorite: { type: 'boolean', description: 'Избранное' },
        pinned: { type: 'boolean', description: 'Закрепить' },
        archived: { type: 'boolean', description: 'В архив' },
        properties: { type: 'object', description: 'Обновить свойства (frontmatter): {"status":"done"}; значение null удаляет свойство' },
        dry_run: { type: 'boolean', description: 'Только показать изменения, не сохранять (по умолчанию false)' },
      },
    },
    async execute(args, ctx) {
      args = args || {};
      const store = requireStore(ctx);
      const id = findNoteId(store, args);
      if (!id) throw new Error('Заметка не найдена: укажи id (notes_list / notes_search) или title');
      const raw = store.getRaw(id);
      if (!raw) throw new Error(`Заметка с id=${id} не найдена`);
      if (raw.trashed) throw new Error('Заметка в корзине — сначала восстанови её (notes_manage action=restore)');
      const cur = String(raw.content || '');
      const origLen = cur.length;
      let operation = String(args.operation || '').trim().toLowerCase();
      const hadOld = args.old_text !== undefined && args.old_text !== null;
      const hadPattern = args.pattern !== undefined && args.pattern !== null;
      const hadAnchor = args.anchor !== undefined && args.anchor !== null;
      if (!operation) {
        if (hadOld) operation = 'replace';
        else if (hadPattern) operation = 'regex_replace';
        else if (hadAnchor) operation = 'insert_after';
      }
      const validOps = ['replace', 'regex_replace', 'insert_before', 'insert_after', 'prepend', 'append', 'set'];
      if (operation && !validOps.includes(operation)) throw new Error('operation: поддерживаются ' + validOps.join(', '));
      const metaKeys = ['title', 'folder', 'tags', 'favorite', 'pinned', 'archived', 'properties'];
      const hasMeta = metaKeys.some((k) => k in args && args[k] !== undefined);
      if (!operation && !hasMeta) throw new Error('Нечего менять: укажи operation (replace/regex_replace/insert_before/insert_after/prepend/append/set) или поля title/folder/tags/favorite/pinned/archived/properties');

      let next = cur;
      const changes = [];
      let contentChanged = false;
      const pickText = () => (args.new_text !== undefined && args.new_text !== null ? String(args.new_text) : (args.content !== undefined && args.content !== null ? String(args.content) : ''));

      if (operation === 'replace') {
        const oldText = String(args.old_text ?? '');
        if (!oldText) throw new Error('Для replace нужен непустой old_text');
        const newText = args.new_text !== undefined && args.new_text !== null ? String(args.new_text) : '';
        if (oldText === newText) throw new Error('old_text и new_text совпадают — изменений нет');
        const positions = findOccurrences(next, oldText);
        if (!positions.length) throw new Error('Фрагмент old_text не найден в заметке (перечитай заметку через notes_read — текст мог измениться)');
        const replaceAll = args.replace_all === true;
        const occurrence = args.occurrence !== undefined && args.occurrence !== null ? Number(args.occurrence) : 0;
        if (replaceAll && occurrence) throw new Error('Нельзя одновременно replace_all и occurrence');
        if (replaceAll) {
          next = next.split(oldText).join(newText);
          changes.push(`replace: заменено вхождений ${positions.length}`);
        } else if (occurrence) {
          if (!Number.isInteger(occurrence) || occurrence < 1 || occurrence > positions.length) throw new Error(`occurrence вне диапазона: найдено вхождений ${positions.length}`);
          const p = positions[occurrence - 1];
          next = next.slice(0, p) + newText + next.slice(p + oldText.length);
          changes.push(`replace: заменено вхождение №${occurrence} из ${positions.length}`);
        } else {
          if (positions.length > 1) throw new Error(`Фрагмент встречается ${positions.length} раз — уточни old_text, укажи occurrence (1..${positions.length}) или replace_all:true`);
          const p = positions[0];
          next = next.slice(0, p) + newText + next.slice(p + oldText.length);
          changes.push('replace: заменено 1 вхождение');
        }
        contentChanged = true;
      } else if (operation === 'regex_replace') {
        const pattern = String(args.pattern ?? '');
        if (!pattern) throw new Error('Для regex_replace нужен pattern');
        const flags = args.flags !== undefined && args.flags !== null ? String(args.flags) : 'g';
        let re;
        try { re = new RegExp(pattern, flags); } catch (e) { throw new Error('Некорректное регулярное выражение: ' + e.message); }
        const matches = next.match(re);
        if (!matches) throw new Error('Шаблон regex_replace не найден в тексте заметки');
        const replacement = args.new_text !== undefined && args.new_text !== null ? String(args.new_text) : '';
        const replaced = next.replace(re, replacement);
        if (replaced === next) throw new Error('Текст не изменился после regex_replace (проверь pattern/new_text)');
        next = replaced;
        const count = re.global ? matches.length : 1;
        changes.push(`regex_replace: заменено совпадений ${count} (/${pattern}/${flags})`);
        contentChanged = true;
      } else if (operation === 'insert_before' || operation === 'insert_after') {
        const anchor = String(args.anchor ?? '');
        if (!anchor) throw new Error(`Для ${operation} нужен anchor — фрагмент, рядом с которым вставить текст`);
        const ins = pickText();
        if (!ins) throw new Error(`Укажи new_text — текст для ${operation}`);
        const positions = findOccurrences(next, anchor);
        if (!positions.length) throw new Error('Фрагмент anchor не найден в заметке');
        const occurrence = args.occurrence !== undefined && args.occurrence !== null ? Number(args.occurrence) : 0;
        if (positions.length > 1 && !occurrence) throw new Error(`anchor встречается ${positions.length} раз — укажи occurrence (1..${positions.length}) или более длинный фрагмент`);
        if (occurrence && (!Number.isInteger(occurrence) || occurrence < 1 || occurrence > positions.length)) throw new Error(`occurrence вне диапазона: найдено вхождений ${positions.length}`);
        const p = occurrence ? positions[occurrence - 1] : positions[0];
        const at = operation === 'insert_before' ? p : p + anchor.length;
        next = next.slice(0, at) + ins + next.slice(at);
        changes.push(`${operation}: вставлено ${ins.length} симв. ${operation === 'insert_before' ? 'перед' : 'после'} «${anchor.slice(0, 40)}»`);
        contentChanged = true;
      } else if (operation === 'prepend' || operation === 'append') {
        const add = pickText();
        if (!add) throw new Error(`Укажи new_text — текст для ${operation}`);
        const sep = typeof args.separator === 'string' ? args.separator : '\n\n';
        next = operation === 'prepend'
          ? (next ? add + sep + next : add)
          : (next ? next.replace(/\s+$/, '') + sep + add : add);
        if (next === cur) throw new Error('Текст не изменился');
        changes.push(`${operation}: добавлено ${add.length} симв. ${operation === 'prepend' ? 'в начало' : 'в конец'}`);
        contentChanged = true;
      } else if (operation === 'set') {
        const val = args.new_text !== undefined && args.new_text !== null ? String(args.new_text) : (args.content !== undefined && args.content !== null ? String(args.content) : null);
        if (val === null) throw new Error('Для set нужен new_text (или content) — новый текст заметки');
        if (val === cur) throw new Error('Новый текст совпадает с текущим — изменений нет');
        next = val;
        changes.push(`set: текст заменён целиком (${origLen} → ${next.length} симв.)`);
        contentChanged = true;
      }

      const data = { id };
      if (contentChanged) data.content = next;
      if ('title' in args && args.title !== undefined) {
        const t = String(args.title ?? '').trim();
        if (!t) throw new Error('title не может быть пустым');
        data.title = t;
        changes.push(`заголовок → «${t}»`);
      }
      if ('folder' in args && args.folder !== undefined && args.folder !== null && String(args.folder).trim()) {
        data.folder = String(args.folder).trim();
        changes.push(`папка → ${data.folder}`);
      }
      if ('tags' in args && args.tags !== undefined && args.tags !== null) {
        let arr;
        if (Array.isArray(args.tags)) arr = args.tags;
        else if (typeof args.tags === 'string') arr = args.tags.split(/[,\n]/);
        else throw new Error('tags: нужен массив строк или строка «тег1, тег2»');
        const tags = [...new Set(arr.map((t) => String(t).replace(/^#/, '').trim()).filter(Boolean))];
        data.tags = tags;
        changes.push(`теги → ${tags.length ? tags.join(', ') : '—'}`);
      }
      for (const k of ['favorite', 'pinned', 'archived']) {
        if (k in args && args[k] !== undefined) {
          data[k] = !!args[k];
          changes.push(`${k} → ${data[k] ? 'да' : 'нет'}`);
        }
      }
      if (args.properties && typeof args.properties === 'object' && !Array.isArray(args.properties)) {
        const baseText = contentChanged ? next : cur;
        const parsed = parseFrontmatter(baseText);
        const rawProps = raw.frontmatter && typeof raw.frontmatter === 'object' && !Array.isArray(raw.frontmatter) ? raw.frontmatter : {};
        const props = { ...(Object.keys(parsed.props).length ? parsed.props : rawProps) };
        const changedProps = [];
        for (const [k, v] of Object.entries(args.properties)) {
          if (v === null || v === undefined) {
            if (k in props) { delete props[k]; changedProps.push('−' + k); }
          } else {
            props[k] = v;
            changedProps.push(k);
          }
        }
        if (changedProps.length) {
          const dumped = dumpFrontmatter(props, parsed.body);
          if (dumped !== baseText) { data.content = dumped; next = dumped; contentChanged = true; }
          data.frontmatter = props;
          changes.push('свойства: ' + changedProps.join(', '));
        }
      }
      if (!changes.length) return 'Изменений нет — заметка осталась прежней.';
      const dryRun = args.dry_run === true;
      const newLen = String(contentChanged ? next : cur).length;
      const head = dryRun
        ? `Проверка (dry_run, без сохранения): заметка id=${id} «${raw.title || 'Без названия'}»`
        : `Заметка обновлена: id=${id} · «${raw.title || 'Без названия'}»`;
      const body = `\nИзменения: ${changes.join('; ')}\nДлина текста: ${origLen} → ${newLen} симв.`;
      if (dryRun) return head + body + (contentChanged ? '\n--- фрагмент результата ---\n' + previewText(next, 600) : '');
      const res = store.saveNote(data);
      if (res.error) throw new Error('Не удалось сохранить заметку: ' + res.error);
      const final = store.getRaw(id);
      return `Заметка обновлена: id=${id} · «${final ? final.title : (raw.title || 'Без названия')}» · папка ${final ? final.folder : (raw.folder || 'inbox')}` +
        `\nИзменения: ${changes.join('; ')}\nДлина текста: ${origLen} → ${final ? String(final.content || '').length : newLen} симв.` +
        (contentChanged ? '\n--- фрагмент результата ---\n' + previewText(final ? String(final.content || '') : next, 600) : '');
    },
  },
  {
    name: 'notes_search',
    description: 'Поиск по заметкам INFINITY-AGENT (заголовок, текст, теги, папки). Возвращает подходящие заметки с id и сниппетами.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Поисковый запрос' },
        limit: { type: 'number', description: 'Максимум результатов (по умолчанию 20)' },
      },
      required: ['query'],
    },
    async execute(args, ctx) {
      const store = requireStore(ctx);
      const query = String(args.query || '').trim();
      if (!query) throw new Error('Пустой запрос');
      const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 50);
      const res = store.searchAll(query, limit);
      const notes = res.notes || [];
      if (!notes.length) return `По запросу «${query}» заметок не найдено.`;
      const lines = notes.map((n, i) =>
        `${i + 1}. id=${n.id} · «${n.title}» · папка ${n.folder}${n.tags && n.tags.length ? ' · #' + n.tags.join(' #') : ''} · ${fmtDate(n.updated)}\n   ${String(n.snippet || '').slice(0, 220)}`
      );
      return `Найдено заметок: ${notes.length}\n` + lines.join('\n');
    },
  },
  {
    name: 'notes_save',
    description: 'Создать новую или обновить существующую заметку INFINITY-AGENT. Для обновления передай id (можно менять только нужные поля; content заменяет текст целиком — для дописывания используй notes_append). Папка создаётся автоматически. Свойства (properties) пишутся в YAML-шапку и frontmatter.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'id существующей заметки (не указывай для новой)' },
        title: { type: 'string', description: 'Заголовок (по умолчанию «Без названия»)' },
        content: { type: 'string', description: 'Текст заметки (Markdown; поддерживаются #теги, [[ссылки]], формулы, код)' },
        folder: { type: 'string', description: 'Папка: inbox (по умолчанию) или имя существующей/новой папки' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Список тегов (заменяет текущие)' },
        favorite: { type: 'boolean', description: 'В избранное' },
        pinned: { type: 'boolean', description: 'Закрепить' },
        archived: { type: 'boolean', description: 'В архив' },
        properties: { type: 'object', description: 'Свойства заметки (frontmatter), например {"status":"active"}; значение null удаляет свойство' },
      },
    },
    async execute(args, ctx) {
      const store = requireStore(ctx);
      const id = String(args.id || '').trim();
      const data = {};
      if (id) {
        data.id = id;
      } else if (!String(args.title || '').trim() && !String(args.content || '').trim()) {
        throw new Error('Для новой заметки нужен title или content');
      }
      if ('title' in args) data.title = String(args.title || '');
      if ('content' in args) data.content = String(args.content || '');
      if ('folder' in args && args.folder) data.folder = String(args.folder);
      if (Array.isArray(args.tags)) data.tags = args.tags.map((t) => String(t).replace(/^#/, '').trim()).filter(Boolean);
      for (const k of ['favorite', 'pinned', 'archived']) if (k in args) data[k] = !!args[k];
      if (args.properties && typeof args.properties === 'object' && !Array.isArray(args.properties)) {
        const cur = id ? store.getNote(id) : null;
        const baseContent = 'content' in data ? data.content : (cur ? cur.content : '');
        const parsed = parseFrontmatter(baseContent);
        const existingProps = { ...(cur ? (cur.frontmatter && Object.keys(cur.frontmatter).length ? cur.frontmatter : parsed.props) : parsed.props) };
        for (const [k, v] of Object.entries(args.properties)) {
          if (v === null || v === undefined) delete existingProps[k];
          else existingProps[k] = v;
        }
        data.frontmatter = existingProps;
        data.content = dumpFrontmatter(existingProps, parsed.body);
      }
      const res = store.saveNote(data);
      if (res.error) return `Не удалось сохранить заметку: ${res.error}`;
      const final = store.getRaw(res.id);
      const folder = final ? final.folder : res.folder;
      return `Заметка сохранена: id=${res.id} · «${final ? final.title : (args.title || 'Без названия')}» · папка ${folder}${id ? '' : ' (создана)'}.`;
    },
  },
  {
    name: 'notes_append',
    description: 'Дописать текст в конец существующей заметки INFINITY-AGENT (по id). Исходный текст и свойства сохраняются; добавляется разделитель.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'id заметки' },
        content: { type: 'string', description: 'Текст, который нужно дописать' },
        separator: { type: 'string', description: 'Разделитель (по умолчанию пустая строка с двумя переводами строк)' },
      },
      required: ['id', 'content'],
    },
    async execute(args, ctx) {
      const store = requireStore(ctx);
      const id = String(args.id || '').trim();
      const raw = id ? store.getRaw(id) : null;
      if (!raw) return `Заметка с id=${id || '(пусто)'} не найдена.`;
      const add = String(args.content || '');
      if (!add.trim()) throw new Error('Пустой текст для дописывания');
      const sep = typeof args.separator === 'string' ? args.separator : '\n\n';
      const cur = String(raw.content || '');
      const next = cur ? (cur.replace(/\s+$/, '') + sep + add) : add;
      const res = store.saveNote({ id, content: next });
      if (res.error) return `Не удалось обновить заметку: ${res.error}`;
      return `Дописано в заметку id=${id} («${raw.title || 'Без названия'}»); теперь символов: ${next.length}.`;
    },
  },
  {
    name: 'notes_manage',
    description: 'Управление заметкой INFINITY-AGENT: favorite/unfavorite (избранное), pin/unpin (закрепить), archive/unarchive (архив), trash (в корзину), restore (вернуть из корзины), delete_forever (удалить навсегда только из корзины), move (переместить в папку — укажи folder).',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['favorite', 'unfavorite', 'pin', 'unpin', 'archive', 'unarchive', 'trash', 'restore', 'delete_forever', 'move'], description: 'Действие' },
        id: { type: 'string', description: 'id заметки' },
        folder: { type: 'string', description: 'Папка для действия move' },
      },
      required: ['action', 'id'],
    },
    async execute(args, ctx) {
      const store = requireStore(ctx);
      const id = String(args.id || '').trim();
      const action = String(args.action || '').trim();
      const raw = id ? store.getRaw(id) : null;
      if (!raw) return `Заметка с id=${id || '(пусто)'} не найдена.`;
      let res;
      switch (action) {
        case 'favorite': res = store.patchNote(id, { favorite: true }); break;
        case 'unfavorite': res = store.patchNote(id, { favorite: false }); break;
        case 'pin': res = store.patchNote(id, { pinned: true }); break;
        case 'unpin': res = store.patchNote(id, { pinned: false }); break;
        case 'archive': res = store.patchNote(id, { archived: true }); break;
        case 'unarchive': res = store.patchNote(id, { archived: false }); break;
        case 'trash': res = store.trashNote(id); break;
        case 'restore': res = store.restoreNote(id); break;
        case 'delete_forever':
          if (!raw.trashed) return 'Безвозвратно удалять можно только заметку из корзины (сначала trash).';
          res = store.deleteNoteForever(id); break;
        case 'move': {
          const folder = String(args.folder || '').trim();
          if (!folder) throw new Error('Для move укажи folder');
          res = store.moveNote(id, folder); break;
        }
        default: return `Неизвестное действие: ${action}`;
      }
      if (res && res.error) return `Ошибка: ${res.error}`;
      const labels = {
        favorite: 'добавлена в избранное', unfavorite: 'убрана из избранного', pin: 'закреплена', unpin: 'откреплена',
        archive: 'перемещена в архив', unarchive: 'возвращена из архива', trash: 'перемещена в корзину',
        restore: 'возвращена из корзины', delete_forever: 'удалена навсегда', move: `перемещена в папку ${args.folder}`,
      };
      return `Заметка id=${id} («${raw.title || 'Без названия'}») ${labels[action] || action}.`;
    },
  },
  {
    name: 'notes_folders',
    description: 'Показать папки и теги заметок INFINITY-AGENT (для выбора папки/тега при сохранении или фильтрации).',
    parameters: { type: 'object', properties: {} },
    async execute(args, ctx) {
      const store = requireStore(ctx);
      const folders = store.listFolders().folders || [];
      const tags = store.listTags().tags || [];
      return 'Папки: ' + folders.join(', ') + '\n' +
        (tags.length ? 'Теги: ' + tags.map((t) => `#${t.name} (${t.count})`).join(', ') : 'Тегов пока нет.');
    },
  },
];
