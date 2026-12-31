#!/usr/bin/env bash
# INFINITY-AGENT для Linux — запуск из исходников (Zero-dependency Node + Electron).
#
#   ./start.sh          — Electron dock-панель (в трее, Alt+Z / Ctrl+Shift+Space)
#   ./start.sh web      — веб-версия: сервер + http://localhost:3000
#   ./start.sh server   — только сервер (без Electron)
#   ./start.sh help     — справка
#
# Переменные окружения: PORT (по умолчанию 3000), HOST (127.0.0.1), FERST_NO_SANDBOX=1,
# FERST_ELECTRON_FLAGS="--disable-gpu ..." — дополнительные флаги Electron.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
cd "$SCRIPT_DIR"

MODE="${1:-dock}"
case "$MODE" in
  -h|--help|help)
    sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'
    exit 0
    ;;
esac

if ! command -v node >/dev/null 2>&1; then
  echo "[INFINITY-AGENT] Node.js не найден. Установи Node.js 18+ (например: sudo apt install nodejs npm или через nvm)." >&2
  exit 1
fi
NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]" 2>/dev/null || echo 0)"
if [ "${NODE_MAJOR:-0}" -lt 18 ]; then
  echo "[INFINITY-AGENT] Нужен Node.js 18+, сейчас $(node -v). Обнови Node.js." >&2
  exit 1
fi

if [ "$MODE" = "web" ] || [ "$MODE" = "server" ]; then
  echo "[INFINITY-AGENT] Сервер запускается: http://localhost:${PORT:-3000}  (Ctrl+C — остановить)"
  exec node server.js
fi

if [ "$MODE" != "dock" ]; then
  echo "[INFINITY-AGENT] Неизвестный режим: $MODE. Используй: dock (по умолчанию), web, server." >&2
  exit 1
fi

if [ -z "${DISPLAY:-}" ] && [ -z "${WAYLAND_DISPLAY:-}" ]; then
  echo "[INFINITY-AGENT] Нет графической сессии (DISPLAY/WAYLAND_DISPLAY не заданы) — запускай из терминала в X11/Wayland или используй ./start.sh web." >&2
  echo "[INFINITY-AGENT] Запускаю веб-версию на http://localhost:${PORT:-3000} ..."
  exec node server.js
fi

# Уже запущено? (не запускаем второй экземпляр)
if command -v pgrep >/dev/null 2>&1; then
  if pgrep -f "[e]lectron.*electron/main\.js" >/dev/null 2>&1; then
    echo "INFINITY-AGENT уже запущен. Alt+Z / Ctrl+Shift+Space — показать/скрыть панель, иконка в трее — меню."
    exit 0
  fi
fi

ELECTRON_BIN=""
for cand in "node_modules/electron/dist/electron" "node_modules/electron/dist/electron.exe"; do
  if [ -x "$cand" ]; then ELECTRON_BIN="$cand"; break; fi
done

if [ -z "$ELECTRON_BIN" ]; then
  echo "[INFINITY-AGENT] Electron не установлен (нет node_modules/electron/dist/electron)."
  echo "Установи зависимости: ./install.sh (или npm install), затем снова ./start.sh."
  echo "Пока запускаю веб-версию: http://localhost:${PORT:-3000}"
  exec node server.js
fi

ELECTRON_ARGS=()
# Electron требует setuid chrome-sandbox (root:root 4755) либо --no-sandbox.
# После обычного npm install chrome-sandbox часто без setuid — запускаем с --no-sandbox,
# чтобы приложение работало «из коробки» (для максимальной изоляции можно настроить sandbox вручную).
SANDBOX_OK=0
if [ -u "node_modules/electron/dist/chrome-sandbox" ]; then SANDBOX_OK=1; fi
if [ "$(id -u)" = "0" ] || [ "${FERST_NO_SANDBOX:-}" = "1" ] || [ "$SANDBOX_OK" = "0" ]; then
  ELECTRON_ARGS+=(--no-sandbox)
  export FERST_NO_SANDBOX=1
fi
if [ -n "${FERST_ELECTRON_FLAGS:-}" ]; then
  # shellcheck disable=SC2206
  EXTRA_FLAGS=(${FERST_ELECTRON_FLAGS})
  ELECTRON_ARGS+=("${EXTRA_FLAGS[@]}")
fi
if [ -z "${XDG_SESSION_TYPE:-}" ]; then
  if [ -n "${WAYLAND_DISPLAY:-}" ]; then export XDG_SESSION_TYPE=wayland; else export XDG_SESSION_TYPE=x11; fi
fi

echo "[INFINITY-AGENT] Запуск Electron dock-панели (Linux)."
echo "  Alt+Z или Ctrl+Shift+Space — показать/скрыть панель · иконка в трее — меню · правый клик — закрыть."
if [ -n "${WAYLAND_DISPLAY:-}" ] && [ "${XDG_SESSION_TYPE:-}" = "wayland" ]; then
  echo "  Обнаружен Wayland: управление окнами/мышью через xdotool работает только для X11/XWayland-окон; для полного набора PC-инструментов используй сессию Xorg."
fi
exec "$ELECTRON_BIN" "${ELECTRON_ARGS[@]}" "$SCRIPT_DIR/electron/main.js"
