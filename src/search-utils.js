'use strict';
/**
 * Общие утилиты поиска: нормализация, стемминг, числительные, совпадения и сниппеты.
 * Используются библиотекой (src/library.js) и ZIM-читателем (src/zim-reader.js).
 */
const { simpleStem, canonicalNumber } = require('./numbers');
const { STOP_WORDS, stem: enStem } = require('./vector');
const { sliceRangeSafe } = require('./textsafe');

/** Нижний регистр, ё→е, схлопнутые пробелы. */
function normText(s) {
  return String(s == null ? '' : s).toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
}

function wordsOf(s) {
  return normText(s).match(/[a-zа-я0-9]+/g) || [];
}

/** Анализ текста для поиска: нормализованная строка, основы слов и числительные. */
function analyze(text) {
  const norm = normText(text);
  const words = norm.match(/[a-zа-я0-9]+/g) || [];
  const stems = new Set();
  const nums = new Set();
  for (const w of words) {
    stems.add(simpleStem(w));
    try { stems.add(enStem(w)); } catch { /* */ }
    const n = canonicalNumber(w);
    if (n !== null) nums.add(n);
  }
  return { norm, words, stems, nums };
}

function parseQuery(query) {
  const raw = normText(query);
  const allWords = raw.match(/[a-zа-я0-9]+/g) || [];
  let words = allWords.filter((w) => !STOP_WORDS.has(w));
  if (!words.length) words = allWords;
  const seen = new Set();
  const terms = [];
  for (const w of words) {
    if (seen.has(w)) continue;
    seen.add(w);
    const stems = new Set([simpleStem(w)]);
    try { stems.add(enStem(w)); } catch { /* */ }
    terms.push({ raw: w, stems, num: canonicalNumber(w) });
  }
  return { raw, terms, rawWords: allWords };
}

function termMatches(an, term) {
  if (term.num !== null && term.num !== undefined && an.nums.has(term.num)) return true;
  for (const st of term.stems) if (st && an.stems.has(st)) return true;
  return false;
}

/** Совпадение запроса с уже проанализированным текстом (или строкой). */
function matchQuery(textOrAnalysis, parsedOrQuery) {
  const an = textOrAnalysis && textOrAnalysis.norm !== undefined ? textOrAnalysis : analyze(textOrAnalysis);
  const parsed = typeof parsedOrQuery === 'string' ? parseQuery(parsedOrQuery) : parsedOrQuery;
  const matched = [];
  for (const term of parsed.terms) if (termMatches(an, term)) matched.push(term.raw);
  const total = parsed.terms.length;
  return {
    matched,
    matchedCount: matched.length,
    total,
    all: total > 0 && matched.length === total,
    coverage: total ? matched.length / total : 0,
    phrase: !!(parsed.raw && parsed.raw.length >= 3 && an.norm.includes(parsed.raw)),
  };
}

function clipSnippet(text, start, end) {
  let s = Math.max(0, Math.floor(start));
  let e = Math.min(text.length, Math.ceil(end));
  // не режем слова/суррогатные пары
  if (s > 0) {
    const sp = text.indexOf(' ', s);
    if (sp > 0 && sp < s + 24) s = sp + 1;
  }
  if (e < text.length) {
    const sp = text.lastIndexOf(' ', e);
    if (sp > e - 24 && sp > s) e = sp;
  }
  const out = sliceRangeSafe(text, s, e).replace(/\s+/g, ' ').trim();
  return (s > 0 ? '…' : '') + out + (e < text.length ? '…' : '');
}

