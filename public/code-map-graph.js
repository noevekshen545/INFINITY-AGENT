/* INFINITY-AGENT — визуализация карты кода (codebase_map): граф связей и treemap */
(function () {
  'use strict';
  const NS = 'http://www.w3.org/2000/svg';
  const W = 1000;
  const H = 640;
  const PALETTE = ['#4f8cff', '#34c759', '#ff9f0a', '#af52de', '#ff375f', '#32ade6', '#ffd60a', '#5e5ce6', '#30d158', '#ff6961', '#64d2ff', '#bf5af2'];

  const esc = (s) => String(s === undefined || s === null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const trunc = (s, n) => {
    const t = String(s || '').replace(/\s+/g, ' ').trim();
    return t.length > n ? t.slice(0, Math.max(1, n - 1)) + '…' : t;
  };
  const fmtInt = (n) => Math.round(Number(n) || 0).toLocaleString('ru-RU');
  const fmtBytes = (n) => {
    const v = Number(n) || 0;
    if (v < 1024) return v + ' Б';
    if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' КБ';
    return (v / 1024 / 1024).toFixed(1) + ' МБ';
  };
  const svgEl = (tag, attrs) => {
    const el = document.createElementNS(NS, tag);
    if (attrs) for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null) continue;
      if (k === 'text') el.textContent = v;
      else el.setAttribute(k, String(v));
    }
    return el;
  };
  const hashStr = (s) => {
    let h = 2166136261;
    const t = String(s || '');
    for (let i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
  };
  const isTestOrDoc = (path) => /(^|\/)(tests?|__tests__|specs?)\//i.test(path) || /\.(test|spec)\.[^/]+$/i.test(path) || /\.(md|markdown|rst|txt)$/i.test(path);

  class CodeMapGraphView {
    constructor(opts = {}) {
      this.onOpenFile = typeof opts.onOpenFile === 'function' ? opts.onOpenFile : () => {};
      this.onClose = typeof opts.onClose === 'function' ? opts.onClose : () => {};
      this.els = {
        modal: document.getElementById('codeMapModal'),
        box: document.getElementById('codeMapModalBox'),
        workspace: document.getElementById('cmWorkspace'),
        stage: document.getElementById('cmStage'),
        svg: document.getElementById('cmSvg'),
        prism: document.getElementById('cmPrism'),
        prismTrack: document.getElementById('cmPrismTrack'),
        prismRibbons: document.getElementById('cmPrismRibbons'),
        empty: document.getElementById('cmEmpty'),
        tip: document.getElementById('cmTip'),
        hint: document.getElementById('cmHint'),
        side: document.getElementById('cmSide'),
        search: document.getElementById('cmSearch'),
        searchInfo: document.getElementById('cmSearchInfo'),
        hideTests: document.getElementById('cmHideTests'),
        onlyConnected: document.getElementById('cmOnlyConnected'),
        stats: document.getElementById('cmStats'),
        refresh: document.getElementById('cmRefresh'),
        rebuild: document.getElementById('cmRebuild'),
        exportSvg: document.getElementById('cmExportSvg'),
        exportHtml: document.getElementById('cmExportHtml'),
        close: document.getElementById('cmClose'),
      };
      this.data = null;
      this.mode = 'graph';
      this.query = '';
      this.selectedId = '';
      this.pos = new Map();
      this.visNodes = [];
      this.visLinks = [];
      this.nodeById = new Map();
      this.linkEls = [];
      this.nodeEls = new Map();
      this.transform = { k: 1, x: 0, y: 0 };
      this.orbitTransform = { k: 1, x: 0, y: 0 };
      this.layoutSig = '';
      this.loadSeq = 0;
      this.loading = false;
      this.dirColors = new Map();
      this.drag = null;
      this.pan = null;
      this.hoverId = '';
      this.prismNodeEls = new Map();
      this.prismRibbonEls = [];
      this._bind();
      this._updateModeChrome();
    }

    _bind() {
      const e = this.els;
      e.search?.addEventListener('input', () => { this.query = String(e.search.value || '').trim().toLowerCase(); this.applyFilters(); });
      e.hideTests?.addEventListener('change', () => { this.selectedId = ''; this.applyFilters(); });
      e.onlyConnected?.addEventListener('change', () => { this.selectedId = ''; this.applyFilters(); });
      e.refresh?.addEventListener('click', () => this.load({ rebuild: false }));
      e.rebuild?.addEventListener('click', () => this.load({ rebuild: true }));
      e.exportSvg?.addEventListener('click', () => this.exportSvgFile());
      e.exportHtml?.addEventListener('click', () => this.exportHtmlFile());
      e.close?.addEventListener('click', () => this.onClose());
      document.querySelectorAll('#codeMapModal [data-cm-mode]').forEach((btn) => {
        btn.addEventListener('click', () => this.setMode(btn.dataset.cmMode));
      });
      if (e.svg) {
        e.svg.addEventListener('wheel', (ev) => {
          if (this.mode !== 'graph' && this.mode !== 'orbit') return;
          ev.preventDefault();
          const rect = e.svg.getBoundingClientRect();
          if (!rect.width || !rect.height) return;
          const mx = ((ev.clientX - rect.left) / rect.width) * W;
          const my = ((ev.clientY - rect.top) / rect.height) * H;
          const factor = ev.deltaY < 0 ? 1.12 : 1 / 1.12;
          const cur = this.mode === 'orbit' ? this.orbitTransform : this.transform;
          const minK = this.mode === 'orbit' ? 0.45 : 0.25;
          const maxK = this.mode === 'orbit' ? 3.4 : 4;
          const k0 = cur.k;
          const k = Math.max(minK, Math.min(maxK, k0 * factor));
          const wx = (mx - cur.x) / k0;
          const wy = (my - cur.y) / k0;
          const next = { k, x: mx - wx * k, y: my - wy * k };
          if (this.mode === 'orbit') this.orbitTransform = next; else this.transform = next;
          this._applyTransform();
        }, { passive: false });
        e.svg.addEventListener('pointerdown', (ev) => {
          if (this.mode !== 'graph' && this.mode !== 'orbit') return;
          if (ev.button !== 0) return;
          const nodeSel = this.mode === 'orbit' ? '.cm-orbit-node' : '.cm-node';
          if (ev.target && ev.target.closest && ev.target.closest(nodeSel)) return;
          const rect = e.svg.getBoundingClientRect();
          if (!rect.width || !rect.height) return;
          this.pan = { lastX: ev.clientX, lastY: ev.clientY, moved: false };
          e.svg.classList.add('cm-panning');
          try { e.svg.setPointerCapture(ev.pointerId); } catch { /* */ }
        });
        e.svg.addEventListener('pointermove', (ev) => {
          if (this.mode !== 'graph' && this.mode !== 'orbit') return;
          const rect = e.svg.getBoundingClientRect();
          if (!rect.width || !rect.height) return;
          if (this.mode === 'graph' && this.drag && this.drag.id) {
            const node = this.nodeById.get(this.drag.id);
            if (!node) return;
            const dx = ((ev.clientX - this.drag.lastX) / rect.width) * W / this.transform.k;
            const dy = ((ev.clientY - this.drag.lastY) / rect.height) * H / this.transform.k;
            this.drag.lastX = ev.clientX; this.drag.lastY = ev.clientY;
            if (Math.abs(dx) + Math.abs(dy) > 0.01) this.drag.moved = true;
            node.x = Math.max(34, Math.min(W - 34, node.x + dx));
            node.y = Math.max(34, Math.min(H - 44, node.y + dy));
            this.pos.set(node.id, { x: node.x, y: node.y });
            this._updateGraphPositions();
            return;
          }
          if (this.pan) {
            const dx = ((ev.clientX - this.pan.lastX) / rect.width) * W;
            const dy = ((ev.clientY - this.pan.lastY) / rect.height) * H;
            this.pan.lastX = ev.clientX; this.pan.lastY = ev.clientY;
            if (Math.abs(dx) + Math.abs(dy) > 0.01) this.pan.moved = true;
            const cur = this.mode === 'orbit' ? this.orbitTransform : this.transform;
            cur.x += dx; cur.y += dy;
            this._applyTransform();
          }
        });
        const endPointer = (ev) => {
          if (this.drag) { this.drag = null; }
          if (this.pan) {
            this.pan = null;
            e.svg.classList.remove('cm-panning');
            try { e.svg.releasePointerCapture(ev.pointerId); } catch { /* */ }
          }
        };
        e.svg.addEventListener('pointerup', endPointer);
        e.svg.addEventListener('pointercancel', endPointer);
        e.svg.addEventListener('dblclick', (ev) => {
          if (this.mode !== 'graph' && this.mode !== 'orbit') return;
          const nodeSel = this.mode === 'orbit' ? '.cm-orbit-node' : '.cm-node';
          if (ev.target && ev.target.closest && ev.target.closest(nodeSel)) return;
          if (this.mode === 'orbit') this.orbitTransform = { k: 1, x: 0, y: 0 };
          else this.transform = { k: 1, x: 0, y: 0 };
          this._applyTransform();
        });
        e.svg.addEventListener('click', (ev) => {
          if (this.mode !== 'orbit') return;
          if (ev.target && ev.target.closest && ev.target.closest('.cm-orbit-node')) return;
          if (this.selectedId) this.clearSelection();
        });
      }
      if (e.stage) {
        e.stage.addEventListener('mouseleave', () => this._hideTip());
      }
      if (e.prism) {
        e.prism.addEventListener('scroll', () => this._hideTip());
      }
      let resizeTimer = 0;
      window.addEventListener('resize', () => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
          if (this.mode === 'prism') this._drawPrismRibbons();
        }, 120);
      });
    }

    setMode(mode) {
      const next = ['graph', 'treemap', 'orbit', 'prism'].includes(mode) ? mode : 'graph';
      if (this.mode === next) return;
      this.mode = next;
      this.selectedId = '';
      this.hoverId = '';
      this.pan = null;
      this.drag = null;
      this._hideTip();
      if (next === 'orbit') this.orbitTransform = { k: 1, x: 0, y: 0 };
      document.querySelectorAll('#codeMapModal [data-cm-mode]').forEach((b) => {
        const on = b.dataset.cmMode === next;
        b.classList.toggle('active', on);
        b.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      this._updateModeChrome();
      this.applyFilters();
    }

    _updateModeChrome() {
      const hint = this.els.hint;
      if (!hint) return;
      hint.textContent = this.mode === 'prism'
        ? 'Колонки — папки · карточки — файлы · ленты — связи · клик по файлу — детали'
        : this.mode === 'orbit'
          ? 'Колесо — масштаб · перетаскивание — панорама · клик по файлу — детали'
          : 'Колесо — масштаб · перетаскивание — панорама/узлы · клик по файлу — детали';
    }

    _showPrism() {
      this.els.svg?.classList.add('hidden');
      this.els.prism?.classList.remove('hidden');
    }

    _showSvg() {
      this.els.prism?.classList.add('hidden');
      this.els.svg?.classList.remove('hidden');
    }

    _prepareSvg(viewBox) {
      const svg = this.els.svg;
      if (!svg) return null;
      this._showSvg();
      if (viewBox) {
        svg.setAttribute('viewBox', viewBox);
        svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
      } else {
        svg.removeAttribute('viewBox');
        svg.removeAttribute('preserveAspectRatio');
      }
      return svg;
    }

    async open() {
      if (!this.data) await this.load({ rebuild: false });
      else requestAnimationFrame(() => this.applyFilters());
    }

    async load({ rebuild = false } = {}) {
      const seq = ++this.loadSeq;
      this.loading = true;
      if (this.els.refresh) this.els.refresh.disabled = true;
      if (this.els.rebuild) this.els.rebuild.disabled = true;
      this._setEmpty('Строю карту кода…', 'Собираю символы и ссылки по рабочей папке — первый запуск может занять пару секунд.');
      try {
        const url = '/api/code-index/graph?maxNodes=90&maxLinks=240' + (rebuild ? '&rebuild=1' : '');
        const r = await fetch(url);
        const j = await r.json().catch(() => ({}));
        if (!r.ok || !j || j.ok === false) throw new Error((j && j.error) || ('HTTP ' + r.status));
        if (seq !== this.loadSeq) return;
        this.setData(j);
      } catch (err) {
        if (seq !== this.loadSeq) return;
        this._setEmpty('Не удалось построить карту кода', String((err && err.message) || err));
        if (this.els.stats) this.els.stats.textContent = '';
        if (this.els.side) this.els.side.innerHTML = '<div class="cm-side-empty">Проверь настройки рабочей папки и попробуй «Пересобрать».</div>';
      } finally {
        if (seq === this.loadSeq) {
          this.loading = false;
          if (this.els.refresh) this.els.refresh.disabled = false;
          if (this.els.rebuild) this.els.rebuild.disabled = false;
        }
      }
    }

    _setEmpty(title, text) {
      const el = this.els.empty;
      if (!el) return;
      el.innerHTML = `<b>${esc(title)}</b><span>${esc(text)}</span>`;
      el.classList.remove('hidden');
      this.els.prism?.classList.add('hidden');
      this.els.svg?.classList.remove('hidden');
      if (this.els.svg) this.els.svg.innerHTML = '';
      if (this.els.prismTrack) this.els.prismTrack.querySelectorAll('.cm-prism-col').forEach((c) => c.remove());
      if (this.els.prismRibbons) this.els.prismRibbons.innerHTML = '';
      this.visNodes = []; this.visLinks = []; this.nodeEls.clear(); this.linkEls = [];
      this.prismNodeEls.clear(); this.prismRibbonEls = [];
    }

    setData(data) {
      this.data = data && typeof data === 'object' ? data : { nodes: [], links: [], keySymbols: [], stats: {} };
      this.pos.clear();
      this.transform = { k: 1, x: 0, y: 0 };
      this.layoutSig = '';
      this.selectedId = '';
      this.nodeById = new Map((this.data.nodes || []).map((n) => [n.id, n]));
      const dirs = Array.from(new Set((this.data.nodes || []).map((n) => n.topDir || '(root)'))).sort();
      this.dirColors = new Map(dirs.map((d, i) => [d, PALETTE[i % PALETTE.length]]));
      const ws = (this.data.stats && this.data.stats.workspace) || this.data.workspace || '';
      if (this.els.workspace) {
        this.els.workspace.textContent = ws || 'рабочая папка не выбрана';
        this.els.workspace.title = ws || '';
      }
      this._renderStats();
      this.applyFilters(true);
      if (!(this.data.nodes || []).length) {
        this._setEmpty('Карта кода пуста', 'В рабочей папке не найдено файлов с символами или индекс ещё не построен. Нажми «Пересобрать».');
        this._renderSideDefault();
      } else {
        this.els.empty?.classList.add('hidden');
      }
    }

    _renderStats() {
      const s = (this.data && this.data.stats) || {};
      const parts = [];
      if (s.files !== undefined) parts.push(`<b>${fmtInt(s.files)}</b> файлов`);
      if (s.symbols !== undefined) parts.push(`<b>${fmtInt(s.symbols)}</b> символов`);
      if (s.nodes !== undefined) parts.push(`<b>${fmtInt(s.nodes)}</b> узлов`);
      if (s.links !== undefined) parts.push(`<b>${fmtInt(s.links)}</b> связей`);
      if (s.branch) parts.push(`ветка <b>${esc(s.branch)}</b>`);
      if (s.commits) parts.push(`<b>${fmtInt(s.commits)}</b> коммитов`);
      if (s.truncated) parts.push('индекс усечён');
      if (s.builtAt) parts.push('индекс ' + esc(String(s.builtAt).replace('T', ' ').slice(0, 16)));
      if (this.els.stats) this.els.stats.innerHTML = parts.join(' · ');
    }

    _filtered() {
      const all = this.data && Array.isArray(this.data.nodes) ? this.data.nodes : [];
      const hideTests = !!(this.els.hideTests && this.els.hideTests.checked);
      const onlyConnected = !!(this.els.onlyConnected && this.els.onlyConnected.checked);
      const allLinks = this.data && Array.isArray(this.data.links) ? this.data.links : [];
      let nodes = all.filter((n) => !hideTests || !isTestOrDoc(String(n.path || '')));
      let allowed = new Set(nodes.map((n) => n.id));
      let links = allLinks.filter((l) => allowed.has(l.source) && allowed.has(l.target));
      if (onlyConnected) {
        const deg = new Map();
        for (const l of links) {
          deg.set(l.source, (deg.get(l.source) || 0) + 1);
          deg.set(l.target, (deg.get(l.target) || 0) + 1);
        }
        nodes = nodes.filter((n) => (deg.get(n.id) || 0) > 0);
        allowed = new Set(nodes.map((n) => n.id));
        links = links.filter((l) => allowed.has(l.source) && allowed.has(l.target));
      }
      const nodeById = new Map(nodes.map((n) => [n.id, n]));
      return { nodes, links, nodeById };
    }

    _nodeMatches(node) {
      const q = this.query;
      if (!q) return true;
      const hay = `${node.path || ''} ${node.name || ''} ${node.dir || ''} ${node.topDir || ''} ${(node.symbols || []).map((s) => s.name).join(' ')}`.toLowerCase();
      return hay.includes(q);
    }

    _baseRadius(node) {
      const nodes = this.visNodes || [];
      let maxScore = 0;
      for (const n of nodes) maxScore = Math.max(maxScore, Number(n.score) || 0);
      const s = Number(node.score) || 0;
      const ratio = maxScore > 0 ? Math.sqrt(s / maxScore) : 0.4;
      const kw = Math.sqrt((node.symbols || []).length + 1) * 0.9;
      return Math.max(6, Math.min(27, 6 + ratio * 15 + kw));
    }

    applyFilters(initial = false) {
      if (!this.data) return;
      const { nodes, links } = this._filtered();
      this.visNodes = nodes;
      this.visLinks = links;
      this.hoverId = '';
      const visibleIds = new Set(nodes.map((n) => n.id));
      if (this.selectedId && !visibleIds.has(this.selectedId)) this.selectedId = '';
      if (this.mode === 'graph') this._renderGraph(!!initial);
      else if (this.mode === 'treemap') this._renderTreemap();
      else if (this.mode === 'orbit') this._renderOrbit();
      else this._renderPrism();
      this._updateModeChrome();
      this._updateSearchInfo();
      if (this.selectedId) this._renderSideNode(this.nodeById.get(this.selectedId));
      else this._renderSideDefault();
    }

    _updateSearchInfo() {
      const el = this.els.searchInfo;
      if (!el) return;
      if (!this.query) { el.textContent = ''; return; }
      const count = this.visNodes.filter((n) => this._nodeMatches(n)).length;
      el.textContent = `найдено: ${count}`;
      this.els.stage?.querySelectorAll('.cm-link').forEach((l) => l.classList.remove('highlight'));
    }

    _applyTransform() {
      const vp = this.els.svg?.querySelector('.cm-viewport');
      if (!vp) return;
      const t = this.mode === 'orbit' ? this.orbitTransform : this.transform;
      vp.setAttribute('transform', `translate(${t.x} ${t.y}) scale(${t.k})`);
    }

    _layoutSig() {
      return this.visNodes.map((n) => n.id).sort().join('|');
    }

    _simulateLayout() {
      const nodes = this.visNodes;
      if (!nodes.length) return;
      const cx = W / 2, cy = H / 2;
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        let p = this.pos.get(n.id);
        if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) {
          const a = i * 2.399963229728653 + (hashStr(n.id) % 100) / 100;
          const rr = 26 + Math.sqrt(i + 1) * 26;
          p = { x: Math.max(50, Math.min(W - 50, cx + Math.cos(a) * Math.min(rr, W * 0.38))), y: Math.max(50, Math.min(H - 50, cy + Math.sin(a) * Math.min(rr, H * 0.36))) };
        }
        n.x = p.x; n.y = p.y;
      }
      const idMap = new Map(nodes.map((n) => [n.id, n]));
      const edges = this.visLinks.map((l) => ({ a: idMap.get(l.source), b: idMap.get(l.target), weight: Number(l.weight) || 1 })).filter((e) => e.a && e.b);
      const area = (W - 80) * (H - 80);
      const ideal = Math.max(42, Math.sqrt(area / Math.max(1, nodes.length)) * 0.72);
      const repulse = ideal * ideal * 0.13;
      const iters = 170;
      for (let it = 0; it < iters; it++) {
        const cool = 1 - it / (iters + 10);
        for (let i = 0; i < nodes.length; i++) {
          const a = nodes[i];
          for (let j = i + 1; j < nodes.length; j++) {
            const b = nodes[j];
            let dx = b.x - a.x, dy = b.y - a.y;
            let d2 = dx * dx + dy * dy;
            if (d2 < 1) { dx = (hashStr(a.id + b.id) % 7) - 3 || 1; dy = (hashStr(b.id + a.id) % 5) - 2 || 1; d2 = dx * dx + dy * dy; }
            const d = Math.sqrt(d2);
            const f = (repulse / d2) * cool;
            const fx = (dx / d) * f, fy = (dy / d) * f;
            a.x -= fx; a.y -= fy; b.x += fx; b.y += fy;
          }
        }
        for (const e of edges) {
          const a = e.a, b = e.b;
          let dx = b.x - a.x, dy = b.y - a.y;
          const d = Math.sqrt(dx * dx + dy * dy) || 1;
          const target = ideal * (0.95 + Math.min(0.5, Math.log2(e.weight + 1) * 0.12));
          const f = (d - target) * 0.018 * cool;
          const fx = (dx / d) * f, fy = (dy / d) * f;
          a.x += fx; a.y += fy; b.x -= fx; b.y -= fy;
        }
        for (const n of nodes) {
          n.x += (cx - n.x) * 0.006 * cool;
          n.y += (cy - n.y) * 0.006 * cool;
          n.x = Math.max(34, Math.min(W - 34, n.x));
          n.y = Math.max(34, Math.min(H - 44, n.y));
        }
      }
      if (nodes.length > 3) {
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        for (const n of nodes) {
          minX = Math.min(minX, n.x); maxX = Math.max(maxX, n.x);
          minY = Math.min(minY, n.y); maxY = Math.max(maxY, n.y);
        }
        const spanX = Math.max(1, maxX - minX), spanY = Math.max(1, maxY - minY);
        const scale = Math.min((W - 150) / spanX, (H - 150) / spanY, 1.45);
        const midX = (minX + maxX) / 2, midY = (minY + maxY) / 2;
        for (const n of nodes) {
          n.x = Math.max(34, Math.min(W - 34, W / 2 + (n.x - midX) * scale));
          n.y = Math.max(34, Math.min(H - 44, H / 2 + (n.y - midY) * scale));
        }
      }
      for (const n of nodes) this.pos.set(n.id, { x: n.x, y: n.y });
    }

    _renderGraph(forceLayout = false) {
      const svg = this._prepareSvg(null);
      if (!svg) return;
      this._hideTip();
      svg.innerHTML = '';
      this.nodeEls.clear();
      this.linkEls = [];
      if (!this.visNodes.length) {
        this._setEmpty('Нет файлов для отображения', this.query ? 'Поиск не дал совпадений — измени запрос.' : 'Сними фильтры «Только связанные» / «Скрыть тесты и документацию» или пересобери индекс.');
        return;
      }
      this.els.empty?.classList.add('hidden');
      const sig = this._layoutSig();
      if (forceLayout || sig !== this.layoutSig) {
        this.layoutSig = sig;
        this._simulateLayout();
      }
      for (const n of this.visNodes) {
        const p = this.pos.get(n.id);
        if (p) { n.x = p.x; n.y = p.y; }
      }
      for (const n of this.visNodes) {
        const key = n.id;
        if (key === this.selectedId) n.r = this._baseRadius(n);
        else n.r = this._baseRadius(n);
      }
      const vp = svgEl('g', { class: 'cm-viewport' });
      const linksG = svgEl('g', { class: 'cm-links' });
      const nodesG = svgEl('g', { class: 'cm-nodes' });
      vp.appendChild(linksG);
      vp.appendChild(nodesG);
      svg.appendChild(vp);
      const byId = new Map(this.visNodes.map((n) => [n.id, n]));
      const maxW = Math.max(1, ...this.visLinks.map((l) => Number(l.weight) || 1));
      for (const l of this.visLinks) {
        const a = byId.get(l.source), b = byId.get(l.target);
        if (!a || !b) continue;
        const line = svgEl('line', {
          class: 'cm-link', 'data-source': l.source, 'data-target': l.target,
          x1: a.x, y1: a.y, x2: b.x, y2: b.y,
          stroke: '#8a97aa', 'stroke-opacity': 0.18 + 0.3 * ((Number(l.weight) || 1) / maxW),
          'stroke-width': Math.min(4.5, 0.8 + Math.log2((Number(l.weight) || 1) + 1) * 0.75),
        });
        const title = svgEl('title', { text: `${l.source} → ${l.target} (${l.weight})` + ((l.symbols || []).length ? `: ${l.symbols.map((s) => s.name).join(', ')}` : '') });
        line.appendChild(title);
        linksG.appendChild(line);
        this.linkEls.push({ el: line, source: l.source, target: l.target, weight: Number(l.weight) || 1 });
      }
      const dirs = new Map();
      for (const n of this.visNodes) dirs.set(n.topDir || '(root)', (dirs.get(n.topDir || '(root)') || 0) + 1);
      for (const n of this.visNodes) {
        const color = this.dirColors.get(n.topDir || '(root)') || PALETTE[hashStr(n.topDir || '') % PALETTE.length];
        const g = svgEl('g', { class: 'cm-node', 'data-id': n.id, transform: `translate(${n.x} ${n.y})` });
        const circle = svgEl('circle', { r: n.r, fill: color, stroke: '#ffffff', 'stroke-width': 1.5 });
        const title = svgEl('title', { text: `${n.path}\nважность: ${n.score}\nсвязей: вх. ${n.incoming || 0} / исх. ${n.outgoing || 0}\nсимволы: ${(n.symbols || []).slice(0, 8).map((s) => s.name).join(', ')}` });
        g.appendChild(title);
        g.appendChild(circle);
        if ((n.rank || 999) <= 28 || this.visNodes.length <= 32) {
          const label = svgEl('text', { class: 'cm-node-label', y: n.r + 12, text: trunc(n.name || n.path, 22), fill: '#6b7280', 'text-anchor': 'middle' });
          g.appendChild(label);
        }
        g.addEventListener('pointerdown', (ev) => {
          if (ev.button !== 0) return;
          ev.stopPropagation();
          this.selectNode(n.id);
          this.drag = { id: n.id, lastX: ev.clientX, lastY: ev.clientY, moved: false };
          try { svg.setPointerCapture(ev.pointerId); } catch { /* */ }
        });
        g.addEventListener('dblclick', (ev) => {
          ev.stopPropagation();
          this.onOpenFile(n.path);
        });
        g.addEventListener('mouseenter', (ev) => {
          const syms = (n.symbols || []).slice(0, 5).map((s) => s.name).join(', ');
          this._showTip(`${n.path}\nважность ${n.score} · вх. ${n.incoming || 0} / исх. ${n.outgoing || 0}${syms ? '\n' + syms : ''}`, ev);
        });
        g.addEventListener('mousemove', (ev) => this._moveTip(ev));
        g.addEventListener('mouseleave', () => this._hideTip());
        nodesG.appendChild(g);
        this.nodeEls.set(n.id, g);
      }
      this._applyTransform();
      this._applyGraphClasses();
      this._updateGraphPositions();
    }

    _updateGraphPositions() {
      const byId = new Map(this.visNodes.map((n) => [n.id, n]));
      for (const n of this.visNodes) {
        const el = this.nodeEls.get(n.id);
        if (el) el.setAttribute('transform', `translate(${n.x} ${n.y})`);
      }
      for (const item of this.linkEls) {
        const a = byId.get(item.source), b = byId.get(item.target);
        if (!a || !b) continue;
        const dx = b.x - a.x, dy = b.y - a.y;
        const d = Math.sqrt(dx * dx + dy * dy) || 1;
        const ux = dx / d, uy = dy / d;
        item.el.setAttribute('x1', (a.x + ux * (a.r || 8)).toFixed(2));
        item.el.setAttribute('y1', (a.y + uy * (a.r || 8)).toFixed(2));
        item.el.setAttribute('x2', (b.x - ux * (b.r || 8)).toFixed(2));
        item.el.setAttribute('y2', (b.y - uy * (b.r || 8)).toFixed(2));
      }
    }

    _applyGraphClasses() {
      const selected = this.selectedId;
      const q = this.query;
      const matched = new Set();
      if (q) for (const n of this.visNodes) if (this._nodeMatches(n)) matched.add(n.id);
      for (const n of this.visNodes) {
        const el = this.nodeEls.get(n.id);
        if (!el) continue;
        el.classList.toggle('selected', n.id === selected);
        el.classList.toggle('dimmed', !!q && !matched.has(n.id));
        const label = el.querySelector('.cm-node-label');
        if (label) label.classList.toggle('dimmed', !!q && !matched.has(n.id));
      }
      for (const item of this.linkEls) {
        item.el.classList.remove('highlight');
        const touches = selected && (item.source === selected || item.target === selected);
        const matches = q && (matched.has(item.source) || matched.has(item.target));
        if (touches || (q && matches && (matched.has(item.source) || matched.has(item.target)))) item.el.classList.add('highlight');
        if (q) item.el.style.opacity = (item.source && matched.has(item.source)) || (item.target && matched.has(item.target)) ? '1' : '0.18';
        else item.el.style.opacity = '';
      }
    }

    _groupFolders(list) {
      const map = new Map();
      for (const n of list) {
        const name = n.topDir || '(root)';
        if (!map.has(name)) {
          map.set(name, {
            name, nodes: [], value: 0,
            color: this.dirColors.get(name) || PALETTE[hashStr(name) % PALETTE.length],
          });
        }
        const f = map.get(name);
        f.nodes.push(n);
        f.value += Math.max(1, Number(n.score) || 0);
      }
      const folders = Array.from(map.values()).sort((a, b) => b.value - a.value);
      for (const f of folders) f.nodes.sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0));
      return folders;
    }

    _arcPath(cx, cy, r, a0, a1) {
      const x0 = cx + Math.cos(a0) * r, y0 = cy + Math.sin(a0) * r;
      const x1 = cx + Math.cos(a1) * r, y1 = cy + Math.sin(a1) * r;
      const large = a1 - a0 > Math.PI ? 1 : 0;
      return `M ${x0.toFixed(2)} ${y0.toFixed(2)} A ${r.toFixed(2)} ${r.toFixed(2)} 0 ${large} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
    }

    _renderOrbit() {
      const svg = this._prepareSvg(`0 0 ${W} ${H}`);
      if (!svg) return;
      this._hideTip();
      svg.innerHTML = '';
      this.nodeEls.clear();
      this.linkEls = [];
      this.orbitLabels = new Map();
      if (!this.visNodes.length) {
        this._setEmpty('Нет файлов для отображения', this.query ? 'Поиск не дал совпадений — измени запрос.' : 'Сними фильтры «Только связанные» / «Скрыть тесты и документацию» или пересобери индекс.');
        return;
      }
      this.els.empty?.classList.add('hidden');
      const CX = W / 2, CY = H / 2, R = Math.min(W, H) * 0.335;
      const folders = this._groupFolders(this.visNodes);
      const gap = folders.length > 12 ? 0.028 : 0.045;
      const usable = Math.PI * 2 - gap * folders.length;
      const total = folders.reduce((a, f) => a + f.value, 0) || 1;
      let angle = -Math.PI / 2 + gap / 2;
      const maxScore = Math.max(1, ...this.visNodes.map((n) => Number(n.score) || 0));
      const placed = new Map();
      for (const f of folders) {
        const span = usable * (f.value / total);
        f.a0 = angle; f.a1 = angle + span; f.mid = angle + span / 2;
        const pad = Math.min(0.035, span * 0.14);
        const count = f.nodes.length;
        f.nodes.forEach((n, i) => {
          const t = count === 1 ? 0.5 : i / (count - 1);
          const a = count === 1 ? f.mid : f.a0 + pad + t * Math.max(0.001, span - pad * 2);
          const rad = R - (i % 2) * 30;
          const ratio = Math.sqrt(Math.max(0, Number(n.score) || 0) / maxScore);
          placed.set(n.id, { a, rad, x: CX + Math.cos(a) * rad, y: CY + Math.sin(a) * rad, r: 5.2 + ratio * 9.4 });
        });
        angle += span + gap;
      }
      const defs = svgEl('defs');
      defs.innerHTML = '<radialGradient id="cmOrbitGlow" cx="50%" cy="50%" r="50%"><stop offset="0%" stop-color="#4f8cff" stop-opacity=".26"/><stop offset="100%" stop-color="#4f8cff" stop-opacity="0"/></radialGradient>';
      svg.appendChild(defs);
      const vp = svgEl('g', { class: 'cm-viewport' });
      svg.appendChild(vp);
      vp.appendChild(svgEl('circle', { class: 'cm-orbit-grid solid', cx: CX, cy: CY, r: R + 46 }));
      vp.appendChild(svgEl('circle', { class: 'cm-orbit-grid', cx: CX, cy: CY, r: R - 32 }));
      vp.appendChild(svgEl('circle', { class: 'cm-orbit-grid', cx: CX, cy: CY, r: R }));
      vp.appendChild(svgEl('circle', { cx: CX, cy: CY, r: 124, fill: 'url(#cmOrbitGlow)' }));
      const chrome = svgEl('g', { class: 'cm-orbit-folders' });
      vp.appendChild(chrome);
      folders.forEach((f, fi) => {
        const span = f.a1 - f.a0;
        if (span > 0.02) chrome.appendChild(svgEl('path', { class: 'cm-orbit-arc', d: this._arcPath(CX, CY, R + 22, f.a0, f.a1), stroke: f.color }));
        if (span < 0.12) return;
        const lr = R + (fi % 2 === 0 ? 48 : 68);
        const lx = CX + Math.cos(f.mid) * lr, ly = CY + Math.sin(f.mid) * lr;
        const anchor = Math.cos(f.mid) >= -0.12 ? 'start' : 'end';
        chrome.appendChild(svgEl('text', { class: 'cm-orbit-folder', x: lx, y: ly, fill: f.color, 'text-anchor': anchor, 'dominant-baseline': 'middle', text: trunc(f.name, 18) }));
        const nFiles = f.nodes.length;
        const filesWord = nFiles % 10 === 1 && nFiles % 100 !== 11 ? 'файл' : (nFiles % 10 >= 2 && nFiles % 10 <= 4 && (nFiles % 100 < 12 || nFiles % 100 > 14)) ? 'файла' : 'файлов';
        chrome.appendChild(svgEl('text', { class: 'cm-orbit-count', x: lx, y: ly + 12, 'text-anchor': anchor, text: `${nFiles} ${filesWord}` }));
      });
      const edgeLayer = svgEl('g', { class: 'cm-orbit-edges' });
      vp.appendChild(edgeLayer);
      const maxW = Math.max(1, ...this.visLinks.map((l) => Number(l.weight) || 1));
      const sortedLinks = this.visLinks.slice().sort((a, b) => (Number(b.weight) || 0) - (Number(a.weight) || 0));
      for (const l of sortedLinks) {
        const s = placed.get(l.source), t = placed.get(l.target);
        if (!s || !t) continue;
        const sn = this.nodeById.get(l.source);
        const color = (sn && this.dirColors.get(sn.topDir || '(root)')) || PALETTE[0];
        const path = svgEl('path', {
          class: 'cm-orbit-edge', 'data-source': l.source, 'data-target': l.target,
          d: `M ${s.x.toFixed(1)} ${s.y.toFixed(1)} Q ${CX} ${CY} ${t.x.toFixed(1)} ${t.y.toFixed(1)}`,
          stroke: color,
          'stroke-width': (0.7 + Math.log2((Number(l.weight) || 1) + 1) * 0.6).toFixed(2),
          opacity: (0.055 + 0.16 * ((Number(l.weight) || 1) / maxW)).toFixed(3),
        });
        const syms = (l.symbols || []).map((s2) => s2.name).join(', ');
        path.appendChild(svgEl('title', { text: `${l.source} → ${l.target} (${l.weight})${syms ? ': ' + syms : ''}` }));
        edgeLayer.appendChild(path);
        this.linkEls.push({ el: path, source: l.source, target: l.target, weight: Number(l.weight) || 1 });
      }
      const center = svgEl('g', { class: 'cm-orbit-center' });
      const totalFiles = (this.data && this.data.stats && this.data.stats.files) || this.visNodes.length;
      center.appendChild(svgEl('circle', { class: 'cm-orbit-center-disc', cx: CX, cy: CY, r: 82 }));
      center.appendChild(svgEl('text', { class: 'cm-orbit-center-big', x: CX, y: CY - 2, text: String(this.visNodes.length) }));
      center.appendChild(svgEl('text', { class: 'cm-orbit-center-sub', x: CX, y: CY + 17, text: 'файлов на орбите' }));
      center.appendChild(svgEl('text', { class: 'cm-orbit-center-small', x: CX, y: CY + 34, text: `${fmtInt(totalFiles)} в индексе · ${this.visLinks.length} связей` }));
      vp.appendChild(center);
      const nodeLayer = svgEl('g', { class: 'cm-orbit-nodes' });
      vp.appendChild(nodeLayer);
      for (const n of this.visNodes) {
        const p = placed.get(n.id);
        if (!p) continue;
        const color = this.dirColors.get(n.topDir || '(root)') || PALETTE[0];
        const g = svgEl('g', { class: 'cm-orbit-node', 'data-id': n.id, transform: `translate(${p.x.toFixed(2)} ${p.y.toFixed(2)})` });
        g.appendChild(svgEl('circle', { class: 'halo', r: (p.r + 4.5).toFixed(2), stroke: color }));
        g.appendChild(svgEl('circle', { class: 'dot', r: p.r.toFixed(2), fill: color }));
        g.addEventListener('click', (ev) => { ev.stopPropagation(); this.selectNode(n.id); });
        g.addEventListener('dblclick', (ev) => { ev.stopPropagation(); this.onOpenFile(n.path, n); });
        g.addEventListener('mouseenter', (ev) => {
          this.hoverId = n.id;
          this._applyOrbitClasses();
          const syms = (n.symbols || []).slice(0, 5).map((s) => s.name).join(', ');
          this._showTip(`${n.path}\nважность ${fmtInt(n.score)} · вх. ${n.incoming || 0} / исх. ${n.outgoing || 0}${syms ? '\n' + syms : ''}`, ev);
        });
        g.addEventListener('mousemove', (ev) => this._moveTip(ev));
        g.addEventListener('mouseleave', () => { this.hoverId = ''; this._applyOrbitClasses(); this._hideTip(); });
        nodeLayer.appendChild(g);
        this.nodeEls.set(n.id, g);
      }
      const labelIds = new Set();
      const labelBoxes = [];
      const labelLr = R + 16;
      const overlaps = (box) => labelBoxes.some((b) => !(box.x1 < b.x0 - 2 || box.x0 > b.x1 + 2 || box.y1 < b.y0 - 2 || box.y0 > b.y1 + 2));
      for (const f of folders) {
        if (f.a1 - f.a0 < 0.12) continue;
        const fi = folders.indexOf(f);
        const lr = R + (fi % 2 === 0 ? 48 : 68);
        const lx = CX + Math.cos(f.mid) * lr, ly = CY + Math.sin(f.mid) * lr;
        const anchorStart = Math.cos(f.mid) >= -0.12;
        const w = Math.max(trunc(f.name, 18).length * 6.2 + 8, 52);
        labelBoxes.push({ x0: anchorStart ? lx : lx - w, x1: anchorStart ? lx + w : lx, y0: ly - 8, y1: ly + 22 });
      }
      const ranked = this.visNodes.slice().sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0));
      for (const n of ranked) {
        if (labelIds.size >= 10) break;
        const p = placed.get(n.id);
        if (!p) continue;
        const cos = Math.cos(p.a);
        const lx = CX + cos * labelLr + (cos >= 0 ? 2 : -2);
        const ly = CY + Math.sin(p.a) * labelLr;
        const w = trunc(n.name || n.path, 22).length * 5.1 + 4;
        const box = { x0: cos >= 0 ? lx : lx - w, x1: cos >= 0 ? lx + w : lx, y0: ly - 6, y1: ly + 6 };
        if (overlaps(box)) continue;
        labelBoxes.push(box);
        labelIds.add(n.id);
      }
      this.orbitLabelIds = labelIds;
      const labelLayer = svgEl('g', { class: 'cm-orbit-labels' });
      vp.appendChild(labelLayer);
      for (const n of this.visNodes) {
        const p = placed.get(n.id);
        if (!p) continue;
        const cos = Math.cos(p.a);
        const lx = CX + cos * labelLr + (cos >= 0 ? 2 : -2);
        const ly = CY + Math.sin(p.a) * labelLr;
        const label = svgEl('text', { class: 'cm-orbit-label' + (labelIds.has(n.id) ? ' show' : ''), x: lx, y: ly, 'text-anchor': cos >= 0 ? 'start' : 'end', 'dominant-baseline': 'middle', text: trunc(n.name || n.path, 22) });
        labelLayer.appendChild(label);
        this.orbitLabels.set(n.id, label);
      }
      this._applyTransform();
      this._applyOrbitClasses();
    }

    _applyOrbitClasses() {
      const q = this.query;
      const focus = this.selectedId || this.hoverId;
      const matched = new Set();
      if (q) for (const n of this.visNodes) if (this._nodeMatches(n)) matched.add(n.id);
      const neighbors = new Set();
      if (focus && !q) {
        neighbors.add(focus);
        for (const l of this.visLinks) {
          if (l.source === focus) neighbors.add(l.target);
          if (l.target === focus) neighbors.add(l.source);
        }
      }
      for (const n of this.visNodes) {
        const el = this.nodeEls.get(n.id);
        if (!el) continue;
        el.classList.toggle('selected', n.id === this.selectedId);
        const dim = q ? !matched.has(n.id) : (focus ? !neighbors.has(n.id) : false);
        el.classList.toggle('dimmed', dim);
        const lbl = this.orbitLabels && this.orbitLabels.get(n.id);
        if (lbl) {
          const show = (this.orbitLabelIds && this.orbitLabelIds.has(n.id)) || n.id === this.selectedId || n.id === this.hoverId;
          lbl.classList.toggle('show', show);
          lbl.classList.toggle('dimmed', q ? !matched.has(n.id) : false);
        }
      }
      for (const item of this.linkEls) {
        const el = item.el;
        el.classList.remove('hot', 'dim');
        if (q) {
          const ok = matched.has(item.source) || matched.has(item.target);
          el.classList.toggle('hot', ok);
          el.classList.toggle('dim', !ok);
        } else if (focus) {
          const hot = item.source === focus || item.target === focus;
          el.classList.toggle('hot', hot);
          el.classList.toggle('dim', !hot);
        }
      }
    }

    _renderPrism() {
      const box = this.els.prism;
      const track = this.els.prismTrack;
      const ribbons = this.els.prismRibbons;
      if (!box || !track || !ribbons) return;
      this._hideTip();
      this._showPrism();
      if (this.els.svg) this.els.svg.innerHTML = '';
      this.linkEls = [];
      this.nodeEls.clear();
      this.prismNodeEls.clear();
      this.prismRibbonEls = [];
      ribbons.innerHTML = '';
      if (!this.visNodes.length) {
        this._setEmpty('Нет файлов для отображения', this.query ? 'Поиск не дал совпадений — измени запрос.' : 'Сними фильтры «Только связанные» / «Скрыть тесты и документацию» или пересобери индекс.');
        return;
      }
      this.els.empty?.classList.add('hidden');
      track.querySelectorAll('.cm-prism-col').forEach((c) => c.remove());
      const folders = this._groupFolders(this.visNodes);
      for (const f of folders) {
        const col = document.createElement('section');
        col.className = 'cm-prism-col';
        col.style.setProperty('--col-color', f.color);
        col.dataset.folder = f.name;
        const head = document.createElement('div');
        head.className = 'cm-prism-col-head';
        const dot = document.createElement('span');
        dot.className = 'cm-prism-dot';
        const nameEl = document.createElement('span');
        nameEl.className = 'cm-prism-col-name';
        nameEl.textContent = f.name;
        nameEl.title = f.name;
        const countEl = document.createElement('span');
        countEl.className = 'cm-prism-col-count';
        countEl.textContent = String(f.nodes.length);
        head.appendChild(dot); head.appendChild(nameEl); head.appendChild(countEl);
        col.appendChild(head);
        const cards = document.createElement('div');
        cards.className = 'cm-prism-cards';
        for (const n of f.nodes) {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'cm-prism-card';
          b.dataset.id = n.id;
          const syms = (n.symbols || []).slice(0, 2).map((s) => s.name).join(', ');
          b.innerHTML =
            `<span class="cp-name">${esc(n.name || n.path)}</span>` +
            `<span class="cp-meta"><b>${fmtInt(n.score)}</b><span>·</span><span>вх. ${fmtInt(n.incoming || 0)}</span><span>·</span><span>исх. ${fmtInt(n.outgoing || 0)}</span></span>` +
            (syms ? `<span class="cp-syms">${esc(syms)}</span>` : '');
          b.title = `${n.path}\nважность ${n.score} · ${n.lines || 0} строк · ${fmtBytes(n.bytes)}`;
          b.addEventListener('click', (ev) => { ev.stopPropagation(); this.selectNode(n.id); });
          b.addEventListener('mouseenter', (ev) => {
            this.hoverId = n.id;
            this._applyPrismClasses();
            this._showTip(`${n.path}\nважность ${fmtInt(n.score)} · вх. ${n.incoming || 0} / исх. ${n.outgoing || 0}${syms ? '\n' + syms : ''}`, ev);
          });
          b.addEventListener('mousemove', (ev) => this._moveTip(ev));
          b.addEventListener('mouseleave', () => { this.hoverId = ''; this._applyPrismClasses(); this._hideTip(); });
          cards.appendChild(b);
          this.prismNodeEls.set(n.id, b);
        }
        col.appendChild(cards);
        track.appendChild(col);
      }
      this._drawPrismRibbons();
      requestAnimationFrame(() => { if (this.mode === 'prism') this._drawPrismRibbons(); });
    }

    _drawPrismRibbons() {
      if (this.mode !== 'prism') return;
      const track = this.els.prismTrack, svg = this.els.prismRibbons;
      if (!track || !svg) return;
      const tr = track.getBoundingClientRect();
      if (!tr.width || !tr.height) return;
      const width = Math.max(1, Math.ceil(track.scrollWidth || tr.width));
      const height = Math.max(1, Math.ceil(track.scrollHeight || tr.height));
      svg.setAttribute('width', String(width));
      svg.setAttribute('height', String(height));
      svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
      svg.style.width = width + 'px';
      svg.style.height = height + 'px';
      svg.innerHTML = '';
      this.prismRibbonEls = [];
      const rectOf = (id) => {
        const el = this.prismNodeEls.get(id);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.left - tr.left, y: r.top - tr.top, w: r.width, h: r.height };
      };
      const maxW = Math.max(1, ...this.visLinks.map((l) => Number(l.weight) || 1));
      const sorted = this.visLinks.slice().sort((a, b) => (Number(b.weight) || 0) - (Number(a.weight) || 0));
      for (const l of sorted) {
        const a = rectOf(l.source), b = rectOf(l.target);
        if (!a || !b) continue;
        const sameCol = Math.abs(a.x - b.x) < 2;
        let d, x1, y1, x2, y2;
        if (sameCol) {
          x1 = a.x + a.w; y1 = a.y + a.h / 2; x2 = b.x + b.w; y2 = b.y + b.h / 2;
          const bend = 34 + Math.min(90, Math.abs(y2 - y1) * 0.18);
          d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${(x1 + bend).toFixed(1)} ${y1.toFixed(1)}, ${(x2 + bend).toFixed(1)} ${y2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
        } else {
          const forward = a.x < b.x;
          x1 = forward ? a.x + a.w : a.x; x2 = forward ? b.x : b.x + b.w;
          y1 = a.y + a.h / 2; y2 = b.y + b.h / 2;
          const dx = Math.max(44, Math.abs(x2 - x1) * 0.46);
          const c1 = x1 + (forward ? dx : -dx), c2 = x2 + (forward ? -dx : dx);
          d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${c1.toFixed(1)} ${y1.toFixed(1)}, ${c2.toFixed(1)} ${y2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
        }
        const sn = this.nodeById.get(l.source);
        const color = (sn && this.dirColors.get(sn.topDir || '(root)')) || PALETTE[0];
        const path = svgEl('path', {
          class: 'cm-prism-ribbon', 'data-source': l.source, 'data-target': l.target, d,
          stroke: color,
          'stroke-width': (0.75 + Math.log2((Number(l.weight) || 1) + 1) * 0.65).toFixed(2),
          opacity: (0.1 + 0.26 * ((Number(l.weight) || 1) / maxW)).toFixed(3),
        });
        const syms = (l.symbols || []).map((s) => s.name).join(', ');
        path.appendChild(svgEl('title', { text: `${l.source} → ${l.target} (${l.weight})${syms ? ': ' + syms : ''}` }));
        svg.appendChild(path);
        this.prismRibbonEls.push({ el: path, source: l.source, target: l.target, weight: Number(l.weight) || 1 });
      }
      this._applyPrismClasses();
    }

    _applyPrismClasses() {
      const q = this.query;
      const focus = this.selectedId || this.hoverId;
      const matched = new Set();
      if (q) for (const n of this.visNodes) if (this._nodeMatches(n)) matched.add(n.id);
      const neighbors = new Set();
      if (focus && !q) {
        neighbors.add(focus);
        for (const l of this.visLinks) {
          if (l.source === focus) neighbors.add(l.target);
          if (l.target === focus) neighbors.add(l.source);
        }
      }
      for (const n of this.visNodes) {
        const el = this.prismNodeEls.get(n.id);
        if (!el) continue;
        el.classList.toggle('selected', n.id === this.selectedId);
        el.classList.toggle('dimmed', q ? !matched.has(n.id) : (focus ? !neighbors.has(n.id) : false));
      }
      for (const item of this.prismRibbonEls) {
        const el = item.el;
        el.classList.remove('hot', 'dim');
        if (q) {
          const ok = matched.has(item.source) || matched.has(item.target);
          el.classList.toggle('hot', ok);
          el.classList.toggle('dim', !ok);
        } else if (focus) {
          const hot = item.source === focus || item.target === focus;
          el.classList.toggle('hot', hot);
          el.classList.toggle('dim', !hot);
        }
      }
    }

    _scrollPrismTo(id) {
      const el = this.prismNodeEls.get(id), box = this.els.prism;
      if (!el || !box || box.classList.contains('hidden')) return;
      const er = el.getBoundingClientRect(), br = box.getBoundingClientRect();
      if (er.left < br.left + 8 || er.right > br.right - 8) box.scrollLeft += (er.left - br.left) - (br.width - er.width) / 2;
      if (er.top < br.top + 8 || er.bottom > br.bottom - 8) box.scrollTop += (er.top - br.top) - (br.height - er.height) / 2;
    }

    selectNode(id) {
      if (!id || !this.nodeById.has(id)) return;
      this.selectedId = id;
      this._applyModeClasses();
      if (this.mode === 'prism') this._scrollPrismTo(id);
      this._renderSideNode(this.nodeById.get(id));
    }

    clearSelection() {
      this.selectedId = '';
      this._applyModeClasses();
      this._renderSideDefault();
    }

    _applyModeClasses() {
      if (this.mode === 'graph') this._applyGraphClasses();
      else if (this.mode === 'treemap') this._applyTreemapClasses();
      else if (this.mode === 'orbit') this._applyOrbitClasses();
      else this._applyPrismClasses();
    }

    _renderTreemap() {
      const svg = this._prepareSvg(null);
      if (!svg) return;
      this._hideTip();
      svg.innerHTML = '';
      this.linkEls = [];
      if (!this.visNodes.length) {
        this._setEmpty('Нет файлов для отображения', this.query ? 'Поиск не дал совпадений — измени запрос.' : 'Сними фильтры или пересобери индекс.');
        return;
      }
      this.els.empty?.classList.add('hidden');
      const groups = new Map();
      for (const n of this.visNodes) {
        const g = n.topDir || '(root)';
        if (!groups.has(g)) groups.set(g, []);
        groups.get(g).push(n);
      }
      const groupList = Array.from(groups.entries()).map(([name, nodes]) => ({
        name, nodes: nodes.slice().sort((a, b) => (b.score || 0) - (a.score || 0)),
        value: nodes.reduce((a, n) => a + Math.max(1, Number(n.score) || 0), 0),
      })).sort((a, b) => b.value - a.value);
      const rootRect = { x: 8, y: 8, w: W - 16, h: H - 22 };
      const groupRects = this._sliceLayout(groupList, rootRect, true);
      const vp = svgEl('g', { class: 'cm-viewport' });
      svg.appendChild(vp);
      for (const gr of groupRects) {
        const color = this.dirColors.get(gr.item.name) || PALETTE[hashStr(gr.item.name) % PALETTE.length];
        const showHeader = gr.w > 58 && gr.h > 28;
        const headerH = showHeader ? 15 : 0;
        vp.appendChild(svgEl('rect', {
          x: gr.x, y: gr.y, width: Math.max(0, gr.w), height: Math.max(0, gr.h), rx: 5,
          fill: color, 'fill-opacity': 0.12, stroke: color, 'stroke-opacity': 0.4, 'stroke-width': 1,
        }));
        if (showHeader) {
          const t = svgEl('text', { class: 'cm-tm-group-label', x: gr.x + 6, y: gr.y + 11, fill: color, text: trunc(gr.item.name, Math.max(6, Math.floor(gr.w / 7))) });
          vp.appendChild(t);
        }
        const inner = { x: gr.x + 3, y: gr.y + 3 + headerH, w: Math.max(0, gr.w - 6), h: Math.max(0, gr.h - 6 - headerH) };
        if (inner.w <= 1 || inner.h <= 1) continue;
        const cells = this._sliceLayout(gr.item.nodes.map((n) => ({ node: n, value: Math.max(1, Number(n.score) || 0) })), inner, false);
        for (const cell of cells) {
          const n = cell.item.node;
          const cellColor = color;
          const rect = svgEl('rect', {
            class: 'cm-tm-cell', 'data-id': n.id,
            x: cell.x + 0.5, y: cell.y + 0.5, width: Math.max(0, cell.w - 1), height: Math.max(0, cell.h - 1), rx: 2,
            fill: cellColor, 'fill-opacity': 0.42 + 0.42 * (1 - (n.rank || 1) / Math.max(1, this.data.nodes.length)),
            stroke: '#ffffff', 'stroke-width': 1.2,
          });
          const title = svgEl('title', { text: `${n.path}\nважность ${n.score} · ${n.lines || 0} строк · ${fmtBytes(n.bytes)}` });
          rect.appendChild(title);
          if (cell.w > 52 && cell.h > 18) {
            const label = svgEl('text', { class: 'cm-tm-label', x: cell.x + 4, y: cell.y + 12, fill: '#ffffff', text: trunc(n.name || n.path, Math.max(5, Math.floor((cell.w - 8) / 5.7))) });
            vp.appendChild(rect);
            vp.appendChild(label);
          } else {
            vp.appendChild(rect);
          }
          rect.addEventListener('click', (ev) => { ev.stopPropagation(); this.selectNode(n.id); });
          rect.addEventListener('mouseenter', (ev) => this._showTip(`${n.path}\nважность ${n.score} · ${n.lines || 0} строк · ${fmtBytes(n.bytes)}`, ev));
          rect.addEventListener('mousemove', (ev) => this._moveTip(ev));
          rect.addEventListener('mouseleave', () => this._hideTip());
        }
      }
      this._applyTreemapClasses();
    }

    _sliceLayout(items, rect, horizontal) {
      const out = [];
      const total = items.reduce((a, it) => a + Math.max(0.0001, Number(it.value) || 0), 0) || 1;
      if (horizontal) {
        let x = rect.x;
        for (const it of items) {
          const w = rect.w * ((Number(it.value) || 0) / total);
          out.push({ item: it, x, y: rect.y, w, h: rect.h });
          x += w;
        }
      } else {
        // Для файлов внутри группы режем по более длинной стороне рекурсивно пополам
        const place = (list, r) => {
          if (!list.length) return;
          if (list.length === 1) { out.push({ item: list[0], x: r.x, y: r.y, w: r.w, h: r.h }); return; }
          const sum = list.reduce((a, it) => a + Math.max(0.0001, Number(it.value) || 0), 0) || 1;
          let acc = 0, split = 0;
          for (let i = 0; i < list.length; i++) {
            acc += Math.max(0.0001, Number(list[i].value) || 0);
            if (acc >= sum / 2) { split = i; break; }
          }
          split = Math.max(0, Math.min(list.length - 2, split));
          const left = list.slice(0, split + 1), right = list.slice(split + 1);
          const leftSum = left.reduce((a, it) => a + Math.max(0.0001, Number(it.value) || 0), 0) || 1;
          const ratio = leftSum / sum;
          if (r.w >= r.h) {
            place(left, { x: r.x, y: r.y, w: r.w * ratio, h: r.h });
            place(right, { x: r.x + r.w * ratio, y: r.y, w: r.w * (1 - ratio), h: r.h });
          } else {
            place(left, { x: r.x, y: r.y, w: r.w, h: r.h * ratio });
            place(right, { x: r.x, y: r.y + r.h * ratio, w: r.w, h: r.h * (1 - ratio) });
          }
        };
        place(items, rect);
      }
      return out;
    }

    _applyTreemapClasses() {
      const q = this.query;
      const selected = this.selectedId;
      const matched = new Set();
      if (q) for (const n of this.visNodes) if (this._nodeMatches(n)) matched.add(n.id);
      this.els.svg?.querySelectorAll('.cm-tm-cell').forEach((rect) => {
        const id = rect.getAttribute('data-id');
        rect.classList.toggle('selected', id === selected);
        rect.classList.toggle('dimmed', !!q && !matched.has(id));
        if (q) rect.style.opacity = matched.has(id) ? '1' : '0.2';
        else rect.style.opacity = '';
      });
    }

    _showTip(text, ev) {
      const tip = this.els.tip;
      if (!tip) return;
      tip.textContent = text;
      tip.classList.remove('hidden');
      this._moveTip(ev);
    }

    _moveTip(ev) {
      const tip = this.els.tip;
      const stage = this.els.stage;
      if (!tip || !stage) return;
      const r = stage.getBoundingClientRect();
      const x = Math.min(r.width - 190, Math.max(8, ev.clientX - r.left + 12));
      const y = Math.min(r.height - 54, Math.max(8, ev.clientY - r.top + 12));
      tip.style.left = x + 'px';
      tip.style.top = y + 'px';
      tip.style.maxWidth = Math.min(340, r.width - x - 8) + 'px';
    }

    _hideTip() { this.els.tip?.classList.add('hidden'); }

    _renderSideDefault() {
      const side = this.els.side;
      if (!side) return;
      const s = (this.data && this.data.stats) || {};
      const dirs = new Map();
      for (const n of (this.visNodes.length ? this.visNodes : (this.data?.nodes || []))) {
        const d = n.topDir || '(root)';
        dirs.set(d, (dirs.get(d) || 0) + 1);
      }
      const legend = Array.from(dirs.entries()).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([d, c]) => {
        const col = this.dirColors.get(d) || PALETTE[hashStr(d) % PALETTE.length];
        return `<span><i style="background:${col}"></i>${esc(d)} <b>${c}</b></span>`;
      }).join('');
      const key = (this.data && Array.isArray(this.data.keySymbols) ? this.data.keySymbols : []).slice(0, 10).map((ks) => (
        `<button type="button" class="cm-link-item" data-select-path="${esc(ks.path)}" title="${esc(ks.path)}:${ks.line}"><code>${esc(ks.kind ? ks.kind + ' ' : '')}${esc(ks.name)}</code><em>ссылок ${ks.ext || 0}</em></button>`
      )).join('');
      side.innerHTML =
        `<h3>Карта кода</h3>` +
        `<div class="cm-side-desc">Узлы — файлы рабочей папки, размер — важность по связности, цвет — верхняя папка. Рёбра показывают, кто ссылается на символы кого. Режимы: граф связей, Treemap, «Орбита» и «Призма». Клик по файлу откроет его детали.</div>` +
        `<div class="cm-kv">` +
          `<span>Файлов в индексе</span><b>${fmtInt(s.files || 0)}</b>` +
          `<span>Символов</span><b>${fmtInt(s.symbols || 0)}</b>` +
          `<span>Узлов на карте</span><b>${fmtInt(s.nodes || (this.data && this.data.nodes ? this.data.nodes.length : 0))}</b>` +
          `<span>Связей</span><b>${fmtInt(s.links || 0)}</b>` +
          `<span>Ветка</span><b>${esc(s.branch || '—')}</b>` +
        `</div>` +
        (legend ? `<h4>Папки</h4><div class="cm-legend">${legend}</div>` : '') +
        (key ? `<h4>Ключевые символы</h4><div class="cm-sym-list">${key}</div>` : '');
      side.querySelectorAll('[data-select-path]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const path = btn.getAttribute('data-select-path');
          const node = this.nodeById.get(path);
          if (node) this.selectNode(node.id);
        });
      });
    }

    _renderSideNode(node) {
      const side = this.els.side;
      if (!side || !node) return;
      const links = this.data && Array.isArray(this.data.links) ? this.data.links : [];
      const incoming = links.filter((l) => l.target === node.id).sort((a, b) => b.weight - a.weight).slice(0, 20);
      const outgoing = links.filter((l) => l.source === node.id).sort((a, b) => b.weight - a.weight).slice(0, 20);
      const color = this.dirColors.get(node.topDir || '(root)') || PALETTE[0];
      const syms = (node.symbols || []).slice(0, 20).map((s) => (
        `<button type="button" class="cm-sym" data-sym="${esc(s.name)}" title="Искать символ «${esc(s.name)}»"><code>${esc(s.name)}</code><em>${esc(s.kind || '')} · стр ${s.line || '?'} · ссылок ${s.refs || 0}</em></button>`
      )).join('');
      const linkList = (list, dir) => list.map((l) => {
        const otherId = dir === 'in' ? l.source : l.target;
        const other = this.nodeById.get(otherId);
        const symsText = (l.symbols || []).slice(0, 4).map((s) => s.name).join(', ');
        return `<button type="button" class="cm-link-item" data-goto="${esc(otherId)}" title="${esc(otherId)}${symsText ? '\nсимволы: ' + esc(symsText) : ''}"><code>${esc((other && other.name) || otherId)}</code><em>${dir === 'in' ? '←' : '→'} ${l.weight}${symsText ? ' · ' + esc(trunc(symsText, 24)) : ''}</em></button>`;
      }).join('');
      side.innerHTML =
        `<h3>${esc(node.name || node.path)}</h3>` +
        `<div class="cm-side-path">${esc(node.path)}</div>` +
        `<div class="cm-kv">` +
          `<span>Важность</span><b>${fmtInt(node.score)} · #${node.rank || '?'}</b>` +
          `<span>Строк / размер</span><b>${fmtInt(node.lines || 0)} · ${fmtBytes(node.bytes || 0)}</b>` +
          `<span>Входящие / исходящие</span><b>${fmtInt(node.incoming || 0)} / ${fmtInt(node.outgoing || 0)}</b>` +
          `<span>Папка</span><b style="color:${color}">${esc(node.topDir || '(root)')}</b>` +
        `</div>` +
        `<button type="button" class="btn cm-open-btn" id="cmOpenFile">Открыть файл</button>` +
        (syms ? `<h4>Символы файла</h4><div class="cm-sym-list">${syms}</div>` : '') +
        (incoming.length ? `<h4>Входящие ссылки (${incoming.length})</h4><div class="cm-link-list">${linkList(incoming, 'in')}</div>` : '') +
        (outgoing.length ? `<h4>Исходящие ссылки (${outgoing.length})</h4><div class="cm-link-list">${linkList(outgoing, 'out')}</div>` : '') +
        (!syms && !incoming.length && !outgoing.length ? `<div class="cm-side-empty">Изолированный файл: нет символов и связей с другими файлами.</div>` : '');
      side.querySelector('#cmOpenFile')?.addEventListener('click', () => this.onOpenFile(node.path, node));
      side.querySelectorAll('[data-goto]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const id = btn.getAttribute('data-goto');
          if (this.nodeById.has(id)) this.selectNode(id);
        });
      });
      side.querySelectorAll('[data-sym]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const name = btn.getAttribute('data-sym') || '';
          if (this.els.search) this.els.search.value = name;
          this.query = name.trim().toLowerCase();
          this.applyFilters();
        });
      });
    }

    _download(filename, content, mime) {
      try {
        const blob = new Blob([content], { type: mime || 'application/octet-stream' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => { try { URL.revokeObjectURL(url); } catch { /* */ } }, 1500);
      } catch { /* */ }
    }

    _exportPrismSvgMarkup() {
      const track = this.els.prismTrack;
      if (!track) return '';
      const tr = track.getBoundingClientRect();
      const width = Math.max(1, Math.ceil(track.scrollWidth || tr.width || W));
      const height = Math.max(1, Math.ceil(track.scrollHeight || tr.height || H));
      const cols = track.querySelectorAll('.cm-prism-col');
      const colLayer = [], ribbonLayer = [], cardLayer = [];
      cols.forEach((col) => {
        const r = col.getBoundingClientRect();
        const x = r.left - tr.left, y = r.top - tr.top, w = r.width, h = r.height;
        const color = col.style.getPropertyValue('--col-color') || PALETTE[0];
        colLayer.push(`<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" rx="14" fill="#f7f9fc" stroke="#dbe4f0"/>`);
        colLayer.push(`<rect x="${(x + 10).toFixed(1)}" y="${y.toFixed(1)}" width="${Math.max(0, w - 20).toFixed(1)}" height="2.4" rx="1.2" fill="${color}"/>`);
        colLayer.push(`<circle cx="${(x + 16).toFixed(1)}" cy="${(y + 17).toFixed(1)}" r="3.6" fill="${color}"/>`);
        const nameEl = col.querySelector('.cm-prism-col-name');
        const countEl = col.querySelector('.cm-prism-col-count');
        colLayer.push(`<text x="${(x + 25).toFixed(1)}" y="${(y + 20.5).toFixed(1)}" font-family="'Segoe UI',system-ui,sans-serif" font-size="11.5" font-weight="700" fill="#14213a">${esc(trunc(nameEl ? nameEl.textContent : '', 22))}</text>`);
        if (countEl) colLayer.push(`<text x="${(x + w - 10).toFixed(1)}" y="${(y + 20.5).toFixed(1)}" text-anchor="end" font-family="Consolas,Menlo,monospace" font-size="9" fill="#8a97aa">${esc(countEl.textContent || '')}</text>`);
      });
      for (const item of this.prismRibbonEls) {
        const el = item.el;
        ribbonLayer.push(`<path d="${esc(el.getAttribute('d') || '')}" fill="none" stroke="${esc(el.getAttribute('stroke') || '#4f8cff')}" stroke-width="${esc(el.getAttribute('stroke-width') || '1')}" stroke-linecap="round" opacity="${esc(el.getAttribute('opacity') || '0.25')}"/>`);
      }
      cols.forEach((col) => {
        col.querySelectorAll('.cm-prism-card').forEach((cardEl) => {
          const n = this.nodeById.get(cardEl.getAttribute('data-id'));
          if (!n) return;
          const r = cardEl.getBoundingClientRect();
          const x = r.left - tr.left, y = r.top - tr.top, w = r.width, h = r.height;
          const color = this.dirColors.get(n.topDir || '(root)') || PALETTE[0];
          cardLayer.push(`<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" rx="9" fill="#ffffff" stroke="#dbe4f0"/>`);
          cardLayer.push(`<rect x="${x.toFixed(1)}" y="${(y + 1).toFixed(1)}" width="3" height="${Math.max(0, h - 2).toFixed(1)}" rx="1.5" fill="${color}"/>`);
          cardLayer.push(`<text x="${(x + 10).toFixed(1)}" y="${(y + 15).toFixed(1)}" font-family="Consolas,Menlo,monospace" font-size="10" font-weight="600" fill="#14213a">${esc(trunc(n.name || n.path, Math.max(8, Math.floor((w - 18) / 6.2))))}</text>`);
          cardLayer.push(`<text x="${(x + 10).toFixed(1)}" y="${(y + 27).toFixed(1)}" font-family="'Segoe UI',system-ui,sans-serif" font-size="8.6" fill="#6b7a90">${esc('важность ' + fmtInt(n.score) + ' · вх. ' + (n.incoming || 0) + ' · исх. ' + (n.outgoing || 0))}</text>`);
          const syms = (n.symbols || []).slice(0, 2).map((s) => s.name).join(', ');
          if (syms) cardLayer.push(`<text x="${(x + 10).toFixed(1)}" y="${(y + 39).toFixed(1)}" font-family="Consolas,Menlo,monospace" font-size="8.2" fill="#8a97aa">${esc(trunc(syms, Math.max(8, Math.floor((w - 18) / 5.4))))}</text>`);
        });
      });
      return `<svg xmlns="${NS}" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
        `<rect x="0" y="0" width="${width}" height="${height}" fill="#f3f6fb"/>` +
        colLayer.join('') + ribbonLayer.join('') + cardLayer.join('') + '</svg>';
    }

    _exportSvgMarkup() {
      if (this.mode === 'prism') return this._exportPrismSvgMarkup();
      const svg = this.els.svg;
      if (!svg) return '';
      const clone = svg.cloneNode(true);
      clone.setAttribute('xmlns', NS);
      clone.setAttribute('width', String(W));
      clone.setAttribute('height', String(H));
      clone.setAttribute('viewBox', `0 0 ${W} ${H}`);
      const style = document.createElementNS(NS, 'style');
      style.textContent = 'text{font-family:Consolas,Menlo,monospace}' +
        '.cm-node-label{font-size:9.5px;fill:#6b7280;text-anchor:middle}' +
        '.cm-tm-label{font-size:10px;fill:#fff;paint-order:stroke;stroke:rgba(0,0,0,.35);stroke-width:2px}' +
        '.cm-tm-group-label{font-size:9.5px;font-weight:600}.cm-link{stroke-linecap:round}' +
        '.cm-orbit-grid{fill:none;stroke:#c7d2e4;stroke-width:1;stroke-dasharray:2 6}.cm-orbit-grid.solid{stroke-dasharray:none}' +
        '.cm-orbit-arc{fill:none;stroke-width:5;stroke-linecap:round;opacity:.45}' +
        '.cm-orbit-folder{font-family:system-ui,sans-serif;font-size:11px;font-weight:700;paint-order:stroke;stroke:#fff;stroke-width:3px;stroke-linejoin:round}' +
        '.cm-orbit-count{font-family:monospace;font-size:9px;fill:#8a97aa;paint-order:stroke;stroke:#fff;stroke-width:3px}' +
        '.cm-orbit-edge{fill:none;stroke-linecap:round;pointer-events:none}.cm-orbit-edge.hot{opacity:.92}.cm-orbit-edge.dim{opacity:.04}' +
        '.cm-orbit-node .dot{stroke:#fff;stroke-width:1.5}.cm-orbit-node .halo{fill:none;stroke-width:1.4;opacity:0}.cm-orbit-node.selected .halo{opacity:.88}' +
        '.cm-orbit-node.dimmed{opacity:.14}' +
        '.cm-orbit-label{font-family:monospace;font-size:8.5px;fill:#5b6b82;paint-order:stroke;stroke:#fff;stroke-width:3px;opacity:0}.cm-orbit-label.show{opacity:1}.cm-orbit-label.dimmed{opacity:.12}' +
        '.cm-orbit-center-disc{fill:#fff;stroke:#d5deec}.cm-orbit-center-big{font-family:system-ui,sans-serif;font-size:28px;font-weight:800;fill:#1d1d1f;text-anchor:middle}' +
        '.cm-orbit-center-sub{font-family:system-ui,sans-serif;font-size:9px;font-weight:700;fill:#6e6e73;text-anchor:middle}' +
        '.cm-orbit-center-small{font-family:monospace;font-size:8.8px;fill:#9aa6b8;text-anchor:middle}';
      clone.insertBefore(style, clone.firstChild);
      return new XMLSerializer().serializeToString(clone);
    }

    exportSvgFile() {
      if (!this.data) return;
      const ws = ((this.data.stats && this.data.stats.workspace) || this.data.workspace || 'workspace').split(/[\\/]/).filter(Boolean).pop() || 'workspace';
      this._download(`infinity-agent-code-map-${ws}.svg`, this._exportSvgMarkup(), 'image/svg+xml;charset=utf-8');
    }

    exportHtmlFile() {
      if (!this.data) return;
      const ws = ((this.data.stats && this.data.stats.workspace) || this.data.workspace || 'workspace');
      const svg = this._exportSvgMarkup();
      const modeName = ({ graph: 'граф связей', treemap: 'Treemap', orbit: 'Орбита', prism: 'Призма' })[this.mode] || this.mode;
      const stats = ((this.data.stats && this.data.stats.files) || 0) + ' файлов · ' + ((this.data.stats && this.data.stats.symbols) || 0) + ' символов · ' + ((this.data.links || []).length) + ' связей · режим: ' + modeName;
      const html = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>Карта кода — ${esc(ws)}</title><style>body{margin:0;background:#eef2f8;color:#19212e;font-family:system-ui,Segoe UI,sans-serif}h1{font-size:20px;margin:18px 22px 4px}p{margin:0 22px 14px;color:#5d6b80;font-size:13px}.wrap{margin:0 22px 22px;background:#fff;border:1px solid #dfe6f0;border-radius:14px;overflow:hidden}svg{display:block;width:100%;height:auto}@media(prefers-color-scheme:dark){body{background:#0b0f16;color:#edf1f8}p{color:#9aa8bb}.wrap{background:#131923;border-color:rgba(255,255,255,.09)}}</style></head><body><h1>Карта кода — ${esc(ws)}</h1><p>${esc(stats)}</p><div class="wrap">${svg}</div></body></html>`;
      const base = String(ws).split(/[\\/]/).filter(Boolean).pop() || 'workspace';
      this._download(`infinity-agent-code-map-${base}.html`, html, 'text/html;charset=utf-8');
    }
  }

  window.CodeMapGraphView = CodeMapGraphView;
})();
