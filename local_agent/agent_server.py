"""Loopback-only FastAPI host for the Z-Operator Windows Local Computer Agent.

IMPORTANT:
- This service is a clean architectural skeleton for local Windows desktop control.
- Individual desktop handlers (screenshots, mouse, keyboard, apps, files, media)
  honestly report implemented=False and return HTTP 501 until real Windows providers
  are wired and tested on an actual Windows machine.
- No fake or mock execution results are ever returned.
"""

from __future__ import annotations

import json
import os
import platform
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Optional

from dotenv import load_dotenv
from fastapi import Depends, FastAPI, HTTPException, status
from fastapi.middleware.cors import CORSMiddleware

from config import AGENT_VERSION, load_config
from interfaces import (
    ApplicationActionRequest,
    DesktopScreenshotRequest,
    FileOperationRequest,
    KeyboardActionRequest,
    MediaControlRequest,
    MouseActionRequest,
)
from security import make_auth_dependency, resolve_confined_path

load_dotenv()
config = load_config()
require_token = make_auth_dependency(config)

app = FastAPI(
    title="Z-Operator Windows Local Computer Agent",
    version=AGENT_VERSION,
    docs_url=None,
    redoc_url=None,
)

# Strict explicit origin allowlist (never wildcard '*' on privileged local endpoints)
app.add_middleware(
    CORSMiddleware,
    allow_origins=config.allowed_origins,
    allow_credentials=False,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type"],
)

CAPABILITIES_STATUS: Dict[str, bool] = {
    "desktop_screenshot": False,
    "mouse": False,
    "keyboard": False,
    "application_management": False,
    "file_operations": False,
    "media_controls": False,
    "edge_detection": True,
}


def _detect_edge_executable() -> Optional[str]:
    system = platform.system().lower()
    candidates: List[Path] = []
    if system == "windows":
        for env_key in ("ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"):
            root = os.environ.get(env_key)
            if root:
                candidates.append(Path(root) / "Microsoft" / "Edge" / "Application" / "msedge.exe")
    elif system == "darwin":
        candidates.append(Path("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"))
    else:
        candidates.append(Path("/usr/bin/microsoft-edge"))
    for c in candidates:
        if c.exists():
            return str(c)
    return None


def _inspect_edge_profiles_safe() -> Dict[str, Any]:
    system = platform.system().lower()
    user_data_dir: Optional[Path] = None
    if system == "windows":
        local_app_data = os.environ.get("LOCALAPPDATA")
        if local_app_data:
            user_data_dir = Path(local_app_data) / "Microsoft" / "Edge" / "User Data"
    elif system == "darwin":
        user_data_dir = Path.home() / "Library" / "Application Support" / "Microsoft Edge"
    else:
        user_data_dir = Path.home() / ".config" / "microsoft-edge"

    if user_data_dir is None or not user_data_dir.exists():
        return {"user_data_dir": str(user_data_dir) if user_data_dir else None, "profiles": [], "any_locked": False}

    lock_names = ("lockfile", "SingletonLock", "SingletonCookie", "SingletonSocket")
    root_locks = [name for name in lock_names if (user_data_dir / name).exists()]
    profiles: List[Dict[str, Any]] = []

    local_state = user_data_dir / "Local State"
    if local_state.exists():
        try:
            data = json.loads(local_state.read_text(encoding="utf-8"))
            info_cache = data.get("profile", {}).get("info_cache", {})
            if isinstance(info_cache, dict):
                for key, meta in info_cache.items():
                    if not isinstance(key, str) or ".." in key or "/" in key or "\\" in key:
                        continue
                    dir_path = user_data_dir / key
                    dir_locks = [n for n in lock_names if (dir_path / n).exists()]
                    all_locks = sorted(set(root_locks + dir_locks))
                    display_name = meta.get("name") if isinstance(meta, dict) else None
                    if not isinstance(display_name, str) or not display_name.strip():
                        display_name = key
                    profiles.append({
                        "id": key,
                        "name": display_name.strip()[:80],
                        "directory": key,
                        "locked": bool(all_locks),
                        "lock_files": all_locks,
                        "is_default": key == "Default",
                    })
        except (OSError, ValueError):
            pass

    if not profiles and (user_data_dir / "Default").exists():
        default_locks = [n for n in lock_names if (user_data_dir / "Default" / n).exists()]
        all_locks = sorted(set(root_locks + default_locks))
        profiles.append({
            "id": "Default",
            "name": "Default",
            "directory": "Default",
            "locked": bool(all_locks),
            "lock_files": all_locks,
            "is_default": True,
        })

    return {
        "user_data_dir": str(user_data_dir),
        "profiles": profiles,
        "any_locked": bool(root_locks) or any(p["locked"] for p in profiles),
    }