function pickWindows(text, positions, opts = {}) {
  if (!text) return [];
  const before = Number.isFinite(Number(opts.before)) ? Number(opts.before) : 150;
  const after = Number.isFinite(Number(opts.after)) ? Number(opts.after) : 420;
  const max = Math.max(1, Math.min(4, Number(opts.max) || 2));
  const sorted = [...new Set((positions || []).map((p) => Math.max(0, Math.min(text.length - 1, Number(p) || 0))))]
    .sort((a, b) => a - b);
  if (!sorted.length) {
    const fallback = clipSnippet(text, 0, Math.min(text.length, before + after + 120));
    return fallback ? [fallback] : [];
  }
  // сначала берём позиции, вокруг которых больше всего совпадений
  const scored = sorted.map((p) => {
    let density = 0;
    for (const q of sorted) if (Math.abs(q - p) <= Math.max(before, after) * 0.75) density++;
    return { p, density };
  }).sort((a, b) => b.density - a.density || a.p - b.p);
  const chosen = [];
  for (const { p } of scored) {
    const s = Math.max(0, p - before);
    const e = Math.min(text.length, p + after);
    if (chosen.some((w) => !(e < w.s || s > w.e))) continue;
    chosen.push({ s, e });
    if (chosen.length >= max) break;
  }
  chosen.sort((a, b) => a.s - b.s);
  return chosen.map((w) => clipSnippet(text, w.s, w.e)).filter(Boolean);
}

/** Позиции совпадений терминов запроса в тексте (в нижнем регистре, ё→е). */
function matchPositions(text, parsed) {
  const low = String(text || '').toLowerCase().replace(/ё/g, 'е');
  const positions = [];
  if (!low) return positions;
  const re = /[a-zа-я0-9]+/g;
  let m;
  while ((m = re.exec(low))) {
    const w = m[0];
    let ok = false;
    for (const term of parsed.terms) {
      if (term.num !== null && term.num !== undefined && canonicalNumber(w) === term.num) { ok = true; break; }
      if (term.stems.has(simpleStem(w))) { ok = true; break; }
      if (term.raw && term.raw.length >= 4 && (w === term.raw || w.startsWith(term.raw))) { ok = true; break; }
    }
    if (ok) positions.push(m.index);
  }
  if (parsed.raw && parsed.raw.length >= 3) {
    let from = 0;
    while (from < low.length) {
      const p = low.indexOf(parsed.raw, from);
      if (p < 0) break;
      positions.push(p);
      from = p + parsed.raw.length;
    }
  }
  return positions;
}

/** Несколько сниппетов вокруг лучших совпадений. */
function bestSnippets(text, parsedOrQuery, opts = {}) {
  const src = String(text || '').replace(/\r\n?/g, '\n').trim();
  if (!src) return [];
  const parsed = typeof parsedOrQuery === 'string' ? parseQuery(parsedOrQuery) : parsedOrQuery;
  const positions = matchPositions(src, parsed);
  return pickWindows(src, positions, opts);
}

function snippetsForLiteral(text, needle, opts = {}) {
  const src = String(text || '').replace(/\r\n?/g, '\n').trim();
  const nd = normText(needle);
  if (!src || !nd) return pickWindows(src, [], opts);
  const low = src.toLowerCase().replace(/ё/g, 'е');
  const positions = [];
  let from = 0;
  while (from < low.length) {
    const p = low.indexOf(nd, from);
    if (p < 0) break;
    positions.push(p);
    from = p + Math.max(1, nd.length);
  }
  return pickWindows(src, positions, opts);
}

function snippetsForRegex(text, regex, opts = {}) {
  const src = String(text || '').replace(/\r\n?/g, '\n').trim();
  if (!src || !regex) return pickWindows(src, [], opts);
  const flags = regex.flags.includes('g') ? regex.flags : regex.flags + 'g';
  const re = new RegExp(regex.source, flags);
  const positions = [];
  let m;
  let guard = 0;
  while ((m = re.exec(src)) && guard++ < 200) {
    positions.push(m.index);
    if (m[0].length === 0) re.lastIndex++;
  }
  return pickWindows(src, positions, opts);
}

function snippetText(snippets) {
  return (Array.isArray(snippets) ? snippets : []).filter(Boolean).join('\n…\n');
}

module.exports = {
  normText, wordsOf, analyze, parseQuery, termMatches, matchQuery,
  bestSnippets, snippetsForLiteral, snippetsForRegex, snippetText, pickWindows, clipSnippet,
};
