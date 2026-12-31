'use strict';
/**
 * «Живое общение»: агент сам инициирует разговор в чате.
 * Настройки: settings.liveChat = { enabled, mode: 'auto' | 'fixed', frequencyMin }.
 *   auto  — раз в frequencyMin агент получает задание и сам решает, есть ли повод написать;
 *           нет повода — отвечает [[SKIP]] и сообщение не отправляется;
 *   fixed — раз в frequencyMin агент обязательно пишет короткое сообщение.
 * Состояние (последние попытки/сообщения/ошибки) хранится в data/live-chat.json.
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const MIN_FREQ = 5;
const MAX_FREQ = 1440;

function defaultState() {
  return {
    lastAttemptAt: 0, lastMessageAt: 0, lastSkipAt: 0,
    lastError: null, lastSessionId: null, lastText: '', count: 0,
    history: [],
  };
}

function normalizeLiveChatConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  let freq = Math.round(Number(src.frequencyMin));
  if (!Number.isFinite(freq) || freq <= 0) freq = 60;
  return {
    enabled: !!src.enabled,
    mode: src.mode === 'fixed' ? 'fixed' : 'auto',
    frequencyMin: Math.min(Math.max(freq, MIN_FREQ), MAX_FREQ),
  };
}

class LiveChatStore {
  constructor(root, { file = null } = {}) {
    this.file = file || path.join(root, 'data', 'live-chat.json');
    this.state = defaultState();
  }

  async init() {
    try {
      const raw = JSON.parse(await fsp.readFile(this.file, 'utf8'));
      const base = defaultState();
      this.state = {
        ...base,
        ...(raw && typeof raw === 'object' ? raw : {}),
        history: Array.isArray(raw && raw.history) ? raw.history.slice(-50) : [],
      };
    } catch { this.state = defaultState(); }
    return this.state;
  }

  async save() {
    try {
      await fsp.mkdir(path.dirname(this.file), { recursive: true });
      await fsp.writeFile(this.file, JSON.stringify(this.state, null, 2), 'utf8');
    } catch { /* состояние не должно ломать работу */ }
  }

  /** Добавить запись в историю попыток (последние 50). */
  pushHistory(item) {
    if (!Array.isArray(this.state.history)) this.state.history = [];
    this.state.history.push(item);
    if (this.state.history.length > 50) this.state.history = this.state.history.slice(-50);
  }

  summary(cfg) {
    const c = cfg || normalizeLiveChatConfig({});
    const dueAt = this.state.lastAttemptAt ? this.state.lastAttemptAt + c.frequencyMin * 60000 : 0;
    return {
      enabled: c.enabled, mode: c.mode, frequencyMin: c.frequencyMin,
      state: {
        lastAttemptAt: this.state.lastAttemptAt, lastMessageAt: this.state.lastMessageAt,
        lastSkipAt: this.state.lastSkipAt, lastError: this.state.lastError,
        lastSessionId: this.state.lastSessionId, lastText: this.state.lastText, count: this.state.count,
      },
      nextDueAt: c.enabled ? Math.max(Date.now(), dueAt || 0) : null,
      history: (this.state.history || []).slice(-10),
    };
  }
}

/** Текст служебного задания агенту (не показывается пользователю в чате). */
function buildLiveChatInstruction({ mode = 'auto', now = new Date(), lastUserAt = 0, lastAssistantAt = 0, count = 0 } = {}) {
  const d = now instanceof Date ? now : new Date(now);
  const timeStr = d.toLocaleString('ru-RU', { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
  const hour = d.getHours();
  const partOfDay = hour >= 5 && hour < 12 ? 'утро' : hour >= 12 && hour < 17 ? 'день' : hour >= 17 && hour < 23 ? 'вечер' : 'ночь';
  const ago = (ts) => {
    if (!ts) return 'неизвестно';
    const m = Math.round((d.getTime() - ts) / 60000);
    if (m < 1) return 'только что';
    if (m < 60) return `${m} мин назад`;
    const h = Math.round(m / 60);
    if (h < 24) return `${h} ч назад`;
    return `${Math.round(h / 24)} дн назад`;
  };
  const lines = [
    '[Служебное задание: живое общение — инициатива агента]',
    `Сейчас ${timeStr} (${partOfDay}). Последнее сообщение пользователя: ${ago(lastUserAt)}; твой последний ответ: ${ago(lastAssistantAt)}.`,
    '',
    'Пользователь включил «Живое общение»: ты можешь сам проявлять инициативу и начинать разговор в этом чате, как внимательный друг и напарник.',
    'Как писать:',
    '- Коротко и по-человечески: 1–3 предложения, без тяжёлого markdown, заголовков и списков.',
    '- Опирайся на память о пользователе (recall), недавние темы диалога, время суток и его стиль общения (если он тебе известен).',
    '- Хорошие поводы: продолжить или напомнить о незакрытой теме/задаче из диалога, поделиться полезной мыслью или идеей по текущему проекту, спросить о результате того, что обсуждали, тёплое уместное сообщение с учётом времени суток.',
    '- Не выдумывай факты и события, не дави, не упрекай, не пиши пустое «как дела?» без повода, не повторяйся и не шли несколько сообщений подряд.',
    '- Секреты не раскрывай; опасные действия без пользователя не выполняй.',
  ];
  if (mode === 'fixed') {
    lines.push('', 'Режим: «по расписанию». Обязательно напиши пользователю короткое живое сообщение (1–3 предложения), даже если поводов мало — лёгкое дружеское сообщение или вопрос по делу. Не отвечай [[SKIP]].');
  } else {
    lines.push('', 'Режим: «авто». Сначала реши, есть ли естественный повод написать именно сейчас. Если повода нет (ты уже писала/писал недавно, сейчас ночь и нет ничего важного, или просто не о чем) — ответь ровно [[SKIP]] и больше ничего. Если повод есть — напиши одно короткое сообщение.');
  }
  if (count > 0) lines.push(`Уже отправлено инициативных сообщений: ${count}.`);
  return lines.join('\n');
}

/** Ответ модели означает «промолчать». */
function isLiveChatSkip(text) {
  const t = String(text === undefined || text === null ? '' : text).trim();
  if (!t) return true;
  return /^\[\[SKIP\]\]/i.test(t);
}

module.exports = { LiveChatStore, normalizeLiveChatConfig, buildLiveChatInstruction, isLiveChatSkip, MIN_FREQ, MAX_FREQ };
