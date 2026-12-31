/**
 * INFINITY-AGENT Voice Core — чистые функции для голосового ассистента (без DOM и сети).
 * Используются в public/app.js (window.FerstVoiceCore) и в unit-тестах (require).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.FerstVoiceCore = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const WORD_RE = /[\p{L}\p{N}]+/gu;

  /** Нормализовать текст для сравнения фраз: нижний регистр, ё→е, без пунктуации, одиночные пробелы. */
  function normalizeSpeechText(text) {
    return String(text == null ? '' : text)
      .normalize('NFKC')
      .toLowerCase()
      .replace(/ё/g, 'е')
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /** Разбить текст на слова с сохранением позиций в исходной строке. */
  function tokenizeSpeech(text) {
    const s = String(text == null ? '' : text).normalize('NFKC');
    const out = [];
    WORD_RE.lastIndex = 0;
    let m;
    while ((m = WORD_RE.exec(s))) {
      out.push({
        raw: m[0],
        norm: m[0].toLowerCase().replace(/ё/g, 'е'),
        start: m.index,
        end: m.index + m[0].length,
      });
    }
    return out;
  }

  /** Список фраз из массива или строки (через запятую / перевод строки / точку с запятой). */
  function parsePhraseList(input, opts) {
    const o = opts || {};
    const maxItems = Number(o.maxItems) > 0 ? Number(o.maxItems) : 20;
    const maxLen = Number(o.maxLen) > 0 ? Number(o.maxLen) : 160;
    let parts = [];
    if (Array.isArray(input)) {
      for (const x of input) {
        if (typeof x === 'string') parts.push(...x.split(/[,\n;]+/));
      }
    } else if (typeof input === 'string') {
      parts = input.split(/[,\n;]+/);
    }
    const out = [];
    const seen = new Set();
    for (const raw of parts) {
      const s = String(raw || '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
      const key = s.toLowerCase();
      if (!s || seen.has(key)) continue;
      seen.add(key);
      out.push(s);
      if (out.length >= maxItems) break;
    }
    return out;
  }

  function phraseTokenSequences(phrases) {
    const list = Array.isArray(phrases) ? phrases : parsePhraseList(phrases);
    const out = [];
    for (const p of list) {
      const toks = tokenizeSpeech(p).map((x) => x.norm);
      if (toks.length) out.push({ phrase: String(p), tokens: toks });
    }
    // Длинные фразы проверяем раньше: «ферст привет друг» точнее короткой «ферст привет».
    out.sort((a, b) => b.tokens.length - a.tokens.length);
    return out;
  }

  function matchAt(tokens, seq, at) {
    if (at < 0 || at + seq.length > tokens.length) return false;
    for (let i = 0; i < seq.length; i++) {
      if (tokens[at + i].norm !== seq[i]) return false;
    }
    return true;
  }

  /**
   * Найти фразу активации в начале реплики.
   * Возвращает { phrase, remainder, before, startToken, endToken } или null.
   * remainder — исходный текст после фразы (регистр и пунктуация команд сохраняются).
   */
  function matchWakePhrase(text, phrases, opts) {
    const o = opts || {};
    const maxPrefixWords = Number.isFinite(Number(o.maxPrefixWords)) ? Math.max(0, Number(o.maxPrefixWords)) : 2;
    const tokens = tokenizeSpeech(text);
    if (!tokens.length) return null;
    const seqs = phraseTokenSequences(phrases);
    if (!seqs.length) return null;
    for (let at = 0; at <= Math.min(maxPrefixWords, tokens.length - 1); at++) {
      for (const seq of seqs) {
        if (!matchAt(tokens, seq.tokens, at)) continue;
        const last = tokens[at + seq.tokens.length - 1];
        const remainder = String(text)
          .slice(last.end)
          .replace(/^[\s,.;:!?—–\-)+»"']+/, '')
          .trim();
        return {
          phrase: seq.phrase,
          remainder,
          before: String(text).slice(0, tokens[at].start).trim(),
          startToken: at,
          endToken: at + seq.tokens.length - 1,
        };
      }
    }
    return null;
  }

  const DEFAULT_STOP_PREFIXES = ['пожалуйста', 'эй', 'ферст', 'окей', 'слушай', 'ай', 'ну', 'давай', 'стоп'];

  /**
   * Проверить, является ли реплика стоп-командой («стоп», «хватит», «замолчи» и т.п.).
   * Срабатывает, только если стоп-фраза стоит в начале реплики (допускаются вежливые
   * префиксы вроде «пожалуйста»); «расскажи про стоп-кран» не считается остановкой.
   */
  function matchStopPhrase(text, stopPhrases, opts) {
    const o = opts || {};
    const allowedPrefix = new Set(o.prefixWords || DEFAULT_STOP_PREFIXES);
    const tokens = tokenizeSpeech(text);
    if (!tokens.length) return null;
    const seqs = phraseTokenSequences(stopPhrases);
    if (!seqs.length) return null;
    for (let at = 0; at < tokens.length && at <= 3; at++) {
      if (at > 0 && !tokens.slice(0, at).every((t) => allowedPrefix.has(t.norm))) break;
      for (const seq of seqs) {
        if (!matchAt(tokens, seq.tokens, at)) continue;
        const last = tokens[at + seq.tokens.length - 1];
        // «стоп-кран», «стоп-слово» — часть слова через дефис, а не стоп-команда
        if (/^[-–—][\p{L}\p{N}]/u.test(String(text).slice(last.end))) continue;
        const remainder = String(text)
          .slice(last.end)
          .replace(/^[\s,.;:!?—–\-)+»"']+/, '')
          .trim();
        return { phrase: seq.phrase, remainder, startToken: at, endToken: at + seq.tokens.length - 1 };
      }
    }
    return null;
  }

  /** Очистить ответ агента от Markdown перед озвучиванием. */
  function stripMarkdownForSpeech(text) {
    return String(text == null ? '' : text)
      .replace(/```[\s\S]*?```/g, ' блок кода. ')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/https?:\/\/\S+/g, ' ')
      .replace(/^#{1,6}\s+/gm, '')
      .replace(/[*_~>|]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function splitLongPiece(piece, maxLen) {
    const out = [];
    let rest = String(piece || '').trim();
    while (rest.length > maxLen) {
      let cut = -1;
      const window = rest.slice(0, maxLen + 1);
      // Ищем границу предложения/запятой/пробела в пределах лимита
      const boundaryRe = /[.!?…;:,\s]/g;
      let m;
      while ((m = boundaryRe.exec(window))) {
        if (m.index > 0 && m.index <= maxLen) cut = m.index;
      }
      if (cut < Math.floor(maxLen * 0.4)) cut = window.lastIndexOf(' ');
      if (cut < Math.floor(maxLen * 0.2)) cut = maxLen;
      const chunk = rest.slice(0, cut).trim();
      if (chunk) out.push(chunk);
      rest = rest.slice(cut).replace(/^[\s,.;:!?—–-]+/, '').trim();
    }
    if (rest) out.push(rest);
    return out;
  }

  /**
   * Разбить длинный текст на куски для TTS (по предложениям, при необходимости по словам),
   * каждый кусок не длиннее maxLen. Короткие ответы остаются одним куском.
   */
  function splitTextForSpeech(text, maxLen) {
    const limit = Math.max(40, Math.round(Number(maxLen) || 600));
    const clean = String(text == null ? '' : text).replace(/\r/g, '').trim();
    if (!clean) return [];
    if (clean.length <= limit) return [clean.replace(/\s+/g, ' ')];
    const out = [];
    const paragraphs = clean.split(/\n+/).map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean);
    for (const para of paragraphs) {
      if (para.length <= limit) { out.push(para); continue; }
      // Делим на предложения: конец предложения — .!?… (возможно с кавычкой/скобкой), затем пробел
      const sentences = [];
      let start = 0;
      for (let i = 0; i < para.length; i++) {
        const ch = para[i];
        if (ch === '.' || ch === '!' || ch === '?' || ch === '…') {
          let j = i + 1;
          while (j < para.length && /[»"')]/.test(para[j])) j++;
          if (j >= para.length || /\s/.test(para[j])) {
            const piece = para.slice(start, j).trim();
            if (piece) sentences.push(piece);
            start = j;
            i = j - 1;
          }
        }
      }
      const tail = para.slice(start).trim();
      if (tail) sentences.push(tail);
      let buf = '';
      const flush = () => { if (buf.trim()) out.push(buf.trim()); buf = ''; };
      for (const s of sentences.length ? sentences : [para]) {
        if (s.length > limit) {
          flush();
          for (const pc of splitLongPiece(s, limit)) out.push(pc);
          continue;
        }
        if (!buf) { buf = s; continue; }
        if (buf.length + 1 + s.length <= limit) buf += ' ' + s;
        else { flush(); buf = s; }
      }
      flush();
    }
    return out.filter(Boolean);
  }

  const BROWSER_LANGS = {
    ru: 'ru-RU', en: 'en-US', de: 'de-DE', fr: 'fr-FR', es: 'es-ES', it: 'it-IT',
    pt: 'pt-BR', zh: 'zh-CN', ja: 'ja-JP', ko: 'ko-KR', tr: 'tr-TR', uk: 'uk-UA', kk: 'kk-KZ',
    pl: 'pl-PL', nl: 'nl-NL', cs: 'cs-CZ', sv: 'sv-SE', ar: 'ar-SA', hi: 'hi-IN',
  };

  function languageCode(lang, fallback) {
    const raw = String(lang == null ? '' : lang).trim().toLowerCase().replace(/_/g, '-');
    if (!raw) return fallback || 'ru';
    if (raw === 'auto') return 'auto';
    const base = raw.split('-')[0];
    return /^[a-z]{2,3}$/.test(base) ? base : (fallback || 'ru');
  }

  /** Код языка для Web Speech API: ru → ru-RU, en → en-US и т.п. */
  function browserLang(lang, fallback) {
    const raw = String(lang == null ? '' : lang).trim().replace(/_/g, '-');
    if (!raw) return browserLang(fallback || 'ru', 'ru');
    if (/^[a-z]{2,3}-[a-z]{2}$/i.test(raw)) return raw;
    const base = raw.toLowerCase().split('-')[0];
    return BROWSER_LANGS[base] || (fallback ? browserLang(fallback) : (base || 'ru-RU'));
  }

  return {
    normalizeSpeechText,
    tokenizeSpeech,
    parsePhraseList,
    matchWakePhrase,
    matchStopPhrase,
    stripMarkdownForSpeech,
    splitTextForSpeech,
    languageCode,
    browserLang,
  };
});
