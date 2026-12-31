'use strict';
/**
 * Системная информация: system_info (ОС, CPU, RAM, диски, GPU, сеть, батарея).
 * Windows — через PowerShell CIM, другие ОС — базовые данные из node:os.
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

module.exports = [
  {
    name: 'system_info',
    description: 'Показать состояние компьютера: ОС, время работы, процессор (ядра, потоки, загрузка), оперативная память (всего/свободно), диски (свободно/всего), видеокарты, IPv4-адреса, батарея (если есть). Используй для вопросов «сколько места на диске», «какая видеокарта», «сколько памяти», «когда включался ПК» и т. п.',
    parameters: { type: 'object', properties: {}, required: [] },
    async execute() {
      if (process.platform === 'win32') {
        const r = await winQuery();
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
        // если PowerShell не сработал — падаем на общий вариант ниже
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
