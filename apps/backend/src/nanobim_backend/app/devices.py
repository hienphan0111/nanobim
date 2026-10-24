"""Device enrollment: create, re-enroll and token-free idempotent replay."""

from __future__ import annotations

import hashlib
import json
import uuid
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

from nanobim_backend.app.audit import record_audit
from nanobim_backend.app.device_auth import DevicePrincipal
from nanobim_backend.app.errors import AppError
from nanobim_backend.app.idempotency import StoredResponse
from nanobim_backend.app.messages import (
    DEVICE_EXPIRED,
    DEVICE_ID_CONFLICT,
    DEVICE_REVOKED,
    FORBIDDEN,
    NOT_FOUND,
    UNAUTHENTICATED,
)
from nanobim_backend.app.ports import DeviceProfile, DeviceRow, UnitOfWork, UserRecord
from nanobim_backend.domain.capabilities import ORG_ADMIN
from nanobim_backend.domain.devices import credential_metadata, derive_status, mint_credential

ENROLL_ACTION = "enrollDevice"
REVOKE_ACTION = "revokeDevice"
ROTATE_ACTION = "rotateDeviceCredential"


def _timestamp(value: datetime) -> str:
    return value.astimezone(UTC).isoformat(timespec="microseconds").replace("+00:00", "Z")


def to_public_device(row: DeviceRow, now: datetime) -> dict[str, object]:
    """Project a row to exactly the ``device.json`` properties (no credential material)."""
    return {
        "deviceId": str(row.device_id),
        "userId": str(row.user_id),
        "tenantId": str(row.tenant_id),
        "status": derive_status(row.status, row.credential_expires_at, now),
        "lastSeen": _timestamp(row.last_seen),
        "hostname": row.hostname or "",
        "osBuild": row.os_build or "",
        "agentBuildHash": row.agent_build_hash or "",
    }


def _metadata(row: DeviceRow) -> dict[str, Any]:
    if row.credential_expires_at is None:
        raise AssertionError("active device without credential expiry")
    return credential_metadata(row.device_id, row.credential_expires_at)


def _check_owner(row: DeviceRow, caller: UserRecord) -> None:
    """Foreign owner first, so a foreign revoked id never reveals its state."""
    if row.tenant_id != caller.tenant_id or row.user_id != caller.user_id:
        raise AppError(409, DEVICE_ID_CONFLICT, "deviceId is already in use", False)
    if row.status == "REVOKED":
        raise AppError(409, DEVICE_REVOKED, "device has been revoked", False)


def _lock_active_caller(uow: UnitOfWork, caller: UserRecord) -> None:
    if not uow.scopes.lock_active_user(caller.tenant_id, caller.user_id):
        raise AppError(
            401, UNAUTHENTICATED, "inactive user", False, headers={"WWW-Authenticate": "Bearer"}
        )


def _issue(
    uow: UnitOfWork,
    caller: UserRecord,
    row: DeviceRow,
    profile: DeviceProfile | None,
    now: datetime,
    ttl: timedelta,
) -> tuple[DeviceRow, str]:
    token, digest = mint_credential()
    uow.devices.replace_credential(
        caller.tenant_id, row.device_id, digest, now + ttl, now, profile=profile
    )
    updated = uow.devices.lock(row.device_id)
    if updated is None:
        raise AssertionError("locked device vanished")
    return updated, token


def _result(row: DeviceRow, token: str, now: datetime) -> tuple[dict[str, object], StoredResponse]:
    device = to_public_device(row, now)
    metadata = _metadata(row)
    full: dict[str, object] = {
        "device": device,
        "credentialMetadata": metadata,
        "credential": {"token": token},
    }
    return full, StoredResponse(201, {"device": device, "credentialMetadata": metadata})


