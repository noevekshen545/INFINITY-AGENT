// Плагин unkernel-tools · инструмент unkernel_server · создано агентом INFINITY-AGENT 2026-12-24T17:56:40.118Z
'use strict';
const { execSync, spawn } = require('child_process');
const http = require('http');
const path = require('path');
const OS_DIR = path.resolve(__dirname, '..', '..', 'os');
const PORT = 8082;

function checkPort() {
  return new Promise(resolve => {
    const req = http.get('http://127.0.0.1:' + PORT + '/', res => { res.resume(); resolve(true); });
    req.on('error', () => resolve(false));
    req.setTimeout(2000, () => { req.destroy(); resolve(false); });
  });
}

function findPid() {
  try {
    const out = execSync('netstat -ano | findstr :' + PORT + ' | findstr LISTENING', { encoding: 'utf8' });
    const m = out.trim().split('\n')[0].match(/\s(\d+)\s*$/);
    return m ? m[1] : null;
  } catch (e) { return null; }
}

module.exports = {
  name: 'unkernel_server',
  description: 'Управление сервером Unkernel OS (порт 8082): status|stop|start|restart.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['status', 'stop', 'start', 'restart'], description: 'Действие' }
    },
    required: ['action']
  },
  async execute(args) {
    const action = String(args.action || 'status');
    if (action === 'status') {
      const up = await checkPort();
      const pid = findPid();
      return `Сервер Unkernel OS: ${up ? 'ЗАПУЩЕН' : 'остановлен'}, порт ${PORT}, PID: ${pid || 'нет'}`;
    }
    if (action === 'stop') {
      const pid = findPid();
      if (!pid) return 'Сервер уже остановлен';
      execSync('taskkill /PID ' + pid + ' /F');
      return 'Сервер остановлен (PID ' + pid + ')';
    }
    // start / restart
    const pid = findPid();
    if (pid && action === 'restart') { execSync('taskkill /PID ' + pid + ' /F'); }
    if (pid && action === 'start') return 'Сервер уже запущен (PID ' + pid + ')';
    const child = spawn('node', ['server.cjs'], { cwd: OS_DIR, detached: true, stdio: 'ignore' });
    child.unref();
    await new Promise(r => setTimeout(r, 1200));
    const up = await checkPort();
    return up ? 'Сервер запущен: http://localhost:' + PORT + ' (PID ' + child.pid + ')' : 'Не удалось запустить сервер';
  }
};