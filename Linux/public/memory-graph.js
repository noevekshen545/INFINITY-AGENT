/* INFINITY-AGENT — интерактивный граф знаний для модалки «Память агента» */
(function () {
  'use strict';
  const NS = 'http://www.w3.org/2000/svg';
  const TYPE_ORDER = ['subject', 'fact', 'tag', 'session', 'summary'];
  const TYPE_META = {
    subject: { label: 'Субъекты', one: 'Субъект', color: '#4f8cff' },
    fact: { label: 'Факты', one: 'Факт', color: '#2fb36d' },
    tag: { label: 'Теги', one: 'Тег', color: '#f2a33a' },
    session: { label: 'Сессии', one: 'Сессия', color: '#a26bf5' },
    summary: { label: 'Саммари', one: 'Саммари', color: '#ff6b8b' },
  };
  const REL_LABEL = {
    has_fact: 'факт о субъекте',
    tagged: 'тег',
    in_session: 'упомянут в сессии',
    summarizes: 'саммари сессии',
    related: 'связь по теме',
  };
  const LINK_REST = { has_fact: 70, tagged: 44, in_session: 88, summarizes: 46, related: 78 };
  const LINK_SPRING = { has_fact: 0.16, tagged: 0.13, in_session: 0.05, summarizes: 0.12, related: 0.05 };

  const svgEl = (tag, attrs) => {
    const el = document.createElementNS(NS, tag);
    if (attrs) for (const [k, v] of Object.entries(attrs)) {
      if (k === 'text') el.textContent = v;
      else if (v !== undefined && v !== null) el.setAttribute(k, String(v));
    }
    return el;
  };
  const escHtml = (s) => String(s === undefined || s === null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const truncate = (s, n) => {
    const t = String(s || '').replace(/\s+/g, ' ').trim();
    return t.length > n ? t.slice(0, Math.max(1, n - 1)).trimEnd() + '…' : t;
  };
  const fmtNum = (n) => Number(n || 0).toLocaleString('ru-RU');
  const normText = (s) => String(s || '').toLowerCase().replace(/ё/g, 'е');
  const fmtDate = (ts) => {
    if (!ts) return '';
    try {
      return new Date(Number(ts)).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    } catch { return ''; }
  };
  function hashStr(s) {
    let h = 2166136261;
    const t = String(s || '');
    for (let i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
  }
  function mulberry32(a) {
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  class MemoryGraphView {
    constructor(opts = {}) {
      this.root = opts.root || document.querySelector('#memoryGraph');
      this.onBack = opts.onBack || (() => {});
      this.onRefresh = opts.onRefresh || (() => {});
      this.onTurnsChange = opts.onTurnsChange || (() => {});
      if (!this.root) throw new Error('MemoryGraphView: root не найден');
      const q = (s) => this.root.querySelector(s);
      this.canvas = q('#mgCanvas');
      this.svg = q('#mgSvg');
      this.side = q('#mgSide');
      this.legend = q('#mgLegend');
      this.statsEl = q('#mgStats');
      this.chips = q('#mgChips');
      this.loadingEl = q('#mgLoading');
      this.loadingText = q('#mgLoadingText');
      this.emptyEl = q('#mgEmpty');
      this.searchInput = q('#mgSearch');
      this.searchInfo = q('#mgSearchInfo');
      this.turnsCb = q('#mgTurns');
      this.W = 1000; this.H = 640;
      this.graph = null;
      this.nodeById = new Map();
      this.nodes = [];
      this.links = [];
      this.linkList = [];
      this.nodeEls = new Map();
      this.linkEls = new Map();
      this.adjacency = new Map();
      this.visibleTypes = new Set(TYPE_ORDER);
      this.posCache = new Map();
      this.selectedId = '';
      this.searchQuery = '';
      this.turns = false;
      this.typeCounts = {};
      this.view = { x: 0, y: 0, k: 1 };
      this._pan = null;
      this._drag = null;
      this._raf = 0;
      this._resizeTimer = 0;
      this._renderLegend();
      this._renderDefaultSide();
      this._bind();
    }

    _bind() {
      const q = (id) => this.root.querySelector(id);
      q('#mgBack')?.addEventListener('click', () => this.onBack());
      q('#mgRefresh')?.addEventListener('click', () => this.onRefresh());
      q('#mgExport')?.addEventListener('click', () => this.exportSvg());
      this.turnsCb?.addEventListener('change', () => {
        this.turns = !!this.turnsCb.checked;
        this.onTurnsChange(this.turns);
      });
      this.searchInput?.addEventListener('input', () => this.setSearch(this.searchInput.value));
      q('#mgZoomIn')?.addEventListener('click', () => this.zoomBy(1.25));
      q('#mgZoomOut')?.addEventListener('click', () => this.zoomBy(0.8));
      q('#mgFit')?.addEventListener('click', () => this.fit());

      this.svg.addEventListener('pointerdown', (e) => this._onPointerDown(e));
      this.svg.addEventListener('pointermove', (e) => this._onPointerMove(e));
      this.svg.addEventListener('pointerup', (e) => this._onPointerUp(e));
      this.svg.addEventListener('pointercancel', (e) => this._onPointerUp(e));
      this.svg.addEventListener('wheel', (e) => this._onWheel(e), { passive: false });

      const onResize = () => {
        clearTimeout(this._resizeTimer);
        this._resizeTimer = setTimeout(() => {
          const w = this.canvas.clientWidth || this.canvas.getBoundingClientRect().width;
          const h = this.canvas.clientHeight || this.canvas.getBoundingClientRect().height;
          if (w > 40 && h > 40 && this.nodes.length) this.fit();
        }, 120);
      };
      if (typeof ResizeObserver !== 'undefined') {
        this._resizeObserver = new ResizeObserver(onResize);
        this._resizeObserver.observe(this.canvas);
      }
      window.addEventListener('resize', onResize);
      this._onWindowResize = onResize;
    }

    _renderLegend() {
      if (!this.legend) return;
      this.legend.innerHTML = TYPE_ORDER.map((t) => `<span class="mg-lg"><i style="background:${TYPE_META[t].color}"></i>${escHtml(TYPE_META[t].label)}</span>`).join('');
    }

    showLoading(text) {
      if (this.loadingText) this.loadingText.textContent = text || 'Строим граф знаний…';
      this.loadingEl?.classList.remove('hidden');
      this.emptyEl?.classList.add('hidden');
    }

    setError(message) {
      this.loadingEl?.classList.add('hidden');
      if (this.emptyEl) {
        this.emptyEl.innerHTML = `<b>Не удалось построить граф</b><span>${escHtml(message || 'ошибка')}</span>`;
        this.emptyEl.classList.remove('hidden');
      }
    }

    setTurnsChecked(on) {
      this.turns = !!on;
      if (this.turnsCb) this.turnsCb.checked = !!on;
    }

    setData(graph, opts = {}) {
      this.graph = graph && typeof graph === 'object' ? graph : { nodes: [], links: [], stats: {} };
      if (!Array.isArray(this.graph.nodes)) this.graph.nodes = [];
      if (!Array.isArray(this.graph.links)) this.graph.links = [];
      if (opts.turns !== undefined) this.setTurnsChecked(!!opts.turns);
      this.loadingEl?.classList.add('hidden');
      this.emptyEl?.classList.add('hidden');
      this.nodeById = new Map(this.graph.nodes.map((n) => [n.id, n]));
      this.typeCounts = {};
      for (const n of this.graph.nodes) this.typeCounts[n.type] = (this.typeCounts[n.type] || 0) + 1;
      // Оставляем выбранным только существующий узел того же типа
      if (this.selectedId) {
        const sel = this.nodeById.get(this.selectedId);
        if (!sel || !this.visibleTypes.has(sel.type)) this.selectedId = '';
      }
      this._renderChips();
      const alive = new Set(this.graph.nodes.map((n) => n.id));
      for (const id of [...this.posCache.keys()]) if (!alive.has(id)) this.posCache.delete(id);
      this._applyVisible();
    }

    _renderChips() {
      if (!this.chips) return;
      this.chips.innerHTML = '';
      for (const t of TYPE_ORDER) {
        const count = this.typeCounts[t] || 0;
        if (!count) continue; // типы без узлов не показываем
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'mg-chip' + (this.visibleTypes.has(t) ? ' active' : '');
        b.dataset.type = t;
        b.setAttribute('aria-pressed', this.visibleTypes.has(t) ? 'true' : 'false');
        b.title = `Показать/скрыть: ${TYPE_META[t].label}`;
        b.innerHTML = `<i style="background:${TYPE_META[t].color}"></i><span>${escHtml(TYPE_META[t].label)}</span><em>${fmtNum(count)}</em>`;
        b.addEventListener('click', () => {
          if (this.visibleTypes.has(t)) {
            if (this.visibleTypes.size <= 1) return;
            this.visibleTypes.delete(t);
          } else this.visibleTypes.add(t);
          b.classList.toggle('active', this.visibleTypes.has(t));
          b.setAttribute('aria-pressed', this.visibleTypes.has(t) ? 'true' : 'false');
          this._applyVisible();
        });
        this.chips.appendChild(b);
      }
    }

    _radius(node, degree) {
      const d = Math.max(0, Number(degree) || 0);
      const deg = Math.max(1, d);
      switch (node.type) {
        case 'subject': return Math.min(24, 9.5 + Math.sqrt(deg) * 2.3);
        case 'fact': {
          const conf = Number.isFinite(Number(node.confidence)) ? Number(node.confidence) : 0.7;
          return 5.6 + Math.max(0, Math.min(1, conf - 0.4)) * 2.1;
        }
        case 'tag': return Math.min(12, 4 + Math.sqrt(deg) * 2.35);
        case 'session': return Math.min(16, 8 + Math.sqrt(Math.max(1, (Number(node.factCount) || 0) + (Number(node.summaryCount) || 0))) * 1.7);
        case 'summary': return (node.level === 'topic' ? 9.2 : node.level === 'session' ? 8.4 : 5.6) + Math.min(3, Math.sqrt(deg));
        default: return 6;
      }
    }

    _applyVisible() {
      if (!this.graph) return;
      if (!this.graph.nodes.length) {
        this.nodes = []; this.linkList = []; this.links = [];
        this.svg.innerHTML = '';
        this.nodeById = new Map();
        this.loadingEl?.classList.add('hidden');
        if (this.statsEl) this.statsEl.innerHTML = '';
        if (this.emptyEl) {
          this.emptyEl.innerHTML = '<b>Граф пока пуст</b><span>В памяти нет активных фактов и саммари. Они появятся после первых диалогов, авторефлексии или вызова memory_update.</span>';
          this.emptyEl.classList.remove('hidden');
        }
        this._renderDefaultSide();
        return;
      }
      const visible = this.graph.nodes.filter((n) => this.visibleTypes.has(n.type));
      if (!visible.length) {
        this.nodes = []; this.linkList = []; this.links = [];
        this.svg.innerHTML = '';
        this.nodeById = new Map();
        this.setError('Все типы узлов скрыты — включи хотя бы один фильтр.');
        return;
      }
      const idSet = new Set(visible.map((n) => n.id));
      const degree = new Map();
      const rawLinks = [];
      for (const l of this.graph.links) {
        if (!idSet.has(l.source) || !idSet.has(l.target)) continue;
        rawLinks.push({ source: l.source, target: l.target, type: l.type });
        degree.set(l.source, (degree.get(l.source) || 0) + 1);
        degree.set(l.target, (degree.get(l.target) || 0) + 1);
      }
      const nodes = visible.map((n) => {
        const deg = degree.get(n.id) || 0;
        return { ...n, degree: deg, r: this._radius(n, deg), x: 0, y: 0, _links: [] };
      });
      const byId = new Map(nodes.map((n) => [n.id, n]));
      const links = [];
      for (const l of rawLinks) {
        const s = byId.get(l.source), t = byId.get(l.target);
        if (!s || !t) continue;
        const link = { source: s.id, target: t.id, type: l.type, _s: s, _t: t };
        s._links.push(link); t._links.push(link);
        links.push(link);
      }
      this.nodes = nodes;
      this.linkList = links;
      this.nodeById = byId;
      this.adjacency = new Map();
      for (const l of links) {
        if (!this.adjacency.has(l._s.id)) this.adjacency.set(l._s.id, []);
        if (!this.adjacency.has(l._t.id)) this.adjacency.set(l._t.id, []);
        this.adjacency.get(l._s.id).push({ id: l._t.id, type: l.type, dir: 'out' });
        this.adjacency.get(l._t.id).push({ id: l._s.id, type: l.type, dir: 'in' });
      }
      for (const n of nodes) {
        n._hay = normText(`${n.label || ''} ${n.value || ''} ${n.description || ''} ${n.subject || ''} ${(n.tags || []).join(' ')} ${n.sessionId || ''}`);
      }
      this._layout(nodes, links);
      for (const n of nodes) this.posCache.set(n.id, { x: n.x, y: n.y });
      this._renderSvg(nodes, links);
      this._renderStats();
      this._updateSelectionClasses();
      if (this.selectedId) this._renderSideNode(this.nodeById.get(this.selectedId));
      else this._renderDefaultSide();
      this._applySearchClasses();
      requestAnimationFrame(() => {
        if (!this.nodes.length) return;
        this.W = Math.max(320, Math.round(this.canvas.clientWidth || this.W));
        this.H = Math.max(260, Math.round(this.canvas.clientHeight || this.H));
        this.svg.setAttribute('viewBox', `0 0 ${this.W} ${this.H}`);
        this.fit();
      });
    }

    _layout(nodes, links) {
      const rnd = mulberry32((0x9e3779b9 ^ (nodes.length * 2654435761)) >>> 0);
      const byId = new Map(nodes.map((n) => [n.id, n]));
      const subjects = nodes.filter((n) => n.type === 'subject').sort((a, b) => (b.factsCount || b.degree) - (a.factsCount || a.degree));
      const subjAngle = new Map();
      subjects.forEach((n, i) => {
        const ang = (i / Math.max(1, subjects.length)) * Math.PI * 2 - Math.PI / 2 + (rnd() - 0.5) * 0.18;
        subjAngle.set(n.id, ang);
        const cached = this.posCache.get(n.id);
        if (cached) {
          n.x = cached.x; n.y = cached.y;
        } else {
          const ring = Math.min(subjects.length, 22);
          const rx = Math.min(246, 120 + ring * 5.6), ry = Math.min(140, 70 + ring * 3.1);
          n.x = Math.cos(ang) * rx + (rnd() - 0.5) * 14;
          n.y = Math.sin(ang) * ry + (rnd() - 0.5) * 10;
        }
        n._ax = n.x; n._ay = n.y; // якорь субъекта — сохраняет кластерную структуру
      });
      const factSubject = new Map();
      for (const l of links) if (l.type === 'has_fact') factSubject.set(l._t.id, l._s.id);
      // Факты — вокруг своих субъектов
      for (const n of nodes) {
        if (n.type !== 'fact') continue;
        const cached = this.posCache.get(n.id);
        if (cached) { n.x = cached.x; n.y = cached.y; continue; }
        const sid = factSubject.get(n.id);
        const ang = subjAngle.get(sid);
        if (ang !== undefined) {
          const rr = 64 + rnd() * 42;
          const a2 = ang + (rnd() - 0.5) * 1.15;
          n.x = Math.cos(a2) * rr * 1.35;
          n.y = Math.sin(a2) * rr * 0.95;
        } else {
          const a2 = rnd() * Math.PI * 2, rr = 70 + rnd() * 170;
          n.x = Math.cos(a2) * rr * 1.25; n.y = Math.sin(a2) * rr * 0.85;
        }
      }
      // Теги — около среднего своих фактов
      for (const n of nodes) {
        if (n.type !== 'tag') continue;
        const cached = this.posCache.get(n.id);
        if (cached) { n.x = cached.x; n.y = cached.y; continue; }
        const adj = (this.adjacency.get(n.id) || []).map((a) => byId.get(a.id)).filter(Boolean);
        if (adj.length) {
          let ax = 0, ay = 0;
          for (const f of adj) { ax += f.x; ay += f.y; }
          ax /= adj.length; ay /= adj.length;
          n.x = ax + (rnd() - 0.5) * 34;
          n.y = ay + (rnd() - 0.5) * 30;
        } else {
          const a2 = rnd() * Math.PI * 2, rr = 90 + rnd() * 180;
          n.x = Math.cos(a2) * rr * 1.2; n.y = Math.sin(a2) * rr * 0.8;
        }
      }
      // Сессии — внешнее кольцо (с якорем, чтобы не разлетались)
      for (const n of nodes) {
        if (n.type !== 'session') continue;
        const cached = this.posCache.get(n.id);
        if (cached) { n.x = cached.x; n.y = cached.y; }
        else {
          const a2 = (hashStr(n.id) % 628) / 100;
          n.x = Math.cos(a2) * 292 * 1.08;
          n.y = Math.sin(a2) * 142 * 0.9;
        }
        n._ax = Math.cos((hashStr(n.id) % 628) / 100) * 292 * 1.08;
        n._ay = Math.sin((hashStr(n.id) % 628) / 100) * 142 * 0.9;
      }
      // Саммари — около сессии/субъекта или по хешу
      for (const n of nodes) {
        if (n.type !== 'summary') continue;
        const cached = this.posCache.get(n.id);
        if (cached) { n.x = cached.x; n.y = cached.y; continue; }
        const adj = (this.adjacency.get(n.id) || []).map((a) => byId.get(a.id)).filter((x) => x && x.type !== 'summary');
        if (adj.length && adj[0].type === 'session') {
          n.x = adj[0].x + (rnd() - 0.5) * 28;
          n.y = adj[0].y + (rnd() - 0.5) * 22;
        } else if (adj.length) {
          n.x = adj[0].x + (rnd() - 0.5) * 36;
          n.y = adj[0].y + (rnd() - 0.5) * 30;
        } else {
          const a2 = (hashStr(n.id) % 628) / 100;
          const rr = 120 + rnd() * 110;
          n.x = Math.cos(a2) * rr * 1.18; n.y = Math.sin(a2) * rr * 0.82;
        }
      }
      // Любые оставшиеся
      for (const n of nodes) {
        if (Number.isFinite(n.x) && Number.isFinite(n.y) && (n.x !== 0 || n.y !== 0)) continue;
        const cached = this.posCache.get(n.id);
        if (cached) { n.x = cached.x; n.y = cached.y; continue; }
        const a2 = rnd() * Math.PI * 2, rr = 60 + rnd() * 240;
        n.x = Math.cos(a2) * rr; n.y = Math.sin(a2) * rr * 0.72;
      }

      const n = nodes.length;
      const iterations = n > 420 ? 165 : n > 280 ? 210 : n > 150 ? 235 : 255;
      const llist = links.map((l) => ({ s: l._s, t: l._t, rest: LINK_REST[l.type] || 62, k: LINK_SPRING[l.type] || 0.08 }));
      const moveW = (node) => node.type === 'subject' ? 0.24 : node.type === 'session' ? 0.6 : 1;
      for (let it = 0; it < iterations; it++) {
        const alpha = 1 - (it / iterations) * 0.94;
        // Отталкивание и коллизии
        for (let i = 0; i < n; i++) {
          const a = nodes[i];
          for (let j = i + 1; j < n; j++) {
            const b = nodes[j];
            let dx = b.x - a.x, dy = b.y - a.y;
            let d2 = dx * dx + dy * dy;
            if (d2 > 600 * 600) continue;
            if (d2 < 0.02) { dx = (rnd() - 0.5) * 2; dy = (rnd() - 0.5) * 2; d2 = 0.02; }
            const d = Math.sqrt(d2);
            const minD = a.r + b.r + 7;
            let push = 0;
            if (d < minD) push = (minD - d) * 0.6;
            const rep = ((a.r + b.r + 6) * 42 * alpha) / (d2 + 50);
            push += Math.min(2.8, rep);
            if (push <= 0) continue;
            const ux = dx / d, uy = dy / d;
            const wa = moveW(a), wb = moveW(b);
            a.x -= ux * push * wa; a.y -= uy * push * wa;
            b.x += ux * push * wb; b.y += uy * push * wb;
          }
        }
        // Пружины связей
        for (const l of llist) {
          const a = l.s, b = l.t;
          const dx = b.x - a.x, dy = b.y - a.y;
          const d = Math.sqrt(dx * dx + dy * dy) || 0.01;
          const delta = ((d - l.rest) / d) * l.k * alpha;
          const wa = moveW(a), wb = moveW(b);
          a.x += dx * delta * 0.5 * wa; a.y += dy * delta * 0.5 * wa;
          b.x -= dx * delta * 0.5 * wb; b.y -= dy * delta * 0.5 * wb;
        }
        // Якоря субъектов/сессий и мягкая гравитация остальных
        for (const a of nodes) {
          if (a.type === 'subject' && Number.isFinite(a._ax)) {
            const k = 0.013 * alpha;
            a.x += (a._ax - a.x) * k; a.y += (a._ay - a.y) * k;
          } else if (a.type === 'session' && Number.isFinite(a._ax)) {
            const k = 0.0075 * alpha;
            a.x += (a._ax - a.x) * k; a.y += (a._ay - a.y) * k;
          } else {
            const g = a.type === 'summary' ? 0.011 : a.type === 'tag' ? 0.006 : 0.0032;
            a.x -= a.x * g * alpha; a.y -= a.y * g * alpha;
          }
          if (a.x > 900) a.x = 900; else if (a.x < -900) a.x = -900;
          if (a.y > 600) a.y = 600; else if (a.y < -600) a.y = -600;
        }
      }
      let cx = 0, cy = 0;
      for (const a of nodes) { cx += (a._ax ?? a.x); cy += (a._ay ?? a.y); }
      cx /= Math.max(1, n); cy /= Math.max(1, n);
      for (const a of nodes) { a.x -= cx; a.y -= cy; }
    }

    _labelClass(type) {
      if (type === 'subject') return 'mg-label-main';
      if (type === 'session') return 'mg-label-minor mg-label-session';
      if (type === 'tag') return 'mg-label-minor mg-label-tag';
      if (type === 'summary') return 'mg-label-minor mg-label-summary';
      return 'mg-label-minor mg-label-fact';
    }
    _labelText(node) {
      if (node.type === 'subject') return truncate(node.label, 24);
      if (node.type === 'session') return truncate(node.label, 20);
      if (node.type === 'summary') return truncate(node.label, 22);
      if (node.type === 'tag') return '#' + truncate(node.label, 14);
      return truncate(node.label, 20);
    }

    _renderSvg(nodes, links) {
      this.svg.innerHTML = '';
      this.nodeEls = new Map();
      this.linkEls = new Map();
      const defs = svgEl('defs');
      const vp = svgEl('g', { class: 'mg-viewport' });
      const edgeG = svgEl('g', { class: 'mg-edges' });
      const nodeG = svgEl('g', { class: 'mg-nodes' });
      this.viewport = vp;
      for (const l of links) {
        const line = svgEl('line', {
          class: `mg-link mg-link-${l.type}`,
          x1: l._s.x.toFixed(1), y1: l._s.y.toFixed(1), x2: l._t.x.toFixed(1), y2: l._t.y.toFixed(1),
        });
        edgeG.appendChild(line);
        this.linkEls.set(l, line);
      }
      for (const n of nodes) {
        const g = svgEl('g', {
          class: `mg-node mg-type-${n.type} mg-node-${n.type}`,
          transform: `translate(${n.x.toFixed(1)},${n.y.toFixed(1)})`,
          'data-id': n.id,
        });
        const title = svgEl('title');
        title.textContent = `${TYPE_META[n.type]?.one || n.type}: ${n.label}`;
        g.appendChild(title);
        g.appendChild(svgEl('circle', { class: 'mg-halo', r: (n.r + 6).toFixed(1) }));
        g.appendChild(svgEl('circle', { class: 'mg-dot', r: n.r.toFixed(1) }));
        g.appendChild(svgEl('circle', { class: 'mg-shine', cx: (-n.r * 0.28).toFixed(1), cy: (-n.r * 0.32).toFixed(1), r: Math.max(1.2, n.r * 0.22).toFixed(1) }));
        const label = svgEl('text', {
          class: `mg-label ${this._labelClass(n.type)}`,
          x: (n.r + 5).toFixed(1), y: '1', dy: '0.32em',
          text: this._labelText(n),
        });
        g.appendChild(label);
        g.addEventListener('pointerdown', (e) => this._onNodePointerDown(e, n));
        nodeG.appendChild(g);
        this.nodeEls.set(n.id, g);
      }
      vp.appendChild(edgeG);
      vp.appendChild(nodeG);
      this.svg.appendChild(defs);
      this.svg.appendChild(vp);
    }

    _renderStats() {
      if (!this.statsEl) return;
      const s = this.graph?.stats || {};
      const parts = [
        `<span><b>${fmtNum(this.nodes.length)}</b> узлов</span>`,
        `<span><b>${fmtNum(this.linkList.length)}</b> связей</span>`,
        `<span class="mg-st-sep"></span>`,
        `<span class="mg-st-subject"><i></i>${fmtNum(this.typeCounts.subject || 0)} субъектов</span>`,
        `<span class="mg-st-fact"><i></i>${fmtNum(this.typeCounts.fact || 0)} фактов</span>`,
        `<span class="mg-st-tag"><i></i>${fmtNum(this.typeCounts.tag || 0)} тегов</span>`,
        `<span class="mg-st-summary"><i></i>${fmtNum(this.typeCounts.summary || 0)} саммари</span>`,
      ];
      if (s.turnsAvailable) parts.push(`<span class="mg-st-turns">ходов в памяти: ${fmtNum(s.turnsAvailable)}${this.turns ? ' · включены' : ''}</span>`);
      this.statsEl.innerHTML = parts.join('');
    }

    _renderDefaultSide() {
      if (!this.side) return;
      const g = this.graph;
      if (!g || !this.nodes.length) {
        this.side.innerHTML = `<div class="mg-side-empty"><b>Граф знаний</b><span>Активные факты, субъекты, теги, сессии и саммари собираются в интерактивную карту памяти.</span></div>`;
        return;
      }
      const counts = this.typeCounts;
      const topSubjects = this.nodes.filter((n) => n.type === 'subject').sort((a, b) => (b.factsCount || b.degree) - (a.factsCount || a.degree)).slice(0, 6);
      const list = topSubjects.map((n) => {
        const label = n.label || n.id;
        return `<button type="button" class="mg-link-item" data-node="${escHtml(n.id)}"><i style="background:${TYPE_META.subject.color}"></i><span title="${escHtml(label)}">${escHtml(label)}</span><em>${fmtNum(n.factsCount || n.degree)}</em></button>`;
      }).join('');
      this.side.innerHTML = `<div class="mg-side-head"><div class="mg-side-kicker">Обзор графа</div><b>${fmtNum(this.nodes.length)} узлов · ${fmtNum(this.linkList.length)} связей</b></div>
        <p class="mg-side-text">Нажми на узел, чтобы увидеть его факты и связи. Колесо мыши — масштаб, перетаскивание фона — панорама, перетаскивание узла — его перемещение.</p>
        <div class="mg-side-block">
          <div class="mg-side-label">Типы узлов</div>
          ${TYPE_ORDER.filter((t) => counts[t]).map((t) => `<div class="mg-side-row"><i style="background:${TYPE_META[t].color}"></i><span>${escHtml(TYPE_META[t].label)}</span><b>${fmtNum(counts[t])}</b></div>`).join('')}
        </div>
        ${topSubjects.length ? `<div class="mg-side-block"><div class="mg-side-label">Крупнейшие субъекты</div><div class="mg-side-list">${list}</div></div>` : ''}
        <div class="mg-side-tip">Подсказка: включи «Ходы» в панели сверху, чтобы добавить на граф саммари отдельных ходов диалога.</div>`;
      this.side.querySelectorAll('[data-node]').forEach((b) => b.addEventListener('click', () => {
        this.selectNode(b.dataset.node, { center: true });
      }));
    }

    _renderSideNode(node) {
      if (!this.side || !node) return;
      const meta = TYPE_META[node.type] || { one: 'Узел', color: '#888' };
      let kicker = meta.one;
      if (node.type === 'fact' && node.subject) kicker = `Факт · ${node.subject}`;
      if (node.type === 'summary') kicker = `Саммари · ${node.level === 'topic' ? 'тема' : node.level === 'session' ? 'сессия' : 'ход'}`;
      if (node.type === 'session') kicker = 'Сессия';
      const title = node.type === 'tag' ? `#${node.label}` : (node.label || node.id);
      const desc = node.type === 'fact' ? node.value : (node.type === 'summary' ? (node.content || node.value) : (node.description || ''));
      const blocks = [];
      if (desc) blocks.push(`<div class="mg-side-value">${escHtml(desc)}</div>`);
      // Метаданные
      const metaRows = [];
      if (node.type === 'fact') {
        if (node.attribute) metaRows.push(['Атрибут', node.attribute]);
        if (Number.isFinite(Number(node.confidence))) metaRows.push(['Уверенность', Math.round(Number(node.confidence) * 100) + '%']);
        if (node.updatedAt) metaRows.push(['Обновлён', fmtDate(node.updatedAt)]);
        if (node.source) metaRows.push(['Источник', node.source]);
      } else if (node.type === 'subject') {
        metaRows.push(['Фактов', fmtNum(node.factsCount || node.degree)]);
      } else if (node.type === 'tag') {
        metaRows.push(['Связей', fmtNum(node.degree)]);
      } else if (node.type === 'session') {
        metaRows.push(['ID сессии', node.sessionId || '']);
        if (node.factCount) metaRows.push(['Фактов', fmtNum(node.factCount)]);
        if (node.summaryCount) metaRows.push(['Саммари', fmtNum(node.summaryCount)]);
      } else if (node.type === 'summary') {
        if (node.updatedAt) metaRows.push(['Обновлено', fmtDate(node.updatedAt)]);
        if (node.eventFrom || node.eventTo) metaRows.push(['События', `#${node.eventFrom || '?'}–#${node.eventTo || '?'}`]);
        if (node.sessionId) metaRows.push(['Сессия', node.sessionId]);
      }
      if (metaRows.length) {
        blocks.push(`<div class="mg-side-block"><div class="mg-side-label">Сведения</div>${metaRows.map(([k, v]) => `<div class="mg-side-meta"><span>${escHtml(k)}</span><b title="${escHtml(v)}">${escHtml(v)}</b></div>`).join('')}</div>`);
      }
      if (node.type === 'fact' && Array.isArray(node.tags) && node.tags.length) {
        blocks.push(`<div class="mg-side-block"><div class="mg-side-label">Теги</div><div class="mg-tag-list">${node.tags.map((t) => `<button type="button" class="mg-tag" data-goto="tag:${escHtml(t.toLowerCase().replace(/ё/g, 'е'))}">#${escHtml(t)}</button>`).join('')}</div></div>`);
      }
      // Связи
      const conns = (this.adjacency.get(node.id) || []).slice().sort((a, b) => a.type.localeCompare(b.type));
      const seen = new Set();
      const rows = [];
      for (const c of conns) {
        const other = this.nodeById.get(c.id);
        if (!other) continue;
        const key = `${c.id}|${c.type}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const om = TYPE_META[other.type] || { color: '#888' };
        const label = other.type === 'tag' ? `#${other.label}` : (other.label || other.id);
        rows.push(`<button type="button" class="mg-link-item" data-goto="${escHtml(other.id)}" title="${escHtml(label)} · ${escHtml(REL_LABEL[c.type] || c.type)}"><i style="background:${om.color}"></i><span>${escHtml(label)}</span><em>${escHtml(REL_LABEL[c.type] || c.type)}</em></button>`);
      }
      if (rows.length) blocks.push(`<div class="mg-side-block"><div class="mg-side-label">Связи · ${fmtNum(rows.length)}</div><div class="mg-side-list">${rows.slice(0, 40).join('')}${rows.length > 40 ? `<div class="mg-side-more">и ещё ${fmtNum(rows.length - 40)}…</div>` : ''}</div></div>`);
      this.side.innerHTML = `<div class="mg-side-head">
          <div class="mg-side-kicker"><i style="background:${meta.color}"></i>${escHtml(kicker)}</div>
          <div class="mg-side-title-row"><b title="${escHtml(title)}">${escHtml(title)}</b><button type="button" class="mg-side-close" id="mgSideClear" title="Снять выделение" aria-label="Снять выделение">×</button></div>
        </div>
        ${blocks.join('')}`;
      this.side.querySelector('#mgSideClear')?.addEventListener('click', () => this.selectNode(''));
      this.side.querySelectorAll('[data-goto]').forEach((b) => b.addEventListener('click', () => {
        const id = b.dataset.goto;
        if (this.nodeById.has(id)) this.selectNode(id, { center: true });
      }));
    }

    _updateSelectionClasses() {
      const sel = this.selectedId;
      this.svg.classList.toggle('mg-has-selection', !!sel);
      const neighbors = new Set();
      if (sel) {
        for (const c of (this.adjacency.get(sel) || [])) neighbors.add(c.id);
      }
      for (const [id, el] of this.nodeEls) {
        el.classList.toggle('selected', id === sel);
        el.classList.toggle('mg-neighbor', !!sel && neighbors.has(id));
      }
      for (const [link, line] of this.linkEls) {
        const hot = !!sel && (link._s.id === sel || link._t.id === sel);
        line.classList.toggle('mg-hot', hot);
        line.classList.toggle('mg-link-tag', link.type === 'tagged');
      }
    }

    selectNode(id, opts = {}) {
      id = id && this.nodeById.has(id) ? id : '';
      this.selectedId = id;
      this._updateSelectionClasses();
      if (id) {
        const node = this.nodeById.get(id);
        this._renderSideNode(node);
        if (opts.center) this._centerOn(node);
      } else {
        this._renderDefaultSide();
      }
    }

    _centerOn(node) {
      const targetK = Math.max(this.view.k, 1.05);
      this.view.k = targetK;
      this.view.x = this.W / 2 - node.x * targetK;
      this.view.y = this.H / 2 - node.y * targetK;
      this._applyTransform();
    }

    setSearch(raw) {
      this.searchQuery = String(raw || '').trim();
      this._applySearchClasses();
    }

    _applySearchClasses() {
      const q = normText(this.searchQuery);
      const terms = q.split(/\s+/).filter(Boolean);
      let count = 0;
      if (!terms.length) {
        for (const el of this.nodeEls.values()) { el.classList.remove('mg-match', 'mg-dim'); }
        this.svg.classList.remove('mg-has-search');
        if (this.searchInfo) this.searchInfo.textContent = '';
        return;
      }
      for (const [id, el] of this.nodeEls) {
        const n = this.nodeById.get(id);
        const hay = n ? (n._hay || normText(`${n.label || ''} ${n.value || ''} ${n.description || ''}`)) : '';
        const match = terms.every((t) => hay.includes(t));
        el.classList.toggle('mg-match', match);
        el.classList.toggle('mg-dim', !match);
        if (match) count++;
      }
      this.svg.classList.add('mg-has-search');
      if (this.searchInfo) this.searchInfo.textContent = count ? `Найдено: ${count}` : 'Нет совпадений';
    }

    _updateStats() { this._renderStats(); }

    /* ── Вид / масштаб ── */
    _applyTransform() {
      if (this.viewport) this.viewport.setAttribute('transform', `translate(${this.view.x.toFixed(2)},${this.view.y.toFixed(2)}) scale(${this.view.k.toFixed(4)})`);
      this.svg.classList.toggle('mg-zoom-mid', this.view.k >= 1.12);
      this.svg.classList.toggle('mg-zoom-high', this.view.k >= 1.55);
    }

    fit() {
      if (!this.nodes.length) return;
      const w = Math.max(260, this.W || 1000);
      const h = Math.max(200, this.H || 640);
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const n of this.nodes) {
        minX = Math.min(minX, n.x - n.r); maxX = Math.max(maxX, n.x + n.r);
        minY = Math.min(minY, n.y - n.r); maxY = Math.max(maxY, n.y + n.r);
      }
      if (!Number.isFinite(minX)) return;
      const bw = Math.max(40, maxX - minX), bh = Math.max(40, maxY - minY);
      const padX = Math.min(72, w * 0.1), padY = Math.min(42, h * 0.085);
      let k = Math.min((w - padX * 2) / bw, (h - padY * 2) / bh);
      k = Math.max(0.22, Math.min(1.45, k));
      this.view.k = k;
      this.view.x = w / 2 - k * (minX + maxX) / 2;
      this.view.y = h / 2 - k * (minY + maxY) / 2;
      this._applyTransform();
    }

    zoomBy(factor, cx, cy) {
      const k = Math.max(0.2, Math.min(4, this.view.k * factor));
      const px = cx === undefined ? this.W / 2 : cx;
      const py = cy === undefined ? this.H / 2 : cy;
      const wx = (px - this.view.x) / this.view.k;
      const wy = (py - this.view.y) / this.view.k;
      this.view.k = k;
      this.view.x = px - wx * k;
      this.view.y = py - wy * k;
      this._applyTransform();
    }

    _svgPoint(e) {
      const rect = this.svg.getBoundingClientRect();
      if (!rect.width || !rect.height) return { x: 0, y: 0 };
      return {
        x: ((e.clientX - rect.left) / rect.width) * this.W,
        y: ((e.clientY - rect.top) / rect.height) * this.H,
      };
    }

    _onWheel(e) {
      e.preventDefault();
      const p = this._svgPoint(e);
      const factor = e.deltaY < 0 ? 1.12 : 0.89;
      this.zoomBy(factor, p.x, p.y);
    }

    _onPointerDown(e) {
      if (e.button !== undefined && e.button !== 0) return;
      if (e.target && e.target.closest && e.target.closest('.mg-node')) return;
      this._pan = { sx: e.clientX, sy: e.clientY, vx: this.view.x, vy: this.view.y, moved: false };
      try { this.svg.setPointerCapture(e.pointerId); } catch { /* */ }
      this.canvas.classList.add('mg-panning');
    }

    _onNodePointerDown(e, node) {
      if (e.button !== undefined && e.button !== 0) return;
      e.stopPropagation();
      e.preventDefault();
      this.selectNode(node.id);
      if (!node) return;
      const start = { x: node.x, y: node.y };
      this._drag = { node, sx: e.clientX, sy: e.clientY, nx: start.x, ny: start.y, moved: false, pointerId: e.pointerId };
      try { this.svg.setPointerCapture(e.pointerId); } catch { /* */ }
      this.canvas.classList.add('mg-dragging');
    }

    _onPointerMove(e) {
      if (this._drag) {
        const d = this._drag;
        const dx = (e.clientX - d.sx) / this.view.k;
        const dy = (e.clientY - d.sy) / this.view.k;
        if (Math.abs(e.clientX - d.sx) > 2 || Math.abs(e.clientY - d.sy) > 2) d.moved = true;
        d.node.x = d.nx + dx;
        d.node.y = d.ny + dy;
        this._moveNodeDom(d.node);
        return;
      }
      if (this._pan) {
        const p = this._pan;
        const dx = e.clientX - p.sx, dy = e.clientY - p.sy;
        if (Math.abs(dx) > 2 || Math.abs(dy) > 2) p.moved = true;
        const rect = this.svg.getBoundingClientRect();
        const kx = rect.width ? this.W / rect.width : 1;
        const ky = rect.height ? this.H / rect.height : 1;
        this.view.x = p.vx + dx * kx;
        this.view.y = p.vy + dy * ky;
        this._applyTransform();
      }
    }

    _onPointerUp(e) {
      if (this._drag) {
        const d = this._drag;
        this._drag = null;
        this.canvas.classList.remove('mg-dragging');
        if (d.moved) this.posCache.set(d.node.id, { x: d.node.x, y: d.node.y });
        try { this.svg.releasePointerCapture(d.pointerId); } catch { /* */ }
      }
      if (this._pan) {
        const p = this._pan;
        this._pan = null;
        this.canvas.classList.remove('mg-panning');
        if (!p.moved && this.selectedId) this.selectNode('');
        if (!p.moved) {
          try { this.svg.releasePointerCapture(e.pointerId); } catch { /* */ }
        }
      }
    }

    _moveNodeDom(node) {
      const el = this.nodeEls.get(node.id);
      if (el) el.setAttribute('transform', `translate(${node.x.toFixed(1)},${node.y.toFixed(1)})`);
      for (const link of node._links) {
        const line = this.linkEls.get(link);
        if (!line) continue;
        line.setAttribute('x1', link._s.x.toFixed(1));
        line.setAttribute('y1', link._s.y.toFixed(1));
        line.setAttribute('x2', link._t.x.toFixed(1));
        line.setAttribute('y2', link._t.y.toFixed(1));
      }
    }

    exportSvg() {
      if (!this.nodes.length) return;
      try {
        const clone = this.svg.cloneNode(true);
        clone.setAttribute('xmlns', NS);
        clone.setAttribute('width', this.W);
        clone.setAttribute('height', this.H);
        clone.setAttribute('viewBox', `0 0 ${this.W} ${this.H}`);
        const cs = getComputedStyle(document.documentElement);
        const readVar = (name, fb) => (cs.getPropertyValue(name) || '').trim() || fb;
        const bg = readVar('--surface', '#16181f');
        const text = readVar('--text', '#e9e9ee');
        const muted = readVar('--muted', '#9b9ba6');
        const faint = readVar('--faint', '#8b93a7');
        const border = readVar('--border-soft', 'rgba(255,255,255,.08)');
        const accent = readVar('--accent', '#3b7bff');
        const bgRect = svgEl('rect', { x: 0, y: 0, width: this.W, height: this.H, fill: bg });
        const style = svgEl('style');
        style.textContent = `
          .mg-link{stroke:${border};stroke-width:1;opacity:.42;fill:none}
          .mg-link.mg-hot{stroke:${accent};stroke-width:1.5;opacity:.85}
          .mg-node .mg-dot{stroke:${bg};stroke-width:1.5}
          .mg-type-subject .mg-dot{fill:${TYPE_META.subject.color}}
          .mg-type-fact .mg-dot{fill:${TYPE_META.fact.color}}
          .mg-type-tag .mg-dot{fill:${TYPE_META.tag.color}}
          .mg-type-session .mg-dot{fill:${TYPE_META.session.color}}
          .mg-type-summary .mg-dot{fill:${TYPE_META.summary.color}}
          .mg-shine{fill:rgba(255,255,255,.28)}
          .mg-halo{fill:transparent}
          .mg-node.selected .mg-halo{fill:rgba(79,140,255,.18);stroke:${accent};stroke-width:1.4}
          .mg-label{font-family:-apple-system,"Segoe UI",Roboto,Arial,sans-serif;font-size:11.5px;font-weight:600;fill:${text};paint-order:stroke;stroke:${bg};stroke-width:3px;stroke-linejoin:round;pointer-events:none}
          .mg-label-minor{opacity:0;fill:${muted};font-size:10px;font-weight:550}
          .mg-svg.mg-zoom-mid .mg-label-tag,.mg-svg.mg-zoom-mid .mg-label-summary,.mg-svg.mg-zoom-mid .mg-label-session{opacity:.92}
          .mg-svg.mg-zoom-high .mg-label-fact{opacity:.92}
          .mg-node:hover .mg-label,.mg-node.selected .mg-label,.mg-node.mg-neighbor .mg-label,.mg-node.mg-match .mg-label{opacity:1}
          .mg-svg.mg-has-selection .mg-node:not(.selected):not(.mg-neighbor){opacity:.16}
          .mg-svg.mg-has-search .mg-node.mg-dim{opacity:.12}
          .mg-svg.mg-has-search .mg-node.mg-match .mg-dot{stroke:${accent};stroke-width:2.2}
        `;
        clone.insertBefore(style, clone.firstChild);
        clone.insertBefore(bgRect, clone.firstChild);
        const xml = '<?xml version="1.0" encoding="UTF-8"?>\n' + new XMLSerializer().serializeToString(clone);
        const blob = new Blob([xml], { type: 'image/svg+xml;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        const d = new Date();
        const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
        a.href = url;
        a.download = `ferst-knowledge-graph-${stamp}.svg`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 4000);
      } catch (e) {
        showGraphToast('Не удалось экспортировать SVG: ' + (e.message || e));
      }
    }

    destroy() {
      try { this._resizeObserver?.disconnect(); } catch { /* */ }
      clearTimeout(this._resizeTimer);
      window.removeEventListener('resize', this._onWindowResize);
    }
  }

  function showGraphToast(text) {
    const el = document.querySelector('#toast');
    if (el && typeof window.toast === 'function') { window.toast(text, true); return; }
    try { console.warn(text); } catch { /* */ }
  }

  window.MemoryGraphView = MemoryGraphView;
})();