def enroll_device(
    uow: UnitOfWork,
    caller: UserRecord,
    body: Mapping[str, Any],
    now: datetime,
    ttl: timedelta,
    correlation_id: uuid.UUID | str,
) -> tuple[dict[str, object], StoredResponse]:
    """Create or re-enroll a device; call inside ``with uow:`` (``caller`` from ``resolve_caller``).

    Returns the full response body (with the one-time token) and the token-free response to
    store for idempotency. Lock order (PY-9): device, caller user, audit. Every decision is made
    on the locked row; any exception rolls everything back. ``body`` is already schema-valid.
    """
    device_id = uuid.UUID(str(body["deviceId"]))
    lanes = tuple(str(lane) for lane in body["adapterLanes"])
    token, digest = mint_credential()
    inserted = uow.devices.insert_if_absent(
        DeviceRow(
            device_id=device_id,
            tenant_id=caller.tenant_id,
            user_id=caller.user_id,
            status="ACTIVE",
            hostname=str(body["hostname"]),
            os_build=str(body["osBuild"]),
            agent_build_hash=str(body["agentBuildHash"]),
            adapter_lanes=lanes,
            credential_hash=digest,
            credential_expires_at=now + ttl,
            enrolled_at=now,
            last_seen=now,
            revoked_at=None,
            revision=1,
        )
    )
    row = uow.devices.lock(device_id)
    if row is None:
        raise AssertionError("device missing after insert")
    if not inserted:
        _check_owner(row, caller)
    _lock_active_caller(uow, caller)
    if not inserted:
        profile = DeviceProfile(
            str(body["hostname"]), str(body["osBuild"]), str(body["agentBuildHash"]), lanes
        )
        row, token = _issue(uow, caller, row, profile, now, ttl)
    record_audit(
        uow,
        scope_or_ids=(caller.tenant_id, None, caller.user_id),
        action=ENROLL_ACTION,
        entity_id=device_id,
        entity_revision=row.revision,
        correlation_id=correlation_id,
        reason=f"reenroll={'false' if inserted else 'true'}",
    )
    return _result(row, token, now)


def replay_enroll(
    uow: UnitOfWork,
    caller: UserRecord,
    stored: StoredResponse,
    now: datetime,
    ttl: timedelta,
    correlation_id: uuid.UUID | str,
) -> tuple[dict[str, object], StoredResponse]:
    """Same key and payload again: mint a new token for the current device (``on_replay``)."""
    device_id = uuid.UUID(str(stored.body["device"]["deviceId"]))
    row = uow.devices.lock(device_id)
    if row is None:
        raise AppError(409, DEVICE_ID_CONFLICT, "deviceId is already in use", False)
    _check_owner(row, caller)
    _lock_active_caller(uow, caller)
    row, token = _issue(uow, caller, row, None, now, ttl)
    record_audit(
        uow,
        scope_or_ids=(caller.tenant_id, None, caller.user_id),
        action=ENROLL_ACTION,
        entity_id=device_id,
        entity_revision=row.revision,
        correlation_id=correlation_id,
        reason="reenroll=true",
    )
    return _result(row, token, now)


def revoke_device(
    uow: UnitOfWork,
    caller: UserRecord,
    capabilities: frozenset[str],
    device_id: uuid.UUID,
    now: datetime,
    correlation_id: uuid.UUID | str,
) -> StoredResponse:
    """Set a device REVOKED (terminal); call inside ``with uow:``.

    Lock order (PY-9): device, caller user, audit. A device outside the caller's tenant is
    indistinguishable from a missing one. Re-revoking is a no-op that writes nothing.
    """
    row = uow.devices.lock_in_tenant(caller.tenant_id, device_id)
    if row is None:
        raise AppError(404, NOT_FOUND, "device not found", False)
    _lock_active_caller(uow, caller)
    if row.user_id != caller.user_id and ORG_ADMIN not in capabilities:
        raise AppError(403, FORBIDDEN, "capability denied", False)
    if row.status != "REVOKED":
        uow.devices.revoke(caller.tenant_id, device_id, now)
        row = uow.devices.lock_in_tenant(caller.tenant_id, device_id)
        if row is None:
            raise AssertionError("locked device vanished")
        record_audit(
            uow,
            scope_or_ids=(caller.tenant_id, None, caller.user_id),
            action=REVOKE_ACTION,
            entity_id=device_id,
            entity_revision=row.revision,
            correlation_id=correlation_id,
        )
    return StoredResponse(200, to_public_device(row, now))