def _probe_loopback_cdp(port: int = 9222) -> Dict[str, Any]:
    cdp_url = f"http://127.0.0.1:{int(port)}"
    version_url = f"{cdp_url}/json/version"
    try:
        with urllib.request.urlopen(version_url, timeout=1.5) as resp:
            if resp.status != 200:
                return {"reachable": False, "cdp_url": cdp_url, "error": f"HTTP {resp.status}"}
            payload = json.loads(resp.read().decode("utf-8"))
            browser = payload.get("Browser") if isinstance(payload, dict) else None
            ws_url = payload.get("webSocketDebuggerUrl") if isinstance(payload, dict) else None
            if not browser and not ws_url:
                return {"reachable": False, "cdp_url": cdp_url, "error": "Invalid CDP payload"}
            return {
                "reachable": True,
                "cdp_url": cdp_url,
                "browser": browser,
                "protocol_version": payload.get("Protocol-Version"),
                "ws_endpoint_available": bool(ws_url),
                "error": None,
            }
    except (OSError, ValueError, urllib.error.URLError) as exc:
        return {"reachable": False, "cdp_url": cdp_url, "error": str(exc)}


def _not_implemented(capability: str, hint: str) -> HTTPException:
    return HTTPException(
        status_code=status.HTTP_501_NOT_IMPLEMENTED,
        detail=(
            f"Capability '{capability}' is not yet implemented on this machine. "
            f"{hint}"
        ),
    )


@app.get("/health")
def health(_: None = Depends(require_token)) -> Dict[str, Any]:
    return {
        "ok": True,
        "version": AGENT_VERSION,
        "platform": platform.system().lower(),
        "machine": platform.machine(),
        "allowed_roots": list(config.allowed_roots.keys()),
        "capabilities": CAPABILITIES_STATUS,
    }


@app.get("/v1/capabilities")
def list_capabilities(_: None = Depends(require_token)) -> Dict[str, Any]:
    return {
        "version": AGENT_VERSION,
        "platform": platform.system().lower(),
        "capabilities": CAPABILITIES_STATUS,
    }


@app.get("/v1/browser/edge/status")
def edge_browser_status(
    cdp_port: int = 9222,
    _: None = Depends(require_token),
) -> Dict[str, Any]:
    if cdp_port < 1024 or cdp_port > 65535:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="cdp_port must be between 1024 and 65535.",
        )
    edge_exe = _detect_edge_executable()
    profiles_info = _inspect_edge_profiles_safe()
    cdp = _probe_loopback_cdp(cdp_port)
    return {
        "ok": True,
        "platform": platform.system().lower(),
        "edge_installed": bool(edge_exe),
        "executable_path": edge_exe,
        "edge_cdp": cdp,
        "profile_user_data_dir": profiles_info["user_data_dir"],
        "profiles": profiles_info["profiles"],
        "any_profile_locked": profiles_info["any_locked"],
    }


@app.post("/v1/desktop/screenshot")
def desktop_screenshot(
    _req: DesktopScreenshotRequest,
    _: None = Depends(require_token),
) -> Dict[str, Any]:
    raise _not_implemented(
        "desktop_screenshot",
        "Install mss + Pillow and wire a DesktopScreenshotProvider on Windows.",
    )


@app.post("/v1/input/mouse")
def input_mouse(
    _req: MouseActionRequest,
    _: None = Depends(require_token),
) -> Dict[str, Any]:
    raise _not_implemented(
        "mouse",
        "Install pyautogui and wire a MouseController with human-approval gates on Windows.",
    )


@app.post("/v1/input/keyboard")
def input_keyboard(
    _req: KeyboardActionRequest,
    _: None = Depends(require_token),
) -> Dict[str, Any]:
    raise _not_implemented(
        "keyboard",
        "Install pyautogui and wire a KeyboardController with human-approval gates on Windows.",
    )


@app.post("/v1/apps/action")
def apps_action(
    _req: ApplicationActionRequest,
    _: None = Depends(require_token),
) -> Dict[str, Any]:
    raise _not_implemented(
        "application_management",
        "Install psutil + pygetwindow and wire an allowlisted ApplicationManager on Windows.",
    )


@app.post("/v1/files/action")
def files_action(
    req: FileOperationRequest,
    _: None = Depends(require_token),
) -> Dict[str, Any]:
    # Validate path confinement immediately so boundary checks are active from day one.
    resolve_confined_path(config.allowed_roots, req.root, req.relative_path)
    if req.destination_root and req.destination_relative_path is not None:
        resolve_confined_path(
            config.allowed_roots,
            req.destination_root,
            req.destination_relative_path,
        )
    raise _not_implemented(
        "file_operations",
        "Wire a FileOperationsManager with human-approval gates for move/copy/delete operations.",
    )


@app.post("/v1/media/control")
def media_control(
    _req: MediaControlRequest,
    _: None = Depends(require_token),
) -> Dict[str, Any]:
    raise _not_implemented(
        "media_controls",
        "Install pycaw and wire a MediaController on Windows.",
    )
