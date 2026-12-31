'use strict';
/**
 * Интеграция с OpenCode: чтение локальной конфигурации OpenCode и импорт его провайдеров/моделей
 * в реестр моделей INFINITY-AGENT (data/models.json).
 *
 * OpenCode хранит настройки провайдеров в opencode.json / opencode.jsonc:
 *   provider.<id>.options.{ baseURL, apiKey, headers } + provider.<id>.models
 *   providers.<id>.settings.{ baseURL, apiKey } + providers.<id>.models (альтернативная схема)
 * Ключи могут лежать в options.apiKey, в заголовках (Authorization: Bearer / x-api-key)
 * или в auth.json (записи типа api).
 *
 * Ключи OpenCode никогда не возвращаются в публичных ответах API: только флаг hasApiKey.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const { normalizeBaseUrl } = require('./engine');

const MAX_MODELS = 4000;

/** Убрать комментарии //, /* *\/ и висячие запятые из JSONC (строки не трогаем). */
function stripJsonc(text) {
  const src = String(text ?? '').replace(/^\uFEFF/, '');
  let out = '';
  let i = 0;
  let inStr = false;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];
    if (inStr) {
      out += ch;
      if (ch === '\\' && i + 1 < n) { out += src[i + 1]; i += 2; continue; }
      if (ch === '"') inStr = false;
      i++; continue;
    }
    if (ch === '"') { inStr = true; out += ch; i++; continue; }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < n && src[i] !== '\n' && src[i] !== '\r') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') out += '\n';
        i++;
      }
      i = Math.min(n, i + 2);
      continue;
    }
    out += ch;
    i++;
  }
  // Второй проход: висячие запятые перед } или ] вне строк.
  let res = '';
  inStr = false;
  for (let j = 0; j < out.length; j++) {
    const ch = out[j];
    if (inStr) {
      res += ch;
      if (ch === '\\' && j + 1 < out.length) { res += out[++j]; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; res += ch; continue; }
    if (ch === ',') {
      let k = j + 1;
      while (k < out.length && /\s/.test(out[k])) k++;
      if (out[k] === '}' || out[k] === ']') continue;
    }
    res += ch;
  }
  return res;
}

function parseJsonc(text) {
  return JSON.parse(stripJsonc(text));
}

function resolveEnvValue(value, env = process.env) {
  if (typeof value !== 'string') return '';
  return value.replace(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name) => String(env[name] ?? ''));
}

