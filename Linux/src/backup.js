'use strict';
/**
 * Резервное копирование и восстановление (zero-dependency ZIP, метод STORE).
 * Экспорт: настройки (по желанию без секретов), сессии, память (.md + снимок memory.db),
 * боты, cron, MCP-конфиг, расширения, предложения эволюции, навыки, инструменты, плагины,
 * мини-приложения. Файлы: data/backups/ferst-backup-<время>.zip.
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

/* ---------------- ZIP (STORE) ---------------- */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function dosDateTime(date) {
  const d = date instanceof Date && !isNaN(date) ? date : new Date();
  const year = Math.max(1980, d.getFullYear());
  const time = ((d.getHours() & 31) << 11) | ((d.getMinutes() & 63) << 5) | (Math.floor(d.getSeconds() / 2) & 31);
  const day = (((year - 1980) & 127) << 9) | (((d.getMonth() + 1) & 15) << 5) | (d.getDate() & 31);
  return { time, day };
}

/** Собрать ZIP-архив из [{name, data:Buffer, mtime?}] (без сжатия, UTF-8 имена). */
function buildZip(entries) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(String(e.name).replace(/\\/g, '/'), 'utf8');
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data || '');
    const { time, day } = dosDateTime(e.mtime ? new Date(e.mtime) : new Date());
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8
    local.writeUInt16LE(0, 8);      // STORE
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(day, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, name, data);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(time, 12);
    cd.writeUInt16LE(day, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, name);
    offset += 30 + name.length + data.length;
  }
  const cdBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...chunks, cdBuf, eocd]);
}

/** Прочитать ZIP, созданный buildZip (STORE). Возвращает [{name, data}]. */
function readZip(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22 || buf.readUInt32LE(0) !== 0x04034b50) throw new Error('Это не ZIP-архив');
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Повреждённый ZIP: не найден конец центрального каталога');
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (cdOffset + cdSize > buf.length) throw new Error('Повреждённый ZIP: каталог вне файла');
  const out = [];
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new Error('Повреждённый ZIP: битая запись каталога');
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;
    if (method !== 0) throw new Error(`ZIP-запись «${name}» сжата (метод ${method}); поддерживаются только бэкапы INFINITY-AGENT без сжатия`);
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) throw new Error(`Повреждённый ZIP: нет локального заголовка «${name}»`);
    const lName = buf.readUInt16LE(localOffset + 26);
    const lExtra = buf.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + lName + lExtra;
    if (start + compSize > buf.length) throw new Error(`Повреждённый ZIP: данные «${name}» вне файла`);
    const data = buf.slice(start, start + compSize);
    if (crc32(data) !== crc) throw new Error(`ZIP: не совпала контрольная сумма «${name}»`);
    out.push({ name, data });
  }
  return out;
}

/* ---------------- Сбор файлов для бэкапа ---------------- */

function sanitizeBackupName(name) {
  const base = path.basename(String(name || ''));
  return /^[-\w.]+\.zip$/.test(base) ? base : null;
}

async function collectDir(dir, prefix, out, { maxFileBytes = 5 * 1024 * 1024, maxFiles = 800, filter = null } = {}) {
  if (out.length >= maxFiles) return;
  let entries = [];
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (out.length >= maxFiles) return;
    if (e.name === 'node_modules' || e.name === '.git' || e.name.startsWith('.')) continue;
    const abs = path.join(dir, e.name);
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) { await collectDir(abs, rel, out, { maxFileBytes, maxFiles, filter }); continue; }
    if (!e.isFile()) continue;
    if (filter && !filter(rel, e.name)) continue;
    try {
      const st = await fsp.stat(abs);
      if (st.size > maxFileBytes) { out.push({ name: rel + '.SKIPPED.txt', data: Buffer.from(`Файл ${rel} пропущен: ${st.size} байт (лимит ${maxFileBytes}).`, 'utf8') }); continue; }
      out.push({ name: rel, data: await fsp.readFile(abs), mtime: st.mtimeMs });
    } catch { /* пропускаем нечитаемые */ }
  }
}

async function addGlob(dir, pattern, prefix, out) {
  let files = [];
  try { files = await fsp.readdir(dir); } catch { return; }
  for (const f of files) {
    if (!pattern.test(f)) continue;
    try {
      const abs = path.join(dir, f);
      const st = await fsp.stat(abs);
      if (!st.isFile() || st.size > 30 * 1024 * 1024) continue;
      out.push({ name: `${prefix}/${f}`, data: await fsp.readFile(abs), mtime: st.mtimeMs });
    } catch { /* */ }
  }
}

