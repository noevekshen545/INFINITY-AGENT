'use strict';
/**
 * HRR/VSA-слой (holographic reduced representations, бинарный вариант):
 * гипервекторы большой размерности, bind = XOR, bundle = побитовая мажоритарная
 * сумма. Используется поверх точных фактов SQLite как ассоциативный индекс
 * кандидатов: «субъект → атрибут → значение», теги. Никаких моделей и внешних
 * зависимостей; результаты всегда проверяются по таблице facts.
 */
const crypto = require('crypto');
const { tokenize } = require('./vector');

const DIM = 4096;
const WORDS = DIM / 32;

function shaWords(text, salt = '') {
  const out = new Uint32Array(WORDS);
  let block = crypto.createHash('sha256').update(String(salt) + '\u0000' + String(text)).digest();
  let pos = 0;
  while (pos < WORDS) {
    for (let i = 0; i + 4 <= block.length && pos < WORDS; i += 4) {
      out[pos++] = block.readUInt32LE(i);
    }
    if (pos < WORDS) block = crypto.createHash('sha256').update(block).digest();
  }
  return out;
}

function xorVec(a, b) {
  const out = new Uint32Array(WORDS);
  for (let i = 0; i < WORDS; i++) out[i] = a[i] ^ b[i];
  return out;
}