def rotate_device_credential(
    uow: UnitOfWork,
    device: DevicePrincipal,
    path_device_id: str,
    presented_hash: bytes,
    now: datetime,
    ttl: timedelta,
    correlation_id: uuid.UUID | str,
) -> tuple[dict[str, object], StoredResponse]:
    """Exchange the device's current credential for a new one; call inside ``with uow:``.

    Also the ``on_replay`` body: a replay re-runs every step and only succeeds with the
    credential that is current at replay time. Lock order (PY-9): device, owner, audit.
    Returns the full body (with the one-time token) and the token-free response to store.
    """
    if path_device_id != str(device.device_id):
        raise AppError(403, FORBIDDEN, "capability denied", False)
    if device.expired:
        raise AppError(409, DEVICE_EXPIRED, "device credential has expired", False)
    row = uow.devices.lock_in_tenant(device.tenant_id, device.device_id)
    if (
        row is None
        or row.status != "ACTIVE"
        or row.credential_hash != presented_hash
        or row.credential_expires_at is None
        or row.credential_expires_at <= now
    ):
        raise AppError(
            401,
            UNAUTHENTICATED,
            "invalid credential",
            False,
            headers={"WWW-Authenticate": "Bearer"},
        )
    if not uow.scopes.lock_active_user(device.tenant_id, device.user_id):
        raise AppError(
            401, UNAUTHENTICATED, "inactive user", False, headers={"WWW-Authenticate": "Bearer"}
        )
    token, digest = mint_credential()
    uow.devices.replace_credential(device.tenant_id, device.device_id, digest, now + ttl, now)
    updated = uow.devices.lock_in_tenant(device.tenant_id, device.device_id)
    if updated is None:
        raise AssertionError("locked device vanished")
    record_audit(
        uow,
        scope_or_ids=(device.tenant_id, None, device.user_id),
        action=ROTATE_ACTION,
        entity_id=device.device_id,
        entity_revision=updated.revision,
        correlation_id=correlation_id,
    )
    public = to_public_device(updated, now)
    metadata = _metadata(updated)
    full: dict[str, object] = {
        "device": public,
        "credentialMetadata": metadata,
        "credential": {"token": token},
    }
    return full, StoredResponse(200, {"device": public, "credentialMetadata": metadata})


def devices_filter_hash(status: str | None) -> str:
    canonical = json.dumps([status], separators=(",", ":"))
    return hashlib.sha256(canonical.encode()).hexdigest()


@dataclass(frozen=True)
class DevicePage:
    rows: list[DeviceRow]
    next_position: tuple[datetime, uuid.UUID] | None


def list_devices(
    uow: UnitOfWork,
    caller: UserRecord,
    capabilities: frozenset[str],
    target_user_id: uuid.UUID | None,
    status: str | None,
    now: datetime,
    after: tuple[datetime, uuid.UUID] | None,
    limit: int,
) -> DevicePage:
    """One keyset page of ``target_user_id``'s devices (default: the caller's) in the tenant.

    Another user's devices need ``org.admin``; a user outside the tenant simply has no rows.
    """
    owner = caller.user_id if target_user_id is None else target_user_id
    if owner != caller.user_id and ORG_ADMIN not in capabilities:
        raise AppError(403, FORBIDDEN, "capability denied", False)
    with uow:
        rows = uow.devices.list_page(caller.tenant_id, owner, status, now, after, limit + 1)
    if len(rows) <= limit:
        return DevicePage(rows, None)
    page = rows[:limit]
    return DevicePage(page, (page[-1].enrolled_at, page[-1].device_id))
