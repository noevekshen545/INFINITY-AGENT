'use strict';
/**
 * Журнал аудита действий агента (data/audit.jsonl).
 * Пишет каждый вызов инструмента: кто (сессия), что, с какими аргументами (секреты скрываются),
 * какое решение приняла политика разрешений, результат и длительность.
 * Формат — JSON Lines, ротация при превышении maxBytes (audit.1.jsonl).
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const SECRET_KEY_RE = /(api[_-]?key|token|passw|secret|authorization|cookie|credential)/i;

/** Рекурсивно скрыть значения секретных полей и обрезать длинные строки. */
function redact(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return value.length > 600 ? value.slice(0, 600) + '…' : value;
  }
  if (typeof value !== 'object') return value;
  if (depth > 4) return '[…]';
  if (Array.isArray(value)) return value.slice(0, 40).map((v) => redact(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SECRET_KEY_RE.test(k)) { out[k] = v ? '[скрыто]' : v; continue; }
    out[k] = redact(v, depth + 1);
  }
  return out;
}

class AuditLog {
  constructor(root, { maxBytes = 4 * 1024 * 1024, file = null } = {}) {
    this.file = file || path.join(root, 'data', 'audit.jsonl');
    this.maxBytes = maxBytes;
    this.seq = 0;
    this.writeChain = Promise.resolve();
    this.memory = []; // последние записи (на случай недоступности файла)
  }

  /** Записать событие. Возвращает нормализованную запись. */
  record(entry = {}) {
    const rec = {
      id: 'a' + Date.now().toString(36) + '-' + (++this.seq),
      ts: Number(entry.ts) || Date.now(),
      sessionId: entry.sessionId ? String(entry.sessionId) : null,
      tool: String(entry.tool || ''),
      args: redact(entry.args !== undefined ? entry.args : (entry.argsPreview || '')),
      decision: String(entry.decision || 'auto'),
      approval: entry.approval ? String(entry.approval) : null,
      ok: entry.ok === undefined || entry.ok === null ? null : !!entry.ok,
      ms: Math.max(0, Number(entry.ms) || 0),
      error: entry.error ? String(entry.error).slice(0, 500) : null,
      unattended: !!entry.unattended,
      summary: entry.summary ? String(entry.summary).slice(0, 400) : '',
    };
    this.memory.push(rec);
    if (this.memory.length > 500) this.memory.shift();
    this.writeChain = this.writeChain.then(async () => {
      try {
        await fsp.mkdir(path.dirname(this.file), { recursive: true });
        try {
          const st = await fsp.stat(this.file);
          if (st.size > this.maxBytes) {
            const rot = this.file.replace(/\.jsonl$/i, '.1.jsonl');
            try { await fsp.unlink(rot); } catch { /* нет старой ротации */ }
            await fsp.rename(this.file, rot);
          }
        } catch { /* файла ещё нет */ }
        await fsp.appendFile(this.file, JSON.stringify(rec) + '\n', 'utf8');
      } catch { /* журнал не должен ломать работу агента */ }
    });
    return rec;
  }

  /** Последние записи (новые первыми). */
  async tail(limit = 100) {
    const n = Math.max(1, Math.min(Number(limit) || 100, 1000));
    let text = '';
    try { text = await fsp.readFile(this.file, 'utf8'); } catch {
      return this.memory.slice(-n).reverse();
    }
    const lines = text.split(/\r?\n/).filter(Boolean).slice(-n);
    const out = [];
    for (const l of lines) { try { out.push(JSON.parse(l)); } catch { /* битая строка */ } }
    return out.reverse();
  }

  /** Дождаться сброса очереди записи (для тестов и корректного завершения). */
  async flush() {
    try { await this.writeChain; } catch { /* */ }
  }
}

module.exports = { AuditLog, redact };
