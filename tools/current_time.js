// Пример пользовательского инструмента INFINITY-AGENT.
// Агент создаёт такие файлы сам через create_tool — они подхватываются без перезапуска.
// Формат: module.exports = { name, description, parameters, execute }

module.exports = {
  name: 'current_time',
  description: 'Возвращает текущие дату и время локального компьютера. Используй, когда нужны точные дата/время.',
  parameters: {
    type: 'object',
    properties: {
      format: { type: 'string', description: "'local' (по умолчанию) или 'iso'" },
    },
    required: [],
  },
  async execute(args) {
    const now = new Date();
    if (args && args.format === 'iso') return now.toISOString();
    return now.toLocaleString('ru-RU', { dateStyle: 'full', timeStyle: 'medium' });
  },
};
