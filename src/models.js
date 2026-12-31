'use strict';
/**
 * Реестр моделей (сохранённые подключения к OpenAI-совместимым API): data/models.json.
 * Пользователь может добавить несколько моделей (локальных и облачных), переключаться между ними;
 * каждый профиль выбирает свою активную модель (settings.modelId).
 * API-ключи хранятся только здесь (на сервере) и наружу отдаются в виде маски (hasApiKey/apiKeyHint).
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { normalizeBaseUrl } = require('./engine');

const MODEL_TYPES = ['local', 'cloud'];
const MODEL_PROTOCOLS = ['openai', 'anthropic', 'responses'];
const DEFAULT_LOCAL_URL = 'http://localhost:8080';
const DEFAULT_CLOUD_URL = 'https://api.openai.com';
function normalizeProtocol(v, baseUrl = '', model = '') {
  const p = String(v || '').trim().toLowerCase();
  if (MODEL_PROTOCOLS.includes(p)) return p;
  if (/anthropic\.com/i.test(String(baseUrl || ''))) return 'anthropic';
  if (/\/codex(\/|$)/i.test(String(baseUrl || '')) || /^(codex|gpt-5-codex|gpt-5\.\d-codex)/i.test(String(model || ''))) return 'responses';
  return 'openai';
}

function newModelId() {
  return 'm-' + Date.now().toString(36) + '-' + crypto.randomBytes(2).toString('hex');
}

function parseContextLength(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

function maskModel(m) {
  if (!m) return null;
  const key = String(m.apiKey || '');
  const opencode = m.source === 'opencode';
  return {
    id: m.id,
    name: m.name,
    type: m.type,
    baseUrl: m.baseUrl,
    model: m.model || null,
    contextLength: m.contextLength || null,
    protocol: normalizeProtocol(m.protocol, m.baseUrl, m.model),
    promptCaching: m.promptCaching === true,
    source: opencode ? 'opencode' : 'manual',
    opencodeProvider: opencode ? (m.opencodeProvider || null) : null,
    hasApiKey: !!key,
    apiKeyHint: key ? '••••' + key.slice(-4) : '',
    createdAt: m.createdAt || null,
    updatedAt: m.updatedAt || null,
  };
}

function cleanName(v, type) {
  const s = String(v === undefined || v === null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, 60);
  if (s) return s;
  return type === 'cloud' ? 'Облачная модель' : 'Локальная модель';
}

class ModelStore {
  constructor(root, { file = null, secretStore = null } = {}) {
    this.root = root;
    this.file = file || path.join(root, 'data', 'models.json');
    this.secretStore = secretStore || null;
    this.models = [];
  }

  _keyRef(id) { return 'model:' + String(id || ''); }

  async init() {
    let migrated = false;
    try {
      const raw = JSON.parse(await fsp.readFile(this.file, 'utf8'));
      const arr = Array.isArray(raw && raw.models) ? raw.models : [];
      this.models = [];
      const seen = new Set();
      for (const m of arr) {
        if (!m || typeof m !== 'object') continue;
        const type = MODEL_TYPES.includes(m.type) ? m.type : 'local';
        const id = String(m.id || '').trim() || newModelId();
        if (seen.has(id)) continue;
        seen.add(id);
        let apiKey = m.apiKey ? String(m.apiKey).trim() : '';
        if (this.secretStore) {
          if (apiKey) {
            // Прозрачная миграция старого открытого ключа в keychain/защищённое хранилище
            try { this.secretStore.set(this._keyRef(id), apiKey); migrated = true; } catch { /* */ }
          } else {
            try { apiKey = String(this.secretStore.get(this._keyRef(id)) || '').trim(); } catch { apiKey = ''; }
          }
        }
        const entry = {
          id,
          name: cleanName(m.name, type),
          type,
          baseUrl: normalizeBaseUrl(String(m.baseUrl || '')) || (type === 'cloud' ? DEFAULT_CLOUD_URL : DEFAULT_LOCAL_URL),
          model: m.model ? String(m.model).trim().slice(0, 160) : null,
          apiKey,
          contextLength: parseContextLength(m.contextLength),
          protocol: normalizeProtocol(m.protocol, m.baseUrl, m.model),
          promptCaching: m.promptCaching === true,
          createdAt: Number(m.createdAt) || Date.now(),
          updatedAt: Number(m.updatedAt) || Number(m.createdAt) || Date.now(),
        };
        if (m.source === 'opencode') {
          const ocProv = String(m.opencodeProvider || '').trim().slice(0, 80);
          const ocModel = String(m.opencodeModel || m.model || '').trim().slice(0, 160);
          if (ocProv && ocModel) { entry.source = 'opencode'; entry.opencodeProvider = ocProv; entry.opencodeModel = ocModel; }
        }
        this.models.push(entry);
      }
    } catch { this.models = []; }
    if (migrated) { try { await this.save(); } catch { /* */ } }
    return this.models;
  }

  async save() {
    await fsp.mkdir(path.dirname(this.file), { recursive: true });
    // При наличии SecretStore ключи не пишутся в models.json: только ссылка на запись в keychain/vault.
    const outModels = this.secretStore
      ? this.models.map((m) => {
        const { apiKey, ...rest } = m;
        return { ...rest, apiKey: '', keyRef: this._keyRef(m.id) };
      })
      : this.models;
    await fsp.writeFile(this.file, JSON.stringify({ models: outModels }, null, 2), 'utf8');
  }

  list() { return this.models.map((m) => ({ ...m })); }
  publicList() { return this.models.map(maskModel); }
  get(id) { return this.models.find((m) => m.id === String(id || '')) || null; }
  first() { return this.models[0] || null; }

  _normalizeFields(src, existing = null) {
    const s = src && typeof src === 'object' ? src : {};
    const type = MODEL_TYPES.includes(s.type) ? s.type : ((existing && existing.type) || 'local');
    let baseUrl = '';
    if ('baseUrl' in s) baseUrl = normalizeBaseUrl(String(s.baseUrl || '').trim());
    if (!baseUrl) baseUrl = (existing && existing.baseUrl) || '';
    if ('baseUrl' in s && !baseUrl) throw new Error('Укажи адрес API (baseUrl)');
    if (!baseUrl) baseUrl = type === 'cloud' ? DEFAULT_CLOUD_URL : DEFAULT_LOCAL_URL;
    const rawModel = 'model' in s ? s.model : (existing ? existing.model : null);
    const model = rawModel && String(rawModel).trim() ? String(rawModel).trim().slice(0, 160) : null;
    const name = cleanName('name' in s ? s.name : (existing ? existing.name : ''), type);
    let apiKey = existing ? String(existing.apiKey || '') : '';
    if ('apiKey' in s && String(s.apiKey || '').trim()) apiKey = String(s.apiKey).trim();
    if (s.clearApiKey) apiKey = '';
    if (apiKey) {
      for (let i = 0; i < apiKey.length; i++) {
        const code = apiKey.charCodeAt(i);
        if (code < 32 || code > 255) {
          throw new Error(`API-ключ содержит недопустимый символ «${apiKey[i]}» (код ${code}). Нужны только латинские буквы, цифры и ASCII-символы.`);
        }
      }
    }
    let contextLength = existing ? parseContextLength(existing.contextLength) : null;
    if ('contextLength' in s) contextLength = parseContextLength(s.contextLength);
    const rawProtocol = 'protocol' in s ? s.protocol : (existing ? existing.protocol : undefined);
    const protocol = normalizeProtocol(rawProtocol, baseUrl, model || '');
    let promptCaching = existing ? existing.promptCaching === true : false;
    if ('promptCaching' in s) promptCaching = s.promptCaching === true;
    const out = { name, type, baseUrl, model, apiKey, contextLength, protocol, promptCaching };
    if (existing && existing.source === 'opencode' && existing.opencodeProvider && existing.opencodeModel) {
      out.source = 'opencode';
      out.opencodeProvider = existing.opencodeProvider;
      out.opencodeModel = existing.opencodeModel;
    } else if (!existing && s.source === 'opencode') {
      const ocProv = String(s.opencodeProvider || '').trim().slice(0, 80);
      const ocModel = String(s.opencodeModel || s.model || '').trim().slice(0, 160);
      if (ocProv && ocModel) { out.source = 'opencode'; out.opencodeProvider = ocProv; out.opencodeModel = ocModel; }
    }
    return out;
  }

  async add(data = {}) {
    const fields = this._normalizeFields(data, null);
    const m = { id: newModelId(), ...fields, createdAt: Date.now(), updatedAt: Date.now() };
    if (this.secretStore && m.apiKey) { try { this.secretStore.set(this._keyRef(m.id), m.apiKey); } catch { /* */ } }
    this.models.push(m);
    await this.save();
    return m;
  }

  async update(id, data = {}) {
    const i = this.models.findIndex((m) => m.id === String(id || ''));
    if (i < 0) return null;
    const cur = this.models[i];
    const fields = this._normalizeFields(data || {}, cur);
    if (this.secretStore) {
      if (fields.apiKey) { try { this.secretStore.set(this._keyRef(cur.id), fields.apiKey); } catch { /* */ } }
      else if (cur.apiKey) { try { this.secretStore.delete(this._keyRef(cur.id)); } catch { /* */ } }
    }
    this.models[i] = { ...cur, ...fields, id: cur.id, createdAt: cur.createdAt, updatedAt: Date.now() };
    await this.save();
    return this.models[i];
  }

  async remove(id) {
    const i = this.models.findIndex((m) => m.id === String(id || ''));
    if (i < 0) return false;
    const removed = this.models[i];
    if (this.secretStore) { try { this.secretStore.delete(this._keyRef(removed.id)); } catch { /* */ } }
    this.models.splice(i, 1);
    await this.save();
    return true;
  }
}

