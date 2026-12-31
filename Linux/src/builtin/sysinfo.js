'use strict';
/**
 * Системная информация: system_info (ОС, CPU, RAM, диски, GPU, сеть, батарея).
 * Windows — PowerShell CIM; Linux — /proc, /sys, df, lspci; другие ОС — базовые данные из node:os.
 */
const os = require('os');
const { execFile } = require('child_process');

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} Б`;
  if (v < 1048576) return `${(v / 1024).toFixed(1)} КБ`;
  if (v < 1073741824) return `${(v / 1048576).toFixed(1)} МБ`;
  return `${(v / 1073741824).toFixed(1)} ГБ`;
}
function fmtUptime(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d} д ${h} ч ${m} мин`;
  if (h > 0) return `${h} ч ${m} мин`;
  return `${m} мин`;
}

function winQuery() {
  return new Promise((resolve) => {
    const script = `
$ErrorActionPreference='SilentlyContinue'
[Console]::OutputEncoding=[Text.Encoding]::UTF8
$os = Get-CimInstance Win32_OperatingSystem
$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
$disks = @(Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3" | ForEach-Object { @{ drive=$_.DeviceID; size=[int64]$_.Size; free=[int64]$_.FreeSpace } })
$gpus = @(Get-CimInstance Win32_VideoController | ForEach-Object { $_.Name })
$bat = Get-CimInstance Win32_Battery | Select-Object -First 1
$ips = @(Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } | ForEach-Object { $_.IPAddress })
$out = @{
  os = $os.Caption; osVersion = $os.Version; host = $env:COMPUTERNAME; user = $env:USERNAME;
  uptimeSec = [int64]((Get-Date) - $os.LastBootUpTime).TotalSeconds;
  cpuName = $cpu.Name; cpuCores = $cpu.NumberOfCores; cpuLogical = $cpu.NumberOfLogicalProcessors; cpuLoad = $cpu.LoadPercentage;
  totalRam = [int64]$os.TotalVisibleMemorySize * 1024; freeRam = [int64]$os.FreePhysicalMemory * 1024;
  disks = $disks; gpus = $gpus; ips = $ips;
  battery = if ($bat) { @{ percent = $bat.EstimatedChargeRemaining; status = $bat.BatteryStatus } } else { $null }
}
$out | ConvertTo-Json -Depth 5 -Compress
`;
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      timeout: 20000, windowsHide: true, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024,
    }, (err, stdout, stderr) => {
      if (err) { resolve({ ok: false, error: String(stderr || err.message || '').trim().slice(0, 300) }); return; }
      const lines = String(stdout || '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith('{'));
      for (let i = lines.length - 1; i >= 0; i--) {
        try { resolve({ ok: true, data: JSON.parse(lines[i]) }); return; } catch { /* следующая строка */ }
      }
      resolve({ ok: false, error: 'не удалось разобрать ответ PowerShell' });
    });
  });
}

/**
 * Linux: /proc, /sys, os.networkInterfaces и df/lspci (без PowerShell).
 * Возвращает ту же структуру data, что и winQuery — форматирование ниже общее.
 */
