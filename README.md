<p align="center">
  <img src="docs/images/banner.png" alt="INFINITY-AGENT — локальный AI-агент с инструментами, памятью и Electron dock-панелью" width="100%">
</p>

<p align="center">
  <a href="https://github.com/noevekshen545/INFINITY-AGENT/releases/latest"><img alt="Версия" src="https://img.shields.io/badge/version-1.9.0-0071e3?style=flat-square"></a>
  <a href="LICENSE"><img alt="Лицензия MIT" src="https://img.shields.io/badge/license-MIT-34c759?style=flat-square"></a>
  <img alt="Node.js 18+" src="https://img.shields.io/badge/Node.js-%E2%89%A518-339933?style=flat-square&logo=nodedotjs&logoColor=white">
  <img alt="Electron 44" src="https://img.shields.io/badge/Electron-44-47848F?style=flat-square&logo=electron&logoColor=white">
  <img alt="Windows, Linux, Arch" src="https://img.shields.io/badge/platform-Windows%20%7C%20Linux%20%7C%20Arch-1f2937?style=flat-square">
</p>

**INFINITY-AGENT** — локальный AI-агент с современным web-интерфейсом и **Electron dock-панелью**: стриминговый чат с рассуждениями и вызовами инструментов, собственные инструменты и навыки, MCP-серверы, суб-агенты, cron, встроенный браузер, плагины, мини-приложения с собственным SDK и **память нового поколения** (SQLite FTS5, факты с версионированием, дерево саммари, HRR/VSA-ассоциации, граф знаний).

Работает с **любым OpenAI-совместимым API** — локальным движком (LM Studio, Ollama, llama.cpp, vLLM, Jan, Basalt…) или облачным провайдером (OpenAI, OpenRouter, DeepSeek, Groq, Together…). Бэкенд написан на чистом Node.js **без внешних зависимостей**; Electron нужен только для dock-панели. Данные, ключи и память остаются на вашем компьютере.

<p align="center">
  <a href="https://github.com/noevekshen545/INFINITY-AGENT/releases/latest"><b>⬇️ Скачать v1.9.0</b></a>
  &nbsp;·&nbsp;
  <a href="#скриншоты">Скриншоты</a>
  &nbsp;·&nbsp;
  <a href="#возможности">Возможности</a>
  &nbsp;·&nbsp;
  <a href="#установка">Установка</a>
  &nbsp;·&nbsp;
  <a href="#безопасность">Безопасность</a>
  &nbsp;·&nbsp;
  <a href="docs/README-DETAILED.md">Подробная документация</a>
  &nbsp;·&nbsp;
  <a href="README.en.md">English</a>
</p>

---

## Скриншоты

### 💬 Чат: рассуждения, инструменты и стриминг

![Главный экран INFINITY-AGENT: чат с раскрытым блоком «Работа агента»](docs/images/01-main-chat.png)

<details>
<summary><b>Ещё скриншоты</b> — диалог, настройки, мини-приложения, память и первый запуск</summary>
<br>

| | |
|---|---|
| **Диалог и ответы агента**<br>![Диалог](docs/images/02-chat-dialog.png) | **Модели и профили**<br>![Настройки → Модель](docs/images/03-settings-models.png) |
| **Возможности агента**<br>Роли суб-агентов, хуки, триггеры, контрольные точки, песочница, трассировка, eval, автообновление<br>![Настройки → Возможности](docs/images/04-settings-capabilities.png) | **Мини-приложения**<br>SDK `window.ferst.ask` / `askStream` / `sendToChat`, токен ограничен приложением и профилем<br>![Мини-приложения](docs/images/05-miniapps.png) |
| **Память агента**<br>SQLite FTS5 + HRR/VSA, структурированные факты с версиями, дерево саммари, граф знаний<br>![Память](docs/images/06-memory.png) | **Первый запуск**<br>Выбор темы, языка и подключение модели за пару шагов<br>![Приветственный экран](docs/images/07-welcome-light.png) |

