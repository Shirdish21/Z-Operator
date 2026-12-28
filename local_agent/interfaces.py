"""Typed capability contracts for the Z-Operator Windows Local Computer Agent.

Each capability interface matches the TypeScript contracts in server/localComputerAgent.ts.
No handler returns fake success: unimplemented capabilities raise NotImplementedError
and are surfaced as HTTP 501 Not Implemented by agent_server.py.
"""

from __future__ import annotations

from typing import Any, Dict, List, Literal, Optional, Protocol

from pydantic import BaseModel, Field


class RegionModel(BaseModel):
    x: int = Field(ge=0)
    y: int = Field(ge=0)
    width: int = Field(gt=0)
    height: int = Field(gt=0)


class DesktopScreenshotRequest(BaseModel):
    monitor_index: int = Field(default=0, ge=0)
    region: Optional[RegionModel] = None
    format: Literal["png", "jpeg"] = "png"


class MouseActionRequest(BaseModel):
    action: Literal["move", "click", "double_click", "right_click", "scroll", "drag"]
    x: Optional[int] = None
    y: Optional[int] = None
    to_x: Optional[int] = None
    to_y: Optional[int] = None
    delta_x: Optional[int] = None
    delta_y: Optional[int] = None
    button: Literal["left", "right", "middle"] = "left"


class KeyboardActionRequest(BaseModel):
    action: Literal["type_text", "key_press", "hotkey"]
    text: Optional[str] = Field(default=None, max_length=10_000)
    key: Optional[str] = Field(default=None, max_length=64)
    keys: Optional[List[str]] = Field(default=None, max_length=8)


class ApplicationActionRequest(BaseModel):
    action: Literal["list", "launch", "focus", "close"]
    app_name: Optional[str] = Field(default=None, max_length=128)
    window_title: Optional[str] = Field(default=None, max_length=256)
    args: Optional[List[str]] = Field(default=None, max_length=24)


class FileOperationRequest(BaseModel):
    action: Literal["list", "stat", "move", "copy", "delete", "mkdir"]
    root: Literal["Downloads", "Documents", "Desktop", "Workspace"]
    relative_path: str = Field(default="", max_length=1024)
    destination_root: Optional[Literal["Downloads", "Documents", "Desktop", "Workspace"]] = None
    destination_relative_path: Optional[str] = Field(default=None, max_length=1024)


class MediaControlRequest(BaseModel):
    action: Literal[
        "play_pause",
        "next",
        "previous",
        "mute",
        "volume_up",
        "volume_down",
        "set_volume",
    ]
    level: Optional[int] = Field(default=None, ge=0, le=100)


class DesktopScreenshotProvider(Protocol):
    def capture(self, req: DesktopScreenshotRequest) -> Dict[str, Any]: ...


class MouseController(Protocol):
    def execute(self, req: MouseActionRequest) -> Dict[str, Any]: ...


class KeyboardController(Protocol):
    def execute(self, req: KeyboardActionRequest) -> Dict[str, Any]: ...


class ApplicationManager(Protocol):
    def execute(self, req: ApplicationActionRequest) -> Dict[str, Any]: ...


class FileOperationsManager(Protocol):
    def execute(self, req: FileOperationRequest) -> Dict[str, Any]: ...


class MediaController(Protocol):
    def execute(self, req: MediaControlRequest) -> Dict[str, Any]: ...
