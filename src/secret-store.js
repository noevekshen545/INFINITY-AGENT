'use strict';
/**
 * Хранилище секретов INFINITY-AGENT: OS-keychain с безопасным fallback.
 *
 * Backend:
 *  - win32: Windows DPAPI (ProtectedData, CurrentUser) + шифрованный vault в data/secrets-vault.json;
 *  - linux: libsecret (`secret-tool`), если установлен; иначе файл-хранилище 0600 (base64);
 *  - darwin: macOS Keychain (`security`);
 *  - file/memory: для тестов и явного fallback.
 *
 * Методы синхронные: ModelStore и settings используют их при загрузке/сохранении.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

function hasCommand(cmd, args = ['--version']) {
  try {
    const r = spawnSync(cmd, args, { stdio: 'ignore', windowsHide: true, timeout: 3000 });
    return r.status === 0 || r.status === null ? r.error == null : false;
  } catch { return false; }
}

function fileModeSecure(file) {
  try { fs.chmodSync(file, 0o600); } catch { /* Windows ACL / ФС без chmod */ }
}

class SecretStore {
  constructor({ root = process.cwd(), backend = null, file = null } = {}) {
    this.root = root;
    this.vaultFile = file || path.join(root, 'data', 'secrets-vault.json');
    this.memory = new Map();
    this._vault = null;
    this._vaultDirty = false;
    const forced = String(backend || process.env.FERST_SECRET_BACKEND || '').trim().toLowerCase();
    this.backend = forced || this._detectBackend();
    this.backendLabel = {
      dpapi: 'Windows DPAPI', 'secret-tool': 'libsecret', keychain: 'macOS Keychain',
      file: 'file (fallback)', memory: 'memory (test)',
    }[this.backend] || this.backend;
  }

  _detectBackend() {
    if (process.platform === 'win32') {
      try {
        const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Add-Type -AssemblyName System.Security; [System.Security.Cryptography.ProtectedData] | Out-Null; "ok"'], { encoding: 'utf8', windowsHide: true, timeout: 8000 });
        if (r.status === 0 && /ok/i.test(r.stdout || '')) return 'dpapi';
      } catch { /* */ }
      return 'file';
    }
    if (process.platform === 'darwin' && hasCommand('security', ['help'])) return 'keychain';
    if (process.platform === 'linux' && hasCommand('secret-tool', ['--help'])) return 'secret-tool';
    return 'file';
  }

  status() {
    return {
      backend: this.backend,
      label: this.backendLabel,
      secure: this.backend === 'dpapi' || this.backend === 'secret-tool' || this.backend === 'keychain',
      vaultFile: this.vaultFile,
    };
  }

  _loadVault() {
    if (this._vault) return this._vault;
    try {
      const raw = JSON.parse(fs.readFileSync(this.vaultFile, 'utf8'));
      this._vault = raw && typeof raw === 'object' && raw.entries && typeof raw.entries === 'object' ? raw : { version: 1, entries: {} };
    } catch { this._vault = { version: 1, entries: {} }; }
    if (!this._vault.entries || typeof this._vault.entries !== 'object') this._vault.entries = {};
    return this._vault;
  }

