# Vysper

**Stealth desktop AI interview & coding assistant (Electron + Gemini)**

Vysper is an Electron-based desktop assistant for interview and coding workflows. It uses a **manual voice-to-editable-text pipeline** (mic + best-effort system audio loopback, 16kHz PCM capture, 8kHz mono RIFF/WAV transcription upload), **multi-screenshot queuing**, and **Gemini 3.x multimodal streaming** with quota-resilient failover to deliver fast, review-before-send responses in a stealth overlay UI.

> **Important:** Use Vysper responsibly and in compliance with interview/platform policies, consent requirements, and local laws.

## Project Overview & Architecture

Vysper is built as a desktop Electron app with a main process orchestrating hotkeys, IPC, session state, and Gemini requests, plus renderer windows for the main overlay and chat UI.

- **Electron (Main + Renderer processes)**
  - **Main process (`main.js`, `src/main.js`, `src/managers/*`, `src/services/*`)**: global hotkeys, window lifecycle/visibility, screenshot queue/submit flow, IPC routing, request orchestration, streaming broadcast to windows, session/event coordination.
  - **Renderer UI (`index.html`, `chat.html`, `llm-response.html`, `src/ui/*`, `preload.js`)**: stealth main overlay, editable question inputs, chat/transcript UI, unified response rendering, queue/status badges, copy controls.
- **Node.js services (`src/services/*`, `src/core/*`, `src/config/*`)**
  - Gemini client/model orchestration, prompt/skill routing, multimodal streaming, transcription, API key rotation/failover, screenshot/OCR buffering, diagnostics/session support.
- **Voice-to-Editable-Text Pipeline (manual, no auto-answer)**
  - **Start/Stop capture:** `Alt+R` or the mic button toggles recording (manual stop only; no pause/VAD auto-submit).
  - **Capture:** Web Audio API records **16kHz PCM (in-memory)** from microphone + best-effort system audio loopback (when available).
  - **Transcription upload optimization:** captured audio is downsampled to **8kHz mono 16-bit PCM**, wrapped in a valid **44-byte RIFF/WAV header**, and sent as **`audio/wav`** for faster, reliable Gemini transcription.
  - **Editable, review-before-send flow:** transcription is inserted into editable question inputs (appendable/editable) instead of auto-answering; user reviews and submits explicitly.
  - **Two-way synchronized inputs:** main overlay question box (`#overlay-question-input`) and chat input (`#chat-input`) stay in sync across windows.
  - **Explicit submission:** `Answer` button or `Ctrl+Enter` submits the current edited question (context-aware with screenshot queue priority).
- **Google Gemini multimodal streaming (Gemini 3.x)**
  - Streaming responses for edited text prompts and queued screenshots (multimodal turns), with skill-based prompt behavior.
  - Active default priority chain (configurable via `GEMINI_MODEL`): **`gemini-3.5-flash-lite` (primary) → `gemini-3.5-flash` → `gemini-3.8-flash`** (low-quota model kept as last fallback).

## Key Features

- **Manual voice-to-editable-text workflow**
  - Record/stop manually (`Alt+R` / mic), transcribe to editable text, edit/review, then submit via `Answer` or `Ctrl+Enter`.
  - No continuous auto-VAD answering and no silent discard of speech; transcription is user-controlled and editable.
  - Two-way synced editable question inputs between overlay and chat (`#overlay-question-input`, `#chat-input`).

- **Fast, resilient transcription & generation**
  - 16kHz in-memory PCM capture with best-effort mic + system loopback mixing.
  - Automatic **8kHz mono RIFF/WAV (`audio/wav`)** downsampling/wrapping for smaller, faster transcription uploads.
  - Non-streaming transcription path with transcription timeout headroom and model/key failover for peak-traffic resilience.

- **Model pool & quota resilience (Gemini 3.x)**
  - Priority chain: **`gemini-3.5-flash-lite` → `gemini-3.5-flash` → `gemini-3.8-flash`**.
  - **15s peak-traffic timeout headroom** for live answer streaming attempts.
  - **503 fast failover** (single quick retry, then fallback) to reduce stalls during high demand.
  - **Automatic multi-API key rotation** on `429`/quota/rate-limit errors and timeouts (before retry/failover attempts), improving continuity across configured keys.

- **Single-flight request locking & clean response rendering**
  - **Strict single-flight generation locking** prevents duplicate/stale answer cards and late-response emission when submissions overlap.
  - Unified response/code rendering in the overlay with indentation-preserving streaming/copy behavior (no split/fenced code-block formatting drift).

- **Multi-screenshot queuing & multimodal problem solving**
  - Queue multiple screenshots for long/multi-part problems, then submit them together for analysis.
  - Screenshot queue flow: `Ctrl+Shift+S` to queue, `Ctrl+Enter` to submit queued screenshots (priority over question submit when queue is non-empty), `Ctrl+Shift+Backspace` to clear queue.

