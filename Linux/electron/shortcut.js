'use strict';
/**
 * Ярлык мини-приложения INFINITY-AGENT.
 * Windows — .lnk на рабочем столе (PowerShell WScript.Shell).
 * Linux — .desktop (FreeDesktop) в ~/.local/share/applications и на рабочем столе (если есть).
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');

function sanitizeShortcutName(name, fallback = 'INFINITY-AGENT') {
  let s = String(name || '')
    .replace(/[\\/:*?"<>|\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
  if (!s) s = String(fallback || 'INFINITY-AGENT').replace(/[\\/:*?"<>|\r\n\t]+/g, ' ').trim() || 'INFINITY-AGENT';
  return s.slice(0, 80).replace(/[. ]+$/g, '') || 'INFINITY-AGENT';
}

function xdgDesktopDir() {
  try {
    const cfg = fs.readFileSync(path.join(os.homedir(), '.config', 'user-dirs.dirs'), 'utf8');
    const m = cfg.match(/^XDG_DESKTOP_DIR="?([^"\n]+)"?/m);
    if (m) {
      let p = m[1].replace(/^\$HOME/, os.homedir());
      if (path.isAbsolute(p)) return p;
    }
  } catch { /* */ }
  for (const d of ['Desktop', 'Рабочий стол', 'Рабочий_стол']) {
    const p = path.join(os.homedir(), d);
    try { if (fs.statSync(p).isDirectory()) return p; } catch { /* */ }
  }
  return '';
}
function desktopQuote(s) {
  return '"' + String(s || '').replace(/(["`$\\])/g, '\\$1') + '"';
}
function createLinuxDesktopShortcut(opts) {
  try {
    const targetPath = String(opts.targetPath || '').trim();
    if (!targetPath) return { ok: false, error: 'Не указан путь к Electron' };
    const slug = sanitizeShortcutName(opts.slug || opts.title || 'miniapp').toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
    const rawTitle = String(opts.title || slug || 'Мини-приложение').replace(/[\r\n\t]+/g, ' ').trim();
    const args = String(opts.args || '').trim();
    const exec = [desktopQuote(targetPath), args].filter(Boolean).join(' ');
    const workdir = String(opts.workingDir || '').trim();
    const icon = String(opts.iconPath || '').trim();
    const lines = [
      '[Desktop Entry]',
      'Type=Application',
      'Version=1.0',
      `Name=${rawTitle}`,
      `Comment=${String(opts.description || rawTitle).replace(/[\r\n]+/g, ' ')}`,
      `Exec=${exec}`,
      ...(workdir ? [`Path=${workdir}`] : []),
      ...(icon ? [`Icon=${icon}`] : []),
      'Terminal=false',
      'Categories=Utility;',
      'StartupNotify=true',
      '',
    ];
    const content = lines.join('\n');
    const appsDir = path.join(os.homedir(), '.local', 'share', 'applications');
    fs.mkdirSync(appsDir, { recursive: true });
    const safeName = `${slug}.desktop`;
    const appFile = path.join(appsDir, safeName);
    const existed = fs.existsSync(appFile);
    fs.writeFileSync(appFile, content, { encoding: 'utf8', mode: 0o755 });
    let desktop = '';
    const deskDir = process.env.FERST_DESKTOP_DIR ? String(process.env.FERST_DESKTOP_DIR) : xdgDesktopDir();
    if (deskDir) {
      try {
        fs.mkdirSync(deskDir, { recursive: true });
        desktop = path.join(deskDir, safeName);
        fs.writeFileSync(desktop, content, { encoding: 'utf8', mode: 0o755 });
        try { fs.chmodSync(desktop, 0o755); } catch { /* */ }
      } catch { desktop = ''; }
    }
    let trusted = true;
    if (desktop) {
      try {
        execFile('gio', ['set', desktop, 'metadata::trusted', 'true'], { timeout: 3000, windowsHide: true }, () => {});
      } catch { /* */ }
    }
    return { ok: true, path: desktop || appFile, appFile, name: safeName, existed, desktop: desktop || appsDir, trusted };
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
}

function createWindowsShortcut(opts) {
  return new Promise((resolve) => {
    const targetPath = String(opts.targetPath || '').trim();
    if (!targetPath) { resolve({ ok: false, error: 'Не указан путь к Electron' }); return; }
    const fileName = sanitizeShortcutName(opts.title, opts.slug || 'Мини-приложение') + '.lnk';
    const ps = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
try {
  $desktop = if ($env:FERST_DESKTOP_DIR) { $env:FERST_DESKTOP_DIR } else { [Environment]::GetFolderPath('Desktop') }
  if (-not $desktop) { throw 'Desktop folder not found' }
  if (-not (Test-Path -LiteralPath $desktop)) { New-Item -ItemType Directory -Path $desktop -Force | Out-Null }
  $lnk = Join-Path $desktop $env:FERST_LNK_NAME
  $existed = Test-Path -LiteralPath $lnk
  $ws = New-Object -ComObject WScript.Shell
  $sc = $ws.CreateShortcut($lnk)
  $sc.TargetPath = $env:FERST_TARGET
  $sc.Arguments = $env:FERST_ARGS
  $sc.WorkingDirectory = $env:FERST_WORKDIR
  $sc.Description = $env:FERST_DESC
  if ($env:FERST_ICON -and (Test-Path -LiteralPath $env:FERST_ICON)) { $sc.IconLocation = $env:FERST_ICON + ',0' }
  $sc.Save()
  $out = @{ ok = $true; path = $lnk; name = $env:FERST_LNK_NAME; existed = [bool]$existed; desktop = $desktop } | ConvertTo-Json -Compress
  [Console]::Out.WriteLine($out)
} catch {
  $err = @{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress
  [Console]::Out.WriteLine($err)
}
`;
    execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], {
      timeout: 20000, windowsHide: true, encoding: 'utf8',
      env: {
        ...process.env,
        FERST_DESKTOP_DIR: opts.desktopDir ? String(opts.desktopDir) : '',
        FERST_LNK_NAME: fileName, FERST_TARGET: targetPath, FERST_ARGS: String(opts.args || ''),
        FERST_WORKDIR: String(opts.workingDir || ''), FERST_DESC: String(opts.description || ''), FERST_ICON: String(opts.iconPath || ''),
      },
    }, (err, stdout, stderr) => {
      if (err) { resolve({ ok: false, error: (String(stderr || '').trim() || err.message || 'ошибка PowerShell').slice(0, 500) }); return; }
      const lines = String(stdout || '').trim().split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      let json = null;
      for (let i = lines.length - 1; i >= 0; i--) { if (!lines[i].startsWith('{')) continue; try { json = JSON.parse(lines[i]); break; } catch { /* */ } }
      resolve(json || { ok: false, error: (String(stderr || stdout || '').trim() || 'нет ответа от PowerShell').slice(0, 500) });
    });
  });
}

function createDesktopShortcut(opts = {}) {
  if (process.platform === 'linux') return Promise.resolve(createLinuxDesktopShortcut(opts));
  if (process.platform !== 'win32') return Promise.resolve({ ok: false, error: 'Ярлыки поддерживаются на Windows и Linux' });
  return createWindowsShortcut(opts);
}

module.exports = { createDesktopShortcut, sanitizeShortcutName, createLinuxDesktopShortcut };