function popcount(x) {
  x = x - ((x >>> 1) & 0x55555555);
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

/** Косинус/сходство бинарных векторов: 1 - hamming/D, в диапазоне [-1, 1] (0.5 = случайные). */
function similarity(a, b) {
  let diff = 0;
  for (let i = 0; i < WORDS; i++) diff += popcount(a[i] ^ b[i]);
  return 1 - (2 * diff) / DIM;
}

/** Побитовая мажоритарная сумма (bundle) набора векторов. */
function bundle(vectors) {
  if (!vectors.length) return new Uint32Array(WORDS);
  if (vectors.length === 1) return vectors[0].slice();
  const counts = new Uint16Array(DIM);
  const half = vectors.length / 2;
  for (const v of vectors) {
    for (let wi = 0; wi < WORDS; wi++) {
      let x = v[wi];
      while (x) {
        const lsb = x & -x;
        const bit = 31 - Math.clz32(lsb);
        counts[wi * 32 + bit]++;
        x ^= lsb;
      }
    }
  }
  const out = new Uint32Array(WORDS);
  for (let bit = 0; bit < DIM; bit++) {
    if (counts[bit] > half) out[bit >>> 5] |= (1 << (bit & 31)) >>> 0;
  }
  return out;
}

const STOP = new Set(['и', 'в', 'во', 'на', 'с', 'со', 'о', 'об', 'для', 'по', 'к', 'от', 'до', 'из', 'у', 'а', 'но', 'не', 'что', 'это', 'как', 'the', 'a', 'an', 'of', 'to', 'for', 'and', 'or', 'is', 'are']);

function normText(s) {
  return String(s || '').toLowerCase().replace(/ё/g, 'е').replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function words(s) {
  return normText(s).replace(/[^a-zа-я0-9_]+/g, ' ').split(/\s+/).filter((w) => w.length >= 2 && !STOP.has(w));
}

/** Стеммированные токены для устойчивого сравнения русской морфологии. */
function stems(s) {
  return tokenize(String(s || '').replace(/ё/g, 'е').replace(/_+/g, ' '));
}

class HRRIndex {
  constructor(dim = DIM) {
    if (dim !== DIM) throw new Error(`HRR поддерживает размерность ${DIM}`);
    this.dim = DIM;
    this.words = WORDS;
    this.facts = [];
    this._vecCache = new Map();
    this._subjects = new Map();   // norm subject -> { label, mem: vector, facts: [{id, attrKey, q, v, attrWords}] }
    this._tags = new Map();       // tag -> Set(subjectNorm)
    this.version = 0;
  }

  vec(key) {
    let v = this._vecCache.get(key);
    if (!v) {
      if (this._vecCache.size > 6000) this._vecCache.clear();
      v = shaWords(key, 'ferst-hrr-v1');
      this._vecCache.set(key, v);
    }
    return v;
  }

  /** Пересобрать индекс по активным фактам SQLite. */
  rebuild(facts = []) {
    this.facts = facts.map((f) => ({ ...f }));
    this._subjects.clear();
    this._tags.clear();
    for (const f of this.facts) {
      const subjKey = normText(f.subject);
      if (!subjKey) continue;
      const attrKey = normText(f.attribute);
      const valKey = normText(f.value);
      if (!attrKey || !valKey) continue;
      const S = this.vec('s:' + subjKey);
      const A = this.vec('a:' + attrKey);
      const V = this.vec('v:' + valKey);
      const Q = xorVec(A, V); // связка «атрибут ⊗ значение»
      let rec = this._subjects.get(subjKey);
      if (!rec) {
        rec = { label: f.subject, facts: [], mem: null, subjVec: S };
        this._subjects.set(subjKey, rec);
      }
      const tags = Array.isArray(f.tags) ? f.tags : String(f.tags || '').split(',').map((x) => x.trim()).filter(Boolean);
      rec.facts.push({
        id: f.id, attrKey, attrStems: stems(f.attribute), attrVec: A, q: Q, v: V, valKey,
        valStems: stems(f.value), tags: tags.map(normText).filter(Boolean),
      });
      rec.labelStems = stems(f.subject);
      for (const t of tags) {
        const tk = normText(t);
        if (!tk) continue;
        let set = this._tags.get(tk);
        if (!set) { set = new Set(); this._tags.set(tk, set); }
        set.add(subjKey);
      }
    }
    for (const rec of this._subjects.values()) {
      rec.mem = bundle(rec.facts.map((x) => x.q));
    }
    this.version++;
    return this.stats();
  }

  /** Кандидаты по ассоциациям (до очистки): [{id, score, subject, reason}], score 0..1. */
  candidates(query, limit = 8) {
    const qn = normText(query);
    if (!qn || !this.facts.length) return [];
    const qStemList = stems(query);
    const qSet = new Set(qStemList);
    const rawSet = new Set(words(query));
    const scores = new Map(); // id -> {score, reason, subject}
    const bump = (id, score, reason, subject) => {
      const cur = scores.get(id);
      if (!cur || score > cur.score) scores.set(id, { id, score, reason, subject });
    };
    const hit = (normalized, rawWords, stemWords) => {
      if (qn.includes(normalized)) return true;
      if (stemWords && stemWords.length && stemWords.every((w) => qSet.has(w))) return true;
      return rawWords.length > 0 && rawWords.every((w) => rawSet.has(w));
    };

    // Какие субъекты/атрибуты/теги упомянуты в запросе (вхождение или общие стемы слов).
    const tagHits = [];
    for (const [tk, set] of this._tags) {
      if (qn.includes(tk) || stems(tk).some((w) => qSet.has(w)) || words(tk).some((w) => rawSet.has(w))) tagHits.push([tk, set]);
    }

    for (const [subjKey, rec] of this._subjects) {
      const subjHit = hit(subjKey, words(rec.label), rec.labelStems);
      if (!subjHit) continue;

      // Ищем упомянутый атрибут среди фактов этого субъекта.
      let attrHit = null;
      for (const x of rec.facts) {
        if (hit(x.attrKey, words(x.attrKey), x.attrStems)) { attrHit = x.attrKey; break; }
      }

      const mem = rec.mem;
      if (!mem) continue;
      const pool = attrHit ? rec.facts.filter((x) => x.attrKey === attrHit) : rec.facts;
      for (const x of pool) {
        let probe, target, reason;
        if (attrHit) {
          // Память субъекта = bundle(A ⊗ V). M ⊗ A ≈ bundle(V) для нужного атрибута:
          // сравниваем с V кандидатов (очистка по точным фактам SQLite).
          probe = xorVec(mem, x.attrVec);
          target = x.v;
          reason = 'subject+attribute→value';
        } else {
          // Без атрибута: проверяем, насколько связка Q = A ⊗ V факта согласуется с памятью субъекта.
          probe = mem;
          target = x.q;
          reason = 'subject→attribute⊗value';
        }
        const sim = similarity(probe, target);
        if (sim > 0.08) {
          const sc = Math.max(0, Math.min(1, (sim - 0.04) * 2.6));
          bump(x.id, sc, reason, rec.label);
        }
      }
    }

    // Теги: ассоциация «тег → субъект(ы)» в HRR-памяти тегов.
    for (const [tk, set] of tagHits) {
      const subjectVecs = [...set].map((s) => this._subjects.get(s)).filter(Boolean).map((r) => r.subjVec || this.vec('s:' + normText(r.label)));
      if (!subjectVecs.length) continue;
      const tagMem = bundle(subjectVecs);
      for (const subjKey of set) {
        const rec = this._subjects.get(subjKey);
        if (!rec) continue;
        const sv = this.vec('s:' + subjKey);
        const sim = similarity(sv, tagMem);
        const sc = Math.max(0.2, Math.min(1, sim * 2.4));
        for (const x of rec.facts) {
          if (x.tags.includes(tk)) bump(x.id, sc, 'tag→subject', rec.label);
        }
      }
    }

    return [...scores.values()].sort((a, b) => b.score - a.score).slice(0, limit);
  }

  stats() {
    let associations = 0;
    for (const rec of this._subjects.values()) associations += rec.facts.length;
    return { mode: 'hrr-vsa-binary', dimension: DIM, facts: this.facts.length, subjects: this._subjects.size, tags: this._tags.size, associations };
  }
}

module.exports = { HRRIndex, similarity, bundle, xorVec, shaWords, DIM, WORDS };