  _saveVault() {
    const v = this._loadVault();
    try {
      fs.mkdirSync(path.dirname(this.vaultFile), { recursive: true });
      const tmp = `${this.vaultFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(v, null, 2), 'utf8');
      try { fs.renameSync(tmp, this.vaultFile); } catch { fs.writeFileSync(this.vaultFile, JSON.stringify(v, null, 2), 'utf8'); try { fs.unlinkSync(tmp); } catch { /* */ } }
      fileModeSecure(this.vaultFile);
      this._vaultDirty = false;
    } catch { /* секрет не должен ронять запуск */ }
  }

  _dpapi(protect, text) {
    const data = Buffer.from(String(text == null ? '' : text), 'utf8');
    const input = protect ? data.toString('base64') : String(text == null ? '' : text).trim();
    const script = protect
      ? `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); $p=[System.Security.Cryptography.ProtectedData]::Protect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($p))`
      : `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); $p=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($p))`;
    try {
      const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { input, encoding: 'utf8', windowsHide: true, timeout: 15000 });
      if (r.status !== 0) return null;
      const out = String(r.stdout || '').trim();
      if (!protect) { try { return Buffer.from(out, 'base64').toString('utf8'); } catch { return null; } }
      return out;
    } catch { return null; }
  }

  _tool(args, input) {
    try {
      const r = spawnSync(args[0], args.slice(1), { input, encoding: 'utf8', windowsHide: true, timeout: 10000 });
      if (r.status !== 0) return null;
      return String(r.stdout || '').replace(/\r?\n$/, '');
    } catch { return null; }
  }

  _refKey(ref) { return String(ref || '').trim().slice(0, 200); }

  get(ref) {
    const key = this._refKey(ref);
    if (!key) return '';
    if (this.memory.has(key)) return this.memory.get(key) || '';
    if (this.backend === 'memory') return '';
    if (this.backend === 'secret-tool') {
      const v = this._tool(['secret-tool', 'lookup', 'service', 'ferstagent', 'key', key]);
      if (v !== null) return v;
      // fallback на файл, если libsecret недоступен в рантайме
    } else if (this.backend === 'keychain') {
      // Новое имя сервиса + совместимость со старым ключом FerstAgent (macOS Keychain).
      for (const service of ['INFINITY-AGENT', 'FerstAgent']) {
        const v = this._tool(['security', 'find-generic-password', '-a', key, '-s', service, '-w']);
        if (v !== null) return v;
      }
    }
    const vault = this._loadVault();
    const rec = vault.entries[key];
    if (!rec) return '';
    if (this.backend === 'dpapi') {
      const raw = typeof rec === 'string' ? rec : rec.data;
      const dec = this._dpapi(false, raw);
      if (dec !== null) return dec;
    }
    try { return Buffer.from(typeof rec === 'string' ? rec : (rec.data || ''), 'base64').toString('utf8'); } catch { return ''; }
  }

  set(ref, value) {
    const key = this._refKey(ref);
    if (!key) return false;
    const val = value == null ? '' : String(value);
    if (!val) { this.delete(key); return true; }
    this.memory.set(key, val);
    if (this.backend === 'memory') return true;
    if (this.backend === 'secret-tool') {
      const r = spawnSync('secret-tool', ['store', '--label=INFINITY-AGENT', 'service', 'ferstagent', 'key', key], { input: val, encoding: 'utf8', windowsHide: true, timeout: 10000 });
      if (r.status === 0) return true;
    } else if (this.backend === 'keychain') {
      const r = spawnSync('security', ['add-generic-password', '-a', key, '-s', 'INFINITY-AGENT', '-w', val, '-U'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
      if (r.status === 0) return true;
    }
    const vault = this._loadVault();
    if (this.backend === 'dpapi') {
      const enc = this._dpapi(true, val);
      if (enc !== null) vault.entries[key] = { scheme: 'dpapi', data: enc };
      else vault.entries[key] = { scheme: 'file', data: Buffer.from(val, 'utf8').toString('base64') };
    } else {
      vault.entries[key] = { scheme: 'file', data: Buffer.from(val, 'utf8').toString('base64') };
    }
    this._saveVault();
    return true;
  }

  delete(ref) {
    const key = this._refKey(ref);
    if (!key) return false;
    this.memory.delete(key);
    if (this.backend === 'secret-tool') {
      try { spawnSync('secret-tool', ['clear', 'service', 'ferstagent', 'key', key], { windowsHide: true, timeout: 8000 }); } catch { /* */ }
    } else if (this.backend === 'keychain') {
      for (const service of ['INFINITY-AGENT', 'FerstAgent']) {
        try { spawnSync('security', ['delete-generic-password', '-a', key, '-s', service], { windowsHide: true, timeout: 8000 }); } catch { /* */ }
      }
    }
    const vault = this._loadVault();
    if (vault.entries[key] !== undefined) {
      delete vault.entries[key];
      this._saveVault();
    }
    return true;
  }

  has(ref) { return !!this.get(ref); }
}

module.exports = { SecretStore };
