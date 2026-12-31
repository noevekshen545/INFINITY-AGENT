'use strict';
/**
 * Голос INFINITY-AGENT: распознавание (STT) и синтез (TTS) речи через настраиваемые движки.
 *
 * Поддерживаются:
 *  - браузерные движки Web Speech API (browser) — работают на стороне интерфейса;
 *  - OpenAI-совместимые HTTP API (openai) — OpenAI, Groq, faster-whisper-server, Speaches,
 *    whisper.cpp server, Silero API и любые совместимые сервисы;
 *  - локальный whisper.cpp (whispercpp) — бинарник whisper-cli + модель ggml;
 *  - локальный faster-whisper (faster-whisper) — Python-скрипт tools/voice/faster_whisper_stt.py;
 *  - whisper.cpp server (whispercpp-server) — POST multipart на /inference;
 *  - локальный Silero (silero) — Python-скрипт tools/voice/silero_tts.py (torch.hub);
 *  - произвольный HTTP (http) — свой URL, шаблон JSON-запроса и разбор ответа;
 *  - произвольная локальная команда (command) — шаблон с {input}/{output}/{text}/{out} и др.
 *
 * Ключи API хранятся только в settings.json профиля и наружу не возвращаются (publicVoiceConfig).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const runtimeTools = require('./runtime-tools');

class VoiceError extends Error {
  constructor(message, code = 'voice_error') {
    super(String(message || 'Ошибка голосового движка'));
    this.name = 'VoiceError';
    this.code = code;
  }
}

const STT_TYPES = ['browser', 'openai', 'whispercpp', 'faster-whisper', 'whispercpp-server', 'http', 'command'];
const TTS_TYPES = ['browser', 'openai', 'silero', 'http', 'command'];
const AUTH_MODES = ['bearer', 'header', 'none'];
const RESPONSE_TYPES = ['audio', 'json-base64', 'json-url'];
const AUDIO_FORMATS = ['mp3', 'wav', 'ogg', 'opus', 'flac', 'pcm', 'm4a', 'aac'];

const DEFAULT_WAKE_PHRASES = ['Ферст привет'];
const DEFAULT_WAKE_GREETING = 'Привет! Слушаю.';
const DEFAULT_STOP_PHRASES = ['стоп', 'хватит', 'замолчи', 'тише', 'отмена', 'остановись', 'прекрати', 'выключись', 'пока'];

const HELPER_DIR = path.join(__dirname, '..', 'tools', 'voice');
const FASTER_WHISPER_SCRIPT = path.join(HELPER_DIR, 'faster_whisper_stt.py');
const SILERO_SCRIPT = path.join(HELPER_DIR, 'silero_tts.py');

/** Список стандартных движков, создаваемый при первом запуске (дальше пользователь может их менять/удалять). */
function defaultEngines() {
  return [
    {
      id: 'browser-stt', kind: 'stt', type: 'browser', name: 'Браузер (Web Speech API)', language: 'ru',
    },
    {
      id: 'whisper-local', kind: 'stt', type: 'whispercpp', name: 'Whisper локально (whisper.cpp)',
      command: '', modelPath: '', model: '', language: 'ru', extraArgs: '', timeoutMs: 180000,
    },
    {
      id: 'faster-whisper-local', kind: 'stt', type: 'faster-whisper', name: 'Whisper локально (faster-whisper)',
      python: '', model: 'small', device: 'auto', computeType: 'auto', language: 'ru', timeoutMs: 600000,
    },
    {
      id: 'api-stt', kind: 'stt', type: 'openai', name: 'API распознавания (OpenAI-совместимый)',
      baseUrl: '', path: '', apiKey: '', authMode: 'bearer', authHeader: '', model: 'whisper-1',
      language: 'ru', prompt: '', timeoutMs: 120000,
    },
    {
      id: 'browser-tts', kind: 'tts', type: 'browser', name: 'Браузер (голоса системы)', language: 'ru',
    },
    {
      id: 'silero-local', kind: 'tts', type: 'silero', name: 'Silero локально (Python / torch)',
      python: '', model: 'latest', voice: 'xenia', language: 'ru', sampleRate: 48000, timeoutMs: 600000,
    },
    {
      id: 'silero-server', kind: 'tts', type: 'http', name: 'Silero / TTS HTTP-сервер',
      baseUrl: 'http://127.0.0.1:8000/tts', authMode: 'none', apiKey: '', authHeader: '',
      voice: 'xenia', model: 'v5_5_ru', format: 'wav', language: 'ru', responseType: 'audio', responseField: '',
      requestTemplate: '{"text":"{{text}}","speaker":"{{voice}}","sample_rate":48000}', timeoutMs: 120000,
    },
    {
      id: 'api-tts', kind: 'tts', type: 'openai', name: 'API синтеза (OpenAI-совместимый)',
      baseUrl: '', path: '', apiKey: '', authMode: 'bearer', authHeader: '', model: 'tts-1', voice: 'alloy',
      format: 'mp3', language: 'ru', speed: 1, timeoutMs: 120000,
    },
  ];
}

function defaultVoiceConfig() {
  return {
    input: { engineId: 'browser-stt' },
    output: { engineId: 'browser-tts', rate: 1, volume: 1 },
    wake: {
      enabled: false,
      phrases: [...DEFAULT_WAKE_PHRASES],
      greeting: DEFAULT_WAKE_GREETING,
      followUpSec: 15,
      stopPhrases: [...DEFAULT_STOP_PHRASES],
      bargeIn: true,
      abortOnStop: true,
    },
    engines: defaultEngines(),
  };
}

function clampNum(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}
function trimStr(v, maxLen = 500) {
  return String(v == null ? '' : v).trim().slice(0, maxLen);
}
function slugId(v) {
  return trimStr(v, 80).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
}

