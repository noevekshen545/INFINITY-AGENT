#!/usr/bin/env bash
# Подготовка встроенных Linux-инструментов (Python, ffmpeg, Tesseract) для AppImage.
# Запускается внутри Docker (ubuntu:22.04) из scripts/prepare-runtime.js.
set -euo pipefail

OUT="${1:-/outroot/deps/linux-x64}"
CACHE="${2:-/outroot/cache}"
PY_URL="${PY_URL:-https://github.com/astral-sh/python-build-standalone/releases/download/20261215/cpython-3.12.16%2B20261215-x86_64-unknown-linux-gnu-install_only.tar.gz}"
FF_URL="${FF_URL:-https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-linux64-gpl.tar.xz}"
TMP="/tmp/ferst-deps"
rm -rf "$TMP"; mkdir -p "$TMP" "$CACHE" "$OUT/python" "$OUT/ffmpeg/bin" "$OUT/tesseract/bin" "$OUT/tesseract/lib" "$OUT/tesseract/share/tessdata"

echo "[deps] apt-get install..."
export DEBIAN_FRONTEND=noninteractive
APT_OK=0
for i in 1 2 3 4 5 6 7 8; do
  echo "[deps] apt-get попытка $i"
  if apt-get -o Acquire::Retries=4 -o Acquire::http::Timeout=30 update -qq && \
     apt-get -o Acquire::Retries=4 -o Acquire::http::Timeout=30 install -y -qq --no-install-recommends ca-certificates curl xz-utils tesseract-ocr tesseract-ocr-rus tesseract-ocr-eng; then
    APT_OK=1; break
  fi
  if [ "$i" = "3" ]; then
    echo "[deps] переключаю apt на зеркало Aliyun (https)…"
    sed -i 's|http://archive.ubuntu.com/ubuntu|https://mirrors.aliyun.com/ubuntu|g; s|http://security.ubuntu.com/ubuntu|https://mirrors.aliyun.com/ubuntu|g' /etc/apt/sources.list
  fi
  sleep $((i * 4))
done
if [ "$APT_OK" != "1" ]; then echo "[deps] не удалось установить пакеты apt"; exit 1; fi

fetch() {
  local url="$1" dest="$2"
  if [ -s "$dest" ] && [ "$(stat -c%s "$dest" 2>/dev/null || echo 0)" -gt 1000000 ]; then
    echo "[deps] cached $dest"; return 0
  fi
  echo "[deps] download $url"
  curl -fL --retry 8 --retry-all-errors --retry-delay 3 --connect-timeout 25 -C - -o "$dest" "$url" || \
  curl -fL --retry 8 --retry-all-errors --retry-delay 4 --connect-timeout 25 -o "$dest" "$url"
}

echo "[deps] Python standalone..."
fetch "$PY_URL" "$CACHE/python-linux.tar.gz"
mkdir -p "$TMP/python"
tar -xzf "$CACHE/python-linux.tar.gz" -C "$TMP/python"
if [ -d "$TMP/python/python" ]; then SRC_PY="$TMP/python/python"; else SRC_PY="$TMP/python"; fi
# NTFS-том не поддерживает симлинки и регистронезависим: копируем с разыменованием,
# каталог share (terminfo/man с конфликтующими по регистру symlink-именами) не нужен.
rm -rf "$OUT/python"; mkdir -p "$OUT/python"
for item in "$SRC_PY"/*; do
  base="$(basename "$item")"
  [ "$base" = "share" ] && continue
  cp -rL "$item" "$OUT/python/"
done
# на NTFS симлинки разыменовались в 3 копии интерпретатора — оставляем один python3
if [ -f "$OUT/python/bin/python3" ]; then rm -f "$OUT/python/bin/python" "$OUT/python/bin/python3.12"; fi
chmod +x "$OUT/python/bin/"* 2>/dev/null || true

echo "[deps] ffmpeg static..."
fetch "$FF_URL" "$CACHE/ffmpeg-linux.tar.xz"
mkdir -p "$TMP/ffmpeg"
tar -xJf "$CACHE/ffmpeg-linux.tar.xz" -C "$TMP/ffmpeg"
FFBIN="$(find "$TMP/ffmpeg" -type f -name ffmpeg | head -n 1)"
if [ -z "$FFBIN" ]; then echo "[deps] ffmpeg не найден в архиве"; exit 1; fi
cp "$FFBIN" "$OUT/ffmpeg/bin/ffmpeg"
chmod +x "$OUT/ffmpeg/bin/"*

echo "[deps] Tesseract + libs..."
cp "$(command -v tesseract)" "$OUT/tesseract/bin/tesseract-bin"
chmod +x "$OUT/tesseract/bin/tesseract-bin"
EXCLUDE_RE='^(libc|libm|libpthread|libdl|librt|libresolv|libutil|ld-linux)[.-]'
ldd "$(command -v tesseract)" | awk '{ for (i=1;i<=NF;i++) if ($i ~ /^\//) print $i }' | sort -u | while read -r lib; do
  base="$(basename "$lib")"
  echo "$base" | grep -Eq "$EXCLUDE_RE" && continue
  cp -L "$lib" "$OUT/tesseract/lib/$base" 2>/dev/null || true
done
TESS_SRC=""
for d in /usr/share/tesseract-ocr/4.00/tessdata /usr/share/tesseract-ocr/5/tessdata /usr/share/tesseract-ocr/*/tessdata /usr/share/tessdata; do
  if [ -d "$d" ] && [ -f "$d/eng.traineddata" ]; then TESS_SRC="$d"; break; fi
done
if [ -n "$TESS_SRC" ]; then
  cp -rL "$TESS_SRC/." "$OUT/tesseract/share/tessdata/" 2>/dev/null || true
fi
for lang in rus eng osd; do
  if [ ! -s "$OUT/tesseract/share/tessdata/$lang.traineddata" ]; then
    fetch "https://github.com/tesseract-ocr/tessdata_fast/raw/main/$lang.traineddata" "$OUT/tesseract/share/tessdata/$lang.traineddata"
  fi
done
cat > "$OUT/tesseract/bin/tesseract" <<'EOF'
#!/bin/sh
DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
ROOT="$(CDPATH= cd -- "$DIR/.." && pwd)"
export LD_LIBRARY_PATH="$ROOT/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
export TESSDATA_PREFIX="${TESSDATA_PREFIX:-$ROOT/share/tessdata}"
exec "$DIR/tesseract-bin" "$@"
EOF
chmod +x "$OUT/tesseract/bin/tesseract"

# Проверки внутри контейнера
echo "[deps] verify..."
"$OUT/python/bin/python3" --version
"$OUT/python/bin/python3" -c 'import lzma,bz2,sqlite3,ssl,json; print("python stdlib ok")'
"$OUT/ffmpeg/bin/ffmpeg" -hide_banner -version | head -n 1
LD_LIBRARY_PATH="$OUT/tesseract/lib" "$OUT/tesseract/bin/tesseract" --version | head -n 2
LD_LIBRARY_PATH="$OUT/tesseract/lib" TESSDATA_PREFIX="$OUT/tesseract/share/tessdata" "$OUT/tesseract/bin/tesseract" --list-langs

cat > "$OUT/README.txt" <<'EOF'
Встроенные инструменты Linux-x64 для INFINITY-AGENT (AppImage):
  python/     — python-build-standalone (самостоятельный CPython 3.12)
  ffmpeg/     — статический ffmpeg/ffprobe (johnvansickle)
  tesseract/  — Tesseract OCR + библиотеки + tessdata (rus, eng, osd), обёртка bin/tesseract
EOF
echo "[deps] linux deps ready: $OUT"
