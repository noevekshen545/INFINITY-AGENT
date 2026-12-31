'use strict';
/**
 * Авторефлексия по памяти (фоновый экстрактор фактов).
 * После завершённого хода диалога (в фоне) короткий LLM-вызов анализирует обмен
 * «пользователь ↔ агент» и:
 *   - обновляет структурированные факты (facts) с версионированием;
 *   - пишет саммари хода и обновляет саммари сессии (дерево саммари);
 *   - сохраняет важные заметки в data/memory/*.md (обратная совместимость);
 *   - добавляет проектные заметки в agent.md рабочей папки.
 * Журнал — data/reflections.json. Включается/выключается в настройках (settings.autoReflect).
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { sliceSafe } = require('./textsafe');

const SYSTEM_PROMPT = `Ты — модуль авторефлексии AI-агента INFINITY-AGENT. Проанализируй завершённый ход диалога и реши, что стоит надолго запомнить.

Правила для facts (структурированные факты; таблица facts с версиями):
- Короткие устойчивые факты: предпочтения и данные пользователя, факты о проектах, решения, договорённости.
- Поля: subject (сущность: «Пользователь», «INFINITY-AGENT», «Проект X»), attribute (свойство/отношение: «любимый_язык», «предпочитает», «работает_в»), value (значение), tags (до 3 тегов), confidence (0..1).
- Если значение уже есть в «Текущих фактах» — не дублируй. Если факт изменился — верни тот же subject+attribute с новым value (старое значение уйдёт в историю).
- НЕ сохраняй: приветствия, болтовню, одноразовую мелочь, секреты, пароли, API-ключи, токены.
- Если структурированных фактов нет — пустой массив facts.

Правила для memories (заметки в .md):
- Только важные пояснения/договорённости, которые не сводятся к короткому факту; не дублируй факты и уже известные записи. До 2 заметок.
Правила для project_notes (agent.md рабочей папки):
- Только устойчивые знания о проекте: архитектура, команды, принятые решения, изменения, открытые задачи. Не дублируй текущие заметки agent.md. До 2 заметок.
Правила для summary:
- 1–2 предложения: краткий итог этого хода (что сделано/решено), чтобы будущие сессии могли быстро вспомнить суть.

Правила для user_style (наблюдения о характере и стиле общения пользователя — для настройки «Характер»):
- Замечай устойчивые особенности речи и характера, видимые в сообщениях пользователя: тон (дружелюбный, сухой, деловой), формальность (ты/вы), длина и формат сообщений, юмор/ирония, эмодзи, сленг, прямая или мягкая манера, эмоциональность, любимые словечки.
- Только то, что реально следует из слов пользователя в этом ходе; не выдумывай и не преувеличивай. Если наблюдений нет — пустой массив. До 2 наблюдений за ход.
- Формат: {"aspect":"тон","value":"дружелюбный, с лёгкой иронией","confidence":0.7}. aspect — короткое название черты (тон, формальность, юмор, длина_сообщений, эмодзи, сленг, характер и т. п.), value — краткое описание (до 120 символов).

Отвечай СТРОГО валидным JSON без markdown и без рассуждений.
Формат ответа:
{"reflection":"1–2 предложения: что ценного было в ходе и что улучшить в следующий раз","summary":"1–2 предложения — саммари хода","facts":[{"subject":"Пользователь","attribute":"любимый_язык","value":"JavaScript","tags":["предпочтения"],"confidence":0.9}],"memories":[{"file":"MEMORY.md","title":"до 60 символов","content":"суть заметки, до 300 символов","tags":["до 3 тегов"]}],"project_notes":[{"title":"до 70 символов","content":"заметка по проекту, до 350 символов","tags":["до 3 тегов"]}],"user_style":[{"aspect":"тон","value":"дружелюбный, с лёгким юмором","confidence":0.7}]}

Файлы memories: MEMORY.md (общие факты), USER.md (о пользователе), PROJECTS.md (о проектах). Максимум 5 facts, 2 memories, 2 project_notes и 2 user_style за ход.`;

function parseJsonLoose(text) {
  let s = String(text || '').trim();
  s = s.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  try { return JSON.parse(s); } catch { /* ищем объект ниже */ }
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(s.slice(start, end + 1)); } catch { /* */ }
  }
  return null;
}

