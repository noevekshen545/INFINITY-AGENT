param([Parameter(Mandatory=$true)][string]$Payload)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::InputEncoding = [System.Text.Encoding]::UTF8

try {
  $json = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Payload))
  $req = $json | ConvertFrom-Json
  $action = [string]$req.action

  Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Threading;
public static class PcNative {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  public static void InitDpi() {
    try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { try { SetProcessDPIAware(); } catch { } }
  }
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, int dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, System.Text.StringBuilder text, int count);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, System.Text.StringBuilder lpClassName, int nMaxCount);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr hWnd, int X, int Y, int nWidth, int nHeight, bool bRepaint);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool SwitchToThisWindow(IntPtr hWnd, bool fAltTab);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);
  public static bool ForceForeground(IntPtr h) {
    try {
      if (IsIconic(h)) { ShowWindow(h, 9); Thread.Sleep(70); }
      IntPtr fg = GetForegroundWindow();
      if (fg == h) return true;
      uint fgPid; uint fgTid = GetWindowThreadProcessId(fg, out fgPid);
      uint tPid; uint tTid = GetWindowThreadProcessId(h, out tPid);
      uint curTid = GetCurrentThreadId();
      bool a1 = false, a2 = false;
      if (fgTid != curTid) a1 = AttachThreadInput(curTid, fgTid, true);
      if (tTid != curTid) a2 = AttachThreadInput(curTid, tTid, true);
      bool ok = SetForegroundWindow(h);
      if (!ok) {
        // короткое нажатие Alt снимает блокировку SetForegroundWindow
        keybd_event(0x12, 0, 0, UIntPtr.Zero);
        Thread.Sleep(15);
        keybd_event(0x12, 0, 2, UIntPtr.Zero);
        ok = SetForegroundWindow(h);
      }
      if (a1) AttachThreadInput(curTid, fgTid, false);
      if (a2) AttachThreadInput(curTid, tTid, false);
      Thread.Sleep(90);
      return ok && GetForegroundWindow() == h;
    } catch { return false; }
  }
  [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint uCode, uint uMapType);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] public struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public INPUTUNION U; }
  [DllImport("user32.dll", SetLastError=true)] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
  public static void SendUnicode(string text, int delayMs) {
    foreach (char ch in text) {
      if (ch == '\r') continue;
      if (ch == '\n' || ch == '\t') {
        ushort vk = ch == '\n' ? (ushort)0x0D : (ushort)0x09;
        INPUT[] k = new INPUT[2];
        k[0].type = 1; k[0].U.ki.wVk = vk; k[0].U.ki.wScan = 0; k[0].U.ki.dwFlags = 0;
        k[1].type = 1; k[1].U.ki.wVk = vk; k[1].U.ki.wScan = 0; k[1].U.ki.dwFlags = 2;
        SendInput(2, k, Marshal.SizeOf(typeof(INPUT)));
      } else {
        INPUT[] a = new INPUT[2];
        a[0].type = 1; a[0].U.ki.wVk = 0; a[0].U.ki.wScan = (ushort)ch; a[0].U.ki.dwFlags = 4;
        a[1].type = 1; a[1].U.ki.wVk = 0; a[1].U.ki.wScan = (ushort)ch; a[1].U.ki.dwFlags = 6;
        SendInput(2, a, Marshal.SizeOf(typeof(INPUT)));
      }
      if (delayMs > 0) Thread.Sleep(delayMs);
    }
  }
  public static void KeyEvent(ushort vk, bool down, bool ext) {
    uint flags = (down ? 0u : 2u) | (ext ? 1u : 0u);
    byte scan = (byte)MapVirtualKey(vk, 0);
    keybd_event((byte)vk, scan, flags, UIntPtr.Zero);
  }
}
"@
  [PcNative]::InitDpi() | Out-Null

  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing

  function Get-WindowInfo([IntPtr]$h) {
    if ($h -eq [IntPtr]::Zero -or -not [PcNative]::IsWindow($h)) { return $null }
    $len = [PcNative]::GetWindowTextLength($h)
    $sb = New-Object System.Text.StringBuilder ([Math]::Max(256, $len + 2))
    [void][PcNative]::GetWindowText($h, $sb, $sb.Capacity)
    $cls = New-Object System.Text.StringBuilder 256
    [void][PcNative]::GetClassName($h, $cls, 256)
    $rect = New-Object PcNative+RECT
    [void][PcNative]::GetWindowRect($h, [ref]$rect)
    $procId = [uint32]0
    [void][PcNative]::GetWindowThreadProcessId($h, [ref]$procId)
    $pname = ''
    try { $pname = (Get-Process -Id ([int]$procId) -ErrorAction Stop).ProcessName } catch { }
    return [ordered]@{
      hwnd = $h.ToInt64().ToString()
      title = $sb.ToString()
      process = $pname
      pid = [int]$procId
      className = $cls.ToString()
      x = [int]$rect.Left
      y = [int]$rect.Top
      width = [int]($rect.Right - $rect.Left)
      height = [int]($rect.Bottom - $rect.Top)
      minimized = [bool][PcNative]::IsIconic($h)
      maximized = [bool][PcNative]::IsZoomed($h)
    }
  }

  function Get-ActiveInfo {
    return Get-WindowInfo ([PcNative]::GetForegroundWindow())
  }

  function Get-VisibleWindows {
    $list = New-Object System.Collections.ArrayList
    $fg = [PcNative]::GetForegroundWindow()
    $procCache = @{}
    $cb = [PcNative+EnumWindowsProc]{
      param($hWnd, $lParam)
      try {
        if (-not [PcNative]::IsWindowVisible($hWnd)) { return $true }
        $cls = New-Object System.Text.StringBuilder 256
        [void][PcNative]::GetClassName($hWnd, $cls, 256)
        $cn = $cls.ToString()
        if ($cn -in @('Progman', 'WorkerW', 'Shell_TrayWnd', 'Shell_SecondaryTrayWnd')) { return $true }
        $len = [PcNative]::GetWindowTextLength($hWnd)
        if ($len -le 0) { return $true }
        $sb = New-Object System.Text.StringBuilder ($len + 2)
        [void][PcNative]::GetWindowText($hWnd, $sb, $sb.Capacity)
        $title = $sb.ToString().Trim()
        if (-not $title) { return $true }
        $rect = New-Object PcNative+RECT
        [void][PcNative]::GetWindowRect($hWnd, [ref]$rect)
        $w = [int]($rect.Right - $rect.Left)
        $h = [int]($rect.Bottom - $rect.Top)
        if ($w -lt 40 -or $h -lt 30) { return $true }
        $procId = [uint32]0
        [void][PcNative]::GetWindowThreadProcessId($hWnd, [ref]$procId)
        $pname = ''
        $k = [string][int]$procId
        if ($procCache.ContainsKey($k)) { $pname = $procCache[$k] }
        else {
          try { $pname = (Get-Process -Id ([int]$procId) -ErrorAction Stop).ProcessName } catch { }
          $procCache[$k] = $pname
        }
        [void]$list.Add([ordered]@{
          hwnd = $hWnd.ToInt64().ToString()
          title = $title
          process = $pname
          pid = [int]$procId
          className = $cn
          x = [int]$rect.Left
          y = [int]$rect.Top
          width = $w
          height = $h
          minimized = [bool][PcNative]::IsIconic($hWnd)
          maximized = [bool][PcNative]::IsZoomed($hWnd)
          active = ($hWnd -eq $fg)
        })
      } catch { }
      return $true
    }
    [void][PcNative]::EnumWindows($cb, [IntPtr]::Zero)
    return $list
  }

  function Resolve-Window([string]$spec) {
    if ([string]::IsNullOrWhiteSpace($spec) -or $spec -eq 'active') {
      return Get-WindowInfo ([PcNative]::GetForegroundWindow())
    }
    $s = $spec.Trim()
    $h = [IntPtr]::Zero
    if ($s -match '^0x[0-9a-fA-F]+$') { $h = [IntPtr][int64][Convert]::ToInt64($s.Substring(2), 16) }
    elseif ($s -match '^\d+$') { $h = [IntPtr][int64]$s }
    if ($h -ne [IntPtr]::Zero) {
      $info = Get-WindowInfo $h
      if ($info) { return $info }
      throw "Окно с hwnd $s не найдено"
    }
    $all = Get-VisibleWindows
    $needle = $s.ToLowerInvariant()
    $found = $null
    foreach ($w in $all) {
      if ($w.title.ToLowerInvariant().Contains($needle)) { $found = $w; if ($w.active) { break } }
    }
    if (-not $found) { throw "Окно не найдено по запросу: $s" }
    return Get-WindowInfo ([IntPtr][int64]$found.hwnd)
  }

  function Get-MonitorsInfo {
    $arr = @()
    $i = 0
    foreach ($s in [System.Windows.Forms.Screen]::AllScreens) {
      $i++
      $b = $s.Bounds
      $arr += [ordered]@{
        index = $i
        primary = [bool]$s.Primary
        device = $s.DeviceName
        x = [int]$b.X; y = [int]$b.Y; width = [int]$b.Width; height = [int]$b.Height
      }
    }
    return $arr
  }

  function Get-CursorInfo {
    $pt = New-Object PcNative+POINT
    [void][PcNative]::GetCursorPos([ref]$pt)
    return [ordered]@{ x = [int]$pt.X; y = [int]$pt.Y }
  }

  function Get-OcrText([string]$imgPath, [int]$originX, [int]$originY) {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime -ErrorAction SilentlyContinue
    $null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
    $null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType=WindowsRuntime]
    $null = [Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime]
    $null = [Windows.Globalization.Language, Windows.Foundation, ContentType=WindowsRuntime]
    $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]
    $script:awaitGeneric = $asTaskGeneric
    function Await-Op($op, $type) {
      $m = $script:awaitGeneric.MakeGenericMethod($type)
      $t = $m.Invoke($null, @($op))
      $t.Wait(-1) | Out-Null
      return $t.Result
    }

    # Windows OCR ограничивает размер изображения — уменьшаем большие скриншоты
    $orig = [System.Drawing.Image]::FromFile($imgPath)
    $ow = $orig.Width; $oh = $orig.Height
    $scale = 1.0
    $ocrPath = $imgPath
    $tmpPath = $null
    $maxDim = 2200
    if ($ow -gt $maxDim -or $oh -gt $maxDim) {
      $scale = [Math]::Min($maxDim / [double]$ow, $maxDim / [double]$oh)
      $nw = [Math]::Max(1, [int][Math]::Round($ow * $scale))
      $nh = [Math]::Max(1, [int][Math]::Round($oh * $scale))
      $bmp2 = New-Object System.Drawing.Bitmap($nw, $nh)
      $g2 = [System.Drawing.Graphics]::FromImage($bmp2)
      $g2.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $g2.DrawImage($orig, 0, 0, $nw, $nh)
      $g2.Dispose()
      $tmpPath = Join-Path ([System.IO.Path]::GetTempPath()) ('pc-ocr-' + [guid]::NewGuid().ToString('N') + '.png')
      $bmp2.Save($tmpPath, [System.Drawing.Imaging.ImageFormat]::Png)
      $bmp2.Dispose()
      $ocrPath = $tmpPath
    }
    $orig.Dispose()

    try {
      $file = Await-Op ([Windows.Storage.StorageFile]::GetFileFromPathAsync($ocrPath)) ([Windows.Storage.StorageFile])
      $stream = Await-Op ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
      $decoder = Await-Op ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
      $sbmp = Await-Op ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
      $langs = [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages
      $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
      if (-not $engine) {
        foreach ($l in $langs) {
          $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($l)
          if ($engine) { break }
        }
      }
      if (-not $engine) { return [ordered]@{ ok = $false; error = 'OCR-движок Windows недоступен (нет языковых пакетов OCR)'; lines = @(); text = '' } }
      $res = Await-Op ($engine.RecognizeAsync($sbmp)) ([Windows.Media.Ocr.OcrResult])
      $lines = @()
      $textParts = @()
      foreach ($ln in $res.Lines) {
        $txt = [string]$ln.Text
        if (-not $txt -or -not $txt.Trim()) { continue }
        $minX = 999999.0; $minY = 999999.0; $maxX = -999999.0; $maxY = -999999.0
        foreach ($w in $ln.Words) {
          $r = $w.BoundingRect
          if ($r.X -lt $minX) { $minX = $r.X }
          if ($r.Y -lt $minY) { $minY = $r.Y }
          if (($r.X + $r.Width) -gt $maxX) { $maxX = $r.X + $r.Width }
          if (($r.Y + $r.Height) -gt $maxY) { $maxY = $r.Y + $r.Height }
        }
        if ($maxX -lt $minX) { continue }
        $factor = if ($scale -gt 0) { 1.0 / $scale } else { 1.0 }
        $lx = [int][Math]::Round($minX * $factor)
        $ly = [int][Math]::Round($minY * $factor)
        $lw = [int][Math]::Round(($maxX - $minX) * $factor)
        $lh = [int][Math]::Round(($maxY - $minY) * $factor)
        $cx = [int]($originX + $lx + $lw / 2)
        $cy = [int]($originY + $ly + $lh / 2)
        $lines += [ordered]@{ text = $txt; x = $originX + $lx; y = $originY + $ly; w = $lw; h = $lh; cx = $cx; cy = $cy }
        $textParts += $txt
      }
      return [ordered]@{ ok = $true; text = ($textParts -join "`n"); lines = $lines; languages = @($langs | ForEach-Object { $_.LanguageTag }) }
    } finally {
      if ($tmpPath) { try { Remove-Item $tmpPath -Force -ErrorAction SilentlyContinue } catch { } }
    }
  }

  $result = $null

  if ($action -eq 'info') {
    $monitors = Get-MonitorsInfo
    $vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
    $wins = Get-VisibleWindows
    $result = [ordered]@{
      ok = $true
      monitors = $monitors
      virtualScreen = [ordered]@{ x = [int]$vs.X; y = [int]$vs.Y; width = [int]$vs.Width; height = [int]$vs.Height }
      cursor = Get-CursorInfo
      activeWindow = Get-ActiveInfo
      windowsCount = @($wins).Count
    }
  }
  elseif ($action -eq 'windows') {
    $wins = Get-VisibleWindows
    $filter = [string]$req.filter
    if ($filter) {
      $f = $filter.ToLowerInvariant()
      $wins = @($wins | Where-Object { $_.title.ToLowerInvariant().Contains($f) -or $_.process.ToLowerInvariant().Contains($f) })
    }
    $max = 60
    if ($req.limit) { $max = [Math]::Min([Math]::Max([int]$req.limit, 1), 100) }
    $list = @($wins | Select-Object -First $max)
    $result = [ordered]@{ ok = $true; windows = $list; count = @($wins).Count }
  }
  elseif ($action -eq 'screenshot') {
    $scope = [string]$req.scope
    if (-not $scope) { $scope = 'all' }
    $vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
    $bounds = $null
    $scopeTitle = ''
    $winTarget = $null
    if ($scope -eq 'active_window') {
      $h = [PcNative]::GetForegroundWindow()
      $win = Get-WindowInfo $h
      if ($win -and $win.width -gt 20 -and $win.height -gt 20) { $winTarget = $win; $bounds = @{ x = $win.x; y = $win.y; width = $win.width; height = $win.height }; $scopeTitle = $win.title }
    } elseif ($scope -eq 'window') {
      $win = Resolve-Window ([string]$req.window)
      if ($win -and $win.width -gt 20 -and $win.height -gt 20) { $winTarget = $win; $bounds = @{ x = $win.x; y = $win.y; width = $win.width; height = $win.height }; $scopeTitle = $win.title }
    } elseif ($scope -eq 'primary') {
      $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
      $bounds = @{ x = $b.X; y = $b.Y; width = $b.Width; height = $b.Height }
    } elseif ($scope -eq 'monitor') {
      $idx = [int]($req.monitor)
      if ($idx -lt 1) { $idx = 1 }
      $screens = @([System.Windows.Forms.Screen]::AllScreens)
      if ($idx -gt $screens.Count) { $idx = 1 }
      $b = $screens[$idx - 1].Bounds
      $bounds = @{ x = $b.X; y = $b.Y; width = $b.Width; height = $b.Height }
    } else {
      $scope = 'all'
      $bounds = @{ x = $vs.X; y = $vs.Y; width = $vs.Width; height = $vs.Height }
    }
    if (-not $bounds) {
      $bounds = @{ x = $vs.X; y = $vs.Y; width = $vs.Width; height = $vs.Height }
      $scope = 'all'
    }
    $bw = [int]$bounds.width; $bh = [int]$bounds.height
    if ($bw -lt 1 -or $bh -lt 1) { throw 'Не удалось определить область экрана для скриншота' }
    $outPath = [string]$req.path
    if (-not $outPath) { throw 'Не передан путь для сохранения скриншота' }
    $dir = [System.IO.Path]::GetDirectoryName($outPath)
    if ($dir -and -not [System.IO.Directory]::Exists($dir)) { [void][System.IO.Directory]::CreateDirectory($dir) }
    $bmp = New-Object System.Drawing.Bitmap($bw, $bh)
    $captured = $false
    if ($winTarget) {
      # пробуем захватить окно напрямую (PrintWindow), но проверяем, что картинка не пустая
      $g = [System.Drawing.Graphics]::FromImage($bmp)
      try {
        $hdc = $g.GetHdc()
        try { $captured = [PcNative]::PrintWindow([IntPtr][int64]$winTarget.hwnd, $hdc, 2) } finally { $g.ReleaseHdc($hdc) }
      } catch { $captured = $false } finally { $g.Dispose() }
      if ($captured) {
        try {
          $blank = $true
          $c0 = $bmp.GetPixel(0, 0).ToArgb()
          $sx = [Math]::Max(1, [int]($bw / 12)); $sy = [Math]::Max(1, [int]($bh / 12))
          for ($py = 0; $py -lt $bh -and $blank; $py += $sy) {
            for ($px = 0; $px -lt $bw; $px += $sx) {
              if ($bmp.GetPixel($px, $py).ToArgb() -ne $c0) { $blank = $false; break }
            }
          }
          if ($blank) { $captured = $false }
        } catch { $captured = $false }
      }
    }
    if (-not $captured) {
      $g = [System.Drawing.Graphics]::FromImage($bmp)
      try {
        $g.CopyFromScreen([int]$bounds.x, [int]$bounds.y, 0, 0, (New-Object System.Drawing.Size($bw, $bh)))
      } finally {
        $g.Dispose()
      }
    }
    $bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
    $fileSize = (Get-Item $outPath).Length
    $active = Get-ActiveInfo
    $cursor = Get-CursorInfo
    $ocrRes = $null
    $wantOcr = $true
    if ($null -ne $req.ocr) { $wantOcr = [bool]$req.ocr }
    if ($wantOcr) {
      try { $ocrRes = Get-OcrText $outPath ([int]$bounds.x) ([int]$bounds.y) }
      catch {
        $emsg = $_.Exception.Message
        $ie = $_.Exception.InnerException
        while ($ie) { if ($ie.Message) { $emsg += ' | ' + $ie.Message }; $ie = $ie.InnerException }
        $ocrRes = [ordered]@{ ok = $false; error = $emsg; lines = @(); text = '' }
      }
    }
    $result = [ordered]@{
      ok = $true
      path = $outPath
      bytes = $fileSize
      width = $bw
      height = $bh
      originX = [int]$bounds.x
      originY = [int]$bounds.y
      scope = $scope
      windowTitle = $scopeTitle
      activeWindow = $active
      cursor = $cursor
      ocr = $ocrRes
    }
  }
  elseif ($action -eq 'mouse') {
    $act = [string]$req.action2
    if (-not $act) { $act = [string]$req.subaction }
    $pt = Get-CursorInfo
    $x = if ($null -ne $req.x) { [int]$req.x } else { $pt.x }
    $y = if ($null -ne $req.y) { [int]$req.y } else { $pt.y }
    $btn = [string]$req.button
    if (-not $btn) { $btn = 'left' }
    $downFlag = 0x0002; $upFlag = 0x0004
    if ($btn -eq 'right') { $downFlag = 0x0008; $upFlag = 0x0010 }
    elseif ($btn -eq 'middle') { $downFlag = 0x0020; $upFlag = 0x0040 }

    function Do-Click([int]$cx, [int]$cy, [int]$df, [int]$uf) {
      [void][PcNative]::SetCursorPos($cx, $cy)
      Start-Sleep -Milliseconds 40
      [PcNative]::mouse_event([uint32]$df, 0, 0, 0, [UIntPtr]::Zero)
      Start-Sleep -Milliseconds 35
      [PcNative]::mouse_event([uint32]$uf, 0, 0, 0, [UIntPtr]::Zero)
    }

    if ($act -eq 'move') {
      if ($null -eq $req.x -or $null -eq $req.y) { throw 'Для move нужны x и y' }
      [void][PcNative]::SetCursorPos($x, $y)
    }
    elseif ($act -eq 'click') {
      Do-Click $x $y $downFlag $upFlag
    }
    elseif ($act -eq 'double_click') {
      Do-Click $x $y 0x0002 0x0004
      Start-Sleep -Milliseconds 70
      Do-Click $x $y 0x0002 0x0004
    }
    elseif ($act -eq 'right_click') {
      Do-Click $x $y 0x0008 0x0010
    }
    elseif ($act -eq 'middle_click') {
      Do-Click $x $y 0x0020 0x0040
    }
    elseif ($act -eq 'down') {
      if ($null -ne $req.x -and $null -ne $req.y) { [void][PcNative]::SetCursorPos($x, $y); Start-Sleep -Milliseconds 30 }
      [PcNative]::mouse_event([uint32]$downFlag, 0, 0, 0, [UIntPtr]::Zero)
    }
    elseif ($act -eq 'up') {
      if ($null -ne $req.x -and $null -ne $req.y) { [void][PcNative]::SetCursorPos($x, $y); Start-Sleep -Milliseconds 30 }
      [PcNative]::mouse_event([uint32]$upFlag, 0, 0, 0, [UIntPtr]::Zero)
    }
    elseif ($act -eq 'drag') {
      if ($null -eq $req.x -or $null -eq $req.y -or $null -eq $req.to_x -or $null -eq $req.to_y) { throw 'Для drag нужны x, y, to_x, to_y' }
      $tx = [int]$req.to_x; $ty = [int]$req.to_y
      $dur = 400
      if ($req.duration) { $dur = [Math]::Min([Math]::Max([int]$req.duration, 80), 5000) }
      $steps = [Math]::Max(8, [Math]::Min(60, [int]($dur / 15)))
      [void][PcNative]::SetCursorPos($x, $y)
      Start-Sleep -Milliseconds 60
      [PcNative]::mouse_event([uint32]$downFlag, 0, 0, 0, [UIntPtr]::Zero)
      try {
        for ($i = 1; $i -le $steps; $i++) {
          $t = $i / [double]$steps
          $nx = [int][Math]::Round($x + ($tx - $x) * $t)
          $ny = [int][Math]::Round($y + ($ty - $y) * $t)
          [void][PcNative]::SetCursorPos($nx, $ny)
          Start-Sleep -Milliseconds ([Math]::Max(5, [int]($dur / $steps)))
        }
      } finally {
        [PcNative]::mouse_event([uint32]$upFlag, 0, 0, 0, [UIntPtr]::Zero)
      }
    }
    elseif ($act -eq 'scroll') {
      if ($null -ne $req.x -and $null -ne $req.y) { [void][PcNative]::SetCursorPos($x, $y); Start-Sleep -Milliseconds 30 }
      $amount = 3
      if ($null -ne $req.amount) { $amount = [int]$req.amount }
      if ($amount -eq 0) { $amount = 3 }
      $amount = [Math]::Min([Math]::Max($amount, -30), 30)
      $dir = if ($amount -gt 0) { 1 } else { -1 }
      $n = [Math]::Abs($amount)
      for ($i = 0; $i -lt $n; $i++) {
        [PcNative]::mouse_event(0x0800, 0, 0, [int](120 * $dir), [UIntPtr]::Zero)
        Start-Sleep -Milliseconds 35
      }
    }
    else { throw "Неизвестное действие мыши: $act (move, click, double_click, right_click, middle_click, down, up, drag, scroll)" }
    $result = [ordered]@{ ok = $true; action = $act; cursor = Get-CursorInfo }
  }
  elseif ($action -eq 'keyboard') {
    $act = [string]$req.action2
    if (-not $act) { $act = [string]$req.subaction }
    $vkMap = @{
      'enter' = 0x0D; 'return' = 0x0D; 'tab' = 0x09; 'esc' = 0x1B; 'escape' = 0x1B; 'space' = 0x20
      'backspace' = 0x08; 'bksp' = 0x08; 'delete' = 0x2E; 'del' = 0x2E; 'insert' = 0x2D; 'ins' = 0x2D
      'home' = 0x24; 'end' = 0x23; 'pgup' = 0x21; 'pageup' = 0x21; 'pgdn' = 0x22; 'pagedown' = 0x22
      'up' = 0x26; 'down' = 0x28; 'left' = 0x25; 'right' = 0x27
      'capslock' = 0x14; 'numlock' = 0x90; 'scrolllock' = 0x91; 'printscreen' = 0x2C; 'prtsc' = 0x2C
      'win' = 0x5B; 'lwin' = 0x5B; 'rwin' = 0x5C; 'apps' = 0x5D; 'pause' = 0x13
      'ctrl' = 0x11; 'control' = 0x11; 'lctrl' = 0xA2; 'rctrl' = 0xA3
      'alt' = 0x12; 'lalt' = 0xA4; 'ralt' = 0xA5; 'shift' = 0x10; 'lshift' = 0xA0; 'rshift' = 0xA1
      'f1' = 0x70; 'f2' = 0x71; 'f3' = 0x72; 'f4' = 0x73; 'f5' = 0x74; 'f6' = 0x75; 'f7' = 0x76; 'f8' = 0x77; 'f9' = 0x78; 'f10' = 0x79; 'f11' = 0x7A; 'f12' = 0x7B
      'minus' = 0xBD; 'equal' = 0xBB; 'comma' = 0xBC; 'period' = 0xBE; 'slash' = 0xBF; 'backslash' = 0xDC; 'semicolon' = 0xBA; 'quote' = 0xDE; 'bracketleft' = 0xDB; 'bracketright' = 0xDD; 'grave' = 0xC0
      'plus' = 0xBB; '=' = 0xBB; '-' = 0xBD; ',' = 0xBC; '.' = 0xBE; '/' = 0xBF; '\\' = 0xDC; ';' = 0xBA; "'" = 0xDE; '[' = 0xDB; ']' = 0xDD; '`' = 0xC0
    }
    function Get-KeyInfo([string]$name) {
      $k = $name.Trim().ToLowerInvariant()
      if (-not $k) { throw 'Пустое имя клавиши' }
      if ($vkMap.ContainsKey($k)) { $vk = [int]$vkMap[$k] }
      elseif ($k.Length -eq 1) {
        $ch = $k[0]
        if ($ch -match '[a-z]') { $vk = [int][char]::ToUpper($ch) }
        elseif ($ch -match '[0-9]') { $vk = 0x30 + [int][char]$ch - 0x30 }
        else { throw "Неизвестная клавиша: $name" }
      }
      else { throw "Неизвестная клавиша: $name" }
      $ext = ($vk -in @(0x21,0x22,0x23,0x24,0x25,0x26,0x27,0x28,0x2D,0x2E,0x5B,0x5C,0x5D,0x90))
      return @{ vk = [uint16]$vk; ext = [bool]$ext; name = $k }
    }
    function Press-Chord($keysSpec) {
      $parts = @()
      if ($keysSpec -is [System.Array]) {
        foreach ($p in $keysSpec) { $parts += [string]$p }
      } else {
        $s = [string]$keysSpec
        if (-not $s) { throw 'Не переданы клавиши' }
        $parts = @($s -split '\+')
      }
      if ($parts.Count -eq 0) { throw 'Не переданы клавиши' }
      $infos = @()
      foreach ($p in $parts) { $infos += Get-KeyInfo $p }
      $mods = @()
      $main = $infos[$infos.Count - 1]
      if ($infos.Count -gt 1) { $mods = $infos[0..($infos.Count - 2)] }
      try {
        foreach ($m in $mods) { [PcNative]::KeyEvent($m.vk, $true, $m.ext); Start-Sleep -Milliseconds 18 }
        Start-Sleep -Milliseconds 25
        [PcNative]::KeyEvent($main.vk, $true, $main.ext)
        Start-Sleep -Milliseconds 35
        [PcNative]::KeyEvent($main.vk, $false, $main.ext)
      } finally {
        for ($i = $mods.Count - 1; $i -ge 0; $i--) { [PcNative]::KeyEvent($mods[$i].vk, $false, $mods[$i].ext); Start-Sleep -Milliseconds 12 }
      }
      return (($infos | ForEach-Object { $_.name }) -join '+')
    }

    if ($act -eq 'type') {
      $text = [string]$req.text
      if (-not $text) { throw 'Для type нужен text' }
      if ($text.Length -gt 6000) { $text = $text.Substring(0, 6000) }
      [PcNative]::SendUnicode($text, 3)
      $result = [ordered]@{ ok = $true; action = 'type'; chars = $text.Length }
    }
    elseif ($act -eq 'press' -or $act -eq 'hotkey') {
      $keysSpec = $req.keys
      if (-not $keysSpec) { $keysSpec = $req.key }
      if ($keysSpec -is [System.Array]) {
        if ($keysSpec.Count -eq 1) { $chord = Press-Chord ([string]$keysSpec[0]) }
        else { $chord = Press-Chord $keysSpec }
      } else {
        $s = [string]$keysSpec
        # "ctrl+c" / одиночная клавиша; можно несколько через пробел ("win+r", "enter enter"? нет — только одна комбинация)
        $chord = Press-Chord $s
      }
      $result = [ordered]@{ ok = $true; action = 'press'; keys = $chord }
    }
    elseif ($act -eq 'down' -or $act -eq 'up') {
      $ki = Get-KeyInfo ([string]$req.key)
      [PcNative]::KeyEvent($ki.vk, ($act -eq 'down'), $ki.ext)
      $result = [ordered]@{ ok = $true; action = $act; key = $ki.name }
    }
    else { throw "Неизвестное действие клавиатуры: $act (type, press, down, up)" }
  }
  elseif ($action -eq 'window') {
    $act = [string]$req.action2
    if (-not $act) { $act = [string]$req.subaction }
    $win = Resolve-Window ([string]$req.window)
    if (-not $win) { throw 'Окно не найдено' }
    $h = [IntPtr][int64]$win.hwnd
    if ($act -eq 'focus' -or $act -eq 'activate') {
      $okFg = [PcNative]::ForceForeground($h)
      if (-not $okFg) {
        # fallback: клик по заголовку окна (реальный ввод — фокус не сбрасывается)
        $cx = [int]($win.x + $win.width / 2)
        $cy = [int]($win.y + 14)
        [void][PcNative]::SetCursorPos($cx, $cy)
        Start-Sleep -Milliseconds 40
        [PcNative]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
        Start-Sleep -Milliseconds 35
        [PcNative]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
        Start-Sleep -Milliseconds 200
      }
      $after = Get-WindowInfo ([PcNative]::GetForegroundWindow())
      $focused = $false
      if ($after) { $focused = ($after.hwnd -eq $win.hwnd -or $after.pid -eq $win.pid) }
      $result = [ordered]@{ ok = $true; action = 'focus'; window = (Get-WindowInfo $h); focused = $focused; activeWindow = $after }
    }
    elseif ($act -eq 'minimize') { [void][PcNative]::ShowWindow($h, 6); Start-Sleep -Milliseconds 120; $result = [ordered]@{ ok = $true; action = $act; window = (Get-WindowInfo $h) } }
    elseif ($act -eq 'maximize') { [void][PcNative]::ShowWindow($h, 3); Start-Sleep -Milliseconds 120; $result = [ordered]@{ ok = $true; action = $act; window = (Get-WindowInfo $h) } }
    elseif ($act -eq 'restore') { [void][PcNative]::ShowWindow($h, 9); Start-Sleep -Milliseconds 120; $result = [ordered]@{ ok = $true; action = $act; window = (Get-WindowInfo $h) } }
    elseif ($act -eq 'close') { [void][PcNative]::PostMessage($h, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero); Start-Sleep -Milliseconds 200; $result = [ordered]@{ ok = $true; action = 'close'; hwnd = $win.hwnd; title = $win.title; sent = $true } }
    elseif ($act -eq 'move' -or $act -eq 'resize') {
      if ([PcNative]::IsIconic($h)) { [void][PcNative]::ShowWindow($h, 9); Start-Sleep -Milliseconds 100 }
      $nx = if ($null -ne $req.x) { [int]$req.x } else { [int]$win.x }
      $ny = if ($null -ne $req.y) { [int]$req.y } else { [int]$win.y }
      $nw = if ($null -ne $req.width) { [int]$req.width } else { [int]$win.width }
      $nh = if ($null -ne $req.height) { [int]$req.height } else { [int]$win.height }
      if ($nw -lt 100 -or $nh -lt 60) { throw 'Слишком маленький размер окна' }
      [void][PcNative]::MoveWindow($h, $nx, $ny, $nw, $nh, $true)
      Start-Sleep -Milliseconds 150
      $result = [ordered]@{ ok = $true; action = 'move'; window = (Get-WindowInfo $h) }
    }
    else { throw "Неизвестное действие окна: $act (focus, minimize, maximize, restore, close, move)" }
  }
  elseif ($action -eq 'launch') {
    $target = [string]$req.target
    if (-not $target) { throw 'Не передан target (программа, файл или URL)' }
    $argList = [string]$req.args
    if ($argList) {
      $p = Start-Process -FilePath $target -ArgumentList $argList -PassThru
    } else {
      $p = Start-Process -FilePath $target -PassThru
    }
    $procId = $null
    if ($p -and $p.Id) { $procId = [int]$p.Id }
    $result = [ordered]@{ ok = $true; target = $target; pid = $procId; started = $true }
  }
  else {
    throw "Неизвестное действие: $action"
  }

  $out = $result | ConvertTo-Json -Depth 12 -Compress
  [Console]::Out.WriteLine($out)
} catch {
  $err = [ordered]@{ ok = $false; error = $_.Exception.Message }
  [Console]::Out.WriteLine(($err | ConvertTo-Json -Compress))
}