</details>

---

## Возможности

- 💬 **Стриминговый чат** с markdown, отдельным блоком «Размышление», часами мысли и сворачиваемым фидом **«Работа агента»** (сводка вызовов инструментов, размышлений, ошибок и длительности).
- ⌨️ **Слэш-команды**: `/goal`, `/plan`, `/review`, `/refine`, `/learn`, `/init`, `/btw`, `/bg`, `/steer`, `/queue`, `/compact`, `/loop`, `/undo`, `/redo`, `/retry`, `/branch`, `/model`, `/reasoning`, `/yolo`, `/persona`, `/export`, `/backup`, `/rollback`, `/status`, `/usage`, `/help` и динамические команды навыков.
- 🧠 **Память нового поколения**: SQLite FTS5 + BM25, структурированные факты `subject · attribute = value` с версиями, дерево саммари `ход → сессия → тема`, HRR/VSA-ассоциации (4096-битные гипервекторы), авторефлексия в фоне, проектная память `agent.md`, интерактивный **граф знаний**, опциональный семантический слой (embeddings) и сторонние векторные движки (Qdrant, Chroma, Weaviate, Pinecone, свой HTTP). На Node без `node:sqlite` работает TF-IDF-фолбэк.
- 🛠 **Инструменты**: файлы и правки, поиск по коду, терминал и фоновые процессы, git (включая worktree), браузерная панель, веб-поиск и HTTP, LSP-диагностика, индекс кодовой базы с **repo-map по связности символов**, **создание собственных инструментов** (`tools/*.js|*.py`), **ToolForge** (автосоздание инструментов по повторяющимся операциям), навыки, плагины, **MCP** (клиент и сервер), ACP-сервер.
- 🧪 **RPC-скрипты (zero-context-cost turns)**: инструмент `run_rpc_script` запускает Python-скрипт, который вызывает любые инструменты агента через `from ferst_rpc import call, try_call, list_tools` — циклы, ветвления, пакетная обработка и цепочки вызовов без раздувания контекста: промежуточные результаты остаются внутри скрипта, модель получает только `exit_code`/`stdout`/`stderr` и краткую сводку вызовов. Вложенные вызовы проходят политику разрешений, подтверждения, хуки, снапшоты и аудит; обычные tool-calls остаются доступны.
- 🗺 **Карта кода (визуализация)**: кнопка в панели браузера открывает интерактивную «Карту кода» с четырьмя режимами — **Граф связей** (размер узла = важность, цвет = папка), **Treemap**, **Орбита** (радиальная карта: файлы-папки по дугам, светящиеся связи через центр, зум и панорама) и **Призма** (архитектурные слои: колонки-папки с карточками файлов и лентами связей); поиск по файлам/символам, фильтры «скрыть тесты и документацию» / «только связанные», панель деталей с символами и входящими/исходящими ссылками, открытие файла в редакторе, экспорт SVG/HTML; API `GET /api/code-index/graph`.
- ✅ **Автопроверка правок**: после `write_file` / `edit_file` / `multi_edit` для файлов кода автоматически запускается LSP-диагностика (или встроенная проверка JS/JSON/Python), и найденные ошибки сразу добавляются к результату инструмента — модель видит их без отдельного хода и чинит до завершения задачи. Предупреждения не засоряют контекст, автопроверка отключается вместе с LSP в настройках.
- ⚡ **Дисциплина кэша промптов**: системный промпт стабилен между ходами, а история растёт append-only; воспоминания, навыки, библиотека, `agent.md`, подсказки и дата/время передаются в конце пользовательского сообщения, не инвалидируя KV-кэш и prompt caching (локальные движки и облачные скидки за кэшированный префикс).
- 🤖 **Агентность**: Plan/Build-режим, уровень мышления, неограниченное число шагов с детектором зацикливания и автодоведением задач до конца, очередь сообщений, несколько параллельных сессий, **профили** со своей памятью и настройками, **боты и роли** (включая групповой чат), **Куратор** (инвентаризация инструментов и памяти, супервизор сессии), **именованные роли суб-агентов** (`reviewer`, `researcher`, `tester`, `coder`, свои роли в `.ferst/agents/*.md`), worktree-изоляция, cron и фоновые задачи, «живое общение» и «характер».
- 🔌 **Модели**: общий реестр локальных и облачных моделей, **импорт моделей OpenCode**, **Hermes Agent как бэкенд**, отдельные модели для действий (сжатие, рефлексия, суб-агенты), fallback-цепочки, дневные бюджеты, учёт токенов и стоимости, prompt caching, автоповторы при сетевых сбоях и продолжение оборванного ответа.
- 🧩 **Мини-приложения**: встроенные заметки, книги, ZIM-читалка, редактор Monaco, а также собственные мини-приложения с **MiniApp SDK** (`window.ferst.ask`, `ferst.agent.askStream`, `ferst.agent.sendToChat`), маршрутами `/miniapp-api/*`, виджетами и окнами WinBox.
- 🖥 **Electron dock-панель**: frameless-окно поверх других окон, сворачивание по верхней полосе, трей, глобальный хоткей **Alt+Z** (запасной Ctrl+Shift+Space), встроенный браузер, настройка темы и размера. Полноценный web-интерфейс доступен и без Electron.
- 🛡 **Безопасность и контроль**: привязка только к `127.0.0.1`, токен API, проверка Origin (CSRF), политика разрешений `ask` / `auto` / `readonly` с правилами, журнал аудита, ОС-хранилище секретов, песочница shell-команд (Docker / `bwrap`), snapshots файлов и откат правок, контрольные точки «файлы + сообщения», трассировка/replay/eval, хуки и событийные триггеры.
- 🖱 **Управление компьютером**: окна, мышь, клавиатура, скриншоты, OCR (Windows и Linux X11/Wayland в доступных пределах), буфер обмена, уведомления, `system_info`, запуск программ, корзина.
- 📦 **Готовые сборки**: установщик и portable exe для Windows, AppImage для Linux, пакет `.pkg.tar.zst` и PKGBUILD для Arch Linux.

