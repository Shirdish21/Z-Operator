"""Environment-driven configuration for the Z-Operator Windows Local Computer Agent.

Never hardcodes user-specific Windows paths or credentials.
"""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, List


AGENT_VERSION = "0.1.0-skeleton"
LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}


def _default_user_roots() -> Dict[str, Path]:
    home = Path.home()
    return {
        "Downloads": (home / "Downloads").resolve(),
        "Documents": (home / "Documents").resolve(),
        "Desktop": (home / "Desktop").resolve(),
    }


def _parse_csv(raw: str | None) -> List[str]:
    if not raw:
        return []
    return [item.strip() for item in raw.split(",") if item.strip()]


@dataclass(frozen=True)
class AgentConfig:
    host: str = "127.0.0.1"
    port: int = 47825
    pairing_token: str = ""
    allowed_origins: List[str] = field(
        default_factory=lambda: ["http://localhost:3000", "http://127.0.0.1:3000"]
    )
    allowed_roots: Dict[str, Path] = field(default_factory=_default_user_roots)
    workspace_root: Path = field(default_factory=lambda: Path(__file__).resolve().parent.parent)


def load_config() -> AgentConfig:
    host = (os.getenv("ZOP_LOCAL_AGENT_HOST") or "127.0.0.1").strip()
    if host not in LOOPBACK_HOSTS:
        raise ValueError(
            "ZOP_LOCAL_AGENT_HOST must be a loopback address (127.0.0.1, localhost, or ::1). "
            "Never expose the local desktop agent to the public network."
        )

    raw_port = os.getenv("ZOP_LOCAL_AGENT_PORT") or "47825"
    port = int(raw_port)
    if not (1 <= port <= 65535):
        raise ValueError(f"Invalid ZOP_LOCAL_AGENT_PORT: {port}")

    pairing_token = (os.getenv("ZOP_LOCAL_AGENT_TOKEN") or "").strip()

    origins = _parse_csv(os.getenv("ZOP_ALLOWED_ORIGINS")) or [
        "http://localhost:3000",
        "http://127.0.0.1:3000",
    ]

    all_roots = _default_user_roots()
    workspace_root = Path(__file__).resolve().parent.parent
    all_roots["Workspace"] = workspace_root

    requested_roots = _parse_csv(os.getenv("ZOP_ALLOWED_ROOTS"))
    if requested_roots:
        allowed_roots = {name: all_roots[name] for name in requested_roots if name in all_roots}
    else:
        allowed_roots = {k: v for k, v in all_roots.items() if k != "Workspace"}

    return AgentConfig(
        host=host,
        port=port,
        pairing_token=pairing_token,
        allowed_origins=origins,
        allowed_roots=allowed_roots,
        workspace_root=workspace_root,
    )
