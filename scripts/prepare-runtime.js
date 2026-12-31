'use strict';
/**
 * Подготовка встроенных инструментов автономной сборки INFINITY-AGENT:
 *   Python, ffmpeg, Tesseract (Windows x64 — локально; Linux x64 — через Docker).
 * Всё складывается ВНЕ исходников: <project>/../ferstagent-build/deps/<platform>-x64.
 *   node scripts/prepare-runtime.js win|linux|all
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const ROOT = path.resolve(__dirname, '..');
const BUILD_ROOT = process.env.FERST_BUILD_ROOT ? path.resolve(process.env.FERST_BUILD_ROOT) : path.resolve(ROOT, '..', 'ferstagent-build');
const CACHE = path.join(BUILD_ROOT, 'cache');
const DEPS = path.join(BUILD_ROOT, 'deps');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function log(...a) { console.log('[deps]', ...a); }
function mkdirp(p) { fs.mkdirSync(p, { recursive: true }); }
function existsFile(p) { try { return fs.statSync(p).isFile() && fs.statSync(p).size > 0; } catch { return false; } }

async function downloadFile(url, dest, { minSize = 1024, retries = 8 } = {}) {
  if (existsFile(dest) && fs.statSync(dest).size >= minSize) { log('cached', path.basename(dest), fs.statSync(dest).size); return dest; }
  mkdirp(path.dirname(dest));
  const part = dest + '.part';
  let lastErr = null;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const start = existsFile(part) ? fs.statSync(part).size : 0;
      const headers = { 'User-Agent': 'INFINITY-AGENT-Build' };
      if (start > 0) headers.Range = `bytes=${start}-`;
      log(`download ${path.basename(dest)}${start ? ` (resume ${start})` : ''} try ${attempt}`);
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 60000);
      const res = await fetch(url, { headers, signal: ac.signal, redirect: 'follow' });
      clearTimeout(timer);
      if (!res.ok && res.status !== 206) throw new Error('HTTP ' + res.status);
      const append = res.status === 206 && start > 0;
      const ws = fs.createWriteStream(part, { flags: append ? 'a' : 'w' });
      await pipeline(Readable.fromWeb(res.body), ws);
      fs.renameSync(part, dest);
      log('saved', path.basename(dest), fs.statSync(dest).size);
      return dest;
    } catch (e) {
      lastErr = e;
      log('fail:', e.message);
      await sleep(1500 * attempt);
    }
  }
  throw new Error(`Не удалось скачать ${url}: ${lastErr && lastErr.message}`);
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, ...opts });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} → код ${r.status}: ${(r.stderr || r.stdout || '').toString().slice(0, 500)}`);
  return r;
}
function runAllowFail(cmd, args, opts = {}) {
  try { return spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, ...opts }); } catch (e) { return { status: -1, error: e, stderr: String(e.message || e) }; }
}

function extractTar(archive, dest) {
  fs.rmSync(dest, { recursive: true, force: true });
  mkdirp(dest);
  run('tar', ['-xf', archive, '-C', dest], { stdio: 'ignore' });
}
function findFiles(dir, predicate, out = []) {
  let list = [];
  try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of list) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) findFiles(p, predicate, out);
    else if (predicate(e.name.toLowerCase(), p)) out.push(p);
  }
  return out;
}
function copyDirContents(srcDir, dstDir) {
  mkdirp(dstDir);
  for (const e of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const s = path.join(srcDir, e.name), d = path.join(dstDir, e.name);
    if (e.isDirectory()) { mkdirp(d); copyDirContents(s, d); }
    else if (e.isFile()) fs.copyFileSync(s, d);
  }
}
function ensureFileContent(abs, text) {
  mkdirp(path.dirname(abs));
  if (!existsFile(abs)) fs.writeFileSync(abs, text, 'utf8');
}

/* ---------------- Windows x64 ---------------- */
async function ensure7za() {
  const existing = path.join(CACHE, '7z2606-extra', '7za.exe');
  if (existsFile(existing)) return existing;
  const oldDir = path.join(CACHE, '7zip-bin');
  let old7 = findFiles(oldDir, (n) => n === '7za.exe').find((p) => /[\\/]win[\\/]x64[\\/]/i.test(p));
  if (!old7) {
    const tgz = await downloadFile('https://registry.npmjs.org/7zip-bin/-/7zip-bin-5.2.0.tgz', path.join(CACHE, '7zip-bin-5.2.0.tgz'));
    extractTar(tgz, oldDir);
    old7 = findFiles(oldDir, (n) => n === '7za.exe').find((p) => /[\\/]win[\\/]x64[\\/]/i.test(p)) || findFiles(oldDir, (n) => n === '7za.exe')[0];
  }
  if (!old7) throw new Error('7za.exe не найден в 7zip-bin');
  const extra = await downloadFile('https://github.com/ip7z/7zip/releases/download/26.06/7z2606-extra.7z', path.join(CACHE, '7z2606-extra.7z'));
  const exDir = path.join(CACHE, '7z2606-extra');
  fs.rmSync(exDir, { recursive: true, force: true }); mkdirp(exDir);
  run(old7, ['x', '-y', '-o' + exDir, extra], { stdio: 'ignore' });
  if (!existsFile(existing)) throw new Error('Не удалось распаковать 7z2606-extra.7z');
  return existing;
}