function linuxQuery() {
  return new Promise(async (resolve) => {
    const fs = require('fs');
    const path = require('path');
    const read = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } };
    const out = { ok: true, data: {} };
    const d = out.data;
    try {
      let pretty = '';
      for (const line of read('/etc/os-release').split('\n')) {
        const m = line.match(/^PRETTY_NAME=(.*)$/);
        if (m) { pretty = m[1].trim().replace(/^["']|["']$/g, ''); break; }
      }
      d.os = pretty || `${os.type()} ${os.release()}`;
      d.osVersion = os.release();
      d.host = os.hostname();
      try { d.user = os.userInfo().username; } catch { d.user = process.env.USER || ''; }
      d.uptimeSec = Math.round(os.uptime());
      const cpuinfo = read('/proc/cpuinfo');
      const model = (cpuinfo.match(/^model name\s*:\s*(.+)$/m) || [])[1];
      const logical = os.cpus()?.length || (cpuinfo.match(/^processor\s*:/gm) || []).length;
      const coresField = Number((cpuinfo.match(/^cpu cores\s*:\s*(\d+)$/m) || [])[1]) || 0;
      const load = (read('/proc/loadavg').split(/\s+/)[0] || '');
      d.cpuName = model || (os.cpus()?.[0]?.model || '');
      d.cpuCores = coresField || logical;
      d.cpuLogical = logical;
      d.cpuLoad = load && logical ? Math.min(100, Math.round((Number(load) / logical) * 100)) : null;
      const mem = {};
      for (const line of read('/proc/meminfo').split('\n')) {
        const m = line.match(/^(\w+):\s+(\d+)\s+kB/);
        if (m) mem[m[1]] = Number(m[2]) * 1024;
      }
      if (mem.MemTotal) {
        d.totalRam = mem.MemTotal;
        d.freeRam = mem.MemAvailable !== undefined ? mem.MemAvailable : ((mem.MemFree || 0) + (mem.Buffers || 0) + (mem.Cached || 0));
      }
      const ips = [];
      for (const list of Object.values(os.networkInterfaces())) {
        for (const a of list || []) if (a && a.family === 'IPv4' && !a.internal) ips.push(a.address);
      }
      d.ips = [...new Set(ips)];
      // Диски: df -PkT (реальные ФС, без tmpfs/overlay/squashfs)
      const df = await new Promise((res) => execFile('df', ['-PkT'], { timeout: 6000, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout) => res(err ? '' : String(stdout || ''))));
      const pseudo = new Set(['tmpfs', 'devtmpfs', 'devfs', 'squashfs', 'overlay', 'aufs', 'proc', 'sysfs', 'cgroup', 'cgroup2', 'efivarfs', 'ramfs', 'autofs', 'rpc_pipefs', 'tracefs', 'debugfs', 'securityfs', 'pstore', 'bpf', 'configfs', 'fusectl', 'mqueue', 'hugetlbfs', 'binfmt_misc', 'nsfs', 'rootfs', 'fuse.portal']);
      const disks = [];
      const seenMount = new Set();
      for (const line of df.split('\n').slice(1)) {
        if (!line.trim()) continue;
        const p = line.trim().split(/\s+/);
        if (p.length < 7) continue;
        // Filesystem Type 1K-blocks Used Available Capacity Mounted(on...) — точка монтирования может содержать пробелы
        const fsType = p[1];
        const totalK = Number(p[2]), availK = Number(p[4]);
        const mount = p.slice(6).join(' ');
        if (!Number.isFinite(totalK) || totalK <= 0) continue;
        if (pseudo.has(fsType) || fsType.startsWith('fuse.') && fsType !== 'fuse.portal') continue;
        if (mount.startsWith('/run/') || mount.startsWith('/sys/') || mount.startsWith('/proc/') || mount.startsWith('/snap/') || mount === '/dev') continue;
        if (seenMount.has(mount)) continue;
        seenMount.add(mount);
        disks.push({ drive: mount, size: totalK * 1024, free: Math.max(0, availK) * 1024, fstype: fsType });
      }
      if (disks.length) d.disks = disks;
      // Видеокарты: lspci либо sysfs
      const lspci = await new Promise((res) => execFile('lspci', [], { timeout: 5000, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout) => res(err ? '' : String(stdout || ''))));
      const gpus = [];
      for (const line of lspci.split('\n')) {
        if (!/\b(VGA compatible controller|3D controller|Display controller)\b/i.test(line)) continue;
        const name = line.replace(/^[0-9a-fA-F:.]+ /, '').replace(/^(VGA compatible controller|3D controller|Display controller)( \[[^\]]+\])?:\s*/i, '').trim();
        if (name && !gpus.includes(name)) gpus.push(name);
      }
      if (!gpus.length) {
        try {
          for (const card of fs.readdirSync('/sys/class/drm').filter((x) => /^card\d+$/.test(x))) {
            const uevent = read(path.join('/sys/class/drm', card, 'device', 'uevent'));
            const drv = (uevent.match(/^DRIVER=(.+)$/m) || [])[1];
            const pci = read(path.join('/sys/class/drm', card, 'device', 'modalias')).trim();
            const label = [drv, pci].filter(Boolean).join(' ');
            if (label && !gpus.includes(label)) gpus.push(label);
          }
        } catch { /* */ }
      }
      if (gpus.length) d.gpus = gpus;
      // Батарея
      try {
        const ps = fs.readdirSync('/sys/class/power_supply').filter((x) => /^BAT\d*$/.test(x));
        if (ps.length) {
          const dir = path.join('/sys/class/power_supply', ps[0]);
          let percent = Number((read(path.join(dir, 'capacity')).trim()) || NaN);
          if (!Number.isFinite(percent)) {
            const now = Number(read(path.join(dir, 'energy_now')).trim() || read(path.join(dir, 'charge_now')).trim());
            const full = Number(read(path.join(dir, 'energy_full')).trim() || read(path.join(dir, 'charge_full')).trim());
            if (now > 0 && full > 0) percent = Math.round((now / full) * 100);
          }
          const status = read(path.join(dir, 'status')).trim().toLowerCase();
          if (Number.isFinite(percent)) d.battery = { percent: Math.max(0, Math.min(100, Math.round(percent))), status: status === 'discharging' ? 1 : 2 };
        }
      } catch { /* */ }
      resolve(out);
    } catch (e) {
      resolve({ ok: false, error: e.message || String(e) });
    }
  });
}