/** Список фраз из массива или строки (через запятую / перевод строки). */
function parsePhraseList(input, { maxItems = 12, maxLen = 160 } = {}) {
  let items = [];
  if (Array.isArray(input)) {
    for (const x of input) {
      if (typeof x === 'string') items.push(...x.split(/[,\n;]+/));
    }
  } else if (typeof input === 'string') {
    items = input.split(/[,\n;]+/);
  }
  const out = [];
  const seen = new Set();
  for (const raw of items) {
    const s = String(raw || '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
    const key = s.toLowerCase();
    if (!s || seen.has(key)) continue;
    seen.add(key);
    out.push(s);
    if (out.length >= maxItems) break;
  }
  return out;
}

function normalizeEngine(raw, kindHint) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const kind = kindHint === 'tts' || r.kind === 'tts' ? 'tts' : (kindHint === 'stt' || r.kind === 'stt' ? 'stt' : 'stt');
  const allowed = kind === 'tts' ? TTS_TYPES : STT_TYPES;
  let type = trimStr(r.type, 40).toLowerCase();
  if (!allowed.includes(type)) type = (r.type === 'browser') ? 'browser' : 'openai';
  const id = slugId(r.id) || `${kind}-${type}-${Math.random().toString(36).slice(2, 8)}`;
  const authDefault = type === 'openai' ? 'bearer' : (type === 'http' && r.authMode ? String(r.authMode) : 'none');
  const e = {
    id,
    kind,
    type,
    name: trimStr(r.name, 100) || type,
    baseUrl: trimStr(r.baseUrl, 500),
    path: trimStr(r.path, 200),
    apiKey: trimStr(r.apiKey, 1200),
    authMode: AUTH_MODES.includes(String(r.authMode || '')) ? String(r.authMode) : authDefault,
    authHeader: trimStr(r.authHeader, 100),
    model: trimStr(r.model, 160),
    voice: trimStr(r.voice, 120),
    format: trimStr(r.format, 20).toLowerCase(),
    language: trimStr(r.language, 20) || 'ru',
    command: trimStr(r.command, 1000),
    modelPath: trimStr(r.modelPath, 500),
    extraArgs: trimStr(r.extraArgs, 1000),
    python: trimStr(r.python, 500),
    siteDir: trimStr(r.siteDir, 500),
    torchHome: trimStr(r.torchHome, 500),
    hubDir: trimStr(r.hubDir, 500),
    device: trimStr(r.device, 20).toLowerCase() || 'auto',
    computeType: trimStr(r.computeType, 20).toLowerCase() || 'auto',
    audioField: trimStr(r.audioField, 80) || 'file',
    fieldsTemplate: trimStr(r.fieldsTemplate, 8000),
    requestTemplate: trimStr(r.requestTemplate, 12000),
    responseType: '',
    responseField: trimStr(r.responseField, 120),
    prompt: trimStr(r.prompt, 1000),
    speed: clampNum(r.speed === undefined || r.speed === '' ? 1 : r.speed, 0.25, 4, 1),
    sampleRate: Math.round(clampNum(r.sampleRate === undefined || r.sampleRate === '' ? 48000 : r.sampleRate, 8000, 96000, 48000)),
    timeoutMs: Math.round(clampNum(r.timeoutMs === undefined || r.timeoutMs === '' ? 120000 : r.timeoutMs, 5000, 1800000, 120000)),
  };
  // Значения по умолчанию для конкретных типов
  if (type === 'openai') {
    if (!e.model) e.model = kind === 'tts' ? 'tts-1' : 'whisper-1';
    if (kind === 'tts') {
      if (!e.voice) e.voice = 'alloy';
      if (!e.format) e.format = 'mp3';
    }
    if (!e.language) e.language = 'ru';
  } else if (type === 'http') {
    e.responseType = RESPONSE_TYPES.includes(String(r.responseType || '')) ? String(r.responseType) : 'audio';
    if (!e.format) e.format = 'wav';
    if (kind === 'tts' && !e.requestTemplate) {
      e.requestTemplate = '{"text":"{{text}}","voice":"{{voice}}","model":"{{model}}","format":"{{format}}"}';
    }
  } else if (type === 'whispercpp') {
    if (!e.timeoutMs || e.timeoutMs === 120000) e.timeoutMs = 180000;
  } else if (type === 'faster-whisper') {
    if (!e.model) e.model = 'small';
    if (e.timeoutMs === 120000) e.timeoutMs = 600000;
  } else if (type === 'whispercpp-server') {
    if (!e.path) e.path = '/inference';
  } else if (type === 'silero') {
    // Silero всегда использует последнюю версию модели (определяется silero_tts.py).
    e.model = 'latest';
    if (!e.voice) e.voice = 'xenia';
    if (!e.torchHome) e.torchHome = '';
    if (e.timeoutMs === 120000) e.timeoutMs = 600000;
  } else if (type === 'command') {
    if (kind === 'tts' && !e.format) e.format = 'wav';
  } else if (type === 'browser') {
    if (!e.language) e.language = 'ru';
    // у браузерного движка нет API-полей
    for (const k of ['baseUrl', 'path', 'apiKey', 'authHeader', 'model', 'voice', 'format', 'command', 'modelPath', 'extraArgs', 'python', 'siteDir', 'torchHome', 'hubDir', 'device', 'computeType', 'audioField', 'fieldsTemplate', 'requestTemplate', 'responseField', 'prompt']) e[k] = '';
    e.authMode = 'none';
    e.responseType = '';
  }
  return e;
}

function normalizeWakeConfig(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const phrases = parsePhraseList(r.phrases !== undefined ? r.phrases : r.phrase, { maxItems: 12, maxLen: 160 });
  const stopPhrases = parsePhraseList(r.stopPhrases, { maxItems: 30, maxLen: 120 });
  return {
    enabled: r.enabled === true || r.enabled === 'true',
    phrases: phrases.length ? phrases : [...DEFAULT_WAKE_PHRASES],
    greeting: r.greeting === undefined || r.greeting === null ? DEFAULT_WAKE_GREETING : trimStr(r.greeting, 500),
    followUpSec: Math.round(clampNum(r.followUpSec === undefined || r.followUpSec === '' ? 15 : r.followUpSec, 0, 300, 15)),
    stopPhrases: stopPhrases.length ? stopPhrases : [...DEFAULT_STOP_PHRASES],
    bargeIn: r.bargeIn !== false,
    abortOnStop: r.abortOnStop !== false,
  };
}

/** Привести настройки голоса к полному каноническому виду. */
function normalizeVoiceConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  let enginesInput = Array.isArray(src.engines) ? src.engines : null;
  let engines;
  if (enginesInput) {
    engines = [];
    const seen = new Set();
    for (const item of enginesInput) {
      if (!item || typeof item !== 'object') continue;
      const kind = item.kind === 'tts' ? 'tts' : 'stt';
      let e = normalizeEngine(item, kind);
      let id = e.id;
      let n = 2;
      while (seen.has(id)) { id = `${e.id}-${n++}`; }
      seen.add(id);
      e = { ...e, id };
      engines.push(e);
    }
  } else {
    // Первый запуск / старые настройки без voice: создаём стандартный набор движков.
    engines = defaultEngines().map((e) => normalizeEngine(e, e.kind));
  }
  const findKind = (id, kind) => engines.find((e) => e.id === id && e.kind === kind) || null;
  const inRaw = src.input && typeof src.input === 'object' ? src.input : {};
  const outRaw = src.output && typeof src.output === 'object' ? src.output : {};
  let inId = trimStr(inRaw.engineId, 80);
  if (!findKind(inId, 'stt')) {
    const fallback = engines.find((e) => e.kind === 'stt' && e.id === 'browser-stt') || engines.find((e) => e.kind === 'stt');
    inId = fallback ? fallback.id : '';
  }
  let outId = trimStr(outRaw.engineId, 80);
  if (!findKind(outId, 'tts')) {
    const fallback = engines.find((e) => e.kind === 'tts' && e.id === 'browser-tts') || engines.find((e) => e.kind === 'tts');
    outId = fallback ? fallback.id : '';
  }
  return {
    input: { engineId: inId },
    output: {
      engineId: outId,
      rate: clampNum(outRaw.rate === undefined || outRaw.rate === '' ? 1 : outRaw.rate, 0.5, 2, 1),
      volume: clampNum(outRaw.volume === undefined || outRaw.volume === '' ? 1 : outRaw.volume, 0, 1, 1),
    },
    wake: normalizeWakeConfig(src.wake),
    engines,
  };
}

/**
 * Слить входящие настройки голоса с сохранёнными: ключи API, не присланные заново, сохраняются;
 * clearApiKey:true очищает ключ; частичные обновления разделов не затирают остальные.
 */
function mergeVoiceConfig(incoming, previous) {
  const prev = normalizeVoiceConfig(previous);
  const raw = incoming && typeof incoming === 'object' ? incoming : {};
  const prevMap = new Map(prev.engines.map((e) => [e.id, e]));
  let engines;
  if (Array.isArray(raw.engines)) {
    engines = [];
    const seen = new Set();
    for (const item of raw.engines) {
      if (!item || typeof item !== 'object') continue;
      const e = { ...item };
      const kind = e.kind === 'tts' ? 'tts' : 'stt';
      let norm = normalizeEngine(e, kind);
      let id = norm.id;
      let n = 2;
      while (seen.has(id)) { id = `${norm.id}-${n++}`; }
      seen.add(id);
      const prevE = prevMap.get(id);
      if (String(e.apiKey || '').trim()) {
        e.apiKey = String(e.apiKey).trim();
      } else if (e.clearApiKey === true) {
        e.apiKey = '';
      } else if (prevE) {
        e.apiKey = prevE.apiKey || '';
      } else {
        e.apiKey = '';
      }
      delete e.clearApiKey;
      norm = normalizeEngine({ ...norm, id, apiKey: e.apiKey }, kind);
      engines.push(norm);
    }
  } else {
    engines = prev.engines;
  }
  const input = raw.input && typeof raw.input === 'object' ? { ...prev.input, ...raw.input } : prev.input;
  const output = raw.output && typeof raw.output === 'object' ? { ...prev.output, ...raw.output } : prev.output;
  const wake = raw.wake && typeof raw.wake === 'object' ? { ...prev.wake, ...raw.wake } : prev.wake;
  return normalizeVoiceConfig({ input, output, wake, engines });
}

