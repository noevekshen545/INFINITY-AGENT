#!/usr/bin/env node
'use strict';
/**
 * Сборка INFINITY-AGENT в exe (Windows) и AppImage (Linux) в РАЗНЫЕ папки ВНЕ исходников.
 *
 *   node scripts/build.js exe        → ../ferstagent-build/exe/       (NSIS setup + portable exe)
 *   node scripts/build.js appimage   → ../ferstagent-build/appimage/  (AppImage x86_64; на Windows — через Docker)
 *   node scripts/build.js all        → обе сборки
 *   node scripts/build.js deps [win|linux|all] → только подготовить встроенные Python/ffmpeg/Tesseract
 *
 * Переменные: FERST_BUILD_ROOT (по умолчанию ../ferstagent-build), FERST_SKIP_DEPS=1.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BUILD_ROOT = process.env.FERST_BUILD_ROOT ? path.resolve(process.env.FERST_BUILD_ROOT) : path.resolve(ROOT, '..', 'ferstagent-build');
const CACHE = path.join(BUILD_ROOT, 'cache');
const BUILDER_VERSION = '26.18.0';
const LINUX_IMAGE = process.env.FERST_LINUX_IMAGE || 'node:22-bookworm';

function log(...a) { console.log('[build]', ...a); }
function slash(p) { return String(p).replace(/\\/g, '/'); }
function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', ...opts });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${cmd} завершился с кодом ${r.status}`);
  return r;
}
function runCapture(cmd, args, opts = {}) {
  return spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, ...opts });
}

function ensureDeps(kind) {
  if (process.env.FERST_SKIP_DEPS === '1') return;
  const key = kind === 'win' ? 'win-x64' : 'linux-x64';
  const ready = path.join(BUILD_ROOT, 'deps', key, '.ready');
  if (fs.existsSync(ready)) { log('инструменты', key, 'уже подготовлены'); return; }
  log('подготовка встроенных инструментов:', kind, '…');
  run(process.execPath, [path.join(ROOT, 'scripts', 'prepare-runtime.js'), kind], { cwd: ROOT });
  if (!fs.existsSync(ready)) log('предупреждение: маркер .ready не создан, продолжаю сборку');
}

function builderCliIn(nmDir) {
  const cli = path.join(nmDir, 'electron-builder', 'out', 'cli', 'cli.js');
  return fs.existsSync(cli) ? cli : '';
}

function ensureToolsBuilder() {
  const toolsDir = path.join(BUILD_ROOT, 'tools', 'builder');
  const nmDir = path.join(toolsDir, 'node_modules');
  if (builderCliIn(nmDir)) return nmDir;
  log('electron-builder не найден в', toolsDir, '— устанавливаю (npm, один поток)…');
  fs.mkdirSync(toolsDir, { recursive: true });
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  run(npm, [
    'install', '--prefix', toolsDir, '--no-save', '--ignore-scripts', '--no-audit', '--no-fund',
    '--maxsockets=1', '--prefer-offline', '--fetch-retries=8', '--fetch-retry-mintimeout=15000', '--fetch-retry-maxtimeout=60000',
    'electron-builder@' + BUILDER_VERSION,
  ], { cwd: toolsDir, shell: process.platform === 'win32' });
  if (!builderCliIn(nmDir)) throw new Error('Не удалось установить electron-builder в ' + toolsDir);
  return nmDir;
}

function resolveWindowsBuilder() {
  // 1) обычная установка в devDependencies проекта; 2) отдельный инструментальный каталог вне исходников
  const local = builderCliIn(path.join(ROOT, 'node_modules'));
  if (local) return local;
  const nmDir = ensureToolsBuilder();
  return builderCliIn(nmDir);
}

function listArtifacts(dir) {
  let out = [];
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isFile() && /\.(exe|AppImage|zip|blockmap|yml)$/i.test(e.name)) out.push({ name: e.name, size: fs.statSync(p).size });
      else if (e.isDirectory() && /unpacked$/.test(e.name)) out.push({ name: e.name + '/', size: 0 });
    }
  } catch { /* */ }
  return out;
}

function buildExe() {
  ensureDeps('win');
  const outDir = path.join(BUILD_ROOT, 'exe');
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  const cli = resolveWindowsBuilder();
  const env = {
    ...process.env,
    FERST_BUILD_TARGET: 'exe',
    FERST_BUILD_ROOT: BUILD_ROOT,
    FERST_DEPS_DIR: path.join(BUILD_ROOT, 'deps', 'win-x64'),
    FERST_OUT_DIR: outDir,
    ELECTRON_BUILDER_CACHE: path.join(CACHE, 'electron-builder-win'),
    ELECTRON_CACHE: path.join(CACHE, 'electron-win'),
  };
  log('сборка Windows exe (NSIS + portable) →', outDir);
  const args = [cli, '--win', 'nsis', 'portable', '--x64', '--config', path.join(ROOT, 'electron-builder.config.js')];
  run(process.execPath, args, { cwd: ROOT, env });
  const arts = listArtifacts(outDir);
  log('готово. Файлы в', outDir + ':');
  for (const a of arts) log('  ', a.name, a.size ? `(${(a.size / 1048576).toFixed(1)} МБ)` : '');
  return arts;
}