/**
 * Миграция старых настроек (local/cloud профили или плоские baseUrl/model/apiKey) в реестр моделей.
 * Вызывается один раз, когда models.json ещё пуст, а settings.json уже есть.
 * Возвращает id модели, которая была активной в старых настройках (или null).
 */
async function migrateLegacyModels(rawSettings, store) {
  if (!store || store.models.length) return null;
  const raw = rawSettings && typeof rawSettings === 'object' ? rawSettings : {};
  const legacyLocal = raw.local && typeof raw.local === 'object' ? raw.local : null;
  const legacyCloud = raw.cloud && typeof raw.cloud === 'object' ? raw.cloud : null;
  const flat = { baseUrl: raw.baseUrl, model: raw.model, apiKey: raw.apiKey || raw.token };
  const hasFlat = !!(flat.baseUrl || flat.model || flat.apiKey);
  if (!legacyLocal && !legacyCloud && !hasFlat) return null;
  const localSrc = legacyLocal || (hasFlat ? flat : null) || { baseUrl: DEFAULT_LOCAL_URL, model: null, apiKey: '' };
  const cloudSrc = legacyCloud || { baseUrl: raw.cloudBaseUrl || DEFAULT_CLOUD_URL, model: raw.cloudModel || null, apiKey: raw.cloudApiKey || '' };
  let local = null;
  try {
    local = await store.add({
      name: localSrc.model ? `${String(localSrc.model).slice(0, 40)} (локальная)` : 'Локальная модель',
      type: 'local', baseUrl: localSrc.baseUrl || DEFAULT_LOCAL_URL,
      model: localSrc.model || null, apiKey: localSrc.apiKey || '',
    });
  } catch { local = null; }
  const cloudMeaningful = !!(cloudSrc.apiKey || cloudSrc.model || (cloudSrc.baseUrl && normalizeBaseUrl(cloudSrc.baseUrl) !== DEFAULT_CLOUD_URL) || raw.mode === 'cloud');
  let cloud = null;
  if (cloudMeaningful) {
    try {
      cloud = await store.add({
        name: cloudSrc.model ? `${String(cloudSrc.model).slice(0, 40)} (облачная)` : 'Облачная модель',
        type: 'cloud', baseUrl: cloudSrc.baseUrl || DEFAULT_CLOUD_URL,
        model: cloudSrc.model || null, apiKey: cloudSrc.apiKey || '',
      });
    } catch { cloud = null; }
  }
  if (raw.mode === 'cloud' && cloud) return cloud.id;
  return local ? local.id : (cloud ? cloud.id : null);
}

module.exports = { ModelStore, maskModel, migrateLegacyModels, newModelId, parseContextLength, MODEL_TYPES, DEFAULT_LOCAL_URL, DEFAULT_CLOUD_URL };
