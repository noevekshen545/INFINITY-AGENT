'use strict';
/**
 * Git-обзор для графической панели браузера (без зависимостей и shell):
 *  - overview: ветки, статус рабочего дерева, граф коммитов всех веток, stash;
 *  - commit: подробности коммита (файлы + патч);
 *  - diff: различия файла рабочего дерева (staged/unstaged);
 *  - branch: создание/переключение ветки.
 * Все команды запускаются через execFile('git', ...) в рабочей папке (проверяется, что это git-репозиторий).
 */
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

function runGit(args, cwd, timeout = 20000, maxBuffer = 4 * 1024 * 1024) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, timeout, windowsHide: true, maxBuffer, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err && err.code === 'ENOENT') {
        resolve({ ok: false, code: -1, out: '', err: 'Git не установлен или не найден в PATH.', missing: true });
        return;
      }
      resolve({
        ok: !err,
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        out: String(stdout || ''),
        err: String(stderr || ''),
        killed: !!(err && err.killed),
      });
    });
  });
}

async function repoRoot(cwd) {
  if (!cwd) return { repo: false, message: 'Рабочая папка не задана.' };
  let st = null;
  try { st = fs.statSync(cwd); } catch { /* */ }
  if (!st || !st.isDirectory()) return { repo: false, message: 'Рабочая папка не найдена: ' + cwd };
  const r = await runGit(['rev-parse', '--is-inside-work-tree'], cwd, 10000);
  if (r.missing) return { repo: false, message: r.err };
  if (!r.ok || !/true/i.test(r.out)) return { repo: false, message: 'В рабочей папке нет git-репозитория.' };
  const top = await runGit(['rev-parse', '--show-toplevel'], cwd, 10000);
  const root = top.ok && top.out.trim() ? top.out.trim() : cwd;
  return { repo: true, root };
}

function validBranchName(name) {
  const n = String(name || '').trim();
  if (!n) throw new Error('Имя ветки пустое');
  if (n.startsWith('-') || n.includes('..') || !/^[A-Za-z0-9А-Яа-яЁё._\/-]{1,100}$/.test(n)) {
    throw new Error('Недопустимое имя ветки (буквы, цифры, _ . / -, без ведущего дефиса и «..»)');
  }
  return n;
}

function parseRefs(raw) {
  return String(raw || '').split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
    if (/^HEAD -> /.test(s)) return { label: s.replace(/^HEAD -> /, ''), kind: 'head' };
    if (/^tag: /.test(s)) return { label: s.replace(/^tag: /, ''), kind: 'tag' };
    if (/^HEAD$/.test(s)) return { label: 'HEAD', kind: 'head' };
    if (/^origin\//.test(s)) return { label: s, kind: 'remote' };
    return { label: s, kind: 'branch' };
  });
}

/**
 * Построить раскладку графа: для каждого коммита — дорожка (lane), состояние дорожек до/после и куда идут рёбра к родителям.
 * Алгоритм линейный по числу коммитов и дорожек; ограничивает ширину графа.
 */
function buildGraph(commits) {
  const lanes = []; // sha или null сверху вниз
  const rows = [];
  for (const c of commits) {
    const before = lanes.slice();
    let lane = lanes.indexOf(c.sha);
    let isNewHead = false;
    if (lane < 0) {
      lane = lanes.indexOf(null);
      if (lane < 0) { lane = lanes.length; lanes.push(c.sha); }
      else lanes[lane] = c.sha;
      isNewHead = true;
    }
    const placed = lanes.slice();
    const parents = Array.isArray(c.parents) ? c.parents : [];
    const targets = [];
    if (parents.length) {
      const first = parents[0];
      let pl = lanes.indexOf(first);
      if (pl >= 0 && pl !== lane) { lanes[lane] = null; targets.push(pl); }
      else { lanes[lane] = first; targets.push(lane); }
      for (let i = 1; i < parents.length; i++) {
        const p = parents[i];
        let pl2 = lanes.indexOf(p);
        if (pl2 >= 0) { targets.push(pl2); continue; }
        let free = lanes.indexOf(null);
        if (free < 0) { free = lanes.length; lanes.push(p); } else lanes[free] = p;
        targets.push(free);
      }
    } else {
      lanes[lane] = null;
    }
    const after = lanes.slice();
    // убрать хвостовые пустые дорожки
    while (after.length && after[after.length - 1] == null && placed[after.length - 1] == null) {
      after.pop(); lanes.pop();
    }
    let maxLanes = Math.max(before.length, placed.length, after.length, lane + 1);
    for (const t of targets) maxLanes = Math.max(maxLanes, t + 1);
    rows.push({
      before, placed, after, lane, targets, isNewHead,
      maxLanes: Math.min(maxLanes, 24),
    });
  }
  return rows;
}