/**
 * Инструменты сборки AppImage (mksquashfs, runtime, desktop-file-validate) из
 * appimage-12.0.1.7z. В Docker DNS до github.com часто недоступен, поэтому архив
 * скачивается на хосте и монтируется в контейнер как APPIMAGE_TOOLS_PATH.
 * Возвращает каталог с распакованным тулсетом или '' (тогда electron-builder скачает сам).
 */
function ensureAppImageTools() {
  const dir = path.join(BUILD_ROOT, 'tools', 'appimage');
  const ready = path.join(dir, 'linux-x64', 'mksquashfs');
  const runtime = path.join(dir, 'runtime-x64');
  const ok = () => {
    try { return fs.statSync(ready).size > 10000 && fs.existsSync(runtime); } catch { return false; }
  };
  if (ok()) return dir;
  const url = 'https://github.com/electron-userland/electron-builder-binaries/releases/download/appimage-12.0.1/appimage-12.0.1.7z';
  const archive = path.join(dir, 'appimage-12.0.1.7z');
  const shaExpected = 'd12ff7eb8f1d1ec4652ca5237a7fbdca33acc0c758045636feca62dc6ecb8ec4';
  log('подготовка инструментов AppImage (appimage-12.0.1) в', dir);
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(archive)) {
    try {
      const r = runCapture(process.execPath, ['-e', `
        const fs = require('fs');
        (async () => {
          const res = await fetch(${JSON.stringify(url)}, { redirect: 'follow' });
          if (!res.ok) throw new Error('HTTP ' + res.status);
          fs.writeFileSync(${JSON.stringify(archive)}, Buffer.from(await res.arrayBuffer()));
        })().catch((e) => { console.error(e.message || e); process.exit(1); });
      `], { timeout: 120000 });
      if (r.status !== 0 || !fs.existsSync(archive)) throw new Error((r.stderr || r.stdout || 'ошибка загрузки').trim().slice(-400));
    } catch (e) {
      log('не удалось скачать инструменты AppImage:', e.message || e);
      return '';
    }
  }
  try {
    const sha = crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
    if (sha !== shaExpected) throw new Error('неверная контрольная сумма архива AppImage: ' + sha);
    const sevenCandidates = [
      path.join(CACHE, '7zip-bin', 'package', 'win', 'x64', '7za.exe'),
      path.join(BUILD_ROOT, 'tools', 'builder', 'node_modules', '7zip-bin', 'win', 'x64', '7za.exe'),
      '7za', '7z',
    ];
    const seven = sevenCandidates.find((p) => p === '7z' || p === '7za' || fs.existsSync(p));
    if (!seven) throw new Error('не найден 7za для распаковки архива AppImage');
    const r = runCapture(seven, ['x', '-y', '-o' + dir, archive], { timeout: 120000 });
    // 7za на NTFS не умеет создавать симлинки (libopenjp2.so/.so.7) и возвращает 2 — это не страшно
    if (!ok()) throw new Error('архив AppImage не распакован: ' + String(r.stderr || r.stdout || '').trim().slice(-300));
    const libDir = path.join(dir, 'linux-x64', 'lib');
    const realLib = path.join(libDir, 'libopenjp2.so.2.3.0');
    if (fs.existsSync(realLib)) {
      for (const name of ['libopenjp2.so', 'libopenjp2.so.7']) {
        const p = path.join(libDir, name);
        let sz = 0; try { sz = fs.statSync(p).size; } catch { /* нет */ }
        if (sz === 0) fs.copyFileSync(realLib, p);
      }
    }
    return ok() ? dir : '';
  } catch (e) {
    log('предупреждение: инструменты AppImage не подготовлены:', e.message || e);
    return '';
  }
}

function dockerOk() {
  const r = runCapture('docker', ['info', '--format', '{{.ServerVersion}}'], { timeout: 20000 });
  return r.status === 0;
}

