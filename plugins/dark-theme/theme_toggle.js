'use strict';
/**
 * Переключатель тёмной темы через штатный механизм UI-плагинов INFINITY-AGENT.
 * Раньше инструмент правил public/index.html и public/theme-dark.css (изменения оставались
 * после выключения плагина). Теперь тема — это plugins/dark-theme/ui/theme.css: включаем/выключаем
 * плагин, а Electron/браузер применяет или откатывает CSS сразу по SSE-событию plugins_changed.
 */
function pluginStoreOf(ctx) {
  return (ctx && ctx.registry && ctx.registry.plugins) || null;
}

module.exports = {
  name: 'theme_toggle',
  description: 'Включить/выключить тёмную тему INFINITY-AGENT: on/toggle — включить плагин dark-theme (тёмная тема применится сразу во всех окнах без перезагрузки), off — выключить и мгновенно вернуть светлую тему, auto — включить по системной теме не поддерживается (включает тему). CSS берётся из plugins/dark-theme/ui/theme.css.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['on', 'off', 'auto', 'toggle'], description: 'Действие: on, off, auto (=on) или toggle' },
    },
    required: ['action'],
  },
  async execute(args, ctx) {
    const store = pluginStoreOf(ctx);
    if (!store) return 'Ошибка: реестр плагинов недоступен.';
    const action = String(args && args.action || 'toggle').toLowerCase();
    if (!['on', 'off', 'auto', 'toggle'].includes(action)) {
      return 'Неизвестное действие: ' + action + '. Используй on, off, auto или toggle.';
    }
    const cur = store.get('dark-theme');
    if (!cur) return 'Ошибка: плагин dark-theme не найден в plugins/dark-theme.';
    const next = action === 'toggle' ? !cur.enabled : (action !== 'off');
    if (cur.enabled === next) {
      return next ? 'Тёмная тема уже включена (плагин dark-theme активен).' : 'Тёмная тема уже выключена (плагин dark-theme отключён).';
    }
    const plugin = await store.toggle('dark-theme', next);
    if (next) {
      return `Тёмная тема включена (плагин «${plugin.name || 'dark-theme'}» активен). UI-модификация plugins/dark-theme/ui/theme.css применена сразу во всех открытых окнах без перезагрузки и перезапуска Electron.`;
    }
    return 'Тёмная тема выключена: плагин dark-theme отключён, UI-модификация снята сразу — интерфейс вернулся к светлой теме без перезагрузки.';
  },
};