async function overview(cwd) {
  const repo = await repoRoot(cwd);
  if (!repo.repo) return { ok: true, repo: false, cwd, message: repo.message };
  const root = repo.root;
  const [branchRes, statusRes, logRes, stashRes, remoteRes] = await Promise.all([
    runGit(['branch', '--format=%(HEAD)%1f%(refname:short)%1f%(objectname:short)%1f%(objectname)%1f%(upstream:short)%1f%(committerdate:unix)%1f%(subject)'], root),
    runGit(['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-b'], root),
    runGit(['-c', 'core.quotepath=false', 'log', '--all', '--topo-order', '-n', '90', '--date=short', '--pretty=format:%H%x1f%h%x1f%P%x1f%an%x1f%ad%x1f%D%x1f%s'], root),
    runGit(['stash', 'list', '--date=short', '--pretty=format:%gd%x1f%h%x1f%ad%x1f%gs'], root),
    runGit(['branch', '-r', '--format=%(refname:short)%1f%(objectname:short)'], root),
  ]);
  if (!logRes.ok && /does not have any commits|unknown revision|bad default revision/i.test(logRes.err || '')) {
    // пустой репозиторий без коммитов
  }
  const branches = [];
  for (const line of branchRes.out.split('\n')) {
    if (!line.trim()) continue;
    const [head, name, short, sha, upstream, ts, subject] = line.split('\x1f');
    branches.push({ name, current: head.trim() === '*', short, sha, upstream: upstream || '', updatedAt: Number(ts) * 1000 || 0, subject: subject || '' });
  }
  branches.sort((a, b) => (Number(b.current) - Number(a.current)) || a.name.localeCompare(b.name, 'ru'));
  const remotes = [];
  for (const line of remoteRes.out.split('\n')) {
    if (!line.trim()) continue;
    const [name, short] = line.split('\x1f');
    if (/\/HEAD$/.test(name || '')) continue;
    remotes.push({ name, short });
  }
  const changes = [];
  let branchLine = '';
  let detached = false;
  for (const line of statusRes.out.split('\n')) {
    if (!line) continue;
    if (line.startsWith('## ')) {
      branchLine = line.slice(3);
      if (/^HEAD \(no branch\)/.test(branchLine)) detached = true;
      continue;
    }
    const x = line[0] || ' ', y = line[1] || ' ';
    let file = line.slice(3);
    if (file.includes(' -> ')) file = file.split(' -> ').pop();
    const untracked = x === '?' && y === '?';
    changes.push({
      path: file, code: (x + y).trim() || '??',
      staged: !untracked && x !== ' ' && x !== '?',
      unstaged: !untracked && y !== ' ' && y !== '?',
      untracked,
    });
  }
  let current = branches.find((b) => b.current);
  if (!current) {
    const head = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], root, 10000);
    const name = head.ok ? head.out.trim() : '';
    if (name && name !== 'HEAD') {
      current = { name, current: true, short: '', sha: '', upstream: '', updatedAt: 0, subject: '' };
      branches.unshift(current);
    } else if (name === 'HEAD') {
      detached = true;
    }
  }
  let ahead = 0, behind = 0;
  const up = current && current.upstream;
  if (up) {
    const cnt = await runGit(['rev-list', '--left-right', '--count', `${up}...HEAD`], root, 10000);
    if (cnt.ok) {
      const parts = cnt.out.trim().split(/\s+/).map(Number);
      behind = parts[0] || 0; ahead = parts[1] || 0;
    }
  }
  const commits = [];
  for (const line of logRes.out.split('\n')) {
    if (!line.trim()) continue;
    const [sha, short, parents, author, date, refsRaw, subject] = line.split('\x1f');
    if (!sha) continue;
    commits.push({
      sha, short, parents: parents ? parents.split(' ').filter(Boolean) : [], author: author || '', date: date || '',
      refs: parseRefs(refsRaw), subject: subject || '(без сообщения)',
    });
  }
  const graph = buildGraph(commits);
  const rows = commits.map((c, i) => ({ ...c, ...graph[i] }));
  const stashes = [];
  for (const line of stashRes.out.split('\n')) {
    if (!line.trim()) continue;
    const [ref, short, date, subject] = line.split('\x1f');
    stashes.push({ ref, short, date, subject: subject || '' });
  }
  return {
    ok: true, repo: true, root, cwd, head: current ? current.name : (detached ? 'HEAD' : ''),
    detached, ahead, behind, branches, remotes, changes, commits: rows, stashes,
    statusLine: branchLine,
  };
}

function clipPatch(text, max = 120000) {
  const s = String(text || '');
  return s.length > max ? s.slice(0, max) + `\n… [патч обрезан, всего ${s.length} символов]` : s;
}

