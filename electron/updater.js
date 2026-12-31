'use strict';
/**
 * Автообновление INFINITY-AGENT: проверка JSON-манифеста, загрузка установщика,
 * проверка SHA-256 и запуск установки. Без внешних зависимостей.
 *
 * Манифест (URL из FERST_UPDATE_URL или update-config.json):
 * {
 *   "version": "1.9.1",
 *   "url": "https://example.com/INFINITY-AGENT-1.9.1-setup.exe",
 *   "sha256": "<hex>",
 *   "notes": "Что нового",
 *   "size": 123456789,
 *   "platforms": { "win32": { "url": "...", "sha256": "..." }, "linux": { ... } }
 * }
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

function parseVersion(v) {
  const s = String(v || '').trim().replace(/^v/i, '').split(/[-+]/)[0];
  const parts = s.split('.').map((x) => {
    const n = parseInt(x, 10);
    return Number.isFinite(n) ? n : 0;
  });
  while (parts.length < 3) parts.push(0);
  return parts.slice(0, 3);
}

function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  for (let i = 0; i < 3; i++) {
    if (pa[i] > pb[i]) return 1;
    if (pa[i] < pb[i]) return -1;
  }
  return 0;
}

function normalizeManifest(raw, platform = process.platform) {
  if (!raw || typeof raw !== 'object') throw new Error('Манифест обновления должен быть JSON-объектом');
  const base = raw.latest && typeof raw.latest === 'object' ? raw.latest : raw;
  const plat = raw.platforms && typeof raw.platforms === 'object' ? raw.platforms[platform] : null;
  const src = plat && typeof plat === 'object' ? { ...base, ...plat } : base;
  const version = String(src.version || base.version || '').trim();
  const url = String(src.url || src.downloadUrl || src.download_url || '').trim();
  const sha256 = String(src.sha256 || src.sha || '').trim().toLowerCase();
  if (!version) throw new Error('В манифесте обновления нет version');
  if (!/^https?:\/\//i.test(url)) throw new Error('В манифесте обновления нет корректного http(s) URL');
  if (sha256 && !/^[a-f0-9]{64}$/.test(sha256)) throw new Error('Некорректный sha256 в манифесте обновления');
  return {
    version,
    url,
    sha256,
    notes: String(src.notes || base.notes || '').slice(0, 8000),
    size: Math.max(0, Number(src.size) || 0),
    publishedAt: src.publishedAt || base.publishedAt || null,
  };
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const st = fs.createReadStream(file);
    st.on('data', (d) => h.update(d));
    st.on('error', reject);
    st.on('end', () => resolve(h.digest('hex')));
  });
}

async function verifySha256(file, expected) {
  if (!expected) return { ok: false, error: 'В манифесте не указан sha256 — загрузка отклонена' };
  const actual = await sha256File(file);
  return { ok: actual === expected, actual, expected };
}

function safeFileName(name) {
  const s = path.basename(String(name || 'INFINITY-AGENT-update.exe')).replace(/[^\w.\-]/g, '_');
  return s || 'INFINITY-AGENT-update.exe';
}

class Updater {
  constructor({ app, downloadDir = null, configFile = null, manifestUrl = null, log = null, fetchImpl = null } = {}) {
    this.app = app;
    this.downloadDir = downloadDir || path.join(app ? app.getPath('userData') : process.cwd(), 'updates');
    this.configFile = configFile || path.join(app ? app.getPath('userData') : process.cwd(), 'update-config.json');
    this._manifestUrl = manifestUrl;
    this.log = log || (() => {});
    this.fetchImpl = fetchImpl || global.fetch;
    this.lastCheck = null;
  }

  _readConfig() {
    try { return JSON.parse(fs.readFileSync(this.configFile, 'utf8')); } catch { return {}; }
  }

  manifestUrl() {
    if (this._manifestUrl) return this._manifestUrl;
    const envUrl = String(process.env.FERST_UPDATE_URL || '').trim();
    if (envUrl) return envUrl;
    const cfg = this._readConfig();
    return String(cfg.manifestUrl || cfg.url || '').trim();
  }

  status() {
    const currentVersion = this.app && typeof this.app.getVersion === 'function' ? this.app.getVersion() : '0.0.0';
    const url = this.manifestUrl();
    return {
      ok: true,
      configured: !!url,
      manifestUrl: url,
      currentVersion,
      downloadDir: this.downloadDir,
      lastCheck: this.lastCheck,
    };
  }

  async _fetchJson(url, timeoutMs = 15000) {
    if (typeof this.fetchImpl !== 'function') throw new Error('fetch недоступен в этой версии Node');
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const res = await this.fetchImpl(url, { headers: { Accept: 'application/json', 'User-Agent': 'INFINITY-AGENT-Updater' }, signal: ctrl.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.json();
      } catch (e) {
        lastErr = e;
      } finally { clearTimeout(timer); }
    }
    throw new Error('Не удалось получить манифест обновления: ' + ((lastErr && lastErr.message) || String(lastErr)));
  }

  async check() {
    const currentVersion = this.app && typeof this.app.getVersion === 'function' ? this.app.getVersion() : '0.0.0';
    const url = this.manifestUrl();
    if (!url) {
      const out = { ok: true, configured: false, currentVersion, available: false, error: 'Автообновление не настроено: укажите FERST_UPDATE_URL или update-config.json' };
      this.lastCheck = { at: Date.now(), ...out };
      return out;
    }
    if (!/^https?:\/\//i.test(url)) {
      const out = { ok: false, configured: true, currentVersion, available: false, error: 'URL манифеста должен начинаться с http:// или https://' };
      this.lastCheck = { at: Date.now(), ...out };
      return out;
    }
    try {
      const raw = await this._fetchJson(url);
      const manifest = normalizeManifest(raw, process.platform);
      const cmp = compareVersions(manifest.version, currentVersion);
      const out = {
        ok: true, configured: true, currentVersion,
        latestVersion: manifest.version, available: cmp > 0, manifest,
      };
      this.lastCheck = { at: Date.now(), ...out };
      return out;
    } catch (e) {
      const out = { ok: false, configured: true, currentVersion, available: false, error: e.message || String(e) };
      this.lastCheck = { at: Date.now(), ...out };
      return out;
    }
  }

  async download(manifest, { onProgress = null, maxBytes = 1024 * 1024 * 1024 } = {}) {
    const m = normalizeManifest(manifest || {}, process.platform);
    if (!m.sha256) throw new Error('Манифест без sha256: загрузка небезопасна и отклонена');
    if (typeof this.fetchImpl !== 'function') throw new Error('fetch недоступен');
    await fsp.mkdir(this.downloadDir, { recursive: true });
    const fileName = safeFileName(decodeURIComponent(new URL(m.url).pathname.split('/').pop() || `INFINITY-AGENT-${m.version}`));
    const target = path.join(this.downloadDir, fileName);
    const tmp = `${target}.${process.pid}.${Date.now().toString(36)}.part`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 30 * 60 * 1000);
    try {
      const res = await this.fetchImpl(m.url, { signal: ctrl.signal, headers: { 'User-Agent': 'INFINITY-AGENT-Updater' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const total = Number(res.headers && res.headers.get && res.headers.get('content-length')) || m.size || 0;
      if (total > maxBytes) throw new Error('Файл обновления слишком большой');
      const handle = await fsp.open(tmp, 'w');
      let received = 0;
      let lastReport = 0;
      try {
        if (res.body && typeof res.body.getReader === 'function') {
          const reader = res.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;
            received += value.length;
            if (received > maxBytes) throw new Error('Файл обновления превысил лимит размера');
            await handle.write(Buffer.from(value));
            if (typeof onProgress === 'function' && (Date.now() - lastReport > 200 || received === total)) {
              lastReport = Date.now();
              try { onProgress({ received, total, percent: total ? Math.min(100, Math.round((received / total) * 100)) : null }); } catch { /* */ }
            }
          }
        } else {
          const buf = Buffer.from(await res.arrayBuffer());
          if (buf.length > maxBytes) throw new Error('Файл обновления слишком большой');
          received = buf.length;
          await handle.write(buf);
          if (typeof onProgress === 'function') { try { onProgress({ received, total: total || buf.length, percent: 100 }); } catch { /* */ } }
        }
      } finally {
        try { await handle.close(); } catch { /* */ }
      }
      const check = await verifySha256(tmp, m.sha256);
      if (!check.ok) {
        try { await fsp.unlink(tmp); } catch { /* */ }
        throw new Error(`Не совпадает SHA-256 установщика (ожидался ${m.sha256}, получен ${check.actual})`);
      }
      try { await fsp.rename(tmp, target); } catch { await fsp.copyFile(tmp, target); try { await fsp.unlink(tmp); } catch { /* */ } }
      try { if (process.platform !== 'win32') await fsp.chmod(target, 0o755); } catch { /* */ }
      return { ok: true, file: target, version: m.version, sha256: m.sha256, size: received, notes: m.notes };
    } catch (e) {
      try { await fsp.unlink(tmp); } catch { /* */ }
      throw e;
    } finally { clearTimeout(timer); }
  }

  async install(filePath, { shell = null, autoQuit = false } = {}) {
    const file = path.resolve(String(filePath || ''));
    if (!fs.existsSync(file)) throw new Error('Файл обновления не найден: ' + file);
    if (process.platform === 'win32' && !/\.(exe|msi)$/i.test(file)) throw new Error('Ожидается .exe/.msi установщик');
    if (process.platform === 'linux' && !/\.(AppImage|deb|rpm|sh)$/i.test(file)) throw new Error('Ожидается .AppImage/.deb/.rpm/.sh');
    let opened = false;
    if (shell && typeof shell.openPath === 'function') {
      const err = await shell.openPath(file);
      opened = !err;
      if (err) throw new Error(String(err));
    }
    if (autoQuit && this.app && typeof this.app.quit === 'function') {
      setTimeout(() => { try { this.app.quit(); } catch { /* */ } }, 800);
    }
    return { ok: true, file, opened };
  }
}

module.exports = { Updater, compareVersions, parseVersion, normalizeManifest, verifySha256, sha256File };
