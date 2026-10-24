"""Pure device-credential helpers."""

from __future__ import annotations

import base64
import hashlib
import uuid
from datetime import UTC, datetime, timedelta

from nanobim_backend.domain.devices import (
    credential_hash,
    credential_metadata,
    derive_status,
    mint_credential,
)

NOW = datetime(2026, 10, 24, 12, 0, tzinfo=UTC)


def test_mint_credential_shape_and_digest() -> None:
    token, digest = mint_credential()
    assert len(token) == 43 and "=" not in token
    assert len(base64.urlsafe_b64decode(token + "=")) == 32
    assert digest == hashlib.sha256(token.encode()).digest() == credential_hash(token)


def test_mint_credential_is_unique() -> None:
    assert len({mint_credential()[0] for _ in range(1000)}) == 1000


def test_credential_metadata() -> None:
    did = uuid.uuid4()
    assert credential_metadata(did, NOW) == {
        "audience": "mach-agent",
        "scope": f"device:{did}",
        "capabilities": ["model.read"],
        "expiresAt": "2026-10-24T12:00:00Z",
    }


def test_derive_status() -> None:
    assert derive_status("REVOKED", NOW + timedelta(days=1), NOW) == "REVOKED"
    assert derive_status("REVOKED", None, NOW) == "REVOKED"
    assert derive_status("ACTIVE", NOW, NOW) == "EXPIRED"
    assert derive_status("ACTIVE", NOW + timedelta(microseconds=1), NOW) == "ACTIVE"
    assert derive_status("ACTIVE", NOW - timedelta(days=1), NOW) == "EXPIRED"