function positiveInt(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

/** Пути, где OpenCode хранит конфигурацию и ключи (с учётом переменных окружения и opts для тестов). */
function resolveOpenCodePaths(opts = {}) {
  const env = opts.env || process.env;
  const home = opts.homeDir ? path.resolve(String(opts.homeDir)) : os.homedir();
  const configCandidates = [];
  const addDir = (dir) => {
    configCandidates.push(path.join(dir, 'opencode.json'), path.join(dir, 'opencode.jsonc'));
  };
  const explicitConfig = opts.configFile || env.FERST_OPENCODE_CONFIG || env.OPENCODE_CONFIG;
  if (explicitConfig) {
    const raw = String(explicitConfig).trim();
    const p = path.resolve(raw);
    let isDir = /[\\/]$/.test(raw);
    try { if (fs.statSync(p).isDirectory()) isDir = true; } catch { /* */ }
    if (isDir) addDir(p);
    else configCandidates.push(p);
  } else {
    const cfgHome = env.XDG_CONFIG_HOME ? path.resolve(String(env.XDG_CONFIG_HOME)) : path.join(home, '.config');
    addDir(path.join(cfgHome, 'opencode'));
  }
  const uniqConfig = [...new Set(configCandidates)];

  const authCandidates = [];
  const explicitAuth = opts.authFile || env.FERST_OPENCODE_AUTH;
  if (explicitAuth) {
    if (Array.isArray(explicitAuth)) for (const f of explicitAuth) authCandidates.push(path.resolve(String(f)));
    else authCandidates.push(path.resolve(String(explicitAuth)));
  } else {
    const dataHome = env.XDG_DATA_HOME ? path.resolve(String(env.XDG_DATA_HOME)) : path.join(home, '.local', 'share');
    authCandidates.push(path.join(dataHome, 'opencode', 'auth.json'));
    if (env.APPDATA) authCandidates.push(path.join(env.APPDATA, 'opencode', 'auth.json'));
    else authCandidates.push(path.join(home, 'AppData', 'Roaming', 'opencode', 'auth.json'));
    if (env.LOCALAPPDATA) authCandidates.push(path.join(env.LOCALAPPDATA, 'opencode', 'auth.json'));
    else authCandidates.push(path.join(home, 'AppData', 'Local', 'opencode', 'auth.json'));
  }
  const uniqAuth = [...new Set(authCandidates)];
  return { configCandidates: uniqConfig, authCandidates: uniqAuth };
}

function readAuthFiles(paths, env) {
  const keys = new Map(); // lowercased provider id -> { key, path }
  const tokens = new Map(); // lowercased integration id -> { token, kind, source, expires, metadata }
  const files = [];
  const errors = [];
  for (const p of paths) {
    let txt;
    try { txt = fs.readFileSync(p, 'utf8'); } catch (e) {
      if (e.code !== 'ENOENT') errors.push(`Не удалось прочитать ${p}: ${e.message}`);
      continue;
    }
    let data;
    try { data = parseJsonc(txt); } catch (e) {
      errors.push(`Не удалось разобрать ${p}: ${e.message}`);
      continue;
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) continue;
    files.push(p);
    for (const [id, rec] of Object.entries(data)) {
      if (!rec || typeof rec !== 'object') continue;
      const type = String(rec.type || '').toLowerCase();
      const low = id.toLowerCase();
      if (type === 'oauth') {
        const access = resolveEnvValue(String(rec.access ?? rec.access_token ?? ''), env).trim();
        if (access && !tokens.has(low)) tokens.set(low, { token: access, kind: 'oauth', source: p, expires: rec.expires || null, metadata: rec.metadata || null });
        continue;
      }
      const key = resolveEnvValue(String(rec.key ?? rec.apiKey ?? ''), env).trim();
      if (!key || (type && type !== 'api')) continue;
      if (!keys.has(low)) keys.set(low, { key, path: p });
      if (!tokens.has(low)) tokens.set(low, { token: key, kind: 'api', source: p, expires: rec.expires || null, metadata: rec.metadata || null });
    }
  }
  return { keys, tokens, files, errors };
}

function detectReasoning(mv, caps) {
  if (mv && mv.reasoning === false) return false;
  if (mv && mv.reasoning === true) return true;
  if (caps && caps.reasoning && (caps.reasoning.supported || (Array.isArray(caps.reasoning.effort) && caps.reasoning.effort.length))) return true;
  const variants = mv && mv.variants && typeof mv.variants === 'object' ? Object.values(mv.variants) : [];
  for (const v of variants) {
    if (!v || typeof v !== 'object') continue;
    const opt = v.options && typeof v.options === 'object' ? v.options : {};
    if (v.reasoningEffort || opt.reasoningEffort || v.thinking || v.effort || v.thinkingConfig) return true;
  }
  return false;
}

function collectProviders(config, authData, env) {
  const providers = [];
  const seen = new Set();
  const addProvider = (rawId, raw, schema) => {
    if (!raw || typeof raw !== 'object') return;
    const id = String(rawId || '').trim();
    if (!id || seen.has(id)) return;
    const opts = schema === 'providers'
      ? (raw.settings && typeof raw.settings === 'object' ? raw.settings : (raw.options && typeof raw.options === 'object' ? raw.options : {}))
      : (raw.options && typeof raw.options === 'object' ? raw.options : (raw.settings && typeof raw.settings === 'object' ? raw.settings : {}));
    const baseRaw = opts.baseURL ?? opts.baseUrl ?? opts.base_url ?? raw.baseURL ?? raw.baseUrl ?? '';
    const baseUrl = normalizeBaseUrl(resolveEnvValue(String(baseRaw || ''), env).trim());
    if (!baseUrl) return;
    const npm = String(raw.npm || raw.package || '').trim();
    const protocol = /anthropic/i.test(npm) ? 'anthropic' : 'openai';

    const headers = {};
    const headersRaw = opts.headers && typeof opts.headers === 'object' ? opts.headers : {};
    for (const [hk, hv] of Object.entries(headersRaw)) {
      const val = resolveEnvValue(String(hv ?? ''), env).trim();
      if (val) headers[hk.toLowerCase()] = val;
    }

    let apiKey = resolveEnvValue(String(opts.apiKey ?? opts.api_key ?? raw.apiKey ?? ''), env).trim();
    let keySource = apiKey ? 'config' : '';
    if (!apiKey) {
      const m = String(headers.authorization || '').match(/^Bearer\s+(.+)$/i);
      if (m && m[1].trim()) { apiKey = m[1].trim(); keySource = 'headers'; }
    }
    if (!apiKey && headers['x-api-key']) { apiKey = headers['x-api-key'].trim(); keySource = 'headers'; }
    if (!apiKey) {
      const rec = authData.keys.get(id.toLowerCase());
      if (rec && rec.key) { apiKey = rec.key; keySource = 'auth'; }
    }

    const modelsRaw = raw.models && typeof raw.models === 'object' ? raw.models : {};
    const models = [];
    for (const [midRaw, mvRaw] of Object.entries(modelsRaw)) {
      const mid = String(midRaw || '').trim();
      if (!mid) continue;
      const mv = mvRaw && typeof mvRaw === 'object' ? mvRaw : {};
      const name = String(mv.name || mid).replace(/\s+/g, ' ').trim() || mid;
      const limit = mv.limit && typeof mv.limit === 'object' ? mv.limit : {};
      const caps = mv.capabilities && typeof mv.capabilities === 'object' ? mv.capabilities : {};
      const modalities = mv.modalities && typeof mv.modalities === 'object' ? mv.modalities : {};
      const inputMod = Array.isArray(modalities.input) ? modalities.input : (Array.isArray(caps.input) ? caps.input : []);
      const variants = mv.variants && typeof mv.variants === 'object' ? Object.keys(mv.variants) : [];
      const contextLength = positiveInt(limit.context ?? limit.input ?? mv.contextLength ?? mv.context_length);
      const maxOutput = positiveInt(limit.output ?? mv.maxOutput ?? mv.max_output);
      const reasoning = detectReasoning(mv, caps);
      const vision = mv.attachment === true || inputMod.includes('image') || (Array.isArray(mv.modalities?.input) && mv.modalities.input.includes('image'));
      models.push({ id: mid, name, contextLength, maxOutput, reasoning, vision, variants });
    }
    if (!models.length) return;
    seen.add(id);
    providers.push({
      id, name: String(raw.name || id).replace(/\s+/g, ' ').trim() || id,
      npm, protocol, baseUrl, apiKey, hasApiKey: !!apiKey, keySource: keySource || 'none', models,
    });
  };
  const providerMap = config && config.provider && typeof config.provider === 'object' ? config.provider : {};
  for (const [id, raw] of Object.entries(providerMap)) addProvider(id, raw, 'provider');
  const providersMap = config && config.providers && typeof config.providers === 'object' ? config.providers : {};
  for (const [id, raw] of Object.entries(providersMap)) addProvider(id, raw, 'providers');
  return providers;
}

/** Прочитать OpenCode-конфигурацию и вернуть внутреннее представление (с apiKey — не для API!). */
function loadOpenCode(opts = {}) {
  const env = opts.env || process.env;
  const paths = resolveOpenCodePaths({ ...opts, env });
  const errors = [];
  let config = null;
  let configPath = null;
  for (const p of paths.configCandidates) {
    let txt;
    try { txt = fs.readFileSync(p, 'utf8'); } catch (e) {
      if (e.code !== 'ENOENT') errors.push(`Не удалось прочитать ${p}: ${e.message}`);
      continue;
    }
    try { config = parseJsonc(txt); configPath = p; break; } catch (e) {
      errors.push(`Ошибка в ${p}: ${e.message}`);
    }
  }
  const authData = readAuthFiles(paths.authCandidates, env);
  errors.push(...authData.errors);
  let providers = [];
  try { providers = config ? collectProviders(config, authData, env) : []; } catch (e) { errors.push(`Не удалось разобрать провайдеров OpenCode: ${e.message}`); }
  const models = [];
  const modelSeen = new Set();
  let totalModels = 0;
  for (const prov of providers) {
    for (const m of prov.models) {
      if (totalModels >= MAX_MODELS) break;
      const key = `${prov.id}/${m.id}`;
      if (modelSeen.has(key)) continue;
      modelSeen.add(key);
      totalModels++;
      models.push({
        key, provider: prov.id, providerName: prov.name, id: m.id, name: m.name,
        contextLength: m.contextLength || null, maxOutput: m.maxOutput || null,
        reasoning: !!m.reasoning, vision: !!m.vision, protocol: prov.protocol,
      });
    }
  }
  return {
    available: providers.length > 0 && models.length > 0,
    configFound: !!configPath,
    configPath: configPath || null,
    configPathsTried: paths.configCandidates,
    authPaths: authData.files,
    authPathsTried: paths.authCandidates,
    authTokens: authData.tokens,
    errors,
    providers,
    models,
  };
}

/** Найти CLI OpenCode (нужен для получения токена аккаунта OpenCode Go/Console через `auth export`). */
function findOpenCodeCli(opts = {}) {
  const env = opts.env || process.env;
  const home = opts.homeDir ? path.resolve(opts.homeDir) : os.homedir();
  const isWin = process.platform === 'win32';
  const cands = [];
  if (opts.cliPath) cands.push(String(opts.cliPath));
  if (env.FERST_OPENCODE_CLI) cands.push(String(env.FERST_OPENCODE_CLI));
  const pathDirs = String(env.PATH || '').split(path.delimiter).filter(Boolean);
  const names = isWin ? ['opencode-cli.exe', 'opencode.exe'] : ['opencode-cli', 'opencode'];
  for (const dir of pathDirs) for (const n of names) cands.push(path.join(dir.replace(/^"|"$/g, ''), n));
  if (isWin) {
    const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
    const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    cands.push(path.join(localAppData, 'Programs', '@opencode-aidesktop', 'resources', 'opencode-cli.exe'));
    try {
      const cliRoot = path.join(appData, 'ai.opencode.desktop', 'cli');
      const dirs = fs.readdirSync(cliRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort().reverse();
      for (const d of dirs) cands.push(path.join(cliRoot, d, 'opencode-cli.exe'), path.join(cliRoot, d, 'opencode-cli'));
    } catch { /* нет desktop CLI */ }
  } else {
    cands.push(path.join(home, '.local', 'bin', 'opencode-cli'), path.join(home, '.local', 'bin', 'opencode'), path.join(home, '.opencode', 'bin', 'opencode'), '/usr/local/bin/opencode-cli', '/usr/bin/opencode-cli');
  }
  for (const c of cands) {
    try { if (c && fs.existsSync(c) && fs.statSync(c).isFile()) return path.resolve(c); } catch { /* */ }
  }
  return null;
}

/** Выбрать активный OAuth/API credential интеграции opencode из вывода `opencode auth export opencode`. */
function pickOpenCodeAccountFromExport(data) {
  const list = Array.isArray(data) ? data : (data && Array.isArray(data.credentials) ? data.credentials : []);
  const matches = [];
  for (const e of list) {
    if (!e || typeof e !== 'object') continue;
    const integ = String(e.integrationID || e.integrationId || e.integration || '').toLowerCase();
    if (!['opencode', 'opencode-go', 'opencode-zen'].includes(integ)) continue;
    const v = e.value && typeof e.value === 'object' ? e.value : {};
    const kind = String(v.type || '').toLowerCase();
    const token = String(kind === 'oauth' ? (v.access || v.access_token || '') : (v.key || v.apiKey || '')).trim();
    if (!token) continue;
    matches.push({
      token, kind: kind || 'key', label: String(e.label || ''), active: e.active === true,
      expires: v.expires || null, metadata: v.metadata || null, integrationID: String(e.integrationID || integ),
    });
  }
  return matches.find((x) => x.active) || matches[matches.length - 1] || null;
}

function runCliAuthExport(cliPath, env) {
  const run = (args) => execFileSync(cliPath, args, {
    encoding: 'utf8', timeout: 8000, windowsHide: true, maxBuffer: 2 * 1024 * 1024,
    env: { ...process.env, ...(env || {}) }, stdio: ['ignore', 'pipe', 'ignore'],
  });
  try {
    const parsed = parseJsonc(run(['auth', 'export', 'opencode']));
    if (parsed && (!Array.isArray(parsed) || parsed.length)) return parsed;
  } catch { /* пробуем экспорт всех интеграций */ }
  return parseJsonc(run(['auth', 'export']));
}

function resolveOpenCodeAccount({ env = process.env, cliPath = null, cliOutput = undefined, runCli = null, authTokens = null } = {}) {
  const envKey = String(env.OPENCODE_API_KEY || env.OPENCODE_GO_API_KEY || '').trim();
  if (envKey) return { token: envKey, source: 'env', label: 'OPENCODE_API_KEY', kind: 'key' };
  if (cliOutput !== undefined) {
    try { const picked = pickOpenCodeAccountFromExport(cliOutput); if (picked) return { ...picked, source: 'cli' }; } catch { /* */ }
  }
  if (cliPath) {
    try {
      const data = runCli ? runCli(cliPath, ['auth', 'export', 'opencode'], env) : runCliAuthExport(cliPath, env);
      const picked = pickOpenCodeAccountFromExport(data);
      if (picked) return { ...picked, source: 'cli' };
    } catch { /* CLI/аккаунт недоступен — просто нет встроенных моделей */ }
  }
  if (authTokens && typeof authTokens.get === 'function') {
    for (const id of ['opencode', 'opencode-go', 'opencode-zen']) {
      const t = authTokens.get(id);
      if (t && t.token) return { token: t.token, source: 'auth', label: id, kind: t.kind || 'key', expires: t.expires || null, metadata: t.metadata || null };
    }
  }
  return null;
}

function fetchBuiltinRawModels(providerId, token, fetchImpl, timeoutMs = 6000) {
  const url = providerId === 'opencode-go'
    ? 'https://opencode.ai/inference/go/v1/models'
    : 'https://opencode.ai/inference/v1/models';
  const f = fetchImpl || ((...args) => fetch(...args));
  const opts = {
    headers: {
      Authorization: 'Bearer ' + String(token || ''),
      Accept: 'application/json',
      'User-Agent': 'infinity-agent/1.9.0',
      'x-opencode-session': 'ferst-catalog',
    },
  };
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') opts.signal = AbortSignal.timeout(timeoutMs);
  return Promise.resolve(f(url, opts)).then(async (r) => {
    if (!r || !r.ok) throw new Error('HTTP ' + (r ? r.status : '?'));
    const j = await r.json();
    const arr = j && Array.isArray(j.data) ? j.data : (j && Array.isArray(j.models) ? j.models : []);
    return arr;
  });
}

function normalizeBuiltinModels(providerId, rawModels) {
  const out = [];
  const seen = new Set();
  for (const m of Array.isArray(rawModels) ? rawModels : []) {
    if (!m || typeof m !== 'object') continue;
    const type = String(m.type || 'chat').toLowerCase();
    if (type !== 'chat') continue;
    const id = String(m.id || m.name || '').trim();
    if (!id || seen.has(id)) continue;
    if (providerId === 'opencode') {
      const price = m.cost && m.cost.text ? m.cost.text : null;
      const pin = price && price.input ? Number(price.input.price) : NaN;
      const pout = price && price.output ? Number(price.output.price) : NaN;
      if (!(pin === 0 && pout === 0)) continue; // у Console показываем бесплатные chat-модели
    }
    seen.add(id);
    const limit = m.limit && typeof m.limit === 'object' ? m.limit : {};
    const caps = m.capabilities && typeof m.capabilities === 'object' ? m.capabilities : {};
    const mods = m.modalities && typeof m.modalities === 'object' ? m.modalities : {};
    const inputMods = Array.isArray(mods.input) ? mods.input : [];
    const vision = inputMods.some((x) => /^image\//i.test(String(x))) || inputMods.includes('image');
    out.push({
      id, name: String(m.name || id).replace(/\s+/g, ' ').trim() || id,
      contextLength: positiveInt(limit.context ?? limit.input),
      maxOutput: positiveInt(limit.output),
      reasoning: !!(caps.reasoning && (caps.reasoning.supported || caps.reasoning.effort || caps.reasoning.default || caps.reasoning.toggle)),
      vision, variants: [],
    });
  }
  return out;
}

/**
 * Полная загрузка: конфиг OpenCode + встроенные провайдеры аккаунта OpenCode:
 *   opencode-go — модели подписки OpenCode Go (https://opencode.ai/inference/go/openai)
 *   opencode    — бесплатные chat-модели OpenCode Console (https://opencode.ai/inference/openai)
 * Токен берётся из OPENCODE_API_KEY, `opencode auth export opencode` (активный аккаунт) или auth.json.
 */
async function loadOpenCodeAsync(opts = {}) {
  const loaded = loadOpenCode(opts);
  const env = opts.env || process.env;
  const includeBuiltins = opts.builtins !== false && (opts.builtins === true || !opts.homeDir);
  if (!includeBuiltins) return loaded;
  try {
    const cliPath = opts.cliPath || findOpenCodeCli({ env, homeDir: opts.homeDir });
    const account = resolveOpenCodeAccount({
      env, cliPath, cliOutput: opts.cliOutput, runCli: opts.runCli, authTokens: loaded.authTokens,
    });
    if (!account || !account.token) return loaded;
    const fetchImpl = opts.fetchImpl || ((...args) => fetch(...args));
    const existing = new Set(loaded.providers.map((p) => p.id));
    const wanted = ['opencode-go', 'opencode'].filter((id) => !existing.has(id));
    if (!wanted.length) return loaded;
    const results = await Promise.all(wanted.map(async (pid) => {
      try {
        const raw = await fetchBuiltinRawModels(pid, account.token, fetchImpl, opts.builtinTimeoutMs || 6000);
        return { pid, models: normalizeBuiltinModels(pid, raw), error: null };
      } catch (e) {
        return { pid, models: [], error: (e && e.message) || String(e) };
      }
    }));
    const existingModelKeys = new Set((loaded.models || []).map((m) => m.key));
    const builtinProviders = [];
    for (const r of results) {
      if (r.error) {
        if (opts.builtinErrors !== false) loaded.errors.push(`OpenCode ${r.pid === 'opencode-go' ? 'Go' : 'Console'}: не удалось получить список моделей (${String(r.error).slice(0, 120)})`);
        continue;
      }
      if (!r.models.length) continue;
      const isGo = r.pid === 'opencode-go';
      const prov = {
        id: r.pid, name: isGo ? 'OpenCode Go' : 'OpenCode (Console, бесплатные)',
        npm: '@opencode/ai/providers/openai-compatible', protocol: 'openai',
        baseUrl: isGo ? 'https://opencode.ai/inference/go/openai' : 'https://opencode.ai/inference/openai',
        apiKey: account.token, hasApiKey: true,
        keySource: account.source === 'env' ? 'opencode-env' : (account.source === 'auth' ? 'opencode-auth' : 'opencode-oauth'),
        accountLabel: String(account.label || '').slice(0, 80), models: r.models,
      };
      builtinProviders.push(prov);
      for (const m of r.models) {
        const key = `${prov.id}/${m.id}`;
        if (existingModelKeys.has(key)) continue;
        existingModelKeys.add(key);
        loaded.models.push({
          key, provider: prov.id, providerName: prov.name, id: m.id, name: m.name,
          contextLength: m.contextLength || null, maxOutput: m.maxOutput || null,
          reasoning: !!m.reasoning, vision: !!m.vision, protocol: 'openai',
        });
      }
    }
    if (builtinProviders.length) loaded.providers = [...builtinProviders, ...loaded.providers];
    loaded.available = loaded.providers.length > 0 && loaded.models.length > 0;
  } catch (e) {
    if (opts.builtinErrors !== false) loaded.errors.push('OpenCode аккаунт: ' + String((e && e.message) || e).slice(0, 160));
  }
  return loaded;
}

/** Публичное (без ключей) состояние каталога OpenCode + отметки о подключённых моделях INFINITY-AGENT. */
function publicCatalog(loaded, registryModels = [], activeId = null) {
  const data = loaded && typeof loaded === 'object' ? loaded : {};
  const linkedByKey = new Map();
  for (const m of Array.isArray(registryModels) ? registryModels : []) {
    if (!m || m.source !== 'opencode' || !m.opencodeProvider) continue;
    const mid = m.opencodeModel || m.model || '';
    if (!mid) continue;
    linkedByKey.set(`${m.opencodeProvider}/${mid}`, m);
  }
  const providers = (Array.isArray(data.providers) ? data.providers : []).map((p) => ({
    id: p.id, name: p.name, baseUrl: p.baseUrl, protocol: p.protocol || 'openai',
    npm: p.npm || '', hasApiKey: !!p.apiKey, keySource: p.keySource || 'none',
    modelCount: Array.isArray(p.models) ? p.models.length : 0,
  }));
  const models = (Array.isArray(data.models) ? data.models : []).map((x) => {
    const linked = linkedByKey.get(x.key) || null;
    return {
      key: x.key, provider: x.provider, providerName: x.providerName, id: x.id, name: x.name,
      contextLength: x.contextLength || null, maxOutput: x.maxOutput || null,
      reasoning: !!x.reasoning, vision: !!x.vision, protocol: x.protocol || 'openai',
      connectedId: linked ? linked.id : null,
      active: !!(linked && activeId && linked.id === activeId),
    };
  });
  return {
    available: !!data.available,
    configFound: !!data.configFound,
    configPath: data.configPath || null,
    configPathsTried: data.configPathsTried || [],
    authPaths: data.authPaths || [],
    authPathsTried: data.authPathsTried || [],
    errors: data.errors || [],
    providers,
    models,
    total: models.length,
    connected: models.filter((x) => x.connectedId).length,
  };
}

function openCodeEntryName(provider, item) {
  const pn = String((provider && (provider.name || provider.id)) || 'OpenCode').replace(/\s+/g, ' ').trim();
  const mn = String((item && (item.name || item.id)) || '').replace(/\s+/g, ' ').trim();
  return `${pn}: ${mn}`.slice(0, 60);
}

function findLinkedModel(store, providerId, modelId) {
  return (store.list() || []).find((m) => m && m.source === 'opencode'
    && String(m.opencodeProvider || '') === String(providerId || '')
    && String(m.opencodeModel || m.model || '') === String(modelId || '')) || null;
}

/**
 * Импортировать/обновить выбранные модели OpenCode в реестр INFINITY-AGENT.
 * keys — массив вида "provider/modelId". Возвращает { added, updated, skipped, notFound, ids }.
 */
async function importOpenCodeModels(store, keys, loaded = null, opts = {}) {
  const data = loaded || await loadOpenCodeAsync(opts);
  const byKey = new Map((data.models || []).map((x) => [x.key, x]));
  const provById = new Map((data.providers || []).map((p) => [p.id, p]));
  const notFound = [];
  const ids = [];
  const addedIds = [];
  const updatedIds = [];
  const seen = new Set();
  for (const rawKey of Array.isArray(keys) ? keys : []) {
    const key = String(rawKey || '').trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const item = byKey.get(key);
    const prov = item ? provById.get(item.provider) : null;
    if (!item || !prov) { notFound.push(key); continue; }
    const existing = findLinkedModel(store, prov.id, item.id);
    if (existing) {
      const patch = { type: 'cloud', baseUrl: prov.baseUrl, model: item.id, contextLength: item.contextLength || null };
      if (prov.apiKey) patch.apiKey = prov.apiKey;
      const updated = await store.update(existing.id, patch);
      if (updated) { updatedIds.push(updated.id); ids.push(updated.id); }
    } else {
      const created = await store.add({
        name: openCodeEntryName(prov, item), type: 'cloud', baseUrl: prov.baseUrl, model: item.id,
        apiKey: prov.apiKey || '', contextLength: item.contextLength || null,
        source: 'opencode', opencodeProvider: prov.id, opencodeModel: item.id,
      });
      addedIds.push(created.id);
      ids.push(created.id);
    }
  }
  return {
    added: addedIds.length, updated: updatedIds.length, skipped: notFound.length,
    notFound, ids, addedIds, updatedIds,
  };
}

/** Обновить ключи/адреса/контекст у уже подключённых моделей OpenCode (новые не добавляются). */
async function syncOpenCodeLinkedModels(store, loaded = null, opts = {}) {
  const linked = (store.list() || []).filter((m) => m && m.source === 'opencode');
  if (!linked.length) return { total: 0, updated: 0, unchanged: 0, missing: 0, missingKeys: [], ids: [] };
  const data = loaded || await loadOpenCodeAsync(opts);
  const byKey = new Map((data.models || []).map((x) => [x.key, x]));
  const provById = new Map((data.providers || []).map((p) => [p.id, p]));
  let updated = 0, unchanged = 0, missing = 0;
  const missingKeys = [];
  const ids = [];
  for (const ent of linked) {
    const key = `${ent.opencodeProvider || ''}/${ent.opencodeModel || ent.model || ''}`;
    const item = byKey.get(key);
    const prov = item ? provById.get(item.provider) : null;
    if (!item || !prov) { missing++; missingKeys.push(key); continue; }
    const patch = {};
    if (prov.baseUrl && normalizeBaseUrl(prov.baseUrl) !== normalizeBaseUrl(ent.baseUrl)) patch.baseUrl = prov.baseUrl;
    if ((ent.type || 'local') !== 'cloud') patch.type = 'cloud';
    const curCtx = ent.contextLength || null;
    const newCtx = item.contextLength || null;
    if (curCtx !== newCtx) patch.contextLength = newCtx;
    if (prov.apiKey && prov.apiKey !== ent.apiKey) patch.apiKey = prov.apiKey;
    if ((ent.model || '') !== item.id) patch.model = item.id;
    if (!ent.name) patch.name = openCodeEntryName(prov, item);
    if (!Object.keys(patch).length) { unchanged++; continue; }
    const up = await store.update(ent.id, patch);
    if (up) { updated++; ids.push(up.id); }
  }
  return { total: linked.length, updated, unchanged, missing, missingKeys, ids };
}

module.exports = {
  stripJsonc,
  parseJsonc,
  resolveOpenCodePaths,
  loadOpenCode,
  loadOpenCodeAsync,
  publicCatalog,
  importOpenCodeModels,
  syncOpenCodeLinkedModels,
  openCodeEntryName,
  findLinkedModel,
  findOpenCodeCli,
  pickOpenCodeAccountFromExport,
  resolveOpenCodeAccount,
  normalizeBuiltinModels,
};
