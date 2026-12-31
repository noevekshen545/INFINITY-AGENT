# ♾️ INFINITY-AGENT

<p align="center">
  <img src="docs/images/banner.png" alt="INFINITY-AGENT — local AI agent with tools, memory and an Electron dock panel" width="100%">
</p>

**INFINITY-AGENT** is a local-first AI agent for Windows and Linux with a modern web UI and an **Electron dock panel**. It combines a streaming chat with visible reasoning and tool calls, built-in tools and skills, MCP servers, sub-agents, cron, an embedded browser, plugins, mini-apps with their own SDK, and **next-generation memory** (SQLite FTS5, versioned facts, summary tree, HRR/VSA associations, knowledge graph).

It works with **any OpenAI-compatible API** — a local engine (LM Studio, Ollama, llama.cpp, vLLM, Jan, Basalt…) or a cloud provider (OpenAI, OpenRouter, DeepSeek, Groq, Together…). The backend is pure Node.js with **zero runtime dependencies**; Electron is optional and only needed for the dock panel. Your data, keys and memory stay on your machine.

> Русская версия с подробными скриншотами и описанием: **[README.md](README.md)**. Полное руководство: **[docs/README-DETAILED.md](docs/README-DETAILED.md)** (на русском).

## Screenshots

![Main chat with the expanded Agent Work feed](docs/images/01-main-chat.png)

| | |
|---|---|
| **Chat dialog**<br>![Chat dialog](docs/images/02-chat-dialog.png) | **Models & profiles**<br>![Settings → Model](docs/images/03-settings-models.png) |
| **Agent capabilities**<br>![Settings → Capabilities](docs/images/04-settings-capabilities.png) | **Mini-apps**<br>![Mini-apps](docs/images/05-miniapps.png) |
| **Agent memory**<br>![Memory panel](docs/images/06-memory.png) | **First-run setup**<br>![Welcome screen](docs/images/07-welcome-light.png) |

## Highlights

- **Streaming chat** with markdown, a separate reasoning block and a collapsible **Agent Work** feed summarising tool calls, reasoning, errors and duration.
- **Slash commands** — `/goal`, `/plan`, `/review`, `/refine`, `/learn`, `/init`, `/btw`, `/bg`, `/steer`, `/queue`, `/compact`, `/loop`, `/undo`, `/redo`, `/branch`, `/model`, `/reasoning`, `/yolo`, `/persona`, `/export`, `/backup`, `/rollback`, `/status`, `/usage`, `/help` and skill-defined commands.
- **Memory** — SQLite FTS5 + BM25, versioned facts (`subject · attribute = value`), summary tree (`turn → session → topic`), HRR/VSA associations, background auto-reflection, project memory `agent.md`, interactive knowledge graph, optional embeddings and external vector engines (Qdrant, Chroma, Weaviate, Pinecone, custom HTTP). Falls back to TF-IDF when `node:sqlite` is unavailable.
- **Tools** — files & edits, code search, terminal and background processes, git (including worktrees), browser panel, web search / HTTP, LSP diagnostics, codebase & git index, agent-created tools (`tools/*.js|*.py`), **ToolForge**, skills, plugins, **MCP** client/server, ACP server.
- **RPC scripts (zero-context-cost turns)** — `run_rpc_script` runs a Python script that can call any agent tool via `from ferst_rpc import call, try_call, list_tools`. Intermediate calls and their results never enter the chat context: the model only receives `exit_code`, script `stdout`/`stderr` and a compact call summary. Nested calls still go through permissions, confirmations, hooks, snapshots and audit; regular tool-calls remain available.
- **Automatic edit verification** — after `write_file` / `edit_file` / `multi_edit` on code files, LSP (or built-in JS/JSON/Python checking) runs automatically and appends errors to the tool result, so the model fixes them immediately without an extra step. Warnings stay out of context; disabled together with LSP.
- **Prompt-cache discipline** — a stable system prompt plus append-only history; memories, skills, library snippets, `agent.md`, hints and date/time are attached at the end of the current user message so KV/prompt caches stay warm.
- **Connectivity-ranked repo map** — `codebase_map` ranks files and key symbols by cross-file references (graph-style, zero dependencies), putting the most connected entry points first.
- **Code map visualization** — a button in the browser panel opens an interactive **Code Map** with four modes: **Link graph** (node size = importance, color = top folder), **Treemap**, **Orbit** (radial dependency map: files grouped by folder arcs, glowing links through the centre, zoom and pan) and **Prism** (architectural layers: folder columns with file cards and link ribbons), plus file/symbol search, filters (hide tests/docs, only connected), a details panel with symbols and incoming/outgoing links, open-in-editor action, and SVG/HTML export via `GET /api/code-index/graph`.
- **Agentic workflows** — Plan/Build modes, reasoning effort, unlimited steps with loop detection and task completion enforcement, message queue, parallel sessions, isolated **profiles**, **bots & roles** (including group chat), **Curator**, named **sub-agent roles** (`reviewer`, `researcher`, `tester`, `coder`, custom `.ferst/agents/*.md`), worktree isolation, cron/background jobs, live conversation and persona.
- **Models** — shared registry of local/cloud models, **OpenCode model import**, **Hermes Agent backend**, per-action models (compression, reflection, sub-agents), fallback chains, daily budgets, token/cost accounting, prompt caching, network retries and stream continuation.
- **Mini-apps** — notes, books, ZIM reader, Monaco editor and custom mini-apps with the **MiniApp SDK** (`window.ferst.ask`, `ferst.agent.askStream`, `ferst.agent.sendToChat`), `/miniapp-api/*` routes, widgets and WinBox windows.
- **Electron dock panel** — frameless always-on-top window, collapse by top bar, tray icon, global hotkey **Alt+Z** (fallback Ctrl+Shift+Space), embedded browser. A full web UI is also available without Electron.
- **Security** — localhost-only by default, API token (`X-Ferst-Token`), Origin/CSRF checks, permission policy (`ask` / `auto` / `readonly` + allow/deny rules), audit log, OS secret store (Windows DPAPI, libsecret, macOS Keychain, `0600` file fallback), shell sandbox (Docker / `bwrap`), file snapshots & rollback, unified checkpoints, trace/replay/eval, hooks and event triggers.
- **Computer control** — windows, mouse, keyboard, screenshots, OCR, clipboard, notifications, `system_info`, launching apps, trash (Windows and Linux X11/Wayland where supported).

