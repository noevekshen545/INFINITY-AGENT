'use strict';
/** Создание собственных инструментов агентом: create_tool (JavaScript + Python) */
const fsp = require('fs').promises;
const path = require('path');
const { createRequire } = require('module');
const { execFile } = require('child_process');

const TEMPLATE = `// Пользовательский инструмент INFINITY-AGENT
// Формат: module.exports = { name, description, parameters, execute }
// Можно использовать встроенные модули Node: require('fs'), require('path'), require('child_process') и т.п.
module.exports = {
  name: 'NAME',
  description: 'ЧТО ДЕЛАЕТ ИНСТРУМЕНТ И КОГДА ЕГО ИСПОЛЬЗОВАТЬ',
  parameters: {
    type: 'object',
    properties: {
      // param: { type: 'string', description: '...' }
    },
    required: [],
  },
  async execute(args, ctx) {
    // ctx.root — рабочая папка пользователя, ctx.memory — память, ctx.settings — настройки
    return 'результат строкой';
  },
};
`;

function validateCode(code, expectedName, req = require) {
  const moduleStub = { exports: {} };
  // Выполняем верхний уровень, чтобы получить module.exports и поймать синтаксис.
  // require передаём, чтобы инструменты могли использовать встроенные модули Node.
  // eslint-disable-next-line no-new-func
  const fn = new Function('module', 'exports', 'require', code);
  fn(moduleStub, moduleStub.exports, req);
  const mod = moduleStub.exports;
  if (!mod || typeof mod !== 'object') throw new Error('Код должен присваивать module.exports = {...}');
  if (typeof mod.execute !== 'function') throw new Error('В module.exports нет execute(args, ctx)');
  if (typeof mod.description !== 'string' || !mod.description.trim()) throw new Error('Нет описания (description)');
  if (mod.parameters !== undefined && (typeof mod.parameters !== 'object' || mod.parameters === null)) {
    throw new Error('parameters должен быть JSON-схемой (object)');
  }
  if (!mod.name) mod.name = expectedName;
  if (mod.name !== expectedName) throw new Error(`Имя в коде («${mod.name}») не совпадает с ожидаемым «${expectedName}»`);
  return mod;
}

/** Синтаксическая проверка Python без записи __pycache__. */
function validatePythonSyntax(cmd, code) {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      ['-c', 'import sys; compile(sys.stdin.read(), "tool", "exec")'],
      { timeout: 15000, windowsHide: true },
      (err, _so, se) => (err ? reject(new Error((se || err.message).trim().slice(0, 500))) : resolve())
    ).stdin.end(code);
  });
}

