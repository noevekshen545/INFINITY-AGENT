@echo off
setlocal
cd /d "%~dp0"
title INFINITY-AGENT

rem Usage: start.bat (Electron dock), start.bat web (web UI), start.bat server (server only)
if /i "%~1"=="server" (
  node server.js
  exit /b %errorlevel%
)

where node >nul 2>nul
if errorlevel 1 (
  echo [INFINITY-AGENT] Node.js not found. Install Node.js 18+ and try again.
  pause
  exit /b 1
)

if /i "%~1"=="web" goto :web

if exist "node_modules\electron\dist\electron.exe" (
  echo Starting INFINITY-AGENT...
  start "" "node_modules\electron\dist\electron.exe" "electron\main.js"
  exit /b 0
)

echo Electron is not installed - starting web version in your browser.
echo For the dock panel run: npm install
:web
start "INFINITY-AGENT Server" cmd /k "node server.js"
ping -n 3 127.0.0.1 >nul
start "" "http://localhost:3000"
exit /b 0
