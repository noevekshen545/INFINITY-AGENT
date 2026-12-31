'use strict';
/**
 * Надёжная запись файлов сессий INFINITY-AGENT.
 *
 * Зачем: если приложение закрыть во время ответа агента или нескольких параллельных
 * сохранений, обычный writeFile может оставить обрезанный/пустой JSON или перезаписать
 * свежий снимок старым. Здесь каждая запись идёт через временный файл с атомарной
 * заменой (tmp + rename), а очередь по одному файлу объединяет промежуточные снимки:
 * на диск всегда попадает самый свежий. flush()/flushSync() дожидаются/дописывают
 * данные при штатном завершении приложения.
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

class SessionFileWriter {
  constructor({ fsImpl = fs, fspImpl = fsp, pathImpl = path } = {}) {
    this.fs = fsImpl;
    this.fsp = fspImpl;
    this.path = pathImpl;
    this._states = new Map(); // file -> { dirty, dirtyVersion, waiters, drain }
    this._dirty = new Map();  // file -> { version, snapshot } — ещё не подтверждённые на диске снимки
    this._seq = 0;
  }

  _tmpFile(file, tag = 'tmp') {
    return `${file}.${process.pid}.${++this._seq}.${tag}`;
  }

  async _writeAtomic(file, snapshot) {
    await this.fsp.mkdir(this.path.dirname(file), { recursive: true });
    const tmp = this._tmpFile(file);
    try {
      await this.fsp.writeFile(tmp, snapshot, 'utf8');
      await this.fsp.rename(tmp, file);
    } catch {
      try { await this.fsp.unlink(tmp); } catch { /* уже нет */ }
      // Fallback для экзотических ФС, где rename поверх существующего файла недоступен.
      await this.fsp.writeFile(file, snapshot, 'utf8');
    }
  }

  _writeAtomicSync(file, snapshot) {
    try { this.fs.mkdirSync(this.path.dirname(file), { recursive: true }); } catch { /* */ }
    const tmp = this._tmpFile(file, 'sync');
    try {
      this.fs.writeFileSync(tmp, snapshot, 'utf8');
      this.fs.renameSync(tmp, file);
    } catch {
      try { this.fs.unlinkSync(tmp); } catch { /* */ }
      try { this.fs.writeFileSync(file, snapshot, 'utf8'); } catch { /* */ }
    }
  }

  /** Сохранить снимок файла. Промис резолвится, когда на диск попал этот или более свежий снимок. */
  save(file, snapshot) {
    if (!file) return Promise.reject(new Error('SessionFileWriter: не указан путь файла'));
    const version = ++this._seq;
    this._dirty.set(file, { version, snapshot });
    let st = this._states.get(file);
    if (!st) {
      st = { dirty: null, dirtyVersion: 0, waiters: [], drain: null };
      this._states.set(file, st);
    }
    st.dirty = snapshot;
    st.dirtyVersion = version;
    return new Promise((resolve, reject) => {
      st.waiters.push({ resolve, reject });
      if (st.drain) return;
      st.drain = (async () => {
        let err = null;
        try {
          while (st.dirty !== null) {
            const snap = st.dirty;
            const ver = st.dirtyVersion;
            st.dirty = null;
            await this._writeAtomic(file, snap);
            const d = this._dirty.get(file);
            if (d && d.version === ver) this._dirty.delete(file);
          }
        } catch (e) {
          err = e;
          st.dirty = null;
        }
        const waiters = st.waiters.splice(0);
        st.drain = null;
        if (st.dirty === null) this._states.delete(file);
        if (err) {
          try { this._dirty.delete(file); } catch { /* */ }
        }
        for (const w of waiters) {
          try { err ? w.reject(err) : w.resolve(); } catch { /* */ }
        }
      })();
    });
  }

  /** Дождаться всех очередей и синхронно дописать оставшиеся «грязные» снимки. */
  async flush() {
    for (let i = 0; i < 100; i++) {
      const drains = [];
      for (const st of this._states.values()) if (st.drain) drains.push(st.drain);
      if (!drains.length) break;
      await Promise.allSettled(drains);
    }
    this.flushSync();
  }

  /** Синхронный сброс — для process.on('exit') и крайнего случая завершения. */
  flushSync() {
    if (!this._dirty.size) return 0;
    let written = 0;
    for (const [file, rec] of [...this._dirty.entries()]) {
      try { this._writeAtomicSync(file, rec.snapshot); written++; } catch { /* */ }
      const d = this._dirty.get(file);
      if (d && d.version === rec.version) this._dirty.delete(file);
    }
    return written;
  }

  /** Удалить файл, не давая отложенной записи воссоздать его. */
  async remove(file) {
    const st = this._states.get(file);
    if (st) {
      st.dirty = null;
      try { if (st.drain) await st.drain; } catch { /* */ }
    }
    this._dirty.delete(file);
    try { await this.fsp.unlink(file); } catch { /* уже нет */ }
  }

  get pending() { return this._states.size; }
  get dirtyCount() { return this._dirty.size; }
}

module.exports = { SessionFileWriter };
