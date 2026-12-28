"""Security helpers for the Z-Operator Windows Local Computer Agent."""

from __future__ import annotations

import hmac
from pathlib import Path
from typing import Dict

from fastapi import Header, HTTPException, status

from config import AgentConfig


def verify_bearer_token(config: AgentConfig, authorization: str | None) -> None:
    """Validate Authorization: Bearer <token> using constant-time comparison."""
    if not config.pairing_token:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=(
                "ZOP_LOCAL_AGENT_TOKEN is not configured. Generate a strong random token and set "
                "the exact same value in both Z-Operator (.env) and local_agent/.env."
            ),
        )
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Missing Bearer pairing token.",
        )
    provided = authorization[7:].strip()
    if not provided or not hmac.compare_digest(provided, config.pairing_token):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid pairing token.",
        )


def make_auth_dependency(config: AgentConfig):
    def _dep(authorization: str | None = Header(default=None)) -> None:
        verify_bearer_token(config, authorization)

    return _dep


def resolve_confined_path(
    allowed_roots: Dict[str, Path],
    root_name: str,
    relative_path: str,
) -> Path:
    """Resolve a relative path strictly inside an allowlisted user root directory."""
    if root_name not in allowed_roots:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"Root folder '{root_name}' is not allowlisted.",
        )
    base_dir = allowed_roots[root_name].resolve()
    raw_rel = (relative_path or "").strip()
    if raw_rel.startswith(("/", "\\")) or ":" in raw_rel:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Only relative paths inside an allowlisted root are permitted.",
        )
    resolved = (base_dir / raw_rel).resolve()
    if resolved != base_dir and not resolved.is_relative_to(base_dir):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Path traversal outside allowlisted folder is blocked.",
        )
    return resolved
