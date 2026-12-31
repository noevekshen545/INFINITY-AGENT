#!/usr/bin/env bash
# Сборка Arch-пакета infinity-agent (INFINITY-AGENT) из AppImage (PKGBUILD в этой же папке).
# На Arch Linux: запускать обычным пользователем (makepkg сам использует fakeroot).
# На другой ОС с Docker: сборка идёт в контейнере archlinux:latest.
#
#   ./build-arch.sh
#   FERST_APPIMAGE=/path/INFINITY-AGENT-1.9.0-x86_64.AppImage ./build-arch.sh
set -euo pipefail
cd "$(dirname "$0")"

APPIMAGE_NAME="INFINITY-AGENT-1.9.0-x86_64.AppImage"
if [ ! -f "$APPIMAGE_NAME" ]; then
  SRC="${FERST_APPIMAGE:-../ferstagent-build/appimage/$APPIMAGE_NAME}"
  if [ -f "$SRC" ]; then
    echo "[arch] копирую AppImage: $SRC"
    cp -f "$SRC" "$APPIMAGE_NAME"
  else
    echo "[arch] не найден $APPIMAGE_NAME рядом с PKGBUILD и по пути $SRC" >&2
    echo "[arch] сначала соберите AppImage (npm run build:appimage) или укажите FERST_APPIMAGE=..." >&2
    exit 1
  fi
fi
chmod +x "$APPIMAGE_NAME" 2>/dev/null || true
chmod +x infinity-agent.sh build-arch.sh install-arch.sh 2>/dev/null || true

if command -v makepkg >/dev/null 2>&1 && [ "$(id -u)" != "0" ]; then
  echo "[arch] локальная сборка makepkg (Arch Linux)..."
  makepkg --printsrcinfo > .SRCINFO
  makepkg -f --nodeps --noconfirm
  rm -rf src pkg
  sha256sum infinity-agent-*.pkg.tar.zst > infinity-agent-1.9.0-1-x86_64.pkg.tar.zst.sha256
  echo "[arch] готово:"
  ls -lh infinity-agent-*.pkg.tar.zst infinity-agent-*.pkg.tar.zst.sha256
  exit 0
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "[arch] Нужен Arch Linux с makepkg (не от root) или Docker для контейнера archlinux:latest." >&2
  exit 1
fi

HOST_DIR="$(pwd -W 2>/dev/null || pwd)"
HOST_UID="$(id -u 2>/dev/null || echo 0)"
HOST_GID="$(id -g 2>/dev/null || echo 0)"
echo "[arch] сборка в Docker (archlinux:latest) из $HOST_DIR ..."
docker run --rm -e HOST_UID="$HOST_UID" -e HOST_GID="$HOST_GID" -v "$HOST_DIR:/host:ro" -v "$HOST_DIR:/out" archlinux:latest bash -lc '
  set -euo pipefail
  pacman -Sy --noconfirm --needed fakeroot >/dev/null
  id builder >/dev/null 2>&1 || useradd -m -s /bin/bash builder
  rm -rf /work
  mkdir -p /work
  cp -a /host/. /work/
  rm -f /work/.makepkg-ci.sh /work/.check-ci.sh 2>/dev/null || true
  chown -R builder:builder /work
  runuser -u builder -- bash --noprofile --norc -c "cd /work && makepkg --printsrcinfo > .SRCINFO && makepkg -f --nodeps --noconfirm"
  cp -f /work/infinity-agent-*.pkg.tar.zst /out/
  cp -f /work/.SRCINFO /out/.SRCINFO
  (cd /work && sha256sum infinity-agent-*.pkg.tar.zst > infinity-agent-pkg.sha256)
  cp -f /work/infinity-agent-pkg.sha256 /out/infinity-agent-1.9.0-1-x86_64.pkg.tar.zst.sha256
  chown "$HOST_UID:$HOST_GID" /out/infinity-agent-*.pkg.tar.zst /out/infinity-agent-*.pkg.tar.zst.sha256 /out/.SRCINFO 2>/dev/null || true
'
echo "[arch] готово:"
ls -lh infinity-agent-*.pkg.tar.zst .SRCINFO 2>/dev/null || ls -lh
