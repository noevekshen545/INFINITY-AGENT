'use strict';
/**
 * Граф знаний INFINITY-AGENT для модалки «Память агента».
 * Чистая функция: принимает активные факты, саммари и заголовки сессий,
 * возвращает узлы/связи для интерактивной визуализации (без зависимостей).
 */

function cleanText(v, max = 500) {
  const s = String(v === undefined || v === null ? '' : v).replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

function normKey(s) {
  return String(s || '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
}

function shortId(id) {
  const s = String(id || '');
  return s.length > 14 ? s.slice(0, 13) + '…' : s;
}

const TOPIC_STOP = new Set(['который', 'которая', 'которые', 'этого', 'этой', 'этом', 'после', 'перед', 'между', 'через', 'также', 'более', 'менее', 'очень', 'можно', 'нужно', 'будет', 'были', 'было', 'быть', 'есть', 'если', 'чтобы', 'когда', 'только', 'свои', 'свой', 'своя', 'своё', 'этом', 'эта', 'этот', 'эти', 'для', 'или', 'как', 'при', 'над', 'под', 'без', 'для', 'что', 'все', 'всё', 'его', 'она', 'они', 'оно', 'пользователь', 'проект', 'сессия', 'сессии', 'память', 'факт', 'факты']);

function topicWords(text) {
  const words = String(text || '').toLowerCase().replace(/ё/g, 'е').replace(/[_-]+/g, ' ').match(/[a-zа-я0-9]{4,}/g) || [];
  return [...new Set(words.filter((w) => !TOPIC_STOP.has(w)))];
}

/**
 * @param {object} input
 * @param {Array} input.facts — активные факты из memory.listFacts({status:'active'})
 * @param {Array} input.summaries — саммари из memory.listSummaries()
 * @param {boolean} [input.includeTurns=false] — включать ли саммари ходов
 * @param {object} [input.sessionTitles] — карта sessionId → название сессии
 * @returns {{nodes:Array, links:Array, stats:object}}
 */
function buildKnowledgeGraph({ facts = [], summaries = [], includeTurns = false, sessionTitles = {} } = {}) {
  const nodes = new Map();
  const links = [];
  const linkSeen = new Set();
  const addNode = (node) => {
    if (!node || !node.id) return null;
    if (!nodes.has(node.id)) nodes.set(node.id, node);
    return nodes.get(node.id);
  };
  const addLink = (source, target, type) => {
    if (!source || !target || source === target) return;
    if (!nodes.has(source) || !nodes.has(target)) return;
    const key = `${source}|${target}|${type}`;
    if (linkSeen.has(key)) return;
    linkSeen.add(key);
    links.push({ source, target, type });
  };

  const activeFacts = (Array.isArray(facts) ? facts : []).filter((f) => f && f.status !== 'superseded' && f.status !== 'retracted');
  const subjects = new Map();
  const tags = new Map();
  const sessions = new Map();
  const summaryList = (Array.isArray(summaries) ? summaries : [])
    .filter((s) => s && (includeTurns || s.level !== 'turn'));

  // Сессии, встречающиеся в фактах и саммари
  const touchSession = (sid) => {
    const id = String(sid || '').trim();
    if (!id) return null;
    if (!sessions.has(id)) sessions.set(id, { factCount: 0, summaryCount: 0 });
    return id;
  };

  // 1. Факты, субъекты, теги
  for (const f of activeFacts) {
    const subject = cleanText(f.subject, 120);
    if (!subject) continue;
    const subjectId = `subject:${subject}`;
    if (!subjects.has(subjectId)) {
      subjects.set(subjectId, addNode({
        id: subjectId, type: 'subject', label: subject,
        description: subject,
        factsCount: 0,
      }));
    }
    subjects.get(subjectId).factsCount++;
    const factId = `fact:${f.id}`;
    const attribute = cleanText(String(f.attribute || '').replace(/_/g, ' '), 100) || 'факт';
    const value = cleanText(f.value, 700);
    addNode({
      id: factId, type: 'fact', label: attribute, value,
      subject, subjectId, attribute: cleanText(f.attribute, 120),
      tags: Array.isArray(f.tags) ? [...new Set(f.tags.map((t) => cleanText(t, 60)).filter(Boolean))] : [],
      confidence: Number.isFinite(Number(f.confidence)) ? Number(f.confidence) : null,
      status: f.status || 'active',
      updatedAt: f.updatedAt || f.createdAt || null,
      createdAt: f.createdAt || null,
      sessionId: f.sessionId || null,
      source: f.source || '', reason: cleanText(f.reason, 200),
      factId: f.id,
    });
    const sid = touchSession(f.sessionId);
    if (sid) sessions.get(sid).factCount++;
    addLink(subjectId, factId, 'has_fact');
    for (const rawTag of (Array.isArray(f.tags) ? f.tags : [])) {
      const tag = cleanText(rawTag, 60);
      if (!tag) continue;
      const tagId = `tag:${tag.toLowerCase().replace(/ё/g, 'е')}`;
      if (!tags.has(tagId)) {
        tags.set(tagId, addNode({ id: tagId, type: 'tag', label: tag, description: `Тег «${tag}»` }));
      }
      addLink(factId, tagId, 'tagged');
    }
  }

  // 2. Саммари и сессии
  for (const s of summaryList) {
    const sid = touchSession(s.sessionId);
    if (sid) sessions.get(sid).summaryCount++;
    let label = cleanText(s.title, 160);
    if (label.startsWith('Сессия:') && s.level === 'session') label = label.slice(7).trim() || 'Сессия';
    addNode({
      id: `summary:${s.id}`, type: 'summary', label: label || 'Саммари',
      value: cleanText(s.content, 700), content: cleanText(s.content, 2000),
      level: s.level || 'turn', sessionId: s.sessionId || null,
      updatedAt: s.updatedAt || s.createdAt || null,
      eventFrom: s.eventFrom || null, eventTo: s.eventTo || null,
      source: s.source || '', summaryId: s.id,
    });
  }

  // 3. Узлы сессий
  for (const [sid, info] of sessions) {
    const title = cleanText(sessionTitles[sid] || '', 120);
    addNode({
      id: `session:${sid}`, type: 'session',
      label: title || `Сессия ${shortId(sid)}`,
      description: sid, sessionId: sid,
      factCount: info.factCount, summaryCount: info.summaryCount,
    });
  }

  // 4. Связи саммари → сессия и факт → сессия
  for (const node of [...nodes.values()]) {
    if (node.type === 'fact' && node.sessionId && nodes.has(`session:${node.sessionId}`)) {
      addLink(node.id, `session:${node.sessionId}`, 'in_session');
    }
    if (node.type === 'summary' && node.sessionId && nodes.has(`session:${node.sessionId}`)) {
      addLink(node.id, `session:${node.sessionId}`, 'summarizes');
    }
  }

  // 5. Тематические саммари без сессии: связываем с субъектами/тегами по ключевым словам
  const subjectWords = new Map();
  for (const node of nodes.values()) {
    if (node.type === 'subject') subjectWords.set(node.id, new Set(topicWords(node.label)));
    else if (node.type === 'tag') subjectWords.set(node.id, new Set(topicWords(node.label)));
  }
  for (const node of nodes.values()) {
    if (node.type !== 'summary' || node.sessionId) continue;
    const words = topicWords(`${node.label} ${node.value || ''}`);
    if (!words.length) continue;
    const scored = [];
    for (const [nid, wordsSet] of subjectWords) {
      if (!nodes.has(nid)) continue;
      let hits = 0;
      for (const w of words) if (wordsSet.has(w)) hits++;
      const target = nodes.get(nid);
      const labelWords = topicWords(target.label);
      const direct = labelWords.some((w) => w.length >= 5 && words.includes(w));
      if (hits > 0 || direct) scored.push({ id: nid, score: hits + (direct ? 2 : 0) });
    }
    scored.sort((a, b) => b.score - a.score);
    for (const hit of scored.slice(0, 4)) addLink(node.id, hit.id, 'related');
  }

  // 6. Степени узлов и веса для визуализации
  const degree = new Map();
  for (const l of links) {
    degree.set(l.source, (degree.get(l.source) || 0) + 1);
    degree.set(l.target, (degree.get(l.target) || 0) + 1);
  }
  const nodesArr = [...nodes.values()].map((n) => ({ ...n, degree: degree.get(n.id) || 0 }));
  const counts = { subject: 0, fact: 0, tag: 0, session: 0, summary: 0 };
  for (const n of nodesArr) if (counts[n.type] !== undefined) counts[n.type]++;
  const linkCounts = { has_fact: 0, tagged: 0, in_session: 0, summarizes: 0, related: 0 };
  for (const l of links) if (linkCounts[l.type] !== undefined) linkCounts[l.type]++;
  return {
    nodes: nodesArr,
    links,
    stats: {
      ...counts,
      links: links.length,
      linkTypes: linkCounts,
      turnsIncluded: !!includeTurns,
    },
  };
}

module.exports = { buildKnowledgeGraph };
