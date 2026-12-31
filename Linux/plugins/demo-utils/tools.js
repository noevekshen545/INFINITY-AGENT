'use strict';
// Плагин demo-utils: инструмент word_count по общему стандарту плагинов INFINITY-AGENT.
// Стандарт: plugins/<имя>/plugin.json (манифест) + *.js (модули с инструментами).

module.exports = [
  {
    name: 'word_count',
    description: 'Подсчитать слова/строки/символы в тексте. Простой пример плагина по общему стандарту.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Текст для анализа' },
      },
      required: ['text'],
    },
    async execute(args) {
      const text = String(args.text || '');
      const words = text.match(/\S+/g) || [];
      const lines = text.split(/\r?\n/).length;
      return `Слов: ${words.length} · Строк: ${lines} · Символов: ${text.length}`;
    },
  },
];
