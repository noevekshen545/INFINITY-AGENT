#!/usr/bin/env bash
# Запуск установленного INFINITY-AGENT (/opt/infinity-agent) из системы.
set -euo pipefail

APP_DIR="/opt/infinity-agent"
BIN="$APP_DIR/infinity-agent"
if [ ! -x "$BIN" ]; then
  echo "INFINITY-AGENT не установлен в $APP_DIR" >&2
  exit 1
fi

export APPDIR="$APP_DIR"
export PATH="$APP_DIR:$APP_DIR/usr/sbin${PATH:+:$PATH}"
export XDG_DATA_DIRS="$APP_DIR/usr/share${XDG_DATA_DIRS:+:$XDG_DATA_DIRS}:/usr/share/gnome:/usr/local/share/:/usr/share/"
export LD_LIBRARY_PATH="$APP_DIR/usr/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
export GSETTINGS_SCHEMA_DIR="$APP_DIR/usr/share/glib-2.0/schemas${GSETTINGS_SCHEMA_DIR:+:$GSETTINGS_SCHEMA_DIR}"
if [ -z "${XDG_SESSION_TYPE:-}" ]; then
  if [ -n "${WAYLAND_DISPLAY:-}" ]; then export XDG_SESSION_TYPE="wayland"; else export XDG_SESSION_TYPE="x11"; fi
fi

EXTRA=()
HAS_NO_SANDBOX=0
for arg in "$@"; do
  if [ "$arg" = "--no-sandbox" ]; then HAS_NO_SANDBOX=1; break; fi
done
if [ "$HAS_NO_SANDBOX" -eq 0 ]; then
  if [ "$(id -u)" = "0" ] || [ "${FERST_NO_SANDBOX:-}" = "1" ]; then
    EXTRA+=("--no-sandbox")
  elif [ ! -u "$APP_DIR/chrome-sandbox" ] && command -v unshare >/dev/null 2>&1 && ! unshare -Ur true 2>/dev/null; then
    EXTRA+=("--no-sandbox")
  fi
fi
if [ -n "${FERST_ELECTRON_FLAGS:-}" ]; then
  # shellcheck disable=SC2206
  USER_FLAGS=(${FERST_ELECTRON_FLAGS})
  EXTRA+=("${USER_FLAGS[@]}")
fi

exec "$BIN" "${EXTRA[@]}" "$@"
