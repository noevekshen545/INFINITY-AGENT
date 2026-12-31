'use strict';
/**
 * Создание ярлыка мини-приложения на рабочем столе Windows (.lnk).
 * Ярлык запускает Electron с флагом --miniapp=<slug>, чтобы открыть мини-приложение
 * отдельным окном (или передать флаг уже запущенному экземпляру INFINITY-AGENT).
 */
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

/**
 * opts: { title, slug, targetPath, args, workingDir, description, iconPath, desktopDir? }
 * desktopDir — только для тестов; по умолчанию берётся настоящий рабочий стол пользователя.
 * Возвращает { ok, path, name, existed, desktop } либо { ok:false, error }.
 */
function createDesktopShortcut(opts = {}) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      resolve({ ok: false, error: 'Ярлыки на рабочий стол поддерживаются только в Windows' });
      return;
    }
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
    execFile(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps],
      {
        timeout: 20000,
        windowsHide: true,
        encoding: 'utf8',
        env: {
          ...process.env,
          FERST_DESKTOP_DIR: opts.desktopDir ? String(opts.desktopDir) : '',
          FERST_LNK_NAME: fileName,
          FERST_TARGET: targetPath,
          FERST_ARGS: String(opts.args || ''),
          FERST_WORKDIR: String(opts.workingDir || ''),
          FERST_DESC: String(opts.description || ''),
          FERST_ICON: String(opts.iconPath || ''),
        },
      },
      (err, stdout, stderr) => {
        if (err) {
          resolve({ ok: false, error: (String(stderr || '').trim() || err.message || 'Ошибка PowerShell').slice(0, 500) });
          return;
        }
        const lines = String(stdout || '').trim().split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        let json = null;
        for (let i = lines.length - 1; i >= 0; i--) {
          if (!lines[i].startsWith('{')) continue;
          try { json = JSON.parse(lines[i]); break; } catch { /* следующий */ }
        }
        resolve(json || { ok: false, error: (String(stderr || stdout || '').trim() || 'Нет ответа от PowerShell').slice(0, 500) });
      },
    );
  });
}

module.exports = { createDesktopShortcut, sanitizeShortcutName };
