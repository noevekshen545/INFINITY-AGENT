'use strict';
/** Лёгкий рендер Markdown → HTML для встроенного просмотрщика (без зависимостей). */

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
function escAttr(s) {
  return escapeHtml(s).replace(/'/g, '&#39;');
}
function safeUrl(u) {
  const s = String(u || '').trim();
  if (/^(https?:|mailto:|#|\/|\.\.?\/)/i.test(s)) return s;
  if (/^[a-z0-9.-]+\.[a-z]{2,}/i.test(s)) return 'https://' + s;
  return '';
}

function inline(text) {
  const codes = [];
  let s = String(text == null ? '' : text).replace(/`([^`]+)`/g, (m, c) => {
    codes.push(`<code>${escapeHtml(c)}</code>`);
    return `\u0000C${codes.length - 1}\u0000`;
  });
  s = escapeHtml(s);
  // изображения
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+&quot;([^&]*)&quot;)?\)/g, (m, alt, url, title) => {
    const safe = safeUrl(url);
    if (!safe) return m;
    return `<img src="${escAttr(safe)}" alt="${escAttr(alt)}"${title ? ` title="${escAttr(title)}"` : ''} loading="lazy">`;
  });
  // ссылки
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+&quot;([^&]*)&quot;)?\)/g, (m, label, url, title) => {
    const safe = safeUrl(url);
    if (!safe) return m;
    return `<a href="${escAttr(safe)}"${title ? ` title="${escAttr(title)}"` : ''}>${label}</a>`;
  });
  // выделения
  s = s.replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>');
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/__([^_]+)__/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, '$1<em>$2</em>');
  s = s.replace(/(^|[^\w])_([^_\n]+)_(?!\w)/g, '$1<em>$2</em>');
  s = s.replace(/~~([^~]+)~~/g, '<s>$1</s>');
  return s.replace(/\u0000C(\d+)\u0000/g, (m, i) => codes[+i] || '');
}

const BLOCK_START = /^\s*(#{1,6}\s|```|>\s?|[-*+]\s|\d+[.)]\s|\|)/;

function markdownToHtml(md) {
  const lines = String(md || '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    // fenced code
    const fence = line.match(/^\s*```(\S*)\s*$/);
    if (fence) {
      const lang = fence[1] || '';
      const code = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) { code.push(lines[i]); i++; }
      i++;
      out.push(`<pre><code${lang ? ` class="lang-${escAttr(lang)}"` : ''}>${escapeHtml(code.join('\n'))}</code></pre>`);
      continue;
    }
    // horizontal rule
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { out.push('<hr>'); i++; continue; }
    // heading
    const h = line.match(/^\s*(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (h) {
      const lv = Math.min(h[1].length, 6);
      out.push(`<h${lv}>${inline(h[2])}</h${lv}>`);
      i++;
      continue;
    }
    // table
    if (/^\s*\|/.test(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
      const splitRow = (r) => {
        let s = r.trim();
        if (s.startsWith('|')) s = s.slice(1);
        if (s.endsWith('|')) s = s.slice(0, -1);
        return s.split('|').map((c) => c.trim());
      };
      const head = splitRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && /^\s*\|/.test(lines[i])) { rows.push(splitRow(lines[i])); i++; }
      out.push(
        `<div class="table-wrap"><table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead>` +
        `<tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`
      );
      continue;
    }
    // blockquote
    if (/^\s*>\s?/.test(line)) {
      const q = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) { q.push(lines[i].replace(/^\s*>\s?/, '')); i++; }
      out.push(`<blockquote>${markdownToHtml(q.join('\n'))}</blockquote>`);
      continue;
    }
    // lists
    const ul = line.match(/^\s*([-*+])\s+(.*)$/);
    const ol = line.match(/^\s*(\d+)[.)]\s+(.*)$/);
    if (ul || ol) {
      const ordered = !!ol;
      const items = [];
      while (i < lines.length) {
        const m = ordered ? lines[i].match(/^\s*(\d+)[.)]\s+(.*)$/) : lines[i].match(/^\s*([-*+])\s+(.*)$/);
        if (!m) break;
        let item = m[2];
        item = item.replace(/^\[( |x|X)\]\s+/, (mm, c) => (c !== ' ' ? '☑ ' : '☐ '));
        items.push(item);
        i++;
      }
      const tag = ordered ? 'ol' : 'ul';
      out.push(`<${tag}>${items.map((t) => `<li>${inline(t)}</li>`).join('')}</${tag}>`);
      continue;
    }
    // blank
    if (!line.trim()) { i++; continue; }
    // paragraph
    const para = [];
    while (i < lines.length && lines[i].trim() && !BLOCK_START.test(lines[i]) && !/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(lines[i])) {
      para.push(lines[i]);
      i++;
    }
    if (para.length) out.push(`<p>${para.map(inline).join('<br>')}</p>`);
    else i++;
  }
  return out.join('\n');
}

const PAGE_CSS = `
:root { color-scheme: light; }
* { box-sizing: border-box; }
body { margin: 0; background: #fff; color: #1d1d1f; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; font-size: 15px; line-height: 1.65; }
article.md { max-width: 920px; margin: 0 auto; padding: 34px 36px 70px; }
h1, h2, h3, h4, h5, h6 { font-weight: 650; line-height: 1.3; letter-spacing: -.2px; }
h1 { font-size: 28px; margin: .3em 0 .5em; }
h2 { font-size: 22px; margin: 1.45em 0 .5em; padding-bottom: .28em; border-bottom: 1px solid #e5e5ea; }
h3 { font-size: 18px; margin: 1.25em 0 .4em; }
h4 { font-size: 16px; margin: 1.1em 0 .35em; }
p { margin: .65em 0; }
ul, ol { margin: .5em 0; padding-left: 1.6em; }
li { margin: .25em 0; }
strong { font-weight: 650; }
a { color: #0071e3; text-decoration: none; }
a:hover { text-decoration: underline; }
code { font-family: ui-monospace, 'Cascadia Code', Consolas, monospace; font-size: .9em; background: #f2f2f7; padding: 2px 5px; border-radius: 5px; }
pre { background: #1d1d1f; color: #f5f5f7; padding: 14px 16px; border-radius: 12px; overflow: auto; line-height: 1.5; }
pre code { background: transparent; padding: 0; color: inherit; font-size: 12.5px; }
blockquote { margin: .8em 0; padding: .45em 1em; border-left: 4px solid #0071e3; background: #f5f8ff; border-radius: 0 8px 8px 0; color: #3a3a3c; }
blockquote p { margin: .3em 0; }
hr { border: none; border-top: 1px solid #e5e5ea; margin: 1.5em 0; }
img { max-width: 100%; height: auto; border-radius: 8px; }
.table-wrap { overflow-x: auto; margin: .8em 0; }
table { border-collapse: collapse; width: 100%; font-size: 14px; }
th, td { border: 1px solid #e5e5ea; padding: 7px 10px; text-align: left; vertical-align: top; }
th { background: #f5f5f7; font-weight: 600; }
`;

function markdownPage(md, fallbackTitle = 'Документ') {
  const text = String(md || '');
  const h = text.match(/^\s*#\s+(.+?)\s*$/m);
  const title = (h && h[1].trim().slice(0, 120)) || fallbackTitle;
  const body = markdownToHtml(text);
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title><style>${PAGE_CSS}</style></head><body><article class="md">${body}</article></body></html>`;
}

module.exports = { markdownToHtml, markdownPage, escapeHtml };