module.exports = [
  {
    name: 'system_info',
    description: 'Показать состояние компьютера: ОС, время работы, процессор (ядра, потоки, загрузка), оперативная память (всего/свободно), диски (свободно/всего), видеокарты, IPv4-адреса, батарея (если есть). Используй для вопросов «сколько места на диске», «какая видеокарта», «сколько памяти», «когда включался ПК» и т. п.',
    parameters: { type: 'object', properties: {}, required: [] },
    async execute() {
      if (process.platform === 'win32' || process.platform === 'linux') {
        const r = process.platform === 'win32' ? await winQuery() : await linuxQuery();
        if (r.ok && r.data) {
          const d = r.data;
          const lines = [];
          lines.push(`ОС: ${d.os || 'Windows'} ${d.osVersion || ''} · хост: ${d.host || '?'} · пользователь: ${d.user || '?'}`);
          lines.push(`Время работы: ${fmtUptime(d.uptimeSec)}`);
          if (d.cpuName) {
            const cores = d.cpuCores ? `${d.cpuCores} ядер / ${d.cpuLogical || '?'} потоков` : '';
            const load = d.cpuLoad != null && d.cpuLoad !== '' ? ` · загрузка ${d.cpuLoad}%` : '';
            lines.push(`CPU: ${String(d.cpuName).replace(/\s+/g, ' ').trim()}${cores ? ` (${cores}${load})` : load}`);
          }
          if (d.totalRam) {
            const used = Math.max(0, d.totalRam - (d.freeRam || 0));
            const pct = Math.round((used / d.totalRam) * 100);
            lines.push(`RAM: занято ${fmtBytes(used)} из ${fmtBytes(d.totalRam)} (${pct}%), свободно ${fmtBytes(d.freeRam)}`);
          }
          const disks = Array.isArray(d.disks) ? d.disks : (d.disks ? [d.disks] : []);
          if (disks.length) {
            lines.push('Диски: ' + disks.map((x) => {
              const total = Number(x.size) || 0, free = Number(x.free) || 0;
              const pct = total ? Math.round(((total - free) / total) * 100) : 0;
              return `${x.drive} свободно ${fmtBytes(free)} из ${fmtBytes(total)} (занято ${pct}%)`;
            }).join(' · '));
          }
          const gpus = (Array.isArray(d.gpus) ? d.gpus : (d.gpus ? [d.gpus] : [])).filter(Boolean);
          if (gpus.length) lines.push('Видеокарты: ' + gpus.join(' · '));
          const ips = (Array.isArray(d.ips) ? d.ips : (d.ips ? [d.ips] : [])).filter(Boolean);
          if (ips.length) lines.push('IPv4: ' + [...new Set(ips)].join(', '));
          if (d.battery && d.battery.percent != null) {
            const st = Number(d.battery.status);
            const stText = st === 2 ? 'от сети' : (st === 1 ? 'разряжается' : 'заряжается/подключена');
            lines.push(`Батарея: ${d.battery.percent}% (${stText})`);
          }
          return lines.join('\n');
        }
        // если системный запрос не сработал — падаем на общий вариант ниже
      }
      const cpus = os.cpus() || [];
      const total = os.totalmem(), free = os.freemem();
      const lines = [
        `ОС: ${os.type()} ${os.release()} (${os.platform()} ${os.arch()}) · хост: ${os.hostname()} · пользователь: ${os.userInfo().username}`,
        `Время работы: ${fmtUptime(os.uptime())}`,
        `CPU: ${cpus[0] ? cpus[0].model.trim() : '?'} (${cpus.length} потоков)`,
        `RAM: занято ${fmtBytes(total - free)} из ${fmtBytes(total)} (${Math.round(((total - free) / total) * 100)}%), свободно ${fmtBytes(free)}`,
      ];
      return lines.join('\n');
    },
  },
];