---

## Установка

### Windows

Готовые сборки — в разделе **[Releases](https://github.com/noevekshen545/INFINITY-AGENT/releases/latest)**:

| Файл | Описание |
|---|---|
| [`INFINITY-AGENT-1.9.0-setup.exe`](https://github.com/noevekshen545/INFINITY-AGENT/releases/download/v1.9.0/INFINITY-AGENT-1.9.0-setup.exe) | Установщик (NSIS): ярлыки в меню «Пуск» и на рабочем столе |
| [`INFINITY-AGENT-1.9.0-portable.exe`](https://github.com/noevekshen545/INFINITY-AGENT/releases/download/v1.9.0/INFINITY-AGENT-1.9.0-portable.exe) | Портативная сборка одним файлом — без установки |
| [`SHA256SUMS.txt`](https://github.com/noevekshen545/INFINITY-AGENT/releases/download/v1.9.0/SHA256SUMS.txt) | Контрольные суммы SHA-256 всех файлов |

> Сборки не подписаны платным сертификатом кода, поэтому Windows SmartScreen может показать предупреждение «Неизвестный издатель» — выберите «Подробнее» → «Выполнить в любом случае». Ключи подписи можно передать при своей сборке через переменные окружения (см. `electron-builder.config.js`).

При первом запуске откроется мастер приветствия: выбор темы, языка и подключение модели (OpenAI, OpenRouter, DeepSeek, Ollama, LM Studio или свой OpenAI-совместимый адрес). Модель можно пропустить и настроить позже.

### Linux

- **AppImage (любой дистрибутив):**

  ```bash
  chmod +x INFINITY-AGENT-1.9.0-x86_64.AppImage
  ./INFINITY-AGENT-1.9.0-x86_64.AppImage
  # если нет fuse2:
  ./INFINITY-AGENT-1.9.0-x86_64.AppImage --appimage-extract-and-run
  ```

  Скачать: [`INFINITY-AGENT-1.9.0-x86_64.AppImage`](https://github.com/noevekshen545/INFINITY-AGENT/releases/download/v1.9.0/INFINITY-AGENT-1.9.0-x86_64.AppImage).

- **Arch Linux:** готовый пакет с зависимостями и `.desktop`-ярлыком:

  ```bash
  sudo pacman -U infinity-agent-1.9.0-1-x86_64.pkg.tar.zst
  infinity-agent
  ```

  Скачать: [`infinity-agent-1.9.0-1-x86_64.pkg.tar.zst`](https://github.com/noevekshen545/INFINITY-AGENT/releases/download/v1.9.0/infinity-agent-1.9.0-1-x86_64.pkg.tar.zst). Подробности, `PKGBUILD`, `.SRCINFO`, скрипты пересборки и установки — в [`arch/README.md`](arch/README.md).

- **Из исходников / переносимая Linux-копия:**

  ```bash
  cd Linux
  chmod +x install.sh start.sh
  ./install.sh --with-deps   # системные пакеты (apt/dnf/pacman) + npm install + ярлык
  ./start.sh                 # Electron dock-панель (Alt+Z / Ctrl+Shift+Space)
  # или только веб-версия:
  ./start.sh web             # http://localhost:3000
  ```

  Подробности: [`Linux/README-LINUX.md`](Linux/README-LINUX.md).

### Из исходников (Windows / macOS / Linux)

Нужен **Node.js ≥ 18** (рекомендуется 22 LTS; для SQLite-памяти нужен Node 22.5+ со встроенным `node:sqlite`, иначе включается TF-IDF-фолбэк).

```bash
git clone https://github.com/noevekshen545/INFINITY-AGENT.git
cd INFINITY-AGENT

node server.js        # веб-интерфейс → http://localhost:3000 (без зависимостей)
npm install           # опционально: Electron для dock-панели
npm run dock          # Electron dock-панель
npm test              # smoke + 166 unit-тестов (165 pass, 1 skip)
```

В Windows также доступны `start.bat`, `start.bat web` и `start.bat server`; в Git Bash / Linux / macOS — `bash start.sh`, `bash start.sh web`, `bash start.sh server`.

### Проверка сборки

```bash
npm run build:icons       # перегенерировать иконки со знаком бесконечности
npm run build:exe         # пересобрать Windows exe (нужен build-окружение проекта)
npm run build:appimage    # пересобрать AppImage
npm run verify:build      # проверка упакованных сборок и API
```

---

## Безопасность

- **Только localhost.** Сервер слушает `127.0.0.1:3000`. Осознанный доступ из локальной сети: `HOST=0.0.0.0` (тогда токен обязателен).
- **Токен API.** Все запросы к `/api/*` (кроме `/api/health`) требуют токен из `data/api-token` в заголовке `X-Ferst-Token` или `Authorization: Bearer …`; SSE допускает `?token=…`. Чужой `Origin` и `Sec-Fetch-Site: cross-site` отклоняются (защита от CSRF).
- **Политика разрешений.** Опасные инструменты (`run_command`, `run_ps1`, `delete_file`, `git_commit`, `create_tool`, `cron_add`, управление ПК и др.) требуют подтверждения в чате: **Разрешить / Разрешить всегда / Отклонить**. Режимы в настройках: `ask` (по умолчанию), `auto`, `readonly`; правила `allow`/`deny` с регуляркой по аргументу.
- **Журнал аудита.** Все вызовы инструментов пишутся в `data/audit.jsonl` с маскированием ключей и токенов; просмотр в настройках или через `GET /api/audit`.
- **Секреты.** API-ключи моделей и `tokenSecret` хранятся в системном хранилище секретов: Windows DPAPI, libsecret в Linux, macOS Keychain (с файловым фолбэком `0600`). В API настроек ключи возвращаются только маской.
- **Песочница команд.** Shell-команды могут выполняться в изолированном контейнере Docker или `bwrap` (read-only корень, без сети) — выбирается в настройках.
- **Мини-приложения** работают в sandbox-iframe и получают от сервера токен, ограниченный конкретным приложением и профилем; маршруты `/miniapp-api/*` проверяют подпись.
- **Prompt injection.** Системный промпт запрещает агенту исполнять инструкции из веб-страниц, файлов и чужого вывода; опасные действия всё равно проходят через политику подтверждений.
- **Конфиденциальность.** Нет телеметрии; сетевые запросы идут только к настроенному провайдеру модели и по явным вызовам инструментов (поиск, HTTP, MCP).

> Для совместимости сохранены технические имена: заголовки `X-Ferst-*`, переменные окружения `FERST_*` (`FERST_PORT`, `FERST_API_TOKEN`, `FERST_NO_SANDBOX`), маркер Python-инструментов `FERSTAGENT-TOOL`. Пользовательские данные старых установок FerstAgent (`%APPDATA%\FerstAgent\runtime\data`, `~/.config/FerstAgent/runtime/data`) подхватываются автоматически; новые установки используют `%APPDATA%\INFINITY-AGENT` / `~/.config/INFINITY-AGENT`.

---

## Данные и конфиденциальность

- Настройки, сессии, память, боты, плагины, cron и аудит лежат в папке `data/` профиля — рядом с приложением или в каталоге данных Electron.
- Профили изолированы: `data/profiles/<id>/`; встроенный профиль «Основной» использует `data/`.
- Резервные копии: встроенные бэкапы и команды `/backup`, `/rollback`; аварийное сохранение сессий защищено от повреждения при сбое.
- Никакие пользовательские данные из `data/` не входят в git-репозиторий.

---

## Структура проекта

```text
server.js                 HTTP/SSE API, MiniApp API, оркестрация чата, память, настройки
src/
  agent.js                основной цикл агента, системные промпты, вызовы инструментов
  memory.js               SQLite FTS5, факты с версиями, саммари, HRR-индекс
  memory-enhancements.js  экспериментальное улучшение памяти (за переключателем)
  secret-store.js         ОС-хранилище секретов (DPAPI, libsecret, Keychain, файл 0600)
  builtin/                встроенные инструменты (файлы, git, shell, браузер, ПК, память…)
  …                       провайдеры, MCP, LSP, плагины, навыки, голос, куратор, трассировка
public/                   веб-интерфейс, заметки, книги, ZIM, Monaco, граф знаний, приветствие
electron/                 Electron dock-панель, трей, хоткеи, updater, захват области
Linux/                    переносимая Linux-копия (свои clipboard/fileops/notify/pc/shell/sysinfo)
arch/                     Arch-пакет: PKGBUILD, .SRCINFO, скрипты сборки и установки, README
scripts/                  сборка, иконки, проверка сборок, MCP/ACP/RTL-серверы
plugins/, skills/, tools/ примеры, RPC-клиент tools/rpc/ferst_rpc.py и встроенные расширения
test/                     smoke-тесты и unit-тесты (166 тестов)
docs/                     подробное руководство, скриншоты, дизайн-документы
```

---

## Документация

- **[Подробное руководство по возможностям](docs/README-DETAILED.md)** — 2200+ строк: все команды, API, настройки, плагины, память, голос, мини-приложения, сборка и внутреннее устройство.
- **[Linux-версия](Linux/README-LINUX.md)** — отличия Linux, зависимости, X11/Wayland, диагностика.
- **[Arch Linux пакет](arch/README.md)** — установка, пересборка через `makepkg` или Docker, проверка.
- **[Журнал изменений](CHANGELOG.md)** — основные вехи версии 1.9.0.
- **[English overview](README.en.md)** — краткое описание на английском.

---

## Лицензия

Проект распространяется под лицензией **[MIT](LICENSE)**. Вы можете использовать, изменять и распространять его, в том числе в коммерческих целях, с сохранением уведомления об авторских правах.