/** Публичное представление настроек голоса: без ключей API. */
function publicVoiceConfig(voice) {
  const v = normalizeVoiceConfig(voice);
  return {
    input: { ...v.input },
    output: { ...v.output },
    wake: { ...v.wake, phrases: [...v.wake.phrases], stopPhrases: [...v.wake.stopPhrases] },
    engines: v.engines.map((e) => ({
      ...e,
      apiKey: '',
      hasApiKey: !!e.apiKey,
      apiKeyHint: e.apiKey ? '••••' + String(e.apiKey).slice(-4) : '',
    })),
  };
}

/** Каталог предустановок движков и диагностика локальных инструментов для интерфейса. */
function voiceCatalog() {
  const mk = (kind, raw) => {
    const e = normalizeEngine({ ...raw, id: '' }, kind);
    e.id = '';
    e.apiKey = '';
    return e;
  };
  const presets = {
    stt: [
      { key: 'browser', label: 'Браузер (Web Speech API)', hint: 'Без установки и ключей; работает в Chrome/Edge, в Electron зависит от сервиса системы.', engine: mk('stt', { type: 'browser', name: 'Браузер (Web Speech API)', language: 'ru' }) },
      { key: 'openai', label: 'API распознавания (OpenAI-совместимый)', hint: 'OpenAI Whisper API, Groq, faster-whisper-server, Speaches, локальный whisper.cpp server и др.', engine: mk('stt', { type: 'openai', name: 'API распознавания', baseUrl: '', path: '', authMode: 'bearer', model: 'whisper-1', language: 'ru' }) },
      { key: 'whispercpp', label: 'Whisper локально (whisper.cpp)', hint: 'Локальный бинарник whisper-cli/main и файл модели ggml (.bin/.gguf). Без Python и интернета.', engine: mk('stt', { type: 'whispercpp', name: 'Whisper локально (whisper.cpp)', language: 'ru' }) },
      { key: 'faster-whisper', label: 'Whisper локально (faster-whisper, Python)', hint: 'Установка в один клик: скачивает faster-whisper и выбранную модель в папку данных, настраивает и подключает движок. Можно указать свой Python с пакетом faster-whisper и локальную папку модели.', engine: mk('stt', { type: 'faster-whisper', name: 'Whisper локально (faster-whisper)', model: 'small', language: 'ru' }) },
      { key: 'whispercpp-server', label: 'whisper.cpp server (/inference)', hint: 'Локальный или сетевой whisper.cpp server: multipart-запрос на /inference.', engine: mk('stt', { type: 'whispercpp-server', name: 'whisper.cpp server', baseUrl: 'http://127.0.0.1:8080', path: '/inference', authMode: 'none', language: 'ru' }) },
      { key: 'http', label: 'Свой HTTP API распознавания', hint: 'Multipart-запрос с аудиофайлом; поля и путь к тексту в JSON настраиваются.', engine: mk('stt', { type: 'http', name: 'Свой HTTP API (STT)', baseUrl: '', authMode: 'bearer', audioField: 'file', model: 'whisper-1', language: 'ru' }) },
      { key: 'command', label: 'Своя команда / локальная модель (CLI)', hint: 'Любой CLI-распознаватель: шаблон команды с {input}, {output}, {lang}, {model}.', engine: mk('stt', { type: 'command', name: 'Своя команда (STT)', command: '', language: 'ru' }) },
    ],
    tts: [
      { key: 'browser', label: 'Браузер (голоса системы)', hint: 'SpeechSynthesis: офлайн, без моделей и ключей.', engine: mk('tts', { type: 'browser', name: 'Браузер (голоса системы)', language: 'ru' }) },
      { key: 'openai', label: 'API синтеза (OpenAI-совместимый)', hint: 'OpenAI /v1/audio/speech, локальные обёртки Kokoro, openedai-speech и другие совместимые API.', engine: mk('tts', { type: 'openai', name: 'API синтеза', baseUrl: '', path: '', authMode: 'bearer', model: 'tts-1', voice: 'alloy', format: 'mp3' }) },
      { key: 'silero', label: 'Silero локально (Python / torch)', hint: 'Установка в один клик: скачивает PyTorch (CPU) и numpy, настраивает и подключает движок. Всегда используется последняя версия модели Silero (определяется автоматически).', engine: mk('tts', { type: 'silero', name: 'Silero локально', model: 'latest', voice: 'xenia', language: 'ru', sampleRate: 48000 }) },
      { key: 'http', label: 'Silero / TTS HTTP-сервер (JSON)', hint: 'Любой HTTP TTS с JSON-запросом: настройте шаблон запроса и формат ответа (аудио или base64).', engine: mk('tts', { type: 'http', name: 'TTS HTTP-сервер', baseUrl: 'http://127.0.0.1:8000/tts', authMode: 'none', voice: 'xenia', model: 'v5_5_ru', format: 'wav', responseType: 'audio', requestTemplate: '{"text":"{{text}}","speaker":"{{voice}}","sample_rate":48000}' }) },
      { key: 'command', label: 'Своя команда / локальная модель (CLI)', hint: 'Piper, Coqui, Silero CLI, edge-tts и др.: шаблон команды с {text}, {out}, {voice}, {lang}, {model}, {rate}.', engine: mk('tts', { type: 'command', name: 'Своя команда (TTS)', command: '', voice: 'xenia', format: 'wav' }) },
    ],
  };
  let rt = {};
  try { rt = runtimeTools.info(); } catch { /* */ }
  return {
    presets,
    types: { stt: STT_TYPES, tts: TTS_TYPES },
    install: {
      whisper: {
        defaultModel: 'small',
        models: [
          { id: 'tiny', label: 'tiny — ~75 МБ (самая быстрая)' },
          { id: 'base', label: 'base — ~145 МБ' },
          { id: 'small', label: 'small — ~480 МБ (рекомендуется)' },
          { id: 'medium', label: 'medium — ~1.5 ГБ' },
          { id: 'large-v3', label: 'large-v3 — ~3.1 ГБ (лучшее качество)' },
          { id: 'large-v3-turbo', label: 'large-v3-turbo — ~1.6 ГБ (быстрая и точная)' },
        ],
      },
      silero: { latest: true },
    },
    defaults: { wakePhrases: DEFAULT_WAKE_PHRASES, wakeGreeting: DEFAULT_WAKE_GREETING, stopPhrases: DEFAULT_STOP_PHRASES },
    diagnostics: {
      ffmpeg: rt.ffmpeg || '',
      python: rt.python || '',
      tessdata: rt.tessdata || '',
      fasterWhisperScript: fs.existsSync(FASTER_WHISPER_SCRIPT),
      sileroScript: fs.existsSync(SILERO_SCRIPT),
      helperDir: HELPER_DIR,
    },
  };
}

/** Найти движок по id (для указанного вида). */
function resolveEngine(voice, kind, engineId) {
  const v = normalizeVoiceConfig(voice);
  const id = trimStr(engineId, 80) || (kind === 'tts' ? v.output.engineId : v.input.engineId);
  const engine = v.engines.find((e) => e.id === id && e.kind === kind);
  if (!engine) {
    throw new VoiceError(
      kind === 'tts' ? 'Не выбран движок синтеза речи — откройте Настройки → Голос' : 'Не выбран движок распознавания речи — откройте Настройки → Голос',
      'no_engine'
    );
  }
  return { voice: v, engine };
}

// ---------- Вспомогательные функции ----------

function shortLang(v, fallback = 'ru') {
  const s = trimStr(v, 20).toLowerCase().replace('_', '-');
  if (!s) return fallback;
  if (s === 'auto') return 'auto';
  const p = s.split('-')[0];
  return (p.length >= 2 && p.length <= 3) ? p : fallback;
}
function normalizeLangForEngine(v, fallback = 'ru') {
  const s = trimStr(v, 20).toLowerCase().replace('_', '-');
  if (!s) return fallback;
  const p = s.split('-')[0];
  return /^[a-z]{2,3}$/.test(p) ? p : fallback;
}

function audioExtFromMime(mime, fallback = 'webm') {
  const m = String(mime || '').toLowerCase();
  if (m.includes('wav') || m.includes('wave')) return 'wav';
  if (m.includes('mpeg') || m.includes('mp3')) return 'mp3';
  if (m.includes('ogg')) return 'ogg';
  if (m.includes('opus')) return 'ogg';
  if (m.includes('mp4') || m.includes('m4a') || m.includes('aac')) return 'm4a';
  if (m.includes('flac')) return 'flac';
  if (m.includes('webm')) return 'webm';
  return fallback;
}