async function prepareWin() {
  mkdirp(DEPS);
  const platformKey = 'win-x64';
  const winDeps = path.join(DEPS, platformKey);
  mkdirp(winDeps);

  // 1) Python embeddable
  const pyDir = path.join(winDeps, 'python');
  if (!existsFile(path.join(pyDir, 'python.exe'))) {
    const zip = await downloadFile('https://www.python.org/ftp/python/3.12.10/python-3.12.10-embed-amd64.zip', path.join(CACHE, 'python-3.12.10-embed-amd64.zip'));
    const tmp = path.join(CACHE, 'tmp-python'); extractTar(zip, tmp);
    const exe = findFiles(tmp, (n) => n === 'python.exe')[0];
    if (!exe) throw new Error('python.exe не найден в архиве Python embeddable');
    fs.rmSync(pyDir, { recursive: true, force: true });
    copyDirContents(path.dirname(exe), pyDir);
  }
  const pyExe = path.join(pyDir, 'python.exe');
  const pyTest = run(pyExe, ['-c', 'import lzma,bz2,sqlite3,ssl,json; print("python-ok")']);
  if (!/python-ok/.test(pyTest.stdout)) throw new Error('Встроенный Python не прошёл проверку импортов');
  log('Python:', run(pyExe, ['--version']).stdout.trim() || run(pyExe, ['--version']).stderr.trim());

  // 2) ffmpeg
  const ffBin = path.join(winDeps, 'ffmpeg', 'bin');
  if (!existsFile(path.join(ffBin, 'ffmpeg.exe'))) {
    const zip = await downloadFile('https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip', path.join(CACHE, 'ffmpeg-release-essentials.zip'));
    const tmp = path.join(CACHE, 'tmp-ffmpeg'); extractTar(zip, tmp);
    const ff = findFiles(tmp, (n) => n === 'ffmpeg.exe')[0];
    if (!ff) throw new Error('ffmpeg.exe не найден в архиве');
    const ffSrcDir = path.dirname(ff);
    mkdirp(ffBin);
    // ffplay/ffprobe не используются приложением — не раздуваем сборку
    for (const name of ['ffmpeg.exe', 'ffmpeg.exe.manifest']) {
      const src = path.join(ffSrcDir, name);
      if (existsFile(src)) fs.copyFileSync(src, path.join(ffBin, name));
    }
  }
  const ffExe = path.join(ffBin, 'ffmpeg.exe');
  run(ffExe, ['-hide_banner', '-version']);
  log('ffmpeg:', run(ffExe, ['-hide_banner', '-version']).stdout.split(/\r?\n/)[0]);

  // 3) Tesseract: используем готовый portable-каталог, если он уже собран; иначе пробуем распаковать установщик/conda-пакет
  const tessDir = path.join(winDeps, 'tesseract');
  const tessExe = path.join(tessDir, 'tesseract.exe');
  const tessdata = path.join(tessDir, 'tessdata');
  if (!existsFile(tessExe)) {
    mkdirp(tessdata);
    const seven = await ensure7za();
    let extracted = false;
    // Попытка 1: официальный установщик (если 7-Zip умеет его распаковать)
    try {
      const inst = await downloadFile('https://github.com/tesseract-ocr/tesseract/releases/download/5.5.6/tesseract-ocr-w64-setup-5.5.6.20261219.exe', path.join(CACHE, 'tesseract-ocr-w64-setup-5.5.6.20261219.exe'));
      const tmp = path.join(CACHE, 'tmp-tess-setup'); fs.rmSync(tmp, { recursive: true, force: true }); mkdirp(tmp);
      const r = runAllowFail(seven, ['x', '-y', '-o' + tmp, inst], { stdio: 'ignore' });
      const exe = r.status === 0 ? findFiles(tmp, (n) => n === 'tesseract.exe')[0] : null;
      if (exe) {
        const root = path.dirname(exe);
        for (const f of fs.readdirSync(root, { withFileTypes: true })) {
          if (f.isFile() && /^tesseract\.exe$|\.dll$/i.test(f.name)) fs.copyFileSync(path.join(root, f.name), path.join(tessDir, f.name));
        }
        // tessdata-конфиги/языки, если оказались рядом
        const td = path.join(root, 'tessdata');
        if (fs.existsSync(td)) copyDirContents(td, tessdata);
        extracted = existsFile(tessExe);
      }
    } catch (e) { log('распаковка установщика Tesseract не удалась:', e.message); }
    // Попытка 2: conda-forge пакет (zip с tar.zst) — переносим exe+DLL из Library/bin
    if (!extracted) {
      try {
        const conda = await downloadFile('https://conda.anaconda.org/conda-forge/win-64/tesseract-5.5.6-h02c1b1d_0.conda', path.join(CACHE, 'tesseract-5.5.6-win64.conda'));
        const tmp1 = path.join(CACHE, 'tmp-tess-conda1'); fs.rmSync(tmp1, { recursive: true, force: true }); mkdirp(tmp1);
        run(seven, ['x', '-y', '-o' + tmp1, conda], { stdio: 'ignore' });
        const inner = findFiles(tmp1, (n) => n.endsWith('.tar.zst') || n.endsWith('.tar'))[0];
        if (!inner) throw new Error('внутренний tar не найден в .conda');
        const tmp2 = path.join(CACHE, 'tmp-tess-conda2'); fs.rmSync(tmp2, { recursive: true, force: true }); mkdirp(tmp2);
        const rz = runAllowFail(seven, ['x', '-y', '-o' + tmp2, inner], { stdio: 'ignore' });
        if (rz.status !== 0) runAllowFail('tar', ['-xf', inner, '-C', tmp2], { stdio: 'ignore' });
        const exe = findFiles(tmp2, (n) => n === 'tesseract.exe')[0];
        if (!exe) throw new Error('tesseract.exe не найден в conda-пакете');
        const binDir = path.dirname(exe);
        for (const f of fs.readdirSync(binDir, { withFileTypes: true })) {
          if (f.isFile() && /^tesseract\.exe$|\.dll$/i.test(f.name)) fs.copyFileSync(path.join(binDir, f.name), path.join(tessDir, f.name));
        }
        const cfg = findFiles(tmp2, (n) => n === 'tsv' && /configs$/i.test(path.basename(path.dirname(path.dirname(n)))))[0];
        if (cfg) ensureFileContent(path.join(tessdata, 'configs', 'tsv'), 'tessedit_create_tsv 1\n');
        extracted = existsFile(tessExe);
      } catch (e) { log('распаковка conda Tesseract не удалась:', e.message); }
    }
    if (!existsFile(tessExe)) {
      throw new Error('Не удалось подготовить Tesseract для Windows автоматически. Поместите portable-сборку Tesseract (tesseract.exe + DLL + tessdata) в ' + tessDir);
    }
  }
  // Языковые данные и конфиг TSV
  mkdirp(path.join(tessdata, 'configs'));
  ensureFileContent(path.join(tessdata, 'configs', 'tsv'), 'tessedit_create_tsv 1\n');
  for (const lang of ['rus', 'eng', 'osd']) {
    const f = path.join(tessdata, lang + '.traineddata');
    if (!existsFile(f) || fs.statSync(f).size < 100000) {
      await downloadFile(`https://github.com/tesseract-ocr/tessdata_fast/raw/main/${lang}.traineddata`, f, { minSize: 100000 });
    }
  }
  const env = { ...process.env, TESSDATA_PREFIX: tessdata };
  const langs = run(tessExe, ['--list-langs'], { env });
  const langList = String(langs.stdout || '') + String(langs.stderr || '');
  if (!/rus/.test(langList) || !/eng/.test(langList)) throw new Error('Встроенный Tesseract не видит языки rus/eng: ' + langList.slice(0, 300));
  log('Tesseract:', String(run(tessExe, ['--version'], { env }).stdout || '').split(/\r?\n/)[0]);

  fs.writeFileSync(path.join(winDeps, '.ready'), JSON.stringify({ platform: platformKey, readyAt: new Date().toISOString(), python: '3.12.10-embed', ffmpeg: 'essentials', tesseract: 'portable' }, null, 2));
  log('Windows deps ready:', winDeps);
}

