"""Pure device-credential helpers (stdlib only)."""

from __future__ import annotations

import base64
import hashlib
import secrets
import uuid
from datetime import UTC, datetime
from typing import Any

AUDIENCE = "mach-agent"
CAPABILITIES = ["model.read"]


def credential_hash(token: str) -> bytes:
    """SHA-256 digest of the UTF-8 token; the only form that is ever stored."""
    return hashlib.sha256(token.encode("utf-8")).digest()


def mint_credential() -> tuple[str, bytes]:
    """A fresh 256-bit token (43 base64url chars, no padding) and its digest."""
    token = base64.urlsafe_b64encode(secrets.token_bytes(32)).rstrip(b"=").decode("ascii")
    return token, credential_hash(token)


def credential_metadata(device_id: uuid.UUID | str, expires_at: datetime) -> dict[str, Any]:
    return {
        "audience": AUDIENCE,
        "scope": f"device:{device_id}",
        "capabilities": list(CAPABILITIES),
        "expiresAt": expires_at.astimezone(UTC).isoformat().replace("+00:00", "Z"),
    }


def derive_status(stored_status: str, expires_at: datetime | None, now: datetime) -> str:
    """REVOKED wins; an ACTIVE device whose credential expires at or before ``now`` is EXPIRED."""
    if stored_status == "REVOKED":
        return "REVOKED"
    if expires_at is not None and expires_at <= now:
        return "EXPIRED"
    return "ACTIVE"