function mimeForFormat(fmt) {
  const f = String(fmt || 'wav').toLowerCase();
  if (f === 'mp3' || f === 'mpeg') return 'audio/mpeg';
  if (f === 'wav' || f === 'wave') return 'audio/wav';
  if (f === 'ogg' || f === 'opus') return 'audio/ogg';
  if (f === 'flac') return 'audio/flac';
  if (f === 'm4a' || f === 'aac' || f === 'mp4') return 'audio/mp4';
  if (f === 'pcm') return 'audio/L16';
  return 'audio/wav';
}

function quoteShellArg(v) {
  const s = String(v == null ? '' : v).replace(/\r?\n/g, ' ');
  if (process.platform === 'win32') {
    return '"' + s.replace(/"/g, '\\"') + '"';
  }
  return "'" + s.replace(/'/g, `'\\''`) + "'";
}

/** Подставить значения в шаблон команды. Плейсхолдеры автоматически берутся в кавычки. */
function fillCommandTemplate(tpl, values) {
  return String(tpl || '').replace(/\{([a-zA-Z_][\w]*)\}/g, (m, key) => {
    if (Object.prototype.hasOwnProperty.call(values, key)) return quoteShellArg(values[key]);
    return m;
  });
}

const JSON_PLACEHOLDERS = ['text', 'voice', 'model', 'lang', 'language', 'format', 'rate', 'speed', 'input'];

/** Подставить значения в JSON-шаблон ({{text}} и т.п., текст JSON-экранируется). */
function fillJsonTemplate(tpl, values) {
  return String(tpl || '').replace(/\{\{\s*([a-zA-Z_][\w]*)\s*\}\}/g, (m, key) => {
    if (!Object.prototype.hasOwnProperty.call(values, key)) return '';
    const val = values[key];
    if (typeof val === 'number' || typeof val === 'boolean') return String(val);
    return JSON.stringify(String(val == null ? '' : val)).slice(1, -1);
  });
}

function augmentEnv(extra = {}) {
  let env;
  try { env = runtimeTools.augmentEnv(process.env); } catch { env = { ...process.env }; }
  env = { ...env, ...extra };
  if (!env.PYTHONUTF8) env.PYTHONUTF8 = '1';
  if (!env.PYTHONIOENCODING) env.PYTHONIOENCODING = 'utf-8';
  return env;
}

/** Запустить процесс без shell и собрать stdout/stderr (буферы). */
function runProcess(cmd, args, { timeoutMs = 120000, cwd, env, shell = false, shellCommand = false } = {}) {
  return new Promise((resolve) => {
    let child;
    const opts = {
      cwd: cwd || undefined,
      env: env || augmentEnv(),
      windowsHide: true,
      shell: !!shell,
    };
    try {
      child = shellCommand ? spawn(String(cmd), [], opts) : spawn(String(cmd), args || [], opts);
    } catch (e) {
      resolve({ code: -1, stdout: Buffer.alloc(0), stderr: Buffer.from(String(e.message || e)), error: e });
      return;
    }
    const out = [];
    const err = [];
    let outLen = 0, errLen = 0;
    const MAX = 24 * 1024 * 1024;
    let settled = false;
    let timer = null;
    const done = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    timer = setTimeout(() => {
      try { child.kill(); } catch { /* */ }
      if (process.platform === 'win32') {
        try { spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch { /* */ }
      }
      done({ code: -2, stdout: Buffer.concat(out), stderr: Buffer.concat(err), timedOut: true });
    }, Math.max(1000, Number(timeoutMs) || 120000));
    child.stdout && child.stdout.on('data', (d) => {
      if (outLen < MAX) { out.push(d); outLen += d.length; }
    });
    child.stderr && child.stderr.on('data', (d) => {
      if (errLen < 16 * 1024 * 1024) { err.push(d); errLen += d.length; }
    });
    child.on('error', (e) => {
      done({ code: -1, stdout: Buffer.concat(out), stderr: Buffer.concat(err, Buffer.from(String(e.message || e))), error: e });
    });
    child.on('close', (code, signal) => {
      done({ code: code == null ? -1 : code, signal, stdout: Buffer.concat(out), stderr: Buffer.concat(err) });
    });
  });
}

function bufText(buf) {
  return Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf || '');
}
function shortErrText(proc, max = 700) {
  const s = (bufText(proc.stderr) + '\n' + bufText(proc.stdout)).trim();
  return s.length > max ? s.slice(s.length - max) : s;
}

async function runShellCommand(template, values, { timeoutMs = 120000, env } = {}) {
  const cmd = fillCommandTemplate(template, values);
  return runProcess(cmd, [], { timeoutMs, env, shell: true, shellCommand: true });
}

function tempDir(prefix = 'ferst-voice-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function safeRmDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* */ }
}

/** Сгенерировать короткий WAV (тишина или тон) — для проверки STT-движка. */
function makeWav({ seconds = 0.3, sampleRate = 16000, freq = 0, amplitude = 0 } = {}) {
  const n = Math.max(1, Math.round(seconds * sampleRate));
  const data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const v = freq ? Math.round(Math.sin((2 * Math.PI * freq * i) / sampleRate) * amplitude * 32767) : 0;
    data.writeInt16LE(Math.max(-32768, Math.min(32767, v)), i * 2);
  }
  const hdr = Buffer.alloc(44);
  hdr.write('RIFF', 0, 'ascii');
  hdr.writeUInt32LE(36 + data.length, 4);
  hdr.write('WAVE', 8, 'ascii');
  hdr.write('fmt ', 12, 'ascii');
  hdr.writeUInt32LE(16, 16);
  hdr.writeUInt16LE(1, 20);
  hdr.writeUInt16LE(1, 22);
  hdr.writeUInt32LE(sampleRate, 24);
  hdr.writeUInt32LE(sampleRate * 2, 28);
  hdr.writeUInt16LE(2, 32);
  hdr.writeUInt16LE(16, 34);
  hdr.write('data', 36, 'ascii');
  hdr.writeUInt32LE(data.length, 40);
  return Buffer.concat([hdr, data]);
}

/** Конвертировать входное аудио в WAV 16 кГц моно (через ffmpeg) для локальных STT. */
async function prepareWav16k(audioBuffer, mime, dir) {
  const ext = audioExtFromMime(mime, 'webm');
  const inPath = path.join(dir, `input.${ext}`);
  fs.writeFileSync(inPath, audioBuffer);
  const wavPath = path.join(dir, 'input16k.wav');
  const cmds = runtimeTools.ffmpegCommands();
  let lastErr = '';
  for (const ff of cmds) {
    const res = await runProcess(ff, ['-hide_banner', '-loglevel', 'error', '-y', '-i', inPath, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wavPath], { timeoutMs: 60000 });
    if (res.code === 0 && fs.existsSync(wavPath) && fs.statSync(wavPath).size > 44) return wavPath;
    lastErr = shortErrText(res, 300);
  }
  if (ext === 'wav') {
    try { if (fs.statSync(inPath).size > 44) return inPath; } catch { /* */ }
  }
  throw new VoiceError('Не удалось преобразовать аудио в WAV (нужен ffmpeg: встроенный или в PATH). ' + lastErr);
}

function getByPath(obj, fieldPath) {
  if (!fieldPath) return undefined;
  const parts = String(fieldPath).replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
  let cur = obj;
  for (const p of parts) {
    if (cur == null) return undefined;
    cur = cur[p];
  }
  return cur;
}

/** Достать текст распознавания из ответа движка (JSON или plain text). */
function textFromResponse(bodyText, contentType = '', responseField = '') {
  const raw = String(bodyText || '').trim();
  if (!raw) return '';
  let data = null;
  const looksJson = /json/i.test(contentType) || raw.startsWith('{') || raw.startsWith('[');
  if (looksJson) {
    try { data = JSON.parse(raw); } catch { data = null; }
  }
  if (data === null) return raw;
  if (typeof data === 'string') return data.trim();
  if (responseField) {
    const v = getByPath(data, responseField);
    if (typeof v === 'string') return v.trim();
    if (v != null) return String(v);
  }
  if (Array.isArray(data)) {
    const joined = data.map((x) => (typeof x === 'string' ? x : (x && (x.text || x.transcript || x.transcription)) || '')).filter(Boolean).join(' ').trim();
    return joined || raw;
  }
  if (data && typeof data === 'object') {
    for (const key of ['text', 'transcription', 'transcript', 'result', 'output', 'sentence', 'data']) {
      const v = data[key];
      if (typeof v === 'string' && v.trim()) return v.trim();
      if (v && typeof v === 'object') {
        if (typeof v.text === 'string' && v.text.trim()) return v.text.trim();
        if (typeof v.transcription === 'string' && v.transcription.trim()) return v.transcription.trim();
        if (Array.isArray(v.segments)) {
          const j = v.segments.map((s) => (s && s.text) || '').join(' ').trim();
          if (j) return j;
        }
      }
    }
  }
  return raw;
}

function formatHttpError(status, bodyText) {
  const raw = String(bodyText || '').trim();
  let detail = raw;
  try {
    const j = JSON.parse(raw);
    if (j && typeof j === 'object') {
      if (typeof j.error === 'string') detail = j.error;
      else if (j.error && typeof j.error.message === 'string') detail = j.error.message;
      else if (typeof j.message === 'string') detail = j.message;
      else if (typeof j.detail === 'string') detail = j.detail;
      else if (j.detail && typeof j.detail.message === 'string') detail = j.detail.message;
    }
  } catch { /* не JSON */ }
  return `HTTP ${status}: ${String(detail || '').slice(0, 500) || 'ошибка движка'}`;
}

async function httpRequest(url, options, { timeoutMs = 120000, binary = false, maxBytes = 100 * 1024 * 1024 } = {}) {
  const ms = Math.max(1000, Number(timeoutMs) || 120000);
  let res;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms);
    try {
      res = await fetch(url, { ...options, signal: ctrl.signal });
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    const cause = e && e.cause ? (e.cause.code || e.cause.message) : '';
    const msg = e && e.name === 'AbortError' ? `таймаут ${Math.round(ms / 1000)} с` : (cause || (e && e.message) || String(e));
    throw new VoiceError(`Не удалось связаться с движком (${url}): ${msg}`, 'network');
  }
  if (!res.ok) {
    let t = '';
    try { t = await res.text(); } catch { /* */ }
    throw new VoiceError(formatHttpError(res.status, t), 'http');
  }
  const ctype = res.headers.get('content-type') || '';
  if (binary) {
    let ab;
    try { ab = await res.arrayBuffer(); } catch (e) { throw new VoiceError('Ошибка чтения ответа движка: ' + (e.message || e), 'io'); }
    if (ab.byteLength > maxBytes) throw new VoiceError('Ответ движка слишком большой', 'too_large');
    return { buffer: Buffer.from(ab), contentType: ctype, status: res.status };
  }
  const text = await res.text();
  return { text, contentType: ctype, status: res.status };
}

function authHeaders(engine) {
  const h = {};
  const key = String(engine.apiKey || '').trim();
  if (!key) return h;
  const mode = engine.authMode || 'bearer';
  if (mode === 'none') return h;
  if (mode === 'header') {
    const name = trimStr(engine.authHeader, 100) || 'X-API-Key';
    h[name] = key;
    return h;
  }
  h.Authorization = 'Bearer ' + key;
  return h;
}

function appendEndpoint(base, suffix) {
  const b = String(base || '').trim().replace(/\/+$/, '');
  const s = '/' + String(suffix || '').replace(/^\/+/, '');
  if (!s || s === '/') return b;
  const bl = b.toLowerCase();
  const sl = s.toLowerCase();
  const bPath = (() => { try { return new URL(b).pathname.toLowerCase().replace(/\/+$/, ''); } catch { return bl; } })();
  if (bPath.endsWith(sl)) return b;
  return b + s;
}

function resolveHttpEndpoint(engine, kind) {
  const base = trimStr(engine.baseUrl, 500);
  if (!base) {
    throw new VoiceError(kind === 'tts' ? 'Не указан адрес API синтеза (URL) — откройте Настройки → Голос' : 'Не указан адрес API распознавания (URL) — откройте Настройки → Голос', 'config');
  }
  if (!/^https?:\/\//i.test(base)) throw new VoiceError('Адрес API должен начинаться с http:// или https://', 'config');
  if (engine.type === 'http' || engine.type === 'silero-server') return base;
  if (engine.type === 'openai') {
    if (!engine.path) {
      try {
        const p = new URL(base).pathname.toLowerCase().replace(/\/+$/, '');
        if (/\/audio\/(speech|transcriptions)$/.test(p)) return base;
      } catch { /* некорректный URL проверит httpRequest */ }
    }
    const def = engine.path ? engine.path : (kind === 'tts' ? '/audio/speech' : '/audio/transcriptions');
    return appendEndpoint(base, def);
  }
  if (engine.type === 'whispercpp-server') {
    return appendEndpoint(base, engine.path || '/inference');
  }
  return base;
}

// ---------- Python-помощники (faster-whisper, Silero) ----------

function pythonCandidates(engine) {
  const explicit = trimStr(engine && engine.python, 500);
  const explicitLooksPath = /[\\/]/.test(explicit) || path.isAbsolute(explicit);
  if (explicit && (!explicitLooksPath || fs.existsSync(explicit))) return [explicit];
  // Явный путь к удалённому Python (например, после переноса/обновления сборки) — пробуем автоопределение.
  const list = [];
  const add = (c) => { if (c && !list.includes(c)) list.push(c); };
  add(process.env.FERST_VOICE_PYTHON);
  if (process.platform === 'win32') { add('python'); add('python3'); }
  else { add('python3'); add('python'); }
  try { add(runtimeTools.pythonBundled()); } catch { /* */ }
  return list;
}

/** Каталоги пакетов/DLL, установленных в один клик (data/voice-engines/.../site). */
function pythonSiteDllDirs(siteDir) {
  const dirs = [siteDir];
  const add = (d) => { if (d && fs.existsSync(d) && !dirs.includes(d)) dirs.push(d); };
  for (const rel of ['torch/lib', 'torch/bin', 'ctranslate2', 'onnxruntime/capi', 'numpy.libs', 'av.libs', 'PyAV.libs']) {
    add(path.join(siteDir, ...rel.split('/')));
  }
  try {
    for (const name of fs.readdirSync(siteDir)) {
      if (/\.libs$/i.test(name)) add(path.join(siteDir, name));
    }
  } catch { /* */ }
  return dirs;
}

/** Окружение для Python-помощников: локальные пакеты и DLL из siteDir, кэш моделей torchHome. */
function pythonHelperEnv(engine) {
  const env = augmentEnv();
  const siteDir = trimStr(engine && engine.siteDir, 500);
  if (siteDir && fs.existsSync(siteDir)) {
    env.FERST_VOICE_SITE = siteDir;
    const dirs = pythonSiteDllDirs(siteDir);
    if (process.platform === 'win32') {
      env.PATH = [...dirs, String(env.PATH || '')].filter(Boolean).join(path.delimiter);
      delete env.Path;
    } else {
      env.LD_LIBRARY_PATH = [...dirs, String(env.LD_LIBRARY_PATH || '')].filter(Boolean).join(':');
    }
  }
  const torchHome = trimStr(engine && engine.torchHome, 500);
  if (torchHome) {
    try { fs.mkdirSync(torchHome, { recursive: true }); } catch { /* */ }
    env.TORCH_HOME = torchHome;
  }
  return env;
}

async function runPythonHelper(engine, scriptPath, args, { timeoutMs = 600000 } = {}) {
  if (!fs.existsSync(scriptPath)) throw new VoiceError('Не найден вспомогательный скрипт: ' + scriptPath, 'config');
  const candidates = pythonCandidates(engine);
  const explicit = !!trimStr(engine.python, 500);
  const env = pythonHelperEnv(engine);
  let last = null;
  let lastCmd = '';
  for (const py of candidates) {
    const res = await runProcess(py, ['-u', scriptPath, ...args], { timeoutMs, env });
    if (res.code === 0) return bufText(res.stdout).trim();
    last = res;
    lastCmd = py;
    const err = bufText(res.stderr);
    const missing = /MODULE_MISSING|No module named/i.test(err);
    if (explicit || !missing) break;
  }
  if (last && last.timedOut) throw new VoiceError('Python-движок не ответил за ' + Math.round(timeoutMs / 1000) + ' с (первый запуск может скачивать модель)', 'timeout');
  const err = last ? shortErrText(last, 900) : 'Python не найден';
  if (last && last.code === -1) {
    throw new VoiceError(`Не удалось запустить Python (${lastCmd}). Укажите путь к python.exe / python3 в настройках движка.`, 'config');
  }
  throw new VoiceError(`Локальный голосовой движок (${lastCmd}) завершился с ошибкой: ${err || 'нет вывода'}`, 'engine');
}

// ---------- STT ----------

function makeOpenAiSttForm(audio, mime, engine, lang) {
  const form = new FormData();
  const ext = audioExtFromMime(mime, 'webm');
  const blob = new Blob([audio], { type: mime || 'audio/webm' });
  form.append('file', blob, `audio.${ext}`);
  if (engine.model) form.append('model', engine.model);
  const l = normalizeLangForEngine(lang || engine.language || 'ru', 'ru');
  if (l && l !== 'auto') form.append('language', l);
  if (engine.prompt) form.append('prompt', engine.prompt);
  return form;
}

async function sttOpenAi(engine, { audio, mime, lang }) {
  const url = resolveHttpEndpoint(engine, 'stt');
  const form = makeOpenAiSttForm(audio, mime, engine, lang);
  const headers = { ...authHeaders(engine) };
  const r = await httpRequest(url, { method: 'POST', headers, body: form }, { timeoutMs: engine.timeoutMs });
  return textFromResponse(r.text, r.contentType, engine.responseField);
}

async function sttWhisperCppServer(engine, { audio, mime, lang }) {
  const url = resolveHttpEndpoint(engine, 'stt');
  const form = new FormData();
  const ext = audioExtFromMime(mime, 'wav');
  form.append('file', new Blob([audio], { type: mime || 'audio/wav' }), `audio.${ext}`);
  const l = normalizeLangForEngine(lang || engine.language || 'ru', 'ru');
  if (l && l !== 'auto') form.append('language', l);
  form.append('response_format', 'json');
  const headers = { ...authHeaders(engine) };
  const r = await httpRequest(url, { method: 'POST', headers, body: form }, { timeoutMs: engine.timeoutMs });
  return textFromResponse(r.text, r.contentType, engine.responseField);
}

async function sttHttpCustom(engine, { audio, mime, lang }) {
  const url = resolveHttpEndpoint(engine, 'stt');
  const ext = audioExtFromMime(mime, 'webm');
  const form = new FormData();
  const field = trimStr(engine.audioField, 80) || 'file';
  const filename = `audio.${ext}`;
  form.append(field, new Blob([audio], { type: mime || 'audio/webm' }), filename);
  const l = normalizeLangForEngine(lang || engine.language || 'ru', 'ru');
  const values = { model: engine.model || '', lang: l, language: l, text: '', voice: '', format: '' };
  if (engine.fieldsTemplate) {
    let parsed;
    try { parsed = JSON.parse(fillJsonTemplate(engine.fieldsTemplate, values)); } catch (e) { throw new VoiceError('Некорректный JSON в полях запроса движка: ' + e.message, 'config'); }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [k, v] of Object.entries(parsed)) {
        if (v === undefined || v === null || v === '') continue;
        form.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
      }
    }
  } else {
    if (engine.model) form.append('model', engine.model);
    if (l && l !== 'auto') form.append('language', l);
  }
  const headers = { ...authHeaders(engine) };
  const r = await httpRequest(url, { method: 'POST', headers, body: form }, { timeoutMs: engine.timeoutMs });
  return textFromResponse(r.text, r.contentType, engine.responseField);
}

async function sttWhisperCpp(engine, { audio, mime, lang }) {
  const cmd = trimStr(engine.command, 1000) || 'whisper-cli';
  const modelPath = trimStr(engine.modelPath, 500);
  if (!modelPath) throw new VoiceError('Укажите путь к модели Whisper (.bin/.gguf) в настройках движка', 'config');
  if (!fs.existsSync(modelPath)) throw new VoiceError('Файл модели Whisper не найден: ' + modelPath, 'config');
  const dir = tempDir('ferst-whisper-');
  try {
    const wavPath = await prepareWav16k(audio, mime, dir);
    const outPrefix = path.join(dir, 'result');
    const l = normalizeLangForEngine(lang || engine.language || 'ru', 'ru');
    const args = ['-m', modelPath, '-f', wavPath, '-l', l || 'auto', '-otxt', '-of', outPrefix, '-nt'];
    if (engine.extraArgs && engine.extraArgs.trim()) args.push(...splitArgs(engine.extraArgs));
    let res = await runProcess(cmd, args, { timeoutMs: engine.timeoutMs, cwd: dir });
    if (res.code === -1 && process.platform === 'win32' && !/\.exe$/i.test(cmd)) {
      res = await runProcess(cmd + '.exe', args, { timeoutMs: engine.timeoutMs, cwd: dir });
    }
    if (res.code !== 0) {
      if (res.code === -1) throw new VoiceError(`Не удалось запустить whisper.cpp (${cmd}). Укажите полный путь к whisper-cli.exe / main.exe.`, 'config');
      if (res.timedOut) throw new VoiceError('whisper.cpp не ответил вовремя', 'timeout');
      throw new VoiceError('whisper.cpp завершился с ошибкой: ' + shortErrText(res, 600), 'engine');
    }
    const txtFile = outPrefix + '.txt';
    if (fs.existsSync(txtFile)) {
      return fs.readFileSync(txtFile, 'utf8').replace(/\[[^\]]*\]\s*/g, '').trim();
    }
    return bufText(res.stdout)
      .split(/\r?\n/)
      .map((line) => line.replace(/^\s*\[[^\]]*\]\s*/, '').trim())
      .filter(Boolean)
      .join(' ')
      .trim();
  } finally {
    safeRmDir(dir);
  }
}

async function sttFasterWhisper(engine, { audio, mime, lang }) {
  if (!fs.existsSync(FASTER_WHISPER_SCRIPT)) throw new VoiceError('Не найден скрипт faster-whisper: ' + FASTER_WHISPER_SCRIPT, 'config');
  const dir = tempDir('ferst-fw-');
  try {
    const wavPath = await prepareWav16k(audio, mime, dir);
    const l = normalizeLangForEngine(lang || engine.language || 'ru', 'ru');
    const args = [
      '--input', wavPath,
      '--model', trimStr(engine.modelPath, 500) || engine.model || 'small',
      '--language', l || 'ru',
      '--device', engine.device || 'auto',
      '--compute-type', engine.computeType || 'auto',
    ];
    const out = await runPythonHelper(engine, FASTER_WHISPER_SCRIPT, args, { timeoutMs: engine.timeoutMs });
    return out.trim();
  } finally {
    safeRmDir(dir);
  }
}

async function sttCommand(engine, { audio, mime, lang }) {
  const tpl = trimStr(engine.command, 1000);
  if (!tpl) throw new VoiceError('Укажите команду распознавания в настройках движка', 'config');
  const dir = tempDir('ferst-sttcmd-');
  try {
    const wavPath = await prepareWav16k(audio, mime, dir);
    const outPath = path.join(dir, 'transcript.txt');
    const l = normalizeLangForEngine(lang || engine.language || 'ru', 'ru');
    const values = {
      input: wavPath, input_path: wavPath, audio: wavPath,
      output: outPath, output_path: outPath, out: outPath,
      dir, output_dir: dir,
      lang: l, language: l,
      model: engine.model || '',
    };
    const res = await runShellCommand(tpl, values, { timeoutMs: engine.timeoutMs });
    if (res.code !== 0) {
      if (res.timedOut) throw new VoiceError('Команда распознавания не ответила вовремя', 'timeout');
      throw new VoiceError('Команда распознавания завершилась с ошибкой: ' + shortErrText(res, 700), 'engine');
    }
    let text = '';
    try { if (fs.existsSync(outPath) && fs.statSync(outPath).size > 0) text = fs.readFileSync(outPath, 'utf8'); } catch { /* */ }
    if (!text.trim()) text = bufText(res.stdout);
    return String(text || '').trim();
  } finally {
    safeRmDir(dir);
  }
}

function splitArgs(str) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(String(str || '')))) out.push(m[1] !== undefined ? m[1] : (m[2] !== undefined ? m[2] : m[3]));
  return out;
}

/** Распознать аудио выбранным движком. */
async function transcribe(voice, { audio, mime = 'audio/webm', engineId = '', lang = '' } = {}) {
  const { voice: v, engine } = resolveEngine(voice, 'stt', engineId);
  if (!audio || !audio.length) throw new VoiceError('Пустое аудио для распознавания', 'input');
  const useLang = lang || engine.language || 'ru';
  if (engine.type === 'browser') throw new VoiceError('Движок «Браузер (Web Speech API)» работает только в интерфейсе приложения', 'client_engine');
  if (engine.type === 'openai') return sttOpenAi(engine, { audio, mime, lang: useLang });
  if (engine.type === 'whispercpp-server') return sttWhisperCppServer(engine, { audio, mime, lang: useLang });
  if (engine.type === 'http') return sttHttpCustom(engine, { audio, mime, lang: useLang });
  if (engine.type === 'whispercpp') return sttWhisperCpp(engine, { audio, mime, lang: useLang });
  if (engine.type === 'faster-whisper') return sttFasterWhisper(engine, { audio, mime, lang: useLang });
  if (engine.type === 'command') return sttCommand(engine, { audio, mime, lang: useLang });
  throw new VoiceError('Неизвестный тип движка распознавания: ' + engine.type, 'config');
}

// ---------- TTS ----------

async function ttsOpenAi(engine, text) {
  const url = resolveHttpEndpoint(engine, 'tts');
  const fmt = (engine.format || 'mp3').toLowerCase();
  const body = {
    model: engine.model || 'tts-1',
    input: text,
    voice: engine.voice || 'alloy',
    response_format: fmt === 'm4a' ? 'aac' : fmt,
  };
  if (Number(engine.speed) && Math.abs(Number(engine.speed) - 1) > 0.001) body.speed = Number(engine.speed);
  const headers = { 'Content-Type': 'application/json', ...authHeaders(engine) };
  const r = await httpRequest(url, { method: 'POST', headers, body: JSON.stringify(body) }, { timeoutMs: engine.timeoutMs, binary: true });
  if (!r.buffer.length) throw new VoiceError('Движок синтеза вернул пустой ответ', 'engine');
  return { audio: r.buffer, mime: mimeForFormat(fmt), contentType: r.contentType };
}

async function ttsHttpCustom(engine, text) {
  const url = resolveHttpEndpoint(engine, 'tts');
  const fmt = (engine.format || 'wav').toLowerCase();
  const values = {
    text,
    voice: engine.voice || '',
    model: engine.model || '',
    lang: engine.language || 'ru',
    language: engine.language || 'ru',
    format: fmt,
    rate: Number(engine.speed) || 1,
    speed: Number(engine.speed) || 1,
  };
  const tpl = engine.requestTemplate || '{"text":"{{text}}","voice":"{{voice}}","model":"{{model}}","format":"{{format}}"}';
  const filled = fillJsonTemplate(tpl, values);
  let parsedCheck;
  try { parsedCheck = JSON.parse(filled); } catch (e) { throw new VoiceError('Шаблон запроса движка синтеза — некорректный JSON: ' + e.message, 'config'); }
  if (parsedCheck === null || typeof parsedCheck !== 'object') throw new VoiceError('Шаблон запроса движка синтеза должен быть JSON-объектом', 'config');
  const headers = { 'Content-Type': 'application/json', ...authHeaders(engine) };
  const r = await httpRequest(url, { method: 'POST', headers, body: JSON.stringify(parsedCheck) }, { timeoutMs: engine.timeoutMs, binary: true, maxBytes: 80 * 1024 * 1024 });
  const contentType = String(r.contentType || '').toLowerCase();
  const responseType = engine.responseType || 'audio';
  const field = engine.responseField || '';
  const looksAudio = contentType.startsWith('audio/') || contentType.includes('octet-stream') || contentType.includes('mpeg') || contentType.includes('wav');
  const looksJson = contentType.includes('json') || /^\s*[\[{]/.test(r.buffer.subarray(0, 64).toString('utf8'));
  if (responseType === 'audio' && (looksAudio || !looksJson)) {
    if (!r.buffer.length) throw new VoiceError('Движок синтеза вернул пустой ответ', 'engine');
    return { audio: r.buffer, mime: contentType.startsWith('audio/') ? contentType.split(';')[0] : mimeForFormat(fmt), contentType: r.contentType };
  }
  let data;
  try { data = JSON.parse(r.buffer.toString('utf8')); } catch { throw new VoiceError('Движок синтеза вернул не-JSON ответ, хотя выбран JSON-формат ответа. Проверьте шаблон и тип ответа.', 'engine'); }
  const pick = (paths) => {
    for (const p of paths) {
      const val = getByPath(data, p);
      if (typeof val === 'string' && val.trim()) return val.trim();
    }
    return '';
  };
  if (responseType === 'json-base64') {
    let b64 = field ? String(getByPath(data, field) || '') : '';
    if (!b64) b64 = pick(['audio', 'audio_base64', 'audioBase64', 'base64', 'data.audio', 'data.audio_base64', 'data.audioBase64', 'result.audio', 'output.audio']);
    if (!b64) throw new VoiceError('В JSON-ответе движка не найдено поле с base64-аудио' + (field ? ` (${field})` : ''), 'engine');
    let mime = mimeForFormat(fmt);
    const m = b64.match(/^data:([^;,]+);base64,(.*)$/s);
    if (m) { mime = m[1]; b64 = m[2]; }
    const clean = b64.replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/=_-]+$/.test(clean)) throw new VoiceError('Поле аудио не похоже на base64', 'engine');
    const audio = Buffer.from(clean, 'base64');
    if (!audio.length) throw new VoiceError('Движок синтеза вернул пустое аудио', 'engine');
    return { audio, mime, contentType: mime };
  }
  if (responseType === 'json-url') {
    const audioUrlRaw = field ? String(getByPath(data, field) || '') : pick(['url', 'audio_url', 'audioUrl', 'audio', 'data.url', 'data.audio_url', 'result.url']);
    if (!/^https?:\/\//i.test(audioUrlRaw)) throw new VoiceError('В JSON-ответе движка не найдено поле с URL аудио' + (field ? ` (${field})` : ''), 'engine');
    const audioUrl = new URL(audioUrlRaw, url).toString();
    const ar = await httpRequest(audioUrl, { method: 'GET' }, { timeoutMs: engine.timeoutMs, binary: true });
    if (!ar.buffer.length) throw new VoiceError('По URL из ответа движка пришёл пустой файл', 'engine');
    return { audio: ar.buffer, mime: (ar.contentType || '').split(';')[0] || mimeForFormat(fmt), contentType: ar.contentType };
  }
  throw new VoiceError('Не удалось разобрать ответ движка синтеза', 'engine');
}

async function ttsSilero(engine, text) {
  if (!fs.existsSync(SILERO_SCRIPT)) throw new VoiceError('Не найден скрипт Silero: ' + SILERO_SCRIPT, 'config');
  const dir = tempDir('ferst-silero-');
  try {
    const outPath = path.join(dir, 'speech.wav');
    const args = [
      '--text', text,
      '--out', outPath,
      '--speaker', engine.voice || 'xenia',
      '--lang', normalizeLangForEngine(engine.language || 'ru', 'ru'),
      '--model', engine.model || 'latest',
      '--sample-rate', String(engine.sampleRate || 48000),
    ];
    if (trimStr(engine.hubDir, 500)) args.push('--hub-dir', trimStr(engine.hubDir, 500));
    await runPythonHelper(engine, SILERO_SCRIPT, args, { timeoutMs: engine.timeoutMs });
    if (!fs.existsSync(outPath) || fs.statSync(outPath).size <= 44) throw new VoiceError('Silero не создал аудиофайл', 'engine');
    return { audio: fs.readFileSync(outPath), mime: 'audio/wav', contentType: 'audio/wav' };
  } finally {
    safeRmDir(dir);
  }
}

async function ttsCommand(engine, text) {
  const tpl = trimStr(engine.command, 1000);
  if (!tpl) throw new VoiceError('Укажите команду синтеза в настройках движка', 'config');
  const fmt = (engine.format || 'wav').toLowerCase();
  const dir = tempDir('ferst-ttscmd-');
  try {
    const outPath = path.join(dir, `speech.${fmt || 'wav'}`);
    const values = {
      text, out: outPath, output: outPath,
      voice: engine.voice || '', model: engine.model || '',
      lang: normalizeLangForEngine(engine.language || 'ru', 'ru'),
      language: normalizeLangForEngine(engine.language || 'ru', 'ru'),
      rate: Number(engine.speed) || 1, speed: Number(engine.speed) || 1,
      format: fmt, dir,
    };
    const res = await runShellCommand(tpl, values, { timeoutMs: engine.timeoutMs });
    if (res.code !== 0) {
      if (res.timedOut) throw new VoiceError('Команда синтеза не ответила вовремя', 'timeout');
      throw new VoiceError('Команда синтеза завершилась с ошибкой: ' + shortErrText(res, 700), 'engine');
    }
    let audio = Buffer.alloc(0);
    if (fs.existsSync(outPath) && fs.statSync(outPath).size > 0) audio = fs.readFileSync(outPath);
    if (!audio.length && res.stdout && res.stdout.length > 0) audio = res.stdout;
    if (!audio.length) throw new VoiceError('Команда синтеза не создала аудиофайл: ' + outPath, 'engine');
    return { audio, mime: mimeForFormat(fmt), contentType: mimeForFormat(fmt) };
  } finally {
    safeRmDir(dir);
  }
}

/** Синтезировать речь выбранным движком: возвращает { audio, mime, contentType }. */
async function synthesize(voice, { text, engineId = '', voiceName = '' } = {}) {
  const { engine } = resolveEngine(voice, 'tts', engineId);
  const clean = trimStr(text, 12000);
  if (!clean) throw new VoiceError('Пустой текст для синтеза', 'input');
  if (engine.type === 'browser') throw new VoiceError('Движок «Браузер (голоса системы)» работает только в интерфейсе приложения', 'client_engine');
  const eng = voiceName ? { ...engine, voice: voiceName } : engine;
  if (eng.type === 'openai') return ttsOpenAi(eng, clean);
  if (eng.type === 'http') return ttsHttpCustom(eng, clean);
  if (eng.type === 'silero') return ttsSilero(eng, clean);
  if (eng.type === 'command') return ttsCommand(eng, clean);
  throw new VoiceError('Неизвестный тип движка синтеза: ' + eng.type, 'config');
}

/**
 * Проверка движка для кнопки «Проверить»: реальный запрос к движку.
 * opts: { voice, kind: 'stt'|'tts', engineId, engine?, text? }.
 * Для черновика из интерфейса можно передать engine (apiKey пустой — берётся сохранённый ключ по id).
 */
async function testEngine({ voice, kind = 'stt', engineId = '', engine: draft = null, text = '' } = {}) {
  const started = Date.now();
  try {
    const v = normalizeVoiceConfig(voice);
    let engine;
    if (draft && typeof draft === 'object') {
      const k = kind === 'tts' ? 'tts' : 'stt';
      const prev = v.engines.find((e) => e.id === slugId(draft.id) && e.kind === k) || null;
      const raw = { ...draft, kind: k };
      if (!String(raw.apiKey || '').trim()) {
        if (raw.clearApiKey === true) raw.apiKey = '';
        else if (prev) raw.apiKey = prev.apiKey || '';
      }
      engine = normalizeEngine(raw, k);
    } else {
      engine = resolveEngine(v, kind === 'tts' ? 'tts' : 'stt', engineId).engine;
    }
    if (kind === 'tts') {
      const sample = trimStr(text, 300) || 'Проверка синтеза речи.';
      const t0 = Date.now();
      let res;
      if (engine.type === 'browser') {
        return { ok: true, ms: Date.now() - t0, engine: engine.id, browser: true, detail: 'Браузерный голос проверяется в интерфейсе (Web Speech API).' };
      }
      res = await synthesizeDirect(v, engine, sample);
      const ms = Date.now() - t0;
      const capped = res.audio.length > 4 * 1024 * 1024 ? res.audio.subarray(0, 4 * 1024 * 1024) : res.audio;
      return {
        ok: true, ms, engine: engine.id, mime: res.mime, bytes: res.audio.length,
        audioBase64: capped.toString('base64'),
        detail: `Движок ответил: ${res.audio.length} байт, формат ${res.mime || 'audio'}.`,
      };
    }
    const pcm = makeWav({ seconds: 0.3, sampleRate: 16000, freq: 0, amplitude: 0 });
    if (engine.type === 'browser') {
      return { ok: true, ms: Date.now() - started, engine: engine.id, browser: true, detail: 'Браузерный движок распознавания проверяется в интерфейсе (Web Speech API).' };
    }
    const t0 = Date.now();
    const textOut = await transcribeDirect(v, engine, pcm, 'audio/wav', engine.language || 'ru');
    const ms = Date.now() - t0;
    return {
      ok: true, ms, engine: engine.id, text: textOut,
      detail: `Движок ответил. Распознано: ${textOut ? '«' + textOut.slice(0, 200) + '»' : '(тишина)'}`,
    };
  } catch (e) {
    return { ok: false, ms: Date.now() - started, error: e && e.message ? e.message : String(e), code: e && e.code ? e.code : 'error' };
  }
}

async function transcribeDirect(voice, engine, audio, mime, lang) {
  if (engine.type === 'openai') return sttOpenAi(engine, { audio, mime, lang });
  if (engine.type === 'whispercpp-server') return sttWhisperCppServer(engine, { audio, mime, lang });
  if (engine.type === 'http') return sttHttpCustom(engine, { audio, mime, lang });
  if (engine.type === 'whispercpp') return sttWhisperCpp(engine, { audio, mime, lang });
  if (engine.type === 'faster-whisper') return sttFasterWhisper(engine, { audio, mime, lang });
  if (engine.type === 'command') return sttCommand(engine, { audio, mime, lang });
  throw new VoiceError('Неизвестный тип движка распознавания: ' + engine.type, 'config');
}

async function synthesizeDirect(voice, engine, text) {
  if (engine.type === 'openai') return ttsOpenAi(engine, text);
  if (engine.type === 'http') return ttsHttpCustom(engine, text);
  if (engine.type === 'silero') return ttsSilero(engine, text);
  if (engine.type === 'command') return ttsCommand(engine, text);
  throw new VoiceError('Неизвестный тип движка синтеза: ' + engine.type, 'config');
}

module.exports = {
  VoiceError,
  STT_TYPES,
  TTS_TYPES,
  DEFAULT_WAKE_PHRASES,
  DEFAULT_WAKE_GREETING,
  DEFAULT_STOP_PHRASES,
  parsePhraseList,
  normalizeEngine,
  normalizeVoiceConfig,
  mergeVoiceConfig,
  publicVoiceConfig,
  voiceCatalog,
  resolveEngine,
  transcribe,
  synthesize,
  testEngine,
  // экспортируются для unit-тестов и переиспользования
  _internal: {
    makeWav, textFromResponse, fillCommandTemplate, fillJsonTemplate, splitArgs,
    resolveHttpEndpoint, appendEndpoint, parsePhraseList, formatHttpError,
    audioExtFromMime, mimeForFormat, normalizeLangForEngine, shortLang, quoteShellArg,
    ttsHttpCustom, sttHttpCustom, ttsOpenAi, sttOpenAi, ttsCommand, sttCommand,
    runShellCommand, pythonCandidates, pythonHelperEnv, pythonSiteDllDirs, defaultEngines,
  },
};
