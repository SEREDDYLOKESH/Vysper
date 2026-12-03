# Vysper

**Stealth desktop interview & coding assistant (Electron + Gemini 3.x)**

Vysper is a Windows-focused Electron desktop app that pairs a **Frontend Control Dashboard** with a **Unified Stealth Overlay**. It captures interview audio/screenshots, transcribes speech into editable text, and streams grounded, first-person answers using a low-latency Gemini 3.x model pool with multi-key failover.

> **Responsible use:** Use Vysper only in compliance with interview/platform policies, consent requirements, and local laws.

## Unified Stealth Overlay & Frontend Control Dashboard

Vysper uses a two-window architecture:

### 1) Frontend Control Dashboard (`dashboard.html`)
- Manage multiple company-tailored resumes (`.pdf`, `.docx`, `.txt`) with named profiles and an active resume selector.
- Store target company, role, location, and job/notes context.
- Save Gemini API keys (primary + backup keys) for runtime failover.
- Launch/focus the stealth overlay.
- Profile/context is persisted locally in `vysper-profile.json` (user data; ignored by git) and applied at startup so context is active from Question #1.

### 2) Unified Main Overlay (`llm-response.html`)
- Always-on-top stealth overlay with append-only Q&A stream.
- Inline manual question input (editable, review-before-send).
- Controls: `📷` screenshot queue, `🎤` push-to-record mic, `Copy`, `Setup`, `✕ Quit`, and a `⋮⋮` drag handle.
- Click-through/stealth-friendly behavior with content protection and default cursor handling to reduce screen-sharing artifacts.

## Voice Capture & Sub-Second Grounded Responses

- **Manual voice-to-text (no auto-answer):** `Alt+R` or `🎤` starts/stops recording. Speech is transcribed into the editable question box; you review/edit before sending.
- **Audio pipeline:** 16kHz in-memory PCM capture (mic + best-effort system audio loopback) → downsample to 8kHz mono 16-bit PCM → wrap as 44-byte RIFF/WAV → send as `audio/wav`.
- **Silence/hallucination guards:** RMS silence gating skips silent/too-short audio; transcription prompt enforces verbatim output and `[SILENCE]` for silence/noise.
- **Grounded answers:** Responses are first-person and proportional to question scope, grounded in the active resume and target company/role context (no fabricated projects).
- **Gemini 3.x failover pool:** `gemini-3.5-flash-lite` → `gemini-3.5-flash` → `gemini-3.8-flash`.
- **Quota/resilience:** multi-API key rotation on quota/rate-limit/timeout paths, 15s live-stream timeout headroom, 503 fast failover, and strict single-flight generation to prevent stale duplicate responses.

## Screenshots & Q&A Workflow

- `Ctrl+Shift+S` — queue screenshot (multi-screenshot supported)
- `Ctrl+Enter` — context-aware submit: queued screenshots take priority; otherwise submits current edited question
- `Ctrl+Shift+Backspace` — clear screenshot queue
- `Enter` / `Chat` — submit edited question
- `Alt+R` — start/stop mic recording and transcribe into editable question input
- `Ctrl+Shift+H` — toggle overlay visibility
- `Ctrl+Shift+X` — clear conversation context / start new topic
- `Ctrl+Shift+Y` — copy latest answer
- `Ctrl+Shift+D` — run diagnostics (on-demand)

## Setup (Development)

### Prerequisites
- Node.js (LTS) + npm
- Git
- Microphone permissions (system audio loopback is best-effort)
- Gemini API key(s)

### Install
```bash
git clone https://github.com/SEREDDYLOKESH/Vysper.git
cd Vysper
npm install
cp env.example .env
```

Windows PowerShell:
```powershell
Copy-Item env.example .env
```

### Configure API Keys
Set keys in `.env` (or via Dashboard API Key Manager):

```env
GEMINI_API_KEY_1=your_primary_key_here
GEMINI_API_KEY_2=your_backup_key_here
GEMINI_API_KEY_3=your_third_key_here
GEMINI_MODEL=gemini-3.5-flash-lite
```

Create keys in [Google AI Studio](https://aistudio.google.com/app/apikey). Use separate projects for backup keys to improve quota/failover resilience.

### Run
```bash
npm start
```

## Building & Running Standalone Windows `.exe`

Vysper uses `electron-builder` for packaging.

```bash
npm run dist:win
```

Build artifacts are generated in `dist/`:

- **`Vysper Setup 1.0.0.exe`** — NSIS installer
- **`Vysper 1.0.0.exe`** — portable executable (no install required)
- `dist/win-unpacked/` — unpacked app directory

> Note: `dist/`, `.env`, `node_modules/`, and local `vysper-profile.json` are ignored by git. If Windows symlink privilege errors occur during `winCodeSign` extraction, run with `$env:CSC_IDENTITY_AUTO_DISCOVERY='false'; npm run dist:win` (and pre-extract cache with 7zip `-snld` if needed).

## Security & Local Data

- **Never commit `.env` or API keys.** Use `env.example` as template.
- **Local profile data** (`vysper-profile.json` in app user data) may contain resume/company details; it is git-ignored.
- **Build outputs** (`dist/`, `build/`) and `node_modules/` are git-ignored.

## Repository

- GitHub: https://github.com/SEREDDYLOKESH/Vysper
