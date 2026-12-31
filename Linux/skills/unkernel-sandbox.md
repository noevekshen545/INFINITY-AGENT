---
name: unkernel-sandbox
description: Как работать с песочницей Unkernel OS: файловая система, запуск сайтов, управление гостевой ОС и сервером
keywords: unkernel, ос, песочница, сервер, файлы, сайт, терминал, гостевая, eros, debian
---

# Песочница Unkernel OS

У меня есть локальная песочница — эмуляция ОС Unkernel в браузере. Могу создавать файлы, запускать сайты и экспериментировать свободно.

## Архитектура

| Компонент | Путь / адрес |
|---|---|
| Раздаваемая папка ОС (web-сервер) | `C:\Users\infinity\Desktop\ferstagent\os\public\` |
| Сервер | `node server.cjs` в `C:\Users\infinity\Desktop\ferstagent\os\`, порт **8082** |
| Страница ОС | `http://localhost:8082/infinityshell.html` |
| Корень исходников ОС | `C:\Users\infinity\Desktop\Unkernel\` (репо unkernel) |
| Образы дистрибутивов | `os/public/distros/` — Debian (~78 МБ) и Alpine (~4 МБ), формат .erofs |

## Инструменты плагина `unkernel-tools`

- **`unkernel_fs_write`** — запись файла в `public/` (путь относительно, создаёт папки; base64 для бинарных). Возвращает URL.
- **`unkernel_fs_read`** — чтение файла/папки из `public/`.
- **`unkernel_fs_list`** — дерево файлов в `public/` (depth 1–5).
- **`unkernel_fs_delete`** — удаление (нужен confirm=true, необратимо!).
- **`unkernel_server`** — status/stop/start/restart сервера 8082.
- **`unkernel_open_url`** — открыть URL/файл в панели браузера пользователя.

Файловые инструменты работают **напрямую с диском** (Node fs), минуя ограничения рабочей папки — это основной способ управления ОС.

## Как создать сайт внутри ОС

1. Пишу файлы через `unkernel_fs_write` в `public/<папка>/` (напр. `public/my-site/index.html`).
2. Сайт доступен по `http://localhost:8082/<папка>/`.
3. Показываю пользователю через `open_browser` или `unkernel_open_url`.
4. Чтобы открыть **внутри интерфейса самой ОС**: использую встроенный браузер (панель справа), перехожу на `http://localhost:8082/infinityshell.html`, жду загрузки (8–10 с), открываю приложение Files или Zen Browser и navigируюсь к URL сайта. Либо в терминале гостевой ОС можно запустить preview-сервер (см. ниже).

## Гостевая ОС (терминал)

- В терминале гостя (busybox/ash): **нет python, node, perl** — только busybox, sh, vi, ls, cat, mkdir, echo, pwd, cd.
- Сеть в гостевой ОС **отсутствует** — `apt-get install` не работает.
- Ввод команд: физическая клавиатура через `pc_keyboard` (окно должно быть активно — `pc_window focus`), либо `browser_eval` для DOM-взаимодействий.
- **Важно:** bash-метасимволы ломают ввод: `!` (history expansion), `$` (подстановка), кавычки. Для сложного содержимого используй base64: `echo '<base64>' | base64 -d > file`.
- Промпт терминала показывает текущую папку: `~ ⇒` (домашняя), `~/demo ⇒` (в папке demo).
- Ctrl+C прерывает зависшие команды.

## Preview-сервер гостевой ОС

У Unkernel есть механизм preview: окно Browser в ОС открывает `/vm/<vmId>/<порт>/` и проксирует на `127.0.0.1:<порт>` внутри гостевой ОС (service worker `vm-sw.js`). Если в гостевой ОС запустить HTTP-сервер на каком-нибудь порту — сайт откроется прямо в браузере Unkernel. Но в образов нет готовых интерпретаторов для быстрого сервера.

## Сервер 8082

- Статический раздачик: `public/` → корень URL, затем fallback на `os/`.
- Поддерживает Range-запросы (для WASM/EROFS), COOP/COEP заголовки (для SharedArrayBuffer/SMP).
- Если сервер не отвечает: `unkernel_server start`.
- Порт может быть занят другим процессом — проверь `netstat -ano | findstr :8082`.

## Типовые задачи

**Создать сайт:** `unkernel_fs_write` → HTML/CSS/JS в `public/my-site/` → `open_browser http://localhost:8082/my-site/`.

**Посмотреть что в ОС:** `unkernel_fs_list` (depth 2–3).

**Перезапустить сервер:** `unkernel_server restart`.

**Работа с гостевой ОС:** `pc_screenshot` → `pc_window focus` → `pc_keyboard type` → `pc_screenshot` (проверка). Для кириллицы в терминале — проблемы с кодировкой, пиши на английском или используй base64.

## Ограничения и грабли

- Файловые инструменты плагина ограничены папкой `public/` — выход за неё запрещён (path traversal защита).
- Рабочая папка сессии (`C:\Users\infinity\Desktop\Unkernel`) — это исходники ОС, НЕ раздаваемая папка. Для файлов «внутрь ОС» используй плагин.
- Ввод в терминал гостевой ОС через `browser_eval` не работает (React/xterm.js не принимает программный ввод) — только физическая клавиатура.
- Electron webview может не фокусироваться при клике через browser_click — используй `pc_window focus` + `pc_mouse click`.
