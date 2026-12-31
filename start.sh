#!/usr/bin/env bash
# INFINITY-AGENT — быстрый запуск приложения.
#
#   bash start.sh          — запустить Electron dock-панель (сервер поднимется сам)
#   bash start.sh web      — веб-интерфейс: сервер → http://localhost:3000
#   bash start.sh server   — только сервер, без Electron
#
# Работает в Git Bash / MSYS2 (Windows), Linux и macOS.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
cd "$SCRIPT_DIR"

MODE="${1:-dock}"
shift 2>/dev/null || true

if ! command -v node >/dev/null 2>&1; then
  echo "❌ Node.js не найден. Установи Node.js 18+ и повтори." >&2
  exit 1
fi

# Конвертация пути в нативный формат (для Git Bash на Windows)
native_path() {
  if command -v cygpath >/dev/null 2>&1; then cygpath -m "$1"; else printf '%s\n' "$1"; fi
}

if [ "$MODE" = "web" ] || [ "$MODE" = "server" ]; then
  echo "⚡ INFINITY-AGENT: сервер → http://localhost:3000"
  exec node server.js
fi

# Не запускаем второй экземпляр dock-панели
if command -v tasklist >/dev/null 2>&1; then
  if tasklist 2>/dev/null | grep -qi "electron.exe"; then
    echo "INFINITY-AGENT уже запущен (electron.exe). Alt+Z — показать/скрыть панель, трей — меню."
    exit 0
  fi
elif command -v pgrep >/dev/null 2>&1; then
  if pgrep -f "electron/main.js" >/dev/null 2>&1; then
    echo "INFINITY-AGENT уже запущен. Alt+Z — показать/скрыть панель, трей — меню."
    exit 0
  fi
fi

ELECTRON_BIN=""
for cand in "node_modules/electron/dist/electron.exe" "node_modules/electron/dist/electron"; do
  if [ -x "$cand" ]; then ELECTRON_BIN="$cand"; break; fi
done

if [ -z "$ELECTRON_BIN" ]; then
  echo "⚠ Electron не установлен — запускаю веб-версию. Для dock-панели выполни: npm install"
  exec node server.js
fi

echo "🚀 Запускаю INFINITY-AGENT (Electron dock-панель)…"
echo "   Alt+Z — показать/скрыть · трей — меню · правый край окна — растянуть ширину"
exec "$(native_path "$SCRIPT_DIR/$ELECTRON_BIN")" "$(native_path "$SCRIPT_DIR/electron/main.js")"
