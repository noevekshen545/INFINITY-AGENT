'use strict';
/**
 * Инструменты навигации по кодовой базе:
 *   codebase_search — лексический поиск по файлам, символам и истории git;
 *   codebase_map — компактная repo-map (структура, ключевые символы, ветка и последние коммиты).
 * Используют общий индекс ctx.registry.codeIndex (src/code-index.js).
 */

const KIND_RU = {
  file: 'файл',
  function: 'функция',
  class: 'класс',
  method: 'метод',
  interface: 'интерфейс',
  type: 'тип',
  commit: 'коммит',
};

function clip(text, max = 280) {
  const s = String(text == null ? '' : text);
  if (s.length <= max) return s;
  return s.slice(0, Math.max(0, max - 1)) + '…';
}

function fmtScore(score) {
  const n = Number(score);
  return Number.isFinite(n) ? String(Math.round(n * 100) / 100) : '0';
}

function formatSearchResults(query, res) {
  const results = res && Array.isArray(res.results) ? res.results : [];
  if (!results.length) {
    return `Ничего не найдено по запросу «${query}» в кодовой базе (файлы, символы, git-история).`;
  }
  const lines = [`Найдено результатов: ${results.length} · запрос «${query}»${res.workspace ? ' · ' + res.workspace : ''}`];
  results.forEach((r, i) => {
    const num = i + 1;
    if (r.type === 'commit') {
      const hash = String(r.hash || '').slice(0, 7);
      lines.push(`${num}. [коммит${hash ? ' ' + hash : ''}] ${r.name || ''} (score=${fmtScore(r.score)})`);
    } else if (r.type === 'symbol') {
      const kind = KIND_RU[r.kind] || r.kind || 'символ';
      lines.push(`${num}. [символ · ${kind}] ${r.path}:${r.line} — ${r.name} (score=${fmtScore(r.score)})`);
    } else {
      lines.push(`${num}. [файл] ${r.path}${r.line ? ':' + r.line : ''} (score=${fmtScore(r.score)})`);
    }
    const snippet = String(r.snippet || '').replace(/\s+/g, ' ').trim();
    if (snippet) lines.push(`   ${clip(snippet, 280)}`);
  });
  return lines.join('\n');
}

module.exports = [
  {
    name: 'codebase_search',
    description: 'Лексический поиск по кодовой базе рабочей папки: файлы, символы (функции, классы, методы, интерфейсы, типы) и история git (сообщения, тела и хеши коммитов). Использует локальный индекс и repo-map; индекс строится автоматически и обновляется при устаревании или смене workspace. Для общего обзора структуры проекта используй codebase_map.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Поисковый запрос: имя файла или символа, фрагмент кода, сообщение или хеш коммита' },
        limit: { type: 'number', minimum: 1, maximum: 30, description: 'Сколько результатов вернуть (1–30, по умолчанию 8)' },
        rebuild: { type: 'boolean', description: 'true — принудительно перестроить индекс перед поиском' },
        include_git: { type: 'boolean', description: 'Искать также по истории git (по умолчанию true)' },
      },
      required: ['query'],
    },
    async execute(args, ctx) {
      const codeIndex = ctx && ctx.registry && ctx.registry.codeIndex;
      if (!codeIndex) throw new Error('Индекс кодовой базы недоступен');
      const a = args || {};
      const query = String(a.query == null ? '' : a.query).trim();
      if (!query) return 'Пустой запрос: укажи, что искать в кодовой базе.';
      const rawLimit = Number(a.limit);
      const limit = Math.min(Math.max(Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : 8, 1), 30);
      if (a.rebuild) await codeIndex.build({ force: true });
      else await codeIndex.ensureFresh();
      const res = await codeIndex.search(query, { limit, includeGit: a.include_git !== false });
      return formatSearchResults(query, res);
    },
  },
  {
    name: 'codebase_map',
    description: 'Обзор структуры кодовой базы (repo map): ключевые символы и файлы, отранжированные по связности ссылок (как graph ranking), с ключевыми символами файлов, текущей git-веткой и последними 5 коммитами. Индекс строится автоматически; результат ограничен max_chars. Используй в начале работы с незнакомым проектом, чтобы понять его устройство и главные точки входа.',
    parameters: {
      type: 'object',
      properties: {
        max_chars: { type: 'number', minimum: 500, maximum: 12000, description: 'Максимальная длина карты в символах (500–12000, по умолчанию 4000)' },
        rebuild: { type: 'boolean', description: 'true — принудительно перестроить индекс перед построением карты' },
      },
      required: [],
    },
    async execute(args, ctx) {
      const codeIndex = ctx && ctx.registry && ctx.registry.codeIndex;
      if (!codeIndex) throw new Error('Индекс кодовой базы недоступен');
      const a = args || {};
      const rawMax = Number(a.max_chars);
      const maxChars = Math.min(Math.max(Number.isFinite(rawMax) && rawMax > 0 ? Math.floor(rawMax) : 4000, 500), 12000);
      const map = await codeIndex.repoMap({ maxChars, rebuild: !!a.rebuild });
      return map || 'Карта кодовой базы пуста.';
    },
  },
];