- **Rolling conversation memory & skill-aware prompting**
  - **Rolling 10-turn conversation memory** (capped in-memory history) for follow-up context in chat/question flows.
  - Skill-aware prompts (e.g. DSA/Programming/General/Behavioral) with context resets on skill change and manual context clear.

- **Stealth overlay workflow**
  - Toggle main overlay visibility, side chat, and question/answer workflow via global hotkeys.
  - Unified streaming response panel with copy support and queue/status indicators.

## How to Create Gemini API Keys (Step-by-Step)

1. Go to **[Google AI Studio](https://aistudio.google.com/app/apikey)**.
2. Click **Create API Key**.
3. Select **Create API key in new project**.
   - **Why a new project matters:** separate projects can provide separate quota contexts for Gemini API usage, which helps with multi-key failover rotation.
4. Copy the generated key and paste it into your `.env` as `GEMINI_API_KEY_1`.
5. (Recommended for automatic failover/quota resilience) Repeat steps 2–4 in **2–3 separate projects** and add them as:
   - `GEMINI_API_KEY_2=...`
   - `GEMINI_API_KEY_3=...`

> Vysper rotates across configured API keys automatically on quota/rate-limit conditions and timeout-driven failover paths.

## Installation & Setup

### Prerequisites
- **Node.js** (LTS recommended) and **npm**
- **Git**
- A working microphone (system audio loopback availability depends on OS/device/permissions)
- Internet access for Gemini API requests

### Commands

```bash
git clone https://github.com/SEREDDYLOKESH/Vysper.git
cd Vysper
npm install
cp env.example .env
```

On Windows PowerShell, if `cp` is unavailable you can use:

```powershell
Copy-Item env.example .env
```

### Configure `.env`

Open `.env` and set your Gemini API keys (and optional model override):

```env
GEMINI_API_KEY_1=your_primary_key_here
GEMINI_API_KEY_2=your_backup_key_here
GEMINI_API_KEY_3=your_third_key_here
GEMINI_MODEL=gemini-3.5-flash-lite
```

- `GEMINI_API_KEY_1` is required for normal Gemini-powered responses.
- `GEMINI_API_KEY_2` / `GEMINI_API_KEY_3` are optional but recommended for automatic failover rotation.
- `GEMINI_MODEL` defaults to `gemini-3.5-flash-lite` in `env.example` (current low-latency Gemini 3.x default). You can override it with another Gemini model available to your key/project.

### Run the app

```bash
npm start
```

### Build/package desktop executables

```bash
npm run dist:win
npm run dist:mac
```

> Build output/configuration depends on the project’s Electron packaging setup (`electron-builder` scripts/config in this repository). On macOS, packaging/signing requirements may apply depending on your environment.

## Complete Global Hotkeys & Controls

| Hotkey | Action |
| --- | --- |
| `Ctrl + Shift + H` | Toggle full main overlay visibility (header/toolbar + response UI) |
| `Ctrl + Shift + C` | Toggle side chat/transcription window |
| `Ctrl + Shift + S` | Capture and queue a screenshot (supports multiple screenshots) |
| `Ctrl + Enter` | Context-aware submit: submit queued screenshots if present; otherwise submit current synced/editable question |
| `Ctrl + Shift + Backspace` | Clear queued screenshots |
| `Alt + R` | Start/Stop manual voice recording and transcribe to editable question text (no auto-answer) |
| `Ctrl + Shift + X` | Clear conversation context / start a new topic |
| `Ctrl + Shift + D` | Run diagnostics explicitly (on-demand; no automatic background diagnostics pings) |

### Additional useful controls
- `Ctrl + Shift + Y` — Copy the current main overlay response/code (exact text)
- `Ctrl + Shift + Enter` / `Ctrl + Shift + Return` — Submit queued screenshots (equivalent screenshot-submit action)
- `Answer` button (overlay/chat UI) — Submit the current edited question text

## Notes on Privacy, Permissions, and Reliability

- **Microphone / desktop capture permissions** may be required depending on your OS and Electron runtime behavior.
- **System audio loopback** availability is best-effort and may vary by platform/device setup.
- **Model availability** can vary by account/project/region; if you encounter model-not-found errors, set `GEMINI_MODEL` to a model available to your key/project.
- **Diagnostics are explicit** (`Ctrl + Shift + D`) to avoid automatic background API calls and conserve free-tier quota.
- **Do not commit `.env`** or API keys. This repository includes `.gitignore` rules and `env.example` placeholders for safe setup.

## Repository
- GitHub: https://github.com/SEREDDYLOKESH/Vysper
