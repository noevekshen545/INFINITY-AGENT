#!/usr/bin/env bash
# Установка/обновление готового Arch-пакета infinity-agent (INFINITY-AGENT).
set -euo pipefail
cd "$(dirname "$0")"
PKG="$(ls -1t infinity-agent-*.pkg.tar.zst 2>/dev/null | head -n 1 || true)"
if [ -z "${PKG:-}" ]; then
  echo "Пакет infinity-agent-*.pkg.tar.zst не найден рядом со скриптом. Сначала: ./build-arch.sh" >&2
  exit 1
fi
SUDO=""
if [ "$(id -u)" != "0" ]; then
  if command -v sudo >/dev/null 2>&1; then SUDO="sudo"; else
    echo "Нужны права root (запустите от root или установите sudo)." >&2
    exit 1
  fi
fi
echo "[arch] установка $PKG"
$SUDO pacman -U --noconfirm "$PKG"
echo "[arch] готово. Запуск: infinity-agent (или через меню приложений INFINITY-AGENT)."
echo "[arch] данные пользователя: ~/.config/INFINITY-AGENT/ (старые данные ~/.config/FerstAgent/ подхватываются автоматически и сохраняются)."
