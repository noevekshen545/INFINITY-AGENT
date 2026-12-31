# INFINITY-AGENT для Linux

Полная копия приложения INFINITY-AGENT v1.9.0 в папке `Linux/`, адаптированная для Linux.
Ядро (сервер, агент, память, боты, плагины, мини-приложения, браузер, git-панель, куратор,
Electron dock-панель) кроссплатформенное; в этой версии заменены все Windows-зависимые части:
управление компьютером, буфер обмена, уведомления, системная информация, корзина, ярлыки,
определение Python и запуск/сборка Electron.

В Linux-копию также входит интеграция с OpenCode («Настройки → Модель → Модели OpenCode…»):
читает `~/.config/opencode/opencode.json(c)` и `~/.local/share/opencode/auth.json`, импортирует
выбранные модели в реестр INFINITY-AGENT; подробности — в разделе «Подключение моделей OpenCode» в `README.md`.
Вкладка «Настройки → Hermes» умеет скачать headless Hermes Agent в `HermesBackend/` (Python 3.14 через
`uv`), создать конфиг под активную модель и включить/выключить Hermes как бэкенд; см. раздел
«Hermes Agent как бэкенд» в `README.md`.

## Быстрый старт

```bash
cd Linux
chmod +x install.sh start.sh
./install.sh --with-deps     # системные пакеты (apt/dnf/pacman) + npm install (Electron для Linux) + ярлык в меню
./start.sh                   # Electron dock-панель: Alt+Z / Ctrl+Shift+Space показать/скрыть
# или без Electron:
./start.sh web               # сервер + http://localhost:3000 (открой в браузере)
./start.sh server            # только сервер
```

Если системные пакеты уже стоят: `./install.sh` (без `--with-deps`) выполнит только `npm install`.
Требуется **Node.js 18+** (рекомендуется 22 LTS) и `npm`. Electron `^44.7.0` скачается под Linux
при `npm install` (папка `node_modules` из Windows-версии не копировалась — бинарники платформозависимы).

Порт по умолчанию 3000; изменить: `PORT=3100 ./start.sh web`, `HOST=0.0.0.0` — доступ из локальной сети
(в этом случае обязателен токен из `data/api-token`, как и в Windows-версии).

## Что нужно для функций (и что установить)

| Возможность | Linux-реализация | Пакеты |
|---|---|---|
| Окна: список, фокус, свернуть/развернуть, закрыть, переместить (`pc_windows`, `pc_window`) | `xdotool` + `xprop` + `wmctrl` (EWMH) | `xdotool`, `wmctrl`, `x11-utils` (`xprop`), `x11-xserver-utils` (`xrandr`) |
| Мышь: move/click/double/right/middle/drag/scroll (`pc_mouse`) | `xdotool` | `xdotool` |
| Клавиатура: ввод текста (кириллица/UTF-8), клавиши и комбинации (`pc_keyboard`) | `xdotool` (X11); `wtype` для Wayland-ввода | `xdotool` (или `wtype`) |
| Обзор экрана/мониторов/курсора (`pc_screen_info`) | `xrandr` + `xdotool` | `x11-xserver-utils`, `xdotool` |
| Скриншоты (`pc_screenshot`) | `scrot` / `gnome-screenshot` / `spectacle` / ImageMagick `import` / `grim` / `maim`; обрезка области — ImageMagick `convert` или `scrot -u` для активного окна | `scrot`, `imagemagick` (или `gnome-screenshot`/`spectacle`/`grim`) |
| OCR текста со скриншота (`pc_screenshot ocr`) | `tesseract` (TSV с координатами центра строк; русский+английский) | `tesseract-ocr`, `tesseract-ocr-rus` (Debian/Ubuntu) |
| Буфер обмена (`clipboard_get`/`clipboard_set`) | `wl-copy`/`wl-paste` (Wayland) или `xclip`/`xsel` (X11) | `xclip` (или `wl-clipboard`) |
| Уведомления (`notify_user`) | `notify-send` (libnotify), запасные `zenity`/`kdialog` | `libnotify-bin` |
| Запуск программ/файлов/URL (`pc_launch`) | `xdg-open` / `gio open` / прямой `spawn` | `xdg-utils` |
| Удаление в корзину (`delete_file`) | FreeDesktop Trash: `~/.local/share/Trash/files` + `info/*.trashinfo` (восстановление в файловом менеджере) | встроено |
| Системная информация (`system_info`) | `/proc`, `/sys`, `df -PkT`, `lspci`, `os.networkInterfaces` | `pciutils` (для названий GPU, необязательно) |
| Python-инструменты и `.py`-плагины | ищется `python3`, затем `python`, `py` | `python3` |
| Ярлыки мини-приложений | `.desktop` в `~/.local/share/applications` и на рабочем столе | встроено |
| Electron dock-панель | окно Electron, трей, `Alt+Z`/`Ctrl+Shift+Space`, встроенный браузер-webview | Electron ставится `npm install`; системные библиотеки — см. `install.sh --with-deps` |

