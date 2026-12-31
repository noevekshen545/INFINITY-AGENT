'use strict';
/**
 * Браузер агента: панель-просмотрщик справа от чата + инструменты автоматизации.
 * open_browser — открыть страницу/файл; browser_navigate/back/forward/reload — навигация;
 * browser_snapshot — текст и интерактивные элементы с ref; browser_click/browser_type/
 * browser_scroll — действия; browser_screenshot — PNG-скриншот; browser_eval — JS в странице;
 * browser_wait — пауза. Команды идут через мост server → UI (SSE) → webview/iframe → ответ.
 */
const fsp = require('fs').promises;
const path = require('path');
const { sliceSafe } = require('../textsafe');

async function browserCall(ctx, action, payload = {}, timeoutMs = 30000) {
  if (!ctx.browser || typeof ctx.browser.command !== 'function') throw new Error('Панель браузера недоступна');
  return await ctx.browser.command(action, payload, timeoutMs);
}

function jsonText(val, max = 6000) {
  const s = typeof val === 'string' ? val : JSON.stringify(val, null, 2);
  return s.length > max ? sliceSafe(s, max) + `\n… [обрезано, всего ${s.length} символов]` : s;
}

function fmtSnapshot(s) {
  if (!s || typeof s !== 'object') return jsonText(s);
  const lines = [];
  lines.push(`Страница: ${s.title || '(без названия)'}`);
  lines.push(`URL: ${s.url || ''}`);
  if (s.scrollHeight != null) lines.push(`Прокрутка: ${s.scrollY || 0} из ${Math.max(0, (s.scrollHeight || 0) - (s.innerHeight || 0))} px (окно ${s.innerHeight || '?'} px)`);
  if (Array.isArray(s.elements) && s.elements.length) {
    lines.push('', 'Интерактивные элементы (для browser_click / browser_type можно указывать ref, selector или text):');
    for (const el of s.elements.slice(0, 100)) {
      const parts = [`[${el.ref}]`, `<${el.tag}${el.type ? ' type=' + el.type : ''}>`];
      if (el.text) parts.push(JSON.stringify(sliceSafe(String(el.text), 100)));
      if (el.placeholder) parts.push('placeholder=' + JSON.stringify(el.placeholder));
      if (el.href) parts.push('href=' + el.href);
      if (el.name) parts.push('name=' + el.name);
      lines.push('  ' + parts.join(' '));
    }
  } else {
    lines.push('', 'Интерактивных элементов не найдено.');
  }
  if (s.text) lines.push('', 'Текст страницы (сокращённо):', sliceSafe(String(s.text), 9000));
  const out = lines.join('\n');
  return out.length > 14000 ? sliceSafe(out, 14000) + '\n… [обрезано]' : out;
}

