#!/usr/bin/env bash
# Установка Linux-версии INFINITY-AGENT: Node-зависимости (Electron), при желании системные пакеты,
# и ярлык в меню приложений.
#
#   ./install.sh               — npm install + ярлык в ~/.local/share/applications
#   ./install.sh --with-deps   — дополнительно установить системные пакеты (apt/dnf/pacman, нужен sudo)
#
# После установки: ./start.sh (Electron), ./start.sh web (браузер), ./start.sh server.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
cd "$SCRIPT_DIR"

WITH_DEPS=0
for a in "$@"; do
  case "$a" in
    --with-deps) WITH_DEPS=1 ;;
    -h|--help)
      sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
  esac
done

if ! command -v node >/dev/null 2>&1; then
  echo "[INFINITY-AGENT] Node.js не найден. Установи Node.js 18+ (NodeSource/nvm/пакет дистрибутива) и повтори." >&2
  exit 1
fi
NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]" 2>/dev/null || echo 0)"
if [ "${NODE_MAJOR:-0}" -lt 18 ]; then
  echo "[INFINITY-AGENT] Нужен Node.js 18+, сейчас $(node -v)." >&2
  exit 1
fi
if ! command -v npm >/dev/null 2>&1; then
  echo "[INFINITY-AGENT] npm не найден (обычно ставится с Node.js: sudo apt install npm)." >&2
  exit 1
fi

SUDO=""
if [ "${EUID:-$(id -u)}" = "0" ]; then SUDO=""; elif command -v sudo >/dev/null 2>&1; then SUDO="sudo"; else SUDO=""; fi

apt_pick() {
  for p in "$@"; do
    if apt-cache show "$p" >/dev/null 2>&1; then printf '%s' "$p"; return 0; fi
  done
  printf '%s' "$1"
}

install_deps_apt() {
  echo "[INFINITY-AGENT] Установка системных пакетов (apt)..."
  $SUDO apt-get update -y || true
  local core=(git python3 python3-pip curl ca-certificates xdotool wmctrl x11-utils x11-xserver-utils imagemagick scrot tesseract-ocr libnotify-bin xclip xdg-utils)
  local extra=(xdotool wmctrl x11-utils x11-xserver-utils imagemagick scrot tesseract-ocr tesseract-ocr-rus libnotify-bin xclip wl-clipboard grim wtype xdg-utils)
  local libs=(libnss3 libdrm2 libgbm1 libgtk-3-0 libxcomposite1 libxdamage1 libxrandr2 libxkbcommon0 libxss1 libxtst6 libxshmfence1 libx11-xcb1 libcups2)
  libs+=("$(apt_pick libatk1.0-0t64 libatk1.0-0)")
  libs+=("$(apt_pick libatk-bridge2.0-0t64 libatk-bridge2.0-0)")
  libs+=("$(apt_pick libasound2t64 libasound2)")
  local all=("${core[@]}" "${libs[@]}")
  $SUDO apt-get install -y "${all[@]}" || {
    echo "[INFINITY-AGENT] Часть пакетов не установилась одним списком — ставлю по одному (необязательные могут быть пропущены)."
    for p in "${core[@]}" "${libs[@]}" "${extra[@]}"; do $SUDO apt-get install -y "$p" || echo "  пропущено: $p"; done
  }
  # Необязательные, но полезные (OCR русский, Wayland): ставим по одному, чтобы отсутствие в репозитории не ломало установку
  for p in "${extra[@]}"; do $SUDO apt-get install -y "$p" >/dev/null 2>&1 || echo "  необязательный пакет не установлен: $p"; done
}
install_deps_dnf() {
  echo "[INFINITY-AGENT] Установка системных пакетов (dnf)..."
  $SUDO dnf install -y git python3 curl xdotool wmctrl xrandr xprop ImageMagick scrot tesseract tesseract-langpack-rus libnotify xclip wl-clipboard grim wtype xdg-utils nss atk at-spi2-atk cups-libs libdrm mesa-libgbm libxkbcommon libXcomposite libXdamage libXrandr libXScrnSaver alsa-lib || true
}
install_deps_pacman() {
  echo "[INFINITY-AGENT] Установка системных пакетов (pacman)..."
  $SUDO pacman -S --needed --noconfirm git python curl xdotool wmctrl xorg-xrandr xorg-xprop imagemagick scrot tesseract tesseract-data-rus libnotify xclip wl-clipboard grim wtype xdg-utils nss atk at-spi2-atk cups libdrm mesa libxkbcommon libxcomposite libxdamage libxrandr libxss alsa-lib || true
}

if [ "$WITH_DEPS" = "1" ]; then
  if command -v apt-get >/dev/null 2>&1; then install_deps_apt
  elif command -v dnf >/dev/null 2>&1; then install_deps_dnf
  elif command -v pacman >/dev/null 2>&1; then install_deps_pacman
  else echo "[INFINITY-AGENT] Менеджер пакетов не распознан — установи зависимости вручную (см. README-LINUX.md)."; fi
else
  echo "[INFINITY-AGENT] Системные пакеты не устанавливались (добавь --with-deps, чтобы поставить автоматически)."
  echo "  Для PC-управления и OCR обычно нужны: xdotool wmctrl x11-utils imagemagick scrot tesseract-ocr tesseract-ocr-rus xclip wl-clipboard libnotify-bin xdg-utils"
fi

echo "[INFINITY-AGENT] npm install (Electron для Linux скачается под эту систему)..."
if [ -f package-lock.json ]; then
  npm install --no-audit --no-fund
else
  npm install --no-audit --no-fund
fi

chmod +x start.sh install.sh 2>/dev/null || true

# Ярлык в меню приложений (при желании — Autostart см. README-LINUX.md)
APPS_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
mkdir -p "$APPS_DIR"
cat > "$APPS_DIR/infinity-agent.desktop" <<EOF
[Desktop Entry]
Type=Application
Version=1.0
Name=INFINITY-AGENT
Comment=AI-агент INFINITY-AGENT (Electron dock-панель)
Exec=$SCRIPT_DIR/start.sh
Path=$SCRIPT_DIR
Icon=$SCRIPT_DIR/data/infinity-agent.png
Terminal=false
Categories=Utility;
StartupNotify=false
EOF
chmod +x "$APPS_DIR/infinity-agent.desktop" 2>/dev/null || true
echo "[INFINITY-AGENT] Ярлык добавлен: $APPS_DIR/infinity-agent.desktop"

echo ""
echo "Готово. Запуск:"
echo "  cd \"$SCRIPT_DIR\" && ./start.sh          # Electron dock-панель (Alt+Z / Ctrl+Shift+Space)"
echo "  ./start.sh web                           # браузер: http://localhost:3000"
echo "  ./start.sh server                        # только сервер"
echo "Первый запуск создаст data/ (настройки, сессии, память). Данные с Windows можно перенести, скопировав папку data (см. README-LINUX.md)."
