# INFINITY-AGENT для Arch Linux

Эта папка — самодостаточный комплект для интеграции **INFINITY-AGENT** v1.9.0 в Arch Linux. Здесь уже лежит готовый пакет, портативный AppImage и всё для пересборки.

## Что лежит в папке

| Файл | Назначение |
|---|---|
| `infinity-agent-1.9.0-1-x86_64.pkg.tar.zst` | **Готовый Arch-пакет** — установка через `pacman -U` |
| `infinity-agent-1.9.0-1-x86_64.pkg.tar.zst.sha256` | Контрольная сумма пакета |
| `INFINITY-AGENT-1.9.0-x86_64.AppImage` | Портативная сборка (исходник для PKGBUILD и запасной вариант запуска) |
| `PKGBUILD`, `.SRCINFO` | Рецепт пакета для `makepkg` |
| `build-arch.sh` | Пересборка пакета на Arch Linux или через Docker (`archlinux:latest`) |
| `install-arch.sh` | Установка/обновление готового пакета |
| `infinity-agent.sh` | Обёртка `/usr/bin/infinity-agent` (ставится пакетом) |
| `infinity-agent.desktop`, `infinity-agent.png` | Пункт меню и иконка со знаком бесконечности |

## Быстрая установка на Arch Linux

```bash
cd arch
sha256sum -c infinity-agent-1.9.0-1-x86_64.pkg.tar.zst.sha256
sudo pacman -U infinity-agent-1.9.0-1-x86_64.pkg.tar.zst
# или:
bash ./install-arch.sh
```

После установки:

```bash
infinity-agent             # запуск dock-приложения INFINITY-AGENT (или из меню приложений)
pacman -Q infinity-agent   # проверить установку
```

Приложение появится в меню приложений как **INFINITY-AGENT** с иконкой-бесконечностью. Запуск из терминала — `infinity-agent` (флаги Electron передаются как есть, например `infinity-agent --miniapp=demo`).

### Что устанавливается

- `/opt/infinity-agent/` — приложение (Electron, `resources/app`, встроенные Python/ffmpeg/Tesseract); исполняемый файл `infinity-agent`;
- `/usr/bin/infinity-agent` — обёртка запуска;
- `/usr/share/applications/infinity-agent.desktop` — ярлык в меню;
- `/usr/share/icons/hicolor/512x512/apps/infinity-agent.png` — иконка (знак бесконечности).

Пользовательские данные FerstAgent-версии и новой версии сохраняются: при первом запуске новые данные хранятся в `~/.config/INFINITY-AGENT/`, а если уже есть старый каталог `~/.config/FerstAgent/runtime/data`, приложение автоматически продолжает использовать его — настройки, сессии, память и мини-приложения не теряются. Удаление пакета: `sudo pacman -Rns infinity-agent` (данные пользователя не удаляются).

## Зависимости

Основные зависимости (подтянутся `pacman`): `gtk3`, `nss`, `alsa-lib`, `libpulse`, `cups`, `libdrm`, `mesa`, `libxkbcommon`, `libxcomposite`, `libxdamage`, `libxrandr`, `libxss`, `libx11`, `libxcb`, `libxtst`, `libxi`, `libxfixes`, `libsecret`, `at-spi2-core`, `expat`, `fontconfig`, `freetype2`, `glib2`, `pango`, `cairo`, `gdk-pixbuf2`, `dbus`, `xdg-utils` и др. — см. `PKGBUILD`.

Необязательные пакеты (`optdepends`) для дополнительных возможностей: `tesseract`, `tesseract-data-rus`, `xdotool`, `wmctrl`, `xorg-xprop`, `xorg-xrandr`, `scrot`, `imagemagick`, `libnotify`, `xclip`, `wl-clipboard`, `grim`, `wtype`, `pipewire`, `fuse2`.

## Пересборка пакета

### На Arch Linux (обычный пользователь, не root)

