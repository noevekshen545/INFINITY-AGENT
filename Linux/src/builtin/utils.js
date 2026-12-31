'use strict';
/** Утилиты: calc (безопасный калькулятор), datetime, todo (план сессии) */

/* ---------- Безопасный парсер арифметики (без eval) ---------- */
function evalExpression(src) {
  const s = String(src).replace(/×/g, '*').replace(/÷/g, '/').replace(/−/g, '-');
  let i = 0;
  const skip = () => { while (/\s/.test(s[i] || '')) i++; };
  const peek = () => s[i];

  function parseExpr() {
    let v = parseTerm();
    for (;;) {
      skip();
      const c = peek();
      if (c === '+') { i++; v += parseTerm(); }
      else if (c === '-') { i++; v -= parseTerm(); }
      else return v;
    }
  }
  function parseTerm() {
    let v = parseFactor();
    for (;;) {
      skip();
      const c = peek();
      if (c === '*') { i++; v *= parseFactor(); }
      else if (c === '/') { i++; const d = parseFactor(); if (d === 0) throw new Error('деление на ноль'); v /= d; }
      else if (c === '%') { i++; const d = parseFactor(); if (d === 0) throw new Error('деление на ноль'); v %= d; }
      else return v;
    }
  }
  function parseFactor() {
    let v = parseUnary();
    skip();
    if (peek() === '^') { i++; v = Math.pow(v, parseFactor()); }
    return v;
  }
  function parseUnary() {
    skip();
    if (peek() === '-') { i++; return -parseUnary(); }
    if (peek() === '+') { i++; return parseUnary(); }
    return parseAtom();
  }
  function parseAtom() {
    skip();
    if (peek() === '(') {
      i++;
      const v = parseExpr();
      skip();
      if (peek() !== ')') throw new Error(`ожидалась ")" на позиции ${i}`);
      i++;
      return v;
    }
    const idm = /^[a-zA-Z]+/.exec(s.slice(i));
    if (idm) {
      const name = idm[0].toLowerCase();
      if (name === 'pi') { i += idm[0].length; return Math.PI; }
      if (name === 'e') { i += idm[0].length; return Math.E; }
      throw new Error(`неизвестная константа "${name}" (доступны pi, e)`);
    }
    const num = /^\d+(\.\d+)?([eE][+-]?\d+)?/.exec(s.slice(i));
    if (!num) throw new Error(`ожидалось число или "(" на позиции ${i}`);
    i += num[0].length;
    return parseFloat(num[0]);
  }

  const v = parseExpr();
  skip();
  if (i < s.length) throw new Error(`лишние символы на позиции ${i}: «${s.slice(i, i + 20)}»`);
  if (!Number.isFinite(v)) throw new Error('результат не является конечным числом');
  return Math.round(v * 1e10) / 1e10;
}

/* ---------- todo: план текущей сессии ---------- */
function renderTodos(list) {
  if (!list.length) return 'Список задач пуст.';
  return list.map((t) => `${t.done ? '[x]' : '[ ]'} #${t.id} ${t.text}`).join('\n');
}

module.exports = [
  {
    name: 'calc',
    description: 'Калькулятор: безопасное вычисление арифметического выражения (+ - * / % ^, скобки, числа, pi, e). Используй для точных расчётов без терминала.',
    parameters: {
      type: 'object',
      properties: {
        expression: { type: 'string', description: 'Выражение, например: (17+29)*3-44' },
      },
      required: ['expression'],
    },
    async execute(args) {
      const expr = String(args.expression || '').trim();
      if (!expr) throw new Error('expression пустой');
      const value = evalExpression(expr);
      return `${expr} = ${value}`;
    },
  },
  {
    name: 'datetime',
    description: 'Текущая дата и время: локальная, ISO и unix, день недели. Можно сдвинуть часовой пояс через tz_offset_hours.',
    parameters: {
      type: 'object',
      properties: {
        tz_offset_hours: { type: 'number', description: 'Смещение UTC в часах (напр. 3 для МСК). По умолчанию — локальное время машины.' },
      },
      required: [],
    },
    async execute(args) {
      const now = new Date();
      const days = ['воскресенье', 'понедельник', 'вторник', 'среда', 'четверг', 'пятница', 'суббота'];
      if (args.tz_offset_hours !== undefined && args.tz_offset_hours !== null) {
        const shifted = new Date(now.getTime() + args.tz_offset_hours * 3600000 + now.getTimezoneOffset() * 60000);
        return `${shifted.toLocaleString('ru-RU')} · ${days[shifted.getDay()]} · UTC${args.tz_offset_hours >= 0 ? '+' : ''}${args.tz_offset_hours}`;
      }
      return [
        `Локально: ${now.toLocaleString('ru-RU')} (${days[now.getDay()]})`,
        `ISO: ${now.toISOString()}`,
        `Unix: ${Math.floor(now.getTime() / 1000)}`,
      ].join('\n');
    },
  },
  {
    name: 'todo',
    description: 'Список задач/план текущей сессии. Действия: list (показать), add (добавить, text), complete (отметить выполненной, id), remove (удалить, id), clear (очистить). Веди план через todo для многошаговых задач и сразу отмечай выполненные пункты (complete): пока в плане остаются незавершённые задачи, агент продолжает работу и не останавливается на промежуточном сообщении; закрывай ход только после выполнения всех пунктов.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'add', 'complete', 'remove', 'clear'], description: 'Действие' },
        text: { type: 'string', description: 'Текст задачи (для add)' },
        id: { type: 'number', description: 'Номер задачи (для complete/remove)' },
      },
      required: ['action'],
    },
    async execute(args, ctx) {
      const s = ctx.session;
      if (!s) throw new Error('todo доступен только внутри сессии');
      if (!Array.isArray(s.todos)) s.todos = [];
      const list = s.todos;
      switch (args.action) {
        case 'add': {
          const text = String(args.text || '').trim();
          if (!text) throw new Error('text пустой');
          const id = list.length ? Math.max(...list.map((t) => t.id)) + 1 : 1;
          list.push({ id, text, done: false });
          return `Добавлено #${id}: ${text}\n\n${renderTodos(list)}`;
        }
        case 'complete': {
          const id = Number(args.id);
          const t = list.find((x) => x.id === id);
          if (!t) throw new Error(`Задача #${id} не найдена`);
          t.done = true;
          return `Выполнено #${id}: ${t.text}\n\n${renderTodos(list)}`;
        }
        case 'remove': {
          const id = Number(args.id);
          const idx = list.findIndex((x) => x.id === id);
          if (idx < 0) throw new Error(`Задача #${id} не найдена`);
          const [t] = list.splice(idx, 1);
          return `Удалено #${id}: ${t.text}\n\n${renderTodos(list)}`;
        }
        case 'clear': {
          list.length = 0;
          return 'Список задач очищен.';
        }
        default:
          return renderTodos(list);
      }
    },
  },
];
