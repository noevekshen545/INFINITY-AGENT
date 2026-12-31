'use strict';
/**
 * Git worktree-изоляция для параллельных суб-агентов.
 * Суб-агент работает в отдельном worktree на ветке ferst/<id>, затем изменения
 * коммитятся и (если возможно) бесконфликтно вливаются в родительскую ветку.
 * Конфликт не ломает родительский репозиторий: merge отменяется, ветка остаётся для ручного разбора.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

function git(cwd, args, { timeout = 30000, allowFail = true } = {}) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 8 * 1024 * 1024 });
  const out = { ok: r.status === 0, status: r.status, stdout: String(r.stdout || '').trim(), stderr: String(r.stderr || '').trim(), error: r.error ? r.error.message : null };
  if (!allowFail && !out.ok) {
    const msg = (out.stderr || out.stdout || out.error || 'git error').split(/\r?\n/).slice(0, 6).join('\n');
    throw new Error(`git ${args[0]}${args[1] ? ' ' + args[1] : ''}: ${msg}`);
  }
  return out;
}

function isGitRepo(dir) {
  if (!dir) return false;
  try {
    if (!fs.statSync(dir).isDirectory()) return false;
  } catch { return false; }
  return git(dir, ['rev-parse', '--is-inside-work-tree']).ok;
}

function repoRootOf(dir) {
  if (!isGitRepo(dir)) return null;
  const r = git(dir, ['rev-parse', '--show-toplevel']);
  return r.ok && r.stdout ? path.resolve(r.stdout.split(/\r?\n/)[0]) : null;
}

function worktreesRoot() {
  if (process.env.FERST_WORKTREE_ROOT) return path.resolve(process.env.FERST_WORKTREE_ROOT);
  const base = process.env.APPDATA || process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(base, 'INFINITY-AGENT', 'worktrees');
}

function safeId(id) {
  const s = String(id || '').replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 72);
  if (!s) throw new Error('Пустой id worktree');
  return s;
}

function worktreePathFor(repoRoot, id) {
  const h = crypto.createHash('sha1').update(path.resolve(repoRoot)).digest('hex').slice(0, 10);
  return path.join(worktreesRoot(), h, safeId(id));
}

/** Создать worktree и ветку ferst/<id> от текущего HEAD (или base). */
function createWorktree({ repoRoot, id, base = 'HEAD', branch = null } = {}) {
  const root = repoRootOf(repoRoot);
  if (!root) return { ok: false, error: 'Рабочая папка не является git-репозиторием' };
  const sid = safeId(id);
  const br = branch || `ferst/${sid}`;
  const wtPath = worktreePathFor(root, sid);
  try {
    const baseRev = git(root, ['rev-parse', '--verify', `${base}^{commit}`]);
    if (!baseRev.ok) return { ok: false, error: `Не найден базовый коммит: ${base}` };
    const baseSha = baseRev.stdout.split(/\r?\n/)[0];
    fs.mkdirSync(path.dirname(wtPath), { recursive: true });
    try { git(root, ['worktree', 'remove', '--force', wtPath]); } catch { /* */ }
    try { fs.rmSync(wtPath, { recursive: true, force: true }); } catch { /* */ }
    const existingBranch = git(root, ['show-ref', '--verify', '--quiet', `refs/heads/${br}`]);
    const args = existingBranch.ok
      ? ['worktree', 'add', '-B', br, wtPath, baseSha]
      : ['worktree', 'add', '-b', br, wtPath, baseSha];
    const add = git(root, args);
    if (!add.ok) return { ok: false, error: (add.stderr || add.stdout || 'git worktree add failed').slice(0, 800) };
    return { ok: true, repoRoot: root, path: wtPath, branch: br, base: baseSha, id: sid };
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
}

function worktreeChangedFiles(wtPath) {
  const r = git(wtPath, ['status', '--porcelain']);
  if (!r.ok) return [];
  return r.stdout.split(/\r?\n/).filter(Boolean).map((l) => l.slice(3).trim()).filter(Boolean);
}

function commitWorktree({ worktree, message = 'INFINITY-AGENT subagent changes', authorName = 'INFINITY-AGENT', authorEmail = 'agent@infinity-agent.local' } = {}) {
  const wt = worktree && worktree.path;
  const root = worktree && (worktree.repoRoot || repoRootOf(wt));
  if (!wt || !isGitRepo(wt)) return { ok: false, committed: false, error: 'worktree недоступен' };
  const files = worktreeChangedFiles(wt);
  if (files.length) {
    const add = git(wt, ['add', '-A']);
    if (!add.ok) return { ok: false, committed: false, error: (add.stderr || add.stdout || 'git add failed').slice(0, 600), files };
    const args = ['-c', `user.name=${authorName}`, '-c', `user.email=${authorEmail}`, 'commit', '-m', message, '--no-verify'];
    const c = git(wt, args);
    if (!c.ok) {
      if (/nothing to commit/i.test((c.stdout || '') + (c.stderr || ''))) return { ok: true, committed: false, files };
      return { ok: false, committed: false, error: (c.stderr || c.stdout || 'git commit failed').slice(0, 600), files };
    }
  }
  const base = worktree.base || 'HEAD~1';
  const cnt = git(wt, ['rev-list', '--count', `${base}..HEAD`]);
  const commits = cnt.ok ? Number(cnt.stdout) || 0 : 0;
  const head = git(wt, ['rev-parse', 'HEAD']);
  return { ok: true, committed: files.length > 0, commits, files, head: head.ok ? head.stdout : null, branch: worktree.branch || null };
}

/** Влить ветку worktree в родительский репозиторий. Конфликт → merge --abort, ветка сохраняется. */
function mergeWorktree({ repoRoot, worktree, branch = null, message = 'Merge INFINITY-AGENT subagent', removeOnSuccess = true } = {}) {
  const root = repoRoot || (worktree && worktree.repoRoot) || repoRootOf(worktree && worktree.path);
  if (!root || !isGitRepo(root)) return { ok: false, merged: false, error: 'Родительский репозиторий недоступен' };
  const wtObj = worktree && worktree.path ? worktree : { path: path.join(worktreesRoot(), 'missing'), repoRoot: root, branch };
  if (worktree && worktree.path && isGitRepo(worktree.path)) {
    const c = commitWorktree({ worktree });
    if (!c.ok) return { ok: false, merged: false, error: c.error, committed: false };
    if (!c.commits) {
      if (removeOnSuccess) { try { removeWorktree({ repoRoot: root, worktree, deleteBranch: false }); } catch { /* */ } }
      return { ok: true, merged: false, changes: false, commits: 0, branch: worktree.branch || branch || null, files: c.files || [] };
    }
  }
  const br = branch || (worktree && worktree.branch) || wtObj.branch;
  if (!br) return { ok: false, merged: false, error: 'Не указана ветка для merge' };
  const headBefore = git(root, ['rev-parse', 'HEAD']);
  const merge = git(root, ['-c', 'user.name=INFINITY-AGENT', '-c', 'user.email=agent@infinity-agent.local', 'merge', '--no-edit', '-m', message, br], { timeout: 60000 });
  if (!merge.ok) {
    const inMerge = git(root, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).ok;
    if (inMerge) git(root, ['merge', '--abort']);
    const conflictFiles = git(root, ['diff', '--name-only', '--diff-filter=U']).stdout.split(/\r?\n/).filter(Boolean);
    return {
      ok: false, merged: false, conflict: true, branch: br,
      files: conflictFiles.length ? conflictFiles : (worktree && worktree.path ? worktreeChangedFiles(worktree.path) : []),
      error: (merge.stderr || merge.stdout || 'конфликт слияния').slice(0, 900),
      hint: `Изменения сохранены в ветке ${br}. Разрешите конфликт вручную: git merge ${br}`,
    };
  }
  const headAfter = git(root, ['rev-parse', 'HEAD']);
  const diffStat = git(root, ['diff', '--stat', headBefore.ok ? headBefore.stdout : 'HEAD~1', headAfter.ok ? headAfter.stdout : 'HEAD']).stdout;
  if (removeOnSuccess && worktree && worktree.path) {
    try { removeWorktree({ repoRoot: root, worktree, deleteBranch: false }); } catch { /* */ }
  }
  return { ok: true, merged: !!(headBefore.ok && headAfter.ok && headBefore.stdout !== headAfter.stdout), branch: br, commit: headAfter.ok ? headAfter.stdout : null, diffStat: String(diffStat || '').slice(0, 1500) };
}

function removeWorktree({ repoRoot, worktree, branch = null, deleteBranch = false } = {}) {
  const root = (repoRoot && repoRootOf(repoRoot)) || (worktree && (worktree.repoRoot || repoRootOf(worktree.path)));
  const wt = worktree && worktree.path ? worktree.path : worktree;
  if (root && wt && fs.existsSync(wt)) git(root, ['worktree', 'remove', '--force', wt]);
  if (wt) { try { fs.rmSync(wt, { recursive: true, force: true }); } catch { /* */ } }
  if (root) git(root, ['worktree', 'prune']);
  const br = branch || (worktree && worktree.branch);
  if (root && br && deleteBranch) git(root, ['branch', '-D', br]);
  return { ok: true };
}

function listWorktrees(repoRoot) {
  const root = repoRootOf(repoRoot);
  if (!root) return [];
  const r = git(root, ['worktree', 'list', '--porcelain']);
  if (!r.ok) return [];
  const out = [];
  let cur = {};
  for (const line of r.stdout.split(/\r?\n/)) {
    if (!line.trim()) { if (cur.path) out.push(cur); cur = {}; continue; }
    const [k, ...rest] = line.split(' ');
    const v = rest.join(' ');
    if (k === 'worktree') cur.path = v;
    else if (k === 'branch') cur.branch = v.replace(/^refs\/heads\//, '');
    else if (k === 'HEAD') cur.head = v;
  }
  if (cur.path) out.push(cur);
  return out;
}

module.exports = {
  git, isGitRepo, repoRootOf, worktreePathFor, createWorktree, commitWorktree, mergeWorktree, removeWorktree,
  worktreeChangedFiles, listWorktrees,
};