## Download

All assets are attached to the **[v1.9.0 release](https://github.com/noevekshen545/INFINITY-AGENT/releases/tag/v1.9.0)**:

| Platform | File | Notes |
|---|---|---|
| Windows | `INFINITY-AGENT-1.9.0-setup.exe` | NSIS installer with Start Menu / Desktop shortcuts |
| Windows | `INFINITY-AGENT-1.9.0-portable.exe` | Portable single executable |
| Linux | `INFINITY-AGENT-1.9.0-x86_64.AppImage` | `chmod +x`, run directly (use `--appimage-extract-and-run` without fuse2) |
| Arch Linux | `infinity-agent-1.9.0-1-x86_64.pkg.tar.zst` | `sudo pacman -U …`, package details in [`arch/README.md`](arch/README.md) |
| All | `SHA256SUMS.txt` | SHA-256 checksums |

> The Windows builds are not code-signed with a commercial certificate, so SmartScreen may warn about an unknown publisher. You can provide your own signing credentials when building (`electron-builder.config.js`).

## Run from source

Requires **Node.js ≥ 18** (Node 22 LTS recommended; SQLite memory uses built-in `node:sqlite` on Node 22.5+, older versions automatically use the TF-IDF fallback).

```bash
git clone https://github.com/noevekshen545/INFINITY-AGENT.git
cd INFINITY-AGENT

node server.js        # web UI → http://localhost:3000 (no dependencies needed)
npm install           # optional: Electron for the dock panel
npm run dock          # Electron dock panel
npm test              # smoke + 166 unit tests (165 pass, 1 skip)
```

Linux portable copy:

```bash
cd Linux
chmod +x install.sh start.sh
./install.sh --with-deps
./start.sh              # dock panel
./start.sh web          # web UI only
```

## Security notes

- The server binds to `127.0.0.1:3000` by default (`HOST=0.0.0.0` requires the API token).
- Every `/api/*` request except `/api/health` needs `data/api-token` via `X-Ferst-Token` or `Authorization: Bearer …`; cross-site requests are rejected.
- Dangerous tools require explicit confirmation in the chat; permission modes and allow/deny rules are configurable.
- API keys and `tokenSecret` are stored in the OS secret store (with a file fallback on headless systems) and masked in API responses and audit logs.
- No telemetry. Network requests only go to your configured model provider and to tools you explicitly invoke.

Legacy FerstAgent user data (`%APPDATA%\FerstAgent\runtime\data`, `~/.config/FerstAgent/runtime/data`) is picked up automatically; fresh installs use `INFINITY-AGENT` directories. Technical identifiers (`X-Ferst-*` headers, `FERST_*` env vars, `FERSTAGENT-TOOL` marker) are kept for backward compatibility.

## Project layout

```text
server.js     HTTP/SSE API, MiniApp API, chat orchestration, settings
src/          agent loop, memory, tools, providers, MCP, LSP, plugins, voice, curator…
public/       web UI, notes/books/ZIM, Monaco, knowledge graph, onboarding
electron/     dock window, tray, hotkeys, updater, region capture
Linux/        portable Linux copy with platform-specific implementations
arch/         Arch PKGBUILD, .SRCINFO, build/install scripts, README
scripts/      build, icons, verification, MCP/ACP/RL servers
test/         smoke and unit tests (166 tests)
docs/         detailed Russian guide, screenshots, design docs
```

## Documentation

- **[README.md (Russian)](README.md)** — full showcase with screenshots and installation instructions.
- **[Detailed feature guide (Russian)](docs/README-DETAILED.md)** — 2200+ lines covering commands, APIs, settings, plugins, memory, voice, mini-apps, builds and internals.
- **[Linux notes](Linux/README-LINUX.md)** and **[Arch package](arch/README.md)**.
- **[Changelog](CHANGELOG.md)**.

## License

**[MIT](LICENSE)** © 2026 INFINITY-AGENT contributors.