function parseNumstat(out) {
  const files = [];
  for (const line of String(out || '').split('\n')) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const a = parts[0] === '-' ? null : Number(parts[0]);
    const d = parts[1] === '-' ? null : Number(parts[1]);
    files.push({ path: parts.slice(2).join('\t'), additions: a, deletions: d, binary: a === null || d === null });
  }
  return files;
}

async function commitDetails(cwd, sha) {
  const repo = await repoRoot(cwd);
  if (!repo.repo) return { ok: false, error: repo.message };
  const ref = String(sha || '').trim();
  if (!/^[0-9a-fA-F]{4,64}$/.test(ref) && !/^[\w./@{}~^-]{1,80}$/.test(ref)) return { ok: false, error: 'Некорректный идентификатор коммита' };
  const meta = await runGit(['-c', 'core.quotepath=false', 'show', '-s', '--date=iso-strict', '--format=%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%ad%x1f%D%x1f%B', ref], repo.root);
  if (!meta.ok) return { ok: false, error: (meta.err || 'Коммит не найден').trim() };
  const p = meta.out.split('\x1f');
  const [full, short, parents, author, email, date, refsRaw, ...bodyParts] = p;
  const body = bodyParts.join('\x1f').trim();
  const [numRes, patchRes] = await Promise.all([
    runGit(['-c', 'core.quotepath=false', 'show', '--numstat', '--format=', '--first-parent', ref], repo.root),
    runGit(['-c', 'core.quotepath=false', 'show', '--format=', '--no-color', '--patch', '--first-parent', '--unified=3', ref], repo.root, 20000, 8 * 1024 * 1024),
  ]);
  return {
    ok: true, sha: full, short, parents: parents ? parents.split(' ').filter(Boolean) : [],
    author, email, date, refs: parseRefs(refsRaw), body,
    subject: body.split('\n')[0] || '', files: parseNumstat(numRes.out),
    patch: clipPatch(patchRes.out), patchTruncated: patchRes.out.length > 120000,
  };
}

async function workingDiff(cwd, filePath, staged = false) {
  const repo = await repoRoot(cwd);
  if (!repo.repo) return { ok: false, error: repo.message };
  const rel = String(filePath || '').replace(/\\/g, '/').trim();
  if (!rel) return { ok: false, error: 'Не указан файл' };
  const abs = path.resolve(repo.root, rel);
  const chk = path.relative(repo.root, abs);
  if (chk.startsWith('..') || path.isAbsolute(chk)) return { ok: false, error: 'Файл вне репозитория' };
  const args = ['-c', 'core.quotepath=false', 'diff', '--no-color', '--unified=3'];
  if (staged) args.push('--staged');
  args.push('--', rel);
  const r = await runGit(args, repo.root, 15000, 4 * 1024 * 1024);
  if (!r.ok) return { ok: false, error: (r.err || 'git diff не выполнен').trim() };
  let patch = r.out;
  let untracked = false;
  if (!patch.trim()) {
    const st = await runGit(['status', '--porcelain', '--', rel], repo.root, 10000);
    if (/^\?\?/m.test(st.out)) {
      untracked = true;
      try {
        const buf = fs.readFileSync(abs, 'utf8');
        patch = buf.length > 120000 ? buf.slice(0, 120000) + '\n… [файл обрезан]' : buf;
      } catch { patch = ''; }
    }
  }
  return { ok: true, path: rel, staged: !!staged, untracked, patch: clipPatch(patch), empty: !patch.trim() };
}

async function branchAction(cwd, action, name) {
  const repo = await repoRoot(cwd);
  if (!repo.repo) return { ok: false, error: repo.message };
  const n = validBranchName(name);
  const act = String(action || '').toLowerCase();
  let args;
  if (act === 'create' || act === 'switch' || act === 'checkout') {
    const exists = (await runGit(['show-ref', '--verify', '--quiet', `refs/heads/${n}`], repo.root, 10000)).ok;
    if (act === 'create' && exists) return { ok: false, error: `Ветка «${n}» уже существует` };
    if (act === 'switch' && !exists) return { ok: false, error: `Ветка «${n}» не найдена` };
    args = exists ? ['switch', n] : ['switch', '-c', n];
  } else return { ok: false, error: 'Неизвестное действие с веткой' };
  const r = await runGit(args, repo.root, 20000);
  return {
    ok: r.ok, action: act, name: n, branch: n,
    output: ((r.out || '') + (r.err ? (r.out ? '\n' : '') + r.err : '')).trim(),
    error: r.ok ? '' : ((r.err || r.out || 'git не смог выполнить операцию').trim()),
  };
}

module.exports = { overview, commitDetails, workingDiff, branchAction, buildGraph, runGit, validBranchName };
