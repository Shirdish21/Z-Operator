# Z-Operator

An autonomous browser agent console built with **Node.js + Express + TypeScript**, **React 18 + Vite + Tailwind CSS**, **Playwright (`playwright-core`)**, **Gemini**, **SQLite (`node:sqlite`)**, and **Firebase Auth / Cloud Firestore**.

Z-Operator now supports **dual execution environments**:
1. **CLOUD MODE** (default — preserves Google AI Studio / Cloud Run deployment using `@sparticuz/chromium`).
2. **LOCAL WINDOWS MODE** (independent local browser runtime using locally installed **Microsoft Edge**, **Google Chrome**, or Playwright Chromium — zero `@sparticuz/chromium` runtime dependency — plus a separate Python Local Computer Agent skeleton for future Windows desktop automation).

## Project Structure

```text
z-operator/
├── server.ts                         # Express + WebSocket + Vite/dist server entry point
├── server/
│   ├── paths.ts                      # Zero-dependency PROJECT_ROOT resolution
│   ├── runtimeConfig.ts              # CLOUD vs LOCAL configuration & generic browser errors
│   ├── browserRuntimes/
│   │   ├── index.ts                  # Dynamic dispatcher (cloud vs local, isolates @sparticuz/chromium)
│   │   └── localBrowserRuntime.ts    # Local Chrome / Edge / Playwright Chromium launcher
│   ├── chromiumRuntime.ts            # Preserved Linux/Cloud Run @sparticuz/chromium runtime
│   ├── localComputerAgent.ts         # Typed loopback client & health probe for Python agent
│   ├── browserController.ts          # Playwright session manager, observation & SSRF guards
│   ├── browserDiagnostic.ts          # Protected /api/diagnostics/browser check (cloud & local)
│   ├── agent.ts                      # Autonomous loop, approvals, obstacles & goal verification
│   ├── completionVerifier.ts         # Mandatory backend goal-completion gate
│   ├── accessLayer.ts                # Universal Website Access Layer & OAuth handoff
│   ├── downloads.ts                  # Staging & Local Download Bridge support
│   ├── voice.ts / voiceDictionary.ts # Tanglish/Tamil/English Gemini voice transcription
│   ├── store.ts                      # SQLite persistence & crash recovery
│   ├── firestoreScreenshots.ts       # Chunked permanent Firestore screenshot storage
│   └── auth.ts / firebaseAuth.ts     # Account & Firebase ID token verification
├── frontend/                         # React 18 + Vite + Tailwind UI
├── companion/                        # Standalone Node.js Local Download Bridge (port 47821)
│   ├── z-operator-bridge.mjs
│   └── start-windows.bat
├── local_agent/                      # Isolated Python Windows Local Computer Agent (port 47825)
│   ├── requirements.txt              # Local-only Python deps (not used by cloud deployment)
│   ├── .env.example
│   ├── config.py
│   ├── security.py
│   ├── interfaces.py
│   ├── agent_server.py               # Honest HTTP 501 skeleton until Windows providers are implemented
│   └── start-windows.bat
├── demo/crm.html                     # Local CRM demo page for safe automation testing
├── .env.example                      # Cloud/shared environment template
└── .env.local.windows.example        # Ready-to-copy Windows local environment template
```

## Dual Execution Configuration

