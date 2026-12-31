'use strict';
/**
 * Инструменты куратора (v1.9): доступ агента к архиву неактивных инструментов и навыков.
 * Куратор переносит давно неиспользуемые собственные инструменты (tools/) и навыки (skills/)
 * в tools/.archive и skills/.archive; агент может посмотреть архив и восстановить нужное.
 */
module.exports = [
  {
    name: 'archive_list',
    description: 'Показать архив куратора: собственные инструменты и навыки, которые давно не использовались и были перенесены в архив (tools/.archive, skills/.archive). Если нужного инструмента или навыка нет среди активных — проверь архив и восстанови его через archive_restore.',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['all', 'tool', 'skill'], description: 'Что показать: all (по умолчанию), tool — инструменты, skill — навыки' },
      },
      required: [],
    },
    async execute(args, ctx) {
      const curator = (ctx && ctx.curator) || (ctx && ctx.registry && ctx.registry.curator);
      if (!curator) throw new Error('Куратор недоступен');
      const kind = ['tool', 'skill', 'all'].includes(args.kind) ? args.kind : 'all';
      const all = curator.listArchive();
      const lines = [];
      if (kind !== 'skill') {
        if (all.tools.length) {
          lines.push('Архивные инструменты (tools/.archive):');
          for (const t of all.tools) {
            lines.push(`- ${t.name}${t.lang ? ` [${t.lang}]` : ''} — ${t.description || 'без описания'} · в архиве с ${fmtDate(t.archivedAt)}${t.reason ? ' · ' + t.reason : ''} · восстановить: archive_restore {name:"${t.name}", kind:"tool"}`);
          }
        } else lines.push('Архивных инструментов нет.');
      }
      if (kind !== 'tool') {
        if (all.skills.length) {
          if (lines.length) lines.push('');
          lines.push('Архивные навыки (skills/.archive):');
          for (const s of all.skills) {
            lines.push(`- ${s.name} — ${s.description || 'без описания'} · в архиве с ${fmtDate(s.archivedAt)}${s.reason ? ' · ' + s.reason : ''} · восстановить: archive_restore {name:"${s.name}", kind:"skill"}`);
          }
        } else lines.push('Архивных навыков нет.');
      }
      if (all.tools.length || all.skills.length) {
        lines.push('', 'Важно: архивный инструмент/навык не активен, пока ты не восстановишь его через archive_restore. Восстановление требует подтверждения пользователя в режиме «Спрашивать».');
      }
      return lines.join('\n');
    },
  },
  {
    name: 'archive_restore',
    description: 'Восстановить инструмент или навык из архива куратора по имени (переносит файл обратно в tools/ или skills/, переиндексирует и сразу активирует). Используй, когда нужный инструмент/навык отсутствует среди активных, но есть в архиве (см. archive_list). В режиме подтверждений требует одобрения пользователя.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Имя инструмента (snake_case) или навыка (латиница с дефисом)' },
        kind: { type: 'string', enum: ['tool', 'skill', 'all'], description: 'Тип: tool, skill или all (по умолчанию all — ищет в обоих архивах)' },
      },
      required: ['name'],
    },
    async execute(args, ctx) {
      const curator = (ctx && ctx.curator) || (ctx && ctx.registry && ctx.registry.curator);
      if (!curator) throw new Error('Куратор недоступен');
      const name = String(args.name || '').trim();
      if (!name) throw new Error('Укажи name инструмента или навыка');
      const res = await curator.restoreFromArchive({ name, kind: args.kind || 'all' });
      const what = res.kind === 'skill' ? `навык «${res.name}»` : `инструмент «${res.name}»`;
      return `Восстановлен ${what} из архива: ${res.message || 'файл возвращён и активирован'}`;
    },
  },
];

function fmtDate(ts) {
  if (!ts) return '—';
  try { return new Date(ts).toLocaleString('ru-RU'); } catch { return String(ts); }
}