function stripSecrets(settingsObj) {
  const clean = JSON.parse(JSON.stringify(settingsObj || {}));
  for (const key of ['local', 'cloud']) {
    if (clean[key] && typeof clean[key] === 'object') clean[key].apiKey = '';
  }
  if ('apiKey' in clean) clean.apiKey = '';
  if ('token' in clean) clean.token = '';
  return clean;
}

/**
 * Создать бэкап.
 * @param {object} opts.root — корень INFINITY-AGENT
 * @param {object} opts.settings — текущие настройки (объект)
 * @param {object} [opts.memory] — Memory (для снимка SQLite через VACUUM INTO)
 * @param {boolean} [opts.includeSecrets=false] — включать ли API-ключи в settings.json
 * @returns {Promise<{ok:boolean,name:string,size:number,files:number,createdAt:number,path:string,warnings:string[]}>}
 */
async function createBackup({ root, settings = null, memory = null, includeSecrets = false } = {}) {
  const entries = [];
  const warnings = [];
  const add = (name, data, mtime) => entries.push({ name, data: Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8'), mtime });

  // Настройки
  try {
    let s = settings;
    if (!s) s = JSON.parse(await fsp.readFile(path.join(root, 'data', 'settings.json'), 'utf8'));
    const exported = includeSecrets ? s : stripSecrets(s);
    add('data/settings.json', JSON.stringify(exported, null, 2));
    if (!includeSecrets) add('BACKUP-README.txt', 'Бэкап INFINITY-AGENT. API-ключи моделей хранятся в data/models.json и в бэкап не входят; settings.json хранит только id активной модели (modelId).\nВосстановление: настройки → «Бэкап» → «Восстановить» (или вручную распаковать в папку INFINITY-AGENT, закрыв приложение).\nУ каждого профиля свои бэкапы: для неосновного профиля архив лежит в data/profiles/<id>/data/backups.\nСнимок базы памяти: data/memory.db.snapshot (для полного восстановления закрой INFINITY-AGENT и замени data/memory.db).\n');
  } catch { warnings.push('settings.json не прочитан'); }

  // Сессии, память (.md), боты, cron, mcp, расширения, предложения
  for (const [dirName, prefix, filter] of [
    [path.join(root, 'data', 'sessions'), 'data/sessions', (rel) => /\.(json|md)$/i.test(rel)],
    [path.join(root, 'data', 'memory'), 'data/memory', (rel) => /\.md$/i.test(rel)],
    [path.join(root, 'data', 'extensions'), 'data/extensions', (rel) => /\.md$/i.test(rel)],
    [path.join(root, 'data', 'proposals'), 'data/proposals', (rel) => /\.json$/i.test(rel)],
  ]) await collectDir(dirName, prefix, entries, { filter });
  await addGlob(path.join(root, 'data', 'cron'), /\.json$/i, 'data/cron', entries);
  for (const f of ['bots.json', 'mcp.json']) {
    try { add(`data/${f}`, await fsp.readFile(path.join(root, 'data', f))); } catch { /* нет файла */ }
  }
  // Навыки, пользовательские инструменты, плагины, мини-приложения
  await addGlob(path.join(root, 'skills'), /\.md$/i, 'skills', entries);
  await addGlob(path.join(root, 'tools'), /\.(js|py)$/i, 'tools', entries);
  await collectDir(path.join(root, 'plugins'), 'plugins', entries, { filter: (rel, name) => /^(plugin\.json|README\.md)$/i.test(name) || /\.(js|py)$/i.test(name) });
  await collectDir(path.join(root, 'data', 'miniapps'), 'data/miniapps', entries, { maxFiles: 200 });
  // agent.md глобальной рабочей папки (если задана)
  try {
    const ws = settings && settings.workspace;
    if (ws) {
      const am = path.join(ws, 'agent.md');
      if (fs.existsSync(am)) add('workspace-agent.md', await fsp.readFile(am));
    }
  } catch { /* необязательно */ }

  // Снимок SQLite-базы памяти (консистентный через VACUUM INTO во временный файл)
  if (memory && memory.sqlite && memory.db) {
    const tmp = path.join(root, 'data', 'backups', `.tmp-db-${Date.now()}.db`);
    try {
      await fsp.mkdir(path.dirname(tmp), { recursive: true });
      try { await fsp.unlink(tmp); } catch { /* */ }
      memory.db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
      add('data/memory.db.snapshot', await fsp.readFile(tmp), Date.now());
      try { await fsp.unlink(tmp); } catch { /* */ }
    } catch (e) {
      warnings.push('снимок memory.db не сделан: ' + (e.message || e));
      try { await fsp.unlink(tmp); } catch { /**/ }
    }
  }

  const zip = buildZip(entries);
  const dir = path.join(root, 'data', 'backups');
  await fsp.mkdir(dir, { recursive: true });
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const name = `ferst-backup-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.zip`;
  const file = path.join(dir, name);
  await fsp.writeFile(file, zip);
  // держим не больше 20 последних бэкапов
  try {
    const all = (await fsp.readdir(dir)).filter((f) => /^ferst-backup-.*\.zip$/i.test(f)).sort();
    for (const old of all.slice(0, Math.max(0, all.length - 20))) { try { await fsp.unlink(path.join(dir, old)); } catch { /* */ } }
  } catch { /* */ }
  return { ok: true, name, size: zip.length, files: entries.length, createdAt: Date.now(), path: file, warnings };
}

async function listBackups(root) {
  const dir = path.join(root, 'data', 'backups');
  let files = [];
  try { files = await fsp.readdir(dir); } catch { return []; }
  const out = [];
  for (const f of files) {
    if (!/^ferst-backup-.*\.zip$/i.test(f)) continue;
    try {
      const st = await fsp.stat(path.join(dir, f));
      out.push({ name: f, size: st.size, createdAt: st.mtimeMs });
    } catch { /* */ }
  }
  out.sort((a, b) => b.createdAt - a.createdAt);
  return out;
}

async function readBackupFile(root, name) {
  const safe = sanitizeBackupName(name);
  if (!safe) throw new Error('Некорректное имя бэкапа');
  const abs = path.join(root, 'data', 'backups', safe);
  return { abs, data: await fsp.readFile(abs) };
}

async function deleteBackup(root, name) {
  const safe = sanitizeBackupName(name);
  if (!safe) return false;
  try { await fsp.unlink(path.join(root, 'data', 'backups', safe)); return true; } catch { return false; }
}

/** Разрешённые для восстановления пути (защита от zip-slip и записи вне разрешённых мест). */
function isRestorePathAllowed(rel) {
  if (!rel || rel.includes('..') || rel.startsWith('/') || /^[a-zA-Z]:/.test(rel)) return false;
  return /^(data\/settings\.json|data\/bots\.json|data\/mcp\.json|data\/(sessions|memory|extensions|proposals|cron|miniapps)\/|skills\/|tools\/|plugins\/)/.test(rel);
}

/**
 * Восстановить файлы из буфера ZIP. База memory.db.snapshot в рабочем режиме НЕ подменяется
 * (нужно закрыть приложение). Ключи API из текущих настроек сохраняются, если в бэкапе их нет.
 * @returns {{restored:string[], skipped:string[], warnings:string[]}}
 */
async function restoreBackup({ root, zipBuffer } = {}) {
  const entries = readZip(zipBuffer);
  const restored = [];
  const skipped = [];
  const warnings = [];
  for (const e of entries) {
    const rel = String(e.name).replace(/\\/g, '/');
    if (rel === 'data/memory.db.snapshot') {
      try {
        await fsp.mkdir(path.join(root, 'data'), { recursive: true });
        await fsp.writeFile(path.join(root, 'data', 'memory.db.snapshot'), e.data);
        skipped.push(rel + ' (снимок БД сохранён как data/memory.db.snapshot — для полного восстановления закрой INFINITY-AGENT и замени data/memory.db)');
      } catch { warnings.push('не записан снимок БД'); }
      continue;
    }
    if (!isRestorePathAllowed(rel)) { skipped.push(rel); continue; }
    try {
      if (rel === 'data/settings.json') {
        const incoming = JSON.parse(e.data.toString('utf8'));
        let current = {};
        try { current = JSON.parse(await fsp.readFile(path.join(root, 'data', 'settings.json'), 'utf8')); } catch { current = {}; }
        for (const key of ['local', 'cloud']) {
          if (incoming[key] && typeof incoming[key] === 'object') {
            const curKey = current[key] && current[key].apiKey ? current[key].apiKey : '';
            if (!incoming[key].apiKey && curKey) incoming[key].apiKey = curKey;
          }
        }
        await fsp.mkdir(path.join(root, 'data'), { recursive: true });
        await fsp.writeFile(path.join(root, 'data', 'settings.json'), JSON.stringify(incoming, null, 2), 'utf8');
        restored.push(rel);
        continue;
      }
      if (rel.endsWith('.SKIPPED.txt')) { skipped.push(rel); continue; }
      const abs = path.resolve(root, rel);
      const relCheck = path.relative(path.resolve(root), abs);
      if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) { skipped.push(rel); continue; }
      await fsp.mkdir(path.dirname(abs), { recursive: true });
      await fsp.writeFile(abs, e.data);
      restored.push(rel);
    } catch (err) {
      warnings.push(`${rel}: ${err.message || err}`);
    }
  }
  return { restored, skipped, warnings };
}

module.exports = {
  buildZip, readZip, crc32, createBackup, listBackups, readBackupFile, deleteBackup, restoreBackup,
  sanitizeBackupName, isRestorePathAllowed, stripSecrets,
};
