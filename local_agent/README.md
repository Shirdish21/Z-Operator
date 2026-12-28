# Z-Operator Windows Local Computer Agent

This directory contains the isolated, local-only Python service architecture for extending Z-Operator into a Windows desktop-control agent.

## Status (Honest Summary)
- **Implemented now**:
  - Loopback-only FastAPI host (`127.0.0.1:47825`)
  - Constant-time Bearer token auth (`ZOP_LOCAL_AGENT_TOKEN`)
  - Strict origin allowlist and path-confinement security checks
  - Typed capability interfaces (`interfaces.py`) matching `server/localComputerAgent.ts`
  - `/health` and `/v1/capabilities` reporting real implemented capability flags (currently all `false`)
  - Windows virtual-environment launcher (`start-windows.bat`)
- **Not yet implemented (returns HTTP 501 `Not Implemented`)**:
  - Desktop screenshot capture (`mss`, `Pillow`)
  - Mouse control (`pyautogui`)
  - Keyboard control (`pyautogui`)
  - Application management (`psutil`, `pygetwindow`)
  - File operations (confined to allowlisted roots)
  - Media / audio volume controls (`pycaw`)

No handler simulates or mocks desktop actions.

## Setup on Windows
1. Install Python 3.11+ and check **Add Python to PATH**.
2. Copy `local_agent\.env.example` to `local_agent\.env`.
3. Generate a random pairing token and set the **same** `ZOP_LOCAL_AGENT_TOKEN` in both:
   - project root `.env`
   - `local_agent\.env`
4. Run `local_agent\start-windows.bat`.
5. Set `ZOP_EXECUTION_MODE=local` and `ZOP_LOCAL_AGENT_ENABLED=true` in root `.env`.
6. Restart Z-Operator and check `GET http://127.0.0.1:3000/api/runtime/status` (while signed in).

## Next Implementation Steps on Windows
Create provider modules under `local_agent/providers/` implementing the protocols in `interfaces.py`, wire them into `agent_server.py`, flip each flag in `CAPABILITIES_STATUS` to `True` only after testing on a real Windows desktop, and require human approval inside Z-Operator before destructive file, app-close, or input actions.
