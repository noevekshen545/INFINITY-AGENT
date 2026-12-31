'use strict';
/* ============ INFINITY-AGENT — фронтенд ============ */

const $ = (sel) => document.querySelector(sel);
const chatEl = $('#chat');
const inputEl = $('#input');
const emptyState = $('#emptyState');
const VoiceCore = window.FerstVoiceCore || null;

/* ---------- Доступ к локальному API: токен из meta + авто-подстановка; профиль из localStorage ---------- */
// Сервер отдаёт токен только в главной странице (meta[name="ferst-token"]); все fetch('/api/…')
// получают заголовки X-Ferst-Token и X-Ferst-Profile автоматически, EventSource — ?token=…&profile=… (через apiUrl()).
const FERST_TOKEN = (() => {
  try { const m = document.querySelector('meta[name="ferst-token"]'); return m ? String(m.content || '') : ''; } catch { return ''; }
})();
const PROFILE_STORAGE_KEY = 'ferst.profileId';
let FERST_PROFILE = (() => {
  try { return String(localStorage.getItem(PROFILE_STORAGE_KEY) || '').trim(); } catch { return ''; }
})();
(function installFerstFetch() {
  if (typeof window.fetch !== 'function' || window.__ferstFetchInstalled) return;
  const origFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    try {
      const url = typeof input === 'string' ? input : ((input && input.url) || '');
      const isApi = url.startsWith('/api/') || (location.origin && url.startsWith(location.origin + '/api/'));
      if (isApi && (FERST_TOKEN || FERST_PROFILE)) {
        const opts = Object.assign({}, init || {});
        const headers = new Headers(opts.headers || (typeof input !== 'string' && input && input.headers) || undefined);
        if (FERST_TOKEN && !headers.has('X-Ferst-Token')) headers.set('X-Ferst-Token', FERST_TOKEN);
        if (FERST_PROFILE && !headers.has('X-Ferst-Profile')) headers.set('X-Ferst-Profile', FERST_PROFILE);
        opts.headers = headers;
        return origFetch(input, opts);
      }
    } catch { /* ниже обычный fetch */ }
    return origFetch(input, init);
  };
  window.__ferstFetchInstalled = true;
})();
function apiUrl(path) {
  let out = path;
  if (FERST_TOKEN) out += (out.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(FERST_TOKEN);
  if (FERST_PROFILE) out += (out.includes('?') ? '&' : '?') + 'profile=' + encodeURIComponent(FERST_PROFILE);
  return out;
}

/* Режим dock (Electron-панель или ?dock=1): плавающая полупрозрачная панель */
const IS_ELECTRON = !!(window.ferstAPI && window.ferstAPI.isElectron);
const BROWSER_CLIENT_ID = 'ui-' + Math.random().toString(36).slice(2, 10) + '-' + Date.now().toString(36);
const DOCK_MODE = new URLSearchParams(location.search).has('dock') || IS_ELECTRON;
if (DOCK_MODE) document.body.classList.add('dock');
if (DOCK_MODE) {
  // По умолчанию панель запускается РАЗВЁРНУТОЙ; свёрнутый вид восстанавливается только если его сохранили.
  let initialCollapsed = false;
  if (IS_ELECTRON && window.ferstAPI && typeof window.ferstAPI.initialDockCollapsed === 'boolean') {
    initialCollapsed = window.ferstAPI.initialDockCollapsed;
  } else {
    try { initialCollapsed = localStorage.getItem('ferst.dockCollapsed.v1') === '1'; } catch { /* */ }
  }
  if (initialCollapsed) document.body.classList.add('dock-collapsed');
}
if (IS_ELECTRON) document.body.classList.add('electron');

const state = {
  sessionId: null,
  sessions: [],
  bots: [],              // пользовательские боты/роли (data/bots.json)
  botsLoaded: false,     // список ботов успешно загружен с сервера
  plugins: [],           // кэш панели плагинов
  currentBotIds: [],     // боты, прикреплённые к текущему/новому чату (несколько)
  status: null,
  profileId: FERST_PROFILE || null, // id текущего профиля (подтверждается сервером в /api/status)
  profiles: [],          // список профилей (data/profiles.json)
  goal: null,            // цель текущей сессии (/goal): { id, text, criteria, status, turns, maxTurns, lastJudge }
  plan: null,            // план текущей сессии (/plan): { id, title, file, content, steps }
  todos: [],             // план задач сессии (инструмент todo): [{ id, text, done }]
  todoPending: new Set(), // id задач, по которым сейчас идёт запрос отметки
  streaming: false,
  controller: null,
  appFullscreen: false,    // полноэкранный режим приложения (занят весь дисплей)
  sessionWorkspace: null, // рабочая папка текущей сессии (null = глобальная по умолчанию)
  sessionFolders: [],     // пользовательские папки сессий [{ id, name, createdAt }]
  sessionFolderMap: {},   // привязки sessionId → folderId из /api/session-folders
  sessionFoldersCollapsed: {}, // свёрнутые папки сессий (локально)
  groupSessionsByWorkspace: false, // опциональная группировка сессий по рабочей папке
  queue: [],              // все сообщения в очередях (по сессиям)
  queueEditId: null,      // id редактируемого элемента очереди
  subagents: [],          // все известные суб-агенты (public-записи)
  subagentViewId: null,   // id суб-агента, чья сессия открыта
  subagentLoading: false,
  subagentPending: [],    // события, пришедшие по SSE, пока грузилась сессия
  subLive: null,          // live-состояние рендера сессии суб-агента
  // Контекст и статистика генерации
  contextUsed: 0,         // оценка/факт занятых токенов контекста
  contextSource: 'none',  // 'usage' | 'estimate' | 'none'
  contextMeta: { messages: 0, chars: 0, compressed: false },
  lastGen: null,          // последняя генерация { tps, durationMs, completionTokens, ... }
  lastGenBySession: {},   // статистика по sessionId (localStorage)
  liveTurn: null,         // живая статистика текущего хода (вызовы модели, токены, скорость)
  liveContextExact: false,// контекст в этом ходу уже пришёл точным usage движка
  liveContextAt: 0,       // когда последний раз пересчитывали оценку контекста по DOM
  liveContextFloor: 0,    // нижняя граница оценки контекста (точный контекст прошлого хода)
  sessionUsage: null,     // суммарный расход токенов текущей сессии (/api/usage/session/:id)
  turnStartedAt: 0,       // начало текущего хода (мс)
  activeUi: null,         // ui текущего стриминга (для live-оценки)
  liveCall: null,         // текущий вызов модели: { startedAt, firstTokenAt, chars, cyr }
  activeUserMsgEl: null,  // DOM текущего сообщения пользователя (для привязки mid)
  displayPrefs: { hideReasoning: false, hideToolCalls: false }, // настройки отображения чата
  composerMode: 'build',  // режим композера: build (редактирование) | plan (только чтение)
  composerEffort: 'high', // уровень мышления модели для следующих сообщений
  voiceConfig: null,      // публичные настройки голоса (без ключей API) из /api/status
};
try {
  const saved = JSON.parse(localStorage.getItem('ferst.lastGenBySession') || '{}');
  if (saved && typeof saved === 'object') {
    // Старые записи (до точных замеров движка) отбрасываем, чтобы не показывать неверную скорость
    const clean = {};
    for (const [k, v] of Object.entries(saved)) {
      if (v && v.source === 'engine-timing' && Number.isFinite(Number(v.tps))) clean[k] = v;
    }
    state.lastGenBySession = clean;
  }
} catch { /* localStorage недоступен */ }
const SESSION_GROUP_WS_KEY = 'ferst.sessionGroupWorkspace.v1';
const SESSION_FOLDERS_COLLAPSED_KEY = 'ferst.sessionFoldersCollapsed.v1';
try {
  state.groupSessionsByWorkspace = localStorage.getItem(SESSION_GROUP_WS_KEY) === '1';
  const m = JSON.parse(localStorage.getItem(SESSION_FOLDERS_COLLAPSED_KEY) || '{}');
  if (m && typeof m === 'object' && !Array.isArray(m)) state.sessionFoldersCollapsed = m;
} catch { /* localStorage недоступен */ }

/* ---------- Параллельные сессии: независимые прогоны агента ---------- */
// Несколько сессий могут выполняться одновременно: у каждого прогона свой fetch, DOM-транскрипт,
// live-статистика, очередь и кнопка «Стоп». state.streaming всегда описывает только текущую (видимую) сессию.
const activeRuns = new Map();    // sessionId (для нового чата — заранее выданный id) → объект прогона
const pendingViews = new Map();  // sessionId → { inner, meta } — свёрнутый DOM между ходами очереди в фоне
const sessionRunEndedAt = new Map(); // sessionId → время последнего завершения хода в этом окне (защита от устаревшей истории)
let viewRun = null;              // прогон, чей транскрипт сейчас показан в #chat (null — обычный просмотр)
let draftRun = null;             // прогон текущего черновика нового чата до подтверждения sessionId в meta
function genSessionId() {
  const rnd = Math.random().toString(16).slice(2, 8).padEnd(6, '0');
  return Date.now().toString(36) + '-' + rnd;
}
function currentActiveRun() {
  return viewRun && viewRun.running ? viewRun : null;
}
function isSessionRunning(sessionId) {
  if (sessionId) {
    const run = activeRuns.get(String(sessionId));
    return !!(run && run.running);
  }
  return [...activeRuns.values()].some((r) => r.running && r.isDraft && !r.metaDone);
}
function isAnyRunActive() {
  for (const r of activeRuns.values()) if (r && r.running) return true;
  return false;
}
function createChatInner() {
  const inner = document.createElement('div');
  inner.className = 'chat-inner';
  return inner;
}
function createRunAssistantMessage(run, extra = {}) {
  return createAssistantMessage({
    parentEl: run.inner,
    run,
    sessionId: run.sessionId,
    turnStartedAt: run.turnStartedAt,
    isCurrent: () => run === viewRun,
    ...extra,
  });
}

/* ---------- Настройки отображения: скрыть размышления / вызовы инструментов ---------- */
const DISPLAY_PREFS_KEY = 'ferst.displayPrefs.v1';
function loadDisplayPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem(DISPLAY_PREFS_KEY) || '{}');
    state.displayPrefs = { hideReasoning: !!p.hideReasoning, hideToolCalls: !!p.hideToolCalls };
  } catch {
    state.displayPrefs = { hideReasoning: false, hideToolCalls: false };
  }
}
function applyDisplayPrefs() {
  const p = state.displayPrefs || {};
  document.body.classList.toggle('hide-reasoning', !!p.hideReasoning);
  document.body.classList.toggle('hide-tool-calls', !!p.hideToolCalls);
}
function setDisplayPrefs(prefs) {
  state.displayPrefs = {
    hideReasoning: !!(prefs && prefs.hideReasoning),
    hideToolCalls: !!(prefs && prefs.hideToolCalls),
  };
  try { localStorage.setItem(DISPLAY_PREFS_KEY, JSON.stringify(state.displayPrefs)); } catch { /* */ }
  applyDisplayPrefs();
}
loadDisplayPrefs();
applyDisplayPrefs();
try { state.composerMode = localStorage.getItem('ferst.composerMode.v1') === 'plan' ? 'plan' : 'build'; } catch { /* */ }

/* ---------- Интерфейс: язык, акцентный цвет (настройки «Общие») ---------- */
const ACCENT_STORAGE_KEY = 'ferst.uiAccent';
const ACCENT_PRESETS = [
  { hex: '#0071e3', ru: 'Синий', en: 'Blue' },
  { hex: '#34c759', ru: 'Зелёный', en: 'Green' },
  { hex: '#ff9500', ru: 'Оранжевый', en: 'Orange' },
  { hex: '#ff375f', ru: 'Розовый', en: 'Pink' },
  { hex: '#af52de', ru: 'Фиолетовый', en: 'Purple' },
  { hex: '#5856d6', ru: 'Индиго', en: 'Indigo' },
  { hex: '#00c7be', ru: 'Бирюзовый', en: 'Teal' },
  { hex: '#8e8e93', ru: 'Графит', en: 'Graphite' },
];
const UI_I18N = {
  ru: {
    settingsTitle: 'Настройки',
    settingsSideSub: 'INFINITY-AGENT · интерфейс и агент',
    tabGeneral: 'Общие',
    tabModel: 'Модель',
    tabChat: 'Чат',
    tabVoice: 'Голос',
    tabTools: 'Инструменты',
    tabAccess: 'Доступ',
    tabCurator: 'Куратор',
    tabHermes: 'Hermes',
    tabAdvanced: 'Возможности',
    paneGeneralSub: 'Оформление, акцентные цвета, язык и основные параметры агента',
    paneModelSub: 'Активная модель, профили API и подключение OpenCode',
    paneChatSub: 'Отображение чата, живое общение и характер агента',
    paneVoiceSub: 'Движки распознавания и синтеза речи, API, локальные Whisper и Silero, активация по фразе',
    paneToolsSub: 'Рабочая папка, инструменты, память и обслуживание',
    paneAccessSub: 'Режим работы агента и правила разрешений',
    paneCuratorSub: 'Фоновый мониторинг, супервизор сессии и системный промпт',
    paneHermesSub: 'Внешний backend Hermes Agent',
    paneAdvancedSub: 'Роли суб-агентов, хуки, триггеры, контрольные точки, трассы, eval, индекс кода и обновления',
    paneAdvancedSub: 'Роли суб-агентов, хуки, триггеры, контрольные точки, трассы, eval, индекс кода и обновления',
    generalAppearanceTitle: 'Оформление',
    generalAppearanceSub: 'Тема интерфейса и акцентный цвет',
    generalThemeLabel: 'Тема интерфейса',
    themeLight: 'Светлая',
    themeLightHint: 'Чистая и дневная',
    themeDark: 'Тёмная',
    themeDarkHint: 'Мягкая для глаз',
    generalThemeNote: 'Тёмная тема использует плагин dark-theme и применяется после нажатия «Сохранить».',
    generalAccentLabel: 'Акцентный цвет',
    generalAccentCustom: 'Свой',
    generalAccentReset: 'Сбросить',
    generalAccentPreviewBtn: 'Кнопка',
    generalAccentPreviewBadge: 'Акцент',
    generalAccentPreviewLink: 'Ссылка',
    generalAccentNote: 'Цвет применяется к кнопкам, ссылкам, фокусу, индикаторам и другим акцентным элементам. Предпросмотр — сразу, сохранение — по кнопке «Сохранить».',
    generalLanguageTitle: 'Язык',
    generalLanguageSub: 'Интерфейс и ответы агента',
    generalUiLangLabel: 'Язык интерфейса',
    langRu: 'Русский',
    langEn: 'English',
    generalUiLangNote: 'Перевод основных элементов интерфейса и настроек; применяется после сохранения.',
    generalAgentLangLabel: 'Язык ответов агента',
    agentLangAuto: 'Как в интерфейсе',
    agentLangRu: 'Русский',
    agentLangEn: 'English',
    generalAgentLangNote: 'Агент будет отвечать на выбранном языке, если пользователь явно не попросит другой.',
    generalAgentTitle: 'Агент',
    generalAgentSub: 'Основные параметры генерации',
    generalTemperatureLabel: 'Температура (0 — точно, 1 — креативно)',
    generalTemperatureNote: 'Влияет на вариативность ответов: 0 — строго и предсказуемо, 0.7 — баланс, 1+ — больше творчества.',
    generalEffortLabel: 'Усилие размышления',
    effortAutoHint: 'не передавать',
    effortNoneHint: 'без рассуждений',
    effortLowHint: 'быстро',
    effortHighHint: 'баланс',
    effortXHighHint: 'глубоко',
    generalEffortNote: 'auto — не передавать параметр движку; none — без рассуждений; low — быстро; high — баланс; xhigh — максимально глубоко.',
    generalMaxStepsLabel: 'Лимит шагов с инструментами (0 — без лимита)',
    generalMaxStepsNote: '0 — без лимита, как в OpenCode: агент не остановится на счётчике шагов. Защита от зацикливания работает отдельно — если один и тот же вызов повторяется 8 раз, агент остановится. Можно задать свой предел, например 200.',
    effortAuto: 'auto — не передавать параметр',
    effortNone: 'none — без рассуждений',
    effortLow: 'low — быстро, для простых задач',
    effortHigh: 'high — баланс',
    effortXHigh: 'xhigh — максимально глубоко',
    settingsFootNote: 'Изменения применяются после нажатия «Сохранить»',
    cancel: 'Отмена',
    save: 'Сохранить',
    accentDefault: 'по умолчанию',
    temperatureError: 'Температура: число от 0 до 2 (например, 0.7)',
    stepsError: 'Лимит шагов: 0 (без лимита) или положительное число',
    settingsSavedToast: '✅ Настройки сохранены · активная модель: {model}',
    settingsSavedNoEngine: 'Настройки сохранены, но движок недоступен: {error}',
    settingsSaveError: 'Ошибка сохранения: {error}',
    darkThemeUnavailable: 'Плагин тёмной темы не найден — тема осталась светлой',
    newSession: 'Новая сессия',
    searchSessions: 'Поиск по сессиям…',
    searchSessionsAria: 'Поиск по сессиям',
    sessionsLabel: 'Сессии',
    noSessions: 'Пока нет сессий',
    emptyTitle: 'Чем помочь?',
    emptyText1: 'Агент с инструментами, рассуждениями, памятью SQLite/HRR, ботами и плагинами.',
    emptyText2: 'Подключается к локальному или облачному движку (OpenAI-совместимый API).',
    composerHint: 'INFINITY-AGENT может рассуждать, вызывать инструменты и писать в память · / — команды (/help)',
    composerBusyHint: 'INFINITY-AGENT выполняет задачу: думает, вызывает инструменты… /steer — направить, /queue — в очередь, /stop — стоп',
    phIdle: 'Напиши сообщение…  (/ — команды · Enter — отправить, Shift+Enter — новая строка)',
    phIdleCompact: 'Сообщение INFINITY-AGENT…  (/ — команды)',
    phBusy: 'Агент работает… напиши сообщение — оно встанет в очередь (Enter — добавить)',
    phBusyCompact: 'Агент работает… напиши сообщение — в очередь',
    phVoiceIdle: 'Напиши сообщение…  (Enter — отправить, Shift+Enter — новая строка)',
    phVoiceIdleCompact: 'Сообщение INFINITY-AGENT…',
  },
  en: {
    settingsTitle: 'Settings',
    settingsSideSub: 'INFINITY-AGENT · interface & agent',
    tabGeneral: 'General',
    tabModel: 'Model',
    tabChat: 'Chat',
    tabVoice: 'Voice',
    tabTools: 'Tools',
    tabAccess: 'Access',
    tabCurator: 'Curator',
    tabHermes: 'Hermes',
    tabAdvanced: 'Features',
    paneGeneralSub: 'Appearance, accent colors, language and core agent options',
    paneModelSub: 'Active model, API profiles and OpenCode connection',
    paneChatSub: 'Chat display, live chat and agent persona',
    paneVoiceSub: 'Speech recognition and synthesis engines, APIs, local Whisper and Silero, wake phrase',
    paneToolsSub: 'Workspace, tools, memory and maintenance',
    paneAccessSub: 'Agent operation mode and permission rules',
    paneCuratorSub: 'Background monitoring, session supervisor and system prompt',
    paneHermesSub: 'External Hermes Agent backend',
    paneAdvancedSub: 'Subagent roles, hooks, triggers, checkpoints, traces, evals, code index and updates',
    generalAppearanceTitle: 'Appearance',
    generalAppearanceSub: 'Interface theme and accent color',
    generalThemeLabel: 'Interface theme',
    themeLight: 'Light',
    themeLightHint: 'Clean and bright',
    themeDark: 'Dark',
    themeDarkHint: 'Easy on the eyes',
    generalThemeNote: 'The dark theme uses the dark-theme plugin and is applied after you click Save.',
    generalAccentLabel: 'Accent color',
    generalAccentCustom: 'Custom',
    generalAccentReset: 'Reset',
    generalAccentPreviewBtn: 'Button',
    generalAccentPreviewBadge: 'Accent',
    generalAccentPreviewLink: 'Link',
    generalAccentNote: 'The color is applied to buttons, links, focus rings, indicators and other accent elements. Preview is instant; saving happens via the Save button.',
    generalLanguageTitle: 'Language',
    generalLanguageSub: 'Interface and agent replies',
    generalUiLangLabel: 'Interface language',
    langRu: 'Русский',
    langEn: 'English',
    generalUiLangNote: 'Translates the main interface elements and settings; applied after saving.',
    generalAgentLangLabel: 'Agent reply language',
    agentLangAuto: 'Same as interface',
    agentLangRu: 'Русский',
    agentLangEn: 'English',
    generalAgentLangNote: 'The agent will reply in the selected language unless the user explicitly asks for another one.',
    generalAgentTitle: 'Agent',
    generalAgentSub: 'Core generation parameters',
    generalTemperatureLabel: 'Temperature (0 — precise, 1 — creative)',
    generalTemperatureNote: 'Controls response variety: 0 — strict and predictable, 0.7 — balanced, 1+ — more creative.',
    generalEffortLabel: 'Reasoning effort',
    effortAutoHint: 'do not send',
    effortNoneHint: 'no reasoning',
    effortLowHint: 'fast',
    effortHighHint: 'balanced',
    effortXHighHint: 'deep',
    generalEffortNote: 'auto — do not send the parameter; none — no reasoning; low — fast; high — balanced; xhigh — maximum depth.',
    generalMaxStepsLabel: 'Tool step limit (0 — unlimited)',
    generalMaxStepsNote: '0 — unlimited, like in OpenCode: the agent will not stop on a step counter. Loop protection works separately — if the same call repeats 8 times, the agent stops. You can set a custom limit, for example 200.',
    effortAuto: 'auto — do not send the parameter',
    effortNone: 'none — no reasoning',
    effortLow: 'low — fast, for simple tasks',
    effortHigh: 'high — balanced',
    effortXHigh: 'xhigh — maximum depth',
    settingsFootNote: 'Changes are applied after clicking Save',
    cancel: 'Cancel',
    save: 'Save',
    accentDefault: 'default',
    temperatureError: 'Temperature: a number from 0 to 2 (for example, 0.7)',
    stepsError: 'Step limit: 0 (unlimited) or a positive number',
    settingsSavedToast: '✅ Settings saved · active model: {model}',
    settingsSavedNoEngine: 'Settings saved, but the engine is unavailable: {error}',
    settingsSaveError: 'Save error: {error}',
    darkThemeUnavailable: 'Dark theme plugin not found — the theme stays light',
    newSession: 'New session',
    searchSessions: 'Search sessions…',
    searchSessionsAria: 'Search sessions',
    sessionsLabel: 'Sessions',
    noSessions: 'No sessions yet',
    emptyTitle: 'How can I help?',
    emptyText1: 'An agent with tools, reasoning, SQLite/HRR memory, bots and plugins.',
    emptyText2: 'Connects to a local or cloud engine (OpenAI-compatible API).',
    composerHint: 'INFINITY-AGENT can reason, call tools and write to memory · / — commands (/help)',
    composerBusyHint: 'INFINITY-AGENT is working: thinking, calling tools… /steer — guide, /queue — queue, /stop — stop',
    phIdle: 'Write a message…  (/ — commands · Enter — send, Shift+Enter — new line)',
    phIdleCompact: 'INFINITY-AGENT message…  (/ — commands)',
    phBusy: 'Agent is working… write a message — it will be queued (Enter — add)',
    phBusyCompact: 'Agent is working… message will be queued',
    phVoiceIdle: 'Write a message…  (Enter — send, Shift+Enter — new line)',
    phVoiceIdleCompact: 'INFINITY-AGENT message…',
  },
};
function currentUiLang() {
  return state.uiLang === 'en' ? 'en' : 'ru';
}
function t(key, vars) {
  const lang = currentUiLang();
  let s = (UI_I18N[lang] && UI_I18N[lang][key] !== undefined) ? UI_I18N[lang][key] : UI_I18N.ru[key];
  if (s === undefined) return key;
  if (vars) {
    s = String(s).replace(/\{(\w+)\}/g, (m, k) => (vars[k] !== undefined ? String(vars[k]) : m));
  }
  return s;
}
function normalizeAccentHex(v) {
  const m = String(v == null ? '' : v).trim().match(/^#?([0-9a-f]{6})$/i);
  return m ? '#' + m[1].toLowerCase() : '';
}
function accentRgbParts(hex) {
  const n = parseInt(hex.slice(1), 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}
function accentLightHex(hex, ratio = 0.24) {
  const { r, g, b } = accentRgbParts(hex);
  const to = (v) => ('0' + Math.round(v + (255 - v) * ratio).toString(16)).slice(-2);
  return '#' + to(r) + to(g) + to(b);
}
/** Применить акцентный цвет интерфейса (пустая строка — цвет темы по умолчанию). persist=false — только предпросмотр. */
function applyAccentColor(hex, opts = {}) {
  const norm = normalizeAccentHex(hex);
  const root = document.documentElement;
  const persist = opts.persist !== false;
  if (!norm) {
    root.style.removeProperty('--accent');
    root.style.removeProperty('--accent-rgb');
    root.style.removeProperty('--accent-soft');
    root.style.removeProperty('--accent-light');
    if (persist) { try { localStorage.removeItem(ACCENT_STORAGE_KEY); } catch { /* */ } }
    return '';
  }
  const { r, g, b } = accentRgbParts(norm);
  root.style.setProperty('--accent', norm);
  root.style.setProperty('--accent-rgb', r + ', ' + g + ', ' + b);
  root.style.setProperty('--accent-soft', 'rgba(' + r + ', ' + g + ', ' + b + ', .12)');
  root.style.setProperty('--accent-light', accentLightHex(norm, 0.24));
  if (persist) { try { localStorage.setItem(ACCENT_STORAGE_KEY, norm); } catch { /* */ } }
  return norm;
}
try { state.savedAccent = normalizeAccentHex(localStorage.getItem(ACCENT_STORAGE_KEY)); } catch { state.savedAccent = ''; }
state.uiLang = 'ru';
state.settingsPreviewAccent = false;
state.accentApplied = false;
/** Применить выбранный в настройках язык интерфейса ко всем размеченным элементам. */
function applyUiLanguage(lang) {
  const next = lang === 'en' ? 'en' : 'ru';
  state.uiLang = next;
  try { document.documentElement.lang = next; } catch { /* */ }
  document.querySelectorAll('[data-i18n]').forEach((el) => {
    const key = el.dataset.i18n;
    if (key) el.textContent = t(key);
  });
  document.querySelectorAll('[data-i18n-placeholder]').forEach((el) => el.setAttribute('placeholder', t(el.dataset.i18nPlaceholder)));
  document.querySelectorAll('[data-i18n-title]').forEach((el) => el.setAttribute('title', t(el.dataset.i18nTitle)));
  document.querySelectorAll('[data-i18n-aria]').forEach((el) => el.setAttribute('aria-label', t(el.dataset.i18nAria)));
  try { syncSettingsPaneTitle(); renderAccentSwatches(); } catch { /* DOM ещё не готов */ }
  if (inputEl && !state.streaming) {
    inputEl.placeholder = t((DOCK_MODE && !state.appFullscreen) ? 'phIdleCompact' : 'phIdle');
  }
}
/** Применить язык, акцент и тему из /api/status (не перебивая живой предпросмотр в открытых настройках). */
function applyUiPreferencesFromStatus(st) {
  const s = (st && st.settings) || {};
  const lang = s.uiLang === 'en' ? 'en' : 'ru';
  if (lang !== state.uiLang) applyUiLanguage(lang);
  if (state.settingsPreviewAccent) return;
  const accent = normalizeAccentHex(s.accentColor);
  if (!state.accentApplied || accent !== state.savedAccent) {
    state.savedAccent = accent;
    state.accentApplied = true;
    applyAccentColor(accent, { persist: true });
  }
  const theme = s.theme === 'dark' ? 'dark' : 'light';
  try { document.documentElement.setAttribute('data-theme', theme); } catch { /* */ }
}

/* ---------- Защита поля ввода сообщений от блокировки (disabled/readOnly/inert/потеря фокуса) ---------- */
function hasOpenModal() {
  try { return !!document.querySelector('.modal-backdrop:not(.hidden)'); } catch { return false; }
}

function ensureComposerUsable(_focus = false, _opts = {}) {
  if (!inputEl) return;
  try {
    if (inputEl.disabled) inputEl.disabled = false;
    if (inputEl.readOnly) inputEl.readOnly = false;
    if (inputEl.hasAttribute('inert')) inputEl.removeAttribute('inert');
    const composer = inputEl.closest('.composer');
    if (composer) {
      if (composer.inert) composer.inert = false;
      if (composer.hasAttribute('inert')) composer.removeAttribute('inert');
    }
  } catch { /* */ }
  // Поле остаётся доступным для ввода, но фокус сюда принудительно не ставится:
  // пользователь сам решает, когда кликнуть в поле ввода.
}

function initComposerGuards() {
  if (!inputEl) return;
  const composer = inputEl.closest('.composer') || document.querySelector('.composer');
  // В свёрнутой dock-панели разворачиваем панель при взаимодействии с полем, но фокус не навязываем.
  const expandIfCollapsed = () => {
    if (DOCK_MODE && document.body.classList.contains('dock-collapsed')) setDockCollapsed(false);
  };
  inputEl.addEventListener('pointerdown', expandIfCollapsed);
  inputEl.addEventListener('focus', expandIfCollapsed);
  // Никакой атрибут/свойство не должно оставить поле ввода заблокированным
  try {
    const mo = new MutationObserver(() => {
      if (inputEl.disabled || inputEl.readOnly || inputEl.hasAttribute('inert') ||
          (composer && (composer.inert || composer.hasAttribute('inert')))) {
        ensureComposerUsable(false);
      }
    });
    mo.observe(composer || inputEl, { attributes: true, attributeFilter: ['disabled', 'readonly', 'inert'], subtree: true });
    mo.observe(inputEl, { attributes: true, attributeFilter: ['disabled', 'readonly', 'inert'] });
  } catch { /* */ }
}

/* ---------- Иконки (Lucide-style, stroke) ---------- */
const ICON_PATHS = {
  zap: '<path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  database: '<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14a9 3 0 0 0 18 0V5"/><path d="M3 12a9 3 0 0 0 18 0"/>',
  wrench: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
  fileText: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M16 13H8M16 17H8M10 9H8"/>',
  pen: '<path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>',
  folder: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>',
  folderPlus: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/><path d="M12 11v6M9 14h6"/>',
  folderMove: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/><path d="M10 14h7"/><path d="m14 11 3 3-3 3"/>',
  inbox: '<path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>',
  terminal: '<path d="m4 17 6-6-6-6"/><path d="M12 19h8"/>',
  globe: '<circle cx="12" cy="12" r="10"/><path d="M2 12h20"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>',
  clock: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
  sigma: '<path d="M18 7V4H6l6 8-6 8h12v-3"/>',
  history: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l4 2"/>',
  sparkles: '<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/><path d="M19 15l.7 2.3L22 18l-2.3.7L19 21l-.7-2.3L16 18l2.3-.7z"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  xmark: '<path d="M18 6 6 18M6 6l12 12"/>',
  alert: '<circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>',
  compress: '<path d="M4 14h6v6"/><path d="M20 10h-6V4"/><path d="m14 10 7-7"/><path d="m3 21 7-7"/>',
  book: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>',
  paperclip: '<path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/>',
  volume: '<path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/>',
  tasks: '<path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>',
  help: '<circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><path d="M12 17h.01"/>',
  apps: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  arrowUp: '<path d="M12 19V5M5 12l7-7 7 7"/>',
  arrowDown: '<path d="M12 5v14M19 12l-7 7-7-7"/>',
  sendNow: '<path d="M5 12h14"/><path d="m13 6 6 6-6 6"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  copy: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  rollback: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/>',
  branch: '<circle cx="6" cy="4" r="2.2"/><circle cx="6" cy="20" r="2.2"/><circle cx="18" cy="8" r="2.2"/><path d="M6 6.2v11.6"/><path d="M18 10.2a7 7 0 0 1-7 7H6"/>',
  code: '<path d="m8 7-5 5 5 5"/><path d="m16 7 5 5-5 5"/><path d="m13.5 4-3 16"/>',
  window: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18"/><path d="M7 6.5h.01M10 6.5h.01"/>',
  widget: '<rect x="3" y="3" width="18" height="18" rx="3"/><path d="M3 9h18"/><path d="M9 9v12"/>',
  minimize: '<path d="M5 12h14"/>',
  maximize: '<rect x="5" y="5" width="14" height="14" rx="2"/>',
  fullscreen: '<path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M16 3h3a2 2 0 0 1 2 2v3"/><path d="M21 16v3a2 2 0 0 1-2 2h-3"/><path d="M3 16v3a2 2 0 0 0 2 2h3"/>',
  target: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.2"/>',
};

function icon(name, size = 16, sw = 1.8) {
  return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round">${ICON_PATHS[name] || ICON_PATHS.zap}</svg>`;
}

const TOOL_ICONS = {
  read_file: { icon: 'fileText', color: '#0071e3', bg: 'rgba(0,113,227,.1)' },
  write_file: { icon: 'pen', color: '#34c759', bg: 'rgba(52,199,89,.12)' },
  list_dir: { icon: 'folder', color: '#ff9500', bg: 'rgba(255,149,0,.13)' },
  search_files: { icon: 'search', color: '#af52de', bg: 'rgba(175,82,222,.12)' },
  run_command: { icon: 'terminal', color: '#3a3a3c', bg: 'rgba(0,0,0,.06)' },
  fetch_url: { icon: 'globe', color: '#32ade6', bg: 'rgba(50,173,230,.12)' },
  memory_write: { icon: 'database', color: '#ff2d55', bg: 'rgba(255,45,85,.1)' },
  memory_search: { icon: 'history', color: '#ff375f', bg: 'rgba(255,55,95,.1)' },
  create_tool: { icon: 'wrench', color: '#5856d6', bg: 'rgba(88,86,214,.12)' },
  current_time: { icon: 'clock', color: '#00c7be', bg: 'rgba(0,199,190,.13)' },
  square: { icon: 'sigma', color: '#ff9500', bg: 'rgba(255,149,0,.13)' },
  library_search: { icon: 'book', color: '#ff9500', bg: 'rgba(255,149,0,.13)' },
  library_read: { icon: 'fileText', color: '#ff9500', bg: 'rgba(255,149,0,.13)' },
  library_toc: { icon: 'fileText', color: '#ff9500', bg: 'rgba(255,149,0,.13)' },
  zim_search: { icon: 'globe', color: '#32ade6', bg: 'rgba(50,173,230,.12)' },
  zim_article: { icon: 'book', color: '#32ade6', bg: 'rgba(50,173,230,.12)' },
  project_note: { icon: 'pen', color: '#34c759', bg: 'rgba(52,199,89,.12)' },
  ask_user: { icon: 'help', color: '#5856d6', bg: 'rgba(88,86,214,.12)' },
  open_browser: { icon: 'globe', color: '#32ade6', bg: 'rgba(50,173,230,.12)' },
  browser_navigate: { icon: 'globe', color: '#32ade6', bg: 'rgba(50,173,230,.12)' },
  browser_snapshot: { icon: 'search', color: '#32ade6', bg: 'rgba(50,173,230,.12)' },
  browser_click: { icon: 'pen', color: '#5856d6', bg: 'rgba(88,86,214,.12)' },
  browser_type: { icon: 'pen', color: '#5856d6', bg: 'rgba(88,86,214,.12)' },
  browser_scroll: { icon: 'chevron', color: '#32ade6', bg: 'rgba(50,173,230,.12)' },
  browser_screenshot: { icon: 'fileText', color: '#32ade6', bg: 'rgba(50,173,230,.12)' },
  browser_eval: { icon: 'terminal', color: '#3a3a3c', bg: 'rgba(0,0,0,.06)' },
  browser_wait: { icon: 'clock', color: '#00c7be', bg: 'rgba(0,199,190,.13)' },
  browser_back: { icon: 'globe', color: '#32ade6', bg: 'rgba(50,173,230,.12)' },
  browser_forward: { icon: 'globe', color: '#32ade6', bg: 'rgba(50,173,230,.12)' },
  browser_reload: { icon: 'globe', color: '#32ade6', bg: 'rgba(50,173,230,.12)' },
  notes_list: { icon: 'fileText', color: '#ff9f0a', bg: 'rgba(255,159,10,.13)' },
  notes_read: { icon: 'fileText', color: '#ff9f0a', bg: 'rgba(255,159,10,.13)' },
  notes_search: { icon: 'search', color: '#ff9f0a', bg: 'rgba(255,159,10,.13)' },
  notes_save: { icon: 'pen', color: '#ff9f0a', bg: 'rgba(255,159,10,.13)' },
  notes_append: { icon: 'pen', color: '#ff9f0a', bg: 'rgba(255,159,10,.13)' },
  notes_manage: { icon: 'tasks', color: '#ff9f0a', bg: 'rgba(255,159,10,.13)' },
  notes_folders: { icon: 'folder', color: '#ff9f0a', bg: 'rgba(255,159,10,.13)' },
};

function toolIconHtml(name) {
  const t = TOOL_ICONS[name] || { icon: 'wrench', color: '#8e8e93', bg: 'rgba(0,0,0,.06)' };
  return `<span class="tool-ic" style="color:${t.color};background:${t.bg}">${icon(t.icon, 14)}</span>`;
}

/* ---------- Diff изменений файла в карточках инструментов (write_file / edit_file / multi_edit) ---------- */
/** Компактная сводка «+N −M» в заголовке карточки (видна и в свёрнутой). */
function toolChangeSummaryHtml(change) {
  if (!change) return '';
  const added = Math.max(0, Number(change.added) || 0);
  const removed = Math.max(0, Number(change.removed) || 0);
  if (!added && !removed) return '';
  return `<span class="tool-change-stat" title="Изменения файла${change.path ? ': ' + escapeHtml(change.path) : ''}">` +
    (added ? `<span class="tc-add">+${added}</span>` : '') +
    (removed ? `<span class="tc-del">−${removed}</span>` : '') +
    '</span>';
}
/** Блок diff: добавленные строки зелёные, удалённые — красные, контекст приглушённый. */
function toolChangeHtml(change) {
  if (!change || !Array.isArray(change.lines) || !change.lines.length) return '';
  const rows = change.lines.map((ln) => {
    const t = ln && (ln.t === 'add' || ln.t === 'del' || ln.t === 'gap') ? ln.t : 'ctx';
    if (t === 'gap') return '<div class="tc-line tc-gap" aria-hidden="true"><span class="tc-sign">⋯</span><span class="tc-code">…</span></div>';
    const sign = t === 'add' ? '+' : (t === 'del' ? '−' : ' ');
    const no = ln && ln.n != null ? String(ln.n) : '';
    const text = ln && ln.text != null ? String(ln.text) : '';
    return `<div class="tc-line tc-${t}"><span class="tc-no">${escapeHtml(no)}</span><span class="tc-sign">${sign}</span><span class="tc-code">${escapeHtml(text)}</span></div>`;
  }).join('');
  const added = Math.max(0, Number(change.added) || 0);
  const removed = Math.max(0, Number(change.removed) || 0);
  const head = `<div class="tc-head"><span class="tc-path">${escapeHtml(change.path || 'файл')}</span>` +
    (change.created ? '<span class="tc-badge">новый файл</span>' : '') +
    `<span class="tc-stat">${added ? `<span class="tc-add">+${added}</span>` : ''}${removed ? `<span class="tc-del">−${removed}</span>` : ''}</span></div>`;
  const more = change.truncated ? `<div class="tc-more">Показаны не все изменения${change.omitted ? ` · скрыто строк: ${Math.max(0, Number(change.omitted) || 0)}` : ''}</div>` : '';
  return `<div class="tool-change">${head}<div class="tc-lines" role="group" aria-label="Изменения кода">${rows}</div>${more}</div>`;
}

/* ---------- Утилиты ---------- */
function escapeHtml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(ts), now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  }
  const yest = new Date(now); yest.setDate(now.getDate() - 1);
  if (d.toDateString() === yest.toDateString()) return 'вчера';
  return d.toLocaleDateString('ru-RU');
}

function toast(msg, isErr = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast' + (isErr ? ' error' : '');
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.add('hidden'), 4000);
}

/* ---------- Модальное подтверждение (вместо нативных диалогов) ---------- */
let confirmResolver = null;

function showConfirm({ title = 'Подтверждение', text = '', okLabel = 'OK', cancelLabel = 'Отмена', danger = true }) {
  return new Promise((resolve) => {
    $('#confirmTitle').textContent = title;
    $('#confirmText').textContent = text;
    $('#confirmOk').textContent = okLabel;
    $('#confirmCancel').textContent = cancelLabel;
    $('#confirmOk').className = 'btn ' + (danger ? 'danger' : 'primary');
    confirmResolver = resolve;
    showModal('confirmModal');
    setTimeout(() => $('#confirmOk').focus(), 50);
  });
}

function closeConfirm(result) {
  if (!confirmResolver) return;
  const r = confirmResolver;
  confirmResolver = null;
  hideModal('confirmModal');
  r(result);
}

// Прокрутка вниз с коалесценцией в один requestAnimationFrame: при сотнях SSE-событий
// (поток текста, вызовы инструментов) не заставляем браузер пересчитывать layout на каждый чих.
let scrollBottomRaf = null;
let scrollBottomForce = false;
function scrollBottom(force = false) {
  if (force) scrollBottomForce = true;
  if (scrollBottomRaf) return;
  scrollBottomRaf = requestAnimationFrame(() => {
    scrollBottomRaf = null;
    const f = scrollBottomForce;
    scrollBottomForce = false;
    const nearBottom = chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight < 180;
    if (f || nearBottom) chatEl.scrollTop = chatEl.scrollHeight;
  });
}

function showModal(id) { $('#' + id).classList.remove('hidden'); }
function hideModal(id) { $('#' + id).classList.add('hidden'); }

/* ---------- Контекст и статистика генерации ---------- */
function estimateTokensClient(text) {
  if (!text) return 0;
  const s = String(text);
  const cyr = (s.match(/[\u0400-\u04FF]/g) || []).length;
  return Math.ceil(cyr / 2.2 + (s.length - cyr) / 3.6);
}

function fmtSpeed(tps) {
  const v = Number(tps) || 0;
  if (!v) return '—';
  return (v >= 1000 ? Math.round(v) : v.toFixed(1)) + ' ток/с';
}

function fmtDurationMs(ms) {
  ms = Math.max(0, Number(ms) || 0);
  if (ms < 60000) return (ms / 1000).toFixed(ms < 10000 ? 1 : 0) + ' с';
  const total = Math.round(ms / 1000);
  const m = Math.floor(total / 60), s = total % 60;
  return `${m} мин ${String(s).padStart(2, '0')} с`;
}

function fmtTokens(n) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—';
  return Math.round(Number(n)).toLocaleString('ru-RU');
}

function contextLimit() {
  const n = Number(state.status?.engine?.context_length);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 131072;
}

function saveGenerationStats(gen) {
  if (!gen) return;
  state.lastGen = gen;
  const key = gen.sessionId || '';
  state.lastGenBySession[key] = gen;
  try {
    const keys = Object.keys(state.lastGenBySession);
    if (keys.length > 80) {
      keys.sort((a, b) => (state.lastGenBySession[a].at || 0) - (state.lastGenBySession[b].at || 0));
      for (const k of keys.slice(0, keys.length - 80)) delete state.lastGenBySession[k];
    }
    localStorage.setItem('ferst.lastGenBySession', JSON.stringify(state.lastGenBySession));
  } catch { /* localStorage недоступен */ }
}

function estimateSessionContext(s) {
  const msgs = Array.isArray(s?.messages) ? s.messages : [];
  const covered = s?.compression?.coveredCount || 0;
  let tokens = 0, chars = 0, count = 0;
  if (s?.compression?.summary) {
    tokens += estimateTokensClient(s.compression.summary) + 4;
    chars += s.compression.summary.length;
  }
  const visible = msgs.slice(covered).filter((m) => m && !m.hidden && (m.role === 'user' || m.role === 'assistant') && m.content && String(m.content).trim());
  for (const m of visible.slice(-60)) {
    const t = String(m.content);
    tokens += 4 + estimateTokensClient(t);
    chars += t.length;
    count++;
  }
  tokens += 2500; // примерный системный промпт + память/навыки/заметки проекта
  return { tokens, chars, count };
}

/** Восстановить статистику генерации из сохранённых метрик сообщения (после перезагрузки/открытия истории). */
function genFromHistoryMessage(m, sessionId = '') {
  const mt = m && m.metrics;
  if (!mt || typeof mt !== 'object') return null;
  const calls = Number(mt.calls);
  if (!Number.isFinite(calls) || calls <= 0) return null;
  if (mt.completionTokens == null || !Number.isFinite(Number(mt.completionTokens))) return null;
  const promptTokens = mt.promptTokens != null && Number.isFinite(Number(mt.promptTokens)) ? Number(mt.promptTokens) : null;
  const completionTokens = Math.max(0, Number(mt.completionTokens));
  const completionLast = mt.completionTokensLast != null && Number.isFinite(Number(mt.completionTokensLast))
    ? Math.max(0, Number(mt.completionTokensLast)) : completionTokens;
  const contextTokens = mt.contextTokens != null && Number.isFinite(Number(mt.contextTokens))
    ? Number(mt.contextTokens)
    : (promptTokens != null ? promptTokens + completionLast : null);
  return {
    at: Number(m.ts) || Date.now(),
    sessionId,
    model: m.modelId || '',
    promptTokens,
    completionTokens,
    completionTokensLast: completionLast,
    totalTokens: (promptTokens || 0) + completionTokens,
    contextTokens,
    calls,
    steps: mt.steps != null && Number.isFinite(Number(mt.steps)) ? Number(mt.steps) : null,
    durationMs: Math.max(0, Number(mt.durationMs) || Number(mt.decodeMs) || 0),
    decodeMs: Math.max(0, Number(mt.decodeMs) || 0),
    firstTokenMs: null,
    tps: Number.isFinite(Number(mt.tps)) ? Number(mt.tps) : 0,
    estimated: mt.estimated === true,
    source: 'engine-timing',
  };
}

function applyContextFromSession(s) {
  if (!s) return;
  const est = estimateSessionContext(s);
  const sid = s.id || '';
  let gen = state.lastGenBySession[sid] || null;
  const msgs = Array.isArray(s.messages) ? s.messages : [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (!m || m.role !== 'assistant' || m.curator) continue;
    const fromMsg = genFromHistoryMessage(m, sid);
    if (!fromMsg) continue;
    if (!gen || (Number(fromMsg.at) || 0) >= (Number(gen.at) || 0)) {
      saveGenerationStats(fromMsg);
      gen = fromMsg;
    }
    break;
  }
  state.contextMeta = { messages: est.count, chars: est.chars, compressed: !!(s.compression && s.compression.summary) };
  if (gen && gen.contextTokens) {
    state.contextUsed = gen.contextTokens;
    state.contextSource = 'usage';
  } else {
    state.contextUsed = est.tokens;
    state.contextSource = 'estimate';
  }
  state.liveContextFloor = state.contextSource === 'usage' ? Math.max(0, Number(state.contextUsed) || 0) : 0;
  updateContextIndicator();
}

function contextInfo() {
  const limit = contextLimit();
  const used = Math.max(0, Math.round(Number(state.contextUsed) || 0));
  const pctRaw = limit > 0 ? (used / limit) * 100 : 0;
  const pct = Math.max(0, Math.min(100, pctRaw));
  const level = pct >= 85 ? 'danger' : pct >= 70 ? 'warn' : '';
  return {
    limit, used, pct, pctRaw, level,
    pctLabel: (used > 0 && pctRaw > 0 && pctRaw < 1) ? '<1%' : Math.round(pctRaw) + '%',
  };
}

function updateContextIndicator() {
  const info = contextInfo();
  for (const [btnSel, pctSel] of [['#btnContextTop', '#ctxPctTop'], ['#btnContextDock', '#ctxPctDock']]) {
    const btn = $(btnSel);
    if (!btn) continue;
    const pctEl = $(pctSel);
    if (pctEl) pctEl.textContent = info.pctLabel;
    const ring = btn.querySelector('.ctx-ring');
    if (ring) ring.style.setProperty('--ctx-pct', Math.max(0, Math.min(100, info.pct)).toFixed(1));
    btn.classList.remove('warn', 'danger');
    if (info.level) btn.classList.add(info.level);
    btn.classList.toggle('streaming', !!state.streaming);
    const src = state.streaming
      ? (state.liveContextExact ? 'по данным движка' : '≈ живая оценка по чату')
      : state.contextSource === 'usage' ? 'по последнему запросу' : state.contextSource === 'estimate' ? '≈ оценка по истории' : 'нет данных';
    btn.title = `Контекст: ${info.pctLabel} (${fmtTokens(info.used)} из ${fmtTokens(info.limit)} токенов · ${src})${state.streaming ? ' · агент работает' : ''}\nНажми, чтобы открыть статистику контекста и скорости генерации`;
  }
  if ($('#contextModal') && !$('#contextModal').classList.contains('hidden')) refreshContextModal();
}

/** Продублировать live-статистику активного прогона в state (для индикаторов текущей сессии). */
function mirrorRunLive(run) {
  if (!run || run !== viewRun) return;
  state.liveTurn = run.liveTurn || null;
  state.liveCall = run.liveCall || null;
  state.liveContextExact = !!run.liveContextExact;
  state.liveContextAt = Number(run.liveContextAt) || 0;
  state.liveContextFloor = Number(run.liveContextFloor) || 0;
  if (run.contextUsed != null) state.contextUsed = Number(run.contextUsed) || 0;
  if (run.contextSource) state.contextSource = run.contextSource;
  state.activeUi = run.ui || null;
  state.activeUserMsgEl = run.userMsgEl || null;
}

function newLiveTurn(floorOverride = null) {
  const floor = floorOverride != null
    ? Math.max(0, Number(floorOverride) || 0)
    : (state.contextSource === 'usage' ? Math.max(0, Number(state.contextUsed) || 0) : 0);
  return {
    startedAt: Date.now(),
    baseTokens: 0, baseDecodeMs: 0, baseCalls: 0,
    lastPrompt: null, lastContext: null,
    estimated: false, exact: false, step: 0, cur: null,
    contextFloor: floor,
  };
}

function resetLiveTurn(run = null) {
  const st = run || state;
  const floor = run
    ? (Number(run.liveContextFloor) || 0)
    : (state.contextSource === 'usage' ? Math.max(0, Number(state.contextUsed) || 0) : 0);
  st.liveTurn = newLiveTurn(floor);
  st.liveCall = null;
  st.liveContextExact = false;
  st.liveContextAt = 0;
  st.liveContextFloor = st.liveTurn.contextFloor;
  if (run) mirrorRunLive(run);
}

function estimateStreamChars(c) {
  if (!c) return 0;
  const chars = Number(c.chars) || 0;
  const cyr = Number(c.cyr) || 0;
  return Math.max(0, Math.ceil(cyr / 2.2 + Math.max(0, chars - cyr) / 3.6));
}

function streamCallDecodeMs(c) {
  if (!c || !c.firstTokenAt) return 0;
  const end = c.lastTokenAt || c.firstTokenAt;
  if (end > c.firstTokenAt) return Math.max(1, end - c.firstTokenAt);
  return Math.max(1, end - (c.startedAt || end));
}

/** Закрыть текущий потоковый вызов (эвристика по символам) — например, перед вызовом инструмента. */
function closeLiveCall(run = null) {
  const st = run || state;
  const lt = st.liveTurn;
  if (!lt || !lt.cur) { st.liveCall = null; if (run) mirrorRunLive(run); return; }
  const cur = lt.cur;
  const est = estimateStreamChars(cur);
  lt.baseTokens += est;
  lt.baseDecodeMs += streamCallDecodeMs(cur);
  lt.baseCalls += 1;
  if (est > 0) lt.estimated = true;
  lt.cur = null;
  st.liveCall = null;
  if (run) mirrorRunLive(run);
}

function startLiveModelCall(ev, run = null) {
  const st = run || state;
  if (!st.liveTurn) resetLiveTurn(run);
  const lt = st.liveTurn;
  closeLiveCall(run);
  lt.cur = { startedAt: Date.now(), firstTokenAt: 0, lastTokenAt: 0, chars: 0, cyr: 0 };
  st.liveCall = lt.cur;
  const step = Number(ev && ev.step) || 0;
  lt.step = step > 0 ? Math.max(lt.step || 0, step) : ((lt.step || 0) + 1);
  if (!run || run === viewRun) {
    mirrorRunLive(run);
    scheduleLiveStatsUpdate();
  }
}

function trackLiveModelDelta(text, run = null) {
  const st = run || state;
  if (!st.liveTurn) resetLiveTurn(run);
  const lt = st.liveTurn;
  if (!lt.cur) {
    lt.cur = { startedAt: Date.now(), firstTokenAt: 0, lastTokenAt: 0, chars: 0, cyr: 0 };
    st.liveCall = lt.cur;
  }
  const cur = lt.cur;
  const s = String(text || '');
  if (!s) return;
  const now = Date.now();
  const cyr = (s.match(/[\u0400-\u04FF]/g) || []).length;
  if (!cur.firstTokenAt) cur.firstTokenAt = now;
  cur.lastTokenAt = now;
  cur.chars += s.length;
  cur.cyr += cyr;
  if (!run || run === viewRun) {
    mirrorRunLive(run);
    scheduleLiveStatsUpdate();
  }
}

/** Точные метрики вызова модели от сервера (событие model_usage) — обновляют ход сразу, не дожидаясь done. */
function applyModelUsageMetrics(ev, run = null) {
  if (!ev) return;
  const st = run || state;
  if (!st.liveTurn) resetLiveTurn(run);
  const lt = st.liveTurn;
  const m = ev.metrics || {};
  const calls = Number(m.calls);
  const ct = Number(m.completionTokens);
  if (!Number.isFinite(calls) || calls <= 0 || m.completionTokens == null || !Number.isFinite(ct)) return;
  lt.baseTokens = Math.max(0, ct);
  lt.baseDecodeMs = Math.max(0, Number(m.decodeMs) || 0);
  lt.baseCalls = calls;
  lt.exact = true;
  lt.estimated = m.estimated === true;
  if (m.promptTokens != null && Number.isFinite(Number(m.promptTokens))) lt.lastPrompt = Number(m.promptTokens);
  if (m.contextTokens != null && Number.isFinite(Number(m.contextTokens))) {
    lt.lastContext = Math.max(0, Number(m.contextTokens));
    st.liveContextExact = lt.estimated !== true;
    if (run) {
      run.contextUsed = lt.lastContext;
      run.contextSource = lt.estimated ? 'estimate' : 'usage';
    } else {
      state.contextUsed = lt.lastContext;
      state.contextSource = lt.estimated ? 'estimate' : 'usage';
    }
  }
  const stp = Number(m.steps);
  if (Number.isFinite(stp) && stp > 0) lt.step = Math.max(lt.step || 0, stp);
  if (Number(ev.step) > 0) lt.step = Math.max(lt.step || 0, Number(ev.step));
  // Вызов модели завершён; до следующего model_start это точные данные без активного потока
  lt.cur = null;
  st.liveCall = null;
  if (!run || run === viewRun) {
    mirrorRunLive(run);
    updateContextIndicator();
    refreshSessionUsage();
  }
}

function liveGenerationStats() {
  if (!state.streaming) return null;
  const lt = state.liveTurn;
  if (!lt) return null;
  const cur = lt.cur;
  let tokens = lt.baseTokens;
  let decodeMs = lt.baseDecodeMs;
  if (cur) {
    const est = estimateStreamChars(cur);
    if (est > 0) {
      tokens += est;
      decodeMs += streamCallDecodeMs(cur);
    }
  }
  const calls = Math.max(lt.step || 0, lt.baseCalls + (cur ? 1 : 0));
  const tps = tokens > 0 && decodeMs > 0 ? tokens / (decodeMs / 1000) : 0;
  const exact = !!lt.exact && lt.estimated !== true && !cur;
  return {
    elapsedMs: Math.max(1, Date.now() - (lt.startedAt || Date.now())),
    tokens, tps, calls, exact,
    active: !!cur, waiting: !!cur && !cur.firstTokenAt,
    hasLive: tokens > 0,
  };
}

/** Оценка занятого контекста по текущему DOM чата (пока нет точного usage текущего хода). */
function estimateContextFromDom() {
  const inner = chatEl && chatEl.querySelector('.chat-inner');
  if (!inner) return 0;
  const kids = inner.children || [];
  let chars = 0, cyr = 0;
  const start = Math.max(0, kids.length - 80);
  for (let i = start; i < kids.length; i++) {
    const el = kids[i];
    if (!el || !el.querySelectorAll) continue;
    const parts = el.querySelectorAll('.bubble, .md, .reasoning-body, .tool-card pre');
    for (const p of parts) {
      const t = p.textContent || '';
      chars += t.length;
      const m = t.match(/[\u0400-\u04FF]/g);
      if (m) cyr += m.length;
    }
  }
  return Math.ceil(cyr / 2.2 + Math.max(0, chars - cyr) / 3.6) + 2500;
}

function updateLiveContextFromStream() {
  if (!state.streaming) return;
  const lt = state.liveTurn;
  const syncRun = () => {
    if (!viewRun) return;
    viewRun.contextUsed = state.contextUsed;
    viewRun.contextSource = state.contextSource;
    viewRun.liveContextAt = state.liveContextAt;
  };
  if (lt && lt.lastContext != null) {
    state.contextUsed = lt.lastContext;
    state.contextSource = lt.estimated ? 'estimate' : 'usage';
    syncRun();
    return;
  }
  const now = Date.now();
  if (now - (state.liveContextAt || 0) < 1200) return;
  state.liveContextAt = now;
  const est = Math.max(
    estimateContextFromDom(),
    Number(lt && lt.contextFloor) || 0,
    Number(state.liveContextFloor) || 0,
  );
  if (est > 0) {
    state.contextUsed = est;
    state.contextSource = 'estimate';
    state.contextMeta.messages = Math.max(Number(state.contextMeta.messages) || 0, 1);
    if (viewRun) viewRun.contextMeta = { ...state.contextMeta };
  }
  syncRun();
}

let liveStatsTimer = null;
function scheduleLiveStatsUpdate() {
  if (liveStatsTimer) return;
  liveStatsTimer = setTimeout(() => {
    liveStatsTimer = null;
    if (!state.streaming) return;
    updateLiveContextFromStream();
    updateContextIndicator();
  }, 400);
}

/* ---------- Суммарный расход токенов текущей сессии (/api/usage/session/:id) ---------- */
let sessionUsageInFlight = false;
let sessionUsageFetchedAt = 0;
async function refreshSessionUsage(force = false) {
  const sid = state.sessionId;
  if (!sid) {
    state.sessionUsage = null;
    renderSessionUsage();
    return;
  }
  if (state.sessionUsage && state.sessionUsage.sessionId !== sid) state.sessionUsage = null;
  const now = Date.now();
  if (!force && (sessionUsageInFlight || now - sessionUsageFetchedAt < 1200)) return;
  sessionUsageInFlight = true;
  sessionUsageFetchedAt = now;
  try {
    const r = await fetch('/api/usage/session/' + encodeURIComponent(sid));
    if (r.ok) {
      const j = await r.json().catch(() => null);
      if (j && j.ok !== false && j.sessionId === sid) state.sessionUsage = j;
    }
  } catch { /* */ }
  finally { sessionUsageInFlight = false; }
  renderSessionUsage();
}

function renderSessionUsage() {
  const u = state.sessionUsage;
  const set = (sel, text) => { const el = $(sel); if (el) el.textContent = text; };
  if (!u) {
    set('#ctxSessionReq', state.sessionId ? 'загрузка…' : '—');
    set('#ctxSessionIn', '—'); set('#ctxSessionOut', '—'); set('#ctxSessionTotal', '—'); set('#ctxSessionCost', '—');
    return;
  }
  const total = u.totalTokens != null ? u.totalTokens : ((Number(u.prompt) || 0) + (Number(u.completion) || 0));
  set('#ctxSessionReq', `запросов: ${fmtTokens(u.requests || 0)}`);
  set('#ctxSessionIn', fmtTokens(u.prompt || 0));
  set('#ctxSessionOut', fmtTokens(u.completion || 0));
  set('#ctxSessionTotal', fmtTokens(total || 0));
  set('#ctxSessionCost', Number(u.costUsd) > 0 ? `≈ $${Number(u.costUsd).toFixed(4)}` : '—');
}

function refreshContextModal() {
  const modal = $('#contextModal');
  if (!modal || modal.classList.contains('hidden')) return;
  const info = contextInfo();
  const bigFill = $('#ctxBigRing');
  if (bigFill) bigFill.style.setProperty('--ctx-pct', Math.max(0, Math.min(100, info.pct)).toFixed(1));
  const ringWrap = modal.querySelector('.ctx-ring-wrap');
  if (ringWrap) {
    ringWrap.classList.remove('warn', 'danger');
    if (info.level) ringWrap.classList.add(info.level);
  }
  const set = (sel, text) => { const el = $(sel); if (el) el.textContent = text; };
  const bigPct = $('#ctxBigPct');
  if (bigPct) bigPct.textContent = info.pctLabel;
  const model = state.status?.engine?.model || (state.status?.settings?.mode === 'cloud' ? 'облачная модель' : 'локальная модель');
  set('#ctxModel', model);
  set('#ctxModelName', model);
  set('#ctxUsed', fmtTokens(info.used));
  set('#ctxLimit', fmtTokens(info.limit));
  set('#ctxFree', fmtTokens(Math.max(0, info.limit - info.used)));
  const fill = $('#ctxProgressFill');
  if (fill) fill.style.width = Math.max(0, Math.min(100, info.pct)).toFixed(1) + '%';
  set('#ctxSource', state.streaming
    ? (state.liveContextExact
      ? 'По данным движка (последний вызов модели)'
      : 'Агент работает… живая оценка по текущему чату (≈), уточняется после вызова')
    : state.contextSource === 'usage'
      ? 'По данным последнего ответа (prompt + completion)'
      : state.contextSource === 'estimate'
        ? 'Оценка по истории чата (≈)'
        : 'Новый чат — контекст пуст');
  set('#ctxMsgCount', fmtTokens(state.contextMeta.messages || 0));
  set('#ctxMsgSub', state.contextMeta.chars ? `${fmtTokens(state.contextMeta.chars)} символов` : 'в текущем чате');
  set('#ctxCompress', state.contextMeta.compressed ? 'да' : 'нет');
  set('#ctxModelSub', state.status?.settings?.mode === 'cloud' ? 'облачный движок' : 'локальный движок');

  const gen = state.lastGenBySession[state.sessionId || ''] || null;
  const live = liveGenerationStats();
  if (live) {
    const approx = !live.exact;
    const tpsTxt = live.tps > 0 ? (live.tps >= 1000 ? String(Math.round(live.tps)) : live.tps.toFixed(1)) : '…';
    set('#ctxGenWhen', live.active
      ? (live.waiting ? 'ожидание токенов…' : 'идёт генерация…')
      : (live.exact ? 'между вызовами · точно' : 'выполняется инструмент…'));
    set('#ctxSpeed', (live.tps > 0 && approx ? '≈ ' : '') + tpsTxt);
    const sf = $('#ctxSpeedFill');
    if (sf) sf.style.width = Math.max(live.tps > 0 ? 4 : 0, Math.min(100, (live.tps / 200) * 100)).toFixed(0) + '%';
    set('#ctxDuration', fmtDurationMs(live.elapsedMs));
    set('#ctxFirstToken', live.exact
      ? 'точные данные движка'
      : (live.waiting ? 'ожидание первого токена…' : (live.active ? 'скорость по потоку символов (≈)' : 'между вызовами модели')));
    set('#ctxCompletion', (approx && live.tokens > 0 ? '≈ ' : '') + (live.tokens > 0 ? fmtTokens(live.tokens) : '…'));
    set('#ctxTotalTokens', `${live.calls || '…'} выз. модели · ${live.exact ? 'точный usage' : 'живая оценка'}`);
    set('#ctxSteps', live.calls ? String(live.calls) : '…');
    set('#ctxNote', live.exact
      ? 'Данные обновляются после каждого вызова модели (usage движка); скорость — по времени декодирования, без пауз на инструменты.'
      : 'Идёт работа: токены и скорость оцениваются по потоку текущего хода и уточняются после каждого вызова модели. Точные значения появятся в конце хода.');
  } else if (gen) {
    set('#ctxGenWhen', new Date(gen.at).toLocaleTimeString('ru-RU'));
    set('#ctxSpeed', gen.tps ? (gen.tps >= 1000 ? Math.round(gen.tps) : gen.tps.toFixed(1)) : '—');
    const sf = $('#ctxSpeedFill');
    if (sf) sf.style.width = Math.max(0, Math.min(100, ((gen.tps || 0) / 200) * 100)).toFixed(0) + '%';
    set('#ctxDuration', fmtDurationMs(gen.durationMs));
    set('#ctxFirstToken', gen.firstTokenMs != null ? `первый токен через ${fmtDurationMs(gen.firstTokenMs)}` : 'от начала хода');
    set('#ctxCompletion', fmtTokens(gen.completionTokens));
    const callsLabel = gen.calls > 1 ? ` · ${gen.calls} выз.` : '';
    const via = gen.source === 'engine-timing' ? ' (замер движка, без пауз на инструменты)' : '';
    set('#ctxTotalTokens', `${gen.promptTokens != null ? fmtTokens(gen.promptTokens) + ' prompt' : '≈ prompt'} · ${fmtTokens(gen.completionTokens)} выход${callsLabel}${gen.estimated ? ' (≈)' : ''}${via}`);
    set('#ctxSteps', gen.steps != null ? String(gen.steps) : '—');
    set('#ctxNote', gen.estimated
      ? 'Часть значений — оценка по символам (движок не вернул точный usage). Скорость считается по времени декодирования.'
      : 'Скорость = сгенерированные токены / время декодирования каждого вызова модели, суммарно за ход (без пауз на инструменты и ожидание ответа).');
  } else {
    set('#ctxGenWhen', 'пока нет');
    set('#ctxSpeed', '—');
    const sf = $('#ctxSpeedFill');
    if (sf) sf.style.width = '0%';
    set('#ctxDuration', '—');
    set('#ctxFirstToken', '—');
    set('#ctxCompletion', '—');
    set('#ctxTotalTokens', 'prompt → output');
    set('#ctxSteps', '—');
    set('#ctxNote', 'Скорость генерации появится после первого ответа агента в этом чате.');
  }
  renderSessionUsage();
  refreshSessionUsage();
}

let ctxLiveTimer = null;
function ensureContextTicker() {
  if (ctxLiveTimer) return;
  ctxLiveTimer = setInterval(() => {
    const modal = $('#contextModal');
    if (!modal || modal.classList.contains('hidden')) { clearInterval(ctxLiveTimer); ctxLiveTimer = null; return; }
    if (state.streaming) {
      updateLiveContextFromStream();
      updateContextIndicator();
      refreshSessionUsage();
    }
  }, 500);
}

async function openContext() {
  if (DOCK_MODE && document.body.classList.contains('dock-collapsed')) setDockCollapsed(false);
  // Во время работы агента контекст и токены считаем вживую; в покое — из сессии/сохранённых метрик
  if (state.streaming) {
    state.liveContextAt = 0;
    updateLiveContextFromStream();
    updateContextIndicator();
  } else if (state.sessionId && state.contextSource === 'none') {
    try {
      const s = await (await fetch('/api/sessions/' + state.sessionId)).json();
      if (s && !s.error) applyContextFromSession(s);
    } catch { /* */ }
  } else {
    updateContextIndicator();
  }
  showModal('contextModal');
  refreshSessionUsage(true);
  renderSessionUsage();
  refreshContextModal();
  if (state.streaming) ensureContextTicker();
}

/* ---------- Markdown (лёгкий рендер) ---------- */
const LOCAL_FILE_EXTS = new Set(['html', 'htm', 'xhtml', 'md', 'markdown', 'txt', 'pdf', 'json', 'jsonc', 'csv', 'tsv', 'xml', 'svg', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'css', 'scss', 'less', 'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'py', 'pyw', 'java', 'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'cs', 'go', 'rs', 'rb', 'php', 'sh', 'bash', 'zsh', 'ps1', 'psm1', 'bat', 'cmd', 'sql', 'yml', 'yaml', 'toml', 'ini', 'cfg', 'conf', 'log', 'lua', 'pl', 'pm', 'r', 'kt', 'kts', 'swift', 'dart', 'scala', 'gradle', 'groovy', 'tex', 'hbs', 'handlebars', 'pug', 'graphql', 'gql', 'proto', 'vue', 'svelte', 'env', 'lock', 'mp4', 'webm', 'mp3', 'wav', 'ogg', 'ttf', 'otf', 'woff', 'woff2']);
const LOCAL_FILE_EXT_RE = 'html?|xhtml|md|markdown|txt|pdf|jsonc?|csv|tsv|xml|svg|png|jpe?g|gif|webp|bmp|ico|css|scss|less|m?js|cjs|jsx|tsx?|pyw?|java|c|h|cc|cpp|cxx|hpp|hh|cs|go|rs|rb|php|sh|bash|zsh|ps1|psm1|bat|cmd|sql|ya?ml|toml|ini|cfg|conf|log|lua|pl|pm|r|kts?|swift|dart|scala|gradle|groovy|tex|hbs|handlebars|pug|graphql|gql|proto|vue|svelte|env|lock|mp4|webm|mp3|wav|ogg';

/** Похоже ли значение на путь/имя локального файла, который умеет открыть встроенный браузер. */
function isLocalFileRef(raw) {
  let s = String(raw || '').trim();
  if (!s || s.length > 400) return false;
  if (/^(https?:|mailto:|tel:|data:|javascript:)/i.test(s)) return false;
  if (s.startsWith('#')) return false;
  if (/^file:\/\//i.test(s)) s = s.replace(/^file:\/\/\/?/i, '');
  s = s.split(/[?#]/)[0];
  const base = s.replace(/\\/g, '/').split('/').pop();
  if (!base || !/\.[a-z0-9]+$/i.test(base)) return false;
  return LOCAL_FILE_EXTS.has(base.split('.').pop().toLowerCase());
}

/** Сделать кликабельными пути к локальным файлам в обычном тексте (не внутри тегов/токенов). */
function linkifyBareLocalFiles(text) {
  const re = new RegExp(`(?<![\\wА-Яа-яЁё@./\\\\-])((?:[A-Za-z]:)?(?:[^\\s:;"'<>|]*[\\\\/])?[\\wА-Яа-яЁё.-]+\\.(?:${LOCAL_FILE_EXT_RE}))(?![\\w.-])`, 'gi');
  const parts = text.split(/(<[^>]+>)/g);
  for (let i = 0; i < parts.length; i += 2) {
    const chunks = parts[i].split(/(\u0000X\d+\u0000)/g);
    for (let j = 0; j < chunks.length; j += 2) {
      chunks[j] = chunks[j].replace(re, (m) => `<a href="#" class="file-link file-bare-link" data-open-file="${m}" title="Открыть в редакторе кода / встроенном браузере">${m}</a>`);
    }
    parts[i] = chunks.join('');
  }
  return parts.join('');
}

function renderMarkdown(src) {
  if (!src) return '';
  const codeStore = [];
  const inlineStore = [];
  let text = String(src).replace(/```([\w+-]*)\n?([\s\S]*?)(?:```|$)/g, (m, lang, code) => {
    codeStore.push({ lang: lang || '', code });
    return `\u0000CB${codeStore.length - 1}\u0000`;
  });
  text = escapeHtml(text);
  const stash = (html) => {
    inlineStore.push(html);
    return `\u0000X${inlineStore.length - 1}\u0000`;
  };
  // инлайн-код: пути к файлам делаем кликабельными
  text = text.replace(/`([^`\n]+)`/g, (m, inner) => {
    if (isLocalFileRef(inner)) {
      return stash(`<code class="inline file-code-link" role="link" tabindex="0" data-open-file="${inner}" title="Открыть в редакторе кода / встроенном браузере">${inner}</code>`);
    }
    return stash(`<code class="inline">${inner}</code>`);
  });
  // markdown-ссылки: http(s) — наружу, локальные файлы — во встроенный браузер
  text = text.replace(/\[([^\]]+)\]\(([^)\n]+)\)/g, (m, label, hrefRaw) => {
    const href = String(hrefRaw || '').trim();
    if (/^https?:\/\//i.test(href)) return stash(`<a href="${href}" target="_blank" rel="noopener">${label}</a>`);
    if (isLocalFileRef(href)) return stash(`<a href="#" class="file-link" data-open-file="${href}" title="Открыть в редакторе кода / встроенном браузере">${label}</a>`);
    return m;
  });
  // инлайн-форматирование
  text = text.replace(/\*\*\*([^*]+)\*\*\*/g, '<b><i>$1</i></b>');
  text = text.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
  text = text.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, '$1<i>$2</i>');
  text = text.replace(/~~([^~]+)~~/g, '<s>$1</s>');
  // голые имена/пути файлов в тексте (например: «Открыть: dashboard.html»)
  text = linkifyBareLocalFiles(text);

  const out = [];
  let listType = null;
  let quote = [];
  let para = [];

  const flushPara = () => { if (para.length) { out.push('<p>' + para.join('<br>') + '</p>'); para = []; } };
  const flushList = () => { if (listType) { out.push(`</${listType}>`); listType = null; } };
  const flushQuote = () => { if (quote.length) { out.push('<blockquote>' + quote.join('<br>') + '</blockquote>'); quote = []; } };

  for (const line of text.split('\n')) {
    const cb = line.match(/^\s*\u0000CB(\d+)\u0000\s*$/);
    if (cb) {
      flushPara(); flushList(); flushQuote();
      const { lang, code } = codeStore[+cb[1]];
      out.push(`<pre>${lang ? `<span class="lang">${escapeHtml(lang)}</span>` : ''}<code>${escapeHtml(code.replace(/^\n+/, '').replace(/\n+$/, ''))}</code></pre>`);
      continue;
    }
    const h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) {
      flushPara(); flushList(); flushQuote();
      const lv = h[1].length;
      out.push(`<h${lv}>${h[2]}</h${lv}>`);
      continue;
    }
    if (/^\s*(---|\*\*\*|___)\s*$/.test(line)) { flushPara(); flushList(); flushQuote(); out.push('<hr>'); continue; }
    const ul = line.match(/^\s*[-*+]\s+(.*)$/);
    const ol = line.match(/^\s*(\d+)[.)]\s+(.*)$/);
    if (ul || ol) {
      flushPara(); flushQuote();
      const want = ul ? 'ul' : 'ol';
      if (listType !== want) { flushList(); out.push(`<${want}>`); listType = want; }
      out.push(`<li>${ul ? ul[1] : ol[2]}</li>`);
      continue;
    }
    const q = line.match(/^\s*&gt;\s?(.*)$/);
    if (q) { flushPara(); flushList(); quote.push(q[1]); continue; }
    if (!line.trim()) { flushPara(); flushList(); flushQuote(); continue; }
    flushList(); flushQuote();
    para.push(line);
  }
  flushPara(); flushList(); flushQuote();
  return out.join('\n').replace(/\u0000X(\d+)\u0000/g, (m, i) => inlineStore[+i] || '');
}

/* ---------- Каркас чата ---------- */
function ensureInner() {
  let inner = chatEl.querySelector('.chat-inner');
  if (!inner) {
    chatEl.innerHTML = '';
    inner = document.createElement('div');
    inner.className = 'chat-inner';
    chatEl.appendChild(inner);
  }
  return inner;
}
function showEmpty() { chatEl.innerHTML = ''; chatEl.appendChild(emptyState); }
function hideEmpty() { if (emptyState.parentNode) emptyState.remove(); }

function fmtSize(n) {
  if (!n && n !== 0) return '';
  if (n < 1024) return n + ' Б';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' КБ';
  return (n / 1048576).toFixed(1) + ' МБ';
}

function workspaceBaseName(p) {
  const parts = String(p || '').split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

/** Подписи рабочей папки текущей сессии (топбар, dock-иконка). */
function applySessionWorkspaceUi() {
  const def = state.status?.settings?.workspace || state.status?.settings?.appRoot || '';
  const ws = state.sessionWorkspace || def;
  const label = $('#sessionWsLabel');
  if (label) label.textContent = workspaceBaseName(ws) || 'папка';
  const btn = $('#btnSessionWs');
  if (btn) btn.title = 'Рабочая папка этой сессии: ' + (state.sessionWorkspace || def || 'по умолчанию') + (state.sessionWorkspace ? '' : ' (по умолчанию)');
  const dockBtn = document.querySelector('.dock-ic[data-act="sessionws"]');
  if (dockBtn) dockBtn.title = 'Рабочая папка сессии: ' + (workspaceBaseName(ws) || 'по умолчанию');
}

/* ---------- Действия с сообщениями: копировать / откатить чат / создать ветку ---------- */
async function copyTextToClipboard(text) {
  const s = String(text || '');
  if (!s) return false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(s);
      return true;
    }
  } catch { /* fallback ниже */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = s;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, s.length);
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch { return false; }
}

function makeMessageActions({ text = '', getMid, role = 'assistant' }) {
  const bar = document.createElement('div');
  bar.className = 'msg-actions' + (role === 'user' ? ' user-actions' : '');
  const midOf = () => {
    const v = typeof getMid === 'function' ? getMid() : getMid;
    if (v) return String(v);
    return bar.closest('.msg')?.dataset.mid || '';
  };
  const mk = (name, title, onClick) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'msg-act';
    b.title = title;
    b.setAttribute('aria-label', title);
    b.innerHTML = icon(name, 13, 2);
    b.addEventListener('click', (e) => { e.stopPropagation(); onClick(e); });
    return b;
  };
  if (text && String(text).trim()) {
    bar.appendChild(mk('copy', 'Скопировать текст', async () => {
      const ok = await copyTextToClipboard(text);
      toast(ok ? 'Скопировано в буфер обмена' : 'Не удалось скопировать', !ok);
    }));
  }
  bar.appendChild(mk('rollback', 'Откатить чат к этому сообщению (удалить всё после него)', () => rollbackToMessage(midOf())));
  bar.appendChild(mk('branch', 'Создать ветку новой сессии от этого сообщения', () => branchFromMessage(midOf())));
  return bar;
}

async function rollbackToMessage(mid) {
  if (state.streaming) { toast('Дождись окончания ответа', true); return; }
  if (!mid) { toast('Сообщение ещё сохраняется — попробуй через секунду', true); return; }
  if (!state.sessionId) { toast('Это сообщение ещё не сохранено в сессии', true); return; }
  const yes = await showConfirm({
    title: 'Откатить чат к сообщению?',
    text: 'Все сообщения после выбранного будут удалены из текущего чата. Само сообщение останется.',
    okLabel: 'Откатить',
    cancelLabel: 'Отмена',
  });
  if (!yes) return;
  try {
    const r = await fetch(`/api/sessions/${encodeURIComponent(state.sessionId)}/rollback`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mid }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(j.error || 'Не удалось откатить чат');
    const sid = state.sessionId;
    delete state.lastGenBySession[sid];
    try { localStorage.setItem('ferst.lastGenBySession', JSON.stringify(state.lastGenBySession)); } catch { /* */ }
    toast('Чат откатан к сообщению');
    await refreshSessions();
    await openSession(sid);
  } catch (e) { toast('Ошибка: ' + e.message, true); }
}

async function branchFromMessage(mid) {
  if (state.streaming) { toast('Дождись окончания ответа', true); return; }
  if (!mid) { toast('Сообщение ещё сохраняется — попробуй через секунду', true); return; }
  if (!state.sessionId) { toast('Это сообщение ещё не сохранено в сессии', true); return; }
  try {
    const r = await fetch(`/api/sessions/${encodeURIComponent(state.sessionId)}/branch`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mid }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(j.error || 'Не удалось создать ветку');
    toast('Создана ветка новой сессии');
    await refreshSessions();
    if (j.session && j.session.id) await openSession(j.session.id);
  } catch (e) { toast('Ошибка: ' + e.message, true); }
}

function addUserMessage(text, attachments, skipScroll = false, mid = '', parentEl = null) {
  const inner = parentEl || ensureInner();
  const div = document.createElement('div');
  div.className = 'msg user';
  if (mid) div.dataset.mid = mid;
  const col = document.createElement('div');
  col.className = 'user-col';
  if (attachments && attachments.length) {
    const row = document.createElement('div');
    row.className = 'attach-row';
    for (const a of attachments) {
      const ext = (String(a.name || '').split('.').pop() || '').toLowerCase();
      const isImg = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'].includes(ext) || /^image\//.test(String(a.type || ''));
      if (isImg && (a.path || a.previewUrl)) {
        const img = document.createElement('img');
        img.className = 'attach-thumb';
        img.alt = a.name || 'изображение';
        img.title = (a.name || 'изображение') + (a.size ? ` · ${fmtSize(a.size)}` : '') + ' — нажми, чтобы открыть';
        img.src = a.previewUrl || previewUrlForPath(a.path, '');
        img.loading = 'lazy';
        img.addEventListener('error', () => { img.classList.add('broken'); img.alt = '⚠ ' + (a.name || 'изображение'); });
        img.addEventListener('click', () => {
          if (!a.path) return;
          try { openBrowserPanel({ type: 'file', path: a.path, workspace: '', title: a.name || 'Изображение' }); } catch { /* */ }
        });
        row.appendChild(img);
        continue;
      }
      const chip = document.createElement('span');
      chip.className = 'attach-chip';
      chip.innerHTML = `${icon('fileText', 12)}<span class="ac-name">${escapeHtml(a.name)}</span><em>${fmtSize(a.size)}</em>`;
      row.appendChild(chip);
    }
    col.appendChild(row);
    const descs = attachments
      .map((a) => ({ name: a.name || '', text: String(a.description || a.desc || '').trim() }))
      .filter((d) => d.text);
    if (descs.length) {
      const drow = document.createElement('div');
      drow.className = 'attach-descs';
      const multi = attachments.length > 1;
      for (const d of descs) {
        const line = document.createElement('div');
        line.className = 'attach-desc-view';
        if (multi && d.name) {
          const b = document.createElement('b');
          b.textContent = d.name + ': ';
          line.appendChild(b);
        }
        line.appendChild(document.createTextNode(d.text));
        drow.appendChild(line);
      }
      col.appendChild(drow);
    }
  }
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  bubble.textContent = text;
  col.appendChild(bubble);
  const copyText = text || (attachments || []).map((a) => a.name).join(', ');
  col.appendChild(makeMessageActions({ text: copyText, role: 'user', getMid: () => div.dataset.mid }));
  div.appendChild(col);
  inner.appendChild(div);
  if (!skipScroll && inner.isConnected) scrollBottom(true);
  return div;
}

/* ---------- Сообщение ассистента (стриминг-контейнер) ---------- */
function botMsgHeadHtml(bot, round = 1, rounds = 1) {
  const name = bot && bot.name ? String(bot.name) : 'Бот';
  const r = Number(round) || 1;
  const total = Number(rounds) || 1;
  const roundHtml = total > 1 ? `<span class="bot-msg-round">Раунд ${Math.min(Math.max(r, 1), total)}/${total}</span>` : '';
  return `<span class="bot-msg-name">${escapeHtml(name)}</span>${roundHtml}`;
}
function applyBotIdentity(ui, bot, round = 1, rounds = 1) {
  if (!ui || !ui.root || !bot) return;
  const root = ui.root;
  const body = ui.body || root.querySelector('.msg-body');
  const av = root.querySelector('.avatar');
  const nm = bot.name || 'Бот';
  root.classList.add('bot-msg');
  root.dataset.botId = bot.id || '';
  if (av) {
    av.style.background = safeBotColor(bot.color);
    av.innerHTML = icon(ICON_PATHS[bot.icon] ? bot.icon : 'sparkles', 16, 2);
  }
  if (body) {
    let head = body.querySelector('.bot-msg-head');
    if (!head) {
      head = document.createElement('div');
      head.className = 'bot-msg-head';
      body.prepend(head);
    }
    head.innerHTML = botMsgHeadHtml({ name: nm }, round, rounds);
  }
  ui.bot = bot;
}
function assistantUiBlank(ui) {
  if (!ui || ui._finalized) return false;
  if (ui.textRaw && ui.textRaw.trim()) return false;
  if (ui.reasoningText && ui.reasoningText.trim()) return false;
  if (ui.toolCards && ui.toolCards.size) return false;
  return true;
}

/* ---------- Сгруппированный фид работы агента ---------- */
function pluralRu(n, one, few, many) {
  const x = Math.abs(Math.round(Number(n) || 0)) % 100;
  const y = x % 10;
  if (x >= 11 && x <= 14) return many;
  if (y === 1) return one;
  if (y >= 2 && y <= 4) return few;
  return many;
}

function fmtWorkDuration(ms) {
  ms = Math.max(0, Number(ms) || 0);
  if (ms < 1000) return Math.round(ms) + ' мс';
  return fmtDurationMs(ms);
}

/**
 * Группа «Работа агента»: размышления и карточки инструментов складываются в один
 * сворачиваемый фид. В шапке — количество вызовов/размышлений/ошибок, длительность
 * и текущий статус; по клику раскрываются те же блоки, что отображались раньше.
 */
function makeAgentWorkGroup(body, opts = {}) {
  const el = document.createElement('div');
  const live = opts.live !== undefined ? !!opts.live : true;
  el.className = 'agent-work-group collapsed' + (live ? ' live' : '');
  el.innerHTML =
    `<div class="agent-work-head" role="button" tabindex="0" aria-expanded="false">` +
      `<span class="aw-ic">${icon('wrench', 13, 2)}</span>` +
      `<span class="aw-main">` +
        `<span class="aw-title-row">` +
          `<span class="aw-title">Работа агента</span>` +
          `<span class="aw-state"><span class="aw-spinner spinner"></span><span class="aw-state-ic"></span><span class="aw-state-text"></span></span>` +
        `</span>` +
        `<span class="aw-summary"></span>` +
      `</span>` +
      `<span class="aw-chev">${icon('chevron', 12, 2)}</span>` +
    `</div>` +
    `<div class="agent-work-body"></div>`;
  const head = el.querySelector('.agent-work-head');
  const workBody = el.querySelector('.agent-work-body');
  const summaryEl = el.querySelector('.aw-summary');
  const stateEl = el.querySelector('.aw-state');
  const stateTextEl = el.querySelector('.aw-state-text');
  const stateIcEl = el.querySelector('.aw-state-ic');
  const spinnerEl = el.querySelector('.aw-spinner');

  const wg = {
    el, head, body: workBody,
    live,
    finished: opts.finished !== undefined ? !!opts.finished : !live,
    stopped: false,
    startedAt: opts.startedAt || 0,
    endedAt: opts.endedAt || 0,
    reasoning: Number(opts.reasoning) || 0,
    reasoningLive: false,
    tools: Number(opts.tools) || 0,
    errors: Number(opts.errors) || 0,
    toolMs: Number(opts.toolMs) || 0,
    runningTools: new Map(),
    setCollapsed(collapsed) {
      el.classList.toggle('collapsed', !!collapsed);
      head.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    },
    addChild(node) {
      if (!el.parentNode) body.appendChild(el);
      if (node) workBody.appendChild(node);
    },
    startReasoning() {
      if (!el.parentNode) body.appendChild(el);
      if (!this.startedAt) this.startedAt = Date.now();
      this.reasoning += 1;
      this.reasoningLive = true;
      this.refresh();
    },
    endReasoning(ms) {
      this.reasoningLive = false;
      this.reasoningMs = (Number(this.reasoningMs) || 0) + Math.max(0, Number(ms) || 0);
      this.refresh();
    },
    startTool(id, name) {
      if (!el.parentNode) body.appendChild(el);
      if (!this.startedAt) this.startedAt = Date.now();
      this.tools += 1;
      this.runningTools.set(String(id || ('t' + this.tools)), String(name || 'tool'));
      this.refresh();
    },
    endTool(id, ok, ms) {
      const key = String(id || '');
      if (key && this.runningTools.has(key)) this.runningTools.delete(key);
      else if (this.runningTools.size) this.runningTools.delete(this.runningTools.keys().next().value);
      if (!ok) this.errors += 1;
      this.toolMs += Math.max(0, Number(ms) || 0);
      this.refresh();
    },
    finish(stopOpts = {}) {
      if (this.finished && !this.live) return;
      const hadRunning = this.runningTools.size > 0;
      this.runningTools.clear();
      this.reasoningLive = false;
      this.live = false;
      this.finished = true;
      this.stopped = !!(stopOpts && stopOpts.stopped) || hadRunning;
      this.endedAt = Date.now();
      this.refresh();
    },
    refresh() {
      const parts = [];
      if (this.tools > 0) {
        parts.push(`${this.tools} ${pluralRu(this.tools, 'вызов', 'вызова', 'вызовов')} ${pluralRu(this.tools, 'инструмента', 'инструментов', 'инструментов')}`);
      }
      if (this.reasoning > 0) parts.push(`${this.reasoning} ${pluralRu(this.reasoning, 'размышление', 'размышления', 'размышлений')}`);
      if (this.errors > 0) parts.push(`${this.errors} ${pluralRu(this.errors, 'ошибка', 'ошибки', 'ошибок')}`);
      let dur = 0;
      if (this.live) dur = this.startedAt ? Math.max(0, Date.now() - this.startedAt) : 0;
      else if (this.startedAt) dur = Math.max(0, (this.endedAt || Date.now()) - this.startedAt);
      else dur = this.toolMs;
      if (dur > 0) parts.push(fmtWorkDuration(dur));
      summaryEl.textContent = parts.join(' · ');
      el.dataset.hasTools = this.tools > 0 ? '1' : '0';
      el.dataset.hasReasoning = this.reasoning > 0 ? '1' : '0';
      if (this.live) {
        el.classList.add('live');
        el.classList.remove('done');
        spinnerEl.style.display = '';
        stateIcEl.style.display = 'none';
        stateEl.className = 'aw-state';
        const runCount = this.runningTools.size;
        if (runCount > 0) {
          const names = Array.from(this.runningTools.values());
          stateTextEl.textContent = runCount === 1 ? 'выполняется: ' + names[0] : `выполняется: ${runCount} инстр.`;
          stateTextEl.title = names.join(', ');
        } else if (this.reasoningLive) {
          stateTextEl.textContent = 'размышляет…';
          stateTextEl.title = '';
        } else {
          stateTextEl.textContent = 'формирует ответ…';
          stateTextEl.title = '';
        }
      } else {
        el.classList.remove('live');
        el.classList.add('done');
        spinnerEl.style.display = 'none';
        stateIcEl.style.display = '';
        const bad = this.errors > 0;
        stateEl.className = 'aw-state' + (bad ? ' bad' : (this.stopped ? '' : ' ok'));
        stateIcEl.innerHTML = icon(bad ? 'alert' : (this.stopped ? 'clock' : 'check'), 12, 2.2);
        stateTextEl.textContent = bad ? (this.errors === 1 ? 'есть ошибка' : 'есть ошибки') : (this.stopped ? 'остановлено' : 'готово');
        stateTextEl.title = '';
      }
    },
  };
  head.addEventListener('click', () => wg.setCollapsed(!el.classList.contains('collapsed')));
  head.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      e.stopPropagation();
      wg.setCollapsed(!el.classList.contains('collapsed'));
    }
  });
  wg.refresh();
  return wg;
}

function createAssistantMessage(opts = {}) {
  const inner = opts.parentEl || ensureInner();
  const root = document.createElement('div');
  root.className = 'msg assistant';
  const av = document.createElement('div');
  av.className = 'avatar';
  av.innerHTML = icon('zap', 16, 2);
  const body = document.createElement('div'); body.className = 'msg-body';
  root.append(av, body);
  inner.appendChild(root);
  // Фоновые UI-узлы (другая сессия) не должны прокручивать активный чат
  const scrollIfMounted = (...args) => { try { if (root.isConnected) scrollBottom(...args); } catch { /* */ } };

  const ui = {
    root, body,
    reasoning: null, reasoningText: '', reasoningStart: 0,
    textEl: null, textRaw: '',
    typing: null,
    toolCards: new Map(),
    workGroup: null,
    _finalized: false,
  };
  if (opts.bot) applyBotIdentity(ui, opts.bot, opts.round || 1, opts.rounds || 1);
  const ensureWorkGroup = () => {
    if (!ui.workGroup) ui.workGroup = makeAgentWorkGroup(body, { live: true });
    return ui.workGroup;
  };

  ui.showTyping = () => {
    if (ui.typing) return;
    ui.typing = document.createElement('div');
    ui.typing.className = 'typing';
    ui.typing.innerHTML = '<i></i><i></i><i></i>';
    body.appendChild(ui.typing);
    scrollIfMounted();
  };
  ui.hideTyping = () => { if (ui.typing) { ui.typing.remove(); ui.typing = null; } };

  let reasoningTimer = null;
  const flushReasoning = () => {
    if (reasoningTimer) { clearTimeout(reasoningTimer); reasoningTimer = null; }
    if (ui.reasoning) {
      const rb = ui.reasoning.querySelector('.reasoning-body');
      if (rb && rb.textContent !== ui.reasoningText) rb.textContent = ui.reasoningText;
    }
  };
  const finalizeReasoning = () => {
    flushReasoning();
    if (!ui.reasoning || !ui.reasoning.classList.contains('live')) return;
    ui.reasoning.classList.remove('live');
    ui.reasoning.classList.add('collapsed');
    const secs = Math.max(0, (Date.now() - (ui.reasoningStart || Date.now())) / 1000);
    const timeEl = ui.reasoning.querySelector('.r-time');
    if (timeEl) timeEl.textContent = `${secs.toFixed(1)} с`;
    if (ui.workGroup) ui.workGroup.endReasoning(secs * 1000);
  };

  ui.onReasoning = (text) => {
    ui.hideTyping();
    if (!ui._firstTokenAt) ui._firstTokenAt = Date.now();
    if (!ui.reasoning || !ui.reasoning.classList.contains('live')) {
      ui.reasoningStart = Date.now();
      ui.reasoning = document.createElement('div');
      ui.reasoning.className = 'reasoning live';
      ui.reasoning.innerHTML =
        `<div class="reasoning-head">${icon('sparkles', 14)}<span class="r-title">Размышление</span><span class="r-time"></span><span class="chev">${icon('chevron', 12, 2)}</span></div><div class="reasoning-body"></div>`;
      const rEl = ui.reasoning;
      rEl.querySelector('.reasoning-head').addEventListener('click', () => rEl.classList.toggle('collapsed'));
      const wg = ensureWorkGroup();
      wg.startReasoning();
      wg.addChild(ui.reasoning);
      ui.reasoningText = '';
      scrollIfMounted();
    }
    ui.reasoningText += text;
    // Не трогаем DOM на каждый токен: обновляем текст размышлений не чаще ~8 раз/с
    if (!reasoningTimer) {
      reasoningTimer = setTimeout(() => {
        reasoningTimer = null;
        flushReasoning();
        scrollIfMounted();
      }, 120);
    }
  };

  let renderTimer = null;
  let lastRenderAt = 0;
  const renderContentNow = () => {
    if (!ui.textEl) return;
    // Очень длинный поток не парсим markdown целиком на каждом шаге (иначе UI зависает):
    // во время генерации показываем хвост простым текстом, полный markdown — в finalize.
    if (ui.textRaw.length > 60000) ui.textEl.textContent = ui.textRaw.slice(-60000);
    else ui.textEl.innerHTML = renderMarkdown(ui.textRaw);
    scrollIfMounted();
  };
  const scheduleRender = () => {
    if (renderTimer) return;
    const wait = Math.max(40, 140 - (performance.now() - lastRenderAt));
    renderTimer = setTimeout(() => {
      renderTimer = null;
      requestAnimationFrame(() => {
        if (!ui.textEl) return;
        lastRenderAt = performance.now();
        renderContentNow();
      });
    }, wait);
  };

  ui.onContent = (text) => {
    ui.hideTyping();
    if (!ui._firstTokenAt) ui._firstTokenAt = Date.now();
    finalizeReasoning();
    if (!ui.textEl) {
      ui.textEl = document.createElement('div');
      ui.textEl.className = 'md cursor';
      body.appendChild(ui.textEl);
      ui.textRaw = '';
    }
    ui.textRaw += text;
    scheduleRender();
  };

  ui.onToolCall = (ev) => {
    ui.hideTyping();
    if (!ui._firstTokenAt) ui._firstTokenAt = Date.now();
    finalizeReasoning();
    if (ui.textEl) { ui.textEl.classList.remove('cursor'); ui.textEl = null; }

    const card = document.createElement('div');
    card.className = 'tool-card running';
    card.innerHTML =
      `<div class="tool-head">
         ${toolIconHtml(ev.name)}
         <span class="tool-name">${escapeHtml(ev.name)}</span>
         <span class="tool-args">${escapeHtml(ev.args || '')}</span>
         <span class="tool-state"><span class="spinner"></span> выполняется</span>
       </div>
       <div class="tool-body">
         <div><div class="tool-label">Аргументы</div><pre>${escapeHtml(ev.args || '—')}</pre></div>
         <div class="tool-result-wrap hidden"><div class="tool-label">Результат</div><pre class="tool-result"></pre></div>
       </div>`;
    card.querySelector('.tool-head').addEventListener('click', () => card.classList.toggle('expanded'));
    const wg = ensureWorkGroup();
    wg.startTool(ev.id, ev.name || 'tool');
    wg.addChild(card);
    ui.toolCards.set(ev.id, card);
    scrollIfMounted();
  };

  ui.onToolResult = (ev) => {
    const card = ui.toolCards.get(ev.id);
    if (!card) return;
    if (ui.workGroup) ui.workGroup.endTool(ev.id, !!ev.ok, ev.ms);
    card.classList.remove('running');
    const st = card.querySelector('.tool-state');
    const wrap = card.querySelector('.tool-result-wrap');
    const pre = wrap.querySelector('.tool-result');
    wrap.classList.remove('hidden');
    const shots = (ev.ok && Array.isArray(ev.screenshots) && ev.screenshots.length) ? buildScreenshotPreviews(ev.screenshots) : null;
    if (shots) {
      card.classList.add('expanded');
      const lbl = wrap.querySelector('.tool-label');
      if (lbl && lbl.nextSibling) wrap.insertBefore(shots, lbl.nextSibling);
      else wrap.insertBefore(shots, pre);
    }
    if (ev.ok) {
      st.className = 'tool-state ok';
      st.innerHTML = `${icon('check', 13, 2.4)} ${ev.ms >= 1000 ? (ev.ms / 1000).toFixed(1) + ' с' : ev.ms + ' мс'}`;
      const full = String(ev.result ?? '');
      pre.textContent = full.length > 2500 ? full.slice(0, 2500) + '\n… [обрезано в интерфейсе; полный результат есть в памяти и архиве]' : full;
    } else {
      card.classList.add('error');
      st.className = 'tool-state bad';
      st.innerHTML = `${icon('xmark', 13, 2.4)} ${ev.denied ? 'запрещено' : 'ошибка'}`;
      pre.className = 'tool-result err';
      pre.textContent = ev.error || 'Неизвестная ошибка';
    }
    // Откат правки файла: снапшот снят перед write_file/edit_file
    if (ev.ok && ev.snapshotBatch) {
      const undo = document.createElement('button');
      undo.type = 'button';
      undo.className = 'tool-undo';
      undo.textContent = '↶ Отменить это изменение файла';
      undo.title = 'Вернуть файл к состоянию до вызова инструмента (снапшот)';
      undo.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (undo.disabled) return;
        undo.disabled = true;
        try {
          const r = await fetch('/api/snapshots/' + encodeURIComponent(ev.snapshotBatch) + '/restore', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sessionId: (opts.sessionId !== undefined ? opts.sessionId : state.sessionId) || null }),
          });
          const j = await r.json().catch(() => ({}));
          if (!r.ok || !j.ok) throw new Error(j.error || 'Не удалось отменить');
          const parts = (j.restored || []).map((x) => `${x.path}: ${x.action === 'restored' ? 'восстановлен' : x.action === 'deleted' ? 'удалён (был создан)' : x.action === 'error' ? ('ошибка ' + (x.error || '')) : x.action}`);
          undo.textContent = '↶ Отменено: ' + parts.join(', ');
          undo.classList.add('done');
          toast('Изменение отменено: ' + parts.join(', '));
        } catch (err) {
          undo.disabled = false;
          toast('Откат не удался: ' + err.message, true);
        }
      });
      const wrapEl = card.querySelector('.tool-result-wrap');
      if (wrapEl) wrapEl.appendChild(undo);
    }
    // Diff изменённого файла: сводка «+N −M» в заголовке и цветные строки в раскрытой карточке
    if (ev.ok && ev.change) {
      const headEl = card.querySelector('.tool-head');
      const stateEl = card.querySelector('.tool-state');
      const statHtml = toolChangeSummaryHtml(ev.change);
      if (statHtml && headEl && stateEl) stateEl.insertAdjacentHTML('beforebegin', statHtml);
      const bodyEl = card.querySelector('.tool-body');
      const diffHtml = toolChangeHtml(ev.change);
      if (bodyEl && diffHtml) bodyEl.insertAdjacentHTML('afterbegin', diffHtml);
    }
    scrollIfMounted();
  };

  ui.onMemory = (results) => {
    const chip = document.createElement('div');
    chip.className = 'mem-chip';
    chip.innerHTML = `${icon('database', 13)} Воспоминания: найдено ${results.length} — показать`;
    const det = document.createElement('div');
    det.className = 'mem-details hidden';
    det.innerHTML = results.map((r) =>
      `<div><b>${r.kind === 'session' ? 'сессия' : 'память'}: ${escapeHtml(r.file)}</b> · ${escapeHtml(r.heading)}<br>${escapeHtml(r.snippet)}</div>`
    ).join('');
    chip.addEventListener('click', () => det.classList.toggle('hidden'));
    body.prepend(det);
    body.prepend(chip);
  };

  ui.onQuestion = (ev) => {
    ui.hideTyping();
    finalizeReasoning();
    const card = makeQuestionCard(ev, { onAnswer: () => scrollIfMounted(true) });
    body.appendChild(card);
    scrollIfMounted(true);
  };

  ui.onApproval = (ev) => {
    ui.hideTyping();
    finalizeReasoning();
    const card = makeApprovalCard(ev, { onResolved: () => scrollIfMounted(true) });
    body.appendChild(card);
    scrollIfMounted(true);
  };

  ui.onBackground = (ev, text) => {
    ui.hideTyping();
    finalizeReasoning();
    if (ui.textEl) { ui.textEl.classList.remove('cursor'); ui.textEl = null; }
    const wrap = document.createElement('div');
    wrap.className = 'bg-inline';
    wrap.appendChild(makeBackgroundChip(ev));
    const md = document.createElement('div');
    md.className = 'md';
    md.innerHTML = renderMarkdown(text || '');
    wrap.appendChild(md);
    body.appendChild(wrap);
    scrollIfMounted(true);
  };

  ui.onLibrary = (results) => {
    const chip = document.createElement('div');
    chip.className = 'mem-chip library-chip';
    chip.innerHTML = `${icon('book', 13)} Библиотека: найдено ${results.length} — показать`;
    const det = document.createElement('div');
    det.className = 'mem-details hidden';
    det.innerHTML = results.map((r) =>
      `<div><b>${escapeHtml(r.file)} · часть ${r.part}/${r.total} · score ${r.score}</b><br>${escapeHtml(r.snippet)}</div>`
    ).join('');
    chip.addEventListener('click', () => det.classList.toggle('hidden'));
    body.prepend(det);
    body.prepend(chip);
  };

  ui.onSkills = (results) => {
    const chip = document.createElement('div');
    chip.className = 'skill-chip';
    chip.innerHTML = `${icon('book', 13)} Навыки: ${results.map((r) => escapeHtml(r.name)).join(', ')}`;
    body.prepend(chip);
  };

  ui.onCompress = (info) => {
    ui.hideTyping();
    const div = document.createElement('div');
    div.className = 'compress-note';
    div.innerHTML =
      `${icon('compress', 13)} Контекст сжат: ${info.covered} сообщений заменены саммари ` +
      `(окно модели ${info.context_length.toLocaleString('ru-RU')} ток., порог 80%)`;
    body.prepend(div);
  };

  ui.showNote = (text) => {
    const div = document.createElement('div');
    div.className = 'compress-note';
    div.innerHTML = `${icon('alert', 13)} ${escapeHtml(text)}`;
    body.appendChild(div);
  };

  ui.showError = (msg) => {
    ui.hideTyping();
    const div = document.createElement('div');
    div.className = 'error-bubble';
    div.innerHTML = `${icon('alert', 15)}<span>${escapeHtml(msg)}</span>`;
    body.appendChild(div);
    scrollIfMounted();
  };

  ui.showUsage = (usage, steps, metrics) => {
    const u = usage || {};
    const m = metrics || {};
    const hasMetrics = !!(metrics && Number(m.calls) > 0 && m.completionTokens != null && Number.isFinite(Number(m.completionTokens)));
    const rawPt = hasMetrics && m.promptTokens != null ? m.promptTokens : (u.prompt_tokens ?? u.input_tokens);
    const rawCt = hasMetrics ? m.completionTokens : (u.completion_tokens ?? u.output_tokens);
    let pt = rawPt != null && Number.isFinite(Number(rawPt)) ? Number(rawPt) : null;
    let ct = rawCt != null && Number.isFinite(Number(rawCt)) ? Number(rawCt) : null;
    let estimated = hasMetrics ? m.estimated === true : (pt === null || ct === null);
    if (ct === null) {
      estimated = true;
      ct = estimateTokensClient((ui.textRaw || '') + (ui.reasoningText || ''));
    }
    if (!hasMetrics && pt === null) estimated = true;
    const now = Date.now();
    const runRef = opts.run || null;
    const ownSessionId = (opts.sessionId !== undefined ? String(opts.sessionId || '') : String(state.sessionId || ''));
    const isCurrentView = typeof opts.isCurrent === 'function' ? opts.isCurrent : () => !runRef || runRef === viewRun;
    const started = (opts.turnStartedAt || (runRef && runRef.turnStartedAt) || state.turnStartedAt || now);
    const durationMs = Math.max(1, now - started);
    // Точная скорость: токены / время декодирования (замеряется в engine.chat по каждому вызову модели).
    const decodeMs = hasMetrics && Number(m.decodeMs) > 0
      ? Number(m.decodeMs)
      : (ct > 0 ? Math.max(1, durationMs) : 0);
    const tps = hasMetrics && Number.isFinite(Number(m.tps))
      ? Number(m.tps)
      : (ct > 0 && decodeMs > 0 ? ct / (decodeMs / 1000) : 0);
    if (!usage && ct <= 0) return;
    const calls = hasMetrics && m.calls ? Number(m.calls) : 1;
    const completionLast = hasMetrics && m.completionTokensLast != null ? Number(m.completionTokensLast) : ct;
    const fg = (runRef || state).liveContextFloor || 0;
    const contextTokens = hasMetrics && m.contextTokens != null
      ? Number(m.contextTokens)
      : ((pt ?? Math.max(0, (runRef ? runRef.contextUsed : state.contextUsed) || 0)) + completionLast);
    const total = Number.isFinite(Number(u.total_tokens)) && u.total_tokens != null ? Number(u.total_tokens) : ((pt ?? 0) + ct);
    const gen = {
      at: now,
      sessionId: ownSessionId,
      model: state.status?.engine?.model || '',
      promptTokens: pt,
      completionTokens: ct,
      completionTokensLast: completionLast,
      totalTokens: total,
      contextTokens,
      calls,
      steps: steps ?? null,
      durationMs,
      decodeMs,
      firstTokenMs: ui._firstTokenAt ? Math.max(0, ui._firstTokenAt - started) : null,
      tps: Math.round(tps * 10) / 10,
      estimated,
      source: hasMetrics ? 'engine-timing' : 'estimate',
    };
    saveGenerationStats(gen);
    if (runRef) {
      runRef.contextUsed = gen.contextTokens;
      runRef.contextSource = estimated ? 'estimate' : 'usage';
      runRef.liveContextFloor = Math.max(0, Number(gen.contextTokens) || fg);
      runRef.contextMeta = runRef.contextMeta || { messages: 0, chars: 0, compressed: false };
      runRef.contextMeta.messages = (runRef.contextMeta.messages || 0) + 1;
      if (runRef === viewRun) {
        state.contextUsed = runRef.contextUsed;
        state.contextSource = runRef.contextSource;
        state.liveContextFloor = Math.max(0, Number(gen.contextTokens) || 0);
        state.contextMeta = { ...runRef.contextMeta };
      }
    } else {
      state.contextUsed = gen.contextTokens;
      state.contextSource = estimated ? 'estimate' : 'usage';
      state.liveContextFloor = Math.max(0, Number(gen.contextTokens) || 0);
      state.contextMeta.messages = (state.contextMeta.messages || 0) + 1;
    }
    const div = document.createElement('div');
    div.className = 'msg-usage';
    const tokLabel = calls > 1
      ? `${pt != null ? pt : '≈'} prompt · ${ct} выход (${calls} выз.)`
      : `${pt ?? '≈'} → ${ct}`;
    div.textContent = `шагов: ${steps ?? '?'} · токены: ${tokLabel}${tps > 0 ? ' · ' + fmtSpeed(tps) : ''}`;
    body.appendChild(div);
    if (isCurrentView()) {
      updateContextIndicator();
      if ($('#contextModal') && !$('#contextModal').classList.contains('hidden')) refreshContextModal();
      refreshSessionUsage(true);
    }
  };

  ui.finalize = () => {
    if (ui._finalized) return;
    ui._finalized = true;
    ui.hideTyping();
    if (renderTimer) { clearTimeout(renderTimer); renderTimer = null; }
    finalizeReasoning();
    if (ui.workGroup) ui.workGroup.finish();
    if (ui.textEl) {
      ui.textEl.classList.remove('cursor');
      // полный markdown один раз в конце (для гигантских ответов ограничим парсинг разумным пределом)
      ui.textEl.innerHTML = renderMarkdown(ui.textRaw.length > 200000 ? ui.textRaw.slice(0, 200000) + '\n\n… [ответ слишком длинный для отображения целиком]' : ui.textRaw);
    }
    if (ui.textRaw && ui.textRaw.trim() && !ui._speakBtn) {
      ui._speakBtn = makeSpeakButton(ui.textRaw);
      body.appendChild(ui._speakBtn);
    }
    if (!ui._actions) {
      ui._actions = makeMessageActions({ text: ui.textRaw || '', role: 'assistant', getMid: () => root.dataset.mid });
      body.appendChild(ui._actions);
    }
    scrollIfMounted();
  };

  return ui;
}

/* ---------- Cron-карточки в чате ---------- */
function makeCronChip(ev) {
  const chip = document.createElement('div');
  chip.className = 'cron-chip';
  chip.innerHTML =
    `${icon('clock', 13)}<span>Cron · ${escapeHtml(ev.jobName || 'задача')}</span>` +
    (ev.schedule ? `<em>${escapeHtml(ev.schedule)}</em>` : '') +
    (ev.ok === false ? '<span class="cron-chip-bad">ошибка</span>' : '');
  return chip;
}

function addCronMessage(ev, opts = {}) {
  const inner = ensureInner();
  const root = document.createElement('div');
  root.className = 'msg assistant cron-msg';
  const av = document.createElement('div');
  av.className = 'avatar';
  av.innerHTML = icon('clock', 16, 2);
  const body = document.createElement('div');
  body.className = 'msg-body';
  body.appendChild(makeCronChip(ev));
  const md = document.createElement('div');
  md.className = 'md';
  md.innerHTML = renderMarkdown(ev.content || ev.summary || '(пусто)');
  body.appendChild(md);
  if (ev.content) body.appendChild(makeSpeakButton(ev.content));
  if (opts.otherSession && ev.sessionId) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn cron-open-btn';
    btn.textContent = 'Открыть чат с задачей';
    btn.addEventListener('click', () => openSession(ev.sessionId));
    body.appendChild(btn);
  }
  root.append(av, body);
  inner.appendChild(root);
  scrollBottom(true);
}

/* ---------- Карточки фоновых процессов в чате ---------- */
function makeBackgroundChip(ev) {
  ev = ev || {};
  const ok = ev.ok !== false && (ev.exitCode === 0 || ev.exitCode === undefined);
  const chip = document.createElement('div');
  chip.className = 'bg-chip';
  let dur = '';
  if (ev.durationMs || ev.durationMs === 0) {
    dur = ev.durationMs < 1000 ? `${ev.durationMs} мс` : `${(ev.durationMs / 1000).toFixed(1)} с`;
  }
  const status = ok ? 'код 0' : (ev.killed ? 'остановлен' : `код ${ev.exitCode !== null && ev.exitCode !== undefined ? ev.exitCode : '?'}`);
  chip.innerHTML =
    `${icon('terminal', 13)}<span>Фоновый процесс · ${escapeHtml(ev.name || ev.id || '')}</span>` +
    `<em>${escapeHtml(status)}${dur ? ' · ' + escapeHtml(dur) : ''}</em>` +
    (!ok ? `<span class="cron-chip-bad">${ev.killed ? 'остановлен' : 'ошибка'}</span>` : '');
  return chip;
}

const bgDelivered = new Set();
function markBgDelivered(ev) {
  const k = `${(ev && ev.id) || ''}:${(ev && ev.finishedAt) || 0}`;
  if (bgDelivered.has(k)) return false;
  bgDelivered.add(k);
  return true;
}

function addBackgroundMessage(ev, text, opts = {}) {
  const inner = ensureInner();
  const root = document.createElement('div');
  root.className = 'msg assistant background-msg';
  const av = document.createElement('div');
  av.className = 'avatar';
  av.innerHTML = icon('terminal', 16, 2);
  const body = document.createElement('div');
  body.className = 'msg-body';
  body.appendChild(makeBackgroundChip(ev));
  const md = document.createElement('div');
  md.className = 'md';
  md.innerHTML = renderMarkdown(text || '');
  body.appendChild(md);
  if (text) body.appendChild(makeSpeakButton(text));
  if (opts.otherSession && opts.sessionId) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn cron-open-btn';
    btn.textContent = 'Открыть чат с задачей';
    btn.addEventListener('click', () => openSession(opts.sessionId));
    body.appendChild(btn);
  }
  root.append(av, body);
  inner.appendChild(root);
  scrollBottom(true);
}

/* ---------- Сессия из истории ---------- */
function addCuratorMessage(m, parentEl = null) {
  const inner = parentEl || ensureInner();
  const root = document.createElement('div');
  root.className = 'msg assistant curator-msg';
  const av = document.createElement('div');
  av.className = 'avatar';
  av.innerHTML = icon('sparkles', 16, 2);
  const body = document.createElement('div');
  body.className = 'msg-body';
  root.append(av, body);
  const meta = m.curatorMeta || {};
  const chip = document.createElement('div');
  chip.className = 'curator-chip';
  const verdictLabel = meta.verdict === 'done' ? 'задача выполнена' : (meta.verdict === 'failed' ? 'ошибка выполнения' : (meta.verdict ? 'нужно доработать' : ''));
  chip.innerHTML = `<span class="curator-chip-title">${icon('sparkles', 12)} Куратор</span>` +
    (verdictLabel ? `<span class="curator-chip-verdict ${escapeHtml(meta.verdict || '')}">${escapeHtml(verdictLabel)}</span>` : '') +
    (meta.botName ? `<span class="curator-chip-bot">${escapeHtml(meta.botName)}</span>` : '');
  body.appendChild(chip);
  const md = document.createElement('div');
  md.className = 'md';
  md.innerHTML = renderMarkdown(String(m.content || ''));
  body.appendChild(md);
  if (m.content) body.appendChild(makeSpeakButton(String(m.content)));
  inner.appendChild(root);
  if (inner.isConnected) scrollBottom();
  return root;
}

/** Строка статистики токенов/скорости для сообщения из истории (если метрики сохранены сервером). */
function historyUsageLine(m) {
  const gen = genFromHistoryMessage(m, state.sessionId || '');
  if (!gen) return '';
  const calls = gen.calls || 1;
  const pt = gen.promptTokens != null ? fmtTokens(gen.promptTokens) : null;
  const tokLabel = calls > 1
    ? `${pt ?? '≈'} prompt · ${fmtTokens(gen.completionTokens)} выход (${calls} выз.)`
    : `${pt ?? '≈'} → ${fmtTokens(gen.completionTokens)}`;
  return `шагов: ${gen.steps ?? '?'} · токены: ${tokLabel}${gen.tps > 0 ? ' · ' + fmtSpeed(gen.tps) : ''}${gen.estimated ? ' (≈)' : ''}`;
}

/** Нормализовать список скриншотов инструмента: относительный путь внутри рабочей папки + подпись. */
function normalizeScreenshotList(screenshots) {
  if (!Array.isArray(screenshots)) return [];
  const norm = (x) => String(x || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const out = [];
  for (const raw of screenshots) {
    if (!raw) continue;
    const s = typeof raw === 'string' ? { path: raw } : raw;
    let p = String(s.path || '').trim().replace(/\\/g, '/');
    if (!p) continue;
    let workspace = String(s.workspace || '').trim();
    let rel = p.replace(/^\.\//, '');
    if (/^[A-Za-z]:\//.test(rel) || rel.startsWith('/')) {
      const pNorm = rel.replace(/^\/+/, '').toLowerCase();
      const bases = [workspace, state.sessionWorkspace, state.status?.settings?.workspace, state.status?.settings?.appRoot].filter(Boolean);
      let found = null;
      for (const b of bases) {
        const bn = norm(b).replace(/^\/+/, '').toLowerCase();
        if (!bn) continue;
        if (pNorm === bn || pNorm.startsWith(bn + '/')) { found = { ws: norm(b), path: norm(rel).replace(/^\/+/, '').slice(bn.length + 1) }; break; }
      }
      if (!found) continue; // путь вне известных рабочих папок
      workspace = found.ws;
      rel = found.path;
    }
    if (!rel || rel.includes('..')) continue;
    if (!/\.(png|jpe?g|webp|gif|bmp)$/i.test(rel)) continue;
    if (!workspace) workspace = String(state.sessionWorkspace || state.status?.settings?.workspace || state.status?.settings?.appRoot || '').trim();
    out.push({
      path: rel, workspace,
      title: String(s.title || rel.split('/').pop() || 'Скриншот').trim().slice(0, 140),
      width: Math.max(0, Number(s.width) || 0), height: Math.max(0, Number(s.height) || 0),
    });
    if (out.length >= 6) break;
  }
  return out;
}

/** Превью скриншотов под результатом инструмента; клик открывает файл во встроенной панели браузера. */
function buildScreenshotPreviews(screenshots) {
  const shots = normalizeScreenshotList(screenshots);
  if (!shots.length) return null;
  const box = document.createElement('div');
  box.className = 'tool-shots';
  for (const s of shots) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tool-shot';
    btn.title = 'Открыть в браузере: ' + s.title;
    const img = document.createElement('img');
    img.loading = 'lazy';
    img.alt = s.title;
    img.src = previewUrlForPath(s.path, s.workspace);
    img.addEventListener('error', () => btn.classList.add('broken'));
    const cap = document.createElement('span');
    cap.className = 'tool-shot-cap';
    cap.textContent = `${s.title} · открыть в браузере`;
    btn.append(img, cap);
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (DOCK_MODE && document.body.classList.contains('dock-collapsed')) {
        try { setDockCollapsed(false); } catch { /* */ }
      }
      openBrowserPanel({ type: 'file', path: s.path, workspace: s.workspace || '', title: s.title || 'Скриншот' });
    });
    box.appendChild(btn);
  }
  return box;
}

/**
 * Подготовить сообщения истории к рендеру: подряд идущие assistant-сегменты одного
 * хода агента (до следующего сообщения пользователя/служебного сообщения) схлопываются
 * в один турн — один сгруппированный фид «Работа агента» вместо сотен карточек подряд.
 */
function buildHistoryItems(messages) {
  const src = (Array.isArray(messages) ? messages : []).filter((m) => m && !m.hidden && (m.role === 'user' || m.role === 'assistant'));
  const items = [];
  let turn = null;
  const botKeyOf = (m) => [m.botId || '', m.botName || '', m.botRound || '', m.botRounds || ''].join('|');
  const isSpecial = (m) => !!(m.curator || m.cron || m.background);
  const flush = () => {
    if (!turn) return;
    const msgs = turn.msgs;
    turn = null;
    if (msgs.length === 1) { items.push(msgs[0]); return; }
    const reasonings = [];
    const toolCalls = [];
    const contents = [];
    let lastMid = '';
    let metricsMsg = null;
    for (const m of msgs) {
      if (m.reasoning) reasonings.push(String(m.reasoning));
      if (Array.isArray(m.toolCalls)) for (const tc of m.toolCalls) if (tc) toolCalls.push(tc);
      if (m.content) contents.push(String(m.content));
      if (m.mid) lastMid = m.mid;
      if (m.metrics && typeof m.metrics === 'object') metricsMsg = m;
    }
    const first = msgs[0], last = msgs[msgs.length - 1];
    const out = { role: 'assistant', content: contents.join('\n\n'), mid: lastMid };
    if (reasonings.length) out.reasoningBlocks = reasonings;
    if (toolCalls.length) out.toolCalls = toolCalls;
    const metricSrc = metricsMsg || last;
    for (const k of ['metrics', 'usage', 'steps', 'modelId', 'ts']) if (metricSrc[k] !== undefined) out[k] = metricSrc[k];
    for (const k of ['botId', 'botName', 'botColor', 'botIcon', 'botRound', 'botRounds']) if (first[k] !== undefined) out[k] = first[k];
    items.push(out);
  };
  for (const m of src) {
    if (m.role !== 'assistant') { flush(); items.push(m); continue; }
    if (isSpecial(m)) { flush(); items.push(m); continue; }
    const key = botKeyOf(m);
    if (!turn || turn.botKey !== key) { flush(); turn = { botKey: key, msgs: [] }; }
    turn.msgs.push(m);
  }
  flush();
  return items;
}

function addAssistantFromHistory(m) {
  if (m && m.curator) { addCuratorMessage(m); return; }
  const inner = ensureInner();
  const root = document.createElement('div');
  const isCron = !!m.cron;
  const isBg = !!m.background;
  root.className = 'msg assistant' + (isCron ? ' cron-msg' : '') + (isBg ? ' background-msg' : '');
  if (m.mid) root.dataset.mid = m.mid;
  const av = document.createElement('div');
  av.className = 'avatar';
  av.innerHTML = icon(isCron ? 'clock' : isBg ? 'terminal' : 'zap', 16, 2);
  const body = document.createElement('div'); body.className = 'msg-body';
  root.append(av, body);
  if (m.botName) {
    applyBotIdentity(
      { root, body },
      { id: m.botId || '', name: m.botName, color: m.botColor, icon: m.botIcon },
      m.botRound || 1, m.botRounds || 1,
    );
  }
  if (isCron) {
    body.appendChild(makeCronChip({
      jobName: m.cron.name, schedule: m.cron.schedule, ok: m.cron.ok, type: m.cron.type,
    }));
  }
  if (isBg) body.appendChild(makeBackgroundChip(m.background));

  const histTools = Array.isArray(m.toolCalls) ? m.toolCalls : [];
  const histReasonings = Array.isArray(m.reasoningBlocks) ? m.reasoningBlocks.filter(Boolean) : (m.reasoning ? [m.reasoning] : []);
  if (histReasonings.length || histTools.length) {
    const wg = makeAgentWorkGroup(body, { live: false });
    body.appendChild(wg.el);
    for (const reasoningText of histReasonings) {
      const r = document.createElement('div');
      r.className = 'reasoning collapsed';
      r.innerHTML = `<div class="reasoning-head">${icon('sparkles', 14)}<span class="r-title">Размышление</span><span class="chev">${icon('chevron', 12, 2)}</span></div><div class="reasoning-body"></div>`;
      r.querySelector('.reasoning-body').textContent = reasoningText;
      r.querySelector('.reasoning-head').addEventListener('click', () => r.classList.toggle('collapsed'));
      wg.body.appendChild(r);
      wg.reasoning += 1;
    }
    for (const tc of histTools) {
      const card = document.createElement('div');
      card.className = 'tool-card' + (tc.ok ? '' : ' error');
      card.innerHTML =
        `<div class="tool-head">
           ${toolIconHtml(tc.name)}
           <span class="tool-name">${escapeHtml(tc.name)}</span>
           ${toolChangeSummaryHtml(tc.change)}
           <span class="tool-state ${tc.ok ? 'ok' : 'bad'}">${tc.ok ? icon('check', 13, 2.4) + ' ' + (tc.ms || 0) + ' мс' : icon('xmark', 13, 2.4) + ' ошибка'}</span>
         </div>
         <div class="tool-body">${toolChangeHtml(tc.change)}<div><div class="tool-label">Результат (сокращённо)</div><pre class="${tc.ok ? '' : 'err'}">${escapeHtml(tc.resultPreview || '')}</pre></div></div>`;
      if (tc.ok && Array.isArray(tc.screenshots) && tc.screenshots.length) {
        const shots = buildScreenshotPreviews(tc.screenshots);
        if (shots) {
          card.classList.add('expanded');
          const tb = card.querySelector('.tool-body');
          if (tb) tb.insertBefore(shots, tb.firstChild);
        }
      }
      card.querySelector('.tool-head').addEventListener('click', () => card.classList.toggle('expanded'));
      wg.body.appendChild(card);
      wg.tools += 1;
      if (!tc.ok) wg.errors += 1;
      wg.toolMs += Math.max(0, Number(tc.ms) || 0);
    }
    wg.refresh();
  }
  if (m.content) {
    const d = document.createElement('div');
    d.className = 'md';
    d.innerHTML = renderMarkdown(m.content);
    body.appendChild(d);
    body.appendChild(makeSpeakButton(m.content));
  }
  const usageLine = historyUsageLine(m);
  if (usageLine) {
    const d = document.createElement('div');
    d.className = 'msg-usage';
    d.textContent = usageLine;
    body.appendChild(d);
  }
  body.appendChild(makeMessageActions({ text: m.content || '', role: 'assistant', getMid: () => root.dataset.mid }));
  inner.appendChild(root);
}

/* ---------- Вложения ---------- */
const TEXT_EXT = ['txt', 'md', 'tsv', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'json', 'csv', 'log', 'css', 'scss', 'html', 'xml', 'yml', 'yaml', 'py', 'ini', 'toml', 'env', 'sh', 'bat', 'ps1', 'sql', 'java', 'c', 'cpp', 'h', 'hpp', 'cs', 'go', 'rs', 'php', 'rb', 'lua', 'svg'];
const IMG_EXT = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'];
const ATT_MIME_BY_EXT = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp',
  svg: 'image/svg+xml', pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', json: 'application/json', zip: 'application/zip',
};
const ATT_EXT_BY_MIME = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/bmp': 'bmp', 'image/svg+xml': 'svg',
  'application/pdf': 'pdf', 'text/plain': 'txt', 'text/markdown': 'md', 'application/json': 'json', 'application/zip': 'zip',
};
let pendingAttachments = [];
let attachCounter = 0;

function fileExtOf(name, type) {
  const s = String(name || '');
  const dot = s.lastIndexOf('.');
  const ext = dot > 0 ? s.slice(dot + 1).toLowerCase() : '';
  if (ext && /^[a-z0-9]{1,8}$/.test(ext)) return ext;
  return ATT_EXT_BY_MIME[String(type || '').toLowerCase()] || '';
}

function isImageAttachment(name, type) {
  return /^image\//i.test(String(type || '')) || IMG_EXT.includes(fileExtOf(name, type));
}

function attachmentStamp() {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

/** Имя для вставленного из буфера файла: сохраняем настоящее имя, для безликого «image.png»/скриншота — своё. */
function normalizeAttachmentFile(f, source = '') {
  if (!f) return f;
  let name = String(f.name || '').trim();
  const type = String(f.type || '');
  const generic = !name || /^image\.(png|jpe?g|webp|gif|bmp)$/i.test(name);
  if (!name || (source === 'clipboard' && generic)) {
    const ext = fileExtOf(name, type) || 'bin';
    name = `${source === 'clipboard' ? 'clipboard' : 'file'}-${attachmentStamp()}.${ext}`;
  }
  if (name === (f.name || '')) return f;
  try {
    return new File([f], name, { type: type || ATT_MIME_BY_EXT[fileExtOf(name, type)] || 'application/octet-stream', lastModified: f.lastModified || Date.now() });
  } catch { return f; }
}

function dataBase64ToFile(name, type, b64) {
  const bin = atob(String(b64 || ''));
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return new File([arr], String(name || ''), { type: String(type || 'application/octet-stream') });
}

function renderTray() {
  const tray = $('#attachTray');
  if (!tray) return;
  tray.innerHTML = '';
  if (!pendingAttachments.length) { tray.classList.add('hidden'); return; }
  tray.classList.remove('hidden');
  for (const a of pendingAttachments) {
    const item = document.createElement('div');
    item.className = 'attach-item' + (a.previewUrl ? ' has-thumb' : '');
    item.dataset.uid = String(a.uid);
    const prev = document.createElement('div');
    prev.className = 'attach-prev';
    if (a.previewUrl) {
      const img = document.createElement('img');
      img.className = 'attach-thumb-sm';
      img.src = a.previewUrl;
      img.alt = a.name || 'изображение';
      prev.appendChild(img);
    } else {
      const ext = fileExtOf(a.name, a.file && a.file.type).toUpperCase().slice(0, 5);
      prev.innerHTML = ext ? `<span class="attach-ext">${escapeHtml(ext)}</span>` : icon('paperclip', 18);
    }
    const body = document.createElement('div');
    body.className = 'attach-item-body';
    const top = document.createElement('div');
    top.className = 'attach-item-top';
    const nm = document.createElement('span');
    nm.className = 'ac-name';
    nm.textContent = a.name;
    nm.title = a.name;
    const sz = document.createElement('em');
    sz.textContent = fmtSize(a.size);
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'ac-x';
    x.title = 'Убрать';
    x.setAttribute('aria-label', 'Убрать вложение ' + a.name);
    x.innerHTML = icon('xmark', 10, 2.4);
    x.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (a.previewUrl) { try { URL.revokeObjectURL(a.previewUrl); } catch { /* */ } }
      pendingAttachments = pendingAttachments.filter((p) => p.uid !== a.uid);
      renderTray();
    });
    top.append(nm, sz, x);
    const desc = document.createElement('input');
    desc.type = 'text';
    desc.className = 'attach-desc';
    desc.maxLength = 1000;
    desc.autocomplete = 'off';
    desc.spellcheck = false;
    desc.placeholder = 'Описание вложения (необязательно)';
    desc.value = a.desc || '';
    desc.setAttribute('aria-label', 'Описание вложения ' + a.name);
    desc.addEventListener('input', () => { a.desc = desc.value; });
    desc.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        e.stopPropagation();
        submitComposer('');
      } else if (e.key === 'Escape') {
        desc.blur();
      }
    });
    body.append(top, desc);
    item.append(prev, body);
    tray.appendChild(item);
  }
}

async function pickFiles(fileList, source = 'picker') {
  let added = 0;
  for (let f of Array.from(fileList || [])) {
    if (pendingAttachments.length >= 5) { toast('Максимум 5 вложений', true); break; }
    if (!f) continue;
    f = normalizeAttachmentFile(f, source);
    const fname = f.name || 'файл';
    if (f.size > 10 * 1024 * 1024) { toast(`Файл ${fname} больше 10 МБ`, true); continue; }
    let text;
    const ext = fileExtOf(fname, f.type);
    if (TEXT_EXT.includes(ext) && f.size <= 100 * 1024) {
      try { text = (await f.text()).slice(0, 50000); } catch { /* бинарный или недоступен */ }
    }
    const isImg = isImageAttachment(fname, f.type);
    let previewUrl = '';
    if (isImg) { try { previewUrl = URL.createObjectURL(f); } catch { previewUrl = ''; } }
    pendingAttachments.push({ uid: ++attachCounter, file: f, name: fname, size: f.size, text, previewUrl, desc: '' });
    added++;
  }
  if (added) renderTray();
  return added;
}

/* ---------- Вставка из буфера обмена и drag&drop файлов ---------- */
function clipboardEventFiles(e) {
  const dt = e && (e.clipboardData || window.clipboardData);
  if (!dt) return [];
  const out = [];
  try {
    if (dt.files && dt.files.length) for (const f of dt.files) out.push(f);
    if (!out.length && dt.items) {
      for (const it of dt.items) {
        if (it && it.kind === 'file') {
          const f = it.getAsFile();
          if (f) out.push(f);
        }
      }
    }
  } catch { /* */ }
  return out;
}

function clipboardEventTypes(e) {
  const dt = e && (e.clipboardData || window.clipboardData);
  if (!dt) return [];
  try { return Array.from(dt.types || []).map((t) => String(t).toLowerCase()); } catch { return []; }
}

function canPasteToChat(e) {
  if (state.subagentViewId || hasOpenModal()) return false;
  const target = e && e.target && e.target.nodeType === 1 ? e.target : null;
  if (target && target.closest && target.closest('.modal-backdrop, .browser-dock, .sidebar, .queue-panel, .subagent-view')) return false;
  const ae = document.activeElement;
  if (ae && ae.closest && ae.closest('.modal-backdrop, .browser-dock, .sidebar, .queue-panel, .subagent-view')) return false;
  return true;
}

function insertPlainTextFallback(target, text) {
  if (!text || !target) return;
  if (target === inputEl || target === $('#input')) {
    const v = String(target.value || '');
    const s = typeof target.selectionStart === 'number' ? target.selectionStart : v.length;
    const e = typeof target.selectionEnd === 'number' ? target.selectionEnd : s;
    target.value = v.slice(0, s) + text + v.slice(e);
    try { target.setSelectionRange(s + text.length, s + text.length); } catch { /* */ }
    try { autoGrowInput(); } catch { /* */ }
    try { onComposerInputForSlash(); } catch { /* */ }
  } else if ((target.tagName === 'TEXTAREA' || target.tagName === 'INPUT') && typeof target.setRangeText === 'function') {
    const s = typeof target.selectionStart === 'number' ? target.selectionStart : String(target.value || '').length;
    const e = typeof target.selectionEnd === 'number' ? target.selectionEnd : s;
    target.setRangeText(text, s, e, 'end');
    try { target.dispatchEvent(new Event('input', { bubbles: true })); } catch { /* */ }
  }
}

async function attachFromNativeClipboard() {
  if (!IS_ELECTRON || !window.ferstAPI || typeof window.ferstAPI.readClipboardFiles !== 'function') return false;
  let res = null;
  try { res = await window.ferstAPI.readClipboardFiles(); } catch (e) { res = { files: [], errors: [e.message || String(e)] }; }
  const errors = res && Array.isArray(res.errors) ? res.errors : [];
  if (errors.length) toast(errors[0], true);
  const rawFiles = res && Array.isArray(res.files) ? res.files : [];
  const files = [];
  for (const f of rawFiles) {
    try { files.push(dataBase64ToFile(f.name || '', f.type || '', f.dataBase64 || '')); } catch { /* */ }
  }
  if (!files.length) return false;
  const n = await pickFiles(files, 'clipboard');
  if (n && DOCK_MODE && document.body.classList.contains('dock-collapsed')) setDockCollapsed(false);
  return n > 0;
}

async function handlePaste(e) {
  if (!canPasteToChat(e)) return;
  const files = clipboardEventFiles(e);
  if (files.length) {
    e.preventDefault();
    const n = await pickFiles(files, 'clipboard');
    if (n && DOCK_MODE && document.body.classList.contains('dock-collapsed')) setDockCollapsed(false);
    return;
  }
  if (!IS_ELECTRON || !window.ferstAPI || typeof window.ferstAPI.readClipboardFiles !== 'function') return;
  const types = clipboardEventTypes(e);
  const hasText = types.includes('text/plain') || types.includes('text/html');
  const fileLike = types.includes('files') || types.some((t) => t.startsWith('image/') || t === 'text/uri-list');
  // Обычный текст/HTML без признаков файла не перехватываем — пусть вставится штатно.
  if (hasText && !fileLike) return;
  // Типы не пришли (редкий случай): пробуем системный буфер, не блокируя стандартную вставку текста.
  if (!types.length) { attachFromNativeClipboard().catch(() => {}); return; }
  e.preventDefault();
  let fallbackText = '';
  if (hasText) { try { fallbackText = e.clipboardData.getData('text/plain') || ''; } catch { /* */ } }
  const attached = await attachFromNativeClipboard();
  if (!attached) {
    // Если в буфере всё же оказался текст (например, картинка + подпись, которую не удалось прочитать) — вставляем его вручную.
    if (!fallbackText) { try { fallbackText = e.clipboardData ? e.clipboardData.getData('text/plain') : ''; } catch { /* */ } }
    if (fallbackText) insertPlainTextFallback(e.target, fallbackText);
  }
}

function initFileDropTargets() {
  const main = document.querySelector('.main');
  if (!main || main.dataset.fileDropBound === '1') return;
  main.dataset.fileDropBound = '1';
  const hasFiles = (e) => {
    try { return Array.from((e.dataTransfer && e.dataTransfer.types) || []).includes('Files'); } catch { return false; }
  };
  const allowed = (e) => hasFiles(e) && !isTreePathDrag(e) && !state.subagentViewId && !hasOpenModal();
  const setDropUi = (on) => {
    main.classList.toggle('file-drop-active', on);
    const hint = $('#fileDropHint');
    if (hint) hint.classList.toggle('hidden', !on);
  };
  main.addEventListener('dragenter', (e) => {
    if (!allowed(e)) return;
    e.preventDefault();
    setDropUi(true);
  });
  main.addEventListener('dragover', (e) => {
    if (!allowed(e)) return;
    e.preventDefault();
    try { e.dataTransfer.dropEffect = 'copy'; } catch { /* */ }
    setDropUi(true);
  });
  main.addEventListener('dragleave', (e) => {
    if (!hasFiles(e)) return;
    if (e.relatedTarget && main.contains(e.relatedTarget)) return;
    setDropUi(false);
  });
  main.addEventListener('drop', async (e) => {
    if (isTreePathDrag(e)) return;
    const files = e.dataTransfer && e.dataTransfer.files ? Array.from(e.dataTransfer.files) : [];
    if (!files.length) { setDropUi(false); return; }
    if (state.subagentViewId || hasOpenModal()) return;
    e.preventDefault();
    e.stopPropagation();
    setDropUi(false);
    const n = await pickFiles(files, 'drop');
    if (n && DOCK_MODE && document.body.classList.contains('dock-collapsed')) setDockCollapsed(false);
  });
  document.addEventListener('dragover', (e) => {
    if (hasFiles(e) && !isTreePathDrag(e)) e.preventDefault();
  });
  document.addEventListener('drop', (e) => {
    if (hasFiles(e) && !isTreePathDrag(e)) e.preventDefault();
  });
  document.addEventListener('dragend', () => setDropUi(false));
  document.addEventListener('drop', () => setDropUi(false), true);
}

async function uploadAttachment(a) {
  const r = await fetch('/api/attachments', {
    method: 'POST',
    headers: { 'X-Filename': encodeURIComponent(a.name), 'Content-Type': 'application/octet-stream' },
    body: a.file,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.ok) throw new Error(j.error || 'HTTP ' + r.status);
  return j;
}

/* ---------- Скриншот выделенной области экрана → в чат ---------- */
/** Встроенный оверлей выделения области по готовому изображению (веб-версия / getDisplayMedia). Возвращает {x,y,w,h} в пикселях исходного изображения или null. */
function pickRegionOnImage(dataUrl) {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'region-overlay';
    const img = document.createElement('img');
    img.className = 'region-shot';
    img.src = dataUrl;
    img.draggable = false;
    const box = document.createElement('div');
    box.className = 'region-box hidden';
    const dim = document.createElement('div');
    dim.className = 'region-dim';
    const hint = document.createElement('div');
    hint.className = 'region-hint';
    hint.textContent = 'Выдели область мышью · Esc или правая кнопка — отмена';
    overlay.append(dim, img, box, hint);
    document.body.appendChild(overlay);
    let start = null, rect = null, done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      document.removeEventListener('keydown', onKey, true);
      overlay.remove();
      resolve(result);
    };
    const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); finish(null); } };
    const calc = (e) => {
      const r = img.getBoundingClientRect();
      const x = Math.min(Math.max(e.clientX, r.left), r.right);
      const y = Math.min(Math.max(e.clientY, r.top), r.bottom);
      return { x, y, r };
    };
    overlay.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      const p = calc(e);
      start = { x: p.x, y: p.y };
      rect = { x: p.x, y: p.y, w: 0, h: 0 };
      hint.classList.add('hidden');
      e.preventDefault();
    });
    overlay.addEventListener('mousemove', (e) => {
      if (!start) return;
      const p = calc(e);
      const x = Math.min(start.x, p.x), y = Math.min(start.y, p.y);
      const w = Math.abs(p.x - start.x), h = Math.abs(p.y - start.y);
      rect = { x, y, w, h };
      box.classList.remove('hidden');
      box.style.left = x + 'px'; box.style.top = y + 'px'; box.style.width = w + 'px'; box.style.height = h + 'px';
    });
    overlay.addEventListener('mouseup', (e) => {
      if (!start || e.button !== 0) return;
      start = null;
      if (!rect || rect.w < 5 || rect.h < 5) { box.classList.add('hidden'); hint.classList.remove('hidden'); rect = null; return; }
      const r = img.getBoundingClientRect();
      const scX = img.naturalWidth / Math.max(1, r.width);
      const scY = img.naturalHeight / Math.max(1, r.height);
      finish({ x: rect.x * scX, y: rect.y * scY, w: rect.w * scX, h: rect.h * scY });
    });
    overlay.addEventListener('contextmenu', (e) => { e.preventDefault(); finish(null); });
    document.addEventListener('keydown', onKey, true);
  });
}

async function attachScreenshotDataUrl(dataUrl) {
  if (!dataUrl || !/^data:image\/png;base64,/i.test(String(dataUrl))) throw new Error('Некорректные данные изображения');
  if (pendingAttachments.length >= 5) { toast('Максимум 5 вложений', true); return; }
  const blob = await (await fetch(dataUrl)).blob();
  if (blob.size > 10 * 1024 * 1024) throw new Error('Скриншот больше 10 МБ — выдели область поменьше');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const file = new File([blob], `screenshot-${stamp}.png`, { type: 'image/png' });
  const att = { uid: ++attachCounter, file, name: file.name, size: file.size, text: undefined, previewUrl: URL.createObjectURL(file), desc: '' };
  /* Скриншот НЕ отправляется сразу: он прикрепляется к сообщению (как вставленная картинка),
     чтобы пользователь мог добавить описание/вопрос или отправить его отдельно. */
  pendingAttachments.push(att);
  if (DOCK_MODE && document.body.classList.contains('dock-collapsed')) setDockCollapsed(false);
  renderTray();
  toast('Скриншот прикреплён — добавь описание или отправь сообщение');
}

async function captureScreenshotRegion() {
  if (state.capturing) return;
  // Electron: полноэкранный оверлей поверх рабочего стола (снимок делает main-процесс)
  if (IS_ELECTRON && window.ferstAPI && typeof window.ferstAPI.captureRegion === 'function') {
    state.capturing = true;
    try {
      const res = await window.ferstAPI.captureRegion();
      if (!res || res.cancelled) return;
      if (!res.ok) throw new Error(res.error || 'Не удалось захватить экран');
      await attachScreenshotDataUrl(res.dataUrl);
    } catch (e) { toast('Скриншот области: ' + (e.message || e), true); }
    finally { state.capturing = false; }
    return;
  }
  // Веб-версия: getDisplayMedia → кадр → выделение области в оверлее → отправка
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
    toast('Захват экрана не поддерживается этим браузером — используй приложение Electron или прикрепи скриншот файлом', true);
    return;
  }
  let stream = null;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 5 }, audio: false });
    const track = stream.getVideoTracks()[0];
    const video = document.createElement('video');
    video.srcObject = stream; video.muted = true; video.playsInline = true;
    await new Promise((res, rej) => { video.onloadedmetadata = () => res(); video.onerror = () => rej(new Error('Не удалось прочитать поток экрана')); });
    await video.play().catch(() => {});
    for (let i = 0; i < 30 && !video.videoWidth; i++) await new Promise((r) => setTimeout(r, 50));
    const vw = video.videoWidth, vh = video.videoHeight;
    if (!vw || !vh) throw new Error('Не удалось получить кадр экрана');
    const canvas = document.createElement('canvas'); canvas.width = vw; canvas.height = vh;
    canvas.getContext('2d').drawImage(video, 0, 0, vw, vh);
    try { track.stop(); } catch { /* */ }
    stream = null;
    const rect = await pickRegionOnImage(canvas.toDataURL('image/png'));
    if (!rect) return;
    const w = Math.max(1, Math.round(rect.w)), h = Math.max(1, Math.round(rect.h));
    const out = document.createElement('canvas'); out.width = w; out.height = h;
    out.getContext('2d').drawImage(canvas, Math.round(rect.x), Math.round(rect.y), w, h, 0, 0, w, h);
    await attachScreenshotDataUrl(out.toDataURL('image/png'));
  } catch (e) {
    if (e && (e.name === 'NotAllowedError' || e.name === 'AbortError')) return; // пользователь отменил выбор источника
    toast('Скриншот области: ' + (e.message || e), true);
  } finally {
    if (stream) { try { stream.getTracks().forEach((t) => t.stop()); } catch { /* */ } }
  }
}

async function handleSubmit() {
  return submitComposer('');
}

/** Отправка из композера. autoCaption — подпись по умолчанию для вложений без текста (напр. скриншот области). */
async function submitComposer(autoCaption = '') {
  const text = inputEl.value.trim();
  const atts = pendingAttachments.slice();
  if (!text && !atts.length) return;

  inputEl.value = '';
  inputEl.style.height = 'auto';
  // После отправки снимаем фокус с поля ввода чата (пользователь сам вернёт его кликом при необходимости)
  try { if (document.activeElement === inputEl) inputEl.blur(); } catch { /* */ }
  pendingAttachments = [];
  renderTray();
  // превью вложений освобождаем чуть позже, чтобы браузер не ругался на уже отозванный blob-URL
  for (const a of atts) { if (a.previewUrl) { setTimeout(() => { try { URL.revokeObjectURL(a.previewUrl); } catch { /* */ } }, 2000); } }

  let attachmentsMeta = [];
  if (atts.length) {
    for (const a of atts) {
      try {
        const up = await uploadAttachment(a);
        const meta = { name: up.name, path: up.path, size: up.size, text: a.text || undefined };
        const desc = String(a.desc || '').trim().slice(0, 1000);
        if (desc) meta.description = desc;
        attachmentsMeta.push(meta);
      } catch (e) {
        toast(`Не удалось загрузить ${a.name}: ${e.message}`, true);
      }
    }
    if (!attachmentsMeta.length) return;
  }
  const finalText = text || autoCaption || (attachmentsMeta.length ? 'Осмотри прикреплённые файлы.' : '');
  // Слэш-команда (/name args): если команда известна — выполняем её (локально / через API / разворачиваем в промпт)
  if (text.startsWith('/')) {
    const slash = parseSlashInput(text);
    const slashCmd = slash ? findSlashCommand(slash.name) : null;
    if (slashCmd) {
      await executeSlashCommand(slashCmd, slash.args, { rawText: text, attachments: attachmentsMeta });
      return;
    }
  }
  // Самовосстановление: если индикатор «работает» завис без активного прогона этой сессии —
  // сбрасываем его, чтобы поле ввода снова отправляло сообщения напрямую, а не копило их в очереди.
  const curQueueSid = state.sessionId || null;
  if (state.streaming && !currentActiveRun() && !isQueueDispatchingFor(curQueueSid)) {
    state.streaming = false;
    setStreaming(false);
  }
  if (currentActiveRun() || state.streaming || isQueueDispatchingFor(curQueueSid) || isServerSessionRunning(curQueueSid)) {
    // В этой сессии уже идёт ход (или как раз стартует следующий из её очереди, в т.ч. фоновая задача сервера) —
    // сообщение встаёт в её очередь. Другие сессии могут работать параллельно.
    await enqueueMessage(finalText, attachmentsMeta, text || autoCaption || '');
    return;
  }
  await sendMessage(finalText, attachmentsMeta);
}

/* ---------- Отправка и стриминг ---------- */
function handleEvent(ev, run) {
  const visible = !run || run === viewRun;
  const uiNow = run ? run.ui : null;
  const nextAssistant = (extra = {}) => {
    if (run) return createRunAssistantMessage(run, extra);
    return createAssistantMessage(extra);
  };
  switch (ev.type) {
    case 'meta': {
      if (!run) break;
      if (ev.userMid && run.userMsgEl) run.userMsgEl.dataset.mid = ev.userMid;
      run.title = ev.title || run.title || 'Чат';
      if ('workspace' in ev) run.workspace = ev.workspace || null;
      if ('botIds' in ev || 'botId' in ev) {
        run.currentBotIds = Array.isArray(ev.botIds)
          ? ev.botIds.map(String).filter(Boolean)
          : (ev.botId ? [String(ev.botId)] : []);
      }
      if ('goal' in ev) run.goal = ev.goal || null;
      if ('plan' in ev) run.plan = ev.plan || null;
      if ('todos' in ev) {
        run.todos = Array.isArray(ev.todos) ? ev.todos.map((t) => ({ id: t.id, text: String(t.text || ''), done: !!t.done })) : [];
      }
      const draftBecameReal = run.isDraft && !run.metaDone && !!ev.sessionId;
      if (draftBecameReal) {
        run.metaDone = true;
        if (!run.sessionId) run.sessionId = String(ev.sessionId);
        if (draftRun === run) draftRun = null;
      }
      if (visible) {
        const prevSessionId = state.sessionId;
        state.sessionId = ev.sessionId || state.sessionId;
        if (ev.userMid && state.activeUserMsgEl) state.activeUserMsgEl.dataset.mid = ev.userMid;
        if (!prevSessionId && ev.sessionId) reassignQueueSession(null, ev.sessionId);
        if (prevSessionId !== ev.sessionId && ev.sessionId) {
          state.sessionUsage = null;
          refreshSessionUsage(true);
        }
        $('#chatTitle').textContent = ev.title || 'Чат';
        if ('workspace' in ev) { state.sessionWorkspace = run.workspace; applySessionWorkspaceUi(); }
        if (prevSessionId !== ev.sessionId && ev.sessionId) {
          // Первое сообщение в новом чате: браузер черновика переезжает в созданную сессию
          if (!prevSessionId) promoteBrowserSession(ev.sessionId);
          else switchBrowserSession(browserKeyForSession(ev.sessionId));
        }
        if ('botIds' in ev || 'botId' in ev) {
          state.currentBotIds = run.currentBotIds.slice();
          const s = state.sessions.find((x) => x.id === ev.sessionId);
          if (s) { s.botIds = run.currentBotIds.slice(); s.botId = run.currentBotIds[0] || null; }
          updateBotUi();
        }
        if (prevSessionId !== ev.sessionId) {
          renderQueue(); updateSubagentFab(); renderSessions();
          if (!prevSessionId && ev.sessionId) {
            // новая сессия уже сохранена сервером в начале хода — подтягиваем её в список с индикатором работы
            try { refreshSessions(); } catch { /* */ }
          }
        }
        if ('goal' in ev) { state.goal = run.goal; renderGoalBar(); }
        if ('plan' in ev) { state.plan = run.plan; renderPlanBar(); }
        if ('todos' in ev) { state.todos = run.todos.map((t) => ({ ...t })); renderTodoBar(); }
      } else if (draftBecameReal) {
        // Черновик создал сессию в фоне: переносим его очередь и показываем сессию в списке
        reassignQueueSession(null, ev.sessionId);
        try { refreshSessions(); } catch { /* */ }
      }
      break;
    }
    case 'bot_turn': {
      const bot = ev.bot || null;
      if (bot) {
        const round = Number(ev.round) || 1;
        const rounds = Number(ev.rounds) || 1;
        if (uiNow && assistantUiBlank(uiNow)) {
          // Первый бот хода переиспользует уже созданный пустой контейнер (в нём могли быть чипы памяти)
          applyBotIdentity(uiNow, bot, round, rounds);
        } else {
          if (uiNow) { try { uiNow.finalize(); } catch { /* */ } }
          resetLiveTurn(run || null);
          const next = nextAssistant({ bot, round, rounds });
          next.showTyping();
          if (run) run.ui = next;
          if (visible) state.activeUi = next;
          return next;
        }
      }
      break;
    }
    case 'memory': if (uiNow) uiNow.onMemory(ev.results); break;
    case 'library': if (uiNow) uiNow.onLibrary(ev.results); break;
    case 'question': if (uiNow) uiNow.onQuestion(ev); break;
    case 'approval': if (uiNow) uiNow.onApproval(ev); break;
    case 'background_done':
      if (ev.event && markBgDelivered(ev.event) && uiNow) uiNow.onBackground(ev.event, ev.message);
      break;
    case 'skills': if (uiNow) uiNow.onSkills(ev.results); break;
    case 'model_start':
      // Новый вызов модели (после инструментов или в начале хода) — начинаем новый live-замер скорости
      startLiveModelCall(ev, run || null);
      break;
    case 'model_usage':
      // Точные метрики завершённого вызова модели от сервера (токены, контекст, скорость)
      applyModelUsageMetrics(ev, run || null);
      break;
    case 'reasoning':
      trackLiveModelDelta(ev.text, run || null);
      if (uiNow) uiNow.onReasoning(ev.text);
      break;
    case 'content':
      trackLiveModelDelta(ev.text, run || null);
      if (uiNow) uiNow.onContent(ev.text);
      break;
    case 'tool_call':
      closeLiveCall(run || null);
      if (uiNow) uiNow.onToolCall(ev);
      if (visible) scheduleLiveStatsUpdate();
      break;
    case 'tool_result':
      if (uiNow) uiNow.onToolResult(ev);
      if (visible && gitUiState.timer && /^(git_|write_file|edit_file|multi_edit|delete_file|move_file|multi_edit)/.test(ev.name || '')) {
        gitUiState.lastFetchAt = 0;
        loadGitOverview(true, false);
      }
      if (visible) scheduleLiveStatsUpdate();
      break;
    case 'compress': {
      const st = run || state;
      if (st.liveTurn) { st.liveTurn.lastContext = null; st.liveTurn.contextFloor = 0; }
      st.liveContextFloor = 0;
      st.liveContextExact = false;
      st.liveContextAt = 0;
      if (run) mirrorRunLive(run);
      if (visible) {
        state.contextUsed = 0;
        state.contextSource = 'estimate';
      }
      if (uiNow) uiNow.onCompress(ev);
      if (visible) scheduleLiveStatsUpdate();
      break;
    }
    case 'note': if (uiNow) uiNow.showNote(ev.text); break;
    case 'todos': {
      const list = Array.isArray(ev.todos) ? ev.todos.map((t) => ({ id: t.id, text: String(t.text || ''), done: !!t.done })) : [];
      if (run) run.todos = list;
      if (visible) { state.todos = list.map((t) => ({ ...t })); renderTodoBar(); }
      break;
    }
    case 'goal_state':
      if ('goal' in ev) {
        if (run) run.goal = ev.goal || null;
        if (visible) { state.goal = ev.goal || null; renderGoalBar(); }
      }
      break;
    case 'goal_judge': {
      if (ev.goal) {
        if (run) run.goal = ev.goal;
        if (visible) { state.goal = ev.goal; renderGoalBar(); }
      }
      const jd = ev.goal && ev.goal.lastJudge;
      if (uiNow && jd) {
        uiNow.showNote(jd.done
          ? `🎯 Судья цели: цель достигнута${jd.reason ? ' — ' + jd.reason : ''}`
          : `🎯 Судья цели: ещё не достигнута${jd.progress ? ' · ' + jd.progress : ''}${jd.nextStep ? ' · далее: ' + jd.nextStep : ''}`);
      }
      break;
    }
    case 'goal_continue': {
      if (ev.goal) {
        if (run) run.goal = ev.goal;
        if (visible) { state.goal = ev.goal; renderGoalBar(); }
      }
      if (uiNow) { try { uiNow.finalize(); } catch { /* */ } }
      resetLiveTurn(run || null);
      const next = nextAssistant();
      next.showTyping();
      next.showNote(`🎯 Цель, ход ${ev.turn}/${ev.maxTurns}${ev.judge && ev.judge.nextStep ? ': ' + ev.judge.nextStep : ''}${ev.judge && ev.judge.progress ? ' · ' + ev.judge.progress : ''}`);
      if (run) run.ui = next;
      if (visible) state.activeUi = next;
      return next;
    }
    case 'plan_state':
      if ('plan' in ev) {
        if (run) run.plan = ev.plan || null;
        if (visible) { state.plan = ev.plan || null; renderPlanBar(); }
      }
      break;
    case 'steer':
      // /steer — такое же сообщение пользователя в истории, как и обычное: показываем его сразу и сохраняем в сессии
      try { addUserMessage(String(ev.text || ''), [], true, '', run ? run.inner : null); } catch { /* */ }
      if (uiNow) uiNow.showNote(`📌 Направление учтено: ${ev.text || ''}`);
      break;
    case 'curator_review': {
      if (ev.visible !== false && ev.message) {
        if (uiNow) { try { uiNow.finalize(); } catch { /* */ } }
        addCuratorMessage({
          content: ev.message, ts: Date.now(), curator: true,
          curatorMeta: {
            verdict: ev.verdict, force: !!ev.force, hint: ev.hint || '', comment: ev.comment || '',
            attempt: ev.attempt || 0, botName: ev.botName || '',
          },
        }, run ? run.inner : null);
      }
      break;
    }
    case 'curator_continue': {
      if (uiNow) { try { uiNow.finalize(); } catch { /* */ } }
      resetLiveTurn(run || null);
      const next = nextAssistant();
      next.showTyping();
      // скрытый режим (sessionVisible=false): не показываем текст сообщения куратора в чате
      if (ev.visible !== false) next.showNote(`🧭 Куратор: ${ev.message || 'продолжаю выполнение'}`);
      if (run) run.ui = next;
      if (visible) state.activeUi = next;
      return next;
    }
    case 'done': {
      if (ev.mid && uiNow && uiNow.root) uiNow.root.dataset.mid = ev.mid;
      const st = run || state;
      st.liveTurn = null;
      st.liveCall = null;
      st.liveContextExact = false;
      if (visible) {
        state.liveTurn = null;
        state.liveCall = null;
        state.liveContextExact = false;
      }
      if (uiNow) uiNow.showUsage(ev.usage, ev.steps, ev.metrics);
      break;
    }
    case 'error': if (uiNow) uiNow.showError(ev.message); break;
  }
  return uiNow;
}

function setStreaming(on, run = null) {
  state.streaming = !!on;
  if (on) {
    state.controller = (run && run.controller) || null;
    if (run) state.turnStartedAt = run.turnStartedAt || state.turnStartedAt || Date.now();
  } else {
    state.controller = null;
    state.turnStartedAt = 0;
  }
  // Поле ввода всегда должно оставаться доступным (даже во время ответа агента — сообщения идут в очередь)
  ensureComposerUsable(false);
  inputEl.disabled = false;
  inputEl.readOnly = false;
  $('#btnSend').disabled = false;
  // Кнопка отправки остаётся доступной и во время работы агента: сообщение встанет в очередь
  $('#btnSend').classList.remove('hidden');
  $('#btnSend').classList.toggle('queueing', on);
  $('#btnSend').title = on ? 'Добавить сообщение в очередь' : 'Отправить';
  $('#btnStop').classList.toggle('hidden', !on);
  try { syncStopButtonVisibility(); } catch { /* */ }
  const compactPlaceholder = DOCK_MODE && !state.appFullscreen;
  inputEl.placeholder = on
    ? t(compactPlaceholder ? 'phBusyCompact' : 'phBusy')
    : t(compactPlaceholder ? 'phIdleCompact' : 'phIdle');
  $('#hint').textContent = on ? t('composerBusyHint') : t('composerHint');
  ensureComposerUsable(false);
  renderQueue();
  updateContextIndicator();
  try { updateSessionWorkingIndicators(); } catch { /* */ }
}

/** Прервать текущий (видимый) прогон. pendingRunNowId — какой элемент очереди этой сессии запустить после остановки. */
function isServerSessionRunning(sessionId) {
  const sid = String(sessionId || '');
  if (!sid) return false;
  return !!(state.sessions || []).some((s) => s && s.id === sid && s.running);
}
function syncStopButtonVisibility() {
  const btn = $('#btnStop');
  if (!btn) return;
  const serverRunning = !state.streaming && !!state.sessionId && isServerSessionRunning(state.sessionId);
  btn.classList.toggle('hidden', !(state.streaming || serverRunning));
}
/** Явная остановка сообщает серверу, чтобы задача не была возобновлена после перезапуска. */
function notifyServerSessionStop(sessionId, reason = 'user') {
  const sid = sessionId || state.sessionId;
  if (!sid) return;
  try {
    fetch('/api/sessions/' + encodeURIComponent(sid) + '/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason }),
      keepalive: true,
    }).catch(() => {});
  } catch { /* */ }
}
function abortCurrentRun(pendingRunNowId = null) {
  const run = currentActiveRun();
  if (!run) {
    const sid = state.sessionId;
    if (sid && isServerSessionRunning(sid)) {
      notifyServerSessionStop(sid, pendingRunNowId ? 'replace' : 'user');
      toast('Останавливаю фоновую задачу…');
      return true;
    }
    return false;
  }
  run.pendingRunNowId = pendingRunNowId || null;
  run.stopRequested = true;
  notifyServerSessionStop(run.sessionId || state.sessionId, pendingRunNowId ? 'replace' : 'user');
  try { run.controller.abort(); } catch { /* */ }
  return true;
}

async function sendMessage(text, attachments = [], opts = {}) {
  text = (text || '').trim();
  if (!text && !attachments.length) return;
  const targetSid = opts.sessionId || state.sessionId || null; // null — новый чат (черновик)
  // В одной сессии одновременно идёт только один ход; новый черновик получает собственный id и не блокируется старым
  if (targetSid ? isSessionRunning(targetSid) : !!currentActiveRun()) return;
  const visibleStart = targetSid ? (targetSid === state.sessionId && !viewRun) : (state.sessionId === null && !viewRun);
  if (!targetSid && state.sessionId !== null) return; // очередь черновика нельзя запускать в чужой сессии
  const runSid = targetSid || genSessionId();
  if (activeRuns.has(runSid)) return;
  const isDraftRun = !targetSid;
  const controller = new AbortController();
  // Транскрипт, в который пойдёт этот ход
  let inner;
  if (visibleStart) {
    stopSpeaking(); // новый запрос — прекращаем озвучивание прошлого ответа
    hideEmpty();
    flushHistoryRender(); // если история большого чата ещё дорисовывается — досыпаем её до нового сообщения
    if (DOCK_MODE && document.body.classList.contains('dock-collapsed')) setDockCollapsed(false); // чат разворачивается при отправке
    pendingViews.delete(runSid);
    inner = ensureInner();
  } else {
    const pv = pendingViews.get(runSid);
    pendingViews.delete(runSid);
    inner = (pv && pv.inner) || createChatInner();
  }
  const knownSession = visibleStart ? null : (state.sessions || []).find((x) => x && x.id === runSid) || null;
  const prevGen = state.lastGenBySession[runSid] || null;
  const run = {
    id: runSid,
    sessionId: runSid,
    isDraft: isDraftRun,
    metaDone: false,
    running: true,
    inner,
    controller,
    ui: null,
    userMsgEl: null,
    title: (visibleStart ? null : (knownSession && knownSession.title)) || null,
    workspace: visibleStart
      ? (state.sessionWorkspace || null)
      : (opts.workspace !== undefined ? (opts.workspace || null) : (knownSession ? knownSession.workspace || null : null)),
    goal: visibleStart ? state.goal : null,
    plan: visibleStart ? state.plan : null,
    todos: visibleStart ? (state.todos || []).map((t) => ({ ...t })) : [],
    currentBotIds: visibleStart
      ? (state.currentBotIds || []).slice()
      : (knownSession && Array.isArray(knownSession.botIds) ? knownSession.botIds.slice() : []),
    turnStartedAt: Date.now(),
    pendingRunNowId: null,
    stopRequested: false,
    liveTurn: null,
    liveCall: null,
    liveContextExact: false,
    liveContextAt: 0,
    liveContextFloor: 0,
    contextUsed: visibleStart ? Number(state.contextUsed) || 0 : 0,
    contextSource: visibleStart ? (state.contextSource || 'none') : 'none',
    contextMeta: visibleStart ? { ...state.contextMeta } : { messages: 0, chars: 0, compressed: false },
  };
  if (visibleStart) {
    run.liveContextFloor = state.contextSource === 'usage' ? Math.max(0, Number(state.contextUsed) || 0) : 0;
  } else if (prevGen && prevGen.contextTokens) {
    run.liveContextFloor = Math.max(0, Number(prevGen.contextTokens) || 0);
    run.contextUsed = run.liveContextFloor;
    run.contextSource = prevGen.estimated ? 'estimate' : 'usage';
  }
  run.liveTurn = newLiveTurn(run.liveContextFloor);
  run.liveContextFloor = run.liveTurn.contextFloor;
  activeRuns.set(runSid, run);
  if (visibleStart) {
    viewRun = run;
    if (isDraftRun) draftRun = run;
    state.activeUi = null;
    state.liveCall = null;
    state.liveContextAt = 0;
    state.activeUserMsgEl = null;
    resetLiveTurn(run);
    mirrorRunLive(run);
    setStreaming(true, run);
    refreshSessionUsage();
    scheduleLiveStatsUpdate();
  } else {
    try { updateSessionWorkingIndicators(); } catch { /* */ }
  }
  let ui = null;
  let userMsgEl = null;
  let buf = '';
  let aborted = false;
  let turnOk = true;
  let runError = '';
  try {
    if (!opts.noUserBubble) {
      userMsgEl = addUserMessage(opts.displayText || text, attachments, false, '', inner);
      run.userMsgEl = userMsgEl;
      if (visibleStart) state.activeUserMsgEl = userMsgEl;
    }
    ui = createRunAssistantMessage(run);
    run.ui = ui;
    if (visibleStart) state.activeUi = ui;
    ui.showTyping();
    const extraBody = { ...(opts.extraBody || {}) };
    if (!('mode' in extraBody) && state.composerMode === 'plan') extraBody.mode = 'plan';
    if (!('effort' in extraBody)) extraBody.effort = state.composerEffort || 'high';
    const payload = {
      sessionId: runSid,
      message: text,
      attachments,
      ...(opts.displayText ? { displayMessage: opts.displayText } : {}),
      ...(opts.title ? { title: opts.title } : {}),
      ...extraBody,
    };
    if (visibleStart) {
      payload.workspace = state.sessionWorkspace || '';
      payload.botIds = state.currentBotIds || [];
      payload.botId = (state.currentBotIds || [])[0] || null;
    } else if (opts.workspace !== undefined) {
      payload.workspace = opts.workspace || '';
    }
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try { msg = (await res.json()).error || msg; } catch { /* */ }
      throw new Error(msg);
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, i);
        buf = buf.slice(i + 2);
        for (const line of chunk.split('\n')) {
          if (!line.startsWith('data:')) continue;
          let ev;
          try { ev = JSON.parse(line.slice(5)); } catch { continue; }
          const nextUi = handleEvent(ev, run);
          if (nextUi && nextUi !== ui) {
            ui = nextUi;
            run.ui = ui;
            if (run === viewRun) state.activeUi = ui;
          }
        }
      }
    }
  } catch (e) {
    if (e.name === 'AbortError') aborted = true;
    else {
      turnOk = false;
      runError = e.message || String(e);
      if (ui) ui.showError(runError); else toast(runError, true);
    }
  } finally {
    // Гарантированно снимаем блокировку ввода, что бы ни случилось при рендере/стриминге
    try { if (ui) ui.finalize(); } catch { /* не должно оставлять state.streaming=true */ }
    run.running = false;
    activeRuns.delete(runSid);
    sessionRunEndedAt.set(runSid, Date.now());
    if (draftRun === run) draftRun = null;
    const wasVisible = run === viewRun;
    if (wasVisible) {
      // Видимую сессию освобождаем; остальные прогоны продолжают работать в фоне
      viewRun = null;
      if (state.activeUi === ui) state.activeUi = null;
      if (state.activeUserMsgEl === userMsgEl) state.activeUserMsgEl = null;
      state.liveTurn = null;
      state.liveCall = null;
      state.liveContextExact = false;
      setStreaming(false);
      updateContextIndicator();
      refreshSessionUsage(true);
    }
    const listEntry = (state.sessions || []).find((x) => x && x.id === runSid);
    if (listEntry && !isSessionRunning(runSid)) listEntry.running = false;
    try { updateSessionWorkingIndicators(); } catch { /* */ }
    refreshSessions();
    const answerText = (ui && ui.textRaw) || '';
    let voiceHandled = false;
    if (wasVisible && typeof voiceOnAssistantFinished === 'function') {
      voiceHandled = voiceOnAssistantFinished({
        text: answerText,
        aborted: !!aborted,
        speak: (t) => speakText(t),
      });
    }
    if (!voiceHandled && state.status?.settings?.voiceOutput && ui && answerText.trim() && !aborted) {
      if (wasVisible) speakText(answerText);
    }
    if (!wasVisible && !aborted) {
      const nm = String(run.title || 'Сессия');
      const shortNm = nm.length > 40 ? nm.slice(0, 39) + '…' : nm;
      if (turnOk) toast(`Сессия «${shortNm}» завершила работу`);
      else toast(`Ошибка в сессии «${shortNm}»: ${String(runError || 'не удалось выполнить ход').slice(0, 160)}`, true);
    }
    await refreshQueue();
    // Следующее сообщение очереди — только для этой сессии (другие сессии идут своим ходом)
    const myQueue = (state.queue || []).filter((q) => {
      const qsid = q && q.sessionId ? String(q.sessionId) : null;
      return qsid === (runSid || null) || (isDraftRun && run.metaDone && qsid === null);
    });
    const nextItem = run.pendingRunNowId
      ? myQueue.find((q) => q.id === run.pendingRunNowId)
      : (!aborted && turnOk && !run.stopRequested ? myQueue[0] : null);
    if (nextItem) {
      if (!wasVisible) {
        pendingViews.set(runSid, {
          inner: run.inner,
          meta: {
            title: run.title, workspace: run.workspace, goal: run.goal, plan: run.plan,
            todos: run.todos, currentBotIds: run.currentBotIds,
          },
        });
      }
      dispatchQueuedItem(nextItem).catch(() => {});
    } else if (!wasVisible) {
      pendingViews.delete(runSid);
    }
    try { updateSessionWorkingIndicators(); } catch { /* */ }
  }
}

/* ---------- Сессии ---------- */
let sessionsSearchQuery = '';
let sessionsSearchResults = null;
let sessionsSearchLoading = false;
let sessionsSearchSeq = 0;
let sessionsSearchTimer = null;
// Поиск по сессиям прямо в сайдбаре (независим от поиска в окне истории)
let sidebarSearchQuery = '';
let sidebarSearchResults = null;
let sidebarSearchLoading = false;
let sidebarSearchSeq = 0;
let sidebarSearchTimer = null;

async function refreshSessions() {
  try {
    const [r, rf] = await Promise.all([fetch('/api/sessions'), fetch('/api/session-folders')]);
    if (r.ok) {
      const data = await r.json().catch(() => null);
      if (Array.isArray(data)) state.sessions = data;
    }
    if (rf && rf.ok) {
      const org = await rf.json().catch(() => null);
      if (org && org.ok) {
        applyOrganizerState(org, { render: false });
        for (const list of [sidebarSearchResults, sessionsSearchResults]) {
          if (!Array.isArray(list)) continue;
          for (const s of list) if (s && s.id) s.folderId = state.sessionFolderMap[s.id] || null;
        }
      }
    }
  } catch { /* */ }
  renderSessions();
  try { syncStopButtonVisibility(); } catch { /* */ }
  // если открыт поиск — обновляем результаты (например, после удаления сессии)
  if (sessionsSearchQuery) runSessionSearch(sessionsSearchQuery);
  if (sidebarSearchQuery) runSidebarSessionSearch(sidebarSearchQuery);
}

/** Применить ответ API папок сессий (folders + assignments) и синхронизировать локальные списки. */
function applyOrganizerState(j, opts = {}) {
  if (!j || !j.ok) return;
  state.sessionFolders = Array.isArray(j.folders) ? j.folders : [];
  state.sessionFolderMap = j.assignments && typeof j.assignments === 'object' ? j.assignments : {};
  for (const list of [state.sessions, sidebarSearchResults, sessionsSearchResults]) {
    if (!Array.isArray(list)) continue;
    for (const s of list) if (s && s.id) s.folderId = state.sessionFolderMap[s.id] || null;
  }
  updateSessionToolbarUi();
  if (opts.render !== false) renderSessions();
}

function sessionFolderById(id) {
  return (state.sessionFolders || []).find((f) => f.id === id) || null;
}
function saveSessionFoldersCollapsedPref() {
  try { localStorage.setItem(SESSION_FOLDERS_COLLAPSED_KEY, JSON.stringify(state.sessionFoldersCollapsed || {})); } catch { /* */ }
}
function updateSessionToolbarUi() {
  const btn = $('#btnGroupByWorkspace');
  if (!btn) return;
  const on = !!state.groupSessionsByWorkspace;
  btn.classList.toggle('active', on);
  btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  btn.title = on ? 'Группировка по рабочей папке включена · нажми, чтобы выключить' : 'Группировать сессии по рабочей папке';
}

async function runSessionSearch(q) {
  const seq = ++sessionsSearchSeq;
  if (!q) {
    sessionsSearchResults = null;
    sessionsSearchLoading = false;
    renderSessions();
    return;
  }
  sessionsSearchLoading = true;
  renderSessions();
  try {
    const r = await fetch('/api/sessions?q=' + encodeURIComponent(q));
    const data = await r.json();
    if (seq !== sessionsSearchSeq || sessionsSearchQuery !== q) return;
    sessionsSearchResults = Array.isArray(data) ? data : [];
  } catch {
    if (seq !== sessionsSearchSeq || sessionsSearchQuery !== q) return;
    sessionsSearchResults = [];
  }
  sessionsSearchLoading = false;
  renderSessions();
}

function onSessionsSearchInput() {
  const inp = $('#sessionsSearch');
  if (!inp) return;
  const q = inp.value.trim();
  const clr = $('#sessionsSearchClear');
  if (clr) clr.classList.toggle('hidden', !inp.value);
  clearTimeout(sessionsSearchTimer);
  sessionsSearchSeq++;
  sessionsSearchQuery = q;
  if (!q) {
    sessionsSearchResults = null;
    sessionsSearchLoading = false;
    renderSessions();
    return;
  }
  sessionsSearchResults = null;
  sessionsSearchLoading = true;
  renderSessions();
  sessionsSearchTimer = setTimeout(() => runSessionSearch(q), 180);
}

/* ---------- Поиск по сессиям в сайдбаре ---------- */
async function runSidebarSessionSearch(q) {
  const seq = ++sidebarSearchSeq;
  if (!q) {
    sidebarSearchResults = null;
    sidebarSearchLoading = false;
    renderSessions();
    return;
  }
  sidebarSearchLoading = true;
  renderSessions();
  try {
    const r = await fetch('/api/sessions?q=' + encodeURIComponent(q));
    const data = await r.json();
    if (seq !== sidebarSearchSeq || sidebarSearchQuery !== q) return;
    sidebarSearchResults = Array.isArray(data) ? data : [];
  } catch {
    if (seq !== sidebarSearchSeq || sidebarSearchQuery !== q) return;
    sidebarSearchResults = [];
  }
  sidebarSearchLoading = false;
  renderSessions();
}

function onSidebarSessionSearchInput() {
  const inp = $('#sidebarSessionsSearch');
  if (!inp) return;
  const q = inp.value.trim();
  const clr = $('#sidebarSessionsSearchClear');
  if (clr) clr.classList.toggle('hidden', !inp.value);
  clearTimeout(sidebarSearchTimer);
  sidebarSearchSeq++;
  sidebarSearchQuery = q;
  if (!q) {
    sidebarSearchResults = null;
    sidebarSearchLoading = false;
    renderSessions();
    return;
  }
  sidebarSearchResults = null;
  sidebarSearchLoading = true;
  renderSessions();
  sidebarSearchTimer = setTimeout(() => runSidebarSessionSearch(q), 180);
}

function clearSidebarSessionSearch() {
  const inp = $('#sidebarSessionsSearch');
  if (!inp) return;
  inp.value = '';
  onSidebarSessionSearchInput();
  try { inp.focus(); } catch { /* */ }
}

function findSessionById(id) {
  const sid = String(id || '');
  if (!sid) return null;
  for (const list of [state.sessions, sidebarSearchResults, sessionsSearchResults]) {
    if (!Array.isArray(list)) continue;
    const found = list.find((x) => x && x.id === sid);
    if (found) return found;
  }
  return null;
}

function workspacePathOfSession(s) {
  return String((s && s.workspace) || state.status?.settings?.workspace || state.status?.settings?.appRoot || '').trim();
}

function groupSessionsByWorkspace(items) {
  const map = new Map();
  for (const s of items) {
    const key = workspacePathOfSession(s);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(s);
  }
  const def = String(state.status?.settings?.workspace || state.status?.settings?.appRoot || '').trim().toLowerCase();
  const entries = [...map.entries()];
  entries.sort((a, b) => {
    const ad = a[0].toLowerCase() === def ? 0 : 1;
    const bd = b[0].toLowerCase() === def ? 0 : 1;
    if (ad !== bd) return ad - bd;
    const al = workspaceBaseName(a[0]) || a[0] || '';
    const bl = workspaceBaseName(b[0]) || b[0] || '';
    return al.localeCompare(bl, 'ru') || a[0].localeCompare(b[0]);
  });
  return entries;
}

function clearFolderDragHighlights() {
  document.querySelectorAll('.session-folder.drag-over, .session-root-head.drag-over').forEach((el) => el.classList.remove('drag-over'));
}

function bindFolderDrop(el, folderId) {
  el.addEventListener('dragover', (e) => {
    const types = e.dataTransfer && e.dataTransfer.types ? Array.from(e.dataTransfer.types) : [];
    if (!types.includes('text/plain') && !types.includes('application/x-ferst-session')) return;
    e.preventDefault();
    try { e.dataTransfer.dropEffect = 'move'; } catch { /* */ }
    el.classList.add('drag-over');
  });
  el.addEventListener('dragleave', (e) => {
    if (!el.contains(e.relatedTarget)) el.classList.remove('drag-over');
  });
  el.addEventListener('drop', async (e) => {
    e.preventDefault();
    clearFolderDragHighlights();
    let sid = '';
    try { sid = e.dataTransfer.getData('application/x-ferst-session') || e.dataTransfer.getData('text/plain'); } catch { /* */ }
    sid = String(sid || '').trim();
    if (!sid) return;
    const sess = findSessionById(sid);
    if (!sess) return;
    const cur = sess.folderId || null;
    if (cur === (folderId || null)) return;
    await moveSessionToFolder(sid, folderId || null);
  });
}

function appendSessionItems(container, items, opts = {}) {
  if (!Array.isArray(items) || !items.length) {
    const empty = document.createElement('div');
    empty.className = 'sessions-empty';
    empty.textContent = typeof opts.emptyText === 'string' ? opts.emptyText : 'Пока нет сессий';
    container.appendChild(empty);
    return;
  }
  if (state.groupSessionsByWorkspace && !opts.noGrouping) {
    for (const [key, list] of groupSessionsByWorkspace(items)) {
      const head = document.createElement('div');
      head.className = 'session-ws-group';
      head.title = key || '';
      const label = workspaceBaseName(key) || key || 'Папка по умолчанию';
      head.innerHTML = `${icon('folder', 11)}<span>${escapeHtml(label)}</span><em>${list.length}</em>`;
      container.appendChild(head);
      const groupBox = document.createElement('div');
      groupBox.className = 'session-group-items';
      for (const s of list) groupBox.appendChild(makeSessionEl(s, !!opts.inModal, opts));
      container.appendChild(groupBox);
    }
    return;
  }
  for (const s of items) container.appendChild(makeSessionEl(s, !!opts.inModal, opts));
}

function isSessionWorking(s) {
  if (!s || !s.id) return false;
  if (s.running) return true;
  if (activeRuns.has(s.id)) return true; // сессия выполняется прямо сейчас в этом окне (даже если сервер ещё не обновил список)
  return !!(state.streaming && state.sessionId === s.id);
}
function sessionWorkingChipHtml() {
  return '<span class="session-working" title="Агент работает в этой сессии" aria-label="Агент работает"><span class="session-working-ring"></span><span class="session-working-label">работает</span></span>';
}
/** Обновить индикатор «работает» в списке сессий (сайдбар и модалка истории) без полной перерисовки. */
function updateSessionWorkingIndicators() {
  document.querySelectorAll('.session-item[data-session-id]').forEach((el) => {
    const id = el.dataset.sessionId;
    const s = findSessionById(id) || { id, running: el.dataset.running === '1' };
    const working = isSessionWorking(s);
    el.classList.toggle('working', working);
    const chip = el.querySelector('.session-working');
    if (working && !chip) {
      const title = el.querySelector('.session-title');
      const textEl = title && title.querySelector('.st-text');
      const span = document.createElement('span');
      span.className = 'session-working';
      span.title = 'Агент работает в этой сессии';
      span.setAttribute('aria-label', 'Агент работает');
      span.innerHTML = '<span class="session-working-ring"></span><span class="session-working-label">работает</span>';
      if (title) title.insertBefore(span, textEl || null);
    } else if (!working && chip) {
      chip.remove();
    }
  });
}

function makeSessionEl(s, inModal = false, opts = {}) {
  const div = document.createElement('div');
  const isWorking = isSessionWorking(s);
  div.className = 'session-item' + (s.id === state.sessionId ? ' active' : '') + (isWorking ? ' working' : '');
  div.dataset.sessionId = s.id;
  div.dataset.running = s.running ? '1' : '0';
  const wsName = s.workspace ? workspaceBaseName(s.workspace) : '';
  const showSnippet = opts.snippet !== undefined ? !!opts.snippet : !!inModal;
  const snippetHtml = (showSnippet && s.snippet) ? `<div class="session-snippet">${escapeHtml(s.snippet)}</div>` : '';
  const sBotIds = Array.isArray(s.botIds) ? s.botIds : (s.botId ? [s.botId] : []);
  const sBots = sBotIds.map((id) => (state.bots || []).find((b) => b.id === id)).filter(Boolean);
  const botBadge = sBots.length
    ? `<span class="session-bot-stack">${sBots.slice(0, 3).map((b) => `<span class="session-bot-ico" style="background:${safeBotColor(b.color)}" title="Бот: ${escapeHtml(b.name)}">${icon(botIconName(b), 10)}</span>`).join('')}</span>`
    : '';
  const botMeta = sBots.length ? ` · ${sBots.length === 1 ? 'бот' : 'боты'}: ${sBots.slice(0, 3).map((b) => escapeHtml(b.name)).join(', ')}${sBots.length > 3 ? ' +' + (sBots.length - 3) : ''}` : '';
  const folderName = opts.showFolderTag && s.folderId ? (sessionFolderById(s.folderId)?.name || '') : '';
  const folderMeta = folderName ? ` · папка сессий: ${escapeHtml(folderName)}` : '';
  const wsFolderTitle = `Рабочая папка сессии${wsName ? ': ' + wsName : ''}`;
  div.innerHTML =
    `<div class="session-title">${botBadge}${isWorking ? sessionWorkingChipHtml() : ''}<span class="st-text">${escapeHtml(s.title || 'Чат')}</span></div>
     <div class="session-meta">${fmtTime(s.updatedAt)} · ${s.messageCount ?? 0} сообщ.${wsName ? ' · папка: ' + escapeHtml(wsName) : ''}${folderMeta}${botMeta}</div>
     ${snippetHtml}
     <span class="session-actions">
       <button class="session-ws session-act" type="button" title="${escapeHtml(wsFolderTitle)}" aria-label="Рабочая папка сессии">${icon('folder', 12)}</button>
       <button class="session-move session-act" type="button" title="Переместить в папку…" aria-label="Переместить в папку">${icon('folderMove', 12)}</button>
       <button class="session-ren session-act" type="button" title="Переименовать сессию" aria-label="Переименовать сессию">${icon('pen', 12)}</button>
       <button class="session-del session-act" type="button" title="Удалить сессию" aria-label="Удалить сессию">${icon('xmark', 12, 2)}</button>
     </span>`;
  div.addEventListener('click', (e) => {
    if (div.classList.contains('renaming')) return;
    if (e.target && e.target.closest && e.target.closest('.session-actions')) return;
    if (inModal) hideModal('sessionsModal');
    if (DOCK_MODE && document.body.classList.contains('dock-collapsed')) setDockCollapsed(false);
    openSession(s.id);
  });
  div.querySelector('.session-ws').addEventListener('click', (e) => {
    e.stopPropagation();
    openSessionWs(s.id);
  });
  div.querySelector('.session-move').addEventListener('click', (e) => {
    e.stopPropagation();
    openSessionMoveMenu(s.id, e.currentTarget);
  });
  div.querySelector('.session-ren').addEventListener('click', (e) => {
    e.stopPropagation();
    startSessionRename(div, s);
  });
  div.querySelector('.session-del').addEventListener('click', async (e) => {
    e.stopPropagation();
    const yes = await showConfirm({
      title: 'Удалить сессию?',
      text: `«${s.title}» будет удалена безвозвратно, вместе с её записями в памяти.`,
      okLabel: 'Удалить',
    });
    if (!yes) return;
    await fetch('/api/sessions/' + s.id, { method: 'DELETE' });
    if (state.sessionId === s.id) newChat();
    discardBrowserSession(s.id);
    await refreshSessions();
    toast('Сессия удалена');
  });
  if (!inModal) {
    div.draggable = true;
    div.addEventListener('dragstart', (e) => {
      if (div.classList.contains('renaming')) { e.preventDefault(); return; }
      div.classList.add('dragging');
      try {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', s.id);
        e.dataTransfer.setData('application/x-ferst-session', s.id);
      } catch { /* */ }
    });
    div.addEventListener('dragend', () => {
      div.classList.remove('dragging');
      clearFolderDragHighlights();
    });
  }
  return div;
}

function renderSidebarSessions(side) {
  side.innerHTML = '';
  if (sidebarSearchQuery) {
    const items = sidebarSearchResults || [];
    if (sidebarSearchLoading && !sidebarSearchResults) {
      side.innerHTML = '<div class="sessions-empty">Поиск…</div>';
    } else if (!items.length) {
      side.innerHTML = `<div class="sessions-empty">Ничего не найдено по запросу «${escapeHtml(sidebarSearchQuery)}»</div>`;
    } else {
      appendSessionItems(side, items, { inModal: true, snippet: true, showFolderTag: true, noGrouping: true });
    }
    return;
  }
  const all = Array.isArray(state.sessions) ? state.sessions : [];
  const folders = [...(state.sessionFolders || [])].sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0));
  if (!all.length && !folders.length) {
    side.innerHTML = '<div class="sessions-empty">Пока нет сессий</div>';
    return;
  }
  const folderIds = new Set(folders.map((f) => f.id));
  const byFolder = new Map(folders.map((f) => [f.id, []]));
  const unfiled = [];
  for (const s of all) {
    const fid = s.folderId && folderIds.has(s.folderId) ? s.folderId : null;
    if (fid) byFolder.get(fid).push(s);
    else unfiled.push(s);
  }
  if (folders.length) {
    const rootHead = document.createElement('div');
    rootHead.className = 'session-root-head';
    rootHead.innerHTML = `<span>Без папки</span><em>${unfiled.length}</em>`;
    rootHead.title = 'Перетащи сессию сюда, чтобы убрать её из папки';
    bindFolderDrop(rootHead, null);
    side.appendChild(rootHead);
  }
  if (unfiled.length || folders.length) {
    appendSessionItems(side, unfiled, { inModal: false, emptyText: folders.length ? 'Нет сессий без папки' : 'Пока нет сессий' });
  }
  for (const f of folders) {
    const list = byFolder.get(f.id) || [];
    const collapsed = !!state.sessionFoldersCollapsed[f.id];
    const sec = document.createElement('section');
    sec.className = 'session-folder' + (collapsed ? ' collapsed' : '');
    sec.dataset.folderId = f.id;
    const head = document.createElement('div');
    head.className = 'session-folder-head';
    head.dataset.folderId = f.id;
    head.setAttribute('role', 'button');
    head.tabIndex = 0;
    head.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    head.title = collapsed ? 'Развернуть папку' : 'Свернуть папку';
    head.innerHTML =
      `<span class="sf-chev">${icon('chevron', 12, 2)}</span>` +
      `<span class="sf-ic">${icon('folder', 14)}</span>` +
      `<span class="sf-name">${escapeHtml(f.name)}</span>` +
      `<em class="sf-count">${list.length}</em>` +
      `<span class="sf-actions">` +
        `<button class="session-folder-act" type="button" data-folder-rename="${escapeHtml(f.id)}" title="Переименовать папку" aria-label="Переименовать папку">${icon('pen', 12)}</button>` +
        `<button class="session-folder-act danger" type="button" data-folder-del="${escapeHtml(f.id)}" title="Удалить папку" aria-label="Удалить папку">${icon('xmark', 12, 2)}</button>` +
      `</span>`;
    const toggle = () => {
      if (state.sessionFoldersCollapsed[f.id]) delete state.sessionFoldersCollapsed[f.id];
      else state.sessionFoldersCollapsed[f.id] = true;
      saveSessionFoldersCollapsedPref();
      renderSessions();
    };
    head.addEventListener('click', (e) => {
      if (e.target.closest('.session-folder-act')) return;
      toggle();
    });
    head.addEventListener('keydown', (e) => {
      if (e.target.closest('.session-folder-act')) return;
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
    });
    head.querySelector('[data-folder-rename]').addEventListener('click', (e) => {
      e.stopPropagation();
      openFolderModal('rename', f.id);
    });
    head.querySelector('[data-folder-del]').addEventListener('click', (e) => {
      e.stopPropagation();
      deleteSessionFolder(f.id);
    });
    sec.appendChild(head);
    const body = document.createElement('div');
    body.className = 'session-folder-body';
    if (list.length) appendSessionItems(body, list, { inModal: false });
    else {
      const empty = document.createElement('div');
      empty.className = 'sessions-empty';
      empty.textContent = 'Пусто — перетащи сессию сюда';
      body.appendChild(empty);
    }
    sec.appendChild(body);
    bindFolderDrop(sec, f.id);
    side.appendChild(sec);
  }
}

function renderSessions() {
  updateSessionToolbarUi();
  const side = $('#sessionList');
  if (side) renderSidebarSessions(side);
  // окно истории чатов — обычный список или результаты поиска по названию/содержимому
  const modal = $('#sessionsList');
  if (!modal) return;
  modal.innerHTML = '';
  const searching = !!sessionsSearchQuery;
  const items = searching ? (sessionsSearchResults || []) : state.sessions;
  if (searching && sessionsSearchLoading && !sessionsSearchResults) {
    modal.innerHTML = '<div class="sessions-empty">Поиск…</div>';
    return;
  }
  if (!items.length) {
    modal.innerHTML = searching
      ? `<div class="sessions-empty">Ничего не найдено по запросу «${escapeHtml(sessionsSearchQuery)}»</div>`
      : '<div class="sessions-empty">Пока нет сессий</div>';
    return;
  }
  appendSessionItems(modal, items, { inModal: true, showFolderTag: true, noGrouping: searching });
}

/* ---------- Переименование сессии (инлайн в списке) ---------- */
function renameSessionLocally(id, title) {
  for (const list of [state.sessions, sidebarSearchResults, sessionsSearchResults]) {
    if (!Array.isArray(list)) continue;
    const s = list.find((x) => x && x.id === id);
    if (s) s.title = title;
  }
  if (state.sessionId === id) {
    const el = $('#chatTitle');
    if (el) el.textContent = title;
  }
}

function startSessionRename(itemEl, s) {
  if (!itemEl || !s || itemEl.classList.contains('renaming')) return;
  const textEl = itemEl.querySelector('.session-title .st-text');
  if (!textEl) return;
  closeSessionMoveMenu();
  const oldTitle = String(s.title || '');
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'session-rename-input';
  input.value = oldTitle;
  input.maxLength = 80;
  input.placeholder = 'Название сессии';
  input.title = 'Enter — сохранить, Esc — отмена';
  input.setAttribute('aria-label', 'Новое название сессии');
  itemEl.classList.add('renaming');
  itemEl.draggable = false;
  textEl.replaceWith(input);
  let finished = false;
  const finish = async (save) => {
    if (finished) return;
    finished = true;
    const val = String(input.value || '').replace(/\s+/g, ' ').trim();
    if (!save || !val || val === oldTitle) {
      renderSessions();
      return;
    }
    input.disabled = true;
    try {
      const r = await fetch(`/api/sessions/${encodeURIComponent(s.id)}/title`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: val }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.ok) throw new Error(j.error || 'Не удалось переименовать сессию');
      renameSessionLocally(s.id, j.title || val);
      renderSessions();
      toast('Сессия переименована');
    } catch (e) {
      toast(e.message || 'Не удалось переименовать сессию', true);
      renderSessions();
    }
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  });
  input.addEventListener('blur', () => { finish(true); });
  input.addEventListener('click', (e) => e.stopPropagation());
  input.addEventListener('dblclick', (e) => e.stopPropagation());
  input.focus();
  try { input.select(); } catch { /* */ }
}

/* ---------- Меню «Переместить сессию в папку» ---------- */
let sessionMoveSessionId = null;
function closeSessionMoveMenu() {
  const menu = $('#sessionMoveMenu');
  if (!menu) return;
  menu.classList.add('hidden');
  menu._anchor = null;
  if (menu._sessionId) {
    document.querySelectorAll('.session-item.menu-open').forEach((el) => el.classList.remove('menu-open'));
  }
  menu._sessionId = null;
  sessionMoveSessionId = null;
}
function openSessionMoveMenu(sessionId, anchor) {
  const menu = $('#sessionMoveMenu');
  const s = findSessionById(sessionId);
  if (!menu || !anchor || !s) return;
  if (!menu.classList.contains('hidden') && menu._anchor === anchor && menu._sessionId === sessionId) {
    closeSessionMoveMenu();
    return;
  }
  try { closeMoreMenu(); } catch { /* */ }
  closeSessionMoveMenu();
  menu._anchor = anchor;
  menu._sessionId = sessionId;
  sessionMoveSessionId = sessionId;
  const itemEl = anchor.closest('.session-item');
  if (itemEl) itemEl.classList.add('menu-open');
  menu.innerHTML = '';
  const current = s.folderId || '';
  const addItem = (folderId, label, active, extraClass = '') => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'session-move-item' + (active ? ' active' : '') + (extraClass ? ' ' + extraClass : '');
    b.setAttribute('role', 'menuitemradio');
    b.setAttribute('aria-checked', active ? 'true' : 'false');
    b.innerHTML = `<span class="sm-ic">${icon(folderId ? 'folder' : 'inbox', 14)}</span><span class="sm-name">${escapeHtml(label)}</span>${active ? `<span class="sm-check">${icon('check', 13, 2.2)}</span>` : ''}`;
    b.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      closeSessionMoveMenu();
      await moveSessionToFolder(sessionId, folderId || null);
    });
    menu.appendChild(b);
  };
  addItem(null, 'Без папки', !current);
  for (const f of state.sessionFolders || []) addItem(f.id, f.name, current === f.id);
  const sep = document.createElement('div');
  sep.className = 'session-move-sep';
  sep.setAttribute('role', 'separator');
  menu.appendChild(sep);
  const newItem = document.createElement('button');
  newItem.type = 'button';
  newItem.className = 'session-move-item session-move-new';
  newItem.setAttribute('role', 'menuitem');
  newItem.innerHTML = `<span class="sm-ic">${icon('folderPlus', 14)}</span><span class="sm-name">Новая папка…</span>`;
  newItem.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    closeSessionMoveMenu();
    openFolderModal('create', null, sessionId);
  });
  menu.appendChild(newItem);
  menu.classList.remove('hidden');
  menu.style.visibility = 'hidden';
  const r = anchor.getBoundingClientRect();
  const mw = menu.offsetWidth;
  const mh = menu.offsetHeight;
  const left = Math.min(Math.max(8, r.left), window.innerWidth - mw - 8);
  let top = r.bottom + 6;
  if (top + mh > window.innerHeight - 8) top = Math.max(8, r.top - mh - 6);
  menu.style.left = Math.round(Math.max(8, left)) + 'px';
  menu.style.top = Math.round(top) + 'px';
  menu.style.visibility = '';
}

async function moveSessionToFolder(sessionId, folderId) {
  const targetId = folderId || null;
  try {
    const r = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/folder`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ folderId: targetId }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(j.error || 'Не удалось переместить сессию');
    applyOrganizerState(j);
    const f = targetId ? sessionFolderById(targetId) : null;
    toast(f ? `Сессия перемещена в папку «${f.name}»` : 'Сессия перенесена в «Без папки»');
  } catch (e) {
    toast(e.message || 'Не удалось переместить сессию', true);
  }
}

/* ---------- Папки сессий: создание / переименование / удаление ---------- */
let folderModalMode = 'create';
let folderEditId = null;
let folderAssignSessionId = null;

function openFolderModal(mode = 'create', folderId = null, assignSessionId = null) {
  folderModalMode = mode === 'rename' ? 'rename' : 'create';
  folderEditId = folderModalMode === 'rename' ? folderId : null;
  folderAssignSessionId = assignSessionId || null;
  const inp = $('#folderNameInput');
  const folder = folderEditId ? sessionFolderById(folderEditId) : null;
  if (folderModalMode === 'rename' && !folder) { toast('Папка не найдена', true); return; }
  if (inp) {
    inp.value = folder ? folder.name : '';
    inp.placeholder = folderModalMode === 'rename' ? 'Новое название папки' : 'Например: Работа, Проекты, Архив';
  }
  const title = $('#folderModalTitle');
  if (title) title.textContent = folderModalMode === 'rename' ? 'Переименовать папку' : 'Новая папка сессий';
  const note = $('#folderModalNote');
  if (note) note.textContent = folderModalMode === 'rename'
    ? 'Новое название папки сессий. Сессии, лежащие в ней, не меняются.'
    : (folderAssignSessionId ? 'Папка будет создана, а выбранная сессия сразу переместится в неё.' : 'Папки помогают разложить сессии по темам. Сессии внутри папки не удаляются и остаются доступны через поиск.');
  const info = $('#folderModalInfo');
  if (info) info.textContent = folderModalMode === 'rename' ? 'Название можно изменить в любой момент.' : 'До 100 папок; название — до 60 символов.';
  const saveBtn = $('#btnFolderModalSave');
  if (saveBtn) { saveBtn.textContent = folderModalMode === 'rename' ? 'Сохранить' : 'Создать'; saveBtn.disabled = false; }
  showModal('folderModal');
  setTimeout(() => { try { inp.focus(); inp.select(); } catch { /* */ } }, 50);
}

async function saveFolderModal() {
  const inp = $('#folderNameInput');
  const name = String((inp && inp.value) || '').replace(/\s+/g, ' ').trim();
  if (!name) { toast('Укажи название папки', true); if (inp) inp.focus(); return; }
  const btn = $('#btnFolderModalSave');
  if (btn) btn.disabled = true;
  try {
    let r, j;
    if (folderModalMode === 'rename') {
      r = await fetch(`/api/session-folders/${encodeURIComponent(folderEditId)}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }),
      });
    } else {
      r = await fetch('/api/session-folders', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }),
      });
    }
    j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(j.error || 'Не удалось сохранить папку');
    let folderId = j.folder && j.folder.id ? j.folder.id : folderEditId;
    if (folderModalMode === 'create' && folderAssignSessionId && folderId) {
      const r2 = await fetch(`/api/sessions/${encodeURIComponent(folderAssignSessionId)}/folder`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ folderId }),
      });
      const j2 = await r2.json().catch(() => ({}));
      if (!r2.ok || !j2.ok) throw new Error(j2.error || 'Папка создана, но не удалось переместить сессию');
      j = j2;
    }
    applyOrganizerState(j);
    hideModal('folderModal');
    toast(folderModalMode === 'rename' ? 'Папка переименована' : (folderAssignSessionId ? 'Папка создана — сессия перемещена' : 'Папка создана'));
  } catch (e) {
    toast(e.message || 'Не удалось сохранить папку', true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function deleteSessionFolder(folderId) {
  const f = sessionFolderById(folderId);
  if (!f) return;
  const count = (state.sessions || []).filter((s) => s && s.folderId === folderId).length;
  const yes = await showConfirm({
    title: 'Удалить папку?',
    text: `Папка «${f.name}» будет удалена. ${count ? `Сессии из неё (${count}) останутся и перейдут в «Без папки».` : 'Сессий в ней нет.'}`,
    okLabel: 'Удалить',
  });
  if (!yes) return;
  try {
    const r = await fetch(`/api/session-folders/${encodeURIComponent(folderId)}`, { method: 'DELETE' });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(j.error || 'Не удалось удалить папку');
    applyOrganizerState(j);
    toast(count ? `Папка удалена · сессии (${count}) перенесены в «Без папки»` : 'Папка удалена');
  } catch (e) {
    toast(e.message || 'Не удалось удалить папку', true);
  }
}

function openHistory() {
  showModal('sessionsModal');
  const inp = $('#sessionsSearch');
  if (inp) inp.value = '';
  const clr = $('#sessionsSearchClear');
  if (clr) clr.classList.add('hidden');
  clearTimeout(sessionsSearchTimer);
  sessionsSearchSeq++;
  sessionsSearchQuery = '';
  sessionsSearchResults = null;
  sessionsSearchLoading = false;
  renderSessions();
  refreshSessions();
  if (inp) setTimeout(() => inp.focus(), 40);
}

/* ---------- Прогрессивный рендер истории большого чата ---------- */
let historyRenderSeq = 0;
let historyPending = null;

function renderHistoryMessage(m) {
  if (!m || m.hidden) return;
  if (m.role === 'user') addUserMessage(m.content, m.attachments, true, m.mid || '');
  else if (m.role === 'assistant') addAssistantFromHistory(m);
}

/** Досрочно дорисовать оставшуюся историю (например, перед отправкой нового сообщения). */
function flushHistoryRender() {
  if (!historyPending) return;
  const p = historyPending;
  historyPending = null;
  if (p.seq !== historyRenderSeq) return;
  while (p.index < p.items.length) renderHistoryMessage(p.items[p.index++]);
  scrollBottom(true);
}

function renderHistoryStep(seq) {
  if (seq !== historyRenderSeq) return;
  const p = historyPending;
  if (!p || p.seq !== seq) return;
  const t0 = performance.now();
  // Рендерим пачками с бюджетом ~14 мс на кадр, чтобы большой чат не подвешивал UI
  while (p.index < p.items.length) {
    renderHistoryMessage(p.items[p.index++]);
    if (performance.now() - t0 > 14) break;
  }
  if (seq !== historyRenderSeq) return;
  if (p.index < p.items.length) {
    requestAnimationFrame(() => renderHistoryStep(seq));
  } else {
    historyPending = null;
    scrollBottom(true);
    updateContextIndicator();
  }
}

function normalizeTodoList(list) {
  return Array.isArray(list) ? list.map((t) => ({ id: t.id, text: String((t && t.text) || ''), done: !!(t && t.done) })) : [];
}

/** Применить метаданные сессии (цель, план, задачи, боты, папка, название) к текущему виду. */
function applySessionMetaToState(meta) {
  const m = meta || {};
  state.sessionWorkspace = m.workspace || null;
  state.goal = m.goal || null;
  state.plan = m.plan || null;
  state.todos = normalizeTodoList(m.todos);
  renderGoalBar();
  renderPlanBar();
  renderTodoBar();
  const rawBotIds = Array.isArray(m.currentBotIds) ? m.currentBotIds.slice() : [];
  state.currentBotIds = state.botsLoaded
    ? rawBotIds.filter((bid) => (state.bots || []).some((b) => b.id === bid))
    : rawBotIds;
  applySessionWorkspaceUi();
  updateBotUi();
  $('#chatTitle').textContent = m.title || 'Чат';
  loadSlashDynamic();
}

/** Показать транскрипт активного прогона (живой DOM, ход продолжает идти) и восстановить его live-статистику. */
function applyRunMetaToState(run) {
  applySessionMetaToState(run);
  state.sessionUsage = null;
  refreshSessionUsage(true);
  state.liveTurn = run.liveTurn || null;
  state.liveCall = run.liveCall || null;
  state.liveContextExact = !!run.liveContextExact;
  state.liveContextAt = Number(run.liveContextAt) || 0;
  state.liveContextFloor = Number(run.liveContextFloor) || 0;
  state.contextUsed = Number(run.contextUsed) || 0;
  state.contextSource = run.contextSource || 'none';
  state.contextMeta = run.contextMeta ? { ...run.contextMeta } : { messages: 0, chars: 0, compressed: false };
  state.activeUi = run.ui || null;
  state.activeUserMsgEl = run.userMsgEl || null;
}

/** Переключить #chat на готовый .chat-inner (транскрипт другой сессии), не уничтожая прежний DOM. */
function mountTranscriptInner(inner) {
  chatEl.innerHTML = '';
  chatEl.appendChild(inner);
  try { chatEl.scrollTop = chatEl.scrollHeight; } catch { /* */ }
}

function mountFreshInner() {
  chatEl.innerHTML = '';
  const inner = createChatInner();
  chatEl.appendChild(inner);
  return inner;
}

/** Показать живую сессию, которая уже выполняется в этом окне (транскрипт продолжает расти). */
function showLiveSessionRun(id, liveRun) {
  historyRenderSeq++;
  historyPending = null;
  if (state.subagentViewId) closeSubagentView();
  hideModal('subagentsModal');
  state.sessionId = id;
  draftRun = null;
  viewRun = liveRun;
  mountTranscriptInner(liveRun.inner);
  switchBrowserSession(browserKeyForSession(id));
  applyRunMetaToState(liveRun);
  setStreaming(true, liveRun);
  updateContextIndicator();
  renderSessions();
  closeSidebarMobile();
  renderQueue();
  updateSubagentFab();
  try { updateSessionWorkingIndicators(); } catch { /* */ }
}

/** Показать сессию между ходами очереди (ход завершился в фоне, следующий ещё не стартовал). */
function showPendingSessionView(id, pendingView) {
  historyRenderSeq++;
  historyPending = null;
  if (state.subagentViewId) closeSubagentView();
  hideModal('subagentsModal');
  state.sessionId = id;
  draftRun = null;
  viewRun = null;
  pendingViews.delete(id);
  mountTranscriptInner(pendingView.inner);
  switchBrowserSession(browserKeyForSession(id));
  applySessionMetaToState(pendingView.meta || {});
  state.sessionUsage = null;
  refreshSessionUsage(true);
  state.liveTurn = null;
  state.liveCall = null;
  state.liveContextExact = false;
  state.activeUi = null;
  state.activeUserMsgEl = null;
  setStreaming(false);
  updateContextIndicator();
  renderSessions();
  closeSidebarMobile();
  renderQueue();
  updateSubagentFab();
  try { updateSessionWorkingIndicators(); } catch { /* */ }
}

async function openSession(id) {
  // Сессия уже выполняется в этом окне (или ждёт следующий ход очереди) — показываем её живой транскрипт.
  // Другие сессии при этом продолжают работать в фоне.
  for (let attempt = 0; attempt < 3; attempt++) {
    const liveRun = activeRuns.get(id) || null;
    if (liveRun) { showLiveSessionRun(id, liveRun); return; }
    const pendingView = pendingViews.get(id) || null;
    if (pendingView) { showPendingSessionView(id, pendingView); return; }
    const seq = ++historyRenderSeq;
    historyPending = null;
    const fetchStartedAt = Date.now();
    let s;
    try { s = await (await fetch('/api/sessions/' + id)).json(); } catch { return; }
    if (seq !== historyRenderSeq) return; // пользователь уже открыл другую сессию
    // Пока грузилась история, в сессии мог стартовать или завершиться ход — показываем актуальное состояние
    const lateRun = activeRuns.get(id) || null;
    if (lateRun) { showLiveSessionRun(id, lateRun); return; }
    const latePending = pendingViews.get(id) || null;
    if (latePending) { showPendingSessionView(id, latePending); return; }
    if ((sessionRunEndedAt.get(id) || 0) > fetchStartedAt) continue; // ход завершился во время загрузки — перечитываем историю
    if (s.error) { toast(s.error, true); return; }
    const rawBotIds = Array.isArray(s.botIds) ? s.botIds.slice() : (s.botId ? [s.botId] : []);
    if (rawBotIds.length && !state.botsLoaded) {
      await refreshBots({ renderList: false });
      if (seq !== historyRenderSeq) return;
    }
    if (state.subagentViewId) closeSubagentView();
    hideModal('subagentsModal');
    state.sessionId = id;
    viewRun = null;
    draftRun = null;
    state.sessionWorkspace = s.workspace || null;
    switchBrowserSession(browserKeyForSession(id));
    state.goal = s.goal || null;
    state.plan = s.plan || null;
    state.todos = normalizeTodoList(s.todos);
    renderTodoBar();
    state.liveTurn = null;
    state.liveCall = null;
    state.liveContextExact = false;
    state.liveContextAt = 0;
    state.activeUi = null;
    state.activeUserMsgEl = null;
    state.sessionUsage = null;
    refreshSessionUsage(true);
    renderGoalBar();
    renderPlanBar();
    loadSlashDynamic(); // у сессии может быть своя рабочая папка со своими командами
    // Если список ботов загружен и кто-то из ботов сессии удалён — не держим битую ссылку
    // (при следующем сообщении сессия очистится на сервере). Если загрузить список не удалось — сохраняем id.
    state.currentBotIds = state.botsLoaded
      ? rawBotIds.filter((bid) => (state.bots || []).some((b) => b.id === bid))
      : rawBotIds;
    applySessionWorkspaceUi();
    updateBotUi();
    $('#chatTitle').textContent = s.title || 'Чат';
    hideEmpty();
    mountFreshInner(); // новый контейнер: DOM фоновых прогонов других сессий не затирается
    setStreaming(false); // эта сессия не выполняется (фоновые сессии не считаются)
    applyContextFromSession(s);
    const items = buildHistoryItems(s.messages || []);
    historyPending = { items, index: 0, seq };
    renderHistoryStep(seq);
    renderSessions();
    closeSidebarMobile();
    renderQueue();
    updateSubagentFab();
    try { updateSessionWorkingIndicators(); } catch { /* */ }
    return;
  }
}

function newChat() {
  if (state.subagentViewId) closeSubagentView();
  hideModal('subagentsModal');
  historyRenderSeq++;
  historyPending = null;
  viewRun = null;
  state.sessionId = null;
  resetBrowserSessionForNewChat();
  draftRun = null;
  state.sessionWorkspace = null;
  state.currentBotIds = [];
  state.queueEditId = null;
  state.goal = null;
  state.plan = null;
  state.todos = [];
  renderGoalBar();
  renderPlanBar();
  renderTodoBar();
  loadSlashDynamic();
  updateBotUi();
  state.contextUsed = 0;
  state.contextSource = 'none';
  state.contextMeta = { messages: 0, chars: 0, compressed: false };
  state.liveTurn = null;
  state.liveCall = null;
  state.liveContextExact = false;
  state.liveContextFloor = 0;
  state.liveContextAt = 0;
  state.activeUi = null;
  state.activeUserMsgEl = null;
  state.sessionUsage = null;
  applySessionWorkspaceUi();
  $('#chatTitle').textContent = 'Новый чат';
  showEmpty();
  setStreaming(false);
  renderSessions();
  closeSidebarMobile();
  renderQueue();
  updateSubagentFab();
  updateContextIndicator();
  try { updateSessionWorkingIndicators(); } catch { /* */ }
}

/* ---------- Рабочая папка сессии (у каждой сессии своя) ---------- */
let sessionWsEditId = null; // id редактируемой сессии; null — текущий новый чат

function openSessionWs(sessionId) {
  if (sessionId !== undefined) {
    sessionWsEditId = sessionId || null;
    const s = state.sessions.find((x) => x.id === sessionId);
    const cur = s ? (s.workspace || '') : '';
    renderSessionWsModal(cur, sessionId);
  } else {
    sessionWsEditId = state.sessionId || null;
    renderSessionWsModal(state.sessionWorkspace || '', state.sessionId || null);
  }
  showModal('sessionWsModal');
  setTimeout(() => $('#sessionWsPath').focus(), 80);
}

function renderSessionWsModal(cur, sid) {
  const def = state.status?.settings?.workspace || state.status?.settings?.appRoot || '';
  const s = sid ? state.sessions.find((x) => x.id === sid) : null;
  $('#sessionWsPath').value = cur || '';
  $('#sessionWsPath').placeholder = 'Пусто — папка по умолчанию';
  $('#sessionWsPath').title = cur || (def ? `По умолчанию: ${def}` : 'Пусто — папка по умолчанию');
  $('#sessionWsInfo').textContent = sid
    ? `Рабочая папка для сессии «${s ? s.title : sid}»: здесь агент читает/пишет файлы, запускает терминал и фоновые процессы, ведёт agent.md. Пустое поле — папка по умолчанию.`
    : 'Рабочая папка для нового чата: она сохранится за сессией. Здесь агент работает с файлами, терминалом, процессами и agent.md. Пустое поле — папка по умолчанию.';
  $('#sessionWsCurrent').textContent = cur
    ? `Сейчас: ${cur}`
    : `Сейчас: папка по умолчанию${def ? ' (' + def + ')' : ''}`;
}

async function saveSessionWs(preset) {
  const raw = preset !== undefined ? String(preset || '').trim() : $('#sessionWsPath').value.trim();
  const sid = sessionWsEditId;
  try {
    const r = await fetch('/api/sessions/workspace', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: sid || null, workspace: raw || '' }),
    });
    const j = await r.json();
    if (!r.ok || !j.ok) { toast(j.error || 'Не удалось сохранить папку', true); return; }
    const ws = j.workspace || null;
    if (sid) {
      const s = state.sessions.find((x) => x.id === sid);
      if (s) s.workspace = ws;
      if (sid === state.sessionId) state.sessionWorkspace = ws;
    } else {
      state.sessionWorkspace = ws; // новый чат: применится при первом сообщении
    }
    hideModal('sessionWsModal');
    const def = state.status?.settings?.workspace || state.status?.settings?.appRoot || '';
    toast(ws ? `Рабочая папка сессии: ${ws}` : `Сессия использует папку по умолчанию${def ? ': ' + def : ''}`);
    applySessionWorkspaceUi();
    refreshSessions();
    loadSlashDynamic(); // свои команды зависят от рабочей папки (.opencode/commands, .ferst/commands)
  } catch (e) {
    toast('Ошибка: ' + e.message, true);
  }
}

/* ---------- Статус / настройки ---------- */
async function refreshStatus() {
  try {
    const st = await (await fetch('/api/status')).json();
    state.status = st;
    applyUiPreferencesFromStatus(st);
    if (st.settings && ['auto', 'none', 'low', 'high', 'xhigh'].includes(st.settings.effort)) state.composerEffort = st.settings.effort;
    try { syncComposerModeUi(); } catch { /* */ }
    if (st.profile && st.profile.id) {
      // Сервер подтверждает фактический профиль (лечит устаревший id в localStorage)
      if (FERST_PROFILE && FERST_PROFILE !== st.profile.id) rememberProfileId(st.profile.id);
      if (state.profileId !== st.profile.id) { state.profileId = st.profile.id; renderProfileSwitcher(); }
    }
    updateContextIndicator();
    const pill = $('#statusPill');
    pill.classList.remove('ok', 'err');
    if (st.engine.ok) {
      pill.classList.add('ok');
      $('#statusTxt').textContent = st.engine.model || 'движок';
      const ctxLen = st.engine.context_length ? `\nКонтекст модели: ${st.engine.context_length.toLocaleString('ru-RU')} токенов` : '';
      pill.title = `${st.engine.baseUrl}\nМодели: ${(st.engine.models || []).join(', ')}${ctxLen}`;
    } else {
      pill.classList.add('err');
      $('#statusTxt').textContent = 'движок недоступен';
      pill.title = st.engine.error || '';
    }
    if (st.memory) {
      const mem = st.memory;
      $('#memStats').textContent = mem.activeFacts ? `${mem.activeFacts} ф.` : `${mem.chunks || 0} чн.`;
      const btnMem = $('#btnMemory');
      if (btnMem) btnMem.title = `Память: ${mem.mode} · фактов ${mem.activeFacts || 0} (всего ${mem.facts || 0}) · событий ${mem.events || 0} · саммари ${mem.summaries || 0} · фрагментов ${mem.chunks || 0}`;
    }
    $('#toolStats').textContent = `${st.tools.length}`;
    const lib = st.library || { active: true, files: 0, enabled: 0 };
    if ($('#libStats')) {
      $('#libStats').textContent = lib.active === false ? 'выкл' : (lib.files ? `${lib.enabled}/${lib.files}` : '');
    }
    const libDock = document.querySelector('.dock-ic[data-act="library"]');
    if (libDock) {
      const off = lib.active === false;
      libDock.classList.toggle('lib-disabled', off);
      libDock.title = off ? 'Библиотека выключена (нажми, чтобы открыть и включить)' : 'Библиотека — база знаний';
    }
    if (st.tasks && $('#taskStats')) {
      const active = (st.tasks.queued || 0) + (st.tasks.running || 0) + (st.tasks.waiting || 0);
      $('#taskStats').textContent = active ? `${active}` : '';
    }
    if (st.evolution) {
      $('#evoStats').textContent = `${st.evolution.skills} нав.`;
      $('#evoBadge').classList.toggle('hidden', !st.evolution.pendingProposals);
    }
    if (st.cron) {
      $('#cronStats').textContent = st.cron.jobs ? `${st.cron.enabled}/${st.cron.jobs}` : '';
    }
    if (st.background) {
      const b = st.background;
      $('#procStats').textContent = b.running ? `${b.running} выполн.` : (b.total ? `${b.total} заверш.` : '');
    }
    const stripDot = $('#stripDot');
    if (stripDot) stripDot.className = 'strip-dot ' + (st.engine.ok ? 'on' : 'err');
    applyVoiceSettings();
    applySessionWorkspaceUi();
  } catch {
    const pill = $('#statusPill');
    pill.classList.remove('ok');
    pill.classList.add('err');
    $('#statusTxt').textContent = 'нет связи';
  }
}

/* ---------- Сохранённые модели (общий список; активная модель — у каждого профиля своя) ---------- */
const MODEL_DEFAULTS = { local: 'http://localhost:8080', cloud: 'https://api.openai.com' };
const MODEL_PROTOCOLS = ['openai', 'anthropic', 'responses'];
const modelsState = { list: [], activeId: null, loaded: false, editingId: null, draft: null, actionModels: {}, fallbackModels: [], budget: {} };
const ACTION_MODELS = [
  { key: 'subagent', label: 'Суб-агенты', hint: 'delegate_task, /bg и фоновые суб-агенты' },
  { key: 'compression', label: 'Сжатие контекста', hint: 'саммари истории, /compact и сжатие длинного хода' },
  { key: 'reflection', label: 'Авторефлексия и /refine', hint: 'извлечение фактов и саммари памяти' },
  { key: 'curator', label: 'Куратор и супервизор', hint: 'архив инструментов, работа с памятью, проверка хода' },
  { key: 'goalJudge', label: 'Судья цели (/goal)', hint: 'оценка прогресса долгосрочной цели' },
  { key: 'toolforge', label: 'Автосоздание инструментов', hint: 'ToolForge: новые инструменты по повторяющимся операциям' },
  { key: 'liveChat', label: 'Живое общение', hint: 'инициативные сообщения агента по расписанию' },
  { key: 'cron', label: 'Cron-задачи', hint: 'выполнение задач по расписанию' },
  { key: 'background', label: 'Фоновые процессы', hint: 'продолжение диалога после завершения фоновой команды' },
  { key: 'assist', label: 'Заметки, книги и ZIM', hint: 'вспомогательные ответы ИИ в заметках и читалке' },
];

function renderActionModelsUi() {
  const box = $('#actionModelsList');
  if (!box) return;
  const list = modelsState.list || [];
  const active = list.find((m) => m.id === modelsState.activeId) || null;
  const validIds = new Set(list.map((m) => m.id));
  for (const k of Object.keys(modelsState.actionModels || {})) {
    if (modelsState.actionModels[k] && !validIds.has(modelsState.actionModels[k])) delete modelsState.actionModels[k];
  }
  box.innerHTML = '';
  for (const a of ACTION_MODELS) {
    const row = document.createElement('label');
    row.className = 'action-model-row';
    const txt = document.createElement('span');
    txt.className = 'action-model-text';
    const b = document.createElement('b');
    b.textContent = a.label;
    const em = document.createElement('em');
    em.textContent = a.hint;
    txt.appendChild(b); txt.appendChild(em);
    const sel = document.createElement('select');
    sel.dataset.actionModel = a.key;
    sel.setAttribute('aria-label', a.label);
    const baseOpt = document.createElement('option');
    baseOpt.value = '';
    baseOpt.textContent = 'Как основная' + (active ? ` — ${active.name || active.model || active.id}` : ' модель');
    sel.appendChild(baseOpt);
    for (const m of list) {
      const opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = (m.name || m.model || m.id) + (m.id === modelsState.activeId ? ' (активна)' : '');
      sel.appendChild(opt);
    }
    sel.value = modelsState.actionModels[a.key] || '';
    sel.addEventListener('change', () => {
      if (sel.value) modelsState.actionModels[a.key] = sel.value;
      else delete modelsState.actionModels[a.key];
    });
    row.appendChild(txt); row.appendChild(sel);
    box.appendChild(row);
  }
  renderFallbackModelsUi();
}

function modelProtocolDefaultUrl(protocol, type) {
  if (protocol === 'anthropic') return 'https://api.anthropic.com';
  if (protocol === 'responses') return type === 'local' ? 'http://localhost:8080' : 'https://api.openai.com';
  return type === 'cloud' ? MODEL_DEFAULTS.cloud : MODEL_DEFAULTS.local;
}
function modelProtocolHint(protocol) {
  if (protocol === 'anthropic') return 'Anthropic native Messages API: POST /v1/messages, заголовки x-api-key + anthropic-version, потоковые события content_block_delta/tool_use. Подходит для api.anthropic.com и Anthropic-совместимых прокси.';
  if (protocol === 'responses') return 'OpenAI Responses API (Codex): POST /v1/responses, input/function_call/function_call_output, потоковые события response.output_text.delta и response.function_call_arguments.delta. Подходит для OpenAI Responses и Codex-совместимых API.';
  return 'OpenAI-совместимый Chat Completions: POST /v1/chat/completions (Basalt, LM Studio, Ollama, OpenAI, OpenRouter, DeepSeek и др.).';
}
function modelProtocolBadge(m) {
  if (!m) return '';
  if (m.protocol === 'anthropic') return 'Anthropic';
  if (m.protocol === 'responses') return 'Responses';
  return '';
}

function modelTypeHint(type) {
  return type === 'cloud'
    ? 'Облачная модель: запросы идут на внешний OpenAI-совместимый API (OpenAI, OpenRouter, DeepSeek, Groq, Together и др.). Нужны адрес API, модель и токен/API-ключ.'
    : 'Локальная модель: любой OpenAI-совместимый движок на этом компьютере — Basalt, LM Studio, Ollama, llama.cpp, vLLM, Jan и др. Укажи адрес и модель; токен нужен, только если движок его требует.';
}

async function loadModels() {
  try {
    const r = await fetch('/api/models');
    if (r.ok) {
      const j = await r.json();
      modelsState.list = Array.isArray(j.models) ? j.models : [];
      modelsState.activeId = j.activeId || null;
      modelsState.loaded = true;
    }
  } catch { /* остаёмся на кэше */ }
  renderModelsList();
  return modelsState.list;
}

function renderModelsList() {
  renderOpenCodeSettingsHint();
  const box = $('#modelsList');
  if (!box) return;
  const list = modelsState.list || [];
  if (!list.length) {
    box.innerHTML = '<div class="models-empty">Сохранённых моделей пока нет — нажми «Добавить модель», чтобы подключить локальный движок или облачный API, или «Модели OpenCode…».</div>';
    renderActionModelsUi();
    return;
  }
  box.innerHTML = '';
  for (const m of list) {
    const row = document.createElement('div');
    row.className = 'model-row' + (m.id === modelsState.activeId ? ' active' : '');
    row.dataset.modelId = m.id;
    const main = document.createElement('div');
    main.className = 'model-main';
    const title = document.createElement('div');
    title.className = 'model-title';
    title.innerHTML = `<span>${escapeHtml(m.name || 'Модель')}</span>` +
      (m.source === 'opencode' ? '<span class="model-badge opencode" title="Подключена из OpenCode">OpenCode</span>' : '') +
      (modelProtocolBadge(m) ? `<span class="model-badge" title="Протокол API: ${escapeHtml(modelProtocolBadge(m))}">${escapeHtml(modelProtocolBadge(m))}</span>` : '') +
      (m.promptCaching ? '<span class="model-badge" title="Включено кэширование промпта">кэш</span>' : '') +
      `<span class="model-badge ${m.type === 'cloud' ? 'cloud' : ''}">${m.type === 'cloud' ? 'облачная' : 'локальная'}</span>` +
      (m.id === modelsState.activeId ? '<span class="model-badge active">активна в профиле</span>' : '');
    const meta = document.createElement('div');
    meta.className = 'model-meta';
    const keyTxt = m.hasApiKey ? 'ключ ' + (m.apiKeyHint || 'сохранён') : 'без ключа';
    const ctxTxt = m.contextLength ? ` · контекст ${fmtContextShort(m.contextLength)}` : '';
    meta.textContent = `${m.model || 'авто-модель'}${ctxTxt} · ${m.baseUrl} · ${keyTxt}`;
    meta.title = meta.textContent;
    main.appendChild(title); main.appendChild(meta);
    const actions = document.createElement('div');
    actions.className = 'model-actions';
    if (m.id !== modelsState.activeId) {
      const act = document.createElement('button');
      act.type = 'button'; act.className = 'btn primary'; act.textContent = 'Выбрать';
      act.title = 'Сделать модель активной в текущем профиле';
      act.addEventListener('click', () => activateModel(m.id));
      actions.appendChild(act);
    }
    const edit = document.createElement('button');
    edit.type = 'button'; edit.className = 'btn'; edit.textContent = 'Изменить';
    edit.addEventListener('click', () => openModelEditor(m.id));
    actions.appendChild(edit);
    const del = document.createElement('button');
    del.type = 'button'; del.className = 'btn'; del.textContent = 'Удалить';
    del.addEventListener('click', () => deleteModel(m));
    actions.appendChild(del);
    row.appendChild(main); row.appendChild(actions);
    box.appendChild(row);
  }
  renderActionModelsUi();
}

async function activateModel(id) {
  if (!id || id === modelsState.activeId) return true;
  try {
    const r = await fetch(`/api/models/${encodeURIComponent(id)}/activate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) { toast(j.error || 'Не удалось переключить модель', true); return false; }
    modelsState.activeId = j.activeId || id;
    renderModelsList();
    const name = (j.model && j.model.name) || 'модель';
    if (j.engine && j.engine.ok) toast(`✅ Активна модель «${name}»: ${j.engine.model || 'движок'}`);
    else toast(`Модель «${name}» выбрана, но движок недоступен: ${(j.engine && j.engine.error) || ''}`, true);
    await refreshStatus();
    updateEngineInfoLine();
    return true;
  } catch (e) { toast('Ошибка: ' + e.message, true); return false; }
}

function updateEngineInfoLine() {
  const el = $('#setEngineInfo');
  if (!el) return;
  const st = state.status || {};
  const active = (modelsState.list || []).find((m) => m.id === modelsState.activeId);
  const ctxLen = st.engine && st.engine.context_length;
  const label = active ? `«${active.name}»` : 'модель не выбрана';
  el.textContent = st.engine && st.engine.ok
    ? `✅ Подключено: ${label} · ${st.engine.baseUrl} · модель ${st.engine.model}` +
      (ctxLen ? ` · контекст ${Number(ctxLen).toLocaleString('ru-RU')} токенов (сжатие истории при 80%)` : '')
    : `Нет связи (${label}): ${(st.engine && st.engine.error) || 'сервер не отвечал'}`;
}

function fillModelEditor() {
  const d = modelsState.draft;
  if (!d) return;
  const type = d.type === 'cloud' ? 'cloud' : 'local';
  const protocol = MODEL_PROTOCOLS.includes(d.protocol) ? d.protocol : 'openai';
  $('#modelEditorTitle').textContent = d.id ? 'Редактирование модели' : 'Новая модель';
  $('#mName').value = d.name || '';
  $('#mType').value = type;
  if ($('#mProtocol')) $('#mProtocol').value = protocol;
  if ($('#mPromptCaching')) $('#mPromptCaching').checked = d.promptCaching === true;
  if ($('#mProtocolHint')) $('#mProtocolHint').textContent = modelProtocolHint(protocol);
  $('#mBaseUrl').value = d.baseUrl || modelProtocolDefaultUrl(protocol, type);
  $('#mBaseUrl').placeholder = protocol === 'anthropic'
    ? 'https://api.anthropic.com (или Anthropic-совместимый прокси)'
    : (type === 'cloud'
      ? 'https://api.openai.com/v1 · https://openrouter.ai/api/v1 · https://api.deepseek.com/v1'
      : 'http://localhost:8080 · http://localhost:1234/v1 (LM Studio) · http://localhost:11434/v1 (Ollama)');
  $('#mModel').value = d.model || '';
  $('#mModel').placeholder = type === 'cloud'
    ? 'Например: gpt-4o-mini · claude-sonnet-4 · deepseek-chat (пусто — первая из /v1/models)'
    : 'Авто — первая из /v1/models, или имя модели';
  $('#mTypeHint').textContent = modelTypeHint(type);
  $('#mBaseLabel').textContent = protocol === 'anthropic'
    ? 'Адрес Anthropic API (Messages API)'
    : (protocol === 'responses'
      ? 'Адрес Responses / Codex API'
      : (type === 'cloud' ? 'Адрес облачного API (OpenAI-совместимый)' : 'Адрес локального движка (OpenAI-совместимый API)'));
  $('#mApiKey').value = d.apiKey || '';
  $('#mApiKey').type = 'password';
  $('#btnMToggleKey').textContent = 'Показать';
  const storedHint = d.hasApiKey && !d.clearApiKey ? (d.apiKeyHint || 'ключ сохранён') : '';
  $('#mApiKey').placeholder = d.clearApiKey
    ? 'Ключ будет удалён при сохранении — вставь новый, чтобы заменить'
    : storedHint
      ? `Ключ сохранён (${storedHint}) — оставь поле пустым, чтобы не менять; вставь новый, чтобы заменить`
      : (type === 'cloud' ? 'API-ключ облачного провайдера (sk-…, sk-or-… и т. п.)' : 'Токен движка (если требуется, иначе оставь пустым)');
  $('#btnMClearKey').classList.toggle('hidden', !(d.hasApiKey && !d.clearApiKey));
  const dl = $('#mModelList');
  if (dl) {
    const saved = (modelsState.list || []).find((m) => m.id === d.id);
    const models = (saved && d.id === modelsState.activeId) ? ((state.status && state.status.engine && state.status.engine.models) || []) : (d.suggested || []);
    dl.innerHTML = models.map((x) => `<option value="${escapeHtml(x)}"></option>`).join('');
  }
  const ti = $('#mTestInfo');
  if (ti) ti.textContent = '';
  const srcNote = $('#mSourceNote');
  if (srcNote) {
    const fromOc = d.source === 'opencode';
    srcNote.classList.toggle('hidden', !fromOc);
    srcNote.textContent = fromOc
      ? `Подключена из OpenCode (провайдер: ${d.opencodeProvider || '—'}). Ключ, адрес и контекст обновляются из OpenCode кнопкой «Синхронизировать ключи» — ручные правки этих полей могут быть перезаписаны.`
      : '';
  }
}

function openModelEditor(id) {
  const m = id ? (modelsState.list || []).find((x) => x.id === id) : null;
  if (id && !m) return;
  modelsState.editingId = m ? m.id : null;
  modelsState.draft = m
    ? { id: m.id, name: m.name || '', type: m.type, protocol: m.protocol || 'openai', promptCaching: m.promptCaching === true, baseUrl: m.baseUrl || '', model: m.model || '', apiKey: '', hasApiKey: !!m.hasApiKey, apiKeyHint: m.apiKeyHint || '', clearApiKey: false, suggested: [], source: m.source || 'manual', opencodeProvider: m.opencodeProvider || '' }
    : { id: null, name: '', type: 'local', protocol: 'openai', promptCaching: false, baseUrl: MODEL_DEFAULTS.local, model: '', apiKey: '', hasApiKey: false, apiKeyHint: '', clearApiKey: false, suggested: [], source: 'manual', opencodeProvider: '' };
  const ed = $('#modelEditor');
  if (ed) ed.classList.remove('hidden');
  fillModelEditor();
  try { ed.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch { /* */ }
  if ($('#mName')) $('#mName').focus();
}

function closeModelEditor() {
  modelsState.editingId = null;
  modelsState.draft = null;
  const ed = $('#modelEditor');
  if (ed) ed.classList.add('hidden');
}

function captureModelEditor() {
  const d = modelsState.draft;
  if (!d) return;
  const typed = $('#mApiKey').value.trim();
  d.name = $('#mName').value.trim();
  d.type = $('#mType').value === 'cloud' ? 'cloud' : 'local';
  d.protocol = ($('#mProtocol') && MODEL_PROTOCOLS.includes($('#mProtocol').value)) ? $('#mProtocol').value : 'openai';
  d.promptCaching = !!($('#mPromptCaching') && $('#mPromptCaching').checked);
  d.baseUrl = $('#mBaseUrl').value.trim();
  d.model = $('#mModel').value.trim() || null;
  d.apiKey = typed;
  if (typed) d.clearApiKey = false;
}

async function testModelFromEditor() {
  const d = modelsState.draft;
  if (!d) return;
  captureModelEditor();
  if (!d.baseUrl) { toast('Укажи адрес API', true); $('#mBaseUrl').focus(); return; }
  const info = $('#mTestInfo');
  const btn = $('#btnMTest');
  if (btn) btn.disabled = true;
  if (info) info.textContent = 'Проверяю подключение…';
  try {
    let r;
    if (d.id) {
      // сохранённая модель: пустой ключ = проверить с сохранённым ключом
      r = await fetch(`/api/models/${encodeURIComponent(d.id)}/test`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ baseUrl: d.baseUrl, model: d.model || null, apiKey: d.apiKey || '', protocol: d.protocol || 'openai', promptCaching: !!d.promptCaching }),
      });
    } else {
      r = await fetch('/api/engine/test', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: d.type, baseUrl: d.baseUrl, model: d.model || null, apiKey: d.apiKey || '', protocol: d.protocol || 'openai', promptCaching: !!d.promptCaching, useSavedKey: false }),
      });
    }
    const j = await r.json().catch(() => ({}));
    if (j.ok) {
      const n = Array.isArray(j.models) ? j.models.length : 0;
      if (info) info.textContent = `✅ Подключение работает: моделей ${n}${j.model ? ', выбрана «' + j.model + '»' : ''}${j.context_length ? ', контекст ' + Number(j.context_length).toLocaleString('ru-RU') + ' ток.' : ''}`;
      d.suggested = Array.isArray(j.models) ? j.models : [];
      const dl = $('#mModelList');
      if (dl) dl.innerHTML = d.suggested.map((x) => `<option value="${escapeHtml(x)}"></option>`).join('');
    } else if (info) info.textContent = `❌ ${j.error || 'не удалось подключиться'}`;
  } catch (e) { if (info) info.textContent = '❌ ' + e.message; }
  finally { if (btn) btn.disabled = false; }
}

async function saveModelFromEditor() {
  const d = modelsState.draft;
  if (!d) return;
  captureModelEditor();
  if (!d.baseUrl) { toast('Укажи адрес API', true); $('#mBaseUrl').focus(); return; }
  const btn = $('#btnMSave');
  if (btn) btn.disabled = true;
  try {
    let r;
    if (d.id) {
      const body = { name: d.name, type: d.type, baseUrl: d.baseUrl, model: d.model || null, protocol: d.protocol || 'openai', promptCaching: !!d.promptCaching };
      if (d.apiKey) body.apiKey = d.apiKey;
      if (d.clearApiKey) body.clearApiKey = true;
      r = await fetch(`/api/models/${encodeURIComponent(d.id)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    } else {
      r = await fetch('/api/models', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: d.name, type: d.type, baseUrl: d.baseUrl, model: d.model || null, apiKey: d.apiKey || '', protocol: d.protocol || 'openai', promptCaching: !!d.promptCaching }),
      });
    }
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) { toast(j.error || 'Не удалось сохранить модель', true); return; }
    modelsState.list = Array.isArray(j.models) ? j.models : modelsState.list;
    modelsState.activeId = j.activeId || modelsState.activeId;
    closeModelEditor();
    renderModelsList();
    toast(d.id ? `Модель «${(j.model && j.model.name) || d.name}» сохранена` : `Модель «${(j.model && j.model.name) || d.name}» добавлена в список`);
    await refreshStatus();
    updateEngineInfoLine();
  } catch (e) { toast('Ошибка сохранения модели: ' + e.message, true); }
  finally { if (btn) btn.disabled = false; }
}

async function deleteModel(m) {
  if (!m) return;
  const ok = await showConfirm({
    title: 'Удалить модель из списка?',
    text: `Модель «${m.name}» будет удалена из общего списка (вместе с API-ключом). Профили, где она была активной, переключатся на первую доступную модель.`,
    okLabel: 'Удалить', cancelLabel: 'Отмена',
  });
  if (!ok) return;
  try {
    const r = await fetch(`/api/models/${encodeURIComponent(m.id)}`, { method: 'DELETE' });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) { toast(j.error || 'Не удалось удалить модель', true); return; }
    modelsState.list = Array.isArray(j.models) ? j.models : [];
    modelsState.activeId = j.activeId || null;
    if (modelsState.editingId === m.id) closeModelEditor();
    renderModelsList();
    toast(`Модель «${m.name}» удалена`);
    await refreshStatus();
    updateEngineInfoLine();
  } catch (e) { toast('Ошибка: ' + e.message, true); }
}

/* ---------- OpenCode: подключение моделей из локальной конфигурации OpenCode ---------- */
const opencodeState = { data: null, loading: false, error: '', search: '', filter: 'all', selected: new Set(), busy: false };

function fmtContextShort(n) {
  const v = Number(n) || 0;
  if (!v) return '';
  if (v >= 1000000) {
    const m = v / 1000000;
    return (Math.abs(m - Math.round(m)) < 0.05 ? String(Math.round(m)) : m.toFixed(1).replace('.', ',')) + 'M';
  }
  if (v >= 1000) return Math.round(v / 1000) + 'K';
  return String(v);
}

function renderOpenCodeSettingsHint() {
  const el = $('#opencodeHint');
  if (!el) return;
  const linked = (modelsState.list || []).filter((m) => m.source === 'opencode');
  if (linked.length) {
    const provs = [...new Set(linked.map((m) => m.opencodeProvider).filter(Boolean))];
    el.textContent = `Подключено моделей OpenCode: ${linked.length}${provs.length ? ` (${provs.join(', ')})` : ''}. Ключи и адреса обновляются из конфигурации OpenCode.`;
  } else {
    el.textContent = 'Провайдеры, ключи и модели из OpenCode — подключение в один клик.';
  }
}

function refreshOpenCodeActiveFlags() {
  const data = opencodeState.data;
  if (!data) return;
  for (const m of data.models || []) m.active = !!(m.connectedId && modelsState.activeId && m.connectedId === modelsState.activeId);
  data.connected = (data.models || []).filter((x) => x.connectedId).length;
}

function getOpenCodeVisibleGroups() {
  const data = opencodeState.data;
  if (!data) return [];
  const q = opencodeState.search.trim().toLowerCase();
  const filter = opencodeState.filter;
  const groups = [];
  for (const p of data.providers || []) {
    const models = (data.models || []).filter((x) => {
      if (x.provider !== p.id) return false;
      if (filter === 'new' && x.connectedId) return false;
      if (filter === 'connected' && !x.connectedId) return false;
      if (!q) return true;
      return `${p.name} ${p.id} ${x.name} ${x.id}`.toLowerCase().includes(q);
    });
    if (models.length) groups.push({ provider: p, models });
  }
  return groups;
}

function renderOpenCodeIntro() {
  const el = $('#opencodeIntro');
  if (!el) return;
  const data = opencodeState.data;
  if (opencodeState.loading && !data) { el.textContent = 'Читаю конфигурацию OpenCode…'; return; }
  if (opencodeState.error && !data) { el.textContent = 'Не удалось прочитать OpenCode: ' + opencodeState.error; return; }
  if (!data) { el.textContent = 'Конфигурация OpenCode не загружена.'; return; }
  const parts = [];
  if (data.configPath) parts.push(`Конфигурация OpenCode: ${data.configPath}.`);
  else parts.push(`Файл OpenCode не найден (искали: ${(data.configPathsTried || []).join(', ') || '—'}).`);
  if (data.available) {
    parts.push('Отметь нужные модели и нажми «Подключить выбранные» — они появятся в сохранённых моделях INFINITY-AGENT и станут доступны агенту. Ключи читаются локально из OpenCode и хранятся только в data/models.json на этом ПК.');
  } else if (data.configFound) {
    parts.push('В конфигурации OpenCode не найдено провайдеров с адресом API (options.baseURL) и списком моделей. Настрой провайдера в OpenCode и нажми «Обновить».');
  }
  if (opencodeState.error && data) parts.push('⚠ Не удалось обновить: ' + opencodeState.error);
  if (data.errors && data.errors.length) parts.push('⚠ ' + data.errors.join('; '));
  el.textContent = parts.join(' ');
}

function renderOpenCodeMeta() {
  const el = $('#opencodeMeta');
  if (!el) return;
  const data = opencodeState.data;
  if (!data) { el.textContent = ''; return; }
  const parts = [];
  if (data.available) {
    parts.push(`Провайдеров: ${data.providers.length}`);
    parts.push(`Моделей: ${data.total}`);
    parts.push(`Подключено: ${data.connected}`);
    if (data.authPaths && data.authPaths.length) parts.push(`auth.json: ${data.authPaths.length}`);
  } else if (data.configFound) {
    parts.push('Провайдеры OpenCode не найдены');
  } else {
    parts.push('OpenCode не обнаружен');
  }
  el.textContent = parts.join(' · ');
}

function openCodeModelTagsHtml(x) {
  const tags = [];
  if (x.contextLength) {
    tags.push(`<span class="oc-tag" title="${escapeHtml(Number(x.contextLength).toLocaleString('ru-RU'))} токенов контекста">контекст ${escapeHtml(fmtContextShort(x.contextLength))}</span>`);
  }
  if (x.reasoning) tags.push('<span class="oc-tag reason" title="Модель поддерживает рассуждения (reasoning)">рассуждения</span>');
  if (x.vision) tags.push('<span class="oc-tag vision" title="Модель понимает изображения">изображения</span>');
  return tags.join('');
}

function renderOpenCodeBody(preserveScroll = false) {
  const box = $('#opencodeBody');
  if (!box) return;
  const prevScroll = preserveScroll ? box.scrollTop : 0;
  const data = opencodeState.data;
  if (opencodeState.loading && !data) { box.innerHTML = '<div class="sessions-empty">Загрузка…</div>'; return; }
  if (!data) {
    box.innerHTML = `<div class="oc-notice${opencodeState.error ? ' error' : ''}">${escapeHtml(opencodeState.error || 'Нет данных OpenCode')}</div>`;
    return;
  }
  if (!data.available) {
    const paths = (data.configPathsTried || []).map((p) => `<code>${escapeHtml(p)}</code>`).join('<br>');
    box.innerHTML = `<div class="oc-notice">${data.configFound
      ? 'Провайдеры OpenCode не найдены. Нужны записи provider[].options.baseURL + models (или providers[].settings.baseURL + models).'
      : 'Конфигурация OpenCode не найдена. Ожидаемые файлы:<br>' + (paths || '—') + '<br>Настрой провайдера в OpenCode и нажми «Обновить».'}</div>`;
    return;
  }
  const groups = getOpenCodeVisibleGroups();
  if (!groups.length) {
    const q = opencodeState.search.trim();
    let text = 'Ничего не найдено.';
    if (q) text = `По запросу «${q}» ничего не найдено.`;
    else if (opencodeState.filter === 'new') text = 'Все модели OpenCode уже подключены.';
    else if (opencodeState.filter === 'connected') text = 'Пока нет подключённых моделей OpenCode — отметь их во вкладке «Все» или «Не подключённые».';
    box.innerHTML = `<div class="sessions-empty">${escapeHtml(text)}</div>`;
    return;
  }
  box.innerHTML = '';
  for (const { provider: p, models } of groups) {
    const sec = document.createElement('section');
    sec.className = 'oc-provider';
    const visibleNew = models.filter((x) => !x.connectedId).length;
    const visibleSelected = models.filter((x) => !x.connectedId && opencodeState.selected.has(x.key)).length;
    const head = document.createElement('div');
    head.className = 'oc-provider-head';
    const keyTxt = p.hasApiKey ? (/^opencode/.test(String(p.keySource || '')) ? 'аккаунт OpenCode' : 'ключ из OpenCode') : 'без ключа';
    const protoTxt = p.protocol === 'anthropic' ? ' · Anthropic SDK (через OpenAI-совместимый шлюз)' : '';
    head.innerHTML = `<div class="oc-provider-info">
        <div class="oc-provider-name"><b>${escapeHtml(p.name)}</b><span class="oc-provider-id">${escapeHtml(p.id)}</span><span class="model-badge">${keyTxt}</span></div>
        <div class="oc-provider-meta">${escapeHtml(p.baseUrl)} · моделей в OpenCode: ${Number(p.modelCount) || models.length}${escapeHtml(protoTxt)}</div>
      </div>
      <div class="oc-provider-actions">
        <button class="btn" type="button" data-oc-select="all" data-oc-provider="${escapeHtml(p.id)}"${visibleNew ? '' : ' disabled'}>Выбрать видимые${visibleNew ? ' (' + visibleNew + ')' : ''}</button>
        <button class="btn" type="button" data-oc-select="none" data-oc-provider="${escapeHtml(p.id)}"${visibleSelected ? '' : ' disabled'}>Снять</button>
      </div>`;
    const modelsBox = document.createElement('div');
    modelsBox.className = 'oc-models';
    for (const x of models) {
      const connected = !!x.connectedId;
      const active = !!x.active;
      const selected = !connected && opencodeState.selected.has(x.key);
      const row = document.createElement('div');
      row.className = 'oc-model' + (connected ? ' connected' : '') + (active ? ' active-model' : '') + (selected ? ' selected' : '');
      row.dataset.ocKey = x.key;
      const idLine = x.name !== x.id ? escapeHtml(x.id) : '';
      const actions = connected
        ? `<span class="model-badge active">${active ? 'активна' : 'подключена'}</span>${active ? '' : `<button class="btn" type="button" data-oc-activate="${escapeHtml(x.connectedId)}">Сделать активной</button>`}`
        : '';
      row.innerHTML = `<label class="oc-model-pick" title="${connected ? 'Уже подключена в INFINITY-AGENT' : 'Отметить для подключения'}">
          <input class="oc-checkbox" type="checkbox" data-oc-key="${escapeHtml(x.key)}"${connected ? ' checked disabled' : (selected ? ' checked' : '')}>
          <span class="oc-model-main">
            <span class="oc-model-name">${escapeHtml(x.name || x.id)}${openCodeModelTagsHtml(x)}</span>
            ${idLine ? `<span class="oc-model-id">${idLine}</span>` : ''}
          </span>
        </label>
        <div class="oc-model-actions">${actions}</div>`;
      modelsBox.appendChild(row);
    }
    sec.appendChild(head);
    sec.appendChild(modelsBox);
    box.appendChild(sec);
  }
  box.scrollTop = prevScroll;
}

function renderOpenCodeSelectionUi() {
  const data = opencodeState.data;
  const connectedCount = data ? (data.models || []).filter((m) => m.connectedId).length : 0;
  const sel = opencodeState.selected.size;
  const selEl = $('#opencodeSelected');
  if (selEl) selEl.textContent = sel ? `Выбрано моделей: ${sel}` : (connectedCount ? `Подключено моделей OpenCode: ${connectedCount}` : 'Отметь модели для подключения');
  const connectBtn = $('#btnOpenCodeConnect');
  if (connectBtn) {
    connectBtn.disabled = opencodeState.busy || opencodeState.loading || !sel;
    connectBtn.textContent = sel ? `Подключить выбранные (${sel})` : 'Подключить выбранные';
  }
  const refreshBtn = $('#btnOpenCodeRefresh');
  if (refreshBtn) refreshBtn.disabled = opencodeState.busy || opencodeState.loading;
  const syncBtn = $('#btnOpenCodeSync');
  if (syncBtn) syncBtn.disabled = opencodeState.busy || opencodeState.loading || !connectedCount;
}

function renderOpenCodeModal({ preserveScroll = false } = {}) {
  refreshOpenCodeActiveFlags();
  renderOpenCodeIntro();
  renderOpenCodeMeta();
  renderOpenCodeBody(preserveScroll);
  renderOpenCodeSelectionUi();
  const clearBtn = $('#opencodeSearchClear');
  if (clearBtn) clearBtn.classList.toggle('hidden', !opencodeState.search);
  document.querySelectorAll('#opencodeModal .oc-filter').forEach((b) => b.classList.toggle('active', b.dataset.ocFilter === opencodeState.filter));
}

async function loadOpenCodeCatalog() {
  if (opencodeState.loading) return;
  opencodeState.loading = true;
  opencodeState.error = '';
  renderOpenCodeModal({ preserveScroll: true });
  try {
    const r = await fetch('/api/opencode');
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(j.error || `HTTP ${r.status}`);
    opencodeState.data = j;
    const valid = new Set();
    for (const m of j.models || []) if (!m.connectedId && opencodeState.selected.has(m.key)) valid.add(m.key);
    opencodeState.selected = valid;
  } catch (e) {
    opencodeState.error = e.message || String(e);
  } finally {
    opencodeState.loading = false;
    renderOpenCodeModal({ preserveScroll: true });
  }
}

function openOpenCodeModal() {
  opencodeState.search = '';
  opencodeState.filter = 'all';
  opencodeState.selected = new Set();
  opencodeState.error = '';
  const inp = $('#opencodeSearch');
  if (inp) inp.value = '';
  showModal('opencodeModal');
  renderOpenCodeModal();
  loadOpenCodeCatalog();
}

function onOpenCodeSearchInput() {
  const inp = $('#opencodeSearch');
  if (!inp) return;
  opencodeState.search = inp.value || '';
  const clear = $('#opencodeSearchClear');
  if (clear) clear.classList.toggle('hidden', !opencodeState.search);
  const box = $('#opencodeBody');
  if (box) box.scrollTop = 0;
  renderOpenCodeBody(false);
}

async function connectOpenCodeSelected() {
  if (opencodeState.busy || !opencodeState.selected.size) return;
  const keys = [...opencodeState.selected];
  opencodeState.busy = true;
  renderOpenCodeSelectionUi();
  try {
    const r = await fetch('/api/opencode/import', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keys }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(j.error || `HTTP ${r.status}`);
    opencodeState.selected = new Set();
    if (Array.isArray(j.models)) {
      modelsState.list = j.models;
      modelsState.activeId = j.activeId || modelsState.activeId;
      modelsState.loaded = true;
      renderModelsList();
    }
    if (j.opencode) opencodeState.data = j.opencode;
    if (j.added) opencodeState.filter = 'all';
    const parts = [];
    if (j.added) parts.push(`подключено: ${j.added}`);
    if (j.updated) parts.push(`обновлено: ${j.updated}`);
    if (j.skipped) parts.push(`не найдено: ${j.skipped}`);
    toast(`OpenCode: ${parts.join(', ') || 'готово'}`);
    refreshStatus().then(() => updateEngineInfoLine()).catch(() => {});
  } catch (e) {
    toast('OpenCode: ' + (e.message || String(e)), true);
  } finally {
    opencodeState.busy = false;
    renderOpenCodeModal({ preserveScroll: true });
  }
}

async function syncOpenCodeKeys() {
  if (opencodeState.busy) return;
  const connected = (opencodeState.data?.models || []).filter((m) => m.connectedId).length;
  if (!connected) { toast('Сначала подключи хотя бы одну модель OpenCode', true); return; }
  opencodeState.busy = true;
  renderOpenCodeSelectionUi();
  try {
    const r = await fetch('/api/opencode/sync', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(j.error || `HTTP ${r.status}`);
    if (Array.isArray(j.models)) {
      modelsState.list = j.models;
      modelsState.activeId = j.activeId || modelsState.activeId;
      renderModelsList();
    }
    if (j.opencode) opencodeState.data = j.opencode;
    const parts = [];
    parts.push(j.updated ? `обновлено моделей: ${j.updated}` : 'изменений нет');
    if (j.missing) parts.push(`нет в OpenCode: ${j.missing}`);
    toast('OpenCode: ' + parts.join(', '));
    refreshStatus().then(() => updateEngineInfoLine()).catch(() => {});
  } catch (e) {
    toast('OpenCode: ' + (e.message || String(e)), true);
  } finally {
    opencodeState.busy = false;
    renderOpenCodeModal({ preserveScroll: true });
  }
}

async function activateOpenCodeModel(id, btn) {
  if (!id || opencodeState.busy) return;
  if (btn) btn.disabled = true;
  opencodeState.busy = true;
  renderOpenCodeSelectionUi();
  try {
    await activateModel(id);
  } finally {
    opencodeState.busy = false;
    renderOpenCodeModal({ preserveScroll: true });
  }
}

/* ---------- Hermes Agent backend (настройки) ---------- */
const hermesState = { data: null, loading: false, busy: false, pendingOp: '', pendingEnabled: null, error: '', timer: null, loadingPromise: null };

function hermesModalOpen() {
  const m = $('#settingsModal');
  return !!(m && !m.classList.contains('hidden'));
}

async function loadHermesStatus({ force = false } = {}) {
  if (hermesState.loadingPromise && !force) return hermesState.loadingPromise;
  hermesState.loadingPromise = (async () => {
    try {
      const r = await fetch('/api/hermes');
      const j = await r.json().catch(() => ({}));
      if (r.ok && j && j.ok !== false && 'installed' in j) {
        hermesState.data = j;
        if (!hermesState.busy) hermesState.error = '';
      } else if (j && j.error) hermesState.error = j.error;
    } catch (e) { hermesState.error = e.message || String(e); }
    hermesState.loadingPromise = null;
    renderHermesSettings();
    scheduleHermesPoll();
    return hermesState.data;
  })();
  return hermesState.loadingPromise;
}

function scheduleHermesPoll() {
  clearTimeout(hermesState.timer);
  hermesState.timer = null;
  const d = hermesState.data;
  const installing = !!(d && d.install && d.install.running);
  if (!installing || !hermesModalOpen()) return;
  hermesState.timer = setTimeout(() => { if (hermesModalOpen()) loadHermesStatus({ force: true }); }, 800);
}

function renderHermesSettings() {
  const title = $('#hermesStatusTitle');
  if (!title) return;
  const sub = $('#hermesStatusSub'), dot = $('#hermesDot'), errEl = $('#hermesError');
  const installBox = $('#hermesInstallBox'), progressWrap = $('#hermesProgressWrap'), progressFill = $('#hermesProgressFill'), progressText = $('#hermesProgressText');
  const installBtn = $('#btnHermesInstall'), installNote = $('#hermesInstallNote');
  const info = $('#hermesInfo'), actions = $('#hermesActions'), sw = $('#hermesEnabled');
  const enableBtn = $('#btnHermesEnable'), disableBtn = $('#btnHermesDisable'), applyBtn = $('#btnHermesApply'), refreshBtn = $('#btnHermesRefresh');
  const logEl = $('#hermesLog');
  const d = hermesState.data;
  const inst = (d && d.install) || { running: false, stage: 'idle', percent: 0, message: '', error: null };
  const busy = hermesState.busy;
  const installing = !!(inst.running) || hermesState.pendingOp === 'install';
  let statusTitle = 'Проверяю Hermes backend…';
  let statusSub = 'Читаю статус HermesBackend/…';
  let dotClass = '';
  if (!d && hermesState.error) {
    statusTitle = 'Hermes backend: нет связи'; statusSub = hermesState.error; dotClass = 'err';
  } else if (d) {
    if (inst.running) {
      statusTitle = 'Установка Hermes backend…';
      statusSub = inst.message || 'Скачивание и установка…';
      dotClass = 'working';
    } else if (!d.installed) {
      statusTitle = 'Hermes backend не установлен';
      statusSub = 'Папка HermesBackend/ пуста — скачай последний релиз Hermes Agent (headless, без Hermes Desktop).';
    } else if (d.enabled) {
      if (d.running && !d.needsApply) {
        statusTitle = 'Hermes backend включён и работает';
        statusSub = `Модель Hermes: ${d.activeModel ? ((d.activeModel.name || d.activeModel.model) + ' (' + d.activeModel.model + ')') : '—'}`;
        dotClass = 'on';
      } else if (d.running && d.needsApply) {
        statusTitle = 'Hermes backend включён · модель изменилась';
        statusSub = `Активная модель INFINITY-AGENT: ${d.activeModel ? d.activeModel.model : '—'}; в Hermes применена: ${d.appliedModel ? d.appliedModel.model : '—'}. Нажми «Применить модель / перезапустить».`;
        dotClass = 'working';
      } else {
        statusTitle = 'Hermes backend включён, но не запущен';
        statusSub = d.error ? 'Ошибка запуска — подробности ниже.' : 'Нажми «Применить модель / перезапустить» или проверь лог.';
        dotClass = 'err';
      }
    } else {
      statusTitle = 'Hermes backend установлен · выключен';
      statusSub = 'Сейчас работает нативный движок INFINITY-AGENT. Включи переключатель, чтобы использовать Hermes Agent.';
    }
    if (busy && hermesState.pendingOp === 'enable') {
      statusTitle = 'Запускаю Hermes backend…';
      statusSub = 'Создаю конфиг под активную модель и запускаю headless Hermes (обычно 15–30 с).';
      dotClass = 'working';
    } else if (busy && hermesState.pendingOp === 'disable') {
      statusTitle = 'Останавливаю Hermes backend…';
      statusSub = 'Возвращаю нативный движок INFINITY-AGENT.';
      dotClass = 'working';
    } else if (busy && hermesState.pendingOp === 'apply') {
      statusTitle = 'Перезапускаю Hermes backend…';
      statusSub = 'Применяю активную модель INFINITY-AGENT.';
      dotClass = 'working';
    }
  }
  dot.className = 'hermes-dot' + (dotClass ? ' ' + dotClass : '');
  title.textContent = statusTitle;
  sub.textContent = statusSub;

  const errs = [];
  if (hermesState.error) errs.push(hermesState.error);
  if (d && inst.error) errs.push(inst.error);
  if (d && d.error && !errs.includes(d.error)) errs.push(d.error);
  errEl.textContent = [...new Set(errs)].join('\n');
  errEl.classList.toggle('hidden', !errs.length);

  const showInstall = !d || !d.installed || inst.running || hermesState.pendingOp === 'install';
  installBox.classList.toggle('hidden', !showInstall);
  if (showInstall) {
    const pct = Math.max(0, Math.min(100, Number(inst.percent) || 0));
    progressWrap.classList.toggle('hidden', !installing);
    progressFill.style.width = pct + '%';
    progressText.textContent = inst.running
      ? `${pct}% · ${inst.message || inst.stage || 'установка…'}`
      : (inst.message || '');
    installBtn.disabled = busy || !!inst.running;
    installBtn.textContent = inst.running ? 'Установка идёт…' : 'Скачать Hermes backend';
    installNote.textContent = inst.running
      ? 'Установка идёт в фоне; можно свернуть окно настроек — прогресс сохраняется.'
      : 'Скачивание с GitHub и установка зависимостей могут занять несколько минут.';
  }

  const showInfo = !!(d && d.installed);
  info.classList.toggle('hidden', !showInfo);
  if (showInfo) {
    $('#hermesVersion').textContent = d.version ? String(d.version) : '—';
    const folderEl = $('#hermesFolder');
    folderEl.textContent = 'HermesBackend/';
    folderEl.title = d.folderPath || '';
    const am = d.activeModel;
    $('#hermesModel').textContent = am
      ? `${am.name || am.model || '—'}${am.model && am.name !== am.model ? ' (' + am.model + ')' : ''}`
      : 'нет активной модели';
    const ap = d.appliedModel;
    $('#hermesAppliedModel').textContent = ap
      ? `${ap.name || ap.model || '—'}${ap.model && ap.name !== ap.model ? ' (' + ap.model + ')' : ''}`
      : '—';
    $('#hermesApi').textContent = d.apiUrl || '—';
  }
  actions.classList.toggle('hidden', !showInfo);
  if (showInfo) {
    const runningInstall = !!inst.running || hermesState.pendingOp === 'install';
    enableBtn.style.display = d.enabled ? 'none' : '';
    enableBtn.disabled = busy || runningInstall || !d.installed || !d.activeModel;
    disableBtn.style.display = d.enabled ? '' : 'none';
    disableBtn.disabled = busy || !d.enabled;
    applyBtn.style.display = d.enabled ? '' : 'none';
    applyBtn.disabled = busy || runningInstall || !d.activeModel;
    applyBtn.classList.toggle('primary', !!(d.enabled && d.needsApply));
    refreshBtn.disabled = busy;
  }
  if (sw) {
    sw.disabled = busy || installing || !d || !d.installed;
    sw.checked = hermesState.pendingEnabled !== null ? !!hermesState.pendingEnabled : !!(d && d.enabled);
  }
  if (logEl) {
    const logTxt = inst.running
      ? (d.installLogTail || d.logTail || '')
      : (d && d.logTail ? d.logTail : '');
    logEl.textContent = String(logTxt || '').trim() || 'Лог пока пуст.';
    logEl.scrollTop = logEl.scrollHeight;
  }
}

async function hermesInstall() {
  if (hermesState.busy) return;
  hermesState.busy = true; hermesState.pendingOp = 'install'; hermesState.error = '';
  renderHermesSettings();
  try {
    const r = await fetch('/api/hermes/install', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const j = await r.json().catch(() => ({}));
    if (j && j.status) hermesState.data = j.status;
    if (!r.ok || !j.ok) throw new Error(j.error || `HTTP ${r.status}`);
    if (j.started) toast('Hermes backend: начал скачивание и установку — прогресс в настройках');
    else if (j.status && j.status.installed) toast('Hermes backend уже установлен');
  } catch (e) {
    hermesState.error = e.message || String(e);
    toast('Hermes: ' + hermesState.error, true);
  } finally {
    hermesState.busy = false; hermesState.pendingOp = '';
    await loadHermesStatus({ force: true });
  }
}

async function setHermesEnabled(enable) {
  if (hermesState.busy) return;
  const d = hermesState.data;
  if (enable && (!d || !d.installed)) {
    toast('Hermes backend не установлен — сначала скачай его', true);
    renderHermesSettings();
    return;
  }
  hermesState.busy = true; hermesState.error = '';
  hermesState.pendingOp = enable ? 'enable' : 'disable';
  hermesState.pendingEnabled = !!enable;
  renderHermesSettings();
  try {
    const r = await fetch(enable ? '/api/hermes/enable' : '/api/hermes/disable', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const j = await r.json().catch(() => ({}));
    if (j && j.status) hermesState.data = j.status;
    if (!r.ok || !j.ok) throw new Error(j.error || `HTTP ${r.status}`);
    toast(enable
      ? 'Hermes backend включён — INFINITY-AGENT работает как UI, логику выполняет Hermes'
      : 'Hermes backend выключен — снова работает нативный движок INFINITY-AGENT');
    refreshStatus().then(() => updateEngineInfoLine()).catch(() => {});
  } catch (e) {
    hermesState.error = e.message || String(e);
    toast('Hermes: ' + hermesState.error, true);
  } finally {
    hermesState.busy = false; hermesState.pendingOp = ''; hermesState.pendingEnabled = null;
    await loadHermesStatus({ force: true });
  }
}

async function applyHermesBackend() {
  if (hermesState.busy) return;
  hermesState.busy = true; hermesState.pendingOp = 'apply'; hermesState.error = '';
  renderHermesSettings();
  try {
    const r = await fetch('/api/hermes/apply', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const j = await r.json().catch(() => ({}));
    if (j && j.status) hermesState.data = j.status;
    if (!r.ok || !j.ok) throw new Error(j.error || `HTTP ${r.status}`);
    toast('Hermes backend: модель применена, конфиг обновлён');
    refreshStatus().then(() => updateEngineInfoLine()).catch(() => {});
  } catch (e) {
    hermesState.error = e.message || String(e);
    toast('Hermes: ' + hermesState.error, true);
  } finally {
    hermesState.busy = false; hermesState.pendingOp = '';
    await loadHermesStatus({ force: true });
  }
}

/* ---------- Профили: меню у логотипа, переключение, создание, переименование, удаление ---------- */
function closeProfileMenu() {
  const box = $('#profileBox');
  if (box) box.classList.remove('open');
  const menu = $('#profileMenu');
  if (menu) menu.classList.add('hidden');
  const trigger = $('#btnProfileMenu');
  if (trigger) trigger.setAttribute('aria-expanded', 'false');
}

function openProfileMenu() {
  const box = $('#profileBox');
  const menu = $('#profileMenu');
  const trigger = $('#btnProfileMenu');
  if (!box || !menu || !trigger) return;
  renderProfileSwitcher();
  box.classList.add('open');
  menu.classList.remove('hidden');
  trigger.setAttribute('aria-expanded', 'true');
  refreshProfiles().catch(() => {});
}

function toggleProfileMenu() {
  const box = $('#profileBox');
  if (box && box.classList.contains('open')) closeProfileMenu();
  else openProfileMenu();
}

function renderProfileSwitcher() {
  const cur = state.profileId || 'default';
  const list = state.profiles || [];
  const statusProf = state.status && state.status.profile ? state.status.profile : null;
  const curP = list.find((p) => p.id === cur) || (statusProf && String(statusProf.id) === String(cur) ? statusProf : null) || (!list.length ? statusProf : null);
  const curName = (curP && curP.name) || 'Основной';
  const nameEl = $('#profileCurrentName');
  if (nameEl) nameEl.textContent = curName;
  const trigger = $('#btnProfileMenu');
  if (trigger) {
    trigger.title = curP
      ? `Текущий профиль: ${curP.name}${curP.isDefault ? ' (встроенный основной)' : ''} — нажми, чтобы открыть меню профилей`
      : 'Профили — нажми, чтобы открыть меню';
    trigger.setAttribute('aria-label', `Профиль: ${curName} — открыть меню профилей`);
  }
  const menuList = $('#profileMenuList');
  if (menuList) {
    if (!list.length) {
      menuList.innerHTML = '<div class="pm-empty">Загрузка профилей…</div>';
    } else {
      menuList.innerHTML = list.map((p) => {
        const active = p.id === cur;
        return `<button type="button" class="pm-item pm-profile${active ? ' active' : ''}" data-profile-id="${escapeHtml(p.id)}" role="menuitemradio" aria-checked="${active ? 'true' : 'false'}" title="${active ? 'Текущий профиль' : 'Переключиться на профиль «' + escapeHtml(p.name) + '»'}">` +
          `<span class="pm-check">${active ? icon('check', 13, 2.4) : ''}</span>` +
          `<span class="pm-name">${escapeHtml(p.name || p.id)}</span>` +
          `${p.isDefault ? '<span class="pm-badge">основной</span>' : ''}` +
          `</button>`;
      }).join('');
    }
  }
  const ren = $('#btnProfileRename');
  if (ren) ren.disabled = !curP;
  const del = $('#btnProfileDelete');
  if (del) {
    const dis = !curP || !!curP.isDefault;
    del.disabled = dis;
    del.title = dis ? 'Встроенный профиль «Основной» удалить нельзя' : `Удалить профиль «${curP.name}» и все его данные`;
  }
}

async function refreshProfiles() {
  try {
    const r = await fetch('/api/profiles');
    if (!r.ok) return state.profiles || [];
    const j = await r.json();
    state.profiles = Array.isArray(j.profiles) ? j.profiles : [];
    if (!state.profileId && j.currentId) state.profileId = j.currentId;
    renderProfileSwitcher();
    return state.profiles;
  } catch { return state.profiles || []; }
}

function rememberProfileId(id) {
  FERST_PROFILE = id || '';
  try { if (id) localStorage.setItem(PROFILE_STORAGE_KEY, id); else localStorage.removeItem(PROFILE_STORAGE_KEY); } catch { /* */ }
}

async function activateProfileOnServer(id) {
  try {
    await fetch(`/api/profiles/${encodeURIComponent(id)}/activate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  } catch { /* не критично: интерфейс всё равно шлёт X-Ferst-Profile */ }
}

async function switchProfile(id, opts = {}) {
  if (!id) return;
  if (id === (state.profileId || 'default') && !opts.force) { renderProfileSwitcher(); return; }
  if ((state.streaming || isAnyRunActive()) && !opts.noConfirm) {
    const yes = await showConfirm({
      title: 'Переключить профиль?',
      text: 'В одной или нескольких сессиях агент ещё работает. Переключение профиля перезагрузит интерфейс и прервёт отображение текущих ответов (на сервере ходы могут продолжиться).',
      okLabel: 'Переключить', cancelLabel: 'Отмена', danger: false,
    });
    if (!yes) { renderProfileSwitcher(); return; }
  }
  rememberProfileId(id);
  await activateProfileOnServer(id);
  location.reload();
}

let profileModalMode = 'create';
function openProfileModal(mode) {
  const cur = (state.profiles || []).find((p) => p.id === (state.profileId || 'default'));
  profileModalMode = mode === 'rename' ? 'rename' : 'create';
  const inp = $('#profileNameInput');
  if (profileModalMode === 'rename') {
    if (!cur) { toast('Профиль не найден', true); return; }
    $('#profileModalTitle').textContent = 'Переименовать профиль';
    $('#profileModalNote').textContent = 'Новое название профиля. Данные, память и настройки профиля не меняются.';
    inp.value = cur.name || '';
    $('#profileModalInfo').textContent = cur.isDefault
      ? 'Встроенный профиль «Основной» можно переименовать — он останется основным и продолжит использовать папку data/.'
      : '';
    $('#btnProfileModalSave').textContent = 'Сохранить';
  } else {
    $('#profileModalTitle').textContent = 'Новый профиль';
    $('#profileModalNote').textContent = 'У каждого профиля свой агент: отдельные настройки, активная модель, память, сессии, боты, cron, библиотека и живое общение. Список сохранённых моделей — общий.';
    inp.value = '';
    $('#profileModalInfo').textContent = 'После создания INFINITY-AGENT переключится на новый профиль.';
    $('#btnProfileModalSave').textContent = 'Создать';
  }
  showModal('profileModal');
  setTimeout(() => { try { inp.focus(); inp.select(); } catch { /* */ } }, 50);
}

async function saveProfileModal() {
  const inp = $('#profileNameInput');
  const name = String((inp && inp.value) || '').replace(/\s+/g, ' ').trim();
  if (!name) { toast('Укажи название профиля', true); if (inp) inp.focus(); return; }
  const btn = $('#btnProfileModalSave');
  if (btn) btn.disabled = true;
  try {
    if (profileModalMode === 'rename') {
      const cur = (state.profiles || []).find((p) => p.id === (state.profileId || 'default'));
      if (!cur) { toast('Профиль не найден', true); return; }
      const r = await fetch(`/api/profiles/${encodeURIComponent(cur.id)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.ok) { toast(j.error || 'Не удалось переименовать профиль', true); return; }
      hideModal('profileModal');
      await refreshProfiles();
      refreshStatus();
      toast(`Профиль переименован: «${(j.profile && j.profile.name) || name}»`);
    } else {
      const r = await fetch('/api/profiles', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.ok) { toast(j.error || 'Не удалось создать профиль', true); return; }
      hideModal('profileModal');
      toast(`Профиль «${(j.profile && j.profile.name) || name}» создан`);
      await switchProfile(j.profile.id, { noConfirm: true });
    }
  } catch (e) { toast('Ошибка: ' + e.message, true); }
  finally { if (btn) btn.disabled = false; }
}

async function deleteCurrentProfile() {
  const cur = (state.profiles || []).find((p) => p.id === (state.profileId || 'default'));
  if (!cur) return;
  if (cur.isDefault) { toast('Встроенный профиль «Основной» удалить нельзя', true); return; }
  const yes = await showConfirm({
    title: 'Удалить профиль?',
    text: `Профиль «${cur.name}» и все его данные (память, сессии, настройки, боты, cron, библиотека, бэкапы) будут удалены безвозвратно. Сохранённые модели и другие профили останутся.`,
    okLabel: 'Удалить', cancelLabel: 'Отмена',
  });
  if (!yes) return;
  try {
    const r = await fetch(`/api/profiles/${encodeURIComponent(cur.id)}`, { method: 'DELETE' });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) { toast(j.error || 'Не удалось удалить профиль', true); return; }
    toast(`Профиль «${cur.name}» удалён`);
    const next = (j.profiles || []).find((p) => p.id === 'default') || (j.profiles || [])[0];
    rememberProfileId(next ? next.id : '');
    await activateProfileOnServer(next ? next.id : 'default');
    location.reload();
  } catch (e) { toast('Ошибка: ' + e.message, true); }
}

/* ---------- Вкладки окна настроек ---------- */
let settingsActiveTab = 'general';
let settingsDraftTheme = 'light';
let settingsDraftAccent = '';
let settingsDraftEffort = 'high';
let settingsLoadedTheme = 'light';
let embeddingsKeyClear = false;
let vectorEngineKeyClear = false;
const EFFORT_LEVELS = ['auto', 'none', 'low', 'high', 'xhigh'];
const SETTINGS_TAB_META = {
  general: { title: 'tabGeneral', sub: 'paneGeneralSub' },
  model: { title: 'tabModel', sub: 'paneModelSub' },
  chat: { title: 'tabChat', sub: 'paneChatSub' },
  voice: { title: 'tabVoice', sub: 'paneVoiceSub' },
  tools: { title: 'tabTools', sub: 'paneToolsSub' },
  access: { title: 'tabAccess', sub: 'paneAccessSub' },
  curator: { title: 'tabCurator', sub: 'paneCuratorSub' },
  hermes: { title: 'tabHermes', sub: 'paneHermesSub' },
  advanced: { title: 'tabAdvanced', sub: 'paneAdvancedSub' },
};
const PERM_MODES = ['ask', 'auto', 'readonly'];
const PERM_MODE_HINTS = {
  ask: 'Сейчас включены подтверждения: перед каждым опасным действием агент спросит разрешение в чате.',
  auto: 'Сейчас агент работает без подтверждений: опасные действия выполняются сразу, кроме запретов из правил ниже.',
  readonly: 'Сейчас опасные действия запрещены: агент работает только в режиме чтения и анализа.',
};
function getPermModeUi() {
  const checked = document.querySelector('#settingsModal input[name="setPermMode"]:checked');
  const value = checked ? String(checked.value || '') : '';
  return PERM_MODES.includes(value) ? value : 'ask';
}
function syncPermModeUi() {
  const mode = getPermModeUi();
  document.querySelectorAll('#settingsModal .perm-mode-card').forEach((card) => {
    const input = card.querySelector('input[name="setPermMode"]');
    card.classList.toggle('active', !!(input && input.checked));
  });
  const hint = $('#setPermModeHint');
  if (hint) {
    hint.textContent = PERM_MODE_HINTS[mode] || '';
    hint.dataset.mode = mode;
  }
}
function setPermModeUi(mode) {
  const value = PERM_MODES.includes(mode) ? mode : 'ask';
  document.querySelectorAll('#settingsModal input[name="setPermMode"]').forEach((input) => {
    input.checked = input.value === value;
  });
  syncPermModeUi();
}
function syncSettingsPaneTitle() {
  const meta = SETTINGS_TAB_META[settingsActiveTab] || SETTINGS_TAB_META.general;
  const titleEl = $('#settingsPaneTitle');
  const subEl = $('#settingsPaneSub');
  if (titleEl) titleEl.textContent = t(meta.title);
  if (subEl) subEl.textContent = t(meta.sub);
}
function syncThemeChoiceUi() {
  document.querySelectorAll('#setThemeChoice [data-theme-choice]').forEach((btn) => {
    const on = btn.dataset.themeChoice === settingsDraftTheme;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-checked', on ? 'true' : 'false');
  });
}
/** Усилие размышления: карточки-радио в «Общих настройках». */
function setEffortUi(value) {
  const v = EFFORT_LEVELS.includes(value) ? value : 'high';
  settingsDraftEffort = v;
  document.querySelectorAll('#setEffortChoice [data-effort-choice]').forEach((btn) => {
    const on = btn.dataset.effortChoice === v;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-checked', on ? 'true' : 'false');
    btn.tabIndex = on ? 0 : -1;
  });
}
function getEffortUi() {
  return EFFORT_LEVELS.includes(settingsDraftEffort) ? settingsDraftEffort : 'high';
}
function renderAccentSwatches() {
  const box = $('#setAccentSwatches');
  if (!box) return;
  const lang = currentUiLang();
  box.innerHTML = ACCENT_PRESETS.map((p) => {
    const label = lang === 'en' ? p.en : p.ru;
    return `<button class="accent-swatch" type="button" data-accent="${p.hex}" style="--sw:${p.hex}" title="${label}" aria-label="${label}" aria-pressed="false"></button>`;
  }).join('');
  syncAccentUi();
}
function syncAccentUi() {
  const draft = normalizeAccentHex(settingsDraftAccent);
  const modal = $('#settingsModal');
  if (modal) {
    modal.querySelectorAll('.accent-swatch').forEach((b) => {
      const h = b.dataset.accent || '';
      const on = h === '#0071e3' ? (draft === '' || draft === '#0071e3') : draft === h;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }
  const picker = $('#setAccentColor');
  const fallback = settingsDraftTheme === 'dark' ? '#3b9eff' : '#0071e3';
  if (picker) picker.value = draft || fallback;
  const val = $('#setAccentValue');
  if (val) val.textContent = draft || t('accentDefault');
}
function setSettingsDraftTheme(theme) {
  settingsDraftTheme = theme === 'dark' ? 'dark' : 'light';
  syncThemeChoiceUi();
  syncAccentUi();
}
function setAccentDraft(hex) {
  settingsDraftAccent = normalizeAccentHex(hex);
  state.settingsPreviewAccent = true;
  applyAccentColor(settingsDraftAccent, { persist: false });
  syncAccentUi();
}
function revertSettingsAccentPreview() {
  if (!state.settingsPreviewAccent) return;
  state.settingsPreviewAccent = false;
  settingsDraftAccent = normalizeAccentHex(state.savedAccent);
  applyAccentColor(settingsDraftAccent, { persist: false });
  syncAccentUi();
}
function activateSettingsTab(tab) {
  const allowed = Object.keys(SETTINGS_TAB_META);
  const name = allowed.includes(tab) ? tab : 'general';
  settingsActiveTab = name;
  const modal = $('#settingsModal');
  if (!modal) return;
  modal.querySelectorAll('.settings-tab').forEach((b) => {
    const on = b.dataset.stab === name;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
    b.tabIndex = on ? 0 : -1;
    if (on) { try { b.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch { /* */ } }
  });
  modal.querySelectorAll('.settings-pane').forEach((p) => {
    p.classList.toggle('hidden', p.dataset.pane !== name);
  });
  syncSettingsPaneTitle();
  const body = modal.querySelector('.settings-body');
  if (body) body.scrollTop = 0;
  if (name === 'access') loadPermRulesUi();
  if (name === 'hermes') loadHermesStatus({ force: true });
  if (name === 'advanced') loadAdvancedPanel();
}

function formatCuratorInterval(min) {
  const m = Math.max(1, Math.round(Number(min) || 1440));
  if (m % 1440 === 0) return `${m / 1440} дн.`;
  if (m % 60 === 0) return `${m / 60} ч.`;
  return `${m} мин.`;
}

function summarizeCuratorReportClient(r) {
  if (!r) return 'нет данных';
  const parts = [];
  if (r.error) parts.push('ошибка: ' + r.error);
  if (r.restored && r.restored.name) {
    parts.push(`восстановлено: ${r.restored.kind === 'skill' ? 'навык' : 'инструмент'} «${r.restored.name}»`);
    return parts.join('; ');
  }
  const a = r.archived || {};
  parts.push(`архив: инструментов ${(a.tools || []).length}, навыков ${(a.skills || []).length}`);
  if (r.memory && !r.memory.disabled) {
    let s = `память: тем ${r.memory.topics || 0}, объединено ${r.memory.merged || 0}, отозвано ${r.memory.retracted || 0}, дублей заметок ${r.memory.notesRemoved || 0}`;
    if (r.memory.error) s += ` (ошибка: ${r.memory.error})`;
    parts.push(s);
  }
  if (r.missing && !r.missing.disabled) {
    let s = `создано: навыков ${(r.missing.createdSkills || []).length}, инструментов ${(r.missing.createdTools || []).length}`;
    if (r.missing.error) s += ` (ошибка: ${r.missing.error})`;
    parts.push(s);
  }
  return parts.join('; ');
}

async function loadCuratorInfo() {
  const info = $('#curatorInfo');
  const arch = $('#curatorArchiveInfo');
  if (!info) return;
  try {
    const j = await (await fetch('/api/curator')).json();
    if (!j.ok) { info.textContent = j.error || 'Куратор недоступен'; return; }
    const cfg = j.settings || {};
    let txt = (cfg.enabled || j.enabled) ? 'Куратор включён' : 'Куратор выключен';
    txt += ` · период: ${formatCuratorInterval(cfg.intervalMin || j.intervalMin)} · архив через ${cfg.archiveAfterDays || j.archiveAfterDays} дн.`;
    if (j.nextRunAt) txt += ` · следующий запуск: ${new Date(j.nextRunAt).toLocaleString('ru-RU')}`;
    if (j.running) txt += ' · выполняется…';
    if (j.lastRun) {
      txt += ` · последний запуск: ${new Date(j.lastRun.startedAt || j.lastRunAt).toLocaleString('ru-RU')} — ${summarizeCuratorReportClient(j.lastRun)}`;
    } else if (j.lastSummary) {
      txt += ` · последний запуск: ${j.lastSummary}`;
    }
    info.textContent = txt;
    if (arch) {
      const t = (j.archive && j.archive.tools) || [];
      const s = (j.archive && j.archive.skills) || [];
      arch.textContent = (t.length || s.length)
        ? `В архиве: инструменты — ${t.map((x) => x.name).join(', ') || 'нет'}; навыки — ${s.map((x) => x.name).join(', ') || 'нет'}. Восстановить: /curator restore <имя>.`
        : 'Архив пуст.';
    }
  } catch { info.textContent = 'Не удалось получить состояние куратора'; }
}

async function openSettings() {
  let set = state.status?.settings || {};
  try {
    const r = await fetch('/api/settings');
    if (r.ok) set = await r.json();
  } catch { /* остаёмся на status */ }
  // Общие настройки: тема, акцентный цвет и язык (применяются сразу, сохранение — по кнопке)
  const savedAccent = normalizeAccentHex(set.accentColor);
  const uiLang = set.uiLang === 'en' ? 'en' : 'ru';
  state.savedAccent = savedAccent;
  state.settingsPreviewAccent = false;
  settingsDraftAccent = savedAccent;
  settingsDraftTheme = set.theme === 'dark' ? 'dark' : 'light';
  settingsLoadedTheme = settingsDraftTheme;
  applyAccentColor(savedAccent, { persist: true });
  state.accentApplied = true;
  if (uiLang !== state.uiLang) applyUiLanguage(uiLang);
  // Профиль и сохранённые модели (общий список, активная модель — у профиля)
  const profileNameEl = $('#setPaneProfileName');
  if (profileNameEl) profileNameEl.textContent = (state.status && state.status.profile && state.status.profile.name) || '—';
  closeModelEditor();
  await loadModels();
  modelsState.actionModels = { ...(set.actionModels && typeof set.actionModels === 'object' ? set.actionModels : {}) };
  modelsState.fallbackModels = Array.isArray(set.fallbackModels) ? set.fallbackModels.slice(0, 8) : [];
  modelsState.budget = (set.budget && typeof set.budget === 'object') ? { ...set.budget } : {};
  renderActionModelsUi();
  loadBudgetInputsUi(set.budget || {});
  loadMemoryEnhancedInfo();
  loadSandboxStatus();
  loadUpdaterUi();
  if ($('#setTemperature')) $('#setTemperature').value = (set.temperature !== undefined && set.temperature !== null && Number.isFinite(Number(set.temperature))) ? Number(set.temperature) : 0.7;
  if ($('#setUiLang')) $('#setUiLang').value = uiLang;
  if ($('#setAgentLang')) $('#setAgentLang').value = ['auto', 'ru', 'en'].includes(set.agentLang) ? set.agentLang : 'auto';
  syncThemeChoiceUi();
  renderAccentSwatches();
  setEffortUi(['auto', 'none', 'low', 'high', 'xhigh'].includes(set.effort) ? set.effort : (set.effort || 'high'));
  $('#setMaxSteps').value = (set.maxSteps !== undefined && set.maxSteps !== null) ? set.maxSteps : 0;
  $('#setAutoReflect').checked = set.autoReflect !== false;
  if ($('#setMemoryExperimental')) $('#setMemoryExperimental').checked = set.memoryExperimental === true;
  if ($('#setShellSandbox')) $('#setShellSandbox').checked = set.shellSandbox === true;
  $('#setVoiceInput').checked = !!set.voiceInput;
  $('#setVoiceOutput').checked = !!set.voiceOutput;
  loadVoiceSettingsUi(set.voice);
  $('#setAutoTools').checked = set.autoTools !== false;
  $('#setHideReasoning').checked = !!state.displayPrefs.hideReasoning;
  $('#setHideToolCalls').checked = !!state.displayPrefs.hideToolCalls;
  $('#setVisualizeAnswers').checked = !!set.visualizeAnswers;
  // Живое общение и характер
  if ($('#setLiveChatEnabled')) $('#setLiveChatEnabled').checked = !!set.liveChat?.enabled;
  if ($('#setLiveChatMode')) $('#setLiveChatMode').value = set.liveChat?.mode === 'fixed' ? 'fixed' : 'auto';
  if ($('#setLiveChatFreq')) $('#setLiveChatFreq').value = Number(set.liveChat?.frequencyMin) || 60;
  if ($('#setPersonaEnabled')) $('#setPersonaEnabled').checked = set.persona?.enabled !== false;
  if ($('#setPersonaCharacter')) $('#setPersonaCharacter').value = set.persona?.character || '';
  // Куратор (v1.9)
  const cur = set.curator || {};
  if ($('#setCuratorEnabled')) $('#setCuratorEnabled').checked = !!cur.enabled;
  if ($('#setCuratorInterval')) {
    const m = Math.max(1, Math.round(Number(cur.intervalMin) || 1440));
    let unit = 'minutes', val = m;
    if (m % 1440 === 0) { unit = 'days'; val = m / 1440; }
    else if (m % 60 === 0) { unit = 'hours'; val = m / 60; }
    $('#setCuratorInterval').value = val;
    if ($('#setCuratorIntervalUnit')) $('#setCuratorIntervalUnit').value = unit;
  }
  if ($('#setCuratorArchiveDays')) $('#setCuratorArchiveDays').value = Number(cur.archiveAfterDays) || 10;
  if ($('#setCuratorMemory')) $('#setCuratorMemory').checked = cur.memory !== false;
  if ($('#setCuratorCreateMissing')) $('#setCuratorCreateMissing').checked = cur.createMissing !== false;
  if ($('#setCuratorSessionEnabled')) $('#setCuratorSessionEnabled').checked = !!cur.sessionEnabled;
  if ($('#setCuratorSessionVisible')) $('#setCuratorSessionVisible').checked = cur.sessionVisible !== false;
  if ($('#setCuratorSystemPrompt')) $('#setCuratorSystemPrompt').value = cur.systemPrompt || '';
  loadCuratorInfo();
  loadLiveChatInfo();
  // Безопасность, embeddings, токены
  setPermModeUi(set.permissions?.mode);
  if ($('#setEmbeddingsEnabled')) $('#setEmbeddingsEnabled').checked = !!set.embeddings?.enabled;
  if ($('#setEmbeddingsModel')) $('#setEmbeddingsModel').value = set.embeddings?.model || 'text-embedding-3-small';
  if ($('#setEmbeddingsBaseUrl')) $('#setEmbeddingsBaseUrl').value = set.embeddings?.baseUrl || '';
  embeddingsKeyClear = false;
  if ($('#setEmbeddingsApiKey')) {
    const inp = $('#setEmbeddingsApiKey');
    inp.value = '';
    inp.placeholder = set.embeddings?.hasApiKey
      ? `Ключ сохранён (${set.embeddings.apiKeyHint || '••••'}) — оставьте пустым, чтобы не менять`
      : 'Пусто — ключ активной модели';
  }
  if ($('#btnEmbeddingsClearKey')) $('#btnEmbeddingsClearKey').classList.toggle('hidden', !(set.embeddings && set.embeddings.hasApiKey));
  loadVectorEngineSettingsUi(set.vectorEngine, set.embeddings);
  loadExecutionSettingsUi(set.execution);
  loadLspSettingsUi(set.lsp);
  if ($('#setPriceIn')) $('#setPriceIn').value = Number(set.pricing?.inputPer1M) || 0;
  if ($('#setPriceOut')) $('#setPriceOut').value = Number(set.pricing?.outputPer1M) || 0;
  if ($('#setPriceCached')) $('#setPriceCached').value = Number(set.pricing?.cachedInputPer1M) || 0;
  loadPermRulesUi();
  loadUsageUi();
  loadBackupsUi();
  loadHermesStatus();
  const al = $('#auditList'); if (al) al.innerHTML = '';
  $('#setWorkspace').value = set.workspace || '';
  $('#setWorkspace').placeholder = set.appRoot ? `Пусто — папка INFINITY-AGENT (${set.appRoot})` : 'Пусто — папка INFINITY-AGENT';
  updateVoiceSupportInfo(set.voice);
  updateEngineInfoLine();
  const sideProfile = $('#settingsSideProfile');
  if (sideProfile) sideProfile.textContent = (state.status && state.status.profile && state.status.profile.name) || '—';
  const sideVersion = $('#settingsSideVersion');
  if (sideVersion) sideVersion.textContent = 'INFINITY-AGENT' + (state.status && state.status.version ? ' v' + state.status.version : '');
  activateSettingsTab(settingsActiveTab);
  showModal('settingsModal');
}

async function saveSettings() {
  const rawTemp = $('#setTemperature') ? String($('#setTemperature').value).trim().replace(',', '.') : '';
  const temperature = rawTemp === '' ? 0.7 : Number(rawTemp);
  if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
    toast(t('temperatureError'), true);
    activateSettingsTab('general');
    if ($('#setTemperature')) $('#setTemperature').focus();
    return;
  }
  const uiLang = $('#setUiLang') && $('#setUiLang').value === 'en' ? 'en' : 'ru';
  const agentLang = $('#setAgentLang') && ['auto', 'ru', 'en'].includes($('#setAgentLang').value) ? $('#setAgentLang').value : 'auto';
  const accentColor = normalizeAccentHex(settingsDraftAccent);
  const wantTheme = settingsDraftTheme === 'dark' ? 'dark' : 'light';
  const effort = getEffortUi();
  const rawSteps = $('#setMaxSteps').value.trim();
  const maxSteps = rawSteps === '' ? 0 : Math.round(Number(rawSteps));
  if (!Number.isFinite(maxSteps) || maxSteps < 0) {
    toast(t('stepsError'), true);
    activateSettingsTab('general');
    if ($('#setMaxSteps')) $('#setMaxSteps').focus();
    return;
  }
  const autoReflect = $('#setAutoReflect').checked;
  const voiceInput = $('#setVoiceInput').checked;
  const voiceOutput = $('#setVoiceOutput').checked;
  const voice = collectVoiceSettingsUi();
  if (!voice) return; // ошибка валидации уже показана, вкладка «Голос» открыта
  const autoTools = $('#setAutoTools').checked;
  const hideReasoning = $('#setHideReasoning').checked;
  const hideToolCalls = $('#setHideToolCalls').checked;
  const visualizeAnswers = $('#setVisualizeAnswers').checked;
  setDisplayPrefs({ hideReasoning, hideToolCalls });
  const workspace = $('#setWorkspace').value.trim();
  const permMode = getPermModeUi();
  const embeddings = {
    enabled: !!($('#setEmbeddingsEnabled') && $('#setEmbeddingsEnabled').checked),
    model: (($('#setEmbeddingsModel') && $('#setEmbeddingsModel').value) || '').trim() || 'text-embedding-3-small',
    baseUrl: (($('#setEmbeddingsBaseUrl') && $('#setEmbeddingsBaseUrl').value) || '').trim(),
    apiKey: (($('#setEmbeddingsApiKey') && $('#setEmbeddingsApiKey').value) || '').trim(),
    ...(embeddingsKeyClear ? { clearApiKey: true } : {}),
  };
  const vectorEngine = collectVectorEngineSettingsUi();
  if (vectorEngine.enabled && !vectorEngine.baseUrl) {
    toast('Укажите адрес API стороннего векторного движка (URL)', true);
    activateSettingsTab('tools');
    if ($('#setVectorEngineBaseUrl')) $('#setVectorEngineBaseUrl').focus();
    return;
  }
  const lsp = collectLspSettingsUi();
  if (!lsp) return; // ошибка валидации LSP уже показана
  const execution = collectExecutionSettingsUi();
  if (execution.backend === 'ssh' && !execution.ssh.host) {
    toast('Изоляция SSH: укажите хост', true);
    activateSettingsTab('tools');
    if ($('#setExecSshHost')) $('#setExecSshHost').focus();
    return;
  }
  if (execution.backend === 'singularity' && !execution.singularity.image) {
    toast('Изоляция Singularity: укажите образ (SIF/OCI)', true);
    activateSettingsTab('tools');
    if ($('#setExecSingularityImage')) $('#setExecSingularityImage').focus();
    return;
  }
  const pricing = {
    inputPer1M: Math.max(0, Number($('#setPriceIn') && $('#setPriceIn').value) || 0),
    outputPer1M: Math.max(0, Number($('#setPriceOut') && $('#setPriceOut').value) || 0),
    cachedInputPer1M: Math.max(0, Number($('#setPriceCached') && $('#setPriceCached').value) || 0),
  };
  // Живое общение и характер
  const liveChatEnabled = !!($('#setLiveChatEnabled') && $('#setLiveChatEnabled').checked);
  const liveChatMode = $('#setLiveChatMode') && $('#setLiveChatMode').value === 'fixed' ? 'fixed' : 'auto';
  const rawFreq = $('#setLiveChatFreq') ? String($('#setLiveChatFreq').value).trim() : '';
  const liveChatFreq = rawFreq === '' ? 60 : Math.round(Number(rawFreq));
  if (!Number.isFinite(liveChatFreq) || liveChatFreq < 5 || liveChatFreq > 1440) {
    toast('Частота живого общения: целое число минут от 5 до 1440', true);
    activateSettingsTab('chat');
    if ($('#setLiveChatFreq')) $('#setLiveChatFreq').focus();
    return;
  }
  const persona = {
    enabled: !!($('#setPersonaEnabled') && $('#setPersonaEnabled').checked),
    character: (($('#setPersonaCharacter') && $('#setPersonaCharacter').value) || '').trim().slice(0, 1000),
  };
  // Куратор (v1.9): период в UI задаётся числом + единицей (минуты/часы/дни), хранится в минутах
  const rawCurInt = $('#setCuratorInterval') ? String($('#setCuratorInterval').value).trim() : '';
  const curIntVal = rawCurInt === '' ? 1 : Math.round(Number(rawCurInt));
  const curUnit = $('#setCuratorIntervalUnit') && ['minutes', 'hours', 'days'].includes($('#setCuratorIntervalUnit').value) ? $('#setCuratorIntervalUnit').value : 'minutes';
  const curIntervalMin = curIntVal * (curUnit === 'days' ? 1440 : curUnit === 'hours' ? 60 : 1);
  if (!Number.isFinite(curIntVal) || curIntVal < 1 || curIntervalMin < 1 || curIntervalMin > 10080) {
    toast('Период куратора: целое число от 1 минуты до 10080 минут (7 дней)', true);
    activateSettingsTab('curator');
    if ($('#setCuratorInterval')) $('#setCuratorInterval').focus();
    return;
  }
  const rawCurArch = $('#setCuratorArchiveDays') ? String($('#setCuratorArchiveDays').value).trim() : '';
  const curArchiveDays = rawCurArch === '' ? 10 : Math.round(Number(rawCurArch));
  if (!Number.isFinite(curArchiveDays) || curArchiveDays < 1 || curArchiveDays > 365) {
    toast('Архивация куратора: целое число дней от 1 до 365', true);
    activateSettingsTab('curator');
    if ($('#setCuratorArchiveDays')) $('#setCuratorArchiveDays').focus();
    return;
  }
  const curator = {
    enabled: !!($('#setCuratorEnabled') && $('#setCuratorEnabled').checked),
    intervalMin: curIntervalMin,
    archiveAfterDays: curArchiveDays,
    memory: !!($('#setCuratorMemory') && $('#setCuratorMemory').checked),
    createMissing: !!($('#setCuratorCreateMissing') && $('#setCuratorCreateMissing').checked),
    sessionEnabled: !!($('#setCuratorSessionEnabled') && $('#setCuratorSessionEnabled').checked),
    sessionVisible: !!($('#setCuratorSessionVisible') && $('#setCuratorSessionVisible').checked),
    systemPrompt: (($('#setCuratorSystemPrompt') && $('#setCuratorSystemPrompt').value) || '').trim().slice(0, 8000),
  };
  const actionModels = {};
  document.querySelectorAll('#actionModelsList select[data-action-model]').forEach((sel) => {
    const key = sel.dataset.actionModel;
    if (key && sel.value) actionModels[key] = sel.value;
  });
  const memoryExperimental = !!($('#setMemoryExperimental') && $('#setMemoryExperimental').checked);
  const shellSandbox = !!($('#setShellSandbox') && $('#setShellSandbox').checked);
  const fallbackModels = [];
  document.querySelectorAll('#fallbackModelsList select[data-fallback-model]').forEach((sel) => {
    const v = String(sel.value || '').trim();
    if (v && !fallbackModels.includes(v)) fallbackModels.push(v);
  });
  const budget = {
    dailyUsd: Math.max(0, Number($('#setBudgetDaily') && $('#setBudgetDaily').value) || 0),
    sessionUsd: Math.max(0, Number($('#setBudgetSession') && $('#setBudgetSession').value) || 0),
    warnPercent: Math.min(100, Math.max(10, Math.round(Number($('#setBudgetWarn') && $('#setBudgetWarn').value) || 80))),
    cheapModelId: ($('#setBudgetCheap') && $('#setBudgetCheap').value) || '',
    autoDowngrade: !!($('#setBudgetAutoDowngrade') && $('#setBudgetAutoDowngrade').checked),
  };
  const payload = {
    temperature, effort, maxSteps, autoReflect, voiceInput, voiceOutput, autoTools,
    visualizeAnswers, hideReasoning, hideToolCalls, workspace,
    actionModels, fallbackModels, budget, memoryExperimental, shellSandbox,
    uiLang, agentLang, accentColor, theme: wantTheme,
    permissions: { mode: permMode }, embeddings, execution, lsp, vectorEngine, pricing,
    liveChat: { enabled: liveChatEnabled, mode: liveChatMode, frequencyMin: liveChatFreq },
    persona, curator, voice,
  };
  const prevVoiceCfg = getVoiceConfig();
  try {
    const r = await fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const j = await r.json();
    if (!r.ok) { toast(j.error || 'Не удалось сохранить настройки', true); return; }
    state.savedAccent = accentColor;
    state.settingsPreviewAccent = false;
    state.accentApplied = true;
    applyAccentColor(accentColor, { persist: true });
    if (uiLang !== state.uiLang) applyUiLanguage(uiLang);
    const savedTheme = j.theme === 'dark' ? 'dark' : 'light';
    settingsDraftTheme = savedTheme;
    settingsDraftAccent = accentColor;
    const themeChanged = savedTheme !== settingsLoadedTheme;
    settingsLoadedTheme = savedTheme;
    try { document.documentElement.setAttribute('data-theme', savedTheme); } catch { /* */ }
    if (themeChanged) refreshPluginUi().catch(() => {});
    hideModal('settingsModal');
    const nextVoiceCfg = j.voice || getVoiceConfig();
    const voiceChanged = voiceRuntimeKey(prevVoiceCfg) !== voiceRuntimeKey(nextVoiceCfg);
    state.voiceConfig = nextVoiceCfg;
    if (state.status && state.status.settings) state.status.settings.voice = nextVoiceCfg;
    if (j.memoryExperimental !== undefined && state.status && state.status.settings) state.status.settings.memoryExperimental = j.memoryExperimental;
    if (j.memoryExperimental !== undefined && state.status && state.status.settings) state.status.settings.memoryExperimental = j.memoryExperimental;
    if (state.status && state.status.settings && j.actionModels && typeof j.actionModels === 'object') {
      state.status.settings.actionModels = j.actionModels;
      modelsState.actionModels = { ...j.actionModels };
    }
    if (voiceChanged) onVoiceSettingsSaved(nextVoiceCfg);
    else applyVoiceSettings();
    if (wantTheme === 'dark' && savedTheme !== 'dark') toast(t('darkThemeUnavailable'), true);
    if (j.engine?.ok) toast(t('settingsSavedToast', { model: j.engine.model }));
    else toast(t('settingsSavedNoEngine', { error: (j.engine && j.engine.error) || '' }), true);
  } catch (e) {
    toast(t('settingsSaveError', { error: e.message }), true);
  }
  refreshStatus();
}

/* ---------- Настройки: правила разрешений, embeddings, токены, бэкапы, аудит ---------- */
async function loadPermRulesUi() {
  const box = $('#setPermRules');
  if (!box) return;
  let data = null;
  try { data = await (await fetch('/api/permissions')).json(); } catch { /* */ }
  const rules = Array.isArray(data && data.rules) ? data.rules : [];
  if (!rules.length) {
    box.innerHTML = '<div class="field-note">Постоянных правил пока нет — они появятся после «Разрешить всегда» в карточке подтверждения.</div>';
    return;
  }
  box.innerHTML = '';
  rules.forEach((r, i) => {
    const row = document.createElement('div');
    row.className = 'perm-rule';
    const txt = document.createElement('span');
    txt.innerHTML = `<b>${escapeHtml(r.tool)}</b> · ${r.action === 'allow' ? 'разрешать' : 'запрещать'}${r.pattern ? ` · шаблон: <code>${escapeHtml(r.pattern)}</code>` : ''}`;
    const del = document.createElement('button');
    del.type = 'button'; del.className = 'btn perm-rule-del'; del.textContent = '✕'; del.title = 'Удалить правило';
    del.addEventListener('click', async () => {
      try {
        const res = await fetch('/api/permissions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ removeRule: i }) });
        const j = await res.json().catch(() => ({}));
        if (!res.ok || !j.ok) throw new Error(j.error || 'Не удалось удалить правило');
        await loadPermRulesUi();
        toast('Правило удалено');
      } catch (e) { toast(e.message, true); }
    });
    row.append(txt, del);
    box.appendChild(row);
  });
}

async function loadUsageUi() {
  try {
    const u = await (await fetch('/api/usage')).json();
    const t = u.total || {};
    const usageEl = $('#usageInfo');
    if (usageEl) {
      const cost = Number(u.costUsd) > 0 ? ` · оценка стоимости ≈ $${Number(u.costUsd).toFixed(4)}` : '';
      const cached = Number(t.cachedPrompt) || 0;
      const cacheWrite = Number(t.cacheWrite) || 0;
      const cacheInfo = cached || cacheWrite
        ? ` · из кэша промпта: ${cached.toLocaleString('ru-RU')} ток.${cacheWrite ? ` (записано в кэш: ${cacheWrite.toLocaleString('ru-RU')})` : ''}${Number(u.cacheSavingsUsd) > 0 ? ` · экономия ≈ $${Number(u.cacheSavingsUsd).toFixed(4)}` : ''}`
        : '';
      usageEl.textContent = `Всего: ${Number(t.totalTokens || 0).toLocaleString('ru-RU')} ток. (вход ${Number(t.prompt || 0).toLocaleString('ru-RU')} / выход ${Number(t.completion || 0).toLocaleString('ru-RU')})${cacheInfo} · запросов: ${Number(t.requests || 0)}${t.estimated ? ` · оценено приблизительно: ${t.estimated}` : ''}${cost}`;
    }
    const embEl = $('#embeddingsInfo');
    if (embEl) {
      const st = u.embeddings || {};
      const e = st.embedder || {};
      const state = !e.enabled ? 'выключен' : (e.available ? 'доступен' : `недоступен${e.lastError ? ': ' + e.lastError : ''}`);
      let embTxt = `Векторов в индексе: ${Number(st.indexed || 0).toLocaleString('ru-RU')} · движок embeddings: ${state}${e.model ? ' · модель ' + e.model : ''}`;
      if (st.vectorEngine && st.vectorEngine.enabled) embTxt += ` · сторонний векторный движок ${st.vectorEngine.type}: ${st.vectorEngine.active ? 'используется' : 'недоступен'}`;
      embEl.textContent = embTxt;
    }
  } catch { /* */ }
}

/* ---------- Память: сторонний векторный движок (Qdrant/Chroma/Weaviate/Pinecone/custom) ---------- */

const VECTOR_ENGINE_DEFAULTS_UI = {
  qdrant: { col: 'ferst_memory', url: 'http://127.0.0.1:6333', apiPath: '' },
  chroma: { col: 'ferst_memory', url: 'http://127.0.0.1:8000', apiPath: '/api/v1' },
  weaviate: { col: 'FerstMemory', url: 'http://127.0.0.1:8080', apiPath: '' },
  pinecone: { col: 'ferst-memory', url: 'https://index-….svc.region.pinecone.io', apiPath: '' },
  custom: { col: 'ferst_memory', url: 'http://127.0.0.1:7777', apiPath: '' },
};

function syncVectorEngineTypePicker() {
  const sel = $('#setVectorEngineType');
  if (!sel) return;
  const type = VECTOR_ENGINE_DEFAULTS_UI[sel.value] ? sel.value : 'qdrant';
  const curOpt = [...sel.options].find((o) => o.value === sel.value) || sel.options[0];
  const valEl = $('#vectorEngineTypeValue');
  if (valEl && curOpt) valEl.textContent = curOpt.textContent;
  const btn = $('#btnVectorEngineType');
  if (btn) btn.disabled = !!sel.disabled;
  document.querySelectorAll('#vectorEngineTypeMenu [data-vector-engine-type]').forEach((opt) => {
    const on = opt.dataset.vectorEngineType === type;
    opt.classList.toggle('active', on);
    opt.setAttribute('aria-selected', on ? 'true' : 'false');
  });
}
function setVectorEngineTypePickerOpen(open) {
  const picker = $('#vectorEngineTypePicker');
  const btn = $('#btnVectorEngineType');
  const menu = $('#vectorEngineTypeMenu');
  if (!picker || !btn || !menu) return;
  const show = !!open;
  picker.classList.toggle('open', show);
  btn.setAttribute('aria-expanded', show ? 'true' : 'false');
  menu.classList.toggle('hidden', !show);
  if (show) {
    // Если снизу мало места — раскрываем список вверх, чтобы он не обрезался прокруткой окна.
    menu.classList.remove('open-up');
    const br = btn.getBoundingClientRect();
    const mh = Math.min(300, menu.scrollHeight || 260);
    if (br.bottom + mh + 12 > window.innerHeight && br.top - mh - 12 > 0) menu.classList.add('open-up');
  }
}
function pickVectorEngineType(type) {
  const sel = $('#setVectorEngineType');
  if (!sel) return;
  if (![...sel.options].some((o) => o.value === type)) return;
  sel.value = type;
  sel.dispatchEvent(new Event('change', { bubbles: true }));
  syncVectorEngineTypePicker();
  setVectorEngineTypePickerOpen(false);
}

function syncVectorEngineTypeUi() {
  const sel = $('#setVectorEngineType');
  if (!sel) return;
  const type = VECTOR_ENGINE_DEFAULTS_UI[sel.value] ? sel.value : 'qdrant';
  const def = VECTOR_ENGINE_DEFAULTS_UI[type];
  const col = $('#setVectorEngineCollection');
  if (col) {
    col.placeholder = def.col;
    const known = new Set(['', 'ferst_memory', 'FerstMemory', 'ferst-memory']);
    if (known.has(String(col.value || '').trim())) col.value = def.col;
  }
  const url = $('#setVectorEngineBaseUrl');
  if (url) url.placeholder = def.url;
  const apiPath = $('#setVectorEngineApiPath');
  if (apiPath) apiPath.placeholder = def.apiPath || (type === 'chroma' ? '/api/v1' : 'не используется');
  const ns = $('#setVectorEngineNamespace');
  if (ns) ns.placeholder = type === 'pinecone' ? 'по умолчанию' : 'не используется';
  const customBox = $('#vectorEngineCustomFields');
  if (customBox) customBox.classList.toggle('hidden', type !== 'custom');
  const customNote = $('#vectorEngineCustomNote');
  if (customNote) customNote.classList.toggle('hidden', type !== 'custom');
  syncVectorEngineTypePicker();
}

function loadVectorEngineSettingsUi(ve, emb) {
  const v = ve && typeof ve === 'object' ? ve : {};
  const type = ['qdrant', 'chroma', 'weaviate', 'pinecone', 'custom'].includes(v.type) ? v.type : 'qdrant';
  if ($('#setVectorEngineEnabled')) $('#setVectorEngineEnabled').checked = v.enabled === true;
  if ($('#setVectorEngineType')) $('#setVectorEngineType').value = type;
  if ($('#setVectorEngineBaseUrl')) $('#setVectorEngineBaseUrl').value = v.baseUrl || '';
  if ($('#setVectorEngineCollection')) $('#setVectorEngineCollection').value = v.collection || VECTOR_ENGINE_DEFAULTS_UI[type].col;
  if ($('#setVectorEngineApiPath')) $('#setVectorEngineApiPath').value = v.apiPath || '';
  if ($('#setVectorEngineNamespace')) $('#setVectorEngineNamespace').value = v.namespace || '';
  if ($('#setVectorEngineUpsertPath')) $('#setVectorEngineUpsertPath').value = v.upsertPath || '/upsert';
  if ($('#setVectorEngineSearchPath')) $('#setVectorEngineSearchPath').value = v.searchPath || '/search';
  if ($('#setVectorEngineDeletePath')) $('#setVectorEngineDeletePath').value = v.deletePath || '/delete';
  if ($('#setVectorEngineSyncWrites')) $('#setVectorEngineSyncWrites').checked = v.syncWrites !== false;
  if ($('#setVectorEngineUseInSearch')) $('#setVectorEngineUseInSearch').checked = v.useInSearch !== false;
  vectorEngineKeyClear = false;
  if ($('#setVectorEngineApiKey')) {
    const inp = $('#setVectorEngineApiKey');
    inp.value = '';
    inp.placeholder = v.hasApiKey
      ? `Ключ сохранён (${v.apiKeyHint || '••••'}) — оставьте пустым, чтобы не менять`
      : 'Пусто — без ключа или сохранить прежний';
  }
  if ($('#btnVectorEngineClearKey')) $('#btnVectorEngineClearKey').classList.toggle('hidden', !v.hasApiKey);
  syncVectorEngineTypeUi();
  setVectorEngineTypePickerOpen(false);
  loadVectorEngineStatusUi();
}

function collectVectorEngineSettingsUi() {
  const type = ($('#setVectorEngineType') && $('#setVectorEngineType').value) || 'qdrant';
  const def = VECTOR_ENGINE_DEFAULTS_UI[type] || VECTOR_ENGINE_DEFAULTS_UI.qdrant;
  const out = {
    enabled: !!($('#setVectorEngineEnabled') && $('#setVectorEngineEnabled').checked),
    type,
    baseUrl: (($('#setVectorEngineBaseUrl') && $('#setVectorEngineBaseUrl').value) || '').trim(),
    apiKey: (($('#setVectorEngineApiKey') && $('#setVectorEngineApiKey').value) || '').trim(),
    collection: (($('#setVectorEngineCollection') && $('#setVectorEngineCollection').value) || '').trim() || def.col,
    apiPath: (($('#setVectorEngineApiPath') && $('#setVectorEngineApiPath').value) || '').trim(),
    namespace: (($('#setVectorEngineNamespace') && $('#setVectorEngineNamespace').value) || '').trim(),
    syncWrites: !!($('#setVectorEngineSyncWrites') && $('#setVectorEngineSyncWrites').checked),
    useInSearch: !!($('#setVectorEngineUseInSearch') && $('#setVectorEngineUseInSearch').checked),
    upsertPath: (($('#setVectorEngineUpsertPath') && $('#setVectorEngineUpsertPath').value) || '').trim() || '/upsert',
    searchPath: (($('#setVectorEngineSearchPath') && $('#setVectorEngineSearchPath').value) || '').trim() || '/search',
    deletePath: (($('#setVectorEngineDeletePath') && $('#setVectorEngineDeletePath').value) || '').trim() || '/delete',
  };
  if (vectorEngineKeyClear) out.clearApiKey = true;
  return out;
}

/* ---------- Изоляция исполнения команд (local/Docker/SSH/Modal/Daytona/Singularity) ---------- */

let executionSecretClear = false;
let executionDaytonaKeyClear = false;
const EXECUTION_BACKENDS_UI = ['local', 'docker', 'ssh', 'modal', 'daytona', 'singularity'];

function syncExecutionBackendUi() {
  const sel = $('#setExecutionBackend');
  const backend = sel && EXECUTION_BACKENDS_UI.includes(sel.value) ? sel.value : 'local';
  const map = { docker: '#executionDockerFields', ssh: '#executionSshFields', modal: '#executionModalFields', daytona: '#executionDaytonaFields', singularity: '#executionSingularityFields' };
  for (const [b, id] of Object.entries(map)) {
    const el = $(id);
    if (el) el.classList.toggle('hidden', b !== backend);
  }
}

function loadExecutionSettingsUi(ex) {
  const e = ex && typeof ex === 'object' ? ex : {};
  const backend = EXECUTION_BACKENDS_UI.includes(e.backend) ? e.backend : 'local';
  if ($('#setExecutionBackend')) $('#setExecutionBackend').value = backend;
  const d = e.docker || {};
  const s = e.ssh || {};
  const m = e.modal || {};
  const day = e.daytona || {};
  const sg = e.singularity || {};
  const setVal = (id, v) => { const el = $(id); if (el) el.value = v == null ? '' : v; };
  const setChk = (id, v) => { const el = $(id); if (el) el.checked = !!v; };
  setVal('#setExecDockerImage', d.image || 'node:22-bookworm');
  setVal('#setExecDockerCommand', d.command || 'docker');
  setVal('#setExecDockerWorkdir', d.workdir || '/workspace');
  setVal('#setExecDockerNetwork', d.network || '');
  setVal('#setExecDockerVolumes', d.volumes || '');
  setVal('#setExecDockerEnv', d.env || '');
  setVal('#setExecDockerExtra', d.extraArgs || '');
  setVal('#setExecSshHost', s.host || '');
  setVal('#setExecSshUser', s.user || '');
  setVal('#setExecSshPort', s.port || 22);
  setVal('#setExecSshCommand', s.command || 'ssh');
  setVal('#setExecSshKeyPath', s.keyPath || '');
  setVal('#setExecSshRemoteDir', s.remoteDir || '');
  setChk('#setExecSshStrictHostKey', s.strictHostKey === true);
  setVal('#setExecModalCommand', m.command || 'modal');
  setVal('#setExecModalAppName', m.appName || 'ferst-agent');
  setVal('#setExecModalImage', m.image || 'python:3.12-slim');
  setVal('#setExecModalTokenId', m.tokenId || '');
  setVal('#setExecModalWorkdir', m.workdir || '/workspace');
  setChk('#setExecModalMountWorkspace', m.mountWorkspace !== false);
  executionSecretClear = false;
  executionDaytonaKeyClear = false;
  if ($('#setExecModalTokenSecret')) {
    const inp = $('#setExecModalTokenSecret');
    inp.value = '';
    inp.placeholder = m.hasTokenSecret ? `Секрет сохранён (${m.tokenSecretHint || '••••'}) — пусто, чтобы не менять` : 'Пусто — не задан';
  }
  if ($('#btnExecModalClearSecret')) $('#btnExecModalClearSecret').classList.toggle('hidden', !m.hasTokenSecret);
  setVal('#setExecDaytonaBaseUrl', day.baseUrl || 'https://app.daytona.io/api');
  setVal('#setExecDaytonaSandboxId', day.sandboxId || '');
  setVal('#setExecDaytonaLanguage', day.language || 'python');
  setVal('#setExecDaytonaWorkdir', day.workdir || '/workspace');
  setChk('#setExecDaytonaCreateIfMissing', day.createIfMissing !== false);
  setChk('#setExecDaytonaDeleteAfter', day.deleteAfter === true);
  if ($('#setExecDaytonaApiKey')) {
    const inp = $('#setExecDaytonaApiKey');
    inp.value = '';
    inp.placeholder = day.hasApiKey ? `Ключ сохранён (${day.apiKeyHint || '••••'}) — пусто, чтобы не менять` : 'Пусто — не задан';
  }
  if ($('#btnExecDaytonaClearKey')) $('#btnExecDaytonaClearKey').classList.toggle('hidden', !day.hasApiKey);
  setVal('#setExecSingularityCommand', sg.command || 'singularity');
  setVal('#setExecSingularityImage', sg.image || '');
  setVal('#setExecSingularityWorkdir', sg.workdir || '/workspace');
  setChk('#setExecSingularityBindWorkspace', sg.bindWorkspace !== false);
  setChk('#setExecSingularityFakeroot', sg.fakeroot === true);
  setChk('#setExecSingularityWritableTmpfs', sg.writableTmpfs === true);
  syncExecutionBackendUi();
  loadExecutionStatusUi();
}

function collectExecutionSettingsUi() {
  const val = (id) => (($(id) && $(id).value) || '').trim();
  const chk = (id) => !!($(id) && $(id).checked);
  const backend = ($('#setExecutionBackend') && EXECUTION_BACKENDS_UI.includes($('#setExecutionBackend').value)) ? $('#setExecutionBackend').value : 'local';
  const out = {
    backend,
    docker: {
      command: val('#setExecDockerCommand') || 'docker',
      image: val('#setExecDockerImage') || 'node:22-bookworm',
      workdir: val('#setExecDockerWorkdir') || '/workspace',
      network: val('#setExecDockerNetwork'),
      volumes: val('#setExecDockerVolumes'),
      env: val('#setExecDockerEnv'),
      extraArgs: val('#setExecDockerExtra'),
    },
    ssh: {
      command: val('#setExecSshCommand') || 'ssh',
      host: val('#setExecSshHost'),
      user: val('#setExecSshUser'),
      port: Number(val('#setExecSshPort')) || 22,
      keyPath: val('#setExecSshKeyPath'),
      remoteDir: val('#setExecSshRemoteDir'),
      strictHostKey: chk('#setExecSshStrictHostKey'),
    },
    modal: {
      command: val('#setExecModalCommand') || 'modal',
      appName: val('#setExecModalAppName') || 'ferst-agent',
      image: val('#setExecModalImage') || 'python:3.12-slim',
      tokenId: val('#setExecModalTokenId'),
      tokenSecret: val('#setExecModalTokenSecret'),
      workdir: val('#setExecModalWorkdir') || '/workspace',
      mountWorkspace: chk('#setExecModalMountWorkspace'),
    },
    daytona: {
      baseUrl: val('#setExecDaytonaBaseUrl') || 'https://app.daytona.io/api',
      apiKey: val('#setExecDaytonaApiKey'),
      sandboxId: val('#setExecDaytonaSandboxId'),
      language: val('#setExecDaytonaLanguage') || 'python',
      workdir: val('#setExecDaytonaWorkdir') || '/workspace',
      createIfMissing: chk('#setExecDaytonaCreateIfMissing'),
      deleteAfter: chk('#setExecDaytonaDeleteAfter'),
    },
    singularity: {
      command: val('#setExecSingularityCommand') || 'singularity',
      image: val('#setExecSingularityImage'),
      workdir: val('#setExecSingularityWorkdir') || '/workspace',
      bindWorkspace: chk('#setExecSingularityBindWorkspace'),
      fakeroot: chk('#setExecSingularityFakeroot'),
      writableTmpfs: chk('#setExecSingularityWritableTmpfs'),
    },
  };
  if (executionSecretClear) out.modal.clearTokenSecret = true;
  if (executionDaytonaKeyClear) out.daytona.clearApiKey = true;
  return out;
}

/* ---------- LSP / code intelligence ---------- */

function loadLspSettingsUi(lspCfg) {
  const l = lspCfg && typeof lspCfg === 'object' ? lspCfg : {};
  if ($('#setLspEnabled')) $('#setLspEnabled').checked = l.enabled !== false;
  if ($('#setLspAutoDetect')) $('#setLspAutoDetect').checked = l.autoDetect !== false;
  if ($('#setLspTimeoutMs')) $('#setLspTimeoutMs').value = Number(l.timeoutMs) || 4000;
  if ($('#setLspServers')) {
    const servers = Array.isArray(l.servers) ? l.servers : [];
    $('#setLspServers').value = servers.length ? JSON.stringify(servers, null, 2) : '';
  }
  loadLspStatusUi();
}

function collectLspSettingsUi() {
  const rawTimeout = $('#setLspTimeoutMs') ? String($('#setLspTimeoutMs').value).trim() : '';
  const timeoutMs = rawTimeout === '' ? 4000 : Math.round(Number(rawTimeout));
  if (!Number.isFinite(timeoutMs) || timeoutMs < 500 || timeoutMs > 60000) {
    toast('Таймаут LSP: целое число от 500 до 60000 мс', true);
    activateSettingsTab('tools');
    if ($('#setLspTimeoutMs')) $('#setLspTimeoutMs').focus();
    return null;
  }
  let servers = [];
  const rawServers = $('#setLspServers') ? String($('#setLspServers').value || '').trim() : '';
  if (rawServers) {
    try {
      const parsed = JSON.parse(rawServers);
      if (!Array.isArray(parsed)) throw new Error('нужен JSON-массив');
      servers = parsed;
    } catch (e) {
      toast('Свои LSP-серверы: некорректный JSON (' + ((e && e.message) || e) + ')', true);
      activateSettingsTab('tools');
      if ($('#setLspServers')) $('#setLspServers').focus();
      return null;
    }
  }
  return {
    enabled: !!($('#setLspEnabled') && $('#setLspEnabled').checked),
    autoDetect: !!($('#setLspAutoDetect') && $('#setLspAutoDetect').checked),
    timeoutMs,
    servers,
  };
}

async function loadLspStatusUi() {
  const el = $('#lspInfo');
  if (!el) return;
  try {
    const r = await fetch('/api/lsp/status');
    const j = await r.json();
    if (!j || !j.ok) { el.textContent = (j && j.error) || 'LSP-статус недоступен'; return; }
    const servers = Array.isArray(j.servers) ? j.servers : [];
    const fmt = Array.isArray(j.formatters) ? j.formatters.filter((f) => f.available) : [];
    const avail = servers.filter((s) => s.available).map((s) => s.id);
    el.textContent = `${j.enabled ? 'LSP включён' : 'LSP выключен'} · серверы: ${avail.length ? avail.join(', ') : 'внешние не найдены (встроенный анализ)'} · форматтеры: ${fmt.length ? fmt.map((f) => f.id).join(', ') : 'встроенный базовый'}`;
  } catch { el.textContent = 'Не удалось получить статус LSP.'; }
}

async function loadExecutionStatusUi() {
  const el = $('#executionInfo');
  if (!el) return;
  try {
    const r = await fetch('/api/execution/status');
    const j = await r.json();
    if (j && j.backend) {
      const label = { local: 'локально', docker: 'Docker', ssh: 'SSH', modal: 'Modal', daytona: 'Daytona', singularity: 'Singularity' }[j.backend] || j.backend;
      el.textContent = `Выбран backend: ${label}${j.backend === 'local' ? '' : (j.available ? ' — готов' : ' — недоступен')}${j.note ? ' · ' + j.note : ''}`;
    }
  } catch { /* */ }
}

async function loadVectorEngineStatusUi() {
  const el = $('#vectorEngineInfo');
  if (!el) return;
  try {
    const r = await fetch('/api/vector-engine/status');
    const j = await r.json();
    const ve = j && j.vectorEngine;
    if (!ve || !ve.enabled) {
      el.textContent = 'Сторонний векторный движок выключен — используется только встроенная память.';
      return;
    }
    let s = `Движок ${ve.type} (${ve.collection}): ${ve.active ? 'доступен' : 'недоступен'}`;
    if (ve.needsEmbedder && !ve.embedderAvailable) s += ' · нужен эмбеддер (включите семантический поиск или текстовый режим)';
    if (ve.lastError) s += ` · последняя ошибка: ${ve.lastError}`;
    if (ve.lastSyncResult) s += ` · синхронизация: ${ve.lastSyncResult.ok ? 'загружено ' + (ve.lastSyncResult.synced || 0) + ' из ' + (ve.lastSyncResult.total || 0) : 'ошибка — ' + (ve.lastSyncResult.error || '')}`;
    if (ve.lastSyncAt) s += ` · ${new Date(ve.lastSyncAt).toLocaleString('ru-RU')}`;
    el.textContent = s;
  } catch {
    el.textContent = 'Не удалось получить статус стороннего векторного движка.';
  }
}

function fmtBytesShort(n) {
  const v = Number(n) || 0;
  if (v < 1024) return v + ' Б';
  if (v < 1048576) return (v / 1024).toFixed(1) + ' КБ';
  return (v / 1048576).toFixed(1) + ' МБ';
}

async function loadBackupsUi() {
  const box = $('#backupList');
  if (!box) return;
  let list = [];
  try { list = (await (await fetch('/api/backups')).json()).backups || []; } catch { /* */ }
  if (!list.length) { box.innerHTML = '<div class="field-note">Бэкапов пока нет.</div>'; return; }
  box.innerHTML = '';
  for (const b of list) {
    const row = document.createElement('div');
    row.className = 'backup-row';
    const info = document.createElement('span');
    info.className = 'backup-name';
    info.innerHTML = `<b>${escapeHtml(b.name)}</b> · ${fmtBytesShort(b.size)} · ${new Date(b.createdAt).toLocaleString('ru-RU')}`;
    const dl = document.createElement('button');
    dl.type = 'button'; dl.className = 'btn'; dl.textContent = 'Скачать';
    dl.addEventListener('click', async () => {
      try {
        const r = await fetch('/api/backups/' + encodeURIComponent(b.name) + '/download');
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const blob = await r.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = b.name; document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 4000);
      } catch (e) { toast('Скачивание не удалось: ' + e.message, true); }
    });
    const rs = document.createElement('button');
    rs.type = 'button'; rs.className = 'btn'; rs.textContent = 'Восстановить';
    rs.addEventListener('click', async () => {
      const ok = await showConfirm({
        title: 'Восстановить из бэкапа?',
        text: `Файлы из «${b.name}» перезапишут текущие настройки (API-ключи сохранятся, если их нет в бэкапе), навыки, инструменты, плагины, сессии и заметки памяти. Перед восстановлением автоматически создаётся страховочная копия. Для полного восстановления базы памяти приложение нужно закрыть и вручную заменить data/memory.db снимком data/memory.db.snapshot.`,
        okLabel: 'Восстановить', cancelLabel: 'Отмена', danger: true,
      });
      if (!ok) return;
      try {
        const r = await fetch('/api/backups/restore', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: b.name, confirm: true }) });
        const j = await r.json().catch(() => ({}));
        if (!r.ok || !j.ok) throw new Error(j.error || 'Не удалось восстановить');
        toast(`Восстановлено файлов: ${j.restored}. Страховочная копия: ${j.safetyBackup || '—'}`);
        loadBackupsUi(); loadPermRulesUi(); loadUsageUi();
        refreshStatus();
      } catch (e) { toast('Восстановление не удалось: ' + e.message, true); }
    });
    row.append(info, dl, rs);
    box.appendChild(row);
  }
}

async function loadAuditUi() {
  const box = $('#auditList');
  if (!box) return;
  let entries = [];
  try { entries = (await (await fetch('/api/audit?limit=50')).json()).entries || []; } catch { /* */ }
  if (!entries.length) { box.innerHTML = '<div class="field-note">Журнал пуст — агент ещё не вызывал инструменты.</div>'; return; }
  const decLabel = { safe: 'авто', auto: 'авто', rule: 'правило', approved: 'одобрено', denied: 'отклонено', readonly: 'только чтение', unattended: 'без пользователя' };
  box.innerHTML = entries.map((e) => {
    const tm = new Date(e.ts).toLocaleString('ru-RU');
    const st = e.ok === true ? '✓' : e.ok === false ? '✕' : '·';
    const args = typeof e.args === 'string' ? e.args : (e.argsPreview || JSON.stringify(e.args || ''));
    return `<div class="audit-row ${e.ok === false ? 'bad' : ''}"><div class="audit-top"><b>${st} ${escapeHtml(e.tool || '')}</b><span>${escapeHtml(decLabel[e.decision] || e.decision || '')}${e.approval ? ' · ' + escapeHtml(e.approval) : ''} · ${escapeHtml(tm)}</span></div><div class="audit-args">${escapeHtml(String(args).slice(0, 240))}</div>${e.error ? `<div class="audit-err">${escapeHtml(String(e.error).slice(0, 200))}</div>` : ''}</div>`;
  }).join('');
}

/* ---------- Настройки: живое общение, проверка подключения движка ---------- */
async function loadLiveChatInfo() {
  const el = $('#liveChatInfo');
  if (!el) return;
  try {
    const j = await (await fetch('/api/live-chat')).json();
    const parts = [];
    if (j.state && j.state.lastMessageAt) parts.push(`последнее сообщение: ${new Date(j.state.lastMessageAt).toLocaleString('ru-RU')}`);
    if (j.state && j.state.lastSkipAt) parts.push(`последний пропуск: ${new Date(j.state.lastSkipAt).toLocaleTimeString('ru-RU')}`);
    if (j.enabled && j.nextDueAt) parts.push(`следующая попытка: ${new Date(j.nextDueAt).toLocaleTimeString('ru-RU')}`);
    if (j.state && j.state.lastError) parts.push(`ошибка: ${String(j.state.lastError).slice(0, 90)}`);
    el.textContent = parts.join(' · ') || 'Пока не запускалось.';
  } catch { el.textContent = ''; }
}

async function triggerLiveChatNow() {
  const btn = $('#btnLiveChatNow');
  const info = $('#liveChatInfo');
  if (!btn) return;
  btn.disabled = true;
  if (info) info.textContent = 'INFINITY-AGENT решает, написать ли…';
  try {
    const r = await fetch('/api/live-chat/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ force: true }) });
    const j = await r.json().catch(() => ({}));
    if (j.skipped && j.reason === 'no-reason') toast('INFINITY-AGENT решил, что повода сейчас нет — промолчал');
    else if (j.skipped) toast(j.reason === 'no-session' ? 'Нет подходящей сессии для живого сообщения' : `Пропущено: ${j.reason}`, true);
    else if (j.ok) toast(`INFINITY-AGENT написал в чате${j.title ? ' «' + j.title + '»' : ''}`);
    else toast('Живое общение: ' + (j.error || 'не удалось'), true);
  } catch (e) { toast('Живое общение: ' + e.message, true); }
  finally { btn.disabled = false; await loadLiveChatInfo(); }
}

/* ---------- Мини-приложения агента (панель miniapps) ---------- */
let miniappsList = [];
let miniappsSearchQuery = '';

function onMiniappsSearchInput() {
  const inp = $('#miniappsSearch');
  if (!inp) return;
  miniappsSearchQuery = inp.value.trim();
  const clr = $('#miniappsSearchClear');
  if (clr) clr.classList.toggle('hidden', !inp.value);
  renderMiniappsGrid();
}

function updateMiniappsCount() {
  const n = miniappsList.length;
  for (const badge of [$('#miniappsCount'), $('#miniappsCountDock')]) {
    if (!badge) continue;
    badge.textContent = n ? String(n) : '';
    badge.classList.toggle('hidden', !n);
  }
  const tip = n ? `Мини-приложения агента: ${n}` : 'Мини-приложения, созданные агентом';
  const top = $('#btnMiniappsTop');
  if (top) top.title = tip;
  const dock = document.querySelector('.dock-miniapps');
  if (dock) dock.title = tip;
}

async function loadMiniapps() {
  try {
    const j = await (await fetch('/api/miniapps')).json();
    miniappsList = j.miniapps || [];
  } catch { miniappsList = []; }
  miniappsLoaded = true;
  updateMiniappsCount();
  return miniappsList;
}

function renderMiniappsGrid() {
  const grid = $('#miniappsGrid');
  if (!grid) return;
  grid.innerHTML = '';
  if (!miniappsList.length) {
    const empty = document.createElement('div');
    empty.className = 'miniapps-empty';
    empty.innerHTML =
      `<div class="miniapps-empty-ic">${icon('apps', 26, 1.6)}</div>` +
      '<b>Пока нет мини-приложений</b>' +
      '<span>Попроси агента в чате, например: «Сделай мини-приложение — калькулятор чаевых» или «Сделай игру 2048». ' +
      'Агент создаст его через <code>create_miniapp</code>, и оно появится здесь сразу, без перезагрузки страницы.</span>';
    grid.appendChild(empty);
    return;
  }
  const norm = (t) => String(t || '').toLowerCase().replace(/ё/g, 'е');
  const terms = norm(miniappsSearchQuery).split(/\s+/).filter(Boolean);
  const items = terms.length
    ? miniappsList.filter((m) => {
        const hay = norm(`${m.title || ''} ${m.description || ''} ${m.slug || ''}`);
        return terms.every((t) => hay.includes(t));
      })
    : miniappsList;
  if (!items.length) {
    const empty = document.createElement('div');
    empty.className = 'miniapps-empty';
    empty.innerHTML =
      `<div class="miniapps-empty-ic">${icon('search', 26, 1.7)}</div>` +
      `<b>Ничего не найдено</b>` +
      `<span>По запросу «${escapeHtml(miniappsSearchQuery)}» мини-приложений нет. Попробуй изменить запрос или очисти поиск.</span>`;
    grid.appendChild(empty);
    return;
  }
  for (const m of items) {
    const card = document.createElement('div');
    card.className = 'miniapp-card';
    card.dataset.slug = m.slug;
    const when = new Date(m.updatedAt || Date.now()).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    card.innerHTML =
      `<div class="miniapp-card-top">
         <div class="miniapp-ic">${miniappIconHtml(m, 18)}</div>
         <div class="miniapp-info">
           <b>${escapeHtml(m.title || m.slug)}</b>
           <span>${escapeHtml(m.description || m.slug)}</span>
         </div>
       </div>
       <div class="miniapp-card-foot">
         <em>${escapeHtml(when)}${m.size ? ' · ' + fmtSize(m.size) : ''}</em>
         <div class="miniapp-actions">
           <button class="btn mini-open" type="button" title="Открыть во встроенном браузере">Открыть</button>
           <button class="btn mini-widget" type="button" title="Открыть как виджет на экране: перетаскивание и изменение размера">Виджет</button>
           <button class="btn mini-winbox" type="button" title="Открыть в окне WinBox: свернуть, развернуть, на весь экран">WinBox</button>
           <button class="btn mini-win" type="button" title="Открыть в отдельном окне Electron">В окне</button>
           ${IS_ELECTRON ? '<button class="btn mini-shortcut" type="button" title="Создать ярлык на рабочем столе">Ярлык</button>' : ''}
           <button class="icon-btn mini-del" type="button" title="Удалить мини-приложение" aria-label="Удалить">${icon('xmark', 13, 2.1)}</button>
         </div>
       </div>`;
    card.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      openMiniapp(m);
    });
    card.querySelector('.mini-open').addEventListener('click', (e) => {
      e.stopPropagation();
      openMiniapp(m);
    });
    const widgetBtn = card.querySelector('.mini-widget');
    if (widgetBtn) widgetBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!miniappExpandedGuard()) return;
      hideModal('miniappsModal');
      openMiniappWidget(m);
    });
    const winboxBtn = card.querySelector('.mini-winbox');
    if (winboxBtn) winboxBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!miniappExpandedGuard()) return;
      hideModal('miniappsModal');
      openMiniappWinBox(m);
    });
    card.querySelector('.mini-win').addEventListener('click', (e) => {
      e.stopPropagation();
      openMiniappWindow(m);
    });
    const shortcutBtn = card.querySelector('.mini-shortcut');
    if (shortcutBtn) shortcutBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      createMiniappShortcut(m);
    });
    card.querySelector('.mini-del').addEventListener('click', async (e) => {
      e.stopPropagation();
      const yes = await showConfirm({
        title: 'Удалить мини-приложение?',
        text: `«${m.title || m.slug}» будет удалено из панели miniapps.`,
        okLabel: 'Удалить',
      });
      if (!yes) return;
      try {
        const r = await fetch('/api/miniapps/' + encodeURIComponent(m.slug), { method: 'DELETE' });
        const j = await r.json();
        if (!r.ok || !j.ok) throw new Error(j.error || 'Не удалось удалить');
        closeMiniapp(m.slug);
        forgetMiniappLayout(m.slug);
        miniappsList = j.miniapps || [];
        updateMiniappsCount();
        renderMiniappsGrid();
        toast('Мини-приложение удалено');
      } catch (err) {
        toast('Ошибка: ' + err.message, true);
      }
    });
    grid.appendChild(card);
  }
}

async function openMiniapps() {
  const inp = $('#miniappsSearch');
  if (inp) inp.value = '';
  const clr = $('#miniappsSearchClear');
  if (clr) clr.classList.add('hidden');
  miniappsSearchQuery = '';
  showModal('miniappsModal');
  await loadMiniapps();
  renderMiniappsGrid();
}

function openMiniapp(m) {
  if (!m || !m.slug) return;
  hideModal('miniappsModal');
  const url = location.origin + miniappUrlWithProfile(m.url || `/miniapps/${m.slug}/`);
  openBrowserPanel({ type: 'url', url, title: m.title || m.slug });
}

/** Открыть мини-приложение отдельным окном Electron (в веб-версии — новая вкладка браузера). */
async function openMiniappWindow(m) {
  if (!m || !m.slug) return;
  if (IS_ELECTRON && window.ferstAPI && window.ferstAPI.openMiniApp) {
    try {
      const r = await window.ferstAPI.openMiniApp(m.slug, m.title || m.slug, state.profileId || FERST_PROFILE || '');
      if (!r || r.ok === false) { toast('Не удалось открыть окно: ' + ((r && r.error) || 'ошибка'), true); return; }
      hideModal('miniappsModal');
      toast(`Мини-приложение «${m.title || m.slug}» открыто в отдельном окне`);
    } catch (e) {
      toast('Ошибка открытия окна: ' + e.message, true);
    }
    return;
  }
  const url = location.origin + miniappUrlWithProfile(m.url || `/miniapps/${m.slug}/`);
  window.open(url, '_blank', 'noopener');
}

/** Создать ярлык мини-приложения на рабочем столе (Windows, Electron). */
async function createMiniappShortcut(m) {
  if (!m || !m.slug) return;
  if (!IS_ELECTRON || !window.ferstAPI || !window.ferstAPI.createMiniAppShortcut) {
    toast('Ярлык на рабочий стол доступен в Electron-приложении', true);
    return;
  }
  try {
    const r = await window.ferstAPI.createMiniAppShortcut(m.slug, m.title || m.slug);
    if (r && r.ok) {
      toast(`${r.existed ? 'Ярлык обновлён' : 'Ярлык создан'} на рабочем столе: ${r.name || (m.title || m.slug) + '.lnk'}`);
    } else {
      toast('Не удалось создать ярлык: ' + ((r && r.error) || 'ошибка'), true);
    }
  } catch (e) {
    toast('Ошибка создания ярлыка: ' + e.message, true);
  }
}

/* Живые события miniapps (приходят по общему SSE-каналу): карточки обновляются без перезагрузки страницы */
async function handleMiniappsEvent(d) {
  if (!d || d.type !== 'miniapps_changed') return;
  await loadMiniapps();
  if (!$('#miniappsModal').classList.contains('hidden')) renderMiniappsGrid();
  // если открытая вкладка браузера показывает это приложение — обновляем её
  const matchTab = () => browserTabs.find((t) => t.type === 'url' && t.url &&
    t.url.replace(/\/+$/, '').endsWith('/miniapps/' + (d.slug || '')));
  if (d.action === 'saved' && d.slug) {
    const tab = matchTab();
    if (tab && tab.frame) {
      try {
        tab.frame.src = tab.url + (tab.url.includes('?') ? '&' : '?') + 'v=' + Date.now();
        if (d.miniapp && d.miniapp.title) {
          tab.title = d.miniapp.title;
          if (activeBrowserTab === tab.id && $('#browserTitle')) $('#browserTitle').textContent = tab.title;
          renderBrowserTabs();
        }
      } catch { /* */ }
    }
  } else if (d.action === 'deleted' && d.slug) {
    const tab = matchTab();
    if (tab) closeBrowserTab(tab.id);
  }
  // Открытые виджеты и окна WinBox этого мини-приложения: обновляем содержимое/иконку или закрываем
  if (d.slug) {
    if (d.action === 'saved') refreshMiniappRuntime(d.slug, 'saved', d.miniapp || null);
    else if (d.action === 'deleted') { closeMiniapp(d.slug); forgetMiniappLayout(d.slug); }
  }
  toast(d.action === 'saved'
    ? `Мини-приложение «${(d.miniapp && d.miniapp.title) || d.slug}» ${d.miniapp && d.miniapp.createdAt && (Date.now() - d.miniapp.createdAt < 5000) ? 'создано' : 'обновлено'}`
    : 'Мини-приложение удалено');
}

/* ---------- Мини-приложения: виджеты на экране, окна WinBox и док запущенных ---------- */
// Виджеты и окна WinBox доступны только в развёрнутой версии (веб-интерфейс или полноэкранный режим Electron).
const MINIAPP_LAYOUT_KEY = 'ferst.miniappLayout.v1';
const MINIAPP_WIDGET_MIN_W = 240;
const MINIAPP_WIDGET_MIN_H = 170;
let miniappLayout = { widgets: {}, windows: {}, open: [] };
let miniappsLoaded = false;
let miniappLayoutLoaded = false;
let miniappWidgetsRestored = false;
let miniappWidgetZ = 1;
let activeMiniappSlug = null;
const miniappRuntime = new Map(); // slug → { slug, meta, kind: 'widget'|'window', minimized, widgetEl?, win?, iframe? }

function isExpandedUi() {
  return !DOCK_MODE || !!state.appFullscreen;
}
function miniappExpandedGuard() {
  if (isExpandedUi()) return true;
  toast('Виджеты и окна WinBox доступны в развёрнутой версии приложения — разверни окно на весь экран', true);
  return false;
}

/** HTML иконки мини-приложения: эмодзи, встроенная SVG-иконка, картинка по URL или иконка по умолчанию. */
function miniappIconHtml(m, size = 18) {
  const s = Math.max(10, Math.round(Number(size) || 18));
  const raw = String((m && m.icon) || '').trim();
  if (raw) {
    if (/^(https?:\/\/|\/|data:image\/)/i.test(raw)) {
      return `<img class="miniapp-icon-img" src="${escapeHtml(raw)}" alt="" draggable="false" style="width:${s}px;height:${s}px">`;
    }
    if (Object.prototype.hasOwnProperty.call(ICON_PATHS, raw)) return icon(raw, s, 1.95);
    const chars = Array.from(raw).slice(0, 4).join('');
    return `<span class="miniapp-icon-emoji" style="font-size:${Math.max(11, Math.round(s * 0.96))}px">${escapeHtml(chars)}</span>`;
  }
  return icon('apps', s, 1.9);
}
function miniappUrlWithProfile(raw) {
  let url = String(raw || '');
  const pid = String(state.profileId || FERST_PROFILE || '').trim();
  if (pid && url && !/[?&]profile=/.test(url)) url += (url.includes('?') ? '&' : '?') + 'profile=' + encodeURIComponent(pid);
  return url;
}
function miniappFrameUrl(m, bust = false) {
  const base = miniappUrlWithProfile((m && m.url) || `/miniapps/${encodeURIComponent((m && m.slug) || '')}/`);
  return bust ? base + (base.includes('?') ? '&' : '?') + 'v=' + Date.now() : base;
}
function miniappBySlug(slug) {
  return (miniappsList || []).find((m) => m && m.slug === slug) || null;
}

function loadMiniappLayout() {
  if (miniappLayoutLoaded) return;
  miniappLayoutLoaded = true;
  try {
    const raw = JSON.parse(localStorage.getItem(MINIAPP_LAYOUT_KEY) || 'null');
    if (raw && typeof raw === 'object') {
      miniappLayout = {
        widgets: raw.widgets && typeof raw.widgets === 'object' && !Array.isArray(raw.widgets) ? raw.widgets : {},
        windows: raw.windows && typeof raw.windows === 'object' && !Array.isArray(raw.windows) ? raw.windows : {},
        open: Array.isArray(raw.open) ? raw.open.filter((x) => typeof x === 'string' && x) : [],
      };
    }
  } catch { /* повреждённый localStorage — начинаем с чистого layout */ }
}
function saveMiniappLayout() {
  try {
    const open = [];
    for (const rec of miniappRuntime.values()) if (rec.kind === 'widget') open.push(rec.slug);
    miniappLayout.open = open;
    localStorage.setItem(MINIAPP_LAYOUT_KEY, JSON.stringify({
      widgets: miniappLayout.widgets || {},
      windows: miniappLayout.windows || {},
      open,
    }));
  } catch { /* localStorage недоступен */ }
}
function forgetMiniappLayout(slug) {
  if (!slug) return;
  if (miniappLayout.widgets) delete miniappLayout.widgets[slug];
  if (miniappLayout.windows) delete miniappLayout.windows[slug];
  miniappLayout.open = (miniappLayout.open || []).filter((s) => s !== slug);
  saveMiniappLayout();
}
let miniappLayoutSaveTimer = null;
function saveMiniappLayoutSoon() {
  if (miniappLayoutSaveTimer) return;
  miniappLayoutSaveTimer = setTimeout(() => { miniappLayoutSaveTimer = null; saveMiniappLayout(); }, 150);
}
function saveMiniappWindowRect(rec) {
  if (!rec || !rec.slug || !rec.lastRect) return;
  miniappLayout.windows = miniappLayout.windows || {};
  miniappLayout.windows[rec.slug] = { ...rec.lastRect };
  saveMiniappLayoutSoon();
}

function clampMiniappRect(x, y, w, h) {
  const vw = Math.max(360, window.innerWidth || 1024);
  const vh = Math.max(260, window.innerHeight || 768);
  const maxW = Math.max(MINIAPP_WIDGET_MIN_W, vw - 16);
  const maxH = Math.max(MINIAPP_WIDGET_MIN_H, vh - 16);
  const width = Math.round(Math.max(MINIAPP_WIDGET_MIN_W, Math.min(Number(w) || 360, maxW)));
  const height = Math.round(Math.max(MINIAPP_WIDGET_MIN_H, Math.min(Number(h) || 280, maxH)));
  const nx = Number.isFinite(Number(x)) ? Number(x) : 24;
  const ny = Number.isFinite(Number(y)) ? Number(y) : 24;
  return {
    x: Math.round(Math.max(8, Math.min(nx, Math.max(8, vw - width - 8)))),
    y: Math.round(Math.max(8, Math.min(ny, Math.max(8, vh - height - 8)))),
    w: width,
    h: height,
  };
}
function defaultMiniappWidgetRect() {
  const vw = Math.max(360, window.innerWidth || 1024);
  const vh = Math.max(260, window.innerHeight || 768);
  const n = miniappRuntime.size;
  const w = Math.min(380, Math.max(MINIAPP_WIDGET_MIN_W, vw - 32));
  const h = Math.min(300, Math.max(MINIAPP_WIDGET_MIN_H, vh - 120));
  return clampMiniappRect(vw - w - 26 - (n % 4) * 26, 92 + (n % 5) * 22, w, h);
}
function widgetRectFromEl(el) {
  return {
    x: parseFloat(el.style.left) || 0,
    y: parseFloat(el.style.top) || 0,
    w: parseFloat(el.style.width) || el.offsetWidth || MINIAPP_WIDGET_MIN_W,
    h: parseFloat(el.style.height) || el.offsetHeight || MINIAPP_WIDGET_MIN_H,
  };
}
function applyWidgetRect(el, rect) {
  el.style.left = rect.x + 'px';
  el.style.top = rect.y + 'px';
  el.style.width = rect.w + 'px';
  el.style.height = rect.h + 'px';
}
function saveWidgetRect(slug, el) {
  const r = widgetRectFromEl(el);
  miniappLayout.widgets = miniappLayout.widgets || {};
  miniappLayout.widgets[slug] = { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h) };
  saveMiniappLayout();
}

/* ----- Dock запущенных приложений над чатом ----- */
function updateMiniappFocusUi() {
  for (const rec of miniappRuntime.values()) {
    if (rec.kind === 'widget' && rec.widgetEl) {
      rec.widgetEl.classList.toggle('focused', activeMiniappSlug === rec.slug && !rec.minimized);
    }
  }
}
function renderMiniappDock() {
  const dock = $('#appDock');
  if (!dock) return;
  const list = Array.from(miniappRuntime.values());
  dock.classList.toggle('hidden', !list.length);
  dock.innerHTML = '';
  for (const rec of list) {
    const m = rec.meta || {};
    const focused = activeMiniappSlug === rec.slug && !rec.minimized;
    const item = document.createElement('div');
    item.className = 'app-dock-item' + (focused ? ' focused' : '') + (rec.minimized ? ' minimized' : '') + (rec.kind === 'window' ? ' is-win' : ' is-widget');
    item.dataset.slug = rec.slug;
    item.dataset.kind = rec.kind;
    item.setAttribute('role', 'button');
    item.tabIndex = 0;
    item.title = `${m.title || rec.slug} — ${rec.minimized ? 'развернуть' : focused ? 'свернуть' : 'показать'}`;
    item.innerHTML = `<span class="app-dock-ic">${miniappIconHtml(m, 17)}</span>` +
      `<span class="app-dock-label">${escapeHtml(m.title || rec.slug)}</span>` +
      `<span class="app-dock-kind" aria-hidden="true">${rec.kind === 'window' ? icon('window', 11, 2) : icon('widget', 11, 2)}</span>` +
      `<button class="app-dock-close" type="button" title="Закрыть" aria-label="Закрыть ${escapeHtml(m.title || rec.slug)}">${icon('xmark', 11, 2.2)}</button>`;
    item.addEventListener('click', (e) => {
      if (e.target.closest('.app-dock-close')) return;
      toggleMiniappFromDock(rec.slug);
    });
    item.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleMiniappFromDock(rec.slug); }
    });
    item.querySelector('.app-dock-close').addEventListener('click', (e) => {
      e.stopPropagation();
      closeMiniapp(rec.slug);
    });
    dock.appendChild(item);
  }
}
function toggleMiniappFromDock(slug) {
  const rec = miniappRuntime.get(slug);
  if (!rec) return;
  if (rec.kind === 'window') {
    const win = rec.win;
    if (!win) return;
    if (win.min) { win.restore(); win.focus(); }
    else if (activeMiniappSlug === slug && win.focused) { win.minimize(); }
    else { win.focus(); activeMiniappSlug = slug; updateMiniappFocusUi(); renderMiniappDock(); }
    return;
  }
  if (rec.minimized) restoreMiniappWidget(rec);
  else if (activeMiniappSlug === slug) minimizeMiniappWidget(rec);
  else focusMiniappWidget(rec);
}

/* ----- Виджеты ----- */
function focusMiniappWidget(rec) {
  if (!rec || rec.kind !== 'widget' || !rec.widgetEl) return;
  if (rec.minimized) {
    rec.minimized = false;
    rec.widgetEl.classList.remove('minimized');
  }
  rec.widgetEl.style.zIndex = String(++miniappWidgetZ);
  activeMiniappSlug = rec.slug;
  updateMiniappFocusUi();
  renderMiniappDock();
}
function minimizeMiniappWidget(rec) {
  if (!rec || rec.kind !== 'widget' || !rec.widgetEl) return;
  rec.minimized = true;
  rec.widgetEl.classList.add('minimized');
  if (activeMiniappSlug === rec.slug) activeMiniappSlug = null;
  updateMiniappFocusUi();
  renderMiniappDock();
}
function restoreMiniappWidget(rec) {
  if (!rec || rec.kind !== 'widget' || !rec.widgetEl) return;
  rec.minimized = false;
  rec.widgetEl.classList.remove('minimized');
  const r = widgetRectFromEl(rec.widgetEl);
  applyWidgetRect(rec.widgetEl, clampMiniappRect(r.x, r.y, r.w, r.h));
  focusMiniappWidget(rec);
}
function bindMiniappWidget(rec) {
  const el = rec.widgetEl;
  const slug = rec.slug;
  el.addEventListener('pointerdown', () => { if (miniappRuntime.get(slug) === rec) focusMiniappWidget(rec); }, true);
  el.querySelectorAll('.miniapp-widget-btn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const act = btn.dataset.wact;
      if (act === 'close') closeMiniapp(slug);
      else if (act === 'min') minimizeMiniappWidget(rec);
      else if (act === 'window') {
        const m = rec.meta || { slug };
        const rect = widgetRectFromEl(el);
        disposeMiniappWidget(rec);
        openMiniappWinBox(m, { rect: { x: rect.x, y: rect.y, w: Math.max(420, rect.w), h: Math.max(320, rect.h) } });
      }
    });
  });
  const bar = el.querySelector('[data-drag]');
  if (bar) bar.addEventListener('pointerdown', (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    if (e.target.closest('button')) return;
    e.preventDefault();
    focusMiniappWidget(rec);
    const start = widgetRectFromEl(el);
    const sx = e.clientX, sy = e.clientY;
    el.classList.add('dragging');
    const move = (ev) => {
      const nr = clampMiniappRect(start.x + (ev.clientX - sx), start.y + (ev.clientY - sy), start.w, start.h);
      applyWidgetRect(el, nr);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      el.classList.remove('dragging');
      saveWidgetRect(slug, el);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  });
  el.querySelectorAll('[data-resize]').forEach((handle) => {
    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== undefined && e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      focusMiniappWidget(rec);
      const dir = handle.dataset.resize || 'se';
      const start = widgetRectFromEl(el);
      const sx = e.clientX, sy = e.clientY;
      el.classList.add('resizing');
      const move = (ev) => {
        const vw = Math.max(360, window.innerWidth || 1024);
        const vh = Math.max(260, window.innerHeight || 768);
        let w = start.w, h = start.h;
        if (dir.includes('e')) w = Math.max(MINIAPP_WIDGET_MIN_W, Math.min(start.w + (ev.clientX - sx), vw - start.x - 8));
        if (dir.includes('s')) h = Math.max(MINIAPP_WIDGET_MIN_H, Math.min(start.h + (ev.clientY - sy), vh - start.y - 8));
        applyWidgetRect(el, { x: start.x, y: start.y, w: Math.round(w), h: Math.round(h) });
      };
      const up = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        window.removeEventListener('pointercancel', up);
        el.classList.remove('resizing');
        saveWidgetRect(slug, el);
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
      window.addEventListener('pointercancel', up);
    });
  });
}
function disposeMiniappWidget(rec, opts = {}) {
  if (!rec) return;
  const el = rec.widgetEl;
  if (rec.slug && miniappRuntime.get(rec.slug) === rec) miniappRuntime.delete(rec.slug);
  if (el && el.parentNode) el.parentNode.removeChild(el);
  rec.widgetEl = null;
  if (activeMiniappSlug === rec.slug) activeMiniappSlug = null;
  if (rec.slug) miniappLayout.open = (miniappLayout.open || []).filter((s) => s !== rec.slug);
  if (!opts.keepLayout) saveMiniappLayout();
  updateMiniappFocusUi();
  renderMiniappDock();
}
function openMiniappWidget(m, opts = {}) {
  if (!m || !m.slug) return null;
  if (!opts.restore && !miniappExpandedGuard()) return null;
  loadMiniappLayout();
  const slug = m.slug;
  const layer = $('#miniappWidgetLayer');
  if (!layer) return null;
  const existing = miniappRuntime.get(slug);
  if (existing) {
    if (existing.kind === 'widget') { restoreMiniappWidget(existing); return existing; }
    // Окно WinBox → превращаем в виджет с той же геометрией
    const wrect = miniappWindowRect(existing);
    disposeMiniappWindow(existing);
    if (wrect && !opts.rect) opts = { ...opts, rect: { x: wrect.x, y: wrect.y, w: Math.max(MINIAPP_WIDGET_MIN_W, wrect.w), h: Math.max(MINIAPP_WIDGET_MIN_H, wrect.h) } };
  }
  const fresh = miniappBySlug(slug);
  const meta = fresh || (miniappsList || []).find((x) => x && x.slug === slug) || { ...m };
  const savedRect = (opts.rect && Number.isFinite(Number(opts.rect.w || opts.rect.width)))
    ? opts.rect
    : (miniappLayout.widgets && miniappLayout.widgets[slug]) || (opts.rect || null);
  const rect = savedRect
    ? clampMiniappRect(savedRect.x, savedRect.y, savedRect.w || savedRect.width, savedRect.h || savedRect.height)
    : defaultMiniappWidgetRect();
  const rec = { slug, meta, kind: 'widget', minimized: false, widgetEl: null };
  const el = document.createElement('div');
  el.className = 'miniapp-widget';
  el.dataset.slug = slug;
  applyWidgetRect(el, rect);
  el.innerHTML = `
    <div class="miniapp-widget-bar" data-drag>
      <span class="miniapp-widget-ic">${miniappIconHtml(meta, 15)}</span>
      <span class="miniapp-widget-title">${escapeHtml(meta.title || slug)}</span>
      <span class="miniapp-widget-actions">
        <button class="miniapp-widget-btn" type="button" data-wact="window" title="Открыть в окне WinBox" aria-label="Открыть в окне WinBox">${icon('window', 13, 2)}</button>
        <button class="miniapp-widget-btn" type="button" data-wact="min" title="Свернуть в док" aria-label="Свернуть в док">${icon('minimize', 13, 2.2)}</button>
        <button class="miniapp-widget-btn danger" type="button" data-wact="close" title="Закрыть виджет" aria-label="Закрыть виджет">${icon('xmark', 13, 2.2)}</button>
      </span>
    </div>
    <div class="miniapp-widget-body">
      <iframe class="miniapp-frame" src="${escapeHtml(miniappFrameUrl(meta))}" title="${escapeHtml(meta.title || slug)}" allow="clipboard-read; clipboard-write; autoplay; fullscreen"></iframe>
    </div>
    <div class="miniapp-resize miniapp-resize-e" data-resize="e" title="Потяни, чтобы изменить ширину"></div>
    <div class="miniapp-resize miniapp-resize-s" data-resize="s" title="Потяни, чтобы изменить высоту"></div>
    <div class="miniapp-resize miniapp-resize-se" data-resize="se" title="Потяни, чтобы изменить размер"></div>`;
  rec.widgetEl = el;
  miniappRuntime.set(slug, rec);
  miniappLayout.widgets = miniappLayout.widgets || {};
  miniappLayout.widgets[slug] = { x: rect.x, y: rect.y, w: rect.w, h: rect.h };
  layer.appendChild(el);
  bindMiniappWidget(rec);
  saveMiniappLayout();
  focusMiniappWidget(rec);
  return rec;
}

/* ----- Окна WinBox ----- */
function miniappWindowRect(rec) {
  const win = rec && rec.win;
  if (!win) return rec && rec.lastRect ? { ...rec.lastRect } : null;
  return { x: Math.round(win.x), y: Math.round(win.y), w: Math.round(win.width), h: Math.round(win.height) };
}
function miniappWinGeometryLocked(win, rec) {
  return !win || !win.g || rec.full || win.g.classList.contains('max') || win.g.classList.contains('min') || win.g.classList.contains('miniapp-full');
}
function disposeMiniappWindow(rec) {
  if (!rec) return;
  const win = rec.win;
  rec.converting = true;
  if (rec.slug && miniappRuntime.get(rec.slug) === rec) miniappRuntime.delete(rec.slug);
  if (win) { try { win.close(); } catch { /* */ } }
  rec.win = null;
  if (activeMiniappSlug === rec.slug) activeMiniappSlug = null;
  updateMiniappFocusUi();
  renderMiniappDock();
}
function toggleMiniappWindowFull(rec) {
  const win = rec && rec.win;
  if (!win || !win.g) return;
  if (rec.full) {
    rec.full = false;
    win.removeClass('miniapp-full');
    win.removeClass('no-move');
    win.removeClass('no-resize');
    win.resize();
    win.move();
    renderMiniappDock();
    return;
  }
  if (win.min) win.restore();
  if (win.max) win.restore();
  rec.full = true;
  win.addClass('miniapp-full');
  win.addClass('no-move');
  win.addClass('no-resize');
  win.resize(Math.max(320, window.innerWidth || 1024), Math.max(220, window.innerHeight || 768), true);
  win.move(0, 0, true);
  win.focus();
  renderMiniappDock();
}
function openMiniappWinBox(m, opts = {}) {
  if (!m || !m.slug) return null;
  if (typeof WinBox !== 'function') { toast('Библиотека WinBox не загружена', true); return null; }
  if (!miniappExpandedGuard()) return null;
  loadMiniappLayout();
  const slug = m.slug;
  const layer = $('#miniappWinLayer');
  if (!layer) return null;
  const existing = miniappRuntime.get(slug);
  if (existing) {
    if (existing.kind === 'window') {
      const w = existing.win;
      if (w) { if (w.min) w.restore(); w.focus(); }
      return existing;
    }
    // Виджет → превращаем в окно WinBox
    const wr = existing.widgetEl ? widgetRectFromEl(existing.widgetEl) : null;
    disposeMiniappWidget(existing);
    if (wr && !opts.rect) opts = { ...opts, rect: { x: wr.x, y: wr.y, w: Math.max(420, wr.w), h: Math.max(320, wr.h) } };
  }
  const fresh = miniappBySlug(slug);
  const meta = fresh || (miniappsList || []).find((x) => x && x.slug === slug) || { ...m };
  const vw = Math.max(360, window.innerWidth || 1024);
  const vh = Math.max(260, window.innerHeight || 768);
  const saved = opts.rect || (miniappLayout.windows && miniappLayout.windows[slug]) || null;
  const width = Math.max(340, Math.min(Number(saved && (saved.w || saved.width)) || 600, vw - 24));
  const height = Math.max(240, Math.min(Number(saved && (saved.h || saved.height)) || 460, vh - 24));
  const count = Array.from(miniappRuntime.values()).filter((r) => r.kind === 'window').length;
  const dx = saved && Number.isFinite(Number(saved.x)) ? Number(saved.x) : Math.round((vw - width) / 2) + (count % 5) * 26 - 52;
  const dy = saved && Number.isFinite(Number(saved.y)) ? Number(saved.y) : Math.round((vh - height) / 2) + (count % 5) * 22 - 44;
  const x = Math.max(8, Math.min(dx, Math.max(8, vw - width - 8)));
  const y = Math.max(8, Math.min(dy, Math.max(8, vh - height - 8)));
  const rec = {
    slug, meta, kind: 'window', win: null, iframe: null,
    minimized: false, full: false, converting: false,
    lastRect: { x, y, w: Math.round(width), h: Math.round(height) },
  };
  const iframeHtml = `<iframe class="miniapp-frame" src="${escapeHtml(miniappFrameUrl(meta))}" title="${escapeHtml(meta.title || slug)}" allow="clipboard-read; clipboard-write; autoplay; fullscreen"></iframe>`;
  let win = null;
  try {
    win = new WinBox({
      title: meta.title || slug,
      root: layer,
      class: 'miniapp-winbox',
      width: Math.round(width),
      height: Math.round(height),
      x, y,
      header: 36,
      minwidth: 320,
      minheight: 220,
      html: iframeHtml,
      oncreate() {
        rec.win = this;
        this.g.dataset.slug = slug;
        const iconEl = this.g.querySelector('.wb-icon');
        if (iconEl) {
          iconEl.innerHTML = miniappIconHtml(meta, 15);
          iconEl.style.backgroundImage = 'none';
        }
        // Кнопка «на весь экран»: своя реализация в пределах окна приложения (работает и без Fullscreen API)
        let fullBtn = this.g.querySelector('.wb-full');
        if (!fullBtn) {
          const ctrl = this.g.querySelector('.wb-control');
          const closeBtn = this.g.querySelector('.wb-close');
          if (ctrl && closeBtn) {
            fullBtn = document.createElement('span');
            fullBtn.className = 'wb-full';
            ctrl.insertBefore(fullBtn, closeBtn);
          }
        }
        this.removeClass('no-full');
        if (fullBtn) {
          const btn = fullBtn.cloneNode(true);
          btn.title = 'На весь экран';
          fullBtn.parentNode.replaceChild(btn, fullBtn);
          btn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); toggleMiniappWindowFull(rec); });
        }
        const minBtn = this.g.querySelector('.wb-min');
        if (minBtn) minBtn.title = 'Свернуть в док';
        const maxBtn = this.g.querySelector('.wb-max');
        if (maxBtn) maxBtn.title = 'Развернуть';
        const closeBtn = this.g.querySelector('.wb-close');
        if (closeBtn) closeBtn.title = 'Закрыть';
        rec.iframe = this.body.querySelector('iframe.miniapp-frame');
      },
      onfocus() {
        rec.win = this;
        rec.minimized = false;
        activeMiniappSlug = slug;
        updateMiniappFocusUi();
        renderMiniappDock();
      },
      onblur() {
        if (activeMiniappSlug === slug) { activeMiniappSlug = null; updateMiniappFocusUi(); renderMiniappDock(); }
      },
      onminimize() {
        rec.minimized = true;
        rec.full = false;
        try { this.removeClass('miniapp-full'); this.removeClass('no-move'); this.removeClass('no-resize'); } catch { /* */ }
        if (activeMiniappSlug === slug) activeMiniappSlug = null;
        updateMiniappFocusUi();
        renderMiniappDock();
      },
      onrestore() {
        rec.minimized = false;
        rec.full = false;
        try { this.removeClass('miniapp-full'); this.removeClass('no-move'); this.removeClass('no-resize'); } catch { /* */ }
        renderMiniappDock();
      },
      onmaximize() {
        rec.full = false;
        try { this.removeClass('miniapp-full'); this.removeClass('no-move'); this.removeClass('no-resize'); } catch { /* */ }
        renderMiniappDock();
      },
      onmove(nx, ny) {
        if (miniappWinGeometryLocked(this, rec)) return;
        rec.lastRect.x = Math.round(nx);
        rec.lastRect.y = Math.round(ny);
        saveMiniappWindowRect(rec);
      },
      onresize(nw, nh) {
        if (miniappWinGeometryLocked(this, rec)) return;
        rec.lastRect.w = Math.round(nw);
        rec.lastRect.h = Math.round(nh);
        saveMiniappWindowRect(rec);
      },
      onclose() {
        rec.win = null;
        if (rec.converting) return;
        if (miniappRuntime.get(slug) === rec) miniappRuntime.delete(slug);
        if (activeMiniappSlug === slug) activeMiniappSlug = null;
        try { saveMiniappLayout(); } catch { /* */ }
        updateMiniappFocusUi();
        renderMiniappDock();
      },
    });
  } catch (e) {
    toast('Не удалось открыть окно WinBox: ' + (e && e.message ? e.message : e), true);
    return null;
  }
  rec.win = win;
  miniappRuntime.set(slug, rec);
  activeMiniappSlug = slug;
  updateMiniappFocusUi();
  renderMiniappDock();
  return rec;
}

/* ----- Закрытие, конверсия, живые обновления ----- */
function closeMiniapp(slug) {
  const rec = miniappRuntime.get(slug);
  if (!rec) return;
  if (rec.kind === 'window') {
    if (rec.win) { try { rec.win.close(); } catch { /* */ } }
    else {
      miniappRuntime.delete(slug);
      if (activeMiniappSlug === slug) activeMiniappSlug = null;
      updateMiniappFocusUi();
      renderMiniappDock();
    }
  } else {
    disposeMiniappWidget(rec);
  }
  if (activeMiniappSlug === slug) { activeMiniappSlug = null; updateMiniappFocusUi(); renderMiniappDock(); }
}
function refreshMiniappRuntime(slug, action, item) {
  const rec = miniappRuntime.get(slug);
  if (!rec) return;
  if (action === 'deleted') { closeMiniapp(slug); return; }
  const fresh = item || miniappBySlug(slug);
  if (fresh) rec.meta = { ...(rec.meta || {}), ...fresh };
  const meta = rec.meta || { slug };
  if (rec.kind === 'widget' && rec.widgetEl) {
    const ic = rec.widgetEl.querySelector('.miniapp-widget-ic');
    if (ic) ic.innerHTML = miniappIconHtml(meta, 15);
    const t = rec.widgetEl.querySelector('.miniapp-widget-title');
    if (t) t.textContent = meta.title || slug;
    const frame = rec.widgetEl.querySelector('iframe.miniapp-frame');
    if (frame) {
      try { frame.src = miniappFrameUrl(meta, true); } catch { /* */ }
      if (meta.title) frame.title = meta.title;
    }
  } else if (rec.kind === 'window' && rec.win) {
    try {
      rec.win.setTitle(meta.title || slug);
      const iconEl = rec.win.g && rec.win.g.querySelector('.wb-icon');
      if (iconEl) { iconEl.innerHTML = miniappIconHtml(meta, 15); iconEl.style.backgroundImage = 'none'; }
      const frame = rec.win.body && rec.win.body.querySelector('iframe.miniapp-frame');
      if (frame) {
        try { frame.src = miniappFrameUrl(meta, true); } catch { /* */ }
        if (meta.title) frame.title = meta.title;
      }
    } catch { /* */ }
  }
  renderMiniappDock();
}
function restoreMiniappWidgets() {
  loadMiniappLayout();
  if (!miniappsLoaded) return; // список мини-приложений ещё не загружен — восстановим после загрузки
  const available = new Map((miniappsList || []).filter((m) => m && m.slug).map((m) => [m.slug, m]));
  const wanted = (miniappLayout.open || []).filter((slug) => available.has(slug));
  miniappLayout.open = wanted;
  if (miniappWidgetsRestored) return;
  if (!isExpandedUi()) return; // в компактном доке восстановим при разворачивании
  miniappWidgetsRestored = true;
  for (const slug of wanted) {
    if (miniappRuntime.has(slug)) continue;
    const m = available.get(slug);
    if (m) openMiniappWidget(m, { restore: true });
  }
  renderMiniappDock();
}
function initMiniappDesktop() {
  loadMiniappLayout();
  if (window.__miniappDesktopInited) return;
  window.__miniappDesktopInited = true;
  window.addEventListener('resize', () => {
    for (const rec of miniappRuntime.values()) {
      if (rec.kind === 'widget' && rec.widgetEl) {
        const r = widgetRectFromEl(rec.widgetEl);
        applyWidgetRect(rec.widgetEl, clampMiniappRect(r.x, r.y, r.w, r.h));
      } else if (rec.kind === 'window' && rec.win && rec.full) {
        try {
          rec.win.resize(Math.max(320, window.innerWidth || 1024), Math.max(220, window.innerHeight || 768), true);
          rec.win.move(0, 0, true);
        } catch { /* */ }
      }
    }
  });
  document.addEventListener('pointerdown', (e) => {
    const t = e.target;
    if (!t || !t.closest) return;
    if (t.closest('.miniapp-widget, .winbox.miniapp-winbox, #appDock')) return;
    if (activeMiniappSlug) { activeMiniappSlug = null; updateMiniappFocusUi(); renderMiniappDock(); }
  }, true);
  window.addEventListener('blur', () => {
    setTimeout(() => {
      const ae = document.activeElement;
      if (!ae || ae.tagName !== 'IFRAME' || !ae.classList.contains('miniapp-frame')) return;
      const host = ae.closest('.miniapp-widget, .winbox.miniapp-winbox');
      if (!host) return;
      const slug = host.dataset.slug || '';
      const rec = miniappRuntime.get(slug);
      if (!rec) return;
      if (rec.kind === 'window' && rec.win) { try { rec.win.focus(); } catch { /* */ } }
      else if (rec.kind === 'widget') focusMiniappWidget(rec);
    }, 0);
  });
}

/* ---------- Модалка памяти ---------- */
function memPill(label, value, accent = false) {
  return `<span class="mem-pill${accent ? ' accent' : ''}">${escapeHtml(label)}: <b>${escapeHtml(String(value))}</b></span>`;
}

function renderMemoryOverviewBar(ov) {
  const box = $('#memOverview');
  if (!box) return;
  if (!ov) { box.innerHTML = ''; return; }
  const hrr = ov.hrr || {};
  const pills = [
    memPill('Режим', ov.mode || '—', true),
    memPill('Активных фактов', ov.activeFacts || 0),
    memPill('Версий в истории', Math.max(0, (ov.facts || 0) - (ov.activeFacts || 0))),
    memPill('Событий архива', ov.events || 0),
    memPill('Саммари', ov.summaries || 0),
    memPill('Фрагментов .md', ov.chunks || 0),
    memPill('HRR-ассоциаций', hrr.associations || 0),
  ];
  if (ov.note) pills.push(`<span class="mem-pill">${escapeHtml(ov.note)}</span>`);
  box.innerHTML = pills.join('');
}

function renderFactRows(facts) {
  if (!facts || !facts.length) return '<div class="mem-empty">Структурированных фактов пока нет. Агент добавит их через memory_update или авторефлексию.</div>';
  return facts.map((f) => {
    const ts = f.updatedAt ? new Date(f.updatedAt).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
    const tags = (f.tags || []).map((t) => `<span class="mf-tag">${escapeHtml(t)}</span>`).join('');
    return `<div class="mem-fact-row"><span class="mf-key">${escapeHtml(f.subject)} · ${escapeHtml(f.attribute)} =</span><span class="mf-val">${escapeHtml(f.value)}</span>${tags}${ts ? `<span class="mf-date">${escapeHtml(ts)}</span>` : ''}</div>`;
  }).join('');
}

function renderSummaryRows(summaries) {
  if (!summaries || !summaries.length) return '<div class="mem-empty">Саммари пока нет: они появятся после ходов диалога (авторефлексия) или через memory_summarize.</div>';
  const lvl = { turn: 'Ходы', session: 'Сессии', topic: 'Темы' };
  let out = '';
  for (const level of ['session', 'topic', 'turn']) {
    const list = summaries.filter((s) => s.level === level);
    if (!list.length) continue;
    out += `<div class="mem-section-title">${lvl[level]} · ${list.length}</div>`;
    for (const s of list) {
      const refs = s.eventFrom || s.eventTo ? ` · события #${s.eventFrom || '?'}–#${s.eventTo || '?'}` : '';
      out += `<div class="search-hit"><div class="hit-meta">${escapeHtml(s.level === 'turn' ? 'ход' : s.level === 'session' ? 'сессия' : 'тема')}${s.sessionId ? ' · ' + escapeHtml(s.sessionId) : ''}${refs}</div><b>${escapeHtml(s.title || '')}</b><br>${escapeHtml(s.content || '')}</div>`;
    }
  }
  return out;
}

function openMemoryOverview(el) {
  document.querySelectorAll('.memory-file').forEach((x) => x.classList.remove('active'));
  if (el) el.classList.add('active');
  const ov = state._memOverview || {};
  const facts = ov.activeFactList || [];
  const summaries = ov.summaryList || [];
  $('#memViewerHead').textContent = `Обзор памяти · ${ov.mode || '—'} · фактов ${ov.activeFacts || 0}, событий ${ov.events || 0}, саммари ${ov.summaries || 0}`;
  const box = $('#memViewerBody');
  box.innerHTML =
    `<div class="mem-section-title">Активные факты (${facts.length})</div>${renderFactRows(facts)}` +
    `<div class="mem-section-title">Дерево саммари (${summaries.length})</div>${renderSummaryRows(summaries)}`;
}

async function openMemory() {
  setMemoryGraphMode(false);
  showModal('memoryModal');
  $('#memSearchInput').value = '';
  const mws = state.sessionWorkspace || '';
  state._memWs = mws;
  let files = [];
  let ov = null;
  try {
    [files, ov] = await Promise.all([
      fetch('/api/memory/files' + (mws ? '?ws=' + encodeURIComponent(mws) : '')).then((r) => r.json()),
      fetch('/api/memory/overview').then((r) => r.json()).catch(() => null),
    ]);
  } catch { /* */ }
  state._memOverview = ov;
  renderMemoryOverviewBar(ov);
  const box = $('#memoryFiles');
  box.innerHTML = '';
  const overview = document.createElement('div');
  overview.className = 'memory-file';
  overview.innerHTML = `${icon('database', 14)}<span>Обзор: факты и саммари</span><em class="mem-kind">${ov ? (ov.activeFacts || 0) : 0}</em>`;
  overview.addEventListener('click', () => openMemoryOverview(overview));
  box.appendChild(overview);
  for (const f of files) {
    const div = document.createElement('div');
    div.className = 'memory-file' + (f.project ? ' project' : '');
    div.innerHTML = `${icon(f.project ? 'book' : 'fileText', 14)}<span>${escapeHtml(f.name)}</span>${f.project ? '<em class="mem-kind">проект</em>' : ''}`;
    div.addEventListener('click', () => (f.project ? openProjectMemory(div) : openMemFile(f.name, div)));
    box.appendChild(div);
  }
  overview.click();
}

/* ---------- Граф знаний в модалке «Память агента» ---------- */
let memoryGraphView = null;
let memoryGraphMode = false;
let memoryGraphTurns = false;
let memoryGraphReqSeq = 0;

function setMemoryGraphMode(on) {
  const next = !!on;
  memoryGraphMode = next;
  if (!next) memoryGraphReqSeq++;
  const modal = $('#memoryModalBox');
  if (modal) modal.classList.toggle('memory-graph-mode', next);
  const classic = $('#memoryClassic');
  if (classic) classic.classList.toggle('hidden', next);
  const graph = $('#memoryGraph');
  if (graph) graph.classList.toggle('hidden', !next);
  const btn = $('#btnMemoryGraph');
  if (btn) {
    btn.classList.toggle('active', next);
    btn.setAttribute('aria-pressed', next ? 'true' : 'false');
    btn.title = next ? 'Вернуться к списку памяти' : 'Показать граф знаний';
  }
  if (next && memoryGraphView) {
    requestAnimationFrame(() => {
      try {
        const cv = memoryGraphView.canvas;
        const w = Math.max(320, Math.round(cv.clientWidth || 0));
        const h = Math.max(260, Math.round(cv.clientHeight || 0));
        memoryGraphView.W = w; memoryGraphView.H = h;
        memoryGraphView.svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
        if (memoryGraphView.nodes.length) memoryGraphView.fit();
      } catch { /* */ }
    });
  }
}

async function loadMemoryGraph() {
  if (!memoryGraphView) return;
  const seq = ++memoryGraphReqSeq;
  memoryGraphView.showLoading(memoryGraphTurns ? 'Собираем факты и саммари ходов…' : 'Строим граф знаний…');
  try {
    const r = await fetch('/api/memory/graph' + (memoryGraphTurns ? '?turns=1' : ''));
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(j.error || 'Не удалось построить граф знаний');
    if (seq !== memoryGraphReqSeq || !memoryGraphMode) return;
    memoryGraphView.setData(j, { turns: memoryGraphTurns });
  } catch (e) {
    if (seq !== memoryGraphReqSeq || !memoryGraphMode) return;
    memoryGraphView.setError(e.message || 'Ошибка загрузки графа');
  }
}

async function openMemoryGraph() {
  setMemoryGraphMode(true);
  if (!window.MemoryGraphView) {
    toast('Модуль графа знаний не загрузился', true);
    setMemoryGraphMode(false);
    return;
  }
  if (!memoryGraphView) {
    try {
      memoryGraphView = new window.MemoryGraphView({
        root: $('#memoryGraph'),
        onBack: () => setMemoryGraphMode(false),
        onRefresh: () => loadMemoryGraph(),
        onTurnsChange: (on) => { memoryGraphTurns = !!on; loadMemoryGraph(); },
      });
    } catch (e) {
      toast(e.message || 'Не удалось открыть граф знаний', true);
      setMemoryGraphMode(false);
      return;
    }
  }
  memoryGraphView.setTurnsChecked(memoryGraphTurns);
  await loadMemoryGraph();
}

/* ---------- Карта кода (визуализация codebase_map): граф связей и treemap ---------- */
let codeMapView = null;

function closeCodeMapModal() {
  hideModal('codeMapModal');
  const btn = $('#btnBrowserCodeMap');
  if (btn) { btn.classList.remove('active'); btn.setAttribute('aria-pressed', 'false'); }
}

function openCodeMapModal() {
  if (!window.CodeMapGraphView) { toast('Модуль «Карта кода» не загружен', true); return; }
  showModal('codeMapModal');
  const btn = $('#btnBrowserCodeMap');
  if (btn) { btn.classList.add('active'); btn.setAttribute('aria-pressed', 'true'); }
  if (!codeMapView) {
    try {
      codeMapView = new window.CodeMapGraphView({
        onOpenFile: (rel, node) => {
          closeCodeMapModal();
          const ws = browserWorkspaceRoot() || '';
          const title = String((node && node.name) || String(rel || '').split('/').pop() || rel);
          openBrowserPanel({ type: 'file', path: String(rel || ''), workspace: ws, title });
        },
        onClose: () => closeCodeMapModal(),
      });
    } catch (e) {
      toast('Не удалось открыть карту кода: ' + (e.message || String(e)), true);
      closeCodeMapModal();
      return;
    }
  }
  codeMapView.open();
}

async function openProjectMemory(el) {
  document.querySelectorAll('.memory-file').forEach((x) => x.classList.remove('active'));
  if (el) el.classList.add('active');
  const mws = state._memWs || '';
  let j = {};
  try { j = await (await fetch('/api/memory/project' + (mws ? '?ws=' + encodeURIComponent(mws) : ''))).json(); } catch (e) { j = { error: e.message }; }
  $('#memViewerHead').textContent = j.path || 'agent.md · рабочая папка';
  $('#memViewerBody').innerHTML = `<pre>${escapeHtml(j.text || j.error || '(файл пуст)')}</pre>`;
}

async function openMemFile(name, el) {
  document.querySelectorAll('.memory-file').forEach((x) => x.classList.remove('active'));
  if (el) el.classList.add('active');
  const j = await (await fetch('/api/memory/file?name=' + encodeURIComponent(name))).json();
  $('#memViewerHead').textContent = `data/memory/${j.name || name}`;
  $('#memViewerBody').innerHTML = `<pre>${escapeHtml(j.text || j.error || '')}</pre>`;
}

async function doMemSearch() {
  const q = $('#memSearchInput').value.trim();
  if (!q) return;
  let results = [];
  try {
    results = await (await fetch('/api/memory/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: q, k: 10 }),
    })).json();
  } catch { /* */ }
  document.querySelectorAll('.memory-file').forEach((x) => x.classList.remove('active'));
  $('#memViewerHead').textContent = `Поиск: «${q}» — ${results.length} результатов`;
  const box = $('#memViewerBody');
  if (!results.length) { box.innerHTML = '<pre>Ничего не найдено в памяти и сессиях.</pre>'; return; }
  box.innerHTML = results.map((r) => {
    let meta;
    if (r.kind === 'fact') {
      const hrr = r.via && r.via.includes('hrr') ? ` · HRR ${r.assocScore != null ? r.assocScore : ''}` : '';
      meta = `Факт #${r.factId}${hrr}: ${escapeHtml(r.subject)} · ${escapeHtml(r.attribute)} · score ${r.score}`;
    } else if (r.kind === 'event') {
      meta = `Событие #${r.eventId}${r.sessionId ? ' · сессия ' + escapeHtml(r.sessionId) : ''}${r.tool ? ' · инструмент ' + escapeHtml(r.tool) : ''} · score ${r.score}`;
    } else if (r.kind === 'summary') {
      const lvl = r.level === 'turn' ? 'ход' : r.level === 'session' ? 'сессия' : 'тема';
      meta = `Саммари (${lvl}): ${escapeHtml(r.heading || r.title || '')} · score ${r.score}`;
    } else {
      const kind = r.kind === 'session' ? 'История сессий' : r.kind === 'project' ? 'Заметки проекта (agent.md)' : 'Долговременная память';
      meta = `${kind}: ${escapeHtml(r.file)} · ${escapeHtml(r.heading)} · score ${r.score}`;
    }
    return `<div class="search-hit"><div class="hit-meta">${meta}</div>${escapeHtml(r.snippet)}</div>`;
  }).join('');
}

/* ---------- Модалка инструментов ---------- */
async function openTools() {
  showModal('toolsModal');
  let j = { tools: [], errors: [] };
  try { j = await (await fetch('/api/tools')).json(); } catch { /* */ }
  $('#toolsPythonInfo').textContent = j.python && j.python.available
    ? `Python найден: ${j.python.version} (${j.python.cmd}) — агент может создавать инструменты на Python.`
    : 'Python на этой машине не найден — доступны только JavaScript-инструменты.';
  const grid = $('#toolsGrid');
  grid.innerHTML = '';
  for (const t of j.tools) {
    const div = document.createElement('div');
    div.className = 'tool-item';
    const langBadge = t.lang === 'python' ? '<span class="badge py">python</span>' : '';
    div.innerHTML =
      `<div class="tool-item-head"><b>${escapeHtml(t.name)}</b>${t.custom ? '<span class="badge custom">свой</span>' : '<span class="badge">встроенный</span>'}${langBadge}</div>
       <p>${escapeHtml(t.description)}</p>`;
    grid.appendChild(div);
  }
  if (j.errors?.length) {
    const e = document.createElement('div');
    e.className = 'error-bubble';
    e.style.gridColumn = '1 / -1';
    e.textContent = 'Ошибки загрузки: ' + j.errors.join('; ');
    grid.appendChild(e);
  }
  await renderMcp();
}

async function renderMcp() {
  const box = $('#mcpList');
  let servers = [];
  try { servers = (await (await fetch('/api/mcp')).json()).servers || []; } catch { /* */ }
  if (!servers.length) {
    box.innerHTML = '<div class="sessions-empty">MCP-серверы не настроены. Добавь в data/mcp.json.</div>';
    return;
  }
  box.innerHTML = '';
  for (const s of servers) {
    const item = document.createElement('div');
    item.className = 'mcp-item' + (s.ok ? ' ok' : '');
    item.innerHTML =
      `<div class="mcp-item-head">
         <b>${escapeHtml(s.name)}</b>
         <span class="mcp-cmd">${escapeHtml(s.command)}</span>
         <span class="mcp-state ${s.ok ? 'on' : 'off'}">${s.ok ? 'подключён' : (s.enabled ? 'ошибка' : 'выключен')}</span>
       </div>
       ${s.error && s.enabled ? `<div class="mcp-error">${escapeHtml(String(s.error).slice(0, 160))}</div>` : ''}
       ${s.tools.length ? `<div class="mcp-tools">${s.tools.map((t) => `<span class="mcp-tool">${escapeHtml(t)}</span>`).join('')}</div>` : ''}
       <div class="mcp-actions"><button class="btn" data-mcp="${escapeHtml(s.name)}" data-enabled="${!s.enabled}">${s.enabled ? 'Отключить' : 'Включить'}</button></div>`;
    box.appendChild(item);
  }
  box.querySelectorAll('[data-mcp]').forEach((b) =>
    b.addEventListener('click', async () => {
      b.disabled = true;
      try {
        const r = await (await fetch(`/api/mcp/${encodeURIComponent(b.dataset.mcp)}/toggle`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: b.dataset.enabled === 'true' }),
        })).json();
        if (!r.ok) toast(r.error || 'Ошибка', true);
        else toast(r.server?.ok ? `MCP «${r.server.name}» подключён: ${r.server.tools.length} инструментов` : `MCP «${b.dataset.mcp}»: ${r.server?.error || 'выключен'}`, !r.server?.ok && b.dataset.enabled === 'true');
      } catch (e) { toast(e.message, true); }
      await renderMcp();
    })
  );
}

/* ---------- Боты и роли ---------- */
const BOT_COLORS = ['#0071e3', '#34c759', '#ff9500', '#af52de', '#ff2d55', '#5856d6', '#00c7be', '#ff6482'];
const BOT_ICONS = ['sparkles', 'pen', 'search', 'terminal', 'sigma', 'book', 'globe', 'users', 'wrench', 'database'];
const BOT_ICON_LABELS = {
  sparkles: 'Искры', pen: 'Редактор', search: 'Поиск', terminal: 'Терминал', sigma: 'Математика',
  book: 'Книги', globe: 'Интернет', users: 'Люди', wrench: 'Инструменты', database: 'Данные',
};
const BOT_TEMPLATES = {
  editor: 'Ты — опытный редактор текстов. Исправляешь орфографию, пунктуацию, стиль и структуру, сохраняя смысл и авторский голос. Сначала даёшь готовый исправленный текст, затем кратко перечисляешь ключевые правки. Не добавляешь факты от себя и не меняешь смысл без пояснения.',
  developer: 'Ты — Senior-разработчик. Сначала изучаешь контекст в файлах проекта, затем предлагаешь минимальные рабочие изменения, пишешь и проверяешь код инструментами. Отвечаешь по делу: пути файлов, команды запуска и проверки, риски. Не ломаешь существующее поведение без необходимости и не выдумываешь результаты запусков.',
  analyst: 'Ты — аналитик и исследователь. Разбиваешь вопрос на проверяемые части, опираешься на данные и инструменты, отделяешь факты от предположений. В ответе сначала главный вывод, затем аргументы, риски и следующие шаги. Пишешь структурно и без воды.',
  translator: 'Ты — профессиональный переводчик. Переводишь точно и естественно, сохраняя смысл, тон, стиль и терминологию. При неоднозначности выбираешь лучший вариант и кратко поясняешь выбор. Если просят перевод, сначала выдаёшь готовый перевод, затем при необходимости краткие примечания.',
};
let botModalMode = 'manage';
let botEditingId = null;
let botDraft = null;

function safeBotColor(color) {
  const c = String(color || '');
  return /^#[0-9a-f]{6}$/i.test(c) ? c : BOT_COLORS[0];
}
function botIconName(bot) {
  return bot && ICON_PATHS[bot.icon] ? bot.icon : 'sparkles';
}
function botAvatarHtml(bot, size = 24) {
  const s = Math.max(12, Number(size) || 24);
  return `<span class="bot-avatar" style="width:${s}px;height:${s}px;background:${safeBotColor(bot && bot.color)}">${icon(botIconName(bot), Math.max(10, Math.round(s * 0.52)))}</span>`;
}
const MAX_CHAT_BOTS = 4;
function currentBotIdsForChat() {
  return Array.isArray(state.currentBotIds) ? state.currentBotIds : [];
}
function currentBotsForChat() {
  const ids = currentBotIdsForChat();
  return ids.map((id) => (state.bots || []).find((b) => b.id === id)).filter(Boolean);
}
function updateBotUi() {
  const chip = $('#botChip');
  if (!chip) return;
  const bots = currentBotsForChat();
  const ids = currentBotIdsForChat();
  chip.classList.toggle('active', bots.length > 0);
  chip.classList.toggle('multi', bots.length > 1);
  if (bots.length) {
    chip.style.setProperty('--bot-color', safeBotColor(bots[0].color));
    // В dock-панели чип компактный: один аватар + счётчик (имена — в tooltip), чтобы не сжимать поле ввода
    const compact = !!DOCK_MODE;
    const shown = bots.slice(0, compact ? 1 : 3);
    const stack = `<span class="bot-chip-stack">${shown.map((b) => botAvatarHtml(b, compact ? 24 : 22)).join('')}</span>`;
    const countBadge = compact && bots.length > 1 ? `<span class="bot-chip-count">${bots.length}</span>` : '';
    const label = bots.length === 1 ? bots[0].name : `${bots[0].name} +${bots.length - 1}`;
    chip.innerHTML = `${stack}${countBadge}<span class="bot-chip-name">${escapeHtml(label)}</span>`;
    chip.title = bots.length === 1
      ? `Бот чата: «${bots[0].name}»${bots[0].description ? ' — ' + bots[0].description : ''}. Нажми, чтобы изменить`
      : `Боты чата (${bots.length}): ${bots.map((b) => '«' + b.name + '»').join(', ')}. Они общаются между собой. Нажми, чтобы изменить состав`;
    chip.setAttribute('aria-label', bots.length === 1
      ? `Бот чата: ${bots[0].name}. Изменить`
      : `Ботов в чате: ${bots.length}. Изменить состав`);
  } else if (ids.length) {
    chip.style.removeProperty('--bot-color');
    chip.innerHTML = `<span class="bot-avatar bot-avatar-none">${icon('users', 12)}</span><span class="bot-chip-name">Бот недоступен</span>`;
    chip.title = 'Прикреплённый бот не найден (возможно, удалён) — нажми, чтобы выбрать другого';
    chip.setAttribute('aria-label', 'Бот недоступен. Выбрать бота');
  } else {
    chip.style.removeProperty('--bot-color');
    chip.innerHTML = `<span class="bot-avatar bot-avatar-none">${icon('users', 12)}</span><span class="bot-chip-name">Бот</span>`;
    chip.title = 'Прикрепить бота к чату — можно нескольких, они смогут общаться между собой';
    chip.setAttribute('aria-label', 'Прикрепить бота к чату');
  }
}

async function refreshBots(opts = {}) {
  try {
    const r = await fetch('/api/bots');
    const j = await r.json();
    if (r.ok && j && Array.isArray(j.bots)) {
      state.bots = j.bots;
      state.botsLoaded = true;
      const validIds = currentBotIdsForChat().filter((id) => state.bots.some((b) => b.id === id));
      if (validIds.length !== currentBotIdsForChat().length) {
        // Кто-то из прикреплённых ботов удалён (например, из другого окна) — убираем из состава
        state.currentBotIds = validIds;
      }
    }
  } catch { /* сервер недоступен — оставляем прежний список */ }
  updateBotUi();
  renderSessions();
  if (opts.renderList !== false && $('#botsModal') && !$('#botsModal').classList.contains('hidden')
      && $('#botsListView') && !$('#botsListView').classList.contains('hidden')) {
    renderBotsList();
  }
}

/** Прикрепить к чату набор ботов ([] — снять всех; порядок = очередь выступлений). */
async function setChatBots(botIds, opts = {}) {
  const ids = [];
  for (const raw of (Array.isArray(botIds) ? botIds : [])) {
    const id = String(raw || '').trim();
    if (id && !ids.includes(id) && (state.bots || []).some((b) => b.id === id)) ids.push(id);
    if (ids.length >= MAX_CHAT_BOTS) break;
  }
  if (state.sessionId) {
    if (DOCK_MODE && document.body.classList.contains('dock-collapsed')) setDockCollapsed(false);
    try {
      const r = await fetch(`/api/sessions/${encodeURIComponent(state.sessionId)}/bot`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ botIds: ids }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.ok) throw new Error(j.error || `HTTP ${r.status}`);
    } catch (e) {
      toast(e.message || 'Не удалось изменить ботов чата', true);
      return false;
    }
    const s = state.sessions.find((x) => x.id === state.sessionId);
    if (s) { s.botIds = ids.slice(); s.botId = ids[0] || null; }
  }
  state.currentBotIds = ids.slice();
  updateBotUi();
  renderSessions();
  if ($('#botsModal') && !$('#botsModal').classList.contains('hidden')) {
    if ($('#botsListView') && !$('#botsListView').classList.contains('hidden')) renderBotsList();
  }
  if (!opts.silent) {
    if (!ids.length) toast('Чат работает без ботов');
    else if (ids.length === 1) {
      const b = (state.bots || []).find((x) => x.id === ids[0]);
      toast(`Бот «${b ? b.name : ids[0]}» прикреплён к чату`);
    } else toast(`К чату прикреплено ботов: ${ids.length} — они будут общаться между собой`);
  }
  return true;
}
async function toggleChatBot(botId) {
  const id = String(botId || '').trim();
  if (!id) return false;
  const cur = currentBotIdsForChat();
  const exists = cur.includes(id);
  if (!exists && cur.length >= MAX_CHAT_BOTS) {
    toast(`Можно прикрепить не больше ${MAX_CHAT_BOTS} ботов`, true);
    return false;
  }
  const next = exists ? cur.filter((x) => x !== id) : [...cur, id];
  return await setChatBots(next);
}

function openBotsModal(mode = 'manage') {
  botModalMode = mode === 'pick' ? 'pick' : 'manage';
  botEditingId = null;
  botDraft = null;
  showModal('botsModal');
  showBotsListView();
  refreshBots({ renderList: false }).then(() => {
    if ($('#botsModal') && !$('#botsModal').classList.contains('hidden') && $('#botsListView') && !$('#botsListView').classList.contains('hidden')) renderBotsList();
  });
}

function showBotsListView() {
  $('#botsListView').classList.remove('hidden');
  $('#botEditorView').classList.add('hidden');
  $('#botListFoot').classList.remove('hidden');
  $('#botEditorFoot').classList.add('hidden');
  const pick = botModalMode === 'pick';
  $('#botsTitle').textContent = pick ? 'Боты для этого чата' : 'Боты и роли';
  $('#botsSub').textContent = pick
    ? 'Отметь одного или нескольких ботов для этого чата. Если выбрать нескольких — они увидят реплики друг друга и обсудят задачу: сначала каждый ответит по своей роли, затем кратко отреагируют на других.'
    : 'Создавай ботов и назначай каждому свою роль. К чату можно прикрепить нескольких ботов — тогда они будут общаться между собой. Роль задаёт стиль и экспертизу, но не отменяет базовые правила INFINITY-AGENT.';
  const footBtn = $('#botListFoot [data-close]');
  if (footBtn) footBtn.textContent = pick ? 'Готово' : 'Закрыть';
  renderBotsList();
}

function renderBotsList() {
  const box = $('#botsList');
  if (!box) return;
  const pick = botModalMode === 'pick';
  const bots = state.bots || [];
  const selectedIds = currentBotIdsForChat();
  const selectedSet = new Set(selectedIds);
  const selectedBots = currentBotsForChat();
  const note = $('#botsAttachedNote');
  if (note) {
    note.textContent = !selectedBots.length
      ? 'В этом чате: обычный агент'
      : selectedBots.length === 1
        ? `В этом чате: «${selectedBots[0].name}»`
        : `В этом чате ботов: ${selectedBots.length} — общаются между собой`;
  }
  const detach = $('#btnBotDetach');
  if (detach) {
    detach.textContent = pick ? 'Снять всех' : 'Снять всех ботов';
    detach.classList.toggle('hidden', !selectedIds.length);
  }
  let html = '';
  if (pick) {
    const noneSel = selectedIds.length === 0;
    html += `<div class="bot-card pick-none pickable${noneSel ? ' attached selected' : ''}" data-bot-pick="none">
      <div class="bot-card-head"><span class="bot-avatar bot-avatar-none" style="width:36px;height:36px">${icon('zap', 18)}</span>
        <div class="bot-card-info"><div class="bot-card-name">Обычный агент${noneSel ? '<em class="bot-badge">выбран</em>' : ''}</div>
        <div class="bot-card-desc">Без ботов и дополнительных ролей — базовое поведение INFINITY-AGENT.</div></div></div>
    </div>`;
  }
  for (const bot of bots) {
    const attached = selectedSet.has(bot.id);
    const role = String(bot.role || '').trim();
    const rolePreview = role ? (escapeHtml(role.slice(0, 420)) + (role.length > 420 ? '…' : '')) : '';
    html += `<div class="bot-card${attached ? ' attached selected' : ''}${pick ? ' pickable' : ''}" data-bot-id="${escapeHtml(bot.id)}">
      <div class="bot-card-head">${botAvatarHtml(bot, 36)}
        <div class="bot-card-info">
          <div class="bot-card-name">${escapeHtml(bot.name)}${attached ? `<em class="bot-badge">${pick ? 'выбран' : 'в чате'}</em>` : ''}</div>
          ${bot.description ? `<div class="bot-card-desc">${escapeHtml(bot.description)}</div>` : ''}
        </div>
      </div>
      <div class="bot-card-role${role ? '' : ' empty'}">${role ? rolePreview : 'Роль не задана — бот просто представляется этим именем и следует описанию.'}</div>
      ${pick ? '' : `<div class="bot-card-actions">
        <button class="btn${attached ? '' : ' primary'}" type="button" data-bot-action="toggle" data-bot-id="${escapeHtml(bot.id)}">${attached ? 'Убрать из чата' : 'Прикрепить к чату'}</button>
        <button class="btn" type="button" data-bot-action="edit" data-bot-id="${escapeHtml(bot.id)}">Редактировать</button>
        <button class="btn bot-del" type="button" data-bot-action="delete" data-bot-id="${escapeHtml(bot.id)}">Удалить</button>
      </div>`}
    </div>`;
  }
  if (!bots.length) {
    html += `<div class="bots-empty">${pick
      ? 'Ботов пока нет — нажми «Создать бота», чтобы завести первого и назначить ему роль.'
      : 'Ботов пока нет. Создай первого бота и назначь ему роль — затем прикрепи его к чату кнопкой «Прикрепить к чату» или через кнопку «Бот» в поле ввода.'}</div>`;
  }
  box.innerHTML = html;
}

function updateBotPreview() {
  const box = $('#botAvatarPreview');
  if (box && botDraft) box.innerHTML = botAvatarHtml({ color: botDraft.color, icon: botDraft.icon }, 64);
}
function renderBotEditorControls() {
  const ip = $('#botIconPicker');
  const cp = $('#botColorPicker');
  if (!botDraft) return;
  if (ip) {
    ip.innerHTML = BOT_ICONS.map((ic) =>
      `<button type="button" class="bot-icon-opt${botDraft.icon === ic ? ' selected' : ''}" data-bot-icon="${ic}" title="${escapeHtml(BOT_ICON_LABELS[ic] || ic)}" aria-label="${escapeHtml(BOT_ICON_LABELS[ic] || ic)}">${icon(ic, 15)}</button>`
    ).join('');
  }
  if (cp) {
    cp.innerHTML = BOT_COLORS.map((c) =>
      `<button type="button" class="bot-color-opt${botDraft.color === c ? ' selected' : ''}" data-bot-color="${c}" style="background:${c}" title="Цвет ${c}" aria-label="Цвет ${c}"></button>`
    ).join('');
  }
}
function showBotEditor(bot = null) {
  botEditingId = bot ? bot.id : null;
  botDraft = {
    name: bot ? bot.name : '',
    description: bot ? (bot.description || '') : '',
    role: bot ? (bot.role || '') : '',
    color: safeBotColor(bot && bot.color),
    icon: botIconName(bot),
  };
  $('#botsListView').classList.add('hidden');
  $('#botEditorView').classList.remove('hidden');
  $('#botListFoot').classList.add('hidden');
  $('#botEditorFoot').classList.remove('hidden');
  $('#botsTitle').textContent = bot ? 'Редактировать бота' : 'Новый бот';
  $('#botsSub').textContent = 'Опиши имя и роль бота. Роль — это системная инструкция: кто он, как отвечает, что делает и чего избегает. Шаблоны ниже помогают начать.';
  $('#botEditorTitle').textContent = bot ? `Бот: ${bot.name}` : 'Новый бот';
  $('#botNameInput').value = botDraft.name;
  $('#botDescInput').value = botDraft.description;
  $('#botRoleInput').value = botDraft.role;
  renderBotEditorControls();
  updateBotPreview();
  setTimeout(() => { try { $('#botNameInput').focus(); } catch { /* */ } }, 50);
}

async function saveBot() {
  if (!botDraft) return;
  const name = $('#botNameInput').value.trim();
  if (!name) { toast('Укажи имя бота', true); $('#botNameInput').focus(); return; }
  const isEdit = !!botEditingId;
  const payload = {
    name,
    description: $('#botDescInput').value.trim(),
    role: $('#botRoleInput').value.trim(),
    color: botDraft.color,
    icon: botDraft.icon,
  };
  const btn = $('#btnBotSave');
  if (btn) btn.disabled = true;
  try {
    const url = isEdit ? `/api/bots/${encodeURIComponent(botEditingId)}` : '/api/bots';
    const r = await fetch(url, {
      method: isEdit ? 'PATCH' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(j.error || `HTTP ${r.status}`);
    state.bots = Array.isArray(j.bots) ? j.bots : state.bots;
    const saved = j.bot;
    botEditingId = null;
    updateBotUi();
    renderSessions();
    if (!isEdit && botModalMode === 'pick' && saved) {
      const cur = currentBotIdsForChat();
      const next = cur.includes(saved.id) ? cur : [...cur, saved.id].slice(0, MAX_CHAT_BOTS);
      const done = await setChatBots(next, { silent: true });
      if (done) {
        toast(`Бот «${saved.name}» создан и прикреплён к чату`);
        hideModal('botsModal');
        return;
      }
      showBotsListView();
      return;
    }
    toast(isEdit ? `Бот «${saved.name}» обновлён` : `Бот «${saved.name}» создан`);
    showBotsListView();
  } catch (e) {
    toast(e.message || 'Не удалось сохранить бота', true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function deleteBot(bot) {
  const yes = await showConfirm({
    title: 'Удалить бота?',
    text: `Бот «${bot.name}» будет удалён. Чаты, к которым он прикреплён, продолжат работать без его роли.`,
    okLabel: 'Удалить',
  });
  if (!yes) return;
  const wasAttached = currentBotIdsForChat().includes(bot.id);
  try {
    const r = await fetch(`/api/bots/${encodeURIComponent(bot.id)}`, { method: 'DELETE' });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(j.error || `HTTP ${r.status}`);
    state.bots = Array.isArray(j.bots) ? j.bots : (state.bots || []).filter((b) => b.id !== bot.id);
    if (wasAttached) {
      const remaining = currentBotIdsForChat().filter((id) => id !== bot.id);
      if (state.sessionId) {
        try {
          const rr = await fetch(`/api/sessions/${encodeURIComponent(state.sessionId)}/bot`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ botIds: remaining }),
          });
          const jj = await rr.json().catch(() => ({}));
          if (rr.ok && jj.ok) {
            const s = state.sessions.find((x) => x.id === state.sessionId);
            if (s) { s.botIds = remaining.slice(); s.botId = remaining[0] || null; }
          }
        } catch { /* сессия обновится при следующем сообщении */ }
      }
      state.currentBotIds = remaining;
    }
    updateBotUi();
    renderSessions();
    if ($('#botsModal') && !$('#botsModal').classList.contains('hidden')) renderBotsList();
    toast(`Бот «${bot.name}» удалён`);
  } catch (e) {
    toast(e.message || 'Не удалось удалить бота', true);
  }
}

async function onBotsListClick(e) {
  const actionBtn = e.target.closest('[data-bot-action]');
  if (actionBtn) {
    e.stopPropagation();
    const id = actionBtn.dataset.botId;
    const bot = (state.bots || []).find((b) => b.id === id);
    if (!bot) return;
    const action = actionBtn.dataset.botAction;
    if (action === 'toggle' || action === 'attach') await toggleChatBot(id);
    else if (action === 'edit') showBotEditor(bot);
    else if (action === 'delete') await deleteBot(bot);
    return;
  }
  const card = e.target.closest('.bot-card');
  if (!card) return;
  if (card.dataset.botPick === 'none') { await setChatBots([]); return; }
  if (botModalMode === 'pick' && card.dataset.botId) await toggleChatBot(card.dataset.botId);
}

/* ---------- Плагины (панель) ---------- */
async function openPlugins() {
  showModal('pluginsModal');
  const idea = $('#pluginIdeaInput');
  if (idea) idea.value = '';
  const box = $('#pluginsList');
  if (box) box.innerHTML = '<div class="sessions-empty">Загрузка…</div>';
  await loadPluginsList();
}
async function loadPluginsList() {
  try {
    const r = await fetch('/api/plugins');
    const j = await r.json();
    if (!r.ok || !j.ok) throw new Error(j.error || `HTTP ${r.status}`);
    state.plugins = Array.isArray(j.plugins) ? j.plugins : [];
    renderPluginsList();
  } catch (e) {
    const box = $('#pluginsList');
    if (box) {
      box.innerHTML = `<div class="plugins-empty plugins-error">${icon('alert', 22)}<b>Не удалось загрузить плагины</b><span>${escapeHtml(e.message || e)}</span></div>`;
    }
  }
}
function renderPluginsList() {
  const box = $('#pluginsList');
  if (!box) return;
  const list = state.plugins || [];
  const enabledCount = list.filter((p) => p.enabled !== false).length;
  const stats = $('#pluginsStats');
  if (stats) stats.textContent = list.length ? `всего ${list.length} · включено ${enabledCount}` : '';
  if (!list.length) {
    box.innerHTML = `<div class="plugins-empty">${icon('apps', 22)}<b>Плагинов пока нет</b><span>Опиши идею ниже — агент создаст первый плагин и сразу подключит его инструменты.</span></div>`;
    return;
  }
  box.innerHTML = list.map((p) => {
    const enabled = p.enabled !== false;
    const loaded = Array.isArray(p.tools) ? p.tools : [];
    const manifestFiles = Array.isArray(p.toolFiles) ? p.toolFiles : [];
    const chipNames = loaded.length ? loaded.map((n) => ({ n, on: true })) : manifestFiles.map((n) => ({ n, on: false }));
    const chips = chipNames.length
      ? `<div class="plugin-tools">${chipNames.map((t) => `<span class="plugin-tool${t.on ? '' : ' off'}">${escapeHtml(t.n)}</span>`).join('')}</div>`
      : '';
    const showSlug = String(p.name || '') !== String(p.id || '');
    const uiFiles = Array.isArray(p.uiFiles) ? p.uiFiles : [];
    return `<div class="plugin-card${enabled ? '' : ' disabled'}${p.error ? ' has-error' : ''}">
      <div class="plugin-head">
        <span class="plugin-ic">${icon('apps', 15)}</span>
        <b>${escapeHtml(p.name || p.id)}</b>
        ${p.version ? `<span class="plugin-ver">v${escapeHtml(p.version)}</span>` : ''}
        ${showSlug ? `<span class="plugin-slug">${escapeHtml(p.id)}</span>` : ''}
      </div>
      ${p.description ? `<div class="plugin-desc">${escapeHtml(p.description)}</div>` : ''}
      ${uiFiles.length ? `<div class="plugin-desc" title="UI-модификации применяются сразу при включении и откатываются при выключении">UI: ${escapeHtml(uiFiles.join(', '))}</div>` : ''}
      ${chips}
      ${p.error ? `<div class="plugin-err">Ошибка: ${escapeHtml(p.error)}</div>` : ''}
      <div class="plugin-foot">
        <span class="plugin-path">${escapeHtml(p.path || ('plugins/' + p.id))}/</span>
        <label class="switch" title="${enabled ? 'Выключить плагин' : 'Включить плагин'}">
          <input type="checkbox" data-plugin-toggle="${escapeHtml(p.id)}" ${enabled ? 'checked' : ''} aria-label="Включить плагин ${escapeHtml(p.name || p.id)}">
          <span class="slider"></span>
        </label>
        <button class="btn bot-del" type="button" data-plugin-del="${escapeHtml(p.id)}">Удалить</button>
      </div>
    </div>`;
  }).join('');
}
async function reloadPluginsList() {
  const btn = $('#btnPluginsReload');
  if (btn) btn.disabled = true;
  try {
    const r = await fetch('/api/plugins/reload', { method: 'POST' });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(j.error || `HTTP ${r.status}`);
    state.plugins = Array.isArray(j.plugins) ? j.plugins : [];
    renderPluginsList();
    refreshPluginUi().catch(() => {});
    refreshStatus();
    toast('Плагины перезагружены');
  } catch (e) {
    toast(e.message || 'Не удалось перезагрузить плагины', true);
  } finally {
    if (btn) btn.disabled = false;
  }
}
async function togglePlugin(id, enabled) {
  try {
    const r = await fetch(`/api/plugins/${encodeURIComponent(id)}/toggle`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: !!enabled }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(j.error || `HTTP ${r.status}`);
    state.plugins = Array.isArray(j.plugins) ? j.plugins : state.plugins;
    renderPluginsList();
    refreshPluginUi().catch(() => {});
    refreshStatus();
    toast(enabled ? `Плагин «${id}» включён — изменения интерфейса применены` : `Плагин «${id}» выключен — изменения интерфейса отменены`);
  } catch (e) {
    renderPluginsList();
    toast(e.message || 'Не удалось переключить плагин', true);
  }
}
async function deletePlugin(id) {
  const p = (state.plugins || []).find((x) => x.id === id);
  const yes = await showConfirm({
    title: 'Удалить плагин?',
    text: `Плагин «${p ? (p.name || p.id) : id}» и его инструменты будут удалены из plugins/. Это действие нельзя отменить.`,
    okLabel: 'Удалить',
  });
  if (!yes) return;
  try {
    const r = await fetch(`/api/plugins/${encodeURIComponent(id)}`, { method: 'DELETE' });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(j.error || `HTTP ${r.status}`);
    state.plugins = Array.isArray(j.plugins) ? j.plugins : (state.plugins || []).filter((x) => x.id !== id);
    renderPluginsList();
    refreshPluginUi().catch(() => {});
    refreshStatus();
    toast(`Плагин «${id}» удалён`);
  } catch (e) {
    toast(e.message || 'Не удалось удалить плагин', true);
  }
}
/* ---------- UI-модификации плагинов: живое применение и откат без перезагрузки/перезапуска ---------- */
const pluginUiState = { revision: null, loaded: null, active: new Map(), loading: false, pending: false, warnings: [] };

function teardownPluginUi(slug) {
  const entry = pluginUiState.active.get(slug);
  if (!entry) return;
  pluginUiState.active.delete(slug);
  for (const fn of entry.cleanups.slice().reverse()) { try { fn(); } catch (e) { console.error('[plugin-ui] cleanup ' + slug + ':', e); } }
  for (const id of entry.intervals) { try { clearInterval(id); } catch { /* */ } }
  for (const id of entry.timeouts) { try { clearTimeout(id); } catch { /* */ } }
  for (const id of entry.rafs) { try { cancelAnimationFrame(id); } catch { /* */ } }
  for (const l of entry.listeners) { try { l.target.removeEventListener(l.type, l.fn, l.opts); } catch { /* */ } }
  for (const ob of entry.observers) { try { ob.disconnect(); } catch { /* */ } }
  for (const el of entry.nodes) { try { el.remove(); } catch { /* */ } }
  for (const el of entry.styles) { try { el.remove(); } catch { /* */ } }
}

function mountPluginUi(p) {
  const entry = { slug: p.id, cleanups: [], intervals: [], timeouts: [], rafs: [], listeners: [], observers: [], nodes: [], styles: [], errors: [] };
  pluginUiState.active.set(p.id, entry);
  const injectStyle = (css, attrs) => {
    const st = document.createElement('style');
    st.setAttribute('data-ferst-plugin-style', p.id);
    if (attrs && attrs.file) st.setAttribute('data-ferst-plugin-file', String(attrs.file));
    if (attrs && attrs.id) st.id = String(attrs.id);
    st.textContent = String(css == null ? '' : css);
    document.head.appendChild(st);
    entry.styles.push(st);
    return st;
  };
  const mount = (nodeOrHtml, target) => {
    let el = null;
    if (typeof nodeOrHtml === 'string') {
      el = document.createElement('span');
      el.setAttribute('data-ferst-plugin-root', p.id);
      el.style.display = 'contents';
      el.innerHTML = nodeOrHtml.trim();
    } else if (nodeOrHtml && nodeOrHtml.nodeType) {
      el = nodeOrHtml;
      if (el.nodeType === 1) el.setAttribute('data-ferst-plugin-root', p.id);
      else { const holder = document.createElement('span'); holder.setAttribute('data-ferst-plugin-root', p.id); holder.style.display = 'contents'; holder.appendChild(el); el = holder; }
    }
    if (!el) return null;
    const dest = typeof target === 'string' ? document.querySelector(target) : target;
    if (!dest || !dest.appendChild) { entry.errors.push('mount: цель не найдена'); return null; }
    dest.appendChild(el);
    entry.nodes.push(el);
    return el;
  };
  const addTimer = (kind, fn, ms, args) => {
    let id;
    const wrapped = (...a) => { try { fn(...(a.length ? a : (args || []))); } catch (e) { console.error('[plugin-ui] ' + p.id + ':', e); } };
    id = kind === 'interval' ? setInterval(wrapped, ms) : setTimeout(() => { entry.timeouts = entry.timeouts.filter((x) => x !== id); wrapped(); }, ms);
    if (kind === 'interval') entry.intervals.push(id); else entry.timeouts.push(id);
    return id;
  };
  const apiFetch = async (path, opts) => {
    const raw = String(path || '');
    const url = raw.startsWith('/api/') ? raw : '/api/' + raw.replace(/^\/+/, '');
    const r = await fetch(url, opts);
    let data = null; try { data = await r.json(); } catch { /* не JSON */ }
    if (!r.ok) throw new Error((data && data.error) || ('HTTP ' + r.status));
    return data;
  };
  const api = {
    id: p.id, slug: p.id, name: p.name || p.id, version: p.version || '', plugin: { id: p.id, name: p.name || p.id, version: p.version || '' },
    document, window,
    injectStyle, addStyle: injectStyle,
    mount,
    onCleanup(fn) { if (typeof fn === 'function') entry.cleanups.push(fn); return () => { entry.cleanups = entry.cleanups.filter((x) => x !== fn); }; },
    on(target, type, fn, opts) {
      const tgt = typeof target === 'string' ? document.querySelector(target) : target;
      if (!tgt || !tgt.addEventListener || typeof fn !== 'function') return () => {};
      const wrapped = (ev) => { try { fn(ev); } catch (e) { console.error('[plugin-ui] ' + p.id + ':', e); } };
      tgt.addEventListener(type, wrapped, opts);
      const rec = { target: tgt, type, fn: wrapped, opts };
      entry.listeners.push(rec);
      return () => { try { tgt.removeEventListener(type, wrapped, opts); } catch { /* */ } entry.listeners = entry.listeners.filter((x) => x !== rec); };
    },
    setInterval: (fn, ms) => addTimer('interval', fn, ms),
    clearInterval: (id) => { entry.intervals = entry.intervals.filter((x) => x !== id); try { clearInterval(id); } catch { /* */ } },
    setTimeout: (fn, ms) => addTimer('timeout', fn, ms),
    clearTimeout: (id) => { entry.timeouts = entry.timeouts.filter((x) => x !== id); try { clearTimeout(id); } catch { /* */ } },
    requestAnimationFrame(fn) {
      let id = 0;
      id = requestAnimationFrame((ts) => { entry.rafs = entry.rafs.filter((x) => x !== id); try { fn(ts); } catch (e) { console.error('[plugin-ui] ' + p.id + ':', e); } });
      entry.rafs.push(id);
      return id;
    },
    observe(target, callback, options) {
      const tgt = typeof target === 'string' ? document.querySelector(target) : (target || document.body);
      if (!tgt || typeof MutationObserver !== 'function') return null;
      const ob = new MutationObserver(callback);
      ob.observe(tgt, options || { childList: true, subtree: true });
      entry.observers.push(ob);
      return ob;
    },
    toast(text, isErr) { try { toast(String(text), !!isErr); } catch { /* */ } },
    api: apiFetch,
    apiGet: (path) => apiFetch(path),
    apiPost: (path, body) => apiFetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body === undefined ? {} : body) }),
  };
  for (const f of (p.files || [])) if (f.type === 'css') injectStyle(f.content, { file: f.path });
  for (const f of (p.files || [])) {
    if (f.type !== 'js') continue;
    try {
      // eslint-disable-next-line no-new-func
      const fn = new Function('ferst', '"use strict";\n' + String(f.content || '') + '\n//# sourceURL=ferst-plugin://' + encodeURIComponent(p.id) + '/' + f.path);
      const ret = fn.call(window, api);
      if (typeof ret === 'function') entry.cleanups.push(ret);
    } catch (e) {
      entry.errors.push({ file: f.path, error: e.message || String(e) });
      console.error('[plugin-ui] ' + p.id + '/' + f.path + ':', e);
      if (!entry._errToasted) { entry._errToasted = true; try { toast(`Плагин «${p.name || p.id}»: ошибка UI-модуля (${e.message || e})`, true); } catch { /* */ } }
    }
  }
}

async function refreshPluginUi() {
  if (pluginUiState.loading) { pluginUiState.pending = true; return; }
  pluginUiState.loading = true;
  try {
    const r = await fetch('/api/plugins/ui');
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j || !j.ok) throw new Error((j && j.error) || ('HTTP ' + r.status));
    if (pluginUiState.loaded !== null && j.revision === pluginUiState.revision) return;
    const next = Array.isArray(j.plugins) ? j.plugins : [];
    const darkUiOn = next.some((p) => p && p.id === 'dark-theme');
    try { document.documentElement.setAttribute('data-theme', darkUiOn ? 'dark' : 'light'); } catch { /* */ }
    const nextMap = new Map(next.map((p) => [p.id, p]));
    for (const slug of [...pluginUiState.active.keys()]) {
      const prev = pluginUiState.loaded ? pluginUiState.loaded.get(slug) : null;
      const cur = nextMap.get(slug);
      if (!cur || !prev || JSON.stringify(prev.files) !== JSON.stringify(cur.files)) teardownPluginUi(slug);
    }
    for (const p of next) {
      const prev = pluginUiState.loaded ? pluginUiState.loaded.get(p.id) : null;
      if (prev && JSON.stringify(prev.files) === JSON.stringify(p.files) && pluginUiState.active.has(p.id)) continue;
      if (pluginUiState.active.has(p.id)) teardownPluginUi(p.id);
      mountPluginUi(p);
    }
    pluginUiState.revision = j.revision;
    pluginUiState.loaded = nextMap;
    pluginUiState.warnings = Array.isArray(j.warnings) ? j.warnings : [];
  } catch (e) {
    console.warn('[plugin-ui] не удалось обновить UI плагинов:', e.message || e);
  } finally {
    pluginUiState.loading = false;
    if (pluginUiState.pending) { pluginUiState.pending = false; setTimeout(() => { refreshPluginUi().catch(() => {}); }, 50); }
  }
}

async function askAgentCreatePlugin() {
  const inp = $('#pluginIdeaInput');
  const idea = inp ? inp.value.trim() : '';
  if (!idea) { toast('Опиши, что должен уметь плагин', true); if (inp) inp.focus(); return; }
  if (inputEl.value.trim()) {
    const yes = await showConfirm({
      title: 'Заменить текст в поле ввода?',
      text: 'В поле сообщения уже есть текст. Заменить его запросом на создание плагина?',
      okLabel: 'Заменить', danger: false,
    });
    if (!yes) { if (inp) inp.focus(); return; }
  }
  hideModal('pluginsModal');
  const prompt = `Создай плагин INFINITY-AGENT через create_plugin. Идея: ${idea}\n\nПридумай короткий slug, название, описание и 1–3 полезных инструмента. Для каждого инструмента напиши полный рабочий код (module.exports = { name, description, parameters, async execute(args, ctx) { ... } }), создай плагин, затем обязательно вызови каждый инструмент для проверки и коротко расскажи, что умеет плагин и какие инструменты добавились.`;
  inputEl.value = prompt;
  inputEl.dispatchEvent(new Event('input', { bubbles: true }));
  if (DOCK_MODE && document.body.classList.contains('dock-collapsed')) setDockCollapsed(false);
  ensureComposerUsable(false);
  try { inputEl.setSelectionRange(inputEl.value.length, inputEl.value.length); } catch { /* */ }
  toast('Запрос на создание плагина готов — проверь текст и отправь сообщение');
}

/* ---------- Кнопка «⋯»: меню дополнительных разделов ---------- */
function closeMoreMenu() {
  const menu = $('#moreMenu');
  if (!menu) return;
  menu.classList.add('hidden');
  menu._anchor = null;
  for (const id of ['#btnMoreTop', '#btnMoreDock']) {
    const b = $(id);
    if (b) b.setAttribute('aria-expanded', 'false');
  }
}
/* ---------- Меню режима работы (План/Билд) и уровня мышления у кнопки «Отправить» ---------- */
function syncComposerModeUi() {
  const mode = state.composerMode === 'plan' ? 'plan' : 'build';
  const effort = String(state.composerEffort || 'high');
  const btn = $('#btnComposerMenu');
  if (btn) {
    btn.classList.toggle('plan-active', mode === 'plan');
    btn.setAttribute('aria-pressed', mode === 'plan' ? 'true' : 'false');
    btn.title = `Режим: ${mode === 'plan' ? 'План (только чтение)' : 'Билд (редактирование)'} · мышление: ${effort}`;
    btn.setAttribute('aria-label', btn.title);
  }
  const txt = $('#composerModeText');
  if (txt) txt.textContent = mode === 'plan' ? 'План' : 'Билд';
  document.querySelectorAll('#composerModeMenu [data-mode-choice]').forEach((b) => {
    const on = b.dataset.modeChoice === mode;
    b.classList.toggle('active', on);
    b.setAttribute('aria-checked', on ? 'true' : 'false');
  });
  document.querySelectorAll('#composerEffortChoices [data-effort-choice]').forEach((b) => {
    const on = b.dataset.effortChoice === effort;
    b.classList.toggle('active', on);
    b.setAttribute('aria-checked', on ? 'true' : 'false');
  });
}
function closeComposerModeMenu() {
  const menu = $('#composerModeMenu');
  if (menu) menu.classList.add('hidden');
  const b = $('#btnComposerMenu');
  if (b) b.setAttribute('aria-expanded', 'false');
}
function toggleComposerModeMenu() {
  const menu = $('#composerModeMenu');
  const anchor = $('#btnComposerMenu');
  if (!menu || !anchor) return;
  if (!menu.classList.contains('hidden')) { closeComposerModeMenu(); return; }
  syncComposerModeUi();
  menu.classList.remove('hidden');
  menu.style.visibility = 'hidden';
  const r = anchor.getBoundingClientRect();
  const mw = menu.offsetWidth;
  const mh = menu.offsetHeight;
  const left = Math.min(Math.max(8, r.right - mw), window.innerWidth - mw - 8);
  let top = r.top - mh - 8;
  if (top < 8) top = Math.min(window.innerHeight - mh - 8, r.bottom + 8);
  menu.style.left = Math.round(left) + 'px';
  menu.style.top = Math.round(Math.max(8, top)) + 'px';
  menu.style.visibility = '';
  anchor.setAttribute('aria-expanded', 'true');
}
function setComposerMode(mode) {
  state.composerMode = mode === 'plan' ? 'plan' : 'build';
  try { localStorage.setItem('ferst.composerMode.v1', state.composerMode); } catch { /* */ }
  syncComposerModeUi();
  closeComposerModeMenu();
  toast(state.composerMode === 'plan' ? 'Режим плана: агент только читает и анализирует' : 'Режим билда: агент может редактировать файлы');
}
async function setComposerEffort(effort) {
  const v = ['auto', 'none', 'low', 'high', 'xhigh'].includes(effort) ? effort : 'high';
  state.composerEffort = v;
  syncComposerModeUi();
  try {
    const r = await fetch('/api/settings', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ effort: v }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) toast((j && j.error) || 'Не удалось сохранить уровень мышления', true);
  } catch (e) { toast('Уровень мышления: ' + (e.message || e), true); }
  refreshStatus();
}
function toggleMoreMenu(anchor) {
  const menu = $('#moreMenu');
  if (!menu || !anchor) return;
  if (!menu.classList.contains('hidden') && menu._anchor === anchor) { closeMoreMenu(); return; }
  menu._anchor = anchor;
  menu.classList.remove('hidden');
  menu.style.visibility = 'hidden';
  const r = anchor.getBoundingClientRect();
  const mw = menu.offsetWidth;
  const mh = menu.offsetHeight;
  let left = Math.min(Math.max(8, r.right - mw), window.innerWidth - mw - 8);
  let top = r.bottom + 6;
  if (top + mh > window.innerHeight - 8) top = Math.max(8, r.top - mh - 6);
  menu.style.left = Math.round(left) + 'px';
  menu.style.top = Math.round(top) + 'px';
  menu.style.visibility = '';
  anchor.setAttribute('aria-expanded', 'true');
}

/* ---------- Модалка: Эволюция ---------- */
async function openEvolution() {
  showModal('evolutionModal');
  await renderEvolution();
}
async function saveEvolutionSettingsUi() {
  const autoAccept = !!($('#evoAutoAccept') && $('#evoAutoAccept').checked);
  const safeCheck = !!($('#evoSafeCheck') && $('#evoSafeCheck').checked);
  try {
    const r = await fetch('/api/settings', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ evolution: { autoAccept, safeCheck } }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || 'Не удалось сохранить настройки эволюции');
    toast(autoAccept ? 'Авто-принятие эволюции включено' : 'Настройки эволюции сохранены');
    refreshStatus();
  } catch (e) { toast(e.message || String(e), true); }
}

async function renderEvolution() {
  let data;
  try { data = await (await fetch('/api/evolution')).json(); } catch { return; }

  // Настройки эволюции: авто-принятие (по умолчанию выкл.) и безопасный режим проверки (по умолчанию вкл.)
  const evoCfg = data.evolution || {};
  const autoEl = $('#evoAutoAccept');
  if (autoEl) autoEl.checked = evoCfg.autoAccept === true;
  const safeEl = $('#evoSafeCheck');
  if (safeEl) safeEl.checked = evoCfg.safeCheck !== false;

  // Предложения
  const pbox = $('#evoProposals');
  const props = data.proposals || [];
  pbox.innerHTML = '';
  if (!props.length) {
    pbox.innerHTML = '<div class="sessions-empty">Предложений нет. Агент создаёт их через propose_change.</div>';
  } else {
    for (const p of props) {
      const statusLabel = p.status === 'pending' ? (p.lastError ? 'ошибка применения — ждёт решения' : 'ожидает решения')
        : p.status === 'applied' ? (p.autoAccepted ? 'применено автоматически' : 'применено')
        : p.status === 'rolled_back' ? 'откачено' : 'отклонено';
      const card = document.createElement('div');
      card.className = 'proposal-card ' + p.status;
      card.innerHTML =
        `<div class="proposal-head">
           <span class="badge type">${escapeHtml(p.type)}</span>
           <b>${escapeHtml(p.title)}</b>
           <span class="proposal-status">${statusLabel}</span>
         </div>
         ${p.rationale ? `<div class="proposal-rationale">${escapeHtml(p.rationale)}</div>` : ''}
         ${p.lastError ? `<div class="proposal-error">⚠ ${escapeHtml(p.lastError)}</div>` : ''}
         <details class="proposal-content"><summary>содержимое</summary><pre>${escapeHtml(p.content)}</pre></details>
         ${p.status === 'pending' ? `<div class="proposal-actions">
            <button class="btn primary" data-act="apply" data-id="${escapeHtml(p.id)}">Применить</button>
            <button class="btn" data-act="reject" data-id="${escapeHtml(p.id)}">Отклонить</button>
         </div>` : p.status === 'applied' ? `<div class="proposal-actions">
            <button class="btn" data-act="rollback" data-id="${escapeHtml(p.id)}" title="Отменить изменения, внесённые этим предложением">Откатить</button>
         </div>` : ''}`;
      pbox.appendChild(card);
    }
    pbox.querySelectorAll('[data-act]').forEach((btn) =>
      btn.addEventListener('click', async () => {
        const act = btn.dataset.act;
        const id = btn.dataset.id;
        if (act === 'rollback') {
          const yes = await showConfirm({
            title: 'Откатить предложение?',
            text: 'Изменения, внесённые этим предложением, будут отменены (файлы восстановлены из снимка).',
            okLabel: 'Откатить',
            danger: true,
          });
          if (!yes) return;
        }
        btn.disabled = true;
        let j = null;
        try { j = await (await fetch(`/api/proposals/${id}/${act}`, { method: 'POST' })).json(); } catch (e) { j = { error: e.message }; }
        if (j && j.ok) toast(act === 'apply' ? 'Предложение применено' : act === 'rollback' ? 'Предложение откатано' : 'Предложение отклонено');
        else toast((j && j.error) || 'Ошибка', true);
        await renderEvolution();
        refreshStatus();
      })
    );
  }

  // Навыки
  const sbox = $('#evoSkills');
  const skills = data.skills || [];
  sbox.innerHTML = skills.length
    ? skills.map((s) =>
        `<div class="skill-item"><b>${escapeHtml(s.name)}</b><span>${escapeHtml(s.description)}</span>${(s.keywords || []).length ? `<em>${s.keywords.map(escapeHtml).join(', ')}</em>` : ''}</div>`
      ).join('')
    : '<div class="sessions-empty">Навыков нет. Агент учит их через learn_skill.</div>';

  // Расширения промпта
  const ebox = $('#evoExtensions');
  const exts = data.extensions || [];
  ebox.innerHTML = exts.length
    ? exts.map((x) => `<div class="skill-item"><b>${escapeHtml(x.name)}</b><span>${escapeHtml(x.preview)}</span></div>`).join('')
    : '<div class="sessions-empty">Пока нет — одобренные предложения типа prompt_extension появятся здесь.</div>';
}

/* ---------- Модалка: Cron ---------- */
function fmtRunTime(ts) {
  if (!ts) return 'не запускалась';
  return new Date(ts).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

async function openCron() {
  showModal('cronModal');
  await renderCron();
}

async function renderCron() {
  let data;
  try { data = await (await fetch('/api/cron')).json(); } catch { return; }
  const box = $('#cronJobs');
  const jobs = data.jobs || [];
  box.innerHTML = '';
  if (!jobs.length) {
    box.innerHTML = '<div class="sessions-empty">Задач нет. Попроси агента: «напоминай каждые 30 минут…» — он создаст задачу через cron_add.</div>';
    return;
  }
  for (const j of jobs) {
    const item = document.createElement('div');
    item.className = 'cron-item' + (j.enabled && !j.completed ? '' : ' paused');
    const stateLabel = j.completed ? 'завершена' : j.enabled ? 'активна' : 'пауза';
    const stateClass = j.completed ? 'done' : j.enabled ? 'on' : 'off';
    const last = j.lastResult
      ? `<span class="${j.lastResult.ok ? 'cron-ok' : 'cron-bad'}">${j.lastResult.ok ? '✓' : '✗'} ${escapeHtml(String(j.lastResult.summary).slice(0, 100))}</span>`
      : '<span class="cron-none">результатов ещё нет</span>';
    const hist = (j.history || []).length
      ? `<details class="proposal-content"><summary>история (${j.history.length})</summary>${j.history.map((h) => `<div class="cron-hist-row">${h.ok ? '✓' : '✗'} ${fmtRunTime(h.at)} — ${escapeHtml(String(h.summary).slice(0, 150))}</div>`).join('')}</details>`
      : '';
    item.innerHTML =
      `<div class="cron-head">
         <span class="badge ${j.type === 'command' ? 'py' : ''}">${j.type}</span>
         <b>${escapeHtml(j.name)}</b>
         <span class="cron-sched">${icon('clock', 12)} ${escapeHtml(j.schedule)}</span>
         <span class="cron-state ${stateClass}">${stateLabel}</span>
       </div>
       <div class="cron-meta">
         ${j.type === 'prompt' ? `<div class="cron-prompt">${escapeHtml(j.prompt.slice(0, 160))}${j.prompt.length > 160 ? '…' : ''}</div>` : `<div class="cron-prompt mono">${escapeHtml(j.command)}</div>`}
         <div>Последний запуск: ${fmtRunTime(j.lastRun)} · ${last}</div>
       </div>
       ${hist}
       <div class="cron-actions">
         <button class="btn" data-act="run" data-id="${j.id}">Запустить</button>
         <button class="btn" data-act="toggle" data-id="${j.id}" data-enabled="${!j.enabled}">${j.enabled ? 'Пауза' : 'Включить'}</button>
         ${(j.lastSessionId || j.sessionId) ? `<button class="btn" data-act="open" data-sid="${escapeHtml(j.lastSessionId || j.sessionId)}">Чат</button>` : ''}
         <button class="btn danger" data-act="del" data-id="${j.id}">Удалить</button>
       </div>`;
    box.appendChild(item);
  }
  box.querySelectorAll('[data-act]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      const act = btn.dataset.act;
      const id = btn.dataset.id;
      btn.disabled = true;
      try {
        if (act === 'del') {
          const yes = await showConfirm({
            title: 'Удалить cron-задачу?',
            text: 'Задача и её история будут удалены. Расписание перестанет выполняться.',
            okLabel: 'Удалить',
          });
          if (!yes) { btn.disabled = false; return; }
          const r = await (await fetch('/api/cron/' + id, { method: 'DELETE' })).json();
          toast(r.ok ? 'Задача удалена' : (r.error || 'Ошибка'), !r.ok);
        } else if (act === 'toggle') {
          const r = await (await fetch(`/api/cron/${id}/toggle`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: btn.dataset.enabled === 'true' }),
          })).json();
          toast(r.ok ? 'Статус задачи изменён' : (r.error || 'Ошибка'), !r.ok);
        } else if (act === 'run') {
          const r = await (await fetch(`/api/cron/${id}/run`, { method: 'POST' })).json();
          toast(r.ok ? 'Запуск запрошен — результат появится в чате' : (r.error || 'Ошибка'), !r.ok);
        } else if (act === 'open') {
          const sid = btn.dataset.sid;
          hideModal('cronModal');
          if (DOCK_MODE && document.body.classList.contains('dock-collapsed')) setDockCollapsed(false);
          openSession(sid);
          return;
        }
      } catch (e) {
        toast('Ошибка: ' + e.message, true);
      }
      await renderCron();
      refreshStatus();
    })
  );
}

/* ---------- Браузерная панель агента: вкладки + встроенный просмотрщик ---------- */
const BROWSER_RENDER_EXTS = ['html', 'htm', 'xhtml', 'svg', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'pdf', 'txt', 'md', 'markdown', 'mdown', 'mkd', 'json', 'css', 'js', 'mjs', 'xml', 'csv', 'mp4', 'webm', 'mp3', 'wav', 'ogg', 'ttf', 'otf', 'woff', 'woff2'];
const MD_PREVIEW_EXTS = new Set(['md', 'markdown', 'mdown', 'mkd']);
/* Файлы, которые открываются во встроенном редакторе кода (Monaco), а не в iframe-просмотрщике. */
const CODE_EDITOR_EXTS = new Set([
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'json', 'jsonc', 'html', 'htm', 'xhtml', 'css', 'scss', 'less', 'vue', 'svelte',
  'md', 'markdown', 'mdown', 'mkd', 'txt', 'text', 'log', 'csv', 'tsv', 'xml', 'yml', 'yaml', 'toml', 'ini', 'cfg', 'conf', 'env',
  'py', 'pyw', 'java', 'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'cs', 'go', 'rs', 'rb', 'php', 'sh', 'bash', 'zsh',
  'ps1', 'psm1', 'bat', 'cmd', 'sql', 'lua', 'pl', 'pm', 'r', 'kt', 'kts', 'swift', 'dart', 'scala', 'gradle', 'groovy',
  'tex', 'hbs', 'handlebars', 'pug', 'graphql', 'gql', 'proto', 'dockerfile', 'cmake', 'asm', 's', 'gitignore', 'gitattributes', 'editorconfig',
]);
const CODE_EDITOR_BASENAMES = new Set([
  'dockerfile', 'makefile', 'gnumakefile', 'cmakelists.txt', 'license', 'licence', 'readme', 'changelog', 'authors', 'notice',
  '.gitignore', '.gitattributes', '.editorconfig', '.env', '.npmrc', '.prettierrc', '.eslintrc', '.babelrc',
]);
const CODE_LANG_BY_EXT = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
  ts: 'typescript', tsx: 'typescript', json: 'json', jsonc: 'json',
  html: 'html', htm: 'html', xhtml: 'html', vue: 'html', svelte: 'html',
  css: 'css', scss: 'scss', less: 'less', md: 'markdown', markdown: 'markdown', mdown: 'markdown', mkd: 'markdown',
  xml: 'xml', yml: 'yaml', yaml: 'yaml', toml: 'ini', ini: 'ini', cfg: 'ini', conf: 'ini', env: 'ini', editorconfig: 'ini',
  py: 'python', pyw: 'python', java: 'java', c: 'cpp', h: 'cpp', cc: 'cpp', cpp: 'cpp', cxx: 'cpp', hpp: 'cpp', hh: 'cpp',
  cs: 'csharp', go: 'go', rs: 'rust', rb: 'ruby', php: 'php', sh: 'shell', bash: 'shell', zsh: 'shell',
  ps1: 'powershell', psm1: 'powershell', bat: 'bat', cmd: 'bat', sql: 'sql', lua: 'lua', pl: 'perl', pm: 'perl', r: 'r',
  kt: 'kotlin', kts: 'kotlin', swift: 'swift', dart: 'dart', scala: 'scala', gradle: 'plaintext', groovy: 'plaintext',
  tex: 'plaintext', hbs: 'handlebars', handlebars: 'handlebars', pug: 'pug', graphql: 'graphql', gql: 'graphql', proto: 'protobuf',
  dockerfile: 'dockerfile', cmake: 'plaintext', asm: 'plaintext', s: 'plaintext', gitignore: 'plaintext', gitattributes: 'plaintext',
};
const CODE_LANG_LABELS = {
  plaintext: 'Текст', javascript: 'JavaScript', typescript: 'TypeScript', json: 'JSON', html: 'HTML', css: 'CSS', scss: 'SCSS',
  less: 'Less', markdown: 'Markdown', xml: 'XML', yaml: 'YAML', ini: 'INI/TOML', python: 'Python', java: 'Java', cpp: 'C/C++',
  csharp: 'C#', go: 'Go', rust: 'Rust', ruby: 'Ruby', php: 'PHP', shell: 'Shell', powershell: 'PowerShell', bat: 'Batch',
  sql: 'SQL', lua: 'Lua', perl: 'Perl', r: 'R', kotlin: 'Kotlin', swift: 'Swift', dart: 'Dart', scala: 'Scala', handlebars: 'Handlebars',
  pug: 'Pug', graphql: 'GraphQL', protobuf: 'Protobuf', dockerfile: 'Dockerfile',
};
const CODE_MONACO_BASE = '/static/monaco/min/';
const CODE_MONACO_VS = CODE_MONACO_BASE + 'vs';
function isCodeEditorFile(pathStr) {
  const base = String(pathStr || '').replace(/\\/g, '/').split('/').pop() || '';
  const low = base.toLowerCase();
  if (!low) return false;
  if (CODE_EDITOR_BASENAMES.has(low)) return true;
  const i = low.lastIndexOf('.');
  if (i < 0) return false;
  return CODE_EDITOR_EXTS.has(low.slice(i + 1));
}
/** HTML-страницы: по умолчанию показываем в браузере; в редакторе — по кнопке «Редактор». */
function isHtmlPreviewFile(pathStr) {
  const base = String(pathStr || '').replace(/\\/g, '/').split('/').pop() || '';
  const i = base.lastIndexOf('.');
  return i >= 0 && ['html', 'htm', 'xhtml'].includes(base.slice(i + 1).toLowerCase());
}
function codeLanguageForFile(pathStr) {
  const base = String(pathStr || '').replace(/\\/g, '/').split('/').pop() || '';
  const low = base.toLowerCase();
  if (!low) return 'plaintext';
  if (low === 'dockerfile' || low.startsWith('dockerfile.')) return 'dockerfile';
  const i = low.lastIndexOf('.');
  if (i < 0) return 'plaintext';
  return CODE_LANG_BY_EXT[low.slice(i + 1)] || 'plaintext';
}
function codeLanguageLabel(lang) {
  return CODE_LANG_LABELS[lang] || (lang ? lang.charAt(0).toUpperCase() + lang.slice(1) : 'Текст');
}
const BROWSER_NOTE_DEFAULT = 'Если страница не отображается — сайт запрещает встраивание. Открой вне панели ↗';
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
// В Electron-сборке у webview отсутствует user-agent stylesheet (все элементы по умолчанию inline,
// а <style>/<script> видны как текст — страница выглядит «исходником»). Внедряем базовые стили
// браузера в каждый загруженный документ; CSS сайта имеет приоритет и переопределяет их.
// Все правила лежат в @layer + :where() (нулевая специфичность), чтобы ЛЮБОЙ CSS сайта —
// даже вида `* { margin: 0 }` или `div { display: flex }` — имел приоритет над базовыми стилями.
const BROWSER_BASE_CSS = `
@layer ferstagent-ua {
:where(head, title, meta, link, base, style, script, template, noscript, param, source, track, datalist, area) { display: none !important; }
:where(html, body, div, section, article, aside, header, footer, nav, main, figure, figcaption, address, blockquote, pre, hr, h1, h2, h3, h4, h5, h6, p, ul, ol, dl, dt, dd, form, fieldset, legend, details, summary, search, hgroup, menu, dir, dialog) { display: block; }
:where(li) { display: list-item; }
:where(table) { display: table; border-collapse: separate; border-spacing: 2px; box-sizing: border-box; text-indent: initial; }
:where(caption) { display: table-caption; text-align: center; }
:where(colgroup) { display: table-column-group; }
:where(col) { display: table-column; }
:where(thead) { display: table-header-group; }
:where(tbody) { display: table-row-group; }
:where(tfoot) { display: table-footer-group; }
:where(tr) { display: table-row; }
:where(td, th) { display: table-cell; vertical-align: inherit; padding: 1px; }
:where(body) { margin: 8px; }
:where(h1) { font-size: 2em; margin: 0.67em 0; font-weight: bold; }
:where(h2) { font-size: 1.5em; margin: 0.83em 0; font-weight: bold; }
:where(h3) { font-size: 1.17em; margin: 1em 0; font-weight: bold; }
:where(h4) { font-size: 1em; margin: 1.33em 0; font-weight: bold; }
:where(h5) { font-size: 0.83em; margin: 1.67em 0; font-weight: bold; }
:where(h6) { font-size: 0.67em; margin: 2.33em 0; font-weight: bold; }
:where(p) { margin: 1em 0; }
:where(blockquote) { margin: 1em 40px; }
:where(pre) { font-family: monospace; white-space: pre; margin: 1em 0; }
:where(code, kbd, samp, tt) { font-family: monospace; }
:where(ul, menu, dir) { margin: 1em 0; padding-left: 40px; list-style-type: disc; }
:where(ol) { margin: 1em 0; padding-left: 40px; list-style-type: decimal; }
:where(dl) { margin: 1em 0; }
:where(dd) { margin-left: 40px; }
:where(a) { color: -webkit-link; text-decoration: underline; cursor: pointer; }
:where(strong, b) { font-weight: bold; }
:where(em, i, cite, dfn, var) { font-style: italic; }
:where(small) { font-size: smaller; }
:where(sub) { vertical-align: sub; font-size: smaller; }
:where(sup) { vertical-align: super; font-size: smaller; }
:where(hr) { margin: 0.5em auto; border-style: inset; border-width: 1px; }
:where(fieldset) { margin: 0 2px; padding: 0.35em 0.75em 0.625em; border: 2px groove ThreeDFace; }
:where(legend) { padding-left: 2px; padding-right: 2px; }
:where(input, textarea, select, button) { display: inline-block; }
:where(input[type="hidden"]) { display: none !important; }
:where([hidden]) { display: none !important; }
:where(dialog:not([open])) { display: none; }
:where(iframe) { border: 2px inset; }
}
`;

function injectBrowserBaseCss(frame) {
  if (!frame || frame.tagName !== 'WEBVIEW') return;
  try {
    const p = frame.insertCSS(BROWSER_BASE_CSS);
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch { /* */ }
}

/**
 * В этой сборке Electron у <webview> нет user-agent стилей даже внутри его открытого shadow DOM:
 *  - <style>:host { display: flex; }</style> виден текстом в начале страницы;
 *  - внутренний iframe без height:100% застревает на высоте 150px, и страница обрезается сверху.
 * Дописываем правила прямо в <style> теневого DOM webview.
 */
function patchWebviewShadow(frame) {
  if (!frame || frame.tagName !== 'WEBVIEW') return;
  try {
    const root = frame.shadowRoot;
    if (!root) return;
    let st = root.querySelector('style');
    if (!st) {
      st = document.createElement('style');
      root.insertBefore(st, root.firstChild);
    }
    if (st.textContent.includes('ferst-webview-fix')) return;
    st.textContent += '\n/* ferst-webview-fix */\nstyle { display: none !important; }\niframe { flex: 1 1 auto !important; width: 100% !important; height: 100% !important; border: 0 !important; }\n';
  } catch { /* */ }
}

let browserTabs = [];         // { id, type:'blank'|'url'|'file', url, path, title, frame, renderable, showFallback, fallbackText, fail }
let activeBrowserTab = null;
/* Свёрнутая панель браузера: вкладки и webview/iframe остаются живыми (музыка и скрипты продолжают работать),
   панель лишь уводится за пределы экрана; кнопка «Браузер» возвращает её обратно. */
let browserMinimized = false;
let browserMaxBeforeMinimize = false;
let browserTabSeq = 0;
let browserTarget = null;     // последняя цель (для иконки dock и повторного открытия)
/* У каждой сессии чата — свои вкладки, активная вкладка, открытость/свёрнутость/разворот панели.
   Живые frame/webview остаются в DOM при переключении сессии (скрываются, не уничтожаются),
   а метаданные сессий сохраняются в localStorage и лениво восстанавливаются при открытии сессии. */
const BROWSER_NEW_SESSION_KEY = 'new';
const BROWSER_STORAGE_KEY = 'ferst.browserSessions.v1';
const BROWSER_MAX_SAVED_SESSIONS = 80;
const browserSessionBuckets = new Map(); // key ('new' | 's:<sessionId>') -> bucket
let browserSessionKey = BROWSER_NEW_SESSION_KEY;
let browserPersistTimer = 0;
/* Встроенный редактор кода: Monaco загружается лениво при первом открытии кода. */
let monacoApi = null;
let monacoLoadingPromise = null;
let codeEditor = null;
let codeEditorTab = null;
let codeEditorMarkersDisp = null;
let codeViewSeq = 0;
let codeDiffEditor = null;
let codeDiffTab = null;
let codeDiffModels = { original: null, modified: null };
const codeFileIndexCache = new Map(); // workspace -> { at, files, truncated, rootName }
let codeQuickState = { open: false, files: [], filtered: [], index: 0, workspace: '', loading: false, error: '', seq: 0 };
function makeBrowserSessionBucket(key) {
  return {
    key, tabs: [], activeTab: null, open: false, minimized: false, maxBeforeMinimize: false, max: false,
    target: null, hydrated: true, saved: null, updatedAt: Date.now(),
  };
}
function browserKeyForSession(sessionId) {
  return sessionId ? 's:' + String(sessionId) : BROWSER_NEW_SESSION_KEY;
}
function getBrowserBucket(key) {
  let b = browserSessionBuckets.get(key);
  if (!b) {
    b = makeBrowserSessionBucket(key);
    browserSessionBuckets.set(key, b);
  }
  return b;
}
function serializeBrowserTabForStorage(tab) {
  if (!tab || typeof tab !== 'object') return { type: 'blank' };
  if (tab.type === 'url') {
    return {
      type: 'url', url: String(tab.url || ''), title: String(tab.title || ''),
      notes: !!tab.notes, books: !!tab.books, library: !!tab.library,
    };
  }
  if (tab.type === 'code') return { type: 'code', workspace: String(tab.workspace || ''), title: String(tab.title || 'Редактор кода') };
  if (tab.type === 'file') {
    if (tab.kind === 'code' && !tab.path) return { type: 'code', workspace: String(tab.workspace || ''), title: String(tab.title || 'Редактор кода') };
    const mode = (isHtmlPreviewFile(tab.path) && tab.kind === 'code') ? 'editor' : '';
    return { type: 'file', path: String(tab.path || ''), workspace: String(tab.workspace || ''), title: String(tab.title || ''), ...(mode ? { mode } : {}) };
  }
  if (tab.type === 'git') return { type: 'git' };
  return { type: 'blank' };
}
function serializeBrowserTarget(target) {
  if (!target || typeof target !== 'object') return null;
  return serializeBrowserTabForStorage(target);
}
function validBrowserStoredUrl(u) {
  const s = String(u || '').trim();
  if (!s) return '';
  if (/^(?:https?:\/\/|file:\/\/|about:blank)/i.test(s)) return s;
  if (s.startsWith('/') && !s.startsWith('//')) return s; // относительные страницы INFINITY-AGENT (/library-view/…)
  return '';
}
function browserTargetFromStorage(saved) {
  if (!saved || typeof saved !== 'object') return { type: 'blank' };
  if (saved.type === 'url') {
    const url = validBrowserStoredUrl(saved.url);
    if (!url) return { type: 'blank' };
    return { type: 'url', url, title: String(saved.title || ''), notes: !!saved.notes, books: !!saved.books, library: !!saved.library };
  }
  if (saved.type === 'code') return { type: 'code', workspace: String(saved.workspace || ''), title: String(saved.title || 'Редактор кода') };
  if (saved.type === 'file') {
    const path = String(saved.path || '').trim();
    if (!path) return { type: 'blank' };
    return { type: 'file', path, workspace: String(saved.workspace || ''), title: String(saved.title || ''), ...(saved.mode === 'editor' ? { mode: 'editor' } : {}) };
  }
  if (saved.type === 'git') return { type: 'git' };
  return { type: 'blank' };
}
function serializeBrowserBucket(bucket) {
  const rawTabs = Array.isArray(bucket.tabs) ? bucket.tabs : [];
  let activeIndex = rawTabs.findIndex((t) => t && t.id === bucket.activeTab);
  if (activeIndex < 0) activeIndex = 0;
  return {
    open: !!bucket.open,
    minimized: !!(bucket.open && bucket.minimized),
    maxBeforeMinimize: !!(bucket.open && bucket.minimized && bucket.maxBeforeMinimize),
    max: !!(bucket.open && !bucket.minimized && bucket.max),
    activeIndex,
    tabs: rawTabs.map(serializeBrowserTabForStorage),
    target: serializeBrowserTarget(bucket.target),
    updatedAt: Number(bucket.updatedAt) || Date.now(),
  };
}
function hydrateBrowserBucket(bucket) {
  if (!bucket || bucket.hydrated) return;
  const saved = bucket.saved && typeof bucket.saved === 'object' ? bucket.saved : {};
  bucket.hydrated = true;
  bucket.saved = null;
  bucket.open = !!saved.open;
  bucket.minimized = !!(saved.open && saved.minimized);
  bucket.maxBeforeMinimize = !!(saved.open && bucket.minimized && saved.maxBeforeMinimize);
  bucket.max = !!(saved.open && !bucket.minimized && saved.max);
  bucket.target = saved.target ? browserTargetFromStorage(saved.target) : null;
  const savedTabs = Array.isArray(saved.tabs) ? saved.tabs : [];
  const tabs = [];
  for (const st of savedTabs) {
    try { tabs.push(makeBrowserTab(browserTargetFromStorage(st))); } catch { /* битую вкладку пропускаем */ }
  }
  const idx = tabs.length ? Math.max(0, Math.min(tabs.length - 1, Number(saved.activeIndex) || 0)) : -1;
  bucket.tabs = tabs;
  bucket.activeTab = idx >= 0 ? tabs[idx].id : null;
  bucket.updatedAt = Number(saved.updatedAt) || Date.now();
}
function restorePersistedBrowserSessions() {
  try {
    const raw = localStorage.getItem(BROWSER_STORAGE_KEY);
    if (!raw) return;
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object') return;
    for (const [key, saved] of Object.entries(obj)) {
      if (!key.startsWith('s:') || !saved || typeof saved !== 'object') continue;
      const b = makeBrowserSessionBucket(key);
      b.hydrated = false;
      b.saved = saved;
      b.open = !!saved.open;
      b.minimized = !!(saved.open && saved.minimized);
      b.maxBeforeMinimize = !!(saved.open && b.minimized && saved.maxBeforeMinimize);
      b.max = !!(saved.open && !b.minimized && saved.max);
      b.target = saved.target ? browserTargetFromStorage(saved.target) : null;
      b.updatedAt = Number(saved.updatedAt) || Date.now();
      browserSessionBuckets.set(key, b);
    }
  } catch { /* повреждённое/недоступное хранилище игнорируем */ }
}
function saveCurrentBrowserSessionState() {
  const b = getBrowserBucket(browserSessionKey);
  const dock = $('#browserDock');
  b.tabs = browserTabs;
  b.activeTab = activeBrowserTab;
  b.open = !!(dock && dock.classList.contains('open'));
  b.minimized = !!(b.open && browserMinimized);
  b.maxBeforeMinimize = !!(b.open && b.minimized && browserMaxBeforeMinimize);
  b.max = !!(b.open && !b.minimized && document.body.classList.contains('browser-max'));
  b.target = browserTarget && typeof browserTarget === 'object' ? { ...browserTarget } : null;
  b.hydrated = true;
  b.saved = null;
  b.updatedAt = Date.now();
  return b;
}
function persistBrowserSessions() {
  try {
    const out = {};
    const entries = [];
    for (const [key, b] of browserSessionBuckets) {
      if (!key.startsWith('s:')) continue;
      const data = b.hydrated ? serializeBrowserBucket(b) : b.saved;
      if (!data) continue;
      const hasTabs = Array.isArray(data.tabs) && data.tabs.length > 0;
      const hasTarget = !!(data.target && data.target.type && data.target.type !== 'blank');
      if (!data.open && !hasTabs && !hasTarget) continue;
      out[key] = data;
      entries.push([key, Number(data.updatedAt) || 0]);
    }
    if (entries.length > BROWSER_MAX_SAVED_SESSIONS) {
      entries.sort((a, b) => b[1] - a[1]);
      const keep = new Set(entries.slice(0, BROWSER_MAX_SAVED_SESSIONS).map((e) => e[0]));
      for (const k of Object.keys(out)) if (!keep.has(k)) delete out[k];
    }
    if (Object.keys(out).length) localStorage.setItem(BROWSER_STORAGE_KEY, JSON.stringify(out));
    else localStorage.removeItem(BROWSER_STORAGE_KEY);
  } catch { /* localStorage недоступен или переполнен — работаем без сохранения */ }
}
function persistCurrentBrowserSession() {
  if (browserSessionKey !== BROWSER_NEW_SESSION_KEY) {
    try { saveCurrentBrowserSessionState(); } catch { /* */ }
  }
  persistBrowserSessions();
}
function scheduleBrowserSessionPersist() {
  if (browserPersistTimer) return;
  browserPersistTimer = setTimeout(() => {
    browserPersistTimer = 0;
    persistCurrentBrowserSession();
  }, 200);
}
function hideSharedBrowserViews() {
  saveCodeEditorViewState();
  if (codeDiffTab) hideCodeDiff();
  for (const id of ['#browserBlank', '#browserFile', '#browserMd', '#browserGit', '#browserCode', '#browserHtmlBar']) {
    const el = $(id);
    if (el) el.classList.add('hidden');
  }
  const note = $('#browserNote');
  if (note) note.classList.add('hidden');
}
function releaseBrowserTabResources(tab) {
  if (!tab) return;
  if (tab.codeModel || tab.codeModelSub) disposeCodeTabModel(tab);
  tab.mdText = '';
  tab.fallbackText = '';
  if (tab.frame) {
    try {
      if (tab.frame.tagName !== 'WEBVIEW') tab.frame.src = 'about:blank';
      tab.frame.remove();
    } catch { /* */ }
    tab.frame = null;
  }
}
function discardBrowserBucket(key) {
  const b = browserSessionBuckets.get(key);
  if (!b) return;
  if (b.hydrated) {
    for (const tab of (b.tabs || [])) releaseBrowserTabResources(tab);
  }
  browserSessionBuckets.delete(key);
  if (key === browserSessionKey) {
    browserTabs = [];
    activeBrowserTab = null;
    browserMinimized = false;
    browserMaxBeforeMinimize = false;
    browserTarget = null;
  }
}
function discardBrowserSession(sessionId) {
  if (!sessionId) return;
  const key = browserKeyForSession(sessionId);
  if (key === browserSessionKey) return; // текущую сессию сначала переключаем через newChat()
  discardBrowserBucket(key);
  persistBrowserSessions();
}
restorePersistedBrowserSessions();
const WEB_FRAME_SANDBOX = 'allow-scripts allow-forms allow-modals allow-popups allow-downloads allow-pointer-lock';
// Читатель «Библиотеки» — доверенная страница INFINITY-AGENT (тот же origin): ему нужен доступ
// к своим API и вложенному PDF-просмотрщику; контент ZIM изолирован внутри читателя отдельно.
const LIBRARY_FRAME_SANDBOX = WEB_FRAME_SANDBOX + ' allow-same-origin';

function hostOfUrl(url) {
  try { return new URL(url).hostname.replace(/^www\./, '') || 'Браузер'; } catch { return 'Браузер'; }
}
function browserTabTitle(tab) {
  if (!tab) return 'Браузер';
  if (tab.title) return tab.title;
  if (tab.books) return 'Книги';
  if (tab.notes) return 'Заметки';
  if (tab.type === 'url') return hostOfUrl(tab.url);
  if (tab.type === 'file') return (tab.path || '').split('/').pop() || 'Файл';
  return 'Новая вкладка';
}
/** Показать/скрыть переключатель «Браузер / Редактор» для активного HTML-файла. */
function syncHtmlViewBar(tab = getActiveBrowserTab()) {
  const bar = $('#browserHtmlBar');
  if (!bar) return;
  const html = !!(tab && tab.type === 'file' && isHtmlPreviewFile(tab.path));
  bar.classList.toggle('hidden', !html);
  if (!html) return;
  const mode = tab.kind === 'code' ? 'editor' : 'browser';
  bar.querySelectorAll('[data-html-view]').forEach((b) => {
    const on = b.dataset.htmlView === mode;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  const label = $('#browserHtmlLabel');
  if (label) label.textContent = tab.title || (tab.path || '').split('/').pop() || 'HTML-страница';
}
/** Переключить HTML-вкладку между браузером и редактором, сохранив вкладку и модель редактора. */
function applyHtmlFileTabView(tab, mode) {
  if (!tab || tab.type !== 'file' || !isHtmlPreviewFile(tab.path)) return false;
  const want = mode === 'editor' ? 'code' : 'frame';
  if (tab.kind === want) return false;
  tab.fail = '';
  tab.showFallback = false;
  if (want === 'code') {
    tab.kind = 'code';
    tab.renderable = false;
    return true;
  }
  const wasDirty = !!tab.codeDirty;
  tab.kind = 'frame';
  const ext = ((tab.path.split('.').pop() || '')).toLowerCase();
  tab.renderable = BROWSER_RENDER_EXTS.includes(ext);
  const src = previewUrlForPath(tab.path, tab.workspace) + (previewUrlForPath(tab.path, tab.workspace).includes('?') ? '&' : '?') + '_t=' + Date.now();
  if (tab.frame) {
    try { tab.frame.src = src; } catch { tab.frame = null; }
  }
  if (!tab.frame) {
    const frame = createBrowserFrame(tab);
    frame.classList.remove('hidden');
    frame.src = src;
  }
  if (wasDirty) toast('В браузере показан сохранённый файл — несохранённые правки остались в редакторе');
  return true;
}
function switchHtmlFileTabView(tab, mode) {
  if (!applyHtmlFileTabView(tab, mode)) return;
  if (activeBrowserTab === tab.id) activateBrowserTab(tab.id, { noFocus: true });
  else renderBrowserTabs();
  persistCurrentBrowserSession();
}
/** Вкладка встроенного редактора заметок INFINITY-AGENT (/notes, /notes/edit). */
function openNotesInBrowser() {
  ensureBrowserPanelOpen();
  const url = location.origin + '/notes';
  const existing = browserTabs.find((t) => t.notes);
  if (existing) { activateBrowserTab(existing.id); return; }
  openBrowserPanel({ type: 'url', url, title: 'Заметки', notes: true });
}
/** Вкладка книжного модуля INFINITY-AGENT (/books): лениво открывается только по требованию. */
function openBooksInBrowser() {
  ensureBrowserPanelOpen();
  const url = location.origin + '/books';
  const existing = browserTabs.find((t) => t.books);
  if (existing) { activateBrowserTab(existing.id); return; }
  openBrowserPanel({ type: 'url', url, title: 'Книги', books: true });
}
function getActiveBrowserTab() {
  return browserTabs.find((t) => t.id === activeBrowserTab) || null;
}
/** Сбросить глобальное состояние git-панели при смене сессии (у сессий разные рабочие папки). */
function resetBrowserGitUi() {
  try { stopGitRefresh(); } catch { /* */ }
  try {
    gitUiState.gen = (gitUiState.gen || 0) + 1;
    gitUiState.data = null; gitUiState.detail = null;
    gitUiState.selectedKey = ''; gitUiState.selectedSha = '';
    gitUiState.loading = false; gitUiState.detailLoading = false;
    gitUiState.branchFilter = ''; gitUiState.formOpen = false; gitUiState.branchDraft = '';
    gitUiState.error = ''; gitUiState.lastFetchAt = 0; gitUiState.autoSelected = false;
  } catch { /* gitUiState ещё не создан */ }
  const box = $('#browserGit');
  if (box) box.querySelectorAll('#gitTop,#gitBranches,#gitChanges,#gitCommits,#gitDetail').forEach((el) => { el.innerHTML = ''; });
  const cnt = $('#gitCommitCount');
  if (cnt) cnt.textContent = '';
}
/**
 * Переключить браузерную панель на другую сессию чата.
 * Вкладки и frame старой сессии НЕ уничтожаются (активный webview остаётся живым, скрывается),
 * новая сессия получает свои вкладки и своё состояние open/minimized/max.
 */
function switchBrowserSession(key) {
  key = key || BROWSER_NEW_SESSION_KEY;
  if (key === browserSessionKey) return;
  const old = saveCurrentBrowserSessionState();
  const oldVisible = !!(old.open && !old.minimized);
  const oldMax = !!(old.open && !old.minimized && old.max);
  for (const tab of browserTabs) {
    if (!tab.frame) continue;
    if (tab.id === activeBrowserTab && !tab.frame.classList.contains('hidden')) {
      tab.frame.classList.add('session-hidden');
    } else {
      tab.frame.classList.add('hidden');
      tab.frame.classList.remove('session-hidden');
    }
  }
  closeBrowserTree(true);
  resetBrowserGitUi();
  hideSharedBrowserViews();
  const dock = $('#browserDock');
  if (dock) {
    dock.classList.remove('open', 'minimized');
    dock.removeAttribute('aria-hidden');
    try { dock.inert = false; } catch { /* */ }
  }
  document.body.classList.remove('browser-minimized', 'dock-browser', 'browser-max');
  const bucket = getBrowserBucket(key);
  if (!bucket.hydrated) hydrateBrowserBucket(bucket);
  browserSessionKey = key;
  browserTabs = bucket.tabs;
  activeBrowserTab = bucket.activeTab;
  browserMinimized = !!(bucket.open && bucket.minimized);
  browserMaxBeforeMinimize = !!(browserMinimized && bucket.maxBeforeMinimize);
  browserTarget = bucket.target && typeof bucket.target === 'object' ? { ...bucket.target } : null;
  for (const tab of browserTabs) {
    if (tab.frame) { tab.frame.classList.add('hidden'); tab.frame.classList.remove('session-hidden'); }
  }
  const newVisible = !!(bucket.open && !bucket.minimized);
  const newMax = !!(bucket.open && !bucket.minimized && bucket.max);
  if (bucket.open && dock) {
    dock.classList.add('open');
    if (bucket.minimized) {
      dock.classList.add('minimized');
      try { dock.inert = true; } catch { /* */ }
      dock.setAttribute('aria-hidden', 'true');
      document.body.classList.add('browser-minimized');
    } else {
      document.body.classList.add('dock-browser');
    }
    if (newMax) document.body.classList.add('browser-max');
  }
  applyBrowserWidth();
  if (DOCK_MODE && IS_ELECTRON && window.ferstAPI) {
    // Сначала приводим ширину окна под панель (иначе разворот запомнит компактные границы),
    // затем разворачиваем/сворачиваем сам просмотрщик на весь экран.
    if (oldVisible !== newVisible && typeof window.ferstAPI.expandBrowser === 'function') window.ferstAPI.expandBrowser(newVisible);
    if (oldMax !== newMax && typeof window.ferstAPI.browserMaximize === 'function') window.ferstAPI.browserMaximize(newMax);
  }
  if (bucket.open && browserTabs.length) {
    const active = browserTabs.find((t) => t.id === bucket.activeTab) || browserTabs[0];
    activeBrowserTab = active.id;
    activateBrowserTab(active.id, { noFocus: true });
  } else {
    activeBrowserTab = null;
    if (bucket.open) {
      hideSharedBrowserViews();
      renderBrowserTabs();
      syncBrowserChrome(true);
    } else {
      renderBrowserTabs();
      const title = $('#browserTitle');
      if (title) title.textContent = 'Браузер';
      const addr = $('#browserAddr');
      if (addr) addr.value = '';
      updateBrowserToolButtons();
    }
  }
  syncBrowserTopButton();
  saveCurrentBrowserSessionState();
  if (key !== BROWSER_NEW_SESSION_KEY) persistBrowserSessions();
}
/** Перенести браузерное состояние черновика «Новый чат» на только что созданную сессию. */
function promoteBrowserSession(sessionId) {
  if (!sessionId) return;
  const newKey = browserKeyForSession(sessionId);
  if (newKey === browserSessionKey) return;
  if (browserSessionKey !== BROWSER_NEW_SESSION_KEY) {
    switchBrowserSession(newKey);
    return;
  }
  const bucket = saveCurrentBrowserSessionState();
  if (browserSessionBuckets.has(newKey)) discardBrowserBucket(newKey);
  browserSessionBuckets.delete(BROWSER_NEW_SESSION_KEY);
  bucket.key = newKey;
  browserSessionKey = newKey;
  browserSessionBuckets.set(newKey, bucket);
  persistCurrentBrowserSession();
}
/** Новый чат начинается с чистым закрытым браузером; браузер прежней сессии остаётся в её состоянии. */
function resetBrowserSessionForNewChat() {
  const draftKey = BROWSER_NEW_SESSION_KEY;
  if (browserSessionKey === draftKey) {
    closeBrowserPanel();
    const b = browserSessionBuckets.get(draftKey);
    if (b) {
      if (b.hydrated) for (const tab of (b.tabs || [])) releaseBrowserTabResources(tab);
      browserSessionBuckets.delete(draftKey);
    }
    browserTabs = [];
    activeBrowserTab = null;
    browserMinimized = false;
    browserMaxBeforeMinimize = false;
    browserTarget = null;
  } else {
    discardBrowserBucket(draftKey);
    switchBrowserSession(draftKey);
  }
}
function encodeWorkspaceToken(ws) {
  try {
    const bytes = new TextEncoder().encode(String(ws || ''));
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  } catch { return ''; }
}
function previewUrlForPath(p, workspace = '') {
  const encPath = String(p || '').split('/').filter(Boolean).map(encodeURIComponent).join('/');
  if (workspace) return `/preview-ws/${encodeWorkspaceToken(workspace)}/${encPath}`;
  return '/preview/' + encPath;
}

// В Electron — настоящий <webview> (отдельный WebContents, без ограничений встраивания),
// в веб-версии — iframe. У каждой вкладки свой frame.
function createBrowserFrame(tab) {
  if (tab.frame) return tab.frame;
  const body = $('#browserBody');
  let frame;
  if (IS_ELECTRON) {
    frame = document.createElement('webview');
    patchWebviewShadow(frame); // shadow DOM webview доступен сразу после createElement
    frame.setAttribute('useragent', BROWSER_UA);
    frame.setAttribute('allowpopups', '');
    // Свёрнутая/фоновая панель не должна засыпать: таймеры, скрипты и медиа продолжают работать.
    frame.setAttribute('webpreferences', 'backgroundThrottling=no');
    frame.addEventListener('did-navigate', (e) => {
      if (tab.type !== 'url') return;
      tab.url = e.url || tab.url;
      if (activeBrowserTab === tab.id) syncBrowserChrome(); else renderBrowserTabs();
      scheduleBrowserSessionPersist();
    });
    frame.addEventListener('did-navigate-in-page', (e) => {
      if (!e.isMainFrame || tab.type !== 'url') return;
      tab.url = e.url || tab.url;
      if (activeBrowserTab === tab.id) syncBrowserChrome();
      scheduleBrowserSessionPersist();
    });
    frame.addEventListener('page-title-updated', (e) => {
      if (e && e.title) {
        // У вкладки читателя библиотеки оставляем понятное имя файла из «Библиотеки»
        if (tab.library) return;
        let t = String(e.title);
        if (tab.notes) {
          // Заголовки страниц заметок: «Заметки — INFINITY-AGENT», «Заметка — INFINITY-AGENT»,
          // «Режим Custom — INFINITY-AGENT», «Холст заметок — INFINITY-AGENT», «<заметка> — Заметки»
          if (/^(Заметки|Заметка|Режим Custom|Холст заметок)\s+—\s+INFINITY-AGENT$/.test(t)) t = 'Заметки';
          else t = t.replace(/\s+—\s+Заметки$/, '');
        } else if (tab.books) {
          // Заголовки страниц книг: «Книги — INFINITY-AGENT», «<книга> — Библиотека»
          if (/^Книги\s+—\s+INFINITY-AGENT$/.test(t)) t = 'Книги';
          else t = t.replace(/\s+—\s+Библиотека$/, ' — Книги').replace(/\s+—\s+INFINITY-AGENT$/, '');
        }
        tab.title = t;
        renderBrowserTabs();
        if (activeBrowserTab === tab.id) $('#browserTitle').textContent = tab.title;
        scheduleBrowserSessionPersist();
      }
    });
    frame.addEventListener('did-fail-load', (e) => {
      if (e && e.errorCode !== -3) {
        tab.fail = e.errorDescription || ('код ' + e.errorCode);
        if (activeBrowserTab === tab.id) syncBrowserChrome();
      }
    });
    // базовые стили браузера (в этой сборке Electron у webview нет UA-стилей)
    frame.addEventListener('dom-ready', () => { patchWebviewShadow(frame); injectBrowserBaseCss(frame); });
    frame.addEventListener('did-navigate', () => injectBrowserBaseCss(frame));
    frame.addEventListener('did-finish-load', () => injectBrowserBaseCss(frame));
    injectBrowserBaseCss(frame);
  } else {
    frame = document.createElement('iframe');
    frame.setAttribute('title', 'Браузер агента');
    // Веб-версия: песочница без allow-same-origin — превью/мини-приложения не имеют доступа
    // к DOM основного интерфейса и токену API (в Electron используется отдельный <webview>).
    // Для вкладки читателя «Библиотеки» sandbox расширяется в fillBrowserTab (доверенная страница).
    frame.setAttribute('sandbox', WEB_FRAME_SANDBOX);
  }
  frame.className = 'browser-frame hidden';
  frame.dataset.tab = tab.id;
  body.appendChild(frame);
  tab.frame = frame;
  return frame;
}

function loadFallbackPreview(tab) {
  tab.fallbackText = 'Загрузка…';
  tab.fallbackLoaded = false;
  fetch('/api/preview?path=' + encodeURIComponent(tab.path) + '&max=200000' + (tab.workspace ? '&ws=' + encodeURIComponent(tab.workspace) : ''))
    .then((r) => r.json())
    .then((j) => {
      tab.fallbackText = j.ok
        ? (j.text + (j.truncated ? '\n… [обрезано]' : ''))
        : '⚠ ' + (j.error || 'не удалось отобразить');
      tab.fallbackLoaded = true;
      if (activeBrowserTab === tab.id) $('#browserFileText').textContent = tab.fallbackText;
    })
    .catch((e) => {
      tab.fallbackText = '⚠ ' + e.message;
      tab.fallbackLoaded = true;
      if (activeBrowserTab === tab.id) $('#browserFileText').textContent = tab.fallbackText;
    });
}

/** Рабочая папка для дерева файлов и git-обзора: папка сессии → глобальная → папка INFINITY-AGENT. */
function browserWorkspaceRoot() {
  return String(state.sessionWorkspace || state.status?.settings?.workspace || state.status?.settings?.appRoot || '').replace(/[\\/]+$/, '');
}

function browserFileKind(pathStr) {
  // HTML-файлы — это веб-страницы: открываем их в браузере (предпросмотр), а редактор доступен переключателем.
  if (isHtmlPreviewFile(pathStr)) return 'frame';
  return isCodeEditorFile(pathStr) ? 'code' : 'frame';
}

/* ---------- Markdown-просмотр в панели браузера (нативно, без webview) ---------- */
function renderBrowserMarkdown(tab) {
  const md = $('#browserMd');
  if (!md) return;
  if (!tab || tab.type !== 'file' || tab.kind !== 'md') return;
  const bodyEl = $('#browserMdBody');
  const srcEl = $('#browserMdSource');
  const pathEl = $('#bmdPath');
  const btn = $('#btnMdSource');
  const fullPath = tab.workspace ? tab.workspace.replace(/[\\/]+$/, '') + '/' + (tab.path || '') : (tab.path || '');
  if (pathEl) { pathEl.textContent = fullPath; pathEl.title = fullPath; }
  if (btn) btn.textContent = tab.mdSource ? 'Предпросмотр' : 'Исходник';
  if (!bodyEl || !srcEl) return;
  srcEl.classList.toggle('hidden', !tab.mdSource);
  bodyEl.classList.toggle('hidden', !!tab.mdSource);
  if (tab.mdLoading) {
    bodyEl.innerHTML = '<div class="git-detail-empty">Загрузка документа…</div>';
    srcEl.textContent = 'Загрузка…';
    return;
  }
  if (tab.mdError) {
    bodyEl.innerHTML = `<div class="git-empty-state">${icon('alert', 26)}<b>Не удалось открыть документ</b><span>${escapeHtml(tab.mdError)}</span></div>`;
    srcEl.textContent = '⚠ ' + tab.mdError;
    return;
  }
  const text = String(tab.mdText || '');
  srcEl.textContent = text;
  bodyEl.innerHTML = renderMarkdown(text);
  if (tab.mdTruncated) {
    const note = document.createElement('div');
    note.className = 'md-note';
    note.textContent = `Файл большой (${fmtTokens(tab.mdSize || text.length)} символов) — показано начало документа. Полный текст откроется во внешнем редакторе.`;
    bodyEl.appendChild(note);
  }
}

function loadMarkdownTab(tab) {
  if (!tab) return;
  const seq = ++tab.loadSeq;
  tab.mdError = '';
  tab.mdLoading = true;
  tab.mdLoaded = false;
  if (tab.id === activeBrowserTab) renderBrowserMarkdown(tab);
  const url = '/api/preview?path=' + encodeURIComponent(tab.path || '') + '&max=400000' + (tab.workspace ? '&ws=' + encodeURIComponent(tab.workspace) : '');
  fetch(url)
    .then((r) => r.json())
    .then((j) => {
      if (seq !== tab.loadSeq) return;
      tab.mdLoading = false;
      tab.mdLoaded = true;
      if (!j || !j.ok) { tab.mdError = (j && j.error) || 'Файл не найден или недоступен'; }
      else {
        tab.mdText = String(j.text || '');
        tab.mdTruncated = !!j.truncated;
        tab.mdSize = Number(j.size) || tab.mdText.length;
      }
      if (tab.id === activeBrowserTab) renderBrowserMarkdown(tab);
    })
    .catch((e) => {
      if (seq !== tab.loadSeq) return;
      tab.mdLoading = false;
      tab.mdLoaded = true;
      tab.mdError = (e && e.message) || String(e);
      if (tab.id === activeBrowserTab) renderBrowserMarkdown(tab);
    });
}

/* ---------- Встроенный редактор кода (Monaco Editor — ядро VS Code) ---------- */
let monacoSnippetsRegistered = false;
function isDarkUiTheme() {
  try {
    const cs = getComputedStyle(document.documentElement);
    const raw = String(cs.getPropertyValue('--bg') || cs.getPropertyValue('--surface') || '').trim();
    let r = null, g = null, b = null;
    if (/^#[0-9a-f]{3}$/i.test(raw)) { r = parseInt(raw[1] + raw[1], 16); g = parseInt(raw[2] + raw[2], 16); b = parseInt(raw[3] + raw[3], 16); }
    else if (/^#[0-9a-f]{6}$/i.test(raw)) { r = parseInt(raw.slice(1, 3), 16); g = parseInt(raw.slice(3, 5), 16); b = parseInt(raw.slice(5, 7), 16); }
    else { const m = raw.match(/rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/i); if (m) { r = Number(m[1]); g = Number(m[2]); b = Number(m[3]); } }
    if (r !== null && Number.isFinite(r + g + b)) return (0.2126 * r + 0.7152 * g + 0.0722 * b) < 128;
  } catch { /* */ }
  try { return document.documentElement.getAttribute('data-theme') === 'dark' || document.body.classList.contains('midnight'); } catch { return false; }
}
function registerMonacoSnippets(monaco) {
  if (monacoSnippetsRegistered || !monaco || !monaco.languages) return;
  monacoSnippetsRegistered = true;
  const snippets = {
    python: [
      ['def', 'def ${1:name}(${2:args}):\n\t${0:pass}', 'Определение функции'],
      ['class', 'class ${1:Name}:\n\tdef __init__(self${2:, args}):\n\t\t${0:pass}', 'Класс с конструктором'],
      ['if', 'if ${1:condition}:\n\t${0:pass}', 'Условие'],
      ['for', 'for ${1:item} in ${2:items}:\n\t${0:pass}', 'Цикл for'],
      ['try', 'try:\n\t${1:pass}\nexcept ${2:Exception} as e:\n\t${0:raise}', 'Обработка исключений'],
      ['main', 'if __name__ == "__main__":\n\t${0:main()}', 'Точка входа'],
    ],
    rust: [
      ['fn', 'fn ${1:name}(${2:args})${3: -> ${4:()}} {\n\t${0}\n}', 'Функция'],
      ['main', 'fn main() {\n\t${0}\n}', 'Точка входа'],
      ['println', 'println!("${1:{} }", ${0:value});', 'Печать в stdout'],
      ['struct', 'struct ${1:Name} {\n\t${0:field: Type},\n}', 'Структура'],
      ['impl', 'impl ${1:Type} {\n\t${0}\n}', 'Реализация методов'],
    ],
    go: [
      ['func', 'func ${1:name}(${2:args}) ${3:error} {\n\t${0}\n}', 'Функция'],
      ['main', 'func main() {\n\t${0}\n}', 'Точка входа'],
      ['iferr', 'if err != nil {\n\treturn ${0:err}\n}', 'Проверка ошибки'],
      ['for', 'for ${1:i := 0; i < ${2:n}; i++} {\n\t${0}\n}', 'Цикл for'],
    ],
    java: [
      ['main', 'public static void main(String[] args) {\n\t${0}\n}', 'Точка входа'],
      ['sout', 'System.out.println(${0});', 'Печать в консоль'],
      ['for', 'for (int ${1:i} = 0; ${1:i} < ${2:n}; ${1:i}++) {\n\t${0}\n}', 'Цикл for'],
    ],
    cpp: [
      ['main', 'int main() {\n\t${0}\n\treturn 0;\n}', 'Точка входа'],
      ['for', 'for (int ${1:i} = 0; ${1:i} < ${2:n}; ++${1:i}) {\n\t${0}\n}', 'Цикл for'],
      ['include', '#include <${1:iostream}>', 'Подключение заголовка'],
    ],
    csharp: [
      ['class', 'public class ${1:Name}\n{\n\t${0}\n}', 'Класс'],
      ['main', 'public static void Main(string[] args)\n{\n\t${0}\n}', 'Точка входа'],
      ['cw', 'Console.WriteLine(${0});', 'Печать в консоль'],
    ],
    php: [
      ['php', '<?php\n${0}\n', 'Открывающий тег PHP'],
      ['function', 'function ${1:name}(${2:args}) {\n\t${0}\n}', 'Функция'],
      ['foreach', 'foreach (${1:$items} as ${2:$item}) {\n\t${0}\n}', 'Цикл foreach'],
    ],
    ruby: [
      ['def', 'def ${1:name}(${2:args})\n\t${0}\nend', 'Метод'],
      ['class', 'class ${1:Name}\n\t${0}\nend', 'Класс'],
      ['each', '${1:items}.each do |${2:item}|\n\t${0}\nend', 'Итератор each'],
    ],
    shell: [
      ['shebang', '#!/usr/bin/env bash\nset -euo pipefail\n\n${0}', 'Заголовок bash-скрипта'],
      ['if', 'if [[ ${1:condition} ]]; then\n\t${0}\nfi', 'Условие'],
      ['for', 'for ${1:item} in ${2:items}; do\n\t${0}\ndone', 'Цикл for'],
    ],
    powershell: [
      ['param', 'param(\n\t[Parameter(Mandatory=$true)][string]$${1:Name}\n)\n${0}', 'Параметры скрипта'],
      ['function', 'function ${1:Name} {\n\tparam(${2:args})\n\t${0}\n}', 'Функция'],
      ['foreach', 'foreach ($${1:item} in $${2:items}) {\n\t${0}\n}', 'Цикл foreach'],
    ],
    sql: [
      ['select', 'SELECT ${1:*}\nFROM ${2:table}\nWHERE ${3:condition};', 'Запрос SELECT'],
      ['join', 'JOIN ${1:table} ON ${2:condition}', 'Соединение таблиц'],
    ],
    kotlin: [
      ['fun', 'fun ${1:name}(${2:args})${3: : ${4:Unit}} {\n\t${0}\n}', 'Функция'],
      ['main', 'fun main() {\n\t${0}\n}', 'Точка входа'],
    ],
    swift: [
      ['func', 'func ${1:name}(${2:args}) ${3:-> ${4:Void}} {\n\t${0}\n}', 'Функция'],
      ['struct', 'struct ${1:Name} {\n\t${0}\n}', 'Структура'],
    ],
    markdown: [
      ['code', '```${1:lang}\n${0}\n```', 'Блок кода'],
      ['table', '| ${1:Колонка 1} | ${2:Колонка 2} |\n| --- | --- |\n| ${0:значение} | значение |', 'Таблица'],
    ],
  };
  for (const [lang, list] of Object.entries(snippets)) {
    try {
      monaco.languages.registerCompletionItemProvider(lang, {
        provideCompletionItems(model, position) {
          const word = model.getWordUntilPosition(position);
          const range = { startLineNumber: position.lineNumber, endLineNumber: position.lineNumber, startColumn: word.startColumn, endColumn: word.endColumn };
          return {
            suggestions: list.map(([label, insertText, doc]) => ({
              label, detail: doc, documentation: doc, insertText,
              kind: monaco.languages.CompletionItemKind.Snippet,
              insertTextRules: monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
              range, sortText: 'z' + label,
            })),
          };
        },
      });
    } catch { /* язык ещё не зарегистрирован — не критично */ }
  }
}
function ensureMonaco() {
  if (monacoApi) return Promise.resolve(monacoApi);
  if (monacoLoadingPromise) return monacoLoadingPromise;
  monacoLoadingPromise = new Promise((resolve, reject) => {
    const init = () => {
      if (typeof window.require !== 'function' || typeof window.require.config !== 'function') {
        reject(new Error('AMD-загрузчик Monaco не инициализирован'));
        return;
      }
      try {
        const baseAbs = new URL(CODE_MONACO_BASE, location.href).href;
        const workerAbs = new URL(CODE_MONACO_VS + '/base/worker/workerMain.js', location.href).href;
        window.MonacoEnvironment = {
          baseUrl: baseAbs,
          getWorkerUrl: () => workerAbs,
          getWorker: (moduleId, label) => new Worker(workerAbs, { name: label || 'monaco-worker' }),
        };
        window.require.config({ paths: { vs: CODE_MONACO_VS } });
        window.require(['vs/editor/editor.main'], (mod) => {
          const m = mod || window.monaco;
          if (!m || !m.editor) { reject(new Error('Monaco Editor не загрузился')); return; }
          monacoApi = m;
          window.__ferstMonaco = m;
          try { registerMonacoSnippets(m); } catch { /* */ }
          try { registerMonacoLspProviders(m); } catch { /* */ }
          resolve(m);
        }, (err) => reject(new Error((err && (err.message || err.messageText)) || String(err))));
      } catch (e) { reject(e); }
    };
    if (typeof window.require === 'function' && typeof window.require.config === 'function') { init(); return; }
    const s = document.createElement('script');
    s.src = CODE_MONACO_VS + '/loader.js';
    s.async = true;
    s.onload = init;
    s.onerror = () => reject(new Error('Не удалось загрузить Monaco (/static/monaco/min/vs/loader.js)'));
    document.head.appendChild(s);
  });
  monacoLoadingPromise.catch(() => { monacoLoadingPromise = null; });
  return monacoLoadingPromise;
}
function applyCodeEditorTheme() {
  if (!monacoApi || !monacoApi.editor) return;
  try { monacoApi.editor.setTheme(isDarkUiTheme() ? 'vs-dark' : 'vs'); } catch { /* */ }
}
async function ensureCodeEditor() {
  const monaco = await ensureMonaco();
  if (codeEditor) return codeEditor;
  const host = $('#codeEditor');
  if (!host) return null;
  applyCodeEditorTheme();
  codeEditor = monaco.editor.create(host, {
    model: null,
    theme: isDarkUiTheme() ? 'vs-dark' : 'vs',
    automaticLayout: true,
    fontSize: 13,
    fontFamily: "'Cascadia Code', 'JetBrains Mono', Consolas, 'Courier New', monospace",
    lineHeight: 20,
    minimap: { enabled: true, maxColumn: 90, renderCharacters: false },
    scrollBeyondLastLine: false,
    smoothScrolling: true,
    cursorBlinking: 'smooth',
    cursorSmoothCaretAnimation: 'on',
    renderWhitespace: 'selection',
    renderControlCharacters: true,
    bracketPairColorization: { enabled: true, independentColorPoolPerBracketType: true },
    guides: { bracketPairs: true, indentation: true, highlightActiveIndentation: true },
    folding: true,
    foldingHighlight: true,
    showFoldingControls: 'mouseover',
    wordWrap: 'on',
    wrappingIndent: 'indent',
    tabSize: 2,
    insertSpaces: true,
    detectIndentation: true,
    quickSuggestions: { other: true, comments: false, strings: false },
    quickSuggestionsDelay: 120,
    suggestOnTriggerCharacters: true,
    acceptSuggestionOnEnter: 'on',
    tabCompletion: 'on',
    snippetSuggestions: 'inline',
    parameterHints: { enabled: true },
    wordBasedSuggestions: 'allDocuments',
    formatOnPaste: true,
    formatOnType: true,
    autoClosingBrackets: 'languageDefined',
    autoClosingQuotes: 'languageDefined',
    autoIndent: 'full',
    matchBrackets: 'always',
    links: true,
    colorDecorators: true,
    stickyScroll: { enabled: true, maxLineCount: 3 },
    breadcrumbs: { enabled: true, showIcons: true, showSymbolIcons: true, showFileIcons: true },
    mouseWheelZoom: true,
    cursorSurroundingLines: 2,
    occurrencesHighlight: true,
    selectionHighlight: true,
    renderLineHighlight: 'all',
    autoClosingOverwriteBrackets: true,
    scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10, useShadows: false },
    padding: { top: 8, bottom: 8 },
    ariaLabel: 'Редактор кода',
  });
  codeEditor.addAction({
    id: 'ferst.code.save', label: 'Сохранить файл', keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS],
    run: () => { saveActiveCodeTab(); },
  });
  codeEditor.addAction({
    id: 'ferst.code.quickOpen', label: 'Быстро открыть файл…', keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyP],
    run: () => { openCodeQuickOpen(); },
  });
  codeEditor.addAction({
    id: 'ferst.code.diff', label: 'Сравнить с сохранённым файлом', keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyMod.Alt | monaco.KeyCode.KeyD],
    run: () => { toggleCodeDiff(); },
  });
  codeEditor.addAction({
    id: 'ferst.code.diagnostics', label: 'Диагностика INFINITY-AGENT (LSP/статическая)', keybindings: [monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.KeyD],
    run: () => { refreshServerDiagnostics(getActiveBrowserTab(), { manual: true }).catch(() => {}); },
  });
  codeEditor.onDidChangeCursorPosition(() => updateCodeStatus());
  codeEditor.onDidChangeCursorSelection(() => updateCodeStatus());
  codeEditorMarkersDisp = monaco.editor.onDidChangeMarkers(() => { updateCodeStatus(); });
  return codeEditor;
}
function codeModelUri(tab) {
  if (!monacoApi || !tab) return undefined;
  try {
    const wsPart = encodeURIComponent(String(tab.workspace || 'default').replace(/\\/g, '/').replace(/\/+$/, '')) || 'default';
    const relPart = String(tab.path || '').split('/').filter(Boolean).map(encodeURIComponent).join('/');
    return monacoApi.Uri.parse('file:///ferst-editor/' + wsPart + '/' + (relPart || ('untitled-' + tab.id)));
  } catch { return undefined; }
}
function disposeCodeTabModel(tab) {
  if (!tab) return;
  if (codeDiffTab === tab) hideCodeDiff();
  if (tab.codeModelSub) { try { tab.codeModelSub.dispose(); } catch { /* */ } tab.codeModelSub = null; }
  tab.codeReloading = true;
  try {
    if (codeEditorTab === tab) {
      if (codeEditor) { try { codeEditor.setModel(null); } catch { /* */ } }
      codeEditorTab = null;
    }
    if (tab.codeModel) { try { tab.codeModel.dispose(); } catch { /* */ } tab.codeModel = null; }
  } finally { tab.codeReloading = false; }
}
function createCodeTabModel(tab, text) {
  if (!monacoApi || !tab) return null;
  const lang = codeLanguageForFile(tab.path);
  const uri = codeModelUri(tab);
  try {
    if (uri) { const old = monacoApi.editor.getModel(uri); if (old && old !== tab.codeModel) old.dispose(); }
    tab.codeModel = uri ? monacoApi.editor.createModel(String(text == null ? '' : text), lang, uri) : monacoApi.editor.createModel(String(text == null ? '' : text), lang);
  } catch { tab.codeModel = monacoApi.editor.createModel(String(text == null ? '' : text), lang); }
  tab.codeLanguage = lang;
  tab.codeModelSub = tab.codeModel.onDidChangeContent(() => {
    if (tab.codeReloading) return;
    const dirty = tab.codeModel.getValue() !== tab.codeSavedText;
    if (dirty !== tab.codeDirty) {
      tab.codeDirty = dirty;
      renderBrowserTabs();
      syncBrowserChrome(false);
      if (codeEditorTab === tab) updateCodeStatus();
    }
    if (tab.path) scheduleServerDiagnostics(tab);
  });
  return tab.codeModel;
}
function saveCodeEditorViewState() {
  if (!codeEditor || !codeEditorTab) return;
  try { if (codeEditor.getModel() && codeEditorTab.codeModel === codeEditor.getModel()) codeEditorTab.codeViewState = codeEditor.saveViewState(); } catch { /* */ }
}
function updateCodeOverlay(tab) {
  const ov = $('#codeOverlay');
  const txt = $('#codeOverlayText');
  if (!ov || !txt) return;
  let html = '';
  if (!tab) {
    html = '<b>Редактор кода</b>Открой файл из дерева слева или кликни файл в сообщении агента — он откроется здесь.';
  } else if (tab.codeError) {
    html = '<b>Не удалось открыть файл</b>' + escapeHtml(tab.codeError);
  } else if (tab.codeLoading) {
    html = '<b>Загрузка файла…</b>' + escapeHtml(tab.path || '');
  } else if (!tab.path) {
    html = '<b>Редактор кода Monaco</b>Выбери файл в дереве слева (иконка папки) или кликни файл в сообщении агента — он откроется здесь с подсветкой синтаксиса, автодополнением и проверкой ошибок.';
  } else if (!tab.codeLoaded) {
    html = '<b>Файл не загружен</b>Нажми «Обновить», чтобы перечитать файл с диска.';
  }
  if (html) { txt.innerHTML = html; ov.classList.remove('hidden'); }
  else { ov.classList.add('hidden'); }
}
function updateCodeStatus() {
  const tab = getActiveBrowserTab();
  const langEl = $('#codeLang');
  const posEl = $('#codePos');
  const diagEl = $('#codeDiag');
  const stateEl = $('#codeState');
  const pathEl = $('#codePath');
  const saveBtn = $('#btnCodeSave');
  const reloadBtn = $('#btnCodeReload');
  const formatBtn = $('#btnCodeFormat');
  const findBtn = $('#btnCodeFind');
  const paletteBtn = $('#btnCodePalette');
  const outlineBtn = $('#btnCodeOutline');
  const quickBtn = $('#btnCodeQuick');
  const diffBtn = $('#btnCodeDiff');
  const isCode = !!(tab && tab.type === 'file' && tab.kind === 'code');
  const diffHost = $('#codeDiffEditor');
  const diffOpen = !!(diffHost && diffHost.classList.contains('open'));
  if (saveBtn) saveBtn.disabled = !isCode || !tab.path || !tab.codeLoaded || !!tab.codeLoading || !!tab.codeSaving;
  if (reloadBtn) reloadBtn.disabled = !isCode || !tab.path || !!tab.codeLoading;
  if (formatBtn) formatBtn.disabled = !isCode || !tab.codeLoaded || !!tab.codeLoading;
  if (findBtn) findBtn.disabled = !isCode || !tab.codeLoaded || !!tab.codeLoading;
  if (paletteBtn) paletteBtn.disabled = !isCode || !tab.codeLoaded || !!tab.codeLoading;
  if (outlineBtn) outlineBtn.disabled = !isCode || !tab.codeLoaded || !!tab.codeLoading;
  if (quickBtn) quickBtn.disabled = !isCode;
  if (diffBtn) {
    diffBtn.disabled = !isCode || !tab.codeLoaded || !!tab.codeLoading || !tab.codeModel;
    diffBtn.classList.toggle('active', diffOpen);
    diffBtn.title = diffOpen ? 'Скрыть Diff (сравнение с сохранённым файлом)' : 'Сравнить с сохранённым файлом (Diff)';
  }
  if (!isCode) {
    if (pathEl) { pathEl.textContent = 'Редактор кода'; pathEl.title = ''; }
    if (langEl) langEl.textContent = '—';
    if (posEl) posEl.textContent = 'Стр 1, стлб 1';
    if (diagEl) { diagEl.textContent = ''; diagEl.className = 'code-status-diag'; }
    if (stateEl) { stateEl.textContent = ''; stateEl.className = 'code-status-state'; }
    return;
  }
  const fullPath = tab.path ? ((tab.workspace ? String(tab.workspace).replace(/[\\/]+$/, '') + '/' : '') + tab.path) : 'Новый файл';
  if (pathEl) { pathEl.textContent = tab.path || 'Редактор кода'; pathEl.title = fullPath; }
  if (langEl) langEl.textContent = codeLanguageLabel(tab.codeLanguage || codeLanguageForFile(tab.path));
  if (posEl) {
    let pos = null;
    try { if (codeEditor && codeEditorTab === tab && tab.codeModel && codeEditor.getModel() === tab.codeModel) pos = codeEditor.getPosition(); } catch { /* */ }
    posEl.textContent = pos ? `Стр ${pos.lineNumber}, стлб ${pos.column}` : 'Стр 1, стлб 1';
  }
  if (diagEl) {
    let errs = 0, warns = 0;
    try {
      if (monacoApi && tab.codeModel) {
        const ms = monacoApi.editor.getModelMarkers({ resource: tab.codeModel.uri });
        for (const m of ms) {
          if (m.severity === monacoApi.MarkerSeverity.Error) errs++;
          else if (m.severity === monacoApi.MarkerSeverity.Warning) warns++;
        }
      }
    } catch { /* */ }
    if (tab.codeLoaded && tab.path) {
      if (errs || warns) {
        diagEl.textContent = [errs ? `${errs} ош.` : '', warns ? `${warns} предупр.` : ''].filter(Boolean).join(' · ');
        diagEl.className = 'code-status-diag ' + (errs ? 'err' : 'warn');
        diagEl.title = 'Найдены ошибки/предупреждения анализа кода (подсвечены в тексте)';
      } else {
        diagEl.textContent = '✓ без ошибок';
        diagEl.className = 'code-status-diag ok';
        diagEl.title = 'Ошибок и предупреждений не найдено';
      }
    } else { diagEl.textContent = ''; diagEl.className = 'code-status-diag'; diagEl.title = ''; }
  }
  if (stateEl) {
    let txt = '', cls = '';
    if (diffOpen) txt = 'diff с сохранённым';
    else if (tab.codeError) txt = 'ошибка';
    else if (tab.codeLoading) { txt = 'загрузка…'; cls = 'busy'; }
    else if (tab.codeSaving) { txt = 'сохранение…'; cls = 'busy'; }
    else if (!tab.path) txt = 'файл не выбран';
    else if (tab.codeDirty) { txt = 'изменён'; cls = 'dirty'; }
    else if (tab.codeLoaded) txt = 'сохранён';
    stateEl.textContent = txt;
    stateEl.className = 'code-status-state' + (cls ? ' ' + cls : '');
  }
}
async function showCodeTab(tab, opts = {}) {
  const view = $('#browserCode');
  if (view) view.classList.remove('hidden');
  updateCodeOverlay(tab);
  if (!tab) { updateCodeStatus(); return; }
  if (!tab.codeLoaded && !tab.codeLoading && !tab.codeError) loadCodeTab(tab);
  const seq = ++codeViewSeq;
  let editor;
  try { editor = await ensureCodeEditor(); }
  catch (e) {
    if (seq !== codeViewSeq) return;
    tab.codeError = (e && e.message) || String(e);
    tab.codeLoading = false;
    updateCodeOverlay(tab); updateCodeStatus();
    return;
  }
  if (seq !== codeViewSeq || activeBrowserTab !== tab.id || !browserTabs.includes(tab) || tab.kind !== 'code') return;
  if (tab.codeModel) {
    if (codeEditorTab !== tab) {
      saveCodeEditorViewState();
      codeEditorTab = tab;
      try { editor.setModel(tab.codeModel); } catch { /* */ }
      if (tab.codeViewState) { try { editor.restoreViewState(tab.codeViewState); } catch { /* */ } }
    } else if (editor.getModel() !== tab.codeModel) {
      try { editor.setModel(tab.codeModel); } catch { /* */ }
    }
  } else if (codeEditorTab !== tab) {
    saveCodeEditorViewState();
    codeEditorTab = tab;
    try { editor.setModel(null); } catch { /* */ }
  }
  applyCodeEditorTheme();
  try { editor.updateOptions({ readOnly: !tab.path || !tab.codeLoaded || !!tab.codeError || !!tab.codeLoading }); } catch { /* */ }
  updateCodeOverlay(tab);
  updateCodeStatus();
  if (tab && tab.path) scheduleServerDiagnostics(tab, { immediate: true });
  requestAnimationFrame(() => { try { if (codeEditor && activeBrowserTab === tab.id) codeEditor.layout(); } catch { /* */ } });
  if (!opts.noFocus && tab.codeLoaded && tab.path && tab.codeModel && !tab.codeError) {
    setTimeout(() => { try { if (codeEditor && codeEditorTab === tab && activeBrowserTab === tab.id) codeEditor.focus(); } catch { /* */ } }, 20);
  }
}
async function loadCodeTab(tab, opts = {}) {
  if (!tab) return;
  if (tab.codeLoading) return;
  const seq = ++tab.codeLoadSeq;
  tab.codeLoading = true;
  tab.codeError = '';
  if (activeBrowserTab === tab.id) { updateCodeOverlay(tab); updateCodeStatus(); }
  try {
    if (!tab.path) {
      const monaco = await ensureMonaco();
      if (seq !== tab.codeLoadSeq) return;
      if (!tab.codeModel) createCodeTabModel(tab, '');
      tab.codeLanguage = 'plaintext';
      tab.codeLoaded = true; tab.codeLoading = false; tab.codeDirty = false;
      if (activeBrowserTab === tab.id && tab.kind === 'code') showCodeTab(tab, { noFocus: !tab.codeWantFocus });
      return;
    }
    const url = '/api/editor/read?path=' + encodeURIComponent(tab.path) + (tab.workspace ? '&ws=' + encodeURIComponent(tab.workspace) : '');
    const r = await fetch(url);
    const j = await r.json().catch(() => ({}));
    if (seq !== tab.codeLoadSeq) return;
    if (!r.ok || !j.ok) throw new Error((j && j.error) || ('HTTP ' + r.status));
    const text = String(j.text == null ? '' : j.text);
    if (j.workspace) tab.workspace = String(j.workspace);
    await ensureMonaco();
    if (seq !== tab.codeLoadSeq) return;
    const targetLang = codeLanguageForFile(tab.path);
    if (!tab.codeModel) {
      createCodeTabModel(tab, text);
      tab.codeSavedText = text; tab.codeDirty = false;
    } else {
      tab.codeReloading = true;
      try {
        if (monacoApi) { monacoApi.editor.setModelLanguage(tab.codeModel, targetLang); if (tab.codeModel.getValue() !== text) tab.codeModel.setValue(text); }
      } finally { tab.codeReloading = false; }
      tab.codeSavedText = text; tab.codeDirty = false; tab.codeLanguage = targetLang;
    }
    tab.codeLoaded = true; tab.codeLoading = false; tab.codeError = '';
    tab.codeMtime = Number(j.mtimeMs) || 0;
    renderBrowserTabs();
    syncBrowserChrome(false);
    if (activeBrowserTab === tab.id && tab.kind === 'code') showCodeTab(tab, { noFocus: !tab.codeWantFocus });
  } catch (e) {
    if (seq !== tab.codeLoadSeq) return;
    tab.codeLoading = false; tab.codeLoaded = false;
    tab.codeError = (e && e.message) || String(e);
    if (activeBrowserTab === tab.id && tab.kind === 'code') { showCodeTab(tab, { noFocus: true }); }
  }
}
async function saveActiveCodeTab() {
  const tab = getActiveBrowserTab();
  if (!tab || tab.type !== 'file' || tab.kind !== 'code') return;
  if (!tab.path) { toast('Открой файл из дерева или из чата — пустую вкладку сохранить нельзя', true); return; }
  if (!tab.codeLoaded || !tab.codeModel) { toast('Файл ещё не загружен', true); return; }
  if (tab.codeSaving) return;
  const content = tab.codeModel.getValue();
  tab.codeSaving = true; updateCodeStatus();
  try {
    const r = await fetch('/api/editor/save', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: tab.path, ws: tab.workspace || '', content }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error((j && j.error) || ('HTTP ' + r.status));
    if (j.workspace) tab.workspace = String(j.workspace);
    tab.codeSavedText = content;
    tab.codeMtime = Number(j.mtimeMs) || tab.codeMtime;
    tab.codeDirty = tab.codeModel ? (tab.codeModel.getValue() !== content) : false;
    if (codeDiffTab === tab) hideCodeDiff();
    scheduleServerDiagnostics(tab, { immediate: true });
    toast('Сохранено: ' + (tab.title || tab.path));
  } catch (e) {
    toast('Не удалось сохранить: ' + ((e && e.message) || e), true);
  } finally {
    tab.codeSaving = false; renderBrowserTabs(); syncBrowserChrome(false); updateCodeStatus(); persistCurrentBrowserSession();
  }
}
function reloadActiveCodeTab() {
  const tab = getActiveBrowserTab();
  if (!tab || tab.type !== 'file' || tab.kind !== 'code' || !tab.path) return;
  if (tab.codeLoading) return;
  if (codeDiffTab === tab) hideCodeDiff();
  if (tab.codeDirty) {
    showConfirm({
      title: 'Перечитать файл с диска?',
      text: 'Несохранённые изменения в редакторе будут потеряны.',
      okLabel: 'Перечитать', cancelLabel: 'Отмена',
    }).then((yes) => {
      if (!yes) return;
      tab.codeLoaded = false; tab.codeError = '';
      loadCodeTab(tab, { reload: true });
    }).catch(() => {});
    return;
  }
  tab.codeLoaded = false; tab.codeError = '';
  loadCodeTab(tab, { reload: true });
}
/* ---------- LSP-поддержка редактора Monaco (hover, переходы, ссылки, символы, переименование, диагностика) ---------- */
let monacoLspRegistered = false;
const MONACO_LSP_LANGS = ['javascript', 'typescript', 'python', 'go', 'rust', 'c', 'cpp', 'java', 'json', 'markdown', 'css', 'scss', 'html', 'shell', 'yaml', 'plaintext'];

function lspPostJson(endpoint, payload) {
  return fetch(endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  }).then(async (r) => {
    const j = await r.json().catch(() => ({}));
    if (!r.ok && !j.error) j.error = 'HTTP ' + r.status;
    return j;
  });
}
function lspTabAbs(tab) {
  if (!tab || !tab.path) return '';
  const base = tab.workspace ? String(tab.workspace).replace(/\\/g, '/').replace(/\/+$/, '') : '';
  const rel = String(tab.path).replace(/\\/g, '/').replace(/^\/+/, '');
  return (base ? base + '/' + rel : rel).replace(/\/{2,}/g, '/');
}
function lspNormPath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^file:\/\/\//i, '').replace(/^\/+([A-Za-z]:)/, '$1').replace(/\/+$/, '');
}
function lspSameFile(a, b) {
  const na = lspNormPath(a), nb = lspNormPath(b);
  if (!na || !nb) return false;
  return na === nb || na.toLowerCase() === nb.toLowerCase();
}
function codeTabForModel(model) {
  if (!model) return null;
  try {
    if (codeEditorTab && codeEditorTab.codeModel === model) return codeEditorTab;
    return browserTabs.find((t) => t && t.kind === 'code' && t.codeModel === model) || null;
  } catch { return null; }
}
function lspTabByAbs(absFile) {
  const target = lspNormPath(absFile);
  if (!target) return null;
  try {
    return browserTabs.find((t) => t && t.kind === 'code' && t.path && lspSameFile(lspTabAbs(t), target)) || null;
  } catch { return null; }
}
function lspMarkerSeverity(sev) {
  const M = monacoApi && monacoApi.MarkerSeverity;
  if (!M) return 8;
  if (sev === 'warning') return M.Warning;
  if (sev === 'info') return M.Info;
  if (sev === 'hint') return M.Hint;
  return M.Error;
}
function lspDiagToMarker(model, d) {
  const line = Math.max(1, Number(d.line) || 1);
  const col = Math.max(1, Number(d.column) || 1);
  let endLine = Math.max(line, Number(d.endLine) || line);
  let endCol = Number(d.endColumn) || 0;
  try {
    const maxLine = model.getLineCount();
    const cl = Math.min(maxLine, line);
    if (!endCol) endCol = model.getLineContent(cl).length + 1;
    if (endLine > maxLine) endLine = maxLine;
  } catch { if (!endCol) endCol = col + 1; }
  return {
    severity: lspMarkerSeverity(d.severity),
    startLineNumber: line, startColumn: col, endLineNumber: endLine, endColumn: Math.max(col + 1, endCol),
    message: String(d.message || ''), source: String(d.source || 'ferst'), code: d.code != null ? String(d.code) : undefined,
  };
}
async function refreshServerDiagnostics(tab, { manual = false } = {}) {
  if (!tab || !tab.path || !tab.codeModel || !monacoApi) return null;
  const seq = (tab.lspDiagSeq || 0) + 1;
  tab.lspDiagSeq = seq;
  try {
    const j = await lspPostJson('/api/lsp/diagnostics', {
      path: tab.path, ws: tab.workspace || null, text: tab.codeModel.getValue(),
    });
    if (seq !== tab.lspDiagSeq) return null;
    if (tab.codeModel && monacoApi) {
      if (j && j.ok && Array.isArray(j.diagnostics)) {
        const markers = j.diagnostics.map((d) => lspDiagToMarker(tab.codeModel, d));
        monacoApi.editor.setModelMarkers(tab.codeModel, 'ferst-lsp', markers);
        tab.lspDiagnostics = { source: j.source || 'static', count: markers.length };
        if (manual) {
          if (markers.length) {
            const first = j.diagnostics[0];
            toast(`Диагностика (${j.source || 'static'}): ${markers.length} — ${first.file || tab.path}:${first.line}:${first.column} ${String(first.message || '').slice(0, 120)}`);
          } else {
            toast(`Диагностика (${j.source || 'static'}): ошибок не найдено`);
          }
        }
      } else if (j && j.error) {
        if (manual) toast(j.error, true);
      }
    }
    updateCodeStatus();
    return j;
  } catch (e) {
    if (manual) toast('Диагностика недоступна: ' + ((e && e.message) || e), true);
    return null;
  }
}
function scheduleServerDiagnostics(tab, { immediate = false } = {}) {
  if (!tab || !tab.path) return;
  clearTimeout(tab.lspDiagTimer);
  if (immediate) {
    tab.lspDiagTimer = setTimeout(() => { refreshServerDiagnostics(tab).catch(() => {}); }, 30);
  } else {
    tab.lspDiagTimer = setTimeout(() => { refreshServerDiagnostics(tab).catch(() => {}); }, 600);
  }
}
function lspRangeFromLoc(model, loc) {
  const line = Math.max(1, Number(loc.line) || 1);
  const col = Math.max(1, Number(loc.column) || 1);
  const endLine = Math.max(line, Number(loc.endLine) || line);
  const endCol = Number(loc.endColumn) || (line === endLine ? col + 1 : 1);
  try {
    const maxLine = model.getLineCount();
    const sl = Math.min(maxLine, line), el = Math.min(maxLine, endLine);
    return new monacoApi.Range(sl, col, el, Math.max(1, endCol));
  } catch { return new monacoApi.Range(line, col, line, col + 1); }
}
function lspLocationsToMonaco(tab, model, locations) {
  const out = [];
  for (const loc of Array.isArray(locations) ? locations : []) {
    if (!loc || !loc.file) continue;
    const range = lspRangeFromLoc(model, loc);
    if (lspSameFile(loc.file, lspTabAbs(tab))) {
      out.push({ uri: model.uri, range });
    } else {
      const targetTab = lspTabByAbs(loc.file);
      if (targetTab && targetTab.codeModel) out.push({ uri: targetTab.codeModel.uri, range });
      else {
        try {
          const uri = monacoApi.Uri.parse('file:///' + encodeURI(String(loc.file).replace(/\\/g, '/')));
          out.push({ uri, range });
        } catch { /* */ }
      }
    }
  }
  return out;
}
const LSP_SYMBOL_KIND = {
  file: 1, module: 2, namespace: 3, package: 4, class: 5, method: 6, property: 7, field: 8, constructor: 9,
  enum: 10, interface: 11, function: 12, variable: 13, constant: 14, string: 15, number: 16, boolean: 17,
  array: 18, object: 19, key: 20, null: 21, enumMember: 22, struct: 23, event: 24, operator: 25, typeParameter: 26, heading: 11,
};
function registerMonacoLspProviders(monaco) {
  if (monacoLspRegistered || !monaco || !monaco.languages) return;
  monacoLspRegistered = true;
  const registerFor = (name, factory) => {
    for (const lang of MONACO_LSP_LANGS) {
      try { monaco.languages[name](lang, factory()); } catch { /* язык может быть неизвестен этой сборке Monaco */ }
    }
  };
  registerFor('registerHoverProvider', () => ({
    async provideHover(model, position) {
      const tab = codeTabForModel(model);
      if (!tab || !tab.path || !tab.codeLoaded) return null;
      try {
        const j = await lspPostJson('/api/lsp/hover', { path: tab.path, ws: tab.workspace || null, line: position.lineNumber, character: position.column, text: model.getValue() });
        if (!j || !j.ok || !j.hover) return null;
        const lineText = model.getLineContent(position.lineNumber);
        return {
          contents: [{ value: String(j.hover) }],
          range: new monaco.Range(position.lineNumber, 1, position.lineNumber, Math.max(2, lineText.length + 1)),
        };
      } catch { return null; }
    },
  }));
  registerFor('registerDefinitionProvider', () => ({
    async provideDefinition(model, position) {
      const tab = codeTabForModel(model);
      if (!tab || !tab.path || !tab.codeLoaded) return null;
      try {
        const j = await lspPostJson('/api/lsp/definition', { path: tab.path, ws: tab.workspace || null, line: position.lineNumber, character: position.column, text: model.getValue() });
        if (!j || !j.ok) return null;
        const locs = lspLocationsToMonaco(tab, model, j.locations);
        return locs.length ? locs : null;
      } catch { return null; }
    },
  }));
  registerFor('registerReferenceProvider', () => ({
    async provideReferences(model, position) {
      const tab = codeTabForModel(model);
      if (!tab || !tab.path || !tab.codeLoaded) return null;
      try {
        const j = await lspPostJson('/api/lsp/references', { path: tab.path, ws: tab.workspace || null, line: position.lineNumber, character: position.column, text: model.getValue() });
        if (!j || !j.ok) return null;
        return lspLocationsToMonaco(tab, model, j.locations);
      } catch { return null; }
    },
  }));
  registerFor('registerDocumentSymbolProvider', () => ({
    async provideDocumentSymbols(model) {
      const tab = codeTabForModel(model);
      if (!tab || !tab.path || !tab.codeLoaded) return null;
      try {
        const j = await lspPostJson('/api/lsp/symbols', { path: tab.path, ws: tab.workspace || null, text: model.getValue() });
        if (!j || !j.ok || !Array.isArray(j.symbols) || !j.symbols.length) return null;
        const maxLine = model.getLineCount();
        return j.symbols.slice(0, 500).map((s) => {
          const line = Math.max(1, Math.min(maxLine, Number(s.line) || 1));
          const col = Math.max(1, Number(s.character) || 1);
          const lineLen = model.getLineContent(line).length;
          const selEnd = Math.min(Math.max(1, lineLen + 1), col + Math.max(1, String(s.name || '').length));
          const selRange = new monaco.Range(line, col, line, Math.max(col + 1, selEnd));
          return {
            name: String(s.name || 'symbol'),
            detail: s.containerName ? String(s.containerName) : '',
            kind: LSP_SYMBOL_KIND[String(s.kind || '').toLowerCase()] || 13,
            tags: [],
            range: new monaco.Range(line, 1, line, Math.max(2, lineLen + 1)),
            selectionRange: selRange,
            children: [],
          };
        });
      } catch { return null; }
    },
  }));
  registerFor('registerRenameProvider', () => ({
    async provideRenameEdits(model, position, newName) {
      const tab = codeTabForModel(model);
      if (!tab || !tab.path || !tab.codeLoaded) return null;
      try {
        const j = await lspPostJson('/api/lsp/rename', { path: tab.path, ws: tab.workspace || null, line: position.lineNumber, character: position.column, newName, text: model.getValue() });
        if (!j || !j.ok) { if (j && j.error) toast(j.error, true); return null; }
        const changes = Array.isArray(j.changes) ? j.changes : [];
        const edits = [];
        let otherFiles = 0;
        for (const c of changes) {
          if (!lspSameFile(c.file, lspTabAbs(tab))) { otherFiles++; continue; }
          const line = Math.max(1, Number(c.line) || 1);
          const col = Math.max(1, Number(c.column) || 1);
          const endLine = Math.max(line, Number(c.endLine) || line);
          const endCol = Number(c.endColumn) || (line === endLine ? col + 1 : 1);
          edits.push({
            resource: model.uri,
            versionId: model.getVersionId ? model.getVersionId() : undefined,
            textEdit: { range: new monaco.Range(line, col, endLine, Math.max(1, endCol)), text: String(c.newText != null ? c.newText : newName) },
          });
        }
        if (otherFiles > 0) toast(`Переименование затрагивает ещё ${otherFiles} правок в других файлах — в редакторе применены правки текущего файла`, false);
        if (!edits.length) { toast('Вхождений для переименования не найдено', true); return null; }
        return { edits };
      } catch (e) { toast('Переименование недоступно: ' + ((e && e.message) || e), true); return null; }
    },
  }));
}
async function diagnosticsActiveCodeTab() {
  const tab = getActiveBrowserTab();
  if (!tab || tab.kind !== 'code' || !tab.path) return;
  await refreshServerDiagnostics(tab, { manual: true });
}
async function formatActiveCodeTab() {
  const tab = getActiveBrowserTab();
  if (!tab || tab.kind !== 'code' || !codeEditor || !codeEditor.getModel()) return;
  const model = codeEditor.getModel();
  const before = model.getValue();
  let monacoFailed = false;
  try {
    const action = codeEditor.getAction('editor.action.formatDocument');
    if (action) await Promise.resolve(action.run());
    else monacoFailed = true;
  } catch { monacoFailed = true; }
  const changedByMonaco = model.getValue() !== before;
  // Если Monaco не изменил текст (нет встроенного провайдера для языка или уже отформатировано) —
  // пробуем серверный LSP/внешний форматтер INFINITY-AGENT (Prettier, Black, Ruff, gofmt, rustfmt, clang-format, shfmt).
  if (!changedByMonaco && tab.path) {
    try {
      const r = await fetch('/api/lsp/format', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: tab.path, ws: tab.workspace || null, text: before }),
      });
      const j = await r.json().catch(() => ({}));
      if (j.ok && j.changed && typeof j.formatted === 'string') {
        const lineCount = model.getLineCount();
        model.pushEditOperations([], [{ range: model.getFullModelRange(), text: j.formatted }], () => null);
        toast('Отформатировано: ' + (j.formatter || 'форматтер') + (lineCount ? '' : ''));
      } else if (j.ok && !j.changed && monacoFailed) {
        toast('Файл уже отформатирован (' + (j.formatter || 'builtin') + ')');
      } else if (!j.ok) {
        toast(j.error || 'Форматирование для этого языка недоступно', true);
      }
    } catch { /* серверный форматтер необязателен */ }
  }
  updateCodeStatus();
}
function findActiveCodeTab() {
  if (!codeEditor) return;
  try { codeEditor.focus(); codeEditor.trigger('ferst', 'actions.find', null); } catch { /* */ }
}
function paletteActiveCodeTab() {
  if (!codeEditor) return;
  try { codeEditor.focus(); codeEditor.trigger('ferst', 'editor.action.quickCommand', null); } catch { /* */ }
}
function outlineActiveCodeTab() {
  if (!codeEditor) return;
  try {
    codeEditor.focus();
    const action = codeEditor.getAction('editor.action.quickOutline');
    if (action) action.run(); else codeEditor.trigger('ferst', 'editor.action.quickOutline', null);
  } catch { /* */ }
}
/* ---------- Diff с сохранённой версией файла ---------- */
function disposeCodeDiffModels() {
  if (codeDiffEditor) { try { codeDiffEditor.setModel(null); } catch { /* */ } }
  if (codeDiffModels.original) { try { codeDiffModels.original.dispose(); } catch { /* */ } }
  if (codeDiffModels.modified) { try { codeDiffModels.modified.dispose(); } catch { /* */ } }
  codeDiffModels = { original: null, modified: null };
  codeDiffTab = null;
}
function hideCodeDiff() {
  const host = $('#codeDiffEditor');
  const wasOpen = !!(host && host.classList.contains('open'));
  if (host) host.classList.remove('open');
  disposeCodeDiffModels();
  const btn = $('#btnCodeDiff');
  if (btn) btn.classList.remove('active');
  if (wasOpen) {
    if (codeEditor) { try { codeEditor.layout(); } catch { /* */ } }
    updateCodeStatus();
  }
}
async function showCodeDiff(tab) {
  if (!tab || tab.type !== 'file' || tab.kind !== 'code' || !tab.codeLoaded || !tab.codeModel) return;
  let monaco;
  try { monaco = await ensureMonaco(); } catch (e) { toast('Monaco не загружен: ' + ((e && e.message) || e), true); return; }
  if (getActiveBrowserTab() !== tab || tab.kind !== 'code' || !tab.codeModel) return;
  const host = $('#codeDiffEditor');
  if (!host) return;
  if (!codeDiffEditor) {
    applyCodeEditorTheme();
    codeDiffEditor = monaco.editor.createDiffEditor(host, {
      theme: isDarkUiTheme() ? 'vs-dark' : 'vs',
      automaticLayout: true,
      readOnly: true,
      originalEditable: false,
      renderSideBySide: true,
      enableSplitViewResizing: true,
      renderOverviewRuler: false,
      minimap: { enabled: false },
      fontSize: 12,
      fontFamily: "'Cascadia Code', 'JetBrains Mono', Consolas, 'Courier New', monospace",
      lineHeight: 19,
      scrollBeyondLastLine: false,
      wordWrap: 'on',
      diffWordWrap: 'on',
      ignoreTrimWhitespace: false,
      renderIndicators: true,
      padding: { top: 8, bottom: 8 },
    });
  }
  disposeCodeDiffModels();
  const lang = tab.codeLanguage || codeLanguageForFile(tab.path);
  try {
    codeDiffModels.original = monaco.editor.createModel(String(tab.codeSavedText || ''), lang);
    codeDiffModels.modified = monaco.editor.createModel(tab.codeModel.getValue(), lang);
    codeDiffEditor.setModel({ original: codeDiffModels.original, modified: codeDiffModels.modified });
    codeDiffTab = tab;
    host.classList.add('open');
    applyCodeEditorTheme();
    const btn = $('#btnCodeDiff');
    if (btn) { btn.classList.add('active'); btn.title = 'Скрыть Diff (сравнение с сохранённым файлом)'; }
    requestAnimationFrame(() => { try { codeDiffEditor.layout(); } catch { /* */ } });
    if (document.querySelector('#codeOverlay') && !document.querySelector('#codeOverlay').classList.contains('hidden')) document.querySelector('#codeOverlay').classList.add('hidden');
  } catch (e) {
    hideCodeDiff();
    toast('Не удалось открыть Diff: ' + ((e && e.message) || e), true);
    return;
  }
  updateCodeStatus();
}
function toggleCodeDiff() {
  const host = $('#codeDiffEditor');
  if (!host) return;
  if (host.classList.contains('open')) { hideCodeDiff(); return; }
  const tab = getActiveBrowserTab();
  if (!tab || tab.type !== 'file' || tab.kind !== 'code' || !tab.codeLoaded || !tab.codeModel) {
    toast('Открой файл в редакторе, чтобы сравнить изменения', true);
    return;
  }
  showCodeDiff(tab);
}
/* ---------- Быстрое открытие файла (Ctrl+P) по рабочей папке ---------- */
function codeFileBaseName(rel) {
  return String(rel || '').replace(/\\/g, '/').split('/').pop() || '';
}
function codeQuickScore(query, rel) {
  const q = String(query || '').trim().toLowerCase();
  const p = String(rel || '').toLowerCase();
  if (!q) return 1;
  const base = p.split('/').pop() || '';
  const tokens = q.split(/\s+/).filter(Boolean);
  let score = 0;
  for (const t of tokens) {
    const idx = p.indexOf(t);
    if (idx >= 0) {
      if (base === t || base.startsWith(t + '.') || base.endsWith('.' + t)) score += 115;
      else if (base.startsWith(t)) score += 95;
      else if (base.includes(t)) score += 60;
      else score += 25;
      score -= Math.min(15, idx / 10);
      continue;
    }
    // Фаззи-совпадение по подпоследовательности (например, «appjs» → app.js)
    let qi = 0;
    for (let i = 0; i < base.length && qi < t.length; i++) if (base[i] === t[qi]) qi++;
    if (qi === t.length) { score += 10; continue; }
    qi = 0;
    for (let i = 0; i < p.length && qi < t.length; i++) if (p[i] === t[qi]) qi++;
    if (qi !== t.length) return 0;
    score += 5;
  }
  score -= Math.min(25, p.length / 8);
  return Math.max(1, score);
}
function loadCodeQuickFiles(workspace) {
  const key = String(workspace || '');
  const cached = codeFileIndexCache.get(key);
  if (cached && Date.now() - cached.at < 20000) return Promise.resolve(cached);
  const url = '/api/editor/files' + (key ? '?ws=' + encodeURIComponent(key) : '');
  return fetch(url).then((r) => r.json().then((j) => ({ r, j }))).then(({ r, j }) => {
    if (!r.ok || !j.ok) throw new Error((j && j.error) || ('HTTP ' + r.status));
    const rec = { at: Date.now(), files: Array.isArray(j.files) ? j.files : [], truncated: !!j.truncated, rootName: j.rootName || '', root: j.root || '' };
    codeFileIndexCache.set(key, rec);
    return rec;
  });
}
function updateCodeQuickActive() {
  const list = $('#codeQuickList');
  if (!list) return;
  const items = [...list.querySelectorAll('.code-quick-item')];
  items.forEach((el, idx) => el.classList.toggle('active', idx === codeQuickState.index));
  const active = items[codeQuickState.index];
  if (active && active.scrollIntoView) { try { active.scrollIntoView({ block: 'nearest' }); } catch { /* */ } }
}
function renderCodeQuickList() {
  const list = $('#codeQuickList');
  const foot = $('#codeQuickFoot');
  if (!list) return;
  const st = codeQuickState;
  if (st.loading) {
    list.innerHTML = '<div class="code-quick-empty">Сканирую файлы рабочей папки…</div>';
    if (foot) foot.textContent = '';
    return;
  }
  if (st.error) {
    list.innerHTML = '<div class="code-quick-empty">' + escapeHtml(st.error) + '</div>';
    if (foot) foot.textContent = '';
    return;
  }
  const items = (st.filtered || []).slice(0, 80);
  if (!items.length) {
    list.innerHTML = '<div class="code-quick-empty">' + ((st.files && st.files.length) ? 'Ничего не найдено' : 'В рабочей папке нет текстовых файлов') + '</div>';
    if (foot) foot.textContent = '';
    return;
  }
  list.innerHTML = '';
  items.forEach((rel, idx) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'code-quick-item' + (idx === st.index ? ' active' : '');
    b.dataset.path = rel;
    const slash = rel.lastIndexOf('/');
    const name = slash >= 0 ? rel.slice(slash + 1) : rel;
    const dir = slash >= 0 ? rel.slice(0, slash) : '';
    b.innerHTML =
      `<span class="cq-ic">${icon('code', 12)}</span>` +
      `<span class="cq-text"><span class="cq-name">${escapeHtml(name)}</span>` +
      (dir ? `<span class="cq-dir">${escapeHtml(dir)}</span>` : '') + '</span>' +
      `<span class="cq-lang">${escapeHtml(codeLanguageLabel(codeLanguageForFile(rel)))}</span>`;
    b.addEventListener('mouseenter', () => { if (st.index !== idx) { st.index = idx; updateCodeQuickActive(); } });
    b.addEventListener('click', () => { openCodeQuickFile(rel); });
    list.appendChild(b);
  });
  if (foot) foot.textContent = (st.truncated ? 'Показаны первые ' : 'Найдено: ') + st.filtered.length + (st.truncated ? ' · индекс ограничен' : '') + (st.rootName ? ' · ' + st.rootName : '');
  updateCodeQuickActive();
}
function filterCodeQuickList() {
  const q = String(($('#codeQuickInput') && $('#codeQuickInput').value) || '').trim();
  const files = codeQuickState.files || [];
  if (!q) {
    codeQuickState.filtered = files.slice();
    codeQuickState.index = 0;
    renderCodeQuickList();
    return;
  }
  const scored = [];
  for (const f of files) {
    const s = codeQuickScore(q, f);
    if (s > 0) scored.push([s, f]);
  }
  scored.sort((a, b) => (b[0] - a[0]) || a[1].localeCompare(b[1], 'ru', { numeric: true }));
  codeQuickState.filtered = scored.slice(0, 200).map((x) => x[1]);
  codeQuickState.index = 0;
  renderCodeQuickList();
}
async function openCodeQuickOpen() {
  const overlay = $('#codeQuickOpen');
  if (!overlay) return;
  if (codeQuickState.open) { try { $('#codeQuickInput')?.focus(); } catch { /* */ } return; }
  const tab = getActiveBrowserTab();
  const workspace = (tab && tab.workspace) || browserWorkspaceRoot() || '';
  codeQuickState = { open: true, files: [], filtered: [], index: 0, workspace, loading: true, error: '', truncated: false, rootName: '', seq: codeQuickState.seq + 1 };
  const seq = codeQuickState.seq;
  overlay.classList.remove('hidden');
  const inp = $('#codeQuickInput');
  if (inp) { inp.value = ''; try { inp.focus(); inp.select(); } catch { /* */ } }
  renderCodeQuickList();
  try {
    const rec = await loadCodeQuickFiles(workspace);
    if (seq !== codeQuickState.seq || !codeQuickState.open) return;
    codeQuickState.files = rec.files;
    codeQuickState.truncated = rec.truncated;
    codeQuickState.rootName = rec.rootName;
    codeQuickState.loading = false;
    filterCodeQuickList();
  } catch (e) {
    if (seq !== codeQuickState.seq || !codeQuickState.open) return;
    codeQuickState.loading = false;
    codeQuickState.error = (e && e.message) || String(e);
    renderCodeQuickList();
  }
}
function closeCodeQuickOpen() {
  if (!codeQuickState.open) return;
  codeQuickState.open = false;
  codeQuickState.seq++;
  const overlay = $('#codeQuickOpen');
  if (overlay) overlay.classList.add('hidden');
  try { if (codeEditor && codeEditorTab && activeBrowserTab === codeEditorTab.id) codeEditor.focus(); } catch { /* */ }
}
function openCodeQuickFile(rel) {
  const ws = codeQuickState.workspace;
  closeCodeQuickOpen();
  if (!rel) return;
  openBrowserPanel({ type: 'file', path: String(rel), workspace: ws || '', title: codeFileBaseName(rel) || String(rel) });
}
function openCodeEditorPanel() {
  ensureBrowserPanelOpen();
  const active = getActiveBrowserTab();
  if (active && active.type === 'file' && active.kind === 'code') { activateBrowserTab(active.id); return; }
  const codeTabs = browserTabs.filter((t) => t.type === 'file' && t.kind === 'code');
  if (codeTabs.length) { activateBrowserTab(codeTabs[codeTabs.length - 1].id); return; }
  const ws = browserWorkspaceRoot() || '';
  const tab = makeBrowserTab({ type: 'code', title: 'Редактор кода', workspace: ws });
  browserTabs.push(tab);
  browserTarget = { type: 'code', title: tab.title, workspace: ws };
  activateBrowserTab(tab.id);
  if (!treeState.open) { try { setBrowserTreeOpen(true); } catch { /* */ } }
}

function fillBrowserTab(tab, target) {
  target = target || { type: 'blank' };
  tab.fail = '';
  tab.library = false;
  tab.libTitle = '';
  tab.notes = false;
  tab.books = false;
  if (tab.codeModel || tab.codeModelSub) disposeCodeTabModel(tab);
  tab.codeLoaded = false; tab.codeLoading = false; tab.codeError = ''; tab.codeDirty = false;
  tab.codeSavedText = ''; tab.codeMtime = 0; tab.codeSaving = false; tab.codeLanguage = 'plaintext';
  tab.codeViewState = null; tab.codeWantFocus = false; tab.codeLoadSeq = (tab.codeLoadSeq || 0) + 1;
  if (target.type === 'url') {
    tab.type = 'url';
    tab.kind = 'url';
    tab.url = target.url;
    tab.path = '';
    tab.title = target.title || hostOfUrl(target.url);
    tab.renderable = true;
    tab.showFallback = false;
    tab.mdText = '';
    tab.library = !!target.library;
    tab.libTitle = target.library ? (target.title || 'Библиотека') : '';
    tab.notes = !!target.notes;
    tab.books = !!target.books;
    const frame = createBrowserFrame(tab);
    if (frame.tagName !== 'WEBVIEW') frame.setAttribute('sandbox', (tab.library || tab.notes || tab.books) ? LIBRARY_FRAME_SANDBOX : WEB_FRAME_SANDBOX);
    frame.src = target.url;
  } else if (target.type === 'git') {
    tab.type = 'git';
    tab.kind = 'git';
    tab.url = ''; tab.path = ''; tab.title = 'Git';
    tab.renderable = false;
    tab.showFallback = false;
    if (tab.frame) tab.frame.classList.add('hidden');
  } else if (target.type === 'code') {
    tab.type = 'file';
    tab.kind = 'code';
    tab.path = '';
    tab.workspace = target.workspace || '';
    tab.url = '';
    tab.title = target.title || 'Редактор кода';
    tab.renderable = false;
    tab.showFallback = false;
    if (tab.frame) tab.frame.classList.add('hidden');
    loadCodeTab(tab);
  } else if (target.type === 'file') {
    tab.type = 'file';
    tab.path = target.path;
    tab.workspace = target.workspace || '';
    tab.url = '';
    tab.title = target.title || (target.path || '').split('/').pop() || 'Файл';
    const ext = ((tab.path.split('.').pop() || '')).toLowerCase();
    const htmlFile = isHtmlPreviewFile(tab.path);
    tab.kind = (htmlFile && target.mode === 'editor') ? 'code' : browserFileKind(tab.path);
    tab.renderable = tab.kind !== 'code' && BROWSER_RENDER_EXTS.includes(ext);
    tab.mdSource = false;
    tab.mdText = '';
    tab.mdError = '';
    if (tab.kind === 'code') {
      tab.showFallback = false;
      if (tab.frame) tab.frame.classList.add('hidden');
      loadCodeTab(tab);
    } else if (tab.renderable) {
      tab.showFallback = false;
      const frame = createBrowserFrame(tab);
      frame.classList.remove('hidden');
      frame.src = previewUrlForPath(tab.path, tab.workspace);
    } else {
      tab.showFallback = true;
      const frame = tab.frame;
      if (frame) frame.classList.add('hidden');
      loadFallbackPreview(tab);
    }
  } else {
    tab.type = 'blank';
    tab.kind = 'blank';
    tab.url = ''; tab.path = ''; tab.title = '';
    tab.renderable = false;
    tab.showFallback = false;
  }
}

function makeBrowserTab(target) {
  const tab = {
    id: 'bt' + (++browserTabSeq), type: 'blank', kind: 'blank', url: '', path: '', title: '', workspace: '',
    library: false, libTitle: '', notes: false, books: false,
    frame: null, renderable: false, showFallback: false, fallbackText: '', fallbackLoaded: false, fail: '',
    mdText: '', mdSize: 0, mdTruncated: false, mdLoaded: false, mdLoading: false, mdError: '', mdSource: false, loadSeq: 0,
    codeModel: null, codeModelSub: null, codeLoaded: false, codeLoading: false, codeError: '', codeDirty: false,
    codeSavedText: '', codeMtime: 0, codeSaving: false, codeReloading: false, codeLanguage: 'plaintext',
    codeViewState: null, codeWantFocus: false, codeLoadSeq: 0,
  };
  fillBrowserTab(tab, target || { type: 'blank' });
  return tab;
}

function renderBrowserTabs() {
  const list = $('#browserTabsList');
  if (!list) return;
  list.innerHTML = '';
  for (const tab of browserTabs) {
    const div = document.createElement('div');
    const isCode = tab.type === 'file' && tab.kind === 'code';
    const isHtmlPreview = tab.type === 'file' && isHtmlPreviewFile(tab.path) && tab.kind !== 'code';
    div.className = 'browser-tab' + (tab.id === activeBrowserTab ? ' active' : '') + (isCode && tab.codeDirty ? ' dirty' : '');
    div.title = browserTabTitle(tab);
    const ic = tab.books ? 'book' : tab.notes ? 'fileText' : tab.library ? 'book' : isCode ? 'code' : isHtmlPreview ? 'globe' : tab.type === 'url' ? 'globe' : tab.type === 'file' ? 'fileText' : tab.type === 'git' ? 'branch' : 'plus';
    const tabTitle = tab.type === 'git' ? (tab.title || 'Git') : browserTabTitle(tab);
    div.title = tabTitle + (isCode && tab.codeDirty ? ' • есть несохранённые изменения' : '');
    div.innerHTML =
      `<span class="bt-ic">${icon(ic, 11)}</span>` +
      `<span class="bt-title">${escapeHtml(tabTitle)}</span>` +
      (isCode && tab.codeDirty ? '<span class="bt-dirty" title="Есть несохранённые изменения"></span>' : '') +
      `<button class="bt-close" title="Закрыть вкладку" aria-label="Закрыть вкладку">${icon('xmark', 10, 2.4)}</button>`;
    div.addEventListener('click', (e) => {
      if (e.target.closest('.bt-close')) { e.stopPropagation(); closeBrowserTab(tab.id); return; }
      activateBrowserTab(tab.id);
    });
    list.appendChild(div);
  }
}

function syncBrowserChrome(force = false) {
  const tab = getActiveBrowserTab();
  const addr = $('#browserAddr');
  const title = $('#browserTitle');
  const note = $('#browserNote');
  syncBrowserNavButtons();
  syncHtmlViewBar(tab);
  if (!tab) { title.textContent = 'Браузер'; addr.value = ''; note.classList.add('hidden'); updateBrowserToolButtons(); return; }
  const isCodeTab = tab.type === 'file' && tab.kind === 'code';
  title.textContent = (tab.type === 'git' ? (tab.title || 'Git') : browserTabTitle(tab)) + (isCodeTab && tab.codeDirty ? ' •' : '');
  addr.placeholder = tab.books ? 'Книги INFINITY-AGENT · введи адрес сайта, чтобы открыть сайт…'
    : tab.notes ? 'Заметки INFINITY-AGENT · введи адрес сайта, чтобы открыть сайт…'
    : tab.library ? 'Читатель библиотеки · введи адрес сайта, чтобы открыть сайт…'
    : tab.type === 'git' ? 'Git-обзор · введи адрес сайта, чтобы открыть сайт…'
    : isCodeTab ? 'Редактор кода · введи адрес сайта, чтобы открыть сайт…'
    : (tab.type === 'file' ? 'Путь к файлу' : 'Введи адрес сайта…');
  if (force || document.activeElement !== addr) {
    addr.value = tab.books ? 'Книги · INFINITY-AGENT'
      : tab.notes ? 'Заметки · INFINITY-AGENT'
      : tab.library ? 'Библиотека · ' + (tab.libTitle || 'файл')
      : tab.type === 'url' ? (tab.url || '') : (tab.type === 'file' ? (tab.path || '') : '');
  }
  if (tab.fail) {
    note.textContent = 'Не удалось загрузить: ' + tab.fail + ' — открой вне панели ↗';
    note.classList.remove('hidden');
  } else if (IS_ELECTRON || tab.type === 'file' || tab.type === 'git' || tab.library || tab.notes || tab.books) {
    note.classList.add('hidden');
  } else {
    note.textContent = BROWSER_NOTE_DEFAULT;
    note.classList.remove('hidden');
  }
  updateBrowserToolButtons();
}

function activateBrowserTab(id, opts = {}) {
  const tab = browserTabs.find((t) => t.id === id);
  if (!tab) { activeBrowserTab = null; return; }
  if (codeDiffTab && codeDiffTab.id !== id) hideCodeDiff();
  activeBrowserTab = id;
  const showBlank = tab.type === 'blank';
  const showGit = tab.type === 'git';
  const showCode = tab.type === 'file' && tab.kind === 'code';
  const showMd = tab.type === 'file' && tab.kind === 'md';
  const showFallback = tab.type === 'file' && tab.kind !== 'md' && tab.kind !== 'code' && !!tab.showFallback;
  const showFrame = !showBlank && !showGit && !showMd && !showCode && !showFallback;
  for (const t of browserTabs) {
    if (!t.frame) continue;
    t.frame.classList.remove('session-hidden');
    t.frame.classList.toggle('hidden', !(t.id === id && showFrame));
  }
  const blank = $('#browserBlank');
  const file = $('#browserFile');
  const md = $('#browserMd');
  const git = $('#browserGit');
  const codeView = $('#browserCode');
  if (blank) blank.classList.toggle('hidden', !showBlank);
  if (file) file.classList.toggle('hidden', !showFallback);
  if (md) md.classList.toggle('hidden', !showMd);
  if (git) git.classList.toggle('hidden', !showGit);
  if (codeView) codeView.classList.toggle('hidden', !showCode);
  if (!showCode) saveCodeEditorViewState();
  if (showBlank) { if (!opts.noFocus) $('#browserAddr')?.focus({ preventScroll: true }); }
  else if (showCode) { tab.codeWantFocus = !opts.noFocus; showCodeTab(tab, { noFocus: !!opts.noFocus }); updateCodeStatus(); }
  else if (showMd) renderBrowserMarkdown(tab);
  else if (showGit) openGitPanelForTab(tab);
  else if (showFallback) {
    $('#browserFileText').textContent = tab.fallbackText || 'Загрузка…';
    if (!tab.fallbackLoaded) loadFallbackPreview(tab);
  } else if (!tab.frame && tab.type === 'url' && tab.url) {
    const frame = createBrowserFrame(tab);
    frame.src = tab.url;
    frame.classList.remove('hidden');
  } else if (!tab.frame && tab.type === 'file' && tab.renderable) {
    const frame = createBrowserFrame(tab);
    frame.src = previewUrlForPath(tab.path, tab.workspace);
    frame.classList.remove('hidden');
  }
  syncBrowserNavButtons();
  syncBrowserChrome(true);
  syncHtmlViewBar(tab);
  renderBrowserTabs();
  if (!showGit) stopGitRefresh();
  persistCurrentBrowserSession();
}

function ensureBrowserPanelOpen() {
  // если dock-панель свёрнута в полоску — разворачиваем, чтобы у браузера была нормальная высота
  if (DOCK_MODE && document.body.classList.contains('dock-collapsed')) setDockCollapsed(false);
  const dock = $('#browserDock');
  const wasVisible = dock.classList.contains('open') && !browserMinimized;
  const wasMinimized = browserMinimized;
  const reopenMax = wasMinimized && browserMaxBeforeMinimize;
  browserMinimized = false;
  browserMaxBeforeMinimize = false;
  dock.classList.remove('minimized');
  dock.removeAttribute('aria-hidden');
  try { dock.inert = false; } catch { /* */ }
  document.body.classList.remove('browser-minimized');
  dock.classList.add('open');
  document.body.classList.add('dock-browser');
  applyBrowserWidth();
  syncBrowserTopButton();
  if (!wasVisible && DOCK_MODE && IS_ELECTRON && window.ferstAPI && window.ferstAPI.expandBrowser) window.ferstAPI.expandBrowser(true); // окно расширяется, панель выдвигается наружу
  if (reopenMax) toggleBrowserMax(true);
  persistCurrentBrowserSession();
}

/* ---------- Ширина встроенной панели браузера (тянем за левую грань) ---------- */
const BROWSER_W_KEY = 'ferst.browserWidth.v1';
const BROWSER_W_DEFAULT = 420;
const BROWSER_W_MIN = 300;
const BROWSER_W_MAIN_MIN = 320;
const BROWSER_W_CAP = 1280;
let browserPrefWidth = BROWSER_W_DEFAULT;
let browserResizeInited = false;

function browserSidebarFlowWidth() {
  if (document.body.classList.contains('browser-max')) return 0;
  const sb = $('#sidebar');
  if (!sb) return 0;
  const cs = getComputedStyle(sb);
  if (cs.display === 'none' || cs.position === 'fixed') return 0;
  const r = sb.getBoundingClientRect();
  return r.width > 0 ? r.width : 0;
}
function browserResizeMaxWidth() {
  const app = document.querySelector('.app');
  const rect = app ? app.getBoundingClientRect() : null;
  const appW = Math.max(360, (rect && rect.width) || window.innerWidth || 1280);
  const avail = appW - browserSidebarFlowWidth() - BROWSER_W_MAIN_MIN;
  return Math.max(BROWSER_W_MIN, Math.min(BROWSER_W_CAP, Math.floor(avail)));
}
function clampBrowserWidth(w) {
  const n = Number(w);
  const v = Number.isFinite(n) ? n : BROWSER_W_DEFAULT;
  return Math.max(BROWSER_W_MIN, Math.min(browserResizeMaxWidth(), Math.round(v)));
}
function applyBrowserWidth(preferred) {
  if (preferred !== undefined && Number.isFinite(Number(preferred)) && Number(preferred) > 0) {
    browserPrefWidth = Math.max(BROWSER_W_MIN, Math.min(BROWSER_W_CAP, Math.round(Number(preferred))));
  }
  const w = clampBrowserWidth(browserPrefWidth);
  document.documentElement.style.setProperty('--browser-w', w + 'px');
  return w;
}
function saveBrowserWidth() {
  try { localStorage.setItem(BROWSER_W_KEY, String(browserPrefWidth)); } catch { /* */ }
}
function initBrowserResize() {
  if (browserResizeInited) return;
  browserResizeInited = true;
  try {
    const saved = Number(localStorage.getItem(BROWSER_W_KEY));
    if (Number.isFinite(saved) && saved >= BROWSER_W_MIN && saved <= BROWSER_W_CAP) browserPrefWidth = Math.round(saved);
  } catch { /* */ }
  applyBrowserWidth();
  const handle = $('#browserResize');
  const dock = $('#browserDock');
  if (!handle || !dock) return;
  const canResize = () => dock.classList.contains('open')
    && !document.body.classList.contains('browser-max')
    && (!DOCK_MODE || document.body.classList.contains('app-fullscreen'));
  const setLive = (w) => {
    const clamped = clampBrowserWidth(w);
    browserPrefWidth = clamped;
    document.documentElement.style.setProperty('--browser-w', clamped + 'px');
    return clamped;
  };
  handle.addEventListener('pointerdown', (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    if (!canResize()) return;
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startW = dock.getBoundingClientRect().width;
    let pendingW = startW;
    let latestW = startW;
    let raf = 0;
    document.body.classList.add('browser-resizing');
    try { handle.setPointerCapture(e.pointerId); } catch { /* */ }
    const onMove = (ev) => {
      // Панель прижата к правому краю: движение влево увеличивает её ширину.
      pendingW = startW - (ev.clientX - startX);
      if (!raf) raf = requestAnimationFrame(() => { raf = 0; latestW = setLive(pendingW); });
    };
    const onUp = (ev) => {
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onUp);
      handle.removeEventListener('pointercancel', onUp);
      if (raf) { cancelAnimationFrame(raf); raf = 0; latestW = setLive(pendingW); }
      document.body.classList.remove('browser-resizing');
      try { handle.releasePointerCapture(ev.pointerId); } catch { /* */ }
      setLive(latestW);
      saveBrowserWidth();
    };
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onUp);
    handle.addEventListener('pointercancel', onUp);
  });
  handle.addEventListener('dblclick', (e) => {
    if (!canResize()) return;
    e.preventDefault();
    setLive(BROWSER_W_DEFAULT);
    saveBrowserWidth();
  });
  handle.addEventListener('keydown', (e) => {
    if (!canResize()) return;
    const dockW = dock.getBoundingClientRect().width || browserPrefWidth;
    let next = null;
    if (e.key === 'ArrowLeft') next = dockW + (e.shiftKey ? 64 : 24);
    else if (e.key === 'ArrowRight') next = dockW - (e.shiftKey ? 64 : 24);
    else if (e.key === 'Home') next = BROWSER_W_DEFAULT;
    if (next === null) return;
    e.preventDefault();
    setLive(next);
    saveBrowserWidth();
  });
  window.addEventListener('resize', () => { if (dock.classList.contains('open')) applyBrowserWidth(); });
}

/** Подсветка кнопки «Браузер» в верхней панели. */
function syncBrowserTopButton() {
  const btn = $('#btnBrowserTop');
  if (!btn) return;
  const dock = $('#browserDock');
  const open = !!(dock && dock.classList.contains('open'));
  const visible = open && !browserMinimized;
  btn.classList.toggle('active', visible);
  btn.setAttribute('aria-pressed', visible ? 'true' : 'false');
  btn.title = !open ? 'Браузер агента' : (browserMinimized ? 'Показать браузер агента (страницы продолжают работать)' : 'Свернуть браузер агента');
}

/** Свернуть панель браузера, не закрывая вкладки: страницы (и музыка) продолжают работать. */
function minimizeBrowserPanel() {
  const dock = $('#browserDock');
  if (!dock || !dock.classList.contains('open') || browserMinimized) return;
  browserMinimized = true;
  if (document.body.classList.contains('browser-max')) {
    browserMaxBeforeMinimize = true;
    toggleBrowserMax(false);
  }
  dock.classList.add('minimized');
  document.body.classList.add('browser-minimized');
  document.body.classList.remove('dock-browser');
  try { dock.inert = true; } catch { /* */ }
  dock.setAttribute('aria-hidden', 'true');
  syncBrowserTopButton();
  if (DOCK_MODE && IS_ELECTRON && window.ferstAPI && window.ferstAPI.expandBrowser) window.ferstAPI.expandBrowser(false);
  persistCurrentBrowserSession();
}

/** Показать свёрнутую панель браузера с теми же вкладками (или открыть новую, если вкладок нет). */
function restoreBrowserPanel() {
  const dock = $('#browserDock');
  if (!dock || !dock.classList.contains('open')) {
    openBrowserPanel(browserTarget && browserTarget.type !== 'blank' ? browserTarget : { type: 'blank' });
    return;
  }
  ensureBrowserPanelOpen();
}

/** Открыть/свернуть/показать панель браузера агента кнопкой в верхней панели и dock-иконкой. */
function browserTogglePanel() {
  const dock = $('#browserDock');
  if (dock && dock.classList.contains('open')) {
    if (browserMinimized) restoreBrowserPanel();
    else minimizeBrowserPanel();
    return;
  }
  openBrowserPanel(browserTarget && browserTarget.type !== 'blank' ? browserTarget : { type: 'blank' });
}

function browserManualBack() {
  const tab = getActiveBrowserTab();
  if (!tab || (tab.type !== 'url' && !(tab.type === 'file' && tab.kind !== 'md' && !tab.showFallback)) || !tab.frame) return;
  try {
    if (tab.frame.tagName === 'WEBVIEW') tab.frame.goBack();
    else tab.frame.contentWindow.history.back();
  } catch {
    toast('Кнопка «Назад» для внешней страницы доступна в Electron-приложении', true);
  }
}

function browserManualForward() {
  const tab = getActiveBrowserTab();
  if (!tab || (tab.type !== 'url' && !(tab.type === 'file' && tab.kind !== 'md' && !tab.showFallback)) || !tab.frame) return;
  try {
    if (tab.frame.tagName === 'WEBVIEW') tab.frame.goForward();
    else tab.frame.contentWindow.history.forward();
  } catch {
    toast('Кнопка «Вперёд» для внешней страницы доступна в Electron-приложении', true);
  }
}

function browserManualReload() {
  const tab = getActiveBrowserTab();
  if (!tab || tab.type === 'blank') return;
  if (tab.type === 'git') { loadGitOverview(true, true); return; }
  if (tab.type === 'file' && tab.kind === 'md') { tab.mdLoaded = false; loadMarkdownTab(tab); return; }
  if (tab.type === 'file' && tab.showFallback) { tab.fallbackLoaded = false; tab.fallbackText = 'Загрузка…'; loadFallbackPreview(tab); return; }
  tab.fail = '';
  try {
    if (tab.frame && tab.frame.tagName === 'WEBVIEW') {
      tab.frame.reload();
    } else if (tab.frame) {
      const target = tab.type === 'url' ? tab.url : previewUrlForPath(tab.path, tab.workspace || '');
      if (target) tab.frame.src = target;
      else activateBrowserTab(tab.id);
    } else {
      activateBrowserTab(tab.id);
    }
  } catch { /* */ }
  syncBrowserChrome(true);
}

function syncBrowserNavButtons() {
  const tab = getActiveBrowserTab();
  const none = !tab || tab.type === 'blank' || tab.type === 'git';
  const noHistory = none || (tab.type === 'file' && (tab.kind === 'md' || tab.kind === 'code'));
  for (const id of ['#btnBrowserBack', '#btnBrowserFwd', '#btnBrowserReload']) {
    const b = $(id);
    if (b) b.disabled = id === '#btnBrowserReload' ? none : noHistory;
  }
}

/** Нормализация адреса, введённого пользователем. */
function normalizeBrowserUrl(input) {
  let u = String(input || '').trim();
  if (!u) return '';
  if (/^(https?|file):\/\//i.test(u) || u === 'about:blank') return u;
  const local = /^(localhost|127\.0\.0\.1|192\.168\.|10\.|0\.0\.0\.0)/i.test(u);
  if (/^[a-z0-9.-]+\.[a-z]{2,}(:\d+)?([/?#].*)?$/i.test(u) || /^localhost(:\d+)?([/?#].*)?$/i.test(u) || /^\d+\.\d+\.\d+\.\d+(:\d+)?([/?#].*)?$/.test(u)) {
    return (local ? 'http://' : 'https://') + u;
  }
  const search = encodeURIComponent(u);
  return `https://www.google.com/search?q=${search}`;
}

/** Перейти по адресу в активной вкладке просмотрщика (кнопка «Перейти» или Enter). */
function navigateBrowser(raw) {
  const url = normalizeBrowserUrl(raw);
  if (!url) { toast('Введи адрес сайта', true); return; }
  ensureBrowserPanelOpen();
  const isSameModule = (u, p) => { try { const x = new URL(u, location.href); return x.origin === location.origin && (x.pathname === p || x.pathname === p + '/'); } catch { return false; } };
  const wantsBooks = isSameModule(url, '/books');
  const wantsNotes = (() => {
    try {
      const x = new URL(url, location.href);
      if (x.origin !== location.origin) return false;
      return ['/notes', '/notes/', '/notes/edit', '/notes/custom', '/notes/custom/', '/workspace', '/workspace/'].includes(x.pathname);
    } catch { return false; }
  })();
  let tab = getActiveBrowserTab();
  if (!tab || tab.type === 'git') {
    tab = makeBrowserTab({ type: 'url', url, title: wantsBooks ? 'Книги' : wantsNotes ? 'Заметки' : hostOfUrl(url), books: wantsBooks, notes: wantsNotes });
    browserTabs.push(tab);
    browserTarget = { type: 'url', url, title: tab.title };
    activateBrowserTab(tab.id);
    return;
  }
  tab.type = 'url';
  tab.kind = 'url';
  tab.url = url;
  tab.path = '';
  tab.title = wantsBooks ? 'Книги' : wantsNotes ? 'Заметки' : hostOfUrl(url);
  tab.library = false;
  tab.libTitle = '';
  tab.notes = wantsNotes;
  tab.books = wantsBooks;
  if (tab.frame && tab.frame.tagName !== 'WEBVIEW') tab.frame.setAttribute('sandbox', (tab.notes || tab.books) ? LIBRARY_FRAME_SANDBOX : WEB_FRAME_SANDBOX);
  tab.renderable = true;
  tab.showFallback = false;
  tab.fail = '';
  stopGitRefresh();
  const frame = createBrowserFrame(tab);
  frame.src = url;
  browserTarget = { type: 'url', url, title: tab.title };
  activateBrowserTab(tab.id);
}

/** Открыть панель браузера: по цели от агента или пустую (кнопка/вкладка «+»). */
function openBrowserPanel(target) {
  target = target || { type: 'blank' };
  ensureBrowserPanelOpen();
  // Страницы и файлы открываем в обычной dock-панели рядом с чатом, без принудительного
  // разворота на весь экран — пользователь может развернуть вручную кнопкой в шапке / двойным кликом / Esc.
  browserTarget = target;
  if (target.type === 'url' || target.type === 'file' || target.type === 'code') {
    // Одинаковый относительный путь в разных рабочих папках — это разные файлы
    const normWs = (w) => String(w || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const existing = browserTabs.find((t) => {
      if (target.type === 'url') return t.type === 'url' && t.url === target.url;
      if (target.type === 'code') return t.type === 'file' && t.kind === 'code' && !t.path;
      return t.type === 'file' && t.path === target.path && normWs(t.workspace) === normWs(target.workspace);
    });
    if (existing) {
      // HTML-вкладка одна на файл: открытие по умолчанию показывает её в браузере, mode:'editor' — в редакторе.
      if (target.type === 'file' && existing.type === 'file' && isHtmlPreviewFile(existing.path)) {
        applyHtmlFileTabView(existing, target.mode === 'editor' ? 'editor' : 'browser');
      }
      activateBrowserTab(existing.id);
      return;
    }
    const active = getActiveBrowserTab();
    if (active && active.type === 'blank') {
      fillBrowserTab(active, target);
      activateBrowserTab(active.id);
      return;
    }
    const tab = makeBrowserTab(target);
    browserTabs.push(tab);
    activateBrowserTab(tab.id);
  } else {
    if (!browserTabs.length) {
      const tab = makeBrowserTab({ type: 'blank' });
      browserTabs.push(tab);
      activateBrowserTab(tab.id);
    } else {
      const active = getActiveBrowserTab() || browserTabs[0];
      activateBrowserTab(active.id);
    }
  }
}

/** Открыть локальный файл (страницу, .md и т. п.) во встроенной панели браузера. */
function openLocalFileInBrowser(rawInput) {
  let raw = String(rawInput == null ? '' : rawInput).trim();
  if (!raw) { toast('Не указан файл', true); return; }
  raw = raw.replace(/^file:\/{2,3}/i, '');
  try { raw = decodeURIComponent(raw); } catch { /* оставляем как есть */ }
  raw = raw.split(/[?#]/)[0].replace(/\\/g, '/');
  if (/^\/[A-Za-z]:\//.test(raw)) raw = raw.slice(1);
  while (raw.startsWith('./')) raw = raw.slice(2);
  const defWs = state.status?.settings?.workspace || '';
  const appRoot = state.status?.settings?.appRoot || '';
  const sessionWs = state.sessionWorkspace || '';
  const normBase = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const rawNoLead = raw.replace(/^\/+/, '');
  const isAbs = /^[A-Za-z]:\//.test(raw) || raw.startsWith('/');
  let workspace = sessionWs || '';
  let rel = rawNoLead;
  if (isAbs) {
    const rawNorm = rawNoLead.toLowerCase();
    let found = null;
    for (const b of [sessionWs, defWs, appRoot]) {
      if (!b) continue;
      const bn = normBase(b);
      if (rawNorm === bn || rawNorm.startsWith(bn + '/')) {
        found = { ws: b, rel: rawNorm === bn ? '' : rawNoLead.slice(bn.length + 1) };
        break;
      }
    }
    if (!found) {
      toast('Файл вне рабочей папки — открой его через агента или укажи путь внутри рабочей папки', true);
      return;
    }
    workspace = found.ws || '';
    rel = found.rel;
  }
  const segs = [];
  for (const seg of rel.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') { segs.pop(); continue; }
    segs.push(seg);
  }
  rel = segs.join('/');
  if (!rel) { toast('Не указан файл', true); return; }
  const baseName = rel.split('/').pop() || rel;
  let title = baseName;
  try { title = decodeURIComponent(baseName); } catch { /* как есть */ }
  if (DOCK_MODE && document.body.classList.contains('dock-collapsed')) setDockCollapsed(false);
  openBrowserPanel({ type: 'file', path: rel, workspace: workspace || '', title });
  toast((browserFileKind(rel) === 'code' ? 'Открываю в редакторе кода: ' : 'Открываю во встроенном браузере: ') + title);
}

function newBrowserTab() {
  ensureBrowserPanelOpen();
  const tab = makeBrowserTab({ type: 'blank' });
  browserTabs.push(tab);
  activateBrowserTab(tab.id);
}

function closeBrowserTab(id) {
  const i = browserTabs.findIndex((t) => t.id === id);
  if (i < 0) return;
  const [tab] = browserTabs.splice(i, 1);
  tab.mdText = ''; // освобождаем память markdown-просмотра
  tab.fallbackText = '';
  if (tab.frame) {
    try {
      if (tab.frame.tagName !== 'WEBVIEW') tab.frame.src = 'about:blank';
      tab.frame.remove();
    } catch { /* */ }
    tab.frame = null;
  }
  if (!browserTabs.some((t) => t.type === 'git')) stopGitRefresh();
  if (activeBrowserTab === id || !getActiveBrowserTab()) {
    const next = browserTabs[i] || browserTabs[i - 1] || browserTabs[0];
    if (next) activateBrowserTab(next.id);
    else { activeBrowserTab = null; closeBrowserPanel(); }
  } else {
    renderBrowserTabs();
    persistCurrentBrowserSession();
  }
}

function closeBrowserPanel() {
  for (const tab of browserTabs) {
    releaseBrowserTabResources(tab);
  }
  browserTabs.length = 0;
  activeBrowserTab = null;
  browserMinimized = false;
  browserMaxBeforeMinimize = false;
  stopGitRefresh();
  closeBrowserTree(true);
  const dock = $('#browserDock');
  dock.classList.remove('open', 'minimized');
  dock.removeAttribute('aria-hidden');
  try { dock.inert = false; } catch { /* */ }
  document.body.classList.remove('browser-minimized');
  document.body.classList.remove('dock-browser');
  syncBrowserTopButton();
  if (document.body.classList.contains('browser-max')) {
    document.body.classList.remove('browser-max');
    if (DOCK_MODE && IS_ELECTRON && window.ferstAPI.browserMaximize) window.ferstAPI.browserMaximize(false);
  }
  if (DOCK_MODE && IS_ELECTRON) window.ferstAPI.expandBrowser(false); // окно сузится обратно после анимации
  $('#browserFile').classList.add('hidden');
  $('#browserBlank').classList.add('hidden');
  $('#browserMd').classList.add('hidden');
  $('#browserGit').classList.add('hidden');
  $('#browserCode')?.classList.add('hidden');
  $('#browserNote').classList.add('hidden');
  $('#browserFileText').textContent = '';
  $('#browserMdBody').innerHTML = '';
  $('#browserMdSource').textContent = '';
  $('#browserGit').querySelectorAll('#gitTop,#gitBranches,#gitChanges,#gitCommits,#gitDetail').forEach((el) => { el.innerHTML = ''; });
  gitUiState.data = null; gitUiState.detail = null; gitUiState.selectedKey = ''; gitUiState.selectedSha = ''; gitUiState.branchFilter = '';
  resetBrowserGitUi();
  renderBrowserTabs();
  const bucket = getBrowserBucket(browserSessionKey);
  bucket.tabs = browserTabs;
  bucket.activeTab = null;
  bucket.open = false;
  bucket.minimized = false;
  bucket.maxBeforeMinimize = false;
  bucket.max = false;
  bucket.target = browserTarget && typeof browserTarget === 'object' ? { ...browserTarget } : null;
  bucket.updatedAt = Date.now();
  persistCurrentBrowserSession();
}

/* ---------- Дерево файлов рабочей папки (ленивое, с очисткой памяти) ---------- */
const treeState = { open: false, root: '', rootName: '', dirs: new Map(), order: [], expanded: new Set(), selected: '', loading: new Set(), error: '' };
const TREE_CACHE_LIMIT = 24;

function updateBrowserToolButtons() {
  const treeBtn = $('#btnBrowserTree');
  if (treeBtn) { treeBtn.classList.toggle('active', !!treeState.open); treeBtn.title = treeState.open ? 'Скрыть дерево файлов' : 'Дерево папок и файлов'; }
  const notesBtn = $('#btnBrowserNotes');
  if (notesBtn) {
    const act = getActiveBrowserTab();
    notesBtn.classList.toggle('active', !!(act && act.notes));
    notesBtn.title = act && act.notes ? 'Заметки INFINITY-AGENT (открыты)' : 'Заметки — встроенный редактор';
  }
  const booksBtn = $('#btnBrowserBooks');
  if (booksBtn) {
    const act = getActiveBrowserTab();
    booksBtn.classList.toggle('active', !!(act && act.books));
    booksBtn.title = act && act.books ? 'Книги INFINITY-AGENT (открыты)' : 'Книги — встроенная читалка';
  }
  const gitBtn = $('#btnBrowserGit');
  if (gitBtn) { const active = getActiveBrowserTab(); gitBtn.classList.toggle('active', !!(active && active.type === 'git')); }
  const codeBtn = $('#btnBrowserCode');
  if (codeBtn) {
    const act = getActiveBrowserTab();
    const on = !!(act && act.type === 'file' && act.kind === 'code');
    codeBtn.classList.toggle('active', on);
    codeBtn.title = on ? 'Редактор кода (открыт)' : 'Редактор кода (Monaco)';
  }
}

function treeCacheDir(rel, data) {
  treeState.dirs.set(rel, data);
  if (treeState.order.includes(rel)) treeState.order = treeState.order.filter((x) => x !== rel);
  treeState.order.push(rel);
  while (treeState.order.length > TREE_CACHE_LIMIT) {
    const idx = treeState.order.findIndex((k) => k !== '' && !treeState.expanded.has(k));
    if (idx < 0) break;
    const [drop] = treeState.order.splice(idx, 1);
    treeState.dirs.delete(drop);
  }
}

async function fetchTreeDir(rel) {
  const ws = treeState.root || browserWorkspaceRoot();
  const r = await fetch('/api/fs/tree?path=' + encodeURIComponent(rel || '') + (ws ? '&ws=' + encodeURIComponent(ws) : ''));
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.ok) throw new Error(j.error || 'Не удалось прочитать папку');
  return j;
}

function makeTreeRow(entry, dirPath, depth) {
  const rel = dirPath ? dirPath + '/' + entry.name : entry.name;
  const isDir = entry.type === 'dir';
  const row = document.createElement('div');
  row.className = 'btr-row' + (isDir ? ' is-dir' : '') + (entry.ext === 'md' || MD_PREVIEW_EXTS.has(entry.ext) ? ' ext-md' : '') + (treeState.selected === rel ? ' active' : '');
  row.dataset.path = rel;
  row.dataset.dir = isDir ? '1' : '0';
  row.dataset.name = entry.name;
  row.dataset.depth = String(depth);
  row.style.paddingLeft = (depth * 13 + 3) + 'px';
  row.title = rel + '\nПеретащи в чат или в поле ввода — вставится полный путь';
  row.draggable = true;
  row.innerHTML =
    `<span class="btr-chev">${isDir ? icon('chevron', 11, 2.2) : ''}</span>` +
    `<span class="btr-ic">${icon(isDir ? 'folder' : 'fileText', 13, 1.8)}</span>` +
    `<span class="btr-name">${escapeHtml(entry.name)}</span>`;
  return row;
}

function fillTreeChildren(container, entries, dirPath, depth) {
  const frag = document.createDocumentFragment();
  if (!entries.length) {
    const empty = document.createElement('div');
    empty.className = 'btr-empty';
    empty.textContent = 'пусто';
    frag.appendChild(empty);
  }
  for (const e of entries) {
    const row = makeTreeRow(e, dirPath, depth);
    frag.appendChild(row);
    if (e.type === 'dir') {
      const child = document.createElement('div');
      child.className = 'btr-children';
      child.dataset.dir = dirPath ? dirPath + '/' + e.name : e.name;
      row.after(child);
      frag.appendChild(child);
    }
  }
  container.appendChild(frag);
}

async function loadTreeRoot(force = false) {
  const body = $('#browserTreeBody');
  if (!body) return;
  if (treeState.root && !force && treeState.dirs.has('')) { renderTreeRoot(); return; }
  treeState.root = '';
  treeState.dirs.clear();
  treeState.order = [];
  treeState.expanded.clear();
  treeState.selected = '';
  treeState.loading.clear();
  body.innerHTML = '<div class="btr-loading">Загрузка папки…</div>';
  try {
    const j = await fetchTreeDir('');
    treeState.root = j.root || browserWorkspaceRoot();
    treeState.rootName = j.rootName || '';
    treeCacheDir('', j);
    renderTreeRoot();
  } catch (e) {
    body.innerHTML = `<div class="btr-error">${escapeHtml(e.message || 'Не удалось открыть папку')}</div>`;
  }
}

function renderTreeRoot() {
  const body = $('#browserTreeBody');
  const rootLabel = $('#browserTreeRoot');
  if (rootLabel) { rootLabel.textContent = treeState.rootName || 'Файлы'; rootLabel.title = treeState.root || ''; }
  if (!body) return;
  const data = treeState.dirs.get('');
  body.innerHTML = '';
  if (!data) return;
  const wrap = document.createElement('div');
  wrap.className = 'btr-list';
  fillTreeChildren(wrap, data.entries || [], '', 0);
  body.appendChild(wrap);
  if (data.truncated) { const n = document.createElement('div'); n.className = 'btr-note'; n.textContent = 'Показаны первые 400 файлов — уточни папку.'; body.appendChild(n); }
  if (data.skippedDirs) { const n = document.createElement('div'); n.className = 'btr-note'; n.textContent = `Скрыто служебных папок: ${data.skippedDirs} (node_modules, .git и т. п.)`; body.appendChild(n); }
}

async function toggleTreeNode(row) {
  const path = row.dataset.path;
  const child = row.nextElementSibling && row.nextElementSibling.classList.contains('btr-children') ? row.nextElementSibling : null;
  if (!child) return;
  if (treeState.expanded.has(path)) {
    treeState.expanded.delete(path);
    row.classList.remove('open');
    child.classList.remove('open');
    child.innerHTML = '';
    child.dataset.loaded = '';
    return;
  }
  treeState.expanded.add(path);
  row.classList.add('open');
  child.classList.add('open');
  if (child.dataset.loaded === '1') return;
  child.innerHTML = '<div class="btr-loading">Загрузка…</div>';
  try {
    let data = treeState.dirs.get(path);
    if (!data) { data = await fetchTreeDir(path); treeCacheDir(path, data); }
    if (!treeState.expanded.has(path)) return;
    child.innerHTML = '';
    const depth = (Number(row.dataset.depth) || 0) + 1;
    fillTreeChildren(child, data.entries || [], path, depth);
    if (data.truncated) { const n = document.createElement('div'); n.className = 'btr-note'; n.textContent = 'Показаны первые 400 файлов.'; child.appendChild(n); }
    child.dataset.loaded = '1';
  } catch (e) {
    child.innerHTML = `<div class="btr-error">${escapeHtml(e.message || 'Ошибка папки')}</div>`;
  }
}

function setBrowserTreeOpen(on) {
  const want = !!on;
  treeState.open = want;
  const body = $('#browserBody');
  const tree = $('#browserTree');
  if (body) body.classList.toggle('tree-open', want);
  if (tree) tree.classList.toggle('hidden', !want);
  updateBrowserToolButtons();
  if (want) loadTreeRoot(false);
  else {
    treeState.dirs.clear(); treeState.order = []; treeState.expanded.clear(); treeState.selected = ''; treeState.loading.clear(); treeState.root = '';
    const b = $('#browserTreeBody'); if (b) b.innerHTML = '';
  }
}

function closeBrowserTree(silent = false) {
  if (silent) {
    treeState.open = false;
    treeState.dirs.clear(); treeState.order = []; treeState.expanded.clear(); treeState.selected = ''; treeState.root = '';
    const body = $('#browserBody'); if (body) body.classList.remove('tree-open');
    const tree = $('#browserTree'); if (tree) tree.classList.add('hidden');
    const b = $('#browserTreeBody'); if (b) b.innerHTML = '';
    updateBrowserToolButtons();
  } else setBrowserTreeOpen(false);
}

function initBrowserTreeEvents() {
  const body = $('#browserTreeBody');
  if (body) body.addEventListener('click', (e) => {
    const row = e.target.closest('.btr-row');
    if (!row) return;
    const path = row.dataset.path || '';
    if (row.dataset.dir === '1') { toggleTreeNode(row); return; }
    treeState.selected = path;
    body.querySelectorAll('.btr-row.active').forEach((r) => r.classList.remove('active'));
    row.classList.add('active');
    const ws = treeState.root || browserWorkspaceRoot();
    openBrowserPanel({ type: 'file', path, workspace: ws, title: row.dataset.name || path.split('/').pop() || 'Файл' });
  });
  if (body) {
    body.addEventListener('dragstart', (e) => {
      const row = e.target && e.target.closest ? e.target.closest('.btr-row') : null;
      if (!row) return;
      const rel = row.dataset.path || '';
      const payload = {
        abs: treeAbsPathFor(rel), rel,
        name: row.dataset.name || rel.split('/').pop() || rel,
        type: row.dataset.dir === '1' ? 'dir' : 'file',
        workspace: treeState.root || browserWorkspaceRoot(),
      };
      window.__ferstTreeDrag = payload;
      try {
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'copy';
          e.dataTransfer.setData('application/x-ferst-path', JSON.stringify(payload));
          e.dataTransfer.setData('text/plain', payload.abs);
        }
      } catch { /* */ }
      row.classList.add('dragging');
    });
    body.addEventListener('dragend', (e) => {
      const row = e.target && e.target.closest ? e.target.closest('.btr-row') : null;
      if (row) row.classList.remove('dragging');
      window.__ferstTreeDrag = null;
      clearPathDropUi();
    });
  }
}

/* ---------- Перетаскивание файлов/папок из дерева в чат: вставка полного пути в сообщение ---------- */
function treeAbsPathFor(rel) {
  const root = String(treeState.root || browserWorkspaceRoot() || '').replace(/[\\/]+$/, '');
  const r = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!root) return r;
  const sep = (root.includes('\\') || /^[A-Za-z]:/.test(root)) ? '\\' : '/';
  return root + (r ? sep + r.split('/').join(sep) : '');
}

function formatPathForMessage(abs) {
  const p = String(abs || '').trim();
  if (!p) return '';
  return /\s/.test(p) ? '"' + p + '"' : p;
}

function pathDropPayloadFromEvent(e) {
  try {
    const raw = e && e.dataTransfer ? e.dataTransfer.getData('application/x-ferst-path') : '';
    if (raw) { const p = JSON.parse(raw); if (p && p.abs) return p; }
  } catch { /* */ }
  return window.__ferstTreeDrag && window.__ferstTreeDrag.abs ? window.__ferstTreeDrag : null;
}

function isTreePathDrag(e) {
  if (window.__ferstTreeDrag && window.__ferstTreeDrag.abs) return true;
  try {
    const types = e && e.dataTransfer && e.dataTransfer.types ? Array.from(e.dataTransfer.types) : [];
    return types.includes('application/x-ferst-path');
  } catch { return false; }
}

function clearPathDropUi() {
  const main = document.querySelector('.main');
  if (main) main.classList.remove('path-drop-active');
  const hint = $('#pathDropHint');
  if (hint) hint.classList.add('hidden');
  document.querySelectorAll('.btr-row.dragging').forEach((r) => r.classList.remove('dragging'));
}

function showPathDropUi(payload) {
  const main = document.querySelector('.main');
  if (main) main.classList.add('path-drop-active');
  const hint = $('#pathDropHint');
  const label = $('#pathDropHintText');
  if (hint && label) {
    const p = payload || window.__ferstTreeDrag || {};
    label.textContent = 'Отпусти, чтобы вставить полный путь в сообщение' + (p.name ? ': ' + p.name : '');
    hint.classList.remove('hidden');
  }
}

/** Вставить полный путь в поле ввода (с кавычками, если есть пробелы) — модель получит его в тексте сообщения. */
function insertPathIntoComposer(payload, { atEnd = false } = {}) {
  const abs = payload && payload.abs ? String(payload.abs).trim() : '';
  const text = formatPathForMessage(abs);
  if (!text) return false;
  const inp = inputEl;
  const val = String(inp.value || '');
  const focused = document.activeElement === inp;
  let start = (!atEnd && focused && typeof inp.selectionStart === 'number') ? inp.selectionStart : val.length;
  let end = (!atEnd && focused && typeof inp.selectionEnd === 'number') ? inp.selectionEnd : start;
  start = Math.max(0, Math.min(val.length, start));
  end = Math.max(start, Math.min(val.length, end));
  const before = val.slice(0, start);
  const after = val.slice(end);
  const pre = before && !/\s$/.test(before) ? ' ' : '';
  const post = after ? (!/^\s/.test(after) ? ' ' : '') : ' ';
  const ins = pre + text + post;
  inp.value = before + ins + after;
  const caret = before.length + ins.length;
  if (focused) { try { inp.setSelectionRange(caret, caret); } catch { /* */ } }
  try { inp.dispatchEvent(new Event('input', { bubbles: true })); } catch { /* */ }
  try { autoGrowInput(); } catch { /* */ }
  try { onComposerInputForSlash(); } catch { /* */ }
  ensureComposerUsable(false);
  scrollBottom(true);
  return true;
}

function initTreePathDropTargets() {
  const main = document.querySelector('.main');
  if (!main || main.dataset.pathDropBound === '1') return;
  main.dataset.pathDropBound = '1';
  main.addEventListener('dragenter', (e) => {
    if (!isTreePathDrag(e)) return;
    e.preventDefault();
    showPathDropUi(window.__ferstTreeDrag);
  });
  main.addEventListener('dragover', (e) => {
    if (!isTreePathDrag(e)) return;
    e.preventDefault();
    try { if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'; } catch { /* */ }
    showPathDropUi(window.__ferstTreeDrag);
  });
  main.addEventListener('dragleave', (e) => {
    if (!isTreePathDrag(e)) return;
    if (e.relatedTarget && main.contains(e.relatedTarget)) return;
    clearPathDropUi();
  });
  main.addEventListener('drop', (e) => {
    if (!isTreePathDrag(e)) return;
    e.preventDefault();
    e.stopPropagation();
    const payload = pathDropPayloadFromEvent(e);
    clearPathDropUi();
    window.__ferstTreeDrag = null;
    if (!payload || !payload.abs) return;
    const inComposer = !!(e.target && e.target.closest && e.target.closest('.composer'));
    if (!insertPathIntoComposer(payload, { atEnd: !inComposer })) return;
    try {
      toast(`Полный путь ${payload.type === 'dir' ? 'папки' : 'файла'} добавлен в сообщение: ${payload.name || payload.abs}`);
    } catch { /* */ }
  });
  document.addEventListener('dragend', () => { window.__ferstTreeDrag = null; clearPathDropUi(); });
  document.addEventListener('drop', () => { clearPathDropUi(); }, true);
}

/* ---------- Git-обзор: ветки, граф коммитов, изменения, diff ---------- */
const gitUiState = { data: null, detail: null, selectedKey: '', selectedSha: '', loading: false, detailLoading: false, seq: 0, detailSeq: 0, branchFilter: '', formOpen: false, branchDraft: '', error: '', timer: null, lastFetchAt: 0, autoSelected: false };
const GIT_LANE_COLORS = ['#0071e3', '#34c759', '#ff9500', '#af52de', '#ff375f', '#00c7be', '#5856d6', '#32ade6', '#ff2d55', '#8e8e93'];

function gitEsc(s) { return escapeHtml(String(s == null ? '' : s)); }

function colorizePatch(patch, raw = false) {
  const text = String(patch || '');
  if (raw) return escapeHtml(text);
  return text.split('\n').map((line) => {
    let cls = 'pl-ctx';
    if (/^(diff --git|index |--- |\+\+\+ |new file|deleted file|similarity |rename |mode |Binary files|old mode|new mode)/.test(line)) cls = 'pl-meta';
    else if (/^@@/.test(line)) cls = 'pl-hunk';
    else if (/^\+/.test(line)) cls = 'pl-add';
    else if (/^-/.test(line)) cls = 'pl-del';
    return `<span class="${cls}">${escapeHtml(line) || ' '}</span>`;
  }).join('');
}

function gitBranchBase() {
  const d = gitUiState.data;
  return (d && d.root) || browserWorkspaceRoot();
}

function stopGitRefresh() {
  if (gitUiState.timer) { clearInterval(gitUiState.timer); gitUiState.timer = null; }
}
function startGitRefresh() {
  if (gitUiState.timer) return;
  gitUiState.timer = setInterval(() => {
    const dock = $('#browserDock');
    const tab = getActiveBrowserTab();
    if (!dock || !dock.classList.contains('open') || !tab || tab.type !== 'git') { stopGitRefresh(); return; }
    loadGitOverview(true, false);
  }, 4000);
}

function openGitPanelForTab(tab) {
  if (!tab || tab.type !== 'git') return;
  startGitRefresh();
  if (!gitUiState.data) {
    $('#gitTop').innerHTML = '<span class="git-repo"><span class="git-repo-ic">' + icon('branch', 13) + '</span>Проверяю git-репозиторий…</span>';
    $('#gitCommits').innerHTML = '<div class="git-detail-empty">Загрузка…</div>';
  }
  loadGitOverview(false, !gitUiState.data);
}

async function loadGitOverview(force = false, showLoading = false) {
  if (gitUiState.loading) return;
  const now = Date.now();
  if (!force && now - gitUiState.lastFetchAt < 1500) return;
  const gen = gitUiState.gen || 0;
  gitUiState.loading = true;
  gitUiState.lastFetchAt = now;
  try {
    const ws = browserWorkspaceRoot();
    const r = await fetch('/api/git/overview' + (ws ? '?ws=' + encodeURIComponent(ws) : ''));
    const j = await r.json().catch(() => ({}));
    if ((gitUiState.gen || 0) !== gen) return; // сессия/панель уже переключилась
    if (!r.ok || !j.ok) throw new Error(j.error || 'Не удалось получить состояние git');
    gitUiState.data = j;
    gitUiState.error = '';
    const tab = browserTabs.find((t) => t.type === 'git');
    if (tab) {
      const title = j.repo ? ('Git · ' + (j.head || 'repo')) : 'Git · нет репозитория';
      if (tab.title !== title) { tab.title = title; if (activeBrowserTab === tab.id) { renderBrowserTabs(); syncBrowserChrome(true); } }
    }
    if (!j.repo) { gitUiState.detail = null; gitUiState.selectedKey = ''; gitUiState.selectedSha = ''; }
    const active = getActiveBrowserTab();
    if (active && active.type === 'git') {
      renderGitOverview();
      if (j.repo && !gitUiState.detail && !gitUiState.selectedKey && j.commits && j.commits.length) {
        gitUiState.autoSelected = true;
        selectGitCommit(j.commits[0].sha);
      }
    }
  } catch (e) {
    if ((gitUiState.gen || 0) !== gen) return;
    gitUiState.error = e.message || String(e);
    if (getActiveBrowserTab() && getActiveBrowserTab().type === 'git') renderGitOverview();
  } finally {
    if ((gitUiState.gen || 0) === gen) gitUiState.loading = false;
  }
}

function gitGraphSvg(c) {
  const W = 12, H = 38, cy = 19;
  let maxLane = Math.max(Number(c.lane) || 0, 0);
  const before = Array.isArray(c.before) ? c.before : [];
  const after = Array.isArray(c.after) ? c.after : [];
  const targets = Array.isArray(c.targets) ? c.targets.map(Number).filter((x) => Number.isFinite(x) && x >= 0) : [];
  for (const t of targets) maxLane = Math.max(maxLane, t);
  maxLane = Math.max(maxLane, before.length - 1, after.length - 1, 0);
  const lanes = Math.min(maxLane + 1, 24);
  const laneX = (l) => Math.min(l, lanes - 1) * W + 6;
  const lane = Math.min(Number(c.lane) || 0, lanes - 1);
  let s = `<svg class="git-graph" width="${lanes * W}" height="${H}" viewBox="0 0 ${lanes * W} ${H}" aria-hidden="true">`;
  for (let l = 0; l < lanes; l++) {
    if (l === lane) continue;
    if (before[l] && after[l] && before[l] === after[l]) s += `<line x1="${laneX(l)}" y1="0" x2="${laneX(l)}" y2="${H}" stroke="${GIT_LANE_COLORS[l % GIT_LANE_COLORS.length]}" stroke-width="2" opacity=".7"/>`;
  }
  if (!c.isNewHead) s += `<line x1="${laneX(lane)}" y1="0" x2="${laneX(lane)}" y2="${cy}" stroke="${GIT_LANE_COLORS[lane % GIT_LANE_COLORS.length]}" stroke-width="2" opacity=".85"/>`;
  for (const t0 of targets) {
    const t = Math.min(t0, lanes - 1);
    const x1 = laneX(lane), x2 = laneX(t);
    const col = GIT_LANE_COLORS[t % GIT_LANE_COLORS.length];
    if (t === lane) s += `<line x1="${x1}" y1="${cy}" x2="${x1}" y2="${H}" stroke="${col}" stroke-width="2" opacity=".85"/>`;
    else s += `<path d="M${x1} ${cy} C${x1} ${cy + 13} ${x2} ${H - 14} ${x2} ${H}" fill="none" stroke="${col}" stroke-width="2" opacity=".85"/>`;
  }
  s += `<circle cx="${laneX(lane)}" cy="${cy}" r="4" fill="var(--surface)" stroke="${GIT_LANE_COLORS[lane % GIT_LANE_COLORS.length]}" stroke-width="2.4"/>`;
  return s + '</svg>';
}

function renderGitOverview() {
  const d = gitUiState.data;
  if (!d) return;
  renderGitTop(d);
  renderGitBranches(d);
  renderGitChanges(d);
  renderGitCommits(d);
  renderGitDetail();
}

function renderGitTop(d) {
  const top = $('#gitTop');
  if (!top) return;
  if (!d.repo) { top.innerHTML = ''; return; }
  const ch = d.changes || [];
  const st = ch.filter((x) => x.staged).length, un = ch.filter((x) => x.unstaged).length, nt = ch.filter((x) => x.untracked).length;
  const repoName = String(d.root || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || 'repo';
  let html = `<span class="git-repo" title="${gitEsc(d.root || '')}"><span class="git-repo-ic">${icon('branch', 13)}</span>${gitEsc(repoName)}</span>`;
  html += `<span class="git-branch-badge" title="Текущая ветка">${icon('branch', 11)} ${gitEsc(d.detached ? 'detached HEAD' : (d.head || '—'))}</span>`;
  if (d.ahead) html += `<span class="git-stat" title="Не отправлено в upstream">↑${d.ahead}</span>`;
  if (d.behind) html += `<span class="git-stat" title="Отстаёт от upstream">↓${d.behind}</span>`;
  if (st) html += `<span class="git-stat add" title="Проиндексировано файлов">${st} staged</span>`;
  if (un) html += `<span class="git-stat" title="Изменено вне индекса">${un} изм.</span>`;
  if (nt) html += `<span class="git-stat" title="Неотслеживаемые файлы">${nt} новых</span>`;
  if (!st && !un && !nt) html += '<span class="git-stat clean">чисто</span>';
  if ((d.stashes || []).length) html += `<span class="git-stat" title="Записей в stash">${d.stashes.length} stash</span>`;
  html += `<span class="git-top-sp"></span><button class="git-btn" type="button" id="btnGitRefresh" title="Обновить состояние git">${icon('chevron', 11, 2.2)} Обновить</button>`;
  top.innerHTML = html;
}

function renderGitBranches(d) {
  const box = $('#gitBranches');
  if (!box) return;
  if (!d.repo) { box.innerHTML = ''; return; }
  const ae = document.activeElement;
  const wasFocused = !!(ae && ae.id === 'gitNewBranchName');
  const selPos = wasFocused ? ae.selectionStart : null;
  const branches = d.branches || [];
  let html = `<span class="git-branch-chip${gitUiState.branchFilter === '' ? ' active' : ''}"><button class="gbl" type="button" data-git-filter="">Все ветки</button></span>`;
  for (const b of branches) {
    const active = gitUiState.branchFilter === b.name;
    html += `<span class="git-branch-chip${active ? ' active' : ''}${b.current ? ' current' : ''}" title="${gitEsc(b.name)}${b.upstream ? ' → ' + gitEsc(b.upstream) : ''}">` +
      `<button class="gbl" type="button" data-git-filter="${gitEsc(b.name)}">${gitEsc(b.name)}</button>` +
      (!b.current ? `<button class="git-branch-switch" type="button" data-git-switch="${gitEsc(b.name)}" title="Переключиться на ветку ${gitEsc(b.name)}">⇄</button>` : '') +
      `</span>`;
  }
  html += `<button class="git-btn" type="button" id="btnGitNewBranch" title="Создать новую ветку от текущей">${icon('plus', 11, 2.4)} Ветка</button>`;
  if (gitUiState.formOpen) {
    html += `<form class="git-branch-form" id="gitBranchForm"><input id="gitNewBranchName" type="text" maxlength="100" placeholder="имя новой ветки (например, feature/ui)" autocomplete="off" spellcheck="false" value="${gitEsc(gitUiState.branchDraft || '')}"><button class="git-btn primary" type="submit">Создать</button><button class="git-btn" type="button" data-git-cancel>Отмена</button></form>`;
  }
  box.innerHTML = html;
  if (gitUiState.formOpen) {
    const inp = box.querySelector('#gitNewBranchName');
    if (inp) {
      inp.value = gitUiState.branchDraft || '';
      if (wasFocused) { inp.focus(); try { inp.setSelectionRange(selPos == null ? inp.value.length : selPos, selPos == null ? inp.value.length : selPos); } catch { /* */ } }
    }
  }
}

function renderGitChanges(d) {
  const box = $('#gitChanges');
  if (!box) return;
  if (!d.repo) { box.innerHTML = ''; return; }
  const rows = [];
  for (const c of (d.changes || [])) {
    if (c.untracked) rows.push({ path: c.path, code: '??', cls: 'unt', staged: 0, key: 'd:0:' + c.path, title: 'Неотслеживаемый файл' });
    else {
      if (c.staged) rows.push({ path: c.path, code: c.code[0] || 'M', cls: /^[ADRC]/.test(c.code[0]) ? (c.code[0] === 'D' ? 'del' : c.code[0] === 'A' ? 'add' : 'mod') : 'mod', staged: 1, key: 'd:1:' + c.path, title: 'Проиндексировано' });
      if (c.unstaged) rows.push({ path: c.path, code: c.code[1] || 'M', cls: c.code[1] === 'D' ? 'del' : 'mod', staged: 0, key: 'd:0:' + c.path, title: 'Изменено (не в индексе)' });
    }
  }
  if (!rows.length) { box.innerHTML = '<div class="git-changes-box"><div class="git-changes-title"><span>Рабочее дерево</span><span>чисто</span></div></div>'; return; }
  let html = `<div class="git-changes-box"><div class="git-changes-title"><span>Изменения в рабочем дереве</span><span>${rows.length}</span></div>`;
  for (const r of rows) {
    html += `<button class="git-change-row${gitUiState.selectedKey === r.key ? ' active' : ''}" type="button" data-git-change="${gitEsc(r.path)}" data-git-staged="${r.staged}" title="${gitEsc(r.path)} · ${gitEsc(r.title)}">` +
      `<span class="git-change-code ${r.cls}">${gitEsc(r.cls === 'unt' ? '??' : r.code)}</span><span class="git-change-path">${gitEsc(r.path)}</span></button>`;
  }
  html += '</div>';
  box.innerHTML = html;
}

function renderGitCommits(d) {
  const box = $('#gitCommits');
  const cnt = $('#gitCommitCount');
  if (!box) return;
  if (!d.repo) {
    if (cnt) cnt.textContent = '';
    box.innerHTML = `<div class="git-empty-state">${icon('branch', 28)}<b>В рабочей папке нет git-репозитория</b><span>Папка: <code>${gitEsc(d.cwd || browserWorkspaceRoot())}</code></span><span>Попроси агента инициализировать git (<code>git_init</code>) или выполни <code>git init</code> в этой папке — здесь появятся ветки, граф коммитов и изменения.</span></div>`;
    return;
  }
  let commits = d.commits || [];
  const filter = gitUiState.branchFilter;
  if (filter) {
    const br = (d.branches || []).find((b) => b.name === filter);
    const bySha = new Map(commits.map((c) => [c.sha, c]));
    const reach = new Set();
    const queue = br && br.sha ? [br.sha] : [];
    while (queue.length) {
      const sha = queue.pop();
      if (!sha || reach.has(sha)) continue;
      reach.add(sha);
      const c = bySha.get(sha);
      if (c) for (const p of (c.parents || [])) if (bySha.has(p) && !reach.has(p)) queue.push(p);
    }
    commits = commits.filter((c) => reach.has(c.sha));
  }
  if (cnt) cnt.textContent = `${commits.length}${filter ? ' · ' + filter : ''}`;
  if (!commits.length) {
    box.innerHTML = `<div class="git-detail-empty">${filter ? 'В этой ветке нет коммитов.' : 'Коммитов ещё нет. Сделай первый коммит через агента или git CLI.'}</div>`;
    return;
  }
  const html = commits.map((c) => {
    const refs = (c.refs || []).filter((r) => r.kind !== 'head' || r.label).slice(0, 4).map((r) => `<span class="git-ref ${gitEsc(r.kind)}">${gitEsc(r.label)}</span>`).join('');
    const active = gitUiState.selectedKey === 'c:' + c.sha;
    return `<button class="git-commit-row${active ? ' active' : ''}" type="button" data-git-commit="${gitEsc(c.sha)}" title="${gitEsc(c.subject)}">` +
      gitGraphSvg(c) +
      `<span class="git-commit-info"><span class="git-commit-subject">${refs} ${gitEsc(c.subject)}</span>` +
      `<span class="git-commit-meta"><code>${gitEsc(c.short)}</code> · ${gitEsc(c.author)} · ${gitEsc(c.date)}</span></span></button>`;
  }).join('');
  const prevScroll = box.scrollTop;
  box.innerHTML = html;
  box.scrollTop = prevScroll;
}

function renderGitDetail() {
  const box = $('#gitDetail');
  if (!box) return;
  const d = gitUiState.data;
  if (!d || !d.repo) { box.innerHTML = ''; return; }
  if (gitUiState.detailLoading) { box.innerHTML = '<div class="git-detail-card"><div class="git-detail-empty">Загрузка…</div></div>'; return; }
  const det = gitUiState.detail;
  if (!det) { box.innerHTML = `<div class="git-detail-card"><div class="git-detail-empty">Выбери коммит или изменённый файл слева —<br>здесь появятся подробности и diff.</div></div>`; return; }
  if (det.type === 'commit') {
    const c = det.data;
    if (!c || det.error) { box.innerHTML = `<div class="git-detail-card"><div class="git-detail-empty">${gitEsc(det.error || 'Не удалось загрузить коммит')}</div></div>`; return; }
    const refs = (c.refs || []).map((r) => `<span class="git-ref ${gitEsc(r.kind)}">${gitEsc(r.label)}</span>`).join(' ');
    const files = (c.files || []).map((f) => `<div class="git-file-row"><span title="${gitEsc(f.path)}">${gitEsc(f.path)}</span>${f.binary ? '<em>bin</em>' : `<em class="plus">+${Number(f.additions) || 0}</em><em class="minus">−${Number(f.deletions) || 0}</em>`}</div>`).join('');
    box.innerHTML = `<div class="git-detail-card"><div class="git-detail-head"><div class="git-detail-title">${gitEsc(c.subject || '(без сообщения)')}</div>` +
      `<div class="git-detail-meta"><code>${gitEsc(c.short || '')}</code><span>${gitEsc(c.author || '')}</span><span>${gitEsc(String(c.date || '').replace('T', ' ').slice(0, 19))}</span>${refs}</div></div>` +
      (c.body && c.body !== c.subject ? `<div class="git-detail-body">${gitEsc(c.body)}</div>` : '') +
      (files ? `<div class="git-files">${files}</div>` : '') +
      (c.patch ? `<pre class="git-patch">${colorizePatch(c.patch)}</pre>` : '<div class="git-detail-empty">Патч пуст (merge-коммит или бинарные файлы).</div>') + '</div>';
    return;
  }
  if (det.type === 'change') {
    const c = det.data;
    const path = det.path || '';
    if (!c || det.error) { box.innerHTML = `<div class="git-detail-card"><div class="git-detail-head"><div class="git-detail-title">${gitEsc(path)}</div></div><div class="git-detail-empty">${gitEsc(det.error || 'Не удалось получить diff')}</div></div>`; return; }
    const patchHtml = c.patch
      ? `<pre class="git-patch">${colorizePatch(c.patch, c.untracked)}</pre>`
      : '<div class="git-detail-empty">Различий нет (файл пуст или изменения уже учтены в индексе).</div>';
    box.innerHTML = `<div class="git-detail-card"><div class="git-detail-head"><div class="git-detail-title">${gitEsc(c.path || path)}</div>` +
      `<div class="git-detail-meta"><span>${c.untracked ? 'новый файл (не отслеживается)' : (c.staged ? 'проиндексировано' : 'рабочее дерево')}</span><button class="git-btn" type="button" data-git-openfile="${gitEsc(c.path || path)}">Открыть в браузере</button></div></div>` +
      patchHtml + '</div>';
  }
}

async function selectGitCommit(sha) {
  if (!sha) return;
  gitUiState.selectedKey = 'c:' + sha;
  gitUiState.selectedSha = sha;
  gitUiState.detail = { type: 'commit', sha };
  gitUiState.detailLoading = true;
  renderGitCommits(gitUiState.data || {});
  renderGitDetail();
  const seq = ++gitUiState.detailSeq;
  try {
    const d = gitUiState.data;
    const ws = gitBranchBase();
    const r = await fetch('/api/git/commit?sha=' + encodeURIComponent(sha) + (ws ? '&ws=' + encodeURIComponent(ws) : ''));
    const j = await r.json().catch(() => ({}));
    if (seq !== gitUiState.detailSeq) return;
    gitUiState.detail = j.ok ? { type: 'commit', sha, data: j } : { type: 'commit', sha, error: j.error || 'Коммит не найден' };
  } catch (e) {
    if (seq !== gitUiState.detailSeq) return;
    gitUiState.detail = { type: 'commit', sha, error: e.message || String(e) };
  }
  gitUiState.detailLoading = false;
  if (getActiveBrowserTab() && getActiveBrowserTab().type === 'git') renderGitDetail();
}

async function selectGitChange(path, staged) {
  if (!path) return;
  const key = 'd:' + (staged ? '1' : '0') + ':' + path;
  gitUiState.selectedKey = key;
  gitUiState.selectedSha = '';
  gitUiState.detail = { type: 'change', path, staged: !!staged };
  gitUiState.detailLoading = true;
  renderGitChanges(gitUiState.data || {});
  renderGitDetail();
  const seq = ++gitUiState.detailSeq;
  try {
    const ws = gitBranchBase();
    const r = await fetch('/api/git/diff?path=' + encodeURIComponent(path) + '&staged=' + (staged ? '1' : '0') + (ws ? '&ws=' + encodeURIComponent(ws) : ''));
    const j = await r.json().catch(() => ({}));
    if (seq !== gitUiState.detailSeq) return;
    gitUiState.detail = j.ok ? { type: 'change', path, staged: !!staged, data: j } : { type: 'change', path, staged: !!staged, error: j.error || 'Не удалось получить diff' };
  } catch (e) {
    if (seq !== gitUiState.detailSeq) return;
    gitUiState.detail = { type: 'change', path, staged: !!staged, error: e.message || String(e) };
  }
  gitUiState.detailLoading = false;
  if (getActiveBrowserTab() && getActiveBrowserTab().type === 'git') renderGitDetail();
}

async function gitSwitchBranch(name) {
  if (!name) return;
  const yes = await showConfirm({ title: 'Переключить ветку?', text: `git switch ${name}. Незакоммиченные изменения, конфликтующие с веткой, могут помешать переключению.`, okLabel: 'Переключить', danger: false });
  if (!yes) return;
  try {
    const ws = gitBranchBase();
    const r = await fetch('/api/git/branch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'switch', name, ws }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(j.error || 'Не удалось переключить ветку');
    toast(j.message || ('Ветка: ' + name));
    gitUiState.branchFilter = '';
    gitUiState.selectedKey = ''; gitUiState.selectedSha = ''; gitUiState.detail = null;
    gitUiState.lastFetchAt = 0;
    await loadGitOverview(true, true);
  } catch (e) { toast(e.message || 'Ошибка git', true); }
}

async function gitCreateBranch(name) {
  const n = String(name || '').trim();
  if (!n) { toast('Введи имя ветки', true); return; }
  try {
    const ws = gitBranchBase();
    const r = await fetch('/api/git/branch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'create', name: n, ws }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(j.error || 'Не удалось создать ветку');
    toast('Ветка создана и активна: ' + n);
    gitUiState.formOpen = false;
    gitUiState.branchDraft = '';
    gitUiState.branchFilter = '';
    gitUiState.selectedKey = ''; gitUiState.selectedSha = ''; gitUiState.detail = null;
    gitUiState.lastFetchAt = 0;
    await loadGitOverview(true, true);
  } catch (e) { toast(e.message || 'Ошибка git', true); }
}

function initBrowserExtras() {
  const treeBtn = $('#btnBrowserTree');
  if (treeBtn) treeBtn.addEventListener('click', () => { if (!$('#browserDock').classList.contains('open')) ensureBrowserPanelOpen(); setBrowserTreeOpen(!treeState.open); });
  const gitBtn = $('#btnBrowserGit');
  if (gitBtn) gitBtn.addEventListener('click', () => openGitTab());
  const tRef = $('#btnTreeRefresh');
  if (tRef) tRef.addEventListener('click', () => loadTreeRoot(true));
  const tClose = $('#btnTreeClose');
  if (tClose) tClose.addEventListener('click', () => setBrowserTreeOpen(false));
  const mSrc = $('#btnMdSource');
  if (mSrc) mSrc.addEventListener('click', () => {
    const tab = getActiveBrowserTab();
    if (!tab || tab.type !== 'file' || tab.kind !== 'md') return;
    tab.mdSource = !tab.mdSource;
    renderBrowserMarkdown(tab);
  });
  const mRef = $('#btnMdRefresh');
  if (mRef) mRef.addEventListener('click', () => {
    const tab = getActiveBrowserTab();
    if (tab && tab.type === 'file' && tab.kind === 'md') loadMarkdownTab(tab);
  });
  const gitBox = $('#browserGit');
  if (gitBox) {
    gitBox.addEventListener('click', (e) => {
      const t = e.target.closest ? e.target.closest('button') : null;
      if (!t) return;
      if (t.id === 'btnGitRefresh') { gitUiState.lastFetchAt = 0; loadGitOverview(true, true); return; }
      if (t.id === 'btnGitNewBranch') {
        gitUiState.formOpen = !gitUiState.formOpen;
        if (gitUiState.formOpen) gitUiState.branchDraft = '';
        renderGitBranches(gitUiState.data || {});
        if (gitUiState.formOpen) setTimeout(() => $('#gitNewBranchName')?.focus(), 30);
        return;
      }
      if (t.hasAttribute('data-git-cancel')) { gitUiState.formOpen = false; gitUiState.branchDraft = ''; renderGitBranches(gitUiState.data || {}); return; }
      if (t.hasAttribute('data-git-filter')) {
        const v = t.getAttribute('data-git-filter') || '';
        gitUiState.branchFilter = gitUiState.branchFilter === v ? '' : v;
        renderGitBranches(gitUiState.data || {});
        renderGitCommits(gitUiState.data || {});
        return;
      }
      if (t.hasAttribute('data-git-switch')) { gitSwitchBranch(t.getAttribute('data-git-switch') || ''); return; }
      if (t.hasAttribute('data-git-commit')) { selectGitCommit(t.getAttribute('data-git-commit') || ''); return; }
      if (t.hasAttribute('data-git-change')) { selectGitChange(t.getAttribute('data-git-change') || '', t.getAttribute('data-git-staged') === '1'); return; }
      if (t.hasAttribute('data-git-openfile')) {
        const p = t.getAttribute('data-git-openfile') || '';
        openBrowserPanel({ type: 'file', path: p, workspace: gitBranchBase(), title: p.split('/').pop() || p });
        return;
      }
    });
    gitBox.addEventListener('input', (e) => {
      if (e.target && e.target.id === 'gitNewBranchName') gitUiState.branchDraft = e.target.value;
    });
    gitBox.addEventListener('submit', (e) => {
      const form = e.target.closest ? e.target.closest('#gitBranchForm') : null;
      if (!form) return;
      e.preventDefault();
      const inp = $('#gitNewBranchName');
      gitCreateBranch(inp ? inp.value : '');
    });
  }
  initBrowserTreeEvents();
  initTreePathDropTargets();
initFileDropTargets();
}

function openGitTab() {
  ensureBrowserPanelOpen();
  let tab = browserTabs.find((t) => t.type === 'git');
  if (!tab) {
    tab = makeBrowserTab({ type: 'git' });
    browserTabs.push(tab);
  }
  gitUiState.formOpen = false;
  activateBrowserTab(tab.id);
  gitUiState.lastFetchAt = 0;
  loadGitOverview(true, true);
}

/** Развернуть/свернуть просмотрщик на весь экран. */
function toggleBrowserMax(force) {
  const on = force !== undefined ? !!force : !document.body.classList.contains('browser-max');
  document.body.classList.toggle('browser-max', on);
  applyBrowserWidth();
  const btn = $('#btnBrowserFull');
  if (btn) btn.title = on ? 'Свернуть панель' : 'Развернуть на весь экран';
  if (DOCK_MODE && IS_ELECTRON && window.ferstAPI.browserMaximize) window.ferstAPI.browserMaximize(on);
  if (on) {
    const tab = getActiveBrowserTab();
    if (tab && tab.type === 'blank') setTimeout(() => $('#browserAddr').focus(), 120);
  }
  persistCurrentBrowserSession();
}

/* ---------- Мост команд браузера (автоматизация из инструментов агента) ---------- */
function waitFrameLoad(tab, timeout = 20000) {
  const frame = tab && tab.frame;
  if (!frame) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        if (frame.tagName === 'WEBVIEW') {
          frame.removeEventListener('did-finish-load', finish);
          frame.removeEventListener('did-fail-load', finish);
        } else frame.removeEventListener('load', finish);
      } catch { /* */ }
      resolve();
    };
    const timer = setTimeout(finish, timeout);
    if (frame.tagName === 'WEBVIEW') {
      frame.addEventListener('did-finish-load', finish);
      frame.addEventListener('did-fail-load', finish);
    } else frame.addEventListener('load', finish);
  });
}

async function ensureTabLoaded(tab) {
  const frame = tab && tab.frame;
  if (!frame) return;
  if (frame.tagName === 'WEBVIEW') {
    let loading = false;
    try { loading = typeof frame.isLoading === 'function' && frame.isLoading(); } catch { /* */ }
    if (loading) await waitFrameLoad(tab, 20000);
    else await new Promise((r) => setTimeout(r, 150));
  } else {
    let ready = '';
    try { ready = frame.contentDocument && frame.contentDocument.readyState; } catch { ready = 'cross-origin'; }
    if (ready && ready !== 'complete' && ready !== 'cross-origin') {
      await Promise.race([waitFrameLoad(tab, 10000), new Promise((r) => setTimeout(r, 10000))]);
    } else await new Promise((r) => setTimeout(r, 150));
  }
}

async function execInTab(tab, code) {
  if (!tab) throw new Error('Нет активной вкладки браузера — сначала открой страницу (browser_navigate или open_browser)');
  if (tab.showFallback) throw new Error('В активной вкладке открыт не-браузерный файл (текстовый фолбэк) — открой веб-страницу или HTML-файл');
  if (tab.type === 'blank') throw new Error('Активная вкладка пуста — сначала открой URL (browser_navigate или open_browser)');
  let frame = tab.frame;
  if (!frame && tab.type === 'url' && tab.url) frame = createBrowserFrame(tab);
  if (!frame) throw new Error('Страница ещё не готова — сначала открой URL');
  if (frame.tagName === 'WEBVIEW') return await frame.executeJavaScript(code, true);
  try {
    return await frame.contentWindow.eval(code);
  } catch (e) {
    throw new Error('Управление iframe недоступно (кросс-доменная страница). Полноценные браузерные инструменты работают в Electron-приложении (webview). ' + (e.message || e));
  }
}

// Эти функции сериализуются и выполняются внутри страницы (не должны ссылаться на внешние переменные)
function ferstPageSnapshot() {
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0';
  };
  document.querySelectorAll('[data-ferst-ref]').forEach((el) => el.removeAttribute('data-ferst-ref'));
  const sels = 'a,button,input,textarea,select,[role="button"],[role="link"],[role="tab"],[onclick],[contenteditable="true"]';
  const nodes = [...document.querySelectorAll(sels)].filter(visible).slice(0, 120);
  const elements = nodes.map((el, i) => {
    const ref = 'e' + (i + 1);
    el.setAttribute('data-ferst-ref', ref);
    const tag = el.tagName.toLowerCase();
    const text = (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('title') || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    const item = { ref, tag };
    if (el.getAttribute('type')) item.type = el.getAttribute('type');
    if (text) item.text = text;
    if (el.getAttribute('placeholder')) item.placeholder = el.getAttribute('placeholder').slice(0, 80);
    if (tag === 'a' && el.getAttribute('href')) item.href = el.getAttribute('href').slice(0, 160);
    if (el.getAttribute('name')) item.name = el.getAttribute('name').slice(0, 60);
    return item;
  });
  const text = (document.body ? document.body.innerText : '').replace(/\n{3,}/g, '\n\n').trim().slice(0, 12000);
  return {
    title: document.title, url: location.href,
    scrollY: Math.round(window.scrollY || 0), scrollHeight: document.documentElement.scrollHeight, innerHeight: window.innerHeight,
    text, elements,
  };
}

function ferstPageFind(args) {
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
  };
  const a = args || {};
  if (a.ref) {
    const ref = String(a.ref);
    if (/^[a-zA-Z0-9_-]+$/.test(ref)) {
      const el = document.querySelector('[data-ferst-ref="' + ref + '"]');
      if (el) return el;
    }
  }
  let list = [];
  if (a.selector) {
    try { list = [...document.querySelectorAll(String(a.selector))]; } catch (e) { return null; }
  } else if (a.text) {
    list = [...document.querySelectorAll('a,button,input,textarea,select,[role="button"],[role="link"],[role="tab"],[onclick],[contenteditable="true"]')];
  } else if (a.hint || a.forType) {
    list = [...document.querySelectorAll('input,textarea,select,[contenteditable="true"]')];
  }
  list = list.filter(visible);
  if (a.text) {
    const q = String(a.text).toLowerCase();
    list = list.filter((el) => ((el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('placeholder') || '')).toLowerCase().includes(q));
  }
  if (a.hint) {
    const q = String(a.hint).toLowerCase();
    list = list.filter((el) => ((el.getAttribute('placeholder') || el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('name') || el.getAttribute('id') || '')).toLowerCase().includes(q));
  }
  return list[Math.max(0, Number(a.index) || 0)] || null;
}

function ferstPageClick(args) {
  const el = ferstPageFind(args);
  if (!el) return { ok: false, error: 'Элемент не найден. Сделай browser_snapshot и проверь ref/selector/text.' };
  el.scrollIntoView({ block: 'center', inline: 'center' });
  const desc = (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('placeholder') || el.tagName).replace(/\s+/g, ' ').trim().slice(0, 80);
  try { if (el.focus) el.focus(); } catch (e) { /* */ }
  if (typeof el.click === 'function') el.click();
  else el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
  return { ok: true, tag: el.tagName.toLowerCase(), clicked: desc, href: el.tagName.toLowerCase() === 'a' ? el.href : undefined };
}

function ferstPageType(args) {
  const a = args || {};
  // для ввода text — это значение, поэтому ищем поле только по ref/selector/text_hint (или первое видимое поле)
  const el = ferstPageFind({ ref: a.ref, selector: a.selector, hint: a.hint, forType: true, index: a.index });
  if (!el) return { ok: false, error: 'Поле ввода не найдено. Сделай browser_snapshot и укажи ref/selector/text_hint.' };
  el.scrollIntoView({ block: 'center', inline: 'center' });
  try { el.focus(); } catch (e) { /* */ }
  const text = String(args && args.text != null ? args.text : '');
  const tag = el.tagName.toLowerCase();
  if (el.isContentEditable) {
    el.textContent = text;
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
  } else {
    const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : (tag === 'select' ? HTMLSelectElement.prototype : HTMLInputElement.prototype);
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(el, text); else el.value = text;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  let submitted = false;
  if (args && args.submit) {
    submitted = true;
    const opts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
    el.dispatchEvent(new KeyboardEvent('keydown', opts));
    el.dispatchEvent(new KeyboardEvent('keypress', opts));
    el.dispatchEvent(new KeyboardEvent('keyup', opts));
    if (el.form && typeof el.form.requestSubmit === 'function') {
      try { el.form.requestSubmit(); } catch (e) { /* */ }
    }
  }
  return { ok: true, tag: el.tagName.toLowerCase(), typed: text.length, submitted };
}

function ferstPageScroll(args) {
  const dir = String((args && args.direction) || 'down');
  const amount = Number(args && args.amount) || 600;
  if (dir === 'top') window.scrollTo(0, 0);
  else if (dir === 'bottom') window.scrollTo(0, document.documentElement.scrollHeight);
  else if (dir === 'up') window.scrollBy(0, -Math.abs(amount));
  else window.scrollBy(0, Math.abs(amount));
  return { scrollY: Math.round(window.scrollY || 0), scrollHeight: document.documentElement.scrollHeight, innerHeight: window.innerHeight };
}

async function cmdBrowserNavigate(rawUrl) {
  const url = normalizeBrowserUrl(rawUrl);
  if (!url) throw new Error('Пустой URL');
  ensureBrowserPanelOpen();
  let tab = getActiveBrowserTab();
  if (!tab || tab.type === 'git') {
    tab = makeBrowserTab({ type: 'url', url, title: hostOfUrl(url) });
    browserTabs.push(tab);
    activeBrowserTab = tab.id;
    browserTarget = { type: 'url', url, title: tab.title };
    activateBrowserTab(tab.id);
    await ensureTabLoaded(tab);
    return { url: tab.url || url, title: browserTabTitle(tab) };
  }
  tab.type = 'url';
  tab.kind = 'url';
  tab.url = url;
  tab.path = '';
  tab.workspace = '';
  tab.title = hostOfUrl(url);
  tab.renderable = true;
  tab.showFallback = false;
  tab.fail = '';
  stopGitRefresh();
  browserTarget = { type: 'url', url, title: tab.title };
  const frame = createBrowserFrame(tab);
  const loadP = waitFrameLoad(tab, 25000);
  frame.src = url;
  activateBrowserTab(tab.id);
  await loadP;
  if (frame.tagName === 'WEBVIEW') {
    try {
      tab.url = frame.getURL() || tab.url;
      tab.title = frame.getTitle() || tab.title;
    } catch { /* */ }
  } else {
    try { if (frame.contentDocument && frame.contentDocument.title) tab.title = frame.contentDocument.title; } catch { /* */ }
  }
  renderBrowserTabs();
  syncBrowserChrome(true);
  persistCurrentBrowserSession();
  return { url: tab.url || url, title: browserTabTitle(tab) };
}

async function cmdBrowserHistory(action) {
  const tab = getActiveBrowserTab();
  if (!tab || !tab.frame) throw new Error('Нет открытой страницы');
  const frame = tab.frame;
  if (frame.tagName === 'WEBVIEW') {
    if (action === 'back') {
      if (typeof frame.canGoBack === 'function' && !frame.canGoBack()) throw new Error('Назад истории нет');
      const p = waitFrameLoad(tab, 20000);
      frame.goBack();
      await p;
    } else if (action === 'forward') {
      if (typeof frame.canGoForward === 'function' && !frame.canGoForward()) throw new Error('Вперёд истории нет');
      const p = waitFrameLoad(tab, 20000);
      frame.goForward();
      await p;
    } else {
      const p = waitFrameLoad(tab, 20000);
      frame.reload();
      await p;
    }
    try {
      tab.url = frame.getURL() || tab.url;
      tab.title = frame.getTitle() || tab.title;
      if (activeBrowserTab === tab.id) syncBrowserChrome(true);
      scheduleBrowserSessionPersist();
    } catch { /* */ }
    return { url: tab.url || frame.src || '', title: browserTabTitle(tab) };
  }
  try {
    if (action === 'back') frame.contentWindow.history.back();
    else if (action === 'forward') frame.contentWindow.history.forward();
    else frame.contentWindow.location.reload();
  } catch (e) {
    throw new Error('Управление iframe недоступно (кросс-доменная страница). Полноценные браузерные инструменты работают в Electron-приложении.');
  }
  await new Promise((r) => setTimeout(r, 600));
  try { if (frame.contentDocument && frame.contentDocument.title) tab.title = frame.contentDocument.title; } catch { /* */ }
  if (activeBrowserTab === tab.id) syncBrowserChrome(true);
  scheduleBrowserSessionPersist();
  return { url: tab.url || frame.src || '', title: browserTabTitle(tab) };
}

/** Ожидание появления/исчезновения CSS-селектора или текста на активной странице (browser_wait_for). */
async function cmdBrowserWaitFor(tab, payload) {
  const selector = String(payload.selector || '').trim();
  const text = String(payload.text || '').trim();
  const gone = !!payload.gone;
  const timeout = Math.min(Math.max(Math.round(Number(payload.timeout) || 10000), 200), 60000);
  if (!selector && !text) throw new Error('Укажи selector и/или text');
  // Функция сериализуется и выполняется внутри страницы (не должна ссылаться на внешние переменные)
  const probe = `(function(){
    const sel = ${JSON.stringify(selector)}; const txt = ${JSON.stringify(text)};
    let okSel = true; let invalid = false; let det = '';
    if (sel) {
      okSel = false;
      try {
        const el = document.querySelector(sel);
        if (el) {
          const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
          if (r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden') {
            okSel = true; det = el.tagName.toLowerCase() + (el.innerText ? ': ' + String(el.innerText).replace(/\\s+/g, ' ').trim().slice(0, 100) : '');
          }
        }
      } catch (e) { invalid = true; det = 'некорректный селектор: ' + e.message; }
    }
    let okText = true;
    if (txt) {
      const bodyText = (document.body && document.body.innerText) || '';
      okText = bodyText.includes(txt);
      if (okText) det = det || ('найден текст: ' + txt.slice(0, 80));
    }
    return { found: okSel && okText, okSel, okText, invalid, detail: det, title: document.title, url: location.href };
  })()`;
  const started = Date.now();
  const deadline = started + timeout;
  let last = { found: false, detail: '' };
  while (true) {
    try {
      const p = await execInTab(tab, probe);
      if (p && typeof p === 'object') last = p;
    } catch (e) {
      last = { found: false, detail: String((e && e.message) || e) };
    }
    if (last && last.invalid) throw new Error(last.detail || 'некорректный селектор');
    const good = gone ? !last.found : !!last.found;
    if (good) {
      return { ok: true, found: !!last.found, gone, waitedMs: Date.now() - started, detail: last.detail || '', title: last.title || '', url: last.url || '' };
    }
    if (Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  return { ok: false, found: !!last.found, gone, waitedMs: Date.now() - started, detail: last.detail || '', title: last.title || '', url: last.url || '' };
}

async function runBrowserCommand(action, payload) {
  payload = payload || {};
  if (action === 'navigate') return await cmdBrowserNavigate(payload.url);
  if (action === 'back' || action === 'forward' || action === 'reload') return await cmdBrowserHistory(action);
  if (action === 'new_tab') {
    let target = { type: 'blank' };
    if (payload.url) {
      let u;
      try { u = new URL(String(payload.url)); } catch { throw new Error('Некорректный URL'); }
      if (!['http:', 'https:'].includes(u.protocol)) throw new Error('для браузера доступны только http/https');
      target = { type: 'url', url: u.toString(), title: payload.title || hostOfUrl(u.toString()) };
    }
    ensureBrowserPanelOpen();
    const newTab = makeBrowserTab(target);
    browserTabs.push(newTab);
    activateBrowserTab(newTab.id);
    if (target.type === 'url') {
      try { await waitFrameLoad(newTab, 30000); } catch { /* */ }
      try {
        if (newTab.frame && newTab.frame.tagName === 'WEBVIEW') {
          const t = newTab.frame.getTitle();
          if (t) newTab.title = t;
        }
      } catch { /* */ }
      renderBrowserTabs();
      syncBrowserChrome(true);
      persistCurrentBrowserSession();
    }
    return { title: browserTabTitle(newTab), url: newTab.url || '', tabs: browserTabs.length };
  }
  const tab = getActiveBrowserTab();
  if (!tab) throw new Error('Нет активной вкладки браузера — сначала открой страницу (browser_navigate или open_browser)');
  if (action === 'screenshot') {
    if (tab.type === 'blank' || tab.showFallback || !tab.frame) throw new Error('Нет открытой веб-страницы для скриншота');
    await ensureTabLoaded(tab);
    const frame = tab.frame;
    if (frame.tagName !== 'WEBVIEW') throw new Error('Скриншот доступен только в Electron-приложении (используется webview). В веб-версии открой INFINITY-AGENT в Electron.');
    if (window.ferstAPI && typeof window.ferstAPI.capturePage === 'function' && typeof frame.getWebContentsId === 'function') {
      const wcId = frame.getWebContentsId();
      if (wcId) {
        const shot = await window.ferstAPI.capturePage(wcId); // захват в main-процессе Electron (PNG base64)
        if (shot && shot.ok === false) throw new Error(shot.error || 'Не удалось снять скриншот страницы');
        return shot;
      }
    }
    const img = await frame.capturePage();
    const png = img.toPNG();
    const size = img.getSize();
    return { base64: png.toString('base64'), width: size.width, height: size.height };
  }
  await ensureTabLoaded(tab);
  if (action === 'snapshot') return await execInTab(tab, `(${ferstPageSnapshot.toString()})()`);
  if (action === 'click') {
    const code = `(function(){ const ferstPageFind = ${ferstPageFind.toString()}; return (${ferstPageClick.toString()})(${JSON.stringify(payload)}); })()`;
    return await execInTab(tab, code);
  }
  if (action === 'type') {
    const code = `(function(){ const ferstPageFind = ${ferstPageFind.toString()}; return (${ferstPageType.toString()})(${JSON.stringify(payload)}); })()`;
    return await execInTab(tab, code);
  }
  if (action === 'scroll') return await execInTab(tab, `(${ferstPageScroll.toString()})(${JSON.stringify(payload)})`);
  if (action === 'eval') {
    const expr = String(payload.expression || '').trim();
    if (!expr) throw new Error('Пустое expression');
    let code = (/^return\b/.test(expr) || expr.includes(';')) ? `(async () => { ${expr} })()` : `(async () => { return (${expr}); })()`;
    let result;
    try { result = await execInTab(tab, code); }
    catch (e) {
      if (/SyntaxError/i.test(String(e))) result = await execInTab(tab, `(async () => { return (${expr}); })()`);
      else throw e;
    }
    if (typeof result === 'string') return result.length > 8000 ? result.slice(0, 8000) + '…' : result;
    try { return JSON.parse(JSON.stringify(result)); } catch { return String(result); }
  }
  if (action === 'wait_for') return await cmdBrowserWaitFor(tab, payload);
  throw new Error('Неизвестная команда браузера: ' + action);
}

async function handleBrowserCommand(ev) {
  let ok = true, result = null, error = null;
  try { result = await runBrowserCommand(ev.action, ev.payload || {}); }
  catch (e) { ok = false; error = (e && e.message) ? e.message : String(e); }
  try {
    await fetch('/api/browser/command-result', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: ev.id, clientId: BROWSER_CLIENT_ID, ok, result, error }),
    });
  } catch { /* сервер недоступен */ }
}

function initBrowserChannel() {
  // при запуске панель НЕ восстанавливаем — только живые события от агента
  try {
    const es = new EventSource(apiUrl(`/api/browser/stream?client=${encodeURIComponent(BROWSER_CLIENT_ID)}&electron=${IS_ELECTRON ? '1' : '0'}`));
    es.onmessage = (e) => {
      try {
        const d = JSON.parse(e.data);
        if (d.type === 'browser_open') openBrowserPanel(d.target);
        else if (d.type === 'browser_command') handleBrowserCommand(d);
      } catch { /* */ }
    };
  } catch { /* EventSource недоступен — не критично */ }
}

/* ---------- Dock-режим ---------- */
let preFullscreenCollapsed = false;
function updateDockMenuUi() {
  const on = !!state.appFullscreen;
  document.body.classList.toggle('app-fullscreen', on);
  const menu = $('#dockWinMenu');
  if (menu) {
    const item = menu.querySelector('[data-winact="maximize"]');
    if (item) {
      const label = item.querySelector('.dock-win-label');
      if (label) label.textContent = on ? 'Восстановить' : 'Развернуть';
      item.title = on ? 'Выйти из полноэкранного режима' : 'Развернуть на весь экран';
    }
  }
  for (const sel of ['#btnDockMenu', '#btnWinMenuTop']) {
    const btn = $(sel);
    if (btn) btn.title = on ? 'Меню окна — полный экран' : 'Меню окна';
  }
}
function applyAppFullscreenUi(on) {
  const next = !!on;
  const was = !!state.appFullscreen;
  state.appFullscreen = next;
  if (next && !was) {
    preFullscreenCollapsed = document.body.classList.contains('dock-collapsed');
    // В полноэкранном режиме чат всегда развёрнут, но сохранённое состояние док-панели не меняем.
    if (preFullscreenCollapsed) document.body.classList.remove('dock-collapsed');
  } else if (!next && was) {
    const restoreCollapsed = preFullscreenCollapsed;
    preFullscreenCollapsed = false;
    if (restoreCollapsed) setDockCollapsed(true);
    else syncWindowHeight();
  }
  if (!state.streaming) {
    inputEl.placeholder = next ? t('phIdle') : t('phIdleCompact');
  }
  updateDockMenuUi();
  if (next) {
    // Полноэкранный режим = развёрнутая версия: показываем сохранённые виджеты и док запущенных приложений
    try { restoreMiniappWidgets(); renderMiniappDock(); } catch { /* */ }
    setTimeout(() => scrollBottom(true), 60);
  }
}
function closeDockWinMenu() {
  const menu = $('#dockWinMenu');
  if (!menu) return;
  menu.classList.add('hidden');
  menu._anchor = null;
  for (const sel of ['#btnDockMenu', '#btnWinMenuTop']) {
    const btn = $(sel);
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }
}
function toggleDockWinMenu(anchor) {
  const menu = $('#dockWinMenu');
  if (!menu || !anchor) return;
  if (!menu.classList.contains('hidden') && menu._anchor === anchor) { closeDockWinMenu(); return; }
  try { closeMoreMenu(); } catch { /* */ }
  menu._anchor = anchor;
  menu.classList.remove('hidden');
  menu.style.visibility = 'hidden';
  const r = anchor.getBoundingClientRect();
  const mw = menu.offsetWidth;
  const mh = menu.offsetHeight;
  const left = Math.min(Math.max(8, r.left), window.innerWidth - mw - 8);
  let top = r.bottom + 6;
  if (top + mh > window.innerHeight - 8) top = Math.max(8, r.top - mh - 6);
  menu.style.left = Math.round(left) + 'px';
  menu.style.top = Math.round(top) + 'px';
  menu.style.visibility = '';
  for (const sel of ['#btnDockMenu', '#btnWinMenuTop']) {
    const btn = $(sel);
    if (btn) btn.setAttribute('aria-expanded', btn === anchor ? 'true' : 'false');
  }
}
async function runDockWindowAction(act) {
  if (!IS_ELECTRON || !window.ferstAPI) return;
  try {
    if (act === 'minimize') {
      if (window.ferstAPI.minimizeWindow) await window.ferstAPI.minimizeWindow();
    } else if (act === 'close') {
      if (window.ferstAPI.closeWindow) await window.ferstAPI.closeWindow();
    } else if (act === 'maximize') {
      if (typeof window.ferstAPI.toggleAppFullscreen !== 'function') return;
      const r = await window.ferstAPI.toggleAppFullscreen(!state.appFullscreen);
      if (r && r.ok && typeof r.fullscreen === 'boolean') applyAppFullscreenUi(r.fullscreen);
    }
  } catch { /* окно уже закрывается */ }
}
function syncWindowHeight() {
  if (DOCK_MODE && IS_ELECTRON && window.ferstAPI && typeof window.ferstAPI.setCollapsed === 'function') {
    // Main сохраняет выбранный вид панели между запусками даже в полноэкранном режиме.
    window.ferstAPI.setCollapsed(document.body.classList.contains('dock-collapsed'));
  }
}

function setDockCollapsed(collapsed) {
  if (state.appFullscreen && collapsed) return; // в полноэкранном режиме чат всегда развёрнут
  const next = !!collapsed;
  document.body.classList.toggle('dock-collapsed', next);
  try { localStorage.setItem('ferst.dockCollapsed.v1', next ? '1' : '0'); } catch { /* */ }
  if (!next) scrollBottom(true);
  syncWindowHeight();
}

function initDock() {
  if (!DOCK_MODE) return;
  const strip = $('#dockStrip');
  const app = document.querySelector('.app');
  inputEl.placeholder = t('phIdleCompact'); // короткий placeholder для узкой панели

  // Кнопка «⋯» слева сверху (и в топбаре полноэкранного веб-вида): меню окна
  const menuBtn = $('#btnDockMenu');
  const menuBtnTop = $('#btnWinMenuTop');
  const winMenu = $('#dockWinMenu');
  const bindWinMenuBtn = (btn) => {
    if (!btn) return;
    btn.addEventListener('mousedown', (e) => e.stopPropagation());
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleDockWinMenu(btn);
    });
  };
  bindWinMenuBtn(menuBtn);
  bindWinMenuBtn(menuBtnTop);
  if (winMenu) {
    winMenu.addEventListener('mousedown', (e) => e.stopPropagation());
    winMenu.addEventListener('click', (e) => {
      const item = e.target.closest('[data-winact]');
      if (!item) return;
      e.preventDefault();
      e.stopPropagation();
      const act = item.dataset.winact;
      closeDockWinMenu();
      runDockWindowAction(act);
    });
    document.addEventListener('pointerdown', (e) => {
      const t = e.target;
      if (t && t.closest && (winMenu.contains(t) || t.closest('#btnDockMenu, #btnWinMenuTop'))) return;
      closeDockWinMenu();
    }, true);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDockWinMenu(); });
    window.addEventListener('blur', closeDockWinMenu);
    window.addEventListener('resize', closeDockWinMenu);
  }
  try { localStorage.removeItem('ferst.dockWide.v1'); } catch { /* */ }
  updateDockMenuUi();
  if (IS_ELECTRON && window.ferstAPI) {
    if (typeof window.ferstAPI.onFullscreenChanged === 'function') {
      window.ferstAPI.onFullscreenChanged((on) => applyAppFullscreenUi(on));
    }
    if (typeof window.ferstAPI.getAppFullscreen === 'function') {
      window.ferstAPI.getAppFullscreen().then((on) => { if (on) applyAppFullscreenUi(true); }).catch(() => {});
    }
  }

  // подавляем клик после перетаскивания (оба режима)
  let downPos = null;
  strip.addEventListener('mousedown', (e) => { downPos = { x: e.clientX, y: e.clientY }; });
  strip.addEventListener('mousemove', (e) => {
    if (!downPos || !(e.buttons & 1)) return;
    if (Math.abs(e.clientX - downPos.x) > 5 || Math.abs(e.clientY - downPos.y) > 5) {
      strip.dataset.suppressClick = '1';
      clearTimeout(strip._suppressTimer);
      strip._suppressTimer = setTimeout(() => delete strip.dataset.suppressClick, 300);
    }
  });

  // Перетаскивание панели (в Electron двигает окно нативно через -webkit-app-region,
  // здесь — фолбэк: сдвигаем .app внутри вьюпорта)
  if (!IS_ELECTRON) {
    let drag = null;
    strip.addEventListener('mousedown', (e) => {
      e.preventDefault();
      drag = { x: e.clientX, y: e.clientY, moved: false };
      const onMove = (ev) => {
        if (!drag) return;
        const dx = ev.clientX - drag.x;
        const dy = ev.clientY - drag.y;
        if (Math.abs(dx) > 3 || Math.abs(dy) > 3) drag.moved = true;
        if (drag.moved) app.style.transform = `translate(${dx}px, ${dy}px)`;
      };
      const onUp = () => {
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
        if (drag && drag.moved) {
          strip.dataset.suppressClick = '1';
          setTimeout(() => { delete strip.dataset.suppressClick; }, 250);
        }
        drag = null;
      };
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    });
  }

  // Клик по полоске: развернуть/свернуть чат (окно тянется за состоянии)
  strip.addEventListener('click', (e) => {
    if (e.target && e.target.closest && e.target.closest('#btnContextDock, #btnDockMenu')) return;
    if (strip.dataset.suppressClick) return;
    if (state.appFullscreen) return; // в полном экране полоска не сворачивает чат
    setDockCollapsed(!document.body.classList.contains('dock-collapsed'));
  });

  // Начало печати в свёрнутом состоянии — окно разворачивается
  inputEl.addEventListener('focus', () => {
    if (DOCK_MODE && document.body.classList.contains('dock-collapsed')) {
      setDockCollapsed(false);
    }
  });

  // Иконки под инпутом
  $('#dockIcons').addEventListener('click', (e) => {
    const btn = e.target.closest('.dock-ic, .dock-miniapps');
    if (!btn) return;
    const act = btn.dataset.act;
    if (act === 'new') newChat();
    else if (act === 'memory') openMemory();
    else if (act === 'cron') openCron();
    else if (act === 'processes') openProcesses();
    else if (act === 'miniapps') openMiniapps();
    else if (act === 'sessionws') openSessionWs();
    else if (act === 'settings') openSettings();
    else if (act === 'browser') browserTogglePanel();
    else if (act === 'history') openHistory();
    else if (act === 'library') openLibrary();
    else if (act === 'more') toggleMoreMenu(btn);
  });

  // Ручка растягивания окна по ширине (только Electron)
  const resizeHandle = $('#dockResize');
  if (IS_ELECTRON && resizeHandle && window.ferstAPI.resizeTo) {
    resizeHandle.addEventListener('pointerdown', async (e) => {
      e.preventDefault();
      try { resizeHandle.setPointerCapture(e.pointerId); } catch { /* */ }
      const w0 = await window.ferstAPI.getWidth();
      const x0 = e.screenX;
      let target = w0;
      let raf = null;
      const onMove = (ev) => {
        target = Math.max(380, Math.round(w0 + (ev.screenX - x0)));
        if (!raf) raf = requestAnimationFrame(() => { raf = null; window.ferstAPI.resizeTo(target); });
      };
      const onUp = () => {
        resizeHandle.removeEventListener('pointermove', onMove);
        resizeHandle.removeEventListener('pointerup', onUp);
        resizeHandle.removeEventListener('pointercancel', onUp);
        if (raf) { cancelAnimationFrame(raf); raf = null; }
        window.ferstAPI.resizeTo(target);
      };
      resizeHandle.addEventListener('pointermove', onMove);
      resizeHandle.addEventListener('pointerup', onUp);
      resizeHandle.addEventListener('pointercancel', onUp);
    });
  }
}

/* ---------- Библиотека — база знаний ---------- */
let libraryFiles = [];

async function openLibrary() {
  showModal('libraryModal');
  await renderLibrary();
}

/** Открыть подключённый файл библиотеки во встроенном браузере (читатель: документ, PDF/HTML или ZIM). */
async function openLibraryItemInBrowser(id) {
  if (!id) return;
  try {
    const r = await fetch(`/api/library/${encodeURIComponent(id)}/open`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(j.error || 'Не удалось открыть файл библиотеки');
    hideModal('libraryModal');
    openBrowserPanel({
      type: 'url', url: j.url, title: (j.file && j.file.name) || 'Библиотека', library: true,
    });
  } catch (e) {
    toast(e.message || 'Не удалось открыть файл библиотеки', true);
  }
}

async function renderLibrary() {
  let data = { files: [], stats: {} };
  try { data = await (await fetch('/api/library')).json(); } catch { /* */ }
  libraryFiles = data.files || [];
  const stats = data.stats || { active: true, files: libraryFiles.length, enabled: 0, chunks: 0 };
  const active = stats.active !== false;

  // Общий выключатель библиотеки
  const master = $('#libMasterToggle');
  if (master) master.checked = active;
  const masterBox = $('#libMasterBox');
  if (masterBox) masterBox.classList.toggle('off', !active);
  if ($('#libMasterLabel')) $('#libMasterLabel').textContent = active ? 'Библиотека включена' : 'Библиотека выключена';
  if ($('#libMasterInfo')) {
    $('#libMasterInfo').textContent = active
      ? `Агент видит включённые файлы: ${stats.enabled || 0} из ${stats.files || 0} · фрагментов: ${stats.chunks || 0}.`
      : `Агент не использует библиотеку — ни один из ${stats.files || 0} файлов ему не виден. Включи переключатель, чтобы вернуть.`;
  }

  const box = $('#libraryList');
  if (!box) return;
  box.classList.toggle('off', !active);
  if (!libraryFiles.length) {
    box.innerHTML = '<div class="sessions-empty">Библиотека пуста. Нажми «Добавить файлы» или «Подключить ZIM» — поддерживаются TXT, MD, PDF, EPUB, FB2, DOCX/DOC, ODT, RTF, MOBI/AZW/AZW3, HTML, XML, ZIP с книгами и ZIM (офлайн-вики Kiwix).</div>';
    return;
  }
  box.innerHTML = '';
  for (const f of libraryFiles) {
    const item = document.createElement('div');
    item.className = 'lib-item' + (f.enabled ? '' : ' off');
    const isZim = String(f.ext || '').toLowerCase() === 'zim';
    const meta = isZim
      ? `ZIM · ${fmtSize(f.size)} · заголовков: ${Number(f.articles || f.titles || 0).toLocaleString('ru-RU')}${f.totalArticles ? ' (статей в архиве: ' + Number(f.totalArticles).toLocaleString('ru-RU') + ')' : ''} · полный текст по запросу${f.path ? ' · по пути' : ''}`
      : `${String(f.ext || '').toUpperCase()} · ${fmtSize(f.size)} · ${Number(f.chars || 0).toLocaleString('ru-RU')} симв. · ${f.chunks || 0} фрагм.${f.path ? ' · по пути' : ''}`;
    const fullTitle = f.path ? `${f.name} — ${f.path}` : f.name;
    item.innerHTML =
      `<span class="lib-ic">${icon(f.ext === 'pdf' ? 'fileText' : f.ext === 'zim' ? 'globe' : 'book', 16)}</span>
       <div class="lib-info" title="Двойной клик — открыть в встроенном браузере">
         <b title="${escapeHtml(fullTitle)}">${escapeHtml(f.name)}</b>
         <span>${escapeHtml(meta)}</span>
         ${f.note ? `<em>${escapeHtml(f.note)}</em>` : ''}
       </div>
       <label class="switch" title="${f.enabled ? 'Включён — агент использует файл' : 'Выключен — агент не видит файл'}">
         <input type="checkbox" data-lib-toggle="${escapeHtml(f.id)}" ${f.enabled ? 'checked' : ''}>
         <span class="slider"></span>
       </label>
       <button class="lib-del" data-lib-del="${escapeHtml(f.id)}" title="Удалить из библиотеки">${icon('xmark', 13, 2)}</button>
       <button class="lib-open" data-lib-open="${escapeHtml(f.id)}" type="button" title="Открыть во встроенном браузере: читать текст, ZIM-статьи, PDF/HTML">${icon('book', 14)}<span>Открыть</span></button>`;
    box.appendChild(item);
  }
  box.querySelectorAll('[data-lib-open]').forEach((btn) =>
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openLibraryItemInBrowser(btn.dataset.libOpen);
    })
  );
  box.querySelectorAll('.lib-info').forEach((info) =>
    info.addEventListener('dblclick', () => {
      const id = info.closest('.lib-item')?.querySelector('[data-lib-open]')?.dataset.libOpen;
      if (id) openLibraryItemInBrowser(id);
    })
  );
  box.querySelectorAll('[data-lib-toggle]').forEach((cb) =>
    cb.addEventListener('change', async () => {
      const id = cb.dataset.libToggle;
      try {
        const r = await fetch(`/api/library/${encodeURIComponent(id)}/toggle`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: cb.checked }),
        });
        const j = await r.json();
        if (!r.ok || !j.ok) throw new Error(j.error || 'Ошибка');
        const f = libraryFiles.find((x) => x.id === id);
        if (f) f.enabled = cb.checked;
        const row = cb.closest('.lib-item');
        if (row) row.classList.toggle('off', !cb.checked);
        toast(cb.checked ? 'Файл включён — агент использует его как базу знаний' : 'Файл выключен — агент его не видит');
        refreshStatus();
      } catch (e) {
        cb.checked = !cb.checked;
        toast('Ошибка: ' + e.message, true);
      }
    })
  );
  box.querySelectorAll('[data-lib-del]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      const id = btn.dataset.libDel;
      const f = libraryFiles.find((x) => x.id === id);
      const yes = await showConfirm({
        title: 'Удалить файл из библиотеки?',
        text: `«${f ? f.name : id}» будет удалён из библиотеки и базы знаний.`,
        okLabel: 'Удалить',
      });
      if (!yes) return;
      try {
        const r = await fetch('/api/library/' + encodeURIComponent(id), { method: 'DELETE' });
        const j = await r.json();
        if (!r.ok || !j.ok) throw new Error(j.error || 'Ошибка');
        toast('Файл удалён из библиотеки');
      } catch (e) { toast('Ошибка: ' + e.message, true); }
      await renderLibrary();
      refreshStatus();
    })
  );
}

async function uploadLibraryFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;
  const prog = $('#libProgress');
  let okCount = 0;
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const isZim = /\.zim$/i.test(f.name || '');
    prog.textContent = isZim
      ? `Загрузка и индексация ZIM ${i + 1}/${files.length}: ${f.name}… (может занять время)`
      : `Загрузка ${i + 1}/${files.length}: ${f.name}…`;
    try {
      const r = await fetch('/api/library/upload', {
        method: 'POST',
        headers: { 'X-Filename': encodeURIComponent(f.name), 'Content-Type': 'application/octet-stream' },
        body: f,
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.ok) throw new Error(j.error || ('HTTP ' + r.status));
      okCount++;
    } catch (e) {
      toast(`Не удалось добавить «${f.name}»: ${e.message}`, true);
    }
  }
  prog.textContent = okCount ? `✅ Добавлено файлов: ${okCount}` : '';
  if (okCount) toast(`✅ В библиотеку добавлено: ${okCount}`);
  await renderLibrary();
  refreshStatus();
  setTimeout(() => { if (prog.textContent.startsWith('✅')) prog.textContent = ''; }, 4000);
}

/* ---------- Голос: настройки движков (STT/TTS), локальные Whisper/Silero, API и голосовой ассистент ---------- */
/* Чистые функции сравнения фраз и разбиения текста — в public/voice-core.js (window.FerstVoiceCore). */

const VOICE_DEFAULT_WAKE = {
  enabled: false,
  phrases: ['Ферст привет'],
  greeting: 'Привет! Слушаю.',
  followUpSec: 15,
  stopPhrases: ['стоп', 'хватит', 'замолчи', 'тише', 'отмена', 'остановись', 'прекрати', 'выключись', 'пока'],
  bargeIn: true,
  abortOnStop: true,
};
let voiceDraft = null;
let voiceCatalogCache = null;
let voiceCatalogPromise = null;
let voicePresetDrafts = { stt: null, tts: null }; // черновики полей выбранного шаблона в панели «+ Добавить движок»
let voiceInstallJobs = { stt: null, tts: null }; // последние задачи установки движков в один клик
let voiceInstallTimers = { stt: null, tts: null };
let voiceAutoStartDone = false;
let voiceWakeAutoLabel = '';

function voiceDefaultConfigClient() {
  const w = VOICE_DEFAULT_WAKE;
  return {
    input: { engineId: 'browser-stt' },
    output: { engineId: 'browser-tts', rate: 1, volume: 1 },
    wake: { ...w, phrases: w.phrases.slice(), stopPhrases: w.stopPhrases.slice() },
    engines: [
      { id: 'browser-stt', kind: 'stt', type: 'browser', name: 'Браузер (Web Speech API)', language: 'ru', apiKey: '', hasApiKey: false },
      { id: 'browser-tts', kind: 'tts', type: 'browser', name: 'Браузер (голоса системы)', language: 'ru', apiKey: '', hasApiKey: false },
    ],
  };
}
function cloneVoiceJson(obj) {
  try { return JSON.parse(JSON.stringify(obj)); } catch { return null; }
}
function normalizeVoiceClient(raw) {
  const base = voiceDefaultConfigClient();
  if (!raw || typeof raw !== 'object') return base;
  const src = cloneVoiceJson(raw) || {};
  const engines = Array.isArray(src.engines) ? src.engines.filter((e) => e && typeof e === 'object').map((e) => ({
    ...e,
    id: String(e.id || '').trim(),
    kind: e.kind === 'tts' ? 'tts' : 'stt',
    type: String(e.type || 'openai').toLowerCase(),
    name: String(e.name || e.type || ''),
    language: e.language || 'ru',
    apiKey: e.apiKey || '',
    hasApiKey: !!e.hasApiKey,
  })).filter((e) => e.id) : base.engines;
  const wakeSrc = src.wake && typeof src.wake === 'object' ? src.wake : {};
  const phrases = VoiceCore ? VoiceCore.parsePhraseList(wakeSrc.phrases, { maxItems: 12, maxLen: 160 }) : [];
  const stopPhrases = VoiceCore ? VoiceCore.parsePhraseList(wakeSrc.stopPhrases, { maxItems: 30, maxLen: 120 }) : [];
  const out = {
    input: { engineId: String((src.input && src.input.engineId) || '') },
    output: {
      engineId: String((src.output && src.output.engineId) || ''),
      rate: Math.min(2, Math.max(0.5, Number(src.output && src.output.rate) || 1)),
      volume: Math.min(1, Math.max(0, src.output && src.output.volume !== undefined ? Number(src.output.volume) : 1)),
    },
    wake: {
      enabled: wakeSrc.enabled === true,
      phrases: phrases.length ? phrases : base.wake.phrases,
      greeting: wakeSrc.greeting === undefined || wakeSrc.greeting === null ? base.wake.greeting : String(wakeSrc.greeting).slice(0, 500),
      followUpSec: Number.isFinite(Number(wakeSrc.followUpSec)) ? Math.min(300, Math.max(0, Math.round(Number(wakeSrc.followUpSec)))) : base.wake.followUpSec,
      stopPhrases: stopPhrases.length ? stopPhrases : base.wake.stopPhrases,
      bargeIn: wakeSrc.bargeIn !== false,
      abortOnStop: wakeSrc.abortOnStop !== false,
    },
    engines,
  };
  const fixActive = (kind) => {
    const cur = kind === 'stt' ? out.input.engineId : out.output.engineId;
    const list = out.engines.filter((e) => e.kind === kind);
    if (list.some((e) => e.id === cur)) return cur;
    const browser = list.find((e) => (kind === 'stt' ? 'browser-stt' : 'browser-tts') === e.id) || list[0];
    return browser ? browser.id : '';
  };
  out.input.engineId = fixActive('stt');
  out.output.engineId = fixActive('tts');
  return out;
}
function getVoiceConfig() {
  if (!state.voiceConfig) {
    const fromStatus = state.status && state.status.settings && state.status.settings.voice;
    state.voiceConfig = normalizeVoiceClient(fromStatus);
  }
  return state.voiceConfig;
}
function voiceWakeCfg(cfg) {
  const w = (cfg && cfg.wake) || {};
  return {
    enabled: w.enabled === true,
    phrases: Array.isArray(w.phrases) && w.phrases.length ? w.phrases : VOICE_DEFAULT_WAKE.phrases,
    greeting: w.greeting === undefined ? VOICE_DEFAULT_WAKE.greeting : String(w.greeting || ''),
    followUpSec: Number.isFinite(Number(w.followUpSec)) ? Math.max(0, Math.min(300, Number(w.followUpSec))) : VOICE_DEFAULT_WAKE.followUpSec,
    stopPhrases: Array.isArray(w.stopPhrases) && w.stopPhrases.length ? w.stopPhrases : VOICE_DEFAULT_WAKE.stopPhrases,
    bargeIn: w.bargeIn !== false,
    abortOnStop: w.abortOnStop !== false,
  };
}
function voiceEngineFor(cfg, kind, id) {
  const c = cfg || getVoiceConfig();
  const want = id !== undefined ? id : (kind === 'stt' ? (c.input && c.input.engineId) : (c.output && c.output.engineId));
  return (c.engines || []).find((e) => e.id === want && e.kind === kind) || null;
}
function voiceRuntimeKey(cfg) {
  const c = cfg || getVoiceConfig();
  try {
    return JSON.stringify({
      i: c.input && c.input.engineId,
      o: c.output && c.output.engineId,
      r: c.output && c.output.rate,
      v: c.output && c.output.volume,
      w: c.wake,
      e: (c.engines || []).map((x) => ({ id: x.id, kind: x.kind, type: x.type, language: x.language, voice: x.voice, name: x.name })),
    });
  } catch { return ''; }
}
function voiceBrowserRecognitionAvailable() {
  return !!(window.SpeechRecognition || window.webkitSpeechRecognition);
}
function voiceSynthAvailable() {
  return typeof window.speechSynthesis !== 'undefined' && typeof window.SpeechSynthesisUtterance !== 'undefined';
}
function voiceTtsPossible(cfg) {
  const eng = voiceEngineFor(cfg || getVoiceConfig(), 'tts');
  if (!eng) return false;
  if (eng.type === 'browser') return voiceSynthAvailable();
  return true;
}

/* ---------- Настройки → Голос: отрисовка и редактирование черновика ---------- */

const VOICE_TYPE_FIELDS = {
  stt: {
    browser: [],
    openai: ['baseUrl', 'path', 'apiKey', 'authMode', 'authHeader', 'model', 'language', 'prompt', 'timeoutMs'],
    whispercpp: ['command', 'modelPath', 'language', 'extraArgs', 'timeoutMs'],
    'faster-whisper': ['python', 'model', 'language', 'device', 'computeType', 'timeoutMs'],
    'whispercpp-server': ['baseUrl', 'path', 'apiKey', 'authMode', 'authHeader', 'language', 'responseField', 'timeoutMs'],
    http: ['baseUrl', 'apiKey', 'authMode', 'authHeader', 'model', 'language', 'audioField', 'fieldsTemplate', 'responseField', 'timeoutMs'],
    command: ['command', 'model', 'language', 'timeoutMs'],
  },
  tts: {
    browser: [],
    openai: ['baseUrl', 'path', 'apiKey', 'authMode', 'authHeader', 'model', 'voice', 'format', 'language', 'speed', 'timeoutMs'],
    silero: ['python', 'voice', 'language', 'sampleRate', 'timeoutMs'],
    http: ['baseUrl', 'apiKey', 'authMode', 'authHeader', 'model', 'voice', 'format', 'language', 'requestTemplate', 'responseType', 'responseField', 'timeoutMs'],
    command: ['command', 'model', 'voice', 'format', 'language', 'speed', 'timeoutMs'],
  },
};

const VOICE_TYPE_INFO = {
  stt: {
    browser: ['Web Speech API (браузер)', 'Распознавание средствами браузера: в Chrome/Edge работает через сервис Google, в Electron может быть недоступно. Для полностью локальной работы выберите Whisper.'],
    openai: ['OpenAI-совместимый API', 'POST multipart на /audio/transcriptions: OpenAI, Groq, faster-whisper-server, Speaches, локальные обёртки Whisper. Укажите базовый URL (например, http://127.0.0.1:8000/v1) или полный адрес endpoint.'],
    whispercpp: ['Whisper.cpp (локально)', 'Локальный бинарник whisper-cli (или main) и файл модели ggml (.bin/.gguf). Аудио конвертируется в WAV 16 кГц встроенным ffmpeg.'],
    'faster-whisper': ['faster-whisper (локально, Python)', 'Кнопка «Установить в один клик» сама скачает faster-whisper и выбранную модель в папку данных, настроит Python и подключит движок. Для ручной настройки можно указать свой Python и путь к локальной папке модели.'],
    'whispercpp-server': ['whisper.cpp server', 'HTTP-сервер whisper.cpp: multipart-запрос на /inference. Подходит для запуска на другом ПК или в Docker.'],
    http: ['Свой HTTP API', 'POST multipart с аудиофайлом. Настройте имя поля файла, дополнительные поля формы (шаблон JSON с {{model}}, {{lang}}) и путь к тексту в ответе.'],
    command: ['Своя команда / CLI', 'Любой локальный распознаватель: шаблон команды с {input} (WAV-файл), {output} (файл для текста), {lang}, {model}. Плейсхолдеры берутся в кавычки автоматически.'],
  },
  tts: {
    browser: ['Голоса браузера (SpeechSynthesis)', 'Озвучивание голосами системы офлайн, без моделей и ключей. Доступно в браузере и Electron (голоса ОС).'],
    openai: ['OpenAI-совместимый API', 'POST JSON на /audio/speech с полями model, input, voice, response_format. Подходит OpenAI, openedai-speech, Kokoro-FastAPI и другим совместимым серверам.'],
    silero: ['Silero (локально, Python)', 'Кнопка «Установить в один клик» сама скачает PyTorch (CPU), numpy и последнюю версию модели Silero, настроит и подключит движок. Версия модели всегда определяется автоматически (самая свежая). Голоса v5_ru: aidar, baya, kseniya, xenia, eugene, random.'],
    http: ['Свой HTTP API / сервер Silero', 'POST JSON по шаблону запроса. Ответ — аудио (бинарный), JSON с base64-аудио или JSON со ссылкой на аудио. Подходит для локальных Silero-серверов и других TTS.'],
    command: ['Своя команда / CLI', 'Piper, Coqui, Silero CLI, edge-tts и др. Шаблон команды с {text}, {out} (файл аудио), {voice}, {model}, {lang}, {rate}, {format}; плейсхолдеры берутся в кавычки автоматически.'],
  },
};

function voiceTypeSummary(kind, type) {
  const info = VOICE_TYPE_INFO[kind] && VOICE_TYPE_INFO[kind][type];
  return info ? info[0] : type;
}
function voiceEngineInfoText(kind, engine) {
  if (!engine) return 'Движок не выбран. Нажмите «+ Добавить движок», чтобы создать движок распознавания.';
  const info = VOICE_TYPE_INFO[kind] && VOICE_TYPE_INFO[kind][engine.type];
  return info ? `${info[0]} — ${info[1]}` : '';
}

async function loadVoiceCatalog(force = false) {
  if (voiceCatalogCache && !force) return voiceCatalogCache;
  if (voiceCatalogPromise && !force) return voiceCatalogPromise;
  voiceCatalogPromise = (async () => {
    try {
      const r = await fetch('/api/voice/catalog');
      const j = await r.json();
      if (r.ok && j && j.ok) voiceCatalogCache = j;
    } catch { /* каталог необязателен для базовой работы */ }
    voiceCatalogPromise = null;
    return voiceCatalogCache;
  })();
  return voiceCatalogPromise;
}

function activeVoiceDraftEngine(kind) {
  if (!voiceDraft) return null;
  const id = kind === 'stt' ? voiceDraft.input.engineId : voiceDraft.output.engineId;
  return (voiceDraft.engines || []).find((e) => e.id === id && e.kind === kind) || null;
}

function voiceFieldMeta(kind, engine, key) {
  const type = engine && engine.type;
  switch (key) {
    case 'baseUrl':
      return {
        label: 'Адрес API (URL)',
        ph: type === 'http' ? (kind === 'tts' ? 'http://127.0.0.1:8000/tts' : 'https://host/v1/audio/transcriptions') : 'https://api.openai.com/v1',
        hint: type === 'http'
          ? 'Полный URL endpoint, на который отправляется запрос (путь не добавляется).'
          : 'Базовый адрес вида https://host/v1 — путь /audio/... добавится автоматически; можно указать и полный адрес endpoint.',
        mono: true,
      };
    case 'path':
      return {
        label: 'Путь endpoint (необязательно)',
        ph: type === 'whispercpp-server' ? '/inference' : (kind === 'stt' ? '/audio/transcriptions' : '/audio/speech'),
        hint: 'Добавляется к адресу API, если адрес ещё не заканчивается этим путём. Пусто — путь по умолчанию.',
        mono: true,
      };
    case 'apiKey':
      return { label: 'API-ключ', type: 'password', ph: 'sk-… (если движок требует ключ)', hint: '' };
    case 'authMode':
      return { label: 'Авторизация', type: 'select', options: [['bearer', 'Bearer (Authorization: Bearer …)'], ['header', 'Свой заголовок (например, xi-api-key)'], ['none', 'Без авторизации (ключ не отправлять)']], hint: '' };
    case 'authHeader':
      return { label: 'Имя заголовка для ключа', ph: 'xi-api-key', hint: 'Используется при авторизации «Свой заголовок».' };
    case 'model': {
      if (kind === 'stt') {
        const ph = type === 'faster-whisper' ? 'small / base / medium / large-v3 или путь к папке' : (type === 'whispercpp' ? 'необязательно (модель задаётся файлом)' : 'whisper-1 / whisper-large-v3-turbo');
        return { label: 'Модель распознавания', ph, hint: type === 'faster-whisper' ? 'Имя модели faster-whisper или путь к локальной папке с весами.' : '' };
      }
      if (type === 'silero') return { label: 'Модель синтеза', ph: 'latest', hint: 'Silero всегда использует последнюю версию модели — определяется автоматически.' };
      const ph = type === 'http' ? 'v5_5_ru / tts-1 / модель сервера' : 'tts-1 / gpt-4o-mini-tts';
      return { label: 'Модель синтеза', ph, hint: '' };
    }
    case 'voice':
      return {
        label: 'Голос',
        ph: type === 'silero' || type === 'http' ? 'xenia / aidar / baya / kseniya / eugene' : 'alloy / nova / shimmer',
        hint: type === 'silero' ? 'Доступные голоса Silero v5_ru: aidar, baya, kseniya, xenia, eugene, random.' : 'Голос передаётся в движок как voice / speaker / {{voice}}.',
      };
    case 'format':
      return { label: 'Формат аудио', type: 'select', options: [['mp3', 'mp3'], ['wav', 'wav'], ['ogg', 'ogg'], ['opus', 'opus'], ['flac', 'flac'], ['m4a', 'm4a'], ['aac', 'aac'], ['pcm', 'pcm']], hint: 'Для CLI-команды определяет расширение файла {out}.' };
    case 'language':
      return { label: 'Язык (код ISO: ru, en, de…)', ph: 'ru', hint: 'Для распознавания — язык речи; для синтеза — язык текста/голоса.' };
    case 'prompt':
      return { label: 'Подсказка для распознавания (prompt, необязательно)', type: 'textarea', rows: 2, ph: 'Например: INFINITY-AGENT, имена и термины…', hint: 'Передаётся в OpenAI-совместимый API как prompt.' };
    case 'command': {
      if (type === 'whispercpp') return { label: 'Исполняемый файл whisper.cpp', ph: 'whisper-cli или C:\\tools\\whisper.cpp\\whisper-cli.exe', hint: 'Если whisper-cli не в PATH — укажите полный путь к whisper-cli.exe / main.exe.', mono: true };
      if (kind === 'stt') return { label: 'Команда распознавания (шаблон)', type: 'textarea', rows: 2, mono: true, ph: 'python transcribe.py {input} {output} --lang {lang}', hint: 'Плейсхолдеры (без кавычек): {input} — WAV-файл, {output} — файл для текста, {lang}, {model}, {dir}. Если {output} не создан, берётся stdout.' };
      return { label: 'Команда синтеза (шаблон)', type: 'textarea', rows: 2, mono: true, ph: 'piper --model {model} --output_file {out} --text {text}', hint: 'Плейсхолдеры (без кавычек): {text}, {out} — файл аудио, {voice}, {model}, {lang}, {rate}, {format}. Плейсхолдеры автоматически берутся в кавычки.' };
    }
    case 'modelPath':
      return { label: 'Файл модели Whisper (.bin / .gguf)', ph: 'C:\\models\\ggml-base.bin', hint: 'Модель ggml для whisper.cpp (например, ggml-base.bin, ggml-small.bin, ggml-large-v3-turbo.bin).', mono: true };
    case 'extraArgs':
      return { label: 'Доп. аргументы whisper-cli (необязательно)', ph: '--beam-size 3 --threads 8', hint: 'Добавляются к вызову whisper-cli как есть.', mono: true };
    case 'python':
      return { label: 'Python (путь к python.exe / python3)', ph: 'Пусто — автоопределение (встроенный, затем системный)', hint: 'Заполняется автоматически при установке в один клик; можно указать свой Python из venv с зависимостями.', mono: true };
    case 'device':
      return { label: 'Устройство', type: 'select', options: [['auto', 'auto (CUDA, если доступно, иначе CPU)'], ['cpu', 'CPU'], ['cuda', 'CUDA']], hint: '' };
    case 'computeType':
      return { label: 'Точность вычислений', type: 'select', options: [['auto', 'auto'], ['int8', 'int8 (CPU)'], ['float16', 'float16 (CUDA)'], ['float32', 'float32']], hint: '' };
    case 'sampleRate':
      return { label: 'Частота дискретизации, Гц', type: 'number', ph: '48000', min: 8000, max: 96000, step: 1000, hint: 'Silero v5_ru поддерживает 48000 Гц.' };
    case 'audioField':
      return { label: 'Имя поля с аудиофайлом (multipart)', ph: 'file', hint: 'Поле, в которое вкладывается записанный звук.' };
    case 'fieldsTemplate':
      return { label: 'Доп. поля формы (JSON, необязательно)', type: 'textarea', rows: 2, mono: true, ph: '{"model":"{{model}}","language":"{{lang}}"}', hint: 'Шаблон JSON: значения подставляются как текстовые поля multipart. Доступны {{model}}, {{lang}}.' };
    case 'requestTemplate':
      return { label: 'Шаблон JSON-запроса', type: 'textarea', rows: 3, mono: true, ph: '{"text":"{{text}}","speaker":"{{voice}}","sample_rate":48000}', hint: 'Доступны {{text}}, {{voice}}, {{model}}, {{lang}}, {{format}}, {{speed}}. Текст экранируется для JSON автоматически.' };
    case 'responseType':
      return { label: 'Тип ответа движка', type: 'select', options: [['audio', 'Аудио (бинарный ответ)'], ['json-base64', 'JSON с base64-аудио'], ['json-url', 'JSON со ссылкой на аудио']], hint: '' };
    case 'responseField':
      return { label: 'Поле в JSON-ответе (необязательно)', ph: kind === 'stt' ? 'text / data.text' : 'audio / data.audio / url', hint: 'Путь к полю через точку; пусто — поиск по типичным именам (text, result, transcription, data…).' };
    case 'speed':
      return { label: 'Скорость синтеза движком (0.25–4)', type: 'number', ph: '1', min: 0.25, max: 4, step: 0.05, hint: 'Дополнительно общая скорость речи из ползунка применяется при воспроизведении.' };
    case 'timeoutMs':
      return { label: 'Таймаут запроса, мс', type: 'number', ph: '120000', min: 5000, max: 1800000, step: 1000, hint: 'Первый запуск локальной модели может занимать минуты.' };
    default:
      return { label: key, ph: '', hint: '' };
  }
}

function voiceEngineFieldHtml(kind, engine, key, idPrefix = kind) {
  const meta = voiceFieldMeta(kind, engine, key);
  const raw = engine[key];
  const val = raw === undefined || raw === null ? '' : String(raw);
  const idAttr = `${idPrefix}-ve-${key}`;
  if (key === 'apiKey') {
    const hasSaved = !!engine.hasApiKey && !engine.clearApiKey;
    const ph = hasSaved ? `Ключ сохранён (${engine.apiKeyHint || '••••'}) — оставьте пустым, чтобы не менять` : 'Введите API-ключ (хранится локально на сервере)';
    let status = '';
    if (engine.clearApiKey) status = '<span class="voice-key-status err">Ключ будет удалён при сохранении.</span>';
    else if (hasSaved && !String(engine.apiKey || '').trim()) status = `<span class="voice-key-status saved">Ключ сохранён (${escapeHtml(engine.apiKeyHint || '••••')}); поле пустое — ключ останется прежним.</span>`;
    else if (hasSaved) status = '<span class="voice-key-status">Введён новый ключ — он заменит сохранённый при сохранении.</span>';
    else status = '<span class="voice-key-status">Ключ хранится только в локальных настройках профиля и не показывается после сохранения.</span>';
    return `<label class="field" for="${idAttr}"><span>${escapeHtml(meta.label)}</span>
      <div class="voice-key-row">
        <input type="password" id="${idAttr}" data-ve-key="apiKey" value="${escapeHtml(engine.apiKey || '')}" placeholder="${escapeHtml(ph)}" spellcheck="false" autocomplete="new-password">
        ${engine.hasApiKey && !engine.clearApiKey ? '<button class="btn" type="button" data-ve-clear-key="1">Очистить ключ</button>' : ''}
      </div>
      ${status}
      ${meta.hint ? `<div class="voice-field-hint">${escapeHtml(meta.hint)}</div>` : ''}
    </label>`;
  }
  let control = '';
  if (meta.type === 'select') {
    const opts = (meta.options || []).map(([v, label]) => `<option value="${escapeHtml(v)}"${val === v ? ' selected' : ''}>${escapeHtml(label)}</option>`).join('');
    control = `<select id="${idAttr}" data-ve-key="${key}">${opts}</select>`;
  } else if (meta.type === 'textarea') {
    control = `<textarea id="${idAttr}" data-ve-key="${key}" rows="${meta.rows || 2}" class="${meta.mono ? 'voice-mono' : ''}" spellcheck="false" placeholder="${escapeHtml(meta.ph || '')}">${escapeHtml(val)}</textarea>`;
  } else {
    const type = meta.type === 'number' || meta.type === 'password' ? meta.type : 'text';
    const attrs = [
      `id="${idAttr}"`, 'data-ve-key="' + key + '"', `type="${type}"`,
      `value="${escapeHtml(val)}"`, `placeholder="${escapeHtml(meta.ph || '')}"`,
      meta.mono ? 'class="voice-mono"' : '', 'spellcheck="false"', 'autocomplete="off"',
      meta.min !== undefined ? `min="${meta.min}"` : '', meta.max !== undefined ? `max="${meta.max}"` : '', meta.step !== undefined ? `step="${meta.step}"` : '',
    ].filter(Boolean).join(' ');
    control = `<input ${attrs}>`;
  }
  return `<label class="field" for="${idAttr}"><span>${escapeHtml(meta.label)}</span>${control}${meta.hint ? `<div class="voice-field-hint">${escapeHtml(meta.hint)}</div>` : ''}</label>`;
}

const VOICE_INSTALL_MODELS_FALLBACK = [
  { id: 'tiny', label: 'tiny — ~75 МБ (самая быстрая)' },
  { id: 'base', label: 'base — ~145 МБ' },
  { id: 'small', label: 'small — ~480 МБ (рекомендуется)' },
  { id: 'medium', label: 'medium — ~1.5 ГБ' },
  { id: 'large-v3', label: 'large-v3 — ~3.1 ГБ (лучшее качество)' },
  { id: 'large-v3-turbo', label: 'large-v3-turbo — ~1.6 ГБ (быстрая и точная)' },
];

function voiceInstallTargetFor(kind, engine) {
  if (!engine) return '';
  if (kind === 'stt' && engine.type === 'faster-whisper') return 'whisper';
  if (kind === 'tts' && engine.type === 'silero') return 'silero';
  return '';
}
function voiceInstallModels() {
  const fromCatalog = voiceCatalogCache && voiceCatalogCache.install && voiceCatalogCache.install.whisper && voiceCatalogCache.install.whisper.models;
  return Array.isArray(fromCatalog) && fromCatalog.length ? fromCatalog : VOICE_INSTALL_MODELS_FALLBACK;
}
function voiceInstallStatusState(kind) {
  const job = voiceInstallJobs[kind];
  if (!job) return { text: '', cls: '', running: false, job: null };
  if (job.status === 'done') return { text: job.message || 'Готово', cls: 'ok', running: false, job };
  if (job.status === 'error') return { text: 'Ошибка установки: ' + (job.error || job.message || 'неизвестная ошибка'), cls: 'err', running: false, job };
  const msg = job.message || 'Установка…';
  const tail = job.lastLine && job.lastLine !== msg ? ' · ' + job.lastLine.slice(0, 160) : '';
  return { text: msg + tail, cls: 'running', running: true, job };
}
function voiceInstallHtml(kind, engine) {
  const target = voiceInstallTargetFor(kind, engine);
  if (!target) return '';
  const st = voiceInstallStatusState(kind);
  const job = st.job;
  let controls = '';
  if (target === 'whisper') {
    const models = voiceInstallModels();
    let want = (job && job.status === 'running' && job.model) || (engine && engine.model) || '';
    if (!models.some((m) => m.id === want)) {
      want = (voiceCatalogCache && voiceCatalogCache.install && voiceCatalogCache.install.whisper && voiceCatalogCache.install.whisper.defaultModel) || 'small';
    }
    if (!models.some((m) => m.id === want)) want = models[0] ? models[0].id : 'small';
    const opts = models.map((m) => `<option value="${escapeHtml(m.id)}"${m.id === want ? ' selected' : ''}>${escapeHtml(m.label || m.id)}</option>`).join('');
    controls += `<label class="field voice-install-model"><span>Модель Whisper для установки</span><select data-voice-install-model="whisper"${st.running ? ' disabled' : ''}>${opts}</select></label>`;
  } else {
    const ver = job && job.version ? ` (${escapeHtml(job.version)})` : '';
    controls += `<div class="voice-install-auto">Модель Silero: <b>последняя версия</b>${ver} — выбирается автоматически</div>`;
  }
  const btnLabel = st.running ? 'Установка…' : 'Установить в один клик';
  const sub = target === 'whisper'
    ? 'Скачает faster-whisper и выбранную модель в папку данных, настроит Python и подключит движок как активный для распознавания.'
    : 'Скачает PyTorch (CPU) и numpy, загрузит последнюю версию Silero, настроит и подключит движок как активный для синтеза.';
  return `<div class="voice-install-box" data-voice-install-box="${target}">
    <div class="voice-install-head"><b>Установка в один клик</b><span>${escapeHtml(sub)}</span></div>
    <div class="voice-install-row">${controls}
      <button class="btn primary voice-install-btn" type="button" data-voice-install="${target}" data-install-kind="${kind}"${st.running ? ' disabled' : ''}>${escapeHtml(btnLabel)}</button>
    </div>
    <div class="field-note voice-install-status${st.cls ? ' ' + st.cls : ''}" data-voice-install-status="${kind}"${job && job.logTail ? ` title="${escapeHtml(job.logTail)}"` : ''}>${escapeHtml(st.text)}</div>
  </div>`;
}
function refreshVoiceInstallUi(kind) {
  const target = kind === 'stt' ? 'whisper' : 'silero';
  const st = voiceInstallStatusState(kind);
  document.querySelectorAll(`[data-voice-install-status="${kind}"]`).forEach((el) => {
    el.textContent = st.text;
    el.className = 'field-note voice-install-status' + (st.cls ? ' ' + st.cls : '');
    el.title = st.job && st.job.logTail ? st.job.logTail : '';
  });
  document.querySelectorAll(`[data-voice-install="${target}"]`).forEach((btn) => {
    btn.disabled = st.running;
    btn.textContent = st.running ? 'Установка…' : 'Установить в один клик';
  });
  document.querySelectorAll(`[data-voice-install-model="${target}"]`).forEach((sel) => {
    sel.disabled = st.running;
    if (st.job && st.job.status === 'running' && st.job.model) sel.value = st.job.model;
  });
}
function applyVoiceInstallResult(kind, result) {
  if (!result) return;
  if (result.voice) state.voiceConfig = normalizeVoiceClient(result.voice);
  const engRaw = result.engine;
  if (engRaw && voiceDraft) {
    const eng = cloneVoiceJson(engRaw) || engRaw;
    const list = voiceDraft.engines || (voiceDraft.engines = []);
    let cur = list.find((e) => e.id === eng.id && e.kind === kind);
    if (!cur) {
      cur = { ...eng, apiKey: '' };
      list.push(cur);
    } else {
      const keepName = cur.name;
      Object.assign(cur, eng);
      if (keepName) cur.name = keepName;
    }
    if (kind === 'stt') voiceDraft.input.engineId = cur.id; else voiceDraft.output.engineId = cur.id;
    voicePresetDrafts[kind] = null;
    openVoiceAddBox(kind, false);
    renderVoiceEngineSelect(kind);
    renderVoiceFields(kind);
    clearVoiceTestInfo(kind);
    updateVoiceSupportInfo(voiceDraft);
    const info = $(kind === 'stt' ? '#voiceSttTestInfo' : '#voiceTtsTestInfo');
    if (info) {
      const label = result.target === 'silero'
        ? `Silero (${result.version || 'последняя версия'})`
        : `Whisper (${result.model || 'модель'})`;
      info.className = 'field-note voice-test-info ok';
      info.textContent = `${label} установлен и подключён как активный движок. Настройки сохранены на сервере; нажмите «Сохранить», чтобы применить остальные изменения.`;
    }
  }
}
function scheduleVoiceInstallPoll(kind, jobId) {
  if (voiceInstallTimers[kind]) { clearTimeout(voiceInstallTimers[kind]); voiceInstallTimers[kind] = null; }
  const tick = async () => {
    voiceInstallTimers[kind] = null;
    try {
      const r = await fetch('/api/voice/install/status?id=' + encodeURIComponent(jobId));
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.ok || !j.job) throw new Error(j.error || ('HTTP ' + r.status));
      const job = j.job;
      const cur = voiceInstallJobs[kind];
      if (cur && cur.jobId && cur.jobId !== jobId) return;
      voiceInstallJobs[kind] = job;
      refreshVoiceInstallUi(kind);
      if (job.status === 'running') { voiceInstallTimers[kind] = setTimeout(tick, 1000); return; }
      if (job.status === 'done') {
        applyVoiceInstallResult(kind, job.result);
        toast(job.message || 'Движок установлен');
      } else {
        toast('Ошибка установки: ' + (job.error || job.message || 'неизвестная ошибка'), true);
      }
    } catch (e) {
      const cur = voiceInstallJobs[kind];
      if (cur && cur.jobId && cur.jobId !== jobId) return;
      voiceInstallJobs[kind] = { ...(cur || {}), status: 'error', error: (e && e.message) || String(e) };
      refreshVoiceInstallUi(kind);
      toast('Ошибка установки: ' + ((e && e.message) || e), true);
    }
  };
  voiceInstallTimers[kind] = setTimeout(tick, 600);
}
async function startVoiceInstallUi(kind, target, scope, box) {
  if (!voiceDraft) return;
  const modelSel = box ? box.querySelector('[data-voice-install-model="whisper"]') : null;
  const model = target === 'whisper' ? ((modelSel && modelSel.value) || 'small') : '';
  let engineId = '';
  let python = '';
  if (target === 'whisper') {
    const eng = scope === 'active' ? activeVoiceDraftEngine('stt') : (voicePresetDrafts.stt && voicePresetDrafts.stt.engine);
    if (eng && eng.id) engineId = eng.id;
    if (eng && eng.python) python = eng.python;
    if (eng) eng.model = model;
  } else if (target === 'silero') {
    const eng = scope === 'active' ? activeVoiceDraftEngine('tts') : (voicePresetDrafts.tts && voicePresetDrafts.tts.engine);
    if (eng && eng.id) engineId = eng.id;
    if (eng && eng.python) python = eng.python;
  }
  if (voiceInstallTimers[kind]) { clearTimeout(voiceInstallTimers[kind]); voiceInstallTimers[kind] = null; }
  voiceInstallJobs[kind] = { target, kind, model: target === 'whisper' ? model : null, status: 'running', stage: 'queued', message: 'Запуск установки…', lastLine: '', logTail: '' };
  refreshVoiceInstallUi(kind);
  try {
    const res = await fetch('/api/voice/install', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target, kind, model, engineId, python }),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || !j.ok || !j.job) throw new Error(j.error || ('HTTP ' + res.status));
    voiceInstallJobs[kind] = j.job;
    refreshVoiceInstallUi(kind);
    scheduleVoiceInstallPoll(kind, j.job.jobId);
  } catch (e) {
    voiceInstallJobs[kind] = { ...(voiceInstallJobs[kind] || {}), status: 'error', error: (e && e.message) || String(e) };
    refreshVoiceInstallUi(kind);
    toast('Не удалось запустить установку: ' + ((e && e.message) || e), true);
  }
}
async function resumeVoiceInstallJobs() {
  try {
    const r = await fetch('/api/voice/install/status');
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok || !Array.isArray(j.jobs)) return;
    let changed = false;
    for (const job of j.jobs) {
      if (!job || job.status !== 'running') continue;
      const kind = job.target === 'silero' ? 'tts' : 'stt';
      if (voiceInstallTimers[kind]) continue;
      voiceInstallJobs[kind] = job;
      scheduleVoiceInstallPoll(kind, job.jobId);
      changed = true;
    }
    if (changed && voiceDraft) {
      renderVoiceFields('stt');
      renderVoiceFields('tts');
      renderVoicePresetFields('stt');
      renderVoicePresetFields('tts');
    }
  } catch { /* статус установки необязателен */ }
}

function renderVoiceFields(kind) {
  const box = $(kind === 'stt' ? '#voiceSttFields' : '#voiceTtsFields');
  const info = $(kind === 'stt' ? '#voiceSttEngineInfo' : '#voiceTtsEngineInfo');
  if (!voiceDraft || !box) return;
  const engine = activeVoiceDraftEngine(kind);
  if (info) info.textContent = voiceEngineInfoText(kind, engine);
  if (!engine) {
    box.innerHTML = '<div class="field-note">Движок не выбран. Нажмите «+ Добавить движок».</div>';
    return;
  }
  const keys = (VOICE_TYPE_FIELDS[kind] && VOICE_TYPE_FIELDS[kind][engine.type]) || [];
  const installHtml = voiceInstallHtml(kind, engine);
  if (!keys.length) {
    box.innerHTML = '<div class="field-note">У этого движка нет дополнительных настроек — он работает средствами браузера.</div>';
    return;
  }
  box.innerHTML = installHtml + keys.map((key) => voiceEngineFieldHtml(kind, engine, key)).join('');
}

function renderVoiceEngineSelect(kind) {
  const sel = $(kind === 'stt' ? '#setVoiceSttEngine' : '#setVoiceTtsEngine');
  if (!sel || !voiceDraft) return;
  const list = (voiceDraft.engines || []).filter((e) => e.kind === kind);
  const curKey = kind === 'stt' ? 'input' : 'output';
  let cur = voiceDraft[curKey].engineId;
  if (!list.some((e) => e.id === cur)) {
    const fallback = list.find((e) => e.id === (kind === 'stt' ? 'browser-stt' : 'browser-tts')) || list[0] || null;
    cur = fallback ? fallback.id : '';
    voiceDraft[curKey].engineId = cur;
  }
  sel.innerHTML = list.length
    ? list.map((e) => `<option value="${escapeHtml(e.id)}"${e.id === cur ? ' selected' : ''}>${escapeHtml(e.name || e.id)} · ${escapeHtml(voiceTypeSummary(kind, e.type))}</option>`).join('')
    : '<option value="">— движков нет —</option>';
  sel.value = cur || '';
  const delBtn = $(kind === 'stt' ? '#btnVoiceSttDelete' : '#btnVoiceTtsDelete');
  if (delBtn) delBtn.disabled = !list.length;
  const testBtn = $(kind === 'stt' ? '#btnVoiceSttTest' : '#btnVoiceTtsTest');
  if (testBtn) testBtn.disabled = !list.length;
}

function voicePresetFallbackHint(preset) {
  return (preset && (preset.hint || preset.label)) || '';
}
const VOICE_PRESET_FALLBACK = {
  stt: [
    { key: 'browser', label: 'Браузер (Web Speech API)', hint: 'Распознавание средствами браузера; в Electron может быть недоступно.' },
    { key: 'openai', label: 'API распознавания (OpenAI-совместимый)', hint: 'OpenAI Whisper API, Groq, faster-whisper-server, Speaches, whisper.cpp server и др.' },
    { key: 'whispercpp', label: 'Whisper локально (whisper.cpp)', hint: 'Локальный бинарник whisper-cli/main и файл модели ggml (.bin/.gguf).' },
    { key: 'faster-whisper', label: 'Whisper локально (faster-whisper, Python)', hint: 'Нужен Python с пакетом faster-whisper (pip install faster-whisper).' },
    { key: 'whispercpp-server', label: 'whisper.cpp server (/inference)', hint: 'HTTP-сервер whisper.cpp: multipart-запрос на /inference.' },
    { key: 'http', label: 'Свой HTTP API распознавания', hint: 'POST multipart с аудиофайлом; поля формы и путь к тексту настраиваются.' },
    { key: 'command', label: 'Своя команда / локальная модель (CLI)', hint: 'Любой CLI-распознаватель: шаблон команды с {input}, {output}, {lang}, {model}.' },
  ],
  tts: [
    { key: 'browser', label: 'Браузер (голоса системы)', hint: 'SpeechSynthesis: офлайн, без моделей и ключей.' },
    { key: 'openai', label: 'API синтеза (OpenAI-совместимый)', hint: 'OpenAI /v1/audio/speech, локальные обёртки Kokoro, openedai-speech и др.' },
    { key: 'silero', label: 'Silero локально (Python / torch)', hint: 'Запускает tools/voice/silero_tts.py в Python с torch.' },
    { key: 'http', label: 'Silero / TTS HTTP-сервер (JSON)', hint: 'HTTP TTS с JSON-запросом; настройте шаблон запроса и тип ответа.' },
    { key: 'command', label: 'Своя команда / локальная модель (CLI)', hint: 'Piper, Coqui, Silero CLI, edge-tts и др.: шаблон команды с {text}, {out}.' },
  ],
};
function voicePresetList(kind) {
  const fromCatalog = (voiceCatalogCache && voiceCatalogCache.presets && voiceCatalogCache.presets[kind]) || [];
  if (fromCatalog.length) return fromCatalog;
  return (VOICE_PRESET_FALLBACK[kind] || []).map((p) => ({
    ...p, fallback: true,
    engine: { id: '', kind, type: p.key, name: p.label, language: 'ru', authMode: p.key === 'openai' ? 'bearer' : 'none', timeoutMs: 120000 },
  }));
}
function renderVoicePresetList(kind, list) {
  const box = $(kind === 'stt' ? '#voiceSttPresetList' : '#voiceTtsPresetList');
  const sel = $(kind === 'stt' ? '#voiceSttPreset' : '#voiceTtsPreset');
  if (!box) return;
  const cur = sel ? sel.value : '';
  box.innerHTML = (list || []).map((p) => `<button type="button" class="voice-preset-chip${p.key === cur ? ' active' : ''}" data-voice-preset-kind="${escapeHtml(kind)}" data-voice-preset-key="${escapeHtml(p.key)}" title="${escapeHtml(p.hint || p.label)}">${escapeHtml(p.label)}</button>`).join('');
}
function renderVoicePresets(kind) {
  const sel = $(kind === 'stt' ? '#voiceSttPreset' : '#voiceTtsPreset');
  if (!sel) return;
  const list = voicePresetList(kind);
  const prev = sel.value;
  sel.innerHTML = list.map((p) => `<option value="${escapeHtml(p.key)}">${escapeHtml(p.label)}</option>`).join('');
  if (prev && list.some((p) => p.key === prev)) sel.value = prev;
  const cur = sel.value || (list[0] && list[0].key) || '';
  renderVoicePresetList(kind, list);
  syncVoicePresetHint(kind);
}
function selectedVoicePreset(kind) {
  const sel = $(kind === 'stt' ? '#voiceSttPreset' : '#voiceTtsPreset');
  const key = sel ? sel.value : '';
  const list = voicePresetList(kind);
  return list.find((p) => p.key === key) || list[0] || null;
}
function renderVoicePresetFields(kind) {
  const box = $(kind === 'stt' ? '#voiceSttPresetFields' : '#voiceTtsPresetFields');
  const title = $(kind === 'stt' ? '#voiceSttPresetFieldsTitle' : '#voiceTtsPresetFieldsTitle');
  if (!box) return;
  const preset = selectedVoicePreset(kind);
  if (!preset || !preset.engine) {
    box.innerHTML = '';
    if (title) title.classList.add('hidden');
    return;
  }
  let draft = voicePresetDrafts[kind];
  if (!draft || draft.key !== preset.key) {
    draft = { key: preset.key, fallback: !!preset.fallback, engine: cloneVoiceJson(preset.engine) || {} };
    if (!draft.engine.kind) draft.engine.kind = kind;
    if (!draft.engine.type) draft.engine.type = preset.key;
    voicePresetDrafts[kind] = draft;
  }
  const keys = (VOICE_TYPE_FIELDS[kind] && VOICE_TYPE_FIELDS[kind][draft.engine.type]) || [];
  if (!keys.length) {
    box.innerHTML = '<div class="field-note">У этого шаблона нет дополнительных параметров — он работает средствами браузера.</div>';
    if (title) title.classList.remove('hidden');
    return;
  }
  if (title) title.classList.remove('hidden');
  const prefix = `voice-${kind}-preset`;
  const installHtml = voiceInstallHtml(kind, draft.engine);
  box.innerHTML = installHtml + keys.map((key) => voiceEngineFieldHtml(kind, draft.engine, key, prefix)).join('');
}
function syncVoicePresetHint(kind) {
  const preset = selectedVoicePreset(kind);
  const hint = $(kind === 'stt' ? '#voiceSttPresetHint' : '#voiceTtsPresetHint');
  const nameInp = $(kind === 'stt' ? '#voiceSttNewName' : '#voiceTtsNewName');
  if (hint) hint.textContent = preset ? (preset.hint || '') : '';
  if (nameInp && preset) {
    const cur = nameInp.value.trim();
    const prevName = nameInp.dataset.autoName || '';
    if (!cur || cur === prevName) {
      nameInp.value = preset.label;
      nameInp.dataset.autoName = preset.label;
    }
  }
  renderVoicePresetList(kind, voicePresetList(kind));
  renderVoicePresetFields(kind);
}
function openVoiceAddBox(kind, show) {
  const box = $(kind === 'stt' ? '#voiceSttAddBox' : '#voiceTtsAddBox');
  if (!box) return;
  box.classList.toggle('hidden', !show);
  if (!show) return;
  voicePresetDrafts[kind] = null;
  renderVoicePresets(kind);
  loadVoiceCatalog().then(() => {
    if (!box.classList.contains('hidden')) {
      if (voicePresetDrafts[kind] && voicePresetDrafts[kind].fallback) voicePresetDrafts[kind] = null;
      renderVoicePresets(kind);
      if ($(kind === 'stt' ? '#voiceSttPreset' : '#voiceTtsPreset')?.value === '') {
        // после загрузки каталога выберем первый шаблон
        const sel = $(kind === 'stt' ? '#voiceSttPreset' : '#voiceTtsPreset');
        if (sel && sel.options.length) sel.selectedIndex = 0;
        syncVoicePresetHint(kind);
      }
    }
  });
  const nameInp = $(kind === 'stt' ? '#voiceSttNewName' : '#voiceTtsNewName');
  if (nameInp) { nameInp.dataset.autoName = ''; nameInp.value = ''; syncVoicePresetHint(kind); setTimeout(() => nameInp.focus(), 0); }
}

function uniqueVoiceEngineId(kind, base) {
  const clean = String(base || `${kind}-engine`).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || `${kind}-engine`;
  const ids = new Set((voiceDraft ? voiceDraft.engines : []).map((e) => e.id));
  if (!ids.has(clean)) return clean;
  let n = 2;
  while (ids.has(`${clean}-${n}`)) n++;
  return `${clean}-${n}`;
}

function syncVoiceWakeInputs() {
  if (!voiceDraft) return;
  const w = voiceDraft.wake || VOICE_DEFAULT_WAKE;
  if ($('#setVoiceWakeEnabled')) $('#setVoiceWakeEnabled').checked = !!w.enabled;
  if ($('#setVoiceWakePhrases')) $('#setVoiceWakePhrases').value = (w.phrases || []).join(', ');
  if ($('#setVoiceGreeting')) $('#setVoiceGreeting').value = w.greeting === undefined ? VOICE_DEFAULT_WAKE.greeting : String(w.greeting || '');
  if ($('#setVoiceFollowUp')) $('#setVoiceFollowUp').value = String(w.followUpSec === undefined ? 15 : w.followUpSec);
  if ($('#setVoiceStopPhrases')) $('#setVoiceStopPhrases').value = (w.stopPhrases || []).join(', ');
  if ($('#setVoiceBargeIn')) $('#setVoiceBargeIn').checked = w.bargeIn !== false;
  if ($('#setVoiceAbortOnStop')) $('#setVoiceAbortOnStop').checked = w.abortOnStop !== false;
}
function syncVoiceRangeLabels() {
  if (!voiceDraft) return;
  const rate = Math.min(2, Math.max(0.5, Number(voiceDraft.output.rate) || 1));
  const vol = Math.min(1, Math.max(0, voiceDraft.output.volume !== undefined ? Number(voiceDraft.output.volume) : 1));
  if ($('#setVoiceRate')) $('#setVoiceRate').value = String(rate);
  if ($('#setVoiceVolume')) $('#setVoiceVolume').value = String(vol);
  if ($('#setVoiceRateVal')) $('#setVoiceRateVal').textContent = rate.toFixed(2).replace(/0$/, '').replace(/\.$/, '.0') + '×';
  if ($('#setVoiceVolumeVal')) $('#setVoiceVolumeVal').textContent = Math.round(vol * 100) + '%';
}
function clearVoiceTestInfo(kind) {
  const el = $(kind === 'stt' ? '#voiceSttTestInfo' : '#voiceTtsTestInfo');
  if (el) { el.textContent = ''; el.className = 'field-note voice-test-info'; }
}

function updateVoiceSupportInfo(voice) {
  const info = $('#voiceSupportInfo');
  if (!info) return;
  const cfg = normalizeVoiceClient(voice || state.voiceConfig || getVoiceConfig());
  const stt = voiceEngineFor(cfg, 'stt');
  const tts = voiceEngineFor(cfg, 'tts');
  const sr = voiceBrowserRecognitionAvailable();
  const synth = voiceSynthAvailable();
  const parts = [
    `Web Speech API в этом окружении: распознавание ${sr ? 'доступно' : 'недоступно'}, системные голоса ${synth ? 'доступны' : 'недоступны'}`,
    `распознавание: ${stt ? `${stt.name} (${voiceTypeSummary('stt', stt.type)})` : 'не выбрано'}`,
    `синтез: ${tts ? `${tts.name} (${voiceTypeSummary('tts', tts.type)})` : 'не выбран'}`,
  ];
  info.textContent = parts.join(' · ') + '.';
}

function loadVoiceSettingsUi(voice) {
  voiceDraft = normalizeVoiceClient(voice);
  renderVoiceEngineSelect('stt');
  renderVoiceEngineSelect('tts');
  renderVoiceFields('stt');
  renderVoiceFields('tts');
  syncVoiceWakeInputs();
  syncVoiceRangeLabels();
  clearVoiceTestInfo('stt');
  clearVoiceTestInfo('tts');
  openVoiceAddBox('stt', false);
  openVoiceAddBox('tts', false);
  updateVoiceSupportInfo(voiceDraft);
  if (voiceCatalogCache) { renderVoicePresets('stt'); renderVoicePresets('tts'); }
  else loadVoiceCatalog().then(() => {
    if (!voiceDraft) return;
    renderVoicePresets('stt');
    renderVoicePresets('tts');
  });
  resumeVoiceInstallJobs();
}

function collectVoiceSettingsUi() {
  if (!voiceDraft) {
    // Настройки ещё не загружены — не затираем сохранённый голос
    return normalizeVoiceClient(state.voiceConfig || getVoiceConfig());
  }
  const wake = voiceDraft.wake || {};
  const phrases = VoiceCore.parsePhraseList(($('#setVoiceWakePhrases') && $('#setVoiceWakePhrases').value) || '', { maxItems: 12, maxLen: 160 });
  if (!phrases.length) {
    toast('Укажите хотя бы одну фразу активации (например, «Ферст привет»)', true);
    activateSettingsTab('voice');
    if ($('#setVoiceWakePhrases')) $('#setVoiceWakePhrases').focus();
    return null;
  }
  const stopPhrases = VoiceCore.parsePhraseList(($('#setVoiceStopPhrases') && $('#setVoiceStopPhrases').value) || '', { maxItems: 30, maxLen: 120 });
  if (!stopPhrases.length) {
    toast('Укажите хотя бы одно стоп-слово (например, «стоп»)', true);
    activateSettingsTab('voice');
    if ($('#setVoiceStopPhrases')) $('#setVoiceStopPhrases').focus();
    return null;
  }
  const rawFollow = $('#setVoiceFollowUp') ? String($('#setVoiceFollowUp').value).trim() : '';
  const followUpSec = rawFollow === '' ? 15 : Number(rawFollow);
  if (!Number.isFinite(followUpSec) || followUpSec < 0 || followUpSec > 300 || Math.round(followUpSec) !== followUpSec) {
    toast('Слушать без фразы после ответа: целое число секунд от 0 до 300', true);
    activateSettingsTab('voice');
    if ($('#setVoiceFollowUp')) $('#setVoiceFollowUp').focus();
    return null;
  }
  const rate = Math.min(2, Math.max(0.5, Number($('#setVoiceRate') && $('#setVoiceRate').value) || 1));
  const volume = Math.min(1, Math.max(0, Number($('#setVoiceVolume') && $('#setVoiceVolume').value) || 0));
  const engines = (voiceDraft.engines || []).map((e) => {
    const out = {
      id: e.id, kind: e.kind, type: e.type, name: String(e.name || e.type || '').trim(),
      baseUrl: e.baseUrl || '', path: e.path || '', apiKey: e.apiKey || '',
      authMode: e.authMode || (e.type === 'openai' ? 'bearer' : 'none'), authHeader: e.authHeader || '',
      model: e.model || '', voice: e.voice || '', format: e.format || '', language: e.language || 'ru',
      command: e.command || '', modelPath: e.modelPath || '', extraArgs: e.extraArgs || '',
      python: e.python || '', siteDir: e.siteDir || '', torchHome: e.torchHome || '', hubDir: e.hubDir || '',
      device: e.device || 'auto', computeType: e.computeType || 'auto',
      audioField: e.audioField || 'file', fieldsTemplate: e.fieldsTemplate || '',
      requestTemplate: e.requestTemplate || '', responseType: e.responseType || 'audio',
      responseField: e.responseField || '', prompt: e.prompt || '',
      speed: e.speed === undefined || e.speed === '' ? 1 : Number(e.speed),
      sampleRate: e.sampleRate === undefined || e.sampleRate === '' ? 48000 : Number(e.sampleRate),
      timeoutMs: e.timeoutMs === undefined || e.timeoutMs === '' ? 120000 : Number(e.timeoutMs),
    };
    if (e.clearApiKey) out.clearApiKey = true;
    return out;
  });
  voiceDraft.wake = {
    enabled: !!($('#setVoiceWakeEnabled') && $('#setVoiceWakeEnabled').checked),
    phrases,
    greeting: (($('#setVoiceGreeting') && $('#setVoiceGreeting').value) || '').trim().slice(0, 500),
    followUpSec,
    stopPhrases,
    bargeIn: !!($('#setVoiceBargeIn') && $('#setVoiceBargeIn').checked),
    abortOnStop: !!($('#setVoiceAbortOnStop') && $('#setVoiceAbortOnStop').checked),
  };
  voiceDraft.output.rate = rate;
  voiceDraft.output.volume = volume;
  return {
    input: { engineId: voiceDraft.input.engineId },
    output: { engineId: voiceDraft.output.engineId, rate, volume },
    wake: voiceDraft.wake,
    engines,
  };
}

function updateVoiceDraftField(kind, key, el) {
  const engine = activeVoiceDraftEngine(kind);
  if (!engine || !el) return;
  if (key === 'apiKey') {
    engine.apiKey = el.value;
    if (String(el.value || '').trim()) engine.clearApiKey = false;
  } else {
    engine[key] = el.value;
  }
  clearVoiceTestInfo(kind);
}

async function testVoiceEngineUi(kind) {
  const engine = activeVoiceDraftEngine(kind);
  const info = $(kind === 'stt' ? '#voiceSttTestInfo' : '#voiceTtsTestInfo');
  const btn = $(kind === 'stt' ? '#btnVoiceSttTest' : '#btnVoiceTtsTest');
  if (!engine) { toast('Сначала добавьте движок', true); return; }
  if (info) { info.className = 'field-note voice-test-info'; info.textContent = 'Проверяю движок…'; }
  if (btn) btn.disabled = true;
  try {
    if (engine.type === 'browser') {
      if (kind === 'stt') {
        const ok = voiceBrowserRecognitionAvailable();
        if (info) { info.className = 'field-note voice-test-info ' + (ok ? 'ok' : 'err'); info.textContent = ok ? 'Web Speech API распознавания доступен в этом окружении.' : 'Web Speech API распознавания недоступен (нужен Chrome/Edge; в Electron выберите Whisper или API).'; }
      } else {
        const ok = voiceSynthAvailable();
        if (info) { info.className = 'field-note voice-test-info ' + (ok ? 'ok' : 'err'); info.textContent = ok ? 'Системные голоса (SpeechSynthesis) доступны в этом окружении.' : 'SpeechSynthesis недоступен в этом окружении.'; }
        if (ok) speakText('Проверка синтеза речи.');
      }
      return;
    }
    const draftEngine = { ...engine, kind, apiKey: engine.clearApiKey ? '' : (engine.apiKey || ''), clearApiKey: !!engine.clearApiKey };
    const payload = { kind, engine: draftEngine };
    const res = await fetch('/api/voice/test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j.error || ('HTTP ' + res.status));
    if (!j.ok) throw new Error(j.error || 'Движок не ответил');
    if (info) { info.className = 'field-note voice-test-info ok'; info.textContent = `${j.detail || 'Движок ответил'}${j.ms ? ` (${j.ms} мс)` : ''}`; }
    if (j.audioBase64) {
      try {
        const audio = new Audio(`data:${j.mime || 'audio/wav'};base64,${j.audioBase64}`);
        audio.volume = Math.min(1, Number(voiceDraft && voiceDraft.output && voiceDraft.output.volume) || 1);
        await audio.play();
      } catch { /* звук заблокирован — детали уже показаны */ }
    }
  } catch (e) {
    if (info) { info.className = 'field-note voice-test-info err'; info.textContent = 'Ошибка движка: ' + (e.message || e); }
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function addVoiceEngineFromPreset(kind) {
  const preset = selectedVoicePreset(kind);
  if (!preset || !preset.engine) { toast('Каталог шаблонов ещё не загружен', true); return; }
  const edited = voicePresetDrafts[kind] && voicePresetDrafts[kind].key === preset.key ? voicePresetDrafts[kind].engine : null;
  const eng = cloneVoiceJson(edited || preset.engine) || {};
  const nameInp = $(kind === 'stt' ? '#voiceSttNewName' : '#voiceTtsNewName');
  const name = (nameInp && nameInp.value.trim()) || preset.label || eng.name || 'Движок';
  const baseId = `${kind}-${preset.key || eng.type || 'engine'}`;
  eng.id = uniqueVoiceEngineId(kind, baseId);
  eng.kind = kind;
  eng.name = name;
  eng.apiKey = eng.apiKey || '';
  eng.hasApiKey = false;
  eng.apiKeyHint = '';
  voicePresetDrafts[kind] = null;
  voiceDraft.engines.push(eng);
  if (kind === 'stt') voiceDraft.input.engineId = eng.id; else voiceDraft.output.engineId = eng.id;
  openVoiceAddBox(kind, false);
  renderVoiceEngineSelect(kind);
  renderVoiceFields(kind);
  clearVoiceTestInfo(kind);
  const info = $(kind === 'stt' ? '#voiceSttTestInfo' : '#voiceTtsTestInfo');
  if (info) { info.className = 'field-note voice-test-info'; info.textContent = 'Движок добавлен в черновик — настройте его и нажмите «Сохранить».'; }
}

async function deleteSelectedVoiceEngine(kind) {
  const engine = activeVoiceDraftEngine(kind);
  if (!engine) return;
  const yes = await showConfirm({
    title: 'Удалить движок?',
    text: `Движок «${engine.name || engine.id}» будет удалён из черновика настроек. Изменение применится после нажатия «Сохранить».`,
    okLabel: 'Удалить', cancelLabel: 'Отмена',
  });
  if (!yes) return;
  voiceDraft.engines = voiceDraft.engines.filter((e) => !(e.id === engine.id && e.kind === kind));
  const key = kind === 'stt' ? 'input' : 'output';
  voiceDraft[key].engineId = '';
  renderVoiceEngineSelect(kind);
  renderVoiceFields(kind);
  clearVoiceTestInfo(kind);
}

function bindVoiceSettingsEvents() {
  const btnOpen = $('#btnOpenVoiceTab');
  if (btnOpen) btnOpen.addEventListener('click', () => activateSettingsTab('voice'));
  const sttSel = $('#setVoiceSttEngine');
  if (sttSel) sttSel.addEventListener('change', () => {
    if (!voiceDraft) return;
    voiceDraft.input.engineId = sttSel.value;
    renderVoiceFields('stt');
    clearVoiceTestInfo('stt');
    updateVoiceSupportInfo(voiceDraft);
  });
  const ttsSel = $('#setVoiceTtsEngine');
  if (ttsSel) ttsSel.addEventListener('change', () => {
    if (!voiceDraft) return;
    voiceDraft.output.engineId = ttsSel.value;
    renderVoiceFields('tts');
    clearVoiceTestInfo('tts');
    updateVoiceSupportInfo(voiceDraft);
  });
  for (const kind of ['stt', 'tts']) {
    const box = $(kind === 'stt' ? '#voiceSttFields' : '#voiceTtsFields');
    if (box) {
      const onEdit = (e) => {
        const t = e.target;
        if (!t || !t.dataset || !t.dataset.veKey) return;
        const tag = (t.tagName || '').toLowerCase();
        if (tag === 'select') { if (e.type !== 'change') return; }
        else if (e.type !== 'input') return;
        updateVoiceDraftField(kind, t.dataset.veKey, t);
        if (t.dataset.veKey === 'apiKey') {
          // обновляем статус ключа без перерисовки поля (чтобы не терять фокус)
          const label = t.closest('.field');
          const status = label && label.querySelector('.voice-key-status');
          const eng = activeVoiceDraftEngine(kind);
          if (status && eng) {
            if (String(t.value || '').trim()) { status.className = 'voice-key-status'; status.textContent = 'Введён новый ключ — он заменит сохранённый при сохранении.'; }
            else if (eng.hasApiKey && !eng.clearApiKey) { status.className = 'voice-key-status saved'; status.textContent = `Ключ сохранён (${eng.apiKeyHint || '••••'}); поле пустое — ключ останется прежним.`; }
            else { status.className = 'voice-key-status'; status.textContent = 'Ключ хранится только в локальных настройках профиля и не показывается после сохранения.'; }
          }
          const clearBtn = label && label.querySelector('[data-ve-clear-key]');
          if (clearBtn && String(t.value || '').trim()) clearBtn.remove();
        }
      };
      box.addEventListener('input', onEdit);
      box.addEventListener('change', onEdit);
      box.addEventListener('click', (e) => {
        const clearBtn = e.target.closest && e.target.closest('[data-ve-clear-key]');
        if (!clearBtn) return;
        const eng = activeVoiceDraftEngine(kind);
        if (!eng) return;
        eng.clearApiKey = true;
        eng.apiKey = '';
        eng.hasApiKey = false;
        renderVoiceFields(kind);
        clearVoiceTestInfo(kind);
      });
    }
    const presetList = $(kind === 'stt' ? '#voiceSttPresetList' : '#voiceTtsPresetList');
    if (presetList) {
      presetList.addEventListener('click', (e) => {
        const chip = e.target && e.target.closest ? e.target.closest('[data-voice-preset-key]') : null;
        if (!chip) return;
        const key = chip.dataset.voicePresetKey;
        const sel = $(kind === 'stt' ? '#voiceSttPreset' : '#voiceTtsPreset');
        if (!sel) return;
        sel.value = key;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        syncVoicePresetHint(kind);
      });
    }
    const presetFields = $(kind === 'stt' ? '#voiceSttPresetFields' : '#voiceTtsPresetFields');
    if (presetFields) {
      const onPresetEdit = (e) => {
        const t = e.target;
        if (!t || !t.dataset || !t.dataset.veKey) return;
        const tag = (t.tagName || '').toLowerCase();
        if (tag === 'select') { if (e.type !== 'change') return; }
        else if (e.type !== 'input') return;
        const draft = voicePresetDrafts[kind];
        if (!draft || !draft.engine) return;
        draft.engine[t.dataset.veKey] = t.value;
      };
      presetFields.addEventListener('input', onPresetEdit);
      presetFields.addEventListener('change', onPresetEdit);
    }
    const wireVoiceInstallBox = (b, scope) => {
      if (!b) return;
      b.addEventListener('click', (e) => {
        const btn = e.target && e.target.closest ? e.target.closest('[data-voice-install]') : null;
        if (!btn || btn.disabled) return;
        startVoiceInstallUi(btn.dataset.installKind || kind, btn.dataset.voiceInstall, scope, b);
      });
      b.addEventListener('change', (e) => {
        const sel = e.target && e.target.closest ? e.target.closest('[data-voice-install-model]') : null;
        if (!sel) return;
        if (scope === 'active') {
          const eng = activeVoiceDraftEngine(kind);
          if (eng) eng.model = sel.value;
        } else {
          const d = voicePresetDrafts[kind];
          if (d && d.engine) d.engine.model = sel.value;
        }
        clearVoiceTestInfo(kind);
      });
    };
    wireVoiceInstallBox($(kind === 'stt' ? '#voiceSttFields' : '#voiceTtsFields'), 'active');
    wireVoiceInstallBox($(kind === 'stt' ? '#voiceSttPresetFields' : '#voiceTtsPresetFields'), 'preset');
    const addBtn = $(kind === 'stt' ? '#btnVoiceSttAdd' : '#btnVoiceTtsAdd');
    if (addBtn) addBtn.addEventListener('click', () => openVoiceAddBox(kind, true));
    const cancelBtn = $(kind === 'stt' ? '#btnVoiceSttAddCancel' : '#btnVoiceTtsAddCancel');
    if (cancelBtn) cancelBtn.addEventListener('click', () => openVoiceAddBox(kind, false));
    const confirmBtn = $(kind === 'stt' ? '#btnVoiceSttAddConfirm' : '#btnVoiceTtsAddConfirm');
    if (confirmBtn) confirmBtn.addEventListener('click', () => addVoiceEngineFromPreset(kind));
    const presetSel = $(kind === 'stt' ? '#voiceSttPreset' : '#voiceTtsPreset');
    if (presetSel) presetSel.addEventListener('change', () => syncVoicePresetHint(kind));
    const delBtn = $(kind === 'stt' ? '#btnVoiceSttDelete' : '#btnVoiceTtsDelete');
    if (delBtn) delBtn.addEventListener('click', () => deleteSelectedVoiceEngine(kind));
    const testBtn = $(kind === 'stt' ? '#btnVoiceSttTest' : '#btnVoiceTtsTest');
    if (testBtn) testBtn.addEventListener('click', () => testVoiceEngineUi(kind));
  }
  const rateEl = $('#setVoiceRate');
  if (rateEl) rateEl.addEventListener('input', () => {
    if (!voiceDraft) return;
    voiceDraft.output.rate = Math.min(2, Math.max(0.5, Number(rateEl.value) || 1));
    syncVoiceRangeLabels();
  });
  const volEl = $('#setVoiceVolume');
  if (volEl) volEl.addEventListener('input', () => {
    if (!voiceDraft) return;
    voiceDraft.output.volume = Math.min(1, Math.max(0, Number(volEl.value) || 0));
    syncVoiceRangeLabels();
  });
  const wakeEn = $('#setVoiceWakeEnabled');
  if (wakeEn) wakeEn.addEventListener('change', () => { if (voiceDraft) voiceDraft.wake.enabled = !!wakeEn.checked; });
}

/* ---------- Запись с микрофона: VAD + MediaRecorder для произвольного STT-движка ---------- */

function voicePickRecorderMime() {
  if (typeof window.MediaRecorder === 'undefined') return '';
  const list = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/ogg', 'audio/mp4'];
  for (const m of list) {
    try { if (MediaRecorder.isTypeSupported(m)) return m; } catch { /* */ }
  }
  return '';
}

function voiceMicErrorMessage(e) {
  const name = e && e.name ? e.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'доступ к микрофону запрещён — разрешите доступ в системе/браузере';
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return 'микрофон не найден';
  if (name === 'NotReadableError' || name === 'TrackStartError') return 'микрофон занят другим приложением';
  return (e && e.message) || String(e || 'ошибка микрофона');
}

/**
 * Непрерывный захват речи: микрофон + эхоподавление + VAD по RMS + MediaRecorder.
 * Каждая реплика (после паузы silenceMs) отдаётся в onUtterance(blob). Захват идёт
 * постоянно, пока не вызван stop(), поэтому стоп-слова работают и во время ответа агента.
 */
async function createVoiceMicCapture(handlers, opts = {}) {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    throw new Error('Микрофон недоступен: нет navigator.mediaDevices.getUserMedia');
  }
  if (typeof window.MediaRecorder === 'undefined') throw new Error('MediaRecorder не поддерживается этим окружением');
  const silenceMs = Math.max(350, Number(opts.silenceMs) || 850);
  const maxUtterMs = Math.max(2000, Number(opts.maxUtteranceMs) || 15000);
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
  });
  const mime = voicePickRecorderMime();
  const AC = window.AudioContext || window.webkitAudioContext;
  let ctx = null, analyser = null, pcmBuf = null;
  if (AC) {
    try {
      ctx = new AC();
      if (ctx.state === 'suspended') { try { await ctx.resume(); } catch { /* */ } }
      const src = ctx.createMediaStreamSource(stream);
      analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0.2;
      src.connect(analyser);
      pcmBuf = new Float32Array(analyser.fftSize);
    } catch { analyser = null; }
  }
  let stopped = false;
  let rec = null;
  let chunks = [];
  let discardNext = false;
  let segStart = 0;
  let speechActive = false;
  let speechStart = 0;
  let lastVoice = 0;
  let noiseFloor = 0.012;
  let calibrate = 0;
  let loopTimer = null;
  let fallbackTimer = null;
  let errorNotified = false;

  function reportError(e) {
    if (stopped || errorNotified) return;
    errorNotified = true;
    try { handlers.onError && handlers.onError(e); } catch { /* */ }
  }
  function startRec() {
    if (stopped) return;
    try {
      rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      chunks = [];
      discardNext = false;
      rec.ondataavailable = (ev) => { if (ev.data && ev.data.size) chunks.push(ev.data); };
      rec.onerror = (ev) => reportError((ev && ev.error) || ev);
      rec.onstop = () => {
        const blob = new Blob(chunks, { type: (mime || 'audio/webm').split(';')[0] });
        const duration = Date.now() - segStart;
        const discard = discardNext;
        chunks = [];
        if (!stopped && !discard) {
          if (blob.size > 1000 && duration >= 200) {
            try { handlers.onUtterance && handlers.onUtterance(blob); } catch { /* */ }
          } else {
            try { handlers.onIdle && handlers.onIdle(); } catch { /* */ }
          }
        }
        if (!stopped) startRec();
      };
      segStart = Date.now();
      rec.start();
    } catch (e) {
      reportError(e);
    }
  }
  function discardCurrentAndRestart() {
    if (!rec || rec.state !== 'recording') return;
    discardNext = true;
    try { rec.stop(); } catch { startRec(); }
  }
  function finalizeSpeech() {
    if (!speechActive) return;
    speechActive = false;
    if (!rec || rec.state !== 'recording') return;
    try { rec.stop(); } catch { /* onstop перезапустит */ }
  }
  function rmsNow() {
    if (!analyser || !pcmBuf) return 0;
    try {
      analyser.getFloatTimeDomainData(pcmBuf);
      let sum = 0;
      for (let i = 0; i < pcmBuf.length; i++) sum += pcmBuf[i] * pcmBuf[i];
      return Math.sqrt(sum / pcmBuf.length);
    } catch { return 0; }
  }
  function tick() {
    if (stopped) return;
    const now = performance.now();
    const rms = analyser ? rmsNow() : 0.05;
    if (calibrate < 10) {
      calibrate++;
      noiseFloor = noiseFloor === 0.012 ? Math.max(0.004, rms * 1.2) : (noiseFloor * 0.8 + rms * 0.2);
      return;
    }
    const threshold = Math.max(0.016, Math.min(0.06, noiseFloor * 3.2 + 0.006));
    if (!speechActive) {
      // долгая тишина: пересоздаём сегмент, чтобы не тащить в STT десятки секунд тишины
      if (now - segStart > 7000) discardCurrentAndRestart();
      if (rms > threshold) {
        speechActive = true;
        speechStart = now;
        lastVoice = now;
        try { handlers.onSpeechStart && handlers.onSpeechStart(); } catch { /* */ }
      }
    } else {
      if (rms > threshold * 0.62) lastVoice = now;
      if (now - speechStart > maxUtterMs || now - lastVoice > silenceMs) finalizeSpeech();
    }
  }
  startRec();
  if (analyser) {
    loopTimer = setInterval(tick, 70);
  } else {
    // Без Web Audio API: нарезаем аудио окнами по 5 секунд
    fallbackTimer = setInterval(() => {
      if (stopped) return;
      speechActive = true;
      try { handlers.onSpeechStart && handlers.onSpeechStart(); } catch { /* */ }
      finalizeSpeech();
    }, 5000);
  }
  return {
    mode: 'mic',
    stop() {
      if (stopped) return;
      stopped = true;
      if (loopTimer) clearInterval(loopTimer);
      if (fallbackTimer) clearInterval(fallbackTimer);
      discardNext = true;
      try { if (rec && rec.state !== 'inactive') rec.stop(); } catch { /* */ }
      try { stream.getTracks().forEach((t) => t.stop()); } catch { /* */ }
      try { if (ctx && ctx.state !== 'closed') ctx.close(); } catch { /* */ }
    },
  };
}

/* ---------- Распознавание с сервера и ручной голосовой ввод (кнопка микрофона) ---------- */

async function voiceTranscribeBlob(blob, opts = {}) {
  const cfg = getVoiceConfig();
  const eng = voiceEngineFor(cfg, 'stt');
  if (!eng) throw new Error('Не выбран движок распознавания — откройте Настройки → Голос');
  if (eng.type === 'browser') throw new Error('Движок «Браузер» распознаёт только в интерфейсе');
  const params = new URLSearchParams();
  params.set('engine', eng.id);
  params.set('lang', opts.lang || eng.language || 'ru');
  const r = await fetch('/api/voice/transcribe?' + params.toString(), {
    method: 'POST',
    headers: { 'Content-Type': blob.type || 'audio/webm' },
    body: blob,
    signal: opts.signal,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.ok) throw new Error(j.error || ('HTTP ' + r.status));
  return String(j.text || '');
}

let voicePtt = null; // { mode: 'browser' | 'mic', ... }

function voiceInsertTranscript(text) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) { toast('Речь не распознана'); return; }
  const cur = inputEl.value;
  inputEl.value = (cur.trim() ? cur.replace(/\s+$/, '') + ' ' : '') + clean;
  autoGrowInput();
}

function stopVoicePttSession() {
  const p = voicePtt;
  if (!p) return;
  if (p.mode === 'browser') {
    try { p.rec && p.rec.stop(); } catch { /* */ }
    return;
  }
  // mic-режим
  if (p.transcribing) return;
  p.stopRequested = 'user';
  try {
    if (p.rec && p.rec.state !== 'inactive') p.rec.stop();
    else cleanupVoicePttMedia(p);
  } catch { cleanupVoicePttMedia(p); }
}

function cleanupVoicePttMedia(p) {
  if (!p || p.cleaned) return;
  p.cleaned = true;
  if (p.maxTimer) clearTimeout(p.maxTimer);
  if (p.silenceTimer) clearInterval(p.silenceTimer);
  try { p.stream && p.stream.getTracks().forEach((t) => t.stop()); } catch { /* */ }
  try { if (p.ctx && p.ctx.state !== 'closed') p.ctx.close(); } catch { /* */ }
  if (p.mode === 'mic') {
    try { $('#btnMic').classList.remove('recording'); } catch { /* */ }
    try { inputEl.placeholder = voiceDefaultPlaceholder(); } catch { /* */ }
  }
}

function startBrowserVoicePtt(SR, baseText) {
  stopSpeaking();
  try {
    const rec = new SR();
    voicePtt = { mode: 'browser', rec, baseText };
    const p = voicePtt;
    rec.lang = VoiceCore ? VoiceCore.browserLang((voiceEngineFor(getVoiceConfig(), 'stt') || {}).language || 'ru', 'ru') : 'ru-RU';
    rec.interimResults = true;
    rec.continuous = true;
    rec.maxAlternatives = 1;
    voiceBaseText = baseText;
    rec.onstart = () => {
      if (voicePtt !== p) return;
      $('#btnMic').classList.add('recording');
      inputEl.placeholder = 'Слушаю…';
    };
    rec.onresult = (e) => {
      if (voicePtt !== p) return;
      let finals = '';
      let interim = '';
      for (let i = 0; i < e.results.length; i++) {
        const txt = (e.results[i][0] && e.results[i][0].transcript) || '';
        if (e.results[i].isFinal) finals += txt + ' ';
        else interim += txt;
      }
      inputEl.value = (p.baseText + finals + interim).replace(/\s+/g, ' ').trimStart();
      autoGrowInput();
    };
    rec.onerror = (e) => {
      const code = e && e.error;
      if (code && code !== 'aborted' && code !== 'no-speech') {
        const map = {
          'not-allowed': 'доступ к микрофону запрещён — разреши доступ в браузере/системе',
          'service-not-allowed': 'сервис распознавания речи недоступен в этом окружении',
          'network': 'нет доступа к сервису распознавания речи (в Electron он часто недоступен — выбери в Настройках → Голос движок Whisper или API)',
          'audio-capture': 'микрофон не найден',
          'language-not-supported': 'язык не поддерживается сервисом распознавания',
        };
        toast('Голосовой ввод: ' + (map[code] || code), true);
      }
    };
    rec.onend = () => {
      if (voicePtt === p) voicePtt = null;
      const mic = $('#btnMic');
      if (mic) mic.classList.remove('recording');
      inputEl.placeholder = voiceDefaultPlaceholder();
      if (inputEl.value.trim()) autoGrowInput();
    };
    rec.start();
  } catch (err) {
    voicePtt = null;
    const mic = $('#btnMic');
    if (mic) mic.classList.remove('recording');
    inputEl.placeholder = voiceDefaultPlaceholder();
    toast('Голосовой ввод: ' + (err.message || err), true);
  }
}

async function startMicVoicePtt() {
  stopSpeaking();
  const cfg = getVoiceConfig();
  const eng = voiceEngineFor(cfg, 'stt');
  if (!eng) { toast('Не выбран движок распознавания — откройте Настройки → Голос', true); return; }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { toast('Микрофон недоступен в этом окружении', true); return; }
  if (typeof window.MediaRecorder === 'undefined') { toast('Запись с микрофона не поддерживается этим окружением', true); return; }
  const p = { mode: 'mic', transcribing: false, stopRequested: '', stream: null, ctx: null, rec: null, chunks: [], cleaned: false };
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });
    p.stream = stream;
    // VAD для автозавершения по паузе
    let analyser = null, pcmBuf = null;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (AC) {
      try {
        p.ctx = new AC();
        if (p.ctx.state === 'suspended') { try { await p.ctx.resume(); } catch { /* */ } }
        const src = p.ctx.createMediaStreamSource(stream);
        analyser = p.ctx.createAnalyser();
        analyser.fftSize = 1024;
        analyser.smoothingTimeConstant = 0.2;
        src.connect(analyser);
        pcmBuf = new Float32Array(analyser.fftSize);
      } catch { analyser = null; }
    }
    const mime = voicePickRecorderMime();
    const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    p.rec = rec;
    p.mime = mime;
    rec.ondataavailable = (e) => { if (e.data && e.data.size) p.chunks.push(e.data); };
    rec.onerror = (e) => { toast('Голосовой ввод: ошибка записи', true); };
    rec.onstop = async () => {
      cleanupVoicePttMedia(p);
      const blob = new Blob(p.chunks, { type: (mime || 'audio/webm').split(';')[0] });
      voicePtt = null;
      if (blob.size < 900) {
        if (p.stopRequested === 'user') toast('Слишком короткая запись — попробуйте ещё раз');
        return;
      }
      p.transcribing = true;
      inputEl.placeholder = 'Распознаю…';
      try {
        const text = await voiceTranscribeBlob(blob, { lang: eng.language || 'ru' });
        inputEl.placeholder = voiceDefaultPlaceholder();
        voiceInsertTranscript(text);
      } catch (e) {
        inputEl.placeholder = voiceDefaultPlaceholder();
        toast('Голосовой ввод: ' + (e.message || e), true);
      }
    };
    voicePtt = p;
    rec.start();
    $('#btnMic').classList.add('recording');
    inputEl.placeholder = 'Слушаю… (нажмите ещё раз, чтобы завершить)';
    p.maxTimer = setTimeout(() => { if (voicePtt === p && !p.transcribing) stopVoicePttSession(); }, 60000);
    // Авто-остановка после паузы 2.2 с (если была речь)
    if (analyser) {
      let sawSpeech = false, lastVoice = 0, noiseFloor = 0.012, cal = 0;
      p.silenceTimer = setInterval(() => {
        if (voicePtt !== p || p.transcribing) return;
        try {
          analyser.getFloatTimeDomainData(pcmBuf);
          let sum = 0;
          for (let i = 0; i < pcmBuf.length; i++) sum += pcmBuf[i] * pcmBuf[i];
          const rms = Math.sqrt(sum / pcmBuf.length);
          if (cal < 8) { cal++; noiseFloor = noiseFloor === 0.012 ? Math.max(0.004, rms * 1.2) : noiseFloor * 0.8 + rms * 0.2; return; }
          const thr = Math.max(0.016, Math.min(0.06, noiseFloor * 3.2 + 0.006));
          const now = performance.now();
          if (rms > thr) { sawSpeech = true; lastVoice = now; }
          else if (sawSpeech && lastVoice && now - lastVoice > 2200) stopVoicePttSession();
        } catch { /* */ }
      }, 100);
    }
  } catch (e) {
    cleanupVoicePttMedia(p);
    if (p.ctx) { try { p.ctx.close(); } catch { /* */ } }
    voicePtt = null;
    $('#btnMic').classList.remove('recording');
    inputEl.placeholder = voiceDefaultPlaceholder();
    toast('Голосовой ввод: ' + voiceMicErrorMessage(e), true);
  }
}

function toggleVoiceInput() {
  if (voicePtt) { stopVoicePttSession(); return; }
  const cfg = getVoiceConfig();
  const eng = voiceEngineFor(cfg, 'stt');
  if (!eng) { toast('Не выбран движок распознавания — откройте Настройки → Голос', true); return; }
  const baseText = inputEl.value.trim() ? inputEl.value.trim() + ' ' : '';
  if (eng.type === 'browser') {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) {
      toast('Web Speech API недоступен в этом окружении. В Настройках → Голос выберите движок Whisper или API.', true);
      return;
    }
    startBrowserVoicePtt(SR, baseText);
    return;
  }
  startMicVoicePtt();
}

/* ---------- Озвучивание ответов: браузер (SpeechSynthesis) или серверный TTS-движок ---------- */

let voiceSpeakToken = 0;
let voiceSpeakCurrent = null;

function cleanSpeechText(text) {
  let clean = VoiceCore ? VoiceCore.stripMarkdownForSpeech(text) : String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length > 12000) clean = clean.slice(0, 12000) + '…';
  return clean;
}
function voiceDefaultPlaceholder() {
  const on = state.streaming;
  if (on) return t((DOCK_MODE && !state.appFullscreen) ? 'phBusyCompact' : 'phBusy');
  return t((DOCK_MODE && !state.appFullscreen) ? 'phVoiceIdleCompact' : 'phVoiceIdle');
}
function applyVoiceSettings() {
  const st = (state.status && state.status.settings) || {};
  if (st.voice) state.voiceConfig = normalizeVoiceClient(st.voice);
  const cfg = getVoiceConfig();
  const canSpeak = voiceTtsPossible(cfg);
  document.body.classList.toggle('voice-output-on', !!(st.voiceOutput && canSpeak));
  const mic = $('#btnMic');
  if (mic) mic.classList.toggle('hidden', !st.voiceInput);
  const wakeBtn = $('#btnVoiceWake');
  const wakeOn = !!voiceWakeCfg(cfg).enabled;
  if (wakeBtn) {
    wakeBtn.classList.toggle('hidden', !wakeOn);
    wakeBtn.setAttribute('aria-pressed', voiceAgent.running ? 'true' : 'false');
  }
  const wakeSupported = wakeOn && !!voiceEngineFor(cfg, 'stt');
  if (!wakeOn && voiceAgent.running) voiceAgent.stop();
  else if (voiceAgent.running) voiceAgent.onConfigMaybeChanged(cfg);
  const wakeInfo = $('#voiceWakeHint');
  if (wakeInfo) {
    const w = voiceWakeCfg(cfg);
    const ph = w.phrases[0] || 'Ферст привет';
    const listenTxt = w.followUpSec > 0 ? `${w.followUpSec} с` : 'выключено (0 с)';
    const hint = `Сценарий: «${ph}» → агент отвечает «${(w.greeting || '…').slice(0, 80)}» → слушает без фразы активации: ${listenTxt}. Стоп-слова: ${w.stopPhrases.slice(0, 4).join(', ')}${w.stopPhrases.length > 4 ? '…' : ''}. Движок распознавания: ${(voiceEngineFor(cfg, 'stt') || {}).name || 'не выбран'}; синтез: ${(voiceEngineFor(cfg, 'tts') || {}).name || 'не выбран'}.`;
    wakeInfo.textContent = hint;
  }
  const rangeLabel = $('#voiceSupportInfo');
  if (rangeLabel) updateVoiceSupportInfo(cfg);
  if (wakeSupported && !voiceAgent.running && !voiceAgent.manualStop && !voiceAutoStartDone) {
    voiceAutoStartDone = true;
    setTimeout(() => {
      if (!voiceAgent.running && !voiceAgent.manualStop && voiceWakeCfg(getVoiceConfig()).enabled) voiceAgent.start();
    }, 350);
  }
  voiceAgent.syncUi();
}

function cleanupVoiceSpeakCurrent() {
  const cur = voiceSpeakCurrent;
  if (!cur) return;
  voiceSpeakCurrent = null;
  try { if (cur.abort) cur.abort(); } catch { /* */ }
  if (cur.audio) {
    try { cur.audio.onended = null; cur.audio.onerror = null; } catch { /* */ }
    try { cur.audio.pause(); } catch { /* */ }
  }
  if (cur.url) { try { URL.revokeObjectURL(cur.url); } catch { /* */ } }
  if (cur.utter) { try { cur.utter.onend = null; cur.utter.onerror = null; } catch { /* */ } }
  if (cur.done) { try { cur.done(); } catch { /* */ } }
}
function stopSpeaking() {
  voiceSpeakToken++;
  cleanupVoiceSpeakCurrent();
  try { if (voiceSynthAvailable()) window.speechSynthesis.cancel(); } catch { /* */ }
}
function makeSpeakButton(text) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'speak-btn';
  btn.title = 'Озвучить ответ';
  btn.innerHTML = `${icon('volume', 13)}<span>Озвучить</span>`;
  btn.addEventListener('click', (e) => { e.stopPropagation(); speakText(text); });
  return btn;
}

function voiceBrowserVoiceFor(lang) {
  try {
    const synth = window.speechSynthesis;
    const voices = (synth && synth.getVoices && synth.getVoices()) || [];
    const base = String(lang || 'ru').toLowerCase().split('-')[0];
    return voices.find((v) => String(v.lang || '').toLowerCase() === String(lang || '').toLowerCase())
      || voices.find((v) => String(v.lang || '').toLowerCase().startsWith(base + '-'))
      || (base === 'ru' ? (voices.find((v) => /^ru([-_]|$)/i.test(v.lang || '')) || voices.find((v) => /russian|irina|pavel|milena|yuri/i.test(v.name || ''))) : null)
      || null;
  } catch { return null; }
}

async function speakBrowserChunks(chunks, token, { rate, volume, lang }) {
  if (!voiceSynthAvailable()) throw new Error('SpeechSynthesis недоступен в этом окружении');
  const synth = window.speechSynthesis;
  const bLang = VoiceCore ? VoiceCore.browserLang(lang || 'ru', 'ru') : 'ru-RU';
  const voice = voiceBrowserVoiceFor(bLang);
  for (let i = 0; i < chunks.length; i++) {
    if (token !== voiceSpeakToken) return false;
    await new Promise((resolve, reject) => {
      let settled = false;
      const u = new SpeechSynthesisUtterance(chunks[i]);
      if (voice) { u.voice = voice; u.lang = voice.lang || bLang; } else u.lang = bLang;
      u.rate = rate;
      u.pitch = 1;
      u.volume = volume;
      const finish = () => { if (settled) return; settled = true; resolve(); };
      const fail = (e) => { if (settled) return; settled = true; reject(e); };
      u.onend = () => { if (voiceSpeakCurrent && voiceSpeakCurrent.token === token) voiceSpeakCurrent = null; finish(); };
      u.onerror = (ev) => {
        if (voiceSpeakCurrent && voiceSpeakCurrent.token === token) voiceSpeakCurrent = null;
        const code = ev && ev.error;
        if (code === 'interrupted' || code === 'canceled') return finish();
        fail(new Error('SpeechSynthesis: ' + (code || 'ошибка')));
      };
      voiceSpeakCurrent = { token, utter: u, done: finish };
      try { synth.speak(u); } catch (e) { fail(e); }
    });
    if (token !== voiceSpeakToken) return false;
  }
  return true;
}

async function speakServerChunks(chunks, engine, token, { rate, volume }) {
  const ready = new Map();
  const controllers = new Set();
  const fetchChunk = async (idx) => {
    if (ready.has(idx)) { const cached = ready.get(idx); ready.delete(idx); return cached; }
    const ctrl = new AbortController();
    controllers.add(ctrl);
    try {
      const r = await fetch('/api/voice/tts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: chunks[idx], engineId: engine.id }),
        signal: ctrl.signal,
      });
      if (!r.ok) {
        let msg = 'HTTP ' + r.status;
        try { const j = await r.json(); if (j && j.error) msg = j.error; } catch { /* */ }
        throw new Error(msg);
      }
      return await r.blob();
    } finally {
      controllers.delete(ctrl);
    }
  };
  const prefetch = new Map();
  for (let i = 0; i < chunks.length; i++) {
    if (token !== voiceSpeakToken) break;
    let bp = prefetch.get(i);
    prefetch.delete(i);
    if (!bp) bp = fetchChunk(i);
    let blob;
    try {
      blob = await bp;
    } catch (e) {
      if (token !== voiceSpeakToken || (e && e.name === 'AbortError')) return false;
      throw e;
    }
    if (token !== voiceSpeakToken) return false;
    if (!blob || !blob.size) throw new Error('Движок синтеза вернул пустой звук');
    // Следующий кусок синтезируем заранее, пока звучит текущий.
    if (i + 1 < chunks.length && !prefetch.has(i + 1)) {
      prefetch.set(i + 1, fetchChunk(i + 1).catch((e) => ({ __error: e })));
    }
    await new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      audio.volume = volume;
      try { audio.preservesPitch = true; audio.mozPreservesPitch = true; audio.webkitPreservesPitch = true; } catch { /* */ }
      audio.playbackRate = rate;
      let settled = false;
      const finish = () => { if (settled) return; settled = true; resolve(); };
      const fail = (e) => { if (settled) return; settled = true; reject(e); };
      const cleanup = () => { try { URL.revokeObjectURL(url); } catch { /* */ } };
      audio.onended = () => { cleanup(); if (voiceSpeakCurrent && voiceSpeakCurrent.token === token) voiceSpeakCurrent = null; finish(); };
      audio.onerror = () => { cleanup(); fail(new Error('Не удалось воспроизвести аудио')); };
      voiceSpeakCurrent = {
        token, audio, url, done: finish, cleanup,
        abort: () => { for (const c of controllers) { try { c.abort(); } catch { /* */ } } controllers.clear(); },
      };
      const p = audio.play();
      if (p && typeof p.catch === 'function') {
        p.catch((e) => {
          if (token !== voiceSpeakToken) { finish(); return; }
          cleanup();
          fail(new Error(e && e.name === 'NotAllowedError' ? 'браузер заблокировал воспроизведение — нажмите на страницу' : (e.message || String(e))));
        });
      }
    });
    if (token !== voiceSpeakToken) return false;
    if (prefetch.has(i + 1)) {
      const nxt = await prefetch.get(i + 1);
      prefetch.delete(i + 1);
      if (nxt && nxt.__error) {
        if (token === voiceSpeakToken) throw nxt.__error;
        return false;
      }
      if (nxt && nxt.size) ready.set(i + 1, nxt);
    }
  }
  return token === voiceSpeakToken;
}

async function speakText(text, opts = {}) {
  const cfg = getVoiceConfig();
  const engine = voiceEngineFor(cfg, 'tts');
  const clean = cleanSpeechText(text);
  if (!clean) return false;
  const token = ++voiceSpeakToken;
  cleanupVoiceSpeakCurrent();
  try { if (voiceSynthAvailable()) window.speechSynthesis.cancel(); } catch { /* */ }
  const rate = Math.min(2, Math.max(0.5, Number(cfg.output && cfg.output.rate) || 1));
  const volume = Math.min(1, Math.max(0, cfg.output && cfg.output.volume !== undefined ? Number(cfg.output.volume) : 1));
  if (!engine) { toast('Не выбран движок синтеза речи — откройте Настройки → Голос', true); return false; }
  const isBrowser = engine.type === 'browser';
  const maxLen = isBrowser ? 320 : 700;
  const chunks = VoiceCore ? VoiceCore.splitTextForSpeech(clean, maxLen) : [clean.slice(0, maxLen)];
  if (!chunks.length) return false;
  try {
    if (isBrowser) {
      const ok = await speakBrowserChunks(chunks, token, { rate, volume, lang: engine.language || 'ru' });
      return !!ok && token === voiceSpeakToken;
    }
    const ok = await speakServerChunks(chunks, engine, token, { rate, volume });
    return !!ok && token === voiceSpeakToken;
  } catch (e) {
    if (token !== voiceSpeakToken) return false;
    toast('Озвучивание: ' + (e.message || e), true);
    return false;
  } finally {
    if (voiceSpeakCurrent && voiceSpeakCurrent.token === token) cleanupVoiceSpeakCurrent();
  }
}

/* ---------- Голосовой ассистент: активация по фразе, приветствие, диалог без фразы, стоп-слова ---------- */

function waitMs(ms) { return new Promise((r) => setTimeout(r, ms)); }

const voiceAgent = {
  running: false,
  state: 'off', // off | wake | listening | thinking | speaking
  gen: 0,
  capture: null,
  speechSeq: 0,
  followUpTimer: null,
  chain: Promise.resolve(),
  manualStop: false,
  muteNextAnswer: false,
  configKey: '',
  listenLabel: '',
  startPromise: null,
  currentSpeechNorm: '',

  _clearFollowTimer() {
    if (this.followUpTimer) { clearTimeout(this.followUpTimer); this.followUpTimer = null; }
  },
  _stopCapture() {
    const cap = this.capture;
    this.capture = null;
    if (cap) { try { cap.stop(); } catch { /* */ } }
  },
  _setState(state, label) {
    this.state = state;
    if (state !== 'speaking') this.currentSpeechNorm = '';
    if (label !== undefined) this.listenLabel = label;
    this.syncUi();
  },
  _scheduleFollowTimer() {
    this._clearFollowTimer();
    if (this.state !== 'listening') return;
    const w = voiceWakeCfg(getVoiceConfig());
    const sec = Number(w.followUpSec) || 0;
    if (sec <= 0) { this._setState('wake'); return; }
    const gen = this.gen;
    this.followUpTimer = setTimeout(() => {
      this.followUpTimer = null;
      if (gen === this.gen && this.state === 'listening') {
        this.listenLabel = '';
        this._setState('wake');
      }
    }, Math.min(300000, Math.max(800, sec * 1000)));
  },
  _enterListening(w, gen, label) {
    if (gen !== this.gen || !this.running) return;
    this.listenLabel = label || 'Слушаю…';
    if (!(Number(w.followUpSec) > 0)) { this.listenLabel = ''; this._setState('wake'); return; }
    this._setState('listening');
    this._scheduleFollowTimer();
  },
  async _greetAndListen(w, gen) {
    if (gen !== this.gen || !this.running) return;
    this._clearFollowTimer();
    const greeting = String(w.greeting || '').trim();
    if (greeting && voiceTtsPossible(getVoiceConfig())) {
      const mySpeech = ++this.speechSeq;
      this.currentSpeechNorm = VoiceCore ? VoiceCore.normalizeSpeechText(greeting) : greeting.toLowerCase();
      this._setState('speaking');
      await speakText(greeting);
      if (gen !== this.gen || mySpeech !== this.speechSeq || !this.running) return;
      if (this.state !== 'speaking') return;
      this._enterListening(w, gen, 'Слушаю…');
    } else {
      this._enterListening(w, gen, 'Слушаю…');
    }
  },
  _onAnswer(text, aborted, speakFn) {
    if (this.state !== 'thinking') return;
    const gen = this.gen;
    const w = voiceWakeCfg(getVoiceConfig());
    if (this.muteNextAnswer) {
      this.muteNextAnswer = false;
      this.listenLabel = '';
      this._setState('wake');
      return;
    }
    if (aborted || !String(text || '').trim()) {
      this.listenLabel = '';
      this._setState('wake');
      return;
    }
    if (!voiceTtsPossible(getVoiceConfig())) {
      this._enterListening(w, gen, 'Жду продолжения…');
      return;
    }
    const mySpeech = ++this.speechSeq;
    this.currentSpeechNorm = VoiceCore ? VoiceCore.normalizeSpeechText(cleanSpeechText(text)) : String(text).toLowerCase();
    this._setState('speaking');
    Promise.resolve()
      .then(() => (typeof speakFn === 'function' ? speakFn(text) : speakText(text)))
      .catch(() => false)
      .then(() => {
        if (gen !== this.gen || mySpeech !== this.speechSeq || !this.running) return;
        if (this.state !== 'speaking') return;
        this._enterListening(w, gen, 'Жду продолжения…');
      });
  },
  _stopByVoice(where) {
    const w = voiceWakeCfg(getVoiceConfig());
    this._clearFollowTimer();
    if (where === 'thinking') {
      if (w.abortOnStop !== false) {
        this.speechSeq++;
        stopSpeaking();
        this.currentSpeechNorm = '';
        try { abortCurrentRun(null); } catch { /* */ }
        this._setState('wake');
      } else {
        // не прерываем генерацию, но ответ не озвучиваем
        this.muteNextAnswer = true;
        stopSpeaking();
      }
      return;
    }
    // speaking / listening
    this.speechSeq++;
    stopSpeaking();
    this.listenLabel = '';
    this._setState('wake');
  },
  async _startCommand(command, gen) {
    command = String(command || '').trim();
    if (!command || gen !== this.gen) return;
    this._clearFollowTimer();
    this.listenLabel = '';
    this._setState('thinking');
    try {
      if (currentActiveRun()) {
        try { abortCurrentRun(null); } catch { /* */ }
        await waitMs(150);
      }
      if (gen !== this.gen || !this.running) return;
      await sendMessage(command, [], { displayText: command, voice: true });
    } catch (e) {
      if (gen === this.gen) toast('Голосовая команда: ' + (e.message || e), true);
    }
    if (gen !== this.gen || !this.running) return;
    // Если ход не дошёл до обработчика ответа (например, сессия была занята) — не зависаем в «Думаю…»
    if (this.state === 'thinking') {
      if (this.muteNextAnswer) { this.muteNextAnswer = false; this._setState('wake'); }
      else this._enterListening(voiceWakeCfg(getVoiceConfig()), gen, 'Жду продолжения…');
    }
  },
  async _handleTranscript(text) {
    const gen = this.gen;
    if (!this.running || gen !== this.gen) return;
    const input = String(text || '').trim();
    if (!input) {
      if (this.state === 'listening' && !this.followUpTimer) this._scheduleFollowTimer();
      return;
    }
    const w = voiceWakeCfg(getVoiceConfig());
    const wakeHit = VoiceCore ? VoiceCore.matchWakePhrase(input, w.phrases) : null;
    const stopHit = VoiceCore ? VoiceCore.matchStopPhrase(input, w.stopPhrases) : null;
    if (this.state === 'wake') {
      if (!wakeHit) return;
      this._clearFollowTimer();
      if (wakeHit.remainder) await this._startCommand(wakeHit.remainder, gen);
      else await this._greetAndListen(w, gen);
      return;
    }
    if (this.state === 'listening') {
      this._clearFollowTimer();
      if (wakeHit) {
        if (wakeHit.remainder) await this._startCommand(wakeHit.remainder, gen);
        else await this._greetAndListen(w, gen);
        return;
      }
      if (stopHit) {
        // «стоп» в режиме ожидания продолжения — завершаем диалог и уходим в ожидание фразы
        this.listenLabel = '';
        this._setState('wake');
        return;
      }
      await this._startCommand(input, gen);
      return;
    }
    if (this.state === 'thinking') {
      if (stopHit) this._stopByVoice('thinking');
      return;
    }
    if (this.state === 'speaking') {
      if (!w.bargeIn) return;
      // Эхо собственного голоса агента из динамиков (TTS → микрофон): если реплика
      // целиком содержится в озвучиваемом тексте, не считаем её командой/стопом.
      const normInput = VoiceCore ? VoiceCore.normalizeSpeechText(input) : input.toLowerCase();
      if (normInput && this.currentSpeechNorm && this.currentSpeechNorm.includes(normInput)) return;
      if (wakeHit) {
        const myGen = gen;
        this.speechSeq++; // инвалидируем колбэки текущего озвучивания
        this._clearFollowTimer();
        stopSpeaking();
        this.currentSpeechNorm = '';
        this._setState('wake');
        if (wakeHit.remainder) await this._startCommand(wakeHit.remainder, myGen);
        else await this._greetAndListen(w, myGen);
        return;
      }
      if (stopHit) { this._stopByVoice('speaking'); return; }
    }
  },
  _queueUtterance(blob, gen) {
    const cfg = getVoiceConfig();
    const eng = voiceEngineFor(cfg, 'stt');
    const lang = (eng && eng.language) || 'ru';
    this.chain = (this.chain || Promise.resolve()).then(async () => {
      if (gen !== this.gen || !this.running) return;
      let text = '';
      try {
        text = await voiceTranscribeBlob(blob, { lang });
      } catch (e) {
        if (gen !== this.gen || !this.running) return;
        this._toastOnce('Распознавание: ' + (e.message || e));
        if (this.state === 'listening' && !this.followUpTimer) this._scheduleFollowTimer();
        return;
      }
      if (gen !== this.gen || !this.running) return;
      try { await this._handleTranscript(text); } catch (e) { toast('Голосовой ассистент: ' + (e.message || e), true); }
    }).catch(() => {});
  },
  _toastOnce(msg) {
    const now = Date.now();
    if (this._lastErrToast && now - this._lastErrToast < 8000 && this._lastErrText === msg) return;
    this._lastErrToast = now;
    this._lastErrText = msg;
    toast(msg, true);
  },

  async _startSpeechCapture(gen) {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) throw new Error('Web Speech API недоступен в этом окружении — выберите в Настройках → Голос движок Whisper или API');
    const cfg = getVoiceConfig();
    const eng = voiceEngineFor(cfg, 'stt') || {};
    let stopped = false;
    let rec = null;
    let restartTimer = null;
    const startOne = () => {
      if (stopped || gen !== this.gen) return;
      let r;
      try { r = new SR(); } catch (e) { this._toastOnce('Распознавание: ' + (e.message || e)); return; }
      rec = r;
      try {
        r.lang = VoiceCore ? VoiceCore.browserLang(eng.language || 'ru', 'ru') : 'ru-RU';
        r.continuous = true;
        r.interimResults = true;
        r.maxAlternatives = 1;
      } catch { /* */ }
      r.onresult = (e) => {
        if (stopped || gen !== this.gen || !this.running) return;
        let finalText = '';
        for (let i = e.resultIndex || 0; i < e.results.length; i++) {
          if (e.results[i].isFinal) finalText += (e.results[i][0] && e.results[i][0].transcript || '') + ' ';
        }
        finalText = finalText.trim();
        if (!finalText) return;
        if (this.state === 'listening') this._clearFollowTimer();
        this._handleTranscript(finalText).catch(() => {});
      };
      r.onerror = (e) => {
        const code = e && e.error;
        if (!code || code === 'aborted' || code === 'no-speech') return;
        if (code === 'not-allowed' || code === 'service-not-allowed' || code === 'audio-capture') {
          this._toastOnce('Голосовой ассистент: ' + (code === 'audio-capture' ? 'микрофон не найден' : 'доступ к микрофону/сервису распознавания запрещён'));
          if (code === 'audio-capture' || code === 'not-allowed') { this.manualStop = false; this.stop(); }
        } else if (code === 'network') {
          this._toastOnce('Распознаванию речи нужен интернет (Web Speech API); для локальной работы выберите Whisper или API');
        }
      };
      r.onend = () => {
        if (stopped || gen !== this.gen || !this.running) return;
        restartTimer = setTimeout(startOne, 300);
      };
      try { r.start(); } catch { restartTimer = setTimeout(startOne, 450); }
    };
    startOne();
    return {
      mode: 'speech',
      stop() {
        stopped = true;
        if (restartTimer) clearTimeout(restartTimer);
        try { rec && rec.abort(); } catch { /* */ }
      },
    };
  },

  async _startMicCapture(gen) {
    const cap = await createVoiceMicCapture({
      onUtterance: (blob) => { if (gen === this.gen) this._queueUtterance(blob, gen); },
      onSpeechStart: () => { if (gen === this.gen && this.state === 'listening') this._clearFollowTimer(); },
      onIdle: () => { if (gen === this.gen && this.state === 'listening' && !this.followUpTimer) this._scheduleFollowTimer(); },
      onError: (e) => { if (gen === this.gen) this._toastOnce('Микрофон: ' + voiceMicErrorMessage(e)); },
    }, { silenceMs: 800 });
    return cap;
  },

  async _start() {
    const cfg = getVoiceConfig();
    const w = voiceWakeCfg(cfg);
    const eng = voiceEngineFor(cfg, 'stt');
    if (!eng) { toast('Не выбран движок распознавания — откройте Настройки → Голос', true); return false; }
    if (eng.type === 'browser' && !voiceBrowserRecognitionAvailable()) {
      toast('Web Speech API недоступен в этом окружении. В Настройках → Голос выберите локальный Whisper или API-движок.', true);
      return false;
    }
    this.gen++;
    const gen = this.gen;
    this._clearFollowTimer();
    this._stopCapture();
    this.speechSeq++;
    stopSpeaking();
    this.configKey = voiceRuntimeKey(cfg);
    try {
      if (eng.type === 'browser') this.capture = await this._startSpeechCapture(gen);
      else this.capture = await this._startMicCapture(gen);
    } catch (e) {
      this._stopCapture();
      toast('Голосовой ассистент: ' + voiceMicErrorMessage(e), true);
      return false;
    }
    if (gen !== this.gen) { this._stopCapture(); return false; }
    this.running = true;
    this.manualStop = false;
    this.muteNextAnswer = false;
    this.listenLabel = '';
    this.chain = Promise.resolve();
    this._setState('wake');
    return true;
  },
  start() {
    if (this.running) return Promise.resolve(true);
    if (this.startPromise) return this.startPromise;
    this.startPromise = this._start().finally(() => { this.startPromise = null; });
    return this.startPromise;
  },
  stop() {
    this.gen++;
    this.running = false;
    this.muteNextAnswer = false;
    this.listenLabel = '';
    this.currentSpeechNorm = '';
    this.state = 'off';
    this._clearFollowTimer();
    this.speechSeq++;
    this._stopCapture();
    stopSpeaking();
    this.syncUi();
  },
  toggle() {
    if (this.running) { this.manualStop = true; this.stop(); return; }
    this.manualStop = false;
    this.start();
  },
  onConfigMaybeChanged(cfg) {
    const key = voiceRuntimeKey(cfg || getVoiceConfig());
    if (key === this.configKey) return;
    // Конфигурация изменилась извне (например, переключён профиль) — перезапускаем слушание
    if (this.running) {
      this.configKey = key;
      this.stop();
      this.manualStop = false;
      this.start();
    }
  },
  syncUi() {
    const btn = $('#btnVoiceWake');
    const bar = $('#voiceAgentBar');
    const status = $('#voiceAgentStatus');
    const running = this.running;
    const cfg = getVoiceConfig();
    const w = voiceWakeCfg(cfg);
    if (btn) {
      btn.classList.toggle('active', running && this.state !== 'off');
      btn.classList.toggle('listening', running && (this.state === 'wake' || this.state === 'listening'));
      btn.classList.toggle('thinking', running && this.state === 'thinking');
      btn.classList.toggle('speaking', running && this.state === 'speaking');
      btn.classList.toggle('followup', running && this.state === 'listening');
      btn.setAttribute('aria-pressed', running ? 'true' : 'false');
      const ph = w.phrases[0] || 'Ферст привет';
      btn.title = running ? `Голосовой ассистент: ${this._statusText(w, cfg)} (нажмите, чтобы выключить)` : `Голосовой ассистент: слушать фразу «${ph}»`;
    }
    if (bar) {
      bar.classList.toggle('hidden', !running);
      bar.classList.toggle('thinking', running && this.state === 'thinking');
      bar.classList.toggle('speaking', running && this.state === 'speaking');
      bar.classList.toggle('followup', running && this.state === 'listening');
    }
    if (status) status.textContent = running ? this._statusText(w, cfg) : '';
  },
  _statusText(w, cfg) {
    const ph = w.phrases[0] || 'Ферст привет';
    if (this.state === 'wake') return `Жду фразу «${ph}»`;
    if (this.state === 'listening') return `${this.listenLabel || 'Слушаю…'} (без фразы активации)`;
    if (this.state === 'thinking') return w.bargeIn ? 'Думаю… (скажите «стоп», чтобы отменить)' : 'Думаю…';
    if (this.state === 'speaking') return w.bargeIn ? 'Говорю… (скажите «стоп» или фразу активации)' : 'Говорю…';
    return '';
  },
};

function voiceOnAssistantFinished(ev) {
  const agent = window.FerstVoiceAgent;
  if (!agent || !agent.running || agent.state !== 'thinking') return false;
  agent._onAnswer(ev.text, ev.aborted, ev.speak);
  return true;
}

function onVoiceSettingsSaved(nextVoice) {
  if (nextVoice) state.voiceConfig = normalizeVoiceClient(nextVoice);
  const cfg = getVoiceConfig();
  const w = voiceWakeCfg(cfg);
  voiceAutoStartDone = true;
  voiceAgent.manualStop = false;
  if (!w.enabled) { voiceAgent.stop(); voiceAgent.syncUi(); return; }
  if (voiceAgent.running) {
    // Перезапуск с новыми настройками без потери разрешения микрофона
    voiceAgent.configKey = ''; // заставим onConfigMaybeChanged сработать? проще stop+start
    voiceAgent.stop();
  }
  voiceAgent.start();
}

function toggleVoiceWakeAgent() {
  if (voiceAgent.running) {
    voiceAgent.manualStop = true;
    voiceAgent.stop();
    toast('Голосовой ассистент выключен');
  } else {
    voiceAgent.manualStop = false;
    voiceAgent.start().then((ok) => { if (ok) toast('Голосовой ассистент слушает фразу активации'); });
  }
}
function voiceAgentStopByUser() {
  // Кнопка «Стоп» в панели ассистента: остановить озвучивание/ход, остаться в ожидании
  if (!voiceAgent.running) return;
  voiceAgent._stopByVoice(voiceAgent.state === 'thinking' ? 'thinking' : (voiceAgent.state === 'speaking' ? 'speaking' : 'listening'));
  if (voiceAgent.state === 'wake') {
    // если до этого было «слушаю» — уже wake; для thinking/speaking тоже wake
    voiceAgent.syncUi();
  }
}
function voiceAgentDisableByUser() {
  voiceAgent.manualStop = true;
  voiceAgent.stop();
}

window.FerstVoiceAgent = voiceAgent;
window.FerstVoice = {
  getConfig: getVoiceConfig,
  speakText,
  stopSpeaking,
  toggleVoiceInput,
  loadVoiceSettingsUi,
  collectVoiceSettingsUi,
};

/* ---------- Авторефлексия: опрос результатов (фоновые записи в память) ---------- */
let reflectionSeenId = null;
let reflectionPollReady = false;

async function pollReflection() {
  try {
    const j = await (await fetch('/api/reflection')).json();
    const last = j.last;
    if (!last || !last.id) {
      reflectionSeenId = 0;
      reflectionPollReady = true;
      return;
    }
    if (reflectionSeenId === null) {
      reflectionSeenId = last.id;
      reflectionPollReady = true;
      return;
    }
    if (last.id !== reflectionSeenId) {
      reflectionSeenId = last.id;
      if (reflectionPollReady) {
        const saved = last.saved || [];
        const facts = last.savedFacts || [];
        const proj = last.projectSaved || [];
        if (saved.length || facts.length || proj.length || last.summary) {
          const parts = [];
          if (facts.length) {
            const upd = facts.filter((f) => f.action === 'superseded').length;
            parts.push(upd ? `фактов обновлено: ${facts.length} (версий: ${upd})` : `фактов: ${facts.length}`);
          }
          if (last.summary) parts.push('саммари хода');
          if (saved.length) parts.push(`заметок: ${saved.length}`);
          if (proj.length) parts.push(`заметок в agent.md: ${proj.length}`);
          toast(`Авторефлексия: ${parts.join(', ')}`);
          refreshStatus();
        }
      }
    }
  } catch { /* сервер недоступен — повторим позже */ }
}

/* ---------- Уточняющие вопросы агента ---------- */
function makeQuestionCard(ev, opts = {}) {
  const card = document.createElement('div');
  card.className = 'question-card';
  card.dataset.qid = ev.id || '';
  card.innerHTML =
    `<div class="question-head">${icon('help', 13)}<span>Агент уточняет</span></div>` +
    `<div class="question-text">${escapeHtml(ev.question || '')}</div>`;
  const options = Array.isArray(ev.options) ? ev.options.map(String).filter(Boolean) : [];
  let optionsRow = null;
  if (options.length) {
    optionsRow = document.createElement('div');
    optionsRow.className = 'question-options';
    for (const o of options) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'question-option';
      b.textContent = o;
      b.addEventListener('click', () => submit(o));
      optionsRow.appendChild(b);
    }
    card.appendChild(optionsRow);
  }
  const answerRow = document.createElement('div');
  answerRow.className = 'question-answer';
  const inp = document.createElement('input');
  inp.type = 'text';
  inp.placeholder = 'Твой ответ…';
  inp.spellcheck = false;
  inp.autocomplete = 'off';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn primary';
  btn.textContent = 'Ответить';
  answerRow.append(inp, btn);
  card.appendChild(answerRow);

  let answered = false;
  async function submit(value) {
    if (answered) return;
    const answer = String(value !== undefined ? value : inp.value).trim();
    if (!answer) { inp.focus(); return; }
    answered = true;
    inp.disabled = true; btn.disabled = true;
    if (optionsRow) optionsRow.querySelectorAll('button').forEach((x) => { x.disabled = true; });
    try {
      const r = await fetch('/api/questions/' + encodeURIComponent(ev.id) + '/answer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ answer }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.ok) throw new Error(j.error || 'Вопрос уже неактуален');
      card.classList.add('answered');
      if (answerRow.parentNode) answerRow.remove();
      if (optionsRow && optionsRow.parentNode) optionsRow.remove();
      const done = document.createElement('div');
      done.className = 'question-done';
      done.textContent = 'Ответ отправлен: ' + answer;
      card.appendChild(done);
      if (opts.onAnswer) opts.onAnswer(answer);
    } catch (e) {
      answered = false;
      inp.disabled = false; btn.disabled = false;
      if (optionsRow) optionsRow.querySelectorAll('button').forEach((x) => { x.disabled = false; });
      toast('Не удалось ответить: ' + e.message, true);
    }
  }
  btn.addEventListener('click', () => submit());
  inp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); submit(); }
  });
  return card;
}

/* ---------- Подтверждение опасных действий агента (политика разрешений) ---------- */
function makeApprovalCard(ev, opts = {}) {
  const card = document.createElement('div');
  card.className = 'approval-card';
  card.dataset.aid = ev.id || '';
  const reason = String(ev.reason || '').trim();
  card.innerHTML =
    `<div class="approval-head">${icon('alert', 13)}<span>Агент просит разрешение</span></div>` +
    `<div class="approval-tool"><code>${escapeHtml(ev.tool || '')}</code>${reason ? `<span> — ${escapeHtml(reason)}</span>` : ''}</div>` +
    `<pre class="approval-args">${escapeHtml(ev.argsPreview || '(без аргументов)')}</pre>`;
  const btnRow = document.createElement('div');
  btnRow.className = 'approval-actions';
  const mkBtn = (label, cls, decision) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn ' + cls;
    b.textContent = label;
    b.addEventListener('click', () => submit(decision));
    return b;
  };
  const bAllow = mkBtn('Разрешить', 'primary', 'allow');
  const bAlways = mkBtn('Разрешить всегда', '', 'always');
  bAlways.title = 'Больше не спрашивать для этого инструмента (правило сохранится в настройках)';
  const bDeny = mkBtn('Отклонить', 'approval-deny', 'deny');
  btnRow.append(bAllow, bAlways, bDeny);
  card.appendChild(btnRow);
  let answered = false;
  async function submit(decision) {
    if (answered) return;
    answered = true;
    btnRow.querySelectorAll('button').forEach((b) => { b.disabled = true; });
    try {
      const r = await fetch('/api/approvals/' + encodeURIComponent(ev.id) + '/answer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.ok) throw new Error(j.error || 'Запрос уже неактуален');
      card.classList.add(decision === 'deny' ? 'denied' : 'answered');
      btnRow.remove();
      const done = document.createElement('div');
      done.className = 'approval-done';
      done.textContent = decision === 'allow'
        ? 'Разрешено однократно'
        : decision === 'always' ? 'Разрешено всегда (правило сохранено в настройках)' : 'Отклонено';
      card.appendChild(done);
      if (opts.onResolved) opts.onResolved(decision);
    } catch (e) {
      answered = false;
      btnRow.querySelectorAll('button').forEach((b) => { b.disabled = false; });
      toast('Не удалось ответить: ' + e.message, true);
    }
  }
  return card;
}

/* ---------- Очередь сообщений чата ---------- */
const queueDispatching = new Map(); // id элемента → sessionId (null для черновика); защита от двойного запуска
function isQueueDispatchingFor(sessionId) {
  const sid = sessionId || null;
  for (const v of queueDispatching.values()) if ((v || null) === sid) return true;
  return false;
}

function sameQueueSession(q) {
  return ((q && q.sessionId) || null) === (state.sessionId || null);
}
function currentQueue() {
  return (state.queue || []).filter(sameQueueSession);
}
function applyQueueItems(items) {
  if (Array.isArray(items)) state.queue = items;
  renderQueue();
}
async function refreshQueue() {
  try {
    const j = await (await fetch('/api/queue')).json();
    if (Array.isArray(j.items)) state.queue = j.items;
  } catch { /* сервер недоступен — оставляем как есть */ }
  renderQueue();
  return state.queue;
}
async function reassignQueueSession(fromSessionId, toSessionId) {
  if (!toSessionId) return;
  let changed = false;
  for (const q of state.queue || []) {
    if ((q.sessionId || null) === (fromSessionId || null)) { q.sessionId = toSessionId; changed = true; }
  }
  if (changed) renderQueue();
  try {
    const r = await fetch('/api/queue/reassign', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fromSessionId: fromSessionId || null, toSessionId }),
    });
    const j = await r.json();
    if (Array.isArray(j.items)) applyQueueItems(j.items);
  } catch { /* SSE-событие всё равно обновит */ }
}

function updateQueueBadge() {
  const n = currentQueue().length;
  const stats = $('#taskStats');
  if (stats) stats.textContent = n ? String(n) : '';
  const cnt = $('#queueCount');
  if (cnt) cnt.textContent = n ? String(n) : '';
}
function queueHintText() {
  return state.streaming
    ? 'Агент работает: сообщения встанут в очередь и отправятся по порядку'
    : 'После ответа агента очередь отправится сама — или нажми «Отправить сейчас»';
}

async function enqueueMessage(text, attachments = [], originalText = '') {
  try {
    const r = await fetch('/api/queue', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: state.sessionId || null,
        text, attachments, workspace: state.sessionWorkspace || '',
      }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(j.error || 'Не удалось добавить в очередь');
    if (Array.isArray(j.items)) applyQueueItems(j.items);
    toast('Сообщение добавлено в очередь');
    return true;
  } catch (e) {
    if (!inputEl.value.trim()) {
      inputEl.value = originalText || text || '';
      try { autoGrowInput(); } catch { /* */ }
    }
    toast('Очередь: ' + e.message, true);
    return false;
  }
}

async function removeQueueItem(id) {
  state.queue = (state.queue || []).filter((q) => q.id !== id);
  if (state.queueEditId === id) state.queueEditId = null;
  renderQueue();
  try {
    const r = await fetch('/api/queue/' + encodeURIComponent(id), { method: 'DELETE' });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || 'Не удалось удалить');
    if (Array.isArray(j.items)) applyQueueItems(j.items);
  } catch (e) {
    toast('Ошибка: ' + e.message, true);
    refreshQueue();
  }
}

async function saveQueueOrder(ids) {
  const map = new Map((state.queue || []).map((q) => [q.id, q]));
  const ordered = ids.map((id) => map.get(id)).filter(Boolean);
  let k = 0;
  state.queue = (state.queue || []).map((q) => (sameQueueSession(q) ? ordered[k++] : q));
  renderQueue();
  try {
    const r = await fetch('/api/queue/reorder', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: state.sessionId || null, ids }),
    });
    const j = await r.json();
    if (!r.ok || !j.ok) throw new Error(j.error || 'Не удалось изменить порядок');
    if (Array.isArray(j.items)) applyQueueItems(j.items);
  } catch (e) {
    toast('Очередь: ' + e.message, true);
    refreshQueue();
  }
}
function moveQueueItem(id, dir) {
  const ids = currentQueue().map((q) => q.id);
  const i = ids.indexOf(id);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= ids.length) return;
  [ids[i], ids[j]] = [ids[j], ids[i]];
  saveQueueOrder(ids);
}
function dropQueueItem(dragId, targetId) {
  const ids = currentQueue().map((q) => q.id);
  const a = ids.indexOf(dragId);
  const b = ids.indexOf(targetId);
  if (a < 0 || b < 0 || a === b) return;
  [ids[a], ids[b]] = [ids[b], ids[a]];
  saveQueueOrder(ids);
}

async function dispatchQueuedItem(item) {
  if (!item || !item.id) return;
  const sid = item.sessionId ? String(item.sessionId) : null;
  // Элемент запускается только в своей сессии: другая сессия может работать параллельно
  if (isSessionRunning(sid) || queueDispatching.has(item.id) || isQueueDispatchingFor(sid)) return;
  // Очередь черновика без id можно отправлять, только пока открыт тот же новый чат
  if (!sid && (state.sessionId !== null || viewRun)) return;
  queueDispatching.set(item.id, sid);
  try {
    // убираем из очереди до отправки, чтобы сообщение не ушло дважды
    state.queue = (state.queue || []).filter((q) => q.id !== item.id);
    if (state.queueEditId === item.id) state.queueEditId = null;
    renderQueue();
    let takenElsewhere = false;
    try {
      const dr = await fetch('/api/queue/' + encodeURIComponent(item.id), { method: 'DELETE' });
      if (dr && dr.status === 404) takenElsewhere = true;
    } catch { /* отправляем в любом случае */ }
    // Элемент уже забрал серверный автозапуск очереди — не дублируем ход.
    if (takenElsewhere) { await refreshQueue(); return; }
    if (isSessionRunning(sid)) return;
    const run = sendMessage(item.text || '', item.attachments || [], {
      ...(sid ? { sessionId: sid } : {}),
      workspace: item.workspace || '',
    });
    // sendMessage уже синхронно зарегистрировал прогон; освобождаем слот,
    // чтобы в его finally мог автоматически стартовать следующий элемент очереди этой сессии
    queueDispatching.delete(item.id);
    await run;
  } finally {
    queueDispatching.delete(item.id);
  }
}

async function sendQueueNow(id) {
  const item = (state.queue || []).find((q) => q.id === id && sameQueueSession(q));
  if (!item) return;
  if (currentActiveRun() || state.streaming || isServerSessionRunning(state.sessionId)) {
    // Останавливаем текущий ответ этой сессии и запускаем выбранное сообщение сразу после его завершения на сервере
    if (!abortCurrentRun(id)) return;
    toast('Останавливаю текущий ответ и отправляю сообщение из очереди…');
    return;
  }
  await dispatchQueuedItem(item);
}

function fillQueueBox(box, items) {
  items.forEach((item, idx) => {
    const el = document.createElement('div');
    el.className = 'queue-item' + (state.queueEditId === item.id ? ' editing' : '');
    el.dataset.id = item.id;

    if (state.queueEditId === item.id) {
      el.innerHTML =
        `<div class="queue-edit">
           <textarea class="queue-edit-ta" rows="2" spellcheck="false">${escapeHtml(item.text || '')}</textarea>
           <div class="queue-edit-actions">
             <button class="btn primary q-save" type="button">Сохранить</button>
             <button class="btn q-cancel" type="button">Отмена</button>
           </div>
         </div>`;
      const ta = el.querySelector('.queue-edit-ta');
      const saveBtn = el.querySelector('.q-save');
      const save = async () => {
        const val = ta.value.trim();
        if (!val && !(item.attachments || []).length) { toast('Текст сообщения пуст', true); ta.focus(); return; }
        saveBtn.disabled = true;
        try {
          const r = await fetch('/api/queue/' + encodeURIComponent(item.id), {
            method: 'PATCH', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: val }),
          });
          const j = await r.json();
          if (!r.ok || !j.ok) throw new Error(j.error || 'Не удалось сохранить');
          state.queueEditId = null;
          if (Array.isArray(j.items)) applyQueueItems(j.items); else renderQueue();
          toast('Сообщение в очереди изменено');
        } catch (e) {
          saveBtn.disabled = false;
          toast('Ошибка: ' + e.message, true);
        }
      };
      saveBtn.addEventListener('click', save);
      el.querySelector('.q-cancel').addEventListener('click', () => { state.queueEditId = null; renderQueue(); });
      ta.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); save(); }
        if (e.key === 'Escape') { e.stopPropagation(); state.queueEditId = null; renderQueue(); }
      });
      box.appendChild(el);
      setTimeout(() => { try { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); } catch { /* */ } }, 30);
      return;
    }

    const atts = Array.isArray(item.attachments) ? item.attachments : [];
    const attsTitle = atts.length ? 'Вложения: ' + atts.map((a) => a.name || 'файл').join(', ') : '';
    const textTitle = String(item.text || '').replace(/\s+/g, ' ').trim();
    el.innerHTML =
      `<div class="queue-item-main">
         <span class="queue-pos">${idx + 1}</span>
         <div class="queue-text" title="${escapeHtml(textTitle)}">${escapeHtml(item.text || '')}</div>` +
         (atts.length
           ? `<span class="queue-att-count" title="${escapeHtml(attsTitle)}" aria-label="${escapeHtml(attsTitle)}">${icon('paperclip', 11)}${atts.length > 1 ? `<span>${atts.length}</span>` : ''}</span>`
           : '') +
         `<div class="queue-item-actions">` +
           (items.length > 1
             ? `<span class="queue-reorder">
                  <button class="q-ic q-up" type="button" title="Переставить выше" aria-label="Переставить выше" ${idx === 0 ? 'disabled' : ''}>${icon('arrowUp', 12, 2.1)}</button>
                  <button class="q-ic q-down" type="button" title="Переставить ниже" aria-label="Переставить ниже" ${idx === items.length - 1 ? 'disabled' : ''}>${icon('arrowDown', 12, 2.1)}</button>
                </span>`
             : '') +
           `<button class="q-ic q-send-now" type="button" title="${state.streaming ? 'Остановить текущий ответ и отправить это сообщение сейчас' : 'Отправить это сообщение сейчас'}" aria-label="Отправить сейчас">${icon('sendNow', 13, 2.1)}</button>
            <button class="q-ic q-edit" type="button" title="Изменить текст" aria-label="Изменить">${icon('pen', 12.5, 1.9)}</button>
            <button class="q-ic q-del" type="button" title="Удалить из очереди" aria-label="Удалить">${icon('xmark', 12.5, 2.2)}</button>
          </div>
       </div>`;
    el.querySelector('.q-send-now').addEventListener('click', () => sendQueueNow(item.id));
    el.querySelector('.q-edit').addEventListener('click', () => { state.queueEditId = item.id; renderQueue(); });
    el.querySelector('.q-del').addEventListener('click', () => removeQueueItem(item.id));
    if (el.querySelector('.q-up')) el.querySelector('.q-up').addEventListener('click', () => moveQueueItem(item.id, -1));
    if (el.querySelector('.q-down')) el.querySelector('.q-down').addEventListener('click', () => moveQueueItem(item.id, 1));

    // Перетаскивание: бросить на другой элемент — поменяться местами
    el.draggable = true;
    el.addEventListener('dragstart', (e) => {
      state.queueDragId = item.id;
      try { e.dataTransfer.setData('text/plain', item.id); e.dataTransfer.effectAllowed = 'move'; } catch { /* */ }
      el.classList.add('dragging');
    });
    el.addEventListener('dragend', () => {
      state.queueDragId = null;
      el.classList.remove('dragging');
      document.querySelectorAll('.queue-item.drag-over').forEach((x) => x.classList.remove('drag-over'));
    });
    el.addEventListener('dragover', (e) => {
      if (!state.queueDragId || state.queueDragId === item.id) return;
      e.preventDefault();
      try { e.dataTransfer.dropEffect = 'move'; } catch { /* */ }
      el.classList.add('drag-over');
    });
    el.addEventListener('dragleave', () => el.classList.remove('drag-over'));
    el.addEventListener('drop', (e) => {
      e.preventDefault();
      el.classList.remove('drag-over');
      const dragId = state.queueDragId || (e.dataTransfer && e.dataTransfer.getData('text/plain'));
      if (dragId && dragId !== item.id) dropQueueItem(dragId, item.id);
    });
    box.appendChild(el);
  });
}

function renderQueue() {
  const all = state.queue || [];
  if (state.queueEditId && !all.some((q) => q.id === state.queueEditId)) state.queueEditId = null;
  const items = currentQueue();
  const panel = $('#queuePanel');
  const inlineBox = $('#queueInlineList');
  if (panel) panel.classList.toggle('hidden', !items.length);
  const panelHint = $('#queuePanelHint');
  if (panelHint) panelHint.textContent = state.streaming ? 'После ответа — по порядку' : 'Отправятся сразу';
  updateQueueBadge();
  if (inlineBox) {
    inlineBox.innerHTML = '';
    if (items.length) fillQueueBox(inlineBox, items);
  }
  const modalList = $('#taskList');
  const modalOpen = $('#tasksModal') && !$('#tasksModal').classList.contains('hidden');
  if (modalList && modalOpen) {
    modalList.innerHTML = '';
    if (!items.length) {
      modalList.innerHTML = '<div class="queue-empty"><b>Очередь пуста</b><span>Напиши сообщение в чат, пока агент работает, — оно встанет сюда. Можно добавить несколько сообщений: они отправятся по порядку после окончания текущего ответа.</span></div>';
    } else {
      const hint = document.createElement('div');
      hint.className = 'queue-modal-hint';
      hint.textContent = queueHintText();
      modalList.appendChild(hint);
      const box = document.createElement('div');
      box.className = 'queue-items';
      fillQueueBox(box, items);
      modalList.appendChild(box);
    }
  }
  const clearBtn = $('#btnTasksClear');
  if (clearBtn) clearBtn.disabled = !items.length;
}

async function openTasks() {
  showModal('tasksModal');
  await refreshQueue();
  renderQueue();
}

/* ---------- Суб-агенты: плавающая кнопка, список, просмотр сессии ---------- */
const SUB_STATUS_LABEL = { running: 'работает', interrupted: 'прерван', done: 'готово', error: 'ошибка', stopped: 'остановлен' };
async function stopSubagentById(id) {
  if (!id) return false;
  try {
    const r = await fetch('/api/subagents/' + encodeURIComponent(id) + '/stop', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(j.error || 'Не удалось остановить суб-агента');
    toast('Суб-агент остановлен');
    await refreshSubagents();
    if (j.agent && state.subagentViewId === id) updateSubagentHeader(j.agent);
    return true;
  } catch (e) {
    toast(e.message || String(e), true);
    return false;
  }
}

function shortenSub(s, n = 110) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}
function fmtSubDuration(ms) {
  ms = Math.max(0, Number(ms) || 0);
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
  const pad = (x) => String(x).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}
function currentSubagents() {
  return (state.subagents || []).filter((a) => (a.parentSessionId || null) === (state.sessionId || null));
}
function updateSubagentFab() {
  const fab = $('#subagentFab');
  if (!fab) return;
  const list = currentSubagents();
  const running = list.filter((a) => a.status === 'running').length;
  fab.classList.toggle('hidden', !list.length);
  const cnt = $('#subagentCount');
  if (cnt) cnt.textContent = String(list.length);
  const pulse = $('#subagentPulse');
  if (pulse) pulse.classList.toggle('hidden', !running);
  fab.title = running ? `Суб-агенты: ${list.length} (работают: ${running})` : `Суб-агенты: ${list.length}`;
}
function tickSubTimers() {
  const now = Date.now();
  document.querySelectorAll('.sub-elapsed').forEach((el) => {
    const start = Number(el.dataset.start) || 0;
    const end = Number(el.dataset.end) || 0;
    const running = el.dataset.running === '1';
    if (!start) return;
    el.textContent = fmtSubDuration(running ? now - start : Math.max(0, (end || now) - start));
  });
}
async function refreshSubagents() {
  try {
    const j = await (await fetch('/api/subagents')).json();
    if (Array.isArray(j.agents)) state.subagents = j.agents;
  } catch { /* */ }
  updateSubagentFab();
  const modalOpen = $('#subagentsModal') && !$('#subagentsModal').classList.contains('hidden');
  if (modalOpen) renderSubagentList();
  if (state.subagentViewId) updateSubagentHeader();
}
async function openSubagentsModal() {
  showModal('subagentsModal');
  renderSubagentList();
  await refreshSubagents();
}
function renderSubagentList() {
  const box = $('#subagentList');
  if (!box) return;
  const list = currentSubagents();
  if (!list.length) {
    box.innerHTML = '<div class="queue-empty"><b>Суб-агентов пока нет</b><span>Когда основной агент вызовет delegate_task, здесь появится список суб-агентов с временем работы. Нажми на агента, чтобы открыть его сессию.</span></div>';
    return;
  }
  box.innerHTML = '';
  for (const a of list) {
    const card = document.createElement('div');
    card.className = 'subagent-card';
    card.dataset.id = a.id;
    const st = SUB_STATUS_LABEL[a.status] ? a.status : 'stopped';
    const label = SUB_STATUS_LABEL[st];
    const dur = a.status === 'running' ? Math.max(0, Date.now() - (a.startedAt || Date.now())) : (a.durationMs || 0);
    const timePrefix = a.status === 'done' ? 'за' : '';
    card.innerHTML =
      `<div class="subagent-card-ic ${st}">${icon('users', 18, 1.9)}</div>
       <div class="subagent-card-info">
         <div class="subagent-card-top">
           <b>${escapeHtml(shortenSub(a.goal || 'Суб-агент', 110))}</b>
           <span class="subagent-status ${st}">${escapeHtml(label)}</span>
         </div>
         <div class="subagent-card-meta">
           <span>${icon('clock', 11)} ${timePrefix} <span class="sub-elapsed" data-start="${a.startedAt || 0}" data-end="${a.finishedAt || 0}" data-running="${a.status === 'running' ? '1' : '0'}">${fmtSubDuration(dur)}</span></span>
           <span>шагов: ${a.steps || 0}</span>
           <span>инструментов: ${a.toolCalls || 0}</span>
           ${a.parentSessionTitle ? `<span>чат: ${escapeHtml(shortenSub(a.parentSessionTitle, 36))}</span>` : ''}
         </div>
         ${a.resultPreview ? `<div class="subagent-card-result">${escapeHtml(a.resultPreview)}</div>` : ''}
       </div>
       ${(a.status === 'running' || a.status === 'interrupted') ? `<button class="subagent-card-stop" type="button" data-stop-subagent="${escapeHtml(a.id)}" title="Остановить суб-агента" aria-label="Остановить суб-агента">■</button>` : ''}
       <span class="subagent-card-arrow">${icon('chevron', 14, 2)}</span>`;
    const stopBtn = card.querySelector('[data-stop-subagent]');
    if (stopBtn) stopBtn.addEventListener('click', (e) => { e.stopPropagation(); stopSubagentById(a.id); });
    card.addEventListener('click', () => openSubagentView(a.id));
    box.appendChild(card);
  }
}
function renderSubagentGoal(agent) {
  const el = $('#subagentViewGoal');
  if (!el) return;
  if (!agent) { el.innerHTML = ''; return; }
  const goal = String(agent.goal || '').trim();
  const context = String(agent.context || '').trim();
  const chips = [];
  if (agent.parentSessionTitle) {
    chips.push(`<span class="sub-goal-chip" title="Основной чат: ${escapeHtml(agent.parentSessionTitle)}">${icon('history', 11, 1.9)}<span>${escapeHtml(agent.parentSessionTitle)}</span></span>`);
  }
  if (agent.workspace) {
    chips.push(`<span class="sub-goal-chip" title="Рабочая папка: ${escapeHtml(agent.workspace)}">${icon('folder', 11, 1.9)}<span>${escapeHtml(workspaceBaseName(agent.workspace))}</span></span>`);
  }
  const subModelLabel = agent.modelName || agent.modelId || '';
  if (subModelLabel) {
    chips.push(`<span class="sub-goal-chip" title="Модель суб-агента: ${escapeHtml(subModelLabel)}">${icon('zap', 11, 1.9)}<span>${escapeHtml(subModelLabel)}</span></span>`);
  }
  const goalOpen = state.subGoalOpenId === agent.id;
  el.innerHTML =
    `<div class="sub-goal-card${goalOpen ? ' open' : ''}">
       <button class="sub-goal-head" type="button" aria-expanded="${goalOpen ? 'true' : 'false'}" title="${goalOpen ? 'Свернуть цель суб-агента' : 'Развернуть цель суб-агента'}">
         <span class="sub-goal-ic" aria-hidden="true">${icon('target', 14, 2)}</span>
         <span class="sub-goal-label">Цель суб-агента</span>
         <span class="sub-goal-preview">${escapeHtml(goal || '—')}</span>
         ${chips.length ? `<span class="sub-goal-meta">${chips.join('')}</span>` : ''}
         <span class="sub-goal-toggle-chev${goalOpen ? ' open' : ''}" aria-hidden="true">${icon('chevron', 13, 2.1)}</span>
       </button>
       <div class="sub-goal-body"${goalOpen ? '' : ' hidden'}>
         <div class="sub-goal-text">${escapeHtml(goal || '—')}</div>
         ${context ? `<div class="sub-goal-context">
           <button class="sub-goal-context-toggle" type="button" aria-expanded="false">${icon('fileText', 12, 1.9)}<span class="sub-goal-context-label">Контекст от основного агента</span><em class="sub-goal-context-size">${context.length.toLocaleString('ru-RU')} симв.</em><span class="sub-goal-chev" aria-hidden="true">${icon('chevron', 12, 2.1)}</span></button>
           <div class="sub-context-text" hidden>${escapeHtml(context)}</div>
         </div>` : ''}
       </div>
     </div>`;
  // Сворачиваемая карточка цели: по умолчанию свёрнута, в шапке — краткий превью цели
  const goalHead = el.querySelector('.sub-goal-head');
  const goalCard = el.querySelector('.sub-goal-card');
  const goalBody = el.querySelector('.sub-goal-body');
  if (goalHead && goalCard && goalBody) {
    goalHead.addEventListener('click', () => {
      const open = goalBody.hasAttribute('hidden');
      if (open) goalBody.removeAttribute('hidden'); else goalBody.setAttribute('hidden', '');
      goalCard.classList.toggle('open', open);
      goalHead.setAttribute('aria-expanded', open ? 'true' : 'false');
      goalHead.title = open ? 'Свернуть цель суб-агента' : 'Развернуть цель суб-агента';
      const chev = goalHead.querySelector('.sub-goal-toggle-chev');
      if (chev) chev.classList.toggle('open', open);
      state.subGoalOpenId = open ? agent.id : null;
    });
  }
  // Сворачиваемый контекст: собственная кнопка вместо <details>, чтобы блок выглядел одинаково во всех движках
  const ctxToggle = el.querySelector('.sub-goal-context-toggle');
  const ctxBox = el.querySelector('.sub-goal-context');
  const ctxBody = el.querySelector('.sub-context-text');
  if (ctxToggle && ctxBox && ctxBody) {
    ctxToggle.addEventListener('click', () => {
      const open = ctxBody.hasAttribute('hidden');
      if (open) ctxBody.removeAttribute('hidden'); else ctxBody.setAttribute('hidden', '');
      ctxBox.classList.toggle('open', open);
      ctxToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
  }
}
function updateSubagentHeader(agentMaybe = null) {
  const id = state.subagentViewId;
  if (!id) return;
  const a = (agentMaybe && agentMaybe.id === id) ? agentMaybe : (state.subagents || []).find((x) => x.id === id);
  if (!a) return;
  $('#subagentViewTitle').textContent = shortenSub(a.goal || 'Суб-агент', 110);
  const t = new Date(a.startedAt || Date.now()).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  $('#subagentViewMeta').textContent = `запущен в ${t} · шагов: ${a.steps || 0} · инструментов: ${a.toolCalls || 0}${(a.modelName || a.modelId) ? ' · модель: ' + shortenSub(a.modelName || a.modelId, 34) : ''}${a.parentSessionTitle ? ' · чат: ' + shortenSub(a.parentSessionTitle, 36) : ''}`;
  const st = SUB_STATUS_LABEL[a.status] ? a.status : 'stopped';
  const badge = $('#subagentViewStatus');
  badge.className = 'subagent-status ' + st;
  badge.textContent = SUB_STATUS_LABEL[st];
  const stopBtn = $('#btnSubagentStop');
  if (stopBtn) {
    const canStop = a.status === 'running' || a.status === 'interrupted';
    stopBtn.classList.toggle('hidden', !canStop);
    stopBtn.dataset.subagentId = a.id || '';
  }
  const timeEl = $('#subagentViewTime');
  timeEl.dataset.start = String(a.startedAt || 0);
  timeEl.dataset.end = String(a.finishedAt || 0);
  timeEl.dataset.running = a.status === 'running' ? '1' : '0';
  timeEl.textContent = fmtSubDuration(a.status === 'running' ? (Date.now() - (a.startedAt || Date.now())) : (a.durationMs || 0));
  if (a.status !== 'running') {
    const goalEl = $('#subagentViewGoal');
    if (goalEl) renderSubagentGoal(a);
  }
}
function newSubLive(inner) {
  return { inner, toolCards: new Map(), curReasoning: null, curContent: null, counter: 0 };
}
function subScrollBottom(force = true) {
  const body = $('#subagentViewBody');
  if (!body) return;
  if (force || body.scrollHeight - body.scrollTop - body.clientHeight < 220) body.scrollTop = body.scrollHeight;
}
function appendSubagentEvent(ev) {
  const live = state.subLive;
  if (!live || !live.inner || !ev || typeof ev !== 'object') return;
  const inner = live.inner;
  const addNode = (node) => { inner.appendChild(node); subScrollBottom(); return node; };
  switch (ev.type) {
    case 'step': {
      live.curReasoning = null; live.curContent = null;
      const div = document.createElement('div');
      div.className = 'sub-step-divider';
      div.textContent = `Шаг ${ev.n || (++live.counter)}`;
      live.counter = ev.n || live.counter;
      inner.appendChild(div);
      break;
    }
    case 'delta': {
      const kind = ev.kind === 'reasoning' ? 'reasoning' : 'content';
      if (kind === 'reasoning') {
        if (!live.curReasoning) {
          const wrap = document.createElement('div');
          wrap.className = 'sub-reasoning-wrap';
          wrap.innerHTML = '<div class="sub-reasoning-label">Размышление</div><div class="sub-reasoning-text"></div>';
          addNode(wrap);
          live.curReasoning = { wrap, textEl: wrap.querySelector('.sub-reasoning-text'), text: '' };
        }
        live.curReasoning.text += String(ev.text || '');
        live.curReasoning.textEl.textContent = live.curReasoning.text;
      } else {
        if (!live.curContent) {
          const wrap = document.createElement('div');
          wrap.className = 'sub-answer';
          const md = document.createElement('div');
          md.className = 'md';
          wrap.appendChild(md);
          addNode(wrap);
          live.curContent = { wrap, md, text: '' };
        }
        live.curContent.text += String(ev.text || '');
        live.curContent.md.innerHTML = renderMarkdown(live.curContent.text);
      }
      break;
    }
    case 'tool_call': {
      const key = String(ev.id || ev.name || ('t' + (++live.counter)));
      const card = document.createElement('div');
      card.className = 'tool-card expanded running';
      card.dataset.callId = key;
      card.dataset.name = String(ev.name || 'tool');
      const safeName = escapeHtml(ev.name || 'tool');
      card.innerHTML =
        `<div class="tool-head" role="button" tabindex="0">
           ${toolIconHtml(ev.name || 'tool')}
           <span class="tool-name">${safeName}</span>
           <span class="tool-args">${escapeHtml(ev.args || '')}</span>
           <span class="tool-state"><span class="spinner"></span><span>выполняется…</span></span>
         </div>
         <div class="tool-body">
           <div><div class="tool-label">Аргументы</div><pre>${escapeHtml(ev.args || '(пусто)')}</pre></div>
           <div class="tool-result-wrap hidden"><div class="tool-label">Результат</div><pre class="tool-result-pre"></pre></div>
         </div>`;
      const head = card.querySelector('.tool-head');
      const toggle = () => card.classList.toggle('expanded');
      head.addEventListener('click', toggle);
      head.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });
      live.toolCards.set(key, card);
      live.curContent = null;
      addNode(card);
      break;
    }
    case 'tool_result': {
      const key = String(ev.id || '');
      let card = key ? live.toolCards.get(key) : null;
      if (!card) {
        card = Array.from(live.toolCards.values()).reverse().find((c) => c.dataset.name === String(ev.name || '') && c.classList.contains('running'));
        if (!card) {
          card = document.createElement('div');
          card.className = 'tool-card expanded';
          card.dataset.name = String(ev.name || 'tool');
          card.innerHTML = `<div class="tool-head">${toolIconHtml(ev.name || 'tool')}<span class="tool-name">${escapeHtml(ev.name || 'tool')}</span><span class="tool-args"></span><span class="tool-state"></span></div><div class="tool-body"><div class="tool-result-wrap"><div class="tool-label">Результат</div><pre class="tool-result-pre"></pre></div></div>`;
          addNode(card);
        }
      }
      card.classList.remove('running');
      if (!ev.ok) card.classList.add('error');
      if (key) live.toolCards.set(key, card);
      const stEl = card.querySelector('.tool-state');
      const ms = ev.ms ? `${ev.ms} мс` : '';
      stEl.className = 'tool-state ' + (ev.ok ? 'ok' : 'bad');
      stEl.innerHTML = ev.ok ? `${icon('check', 12, 2.2)}<span>${ms || 'готово'}</span>` : `${icon('xmark', 12, 2.2)}<span>${ms ? ms + ' · ' : ''}ошибка</span>`;
      const resWrap = card.querySelector('.tool-result-wrap');
      if (resWrap) {
        resWrap.classList.remove('hidden');
        const shots = (ev.ok && Array.isArray(ev.screenshots) && ev.screenshots.length) ? buildScreenshotPreviews(ev.screenshots) : null;
        if (shots) {
          const body = card.querySelector('.tool-body');
          if (body) body.insertBefore(shots, resWrap);
        }
        const pre = card.querySelector('.tool-result-pre');
        pre.textContent = ev.ok ? (ev.resultPreview || '') : (ev.error || ev.resultPreview || 'Ошибка');
        if (!ev.ok) pre.classList.add('err');
      }
      // Diff изменённого файла: сводка «+N −M» и цветные строки в карточке инструмента суб-агента
      if (ev.ok && ev.change) {
        const headEl = card.querySelector('.tool-head');
        const stateEl = card.querySelector('.tool-state');
        const statHtml = toolChangeSummaryHtml(ev.change);
        if (statHtml && headEl && stateEl) stateEl.insertAdjacentHTML('beforebegin', statHtml);
        const bodyEl = card.querySelector('.tool-body');
        const diffHtml = toolChangeHtml(ev.change);
        if (bodyEl && diffHtml) bodyEl.insertAdjacentHTML('afterbegin', diffHtml);
      }
      live.curReasoning = null; live.curContent = null;
      break;
    }
    case 'done': {
      const wrap = document.createElement('div');
      wrap.className = 'sub-final';
      wrap.innerHTML = '<div class="sub-final-label">Итоговый результат суб-агента</div><div class="md"></div>';
      wrap.querySelector('.md').innerHTML = renderMarkdown(String(ev.result || '(пустой ответ)'));
      addNode(wrap);
      live.curContent = null; live.curReasoning = null;
      break;
    }
    case 'error': {
      const div = document.createElement('div');
      div.className = 'sub-error-note';
      div.innerHTML = `${icon('alert', 14)}<span>${escapeHtml(ev.message || 'Ошибка суб-агента')}</span>`;
      addNode(div);
      live.curContent = null; live.curReasoning = null;
      break;
    }
    case 'stopped': {
      const div = document.createElement('div');
      div.className = 'sub-stopped-note';
      div.innerHTML = `${icon('clock', 14)}<span>${escapeHtml(ev.message || 'Суб-агент остановлен.')}</span>`;
      addNode(div);
      live.curContent = null; live.curReasoning = null;
      break;
    }
    default: break;
  }
}
async function openSubagentView(id) {
  const agent = (state.subagents || []).find((a) => a.id === id) || null;
  hideModal('subagentsModal');
  state.subagentViewId = id;
  state.subGoalOpenId = null; // блок цели у нового суб-агента по умолчанию свёрнут
  state.subagentLoading = true;
  state.subagentPending = [];
  state.subLive = null;
  const inner = $('#subagentViewInner');
  if (inner) inner.innerHTML = '<div class="subagent-empty-view">Загрузка сессии суб-агента…</div>';
  const view = $('#subagentView');
  if (view) view.classList.remove('hidden');
  updateSubagentHeader(agent);
  renderSubagentGoal(agent);
  try {
    const r = await fetch('/api/subagents/' + encodeURIComponent(id));
    const j = await r.json();
    if (state.subagentViewId !== id) return;
    if (!r.ok || !j.ok) throw new Error(j.error || 'Суб-агент не найден');
    const i = (state.subagents || []).findIndex((x) => x.id === id);
    if (i >= 0) state.subagents[i] = j.agent; else state.subagents.push(j.agent);
    updateSubagentHeader(j.agent);
    renderSubagentGoal(j.agent);
    if (inner) inner.innerHTML = '';
    state.subLive = newSubLive(inner);
    let lastTs = 0;
    for (const ev of (j.events || [])) {
      appendSubagentEvent(ev);
      if ((ev.ts || 0) > lastTs) lastTs = ev.ts || 0;
    }
    state.subagentLoading = false;
    const pend = (state.subagentPending || []).slice();
    state.subagentPending = [];
    for (const ev of pend) {
      if ((ev.ts || 0) > lastTs) appendSubagentEvent(ev);
    }
    if (view) subScrollBottom(true);
  } catch (e) {
    state.subagentLoading = false;
    if (inner) inner.innerHTML = `<div class="subagent-empty-view">Не удалось открыть сессию суб-агента: ${escapeHtml(e.message || String(e))}</div>`;
  }
  updateSubagentFab();
}
function closeSubagentView() {
  state.subagentViewId = null;
  state.subGoalOpenId = null;
  state.subagentLoading = false;
  state.subagentPending = [];
  state.subLive = null;
  const view = $('#subagentView');
  if (view) view.classList.add('hidden');
  updateSubagentFab();
}

/* ---------- ToolForge: опрос — агент сам создал новый инструмент ---------- */
let toolForgeSeenId = null;
let toolForgePollReady = false;

async function pollToolForge() {
  try {
    const j = await (await fetch('/api/toolforge')).json();
    const last = j.last;
    if (!last || !last.id) {
      toolForgeSeenId = 0;
      toolForgePollReady = true;
      return;
    }
    if (toolForgeSeenId === null) {
      toolForgeSeenId = last.id;
      toolForgePollReady = true;
      return;
    }
    if (last.id !== toolForgeSeenId) {
      toolForgeSeenId = last.id;
      if (toolForgePollReady && last.name && !last.error) {
        toast(`🛠 Агент сам создал инструмент: ${last.name}${last.description ? ' — ' + last.description.slice(0, 80) : ''}`);
        refreshStatus();
      }
    }
  } catch { /* сервер недоступен — повторим позже */ }
}

/* ---------- Cron: результаты приходят в чат (SSE + резервный опрос) ---------- */
const cronSeen = {};
let cronPollReady = false;
const cronDelivered = new Set();

function handleCronEvent(ev) {
  if (!ev) return;
  const key = `${ev.jobId || ''}:${ev.at || 0}`;
  if (cronDelivered.has(key)) return;
  cronDelivered.add(key);
  cronSeen[ev.jobId] = Math.max(cronSeen[ev.jobId] || 0, ev.at || 0);
  refreshSessions();
  if (!document.querySelector('#cronModal').classList.contains('hidden')) renderCron();
  refreshStatus();
  // результат показывается сообщением в чате (без всплывающих окон)
  const sameSession = ev.sessionId && ev.sessionId === state.sessionId;
  addCronMessage(ev, { otherSession: !sameSession && !!ev.sessionId });
}

/* ---------- Общий SSE-канал UI: cron, фоновые процессы, miniаппы ---------- */
function initBackgroundChannel() {
  try {
    const es = new EventSource(apiUrl('/api/background/stream'));
    es.onmessage = (e) => {
      try {
        const d = JSON.parse(e.data);
        // События фоновых задач других профилей игнорируем — у каждого профиля свой агент
        if (d && d.profileId && state.profileId && d.profileId !== state.profileId) return;
        if (d.type === 'bg_complete' && d.event) {
          if (markBgDelivered(d.event)) {
            const other = d.sessionId && d.sessionId !== state.sessionId;
            addBackgroundMessage(d.event, d.message, { sessionId: d.sessionId, otherSession: !!other });
          }
          refreshSessions();
        } else if (d.type === 'bg_agent_done') {
          if (d.sessionId && d.sessionId === state.sessionId && d.message) {
            addAssistantFromHistory(d.message);
            if (d.live) scrollBottom(true);
          } else if (d.live && d.message) {
            toast(`INFINITY-AGENT ${d.title ? 'в чате «' + d.title + '» ' : ''}написал первым — открой чат, чтобы ответить`);
          }
          refreshSessions();
          refreshStatus();
        } else if (d.type === 'bg_session_updated') {
          refreshSessions();
        } else if (d.type === 'miniapps_changed') {
          handleMiniappsEvent(d).catch(() => {});
        } else if (d.type === 'queue_changed') {
          if (Array.isArray(d.items)) applyQueueItems(d.items);
        } else if (d.type === 'pc_screenshot' && d.path) {
          openBrowserPanel({ type: 'file', path: d.path, workspace: d.workspace || '', title: d.title || 'Скриншот экрана' });
        } else if (d.type === 'subagent_update' && d.agent) {
          const i = (state.subagents || []).findIndex((x) => x.id === d.agent.id);
          if (i >= 0) state.subagents[i] = d.agent; else state.subagents.push(d.agent);
          updateSubagentFab();
          if ($('#subagentsModal') && !$('#subagentsModal').classList.contains('hidden')) renderSubagentList();
          if (state.subagentViewId === d.agent.id) updateSubagentHeader(d.agent);
        } else if (d.type === 'subagent_event' && d.id) {
          if (state.subagentViewId === d.id) {
            if (state.subagentLoading) state.subagentPending.push(d.event);
            else appendSubagentEvent(d.event);
          }
        } else if (d.type === 'subagent_removed' && d.id) {
          state.subagents = (state.subagents || []).filter((x) => x.id !== d.id);
          updateSubagentFab();
          if ($('#subagentsModal') && !$('#subagentsModal').classList.contains('hidden')) renderSubagentList();
          if (state.subagentViewId === d.id) closeSubagentView();
        } else if (d.type === 'cron_run' && d.event) {
          handleCronEvent(d.event);
        } else if (d.type === 'curator_run' && d.report) {
          if (d.report.trigger === 'schedule' || d.report.trigger === 'manual') {
            if (d.report.trigger === 'schedule') toast(`🧭 Куратор: ${d.summary || 'проверка завершена'}`);
          }
          if ($('#settingsModal') && !$('#settingsModal').classList.contains('hidden')) loadCuratorInfo();
          refreshStatus();
        } else if (d.type === 'plugins_changed') {
          refreshPluginUi().catch(() => {});
          if ($('#pluginsModal') && !$('#pluginsModal').classList.contains('hidden')) loadPluginsList().catch(() => {});
          refreshStatus();
        }
      } catch { /* */ }
    };
  } catch { /* EventSource недоступен — останутся резервные опросы */ }
}

async function pollCron() {
  try {
    const data = await (await fetch('/api/cron')).json();
    for (const j of (data.jobs || [])) {
      const seen = cronSeen[j.id] || 0;
      if (j.lastRun && j.lastRun > seen) {
        cronSeen[j.id] = j.lastRun;
        if (cronPollReady) {
          handleCronEvent({
            jobId: j.id, jobName: j.name, type: j.type, schedule: j.schedule,
            ok: j.lastResult ? j.lastResult.ok !== false : true,
            summary: (j.lastResult && j.lastResult.summary) || '',
            content: (j.lastResult && j.lastResult.summary) || '',
            sessionId: j.lastSessionId || j.sessionId || null,
            at: j.lastRun,
          });
        }
      } else if (!(j.id in cronSeen)) {
        cronSeen[j.id] = j.lastRun || 0;
      }
    }
    cronPollReady = true;
  } catch { /* сервер недоступен — повторим на следующем тике */ }
}

/* ---------- Панель фоновых процессов ---------- */
let procPollTimer = null;
const procExpanded = new Set();

function stopProcPoll() {
  if (procPollTimer) { clearInterval(procPollTimer); procPollTimer = null; }
}

async function openProcesses() {
  showModal('processModal');
  await renderProcesses();
  stopProcPoll();
  procPollTimer = setInterval(renderProcesses, 4000);
}

function fmtUptime(sec) {
  if (sec < 60) return sec + ' с';
  if (sec < 3600) return Math.floor(sec / 60) + ' мин ' + (sec % 60) + ' с';
  return Math.floor(sec / 3600) + ' ч ' + Math.floor((sec % 3600) / 60) + ' мин';
}

async function renderProcesses() {
  const modal = $('#processModal');
  if (!modal || modal.classList.contains('hidden')) { stopProcPoll(); return; }
  let data;
  try { data = await (await fetch('/api/background')).json(); } catch { return; }
  const procs = data.procs || [];
  const box = $('#procList');
  box.innerHTML = '';
  if (!procs.length) {
    box.innerHTML = '<div class="sessions-empty">Фоновых процессов нет. Агент запускает их через run_background: серверы, скрипты, наблюдатели.</div>';
    return;
  }
  for (const p of procs) {
    const item = document.createElement('div');
    item.className = 'proc-item';
    const up = Math.max(0, Math.round((Date.now() - p.startedAt) / 1000));
    const expanded = procExpanded.has(p.id);
    item.innerHTML =
      `<div class="proc-head">
         <span class="proc-dot ${p.alive ? 'running' : 'done'}"></span>
         <b>${escapeHtml(p.name || p.command.slice(0, 40))}</b>
         <span class="proc-cmd" title="${escapeHtml(p.command)}">${escapeHtml(p.command)}</span>
         <span class="proc-meta">PID ${p.pid} · ${fmtUptime(up)}</span>
         <span class="proc-state ${p.alive ? 'on' : 'off'}">${p.alive ? 'выполняется' : 'exit ' + p.exitCode}</span>
       </div>
       <div class="proc-actions">
         <button class="btn" data-log="${escapeHtml(p.id)}">${expanded ? 'Скрыть лог' : 'Лог'}</button>
         ${p.alive ? `<button class="btn danger" data-kill="${escapeHtml(p.id)}">Остановить</button>` : ''}
       </div>`;
    if (expanded) {
      const term = document.createElement('div');
      term.className = 'term-view';
      term.innerHTML = `<div class="term-head">tail · data/background/${escapeHtml(p.id)}.log</div><pre>Загрузка…</pre>`;
      item.appendChild(term);
      fetch(`/api/background/${encodeURIComponent(p.id)}/log?tail=6000`)
        .then((r) => r.json())
        .then((j) => {
          term.querySelector('pre').textContent = j.text || '(лог пуст)';
          term.scrollTop = term.scrollHeight;
        })
        .catch(() => { term.querySelector('pre').textContent = 'Не удалось загрузить лог'; });
    }
    box.appendChild(item);
  }
  box.querySelectorAll('[data-log]').forEach((b) =>
    b.addEventListener('click', () => {
      const id = b.dataset.log;
      if (procExpanded.has(id)) procExpanded.delete(id); else procExpanded.add(id);
      renderProcesses();
    })
  );
  box.querySelectorAll('[data-kill]').forEach((b) =>
    b.addEventListener('click', async () => {
      b.disabled = true;
      try {
        const r = await (await fetch(`/api/background/${encodeURIComponent(b.dataset.kill)}/kill`, { method: 'POST' })).json();
        toast(r.ok ? 'Процесс остановлен' : (r.error || 'Ошибка'), !r.ok);
      } catch (e) { toast(e.message, true); }
      renderProcesses();
      refreshStatus();
    })
  );
}

/* ---------- Мобильный сайдбар ---------- */
function closeSidebarMobile() {
  $('#sidebar').classList.remove('open');
  $('#sidebarBackdrop').classList.remove('show');
}

/* ---------- Сайдбар: сворачивание на десктопе и drawer на узких экранах ---------- */
const SIDEBAR_COLLAPSED_KEY = 'ferst.sidebarCollapsed.v1';
let sidebarCollapsedPref = false;
try { sidebarCollapsedPref = localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === '1'; } catch { /* */ }
function isMobileSidebar() { return window.innerWidth <= 900; }
function applySidebarCollapseState() {
  const sidebar = $('#sidebar');
  const backdrop = $('#sidebarBackdrop');
  if (!sidebar) return;
  const burger = $('#btnBurger');
  if (isMobileSidebar()) {
    document.body.classList.remove('sidebar-collapsed');
    if (backdrop) backdrop.classList.toggle('show', sidebar.classList.contains('open'));
    if (burger) burger.setAttribute('aria-expanded', sidebar.classList.contains('open') ? 'true' : 'false');
    applyBrowserWidth();
    return;
  }
  sidebar.classList.remove('open');
  if (backdrop) backdrop.classList.remove('show');
  document.body.classList.toggle('sidebar-collapsed', !!sidebarCollapsedPref);
  if (burger) burger.setAttribute('aria-expanded', sidebarCollapsedPref ? 'false' : 'true');
  applyBrowserWidth();
}
function toggleSidebar() {
  const sidebar = $('#sidebar');
  if (!sidebar) return;
  if (isMobileSidebar()) {
    const open = !sidebar.classList.contains('open');
    sidebar.classList.toggle('open', open);
    $('#sidebarBackdrop').classList.toggle('show', open);
    return;
  }
  sidebarCollapsedPref = !sidebarCollapsedPref;
  try { localStorage.setItem(SIDEBAR_COLLAPSED_KEY, sidebarCollapsedPref ? '1' : '0'); } catch { /* */ }
  document.body.classList.toggle('sidebar-collapsed', sidebarCollapsedPref);
  const btn = $('#btnBurger');
  if (btn) btn.setAttribute('aria-expanded', sidebarCollapsedPref ? 'false' : 'true');
  applyBrowserWidth();
}

/* ==================== Слэш-команды в чате (/) ====================
 * Встроенные команды в духе OpenCode и Hermes (goal, plan, compact, btw, refine, init, learn, review,
 * model, reasoning, yolo, undo/redo/retry, export и т. д.), динамические команды навыков (/<навык>)
 * и пользовательские команды из markdown-файлов (.opencode/commands, .ferst/commands, data/commands).
 * Ввод «/» в поле сообщения открывает автодополнение (↑↓, Tab, Enter, Esc). */

const slashState = { menuOpen: false, items: [], activeIndex: 0, query: '' };
const slashDynamic = { skills: [], custom: [] };

function slashCmdKey(name) { return String(name || '').trim().replace(/^\//, '').toLowerCase(); }

/** Разобрать ввод «/name args…» → { name, args, raw } или null. */
function parseSlashInput(text) {
  const raw = String(text || '').trim();
  if (!raw.startsWith('/') || raw.startsWith('//')) return null;
  const m = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(raw);
  if (!m) return null;
  return { name: m[1].toLowerCase(), args: (m[2] || '').trim(), raw };
}

/** Обрезка строки для показа в UI без разрыва суррогатной пары. */
function sliceTextClient(s, max) {
  s = String(s === undefined || s === null ? '' : s);
  if (s.length <= max) return s;
  let out = s.slice(0, max);
  const c = out.charCodeAt(out.length - 1);
  if (c >= 0xD800 && c <= 0xDBFF) out = out.slice(0, -1);
  return out + '…';
}

async function slashJson(url, { method = 'GET', body = undefined } = {}) {
  const init = { method };
  if (body !== undefined) { init.headers = { 'Content-Type': 'application/json' }; init.body = JSON.stringify(body); }
  const r = await fetch(url, init);
  let j = {};
  try { j = await r.json(); } catch { j = {}; }
  return { ok: r.ok && j.ok !== false, status: r.status, j, error: j.error || (!r.ok ? 'HTTP ' + r.status : '') };
}

/** Загрузить динамические команды: навыки и пользовательские команды рабочей папки. */
async function loadSlashDynamic() {
  try {
    const r = await fetch('/api/skills');
    if (r.ok) { const j = await r.json(); slashDynamic.skills = Array.isArray(j.skills) ? j.skills : []; }
  } catch { /* без навыков */ }
  try {
    const q = state.sessionId ? ('?sessionId=' + encodeURIComponent(state.sessionId)) : '';
    const r = await fetch('/api/commands' + q);
    if (r.ok) { const j = await r.json(); slashDynamic.custom = Array.isArray(j.commands) ? j.commands : []; }
  } catch { /* без своих команд */ }
  if (slashState.menuOpen) onComposerInputForSlash();
}

/* ---------- Карточки вывода команд в чате ---------- */
function showCommandOutput(title, text, { kind = 'info', ephemeral = false } = {}) {
  hideEmpty();
  if (DOCK_MODE && document.body.classList.contains('dock-collapsed')) setDockCollapsed(false);
  const inner = ensureInner();
  const root = document.createElement('div');
  root.className = 'msg assistant cmd-msg' + (kind === 'error' ? ' cmd-error' : '');
  const av = document.createElement('div');
  av.className = 'avatar cmd-avatar';
  av.innerHTML = icon(kind === 'error' ? 'alert' : 'terminal', 16, 2);
  const body = document.createElement('div');
  body.className = 'msg-body';
  const card = document.createElement('div');
  card.className = 'cmd-card' + (kind === 'error' ? ' error' : '') + (kind === 'warn' ? ' warn' : '');
  const head = document.createElement('div');
  head.className = 'cmd-head';
  head.innerHTML = `<span class="cmd-title">${escapeHtml(title || 'Команда')}</span>` + (ephemeral ? '<span class="cmd-badge">не сохраняется в историю</span>' : '');
  card.appendChild(head);
  const content = document.createElement('div');
  content.className = 'md cmd-content';
  content.innerHTML = renderMarkdown(String(text === undefined || text === null ? '' : text));
  card.appendChild(content);
  body.appendChild(card);
  root.append(av, body);
  inner.appendChild(root);
  scrollBottom(true);
  return root;
}

/* ---------- Полосы состояния: цель (/goal) и план (/plan) над полем ввода ---------- */
function formatGoalText(goal) {
  if (!goal) return 'Цель не задана.\n\nПоставить: `/goal <текст>` — агент будет работать над целью ход за ходом, пока судья не подтвердит достижение (или не кончится бюджет ходов).';
  const lines = [];
  lines.push(`🎯 Цель: ${goal.text}`);
  const st = goal.status === 'done' ? 'достигнута' : goal.status === 'paused' ? 'на паузе' : 'активна';
  lines.push(`Статус: ${st} · ходов: ${goal.turns} / ${goal.maxTurns}`);
  if (goal.criteria && goal.criteria.length) { lines.push('Критерии готовности:'); goal.criteria.forEach((c, i) => lines.push(`${i + 1}. ${c}`)); }
  if (goal.lastJudge) {
    const j = goal.lastJudge;
    lines.push(`Последняя оценка судьи: ${j.done ? 'цель достигнута' : 'ещё не достигнута'}`);
    if (j.progress) lines.push(`  Прогресс: ${j.progress}`);
    if (j.reason) lines.push(`  Причина: ${j.reason}`);
    if (j.nextStep) lines.push(`  Следующий шаг: ${j.nextStep}`);
  }
  lines.push('');
  if (goal.status === 'active') lines.push('Управление: `/goal pause` · `/goal add <критерий>` · `/goal budget <N>` · `/goal clear`. Обычное сообщение прерывает автопродолжение — вернуться: `/goal continue`.');
  else if (goal.status === 'paused') lines.push('Продолжить: `/goal resume` (или `/goal resume 10` — продлить бюджет на 10 ходов) · `/goal continue` — один ход · `/goal clear`.');
  else lines.push('Новая цель: `/goal <текст>`.');
  return lines.join('\n');
}

function renderGoalBar() {
  const bar = $('#goalBar');
  if (!bar) return;
  const g = state.goal;
  if (!g) { bar.classList.add('hidden'); bar.innerHTML = ''; return; }
  bar.classList.remove('hidden');
  bar.className = 'goal-bar ' + (g.status === 'done' ? 'done' : g.status === 'paused' ? 'paused' : 'active');
  const st = g.status === 'done' ? 'достигнута' : g.status === 'paused' ? 'на паузе' : 'в работе';
  const step = g.lastJudge && g.lastJudge.nextStep ? ` · ${g.lastJudge.nextStep}` : '';
  bar.innerHTML = '';
  const txt = document.createElement('span');
  txt.className = 'goal-text';
  txt.innerHTML = `<b>🎯 Цель</b> <span class="goal-name">${escapeHtml(g.text)}</span> <span class="goal-meta">${g.turns}/${g.maxTurns} · ${st}${escapeHtml(step)}</span>`;
  txt.title = formatGoalText(g);
  bar.appendChild(txt);
  const btns = document.createElement('span');
  btns.className = 'goal-btns';
  const mkBtn = (label, title, fn, cls = '') => {
    const b = document.createElement('button');
    b.type = 'button'; b.title = title; b.textContent = label; if (cls) b.className = cls;
    b.addEventListener('click', fn);
    btns.appendChild(b);
  };
  if (g.status === 'active') mkBtn('⏸', 'Пауза цели', () => runGoalBarAction({ action: 'pause' }));
  if (g.status === 'paused') mkBtn('▶', 'Продолжить цель (следующий ход)', () => {
    if (state.streaming) { toast('Агент уже работает — дождись окончания хода', true); return; }
    if (!state.sessionId) return;
    sendMessage('Продолжай работу над целью.', [], { noUserBubble: true, extraBody: { goalRun: true } }).catch(() => {});
  });
  mkBtn('ℹ', 'Показать статус цели', () => { showCommandOutput('/goal', formatGoalText(state.goal), { ephemeral: true }); });
  mkBtn('✕', 'Очистить цель', () => runGoalBarAction({ action: 'clear' }));
  bar.appendChild(btns);
}

function renderTodoBar() {
  const bar = $('#todoBar');
  if (!bar) return;
  const list = Array.isArray(state.todos) ? state.todos : [];
  if (!list.length) { bar.classList.add('hidden'); bar.classList.remove('collapsed'); bar.innerHTML = ''; return; }
  bar.classList.remove('hidden');
  let collapsed = false;
  try { collapsed = localStorage.getItem('ferst.todoCollapsed.v1') === '1'; } catch (e) { /* localStorage недоступен */ }
  bar.classList.toggle('collapsed', collapsed);
  const done = list.filter((t) => t.done).length;
  const pct = list.length ? Math.round((done / list.length) * 100) : 0;
  bar.innerHTML = '';
  const head = document.createElement('div');
  head.className = 'todo-head';
  head.innerHTML =
    `<span class="todo-title">${icon('tasks', 12)} План дел</span>` +
    `<span class="todo-count">${done}/${list.length}</span>` +
    `<span class="todo-progress"><i style="width:${pct}%"></i></span>`;
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'todo-toggle';
  toggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  toggle.setAttribute('aria-label', collapsed ? 'Развернуть план дел' : 'Свернуть план дел');
  toggle.title = collapsed ? 'Развернуть план дел' : 'Свернуть план дел';
  toggle.innerHTML = icon('chevron', 13, 2.2);
  toggle.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const next = !bar.classList.contains('collapsed');
    bar.classList.toggle('collapsed', next);
    toggle.setAttribute('aria-expanded', next ? 'false' : 'true');
    toggle.setAttribute('aria-label', next ? 'Развернуть план дел' : 'Свернуть план дел');
    toggle.title = next ? 'Развернуть план дел' : 'Свернуть план дел';
    try { localStorage.setItem('ferst.todoCollapsed.v1', next ? '1' : '0'); } catch (err) { /* localStorage недоступен */ }
  });
  head.appendChild(toggle);
  bar.appendChild(head);
  const items = document.createElement('div');
  items.className = 'todo-items';
  for (const t of list) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'todo-item' + (t.done ? ' done' : '');
    btn.innerHTML = `<span class="todo-box">${t.done ? icon('check', 10, 2.6) : ''}</span><span class="todo-num">#${escapeHtml(t.id)}</span><span class="todo-text">${escapeHtml(t.text)}</span>`;
    btn.title = t.done ? 'Отметить невыполненной' : 'Отметить выполненной';
    btn.addEventListener('click', () => toggleTodo(t.id));
    items.appendChild(btn);
  }
  bar.appendChild(items);
}

async function toggleTodo(id) {
  if (!state.sessionId) return;
  if (state.todoPending.has(id)) return;
  state.todoPending.add(id);
  try {
    const r = await fetch('/api/sessions/' + encodeURIComponent(state.sessionId) + '/todos', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'toggle', id }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(j.error || 'Не удалось обновить задачу');
    state.todos = Array.isArray(j.todos) ? j.todos.map((t) => ({ id: t.id, text: String(t.text || ''), done: !!t.done })) : state.todos;
    renderTodoBar();
  } catch (e) {
    toast(e.message || 'Ошибка задачи', true);
  } finally {
    state.todoPending.delete(id);
  }
}

async function runGoalBarAction(body) {
  if (!state.sessionId) { state.goal = null; renderGoalBar(); return; }
  const r = await slashJson(`/api/sessions/${encodeURIComponent(state.sessionId)}/goal`, { method: 'POST', body });
  if (!r.ok) { toast(r.error || 'Ошибка цели', true); return; }
  state.goal = r.j.goal || null;
  renderGoalBar();
  if (r.j.message) toast(r.j.message);
}

function renderPlanBar() {
  const bar = $('#planBar');
  if (!bar) return;
  const p = state.plan;
  if (!p) { bar.classList.add('hidden'); bar.innerHTML = ''; return; }
  bar.classList.remove('hidden');
  bar.innerHTML = '';
  const txt = document.createElement('span');
  txt.className = 'plan-text';
  txt.innerHTML = `<b>📋 План</b> <span class="plan-name">${escapeHtml(p.title || 'План')}</span> <span class="plan-meta">${escapeHtml(p.file || '')}${p.steps && p.steps.length ? ' · шагов: ' + p.steps.length : ''}</span>`;
  txt.title = (p.steps && p.steps.length ? p.steps.map((s, i) => `${i + 1}. ${s}`).join('\n') : '') || (p.file || '');
  bar.appendChild(txt);
  const btns = document.createElement('span');
  btns.className = 'goal-btns';
  const mkBtn = (label, title, fn) => {
    const b = document.createElement('button');
    b.type = 'button'; b.title = title; b.textContent = label;
    b.addEventListener('click', fn);
    btns.appendChild(b);
  };
  mkBtn('Показать', 'Показать план', () => handlePlanCommand('show'));
  mkBtn('Выполнить', 'Выполнить план', () => handlePlanCommand('run'));
  mkBtn('✕', 'Очистить план', () => handlePlanCommand('clear'));
  bar.appendChild(btns);
}

/* ---------- Обработчики встроенных команд ---------- */
async function goalSessionAction(body) {
  if (!state.sessionId) return { ok: false, error: 'Сессия ещё не создана — сначала начни чат или поставь цель: /goal <текст>' };
  return slashJson(`/api/sessions/${encodeURIComponent(state.sessionId)}/goal`, { method: 'POST', body });
}

async function handleGoalCommand(args) {
  const raw = String(args || '').trim();
  const firstRaw = raw ? raw.split(/\s+/)[0] : '';
  const first = firstRaw.toLowerCase();
  const rest = raw ? raw.slice(firstRaw.length).trim() : '';
  const subs = ['status', 'show', 'pause', 'resume', 'continue', 'clear', 'add', 'remove', 'budget', 'turns'];
  const sub = subs.includes(first) ? first : '';

  if (!raw || sub === 'status' || sub === 'show') {
    let goal = state.goal;
    if (state.sessionId) {
      const r = await goalSessionAction({ action: 'status' });
      if (r.ok) { goal = r.j.goal || null; state.goal = goal; renderGoalBar(); }
    }
    return showCommandOutput('/goal', formatGoalText(goal), { ephemeral: true });
  }
  if (sub === 'pause' || sub === 'clear') {
    const r = await goalSessionAction({ action: sub });
    if (!r.ok) return showCommandOutput('/goal', r.error, { kind: 'error', ephemeral: true });
    state.goal = r.j.goal || null;
    renderGoalBar();
    return showCommandOutput('/goal', r.j.message || (sub === 'clear' ? 'Цель очищена.' : 'Цель на паузе.'), { ephemeral: true });
  }
  if (sub === 'add') {
    if (!rest) return showCommandOutput('/goal add', 'Использование: `/goal add <критерий готовности>`', { kind: 'error', ephemeral: true });
    const r = await goalSessionAction({ action: 'add', text: rest });
    if (!r.ok) return showCommandOutput('/goal add', r.error, { kind: 'error', ephemeral: true });
    state.goal = r.j.goal; renderGoalBar();
    return showCommandOutput('/goal add', (r.j.message || 'Критерий добавлен.') + '\n\n' + formatGoalText(state.goal), { ephemeral: true });
  }
  if (sub === 'remove') {
    const r = await goalSessionAction({ action: 'remove', spec: rest || 'all' });
    if (!r.ok) return showCommandOutput('/goal remove', r.error, { kind: 'error', ephemeral: true });
    state.goal = r.j.goal; renderGoalBar();
    return showCommandOutput('/goal remove', (r.j.message || '') + '\n\n' + formatGoalText(state.goal), { ephemeral: true });
  }
  if (sub === 'budget' || sub === 'turns') {
    const n = Number(rest);
    if (!Number.isFinite(n) || n < 1) return showCommandOutput('/goal budget', 'Использование: `/goal budget <число ходов от 1 до 100>`', { kind: 'error', ephemeral: true });
    const r = await goalSessionAction({ action: 'setBudget', maxTurns: Math.round(n) });
    if (!r.ok) return showCommandOutput('/goal budget', r.error, { kind: 'error', ephemeral: true });
    state.goal = r.j.goal; renderGoalBar();
    return showCommandOutput('/goal budget', r.j.message || 'Бюджет изменён.', { ephemeral: true });
  }
  if (sub === 'resume' || sub === 'continue') {
    if (state.streaming) {
      if (sub === 'resume') {
        const r = await goalSessionAction({ action: 'resume', extraTurns: Math.max(0, Math.round(Number(rest) || 0)) });
        if (r.ok) { state.goal = r.j.goal; renderGoalBar(); toast(r.j.message || 'Цель возобновлена'); }
        else toast(r.error || 'Ошибка', true);
        return;
      }
      return showCommandOutput('/goal ' + sub, 'Агент уже работает — дождись окончания хода или используй `/goal pause`.', { kind: 'error', ephemeral: true });
    }
    if (!state.sessionId || !state.goal) return showCommandOutput('/goal ' + sub, 'Цель не задана — сначала поставь цель: `/goal <текст>`.', { kind: 'error', ephemeral: true });
    if (state.goal.status === 'done') return showCommandOutput('/goal ' + sub, 'Цель уже достигнута — поставь новую: `/goal <текст>`.', { kind: 'error', ephemeral: true });
    const extra = Math.max(0, Math.round(Number(rest) || 0));
    await sendMessage('Продолжай работу над целью.', [], { noUserBubble: true, extraBody: { goalRun: true, ...(extra ? { goalExtraTurns: extra } : {}) } });
    return;
  }
  if (state.streaming) return showCommandOutput('/goal', 'Агент уже работает — дождись окончания хода или сначала `/stop`, затем `/goal <текст>`.', { kind: 'error', ephemeral: true });
  const text = raw.replace(/^--\s+/, '').trim();
  if (!text) return showCommandOutput('/goal', formatGoalText(state.goal), { ephemeral: true });
  await sendMessage(text, [], {
    displayText: '/goal ' + text,
    title: 'Цель: ' + sliceTextClient(text, 60),
    extraBody: { goalSet: text },
  });
}

async function handlePlanCommand(args, ctx) {
  const raw = String(args || '').trim();
  const firstRaw = raw ? raw.split(/\s+/)[0] : '';
  const first = firstRaw.toLowerCase();
  const rest = raw ? raw.slice(firstRaw.length).trim() : '';
  const sub = ['show', 'status', 'clear', 'run', 'exec'].includes(first) ? first : '';
  const plan = state.plan;
  if (!raw || sub === 'show' || sub === 'status') {
    if (!plan) {
      return showCommandOutput('/plan', 'План не задан.\n\n- `/plan <задача>` — составить подробный план (режим планирования: только чтение, без изменений файлов; план сохраняется в `data/plans/`)\n- `/plan` — показать текущий план\n- `/plan run [указания]` — выполнить план\n- `/plan clear` — открепить план от сессии', { ephemeral: true });
    }
    let text = `**${plan.title}**\nФайл: \`${plan.file}\` · создан ${new Date(plan.createdAt || 0).toLocaleString('ru-RU')}\n\n`;
    if (plan.steps && plan.steps.length) text += plan.steps.map((s, i) => `${i + 1}. ${s}`).join('\n') + '\n\n';
    text += sliceTextClient(plan.content || '', 6000);
    return showCommandOutput('/plan', text, { ephemeral: true });
  }
  if (sub === 'clear') {
    if (!state.sessionId || !state.plan) return showCommandOutput('/plan clear', 'Плана нет.', { ephemeral: true });
    const r = await slashJson(`/api/sessions/${encodeURIComponent(state.sessionId)}/plan`, { method: 'POST', body: { action: 'clear' } });
    state.plan = null; renderPlanBar();
    return showCommandOutput('/plan clear', r.ok ? 'План очищен (файл плана остался на диске).' : (r.error || 'Не удалось очистить план'), { kind: r.ok ? 'info' : 'error', ephemeral: true });
  }
  if (sub === 'run' || sub === 'exec') {
    if (!plan) return showCommandOutput('/plan run', 'Сначала составь план: `/plan <задача>`.', { kind: 'error', ephemeral: true });
    if (state.streaming) return showCommandOutput('/plan run', 'Агент уже работает — дождись окончания хода.', { kind: 'error', ephemeral: true });
    const prompt = `Выполни ранее составленный план «${plan.title}» (файл: ${plan.file}).\n\nТекст плана:\n${sliceTextClient(plan.content || '', 14000)}\n\n` +
      (rest ? `Дополнительные указания: ${rest}\n\n` : '') +
      'Действуй по плану: веди шаги в todo, проверяй результат, в конце отчитайся, что сделано.';
    await sendMessage(prompt, (ctx && ctx.attachments) || [], { displayText: '/plan run' + (rest ? ' ' + rest : ''), extraBody: { mode: 'build' } });
    return;
  }
  if (state.streaming) return showCommandOutput('/plan', 'Агент уже работает — дождись окончания хода.', { kind: 'error', ephemeral: true });
  const task = raw;
  const prompt = `📋 Задача для планирования: ${task}\n\nИзучи проект в рабочей папке и составь подробный пошаговый план реализации. Сейчас режим планирования: только чтение и анализ, без изменения файлов и запуска команд. В конце обязательно сохрани план через инструмент plan_save (title, content, steps): цели, текущее состояние, конкретные шаги (файлы/функции/команды), риски и проверка. Затем кратко резюмируй план.`;
  await sendMessage(prompt, (ctx && ctx.attachments) || [], {
    displayText: '/plan ' + task,
    title: 'План: ' + sliceTextClient(task, 60),
    extraBody: { mode: 'plan' },
  });
}

const SLASH_PROMPTS = {
  review: (args) => `Проведи независимое ревью последней работы в этом диалоге (код, изменения, решение, документ).\n1) Посмотри, что было сделано в недавних сообщениях и какие файлы менялись (git status / git diff, чтение файлов).\n2) Найди баги, риски, регрессии, пропущенные тесты и несоответствия требованиям.\n3) Дай структурированный отчёт: Критично / Важно / Мелочи / Что проверено; для каждой проблемы — файл:строка, суть, как исправить. Ничего не меняй без явной просьбы.\nФокус ревью: ${args || 'общий'}.\n\nОтветь по-русски, кратко и по делу.`,
  learn: (args) => `Научись переиспользуемому навыку: ${args}.\nИзучи источник (файлы, URL, заметки или этот диалог), выдели пошаговую процедуру и сохрани её инструментом learn_skill: name (латиница, snake_case или дефис), description (когда применять), keywords, body (подробная markdown-инструкция с шагами, командами и примерами). Затем кратко покажи, что сохранено.`,
  init: (args) => `Изучи проект в текущей рабочей папке и создай или обнови файл проектных заметок agent.md (инструкции для агента).\n1) Просмотри структуру проекта (list_dir, find_files, read_file ключевых файлов: README, package.json и т. п.).\n2) Определи стек, ключевые модули, команды запуска/сборки/тестов, соглашения и важные особенности.\n3) Дополни agent.md через project_note (или write_file/edit_file при необходимости): разделы «О проекте», «Стек и структура», «Команды», «Соглашения», «Важное». Не удаляй существующие полезные заметки — дополняй.\n4) Кратко отчитайся, что записал.\nДополнительные пожелания: ${args || 'нет'}.`,
};

function makePromptCommandHandler(name, { required = false, title = '' } = {}) {
  return async (args, ctx) => {
    const raw = String(args || '').trim();
    if (required && !raw) return showCommandOutput('/' + name, `Укажи аргумент: \`/${name} <...>\``, { kind: 'error', ephemeral: true });
    if (state.streaming) return showCommandOutput('/' + name, 'Агент уже работает — дождись окончания хода (или используй /steer и /queue).', { kind: 'error', ephemeral: true });
    const prompt = SLASH_PROMPTS[name](raw);
    await sendMessage(prompt, (ctx && ctx.attachments) || [], { displayText: '/' + name + (raw ? ' ' + raw : ''), title: (title || '/' + name) + (raw ? ': ' + sliceTextClient(raw, 40) : '') });
  };
}

async function handleRefineCommand(args) {
  if (!state.sessionId) return showCommandOutput('/refine', 'Сессия ещё не создана — /refine работает в существующем чате.', { kind: 'error', ephemeral: true });
  if (state.streaming) return showCommandOutput('/refine', 'Агент работает — дождись окончания хода.', { kind: 'error', ephemeral: true });
  const root = showCommandOutput('/refine' + (args ? ' · ' + args : ''), 'Анализирую диалог и сохраняю полезные выводы в память…', { ephemeral: true });
  const contentEl = root.querySelector('.cmd-content');
  try {
    const r = await slashJson(`/api/sessions/${encodeURIComponent(state.sessionId)}/refine`, { method: 'POST', body: { focus: args || '' } });
    if (!r.ok) { root.classList.add('cmd-error'); contentEl.innerHTML = renderMarkdown('❌ ' + (r.error || 'Не удалось выполнить рефлексию')); scrollBottom(true); return; }
    const j = r.j || {};
    const lines = [];
    if (j.reflection) lines.push(`**Итог рефлексии:** ${j.reflection}`);
    const facts = Array.isArray(j.savedFacts) ? j.savedFacts : [];
    if (facts.length) { lines.push('', '**Сохранённые факты:**'); facts.forEach((f) => lines.push(`- ${f.subject} · ${f.attribute} = ${f.value}`)); }
    const mems = Array.isArray(j.saved) ? j.saved : [];
    if (mems.length) { lines.push('', '**Заметки в память:**'); mems.forEach((m) => lines.push(`- ${m.file}: ${m.title} — ${m.content}`)); }
    const pn = Array.isArray(j.projectSaved) ? j.projectSaved : [];
    if (pn.length) { lines.push('', '**Заметки в agent.md:**'); pn.forEach((m) => lines.push(`- ${m.title} — ${m.content}`)); }
    if (j.summary) lines.push('', `**Саммари:** сохранено${j.summary.title ? ' — ' + j.summary.title : ''}`);
    if (!facts.length && !mems.length && !pn.length && !j.reflection) lines.push('Новых фактов и заметок не найдено — диалог не дал долговременных выводов.');
    contentEl.innerHTML = renderMarkdown(lines.join('\n'));
  } catch (e) {
    root.classList.add('cmd-error');
    contentEl.innerHTML = renderMarkdown('❌ ' + (e.message || e));
  }
  scrollBottom(true);
}

async function handleBtwCommand(args) {
  const q = String(args || '').trim();
  if (!q) return showCommandOutput('/btw', 'Использование: `/btw <вопрос>` — побочный вопрос по контексту диалога. Ответ не добавляется в историю.', { kind: 'error', ephemeral: true });
  const root = showCommandOutput('/btw', `Думаю над вопросом: ${q}…`, { ephemeral: true });
  const contentEl = root.querySelector('.cmd-content');
  const titleEl = root.querySelector('.cmd-title');
  try {
    const r = await slashJson('/api/btw', { method: 'POST', body: { question: q, sessionId: state.sessionId || null } });
    if (!r.ok) { root.classList.add('cmd-error'); contentEl.innerHTML = renderMarkdown('❌ ' + (r.error || 'Не удалось получить ответ')); }
    else {
      contentEl.innerHTML = renderMarkdown(String(r.j.answer || '(пустой ответ)'));
      if (titleEl) titleEl.textContent = `/btw · ${sliceTextClient(q, 80)}${r.j.model ? ' · ' + r.j.model : ''}`;
    }
  } catch (e) { root.classList.add('cmd-error'); contentEl.innerHTML = renderMarkdown('❌ ' + (e.message || e)); }
  scrollBottom(true);
}

async function handleBgCommand(args) {
  const prompt = String(args || '').trim();
  if (!prompt) return showCommandOutput('/bg', 'Использование: `/bg <задача>` — выполнить задачу в фоне отдельным суб-агентом. Результат появится в панели «Суб-агенты».', { kind: 'error', ephemeral: true });
  const r = await slashJson('/api/bg', { method: 'POST', body: { prompt, sessionId: state.sessionId || null, workspace: state.sessionWorkspace || '' } });
  if (!r.ok) return showCommandOutput('/bg', r.error || 'Не удалось запустить фоновую задачу', { kind: 'error', ephemeral: true });
  showCommandOutput('/bg', `🚀 Фоновая задача запущена: ${prompt}\n\nПрогресс и результат — в панели «Суб-агенты» (кнопка над чатом). Текущий чат свободен.`, { ephemeral: true });
  try { refreshSubagents(); } catch { /* */ }
  toast('Фоновая задача запущена');
}

async function handleSteerCommand(args) {
  const text = String(args || '').trim();
  if (!text) return showCommandOutput('/steer', 'Использование: `/steer <сообщение>` — передать агенту уточнение во время работы (он увидит его после текущего шага инструментов).', { kind: 'error', ephemeral: true });
  if (!state.streaming || !state.sessionId) return showCommandOutput('/steer', 'Агент сейчас не работает — просто напиши сообщение обычным способом (или `/queue <текст>`, чтобы поставить в очередь).', { kind: 'error', ephemeral: true });
  const r = await slashJson(`/api/sessions/${encodeURIComponent(state.sessionId)}/steer`, { method: 'POST', body: { text } });
  if (!r.ok) return showCommandOutput('/steer', r.error || 'Не удалось передать сообщение', { kind: 'error', ephemeral: true });
  toast('📌 Направление передано — агент учтёт его после текущего шага');
}

async function handleQueueCommand(args) {
  const raw = String(args || '').trim();
  const firstRaw = raw ? raw.split(/\s+/)[0] : '';
  const first = firstRaw.toLowerCase();
  const rest = raw ? raw.slice(firstRaw.length).trim() : '';
  const sid = state.sessionId || null;
  if (!raw || first === 'list') {
    await refreshQueue();
    const items = currentQueue();
    if (!items.length) return showCommandOutput('/queue', 'Очередь пуста.', { ephemeral: true });
    const lines = items.map((it, i) => `${i + 1}. ${sliceTextClient(String(it.text || '(вложение)').replace(/\s+/g, ' '), 120)}`);
    return showCommandOutput('/queue', `Очередь (${items.length}):\n${lines.join('\n')}\n\nУправление: \`/queue <сообщение>\` · \`/queue rm <N>\` · \`/queue clear\``, { ephemeral: true });
  }
  if (first === 'clear') {
    const r = await slashJson('/api/queue/clear', { method: 'POST', body: { sessionId: sid } });
    await refreshQueue();
    return showCommandOutput('/queue', r.ok ? 'Очередь очищена.' : (r.error || 'Не удалось очистить очередь'), { kind: r.ok ? 'info' : 'error', ephemeral: true });
  }
  if (first === 'rm' || first === 'remove') {
    const n = Number(rest);
    const items = currentQueue();
    const it = Number.isInteger(n) && n >= 1 ? items[n - 1] : null;
    if (!it) return showCommandOutput('/queue rm', `Укажи номер сообщения в очереди (1..${items.length || 0}) или /queue list.`, { kind: 'error', ephemeral: true });
    const r = await slashJson('/api/queue/' + encodeURIComponent(it.id), { method: 'DELETE' });
    await refreshQueue();
    return showCommandOutput('/queue rm', r.ok ? `Удалено из очереди: ${sliceTextClient(String(it.text || ''), 80)}` : (r.error || 'Не удалось удалить'), { kind: r.ok ? 'info' : 'error', ephemeral: true });
  }
  const msg = first === 'add' ? rest : raw;
  if (!msg) return showCommandOutput('/queue', 'Использование: `/queue <сообщение>`', { kind: 'error', ephemeral: true });
  if (!currentActiveRun() && !state.streaming && !isQueueDispatchingFor(sid)) { await sendMessage(msg, [], { displayText: msg }); return; }
  const r = await slashJson('/api/queue', { method: 'POST', body: { sessionId: sid, text: msg, workspace: state.sessionWorkspace || null } });
  if (!r.ok) return showCommandOutput('/queue', r.error || 'Не удалось добавить в очередь', { kind: 'error', ephemeral: true });
  await refreshQueue();
  toast('Сообщение добавлено в очередь — отправится после текущего ответа');
}

async function handleCompactCommand(args) {
  if (!state.sessionId) return showCommandOutput('/compact', 'Сессия ещё не создана — сжимать нечего.', { kind: 'error', ephemeral: true });
  if (state.streaming) return showCommandOutput('/compact', 'Агент работает — дождись окончания хода.', { kind: 'error', ephemeral: true });
  const root = showCommandOutput('/compact' + (args ? ' · ' + args : ''), 'Сжимаю контекст: суммирую раннюю историю…', { ephemeral: true });
  const contentEl = root.querySelector('.cmd-content');
  try {
    const r = await slashJson(`/api/sessions/${encodeURIComponent(state.sessionId)}/compact`, { method: 'POST', body: { focus: args || '' } });
    if (!r.ok) { root.classList.add('cmd-error'); contentEl.innerHTML = renderMarkdown('❌ ' + (r.error || 'Не удалось сжать контекст')); }
    else {
      const j = r.j;
      contentEl.innerHTML = renderMarkdown(`✅ ${j.message || 'Контекст сжат.'}\n\n**Саммари:**\n${sliceTextClient(String(j.summary || ''), 1500)}\n\n_Полная история осталась в сессии; в модель теперь идёт саммари + последние сообщения._`);
      try { const s = await (await fetch('/api/sessions/' + encodeURIComponent(state.sessionId))).json(); if (s && !s.error) applyContextFromSession(s); } catch { /* */ }
    }
  } catch (e) { root.classList.add('cmd-error'); contentEl.innerHTML = renderMarkdown('❌ ' + (e.message || e)); }
  scrollBottom(true);
}

async function handleLoopCommand(args) {
  const raw = String(args || '').trim();
  if (!raw) return showCommandOutput('/loop', 'Использование:\n- `/loop 10m <запрос>` — повторять запрос каждые 10 минут в этом чате (интервалы: 30s, 10m, 2h, 1d)\n- `/loop stop` — остановить циклы этого чата', { ephemeral: true });
  if (!state.sessionId) return showCommandOutput('/loop', 'Сессия ещё не создана — сначала начни чат в этом окне.', { kind: 'error', ephemeral: true });
  if (/^stop$/i.test(raw)) {
    const r = await slashJson(`/api/sessions/${encodeURIComponent(state.sessionId)}/loop`, { method: 'POST', body: { stop: true } });
    return showCommandOutput('/loop stop', r.ok ? (r.j.message || 'Циклы остановлены.') : (r.error || 'Ошибка'), { kind: r.ok ? 'info' : 'error', ephemeral: true });
  }
  const m = /^(?:every:)?(\d+(?:\.\d+)?[smhd])\s+([\s\S]+)$/i.exec(raw);
  if (!m) return showCommandOutput('/loop', 'Укажи интервал и запрос: `/loop 10m проверь сборку` (или /loop stop).', { kind: 'error', ephemeral: true });
  const r = await slashJson(`/api/sessions/${encodeURIComponent(state.sessionId)}/loop`, { method: 'POST', body: { interval: m[1], prompt: m[2].trim() } });
  if (!r.ok) return showCommandOutput('/loop', r.error || 'Не удалось создать цикл', { kind: 'error', ephemeral: true });
  showCommandOutput('/loop', r.j.message || 'Цикл создан.', { ephemeral: true });
}

/* ---------- Сессия ---------- */
async function handleNewSlashCommand() {
  if (state.streaming) return showCommandOutput('/new', 'Агент работает — дождись окончания хода или /stop.', { kind: 'error', ephemeral: true });
  newChat();
  toast('Новый чат');
}

async function handleSessionsCommand(args) {
  const q = String(args || '').trim();
  if (!q) {
    if (DOCK_MODE && document.body.classList.contains('dock-collapsed')) setDockCollapsed(false);
    openHistory();
    return;
  }
  await refreshSessions();
  const list = state.sessions || [];
  const n = Number(q);
  let hit = null;
  if (Number.isInteger(n) && n >= 1 && n <= list.length) hit = list[n - 1];
  if (!hit) hit = list.find((s) => s.id === q) || null;
  if (!hit) { const ql = q.toLowerCase(); hit = list.find((s) => String(s.title || '').toLowerCase().includes(ql)) || null; }
  if (!hit) return showCommandOutput('/resume', `Сессия «${q}» не найдена. /sessions — открыть список.`, { kind: 'error', ephemeral: true });
  if (state.streaming) return showCommandOutput('/resume', 'Агент работает — дождись окончания хода.', { kind: 'error', ephemeral: true });
  await openSession(hit.id);
  toast(`Открыта сессия: ${hit.title || hit.id}`);
}

async function handleUndoCommand(args) {
  if (state.streaming) return showCommandOutput('/undo', 'Агент работает — дождись окончания хода.', { kind: 'error', ephemeral: true });
  if (!state.sessionId) return showCommandOutput('/undo', 'Нечего отменять: сессия ещё не создана.', { kind: 'error', ephemeral: true });
  const steps = Math.max(1, Math.min(50, Math.round(Number(args) || 1)));
  const r = await slashJson(`/api/sessions/${encodeURIComponent(state.sessionId)}/undo`, { method: 'POST', body: { steps } });
  if (!r.ok) return showCommandOutput('/undo', r.error || 'Не удалось отменить ход', { kind: 'error', ephemeral: true });
  delete state.lastGenBySession[state.sessionId];
  await refreshSessions();
  await openSession(state.sessionId);
  showCommandOutput('/undo', `↩️ ${r.j.message || 'Ход отменён.'}\n\n_Отменяется переписка; файлы, изменённые агентом, не откатываются — для этого \`/rollback\`._`, { ephemeral: true });
}

async function handleRedoCommand() {
  if (state.streaming) return showCommandOutput('/redo', 'Агент работает — дождись окончания хода.', { kind: 'error', ephemeral: true });
  if (!state.sessionId) return showCommandOutput('/redo', 'Нечего возвращать: сессия ещё не создана.', { kind: 'error', ephemeral: true });
  const r = await slashJson(`/api/sessions/${encodeURIComponent(state.sessionId)}/redo`, { method: 'POST', body: {} });
  if (!r.ok) return showCommandOutput('/redo', r.error || 'Нечего возвращать', { kind: 'error', ephemeral: true });
  await refreshSessions();
  await openSession(state.sessionId);
  showCommandOutput('/redo', `↪️ ${r.j.message || 'Ход возвращён.'}`, { ephemeral: true });
}

async function handleRetryCommand() {
  if (state.streaming) return showCommandOutput('/retry', 'Агент работает — дождись окончания хода.', { kind: 'error', ephemeral: true });
  if (!state.sessionId) return showCommandOutput('/retry', 'Нечего повторять: сессия ещё не создана.', { kind: 'error', ephemeral: true });
  const r = await slashJson(`/api/sessions/${encodeURIComponent(state.sessionId)}/retry`, { method: 'POST', body: {} });
  if (!r.ok) return showCommandOutput('/retry', r.error || 'Не удалось повторить последнее сообщение', { kind: 'error', ephemeral: true });
  const text = String(r.j.text || '').trim();
  const atts = Array.isArray(r.j.attachments) ? r.j.attachments : [];
  if (!text && !atts.length) return showCommandOutput('/retry', 'Последнее сообщение пустое — нечего повторять.', { kind: 'error', ephemeral: true });
  await refreshSessions();
  await openSession(state.sessionId);
  await sendMessage(text || 'Осмотри прикреплённые файлы.', atts, { displayText: text || undefined });
}

async function handleBranchCommand(args) {
  if (state.streaming) return showCommandOutput('/branch', 'Агент работает — дождись окончания хода.', { kind: 'error', ephemeral: true });
  if (!state.sessionId) return showCommandOutput('/branch', 'Сессия ещё не создана — ветвить нечего.', { kind: 'error', ephemeral: true });
  const name = String(args || '').trim();
  const r = await slashJson(`/api/sessions/${encodeURIComponent(state.sessionId)}/branch`, { method: 'POST', body: name ? { name } : {} });
  if (!r.ok) return showCommandOutput('/branch', r.error || 'Не удалось создать ветку', { kind: 'error', ephemeral: true });
  await refreshSessions();
  if (r.j.session && r.j.session.id) await openSession(r.j.session.id);
  toast('Создана ветка сессии' + (name ? `: ${name}` : ''));
}

async function handleTitleCommand(args) {
  const title = String(args || '').trim();
  if (!state.sessionId) return showCommandOutput('/title', 'Сессия ещё не создана — название появится после первого сообщения.', { kind: 'error', ephemeral: true });
  if (!title) return showCommandOutput('/title', `Текущее название: «${($('#chatTitle') && $('#chatTitle').textContent) || ''}».\n\nИспользование: \`/title <новое название>\``, { ephemeral: true });
  const r = await slashJson(`/api/sessions/${encodeURIComponent(state.sessionId)}/title`, { method: 'POST', body: { title } });
  if (!r.ok) return showCommandOutput('/title', r.error || 'Не удалось переименовать', { kind: 'error', ephemeral: true });
  const el = $('#chatTitle'); if (el) el.textContent = r.j.title;
  const s = (state.sessions || []).find((x) => x.id === state.sessionId); if (s) s.title = r.j.title;
  renderSessions();
  toast(`Сессия переименована: «${r.j.title}»`);
}

async function handleExportCommand(args) {
  if (!state.sessionId) return showCommandOutput('/export', 'Сессия ещё не создана — экспортировать нечего.', { kind: 'error', ephemeral: true });
  const fmt = String(args || '').trim().toLowerCase() === 'json' ? 'json' : 'md';
  let s = null;
  try { s = await (await fetch('/api/sessions/' + encodeURIComponent(state.sessionId))).json(); } catch { s = null; }
  if (!s || s.error) return showCommandOutput('/export', 'Не удалось загрузить сессию', { kind: 'error', ephemeral: true });
  const safeTitle = String(s.title || 'chat').replace(/[\\/:*?"<>|]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 50) || 'chat';
  let content = ''; let mime = 'text/markdown;charset=utf-8'; let ext = 'md';
  if (fmt === 'json') { content = JSON.stringify(s, null, 2); mime = 'application/json;charset=utf-8'; ext = 'json'; }
  else {
    const lines = [`# ${s.title || 'Чат'}`, '', `_Экспорт INFINITY-AGENT · ${new Date().toLocaleString('ru-RU')} · сообщений: ${(s.messages || []).filter((m) => m && !m.hidden).length}_`, ''];
    for (const m of (s.messages || [])) {
      if (!m || m.hidden) continue;
      if (m.role === 'user') { lines.push('## 👤 Пользователь', '', String(m.content || ''), ''); }
      else if (m.role === 'assistant') {
        const tcs = Array.isArray(m.toolCalls) ? m.toolCalls : [];
        if (tcs.length) lines.push('### 🛠 Инструменты: ' + tcs.map((t) => `${t.name}${t.ok === false ? ' (ошибка)' : ''}`).join(', '), '');
        if (m.content) lines.push('## 🤖 Ассистент', '', String(m.content), '');
      }
    }
    content = lines.join('\n');
  }
  try {
    const blob = new Blob([content], { type: mime });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${safeTitle}.${ext}`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => { try { URL.revokeObjectURL(a.href); } catch { /* */ } }, 3000);
  } catch (e) { return showCommandOutput('/export', 'Не удалось скачать файл: ' + (e.message || e), { kind: 'error', ephemeral: true }); }
  showCommandOutput('/export', `💾 Экспортировано: **${safeTitle}.${ext}** — скачивание началось (в Electron файл сохранится в папку загрузок).`, { ephemeral: true });
}

async function handleStopSlashCommand() {
  if (!currentActiveRun() && !(state.sessionId && isServerSessionRunning(state.sessionId))) {
    return showCommandOutput('/stop', 'Сейчас нечего останавливать — в этой сессии агент не работает.', { ephemeral: true });
  }
  abortCurrentRun(null);
  try { await refreshSessions(); } catch { /* */ }
  showCommandOutput('/stop', '⏹ Остановлено (только эта сессия; остальные продолжают работу). Незавершённый ход помечен и не будет возобновлён автоматически; цель (если есть) остаётся активной — `/goal continue` продолжит работу.', { ephemeral: true });
}

async function handleRollbackCommand(args) {
  if (state.streaming) return showCommandOutput('/rollback', 'Агент работает — дождись окончания хода.', { kind: 'error', ephemeral: true });
  const raw = String(args || '').trim();
  const list = await slashJson('/api/snapshots?limit=12' + (state.sessionId ? '&sessionId=' + encodeURIComponent(state.sessionId) : ''));
  const snaps = (list.j && Array.isArray(list.j.snapshots)) ? list.j.snapshots : [];
  if (!raw || raw.toLowerCase() === 'list') {
    if (!snaps.length) return showCommandOutput('/rollback', 'Снапшотов файлов пока нет — они создаются перед правками агента (write_file, edit_file и т. п.).', { ephemeral: true });
    const lines = snaps.map((sn, i) => `${i + 1}. \`${sn.batchId}\` · ${new Date(sn.ts || 0).toLocaleString('ru-RU')} · ${sn.tool || 'инструмент'} · файлов: ${(sn.files || []).length}`);
    return showCommandOutput('/rollback', 'Снапшоты (откат правок файлов):\n' + lines.join('\n') + '\n\nВосстановить: `/rollback <номер или batchId>`. Файлы с ручными правками после снапшота не перезаписываются.', { ephemeral: true });
  }
  let target = null;
  const n = Number(raw);
  if (Number.isInteger(n) && n >= 1 && n <= snaps.length) target = snaps[n - 1];
  if (!target) target = snaps.find((sn) => sn.batchId === raw) || null;
  if (!target) return showCommandOutput('/rollback', `Снапшот «${raw}» не найден. /rollback — список.`, { kind: 'error', ephemeral: true });
  const r = await slashJson(`/api/snapshots/${encodeURIComponent(target.batchId)}/restore`, { method: 'POST', body: { sessionId: state.sessionId || null } });
  if (!r.ok) return showCommandOutput('/rollback', r.error || 'Не удалось восстановить снапшот', { kind: 'error', ephemeral: true });
  const restored = (r.j.restored || []).map((x) => `${x.path}:${x.action}`).join(', ');
  showCommandOutput('/rollback', `↩️ Снапшот \`${target.batchId}\` восстановлен${restored ? ': ' + restored : ''}.`, { ephemeral: true });
}

async function handleBackupCommand(args) {
  const raw = String(args || '').trim();
  const firstRaw = raw ? raw.split(/\s+/)[0].toLowerCase() : '';
  const rest = raw ? raw.slice(raw.split(/\s+/)[0].length).trim() : '';
  if (!raw || firstRaw === 'list') {
    const r = await slashJson('/api/backups');
    const list = (r.j && r.j.backups) || [];
    if (!list.length) return showCommandOutput('/backup', 'Бэкапов пока нет. Создать: `/backup create`', { ephemeral: true });
    return showCommandOutput('/backup', 'Бэкапы (ZIP):\n' + list.map((b, i) => `${i + 1}. \`${b.name}\` · ${fmtSize(b.size)} · ${new Date(b.createdAt || 0).toLocaleString('ru-RU')}`).join('\n') + '\n\nСоздать: `/backup create` · восстановить: `/backup restore <имя>`.', { ephemeral: true });
  }
  if (firstRaw === 'create') {
    const r = await slashJson('/api/backups', { method: 'POST', body: {} });
    if (!r.ok) return showCommandOutput('/backup', r.error || 'Не удалось создать бэкап', { kind: 'error', ephemeral: true });
    const b = r.j.backup || {};
    return showCommandOutput('/backup', `💾 Бэкап создан: \`${b.name}\` (${fmtSize(b.size)}, файлов: ${b.files}).`, { ephemeral: true });
  }
  if (firstRaw === 'restore') {
    if (!rest) return showCommandOutput('/backup restore', 'Укажи имя бэкапа: `/backup restore <имя>` (список: /backup).', { kind: 'error', ephemeral: true });
    const r = await slashJson('/api/backups/restore', { method: 'POST', body: { name: rest, confirm: true } });
    if (!r.ok) return showCommandOutput('/backup restore', r.error || 'Не удалось восстановить бэкап', { kind: 'error', ephemeral: true });
    return showCommandOutput('/backup restore', `✅ Восстановлено файлов: ${r.j.restored || 0}` + (r.j.safetyBackup ? ` · страховочная копия: \`${r.j.safetyBackup}\`` : '') + (Array.isArray(r.j.warnings) && r.j.warnings.length ? `\nПредупреждения: ${r.j.warnings.join('; ')}` : ''), { ephemeral: true });
  }
  return showCommandOutput('/backup', 'Использование: `/backup [list|create|restore <имя>]`', { kind: 'error', ephemeral: true });
}

/* ---------- Настройки и модель ---------- */
async function activateModelFromCommand(m) {
  const r = await slashJson(`/api/models/${encodeURIComponent(m.id)}/activate`, { method: 'POST', body: {} });
  if (!r.ok) return showCommandOutput('/model', r.error || 'Не удалось переключить модель', { kind: 'error', ephemeral: true });
  await refreshStatus();
  const eng = r.j.engine || {};
  if (eng.ok) showCommandOutput('/model', `✅ Активна модель «${m.name}»: ${eng.model || m.model || 'движок'}${eng.context_length ? ' · контекст ' + Number(eng.context_length).toLocaleString('ru-RU') + ' ток.' : ''}`, { ephemeral: true });
  else showCommandOutput('/model', `Модель «${m.name}» выбрана, но движок недоступен: ${eng.error || 'нет связи'}`, { kind: 'error', ephemeral: true });
}

async function handleModelCommand(args) {
  const raw = String(args || '').trim();
  const r = await slashJson('/api/models');
  if (!r.ok) return showCommandOutput('/model', r.error || 'Не удалось получить список моделей', { kind: 'error', ephemeral: true });
  const models = r.j.models || [];
  const activeId = r.j.activeId || null;
  if (!raw) {
    if (!models.length) return showCommandOutput('/model', 'Сохранённых моделей нет — добавь в «Настройках» → «Модель».', { ephemeral: true });
    const lines = models.map((m, i) => `${i + 1}. ${m.id === activeId ? '✅' : '▫️'} **${m.name}** (${m.type === 'cloud' ? 'облачная' : 'локальная'}) · \`${m.model || 'авто'}\` · ${m.baseUrl}${m.hasApiKey ? ' · ключ ' + (m.apiKeyHint || 'сохранён') : ''}`);
    return showCommandOutput('/model', `Модели (активна для профиля «${(state.status && state.status.profile && state.status.profile.name) || '—'}»):\n` + lines.join('\n') + '\n\nПереключить: `/model <номер, название или id>` · `/model next` · `/model prev`.', { ephemeral: true });
  }
  if (/^(next|следующая)$/i.test(raw) || /^(prev|предыдущая)$/i.test(raw)) {
    if (models.length < 2) return showCommandOutput('/model', 'Сохранена только одна модель — переключать не на что.', { ephemeral: true });
    const cur = Math.max(0, models.findIndex((m) => m.id === activeId));
    const next = /^(next|следующая)$/i.test(raw) ? (cur + 1) % models.length : (cur - 1 + models.length) % models.length;
    return activateModelFromCommand(models[next]);
  }
  const n = Number(raw);
  let hit = null;
  if (Number.isInteger(n) && n >= 1 && n <= models.length) hit = models[n - 1];
  if (!hit) hit = models.find((m) => m.id === raw) || null;
  if (!hit) {
    const q = raw.toLowerCase();
    hit = models.find((m) => String(m.name || '').toLowerCase() === q)
      || models.find((m) => String(m.name || '').toLowerCase().includes(q))
      || models.find((m) => String(m.model || '').toLowerCase() === q)
      || models.find((m) => String(m.model || '').toLowerCase().includes(q)) || null;
  }
  if (!hit) return showCommandOutput('/model', `Модель «${raw}» не найдена. /model — список сохранённых моделей.`, { kind: 'error', ephemeral: true });
  return activateModelFromCommand(hit);
}

async function handleReasoningCommand(args) {
  const raw = String(args || '').trim().toLowerCase();
  const r = await slashJson('/api/settings');
  if (!r.ok) return showCommandOutput('/reasoning', r.error || 'Не удалось прочитать настройки', { kind: 'error', ephemeral: true });
  const set = r.j || {};
  const curEffort = set.effort || 'high';
  const levels = ['auto', 'none', 'low', 'high', 'xhigh'];
  if (!raw) {
    const hide = !!(state.displayPrefs && state.displayPrefs.hideReasoning);
    return showCommandOutput('/reasoning', `Усилие размышления: **${curEffort}** · показ размышлений: **${hide ? 'скрыт' : 'показан'}**.\n\n- \`/reasoning <уровень>\` — изменить усилие (auto, none, low, high, xhigh) — сохраняется в настройках профиля\n- \`/reasoning show\` / \`/reasoning hide\` — показывать или скрывать блок «Размышление» в чате`, { ephemeral: true });
  }
  if (raw === 'show' || raw === 'hide') {
    setDisplayPrefs({ hideReasoning: raw === 'hide', hideToolCalls: !!(state.displayPrefs && state.displayPrefs.hideToolCalls) });
    return showCommandOutput('/reasoning', raw === 'hide' ? 'Блок «Размышление» скрыт в чате.' : 'Блок «Размышление» снова показывается в чате.', { ephemeral: true });
  }
  if (!levels.includes(raw)) return showCommandOutput('/reasoning', `Неизвестный уровень «${raw}». Доступно: ${levels.join(', ')}, show, hide.`, { kind: 'error', ephemeral: true });
  const res = await slashJson('/api/settings', { method: 'POST', body: { effort: raw } });
  if (!res.ok) return showCommandOutput('/reasoning', res.error || 'Не удалось сохранить', { kind: 'error', ephemeral: true });
  refreshStatus();
  return showCommandOutput('/reasoning', `🧠 Усилие размышления: **${raw}** (сохранено для профиля).`, { ephemeral: true });
}

async function handleYoloCommand(args) {
  const raw = String(args || '').trim().toLowerCase();
  const r = await slashJson('/api/permissions');
  if (!r.ok) return showCommandOutput('/yolo', r.error || 'Не удалось прочитать политику разрешений', { kind: 'error', ephemeral: true });
  const cur = (r.j && r.j.mode) || 'ask';
  const label = (m) => m === 'auto' ? 'auto (YOLO — подтверждения отключены)' : m === 'readonly' ? 'readonly (только чтение)' : 'ask (спрашивать подтверждение)';
  let next;
  if (raw === 'status') {
    return showCommandOutput('/yolo', `Режим разрешений: **${label(cur)}**.\n\n\`/yolo\` — переключить YOLO (auto ↔ ask)\n\`/yolo on\` · \`/yolo off\` · \`/yolo status\``, { ephemeral: true });
  }
  if (raw === '' || raw === 'toggle') next = cur === 'auto' ? 'ask' : 'auto';
  else if (raw === 'on' || raw === 'auto' || raw === 'вкл') next = 'auto';
  else if (raw === 'off' || raw === 'ask' || raw === 'выкл') next = 'ask';
  else return showCommandOutput('/yolo', 'Использование: `/yolo [on|off|status]`', { kind: 'error', ephemeral: true });
  if (next === cur) return showCommandOutput('/yolo', `Режим разрешений уже: **${label(cur)}**.`, { ephemeral: true });
  const res = await slashJson('/api/permissions', { method: 'POST', body: { mode: next } });
  if (!res.ok) return showCommandOutput('/yolo', res.error || 'Не удалось изменить режим', { kind: 'error', ephemeral: true });
  refreshStatus();
  if (next === 'auto') showCommandOutput('/yolo', '⚠️ **YOLO включён**: режим разрешений `auto` — опасные действия (команды, управление ПК, создание инструментов, git-коммиты, cron) выполняются без подтверждений. Выключить: `/yolo off`.', { kind: 'warn', ephemeral: true });
  else showCommandOutput('/yolo', `🛡 YOLO выключен: режим \`${next}\` — подтверждения снова включены.`, { ephemeral: true });
}

async function handlePersonaCommand(args) {
  const raw = String(args || '').trim();
  const r = await slashJson('/api/settings');
  if (!r.ok) return showCommandOutput('/persona', r.error || 'Не удалось прочитать настройки', { kind: 'error', ephemeral: true });
  const p = (r.j && r.j.persona) || { enabled: true, character: '' };
  const low = raw.toLowerCase();
  if (!raw) return showCommandOutput('/persona', `Характер INFINITY-AGENT: **${p.enabled === false ? 'выключен' : 'включён'}**\nТекущий характер: ${p.character ? '«' + p.character + '»' : '(базовый)'}\n\n\`/persona <текст>\` — задать характер · \`/persona off\` — выключить · \`/persona on\` — включить · \`/persona reset\` — сбросить текст`, { ephemeral: true });
  let next;
  if (low === 'off' || low === 'выкл') next = { enabled: false, character: p.character || '' };
  else if (low === 'on' || low === 'вкл') next = { enabled: true, character: p.character || '' };
  else if (low === 'reset' || low === 'сброс') next = { enabled: true, character: '' };
  else next = { enabled: true, character: raw.slice(0, 1000) };
  const res = await slashJson('/api/settings', { method: 'POST', body: { persona: next } });
  if (!res.ok) return showCommandOutput('/persona', res.error || 'Не удалось сохранить', { kind: 'error', ephemeral: true });
  refreshStatus();
  return showCommandOutput('/persona', next.enabled === false ? 'Характер INFINITY-AGENT выключен.' : `Характер INFINITY-AGENT: ${next.character ? '«' + next.character + '»' : 'базовый (текст не задан)'}.`, { ephemeral: true });
}

async function handleProfileCommand(args) {
  await refreshProfiles();
  const raw = String(args || '').trim();
  const list = state.profiles || [];
  const curId = state.profileId || 'default';
  if (!raw) {
    const lines = list.map((p) => `${p.id === curId ? '✅' : '▫️'} **${p.name}**${p.isDefault ? ' (основной)' : ''} · \`${p.id}\``);
    return showCommandOutput('/profile', `Профиль: **${(state.status && state.status.profile && state.status.profile.name) || curId}** (\`${curId}\`)\n\nПрофили:\n${lines.join('\n')}\n\nСменить: \`/profile <имя или id>\` (интерфейс перезагрузится).`, { ephemeral: true });
  }
  const q = raw.toLowerCase();
  const hit = list.find((p) => p.id === raw) || list.find((p) => String(p.name || '').toLowerCase() === q) || list.find((p) => String(p.name || '').toLowerCase().includes(q)) || null;
  if (!hit) return showCommandOutput('/profile', `Профиль «${raw}» не найден. /profile — список профилей.`, { kind: 'error', ephemeral: true });
  if (hit.id === curId) return showCommandOutput('/profile', `Профиль «${hit.name}» уже активен.`, { ephemeral: true });
  if (state.streaming || isAnyRunActive()) return showCommandOutput('/profile', 'Агент работает в одной из сессий — переключение профиля перезагрузит интерфейс. Сначала дождись окончания или /stop во всех активных сессиях.', { kind: 'error', ephemeral: true });
  toast(`Переключение на профиль «${hit.name}»…`);
  await switchProfile(hit.id, { noConfirm: true });
}

/* ---------- Информация ---------- */
async function handleStatusCommand() {
  const st = state.status || {};
  const s = st.settings || {};
  const pr = st.profile || {};
  const eng = st.engine || {};
  const goal = state.goal;
  const plan = state.plan;
  const mem = st.memory || {};
  const perm = (st.permissions && st.permissions.mode) || s.permissionsMode || 'ask';
  const lines = [
    `**Профиль:** ${pr.name || '—'} (\`${pr.id || '—'}\`)`,
    `**Модель:** ${eng.model || s.model || '—'} · ${s.mode === 'cloud' ? 'облачная' : 'локальная'} · ${eng.baseUrl || s.baseUrl || '—'} ${eng.ok ? '✅' : '⚠ ' + (eng.error || 'недоступен')}${eng.context_length ? ' · контекст ' + Number(eng.context_length).toLocaleString('ru-RU') + ' ток.' : ''}`,
    `**Сессия:** ${state.sessionId ? '`' + state.sessionId + '` · «' + (($('#chatTitle') && $('#chatTitle').textContent) || '') + '»' : 'новый чат (ещё не сохранён)'}`,
    `**Контекст:** сообщений ${state.contextMeta.messages || 0}${state.contextMeta.compressed ? ' · сжатие саммари активно' : ''} · занято ${fmtTokens(state.contextUsed || 0)} ток.`,
    `**Цель:** ${goal ? goal.text + ' · ' + (goal.status === 'done' ? 'достигнута' : goal.status === 'paused' ? 'на паузе' : 'активна') + ` (${goal.turns}/${goal.maxTurns})` : 'нет'}`,
    `**План:** ${plan ? plan.title + ' · `' + plan.file + '`' : 'нет'}`,
    `**Память:** фактов ${mem.activeFacts || 0}, событий ${mem.events || 0}, саммари ${mem.summaries || 0}, фрагментов ${mem.chunks || 0}`,
    `**Инструменты:** ${(st.tools || []).length} · **Навыки:** ${(st.evolution && st.evolution.skills) || 0} · **Cron:** ${(st.cron && st.cron.jobs) || 0} · **Боты:** ${(st.bots && st.bots.count) || 0}`,
    `**Разрешения:** ${perm === 'auto' ? 'auto (YOLO)' : perm === 'readonly' ? 'readonly' : 'ask'}`,
  ];
  return showCommandOutput('/status', lines.join('\n'), { ephemeral: true });
}

async function handleContextCommand() {
  const st = state.status || {};
  const eng = st.engine || {};
  const info = contextInfo();
  const lines = [
    `**Окно контекста:** ${info.pctLabel} (${fmtTokens(info.used)} из ${fmtTokens(info.limit)} токенов) · источник: ${state.contextSource === 'usage' ? 'данные движка' : state.contextSource === 'estimate' ? 'оценка по истории' : 'нет данных'}`,
    `**Модель:** ${eng.model || '—'}${eng.context_length ? ' · окно ' + Number(eng.context_length).toLocaleString('ru-RU') + ' ток.' : ''}`,
    `**Сообщений:** ${state.contextMeta.messages || 0} · символов: ${state.contextMeta.chars || 0} · сжатие: ${state.contextMeta.compressed ? 'активно (саммари)' : 'нет'}`,
    '',
    'Автосжатие срабатывает при 80% окна; вручную: `/compact [фокус]`.',
  ];
  return showCommandOutput('/context', lines.join('\n'), { ephemeral: true });
}

async function handleUsageCommand() {
  const r = await slashJson('/api/usage');
  if (!r.ok) return showCommandOutput('/usage', r.error || 'Не удалось получить статистику', { kind: 'error', ephemeral: true });
  const j = r.j || {};
  const t = j.total || {};
  const lines = [];
  lines.push(`**Расход токенов (профиль):** запросов ${t.requests || 0} · prompt ${Number(t.prompt || 0).toLocaleString('ru-RU')} · completion ${Number(t.completion || 0).toLocaleString('ru-RU')} · всего ${Number(t.totalTokens || 0).toLocaleString('ru-RU')}${j.costUsd ? ' · ≈ $' + Number(j.costUsd).toFixed(4) : ''}`);
  if (state.sessionId) {
    const sr = await slashJson('/api/usage/session/' + encodeURIComponent(state.sessionId));
    if (sr.ok) {
      const x = sr.j || {};
      lines.push((x.requests || x.prompt || x.completion)
        ? `**Текущая сессия:** запросов ${x.requests || 0} · prompt ${Number(x.prompt || 0).toLocaleString('ru-RU')} · completion ${Number(x.completion || 0).toLocaleString('ru-RU')}${x.costUsd ? ' · ≈ $' + Number(x.costUsd).toFixed(4) : ''}`
        : '**Текущая сессия:** пока нет запросов.');
    }
  }
  const byModel = j.byModel && typeof j.byModel === 'object' ? Object.entries(j.byModel) : [];
  if (byModel.length) {
    lines.push('', '**По моделям:**');
    byModel.sort((a, b) => ((b[1].prompt || 0) + (b[1].completion || 0)) - ((a[1].prompt || 0) + (a[1].completion || 0))).slice(0, 6).forEach(([name, v]) => {
      lines.push(`- ${name}: ${Number((v.prompt || 0) + (v.completion || 0)).toLocaleString('ru-RU')} ток. (${v.requests || 0} запр.)`);
    });
  }
  return showCommandOutput('/usage', lines.join('\n'), { ephemeral: true });
}

async function handleInsightsCommand(args) {
  const days = Math.max(1, Math.min(365, Math.round(Number(args) || 30)));
  const r = await slashJson('/api/usage');
  if (!r.ok) return showCommandOutput('/insights', r.error || 'Не удалось получить аналитику', { kind: 'error', ephemeral: true });
  const j = r.j || {};
  const byDay = j.byDay && typeof j.byDay === 'object' ? j.byDay : {};
  const now = Date.now();
  let totalTok = 0, totalReq = 0, activeDays = 0, peak = null;
  const rows = [];
  for (let i = days - 1; i >= 0; i--) {
    const key = new Date(now - i * 86400000).toISOString().slice(0, 10);
    const v = byDay[key];
    if (!v) continue;
    const tok = (v.prompt || 0) + (v.completion || 0);
    if (tok || v.requests) { activeDays++; totalTok += tok; totalReq += v.requests || 0; if (!peak || tok > peak.tok) peak = { key, tok }; rows.push({ key, tok, req: v.requests || 0 }); }
  }
  const lines = [`**Аналитика за ${days} дн.:** активных дней ${activeDays} · запросов ${totalReq} · токенов ${totalTok.toLocaleString('ru-RU')}`];
  if (peak) lines.push(`**Пиковый день:** ${peak.key} — ${peak.tok.toLocaleString('ru-RU')} ток.`);
  if (rows.length) { lines.push('', ...rows.slice(-10).map((x) => `- ${x.key}: ${x.tok.toLocaleString('ru-RU')} ток. · ${x.req} запр.`)); }
  else lines.push('Данных за период пока нет.');
  const byModel = j.byModel && typeof j.byModel === 'object' ? Object.entries(j.byModel) : [];
  if (byModel.length) {
    byModel.sort((a, b) => ((b[1].prompt || 0) + (b[1].completion || 0)) - ((a[1].prompt || 0) + (a[1].completion || 0)));
    lines.push('', '**Топ моделей:**');
    byModel.slice(0, 5).forEach(([name, v]) => lines.push(`- ${name}: ${Number((v.prompt || 0) + (v.completion || 0)).toLocaleString('ru-RU')} ток. · ${v.requests || 0} запр.`));
  }
  return showCommandOutput('/insights', lines.join('\n'), { ephemeral: true });
}

async function handleMemoryCommand(args) {
  const raw = String(args || '').trim();
  const firstRaw = raw ? raw.split(/\s+/)[0].toLowerCase() : '';
  const rest = raw ? raw.slice(raw.split(/\s+/)[0].length).trim() : '';
  if (!raw || firstRaw === 'stats' || firstRaw === 'status') {
    const r = await slashJson('/api/memory/overview');
    if (!r.ok) return showCommandOutput('/memory', r.error || 'Не удалось получить статистику памяти', { kind: 'error', ephemeral: true });
    const j = r.j || {};
    const lines = [`**Память:** режим ${j.mode || '—'} · файлов ${j.files || 0} · фрагментов ${j.chunks || 0} · событий ${j.events || 0} · фактов ${j.activeFacts || 0}/${j.facts || 0} · саммари ${j.summaries || 0} · HRR ${(j.hrr && j.hrr.associations) || 0}`];
    const facts = Array.isArray(j.activeFactList) ? j.activeFactList : [];
    if (facts.length) { lines.push('', '**Активные факты (до 12):**'); facts.slice(0, 12).forEach((f) => lines.push(`- ${f.subject} · ${f.attribute} = ${f.value}`)); }
    lines.push('', 'Поиск: `/memory search <запрос>` · факты: `/memory facts [limit]`.');
    return showCommandOutput('/memory', lines.join('\n'), { ephemeral: true });
  }
  if (firstRaw === 'facts') {
    const limit = Math.max(1, Math.min(30, Math.round(Number(rest) || 12)));
    const r = await slashJson('/api/memory/facts?limit=' + limit);
    if (!r.ok) return showCommandOutput('/memory facts', r.error || 'Не удалось получить факты', { kind: 'error', ephemeral: true });
    const facts = (r.j && Array.isArray(r.j.facts)) ? r.j.facts : [];
    if (!facts.length) return showCommandOutput('/memory facts', 'Активных фактов пока нет.', { ephemeral: true });
    return showCommandOutput('/memory facts', facts.slice(0, limit).map((f) => `- ${f.subject} · ${f.attribute} = ${f.value}${(f.tags || []).length ? ' [' + f.tags.join(', ') + ']' : ''}`).join('\n'), { ephemeral: true });
  }
  const query = firstRaw === 'search' ? rest : raw;
  if (!query) return showCommandOutput('/memory', 'Использование: `/memory [stats|search <запрос>|facts]`', { ephemeral: true });
  const r = await slashJson('/api/memory/search', { method: 'POST', body: { query, k: 8 } });
  if (!r.ok) return showCommandOutput('/memory search', r.error || 'Поиск не удался', { kind: 'error', ephemeral: true });
  const results = Array.isArray(r.j) ? r.j : ((r.j && r.j.results) || []);
  if (!results.length) return showCommandOutput('/memory search', `По запросу «${query}» ничего не найдено.`, { ephemeral: true });
  const lines = results.slice(0, 8).map((x, i) => {
    const head = x.kind === 'fact' ? `факт · ${x.subject} · ${x.attribute} = ${x.value}` : `${x.kind === 'summary' ? 'саммари' : x.kind === 'event' ? 'событие' : 'заметка'} · ${x.title || x.file || ''}`;
    return `${i + 1}. **${head}**${x.sessionId ? ' · сессия ' + x.sessionId : ''}\n   ${sliceTextClient(String(x.snippet || x.preview || x.content || '').replace(/\s+/g, ' '), 240)}`;
  });
  return showCommandOutput(`/memory search · ${query}`, lines.join('\n'), { ephemeral: true });
}

async function handleToolsCommand(args) {
  let tools = (state.status && state.status.tools) || [];
  if (!tools.length) { try { const j = await (await fetch('/api/tools')).json(); tools = j.tools || []; } catch { /* */ } }
  const q = String(args || '').trim().toLowerCase();
  const filter = q && !['list', 'список'].includes(q)
    ? tools.filter((t) => String(t.name || '').toLowerCase().includes(q) || String(t.description || '').toLowerCase().includes(q))
    : tools;
  if (!filter.length) return showCommandOutput('/tools', q ? `Инструменты по фильтру «${q}» не найдены.` : 'Инструменты не загружены.', { ephemeral: true });
  const names = filter.map((t) => '`' + t.name + '`' + (t.custom ? '*' : ''));
  return showCommandOutput('/tools', `**Инструменты (${filter.length}${q ? ' из ' + tools.length : ''}):**\n` + names.join(' · ') + '\n\n`*` — пользовательские. Подробнее — панель «Инструменты» в сайдбаре.', { ephemeral: true });
}

async function handleSkillsCommand(args) {
  const raw = String(args || '').trim();
  const parts = raw ? raw.split(/\s+/) : [];
  const first = (parts[0] || '').toLowerCase();
  const rest = parts.slice(1).join(' ');
  if (first === 'show' || first === 'info' || first === 'read') {
    const name = rest.toLowerCase();
    if (!name) return showCommandOutput('/skills', 'Использование: `/skills show <имя навыка>`', { kind: 'error', ephemeral: true });
    const r = await slashJson('/api/skills/' + encodeURIComponent(name));
    if (!r.ok) return showCommandOutput('/skills', r.error || 'Навык не найден', { kind: 'error', ephemeral: true });
    const sk = r.j.skill || {};
    return showCommandOutput(`/skills · ${sk.name}`, `**${sk.name}** — ${sk.description || 'без описания'}\nКлючевые слова: ${(sk.keywords || []).join(', ') || '—'} · файл: \`skills/${sk.file || ''}\`\n\n${sliceTextClient(sk.body || '', 4000)}`, { ephemeral: true });
  }
  const list = slashDynamic.skills || [];
  if (!list.length) return showCommandOutput('/skills', 'Навыков пока нет.', { ephemeral: true });
  const lines = list.map((s) => `- \`/${s.name}\` — ${s.description || 'без описания'}`);
  return showCommandOutput('/skills', `**Навыки (${list.length}):** каждый доступен как слэш-команда \`/<имя>\`.\n\n${lines.join('\n')}\n\nПодробнее: \`/skills show <имя>\`. Создание и управление — панель «Эволюция» или \`/learn\`.`, { ephemeral: true });
}

async function handleMcpCommand(args) {
  const raw = String(args || '').trim().toLowerCase();
  if (raw === 'reload' || raw === 'перезагрузить' || raw === 'reload mcp') {
    const r = await slashJson('/api/mcp/reload', { method: 'POST', body: {} });
    if (!r.ok) return showCommandOutput('/mcp', r.error || 'Не удалось перезагрузить MCP', { kind: 'error', ephemeral: true });
    refreshStatus();
    const servers = r.j.servers || [];
    return showCommandOutput('/mcp', `MCP-серверы перезагружены: ${servers.length} (активных: ${servers.filter((s) => s.ok).length}).`, { ephemeral: true });
  }
  const r = await slashJson('/api/mcp');
  if (!r.ok) return showCommandOutput('/mcp', r.error || 'Не удалось получить список MCP', { kind: 'error', ephemeral: true });
  const servers = (r.j && r.j.servers) || [];
  if (!servers.length) return showCommandOutput('/mcp', `MCP-серверы не настроены. Конфиг: \`${(r.j && r.j.configFile) || 'data/mcp.json'}\`. Перезагрузить: \`/mcp reload\`.`, { ephemeral: true });
  const lines = servers.map((s) => `${s.ok ? '✅' : (s.enabled ? '⚠️' : '⏸')} **${s.name}**${s.description ? ' — ' + s.description : ''}${s.error && !s.ok ? ' · ' + s.error : ''}`);
  return showCommandOutput('/mcp', `MCP-серверы (${servers.length}):\n${lines.join('\n')}\n\nПерезагрузить: \`/mcp reload\`.`, { ephemeral: true });
}

async function handleCronCommand(args) {
  const raw = String(args || '').trim();
  const parts = raw ? raw.split(/\s+/) : [];
  const first = (parts[0] || 'list').toLowerCase();
  const rest = parts.slice(1).join(' ');
  const r = await slashJson('/api/cron');
  if (!r.ok) return showCommandOutput('/cron', r.error || 'Не удалось получить cron-задачи', { kind: 'error', ephemeral: true });
  const jobs = (r.j && r.j.jobs) || [];
  const findJob = (spec) => {
    const s = String(spec || '').trim();
    if (!s) return null;
    if (/^\d+$/.test(s) && jobs[Number(s) - 1]) return jobs[Number(s) - 1];
    return jobs.find((j) => j.id === s) || jobs.find((j) => String(j.name || '').toLowerCase().includes(s.toLowerCase())) || null;
  };
  if (first === 'list' || first === '') {
    if (!jobs.length) return showCommandOutput('/cron', 'Cron-задач нет. Создать цикл: `/loop 10m <запрос>` или попроси агента добавить cron-задачу.', { ephemeral: true });
    const lines = jobs.map((j, i) => `${i + 1}. ${j.enabled ? '▶️' : '⏸'} **${j.name}** (\`${j.id}\`) · ${(j.schedule && j.schedule.text) || j.schedule || ''} · ${j.type === 'command' ? 'команда' : 'агенту'}${j.lastRun ? ' · последний запуск ' + new Date(j.lastRun).toLocaleString('ru-RU') : ''}${j.lastResult ? ' · ' + (j.lastResult.ok ? 'ok' : 'ошибка') + ': ' + sliceTextClient(String(j.lastResult.summary || '').replace(/\s+/g, ' '), 60) : ''}`);
    return showCommandOutput('/cron', `Cron-задачи (${jobs.length}):\n${lines.join('\n')}\n\n\`/cron run <номер|id>\` · \`/cron toggle <номер|id>\` · \`/cron rm <номер|id>\`.`, { ephemeral: true });
  }
  const job = findJob(rest);
  if (first === 'run' || first === 'запустить') {
    if (!job) return showCommandOutput('/cron run', 'Задача не найдена. /cron — список.', { kind: 'error', ephemeral: true });
    const rr = await slashJson(`/api/cron/${encodeURIComponent(job.id)}/run`, { method: 'POST', body: {} });
    return showCommandOutput('/cron run', rr.ok ? `▶️ Задача «${job.name}» запущена — результат появится в чате.` : (rr.error || 'Не удалось запустить'), { kind: rr.ok ? 'info' : 'error', ephemeral: true });
  }
  if (['toggle', 'on', 'off', 'вкл', 'выкл', 'pause', 'resume'].includes(first)) {
    if (!job) return showCommandOutput('/cron toggle', 'Задача не найдена. /cron — список.', { kind: 'error', ephemeral: true });
    const enabled = ['on', 'вкл', 'resume'].includes(first) ? true : ['off', 'выкл', 'pause'].includes(first) ? false : !job.enabled;
    const rr = await slashJson(`/api/cron/${encodeURIComponent(job.id)}/toggle`, { method: 'POST', body: { enabled } });
    if (!rr.ok) return showCommandOutput('/cron toggle', rr.error || 'Не удалось переключить', { kind: 'error', ephemeral: true });
    return showCommandOutput('/cron', `${enabled ? '▶️' : '⏸'} Задача «${job.name}»: ${enabled ? 'включена' : 'на паузе'}.`, { ephemeral: true });
  }
  if (['rm', 'remove', 'delete', 'удалить'].includes(first)) {
    if (!job) return showCommandOutput('/cron rm', 'Задача не найдена. /cron — список.', { kind: 'error', ephemeral: true });
    const rr = await slashJson(`/api/cron/${encodeURIComponent(job.id)}`, { method: 'DELETE' });
    if (!rr.ok) return showCommandOutput('/cron rm', rr.error || 'Не удалось удалить', { kind: 'error', ephemeral: true });
    return showCommandOutput('/cron', `🗑 Задача «${job.name}» удалена.`, { ephemeral: true });
  }
  return showCommandOutput('/cron', 'Использование: `/cron [list|run <N>|toggle <N>|rm <N>]`', { kind: 'error', ephemeral: true });
}

async function handleTasksCommand() {
  const [subs, procs, q] = await Promise.all([
    slashJson('/api/subagents').catch(() => ({})),
    slashJson('/api/background').catch(() => ({})),
    slashJson('/api/queue').catch(() => ({})),
  ]);
  const agents = (subs.j && subs.j.agents) || [];
  const running = agents.filter((a) => a.status === 'running');
  const recent = agents.filter((a) => a.status !== 'running').slice(0, 6);
  const procList = (procs.j && procs.j.procs) || [];
  const procRunning = procList.filter((p) => p.alive);
  const qItems = (q.j && q.j.items) || [];
  const lines = [];
  lines.push(`**Суб-агенты:** выполняется ${running.length} · всего ${agents.length}`);
  running.forEach((a) => lines.push(`- ▶️ ${sliceTextClient(String(a.goal || a.id), 100)} · шагов: ${a.steps || 0} · ${Math.round((a.durationMs || 0) / 1000)} с`));
  recent.forEach((a) => lines.push(`- ${a.status === 'done' ? '✅' : a.status === 'error' ? '❌' : '⏹'} ${sliceTextClient(String(a.goal || a.id), 90)} · ${a.status}`));
  lines.push('', `**Фоновые процессы:** выполняется ${procRunning.length} из ${procList.length}`);
  procRunning.slice(0, 6).forEach((p) => lines.push(`- ⚙️ ${p.id} · ${sliceTextClient(String(p.name || p.command || ''), 70)} · PID ${p.pid || '—'}`));
  lines.push('', `**Очередь сообщений:** ${qItems.length}`);
  qItems.slice(0, 5).forEach((it, i) => lines.push(`${i + 1}. ${sliceTextClient(String(it.text || '(вложение)'), 100)}`));
  lines.push('', 'Панели: «Суб-агенты» (кнопка над чатом), «Процессы» и «Очередь задач» в сайдбаре.');
  return showCommandOutput('/tasks', lines.join('\n'), { ephemeral: true });
}

async function handleHelpCommand(args) {
  const q = String(args || '').trim().toLowerCase();
  const groups = {};
  for (const c of SLASH_COMMANDS) { (groups[c.cat] = groups[c.cat] || []).push(c); }
  const matchCmd = (c) => !q || c.name.includes(q) || (c.aliases || []).some((a) => a.includes(q)) || String(c.desc || '').toLowerCase().includes(q);
  const lines = [];
  for (const cat of ['Агент', 'Сессия', 'Настройки', 'Информация']) {
    const list = (groups[cat] || []).filter(matchCmd);
    if (!list.length) continue;
    lines.push(`### ${cat}`);
    for (const c of list) {
      const alias = c.aliases && c.aliases.length ? ' (или ' + c.aliases.map((a) => '/' + a).join(', ') + ')' : '';
      lines.push(`- \`/${c.name}${c.args ? ' ' + c.args : ''}\`${alias} — ${c.desc}`);
    }
    lines.push('');
  }
  const sk = (slashDynamic.skills || []).filter((s) => !q || ('/' + s.name).includes(q) || String(s.description || '').toLowerCase().includes(q));
  if (sk.length) { lines.push('### Навыки (доступны как команды)'); lines.push(sk.map((s) => '`/' + s.name + '`').join(' · ')); lines.push(''); }
  const cc = (slashDynamic.custom || []).filter((c) => !q || ('/' + c.name).includes(q) || String(c.description || '').toLowerCase().includes(q));
  if (cc.length) {
    lines.push('### Свои команды');
    for (const c of cc) lines.push(`- \`/${c.name}${c.argsHint ? ' ' + c.argsHint : ''}\` — ${c.description || 'пользовательская команда'} (${c.scope === 'profile' ? 'профиль' : 'проект'})`);
    lines.push('');
  }
  if (!lines.length) return showCommandOutput('/help', `По фильтру «${q}» команд не найдено. /help — весь список.`, { ephemeral: true });
  lines.push('_Введи `/` в поле ввода — откроется автодополнение (↑↓ — выбор, Tab — вставить, Enter — выполнить, Esc — закрыть). Свои команды — markdown-файлы в `.opencode/commands/`, `.ferst/commands/` (проект) или `data/commands/` профиля._');
  return showCommandOutput('/help' + (q ? ' · ' + q : ''), lines.join('\n'), { ephemeral: true });
}

/* ---------- /curator — куратор (настройки, ручной запуск, архив) ---------- */
async function handleCuratorCommand(rawArgs) {
  const raw = String(rawArgs || '').trim();
  const first = raw.match(/^(\S+)(?:\s+([\s\S]*))?$/);
  const sub = (first ? first[1] : 'status').toLowerCase();
  const tail = first && first[2] ? first[2].trim() : '';
  if (!['status', 'on', 'off', 'run', 'archive', 'restore', 'prompt', 'вкл', 'выкл', 'промпт'].includes(sub)) {
    return showCommandOutput('/curator', 'Команды: `/curator` (статус), `/curator on|off`, `/curator run`, `/curator archive`, `/curator restore <имя> [tool|skill]`, `/curator prompt [текст|reset]`.', { ephemeral: true });
  }
  if (sub === 'on' || sub === 'off' || sub === 'вкл' || sub === 'выкл') {
    const enable = sub === 'on' || sub === 'вкл';
    const r = await slashJson('/api/settings', { method: 'POST', body: { curator: { enabled: enable } } });
    if (!r.ok) return showCommandOutput('/curator', r.error || 'Не удалось сохранить настройку', { kind: 'error', ephemeral: true });
    return showCommandOutput('/curator', enable
      ? '🧭 Куратор включён. Плановая проверка — по интервалу из настроек; запустить сразу: `/curator run`.'
      : 'Куратор выключен (фоновый мониторинг). Супервизор активной сессии настраивается отдельным переключателем.', { ephemeral: true });
  }
  if (sub === 'run') {
    const r = await slashJson('/api/curator/run', { method: 'POST', body: {} });
    if (!r.ok) return showCommandOutput('/curator run', r.error || 'Не удалось запустить куратора', { kind: 'error', ephemeral: true });
    const rep = (r.j && r.j.report) || {};
    const lines = ['🧭 **Куратор: проверка завершена**', ''];
    const a = rep.archived || {};
    lines.push(`**Архив:** инструменты — ${(a.tools || []).join(', ') || 'нет'}; навыки — ${(a.skills || []).join(', ') || 'нет'}.`);
    const mem = rep.memory;
    if (mem && !mem.disabled) {
      lines.push(`**Память:** резервная копия \`${mem.backup || '—'}\`; убрано дублей заметок — ${mem.notesRemoved || 0}; объединено фактов — ${mem.merged || 0}; отозвано — ${mem.retracted || 0}; тем-саммари — ${mem.topics || 0}${mem.error ? ' · ошибка: ' + mem.error : ''}.`);
    } else lines.push('**Память:** выключено в настройках.');
    const ms = rep.missing;
    if (ms && !ms.disabled) {
      const cs = (ms.createdSkills || []).map((x) => x.name);
      const ct = (ms.createdTools || []).map((x) => x.name);
      lines.push(`**Недостающее:** создано навыков — ${cs.length ? cs.join(', ') : '0'}; инструментов — ${ct.length ? ct.join(', ') : '0'}${ms.note ? ' · ' + ms.note : ''}${ms.error ? ' · ошибка: ' + ms.error : ''}.`);
      if ((ms.skipped || []).length) lines.push('Пропущено: ' + ms.skipped.map((x) => `${x.kind} ${x.name || ''} (${x.error})`).join('; '));
    } else lines.push('**Недостающее:** выключено в настройках.');
    if (rep.error) lines.push('Ошибка: ' + rep.error);
    return showCommandOutput('/curator run', lines.join('\n'), { ephemeral: true });
  }
  if (sub === 'prompt' || sub === 'промпт') {
    const lowTail = tail.toLowerCase();
    if (!tail) {
      const sr = await slashJson('/api/settings');
      if (!sr.ok) return showCommandOutput('/curator prompt', sr.error || 'Не удалось прочитать настройки', { kind: 'error', ephemeral: true });
      const curP = String((sr.j && sr.j.curator && sr.j.curator.systemPrompt) || '').trim();
      return showCommandOutput('/curator prompt', curP
        ? `Дополнительный системный промпт куратора (${curP.length} симв.):\n\n${curP}\n\nИзменить: \`/curator prompt <текст>\` · Очистить: \`/curator prompt reset\``
        : 'Дополнительный системный промпт куратора не задан.\n\nЗадать: `/curator prompt <текст>` — добавляется к промптам всех задач куратора (память, анализ пробелов, супервизор).', { ephemeral: true });
    }
    const nextPrompt = (lowTail === 'reset' || lowTail === 'clear' || lowTail === 'сброс') ? '' : tail.slice(0, 8000);
    const r = await slashJson('/api/settings', { method: 'POST', body: { curator: { systemPrompt: nextPrompt } } });
    if (!r.ok) return showCommandOutput('/curator prompt', r.error || 'Не удалось сохранить промпт куратора', { kind: 'error', ephemeral: true });
    return showCommandOutput('/curator prompt', nextPrompt
      ? `✅ Дополнительный системный промпт куратора сохранён (${nextPrompt.length} симв.).`
      : 'Дополнительный системный промпт куратора очищен.', { ephemeral: true });
  }
  const jr = await slashJson('/api/curator');
  if (!jr.ok) return showCommandOutput('/curator', jr.error || 'Куратор недоступен', { kind: 'error', ephemeral: true });
  const j = jr.j || {};
  const cfg = j.settings || {};
  if (sub === 'archive') {
    const t = (j.archive && j.archive.tools) || [];
    const s = (j.archive && j.archive.skills) || [];
    if (!t.length && !s.length) return showCommandOutput('/curator archive', 'Архив куратора пуст.', { ephemeral: true });
    const lines = ['🗄 **Архив куратора**', ''];
    if (t.length) {
      lines.push('**Инструменты:**');
      for (const x of t) lines.push(`- \`${x.name}\` — ${x.description || 'без описания'} · архивирован ${x.archivedAt ? new Date(x.archivedAt).toLocaleDateString('ru-RU') : '—'} (${x.reason || ''})`);
    }
    if (s.length) {
      lines.push('', '**Навыки:**');
      for (const x of s) lines.push(`- \`${x.name}\` — ${x.description || 'без описания'} · архивирован ${x.archivedAt ? new Date(x.archivedAt).toLocaleDateString('ru-RU') : '—'} (${x.reason || ''})`);
    }
    lines.push('', 'Восстановить: `/curator restore <имя>` или попросить агента (инструмент `archive_restore`).');
    return showCommandOutput('/curator archive', lines.join('\n'), { ephemeral: true });
  }
  if (sub === 'restore') {
    if (!tail) return showCommandOutput('/curator restore', 'Укажи имя: `/curator restore <имя> [tool|skill]`.', { kind: 'error', ephemeral: true });
    const parts = tail.split(/\s+/);
    let kind = 'all', name = parts[0];
    if (['tool', 'skill'].includes(parts[0]) && parts[1]) { kind = parts[0]; name = parts[1]; }
    else if (parts[1] && ['tool', 'skill'].includes(parts[1])) { kind = parts[1]; name = parts[0]; }
    const r = await slashJson('/api/curator/restore', { method: 'POST', body: { name, kind } });
    if (!r.ok) return showCommandOutput('/curator restore', r.error || 'Не удалось восстановить из архива', { kind: 'error', ephemeral: true });
    const rr = (r.j && r.j.restored) || {};
    return showCommandOutput('/curator restore', `✅ Восстановлено из архива: ${rr.kind === 'skill' ? 'навык' : 'инструмент'} «${rr.name}» (${rr.file || ''}). ${rr.message || ''}`, { ephemeral: true });
  }
  const last = j.lastRun;
  const lines = [
    `**Куратор:** ${cfg.enabled ? 'включён' : 'выключен'} · период: ${formatCuratorInterval(cfg.intervalMin)} · архивация неиспользуемого через ${cfg.archiveAfterDays} дн.`,
    `Память: ${cfg.memory === false ? 'выкл' : 'вкл'} · создание недостающего: ${cfg.createMissing === false ? 'выкл' : 'вкл'}`,
    `Супервизор сессии: ${cfg.sessionEnabled ? 'вкл' : 'выкл'} · сообщения в чате: ${cfg.sessionVisible === false ? 'скрыты' : 'видны'}`,
    `Доп. системный промпт: ${String(cfg.systemPrompt || '').trim() ? 'задан (' + String(cfg.systemPrompt).trim().length + ' симв.)' : 'не задан'}`,
    j.nextRunAt ? `Следующий плановый запуск: ${new Date(j.nextRunAt).toLocaleString('ru-RU')}` : 'Плановый запуск: выключен',
  ];
  if (last) lines.push(`Последний запуск: ${new Date(last.startedAt || j.lastRunAt).toLocaleString('ru-RU')} — ${summarizeCuratorReportClient(last)}`);
  const at = (j.archive && j.archive.tools) || [];
  const as = (j.archive && j.archive.skills) || [];
  lines.push(`Архив: инструменты — ${at.map((x) => x.name).join(', ') || 'нет'}; навыки — ${as.map((x) => x.name).join(', ') || 'нет'}.`);
  lines.push('', 'Команды: `/curator on|off`, `/curator run`, `/curator archive`, `/curator restore <имя>`, `/curator prompt [текст|reset]`. Настройки — «Настройки → Куратор».');
  return showCommandOutput('/curator', lines.join('\n'), { ephemeral: true });
}

/* ---------- Реестр встроенных команд ---------- */
const SLASH_COMMANDS = [
  // Агент
  { name: 'goal', aliases: [], args: '<текст>|status|pause|resume|continue|clear|add|remove|budget', cat: 'Агент', desc: 'Долгосрочная цель (Ralph loop): судья после каждого хода, автопродолжение до достижения или конца бюджета ходов', handle: handleGoalCommand },
  { name: 'plan', aliases: [], args: '[задача|show|run|clear]', cat: 'Агент', desc: 'Режим планирования: составить подробный план без изменений файлов; /plan — показать, /plan run — выполнить', handle: handlePlanCommand },
  { name: 'review', aliases: [], args: '[инструкции]', cat: 'Агент', desc: 'Независимое ревью последней работы: баги, риски, пропущенные тесты (ничего не меняет)', handle: makePromptCommandHandler('review', { title: 'Ревью' }) },
  { name: 'refine', aliases: [], args: '[фокус]', cat: 'Агент', desc: 'Проанализировать диалог и сохранить полезные выводы в память (факты, заметки, agent.md)', handle: handleRefineCommand },
  { name: 'learn', aliases: [], args: '<что выучить>', cat: 'Агент', desc: 'Выучить переиспользуемый навык из файлов, URL или диалога и сохранить его (learn_skill)', handle: makePromptCommandHandler('learn', { required: true, title: 'Навык' }) },
  { name: 'init', aliases: [], args: '[заметки]', cat: 'Агент', desc: 'Просканировать проект и создать/обновить agent.md (инструкции проекта для агента)', handle: makePromptCommandHandler('init', { title: 'agent.md' }) },
  { name: 'btw', aliases: [], args: '<вопрос>', cat: 'Агент', desc: 'Побочный вопрос по контексту диалога — ответ не попадает в историю', handle: handleBtwCommand },
  { name: 'bg', aliases: ['background'], args: '<задача>', cat: 'Агент', desc: 'Выполнить задачу в фоне отдельным суб-агентом (результат — в панели «Суб-агенты»)', handle: handleBgCommand },
  { name: 'steer', aliases: [], args: '<сообщение>', cat: 'Агент', desc: 'Передать агенту уточнение во время работы — он увидит его после текущего шага инструментов', handle: handleSteerCommand },
  { name: 'queue', aliases: ['q'], args: '[сообщение|list|rm <N>|clear]', cat: 'Агент', desc: 'Поставить сообщение в очередь (не прерывая ответ) или посмотреть/очистить очередь', handle: handleQueueCommand },
  { name: 'compact', aliases: ['compress'], args: '[фокус]', cat: 'Агент', desc: 'Сжать контекст вручную: ранняя история → саммари (можно указать фокус)', handle: handleCompactCommand },
  { name: 'loop', aliases: [], args: '<интервал> <запрос>|stop', cat: 'Агент', desc: 'Повторять запрос по расписанию в этом чате (например: /loop 10m проверь сборку)', handle: handleLoopCommand },
  // Сессия
  { name: 'new', aliases: ['reset'], args: '', cat: 'Сессия', desc: 'Начать новый чат', handle: handleNewSlashCommand },
  { name: 'clear', aliases: [], args: '', cat: 'Сессия', desc: 'Очистить экран и начать новый чат', handle: handleNewSlashCommand },
  { name: 'sessions', aliases: ['history', 'resume'], args: '[название|id|номер]', cat: 'Сессия', desc: 'Открыть список чатов или сразу перейти к сессии по названию/id/номеру', handle: handleSessionsCommand },
  { name: 'undo', aliases: [], args: '[N]', cat: 'Сессия', desc: 'Отменить последние N ходов пользователя (вернуть: /redo)', handle: handleUndoCommand },
  { name: 'redo', aliases: [], args: '', cat: 'Сессия', desc: 'Вернуть отменённый ход (/undo)', handle: handleRedoCommand },
  { name: 'retry', aliases: [], args: '', cat: 'Сессия', desc: 'Повторить последнее сообщение пользователя заново', handle: handleRetryCommand },
  { name: 'branch', aliases: ['fork'], args: '[название]', cat: 'Сессия', desc: 'Создать ветку (полную копию) текущей сессии и перейти в неё', handle: handleBranchCommand },
  { name: 'title', aliases: [], args: '[название]', cat: 'Сессия', desc: 'Показать или изменить название текущей сессии', handle: handleTitleCommand },
  { name: 'export', aliases: [], args: '[md|json]', cat: 'Сессия', desc: 'Скачать текущий чат в Markdown или JSON', handle: handleExportCommand },
  { name: 'stop', aliases: [], args: '', cat: 'Сессия', desc: 'Остановить текущий ответ агента', handle: handleStopSlashCommand },
  { name: 'rollback', aliases: [], args: '[номер|batchId]', cat: 'Сессия', desc: 'Список снапшотов файлов и откат правок агента к выбранному', handle: handleRollbackCommand },
  { name: 'backup', aliases: ['snapshot'], args: '[list|create|restore <имя>]', cat: 'Сессия', desc: 'Резервные копии профиля: список, создать, восстановить', handle: handleBackupCommand },
  // Настройки
  { name: 'model', aliases: [], args: '[номер|название|id|next|prev]', cat: 'Настройки', desc: 'Показать сохранённые модели и переключить активную для профиля', handle: handleModelCommand },
  { name: 'reasoning', aliases: ['effort'], args: '[auto|none|low|high|xhigh|show|hide]', cat: 'Настройки', desc: 'Усилие размышления модели и показ блока «Размышление»', handle: handleReasoningCommand },
  { name: 'yolo', aliases: [], args: '[on|off|status]', cat: 'Настройки', desc: 'Переключить YOLO-режим (auto): опасные действия без подтверждений', handle: handleYoloCommand },
  { name: 'persona', aliases: ['personality', 'character'], args: '[текст|on|off|reset]', cat: 'Настройки', desc: 'Характер INFINITY-AGENT: показать, задать, выключить', handle: handlePersonaCommand },
  { name: 'profile', aliases: [], args: '[имя|id]', cat: 'Настройки', desc: 'Показать профили или переключиться на другой профиль', handle: handleProfileCommand },
  { name: 'curator', aliases: [], args: '[status|on|off|run|archive|restore <имя>|prompt [текст|reset]]', cat: 'Настройки', desc: 'Куратор: архив инструментов/навыков, работа с памятью, супервизор сессии, создание недостающего, доп. системный промпт', handle: handleCuratorCommand },
  // Информация
  { name: 'help', aliases: [], args: '[фильтр]', cat: 'Информация', desc: 'Список всех команд (встроенных, навыков и своих) с описаниями', handle: handleHelpCommand },
  { name: 'status', aliases: [], args: '', cat: 'Информация', desc: 'Профиль, модель, сессия, контекст, цель, план, память, разрешения', handle: handleStatusCommand },
  { name: 'context', aliases: ['ctx'], args: '', cat: 'Информация', desc: 'Заполнение окна контекста и состояние сжатия', handle: handleContextCommand },
  { name: 'usage', aliases: ['cost'], args: '', cat: 'Информация', desc: 'Расход токенов и стоимость (профиль и текущая сессия)', handle: handleUsageCommand },
  { name: 'insights', aliases: [], args: '[дней]', cat: 'Информация', desc: 'Аналитика использования за период (по дням и моделям)', handle: handleInsightsCommand },
  { name: 'memory', aliases: [], args: '[stats|search <запрос>|facts]', cat: 'Информация', desc: 'Память агента: статистика, поиск, активные факты', handle: handleMemoryCommand },
  { name: 'tools', aliases: [], args: '[фильтр]', cat: 'Информация', desc: 'Список доступных инструментов', handle: handleToolsCommand },
  { name: 'skills', aliases: [], args: '[list|show <имя>]', cat: 'Информация', desc: 'Навыки агента; каждый навык доступен и как команда /<навык>', handle: handleSkillsCommand },
  { name: 'mcp', aliases: [], args: '[reload]', cat: 'Информация', desc: 'Статус MCP-серверов и перезагрузка конфига', handle: handleMcpCommand },
  { name: 'cron', aliases: [], args: '[list|run <N>|toggle <N>|rm <N>]', cat: 'Информация', desc: 'Cron-задачи профиля: список, запуск, пауза, удаление', handle: handleCronCommand },
  { name: 'tasks', aliases: ['agents', 'subagents'], args: '', cat: 'Информация', desc: 'Активные суб-агенты, фоновые процессы и очередь сообщений', handle: handleTasksCommand },
];

/** Все команды для автодополнения: встроенные + навыки + пользовательские (свои перекрывают по имени). */
function allSlashCommands() {
  const map = new Map();
  for (const c of SLASH_COMMANDS) {
    map.set(c.name, { type: 'builtin', name: c.name, aliases: c.aliases || [], args: c.args || '', desc: c.desc, cat: c.cat, cmd: c });
  }
  for (const s of (slashDynamic.skills || [])) {
    const name = String(s.name || '').toLowerCase();
    if (!name || map.has(name)) continue;
    map.set(name, { type: 'skill', name, aliases: [], args: '[задача]', desc: 'Навык: ' + (s.description || 'применить процедуру навыка'), cat: 'Навыки', skill: s });
  }
  for (const c of (slashDynamic.custom || [])) {
    const name = String(c.name || '').toLowerCase();
    if (!name) continue;
    const argsHint = c.argsHint || '';
    map.set(name, { type: 'custom', name, aliases: [], args: argsHint || (c.hasArgs ? '[аргументы]' : ''), desc: c.description || 'Пользовательская команда', cat: 'Свои команды', custom: c });
  }
  return [...map.values()];
}

function findSlashCommand(name) {
  const key = slashCmdKey(name);
  const all = allSlashCommands();
  return all.find((c) => c.name === key) || all.find((c) => (c.aliases || []).includes(key)) || null;
}

/* ---------- Выполнение команд (навыки, свои, встроенные) ---------- */
async function executeSkillCommand(item, args, ctx) {
  const name = item.name;
  let sk = null;
  try { const r = await slashJson('/api/skills/' + encodeURIComponent(name) + '?use=1'); if (r.ok) sk = r.j.skill; } catch { /* */ }
  if (!sk) return showCommandOutput('/' + name, `Не удалось загрузить навык «${name}».`, { kind: 'error', ephemeral: true });
  if (state.streaming) return showCommandOutput('/' + name, 'Агент уже работает — дождись окончания хода (или /steer, /queue).', { kind: 'error', ephemeral: true });
  const task = String(args || '').trim();
  const prompt = `Используй навык «${sk.name}» (${sk.description || 'процедура навыка'}).\n\n### Навык: ${sk.name}\n${sliceTextClient(sk.body || '', 12000)}\n\n` +
    (task ? `Задача пользователя: ${task}` : 'Примени процедуру навыка к текущей ситуации и запросу пользователя. Если не хватает задачи — уточни её одним вопросом.');
  await sendMessage(prompt, (ctx && ctx.attachments) || [], { displayText: '/' + name + (task ? ' ' + task : ''), title: 'Навык: ' + name });
}

async function executeCustomCommand(item, args, ctx) {
  if (state.streaming) return showCommandOutput('/' + item.name, 'Агент уже работает — дождись окончания хода (или /steer, /queue).', { kind: 'error', ephemeral: true });
  const r = await slashJson('/api/commands/expand', { method: 'POST', body: { name: item.name, args: args || '', sessionId: state.sessionId || null, workspace: state.sessionWorkspace || undefined } });
  if (!r.ok) return showCommandOutput('/' + item.name, r.error || 'Не удалось выполнить команду', { kind: 'error', ephemeral: true });
  const j = r.j || {};
  const prompt = String(j.prompt || '').trim();
  if (!prompt) return showCommandOutput('/' + item.name, 'Команда раскрылась в пустой запрос — проверь шаблон файла команды.', { kind: 'error', ephemeral: true });
  const displayText = '/' + item.name + (args ? ' ' + args : '');
  if (j.subagent) {
    const br = await slashJson('/api/bg', { method: 'POST', body: { prompt, sessionId: state.sessionId || null, workspace: state.sessionWorkspace || '', title: displayText } });
    if (!br.ok) return showCommandOutput(displayText, br.error || 'Не удалось запустить фоновую команду', { kind: 'error', ephemeral: true });
    showCommandOutput(displayText, '🚀 Команда запущена в фоне (суб-агент). Результат — в панели «Суб-агенты».', { ephemeral: true });
    try { refreshSubagents(); } catch { /* */ }
    return;
  }
  if (j.agent === 'plan') {
    await sendMessage(prompt, (ctx && ctx.attachments) || [], { displayText, title: 'План: ' + sliceTextClient(args || item.name, 50), extraBody: { mode: 'plan' } });
    return;
  }
  await sendMessage(prompt, (ctx && ctx.attachments) || [], { displayText });
}

async function executeSlashCommand(item, args, ctx) {
  try {
    if (item.type === 'skill') return await executeSkillCommand(item, args, ctx);
    if (item.type === 'custom') return await executeCustomCommand(item, args, ctx);
    return await item.cmd.handle(args, ctx);
  } catch (e) {
    showCommandOutput('/' + item.name, 'Ошибка команды: ' + (e.message || e), { kind: 'error', ephemeral: true });
  }
}

/* ---------- Автодополнение в поле ввода ---------- */
function onComposerInputForSlash() {
  const val = inputEl.value || '';
  const pos = typeof inputEl.selectionStart === 'number' ? inputEl.selectionStart : val.length;
  const before = val.slice(0, pos);
  // меню только пока курсор в первом слове, начинающемся с "/" (как только начались аргументы — закрываем)
  if (!/^\/[^\s]*$/.test(before) || val.includes('\n')) { closeSlashMenu(); return; }
  const query = before.slice(1).toLowerCase();
  slashState.query = query;
  const all = allSlashCommands();
  const scored = [];
  for (const c of all) {
    const hay = [c.name, ...(c.aliases || [])];
    let rank = -1;
    if (!query) rank = 0;
    else if (hay.some((h) => h === query)) rank = 1;
    else if (hay.some((h) => h.startsWith(query))) rank = 2;
    else if (c.name.includes(query) || hay.some((h) => h.includes(query))) rank = 3;
    else if (String(c.desc || '').toLowerCase().includes(query)) rank = 4;
    if (rank >= 0) scored.push({ c, rank });
  }
  // при пустом запросе сохраняем порядок реестра (важные команды — сверху), при поиске — по алфавиту
  scored.sort((a, b) => (a.rank - b.rank) || (query ? a.c.name.localeCompare(b.c.name) : 0));
  const items = scored.slice(0, 80).map((x) => x.c);
  if (!items.length) { closeSlashMenu(); return; }
  slashState.items = items;
  if (slashState.activeIndex >= items.length) slashState.activeIndex = 0;
  if (!slashState.menuOpen) slashState.activeIndex = 0;
  slashState.menuOpen = true;
  renderSlashMenu();
}

function renderSlashMenu() {
  const menu = $('#slashMenu');
  if (!menu) return;
  if (!slashState.menuOpen || !slashState.items.length) { menu.classList.add('hidden'); menu.innerHTML = ''; return; }
  menu.classList.remove('hidden');
  const catIcon = { 'Агент': 'zap', 'Сессия': 'history', 'Настройки': 'wrench', 'Информация': 'book', 'Навыки': 'sparkles', 'Свои команды': 'terminal' };
  const rows = slashState.items.map((c, i) => {
    const active = i === slashState.activeIndex;
    const badge = c.type === 'skill' ? '<span class="slash-badge skill">навык</span>' : c.type === 'custom' ? '<span class="slash-badge custom">своя</span>' : '';
    return `<div class="slash-item${active ? ' active' : ''}" data-idx="${i}" role="option" aria-selected="${active ? 'true' : 'false'}">` +
      `<span class="slash-ic">${icon(catIcon[c.cat] || 'terminal', 13, 2)}</span>` +
      `<span class="slash-main"><span class="slash-name">/${escapeHtml(c.name)}${c.args ? '<em>' + escapeHtml(' ' + c.args) + '</em>' : ''}</span>${badge}</span>` +
      `<span class="slash-desc">${escapeHtml(c.desc || '')}</span></div>`;
  }).join('');
  menu.innerHTML = rows +
    '<div class="slash-foot"><span><b>↑↓</b> выбор</span><span><b>Tab</b> вставить</span><span><b>Enter</b> выполнить / вставить аргументы</span><span><b>Esc</b> закрыть</span></div>';
  const act = menu.querySelector('.slash-item.active');
  if (act && act.scrollIntoView) { try { act.scrollIntoView({ block: 'nearest' }); } catch { /* */ } }
}

function closeSlashMenu() {
  if (!slashState.menuOpen) return;
  slashState.menuOpen = false;
  slashState.items = [];
  slashState.activeIndex = 0;
  const menu = $('#slashMenu');
  if (menu) { menu.classList.add('hidden'); menu.innerHTML = ''; }
}

function applySlashItem(c, { execute = false } = {}) {
  if (!c) return;
  const needsArgs = !!(c.args && c.args.trim());
  inputEl.value = '/' + c.name + (needsArgs && !execute ? ' ' : '');
  inputEl.style.height = 'auto';
  if (typeof autoGrowInput === 'function') autoGrowInput();
  closeSlashMenu();
  if (document.activeElement === inputEl) { try { inputEl.setSelectionRange(inputEl.value.length, inputEl.value.length); } catch { /* */ } }
  if (execute && !needsArgs) handleSubmit();
}

/** Клавиши при открытом меню команд. Возвращает true, если событие обработано. */
function handleSlashMenuKeydown(e) {
  if (!slashState.menuOpen || !slashState.items.length) return false;
  if (e.key === 'ArrowDown') { e.preventDefault(); slashState.activeIndex = (slashState.activeIndex + 1) % slashState.items.length; renderSlashMenu(); return true; }
  if (e.key === 'ArrowUp') { e.preventDefault(); slashState.activeIndex = (slashState.activeIndex - 1 + slashState.items.length) % slashState.items.length; renderSlashMenu(); return true; }
  if (e.key === 'Escape') { e.preventDefault(); closeSlashMenu(); return true; }
  if (e.key === 'Tab') { e.preventDefault(); applySlashItem(slashState.items[slashState.activeIndex], { execute: false }); return true; }
  const active = slashState.items[slashState.activeIndex];
  // Пробел после выбранной команды: дописываем каноническое имя и закрываем меню — дальше можно вводить аргументы
  if (e.key === ' ' && active) {
    e.preventDefault();
    inputEl.value = '/' + active.name + ' ';
    if (typeof autoGrowInput === 'function') autoGrowInput();
    closeSlashMenu();
    if (document.activeElement === inputEl) { try { inputEl.setSelectionRange(inputEl.value.length, inputEl.value.length); } catch { /* */ } }
    return true;
  }
  if (e.key === 'Enter' && !e.shiftKey) {
    if (!active) return false;
    e.preventDefault();
    // Enter выполняет выбранную команду сразу (если нужны аргументы — команда покажет подсказку; Tab вставит имя с пробелом)
    inputEl.value = '/' + active.name;
    closeSlashMenu();
    handleSubmit();
    return true;
  }
  return false;
}

function initSlashCommandsUi() {
  const menu = $('#slashMenu');
  if (menu) menu.addEventListener('mousedown', (e) => e.preventDefault());
  document.addEventListener('click', (e) => {
    const m = $('#slashMenu');
    if (!m || m.classList.contains('hidden')) return;
    const item = e.target && e.target.closest ? e.target.closest('.slash-item') : null;
    if (item) {
      const c = slashState.items[Number(item.dataset.idx)];
      if (!c) return;
      // клик по команде выполняет её (аргументы можно ввести после имени команды и пробела)
      inputEl.value = '/' + c.name;
      closeSlashMenu();
      handleSubmit();
      return;
    }
    if (e.target !== inputEl) closeSlashMenu();
  });
}

/* ---------- События ---------- */
function bindEvents() {
  $('#btnNewChat').addEventListener('click', newChat);
  $('#btnSettings').addEventListener('click', openSettings);
  $('#btnSaveSettings').addEventListener('click', saveSettings);
  // Живое общение, характер, проверка подключения движка
  if ($('#btnLiveChatNow')) $('#btnLiveChatNow').addEventListener('click', triggerLiveChatNow);
  if ($('#btnScreenshotRegion')) $('#btnScreenshotRegion').addEventListener('click', captureScreenshotRegion);
  // Профили: меню у логотипа (переключение, создание, переименование, удаление)
  if ($('#btnProfileMenu')) $('#btnProfileMenu').addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    toggleProfileMenu();
  });
  if ($('#profileMenuList')) $('#profileMenuList').addEventListener('click', (e) => {
    const item = e.target.closest('.pm-profile');
    if (!item) return;
    const id = item.getAttribute('data-profile-id');
    closeProfileMenu();
    if (id) switchProfile(id);
  });
  if ($('#btnProfileAdd')) $('#btnProfileAdd').addEventListener('click', () => { closeProfileMenu(); openProfileModal('create'); });
  if ($('#btnProfileRename')) $('#btnProfileRename').addEventListener('click', () => { closeProfileMenu(); openProfileModal('rename'); });
  if ($('#btnProfileDelete')) $('#btnProfileDelete').addEventListener('click', () => {
    const btn = $('#btnProfileDelete');
    if (btn && btn.disabled) return;
    closeProfileMenu();
    deleteCurrentProfile();
  });
  document.addEventListener('click', (e) => {
    const box = $('#profileBox');
    if (box && box.classList.contains('open') && !box.contains(e.target)) closeProfileMenu();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const box = $('#profileBox');
    if (box && box.classList.contains('open')) {
      closeProfileMenu();
      try { $('#btnProfileMenu')?.focus(); } catch { /* */ }
    }
  });
  if ($('#btnProfileModalSave')) $('#btnProfileModalSave').addEventListener('click', saveProfileModal);
  if ($('#profileNameInput')) $('#profileNameInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); saveProfileModal(); }
  });
  // Сохранённые модели: редактор (добавление, изменение, проверка подключения, удаление ключа)
  if ($('#btnModelAdd')) $('#btnModelAdd').addEventListener('click', () => openModelEditor(null));
  if ($('#btnMCancel')) $('#btnMCancel').addEventListener('click', closeModelEditor);
  if ($('#btnMSave')) $('#btnMSave').addEventListener('click', saveModelFromEditor);
  if ($('#btnMTest')) $('#btnMTest').addEventListener('click', testModelFromEditor);
  if ($('#btnMToggleKey')) $('#btnMToggleKey').addEventListener('click', () => {
    const inp = $('#mApiKey');
    const show = inp.type === 'password';
    inp.type = show ? 'text' : 'password';
    $('#btnMToggleKey').textContent = show ? 'Скрыть' : 'Показать';
  });
  if ($('#btnMClearKey')) $('#btnMClearKey').addEventListener('click', () => {
    if (!modelsState.draft) return;
    captureModelEditor();
    modelsState.draft.apiKey = '';
    modelsState.draft.clearApiKey = true;
    fillModelEditor();
    toast('Ключ будет удалён после сохранения модели');
  });
  if ($('#mType')) $('#mType').addEventListener('change', () => {
    if (!modelsState.draft) return;
    captureModelEditor();
    const prevType = modelsState.draft.type;
    const prevProto = modelsState.draft.protocol || 'openai';
    const next = $('#mType').value === 'cloud' ? 'cloud' : 'local';
    if (!modelsState.draft.baseUrl || modelsState.draft.baseUrl === modelProtocolDefaultUrl(prevProto, prevType)) modelsState.draft.baseUrl = modelProtocolDefaultUrl(prevProto, next);
    modelsState.draft.type = next;
    fillModelEditor();
  });
  if ($('#mProtocol')) $('#mProtocol').addEventListener('change', () => {
    if (!modelsState.draft) return;
    captureModelEditor();
    const next = MODEL_PROTOCOLS.includes($('#mProtocol').value) ? $('#mProtocol').value : 'openai';
    const knownDefaults = [MODEL_DEFAULTS.local, MODEL_DEFAULTS.cloud, 'https://api.anthropic.com'];
    modelsState.draft.protocol = next;
    if (!modelsState.draft.baseUrl || knownDefaults.includes(modelsState.draft.baseUrl)) modelsState.draft.baseUrl = modelProtocolDefaultUrl(next, modelsState.draft.type);
    fillModelEditor();
  });
  // OpenCode: импорт провайдеров/моделей из локальной конфигурации OpenCode
  if ($('#btnOpenCode')) $('#btnOpenCode').addEventListener('click', openOpenCodeModal);
  if ($('#btnOpenCodeRefresh')) $('#btnOpenCodeRefresh').addEventListener('click', () => loadOpenCodeCatalog());
  if ($('#btnOpenCodeSync')) $('#btnOpenCodeSync').addEventListener('click', syncOpenCodeKeys);
  if ($('#btnOpenCodeConnect')) $('#btnOpenCodeConnect').addEventListener('click', connectOpenCodeSelected);
  if ($('#opencodeSearch')) $('#opencodeSearch').addEventListener('input', onOpenCodeSearchInput);
  if ($('#opencodeSearchClear')) $('#opencodeSearchClear').addEventListener('click', () => {
    const inp = $('#opencodeSearch');
    if (inp) { inp.value = ''; inp.focus(); }
    onOpenCodeSearchInput();
  });
  document.querySelectorAll('#opencodeModal .oc-filter').forEach((b) => b.addEventListener('click', () => {
    const f = b.dataset.ocFilter;
    opencodeState.filter = ['all', 'new', 'connected'].includes(f) ? f : 'all';
    const box = $('#opencodeBody');
    if (box) box.scrollTop = 0;
    renderOpenCodeModal();
  }));
  if ($('#opencodeBody')) {
    $('#opencodeBody').addEventListener('change', (e) => {
      const cb = e.target.closest('.oc-checkbox');
      if (!cb || cb.disabled) return;
      const key = cb.dataset.ocKey;
      if (!key) return;
      if (cb.checked) opencodeState.selected.add(key);
      else opencodeState.selected.delete(key);
      const row = cb.closest('.oc-model');
      if (row) row.classList.toggle('selected', cb.checked);
      renderOpenCodeMeta();
      renderOpenCodeSelectionUi();
    });
    $('#opencodeBody').addEventListener('click', (e) => {
      const selectBtn = e.target.closest('[data-oc-select]');
      if (selectBtn) {
        const pid = selectBtn.dataset.ocProvider;
        const mode = selectBtn.dataset.ocSelect;
        const g = getOpenCodeVisibleGroups().find((x) => x.provider.id === pid);
        if (g) {
          for (const m of g.models) {
            if (m.connectedId) continue;
            if (mode === 'all') opencodeState.selected.add(m.key);
            else opencodeState.selected.delete(m.key);
          }
        }
        renderOpenCodeModal({ preserveScroll: true });
        return;
      }
      const actBtn = e.target.closest('[data-oc-activate]');
      if (actBtn) activateOpenCodeModel(actBtn.dataset.ocActivate, actBtn);
    });
  }
  // Hermes Agent backend: установка, включение/выключение, применение модели
  if ($('#btnHermesInstall')) $('#btnHermesInstall').addEventListener('click', hermesInstall);
  if ($('#btnHermesEnable')) $('#btnHermesEnable').addEventListener('click', () => setHermesEnabled(true));
  if ($('#btnHermesDisable')) $('#btnHermesDisable').addEventListener('click', () => setHermesEnabled(false));
  if ($('#btnHermesApply')) $('#btnHermesApply').addEventListener('click', applyHermesBackend);
  if ($('#btnHermesRefresh')) $('#btnHermesRefresh').addEventListener('click', () => loadHermesStatus({ force: true }));
  if ($('#hermesEnabled')) $('#hermesEnabled').addEventListener('change', (e) => {
    const want = !!e.target.checked;
    if (want && !(hermesState.data && hermesState.data.installed)) {
      toast('Hermes backend не установлен — сначала скачай его', true);
      renderHermesSettings();
      return;
    }
    setHermesEnabled(want);
  });
  // Бэкапы, журнал аудита, переиндексация embeddings
  if ($('#btnCreateBackup')) $('#btnCreateBackup').addEventListener('click', async () => {
    const btn = $('#btnCreateBackup');
    btn.disabled = true;
    try {
      const r = await fetch('/api/backups', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.ok) throw new Error(j.error || 'Не удалось создать бэкап');
      toast(`Бэкап создан: ${j.backup.name} (${fmtBytesShort(j.backup.size)}, файлов: ${j.backup.files})`);
      await loadBackupsUi();
    } catch (e) { toast(e.message, true); }
    finally { btn.disabled = false; }
  });
  if ($('#btnLoadAudit')) $('#btnLoadAudit').addEventListener('click', loadAuditUi);
  if ($('#btnCuratorRunNow')) $('#btnCuratorRunNow').addEventListener('click', async () => {
    const btn = $('#btnCuratorRunNow');
    const oldText = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Куратор работает…';
    try {
      const r = await fetch('/api/curator/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.ok) throw new Error(j.error || 'Не удалось запустить куратора');
      toast(`🧭 Куратор: ${summarizeCuratorReportClient(j.report)}`);
    } catch (e) { toast(e.message || String(e), true); }
    finally { btn.disabled = false; btn.textContent = oldText; await loadCuratorInfo(); }
  });
  if ($('#setEmbeddingsApiKey')) $('#setEmbeddingsApiKey').addEventListener('input', () => { embeddingsKeyClear = false; });
  if ($('#btnEmbeddingsClearKey')) $('#btnEmbeddingsClearKey').addEventListener('click', () => {
    embeddingsKeyClear = true;
    const inp = $('#setEmbeddingsApiKey');
    if (inp) { inp.value = ''; inp.placeholder = 'Ключ будет удалён при сохранении'; }
    $('#btnEmbeddingsClearKey').classList.add('hidden');
  });
  if ($('#btnEmbeddingsReindex')) $('#btnEmbeddingsReindex').addEventListener('click', async () => {
    const btn = $('#btnEmbeddingsReindex');
    btn.disabled = true;
    try {
      // сохраняем параметры embeddings, чтобы индексация шла с актуальными настройками
      const embPayload = {
        enabled: !!$('#setEmbeddingsEnabled').checked,
        model: $('#setEmbeddingsModel').value.trim() || 'text-embedding-3-small',
        baseUrl: $('#setEmbeddingsBaseUrl').value.trim(),
        apiKey: (($('#setEmbeddingsApiKey') && $('#setEmbeddingsApiKey').value) || '').trim(),
      };
      if (embeddingsKeyClear) embPayload.clearApiKey = true;
      await fetch('/api/settings', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ embeddings: embPayload }),
      });
      embeddingsKeyClear = false;
      const r = await fetch('/api/embeddings/reindex', { method: 'POST' });
      const j = await r.json().catch(() => ({}));
      if (!j.ok) throw new Error(j.error || 'Индексация не удалась');
      toast(`Эмбеддинги: доиндексировано ${j.indexed}, всего векторов ${j.total ?? (j.status && j.status.indexed) ?? 0}`);
      await loadUsageUi();
    } catch (e) { toast(e.message, true); }
    finally { btn.disabled = false; }
  });
  if ($('#setExecutionBackend')) $('#setExecutionBackend').addEventListener('change', () => { syncExecutionBackendUi(); });
  if ($('#setExecModalTokenSecret')) $('#setExecModalTokenSecret').addEventListener('input', () => { executionSecretClear = false; });
  if ($('#btnExecModalClearSecret')) $('#btnExecModalClearSecret').addEventListener('click', () => {
    executionSecretClear = true;
    const inp = $('#setExecModalTokenSecret');
    if (inp) { inp.value = ''; inp.placeholder = 'Секрет будет удалён при сохранении'; }
    $('#btnExecModalClearSecret').classList.add('hidden');
  });
  if ($('#setExecDaytonaApiKey')) $('#setExecDaytonaApiKey').addEventListener('input', () => { executionDaytonaKeyClear = false; });
  if ($('#btnExecDaytonaClearKey')) $('#btnExecDaytonaClearKey').addEventListener('click', () => {
    executionDaytonaKeyClear = true;
    const inp = $('#setExecDaytonaApiKey');
    if (inp) { inp.value = ''; inp.placeholder = 'Ключ будет удалён при сохранении'; }
    $('#btnExecDaytonaClearKey').classList.add('hidden');
  });
  if ($('#btnExecutionTest')) $('#btnExecutionTest').addEventListener('click', async () => {
    const btn = $('#btnExecutionTest');
    const info = $('#executionInfo');
    btn.disabled = true;
    if (info) info.textContent = 'Проверяю backend…';
    try {
      const draft = collectExecutionSettingsUi();
      const r = await fetch('/api/execution/test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ execution: draft }) });
      const j = await r.json().catch(() => ({}));
      if (!j.ok) throw new Error(j.error || j.detail || 'backend не ответил');
      if (info) info.textContent = `✅ ${j.detail || 'Backend ответил'}${j.ms ? ` (${j.ms} мс)` : ''}`;
    } catch (e) {
      if (info) info.textContent = 'Ошибка backend: ' + (e.message || e);
    } finally { btn.disabled = false; }
  });
  if ($('#setVectorEngineType')) $('#setVectorEngineType').addEventListener('change', syncVectorEngineTypeUi);
  if ($('#btnVectorEngineType')) $('#btnVectorEngineType').addEventListener('click', (e) => {
    e.stopPropagation();
    const menu = $('#vectorEngineTypeMenu');
    setVectorEngineTypePickerOpen(!(menu && !menu.classList.contains('hidden')));
  });
  if ($('#vectorEngineTypeMenu')) $('#vectorEngineTypeMenu').addEventListener('click', (e) => {
    const opt = e.target && e.target.closest ? e.target.closest('[data-vector-engine-type]') : null;
    if (!opt) return;
    e.stopPropagation();
    pickVectorEngineType(opt.dataset.vectorEngineType || 'qdrant');
    const btn = $('#btnVectorEngineType');
    if (btn) btn.focus();
  });
  document.addEventListener('click', (e) => {
    const picker = $('#vectorEngineTypePicker');
    if (picker && !picker.contains(e.target)) setVectorEngineTypePickerOpen(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const picker = $('#vectorEngineTypePicker');
    if (!picker || !picker.classList.contains('open')) return;
    setVectorEngineTypePickerOpen(false);
    const btn = $('#btnVectorEngineType');
    if (btn) btn.focus();
  });
  if ($('#setVectorEngineApiKey')) $('#setVectorEngineApiKey').addEventListener('input', () => { vectorEngineKeyClear = false; });
  if ($('#btnVectorEngineClearKey')) $('#btnVectorEngineClearKey').addEventListener('click', () => {
    vectorEngineKeyClear = true;
    const inp = $('#setVectorEngineApiKey');
    if (inp) { inp.value = ''; inp.placeholder = 'Ключ будет удалён при сохранении'; }
    $('#btnVectorEngineClearKey').classList.add('hidden');
  });
  if ($('#btnVectorEngineTest')) $('#btnVectorEngineTest').addEventListener('click', async () => {
    const btn = $('#btnVectorEngineTest');
    const info = $('#vectorEngineInfo');
    btn.disabled = true;
    if (info) info.textContent = 'Проверяю подключение…';
    try {
      const draft = collectVectorEngineSettingsUi();
      const r = await fetch('/api/vector-engine/test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ vectorEngine: draft }) });
      const j = await r.json().catch(() => ({}));
      if (!j.ok) throw new Error(j.error || 'Движок не ответил');
      if (info) {
        info.textContent = `✅ ${j.detail || 'Движок отвечает'}${j.ms ? ` (${j.ms} мс)` : ''}`;
        if (j.warning) info.textContent += ` · ${j.warning}`;
      }
    } catch (e) {
      if (info) info.textContent = 'Ошибка подключения: ' + (e.message || e);
    } finally { btn.disabled = false; }
  });
  if ($('#btnVectorEngineSync')) $('#btnVectorEngineSync').addEventListener('click', async () => {
    const btn = $('#btnVectorEngineSync');
    const info = $('#vectorEngineInfo');
    btn.disabled = true;
    if (info) info.textContent = 'Синхронизирую память во внешний движок…';
    try {
      const draft = collectVectorEngineSettingsUi();
      if (!draft.baseUrl) throw new Error('Укажите адрес API стороннего векторного движка (URL)');
      const embPayload = {
        enabled: !!$('#setEmbeddingsEnabled')?.checked,
        model: ($('#setEmbeddingsModel')?.value || '').trim() || 'text-embedding-3-small',
        baseUrl: ($('#setEmbeddingsBaseUrl')?.value || '').trim(),
        apiKey: (($('#setEmbeddingsApiKey') && $('#setEmbeddingsApiKey').value) || '').trim(),
      };
      if (embeddingsKeyClear) embPayload.clearApiKey = true;
      const sr = await fetch('/api/settings', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vectorEngine: draft, embeddings: embPayload, noAutoSync: true }),
      });
      const sj = await sr.json().catch(() => ({}));
      if (!sr.ok || !sj.ok) throw new Error(sj.error || 'Не удалось сохранить настройки векторного движка');
      vectorEngineKeyClear = false;
      const r = await fetch('/api/vector-engine/sync', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const j = await r.json().catch(() => ({}));
      if (!j.ok) throw new Error(j.error || 'Синхронизация не удалась');
      if (info) info.textContent = `✅ Синхронизировано во внешний движок: ${j.synced} из ${j.total ?? j.synced} записей.`;
      await loadUsageUi();
    } catch (e) {
      if (info) info.textContent = 'Ошибка синхронизации: ' + (e.message || e);
    } finally { btn.disabled = false; }
  });
  document.querySelectorAll('#settingsModal .settings-tab').forEach((btn) => {
    btn.addEventListener('click', () => activateSettingsTab(btn.dataset.stab));
    btn.addEventListener('keydown', (e) => {
      if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return;
      e.preventDefault();
      const tabs = [...document.querySelectorAll('#settingsModal .settings-tab')];
      let i = tabs.indexOf(btn);
      if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') i = (i - 1 + tabs.length) % tabs.length;
      else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') i = (i + 1) % tabs.length;
      else if (e.key === 'Home') i = 0;
      else if (e.key === 'End') i = tabs.length - 1;
      const next = tabs[i];
      if (next) { activateSettingsTab(next.dataset.stab); next.focus(); }
    });
  });
  // Общие настройки: выбор темы, акцентные цвета и живой предпросмотр
  const themeChoice = $('#setThemeChoice');
  if (themeChoice) themeChoice.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-theme-choice]');
    if (!btn) return;
    setSettingsDraftTheme(btn.dataset.themeChoice);
  });
  const effortChoice = $('#setEffortChoice');
  if (effortChoice) {
    effortChoice.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-effort-choice]');
      if (!btn) return;
      setEffortUi(btn.dataset.effortChoice);
    });
    effortChoice.addEventListener('keydown', (e) => {
      if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return;
      e.preventDefault();
      const opts = [...effortChoice.querySelectorAll('[data-effort-choice]')];
      let i = opts.findIndex((b) => b.dataset.effortChoice === getEffortUi());
      if (i < 0) i = 0;
      if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') i = (i - 1 + opts.length) % opts.length;
      else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') i = (i + 1) % opts.length;
      else if (e.key === 'Home') i = 0;
      else i = opts.length - 1;
      const next = opts[i];
      if (!next) return;
      setEffortUi(next.dataset.effortChoice);
      try { next.focus(); } catch { /* */ }
    });
  }
  const accentSwatches = $('#setAccentSwatches');
  if (accentSwatches) accentSwatches.addEventListener('click', (e) => {
    const btn = e.target.closest('.accent-swatch');
    if (!btn) return;
    setAccentDraft(btn.dataset.accent || '');
  });
  if ($('#setAccentColor')) $('#setAccentColor').addEventListener('input', (e) => {
    setAccentDraft(e.target.value);
  });
  if ($('#btnAccentReset')) $('#btnAccentReset').addEventListener('click', () => setAccentDraft(''));
  // Закрытие окна настроек любым способом (крестик, Отмена, Esc, клик по фону) откатывает предпросмотр акцента
  const settingsModalEl = $('#settingsModal');
  if (settingsModalEl && typeof MutationObserver === 'function') {
    new MutationObserver(() => {
      if (settingsModalEl.classList.contains('hidden')) revertSettingsAccentPreview();
    }).observe(settingsModalEl, { attributes: true, attributeFilter: ['class'] });
  }
  document.querySelectorAll('#settingsModal input[name="setPermMode"]').forEach((input) => {
    input.addEventListener('change', syncPermModeUi);
  });

  // Рабочая папка сессии
  $('#btnSessionWs').addEventListener('click', () => openSessionWs());
  $('#btnSessionWsSave').addEventListener('click', () => saveSessionWs());
  $('#btnSessionWsReset').addEventListener('click', () => saveSessionWs(''));
  $('#btnSessionWsPick').addEventListener('click', async () => {
    if (IS_ELECTRON && window.ferstAPI && window.ferstAPI.pickFolder) {
      const p = await window.ferstAPI.pickFolder();
      if (p) $('#sessionWsPath').value = p;
    } else {
      toast('В веб-версии укажи путь вручную — кнопка «Выбрать…» работает в приложении');
    }
  });
  $('#sessionWsPath').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); saveSessionWs(); }
  });

  // Рабочая папка по умолчанию — в настройках
  $('#btnSetWorkspacePick').addEventListener('click', async () => {
    if (IS_ELECTRON && window.ferstAPI && window.ferstAPI.pickFolder) {
      const p = await window.ferstAPI.pickFolder(); // нативный диалог проводника
      if (p) $('#setWorkspace').value = p;
    } else {
      toast('В веб-версии укажи путь вручную — кнопка «Выбрать…» работает в приложении');
    }
  });
  $('#setWorkspace').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); saveSettings(); }
  });

  // Суб-агенты: плавающая кнопка, просмотр сессии, кнопка «Назад»
  $('#subagentFab').addEventListener('click', openSubagentsModal);
  $('#btnSubagentBack').addEventListener('click', closeSubagentView);
  if ($('#btnSubagentStop')) $('#btnSubagentStop').addEventListener('click', () => {
    const id = ($('#btnSubagentStop').dataset.subagentId || '').trim();
    if (id) stopSubagentById(id);
  });

  // Клик по файлу/ссылке в сообщении (markdown-ссылка, `файл.html`, голый путь) — открыть во встроенном браузере
  document.addEventListener('click', (e) => {
    const t = e.target && e.target.closest ? e.target.closest('[data-open-file]') : null;
    if (!t) return;
    e.preventDefault();
    e.stopPropagation();
    openLocalFileInBrowser(t.getAttribute('data-open-file'));
  });
  document.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target && e.target.matches && e.target.matches('[data-open-file]')) {
      e.preventDefault();
      openLocalFileInBrowser(e.target.getAttribute('data-open-file'));
    }
  });

  // Индикатор контекста (топбар и dock-полоска)
  $('#btnContextTop').addEventListener('click', openContext);
  $('#btnContextDock').addEventListener('click', openContext);

  // Мини-приложения агента
  $('#btnMiniappsTop').addEventListener('click', openMiniapps);
  $('#miniappsSearch').addEventListener('input', onMiniappsSearchInput);
  $('#miniappsSearchClear').addEventListener('click', () => {
    const inp = $('#miniappsSearch');
    inp.value = '';
    onMiniappsSearchInput();
    inp.focus();
  });
  $('#btnMemory').addEventListener('click', openMemory);
  $('#btnLibrary').addEventListener('click', openLibrary);
  $('#btnTools').addEventListener('click', openTools);

  // Боты и роли
  $('#botChip').addEventListener('click', () => openBotsModal('pick'));
  $('#btnBotNew').addEventListener('click', () => showBotEditor(null));
  $('#btnBotDetach').addEventListener('click', () => setChatBots([]));
  $('#btnBotEditorBack').addEventListener('click', showBotsListView);
  $('#btnBotCancel').addEventListener('click', showBotsListView);
  $('#btnBotSave').addEventListener('click', saveBot);
  $('#botsList').addEventListener('click', onBotsListClick);
  $('#botNameInput').addEventListener('input', () => {
    if (!botDraft) return;
    botDraft.name = $('#botNameInput').value;
    updateBotPreview();
  });
  $('#botDescInput').addEventListener('input', () => { if (botDraft) botDraft.description = $('#botDescInput').value; });
  $('#botRoleInput').addEventListener('input', () => { if (botDraft) botDraft.role = $('#botRoleInput').value; });
  $('#botTemplates').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-bot-template]');
    if (!btn || !botDraft) return;
    const text = BOT_TEMPLATES[btn.dataset.botTemplate];
    if (!text) return;
    $('#botRoleInput').value = text;
    botDraft.role = text;
    toast(`Шаблон роли «${btn.textContent.trim()}» подставлен — можно отредактировать`);
  });
  $('#botIconPicker').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-bot-icon]');
    if (!btn || !botDraft) return;
    botDraft.icon = btn.dataset.botIcon;
    renderBotEditorControls();
    updateBotPreview();
  });
  $('#botColorPicker').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-bot-color]');
    if (!btn || !botDraft) return;
    botDraft.color = btn.dataset.botColor;
    renderBotEditorControls();
    updateBotPreview();
  });

  // Плагины
  $('#btnPluginsReload').addEventListener('click', reloadPluginsList);
  $('#btnPluginAskAgent').addEventListener('click', askAgentCreatePlugin);
  $('#pluginIdeas').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-plugin-idea]');
    if (!chip) return;
    const inp = $('#pluginIdeaInput');
    if (!inp) return;
    inp.value = chip.dataset.pluginIdea || chip.textContent.trim();
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    inp.focus();
    try { inp.setSelectionRange(inp.value.length, inp.value.length); } catch { /* */ }
  });
  $('#pluginIdeaInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); askAgentCreatePlugin(); }
  });
  $('#pluginsList').addEventListener('change', (e) => {
    const cb = e.target.closest('[data-plugin-toggle]');
    if (!cb) return;
    togglePlugin(cb.dataset.pluginToggle, cb.checked);
  });
  $('#pluginsList').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-plugin-del]');
    if (!btn) return;
    deletePlugin(btn.dataset.pluginDel);
  });

  // Кнопка режима/мышления рядом с «Отправить»
  if ($('#btnComposerMenu')) $('#btnComposerMenu').addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); toggleComposerModeMenu(); });
  if ($('#composerModeMenu')) $('#composerModeMenu').addEventListener('click', (e) => {
    const modeBtn = e.target.closest('[data-mode-choice]');
    if (modeBtn) { setComposerMode(modeBtn.dataset.modeChoice); return; }
    const effBtn = e.target.closest('[data-effort-choice]');
    if (effBtn) { setComposerEffort(effBtn.dataset.effortChoice); closeComposerModeMenu(); }
  });
  document.addEventListener('pointerdown', (e) => {
    const menu = $('#composerModeMenu');
    if (!menu || menu.classList.contains('hidden')) return;
    const t = e.target;
    if (t && t.closest && (menu.contains(t) || t.closest('#btnComposerMenu'))) return;
    closeComposerModeMenu();
  }, true);
  window.addEventListener('resize', closeComposerModeMenu);
  // Кнопка «⋯» — меню «Боты и роли» / «Плагины» (верхняя панель и dock)
  $('#btnMoreTop').addEventListener('click', (e) => { e.stopPropagation(); toggleMoreMenu($('#btnMoreTop')); });
  $('#moreMenu').addEventListener('click', (e) => {
    const item = e.target.closest('[data-more]');
    if (!item) return;
    const act = item.dataset.more;
    closeMoreMenu();
    if (act === 'bots') openBotsModal('manage');
    else if (act === 'plugins') openPlugins();
  });
  document.addEventListener('pointerdown', (e) => {
    const menu = $('#moreMenu');
    if (!menu || menu.classList.contains('hidden')) return;
    const t = e.target;
    if (t && t.closest && (menu.contains(t) || t.closest('#btnMoreTop, #btnMoreDock'))) return;
    closeMoreMenu();
  }, true);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { closeMoreMenu(); closeComposerModeMenu(); }
  });
  window.addEventListener('resize', closeMoreMenu);

  // История чатов (dock-модалка)
  $('#btnHistoryNew').addEventListener('click', () => {
    hideModal('sessionsModal');
    newChat();
    if (DOCK_MODE && document.body.classList.contains('dock-collapsed')) setDockCollapsed(false);
  });
  $('#sessionsSearch').addEventListener('input', onSessionsSearchInput);
  $('#sessionsSearch').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      clearTimeout(sessionsSearchTimer);
      const q = e.target.value.trim();
      if (q) runSessionSearch(q);
    }
  });
  $('#sessionsSearchClear').addEventListener('click', () => {
    const inp = $('#sessionsSearch');
    inp.value = '';
    onSessionsSearchInput();
    inp.focus();
  });
  // Поиск по сессиям в сайдбаре
  if ($('#sidebarSessionsSearch')) {
    $('#sidebarSessionsSearch').addEventListener('input', onSidebarSessionSearchInput);
    $('#sidebarSessionsSearch').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        clearTimeout(sidebarSearchTimer);
        const q = e.target.value.trim();
        if (q) runSidebarSessionSearch(q);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        clearSidebarSessionSearch();
      }
    });
  }
  if ($('#sidebarSessionsSearchClear')) {
    $('#sidebarSessionsSearchClear').addEventListener('click', clearSidebarSessionSearch);
  }
  // Папки сессий, группировка по рабочей папке и меню перемещения сессии
  if ($('#btnGroupByWorkspace')) {
    $('#btnGroupByWorkspace').addEventListener('click', () => {
      state.groupSessionsByWorkspace = !state.groupSessionsByWorkspace;
      try { localStorage.setItem(SESSION_GROUP_WS_KEY, state.groupSessionsByWorkspace ? '1' : '0'); } catch { /* */ }
      updateSessionToolbarUi();
      renderSessions();
      toast(state.groupSessionsByWorkspace ? 'Сессии сгруппированы по рабочей папке' : 'Группировка по рабочей папке выключена');
    });
  }
  if ($('#btnNewSessionFolder')) {
    $('#btnNewSessionFolder').addEventListener('click', () => openFolderModal('create'));
  }
  if ($('#btnFolderModalSave')) {
    $('#btnFolderModalSave').addEventListener('click', saveFolderModal);
  }
  if ($('#folderNameInput')) {
    $('#folderNameInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); saveFolderModal(); }
    });
  }
  document.addEventListener('pointerdown', (e) => {
    const menu = $('#sessionMoveMenu');
    if (!menu || menu.classList.contains('hidden')) return;
    const t = e.target;
    if (t && t.closest && (menu.contains(t) || t.closest('.session-move'))) return;
    closeSessionMoveMenu();
  }, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSessionMoveMenu(); });
  window.addEventListener('resize', closeSessionMoveMenu);
  window.addEventListener('blur', closeSessionMoveMenu);

  // Библиотека
  $('#libMasterToggle').addEventListener('change', async (e) => {
    const on = e.target.checked;
    e.target.disabled = true;
    try {
      const r = await fetch('/api/library/toggle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: on }),
      });
      const j = await r.json();
      if (!r.ok || !j.ok) throw new Error(j.error || 'Ошибка');
      toast(on
        ? '✅ Библиотека включена — агент снова использует файлы'
        : 'Библиотека выключена — агент не видит ни один файл');
    } catch (err) {
      toast('Ошибка: ' + err.message, true);
    }
    e.target.disabled = false;
    await renderLibrary();
    refreshStatus();
  });
  $('#btnLibAdd').addEventListener('click', () => $('#libFileInput').click());
  $('#libFileInput').addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    await uploadLibraryFiles(files);
  });
  $('#btnLibAddZim').addEventListener('click', async () => {
    // Electron: выбираем ZIM-файл по локальному пути и не копируем гигабайты через браузер
    if (IS_ELECTRON && window.ferstAPI && typeof window.ferstAPI.pickFile === 'function') {
      let p = null;
      try { p = await window.ferstAPI.pickFile({ extensions: ['zim'], title: 'Выбери ZIM-архив (Kiwix)' }); } catch { /* */ }
      if (!p) return;
      const prog = $('#libProgress');
      prog.textContent = 'Индексация ZIM (статьи извлекаются в текст, это может занять время)…';
      try {
        const r = await fetch('/api/library/zim-path', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: p }),
        });
        const j = await r.json().catch(() => ({}));
        if (!r.ok || !j.ok) throw new Error(j.error || ('HTTP ' + r.status));
        const f = j.file || {};
        toast(`✅ ZIM подключён: ${f.name || p}${f.note ? ' · ' + f.note : ''}`);
        prog.textContent = '✅ ZIM подключён';
        await renderLibrary();
        refreshStatus();
        setTimeout(() => { if (prog.textContent.startsWith('✅')) prog.textContent = ''; }, 5000);
      } catch (e) {
        prog.textContent = '';
        toast('Не удалось подключить ZIM: ' + e.message, true);
      }
      return;
    }
    // Веб-версия: обычный выбор файла (до 300 МБ для .zim)
    $('#libZimInput').click();
  });
  $('#libZimInput').addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    await uploadLibraryFiles(files);
  });
  $('#btnEvolution').addEventListener('click', openEvolution);
  if ($('#evoAutoAccept')) $('#evoAutoAccept').addEventListener('change', saveEvolutionSettingsUi);
  if ($('#evoSafeCheck')) $('#evoSafeCheck').addEventListener('change', saveEvolutionSettingsUi);
  $('#btnCron').addEventListener('click', openCron);
  $('#statusPill').addEventListener('click', openSettings);
  $('#btnMemSearch').addEventListener('click', doMemSearch);
  $('#memSearchInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') doMemSearch(); });
  if ($('#btnMemoryGraph')) {
    $('#btnMemoryGraph').addEventListener('click', () => {
      if (memoryGraphMode) setMemoryGraphMode(false);
      else openMemoryGraph();
    });
  }

  $('#btnSend').addEventListener('click', handleSubmit);
  $('#btnStop').addEventListener('click', () => {
    // Останавливаем только текущую сессию; фоновые сессии и фоновая серверная задача — тоже явно.
    const stopped = abortCurrentRun(null);
    if (!stopped && state.sessionId && isServerSessionRunning(state.sessionId)) {
      notifyServerSessionStop(state.sessionId, 'user');
      toast('Останавливаю фоновую задачу…');
    }
  });
  $('#btnAttach').addEventListener('click', () => $('#fileInput').click());
  $('#btnMic').addEventListener('click', toggleVoiceInput);
  if ($('#btnVoiceWake')) $('#btnVoiceWake').addEventListener('click', toggleVoiceWakeAgent);
  if ($('#btnVoiceAgentStop')) $('#btnVoiceAgentStop').addEventListener('click', () => voiceAgentStopByUser());
  if ($('#btnVoiceAgentOff')) $('#btnVoiceAgentOff').addEventListener('click', () => voiceAgentDisableByUser());
  bindVoiceSettingsEvents();
  $('#fileInput').addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    await pickFiles(files);
  });
  $('#btnProcesses').addEventListener('click', openProcesses);
  $('#btnTasks').addEventListener('click', openTasks);
  $('#btnTasksClear').addEventListener('click', async () => {
    const items = currentQueue();
    if (!items.length) return;
    const yes = await showConfirm({
      title: 'Очистить очередь?',
      text: `Будет удалено сообщений из очереди: ${items.length}. Текущий ответ агента не прервётся.`,
      okLabel: 'Очистить',
      cancelLabel: 'Отмена',
    });
    if (!yes) return;
    try {
      const r = await fetch('/api/queue/clear', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: state.sessionId || null }),
      });
      const j = await r.json();
      if (!r.ok || !j.ok) throw new Error(j.error || 'Ошибка');
      if (Array.isArray(j.items)) applyQueueItems(j.items); else await refreshQueue();
      toast('Очередь очищена');
    } catch (e) { toast('Ошибка: ' + e.message, true); }
  });
  $('#btnBrowserTop').addEventListener('click', browserTogglePanel);
  $('#btnBrowserBack').addEventListener('click', browserManualBack);
  $('#btnBrowserFwd').addEventListener('click', browserManualForward);
  $('#btnBrowserReload').addEventListener('click', browserManualReload);
  $('#btnBrowserMinimize')?.addEventListener('click', minimizeBrowserPanel);
  $('#btnBrowserClose').addEventListener('click', closeBrowserPanel);
  $('#btnBrowserNotes').addEventListener('click', openNotesInBrowser);
  $('#btnBrowserBooks')?.addEventListener('click', openBooksInBrowser);
  $('#btnBrowserCode')?.addEventListener('click', openCodeEditorPanel);
  $('#btnBrowserCodeMap')?.addEventListener('click', openCodeMapModal);
  $('#btnCodeSave')?.addEventListener('click', () => saveActiveCodeTab());
  $('#btnCodeReload')?.addEventListener('click', reloadActiveCodeTab);
  $('#btnCodeFormat')?.addEventListener('click', formatActiveCodeTab);
$('#btnCodeDiagnostics')?.addEventListener('click', diagnosticsActiveCodeTab);
  $('#btnCodeFind')?.addEventListener('click', findActiveCodeTab);
  $('#btnCodePalette')?.addEventListener('click', paletteActiveCodeTab);
  $('#btnCodeOutline')?.addEventListener('click', outlineActiveCodeTab);
  $('#btnCodeQuick')?.addEventListener('click', openCodeQuickOpen);
  $('#btnCodeDiff')?.addEventListener('click', toggleCodeDiff);
  const codeQuickInp = $('#codeQuickInput');
  if (codeQuickInp) {
    codeQuickInp.addEventListener('input', filterCodeQuickList);
    codeQuickInp.addEventListener('keydown', (e) => {
      if (!codeQuickState.open) return;
      e.stopPropagation();
      const items = (codeQuickState.filtered || []).slice(0, 80);
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        codeQuickState.index = Math.min(Math.max(0, items.length - 1), codeQuickState.index + 1);
        updateCodeQuickActive();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        codeQuickState.index = Math.max(0, codeQuickState.index - 1);
        updateCodeQuickActive();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const rel = items[codeQuickState.index];
        if (rel) openCodeQuickFile(rel);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closeCodeQuickOpen();
      }
    });
  }
  $('#codeQuickOpen')?.addEventListener('pointerdown', (e) => { if (e.target === e.currentTarget) closeCodeQuickOpen(); });
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && String(e.key || '').toLowerCase() === 's') {
      if (e.target && e.target.closest && e.target.closest('#codeEditor')) return; // внутри Monaco работает его команда
      const tab = getActiveBrowserTab();
      const dock = $('#browserDock');
      if (tab && tab.type === 'file' && tab.kind === 'code' && dock && dock.classList.contains('open')) {
        e.preventDefault();
        saveActiveCodeTab();
      }
    }
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && String(e.key || '').toLowerCase() === 'p') {
      const tab = getActiveBrowserTab();
      const dock = $('#browserDock');
      if (tab && tab.type === 'file' && tab.kind === 'code' && dock && dock.classList.contains('open')) {
        e.preventDefault();
        openCodeQuickOpen();
      }
    }
  });
  $('#btnBrowserNewTab').addEventListener('click', newBrowserTab);
  const htmlViewBar = $('#browserHtmlBar');
  if (htmlViewBar) {
    htmlViewBar.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-html-view]');
      if (!btn) return;
      const tab = getActiveBrowserTab();
      if (!tab) return;
      switchHtmlFileTabView(tab, btn.dataset.htmlView);
    });
  }
  $('#btnBrowserFull').addEventListener('click', () => toggleBrowserMax());
  $('#browserTabs').addEventListener('dblclick', (e) => {
    if (e.target.closest('button') || e.target.closest('.browser-tab')) return;
    toggleBrowserMax();
  });
  $('#btnBrowserGo').addEventListener('click', () => navigateBrowser($('#browserAddr').value));
  $('#browserAddr').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); navigateBrowser(e.target.value); }
    if (e.key === 'Escape') { e.target.blur(); }
  });
  $('#btnBrowserExternal').addEventListener('click', () => {
    const tab = getActiveBrowserTab();
    if (tab && tab.type === 'git') { toast('Git-обзор открыт в панели браузера'); return; }
    if (tab && tab.notes) {
      const url = location.origin + '/notes';
      if (IS_ELECTRON) window.ferstAPI.openExternal(url);
      else window.open(url, '_blank', 'noopener');
      return;
    }
    if (tab && tab.books) {
      const url = location.origin + '/books';
      if (IS_ELECTRON) window.ferstAPI.openExternal(url);
      else window.open(url, '_blank', 'noopener');
      return;
    }
    if (tab && tab.type === 'file') {
      if (IS_ELECTRON) {
        const abs = tab.workspace ? tab.workspace.replace(/[\\/]+$/, '') + '/' + tab.path : tab.path;
        window.ferstAPI.openPath(abs);
      } else {
        window.open(previewUrlForPath(tab.path, tab.workspace), '_blank', 'noopener');
      }
      return;
    }
    const raw = $('#browserAddr').value.trim();
    const url = normalizeBrowserUrl(raw) || (tab && tab.type === 'url' ? tab.url : '');
    if (url) {
      if (IS_ELECTRON) window.ferstAPI.openExternal(url);
      else window.open(url, '_blank', 'noopener');
    } else {
      toast('Введи адрес сайта в строке браузера', true);
    }
  });
  initBrowserExtras();
  initBrowserResize();

  inputEl.addEventListener('input', () => { autoGrowInput(); onComposerInputForSlash(); });
  inputEl.addEventListener('click', () => { if (slashState.menuOpen) onComposerInputForSlash(); });
  inputEl.addEventListener('keydown', (e) => {
    if (handleSlashMenuKeydown(e)) return; // меню слэш-команд открыто: ↑↓ / Tab / Enter / Esc
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSubmit();
    }
  });
  // Ctrl+V: картинка/скриншот или скопированные файлы из буфера → вложения чата (с описанием)
  document.addEventListener('paste', (e) => { handlePaste(e).catch(() => {}); });

  document.querySelectorAll('[data-close]').forEach((b) =>
    b.addEventListener('click', () => { hideModal(b.dataset.close); stopProcPoll(); })
  );
  document.querySelectorAll('.modal-backdrop').forEach((m) =>
    m.addEventListener('click', (e) => {
      if (e.target !== m) return;
      if (m.id === 'confirmModal') { closeConfirm(false); return; }
      m.classList.add('hidden');
      stopProcPoll();
    })
  );
  $('#confirmOk').addEventListener('click', () => closeConfirm(true));
  $('#confirmCancel').addEventListener('click', () => closeConfirm(false));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (codeQuickState.open) { closeCodeQuickOpen(); return; }
      if (state.subagentViewId) { closeSubagentView(); return; }
      if (document.body.classList.contains('browser-max')) { toggleBrowserMax(false); return; }
      document.querySelectorAll('.modal-backdrop').forEach((m) => m.classList.add('hidden'));
      closeConfirm(false);
      stopProcPoll();
    }
  });

  // тень топбара при прокрутке чата
  chatEl.addEventListener('scroll', () => {
    $('#topbar').classList.toggle('scrolled', chatEl.scrollTop > 4);
  });

  $('#btnBurger').addEventListener('click', toggleSidebar);
  $('#sidebarBackdrop').addEventListener('click', closeSidebarMobile);
  window.addEventListener('resize', applySidebarCollapseState);
  applySidebarCollapseState();

  document.querySelectorAll('.chip').forEach((c) =>
    c.addEventListener('click', () => {
      inputEl.value = c.dataset.prompt || c.textContent;
      sendMessage(inputEl.value);
      inputEl.value = '';
    })
  );
}

/* ---------- Новые возможности: fallback-цепочка, бюджет, песочница, расширенная панель ---------- */
function renderFallbackModelsUi() {
  const box = $('#fallbackModelsList');
  if (!box) return;
  const list = modelsState.list || [];
  if (!Array.isArray(modelsState.fallbackModels)) modelsState.fallbackModels = [];
  const valid = new Set(list.map((m) => m.id));
  modelsState.fallbackModels = modelsState.fallbackModels.filter((id) => valid.has(id));
  box.innerHTML = '';
  for (let i = 0; i < 6; i++) {
    const row = document.createElement('label');
    row.className = 'action-model-row';
    const txt = document.createElement('span');
    txt.className = 'action-model-text';
    const b = document.createElement('b');
    b.textContent = 'Резерв №' + (i + 1);
    const em = document.createElement('em');
    em.textContent = i === 0 ? 'первая резервная модель при сбое основной' : 'следующая в цепочке';
    txt.appendChild(b); txt.appendChild(em);
    const sel = document.createElement('select');
    sel.dataset.fallbackModel = String(i);
    sel.setAttribute('aria-label', 'Резервная модель №' + (i + 1));
    const none = document.createElement('option');
    none.value = '';
    none.textContent = '— не выбрана —';
    sel.appendChild(none);
    for (const m of list) {
      const opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = (m.name || m.model || m.id) + (m.id === modelsState.activeId ? ' (активна)' : '');
      sel.appendChild(opt);
    }
    sel.value = modelsState.fallbackModels[i] || '';
    sel.addEventListener('change', () => {
      const next = [];
      document.querySelectorAll('#fallbackModelsList select[data-fallback-model]').forEach((s) => {
        const v = String(s.value || '').trim();
        if (v && !next.includes(v)) next.push(v);
      });
      modelsState.fallbackModels = next;
    });
    row.appendChild(txt); row.appendChild(sel);
    box.appendChild(row);
  }
  const cheap = $('#setBudgetCheap');
  if (cheap) {
    const cur = modelsState.budget && modelsState.budget.cheapModelId ? String(modelsState.budget.cheapModelId) : '';
    cheap.innerHTML = '';
    const none = document.createElement('option');
    none.value = '';
    none.textContent = 'Не использовать';
    cheap.appendChild(none);
    for (const m of list) {
      const opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = (m.name || m.model || m.id) + (m.id === modelsState.activeId ? ' (активна)' : '');
      cheap.appendChild(opt);
    }
    cheap.value = valid.has(cur) ? cur : '';
  }
  const auto = $('#setBudgetAutoDowngrade');
  if (auto) auto.checked = !(modelsState.budget && modelsState.budget.autoDowngrade === false);
}

function loadBudgetInputsUi(b) {
  const budget = b && typeof b === 'object' ? b : {};
  modelsState.budget = { ...budget };
  if ($('#setBudgetDaily')) $('#setBudgetDaily').value = Number(budget.dailyUsd) || 0;
  if ($('#setBudgetSession')) $('#setBudgetSession').value = Number(budget.sessionUsd) || 0;
  if ($('#setBudgetWarn')) $('#setBudgetWarn').value = Number(budget.warnPercent) || 80;
  renderFallbackModelsUi();
  loadBudgetInfo();
}

async function loadBudgetInfo() {
  const el = $('#budgetInfo');
  if (!el) return;
  try {
    const r = await fetch('/api/budget');
    const j = await r.json();
    if (!r.ok || !j.ok) { el.textContent = ''; return; }
    if (!j.configured) { el.textContent = 'Лимиты не заданы — расход не ограничивается.'; return; }
    const parts = [];
    if (j.dailyUsd > 0) parts.push('за сегодня $' + Number(j.spentTodayUsd || 0).toFixed(4) + ' из $' + j.dailyUsd + ' (' + j.percent + '%)');
    if (j.sessionUsd > 0) parts.push('лимит сессии $' + j.sessionUsd);
    el.textContent = (j.exceeded ? 'Лимит исчерпан: ' : (j.warning ? 'Внимание: ' : 'Расход: ')) + parts.join('; ');
  } catch { /* */ }
}

async function loadMemoryEnhancedInfo() {
  const el = $('#memoryEnhancedInfo');
  if (!el) return;
  try {
    const r = await fetch('/api/memory/enhanced');
    const j = await r.json();
    if (!r.ok) { el.textContent = ''; return; }
    el.textContent = j.enabled
      ? 'Включена: записей метаданных ' + (j.metaCount || 0) + ', важных ' + (j.important || 0) + ', отзывов ' + (j.feedback || 0)
      : 'Выключена — используется обычная память (FTS5 + HRR + embeddings).';
  } catch { el.textContent = ''; }
}

async function loadSandboxStatus() {
  try {
    const r = await fetch('/api/security/status');
    const j = await r.json();
    if (!r.ok || !j.ok) return;
    const sb = j.sandbox || {};
    const label = sb.supported
      ? 'Песочница доступна: ' + (sb.backend || 'backend') + (sb.enabled ? ' (включена)' : ' (выключена)')
      : 'Песочница недоступна: ' + (sb.reason || 'нет backend') + ' — при включении команды будут выполняться локально с предупреждением.';
    if ($('#sandboxStatusInfo')) $('#sandboxStatusInfo').textContent = label;
    const sec = $('#advancedSecurityInfo');
    if (sec) {
      const ss = j.secretStore || {};
      sec.innerHTML = 'Секреты (API-ключи): <b>' + escapeHtml(ss.label || ss.backend || '—') + '</b>' +
        (ss.secure ? ' — системное защищённое хранилище' : ' — файловый fallback (задайте системный keychain при возможности)') +
        '. Песочница shell: <b>' + escapeHtml(sb.supported ? (sb.backend || 'да') : 'недоступна') + '</b>' +
        (sb.reason ? ' (' + escapeHtml(sb.reason) + ')' : '') + '.';
    }
    return j;
  } catch { return null; }
}

async function advApi(url, opts = {}) {
  const init = { ...(opts || {}) };
  if (init.body && typeof init.body !== 'string') {
    init.headers = { 'Content-Type': 'application/json', ...(init.headers || {}) };
    init.body = JSON.stringify(init.body);
  }
  const r = await fetch(url, init);
  let j = null;
  try { j = await r.json(); } catch { j = null; }
  if (!r.ok || (j && j.ok === false)) throw new Error((j && (j.error || j.message)) || ('HTTP ' + r.status));
  return j || {};
}

function advFmtTime(ts) {
  try { return new Date(Number(ts) || 0).toLocaleString(); } catch { return String(ts || ''); }
}

let advRolesCache = [];
let advEvalsRunsCache = [];

async function loadAdvRoles() {
  const box = $('#advRolesList');
  if (!box) return;
  try {
    const j = await advApi('/api/roles');
    advRolesCache = Array.isArray(j.roles) ? j.roles : [];
    const dl = $('#advRoleModelList');
    if (dl) {
      dl.innerHTML = '';
      for (const m of (modelsState.list || [])) {
        const opt = document.createElement('option');
        opt.value = m.id;
        opt.label = m.name || m.model || m.id;
        dl.appendChild(opt);
      }
    }
    box.innerHTML = advRolesCache.length ? advRolesCache.map((r) => {
      const tools = Array.isArray(r.tools) && r.tools.length ? r.tools.join(', ') : 'все';
      const del = r.writable ? '<button class="btn" type="button" data-adv-role-del="' + escapeHtml(r.name) + '">Удалить</button>' : '';
      return '<div class="adv-item"><div><b>' + escapeHtml(r.name) + '</b> <span class="field-note">' + escapeHtml(r.scope || r.source || '') +
        (r.model ? ' · модель ' + escapeHtml(r.model) : '') + (r.maxSteps ? ' · шагов ' + r.maxSteps : '') +
        (r.isolation === 'worktree' ? ' · worktree' : '') + '</span><div class="field-note">' + escapeHtml(r.description || '') +
        '</div><div class="field-note">Инструменты: ' + escapeHtml(tools) + '</div></div>' + del + '</div>';
    }).join('') : '<div class="field-note">Нет ролей</div>';
  } catch (e) { box.textContent = 'Ошибка: ' + e.message; }
}

async function advSaveRole() {
  const name = ($('#advRoleName') && $('#advRoleName').value || '').trim();
  if (!name) { toast('Укажите имя роли', true); return; }
  const tools = ($('#advRoleTools') && $('#advRoleTools').value || '').split(',').map((x) => x.trim()).filter(Boolean);
  const body = {
    name,
    description: ($('#advRoleDesc') && $('#advRoleDesc').value || '').trim(),
    model: ($('#advRoleModel') && $('#advRoleModel').value || '').trim(),
    tools,
    maxSteps: Number($('#advRoleMaxSteps') && $('#advRoleMaxSteps').value) || 0,
    isolation: $('#advRoleIsolation') && $('#advRoleIsolation').checked ? 'worktree' : 'none',
    prompt: ($('#advRolePrompt') && $('#advRolePrompt').value || '').trim(),
  };
  try {
    await advApi('/api/roles', { method: 'POST', body });
    if ($('#advRoleInfo')) $('#advRoleInfo').textContent = 'Роль сохранена: ' + name;
    toast('Роль суб-агента сохранена: ' + name);
    await loadAdvRoles();
  } catch (e) { toast('Ошибка роли: ' + e.message, true); }
}

async function loadAdvHooks() {
  const box = $('#advHooksList');
  if (!box) return;
  try {
    const j = await advApi('/api/hooks');
    const sel = $('#advHookEvent');
    if (sel && !sel.options.length) {
      for (const ev of (j.events || [])) {
        const opt = document.createElement('option');
        opt.value = ev; opt.textContent = ev; sel.appendChild(opt);
      }
    }
    const hooks = Array.isArray(j.hooks) ? j.hooks : [];
    box.innerHTML = hooks.length ? hooks.map((h) =>
      '<div class="adv-item"><div><b>' + escapeHtml(h.name || h.id) + '</b> <span class="field-note">' + escapeHtml(h.event) +
      ' · ' + escapeHtml(h.command) + (h.match ? ' · match ' + escapeHtml(typeof h.match === 'string' ? h.match : JSON.stringify(h.match)) : '') +
      (h.enabled === false ? ' · выключен' : '') + '</span></div><div>' +
      '<button class="btn" type="button" data-adv-hook-toggle="' + escapeHtml(h.id) + '" data-enabled="' + (h.enabled === false ? '0' : '1') + '">' + (h.enabled === false ? 'Включить' : 'Выключить') + '</button> ' +
      '<button class="btn" type="button" data-adv-hook-del="' + escapeHtml(h.id) + '">Удалить</button></div></div>'
    ).join('') : '<div class="field-note">Хуков нет</div>';
  } catch (e) { box.textContent = 'Ошибка: ' + e.message; }
}

async function advAddHook() {
  const event = ($('#advHookEvent') && $('#advHookEvent').value) || 'post_tool';
  const command = ($('#advHookCommand') && $('#advHookCommand').value || '').trim();
  if (!command) { toast('Укажите команду хука', true); return; }
  const rawMatch = ($('#advHookMatch') && $('#advHookMatch').value || '').trim();
  let match;
  if (rawMatch) {
    if (rawMatch.startsWith('{') || rawMatch.startsWith('[')) {
      try { match = JSON.parse(rawMatch); } catch { toast('match должен быть JSON или glob-строкой', true); return; }
    } else match = rawMatch;
  }
  const body = {
    name: ($('#advHookName') && $('#advHookName').value || '').trim() || 'hook',
    event, command,
    timeoutMs: Number($('#advHookTimeout') && $('#advHookTimeout').value) || 30000,
    blockOnError: !!($('#advHookBlock') && $('#advHookBlock').checked),
  };
  if (match !== undefined) body.match = match;
  try {
    await advApi('/api/hooks', { method: 'POST', body });
    toast('Хук добавлен');
    await loadAdvHooks();
  } catch (e) { toast('Ошибка хука: ' + e.message, true); }
}

async function loadAdvTriggers() {
  const box = $('#advTriggersList');
  if (!box) return;
  try {
    const j = await advApi('/api/triggers');
    const triggers = Array.isArray(j.triggers) ? j.triggers : [];
    box.innerHTML = triggers.length ? triggers.map((t) => {
      let extra = '';
      if (t.type === 'webhook' && t.token) {
        extra = '<div class="field-note">URL: ' + escapeHtml(location.origin + '/api/triggers/webhook/' + t.id + '?triggerToken=' + t.token) + '</div>';
      } else if (t.pattern) extra = '<div class="field-note">Шаблон: ' + escapeHtml(String(t.pattern)) + '</div>';
      else if (t.match) extra = '<div class="field-note">Match: ' + escapeHtml(String(t.match)) + '</div>';
      const act = t.action ? ' · действие: ' + escapeHtml(t.action.type || '') : '';
      return '<div class="adv-item"><div><b>' + escapeHtml(t.name || t.id) + '</b> <span class="field-note">' + escapeHtml(t.type) + act +
        (t.enabled === false ? ' · выключен' : '') + (t.fireCount ? ' · срабатываний ' + t.fireCount : '') + '</span>' + extra + '</div><div>' +
        '<button class="btn" type="button" data-adv-trig-test="' + escapeHtml(t.id) + '">Проверить</button> ' +
        '<button class="btn" type="button" data-adv-trig-toggle="' + escapeHtml(t.id) + '" data-enabled="' + (t.enabled === false ? '0' : '1') + '">' + (t.enabled === false ? 'Включить' : 'Выключить') + '</button> ' +
        '<button class="btn" type="button" data-adv-trig-del="' + escapeHtml(t.id) + '">Удалить</button></div></div>';
    }).join('') : '<div class="field-note">Триггеров нет</div>';
  } catch (e) { box.textContent = 'Ошибка: ' + e.message; }
}

async function advAddTrigger() {
  const type = ($('#advTrigType') && $('#advTrigType').value) || 'webhook';
  const name = ($('#advTrigName') && $('#advTrigName').value || '').trim() || type;
  const pat = ($('#advTrigPattern') && $('#advTrigPattern').value || '').trim();
  const actionType = ($('#advTrigActionType') && $('#advTrigActionType').value) || '';
  const actionVal = ($('#advTrigActionValue') && $('#advTrigActionValue').value || '').trim();
  const sessionId = ($('#advTrigSessionId') && $('#advTrigSessionId').value || '').trim();
  const body = { type, name };
  if (type === 'file_change' && pat) body.pattern = pat;
  else if ((type === 'command_result' || type === 'test_result' || type === 'build_result') && pat) body.match = pat;
  if (actionType === 'prompt' && actionVal) {
    body.action = { type: 'prompt', prompt: actionVal, ...(sessionId ? { sessionId } : {}) };
  } else if (actionType === 'command' && actionVal) {
    body.action = { type: 'command', command: actionVal };
  } else if (actionType === 'webhook' && actionVal) {
    body.action = { type: 'webhook', url: actionVal };
  }
  try {
    const j = await advApi('/api/triggers', { method: 'POST', body });
    toast('Триггер добавлен' + (j.trigger && j.trigger.token ? ' (webhook URL показан в списке)' : ''));
    await loadAdvTriggers();
  } catch (e) { toast('Ошибка триггера: ' + e.message, true); }
}

let advCpSessionCache = '';
async function loadAdvCheckpoints() {
  const box = $('#advCpList');
  if (!box) return;
  const sid = ($('#advCpSession') && $('#advCpSession').value || '').trim() || (state.sessionId ? String(state.sessionId) : '');
  if ($('#advCpSession') && sid && !$('#advCpSession').value) $('#advCpSession').value = sid;
  if (!sid) { box.innerHTML = '<div class="field-note">Укажите ID сессии</div>'; return; }
  advCpSessionCache = sid;
  try {
    const j = await advApi('/api/checkpoints?sessionId=' + encodeURIComponent(sid));
    const list = Array.isArray(j.checkpoints) ? j.checkpoints : [];
    box.innerHTML = list.length ? list.map((cp) =>
      '<div class="adv-item"><div><b>' + escapeHtml(cp.label || cp.id) + '</b> <span class="field-note">' + advFmtTime(cp.at) +
      ' · сообщений: ' + (cp.messageCount || 0) + ' · снапшотов файлов: ' + ((cp.snapshotIds && cp.snapshotIds.length) || 0) + '</span></div><div>' +
      '<button class="btn" type="button" data-adv-cp-restore="' + escapeHtml(cp.id) + '">Восстановить</button> ' +
      '<button class="btn" type="button" data-adv-cp-del="' + escapeHtml(cp.id) + '">Удалить</button></div></div>'
    ).join('') : '<div class="field-note">Точек пока нет</div>';
  } catch (e) { box.textContent = 'Ошибка: ' + e.message; }
}

async function advCreateCheckpoint() {
  const sid = ($('#advCpSession') && $('#advCpSession').value || '').trim();
  if (!sid) { toast('Укажите ID сессии', true); return; }
  try {
    const j = await advApi('/api/checkpoints', { method: 'POST', body: { sessionId: sid, label: 'Ручная точка' } });
    toast('Контрольная точка создана: ' + ((j.checkpoint && j.checkpoint.id) || ''));
    await loadAdvCheckpoints();
  } catch (e) { toast('Ошибка точки: ' + e.message, true); }
}

async function advRestoreCheckpoint(id) {
  const sid = ($('#advCpSession') && $('#advCpSession').value || '').trim();
  if (!sid) return;
  if (typeof confirm === 'function' && !confirm('Восстановить сессию и откатить файлы к контрольной точке?')) return;
  try {
    const j = await advApi('/api/checkpoints/' + encodeURIComponent(id) + '/restore', { method: 'POST', body: { sessionId: sid } });
    toast('Восстановлено: сообщений ' + (j.messageCount || 0) + ', откачено файловых снапшотов ' + (j.restoredSnapshots || 0));
    await loadAdvCheckpoints();
    try { await refreshSessions(); if (String(state.sessionId || '') === sid) await loadSession(sid); } catch { /* */ }
  } catch (e) { toast('Ошибка восстановления: ' + e.message, true); }
}

let advTraceSelectedId = null;
let advTracesCache = [];
async function loadAdvTraces() {
  const box = $('#advTracesList');
  if (!box) return;
  try {
    const j = await advApi('/api/traces?limit=30');
    advTracesCache = Array.isArray(j.traces) ? j.traces : [];
    if ($('#advTracesInfo')) $('#advTracesInfo').textContent = 'Трасс: ' + advTracesCache.length;
    box.innerHTML = advTracesCache.length ? advTracesCache.map((t) =>
      '<div class="adv-item' + (t.id === advTraceSelectedId ? ' active' : '') + '"><div><b>' + escapeHtml(t.title || t.id) + '</b> <span class="field-note">' +
      advFmtTime(t.startedAt) + ' · ' + escapeHtml(String(t.status || '')) + ' · событий: ' + (t.eventsCount || 0) +
      ' · инструментов: ' + (t.toolCalls || 0) + ' · вызовов модели: ' + (t.modelCalls || 0) +
      (t.durationMs ? ' · ' + Math.round(t.durationMs) + ' мс' : '') + '</span></div><div>' +
      '<button class="btn" type="button" data-adv-trace-open="' + escapeHtml(t.id) + '">Открыть</button></div></div>'
    ).join('') : '<div class="field-note">Трасс пока нет — они появляются после ходов агента</div>';
  } catch (e) { box.textContent = 'Ошибка: ' + e.message; }
}

async function advOpenTrace(id) {
  advTraceSelectedId = id;
  const pre = $('#advTraceDetail');
  const btnReplay = $('#btnAdvTraceReplay');
  const btnDel = $('#btnAdvTraceDelete');
  try {
    const j = await advApi('/api/traces/' + encodeURIComponent(id));
    const t = j.trace || {};
    if (pre) {
      const lines = [];
      lines.push('Трасса ' + t.id + ' · ' + (t.status || '') + ' · модель: ' + (t.model || '—'));
      lines.push('Сессия: ' + (t.sessionId || '—') + ' · пользователь: ' + String(t.userMessage || '').slice(0, 300));
      if (t.error) lines.push('Ошибка: ' + t.error);
      lines.push('События (' + ((t.events && t.events.length) || 0) + '):');
      for (const ev of (t.events || []).slice(-120)) {
        const txt = ev.text ? String(ev.text).replace(/\s+/g, ' ').slice(0, 240) : (ev.message || ev.name || ev.tool || ev.stream || '');
        lines.push('  ' + advFmtTime(ev.ts || ev.at || t.startedAt) + '  ' + (ev.type || ev.stream || '') + (ev.tool ? ' [' + ev.tool + ']' : '') + (ev.ok !== undefined ? ' ok=' + ev.ok : '') + ' ' + txt);
      }
      pre.textContent = lines.join('\n');
    }
    if (btnReplay) btnReplay.disabled = false;
    if (btnDel) btnDel.disabled = false;
    await loadAdvTraces();
  } catch (e) { if (pre) pre.textContent = 'Ошибка: ' + e.message; }
}

async function advReplayTrace() {
  if (!advTraceSelectedId) return;
  try {
    const j = await advApi('/api/traces/' + encodeURIComponent(advTraceSelectedId) + '/replay', { method: 'POST', body: {} });
    toast('Повтор запущен в сессии ' + (j.sessionId || ''));
    try { await refreshSessions(); } catch { /* */ }
  } catch (e) { toast('Ошибка replay: ' + e.message, true); }
}

async function loadAdvEvals() {
  try {
    const j = await advApi('/api/evals');
    advEvalsRunsCache = Array.isArray(j.runs) ? j.runs : [];
    const ta = $('#advEvalsTasks');
    if (ta && !ta.value.trim()) ta.value = JSON.stringify(Array.isArray(j.tasks) ? j.tasks : [], null, 2);
    const pre = $('#advEvalsResult');
    if (pre) {
      pre.textContent = advEvalsRunsCache.length
        ? advEvalsRunsCache.slice(0, 5).map((r) => 'прогон ' + r.id + ' · ' + advFmtTime(r.finishedAt || r.startedAt) + ' · пройдено ' + (r.passed || 0) + '/' + (r.total || 0) + ' · средний балл ' + Number(r.scoreAvg || 0).toFixed(2)).join('\n')
        : 'Прогонов ещё нет.';
    }
  } catch { /* */ }
}

function advParseEvalTasks() {
  const raw = ($('#advEvalsTasks') && $('#advEvalsTasks').value || '').trim();
  if (!raw) return [];
  let arr;
  try { arr = JSON.parse(raw); } catch (e) { throw new Error('Некорректный JSON задач: ' + e.message); }
  if (!Array.isArray(arr)) arr = Array.isArray(arr && arr.tasks) ? arr.tasks : [];
  return arr;
}

async function advSaveEvalTasks() {
  try {
    const tasks = advParseEvalTasks();
    const j = await advApi('/api/evals/tasks', { method: 'POST', body: { tasks } });
    if ($('#advEvalsInfo')) $('#advEvalsInfo').textContent = 'Сохранено задач: ' + ((j.tasks && j.tasks.length) || 0);
    toast('Задачи eval сохранены');
  } catch (e) { toast('Ошибка eval: ' + e.message, true); }
}

async function advRunEvals() {
  const info = $('#advEvalsInfo');
  try {
    const tasks = advParseEvalTasks();
    if (!tasks.length) { toast('Добавьте хотя бы одну задачу', true); return; }
    if (info) info.textContent = 'Выполняется…';
    const j = await advApi('/api/evals/run', { method: 'POST', body: { tasks } });
    const run = j.run || {};
    if (info) info.textContent = 'Готово: ' + (run.passed || 0) + '/' + (run.total || 0);
    const pre = $('#advEvalsResult');
    if (pre) pre.textContent = JSON.stringify(run, null, 2).slice(0, 8000);
  } catch (e) { if (info) info.textContent = 'Ошибка: ' + e.message; toast('Ошибка eval: ' + e.message, true); }
}

async function advCodeAction(kind) {
  const out = $('#advCodeOutput');
  if (out) out.textContent = '…';
  try {
    let j;
    if (kind === 'status') j = await advApi('/api/code-index/status');
    else if (kind === 'build') { if (out) out.textContent = 'Строю индекс…'; j = await advApi('/api/code-index/build', { method: 'POST', body: {} }); }
    else if (kind === 'map') j = await advApi('/api/code-index/map');
    else if (kind === 'search') {
      const q = ($('#advCodeQuery') && $('#advCodeQuery').value || '').trim();
      if (!q) { if (out) out.textContent = 'Введите запрос'; return; }
      j = await advApi('/api/code-index/search?q=' + encodeURIComponent(q));
    }
    if (out) out.textContent = JSON.stringify(j, null, 2).slice(0, 12000);
  } catch (e) { if (out) out.textContent = 'Ошибка: ' + e.message; }
}

let advManifest = null;
let advDownloadedFile = '';
async function loadUpdaterUi() {
  const info = $('#advUpdaterInfo');
  if (!info) return;
  if (!IS_ELECTRON || !window.ferstAPI || typeof window.ferstAPI.updaterStatus !== 'function') {
    info.textContent = 'Проверка обновлений доступна в настольной версии INFINITY-AGENT. В браузере API обновления недоступен.';
    return;
  }
  try {
    const st = await window.ferstAPI.updaterStatus();
    if (!st || !st.ok) { info.textContent = 'Статус обновления недоступен.'; return; }
    const cfg = st.configured
      ? 'Манифест: ' + st.manifestUrl
      : 'Автообновление не настроено: задайте FERST_UPDATE_URL или update-config.json в папке данных приложения.';
    info.textContent = 'Текущая версия: ' + (st.currentVersion || '—') + '. ' + cfg;
  } catch (e) { info.textContent = 'Ошибка статуса: ' + (e.message || e); }
}

async function advUpdateCheck() {
  const info = $('#advUpdaterInfo');
  if (!IS_ELECTRON || !window.ferstAPI || typeof window.ferstAPI.updaterCheck !== 'function') { toast('Доступно только в настольной версии', true); return; }
  if (info) info.textContent = 'Проверяю обновления…';
  try {
    const res = await window.ferstAPI.updaterCheck();
    if (!res || !res.ok) { if (info) info.textContent = 'Ошибка: ' + ((res && res.error) || 'не удалось проверить'); return; }
    if (!res.configured) { if (info) info.textContent = 'Автообновление не настроено.'; return; }
    if (!res.available) { if (info) info.textContent = 'Обновлений нет. Текущая версия: ' + res.currentVersion + (res.latestVersion ? ', последняя: ' + res.latestVersion : ''); return; }
    advManifest = res.manifest || null;
    if (info) info.textContent = 'Доступна версия ' + res.latestVersion + ' (текущая ' + res.currentVersion + '). ' + ((advManifest && advManifest.notes) || '');
    if ($('#btnAdvUpdateDownload')) $('#btnAdvUpdateDownload').disabled = false;
  } catch (e) { if (info) info.textContent = 'Ошибка: ' + (e.message || e); }
}

async function advUpdateDownload() {
  if (!advManifest) { toast('Сначала проверьте обновления', true); return; }
  const info = $('#advUpdaterInfo');
  const btn = $('#btnAdvUpdateDownload');
  if (btn) btn.disabled = true;
  try {
    if (info) info.textContent = 'Скачивание и проверка SHA-256…';
    const res = await window.ferstAPI.updaterDownload(advManifest);
    if (!res || !res.ok) { if (info) info.textContent = 'Ошибка загрузки: ' + ((res && res.error) || 'неизвестно'); if (btn) btn.disabled = false; return; }
    advDownloadedFile = res.file || '';
    if (info) info.textContent = 'Загружено: ' + res.file + ' (' + Math.round((res.size || 0) / 1048576) + ' МБ), SHA-256 проверен.';
    if ($('#btnAdvUpdateInstall')) $('#btnAdvUpdateInstall').disabled = !advDownloadedFile;
  } catch (e) { if (info) info.textContent = 'Ошибка загрузки: ' + (e.message || e); if (btn) btn.disabled = false; }
}

async function advUpdateInstall() {
  if (!advDownloadedFile) { toast('Сначала скачайте обновление', true); return; }
  if (typeof confirm === 'function' && !confirm('Запустить установщик обновления? Приложение закроется после его запуска.')) return;
  try {
    const res = await window.ferstAPI.updaterInstall(advDownloadedFile);
    if (!res || !res.ok) toast('Ошибка запуска установщика: ' + ((res && res.error) || 'неизвестно'), true);
    else toast('Установщик запущен');
  } catch (e) { toast('Ошибка: ' + (e.message || e), true); }
}

async function loadAdvancedPanel() {
  loadSandboxStatus();
  await Promise.allSettled([loadAdvRoles(), loadAdvHooks(), loadAdvTriggers(), loadAdvTraces(), loadAdvEvals(), loadUpdaterUi(), loadBudgetInfo()]);
  if ($('#advCpSession') && !$('#advCpSession').value && state.sessionId) $('#advCpSession').value = String(state.sessionId);
  if ($('#advCpSession') && $('#advCpSession').value) loadAdvCheckpoints();
}

function bindAdvancedEvents() {
  const click = (id, fn) => { const el = $(id); if (el) el.addEventListener('click', fn); };
  click('#btnMemoryConsolidate', async () => {
    const info = $('#memoryEnhancedInfo');
    try {
      const j = await advApi('/api/memory/consolidate', { method: 'POST', body: { limit: 200 } });
      if (info) info.textContent = j.report || 'Готово';
      toast('Консолидация памяти: ' + (j.report || 'готово'));
      loadMemoryEnhancedInfo();
    } catch (e) { toast('Ошибка консолидации: ' + e.message, true); }
  });
  click('#btnAdvRoleSave', advSaveRole);
  click('#btnAdvHookAdd', advAddHook);
  click('#btnAdvTriggerAdd', advAddTrigger);
  click('#btnAdvCpList', loadAdvCheckpoints);
  click('#btnAdvCpCreate', advCreateCheckpoint);
  click('#btnAdvTracesRefresh', loadAdvTraces);
  click('#btnAdvTraceReplay', advReplayTrace);
  click('#btnAdvTraceDelete', async () => {
    if (!advTraceSelectedId) return;
    try {
      await advApi('/api/traces/' + encodeURIComponent(advTraceSelectedId), { method: 'DELETE' });
      advTraceSelectedId = null;
      if ($('#btnAdvTraceReplay')) $('#btnAdvTraceReplay').disabled = true;
      if ($('#btnAdvTraceDelete')) $('#btnAdvTraceDelete').disabled = true;
      if ($('#advTraceDetail')) $('#advTraceDetail').textContent = 'Трасса удалена.';
      await loadAdvTraces();
    } catch (e) { toast('Ошибка удаления: ' + e.message, true); }
  });
  click('#btnAdvEvalsLoad', loadAdvEvals);
  click('#btnAdvEvalsSave', advSaveEvalTasks);
  click('#btnAdvEvalsRun', advRunEvals);
  click('#btnAdvCodeStatus', () => advCodeAction('status'));
  click('#btnAdvCodeBuild', () => advCodeAction('build'));
  click('#btnAdvCodeMap', () => advCodeAction('map'));
  click('#btnAdvCodeSearch', () => advCodeAction('search'));
  click('#btnAdvUpdateCheck', advUpdateCheck);
  click('#btnAdvUpdateDownload', advUpdateDownload);
  click('#btnAdvUpdateInstall', advUpdateInstall);
  const rolesBox = $('#advRolesList');
  if (rolesBox) rolesBox.addEventListener('click', async (e) => {
    const btn = e.target && e.target.closest ? e.target.closest('[data-adv-role-del]') : null;
    if (!btn) return;
    const name = btn.getAttribute('data-adv-role-del');
    try {
      await advApi('/api/roles/' + encodeURIComponent(name), { method: 'DELETE' });
      toast('Роль удалена: ' + name);
      await loadAdvRoles();
    } catch (err) { toast('Ошибка удаления роли: ' + err.message, true); }
  });
  const hooksBox = $('#advHooksList');
  if (hooksBox) hooksBox.addEventListener('click', async (e) => {
    const btn = e.target && e.target.closest ? e.target.closest('button') : null;
    if (!btn) return;
    try {
      const del = btn.getAttribute('data-adv-hook-del');
      if (del) { await advApi('/api/hooks/' + encodeURIComponent(del), { method: 'DELETE' }); toast('Хук удалён'); }
      const tog = btn.getAttribute('data-adv-hook-toggle');
      if (tog) { await advApi('/api/hooks/' + encodeURIComponent(tog), { method: 'PATCH', body: { enabled: btn.getAttribute('data-enabled') !== '1' } }); }
      await loadAdvHooks();
    } catch (err) { toast('Ошибка хука: ' + err.message, true); }
  });
  const trigBox = $('#advTriggersList');
  if (trigBox) trigBox.addEventListener('click', async (e) => {
    const btn = e.target && e.target.closest ? e.target.closest('button') : null;
    if (!btn) return;
    try {
      const del = btn.getAttribute('data-adv-trig-del');
      if (del) { await advApi('/api/triggers/' + encodeURIComponent(del), { method: 'DELETE' }); toast('Триггер удалён'); }
      const tog = btn.getAttribute('data-adv-trig-toggle');
      if (tog) await advApi('/api/triggers/' + encodeURIComponent(tog), { method: 'PATCH', body: { enabled: btn.getAttribute('data-enabled') !== '1' } });
      const test = btn.getAttribute('data-adv-trig-test');
      if (test) {
        const j = await advApi('/api/triggers/' + encodeURIComponent(test) + '/test', { method: 'POST', body: {} });
        toast('Триггер сработал: ' + ((j.result && j.result.ok) ? 'успешно' : 'ошибка'));
      }
      await loadAdvTriggers();
    } catch (err) { toast('Ошибка триггера: ' + err.message, true); }
  });
  const cpBox = $('#advCpList');
  if (cpBox) cpBox.addEventListener('click', async (e) => {
    const btn = e.target && e.target.closest ? e.target.closest('button') : null;
    if (!btn) return;
    const restore = btn.getAttribute('data-adv-cp-restore');
    if (restore) { await advRestoreCheckpoint(restore); return; }
    const del = btn.getAttribute('data-adv-cp-del');
    if (del) {
      const sid = ($('#advCpSession') && $('#advCpSession').value || '').trim();
      try {
        await advApi('/api/checkpoints/' + encodeURIComponent(del) + '?sessionId=' + encodeURIComponent(sid), { method: 'DELETE' });
        toast('Точка удалена');
        await loadAdvCheckpoints();
      } catch (err) { toast('Ошибка удаления точки: ' + err.message, true); }
    }
  });
  const tracesBox = $('#advTracesList');
  if (tracesBox) tracesBox.addEventListener('click', (e) => {
    const btn = e.target && e.target.closest ? e.target.closest('[data-adv-trace-open]') : null;
    if (btn) advOpenTrace(btn.getAttribute('data-adv-trace-open'));
  });
  if (IS_ELECTRON && window.ferstAPI && typeof window.ferstAPI.onUpdateProgress === 'function') {
    try {
      window.ferstAPI.onUpdateProgress((p) => {
        const info = $('#advUpdaterInfo');
        if (info && p && p.percent !== null && p.percent !== undefined) info.textContent = 'Скачивание: ' + p.percent + '% (' + Math.round((p.received || 0) / 1048576) + ' / ' + Math.round((p.total || 0) / 1048576) + ' МБ)';
      });
    } catch { /* */ }
  }
  if (IS_ELECTRON && window.ferstAPI && typeof window.ferstAPI.onUpdateAvailable === 'function') {
    try {
      window.ferstAPI.onUpdateAvailable((res) => {
        if (res && res.available) toast('Доступно обновление INFINITY-AGENT ' + (res.latestVersion || ''));
      });
    } catch { /* */ }
  }
}


/* ---------- Инициализация ---------- */
(async function init() {
  bindEvents();
  try { renderAccentSwatches(); syncThemeChoiceUi(); } catch { /* */ }
  initComposerGuards();
  initSlashCommandsUi();
  initDock();
  initMiniappDesktop();
  refreshPluginUi().catch(() => {});
  initBrowserChannel();
  initBackgroundChannel();
  await Promise.all([refreshStatus(), refreshSessions(), refreshBots({ renderList: false }), loadMiniapps(), refreshQueue(), refreshSubagents()]);
  await refreshProfiles(); // после refreshStatus: state.profileId уже подтверждён сервером
  loadSlashDynamic(); // навыки и пользовательские команды для автодополнения «/»
  try { restoreMiniappWidgets(); renderMiniappDock(); } catch { /* */ }
  pollCron();
  setInterval(pollCron, 30000);
  pollReflection();
  setInterval(pollReflection, 5000);
  pollToolForge();
  setInterval(pollToolForge, 5000);
  setInterval(refreshQueue, 20000); // резервная синхронизация очереди, если SSE отвалился
  setInterval(tickSubTimers, 1000); // таймеры времени работы суб-агентов
  setInterval(refreshStatus, 120000);
})();
