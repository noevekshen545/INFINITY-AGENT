---
name: diagnostics
description: Диагностика работоспособности INFINITY-AGENT и его компонентов
keywords: ошибка, не работает, падает, тест, проверка, диагностика, статус, сломался
---

# Процедура диагностики

1. Запусти тесты ядра: `npm test` (smoke `test/smoke.js` + unit `test/unit.test.js`). Smoke проверяет загрузку модулей,
   инструменты, память, cron, MCP и защиту ядра; unit — разрешения, снапшоты, git, бэкапы, embeddings, цикл агента
   и инструменты (multi_edit, файловые операции, read_document, download_file, навыки, system_info).
2. Проверь, что сервер жив: `curl http://localhost:3000/api/health` → `{"ok":true}` (этот адрес не требует токена).
   Остальной API требует токен из `data/api-token` в заголовке `X-Ferst-Token`:
   `curl -H "X-Ferst-Token: <токен>" http://localhost:3000/api/status` — смотри `engine.ok` (движок),
   `toolErrors` (ошибки инструментов), `evolution.pendingProposals`, `permissions.mode`, `usage.total`.
3. Если движок недоступен: убедись, что процесс слушает порт из `settings.baseUrl` (`netstat -ano | findstr :8080`);
   предложи пользователю проверить движок. Сервер INFINITY-AGENT по умолчанию слушает только `127.0.0.1`.
4. Если инструмент падает: прочитай его код (`read_file`), проверь журнал `data/audit.jsonl` (что было вызвано и с каким
   результатом), найди причину. Для ядра (`server.js`, `src/`, `public/`, `test/`) — только `propose_change`;
   для `tools/*.js|py` и плагинов — правка через `edit_file`/`create_tool` (в режиме подтверждений — с одобрения пользователя).
5. Если сервер не стартует после обновления: проверь `data/logs/server.log`, синтаксис `node --check server.js`,
   права на `data/api-token` и валидность `data/settings.json`.
6. Доложи пользователю краткий отчёт: что проверено, что ок, что сломано, что предложено.
