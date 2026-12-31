'use strict';
/**
 * Конфигурация electron-builder для INFINITY-AGENT (exe и AppImage).
 * Выходные файлы и кэш — ВНЕ исходников: ../ferstagent-build/{exe,appimage,cache}.
 * Пути можно переопределить переменными FERST_BUILD_ROOT / FERST_DEPS_DIR / FERST_OUT_DIR.
 */
const fs = require('fs');
const path = require('path');

const target = String(process.env.FERST_BUILD_TARGET || (process.platform === 'win32' ? 'exe' : 'appimage')).toLowerCase();
const platformKey = process.platform === 'win32' ? 'win-x64' : (process.platform === 'linux' ? 'linux-x64' : `${process.platform}-${process.arch}`);
const buildRoot = process.env.FERST_BUILD_ROOT ? path.resolve(process.env.FERST_BUILD_ROOT) : path.resolve(__dirname, '..', 'ferstagent-build');
const depsDir = process.env.FERST_DEPS_DIR ? path.resolve(process.env.FERST_DEPS_DIR) : path.join(buildRoot, 'deps', platformKey);
const outDir = process.env.FERST_OUT_DIR ? path.resolve(process.env.FERST_OUT_DIR) : path.join(buildRoot, target === 'appimage' ? 'appimage' : 'exe');
const hasDeps = fs.existsSync(depsDir);
if (!hasDeps) console.warn('[builder] Внимание: каталог встроенных инструментов не найден:', depsDir);

let electronVersion = '44.7.0';
try { electronVersion = require(path.join(__dirname, 'node_modules', 'electron', 'package.json')).version || electronVersion; } catch { /* */ }

// Подпись Windows-сборки: сертификат передаётся через окружение
// (CSC_LINK/CSC_KEY_PASSWORD — стандарт electron-builder, или FERST_WIN_CERT_FILE/FERST_WIN_CERT_PASSWORD).
// Без сертификата сборка продолжается без подписи (forceCodeSigning: false), чтобы build:exe работал всегда.
const winCertFile = process.env.FERST_WIN_CERT_FILE || process.env.FERST_WIN_CERT || '';
const winCertPassword = process.env.FERST_WIN_CERT_PASSWORD || process.env.FERST_WIN_CERT_PASS || '';
const cscLink = process.env.CSC_LINK || winCertFile;
const cscKeyPassword = process.env.CSC_KEY_PASSWORD || winCertPassword;
const hasWinCert = !!cscLink;
const winSignConfig = hasWinCert
  ? {
      certificateFile: cscLink,
      certificatePassword: cscKeyPassword,
      signingHashAlgorithms: ['sha256'],
      rfc3161TimeStampServer: 'http://timestamp.digicert.com',
      forceCodeSigning: false,
    }
  : { forceCodeSigning: false };

module.exports = {
  appId: 'com.infinityagent.app',
  productName: 'INFINITY-AGENT',
  copyright: 'Copyright © 2026 INFINITY-AGENT',
  electronVersion,
  asar: false,
  npmRebuild: false,
  nodeGypRebuild: false,
  buildDependenciesFromSource: false,
  compression: 'normal',
  directories: {
    buildResources: 'build',
    output: outDir,
  },
  files: [
    'package.json',
    'server.js',
    'electron/**/*',
    'scripts/**/*',
    'src/**/*',
    'public/**/*',
    'skills/**/*',
    'tools/**/*',
    'plugins/**/*',
    '!**/*.map',
    '!**/.DS_Store',
    '!**/Thumbs.db',
    '!**/__pycache__/**',
    '!**/*.pyc',
  ],
  extraMetadata: { main: 'electron/main.js' },
  extraResources: hasDeps ? [{ from: depsDir, to: 'runtime' }] : [],
  win: {
    icon: 'build/icon.ico',
    ...winSignConfig,
    target: [
      { target: 'nsis', arch: ['x64'] },
      { target: 'portable', arch: ['x64'] },
    ],
  },
  nsis: {
    oneClick: false,
    perMachine: false,
    allowToChangeInstallationDirectory: true,
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    shortcutName: 'INFINITY-AGENT',
    uninstallDisplayName: 'INFINITY-AGENT ${version}',
    artifactName: 'INFINITY-AGENT-${version}-setup.${ext}',
    deleteAppDataOnUninstall: false,
  },
  portable: {
    artifactName: 'INFINITY-AGENT-${version}-portable.${ext}',
    requestExecutionLevel: 'user',
  },
  linux: {
    icon: 'build/icon.png',
    category: 'Utility',
    executableName: 'infinity-agent',
    synopsis: 'Локальный AI-агент',
    description: 'INFINITY-AGENT — локальный AI-агент: чат, инструменты, память, плагины и мини-приложения',
    maintainer: 'INFINITY-AGENT <noreply@infinity-agent.local>',
    target: [
      { target: 'AppImage', arch: ['x64'] },
    ],
  },
  appImage: {
    artifactName: 'INFINITY-AGENT-${version}-x86_64.${ext}',
  },
};
