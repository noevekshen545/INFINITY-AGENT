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
        empty: document.getElementById('cmEmpty'),
        tip: document.getElementById('cmTip'),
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
      this.layoutSig = '';
      this.loadSeq = 0;
      this.loading = false;
      this.dirColors = new Map();
      this.drag = null;
      this.pan = null;
      this._bind();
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
          if (this.mode !== 'graph') return;
          ev.preventDefault();
          const rect = e.svg.getBoundingClientRect();
          if (!rect.width || !rect.height) return;
          const mx = ((ev.clientX - rect.left) / rect.width) * W;
          const my = ((ev.clientY - rect.top) / rect.height) * H;
          const factor = ev.deltaY < 0 ? 1.12 : 1 / 1.12;
          const k0 = this.transform.k;
          const k = Math.max(0.25, Math.min(4, k0 * factor));
          const wx = (mx - this.transform.x) / k0;
          const wy = (my - this.transform.y) / k0;
          this.transform = { k, x: mx - wx * k, y: my - wy * k };
          this._applyTransform();
        }, { passive: false });
        e.svg.addEventListener('pointerdown', (ev) => {
          if (this.mode !== 'graph') return;
          if (ev.button !== 0) return;
          if (ev.target && ev.target.closest && ev.target.closest('.cm-node')) return;
          const rect = e.svg.getBoundingClientRect();
          if (!rect.width || !rect.height) return;
          this.pan = { lastX: ev.clientX, lastY: ev.clientY, moved: false };
          e.svg.classList.add('cm-panning');
          try { e.svg.setPointerCapture(ev.pointerId); } catch { /* */ }
        });
        e.svg.addEventListener('pointermove', (ev) => {
          if (this.mode !== 'graph') return;
          const rect = e.svg.getBoundingClientRect();
          if (!rect.width || !rect.height) return;
          if (this.drag && this.drag.id) {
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
            this.transform.x += dx; this.transform.y += dy;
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
          if (this.mode !== 'graph') return;
          if (ev.target && ev.target.closest && ev.target.closest('.cm-node')) return;
          this.transform = { k: 1, x: 0, y: 0 };
          this._applyTransform();
        });
      }
      if (e.stage) {
        e.stage.addEventListener('mouseleave', () => this._hideTip());
      }
    }

    setMode(mode) {
      const next = mode === 'treemap' ? 'treemap' : 'graph';
      if (this.mode === next) return;
      this.mode = next;
      this.selectedId = '';
      this._hideTip();
      document.querySelectorAll('#codeMapModal [data-cm-mode]').forEach((b) => {
        const on = b.dataset.cmMode === next;
        b.classList.toggle('active', on);
        b.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      this.applyFilters();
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
      if (this.els.svg) this.els.svg.innerHTML = '';
      this.visNodes = []; this.visLinks = []; this.nodeEls.clear(); this.linkEls = [];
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
      const visibleIds = new Set(nodes.map((n) => n.id));
      if (this.selectedId && !visibleIds.has(this.selectedId)) this.selectedId = '';
      if (this.mode === 'graph') this._renderGraph(!!initial);
      else this._renderTreemap();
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
      if (vp) vp.setAttribute('transform', `translate(${this.transform.x} ${this.transform.y}) scale(${this.transform.k})`);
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
      const svg = this.els.svg;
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

    selectNode(id) {
      if (!this.nodeById.has(id)) return;
      this.selectedId = id;
      if (this.mode === 'graph') this._applyGraphClasses();
      else this._applyTreemapClasses();
      this._renderSideNode(this.nodeById.get(id));
    }

    _renderTreemap() {
      const svg = this.els.svg;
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
        `<div class="cm-side-desc">Узлы — файлы рабочей папки, размер — важность по связности, цвет — верхняя папка. Рёбра показывают, кто ссылается на символы кого. Клик по файлу откроет его детали.</div>` +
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
          if (node) {
            this.selectedId = node.id;
            if (this.mode === 'graph') this._applyGraphClasses();
            else this._applyTreemapClasses();
            this._renderSideNode(node);
          }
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

    _exportSvgMarkup() {
      const svg = this.els.svg;
      if (!svg) return '';
      const clone = svg.cloneNode(true);
      clone.setAttribute('xmlns', NS);
      clone.setAttribute('width', String(W));
      clone.setAttribute('height', String(H));
      clone.setAttribute('viewBox', `0 0 ${W} ${H}`);
      const style = document.createElementNS(NS, 'style');
      style.textContent = 'text{font-family:Consolas,Menlo,monospace}.cm-node-label{font-size:9.5px;fill:#6b7280;text-anchor:middle}.cm-tm-label{font-size:10px;fill:#fff;paint-order:stroke;stroke:rgba(0,0,0,.35);stroke-width:2px}.cm-tm-group-label{font-size:9.5px;font-weight:600}.cm-link{stroke-linecap:round}';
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
      const stats = ((this.data.stats && this.data.stats.files) || 0) + ' файлов · ' + ((this.data.stats && this.data.stats.symbols) || 0) + ' символов · ' + ((this.data.links || []).length) + ' связей · режим: ' + this.mode;
      const html = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>Карта кода — ${esc(ws)}</title><style>body{margin:0;background:#eef2f8;color:#19212e;font-family:system-ui,Segoe UI,sans-serif}h1{font-size:20px;margin:18px 22px 4px}p{margin:0 22px 14px;color:#5d6b80;font-size:13px}.wrap{margin:0 22px 22px;background:#fff;border:1px solid #dfe6f0;border-radius:14px;overflow:hidden}svg{display:block;width:100%;height:auto}@media(prefers-color-scheme:dark){body{background:#0b0f16;color:#edf1f8}p{color:#9aa8bb}.wrap{background:#131923;border-color:rgba(255,255,255,.09)}}</style></head><body><h1>Карта кода — ${esc(ws)}</h1><p>${esc(stats)}</p><div class="wrap">${svg}</div></body></html>`;
      const base = String(ws).split(/[\\/]/).filter(Boolean).pop() || 'workspace';
      this._download(`infinity-agent-code-map-${base}.html`, html, 'text/html;charset=utf-8');
    }
  }

  window.CodeMapGraphView = CodeMapGraphView;
})();