function looksSecret(s) {
  const text = String(s || '');
  if (/(пароль|password|api[_-]?key|токен|token|секрет|passcode)\s*[:=]/i.test(text)) return true;
  if (/\b(sk-[a-z0-9_-]{16,}|ghp_[a-z0-9]{20,}|Bearer\s+[a-z0-9._-]{20,})\b/i.test(text)) return true;
  return false;
}

function clean(s, max) {
  return String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, max);
}

class Reflector {
  constructor({ root, engine, resolveEngine = null, memory, projectNotes = null, getSettings = null }) {
    this.root = root;
    this.engine = engine;
    this.resolveEngine = typeof resolveEngine === 'function' ? resolveEngine : null;
    this.memory = memory;
    this.projectNotes = projectNotes;
    this.getSettings = typeof getSettings === 'function' ? getSettings : null;
    this.historyFile = path.join(root, 'data', 'reflections.json');
  }

  /** Движок действия «Авторефлексия» (может отличаться от основной модели). */
  _engine() {
    try { return (this.resolveEngine && this.resolveEngine()) || this.engine; } catch { return this.engine; }
  }

  /** Последний завершённый обмен в сессии: текст пользователя, финальный ответ, инструменты. */
  lastExchange(session) {
    const msgs = (session && Array.isArray(session.messages)) ? session.messages : [];
    let userText = '';
    let userIdx = -1;
    let userTs = null;
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i].role === 'user') { userText = String(msgs[i].content || '').trim(); userIdx = i; userTs = msgs[i].ts || null; break; }
    }
    let assistantText = '';
    let assistantTs = null;
    let tools = [];
    for (let i = msgs.length - 1; i > userIdx; i--) {
      const m = msgs[i];
      if (m.role === 'assistant' && m.content && String(m.content).trim()) {
        assistantText = String(m.content).trim();
        assistantTs = m.ts || null;
        break;
      }
    }
    for (let i = userIdx + 1; i < msgs.length; i++) {
      const m = msgs[i];
      if (m.role === 'assistant' && Array.isArray(m.toolCalls)) {
        for (const tc of m.toolCalls) if (tc && tc.name && !tools.includes(tc.name)) tools.push(tc.name);
      }
    }
    return { userText, assistantText, tools, userTs, assistantTs };
  }

  sanitizeFile(file) {
    let name = path.basename(String(file || 'MEMORY.md')).replace(/[\\/:*?"<>|\s]+/g, '_');
    if (!/\.md$/i.test(name)) name += '.md';
    if (name.length > 60 || name.length < 4) name = 'MEMORY.md';
    return name;
  }

  async reflect(session, opts = {}) {
    const ex = this.lastExchange(session);
    const focus = sliceSafe(String(opts.focus || '').trim(), 500);
    const full = !!opts.full; // ручной /refine: анализируем весь недавний диалог, а не только последний обмен
    if (!full) {
      if (!ex.assistantText || !ex.userText) return { saved: [], savedFacts: [], projectSaved: [], reflection: '', summary: null, error: null };
      if (/^\(пустой ответ модели\)$/.test(ex.assistantText)) return { saved: [], savedFacts: [], projectSaved: [], reflection: '', summary: null, error: null };
    } else {
      const msgs = (session && Array.isArray(session.messages)) ? session.messages : [];
      const anyDialog = msgs.some((m) => m && !m.hidden && m.role === 'assistant' && String(m.content || '').trim());
      if (!anyDialog) return { saved: [], savedFacts: [], projectSaved: [], reflection: '', summary: null, error: null };
    }

    // Похожие записи из памяти (факты + заметки) — подсказываем модели, чтобы не дублировать
    let existing = [];
    let existingFacts = [];
    try {
      const hits = this.memory.search(sliceSafe(ex.userText + ' ' + ex.assistantText, 900), 8) || [];
      existingFacts = hits.filter((r) => r.kind === 'fact').slice(0, 5);
      existing = hits.filter((r) => r.kind === 'memory' && r.score >= 0.12).slice(0, 3);
    } catch { /* память не критична */ }
    const existingBlock = existing.length
      ? existing.map((r, i) => `${i + 1}. (${r.file}) ${r.snippet}`).join('\n')
      : 'нет';
    let factsBlock = existingFacts.length
      ? existingFacts.map((r, i) => `${i + 1}. ${r.subject} · ${r.attribute} = ${r.value}${(r.tags || []).length ? ' [теги: ' + r.tags.join(', ') + ']' : ''}`).join('\n')
      : 'нет';
    // Добавляем профиль пользователя, чтобы модель видела актуальные значения при изменении фактов
    try {
      const profileFacts = this.memory.listFacts({ subject: 'Пользователь', limit: 10, status: 'active' });
      for (const f of profileFacts) {
        const line = `${f.subject} · ${f.attribute} = ${f.value}${(f.tags || []).length ? ' [теги: ' + f.tags.join(', ') + ']' : ''}`;
        if (!factsBlock.includes(line)) factsBlock += (factsBlock === 'нет' ? '' : '\n') + line;
      }
    } catch { /* */ }

    // Текущие заметки проекта (agent.md) — из рабочей папки сессии, чтобы не дублировать
    const ws = (session && session.workspace) || null;
    let projectText = '';
    let workspaceName = '—';
    try {
      if (this.projectNotes) {
        workspaceName = path.basename(this.projectNotes.resolveWorkspace(ws)) || 'проект';
        projectText = await this.projectNotes.readForPrompt(1500, ws);
      }
    } catch { /* не критично */ }

    let dialogueBlock = '';
    if (full) {
      const msgs = (session && Array.isArray(session.messages)) ? session.messages : [];
      const visible = msgs
        .filter((m) => m && !m.hidden && (m.role === 'user' || (m.role === 'assistant' && m.content && String(m.content).trim())))
        .slice(-24);
      dialogueBlock = sliceSafe(
        visible.map((m) => `${m.role === 'user' ? 'Пользователь' : 'Ассистент'}: ${sliceSafe(String(m.content || ''), 1200)}`).join('\n\n'),
        14000,
      );
    }
    const userPrompt =
      (full
        ? `Фрагмент диалога (проанализируй его целиком и сохрани полезные выводы через JSON ниже):\n${dialogueBlock || 'нет'}\n\n`
        : `Пользователь:\n${sliceSafe(ex.userText, 1800)}\n\n` +
          `Ответ агента:\n${sliceSafe(ex.assistantText, 2600)}\n\n`) +
      (focus ? `Фокус внимания пользователя (что важно сохранить и учесть в первую очередь): ${focus}\n\n` : '') +
      `Инструменты в этом ходе: ${ex.tools.length ? ex.tools.join(', ') : 'нет'}\n\n` +
      `Рабочая папка проекта: ${workspaceName}\n` +
      `Текущие заметки agent.md (не дублируй их):\n${projectText || 'нет'}\n\n` +
      `Текущие факты (не дублируй; для изменения верни тот же subject+attribute с новым value):\n${factsBlock}\n\n` +
      `Похожие заметки из памяти (не дублируй их):\n${existingBlock}\n\n` +
      `Верни JSON по формату.`;

    let res;
    try {
      res = await this._engine().chat({
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: userPrompt },
        ],
        tools: null,
        temperature: 0.1,
        maxTokens: 1000,
        reasoningEffort: 'low', // быстрым «низким» усилием, чтобы не тормозить фон
      });
    } catch (e) {
      return { saved: [], savedFacts: [], projectSaved: [], reflection: '', summary: null, error: 'движок: ' + e.message };
    }

    const parsed = parseJsonLoose(res.content);
    if (!parsed || typeof parsed !== 'object') {
      return { saved: [], savedFacts: [], projectSaved: [], reflection: '', summary: null, error: 'не удалось разобрать JSON авторефлексии' };
    }
    const reflection = sliceSafe(String(parsed.reflection || '').trim(), 1000);
    const summaryText = sliceSafe(String(parsed.summary || reflection || '').trim(), 1200);
    const saved = [];
    const savedFacts = [];
    const projectSaved = [];
    let skipped = 0;

    // 1. Структурированные факты (версионирование + HRR)
    const factCandidates = Array.isArray(parsed.facts) ? parsed.facts.slice(0, 5) : [];
    for (const f of factCandidates) {
      if (!f || typeof f !== 'object') continue;
      const subject = clean(f.subject, 120);
      const attribute = clean(f.attribute, 80);
      const value = clean(f.value, 400);
      if (subject.length < 2 || attribute.length < 2 || value.length < 1) continue;
      if (looksSecret(`${subject} ${attribute} ${value}`)) { skipped++; continue; }
      const tags = Array.isArray(f.tags) ? f.tags.map((t) => clean(t, 24)).filter(Boolean).slice(0, 4) : [];
      if (!tags.includes('авторефлексия')) tags.push('авторефлексия');
      let confidence = Number(f.confidence);
      if (!Number.isFinite(confidence)) confidence = 0.8;
      try {
        const rec = this.memory.upsertFact({
          subject, attribute, value, tags, confidence,
          source: 'reflection', sessionId: (session && session.id) || null, reason: 'авторефлексия',
        });
        if (rec && (rec.action === 'added' || rec.action === 'superseded' || rec.action === 'retracted')) {
          savedFacts.push({
            action: rec.action, id: rec.fact && rec.fact.id,
            subject: rec.fact ? rec.fact.subject : subject,
            attribute: rec.fact ? rec.fact.attribute : attribute,
            value: rec.fact ? rec.fact.value : value,
            previous: rec.previous ? { id: rec.previous.id, value: rec.previous.value } : null,
          });
        }
      } catch { skipped++; }
    }

    // 1b. Наблюдения о характере и стиле общения пользователя (настройка «Характер»)
    try {
      const st = this.getSettings ? this.getSettings() : null;
      const personaOn = !st || !st.persona || st.persona.enabled !== false;
      const styleCandidates = Array.isArray(parsed.user_style) ? parsed.user_style.slice(0, 2) : [];
      if (personaOn) {
        for (const it of styleCandidates) {
          if (!it || typeof it !== 'object') continue;
          const aspect = clean(it.aspect, 30).replace(/[()]/g, '').trim();
          const value = clean(it.value, 120);
          if (aspect.length < 2 || value.length < 2) continue;
          if (looksSecret(`${aspect} ${value}`)) { skipped++; continue; }
          let confidence = Number(it.confidence);
          if (!Number.isFinite(confidence)) confidence = 0.7;
          confidence = Math.max(0.3, Math.min(0.95, confidence));
          try {
            const rec = this.memory.upsertFact({
              subject: 'Пользователь', attribute: `стиль (${aspect})`, value,
              tags: ['характер', 'стиль', 'авторефлексия'], confidence,
              source: 'reflection', sessionId: (session && session.id) || null, reason: 'наблюдение о стиле общения',
            });
            if (rec && (rec.action === 'added' || rec.action === 'superseded')) {
              savedFacts.push({
                action: rec.action, id: rec.fact && rec.fact.id, style: true,
                subject: 'Пользователь',
                attribute: (rec.fact && rec.fact.attribute) || `стиль (${aspect})`,
                value: (rec.fact && rec.fact.value) || value,
                previous: rec.previous ? { id: rec.previous.id, value: rec.previous.value } : null,
              });
            }
          } catch { skipped++; }
        }
      }
    } catch { /* стиль не критичен */ }

    // 2. Дерево саммари: саммари хода + обновление саммари сессии
    let summarySaved = null;
    if (summaryText && (session && session.id)) {
      try {
        const key = full
          ? `refine:${session.id}:${Date.now()}`
          : `turn:${session.id}:${ex.userTs || 0}:${ex.assistantTs || 0}`;
        const rec = this.memory.saveSummary({
          level: 'turn', sessionId: session.id, key,
          title: clean(full && focus ? `Рефлексия: ${focus}` : (ex.userText || focus || ''), 80) || 'Ход диалога',
          content: summaryText.length >= 8 ? summaryText : sliceSafe(ex.assistantText || dialogueBlock, 300),
          fromTs: ex.userTs, toTs: ex.assistantTs, source: 'reflection',
        });
        if (rec && rec.summary) summarySaved = { id: rec.summary.id, level: 'turn', title: rec.summary.title, action: rec.action };
        try {
          const sessSum = this.memory.refreshSessionSummary(session);
          if (sessSum) summarySaved.session = { id: sessSum.id, title: sessSum.title };
        } catch { /* */ }
      } catch { /* саммари не критично */ }
    }

    // 3. Заметки .md (обратная совместимость)
    const candidates = Array.isArray(parsed.memories) ? parsed.memories.slice(0, 2) : [];
    for (const m of candidates) {
      if (!m || typeof m !== 'object') continue;
      const content = String(m.content || '').trim().slice(0, 500);
      if (content.length < 8) continue;
      if (looksSecret(content)) { skipped++; continue; }
      const title = String(m.title || 'Авторефлексия').trim().slice(0, 80);
      const file = this.sanitizeFile(m.file || 'MEMORY.md');
      const tags = Array.isArray(m.tags) ? m.tags.map((t) => String(t).trim().slice(0, 24)).filter(Boolean).slice(0, 3) : [];
      if (!tags.includes('авторефлексия')) tags.push('авторефлексия');

      try {
        const hits = this.memory.search(content.slice(0, 400), 1, { kinds: ['memory'] });
        if (hits.length && hits[0].score >= 0.55) { skipped++; continue; }
      } catch { /* */ }

      try {
        const rec = await this.memory.writeNote({ title, content, tags, file });
        saved.push({ title, content: content.slice(0, 180), file: rec.file });
      } catch { /* запись не удалась — пропускаем */ }
    }

    // 4. Проектные заметки → agent.md в рабочей папке
    const pCandidates = Array.isArray(parsed.project_notes) ? parsed.project_notes.slice(0, 2) : [];
    if (this.projectNotes) {
      for (const pn of pCandidates) {
        if (!pn || typeof pn !== 'object') continue;
        const content = String(pn.content || '').trim().slice(0, 700);
        if (content.length < 8) continue;
        if (looksSecret(content)) { skipped++; continue; }
        const title = String(pn.title || 'Заметка по проекту').trim().slice(0, 90);
        const tags = Array.isArray(pn.tags) ? pn.tags.map((t) => String(t).trim().slice(0, 24)).filter(Boolean).slice(0, 3) : [];
        if (!tags.includes('авторефлексия')) tags.push('авторефлексия');
        try {
          const r = await this.projectNotes.addNote({ title, content, tags, workspace: ws });
          if (!r.skipped) projectSaved.push({ title, content: content.slice(0, 180), file: r.file || 'agent.md' });
        } catch { /* заметка не записалась — пропускаем */ }
      }
    }

    if (reflection || saved.length || projectSaved.length || savedFacts.length || summarySaved) {
      await this.appendHistory({
        at: Date.now(), sessionId: session.id || null, reflection,
        saved: saved.map((s) => ({ title: s.title, file: s.file })),
        savedFacts: savedFacts.map((f) => ({ action: f.action, id: f.id, subject: f.subject, attribute: f.attribute, value: f.value.slice(0, 160) })),
        summary: summarySaved,
        project_saved: projectSaved.map((s) => ({ title: s.title, file: s.file })),
        skipped,
      });
    }
    return { saved, savedFacts, projectSaved, reflection, summary: summarySaved, error: null };
  }

  async appendHistory(rec) {
    try {
      let list = [];
      try { list = JSON.parse(await fsp.readFile(this.historyFile, 'utf8')); } catch { list = []; }
      if (!Array.isArray(list)) list = [];
      list.push(rec);
      if (list.length > 200) list = list.slice(-200);
      await fsp.mkdir(path.dirname(this.historyFile), { recursive: true });
      await fsp.writeFile(this.historyFile, JSON.stringify(list, null, 2), 'utf8');
    } catch { /* журнал не критичен */ }
  }
}

module.exports = { Reflector, parseJsonLoose };
