'use strict';
/**
 * Встроенные инструменты автономной сборки INFINITY-AGENT: Python, ffmpeg, Tesseract.
 *
 * В упакованной версии (exe/AppImage) они лежат в resources/runtime/ и доступны без установки
 * в систему. В dev-режиме можно положить их в <корень>/runtime/<platform>-<arch>/ (например
 * win32-x64 или linux-x64) либо задать FERST_TOOLS_DIR. Переменные окружения FERST_PYTHON,
 * FFMPEG_PATH, FERST_TESSERACT и TESSDATA_PREFIX имеют наивысший приоритет.
 */
const fs = require('fs');
const path = require('path');

const PLATFORM_DIR = `${process.platform}-${process.arch}`;

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}
function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

/** Каталоги, где ищем встроенные инструменты (в порядке приоритета). */
function roots() {
  const list = [];
  const add = (p) => {
    if (!p) return;
    try {
      const r = path.resolve(String(p));
      if (!list.includes(r)) list.push(r);
    } catch { /* некорректный путь */ }
  };
  add(process.env.FERST_TOOLS_DIR);
  try {
    if (process.resourcesPath) {
      add(path.join(process.resourcesPath, 'runtime'));
      add(path.join(process.resourcesPath, 'app', 'runtime'));
    }
  } catch { /* resourcesPath недоступен */ }
  const appRoot = path.resolve(__dirname, '..');
  add(path.join(appRoot, 'runtime', PLATFORM_DIR));
  add(path.join(appRoot, 'runtime'));
  return list;
}

function firstFile(relList) {
  for (const root of roots()) {
    for (const rel of relList) {
      const p = path.join(root, ...rel.split('/'));
      if (isFile(p)) return p;
    }
  }
  return '';
}
function firstDir(relList) {
  for (const root of roots()) {
    for (const rel of relList) {
      const p = path.join(root, ...rel.split('/'));
      if (isDir(p)) return p;
    }
  }
  return '';
}

function pythonBundled() {
  if (process.platform === 'win32') {
    return firstFile(['python/python.exe', 'python/bin/python.exe', 'python/Scripts/python.exe', 'python/install/python.exe', 'python/install/bin/python.exe', 'bin/python.exe']);
  }
  return firstFile(['python/bin/python3', 'python/bin/python', 'python/install/bin/python3', 'python/install/bin/python', 'python/python3', 'python/python', 'bin/python3', 'bin/python']);
}
function ffmpegBundled() {
  if (process.platform === 'win32') {
    return firstFile(['ffmpeg/bin/ffmpeg.exe', 'ffmpeg/ffmpeg.exe', 'bin/ffmpeg.exe']);
  }
  return firstFile(['ffmpeg/bin/ffmpeg', 'ffmpeg/ffmpeg', 'ffmpeg/ffmpeg-release-amd64-static/ffmpeg', 'bin/ffmpeg']);
}
function tesseractBundled() {
  if (process.platform === 'win32') {
    return firstFile(['tesseract/tesseract.exe', 'tesseract/bin/tesseract.exe', 'bin/tesseract.exe']);
  }
  return firstFile(['tesseract/bin/tesseract', 'tesseract/tesseract', 'bin/tesseract', 'tesseract/AppRun']);
}
function tessdataBundled() {
  const dirs = process.platform === 'win32'
    ? ['tesseract/tessdata', 'tesseract/share/tessdata', 'tessdata']
    : ['tesseract/share/tessdata', 'tesseract/tessdata', 'tessdata'];
  return firstDir(dirs);
}

/** Кандидаты команд Python: env → встроенный → системный PATH. */
function pythonCommands() {
  const list = [];
  const add = (c) => { if (c && !list.includes(c)) list.push(c); };
  add(process.env.FERST_PYTHON);
  add(process.env.PYTHON_EXECUTABLE);
  add(pythonBundled());
  if (process.platform === 'win32') { add('python'); add('py'); }
  else { add('python3'); add('python'); }
  return list;
}
/** Кандидаты ffmpeg: env → встроенный → системный PATH. */
function ffmpegCommands() {
  const list = [];
  const add = (c) => { if (c && !list.includes(c)) list.push(c); };
  add(process.env.FFMPEG_PATH);
  add(ffmpegBundled());
  add('ffmpeg');
  return list;
}
/** Кандидаты Tesseract: env → встроенный → системный PATH. */
function tesseractCommands() {
  const list = [];
  const add = (c) => { if (c && !list.includes(c)) list.push(c); };
  add(process.env.FERST_TESSERACT);
  add(process.env.TESSERACT_PATH);
  add(tesseractBundled());
  add('tesseract');
  return list;
}

/** Каталоги встроенных бинарников, которые нужно добавить в начало PATH дочерних процессов. */
function bundledBinDirs() {
  const dirs = [];
  for (const f of [pythonBundled(), ffmpegBundled(), tesseractBundled()]) {
    if (!f) continue;
    const d = path.dirname(f);
    if (d && !dirs.includes(d)) dirs.push(d);
  }
  const extra = firstDir(['bin']);
  if (extra && !dirs.includes(extra)) dirs.push(extra);
  return dirs;
}

/**
 * Вернуть копию env с добавленными в PATH встроенными каталогами, TESSDATA_PREFIX и путями к инструментам.
 * Исходный process.env не изменяется.
 */
function augmentEnv(baseEnv = process.env) {
  const env = { ...(baseEnv || {}) };
  const prepend = bundledBinDirs();
  const curKey = Object.prototype.hasOwnProperty.call(env, 'PATH') ? 'PATH' : (Object.prototype.hasOwnProperty.call(env, 'Path') ? 'Path' : 'PATH');
  const parts = String(env[curKey] || env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  const next = [...prepend.filter((d) => !parts.includes(d)), ...parts];
  env.PATH = next.join(path.delimiter);
  if (curKey !== 'PATH' && process.platform === 'win32') delete env.Path;
  const tess = tessdataBundled();
  if (tess && !env.TESSDATA_PREFIX) env.TESSDATA_PREFIX = tess;
  const py = pythonBundled();
  if (py && !env.FERST_PYTHON) env.FERST_PYTHON = py;
  const ff = ffmpegBundled();
  if (ff && !env.FFMPEG_PATH) env.FFMPEG_PATH = ff;
  const te = tesseractBundled();
  if (te && !env.FERST_TESSERACT) env.FERST_TESSERACT = te;
  return env;
}

let _applied = false;
/** Применить встроенные инструменты к текущему процессу (PATH/TESSDATA_PREFIX/переменные путей). */
function applyToProcess() {
  if (_applied) return process.env;
  _applied = true;
  const aug = augmentEnv(process.env);
  for (const key of ['PATH', 'TESSDATA_PREFIX', 'FERST_PYTHON', 'FFMPEG_PATH', 'FERST_TESSERACT']) {
    if (aug[key] !== undefined) {
      try { process.env[key] = aug[key]; } catch { /* */ }
    }
  }
  return process.env;
}

/** Сводка для диагностики: какие встроенные инструменты найдены. */
function info() {
  return {
    roots: roots(),
    python: pythonBundled(),
    ffmpeg: ffmpegBundled(),
    tesseract: tesseractBundled(),
    tessdata: tessdataBundled(),
  };
}

module.exports = {
  PLATFORM_DIR,
  roots,
  pythonBundled,
  ffmpegBundled,
  tesseractBundled,
  tessdataBundled,
  pythonCommands,
  ffmpegCommands,
  tesseractCommands,
  bundledBinDirs,
  augmentEnv,
  applyToProcess,
  info,
};