Если не хватает утилиты, инструмент вернёт понятную ошибку с подсказкой, что установить
(например: `sudo apt install xdotool wmctrl scrot tesseract-ocr tesseract-ocr-rus`).
Без какой-либо утилиты приложение продолжает работать: недоступна только соответствующая функция.

## X11 (Xorg) и Wayland

- **Рекомендуется сессия X11/Xorg** — в ней работают все PC-инструменты: `xdotool`, `wmctrl`,
  `xrandr`, `xprop` видят окна, мышь, клавиатуру и экран.
- **Wayland**: приложение запускается (Electron, окно, браузер, чат, память, плагины работают),
  но глобальное управление чужими окнами/мышью/клавиатурой ограничено политикой Wayland:
  - ввод текста — `wtype` (если установлен), скриншоты всего экрана — `grim`;
  - `xdotool`/`wmctrl` работают только с X11/XWayland-окнами;
  - `pc_launch`, буфер обмена (`wl-clipboard`), уведомления, система, корзина — работают.
- Для полного управления ПК войди в сессию **«Ubuntu/GNOME на Xorg»** (или аналог в дистрибутиве) либо
  установи расширения/портал, разрешающие глобальный ввод. В README Windows-версии инструменты
  описаны так же; логика действий (`pc_screen_info`, `pc_windows`, `pc_screenshot`, `pc_mouse`,
  `pc_keyboard`, `pc_window`, `pc_launch`) полностью сохранена.

## Горячие клавиши и трей

- `Alt+Z` или `Ctrl+Shift+Space` — показать/скрыть dock-панель (глобальные сокращения Electron;
  в Wayland глобальные хоткеи могут не регистрироваться — используй иконку в трее/меню приложений).
- Иконка в трее: показать/скрыть окно, открыть веб-версию, выход (в GNOME может понадобиться
  расширение AppIndicator/KStatusNotifierItem; в KDE/XFCE/Cinnamon работает штатно).
- Закрытие окна сворачивает панель в трей; полный выход — через меню трея.
- Автозапуск: создай `~/.config/autostart/ferstagent.desktop`:

```ini
[Desktop Entry]
Type=Application
Name=INFINITY-AGENT
Exec=/полный/путь/к/Linux/start.sh
Path=/полный/путь/к/Linux
Terminal=false
X-GNOME-Autostart-enabled=true
```

## Что изменено по сравнению с Windows-версией

- `src/pc/pc-linux.js` — новый Linux-бэкенд PC-инструментов (окна, мониторы, мышь, клавиатура,
  скриншоты с обрезкой, OCR tesseract с координатами, запуск программ); `src/builtin/pc.js`
  диспетчеризует Windows/Linux.
- `src/builtin/clipboard.js` — Linux-ветка: `wl-copy`/`wl-paste`, `xclip`, `xsel` (через stdin/stdout, UTF-8).
- `src/builtin/notify.js` — Linux-ветка: `notify-send`, `zenity`, `kdialog`.
- `src/builtin/sysinfo.js` — Linux-ветка: `/proc`, `/sys`, `df -PkT`, `lspci`/sysfs, батарея, IPv4.
- `src/builtin/fileops.js` — удаление в FreeDesktop-корзину (`~/.local/share/Trash`) вместо Recycle Bin.
- `src/tools.js` — определение Python: `python3` → `python` → `py`.
- `electron/shortcut.js` — ярлыки мини-приложений как `.desktop` (меню + рабочий стол), `gio set ... trusted`.
- `electron/main.js` — PNG-иконка для Linux, `--no-sandbox` при необходимости, PipeWire-флаг для
  Wayland-захвата экрана, подсказка про `./start.sh`, `./start.sh` вместо `start.bat`.
- `src/agent.js` — системный промпт описывает Linux-среду и PC-инструменты (X11/XWayland, OCR tesseract);
  `src/builtin/shell.js` — описание `/bin/sh` (bash-команды).
- `start.sh` — Linux-запуск (dock/web/server), проверка Node 18+, автоподбор `--no-sandbox`, подсказки Wayland.
- `install.sh` — установка npm-зависимостей, опционально системных пакетов (`--with-deps`), ярлык в меню.
- `plugins/` — кроссплатформенные плагины `dark-theme` (живой UI-CSS) и `demo-utils`; Windows-специфичный
  пользовательский плагин `unkernel-tools` (жёстко прописанные пути `C:\...` и `taskkill`/`netstat`)
  в Linux-копию не включён — при необходимости установите/адаптируйте его отдельно. `skills/`, `tools/`
  перенесены как есть; Python-плагины и инструменты работают через `python3`.
  UI-плагины, `ui/*.css|js` и горячее включение/выключение без перезапуска Electron работают в Linux так же, как в Windows.

Файлы Windows-версии (`src/pc/pc.ps1`, `start.bat`) не используются на Linux; Windows-код в общих
модулях оставлен для обратной совместимости и выбран по `process.platform`.

## Перенос данных с Windows (необязательно)

Папка `data/` из Windows-копии не включена в `Linux/` (там ваши токены/ключи/сессии). Чтобы продолжить
с теми же настройками, памятью, сессиями, ботами и плагинами:

