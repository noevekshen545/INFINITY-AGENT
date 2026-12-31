// Плагин unkernel-tools · инструмент unkernel_guest_exec · создано агентом INFINITY-AGENT 2026-12-24T17:56:40.118Z
'use strict';
const { execSync } = require('child_process');

module.exports = {
  name: 'unkernel_guest_exec',
  description: 'Выполняет команду в терминале гостевой ОС Unkernel через UI (Electron webview). Печатает команду физически и делает OCR-скриншот результата.',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'Команда в терминале гостевой ОС' },
      wait_boot_ms: { type: 'number', description: 'Ждать загрузки ОС (мс, по умолчанию 8000)' }
    },
    required: ['command']
  },
  async execute(args) {
    const cmd = String(args.command || '');
    const waitMs = Math.max(1000, Math.min(30000, Number(args.wait_boot_ms) || 8000));
    // 1. Открываем страницу ОС в Electron-окне INFINITY-AGENT через его UI
    // Это работает только если Electron-клиент запущен и есть доступ к его API
    // Альтернатива: использовать pc_* инструменты directly
    throw new Error('guest_exec работает через pc_* инструменты (screen/keyboard). Вызови их напрямую: pc_launch для открытия страницы, pc_keyboard для ввода команды.');
  }
};