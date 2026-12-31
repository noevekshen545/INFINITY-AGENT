/* INFINITY-AGENT — читатель файлов «Библиотеки» (встроенный браузер): документы, Markdown, PDF/HTML и ZIM-книги */
(function () {
  'use strict';
  const pathMatch = location.pathname.match(/^\/library-view\/([^/]+)/);
  const VIEW_ID = pathMatch ? pathMatch[1] : '';
  const BASE = '/library-view/' + VIEW_ID;
  const PREF_KEY = 'ferst.libraryReader.v1';
  const THEMES = ['light', 'sepia', 'dark'];
  const THEME_LABELS = { light: 'светлая', sepia: 'сепия', dark: 'тёмная' };
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s === undefined || s === null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const normSpace = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const fmtNum = (n) => Number(n || 0).toLocaleString('ru-RU');
  const fmtSize = (n) => {
    const v = Number(n) || 0;
    if (v < 1024) return v + ' Б';
    if (v < 1048576) return (v / 1024).toFixed(v < 10240 ? 1 : 0).replace('.', ',') + ' КБ';
    return (v / 1048576).toFixed(1).replace('.', ',') + ' МБ';
  };
  const encodeRoutePath = (p) => String(p || '').split('/').filter((x) => x !== '').map(encodeURIComponent).join('/');
  const kindLabel = (kind, ext) => kind === 'zim' ? 'ZIM-книга' : kind === 'pdf' ? 'PDF-документ'
    : kind === 'markdown' ? 'Markdown' : kind === 'html' ? 'HTML-документ' : (String(ext || '').toUpperCase() || 'Документ');
  const svgBook = '<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>';
  const svgOpen = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/></svg>';

  const state = {
    info: null,
    entry: null,
    kind: '',
    doc: null,
    docView: 'reader',
    docQuery: '',
    toc: [],
    tocButtons: new Map(),
    activeToc: '',
    docHits: [],
    docSearchTruncated: false,
    searchTimer: null,
    narrow: false,
    mobileSideOpen: false,
    embedded: false,
    externalPdf: false,
    prefs: { fontSize: 16, theme: 'light', wide: false, sideOpen: true },
    zim: {
      meta: null, stack: [], idx: -1, current: null, currentTitle: '',
      home: true, query: '', articles: [], snippets: [], total: 0, more: false,
      seq: 0, loading: false, pendingMode: '', toastTimer: null, homeArticles: 0,
    },
  };

  function loadPrefs() {
    try {
      const raw = JSON.parse(localStorage.getItem(PREF_KEY) || '{}');
      if (raw && typeof raw === 'object') {
        if (Number.isFinite(Number(raw.fontSize))) state.prefs.fontSize = Math.min(24, Math.max(13, Number(raw.fontSize)));
        if (THEMES.includes(raw.theme)) state.prefs.theme = raw.theme;
        if (typeof raw.wide === 'boolean') state.prefs.wide = raw.wide;
        if (typeof raw.sideOpen === 'boolean') state.prefs.sideOpen = raw.sideOpen;
      }
    } catch { /* localStorage может быть недоступен в песочнице */ }
  }
  function savePrefs() {
    try { localStorage.setItem(PREF_KEY, JSON.stringify(state.prefs)); } catch { /* */ }
  }

  async function api(path) {
    const r = await fetch(BASE + path, { headers: { 'Accept': 'application/json' } });
    let j = {};
    try { j = await r.json(); } catch { j = {}; }
    if (!r.ok || j.ok === false) throw new Error(j.error || ('HTTP ' + r.status));
    return j;
  }

  function showToast(text) {
    let el = $('lvToast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'lvToast';
      el.className = 'lv-toast';
      document.body.appendChild(el);
    }
    el.textContent = String(text || '');
    el.classList.add('show');
    clearTimeout(state.zim.toastTimer);
    state.zim.toastTimer = setTimeout(() => el.classList.remove('show'), 2800);
  }

  function setOnly(visibleId) {
    for (const id of ['lvLoading', 'lvError', 'lvZimStart', 'lvZimFrameWrap', 'lvDocScroll', 'lvOriginalWrap']) {
      const el = $(id);
      if (el) el.classList.toggle('lv-hidden', id !== visibleId);
    }
  }
  function hideLoading() {
    const l = $('lvLoading');
    if (l) l.classList.add('lv-hidden');
  }
  function showError(message, title) {
    setOnly('lvError');
    const box = $('lvError');
    if (box) {
      box.innerHTML = `<b>${esc(title || 'Не удалось открыть файл')}</b><span>${esc(message || '')}</span><br><button type="button" id="lvRetry">Попробовать снова</button>`;
      const btn = $('lvRetry');
      if (btn) btn.addEventListener('click', () => location.reload());
    }
    hideLoading();
  }

  /* ---------- Настройки читателя ---------- */
  function applyTheme() {
    document.documentElement.dataset.theme = state.prefs.theme;
    applyReaderPrefs();
  }
  function applyReaderPrefs() {
    const app = $('lvApp');
    if (!app) return;
    document.documentElement.style.setProperty('--lv-doc-font', state.prefs.fontSize + 'px');
    app.classList.toggle('lv-wide', !!state.prefs.wide);
    const dec = $('lvFontDec'), inc = $('lvFontInc');
    if (dec) dec.disabled = state.prefs.fontSize <= 13;
    if (inc) inc.disabled = state.prefs.fontSize >= 24;
    const th = $('lvThemeBtn');
    if (th) th.title = `Тема чтения: ${THEME_LABELS[state.prefs.theme] || 'светлая'} (нажми, чтобы сменить)`;
    const wb = $('lvWidthBtn');
    if (wb) wb.title = state.prefs.wide ? 'Обычная ширина текста' : 'Широкая колонка';
    const sb = $('lvBtnSide');
    if (sb) sb.title = state.prefs.sideOpen ? 'Свернуть панель' : 'Показать панель';
  }
  function applySideState() {
    const app = $('lvApp');
    if (!app) return;
    state.narrow = window.innerWidth <= 900;
    app.classList.toggle('lv-narrow', state.narrow);
    if (state.narrow) {
      app.classList.remove('lv-side-closed');
      app.classList.toggle('lv-mobile-side-open', state.mobileSideOpen);
    } else {
      app.classList.remove('lv-mobile-side-open');
      app.classList.toggle('lv-side-closed', !state.prefs.sideOpen);
    }
  }
  function closeMobileSide() {
    if (!state.mobileSideOpen) return;
    state.mobileSideOpen = false;
    applySideState();
  }
  function openMobileSide() {
    state.mobileSideOpen = true;
    applySideState();
  }

  /* ---------- Шапка / карточка книги ---------- */
  function updateTopTitle() {
    const t = $('lvTopTitle'), s = $('lvTopSub');
    if (!t || !s) return;
    if (state.kind === 'zim' && state.info) {
      const meta = state.info.zim || {};
      const bookTitle = meta.title || state.entry.name.replace(/\.zim$/i, '');
      if (!state.zim.home && state.zim.current) {
        t.textContent = state.zim.currentTitle || bookTitle;
        t.title = state.zim.currentTitle || bookTitle;
        s.textContent = `ZIM-книга · ${bookTitle}`;
      } else {
        t.textContent = bookTitle;
        t.title = bookTitle;
        s.textContent = `ZIM-книга · ${fmtNum(meta.htmlCount || 0)} статей`;
      }
      return;
    }
    if (!state.entry) return;
    t.textContent = state.entry.name;
    t.title = state.entry.name;
    s.textContent = `${kindLabel(state.kind, state.entry.ext)} · ${fmtSize(state.entry.size)}`;
  }

  function setupBookHeader() {
    const e = state.entry;
    const cover = $('lvCover');
    if (cover) {
      cover.className = 'lv-cover' + (state.kind === 'zim' ? ' lv-cover-zim' : state.kind === 'pdf' ? ' lv-cover-pdf'
        : state.kind === 'markdown' ? ' lv-cover-md' : state.kind === 'html' ? ' lv-cover-html' : '');
      const meta = (state.kind === 'zim' && state.info.zim) || {};
      if (state.kind === 'zim' && meta.illustrationPath) {
        const src = `${BASE}/zim/${encodeRoutePath(meta.illustrationPath)}`;
        cover.innerHTML = `<span class="lv-cover-fallback">${svgBook}</span><img src="${esc(src)}" alt="" onerror="this.remove()">`;
      } else {
        cover.innerHTML = svgBook;
      }
    }
    const meta = (state.kind === 'zim' && state.info.zim) || {};
    const bookTitle = state.kind === 'zim' ? (meta.title || e.name.replace(/\.zim$/i, '')) : e.name;
    if ($('lvBookTitle')) { $('lvBookTitle').textContent = bookTitle; $('lvBookTitle').title = e.name; }
    if ($('lvBookInfo')) {
      $('lvBookInfo').textContent = state.kind === 'zim'
        ? `ZIM v${meta.version || '?'} · ${fmtNum(meta.htmlCount || 0)} статей · ${fmtSize(meta.size || e.size)}`
        : `${String(e.ext || '').toUpperCase()} · ${fmtSize(e.size)} · ${fmtNum(e.chars)} симв.`;
    }
    if ($('lvBookNote')) {
      $('lvBookNote').textContent = state.kind === 'zim'
        ? (meta.description || (e.enabled ? 'Подключён к библиотеке — доступен агенту' : 'Файл выключен в библиотеке — агент его не видит'))
        : (e.enabled ? 'Файл в библиотеке — доступен агенту' : 'Файл выключен в библиотеке — агент его не видит');
    }
    const dl = $('lvDownload');
    if (dl) {
      if (state.kind !== 'zim' && e.hasOriginal) {
        dl.classList.remove('lv-hidden');
        dl.href = `${BASE}/download`;
        dl.setAttribute('download', e.name || 'file');
      } else dl.classList.add('lv-hidden');
    }
    updateTopTitle();
  }

  function setSideFoot(left, right) {
    const f = $('lvSideFoot');
    if (!f) return;
    f.innerHTML = `<span>${esc(left || '')}</span><span>${esc(right || '')}</span>`;
  }

  /* ==================== Документы / книги (не ZIM) ==================== */

  function inlineMarkup(text) {
    // Мягкое форматирование для извлечённого текста книг/документов
    let s = esc(text);
    s = s.replace(/\*\*([^*]{1,160})\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[\s(])_([^_]{1,160})_(?=$|[\s).,!?:;])/g, '$1<em>$2</em>');
    return s;
  }

  function buildTextDocHtml(text) {
    const src = String(text || '').replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ');
    if (!src.trim()) return '<p class="lv-doc-empty">Документ не содержит текста.</p>';
    const lines = src.split('\n');
    const nonEmpty = lines.filter((l) => l.trim()).length;
    const blankGroups = (src.match(/\n[ \t]*\n/g) || []).length;
    const linePerPara = nonEmpty > 0 && blankGroups < Math.max(2, nonEmpty * 0.22);
    const out = [];
    let para = [];
    let list = [];
    let inList = false;
    let code = [];
    let inCode = false;

    const flushPara = () => {
      if (!para.length) return;
      const t = normSpace(para.join(' '));
      if (t) out.push(`<p>${inlineMarkup(t)}</p>`);
      para = [];
    };
    const flushList = () => {
      if (!list.length) return;
      out.push(`<${inList ? 'ol' : 'ul'}>${list.map((li) => `<li>${inlineMarkup(li)}</li>`).join('')}</${inList ? 'ol' : 'ul'}>`);
      list = [];
    };
    const headingOf = (raw) => {
      const line = raw.trim();
      const md = /^(#{1,4})\s+(.+)$/.exec(line);
      if (md) return { level: md[1].length, text: md[2].trim() };
      if (line.length < 2 || line.length > 110) return null;
      if (!/[A-Za-zА-Яа-яЁё]{2}/.test(line)) return null;
      if (/[.!?;:,]$/.test(line)) return null;
      if (/^[-*•–—\d]/.test(line)) return null;
      if (/^(Глава|Часть|Раздел|Книга|Пролог|Эпилог|Введение|Заключение|Chapter|Part)\b/i.test(line) && line.length <= 95) return { level: 2, text: line };
      const letters = line.replace(/[^A-Za-zА-Яа-яЁё]/g, '');
      if (letters.length >= 2 && letters === letters.toUpperCase()) return { level: line.length > 60 ? 3 : 2, text: line };
      return null;
    };

    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i];
      const line = raw.trim();
      if (/^```/.test(line)) {
        if (inCode) {
          out.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`);
          code = []; inCode = false;
        } else {
          flushPara(); flushList(); inCode = true;
        }
        continue;
      }
      if (inCode) { code.push(raw); continue; }
      if (!line) {
        flushPara(); flushList();
        continue;
      }
      const h = headingOf(line);
      if (h) {
        flushPara(); flushList();
        const lvl = Math.min(4, Math.max(1, h.level + (h.level === 1 ? 0 : 0)));
        out.push(`<h${lvl}>${esc(h.text)}</h${lvl}>`);
        continue;
      }
      const li = /^([-*•–—]|\d+[.)])\s+(.*)$/.exec(line);
      if (li) {
        flushPara();
        const ordered = /^\d/.test(li[1]);
        if (inList !== ordered) { flushList(); inList = ordered; }
        list.push(li[2].trim());
        continue;
      }
      flushList();
      if (/^>\s?/.test(line)) {
        flushPara();
        out.push(`<blockquote>${inlineMarkup(line.replace(/^>\s?/, ''))}</blockquote>`);
        continue;
      }
      if (linePerPara) {
        flushPara();
        out.push(`<p>${inlineMarkup(line)}</p>`);
      } else {
        para.push(line);
      }
    }
    if (inCode) out.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`);
    flushPara(); flushList();
    return out.join('\n');
  }

  function collectToc(container) {
    const toc = [];
    const hs = container ? [...container.querySelectorAll('h1, h2, h3, h4, h5')] : [];
    let n = 0;
    for (const el of hs) {
      const title = normSpace(el.textContent || '');
      if (!title) continue;
      const id = `lv-sec-${n}`;
      el.id = id;
      toc.push({ id, title, level: Math.min(4, Number(String(el.tagName).slice(1)) || 2) });
      n++;
    }
    return toc;
  }

  function postprocessDocBody(body) {
    if (!body) return;
    body.querySelectorAll('a[href]').forEach((a) => {
      const href = String(a.getAttribute('href') || '');
      if (/^https?:\/\//i.test(href) || href.startsWith('//')) {
        a.setAttribute('target', '_blank');
        a.setAttribute('rel', 'noopener noreferrer');
      }
    });
  }

  async function initDocument() {
    $('lvReaderTools').classList.remove('lv-hidden');
    $('lvZimNav').classList.add('lv-hidden');
    $('lvViewToggle').classList.add('lv-hidden');
    applyReaderPrefs();
    const doc = await api('/api/doc');
    state.doc = doc;
    const paper = $('lvDocPaper');
    const e = state.entry;
    paper.innerHTML = '';
    const head = document.createElement('div');
    head.className = 'lv-doc-filehead';
    head.innerHTML = `<span class="lv-ext-badge">${esc(String(e.ext || '').toUpperCase())}</span><b>${esc(e.name)}</b>` +
      `<span>${fmtNum(doc.chars || e.chars)} симв.</span>`;
    const body = document.createElement('div');
    body.className = 'lv-doc-body';
    if (doc.format === 'markdown') {
      body.innerHTML = doc.html || '';
    } else {
      body.innerHTML = buildTextDocHtml(doc.text || '');
    }
    postprocessDocBody(body);
    paper.appendChild(head);
    paper.appendChild(body);
    state.toc = collectToc(body);
    state.docQuery = '';
    state.docHits = [];
    $('lvSearch').placeholder = 'Поиск по документу…';
    $('lvSearch').value = '';
    $('lvSearchClear').classList.add('lv-hidden');

    const canOriginal = !!(e.hasOriginal && (state.kind === 'pdf' || state.kind === 'html'));
    // В веб-версии читатель открыт внутри iframe панели браузера: вложенный PDF-просмотрщик
    // Chromium там не отображается, поэтому PDF показываем текстом + кнопкой открытия оригинала.
    state.externalPdf = state.kind === 'pdf' && state.embedded;
    const toggle = $('lvViewToggle');
    if (canOriginal) {
      toggle.classList.remove('lv-hidden');
      const origBtn = toggle.querySelector('[data-docview="original"]');
      const readBtn = toggle.querySelector('[data-docview="reader"]');
      if (state.externalPdf) {
        if (origBtn) { origBtn.textContent = 'PDF ↗'; origBtn.title = 'Открыть оригинал PDF в новой вкладке'; }
        if (readBtn) { readBtn.textContent = 'Текст'; readBtn.title = 'Текстовый слой документа'; }
      }
      toggle.querySelectorAll('[data-docview]').forEach((btn) => btn.classList.toggle('active', btn.dataset.docview === state.docView));
    } else toggle.classList.add('lv-hidden');

    const scrollEl = $('lvDocScroll');
    scrollEl.scrollTop = 0;
    renderTocList();
    updateDocFooter();
    if (canOriginal && !state.externalPdf) setDocView('original');
    else setDocView('reader');
    hideLoading();
  }

  function updateDocFooter() {
    const f = $('lvDocFooter');
    if (!f || !state.entry) return;
    const e = state.entry;
    const parts = [`${fmtNum(e.chars)} символов`, String(e.ext || '').toUpperCase()];
    if (state.toc.length) parts.push(`${state.toc.length} разделов`);
    parts.push(e.enabled ? 'доступен агенту' : 'выключен в библиотеке');
    f.textContent = parts.join(' · ');
    setSideFoot(`${fmtNum(e.chars)} симв.`, state.toc.length ? `${state.toc.length} разд.` : String(e.ext || '').toUpperCase());
  }

  function setDocView(view) {
    if (view !== 'original' && view !== 'reader') view = 'reader';
    const canOriginal = !!(state.entry && state.entry.hasOriginal && (state.kind === 'pdf' || state.kind === 'html'));
    if (view === 'original' && !canOriginal) view = 'reader';
    if (view === 'original' && state.externalPdf) {
      try { window.open(`${BASE}/raw`, '_blank', 'noopener'); } catch { showToast('Не удалось открыть PDF'); }
      return;
    }
    state.docView = view;
    document.querySelectorAll('#lvViewToggle [data-docview]').forEach((b) => b.classList.toggle('active', b.dataset.docview === view));
    if (view === 'original') {
      for (const id of ['lvLoading', 'lvError', 'lvZimStart', 'lvZimFrameWrap', 'lvDocScroll']) $(id)?.classList.add('lv-hidden');
      $('lvOriginalWrap')?.classList.remove('lv-hidden');
      const frame = $('lvOriginalFrame');
      if (frame) {
        if (state.kind === 'html') frame.setAttribute('sandbox', '');
        else frame.removeAttribute('sandbox');
        if (!frame.dataset.loaded) {
          frame.src = `${BASE}/raw`;
          frame.dataset.loaded = '1';
        }
      }
    } else {
      $('lvOriginalWrap')?.classList.add('lv-hidden');
      $('lvDocScroll')?.classList.remove('lv-hidden');
      $('lvLoading')?.classList.add('lv-hidden');
      $('lvError')?.classList.add('lv-hidden');
      $('lvZimStart')?.classList.add('lv-hidden');
      $('lvZimFrameWrap')?.classList.add('lv-hidden');
    }
  }

  /* ---------- Содержание документа ---------- */
  function renderTocList() {
    const list = $('lvToc');
    if (!list) return;
    state.tocButtons = new Map();
    const toc = state.toc || [];
    const label = $('lvSideLabel');
    if (!toc.length) {
      list.innerHTML = '<div class="lv-side-empty">Заголовки в документе не найдены — используй поиск по тексту.</div>';
      if (label) label.textContent = 'Содержание';
      return;
    }
    if (label) label.textContent = `Содержание · ${toc.length}`;
    const frag = document.createDocumentFragment();
    const top = document.createElement('button');
    top.type = 'button';
    top.className = 'lv-toc-item lv-toc-top';
    top.textContent = 'К началу документа';
    top.addEventListener('click', () => {
      if (state.docView !== 'reader') setDocView('reader');
      const sc = $('lvDocScroll');
      if (sc) sc.scrollTo({ top: 0, behavior: 'smooth' });
      setActiveToc('');
      closeMobileSide();
    });
    state.tocButtons.set('', top);
    frag.appendChild(top);
    for (const item of toc) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `lv-toc-item lv-lvl-${item.level}`;
      b.textContent = item.title;
      b.title = item.title;
      b.dataset.target = item.id;
      b.addEventListener('click', () => scrollToDocSection(item.id));
      state.tocButtons.set(item.id, b);
      frag.appendChild(b);
    }
    list.innerHTML = '';
    list.appendChild(frag);
    setActiveToc(state.activeToc && state.tocButtons.has(state.activeToc) ? state.activeToc : '');
  }

  function setActiveToc(id) {
    state.activeToc = id || '';
    for (const [key, btn] of state.tocButtons) btn.classList.toggle('active', key === (id || ''));
  }

  function scrollToDocSection(id) {
    if (state.docView !== 'reader') setDocView('reader');
    const el = id ? document.getElementById(id) : null;
    const sc = $('lvDocScroll');
    if (sc) {
      if (el) {
        const top = el.getBoundingClientRect().top - sc.getBoundingClientRect().top + sc.scrollTop - 16;
        sc.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
      } else sc.scrollTo({ top: 0, behavior: 'smooth' });
    }
    setActiveToc(id || '');
    closeMobileSide();
  }

  let scrollRaf = 0;
  function onDocScroll() {
    if (scrollRaf) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      if (state.kind === 'zim' || state.docView !== 'reader') return;
      if (state.docQuery && state.docQuery.length >= 2) return;
      if (!state.toc.length) return;
      const sc = $('lvDocScroll');
      if (!sc) return;
      const baseTop = sc.getBoundingClientRect().top + 100;
      let active = '';
      for (const item of state.toc) {
        const el = document.getElementById(item.id);
        if (!el) continue;
        if (el.getBoundingClientRect().top <= baseTop) active = item.id; else break;
      }
      if (active !== state.activeToc) setActiveToc(active);
    });
  }

  /* ---------- Поиск по документу ---------- */
  function clearDocMarks() {
    const body = document.querySelector('#lvDocPaper .lv-doc-body');
    if (!body) return;
    body.querySelectorAll('mark.lv-hl').forEach((m) => {
      m.replaceWith(document.createTextNode(m.textContent || ''));
    });
    body.normalize();
    state.docHits = [];
    state.docSearchTruncated = false;
  }

  function snippetHtml(marked) {
    // marked: before \u0001 match \u0002 after
    const parts = String(marked || '').split('\u0001');
    if (parts.length < 2) return esc(marked);
    const rest = parts[1].split('\u0002');
    return `${parts[0] ? '…' : ''}${esc(parts[0])}<mark>${esc(rest[0] || '')}</mark>${esc(rest[1] || '')}${rest[1] && rest[1].length > 85 ? '…' : ''}`;
  }

  function runDocSearch(raw) {
    const q = String(raw || '').trim();
    clearDocMarks();
    state.docQuery = q;
    const list = $('lvToc');
    const label = $('lvSideLabel');
    if (!list) return;
    if (q.length < 2) {
      renderTocList();
      return;
    }
    const body = document.querySelector('#lvDocPaper .lv-doc-body');
    if (!body) return;
    const ql = q.toLowerCase();
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const p = node.parentElement;
        if (!p || /^(SCRIPT|STYLE|NOSCRIPT)$/i.test(p.tagName)) return NodeFilter.FILTER_REJECT;
        if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    const hits = [];
    let truncated = false;
    const MAX_HITS = 250;
    for (const node of nodes) {
      const text = node.nodeValue || '';
      const lower = text.toLowerCase();
      const matches = [];
      let pos = 0;
      while (true) {
        const idx = lower.indexOf(ql, pos);
        if (idx < 0) break;
        matches.push(idx);
        pos = idx + Math.max(1, ql.length);
        if (hits.length + matches.length >= MAX_HITS) { truncated = true; break; }
      }
      if (!matches.length) continue;
      const frag = document.createDocumentFragment();
      let last = 0;
      for (const idx of matches) {
        if (idx > last) frag.appendChild(document.createTextNode(text.slice(last, idx)));
        const mark = document.createElement('mark');
        mark.className = 'lv-hl';
        const matched = text.slice(idx, idx + q.length);
        mark.textContent = matched;
        frag.appendChild(mark);
        const before = text.slice(Math.max(0, idx - 70), idx);
        const after = text.slice(idx + matched.length, idx + matched.length + 110);
        hits.push({ mark, snippet: `${before}\u0001${matched}\u0002${after}` });
        last = idx + matched.length;
      }
      if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
      if (node.parentNode) node.parentNode.replaceChild(frag, node);
      if (truncated) break;
    }
    state.docHits = hits;
    state.docSearchTruncated = truncated;
    state.activeToc = '';
    list.innerHTML = '';
    if (label) label.textContent = `Поиск: «${q}»`;
    if (!hits.length) {
      list.innerHTML = `<div class="lv-side-empty">По запросу «${esc(q)}» ничего не найдено.</div>`;
      return;
    }
    const head = document.createElement('div');
    head.className = 'lv-search-head';
    head.innerHTML = `<span>Совпадений: ${hits.length}${truncated ? '+' : ''}</span>`;
    list.appendChild(head);
    const frag = document.createDocumentFragment();
    hits.forEach((h, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'lv-toc-item lv-snippet-item';
      b.innerHTML = `<b>Фрагмент ${i + 1}</b><span>${snippetHtml(h.snippet)}</span>`;
      b.addEventListener('click', () => {
        if (state.docView !== 'reader') setDocView('reader');
        setTimeout(() => { try { h.mark.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch { /* */ } }, 60);
        closeMobileSide();
      });
      frag.appendChild(b);
    });
    list.appendChild(frag);
  }

  /* ==================== ZIM-книга ==================== */

  function zimPathFromMessage(pathname) {
    const marker = `/library-view/${VIEW_ID}/zim/`;
    const i = String(pathname || '').indexOf(marker);
    if (i < 0) return '';
    let raw = String(pathname).slice(i + marker.length);
    try { raw = decodeURIComponent(raw); } catch { /* оставляем как есть */ }
    return raw.replace(/^\/+/, '');
  }

  function zimShowHome() {
    state.zim.home = true;
    state.zim.current = null;
    setOnly('lvZimStart');
    updateTopTitle();
    updateZimNav();
    updateZimActiveInList();
  }

  function showZimArticleFrame() {
    state.zim.home = false;
    setOnly('lvZimFrameWrap');
    updateTopTitle();
    closeMobileSide();
  }

  function updateZimNav() {
    const z = state.zim;
    const back = $('lvZimBack'), fwd = $('lvZimFwd');
    if (back) back.disabled = z.home || z.idx <= 0;
    if (fwd) fwd.disabled = z.home || z.idx >= z.stack.length - 1;
  }

  function zimOpen(path, opts = {}) {
    const z = state.zim;
    const p = String(path || '').replace(/^\/+/, '');
    if (!p) return;
    z.pendingMode = opts.mode || 'push';
    z.pendingPath = p;
    showZimArticleFrame();
    const frame = $('lvZimFrame');
    if (frame) frame.src = `${BASE}/zim/${encodeRoutePath(p)}`;
    updateZimNav();
  }

  function onZimMessage(ev) {
    const d = ev && ev.data;
    if (!d || d.source !== 'ferst-zim') return;
    const frame = $('lvZimFrame');
    if (frame && ev.source && ev.source !== frame.contentWindow) return;
    const z = state.zim;
    if (d.type === 'external' && d.url) {
      let url = String(d.url);
      if (url.startsWith('//')) url = 'https:' + url;
      if (/^https?:\/\//i.test(url) || /^mailto:/i.test(url)) {
        try {
          const w = window.open(url, '_blank', 'noopener');
          if (!w) showToast('Внешняя ссылка: ' + url);
        } catch { showToast('Внешняя ссылка: ' + url); }
      }
      return;
    }
    if (d.type !== 'loaded') return;
    const path = zimPathFromMessage(d.path || '');
    if (!path) return;
    const mode = z.pendingMode;
    z.pendingMode = '';
    if (mode === 'traverse') {
      // индекс уже изменён кнопками Назад/Вперёд
    } else {
      const cur = z.idx >= 0 ? z.stack[z.idx] : '';
      if (cur !== path) {
        z.stack = z.stack.slice(0, z.idx + 1);
        z.stack.push(path);
        z.idx = z.stack.length - 1;
      }
    }
    z.current = path;
    z.currentTitle = String(d.title || '').trim() || (z.articles.find((a) => a.path === path)?.title) || '';
    updateTopTitle();
    updateZimNav();
    updateZimActiveInList();
  }

  function zimBack() {
    const z = state.zim;
    if (z.home || z.idx <= 0) return;
    z.idx--;
    const p = z.stack[z.idx];
    z.pendingMode = 'traverse';
    z.pendingPath = p;
    showZimArticleFrame();
    const frame = $('lvZimFrame');
    if (frame) frame.src = `${BASE}/zim/${encodeRoutePath(p)}`;
    updateZimNav();
  }
  function zimForward() {
    const z = state.zim;
    if (z.home || z.idx >= z.stack.length - 1) return;
    z.idx++;
    const p = z.stack[z.idx];
    z.pendingMode = 'traverse';
    z.pendingPath = p;
    showZimArticleFrame();
    const frame = $('lvZimFrame');
    if (frame) frame.src = `${BASE}/zim/${encodeRoutePath(p)}`;
    updateZimNav();
  }
  async function zimRandom() {
    try {
      const j = await api('/api/zim/random');
      if (j.article && j.article.path) zimOpen(j.article.path);
    } catch (e) { showToast(e.message || 'Не удалось выбрать статью'); }
  }

  function highlightQuery(text, q) {
    const src = String(text || '');
    const query = String(q || '').trim();
    if (!query) return esc(src);
    const lower = src.toLowerCase();
    const ql = query.toLowerCase();
    let out = '', pos = 0;
    while (true) {
      const idx = lower.indexOf(ql, pos);
      if (idx < 0) break;
      out += esc(src.slice(pos, idx)) + '<mark>' + esc(src.slice(idx, idx + ql.length)) + '</mark>';
      pos = idx + ql.length;
      if (out.length > 2000) break;
    }
    return out + esc(src.slice(pos));
  }

  function renderZimHome() {
    const box = $('lvZimStart');
    if (!box) return;
    const meta = state.info.zim || {};
    const e = state.entry;
    const title = meta.title || e.name.replace(/\.zim$/i, '');
    const cover = meta.illustrationPath
      ? `<span class="lv-cover-fallback">${svgBook}</span><img src="${esc(`${BASE}/zim/${encodeRoutePath(meta.illustrationPath)}`)}" alt="" onerror="this.remove()">`
      : svgBook;
    const metaRows = [];
    const addRow = (label, val) => { if (val) metaRows.push(`<div><span>${esc(label)}</span><b title="${esc(val)}">${esc(val)}</b></div>`); };
    addRow('Язык', meta.language ? ({ rus: 'русский', ru: 'русский', eng: 'английский', en: 'английский' }[String(meta.language).toLowerCase()] || meta.language) : '');
    addRow('Дата архива', meta.date || '');
    addRow('Издатель', meta.publisher || '');
    addRow('Автор / создатель', meta.creator || '');
    addRow('Статей', fmtNum(meta.htmlCount || 0));
    addRow('Медиафайлов', fmtNum(meta.assetCount || 0));
    addRow('Размер архива', fmtSize(meta.size || e.size));
    addRow('Файл', meta.fileName || e.name);
    box.innerHTML = `<div class="lv-home-card">
      <div class="lv-home-cover">${cover}</div>
      <div class="lv-home-body">
        <div class="lv-home-kicker">Офлайн-книга · ZIM v${esc(meta.version || '?')}</div>
        <h1>${esc(title)}</h1>
        ${meta.description ? `<p class="lv-home-desc">${esc(meta.description)}</p>` : ''}
        <div class="lv-home-actions">
          <button class="lv-home-btn primary" type="button" id="lvHomeRead">${svgOpen}<span>Читать с главной страницы</span></button>
          <button class="lv-home-btn" type="button" id="lvHomeRandom">Случайная статья</button>
        </div>
        <div class="lv-home-meta">${metaRows.join('')}</div>
      </div>
    </div>
    <section class="lv-home-section">
      <h3>Начать чтение <em>выборка статей по алфавиту</em></h3>
      <div class="lv-home-art-grid" id="lvHomeArtGrid"><div class="lv-side-empty">Загрузка списка статей…</div></div>
    </section>
    <p class="lv-home-note">ZIM-архив читается локально: статьи, изображения и стили отдаются из подключённого файла. Поиск в панели слева ищет по названиям всех статей и по проиндексированному библиотекой тексту.</p>`;
    const readBtn = $('lvHomeRead');
    if (readBtn) readBtn.addEventListener('click', () => { if (meta.mainPage) zimOpen(meta.mainPage); else zimRandom(); });
    const rnd = $('lvHomeRandom');
    if (rnd) rnd.addEventListener('click', zimRandom);
    box.querySelectorAll('.lv-home-art').forEach((b) => b.addEventListener('click', () => zimOpen(b.dataset.path || '')));
    renderZimHomeArticles();
  }

  function renderZimHomeArticles() {
    const grid = $('lvHomeArtGrid');
    if (!grid) return;
    const z = state.zim;
    if (!z.articles.length) {
      grid.innerHTML = `<div class="lv-side-empty">${z.loading ? 'Загрузка…' : 'Список статей пуст'}</div>`;
      return;
    }
    const pool = z.articles.slice(0, 80);
    const step = Math.max(1, Math.floor(pool.length / 8));
    const sample = [];
    for (let i = 0; i < 8 && i * step < pool.length; i++) sample.push(pool[i * step]);
    grid.innerHTML = sample.map((a) => `<button class="lv-home-art" type="button" data-path="${esc(a.path)}">${svgOpen}<span title="${esc(a.title)}">${esc(a.title)}</span></button>`).join('');
    grid.querySelectorAll('.lv-home-art').forEach((b) => b.addEventListener('click', () => zimOpen(b.dataset.path || '')));
  }

  function updateZimActiveInList() {
    const cur = state.zim.current;
    document.querySelectorAll('#lvToc .lv-zim-item').forEach((b) => b.classList.toggle('active', !!cur && (b.dataset.path || '') === cur));
  }

  function renderZimList() {
    const list = $('lvToc');
    if (!list) return;
    const z = state.zim;
    const label = $('lvSideLabel');
    const q = z.query;
    list.innerHTML = '';
    const frag = document.createDocumentFragment();
    if (q) {
      if (z.snippets.length) {
        const head = document.createElement('div');
        head.className = 'lv-search-head';
        head.innerHTML = `<span>Из проиндексированного текста</span><em>${z.snippets.length}</em>`;
        frag.appendChild(head);
        for (const s of z.snippets) {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'lv-toc-item lv-snippet-item' + (s.path ? '' : ' lv-disabled');
          b.innerHTML = `<b>${esc(s.title)}</b><span>${highlightQuery(s.snippet, q)}</span>`;
          if (s.path) b.addEventListener('click', () => zimOpen(s.path));
          else b.disabled = true;
          frag.appendChild(b);
        }
      }
      const head2 = document.createElement('div');
      head2.className = 'lv-search-head';
      head2.innerHTML = `<span>Названия статей</span><em>${fmtNum(z.total)}</em>`;
      frag.appendChild(head2);
    }
    if (!z.articles.length && !z.loading) {
      const empty = document.createElement('div');
      empty.className = 'lv-side-empty';
      empty.textContent = q ? `По запросу «${q}» статей не найдено.` : 'В архиве нет HTML-статей.';
      frag.appendChild(empty);
    }
    for (const a of z.articles) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'lv-toc-item lv-zim-item' + (z.current === a.path ? ' active' : '');
      b.dataset.path = a.path;
      b.title = a.title;
      b.innerHTML = `<b>${highlightQuery(a.title, q)}</b><span>${esc(a.path.split('/').slice(0, -1).join(' / ') || 'статья')}</span>`;
      b.addEventListener('click', () => zimOpen(a.path));
      frag.appendChild(b);
    }
    if (z.loading && !z.articles.length) {
      const ld = document.createElement('div');
      ld.className = 'lv-side-empty';
      ld.textContent = 'Поиск по архиву…';
      frag.appendChild(ld);
    }
    if (z.more) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'lv-load-more';
      more.textContent = z.loading ? 'Загрузка…' : `Показать ещё (${fmtNum(Math.max(0, z.total - z.articles.length))})`;
      more.disabled = z.loading;
      more.addEventListener('click', () => loadZimArticles({ reset: false }));
      frag.appendChild(more);
    }
    list.appendChild(frag);
    if (label) {
      if (q) label.textContent = `Поиск: «${q}»`;
      else label.textContent = z.loading && !z.articles.length ? 'Статьи' : `Статьи · ${fmtNum(z.total)}`;
    }
  }

  async function loadZimArticles({ reset = true } = {}) {
    const z = state.zim;
    const q = reset ? String($('lvSearch').value || '').trim() : z.query;
    if (reset) {
      z.query = q;
      z.articles = [];
      z.snippets = [];
      z.total = 0;
      z.more = false;
    }
    const offset = reset ? 0 : z.articles.length;
    const seq = ++z.seq;
    z.loading = true;
    if (reset) renderZimList(); else renderZimList();
    try {
      const j = await api(`/api/zim/articles?q=${encodeURIComponent(q)}&offset=${offset}&limit=80`);
      if (seq !== z.seq) return;
      const items = Array.isArray(j.items) ? j.items : [];
      z.articles = reset ? items : z.articles.concat(items);
      z.total = Number(j.total) || 0;
      if (reset) z.snippets = Array.isArray(j.snippets) ? j.snippets : [];
      z.more = items.length > 0 && z.articles.length < z.total;
      z.loading = false;
      renderZimList();
      if (reset && !q) renderZimHomeArticles();
    } catch (e) {
      if (seq !== z.seq) return;
      z.loading = false;
      z.more = false;
      const list = $('lvToc');
      if (list) list.innerHTML = `<div class="lv-side-empty">Не удалось загрузить статьи: ${esc(e.message || e)}</div>`;
    }
  }

  async function initZim() {
    const z = state.zim;
    $('lvReaderTools').classList.add('lv-hidden');
    $('lvViewToggle').classList.add('lv-hidden');
    $('lvZimNav').classList.remove('lv-hidden');
    $('lvDownload').classList.add('lv-hidden');
    $('lvSearch').placeholder = 'Поиск по статьям и тексту…';
    $('lvSideLabel').textContent = 'Статьи';
    if ($('lvSideFoot')) $('lvSideFoot').innerHTML = '';
    const meta = state.info.zim || {};
    if (meta.error) {
      $('lvZimNav').classList.add('lv-hidden');
      $('lvSearch')?.setAttribute('disabled', 'disabled');
      showError(meta.error, 'Не удалось открыть ZIM-архив');
      $('lvToc').innerHTML = '<div class="lv-side-empty">Архив недоступен.</div>';
      return;
    }
    renderZimHome();
    zimShowHome();
    hideLoading();
    await loadZimArticles({ reset: true });
  }

  /* ==================== События ==================== */
  function bindEvents() {
    $('lvBtnSide')?.addEventListener('click', () => {
      state.prefs.sideOpen = !state.prefs.sideOpen;
      applySideState(); applyReaderPrefs(); savePrefs();
    });
    $('lvBtnSideMobile')?.addEventListener('click', () => openMobileSide());
    $('lvSideBackdrop')?.addEventListener('click', () => closeMobileSide());

    $('lvSearch')?.addEventListener('input', () => {
      const inp = $('lvSearch');
      const q = inp ? inp.value : '';
      $('lvSearchClear')?.classList.toggle('lv-hidden', !q);
      clearTimeout(state.searchTimer);
      state.searchTimer = setTimeout(() => {
        if (state.kind === 'zim') loadZimArticles({ reset: true });
        else runDocSearch(q);
      }, state.kind === 'zim' ? 260 : 180);
    });
    $('lvSearch')?.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); $('lvSearchClear')?.click(); }
    });
    $('lvSearchClear')?.addEventListener('click', () => {
      const inp = $('lvSearch');
      if (inp) inp.value = '';
      $('lvSearchClear')?.classList.add('lv-hidden');
      clearTimeout(state.searchTimer);
      if (state.kind === 'zim') loadZimArticles({ reset: true });
      else runDocSearch('');
      inp?.focus();
    });

    $('lvFontDec')?.addEventListener('click', () => {
      state.prefs.fontSize = Math.max(13, state.prefs.fontSize - 1);
      applyReaderPrefs(); savePrefs();
    });
    $('lvFontInc')?.addEventListener('click', () => {
      state.prefs.fontSize = Math.min(24, state.prefs.fontSize + 1);
      applyReaderPrefs(); savePrefs();
    });
    $('lvThemeBtn')?.addEventListener('click', () => {
      const i = THEMES.indexOf(state.prefs.theme);
      state.prefs.theme = THEMES[(i + 1) % THEMES.length];
      applyTheme(); savePrefs();
      showToast('Тема чтения: ' + (THEME_LABELS[state.prefs.theme] || state.prefs.theme));
    });
    $('lvWidthBtn')?.addEventListener('click', () => {
      state.prefs.wide = !state.prefs.wide;
      applyReaderPrefs(); savePrefs();
    });
    document.querySelectorAll('#lvViewToggle [data-docview]').forEach((btn) => {
      btn.addEventListener('click', () => setDocView(btn.dataset.docview));
    });

    $('lvZimBack')?.addEventListener('click', zimBack);
    $('lvZimFwd')?.addEventListener('click', zimForward);
    $('lvZimHome')?.addEventListener('click', () => { zimShowHome(); });
    $('lvZimRandom')?.addEventListener('click', zimRandom);
    window.addEventListener('message', onZimMessage);
    $('lvDocScroll')?.addEventListener('scroll', onDocScroll, { passive: true });

    window.addEventListener('resize', () => {
      const wasNarrow = state.narrow;
      applySideState();
      if (wasNarrow && !state.narrow) { /* вернулись к широкому окну */ }
    });
  }

  async function boot() {
    loadPrefs();
    try { state.embedded = window.parent !== window; } catch { state.embedded = true; }
    applyTheme();
    applySideState();
    bindEvents();
    if (!VIEW_ID) { showError('Некорректная ссылка на файл библиотеки.'); return; }
    try {
      if (state.kind !== 'zim') setOnly('lvLoading');
      const info = await api('/api/info');
      state.info = info;
      state.entry = info.entry || {};
      state.kind = state.entry.kind || 'text';
      document.title = `${state.entry.name || 'Документ'} — Библиотека INFINITY-AGENT`;
      setupBookHeader();
      if (state.kind === 'zim') await initZim();
      else await initDocument();
      applySideState();
    } catch (e) {
      showError(e && e.message ? e.message : String(e), 'Не удалось открыть файл');
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})();