```bash
cd arch
chmod +x build-arch.sh install-arch.sh infinity-agent.sh
./build-arch.sh          # внутри вызовет makepkg -f --nodeps --noconfirm
# либо напрямую:
makepkg -f --nodeps --noconfirm
```

Нужен установленный пакет `base-devel` (или как минимум `fakeroot`, `zstd`, `bsdtar`). `PKGBUILD` проверяет SHA-256 файла `INFINITY-AGENT-1.9.0-x86_64.AppImage`.

### На любой ОС с Docker

```bash
cd arch
bash ./build-arch.sh
```

Скрипт использует образ `archlinux:latest`, устанавливает `fakeroot`, копирует папку в контейнер, запускает `makepkg` от непривилегированного пользователя и кладёт готовый `.pkg.tar.zst` и `.SRCINFO` обратно в `arch/`.

Если нужно пересобрать из другой версии AppImage:

```bash
FERST_APPIMAGE=/path/to/INFINITY-AGENT-1.9.0-x86_64.AppImage ./build-arch.sh
```

После обновления AppImage обновите `sha256sums` в `PKGBUILD` (первая строка — SHA-256 AppImage) командой `updpkgsums` на Arch.

## Портативный запуск без установки

```bash
chmod +x INFINITY-AGENT-1.9.0-x86_64.AppImage
./INFINITY-AGENT-1.9.0-x86_64.AppImage
# Если не установлен fuse2:
./INFINITY-AGENT-1.9.0-x86_64.AppImage --appimage-extract-and-run
```

## Переменные окружения

- `FERST_PORT` — порт локального сервера (по умолчанию `3000`);
- `FERST_NO_SANDBOX=1` — запуск Electron без sandbox (например, от root или в контейнере);
- `FERST_ELECTRON_FLAGS` — дополнительные флаги Electron (например, `--disable-gpu`).

## Проверка пакета

```bash
bsdtar -tf infinity-agent-1.9.0-1-x86_64.pkg.tar.zst | head
# внутри должны быть:
# opt/infinity-agent/infinity-agent
# opt/infinity-agent/resources/app/server.js
# opt/infinity-agent/resources/runtime/...
# usr/bin/infinity-agent
# usr/share/applications/infinity-agent.desktop
# usr/share/icons/hicolor/512x512/apps/infinity-agent.png
```

## Проверенные артефакты в этой папке

- `infinity-agent-1.9.0-1-x86_64.pkg.tar.zst` — 367 677 578 байт, SHA-256 `b7bb8030a37750df226580817a162312687557df060424a475e30c3ef835e8cd`; установленный размер 1 049 180 553 байт.
- `INFINITY-AGENT-1.9.0-x86_64.AppImage` — 369 895 760 байт, SHA-256 `1885472ede84113f6585229610d0eaa798fcbc245cd5908efee4b78364837fe7`.

Пакет проверен установкой в чистом контейнере `archlinux:latest`: `pacman -U` проходит, файлы на месте, `/opt/infinity-agent/chrome-sandbox` имеет режим 4755, встроенный Electron запускается (`ELECTRON_RUN_AS_NODE=1` → Node 24.21.0), в `resources/app/server.js` присутствует MiniApp API, в `package.json` имя `infinity-agent`, в HTML — заголовок INFINITY-AGENT и путь логотипа-бесконечности, иконка приложения совпадает с новой иконкой. Пакет не требует системного Electron — Electron и runtime (Python/ffmpeg/Tesseract) уже внутри `/opt/infinity-agent`. `PKGBUILD` также объявляет `conflicts=('ferstagent')` и `replaces=('ferstagent')` для чистой замены старого пакета.

> Готовые бинарные файлы (`.pkg.tar.zst`, `.AppImage`) лежат в этой папке локально; в git они исключены через `arch/.gitignore` из-за размера. Если папка переносится без них: соберите AppImage из исходников (`npm run build:appimage` в корне проекта), положите `INFINITY-AGENT-1.9.0-x86_64.AppImage` в `arch/` и запустите `./build-arch.sh` (или `FERST_APPIMAGE=/путь/к/AppImage ./build-arch.sh`).