1. Закрой INFINITY-AGENT на Windows.
2. Скопируй папку `data` из Windows-версии в `Linux/data` (включая `settings.json`, `models.json`,
   `sessions/`, `memory.db`, `memory/`, `bots.json`, `plugins.json`, `mcp.json`, `api-token`).
3. **Не копируй** `node_modules`, `data/logs` (не обязательно), `os/`, `visualizations/` — они создаются заново.
4. Пути в настройках/сессиях (`workspace`, `C:\...`) на Linux нужно заменить на Linux-пути
   (`/home/user/projects/...`). `data/api-token` можно оставить — интерфейс подставит его сам.
5. Проверь `data/mcp.json`: команды запуска MCP-серверов должны существовать в Linux.

Чистый профиль создаётся автоматически при первом запуске. Настройки моделей — в интерфейсе
(Настройки → Модель) или через `data/models.json`.

## Диагностика

- **Electron не стартует / ошибка sandbox** — `./start.sh` сам добавляет `--no-sandbox`, если
  `chrome-sandbox` не setuid; можно явно: `FERST_NO_SANDBOX=1 ./start.sh` или
  `./node_modules/electron/dist/electron --no-sandbox electron/main.js`.
- **Не хватает библиотек Electron** (ошибка `libnss3.so`, `libgtk-3.so.0`, `libgbm.so.1` и т. п.) —
  выполни `./install.sh --with-deps` или установи пакеты из таблицы выше.
- **Нет Python-плагинов** — установи `python3`; проверка: `python3 --version`.
- **Не работают окна/мышь/клавиатура** — проверь `echo $DISPLAY $XDG_SESSION_TYPE`; в Wayland
  переключись на Xorg или установи `wtype` (ввод текста) / `ydotool` (глобальный ввод, требует прав).
- **OCR не распознаёт русский** — установи `tesseract-ocr-rus` (проверка: `tesseract --list-langs`).
- **Порт 3000 занят** — `ss -ltnp | grep :3000`, затем `PORT=3001 ./start.sh`.
- **Трей не виден в GNOME** — установи расширение AppIndicator and KStatusNotifierItem Support;
  окно всё равно доступно через `Alt+Z`/повторный `./start.sh` и веб-версию `./start.sh web`.
- **Логи** — `data/logs/server.log`, `data/logs/electron.log`.

## Проверка после установки

```bash
node test/smoke.js
node --test test/unit.test.js
```

(На Linux smoke-тесты используют Linux-ветки; часть тестов, завязанных на Windows PowerShell/буфер
обмена, автоматически пропускается или использует Linux-реализацию.)

## Новые возможности (общие с Windows-версией)

Linux-копия синхронизирована с новыми модулями INFINITY-AGENT v1.9.0: улучшенная память за переключателем в настройках, именованные роли суб-агентов (`.ferst/agents/*.md`), git worktree-изоляция и контрольные точки «файлы + сообщения», fallback-цепочки моделей и бюджеты, OS-keychain секретов (`secret-tool`/libsecret, при отсутствии — файловый vault 0600), песочница shell-команд (`bwrap` с read-only корнем и без сети, либо Docker-контейнер), индекс кодовой базы/git-истории (`codebase_search`, `codebase_map` с ранжированием по связности), трассировка/replay/eval, хуки и событийные триггеры, подпись сборок (через переменные окружения) и автообновление по JSON-манифесту с проверкой SHA-256, **RPC-скрипты** (`run_rpc_script` + `tools/rpc/ferst_rpc.py`: Python-скрипт вызывает инструменты агента через локальный RPC, промежуточные вызовы не попадают в контекст диалога — zero-context-cost turns, но проходят разрешения, подтверждения, хуки и аудит), **автопроверка LSP после правок кода**, **дисциплина кэша промптов** (стабильный system prompt + динамический контекст в хвосте сообщения) и **визуализация «Карта кода»** (кнопка в панели браузера: четыре режима — граф связей, Treemap, радиальная «Орбита» и архитектурная «Призма», поиск/фильтры/детали/экспорт SVG и HTML, API `/api/code-index/graph`). Подробности и API — в основном `README.md` и `docs/README-DETAILED.md` (разделы «Новые возможности», «RPC-скрипты»). Linux-специфичные модули (`clipboard`, `pc`, `sysinfo`, `shell`, `electron/main.js`, `shortcut`) сохранены с Linux-реализациями; для песочницы на Linux используется `bwrap` (пакет `bubblewrap`) или Docker. Мини-приложения получили встроенный MiniApp SDK (`window.ferst.ask`, `ferst.agent.askStream`, `ferst.agent.sendToChat`) и маршруты `/miniapp-api/*` — работает одинаково в Linux- и Windows-сборке.

## Arch Linux пакет

Готовый пакет для интеграции в Arch Linux лежит в `../arch`: `infinity-agent-1.9.0-1-x86_64.pkg.tar.zst` (установка `sudo pacman -U ...` или `bash ../arch/install-arch.sh`), портативный `INFINITY-AGENT-1.9.0-x86_64.AppImage`, `PKGBUILD`/`.SRCINFO` и скрипты пересборки `build-arch.sh`. Подробности — в `../arch/README.md`.

