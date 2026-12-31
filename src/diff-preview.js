'use strict';
/**
 * Компактное diff-превью для карточек инструментов (write_file / edit_file / multi_edit):
 * какие строки кода удалены (красные) и какие добавлены (зелёные).
 * Возвращает структуру для отображения в UI и хранения в истории сессии:
 *   { path, created, added, removed, lines: [{ t: 'ctx'|'add'|'del'|'gap', n?, text }], truncated, omitted }
 */
const MAX_PREVIEW_LINES = 220;
const MAX_PREVIEW_CHARS = 24000;
const MAX_LINE_LEN = 400;
const CONTEXT_LINES = 2;
const LCS_CELL_LIMIT = 600000;

function toLines(text) {
  const raw = String(text === undefined || text === null ? '' : text);
  if (!raw) return [];
  const s = raw.replace(/\r\n?/g, '\n');
  const lines = s.split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Построчный diff (LCS) с обрезкой общего префикса/суффикса; при слишком большом блоке — полная замена. */
function buildOps(a, b) {
  const ops = [];
  const n = a.length;
  const m = b.length;
  let pre = 0;
  while (pre < n && pre < m && a[pre] === b[pre]) { ops.push({ t: 'ctx', text: a[pre] }); pre++; }
  let suf = 0;
  while (suf < n - pre && suf < m - pre && a[n - 1 - suf] === b[m - 1 - suf]) suf++;
  const A = a.slice(pre, n - suf);
  const B = b.slice(pre, m - suf);
  const la = A.length;
  const lb = B.length;
  if (la && lb && la * lb <= LCS_CELL_LIMIT) {
    const w = lb + 1;
    const dp = new Uint32Array((la + 1) * w);
    for (let i = la - 1; i >= 0; i--) {
      for (let j = lb - 1; j >= 0; j--) {
        dp[i * w + j] = A[i] === B[j]
          ? dp[(i + 1) * w + j + 1] + 1
          : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < la && j < lb) {
      if (A[i] === B[j]) { ops.push({ t: 'ctx', text: A[i] }); i++; j++; }
      else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) { ops.push({ t: 'del', text: A[i] }); i++; }
      else { ops.push({ t: 'add', text: B[j] }); j++; }
    }
    while (i < la) { ops.push({ t: 'del', text: A[i] }); i++; }
    while (j < lb) { ops.push({ t: 'add', text: B[j] }); j++; }
  } else {
    // Слишком большой изменённый блок: показываем удалённые строки, затем добавленные
    for (const line of A) ops.push({ t: 'del', text: line });
    for (const line of B) ops.push({ t: 'add', text: line });
  }
  for (let k = 0; k < suf; k++) ops.push({ t: 'ctx', text: a[n - suf + k] });
  return ops;
}

function clipLine(text) {
  const s = String(text === undefined || text === null ? '' : text);
  return s.length > MAX_LINE_LEN ? s.slice(0, MAX_LINE_LEN) + '…' : s;
}

/**
 * @param {{ before?: string, after?: string, path?: string, created?: boolean, existedBefore?: boolean, tool?: string }} opts
 * @returns {null | { path: string, created: boolean, added: number, removed: number, lines: Array<{t:string,n?:number,text:string}>, truncated: boolean, omitted: number }}
 */
function buildChangePreview({ before = '', after = '', path = '', existedBefore = true, created = false } = {}) {
  const a = toLines(before);
  const b = toLines(after);
  if (!a.length && !b.length) return null;
  const ops = buildOps(a, b);
  let added = 0;
  let removed = 0;
  // Нумерация строк: для ctx/add — новая строка, для del — старая
  let oldNo = 0;
  let newNo = 0;
  const numbered = ops.map((op) => {
    if (op.t === 'ctx') { oldNo++; newNo++; return { t: 'ctx', n: newNo, text: op.text }; }
    if (op.t === 'del') { oldNo++; removed++; return { t: 'del', n: oldNo, text: op.text }; }
    newNo++; added++;
    return { t: 'add', n: newNo, text: op.text };
  });
  if (!added && !removed) return null;

  // Группируем изменения с CONTEXT_LINES строками контекста вокруг, между группами — разделитель «…»
  const changedIdx = [];
  for (let i = 0; i < numbered.length; i++) if (numbered[i].t !== 'ctx') changedIdx.push(i);
  const ranges = [];
  for (const idx of changedIdx) {
    const s = Math.max(0, idx - CONTEXT_LINES);
    const e = Math.min(numbered.length - 1, idx + CONTEXT_LINES);
    const last = ranges[ranges.length - 1];
    if (last && s <= last.e + 1) { if (e > last.e) last.e = e; }
    else ranges.push({ s, e });
  }
  const display = [];
  for (let r = 0; r < ranges.length; r++) {
    if (r > 0) display.push({ t: 'gap', text: '' });
    for (let i = ranges[r].s; i <= ranges[r].e; i++) display.push(numbered[i]);
  }

  // Ограничиваем объём превью (строки и символы)
  const lines = [];
  let chars = 0;
  let shown = 0;
  let truncated = false;
  for (const ln of display) {
    if (lines.length >= MAX_PREVIEW_LINES) { truncated = true; break; }
    if (ln.t === 'gap') { lines.push({ t: 'gap', text: '…' }); continue; }
    const text = clipLine(ln.text);
    if (chars + text.length + 12 > MAX_PREVIEW_CHARS) { truncated = true; break; }
    chars += text.length + 12;
    lines.push({ t: ln.t, n: ln.n, text });
    shown++;
  }
  const totalLines = display.filter((x) => x.t !== 'gap').length;
  const omitted = truncated ? Math.max(0, totalLines - shown) : 0;
  return {
    path: String(path || ''),
    created: !!(created || existedBefore === false),
    added,
    removed,
    lines,
    truncated: !!(truncated || omitted > 0),
    omitted,
  };
}

module.exports = { buildChangePreview, toLines, MAX_PREVIEW_LINES, MAX_PREVIEW_CHARS, MAX_LINE_LEN };
