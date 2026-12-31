'use strict';
/** Статус тёмной темы и UI-модификации плагина dark-theme. */
const fs = require('fs');
const path = require('path');

function pluginStoreOf(ctx) {
  return (ctx && ctx.registry && ctx.registry.plugins) || null;
}

module.exports = {
  name: 'theme_status',
  description: 'Показать статус тёмной темы INFINITY-AGENT: включён ли плагин dark-theme, есть ли UI-файл ui/theme.css и присутствует ли его CSS в активном UI-бандле (применяется/откатывается мгновенно при включении/выключении плагина).',
  parameters: { type: 'object', properties: {} },
  async execute(_args, ctx) {
    const store = pluginStoreOf(ctx);
    const plugin = store ? store.get('dark-theme') : null;
    if (!plugin) return 'Плагин dark-theme не найден в plugins/dark-theme.';
    const root = (ctx && ctx.registry && ctx.registry.root) || (ctx && ctx.root) || path.join(__dirname, '..', '..');
    const cssFile = path.join(root, 'plugins', 'dark-theme', 'ui', 'theme.css');
    const cssExists = fs.existsSync(cssFile);
    let applied = false;
    try {
      if (store && typeof store.uiBundle === 'function') {
        const bundle = store.uiBundle();
        applied = (bundle.plugins || []).some((p) => p.id === 'dark-theme');
      }
    } catch { /* */ }
    return [
      `Тёмная тема (плагин dark-theme): ${plugin.enabled ? 'включена' : 'выключена'}.`,
      `UI-модификация: ui/theme.css — ${cssExists ? 'файл на месте' : 'файл не найден'}, в активном UI-бандле: ${applied ? 'да (применена в окнах)' : 'нет'}.`,
      'Включение/выключение: переключатель в панели «Плагины» или enable_plugin/disable_plugin { "name": "dark-theme" } — изменения применяются/откатываются сразу, без перезагрузки и перезапуска Electron.',
    ].join('\n');
  },
};