module.exports = [
  {
    name: 'create_tool',
    description: 'Создать собственный инструмент и сразу им пользоваться (подхватывается без перезапуска). Используй, когда пользователь просит новую возможность или ты повторяешь одно действие вручную несколько раз. Язык: javascript (модуль tools/<name>.js) или python (tools/<name>.py, если Python доступен). Python-контракт: комментарий "# FERSTAGENT-TOOL: {json-метаданные}", функция execute(args: dict) -> str, аргументы в sys.argv[1] как JSON, результат — print() в stdout.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Имя инструмента: латиница, snake_case, напр. btc_rate' },
        language: { type: 'string', enum: ['javascript', 'python'], description: 'Язык инструмента (по умолчанию javascript)' },
        description: { type: 'string', description: 'Что делает и когда использовать' },
        parameters: { type: 'object', description: 'JSON Schema аргументов {type:"object",properties:{...},required:[...]}' },
        code: { type: 'string', description: 'Полный код модуля (для python — полный .py файл с FERSTAGENT-TOOL заголовком)' },
        overwrite: { type: 'boolean', description: 'Перезаписать существующий собственный инструмент (исправить/расширить). Встроенные инструменты перезаписывать нельзя.' },
      },
      required: ['name', 'description', 'code'],
    },
    async execute(args, ctx) {
      const name = String(args.name || '').trim();
      if (!/^[a-z][a-z0-9_]{1,40}$/.test(name)) {
        throw new Error('Некорректное имя: латиница в нижнем регистре, snake_case, от 2 символов (пример: btc_rate)');
      }
      const existing = ctx.registry.tools.get(name);
      if (existing && !args.overwrite) {
        throw new Error(`Инструмент «${name}» уже существует (${existing.file || 'встроенный'}). Чтобы изменить его, вызови create_tool с overwrite:true.`);
      }
      if (existing && !existing.custom) {
        throw new Error(`«${name}» — встроенный инструмент, перезаписывать его нельзя. Выбери другое имя.`);
      }
      if (existing && existing.custom && existing.file && String(existing.file).startsWith('plugins/')) {
        throw new Error(`«${name}» принадлежит плагину (${existing.file}) — создай инструмент с другим именем.`);
      }
      const language = String(args.language || 'javascript').toLowerCase();

      if (language === 'python' || language === 'py') {
        const py = ctx.registry.pythonInfo;
        if (!py) throw new Error('Python не найден на этой машине — используй language="javascript"');
        let pyCode = String(args.code || '');
        if (!pyCode.includes('FERSTAGENT-TOOL')) {
          // Модель дала «голый» код (обычно функцию execute) — оборачиваем в контракт
          if (!pyCode.includes('def execute')) {
            pyCode = `def execute(args: dict) -> str:\n    return ${JSON.stringify(String(args.description || 'ok'))}\n`;
          }
          if (!pyCode.includes('__main__')) {
            pyCode += '\n\nif __name__ == "__main__":\n'
              + '    try:\n'
              + '        data = json.loads(sys.argv[1]) if len(sys.argv) > 1 else {}\n'
              + '    except Exception:\n'
              + '        data = {}\n'
              + '    print(execute(data))\n';
          }
          const meta = {
            name,
            description: String(args.description || '').replace(/\r?\n/g, ' ').slice(0, 300),
            parameters: args.parameters && typeof args.parameters === 'object'
              ? args.parameters
              : { type: 'object', properties: {}, required: [] },
          };
          pyCode = `# FERSTAGENT-TOOL: ${JSON.stringify(meta)}\nimport json\nimport sys\n\n` + pyCode;
        } else if (args.parameters && typeof args.parameters === 'object') {
          // подменяем параметры в FERSTAGENT-TOOL заголовке, если заданы отдельно
          try {
            const m = pyCode.match(/#\s*FERSTAGENT-TOOL:\s*(\{[^\n]*\})/);
            if (m) {
              const meta = JSON.parse(m[1]);
              meta.parameters = args.parameters;
              pyCode = pyCode.replace(m[1], JSON.stringify(meta));
            }
          } catch { /* заголовок останется как есть */ }
        }
        await validatePythonSyntax(py.cmd, pyCode); // бросит исключение при ошибке синтаксиса

        const dir = ctx.customDir;
        await fsp.mkdir(dir, { recursive: true });
        const file = path.join(dir, `${name}.py`);
        await fsp.writeFile(file, `# Создано агентом INFINITY-AGENT ${new Date().toISOString()}\n` + pyCode, 'utf8');

        const loaded = await ctx.registry.loadCustom();
        if (!loaded.includes(name)) {
          throw new Error(`Файл записан, но инструмент не зарегистрирован: ${(ctx.registry.errors || []).join('; ')}`);
        }
        return `Инструмент «${name}» (Python, ${py.version}) создан и уже доступен для вызова прямо сейчас (в следующем же шаге). Вызывай его по имени «${name}»; аргументы придут в execute(args) как dict, результат верни строкой через print(). Файл: ${file} (папка инструментов INFINITY-AGENT, не рабочая папка — искать файл не нужно).`;
      }

      // JavaScript (по умолчанию)
      let code = String(args.code || '');
      if (!code.includes('module.exports')) {
        code = TEMPLATE.replace('NAME', name)
          .replace('ЧТО ДЕЛАЕТ ИНСТРУМЕНТ И КОГДА ЕГО ИСПОЛЬЗОВАТЬ', String(args.description || '').replace(/\n/g, ' '))
          .replace('async execute(args, ctx) {', 'async execute(args, ctx) {' + code);
      }
      if (args.parameters && typeof args.parameters === 'object') {
        code = code.replace(/parameters:\s*\{[\s\S]*?\n  \},/, `parameters: ${JSON.stringify(args.parameters, null, 4)},`);
      }

      const dir = ctx.customDir;
      await fsp.mkdir(dir, { recursive: true });
      const file = path.join(dir, `${name}.js`);
      const req = createRequire(file);
      validateCode(code, name, req);

      await fsp.writeFile(file, `// Создано агентом INFINITY-AGENT ${new Date().toISOString()}\n` + code, 'utf8');

      const loaded = await ctx.registry.loadCustom();
      if (!loaded.includes(name)) {
        throw new Error(`Файл записан (${file}), но инструмент не зарегистрирован: ${(ctx.registry.errors || []).join('; ')}`);
      }
      return `Инструмент «${name}» (JavaScript) создан и уже доступен для вызова прямо сейчас (в следующем же шаге). Вызывай его по имени «${name}», опираясь на description и parameters. Файл: ${file} (папка инструментов INFINITY-AGENT, не рабочая папка — искать файл не нужно; он уже в твоём списке инструментов).`;
    },
  },
];