module.exports = [
  {
    name: 'open_browser',
    description: 'Открыть страницу или файл в панели-браузере пользователя (справа от чата). Используй для демонстрации результата: создал страницу/график/отчёт — открой его; или когда пользователь просит «открой/покажи страницу». url — http(s)-страница; path — файл внутри рабочей папки. После открытия доступны browser_snapshot, browser_click, browser_type, browser_scroll, browser_screenshot и др.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'http(s)-адрес страницы' },
        path: { type: 'string', description: 'Путь к файлу внутри рабочей папки' },
        title: { type: 'string', description: 'Название для панели (необязательно)' },
        mode: { type: 'string', enum: ['browser', 'editor'], description: 'Куда открыть HTML-файл: browser — страница в браузере (по умолчанию), editor — исходный код в редакторе. Для остальных файлов не используется.' },
      },
      required: [],
    },
    async execute(args, ctx) {
      if (!ctx.browser) throw new Error('браузерная панель недоступна');
      const url = String(args.url || '').trim();
      const filePath = String(args.path || '').trim();
      let target;
      if (url) {
        const u = new URL(url);
        if (!['http:', 'https:'].includes(u.protocol)) throw new Error('для браузера доступны только http/https');
        target = { type: 'url', url: u.toString(), title: String(args.title || u.host).slice(0, 80) };
      } else if (filePath) {
        const pathMod = require('path');
        const fsMod = require('fs');
        const abs = pathMod.resolve(ctx.root, filePath);
        const rel = pathMod.relative(ctx.root, abs);
        if (rel.startsWith('..') || pathMod.isAbsolute(rel)) throw new Error('путь вне рабочей папки');
        if (!fsMod.existsSync(abs)) throw new Error(`файл не найден: ${rel}`);
        if (!fsMod.statSync(abs).isFile()) throw new Error(`это не файл (папка?): ${rel}`);
        const isHtmlLike = ['html', 'htm', 'xhtml'].includes(String(pathMod.extname(rel)).replace(/^\./, '').toLowerCase());
        target = { type: 'file', path: rel.replace(/\\/g, '/'), workspace: ctx.root, title: String(args.title || pathMod.basename(rel)).slice(0, 80) };
        if (String(args.mode || '').toLowerCase() === 'editor' && isHtmlLike) target.mode = 'editor';
      } else {
        throw new Error('укажи url или path');
      }
      ctx.browser.open(target);
      const where = target.mode === 'editor' ? ' в редакторе кода' : ' в панели браузера';
      return `Открыто${where}: ${target.title} (${target.type === 'url' ? target.url : target.path}). Панель появится справа от чата у пользователя автоматически.`;
    },
  },
  {
    name: 'browser_new_tab',
    description: 'Открыть новую вкладку во встроенном браузере агента (необязательно сразу с http/https-адресом). Старые вкладки остаются открытыми, новая становится активной — дальнейшие browser_snapshot / browser_click / browser_type работают с ней.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'http(s)-адрес для открытия в новой вкладке (необязательно)' },
      },
      required: [],
    },
    async execute(args, ctx) {
      let url = String(args.url || '').trim();
      if (url) {
        let u;
        try { u = new URL(url); } catch { throw new Error('Некорректный url'); }
        if (!['http:', 'https:'].includes(u.protocol)) throw new Error('для браузера доступны только http/https');
        url = u.toString();
      }
      const res = await browserCall(ctx, 'new_tab', { url }, 45000);
      return `Открыта новая вкладка: ${res.title || '(без названия)'}${res.url ? ' — ' + res.url : ''} (всего вкладок: ${res.tabs || 1}).`;
    },
  },
  {
    name: 'browser_navigate',
    description: 'Перейти по URL в активной вкладке панели браузера (если вкладки нет — откроет страницу в новой). Ждёт загрузки страницы. Для управления страницей в Electron используется webview; в веб-версии — только локальные/разрешённые iframe.',
    parameters: {
      type: 'object',
      properties: { url: { type: 'string', description: 'http(s)-адрес для перехода' } },
      required: ['url'],
    },
    async execute(args, ctx) {
      const url = String(args.url || '').trim();
      if (!url) throw new Error('пустой url');
      const res = await browserCall(ctx, 'navigate', { url }, 45000);
      return `Перешли на страницу: ${res.title || '(без названия)'} — ${res.url || url}`;
    },
  },
  {
    name: 'browser_back',
    description: 'Кнопка «Назад» в активной вкладке браузера.',
    parameters: { type: 'object', properties: {}, required: [] },
    async execute(args, ctx) {
      const res = await browserCall(ctx, 'back', {}, 30000);
      return `Назад: ${res.title || ''} — ${res.url || ''}`;
    },
  },
  {
    name: 'browser_forward',
    description: 'Кнопка «Вперёд» в активной вкладке браузера.',
    parameters: { type: 'object', properties: {}, required: [] },
    async execute(args, ctx) {
      const res = await browserCall(ctx, 'forward', {}, 30000);
      return `Вперёд: ${res.title || ''} — ${res.url || ''}`;
    },
  },
  {
    name: 'browser_reload',
    description: 'Перезагрузить активную страницу браузера.',
    parameters: { type: 'object', properties: {}, required: [] },
    async execute(args, ctx) {
      const res = await browserCall(ctx, 'reload', {}, 30000);
      return `Страница перезагружена: ${res.title || ''} — ${res.url || ''}`;
    },
  },
  {
    name: 'browser_snapshot',
    description: 'Снимок активной страницы браузера: заголовок, URL, видимый текст, позиция прокрутки и список интерактивных элементов (ссылки, кнопки, поля) с ref e1, e2… для browser_click/browser_type. Используй первым перед кликами/вводом, чтобы понять структуру страницы и найти элементы.',
    parameters: { type: 'object', properties: {}, required: [] },
    async execute(args, ctx) {
      const snap = await browserCall(ctx, 'snapshot', {}, 30000);
      return fmtSnapshot(snap);
    },
  },
  {
    name: 'browser_click',
    description: 'Кликнуть по элементу на активной странице. Можно указать ref из browser_snapshot (например "e3"), CSS-селектор или видимый текст (text). Если подходящих элементов несколько — index (0, 1, …) или более точный selector/text.',
    parameters: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'ref элемента из browser_snapshot (e1, e2…)' },
        selector: { type: 'string', description: 'CSS-селектор элемента' },
        text: { type: 'string', description: 'Подстрока видимого текста/placeholder/aria-label элемента' },
        index: { type: 'number', description: 'Индекс элемента среди найденных (по умолчанию 0)' },
      },
      required: [],
    },
    async execute(args, ctx) {
      const res = await browserCall(ctx, 'click', {
        ref: args.ref || '', selector: args.selector || '', text: args.text || '', index: Number(args.index) || 0,
      }, 30000);
      if (!res || !res.ok) throw new Error((res && res.error) || 'не удалось кликнуть');
      return `Клик выполнен: ${res.clicked || res.tag || 'элемент'}${res.href ? ' → ' + res.href : ''}. Подсказка: после клика сделай browser_snapshot, чтобы увидеть новое состояние.`;
    },
  },
  {
    name: 'browser_type',
    description: 'Ввести текст в поле ввода/textarea/редактируемый элемент на активной странице. Укажи ref из browser_snapshot, selector или text (placeholder/подпись). submit=true — нажать Enter/отправить форму после ввода.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Текст для ввода' },
        ref: { type: 'string', description: 'ref поля из browser_snapshot' },
        selector: { type: 'string', description: 'CSS-селектор поля' },
        text_hint: { type: 'string', description: 'Подстрока placeholder/aria-label/name для поиска поля (необязательно)' },
        index: { type: 'number', description: 'Индекс среди найденных полей (по умолчанию 0)' },
        submit: { type: 'boolean', description: 'Отправить форму / нажать Enter после ввода' },
      },
      required: ['text'],
    },
    async execute(args, ctx) {
      const res = await browserCall(ctx, 'type', {
        text: String(args.text ?? ''), ref: args.ref || '', selector: args.selector || '',
        hint: args.text_hint || '', index: Number(args.index) || 0, submit: !!args.submit,
      }, 30000);
      if (!res || !res.ok) throw new Error((res && res.error) || 'не удалось ввести текст');
      return `Текст введён (${res.typed || 0} символов) в <${res.tag || 'input'}>${res.submitted ? '; форма отправлена (Enter)' : ''}.`;
    },
  },
  {
    name: 'browser_scroll',
    description: 'Прокрутить активную страницу браузера: direction down/up/top/bottom (по умолчанию down), amount — пикселей для down/up (по умолчанию 600). Возвращает позицию прокрутки.',
    parameters: {
      type: 'object',
      properties: {
        direction: { type: 'string', enum: ['down', 'up', 'top', 'bottom'], description: 'Куда прокрутить' },
        amount: { type: 'number', description: 'Пикселей для down/up (по умолчанию 600)' },
      },
      required: [],
    },
    async execute(args, ctx) {
      const res = await browserCall(ctx, 'scroll', { direction: String(args.direction || 'down'), amount: Number(args.amount) || 600 }, 20000);
      return `Прокрутка: position ${res.scrollY || 0} из ${Math.max(0, (res.scrollHeight || 0) - (res.innerHeight || 0))} px (высота ${res.scrollHeight || 0} px, окно ${res.innerHeight || 0} px).`;
    },
  },
  {
    name: 'browser_screenshot',
    description: 'Сделать PNG-скриншот активной страницы браузера и сохранить файл в рабочую папку (по умолчанию screenshots/screenshot-<время>.png; можно указать path). Работает в Electron-приложении (webview); возвращает путь к файлу и размеры. Превью автоматически показывается пользователю в чате — клик открывает файл в панели браузера.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Куда сохранить PNG (относительно рабочей папки; необязательно)' },
      },
      required: [],
    },
    async execute(args, ctx) {
      const shot = await browserCall(ctx, 'screenshot', {}, 30000);
      if (!shot || !shot.base64) throw new Error('браузер не вернул изображение');
      const buf = Buffer.from(shot.base64, 'base64');
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      let rel = String(args.path || '').trim() || `screenshots/screenshot-${stamp}.png`;
      if (!/\.png$/i.test(rel)) rel += '.png';
      const abs = path.resolve(ctx.root, rel);
      const check = path.relative(ctx.root, abs);
      if (check.startsWith('..') || path.isAbsolute(check)) throw new Error('путь скриншота вне рабочей папки');
      await fsp.mkdir(path.dirname(abs), { recursive: true });
      await fsp.writeFile(abs, buf);
      const relPosix = rel.replace(/\\/g, '/');
      return {
        __ferst_screenshots: [{
          path: relPosix, workspace: ctx.root, title: `Скриншот страницы: ${String(shot.title || shot.url || relPosix.split('/').pop() || 'браузер').slice(0, 80)}`,
          width: Number(shot.width) || 0, height: Number(shot.height) || 0, bytes: buf.length,
        }],
        text: `Скриншот сохранён: ${abs} (${shot.width}×${shot.height} px, ${Math.round(buf.length / 1024)} КБ). Относительный путь: ${relPosix}. Превью показано пользователю в чате — клик открывает файл в панели браузера; open_browser path="${relPosix}" тоже открывает его.`,
      };
    },
  },
  {
    name: 'browser_eval',
    description: 'Выполнить JavaScript на активной странице браузера (выражение или несколько операторов) и вернуть результат. Используй осторожно для извлечения данных или данных форм, когда browser_snapshot недостаточно.',
    parameters: {
      type: 'object',
      properties: {
        expression: { type: 'string', description: 'JavaScript-выражение или код (например "document.querySelectorAll(\'a\').length" или "return document.title")' },
      },
      required: ['expression'],
    },
    async execute(args, ctx) {
      const expression = String(args.expression || '').trim();
      if (!expression) throw new Error('пустое expression');
      const res = await browserCall(ctx, 'eval', { expression }, 30000);
      return jsonText(res === undefined ? null : res, 8000);
    },
  },
  {
    name: 'browser_wait_for',
    description: 'Дождаться на активной странице появления CSS-селектора (selector) и/или текста (text) — надёжнее фиксированной паузы browser_wait после клика, навигации или загрузки. Если указаны оба условия, ждём выполнения обоих. gone:true — наоборот, дождаться исчезновения (закрытия спиннера/оверлея/сообщения). timeout — максимум ожидания в мс (по умолчанию 10000, до 60000). Возвращает, сколько ждали и что нашли; при таймауте — ok:false с подсказкой сделать browser_snapshot.',
    parameters: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS-селектор элемента, появления которого ждём (напр. ".result", "#done", "button.submit")' },
        text: { type: 'string', description: 'Текст, появления которого ждём на странице (подстрока видимого текста)' },
        gone: { type: 'boolean', description: 'true — ждать исчезновения селектора/текста (по умолчанию false — появления)' },
        timeout: { type: 'number', description: 'Максимум ожидания в миллисекундах (по умолчанию 10000, максимум 60000)' },
      },
      required: [],
    },
    async execute(args, ctx) {
      const selector = String(args.selector || '').trim();
      const text = String(args.text || '').trim();
      if (!selector && !text) throw new Error('Укажи selector и/или text');
      const timeout = Math.min(Math.max(Math.round(Number(args.timeout) || 10000), 200), 60000);
      const gone = !!args.gone;
      const res = await browserCall(ctx, 'wait_for', { selector, text, gone, timeout }, timeout + 15000);
      const what = [selector ? `селектор «${selector}»` : '', text ? `текст «${text.slice(0, 80)}»` : ''].filter(Boolean).join(' и ');
      if (!res || !res.ok) {
        const waited = res && res.waitedMs != null ? res.waitedMs : timeout;
        return `Не дождались ${gone ? 'исчезновения' : 'появления'} (${what}) за ${waited} мс.${res && res.title ? ` Страница: ${res.title}` : ''}${res && res.url ? ` — ${res.url}` : ''}. Сделай browser_snapshot, чтобы увидеть текущее состояние.`;
      }
      return `Условие выполнено за ${res.waitedMs} мс: ${gone ? 'исчез' : 'найден'} ${what}${res.detail ? ' (' + res.detail + ')' : ''}.${res.title ? ` Страница: ${res.title}` : ''}${res.url ? ` — ${res.url}` : ''}.`;
    },
  },
  {
    name: 'browser_wait',
    description: 'Подождать указанное время (миллисекунды, от 100 до 15000), например после навигации/клика или для загрузки динамического контента. Затем можно снова сделать browser_snapshot. Если ждёшь конкретный элемент или текст — лучше browser_wait_for (ждёт ровно столько, сколько нужно).',
    parameters: {
      type: 'object',
      properties: { ms: { type: 'number', description: 'Сколько ждать в миллисекундах (100..15000)' } },
      required: ['ms'],
    },
    async execute(args) {
      const ms = Math.min(Math.max(Math.round(Number(args.ms) || 1000), 100), 15000);
      await new Promise((r) => setTimeout(r, ms));
      return `Подождали ${ms} мс.`;
    },
  },
];
