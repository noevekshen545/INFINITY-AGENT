'use strict';
/**
 * Лёгкое векторное хранилище: TF-IDF + косинусная близость.
 * Ноль зависимостей, разряженные векторы. Индекс пересобирается за
 * миллисекунды, так что кэш на диск не нужен — всегда актуально.
 */
const crypto = require('crypto');
const { canonicalNumber } = require('./numbers');

const STOP_WORDS = new Set([
  // русский
  'и', 'в', 'во', 'не', 'что', 'он', 'на', 'я', 'с', 'со', 'как', 'а', 'то',
  'все', 'она', 'так', 'его', 'но', 'да', 'к', 'нет', 'о', 'об', 'для', 'мы',
  'ты', 'из', 'у', 'же', 'от', 'еще', 'ещё', 'по', 'это', 'ли', 'вот', 'бы',
  'ни', 'чтобы', 'тебя', 'мне', 'себя', 'свой', 'когда', 'другой', 'тот',
  'мой', 'сам', 'раз', 'если', 'уже', 'можно', 'будет', 'был', 'была', 'было',
  'были', 'будь', 'про', 'меня', 'нас', 'ней', 'них', 'их', 'им', 'ими', 'вы',
  'ей', 'ему', 'те', 'тебя', 'вас', 'там', 'тут', 'очень', 'себе', 'нами',
  // вопросительные/указательные/служебные формы — иначе «какой» → стем «как» и шумит в поиске
  'какой', 'какая', 'какие', 'какое', 'какого', 'какому', 'каким', 'какую', 'каких', 'какими', 'какою',
  'кто', 'кого', 'кому', 'кем', 'ком', 'где', 'куда', 'откуда', 'почему', 'зачем', 'сколько', 'отчего',
  'такой', 'такая', 'такое', 'такие', 'такого', 'такому', 'таким', 'такую', 'таких', 'такими',
  'этот', 'эта', 'эти', 'этого', 'этой', 'этому', 'этим', 'эту', 'этом', 'этих', 'этими',
  'наш', 'наша', 'наше', 'наши', 'нашего', 'нашей', 'наших', 'нашим', 'нашу',
  'ваш', 'ваша', 'ваше', 'ваши', 'вашего', 'вашей', 'ваших',
  'есть', 'нет', 'надо', 'нужно', 'нужен', 'нужна', 'дай', 'дайте', 'скажи', 'расскажи', 'покажи', 'подскажи', 'найди', 'можешь', 'могу', 'может', 'давай',
  'пожалуйста', 'спасибо', 'привет', 'здравствуй', 'help', 'tell', 'show', 'give', 'find', 'please',
  // английский
  'the', 'a', 'an', 'and', 'or', 'but', 'if', 'then', 'than', 'that', 'this',
  'these', 'those', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'to',
  'of', 'in', 'on', 'at', 'by', 'for', 'with', 'about', 'into', 'over',
  'after', 'before', 'it', 'its', 'i', 'you', 'he', 'she', 'we', 'they',
  'them', 'his', 'her', 'our', 'your', 'my', 'me', 'him', 'us', 'do', 'does',
  'did', 'not', 'no', 'yes', 'can', 'could', 'will', 'would', 'should',
  'just', 'so', 'as', 'from', 'how', 'what', 'when', 'where', 'who', 'why',
  'which', 'some', 'any', 'all', 'each', 'every', 'there', 'here',
]);

const RU_ENDINGS = [
  'иями', 'ями', 'овать', 'ева', 'ова', 'ыва', 'ить', 'еть', 'ать', 'ять',
  'уть', 'ах', 'ях', 'ой', 'ей', 'ый', 'ий', 'ая', 'яя', 'ое', 'ее',
  'ые', 'ие', 'ых', 'их', 'ого', 'его', 'ому', 'ему', 'ыми', 'ими', 'ам',
  'ям', 'ов', 'ев', 'ом', 'ем', 'у', 'ю', 'а', 'я', 'о', 'е', 'ы', 'и', 'ь', 'й',
];
const EN_ENDINGS = ['ings', 'ingly', 'ing', 'edly', 'ed', 'es', 'ly', 's'];