/* ---------------- Linux x64 (Docker) ---------------- */
function dockerOk() {
  const r = runAllowFail('docker', ['info', '--format', '{{.ServerVersion}}'], { timeout: 20000 });
  return r.status === 0;
}
async function prepareLinux() {
  const linuxDeps = path.join(DEPS, 'linux-x64');
  if (existsFile(path.join(linuxDeps, '.ready'))) { log('Linux deps cached:', linuxDeps); return; }
  if (!dockerOk()) throw new Error('Для подготовки Linux-зависимостей (и сборки AppImage на Windows) нужен запущенный Docker Desktop');
  mkdirp(DEPS);
  const script = path.join(ROOT, 'scripts', 'prepare-linux-deps.sh');
  if (!existsFile(script)) throw new Error('Нет scripts/prepare-linux-deps.sh');
  const mountRoot = BUILD_ROOT.replace(/\\/g, '/');
  const mountScript = script.replace(/\\/g, '/');
  log('Docker: подготовка linux-x64 (ubuntu:22.04)…');
  const r = spawnSync('docker', [
    'run', '--rm',
    '-v', `${mountRoot}:/outroot`,
    '-v', `${mountScript}:/scripts/prepare-linux-deps.sh:ro`,
    'ubuntu:22.04',
    'bash', '-c', "tr -d '\\r' < /scripts/prepare-linux-deps.sh > /tmp/prep.sh && bash /tmp/prep.sh /outroot/deps/linux-x64",
  ], { stdio: 'inherit', timeout: 1800000 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error('Подготовка Linux-зависимостей завершилась с кодом ' + r.status);
  if (!existsFile(path.join(linuxDeps, 'python', 'bin', 'python3'))) throw new Error('В linux-x64 deps нет python/bin/python3');
  fs.writeFileSync(path.join(linuxDeps, '.ready'), JSON.stringify({ platform: 'linux-x64', readyAt: new Date().toISOString() }, null, 2));
  log('Linux deps ready:', linuxDeps);
}

(async () => {
  const arg = String(process.argv[2] || (process.platform === 'win32' ? 'win' : 'linux')).toLowerCase();
  const targets = arg === 'all' ? ['win', 'linux'] : arg === 'exe' ? ['win'] : arg === 'appimage' ? ['linux'] : [arg];
  for (const t of targets) {
    if (t === 'win') await prepareWin();
    else if (t === 'linux') await prepareLinux();
    else throw new Error('Неизвестная цель: ' + t + ' (win|linux|all)');
  }
})().catch((e) => { console.error('[deps] ОШИБКА:', e && (e.stack || e.message || e)); process.exitCode = 1; });
