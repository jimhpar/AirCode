<p align="center">
  <img src="icons/app_icon.png" alt="AirCode Logo" width="84" />
</p>

<h1 align="center">AirCode</h1>

<p align="center">
  <strong>AI-Native Desktop IDE &amp; Autonomous Coding Agent</strong><br />
  Publisher: <strong>Blackbox THC</strong> &nbsp;|&nbsp; Version: <strong>v12.6.1</strong>
</p>

---

## Overview

**AirCode** is a full-featured desktop IDE built on **Eclipse Theia (Electron)** that combines **VS Code extension compatibility** with an **Antigravity-style Right AI Panel**. It lets you code with **Offline Local `.gguf` models**, **Ollama**, **LM Studio**, or **Google AI Studio (Gemini API)**—and execute file edits, terminal commands, MCP tools, and live browser automation from a single workspace.

---

## Key Features

### 1. Full IDE & VS Code Extensions
- **Eclipse Theia + Monaco Editor:** Multi-tab code editing, syntax highlighting, workspace explorer, search, Git/SCM, and integrated PowerShell terminal.
- **VS Code Extension Host:** Supports **Open VSX Registry** and manual **`.vsix`** extension installation, pre-bundled with 88 built-in VS Code extensions (`eclipse-theia.builtin-extension-pack`).

### 2. Four Built-in AI Providers
Switch providers and models anytime from the **AirCode AI** right panel:
- **Google AI Studio (Gemini API)** (`@google/genai`) — Streaming responses, `thoughtSignature` preservation for Gemini 3.x/4.x tool calling, native multimodal input, and automatic retry on `429` / `503`.
- **Offline Local `.gguf` Folder** (`node-llama-cpp`) — Run `.gguf` models directly from any folder on your PC without Ollama or LM Studio, with model pre-loading on selection and automatic `sequence` cleanup.
- **Ollama** (`http://localhost:11434`) — Auto-discovers installed models, supports streaming, vision, and tool calling.
- **LM Studio / OpenAI-Compatible** (`http://localhost:1234`) — Connects to LM Studio or any OpenAI-compatible local server.

### 3. Antigravity-Style Right AI Panel
- **Borderless Markdown Responses:** Clean prose and syntax-formatted code blocks with one-click **Copy**.
- **Collapsible Thinking & Activity Timeline:** Reasoning blocks (`<think>...</think>`) stay collapsed by default with a live spinner (`Thinking...`) and expand on click; tool calls group into a compact `Working` / `Ran N steps` timeline.
- **Settings Integration (`Configure Models`):** Manage API keys, `.gguf` folder (with `📁 Select Folder...` picker), Ollama URL, and LM Studio URL in **Settings → Configure Models** (`~/.aircode/settings.json`).

### 4. Agentic Coding & Full PC Access
- Built-in tools: `list_dir`, `read_file`, `search_files`, `write_file`, `edit_file`, and `run_command` (with background dev-server detection for `npm run dev` / `vite` / `next dev`).
- **Safety Controls:** Toggle between **`Ask`** (Diff & Command Approval cards) and **`Auto`** mode. Supports both relative workspace paths and absolute PC paths.

### 5. Multimodal (Vision, Audio & Video)
- **Vision:** Attach images via `+ Media`, Drag & Drop, or **`Ctrl+V`** screenshot paste.
- **Audio / Mic:** Record voice commands directly via **`🎙 Mic`** (`MediaRecorder`) or attach `.mp3` / `.wav` / `.webm` files.
- **Video:** Attach video files or use the built-in **`/video-editing`** skill (`ffmpeg` / `Remotion` workflows).

### 6. Modular Skills (`SKILL.md`)
- Supports Global (`~/.aircode/skills/`) and Project (`.aircode/skills/`) skills.
- Includes a built-in **`video-editing`** skill and an in-app **Skills Manager** to enable/disable, trigger (`/skill-name`), or create new skills.

### 7. MCP Client (`@modelcontextprotocol/sdk`)
- Configured via `~/.aircode/mcp.json` and the in-app **MCP** drawer.
- Supports both **`stdio`** (local command) and **`SSE`** (remote URL) MCP servers across all AI providers.

### 8. Live Browser Agent (`puppeteer-core`)
- Launches a visible Edge/Chrome window with an injected **Visual Mouse Cursor** so you can watch navigation, clicks, typing, and scrolling in real time.
- Tools: `browser_open`, `browser_read_page`, `browser_click`, `browser_type`, `browser_scroll`.
- Includes a **Live Browser Bar** with **`⏸ Pause / Take Over`** and **`Close`** controls.

---

## Project Structure

```text
AirCode/
├── icons/
│   └── app_icon.png                      # App icon & Right Panel logo
├── packages/
│   └── aircode-ai/                       # Custom Theia extension
│       ├── package.json
│       ├── tsconfig.json
│       └── src/
│           ├── common/
│           │   └── aircode-protocol.ts   # Shared RPC & types
│           ├── electron-main/
│           │   └── aircode-electron-main-module.ts
│           ├── browser/
│           │   ├── aircode-frontend-module.ts
│           │   ├── aircode-contribution.ts
│           │   ├── aircode-preferences.ts
│           │   ├── aircode-client.ts
│           │   ├── aircode-widget.tsx
│           │   └── style/aircode.css
│           └── node/
│               ├── aircode-backend-module.ts
│               ├── aircode-backend-service.ts
│               ├── ai/                   # Gemini, Local GGUF, Ollama, LM Studio
│               ├── tools/                # IDE & Full-PC tools
│               ├── skills/               # SKILL.md manager & video-editing skill
│               ├── mcp/                  # MCP Client & mcp.json manager
│               └── browser/              # Live Browser Agent (puppeteer-core)
├── applications/
│   └── electron/                         # Eclipse Theia Electron product
│       ├── package.json
│       └── esbuild.mjs
├── start-aircode.bat                     # Windows quick launcher
├── package.json                          # Yarn workspace root
└── tsconfig.json
```

---

## Prerequisites & Setup

- **Node.js** (v20+ / v24 tested) with **Corepack / Yarn 1.22.x**
- **Visual Studio Build Tools** (Desktop development with C++) for native modules on Windows
- **Microsoft Edge** or **Google Chrome** (for Live Browser Agent)
- *(Optional)* `ffmpeg` on PATH for video editing workflows

### Install & Build

```bash
# 1. Install workspace dependencies
corepack yarn install

# 2. Download built-in VS Code extensions
corepack yarn --cwd applications/electron download:plugins

# 3. Build the extension and Electron app
corepack yarn build
```

### Run AirCode

- On Windows, double-click **`start-aircode.bat`**, or run:

```bash
corepack yarn start
```

*(If launching from an Electron-based IDE terminal, clear `ELECTRON_RUN_AS_NODE` first.)*

---

## License & Author

- **Publisher:** Blackbox THC
- **Version:** `v12.6.1`
- **License:** MIT