const CYR = /[а-яё]/i;

function stem(word) {
  if (word.length <= 4) return word;
  const endings = CYR.test(word) ? RU_ENDINGS : EN_ENDINGS;
  for (const end of endings) {
    if (word.endsWith(end) && word.length - end.length >= 3) {
      return word.slice(0, word.length - end.length);
    }
  }
  return word;
}

function tokenize(text) {
  const words = String(text).toLowerCase().replace(/ё/g, 'е').match(/[a-zа-я0-9_]+/g) || [];
  const out = [];
  for (const w of words) {
    if (w.length < 2 || STOP_WORDS.has(w)) continue;
    out.push(stem(w));
    // Числительные: «13», «тринадцать», «тринадцатая», «XIII» дают общий токен num:13.
    const num = canonicalNumber(w);
    if (num !== null) out.push('num:' + num);
  }
  return out;
}

class VectorStore {
  constructor() {
    this.docs = new Map(); // id -> {vec: Map, norm, meta}
    this.df = new Map();   // token -> doc count
    this.N = 0;
  }

  static hash(text) {
    return crypto.createHash('sha1').update(String(text)).digest('hex').slice(0, 16);
  }

  _idf(token) {
    const df = this.df.get(token) || 0;
    return Math.log(1 + this.N / (1 + df));
  }

  /** chunks: [{ id, text, meta }] — полная пересборка индекса */
  build(chunks) {
    this.docs.clear();
    this.df.clear();
    const raw = [];
    for (const c of chunks) {
      const tokens = tokenize(c.text);
      const tf = new Map();
      for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1);
      raw.push({ id: c.id, meta: c.meta || {}, tf, hash: VectorStore.hash(c.text) });
      for (const t of tf.keys()) this.df.set(t, (this.df.get(t) || 0) + 1);
    }
    this.N = raw.length;
    for (const d of raw) {
      let norm = 0;
      const vec = new Map();
      for (const [t, count] of d.tf) {
        const w = (1 + Math.log(count)) * this._idf(t);
        vec.set(t, w);
        norm += w * w;
      }
      d.vec = vec;
      d.norm = Math.sqrt(norm) || 1;
      this.docs.set(d.id, d);
    }
  }

  /** Возвращает top-k: [{ id, score, meta }]; filter(doc, id) — необязательный отбор документов. */
  search(query, k = 5, minScore = 0.01, filter = null) {
    if (!this.N || !query) return [];
    const qTokens = tokenize(query);
    if (!qTokens.length) return [];
    const qTf = new Map();
    for (const t of qTokens) qTf.set(t, (qTf.get(t) || 0) + 1);

    const qv = new Map();
    let qNorm = 0;
    for (const [t, count] of qTf) {
      const w = (1 + Math.log(count)) * this._idf(t);
      qv.set(t, w);
      qNorm += w * w;
    }
    qNorm = Math.sqrt(qNorm) || 1;

    const results = [];
    for (const [id, doc] of this.docs) {
      if (typeof filter === 'function' && !filter(doc, id)) continue;
      let s = 0;
      const matched = new Set();
      // точные совпадения токенов
      for (const [t, w] of qv) {
        const dw = doc.vec.get(t);
        if (dw) { s += w * dw; matched.add(t); }
      }
      // префиксный фолбэк: русская морфология («диагност» ↔ «диагностика»)
      for (const [t, w] of qv) {
        if (doc.vec.has(t) || t.length < 4) continue;
        for (const [dt, dw] of doc.vec) {
          if (dt.length >= 4 && (dt.startsWith(t) || t.startsWith(dt))) {
            s += 0.7 * w * dw;
            matched.add(t);
            break;
          }
        }
      }
      if (s > 0) {
        // Покрытие запроса: одиночное случайное слово не должно давать высокий score.
        const coverage = matched.size / qv.size;
        const score = (s / (qNorm * doc.norm)) * (0.55 + 0.45 * coverage);
        if (score >= minScore) results.push({ id, score, meta: doc.meta, coverage });
      }
    }
    results.sort((a, b) => b.score - a.score);
    return results.slice(0, k);
  }
}

module.exports = { VectorStore, tokenize, stem, STOP_WORDS };
