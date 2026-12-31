'use strict';
/**
 * OCR через Tesseract (встроенный в автономную сборку или системный).
 * Поддерживает текст и TSV с координатами строк (для pc_screenshot / pc_mouse).
 */
const { execFile } = require('child_process');
const runtimeTools = require('./runtime-tools');

let _tessCache; // undefined — ещё не искали; null — не найден; объект — найден

function probeTesseract(cmd) {
  return new Promise((resolve) => {
    try {
      execFile(cmd, ['--version'], { timeout: 6000, windowsHide: true, env: runtimeTools.augmentEnv(process.env) }, (err, stdout, stderr) => {
        if (err) return resolve(null);
        const text = String(stdout || '') + '\n' + String(stderr || '');
        const m = /tesseract\s+v?([\d.]+)/i.exec(text);
        resolve({ cmd, version: m ? m[1] : (text.split(/\r?\n/).find((l) => l.trim()) || '').trim() });
      });
    } catch { resolve(null); }
  });
}

/** Найти Tesseract: env → встроенный в runtime → PATH. */
async function findTesseract(force = false) {
  if (!force && _tessCache !== undefined) return _tessCache;
  for (const cmd of runtimeTools.tesseractCommands()) {
    const found = await probeTesseract(cmd);
    if (found) { _tessCache = found; return _tessCache; }
  }
  _tessCache = null;
  return _tessCache;
}

/** Разобрать TSV-вывод Tesseract в строки с центром (cx, cy) в координатах экрана. */
function parseTsv(tsv, offsetX = 0, offsetY = 0) {
  const lines = new Map();
  const rows = String(tsv || '').split(/\r?\n/);
  for (const row of rows.slice(1)) {
    const p = row.split('\t');
    if (p.length < 12) continue;
    const level = Number(p[0]);
    if (level !== 5) continue;
    const text = p.slice(11).join('\t').trim();
    if (!text) continue;
    const key = `${p[1]}-${p[2]}-${p[3]}-${p[4]}`;
    const left = Number(p[6]), top = Number(p[7]), w = Number(p[8]), h = Number(p[9]);
    if (!Number.isFinite(left) || !Number.isFinite(top)) continue;
    const cur = lines.get(key) || { words: [], minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
    cur.words.push(text);
    cur.minX = Math.min(cur.minX, left); cur.minY = Math.min(cur.minY, top);
    cur.maxX = Math.max(cur.maxX, left + w); cur.maxY = Math.max(cur.maxY, top + h);
    lines.set(key, cur);
  }
  const out = [];
  for (const l of lines.values()) {
    if (!l.words.length) continue;
    out.push({
      text: l.words.join(' '),
      cx: Math.round((l.minX + l.maxX) / 2 + offsetX),
      cy: Math.round((l.minY + l.maxY) / 2 + offsetY),
    });
  }
  return out;
}

function runTesseract(cmd, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(cmd, args, {
      timeout: timeoutMs || 45000, windowsHide: true, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8',
      env: runtimeTools.augmentEnv(process.env),
    }, (err, stdout, stderr) => {
      resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

/**
 * Распознать изображение.
 * opts: { lang?: 'rus+eng'|'eng'|..., tsv?: boolean, psm?: string, offsetX?, offsetY?, timeoutMs? }
 */
async function runOcr(imagePath, opts = {}) {
  const tess = await findTesseract();
  if (!tess) return { ok: false, error: 'Tesseract не найден (ни встроенный, ни в PATH)' };
  const wantTsv = opts.tsv !== false;
  const psm = String(opts.psm || '3');
  const langs = opts.lang ? [String(opts.lang)] : ['rus+eng', 'eng', ''];
  let lastErr = '';
  for (const lang of langs) {
    const args = [imagePath, 'stdout', '--psm', psm];
    if (lang) args.push('-l', lang);
    if (wantTsv) args.push('tsv');
    const r = await runTesseract(tess.cmd, args, opts.timeoutMs);
    if (!r.err) {
      if (wantTsv) {
        const lines = parseTsv(r.stdout, Number(opts.offsetX) || 0, Number(opts.offsetY) || 0);
        return { ok: true, engine: 'tesseract', version: tess.version, lines, text: lines.map((l) => l.text).join('\n') };
      }
      return { ok: true, engine: 'tesseract', version: tess.version, text: r.stdout.trim() };
    }
    lastErr = (r.stderr || (r.err && r.err.message) || '').trim().slice(0, 400);
    if (/Failed to load|traineddata|not found|Error opening data file/i.test(lastErr) && lang !== '') continue;
    return { ok: false, engine: 'tesseract', error: lastErr || 'ошибка tesseract' };
  }
  return { ok: false, engine: 'tesseract', error: lastErr || 'OCR не выполнен: нет языковых данных tesseract' };
}

async function tesseractStatus(force = false) {
  const t = await findTesseract(force);
  if (!t) return { available: false };
  return { available: true, cmd: t.cmd, version: t.version, tessdata: runtimeTools.tessdataBundled() || process.env.TESSDATA_PREFIX || '' };
}

module.exports = { parseTsv, findTesseract, runOcr, tesseractStatus };
