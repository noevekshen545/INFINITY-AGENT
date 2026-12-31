/* INFINITY-AGENT — мастер первого запуска: тема, язык (ru/en), подключение модели */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s === undefined || s === null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const TOKEN = (() => {
    try { const m = document.querySelector('meta[name="ferst-token"]'); return m ? String(m.content || '').trim() : ''; } catch { return ''; }
  })();

  const I18N = {
    ru: {
      docTitle: 'INFINITY-AGENT — первый запуск',
      headerTag: 'Первый запуск',
      headerSetup: 'Быстрая настройка перед началом работы',
      heroBadge: 'Локальный AI-агент',
      heroTitle: 'Добро пожаловать в INFINITY-AGENT',
      heroText: 'Осталось несколько шагов: выбери оформление, язык и подключи модель. Всё можно изменить позже в настройках.',
      feat1Title: 'Агент с инструментами',
      feat1Text: 'Файлы, терминал, браузер, память и собственные навыки',
      feat2Title: 'Память и знания',
      feat2Text: 'Долговременная память, граф знаний и библиотека книг',
      feat3Title: 'Локально и приватно',
      feat3Text: 'Данные, сессии и настройки хранятся на этом компьютере',
      heroVersionLabel: 'Версия',
      secAppearance: 'Оформление',
      secAppearanceHint: 'Выбери тему и язык интерфейса — изменения применяются сразу.',
      themeLabel: 'Тема',
      themeLight: 'Светлая',
      themeLightHint: 'Чистая и дневная',
      themeDark: 'Тёмная',
      themeDarkHint: 'Мягкая для глаз',
      langLabel: 'Язык интерфейса',
      modelLanguageRu: 'Русский',
      modelLanguageEn: 'Английский',
      secModel: 'Подключение модели',
      secModelHint: 'Укажи OpenAI-совместимый API — локальный движок или облачный сервис.',
      existingLabel: 'Сохранённые модели',
      orNew: 'или добавь новую модель',
      presetsLabel: 'Быстрый выбор',
      typeLocal: 'Локальная',
      typeLocalHint: 'Свой движок на этом ПК',
      typeCloud: 'Облачная',
      typeCloudHint: 'API по интернету',
      fieldName: 'Название (необязательно)',
      phName: 'Например: GPT-4o mini',
      fieldModel: 'ID модели',
      phModel: 'Например: gpt-4o-mini или qwen2.5:7b',
      fieldBaseUrl: 'Адрес API (OpenAI-совместимый)',
      fieldApiKey: 'API-ключ',
      phApiKey: 'Необязательно для локального движка',
      keyShow: 'Показать ключ',
      keyHide: 'Скрыть ключ',
      apiKeyHint: 'Для облачных сервисов обычно нужен ключ; для локального движка можно оставить пустым.',
      btnTest: 'Проверить подключение',
      btnAdd: 'Сохранить и подключить',
      finishTitle: 'Почти готово',
      finishHintEmpty: 'Подключи модель или пропусти этот шаг — можно настроить позже в «Настройках».',
      finishHintReady: 'Модель подключена. Можно начинать работу!',
      finishHintSkip: 'Модель не подключена — её можно добавить позже в «Настройках».',
      finishBtn: 'Начать работу',
      finishBtnBusy: 'Запускаем…',
      skipBtn: 'Пропустить подключение модели',
      skipBtnBusy: 'Пропускаем…',
      stValidationKey: 'API-ключ должен содержать только латинские буквы, цифры и ASCII-символы (без кириллицы).',
      langRuName: 'Русский',
      langRuSub: 'Russian',
      langEnName: 'English',
      langEnSub: 'Английский',
      badgeActive: 'Активна',
      badgeLocal: 'Локальная',
      badgeCloud: 'Облачная',
      stChecking: 'Проверяем подключение…',
      stSaving: 'Сохраняем модель и проверяем подключение…',
      stTestOk: 'Подключение работает: модель {model}{ctx}',
      stTestFail: 'Не удалось подключиться: {error}',
      stModelSaved: 'Модель «{name}» сохранена и выбрана.',
      stModelSavedEngine: 'Модель «{name}» подключена. Движок ответил: {model}{ctx}',
      stModelSavedNoEngine: 'Модель «{name}» сохранена и выбрана, но движок пока не ответил: {error}. Проверь адрес и ключ позже.',
      stExistingSelected: 'Выбрана модель «{name}». Она станет активной после завершения настройки.',
      stValidationModel: 'Укажи ID модели (например, gpt-4o-mini или qwen2.5:7b).',
      stValidationUrl: 'Укажи адрес API, начинающийся с http:// или https://.',
      stSaveError: 'Не удалось сохранить модель: {error}',
      stFinishing: 'Применяем настройки и запускаем INFINITY-AGENT…',
      stFinishError: 'Не удалось завершить настройку: {error}',
      stLoadError: 'Не удалось загрузить параметры первого запуска: {error}',
      stLangError: 'Не удалось сохранить язык: {error}',
      stThemeError: 'Не удалось применить тему: {error}',
      stNoModels: 'Модель не выбрана. Подключи модель выше.',
      ctxSuffix: ' · контекст {n} токенов',
      typeLocalLower: 'локальная',
      typeCloudLower: 'облачная',
    },
    en: {
      docTitle: 'INFINITY-AGENT — first launch',
      headerTag: 'First launch',
      headerSetup: 'Quick setup before you start',
      heroBadge: 'Local AI agent',
      heroTitle: 'Welcome to INFINITY-AGENT',
      heroText: 'Just a few steps: choose the look, pick a language, and connect a model. You can change everything later in Settings.',
      feat1Title: 'Agent with tools',
      feat1Text: 'Files, terminal, browser, memory, and custom skills',
      feat2Title: 'Memory & knowledge',
      feat2Text: 'Long-term memory, knowledge graph, and a book library',
      feat3Title: 'Local & private',
      feat3Text: 'Your data, sessions, and settings stay on this computer',
      heroVersionLabel: 'Version',
      secAppearance: 'Appearance',
      secAppearanceHint: 'Pick a theme and interface language — changes apply instantly.',
      themeLabel: 'Theme',
      themeLight: 'Light',
      themeLightHint: 'Clean and bright',
      themeDark: 'Dark',
      themeDarkHint: 'Easy on the eyes',
      langLabel: 'Interface language',
      modelLanguageRu: 'Russian',
      modelLanguageEn: 'English',
      secModel: 'Connect a model',
      secModelHint: 'Enter an OpenAI-compatible API — a local engine or a cloud service.',
      existingLabel: 'Saved models',
      orNew: 'or add a new model',
      presetsLabel: 'Quick presets',
      typeLocal: 'Local',
      typeLocalHint: 'Own engine on this PC',
      typeCloud: 'Cloud',
      typeCloudHint: 'API over the internet',
      fieldName: 'Name (optional)',
      phName: 'e.g. GPT-4o mini',
      fieldModel: 'Model ID',
      phModel: 'e.g. gpt-4o-mini or qwen2.5:7b',
      fieldBaseUrl: 'API base URL (OpenAI-compatible)',
      fieldApiKey: 'API key',
      phApiKey: 'Optional for a local engine',
      keyShow: 'Show key',
      keyHide: 'Hide key',
      apiKeyHint: 'Cloud providers usually require a key; a local engine can be left blank.',
      btnTest: 'Test connection',
      btnAdd: 'Save & connect',
      finishTitle: 'Almost there',
      finishHintEmpty: 'Connect a model or skip this step — you can configure it later in Settings.',
      finishHintReady: 'Model connected. You are ready to go!',
      finishHintSkip: 'No model connected — you can add one later in Settings.',
      finishBtn: 'Get started',
      finishBtnBusy: 'Starting…',
      skipBtn: 'Skip model connection',
      skipBtnBusy: 'Skipping…',
      stValidationKey: 'The API key must contain only Latin letters, digits, and ASCII characters.',
      langRuName: 'Russian',
      langRuSub: 'Русский',
      langEnName: 'English',
      langEnSub: 'English',
      badgeActive: 'Active',
      badgeLocal: 'Local',
      badgeCloud: 'Cloud',
      stChecking: 'Testing connection…',
      stSaving: 'Saving the model and testing the connection…',
      stTestOk: 'Connection works: model {model}{ctx}',
      stTestFail: 'Connection failed: {error}',
      stModelSaved: 'Model “{name}” saved and selected.',
      stModelSavedEngine: 'Model “{name}” connected. Engine replied: {model}{ctx}',
      stModelSavedNoEngine: 'Model “{name}” saved and selected, but the engine did not reply yet: {error}. Check the URL and key later.',
      stExistingSelected: 'Model “{name}” selected. It becomes active once setup is finished.',
      stValidationModel: 'Enter a model ID (for example, gpt-4o-mini or qwen2.5:7b).',
      stValidationUrl: 'Enter an API base URL starting with http:// or https://.',
      stSaveError: 'Could not save the model: {error}',
      stFinishing: 'Applying settings and launching INFINITY-AGENT…',
      stFinishError: 'Could not finish setup: {error}',
      stLoadError: 'Could not load first-launch settings: {error}',
      stLangError: 'Could not save the language: {error}',
      stThemeError: 'Could not apply the theme: {error}',
      stNoModels: 'No model selected. Connect a model above.',
      ctxSuffix: ' · {n} tokens context',
      typeLocalLower: 'local',
      typeCloudLower: 'cloud',
    },
  };

  const PRESETS = [
    { id: 'openai', name: 'OpenAI', type: 'cloud', baseUrl: 'https://api.openai.com', model: 'gpt-4o-mini' },
    { id: 'openrouter', name: 'OpenRouter', type: 'cloud', baseUrl: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4o-mini' },
    { id: 'deepseek', name: 'DeepSeek', type: 'cloud', baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' },
    { id: 'ollama', name: 'Ollama', type: 'local', baseUrl: 'http://localhost:11434/v1', model: 'qwen2.5:7b' },
    { id: 'lmstudio', name: 'LM Studio', type: 'local', baseUrl: 'http://localhost:1234/v1', model: 'local-model' },
  ];
  const DEFAULT_URLS = { local: 'http://localhost:8080', cloud: 'https://api.openai.com' };

  const state = {
    lang: 'ru',
    theme: 'dark',
    version: '1.9.0',
    models: [],
    activeModelId: null,
    selectedModelId: null,
    type: 'local',
    presetId: null,
    formBusy: false,
    testing: false,
    saving: false,
    finishing: false,
    status: null,   // { tone, key, params }
    finish: null,   // { key, params, tone }
    keyRevealed: false,
    skipping: false,
  };

  function t(key, params) {
    const dict = I18N[state.lang] || I18N.ru;
    let s = dict[key] !== undefined ? dict[key] : (I18N.ru[key] !== undefined ? I18N.ru[key] : key);
    if (params && typeof params === 'object') {
      for (const [k, v] of Object.entries(params)) s = s.split('{' + k + '}').join(String(v === undefined || v === null ? '' : v));
    }
    return s;
  }

  async function api(path, opts = {}, { allowFail = false } = {}) {
    const init = { method: opts.method || 'GET', headers: { 'X-Ferst-Token': TOKEN, 'Accept': 'application/json' } };
    if (opts.body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
    }
    const r = await fetch(path, init);
    let j = {};
    try { j = await r.json(); } catch { j = {}; }
    if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
    if (!allowFail && j && j.ok === false) throw new Error(j.error || 'Ошибка запроса');
    return j;
  }

  function showToast(text) {
    const el = $('wToast');
    if (!el) return;
    el.textContent = String(text || '');
    el.classList.remove('hidden');
    el.classList.add('show');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => {
      el.classList.remove('show');
      setTimeout(() => el.classList.add('hidden'), 220);
    }, 2800);
  }

  /* ── Тема и язык ── */
  function applyTheme() {
    document.documentElement.dataset.theme = state.theme === 'light' ? 'light' : 'dark';
    document.querySelectorAll('[data-theme-choice]').forEach((btn) => {
      const on = btn.dataset.themeChoice === state.theme;
      btn.classList.toggle('selected', on);
      btn.setAttribute('aria-checked', on ? 'true' : 'false');
    });
  }
  function applyLanguage() {
    document.documentElement.lang = state.lang;
    document.title = t('docTitle');
    document.querySelectorAll('[data-i18n]').forEach((el) => { el.textContent = t(el.dataset.i18n); });
    document.querySelectorAll('[data-i18n-placeholder]').forEach((el) => { el.setAttribute('placeholder', t(el.dataset.i18nPlaceholder)); });
    document.querySelectorAll('[data-i18n-title]').forEach((el) => {
      if (el.id === 'wToggleKey') return; // обновляется отдельно
      el.setAttribute('title', t(el.dataset.i18nTitle));
    });
    document.querySelectorAll('[data-i18n-aria]').forEach((el) => el.setAttribute('aria-label', t(el.dataset.i18nAria)));
    document.querySelectorAll('[data-lang-choice]').forEach((btn) => {
      const on = btn.dataset.langChoice === state.lang;
      btn.classList.toggle('selected', on);
      btn.setAttribute('aria-checked', on ? 'true' : 'false');
    });
    $('wVersion').textContent = state.version;
    updateKeyToggle();
    renderPresets();
    renderExistingModels();
    renderStatus();
    renderFinish();
  }
  function setLanguage(lang) {
    if (!I18N[lang] || lang === state.lang) return;
    state.lang = lang;
    applyLanguage();
    api('/api/onboarding/language', { method: 'POST', body: { language: lang } }).catch((e) => {
      showToast(t('stLangError', { error: e.message || e }));
    });
  }
  function setTheme(theme) {
    if (theme !== 'light' && theme !== 'dark') return;
    if (theme === state.theme) { applyTheme(); return; }
    state.theme = theme;
    applyTheme();
    api('/api/onboarding/theme', { method: 'POST', body: { theme } }).catch((e) => {
      showToast(t('stThemeError', { error: e.message || e }));
    });
  }

  /* ── Статус и финальная кнопка ── */
  function setStatus(tone, key, params) {
    state.status = key ? { tone: tone || 'info', key, params: params || null } : null;
    renderStatus();
  }
  function renderStatus() {
    const box = $('wFormStatus');
    if (!box) return;
    if (!state.status) { box.className = 'w-status hidden'; box.innerHTML = ''; return; }
    const { tone, key, params } = state.status;
    const icon = tone === 'ok'
      ? '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>'
      : tone === 'err'
        ? '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/></svg>'
        : '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/></svg>';
    box.className = 'w-status ' + (tone || 'info');
    box.innerHTML = icon + '<span>' + esc(t(key, params)) + '</span>';
  }
  function hasSelectedModel() {
    return !!(state.selectedModelId && state.models.some((m) => m.id === state.selectedModelId));
  }
  function renderFinish() {
    const btn = $('wBtnFinish');
    const label = $('wBtnFinishLabel');
    const hint = $('wFinishHint');
    const box = document.querySelector('.w-finish-text');
    const spin = btn ? btn.querySelector('.w-spin') : null;
    const ready = hasSelectedModel();
    let key = ready ? 'finishHintReady' : 'finishHintEmpty';
    let params = null;
    let tone = ready ? 'ready' : '';
    if (state.finish) { key = state.finish.key; params = state.finish.params; tone = state.finish.tone || ''; }
    if (hint) hint.textContent = t(key, params);
    if (box) {
      box.classList.toggle('ready', tone === 'ready');
      box.classList.toggle('error', tone === 'error');
    }
    if (btn) btn.disabled = !ready || state.finishing;
    if (spin) spin.classList.toggle('hidden', !state.finishing || !!state.skipping);
    if (label) label.textContent = (state.finishing && !state.skipping) ? t('finishBtnBusy') : t('finishBtn');
    const skipBtn = $('wBtnSkip');
    if (skipBtn) {
      skipBtn.disabled = !!state.finishing;
      skipBtn.textContent = (state.finishing && state.skipping) ? t('skipBtnBusy') : t('skipBtn');
    }
  }
  function refreshFinishDefault() {
    state.finish = null;
    renderFinish();
  }

  /* ── Тип модели / пресеты ── */
  function renderPresets() {
    const box = $('wPresets');
    if (!box) return;
    box.innerHTML = PRESETS.map((p) => `<button type="button" class="w-preset${state.presetId === p.id ? ' active' : ''}" data-preset="${esc(p.id)}">${esc(p.name)}</button>`).join('');
    box.querySelectorAll('[data-preset]').forEach((btn) => btn.addEventListener('click', () => applyPreset(btn.dataset.preset)));
  }
  function refreshTypeButtons() {
    document.querySelectorAll('#wTypeSeg [data-type]').forEach((btn) => {
      const on = btn.dataset.type === state.type;
      btn.classList.toggle('selected', on);
      btn.setAttribute('aria-checked', on ? 'true' : 'false');
    });
  }
  function setType(type, opts = {}) {
    if (type !== 'local' && type !== 'cloud') return;
    const prev = state.type;
    state.type = type;
    refreshTypeButtons();
    const urlInp = $('wBaseUrl');
    if (urlInp && !opts.keepUrl) {
      const cur = urlInp.value.trim();
      const known = !cur || cur === DEFAULT_URLS.local || cur === DEFAULT_URLS.cloud || PRESETS.some((p) => p.baseUrl === cur);
      if (known) urlInp.value = DEFAULT_URLS[type];
    }
    if (!opts.keepPreset) {
      state.presetId = null;
      renderPresets();
    }
    if (!opts.silent) { clearInvalid(); clearStaleStatus(); }
    void prev;
  }
  function applyPreset(id) {
    const p = PRESETS.find((x) => x.id === id);
    if (!p) return;
    state.presetId = p.id;
    state.type = p.type;
    refreshTypeButtons();
    renderPresets();
    $('wBaseUrl').value = p.baseUrl;
    $('wModel').value = p.model;
    const nameInp = $('wName');
    if (nameInp && (!nameInp.value.trim() || PRESETS.some((x) => x.name === nameInp.value.trim()))) nameInp.value = p.name;
    clearInvalid();
    clearStaleStatus();
  }

  /* ── Сохранённые модели ── */
  function renderExistingModels() {
    const block = $('wExistingBlock');
    const list = $('wModelList');
    if (!block || !list) return;
    if (!state.models.length) { block.classList.add('hidden'); list.innerHTML = ''; return; }
    block.classList.remove('hidden');
    list.innerHTML = '';
    for (const m of state.models) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'w-model-item' + (state.selectedModelId === m.id ? ' selected' : '');
      btn.dataset.modelId = m.id;
      btn.setAttribute('role', 'radio');
      btn.setAttribute('aria-checked', state.selectedModelId === m.id ? 'true' : 'false');
      const isCloud = m.type === 'cloud';
      const ic = isCloud
        ? '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M17.5 19a4.5 4.5 0 0 0 .5-8.96A6 6 0 0 0 6.3 8.6 4.5 4.5 0 0 0 7 19z"/></svg>'
        : '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="3"/><path d="M8 8h8v8H8zM12 1v2M12 21v2M1 12h2M21 12h2"/></svg>';
      const meta = [t(isCloud ? 'typeCloudLower' : 'typeLocalLower'), m.baseUrl || '', m.model || ''].filter(Boolean).join(' · ');
      const badges = [];
      if (state.activeModelId === m.id) badges.push(`<span class="w-badge active">${esc(t('badgeActive'))}</span>`);
      badges.push(`<span class="w-badge type">${esc(t(isCloud ? 'badgeCloud' : 'badgeLocal'))}</span>`);
      btn.innerHTML = `<span class="w-model-ic">${ic}</span>
        <span class="w-model-info"><b>${esc(m.name || m.model || m.id)}</b><span>${esc(meta)}</span></span>
        <span class="w-model-badges">${badges.join('')}</span>
        <span class="w-radio-dot" aria-hidden="true"></span>`;
      btn.addEventListener('click', () => selectExistingModel(m.id));
      list.appendChild(btn);
    }
  }
  function selectExistingModel(id) {
    const m = state.models.find((x) => x.id === id);
    if (!m) return;
    state.selectedModelId = id;
    renderExistingModels();
    setStatus('info', 'stExistingSelected', { name: m.name || m.model || m.id });
    refreshFinishDefault();
  }

  /* ── Форма новой модели ── */
  function clearInvalid() {
    document.querySelectorAll('#wModelCard .w-field.invalid').forEach((el) => el.classList.remove('invalid'));
  }
  const STALE_STATUS_KEYS = ['stValidationModel', 'stValidationUrl', 'stTestOk', 'stTestFail', 'stChecking', 'stSaving'];
  function clearStaleStatus() {
    if (state.status && STALE_STATUS_KEYS.includes(state.status.key)) setStatus(null);
  }
  function markInvalid(input) {
    const f = input && input.closest('.w-field');
    if (f) f.classList.add('invalid');
  }
  function readForm() {
    return {
      type: state.type,
      name: $('wName').value.trim(),
      model: $('wModel').value.trim(),
      baseUrl: $('wBaseUrl').value.trim(),
      apiKey: $('wApiKey').value.trim(),
    };
  }
  function validateForm(vals) {
    clearInvalid();
    if (!vals.model) {
      markInvalid($('wModel'));
      setStatus('err', 'stValidationModel');
      $('wModel').focus();
      return false;
    }
    if (!/^https?:\/\//i.test(vals.baseUrl || '')) {
      markInvalid($('wBaseUrl'));
      setStatus('err', 'stValidationUrl');
      $('wBaseUrl').focus();
      return false;
    }
    if (vals.apiKey && /[^\x20-\xFF]/.test(vals.apiKey)) {
      markInvalid($('wApiKey'));
      setStatus('err', 'stValidationKey');
      $('wApiKey').focus();
      return false;
    }
    return true;
  }
  function setFormBusy(testing, saving) {
    state.testing = !!testing;
    state.saving = !!saving;
    state.formBusy = state.testing || state.saving;
    const testBtn = $('wBtnTest'), addBtn = $('wBtnAdd');
    if (testBtn) {
      testBtn.disabled = state.formBusy;
      const sp = testBtn.querySelector('.w-spin');
      if (sp) sp.classList.toggle('hidden', !state.testing);
    }
    if (addBtn) {
      addBtn.disabled = state.formBusy;
      const sp = addBtn.querySelector('.w-spin');
      if (sp) sp.classList.toggle('hidden', !state.saving);
    }
  }
  function ctxSuffix(n) {
    return n ? t('ctxSuffix', { n: Number(n).toLocaleString(state.lang === 'en' ? 'en-US' : 'ru-RU'), }) : '';
  }
  async function testConnection() {
    if (state.formBusy) return;
    const vals = readForm();
    if (!validateForm(vals)) return;
    setFormBusy(true, false);
    setStatus('info', 'stChecking');
    try {
      const j = await api('/api/engine/test', {
        method: 'POST',
        body: { mode: vals.type, baseUrl: vals.baseUrl, model: vals.model, apiKey: vals.apiKey, useSavedKey: false },
      }, { allowFail: true });
      if (j && j.ok) setStatus('ok', 'stTestOk', { model: j.model || vals.model, ctx: ctxSuffix(j.context_length) });
      else setStatus('err', 'stTestFail', { error: (j && j.error) || 'error' });
    } catch (e) {
      setStatus('err', 'stTestFail', { error: e.message || String(e) });
    } finally {
      setFormBusy(false, false);
    }
  }
  async function saveModel() {
    if (state.formBusy) return;
    const vals = readForm();
    if (!validateForm(vals)) return;
    setFormBusy(false, true);
    setStatus('info', 'stSaving');
    try {
      const body = { type: vals.type, baseUrl: vals.baseUrl, model: vals.model, apiKey: vals.apiKey, activate: true };
      if (vals.name) body.name = vals.name;
      const added = await api('/api/models', { method: 'POST', body });
      const saved = added.model;
      state.models = Array.isArray(added.models) ? added.models : state.models;
      if (!state.models.some((m) => m.id === saved.id)) state.models.unshift(saved);
      state.activeModelId = added.activeId || saved.id;
      state.selectedModelId = saved.id;
      state.presetId = null;
      renderPresets();
      renderExistingModels();
      refreshFinishDefault();
      // Проверяем движок с сохранённым ключом (до 8 с); модель уже сохранена и выбрана
      let engine = null;
      try { engine = await api(`/api/models/${encodeURIComponent(saved.id)}/test`, { method: 'POST', body: {} }, { allowFail: true }); } catch { engine = null; }
      const name = saved.name || saved.model || saved.id;
      if (engine && engine.ok) {
        setStatus('ok', 'stModelSavedEngine', { name, model: engine.model || saved.model || '', ctx: ctxSuffix(engine.context_length) });
      } else if (engine) {
        // Модель уже сохранена и выбрана, но движок не ответил — сообщаем мягко
        setStatus('info', 'stModelSavedNoEngine', { name, error: engine.error || 'timeout' });
      } else {
        setStatus('ok', 'stModelSaved', { name });
      }
      // Прокрутить к блоку сохранённых моделей, чтобы было видно выбранную
      const existing = $('wExistingBlock');
      if (existing) setTimeout(() => { try { existing.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch { /* */ } }, 60);
    } catch (e) {
      setStatus('err', 'stSaveError', { error: e.message || String(e) });
    } finally {
      setFormBusy(false, false);
    }
  }

  /* ── Завершение ── */
  async function finishSetup(skipModel = false) {
    if (state.finishing) return;
    if (!skipModel && !hasSelectedModel()) {
      state.finish = { key: 'stNoModels', tone: 'error' };
      renderFinish();
      const card = $('wModelCard');
      if (card) {
        card.classList.remove('flash');
        void card.offsetWidth;
        card.classList.add('flash');
        try { card.scrollIntoView({ block: 'start', behavior: 'smooth' }); } catch { /* */ }
      }
      return;
    }
    state.finishing = true;
    state.skipping = !!skipModel;
    state.finish = skipModel ? { key: 'finishHintSkip', tone: 'ready' } : { key: 'stFinishing', tone: 'ready' };
    renderFinish();
    try {
      await api('/api/onboarding/complete', {
        method: 'POST',
        body: { theme: state.theme, language: state.lang, modelId: skipModel ? null : state.selectedModelId, skipModel: !!skipModel },
      });
      if (window.ferstAPI && typeof window.ferstAPI.finishOnboarding === 'function') {
        const r = await window.ferstAPI.finishOnboarding();
        if (!r || r.ok === false) throw new Error((r && r.error) || 'onboarding window bridge error');
        // Окно закроется из main-процесса; если нет — снимем блокировку через таймаут
        setTimeout(() => { state.finishing = false; state.skipping = false; renderFinish(); }, 5000);
      } else {
        location.href = '/';
      }
    } catch (e) {
      state.finishing = false;
      state.skipping = false;
      state.finish = { key: 'stFinishError', params: { error: e.message || String(e) }, tone: 'error' };
      renderFinish();
    }
  }

  /* ── Ключ API: показать/скрыть ── */
  function updateKeyToggle() {
    const btn = $('wToggleKey');
    const inp = $('wApiKey');
    if (!btn || !inp) return;
    const label = t(state.keyRevealed ? 'keyHide' : 'keyShow');
    btn.title = label;
    btn.setAttribute('aria-label', label);
    btn.classList.toggle('revealed', state.keyRevealed);
    inp.type = state.keyRevealed ? 'text' : 'password';
  }

  function updateAllButtons() {
    refreshTypeButtons();
    renderFinish();
    setFormBusy(state.testing, state.saving);
  }

  function bindEvents() {
    document.querySelectorAll('[data-theme-choice]').forEach((btn) => btn.addEventListener('click', () => setTheme(btn.dataset.themeChoice)));
    document.querySelectorAll('[data-lang-choice]').forEach((btn) => btn.addEventListener('click', () => setLanguage(btn.dataset.langChoice)));
    document.querySelectorAll('#wTypeSeg [data-type]').forEach((btn) => btn.addEventListener('click', () => setType(btn.dataset.type)));
    $('wBtnTest')?.addEventListener('click', testConnection);
    $('wBtnAdd')?.addEventListener('click', saveModel);
    $('wBtnFinish')?.addEventListener('click', () => finishSetup(false));
    $('wBtnSkip')?.addEventListener('click', () => finishSetup(true));
    $('wToggleKey')?.addEventListener('click', () => { state.keyRevealed = !state.keyRevealed; updateKeyToggle(); });
    for (const id of ['wName', 'wModel', 'wBaseUrl', 'wApiKey']) {
      $(id)?.addEventListener('input', () => {
        const f = $(id)?.closest('.w-field');
        if (f) f.classList.remove('invalid');
        clearStaleStatus();
      });
    }
    $('wModel')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('wBtnAdd')?.click(); } });
    $('wBaseUrl')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('wBtnTest')?.click(); } });
    $('wApiKey')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('wBtnAdd')?.click(); } });
  }

  async function boot() {
    bindEvents();
    applyTheme();
    try {
      const j = await api('/api/onboarding');
      state.models = Array.isArray(j.models) ? j.models : [];
      state.activeModelId = j.activeModelId || null;
      state.lang = j.language === 'en' ? 'en' : 'ru';
      state.theme = j.theme === 'light' ? 'light' : 'dark';
      state.version = j.appVersion || state.version;
      const activeOk = state.activeModelId && state.models.some((m) => m.id === state.activeModelId);
      state.selectedModelId = activeOk ? state.activeModelId : (state.models[0] ? state.models[0].id : null);
      state.type = 'local';
      state.presetId = null;
      applyTheme();
      $('wBaseUrl').value = DEFAULT_URLS.local;
      applyLanguage();
      updateAllButtons();
    } catch (e) {
      showToast(t('stLoadError', { error: e.message || String(e) }));
      setStatus('err', 'stLoadError', { error: e.message || String(e) });
      state.finish = { key: 'stLoadError', params: { error: e.message || String(e) }, tone: 'error' };
      renderFinish();
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})();