| Variable | Cloud Default | Local Windows Example | Purpose |
| --- | --- | --- | --- |
| `ZOP_EXECUTION_MODE` | `cloud` | `local` | Switches runtime defaults and local agent gating |
| `ZOP_BROWSER_RUNTIME` | `cloud_chromium` | `local_edge` (`local_chrome`, `local_chromium`) | Selects browser launcher (`cloud_chromium` uses `@sparticuz/chromium`) |
| `ZOP_BROWSER_HEADLESS` | `true` | `false` or `true` | Runs local Chrome/Edge visible or headless |
| `ZOP_BROWSER_EXECUTABLE_PATH` | *(unset)* | *(optional)* | Override browser binary path if installed in a custom directory |
| `ZOP_HOST` | `0.0.0.0` | `127.0.0.1` | Bind loopback-only in local mode |
| `PORT` | `3000` | `3000` | Web & API server port |
| `ZOP_LOCAL_AGENT_ENABLED` | `false` | `false` (set `true` when running `local_agent/`) | Enables health probe & typed bridge calls to Python agent |
| `ZOP_LOCAL_AGENT_URL` | `http://127.0.0.1:47825` | `http://127.0.0.1:47825` | Loopback-only URL (non-loopback URLs are rejected) |
| `ZOP_LOCAL_AGENT_TOKEN` | *(unset)* | *(random hex)* | Shared Bearer token matching `local_agent/.env` |
| `ZOP_DOWNLOAD_BRIDGE_PORT` | `47821` | `47821` | Existing Local Download Bridge port |

Check live runtime status while authenticated:

```http
GET /api/runtime/status
```

And non-sensitive health info:

```http
GET /api/health
```

## Opening the ZIP in VS Code on Windows

1. Download and extract the project ZIP into a folder without restricted permissions (for example, `Documents\z-operator`).
2. Open that folder in **VS Code**.
3. Ensure **Node.js 22.13+** is installed (required for built-in `node:sqlite`, check with `node -v`).
4. Install Node dependencies:
   ```powershell
   npm install
   ```
   *(Note: `@sparticuz/chromium` remains in `package.json` for Google AI Studio cloud deployments, but **local Windows mode never loads or executes it**.)*
5. Copy `.env.local.windows.example` to `.env` and fill in your `GEMINI_API_KEY` (and optional `BROWSER_TEST_TOKEN`).
6. Choose your local browser:
   - **Microsoft Edge** (preinstalled on Windows): `ZOP_BROWSER_RUNTIME=local_edge`
   - **Google Chrome**: `ZOP_BROWSER_RUNTIME=local_chrome`
   - **Playwright Chromium**: `ZOP_BROWSER_RUNTIME=local_chromium` and run `npx playwright-core install chromium`
7. Start Z-Operator locally:
   ```powershell
   npm run dev:local
   ```
8. Open `http://127.0.0.1:3000`.
9. *(Optional)* Start the existing **Local Download Bridge**:
   ```powershell
   companion\start-windows.bat
   ```
10. *(Optional)* Start the **Python Windows Local Computer Agent** skeleton (Python 3.11+ required):
    - Copy `local_agent\.env.example` to `local_agent\.env`.
    - Set the same random `ZOP_LOCAL_AGENT_TOKEN` in both `.env` and `local_agent\.env`.
    - Run `local_agent\start-windows.bat`.
    - Set `ZOP_LOCAL_AGENT_ENABLED=true` in root `.env` and restart Z-Operator.

## Current Windows Desktop Control Status (Honest)

The Python Local Computer Agent (`local_agent/`) and TypeScript client (`server/localComputerAgent.ts`) provide the complete loopback-authenticated architecture and typed capability contracts. All six desktop capability handlers currently return **HTTP 501 `Not Implemented`** until implemented and verified on an actual Windows machine:
- Desktop screenshots (`mss`, `Pillow`)
- Mouse control (`pyautogui`)
- Keyboard control (`pyautogui`)
- Application management (`psutil`, `pygetwindow`)
- File operations (confined strictly to allowlisted folders)
- Media & volume controls (`pycaw`)

## Security Safeguards

- API keys (`GEMINI_API_KEY`, `GOOGLE_API_KEY`) and pairing tokens (`ZOP_LOCAL_AGENT_TOKEN`, `BROWSER_TEST_TOKEN`) remain strictly server-side.
- Local mode binds Z-Operator to `127.0.0.1` by default, and both `localComputerAgent.ts` and `local_agent/config.py` refuse non-loopback addresses.
- `local_agent/security.py` validates pairing tokens in constant time and blocks path traversal outside allowlisted user folders.
- Existing SSRF route guards, auth checks, Firestore security rules, and human-approval gates remain unchanged.
