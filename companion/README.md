# Z-Operator Local Download Bridge (Windows Companion)

This lightweight local companion saves approved downloads and generated reports from Z-Operator directly into your Windows **Downloads** (or **Documents** / **Desktop**) folder without exposing your PC to the public internet.

## Requirements
- Windows 10/11 (also works on macOS/Linux)
- Node.js 18+ (`https://nodejs.org/`) — zero npm packages needed.

## Setup (Takes 30 Seconds)
1. Download `z-operator-bridge.mjs` and `start-windows.bat` from **Z-Operator → Downloads** into the same folder on your PC.
2. Double-click `start-windows.bat` (or run `node z-operator-bridge.mjs` in PowerShell / Command Prompt).
3. Keep that console window open. You can verify it is alive by opening `http://127.0.0.1:47821` in your browser.
4. Copy the **Pairing Token** printed in the console window.
5. Paste it into **Z-Operator → Downloads → Pairing Token** and click **Verify & Connect**.
6. Choose your destination folder (e.g., `Downloads`, `Downloads/Z-Operator`, `Documents`, or `Desktop`) and duplicate filename rule (`Rename`, `Overwrite`, or `Skip`).

## Optional Custom Folder & Custom Domain Origin
To save into a custom folder:
```bat
node z-operator-bridge.mjs --dir="D:\MyResearch"
```
If you open Z-Operator on a custom domain not listed by default, allow that exact origin:
```bat
node z-operator-bridge.mjs --allow-origin="https://your-zoperator-domain.example"
```

## Troubleshooting HTTPS → Localhost Restrictions
- If Z-Operator shows **Local companion unreachable** even while the console window is running:
  - In Chrome/Edge, click the lock/settings icon in the address bar and allow **Local network access** for the Z-Operator site.
  - If viewing Z-Operator inside an embedded preview frame, open the app directly in its own browser tab.
  - **Recommended alternative (no port needed):** Click **Choose Local Folder** inside **Z-Operator → Downloads** (Chrome/Edge). This uses the browser's built-in **File System Access API** to save directly into your chosen Windows folder over HTTPS with SHA-256 verification and duplicate handling — no localhost companion or firewall rule required.
  - Standard **Browser Download** fallback is always available on every browser.

## Security
- Binds strictly to `127.0.0.1:47821` (localhost only — never reachable from the internet or other devices on your network).
- Every transfer and `/config` request requires your random per-session Pairing Token.
- Only explicit origins are allowed (never wildcard `*`).
- All filenames and subfolders are sanitized and confined strictly inside your allowed destination folder.
- Every file with a checksum is verified via SHA-256 before saving.
