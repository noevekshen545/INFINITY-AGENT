// Создано агентом INFINITY-AGENT 2026-12-24T09:31:53.168Z
module.exports = {
  name: 'bili_chat',
  description: 'Запрос к модели через прокси billion-context (сжатие контекста). messages — массив {role, content}. session — id сессии для bili. baseUrl — адрес прокси (по умолчанию http://127.0.0.1:8790).',
  parameters: {
    type: 'object',
    properties: {
      messages: {
        type: 'array',
        description: 'Массив сообщений [{role:"user"|"assistant"|"system", content:"..."}]',
        items: {
          type: 'object',
          properties: {
            role: { type: 'string' },
            content: { type: 'string' }
          },
          required: ['role', 'content']
        }
      },
      model: { type: 'string', description: 'Имя модели (по умолчанию qwen4)' },
      session: { type: 'string', description: 'Идентификатор сессии для bili (x-acp-session)' },
      baseUrl: { type: 'string', description: 'Адрес прокси bili (по умолчанию http://127.0.0.1:8790)' },
      max_tokens: { type: 'number' },
      temperature: { type: 'number' }
    },
    required: ['messages']
  },
  async execute(args, ctx) {
    const base = (args.baseUrl || 'http://127.0.0.1:8790').replace(/\/$/, '');
    const model = args.model || 'qwen4';
    const session = args.session || 'ferst-' + Date.now();
    const body = {
      model,
      messages: args.messages,
      x_acp_session: session
    };
    if (args.max_tokens) body.max_tokens = args.max_tokens;
    if (typeof args.temperature === 'number') body.temperature = args.temperature;
    const res = await fetch(base + '/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-acp-session': session
      },
      body: JSON.stringify(body)
    });
    if (!res.ok) {
      const t = await res.text();
      return 'Ошибка bili/движка ' + res.status + ': ' + t.slice(0, 500);
    }
    const j = await res.json();
    const choice = j.choices && j.choices[0];
    let out = '';
    if (choice && choice.message) {
      out = choice.message.content || '';
      if (choice.message.reasoning_content) {
        out += '\n\n[reasoning]: ' + choice.message.reasoning_content;
      }
    }
    const u = j.usage || {};
    out += '\n\n--- tokens: prompt=' + (u.prompt_tokens || '?') +
      ' completion=' + (u.completion_tokens || '?') +
      ' total=' + (u.total_tokens || '?') +
      (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens != null
        ? ' cached=' + u.prompt_tokens_details.cached_tokens : '');
    return out;
  }
};