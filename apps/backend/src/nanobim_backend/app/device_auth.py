"""Device-credential authentication (opaque agent token, never a user access token)."""

from __future__ import annotations

import uuid
from dataclasses import dataclass
from datetime import datetime

from nanobim_backend.app.ports import UnitOfWork
from nanobim_backend.domain.devices import credential_hash


@dataclass(frozen=True)
class DevicePrincipal:
    tenant_id: uuid.UUID
    user_id: uuid.UUID
    device_id: uuid.UUID
    expires_at: datetime
    expired: bool


def authenticate_device(
    uow: UnitOfWork, token: str, now: datetime, *, allow_expired: bool = False
) -> DevicePrincipal | None:
    """One short transaction; the caller must not hold ``uow`` into its use-case transaction."""
    with uow:
        row = uow.devices.authenticate_and_touch(
            credential_hash(token), now, allow_expired=allow_expired
        )
    if row is None or row.credential_expires_at is None:
        return None
    return DevicePrincipal(
        row.tenant_id,
        row.user_id,
        row.device_id,
        row.credential_expires_at,
        row.credential_expires_at <= now,
    )
