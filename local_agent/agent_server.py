"""Loopback-only FastAPI host for the Z-Operator Windows Local Computer Agent.

IMPORTANT:
- This service is a clean architectural skeleton for local Windows desktop control.
- Individual desktop handlers (screenshots, mouse, keyboard, apps, files, media)
  honestly report implemented=False and return HTTP 501 until real Windows providers
  are wired and tested on an actual Windows machine.
- No fake or mock execution results are ever returned.
"""

from __future__ import annotations

import platform
from typing import Any, Dict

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
}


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