function buildAppImage() {
  ensureDeps('linux');
  const outDir = path.join(BUILD_ROOT, 'appimage');
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  const configPath = path.join(ROOT, 'electron-builder.config.js');
  const buildAssets = path.join(ROOT, 'build');
  const linuxSrc = path.join(ROOT, 'Linux');

  if (process.platform === 'linux' && process.env.FERST_NO_DOCKER === '1') {
    const cli = resolveWindowsBuilder();
    const env = {
      ...process.env,
      FERST_BUILD_TARGET: 'appimage', FERST_BUILD_ROOT: BUILD_ROOT,
      FERST_DEPS_DIR: path.join(BUILD_ROOT, 'deps', 'linux-x64'), FERST_OUT_DIR: outDir,
      ELECTRON_BUILDER_CACHE: path.join(CACHE, 'electron-builder-linux'), ELECTRON_CACHE: path.join(CACHE, 'electron-linux'),
    };
    log('сборка AppImage (локально) →', outDir);
    run(process.execPath, [cli, '--linux', 'AppImage', '--x64', '--config', configPath], { cwd: linuxSrc, env });
  } else {
    if (!dockerOk()) throw new Error('Для сборки AppImage на Windows нужен запущенный Docker Desktop (Linux-контейнеры)');
    // node_modules electron-builder внутри контейнера: инструментальный каталог вне исходников
    // (electron-builder 26 — кроссплатформенный JS; платформенные утилиты докачиваются в кэш внутри контейнера).
    let nmDir = path.join(BUILD_ROOT, 'tools', 'builder', 'node_modules');
    if (!builderCliIn(nmDir)) nmDir = ensureToolsBuilder();
    const toolsBuilderDir = path.dirname(nmDir);
    const cacheDeps = path.join(BUILD_ROOT, 'deps', 'linux-x64');
    const appImageTools = ensureAppImageTools();
    const scriptLines = [
      'set -e',
      'rm -rf /work /work-deps /builder /appimage_tools',
      'mkdir -p /work /work-deps /builder',
      'cp -a /linux_src/. /work/',
      'cp -f /root_src/electron-builder.config.js /work/electron-builder.config.js',
      'rm -rf /work/build && cp -a /root_src/build /work/build',
      'rm -rf /work/node_modules /work/data /work/dist /work/release',
      'cp -a /host_builder/. /builder/',
      'cp -a /deps_src/. /work-deps/',
      'chmod -R u+rwX /work-deps || true',
      'chmod +x /work-deps/python/bin/* /work-deps/ffmpeg/bin/* /work-deps/tesseract/bin/* 2>/dev/null || true',
    ];
    if (appImageTools) {
      scriptLines.push(
        'cp -a /appimage_src /appimage_tools',
        'chmod -R u+rwX /appimage_tools || true',
        'chmod +x /appimage_tools/linux-x64/mksquashfs /appimage_tools/linux-x64/desktop-file-validate /appimage_tools/linux-x64/opj_decompress /appimage_tools/runtime-* 2>/dev/null || true',
      );
    }
    scriptLines.push(
      'cd /work',
      'export FERST_BUILD_TARGET=appimage FERST_DEPS_DIR=/work-deps FERST_OUT_DIR=/outroot/appimage',
      'export ELECTRON_BUILDER_CACHE=/outroot/cache/electron-builder-linux ELECTRON_CACHE=/outroot/cache/electron-linux',
    );
    if (appImageTools) scriptLines.push('export APPIMAGE_TOOLS_PATH=/appimage_tools');
    scriptLines.push('node /builder/node_modules/electron-builder/out/cli/cli.js --linux AppImage --x64 --config electron-builder.config.js');
    const script = scriptLines.join('\n');
    const mounts = [
      '-v', `${slash(linuxSrc)}:/linux_src:ro`,
      '-v', `${slash(ROOT)}:/root_src:ro`,
      '-v', `${slash(BUILD_ROOT)}:/outroot`,
      '-v', `${slash(cacheDeps)}:/deps_src:ro`,
      '-v', `${slash(toolsBuilderDir)}:/host_builder:ro`,
    ];
    if (appImageTools) mounts.push('-v', `${slash(appImageTools)}:/appimage_src:ro`);
    log('сборка AppImage в Docker (' + LINUX_IMAGE + ') →', outDir);
    run('docker', ['run', '--rm', ...mounts, LINUX_IMAGE, 'bash', '-c', script], { cwd: ROOT });
  }
  const arts = listArtifacts(outDir);
  const appImage = arts.find((a) => /\.AppImage$/i.test(a.name));
  if (!appImage) throw new Error('AppImage не найден в ' + outDir);
  log('готово. Файлы в', outDir + ':');
  for (const a of arts) log('  ', a.name, a.size ? `(${(a.size / 1048576).toFixed(1)} МБ)` : '');
  return arts;
}

const cmd = String(process.argv[2] || 'all').toLowerCase();
try {
  if (cmd === 'deps' || cmd === 'prepare') {
    const arg = String(process.argv[3] || 'all');
    run(process.execPath, [path.join(ROOT, 'scripts', 'prepare-runtime.js'), arg], { cwd: ROOT });
  } else if (cmd === 'exe') {
    buildExe();
  } else if (cmd === 'appimage' || cmd === 'linux') {
    buildAppImage();
  } else if (cmd === 'all') {
    buildExe();
    buildAppImage();
  } else {
    console.log('Использование: node scripts/build.js [exe|appimage|all|deps [win|linux|all]]');
    process.exitCode = 2;
  }
} catch (e) {
  console.error('[build] ОШИБКА:', e && (e.message || e));
  process.exitCode = 1;
}
