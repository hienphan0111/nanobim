"""SQL access for enrolled devices and their hashed credentials."""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any

from sqlalchemy import text
from sqlalchemy.orm import Session

from nanobim_backend.app.ports import DeviceRow

_FIELDS = (
    "device_id, tenant_id, user_id, status, hostname, os_build, agent_build_hash, adapter_lanes, "
    "credential_hash, credential_expires_at, enrolled_at, last_seen, revoked_at, revision"
)
_NAMES = _FIELDS.split(", ")
_RETURNING = ", ".join("d." + n for n in _NAMES)
_INSERT = text(
    f"INSERT INTO devices ({_FIELDS}) VALUES (:device_id, :tenant_id, :user_id, :status, "
    ":hostname, :os_build, :agent_build_hash, :adapter_lanes, :credential_hash, "
    ":credential_expires_at, :enrolled_at, :last_seen, :revoked_at, :revision) "
    "ON CONFLICT (device_id) DO NOTHING RETURNING device_id"
)
_LOCK = text(f"SELECT {_FIELDS} FROM devices WHERE device_id = :id FOR UPDATE")
_LOCK_IN_TENANT = text(
    f"SELECT {_FIELDS} FROM devices WHERE tenant_id = :tenant AND device_id = :id FOR UPDATE"
)
_REPLACE = text(
    "UPDATE devices SET credential_hash = :hash, credential_expires_at = :expires, "
    "last_seen = greatest(last_seen, :now), revision = revision + 1, "
    "hostname = coalesce(:hostname, hostname), os_build = coalesce(:os_build, os_build), "
    "agent_build_hash = coalesce(:agent_build_hash, agent_build_hash), "
    "adapter_lanes = coalesce(:adapter_lanes, adapter_lanes) "
    "WHERE tenant_id = :tenant AND device_id = :id"
)
_REVOKE = text(
    "UPDATE devices SET status = 'REVOKED', credential_hash = NULL, "
    "credential_expires_at = NULL, revoked_at = :now, revision = revision + 1 "
    "WHERE tenant_id = :tenant AND device_id = :id"
)
_AUTH = text(
    "UPDATE devices d SET last_seen = CASE WHEN d.credential_expires_at > :now "
    "THEN greatest(d.last_seen, :now) ELSE d.last_seen END "
    "FROM users u WHERE u.tenant_id = d.tenant_id AND u.id = d.user_id "
    "AND d.credential_hash = :hash AND d.status = 'ACTIVE' AND u.active "
    f"AND (d.credential_expires_at > :now OR :allow_expired) RETURNING {_RETURNING}"
)
_STATUS_PREDICATES = {
    "ACTIVE": " AND status = 'ACTIVE' AND credential_expires_at > :now",
    "EXPIRED": " AND status = 'ACTIVE' AND credential_expires_at <= :now",
    "REVOKED": " AND status = 'REVOKED'",
}


def _row(r: Any) -> DeviceRow:
    values = {k: getattr(r, k) for k in _NAMES}
    values["adapter_lanes"] = tuple(values["adapter_lanes"])
    return DeviceRow(**values)


class SqlDevicesRepository:
    """Implements ``DeviceRepository``."""

    def __init__(self, session: Session) -> None:
        self._session = session

    def insert_if_absent(self, row: DeviceRow) -> bool:
        params = {**vars(row), "adapter_lanes": list(row.adapter_lanes)}
        return self._session.execute(_INSERT, params).first() is not None

    def lock(self, device_id: uuid.UUID) -> DeviceRow | None:
        r = self._session.execute(_LOCK, {"id": device_id}).one_or_none()
        return None if r is None else _row(r)

    def lock_in_tenant(self, tenant_id: uuid.UUID, device_id: uuid.UUID) -> DeviceRow | None:
        r = self._session.execute(_LOCK_IN_TENANT, {"tenant": tenant_id, "id": device_id})
        one = r.one_or_none()
        return None if one is None else _row(one)

    def replace_credential(
        self,
        tenant_id: uuid.UUID,
        device_id: uuid.UUID,
        credential_hash: bytes,
        expires_at: datetime,
        now: datetime,
        *,
        profile: dict[str, Any] | None = None,
    ) -> None:
        p = profile or {}
        lanes = p.get("adapter_lanes")
        self._session.execute(
            _REPLACE,
            {
                "tenant": tenant_id,
                "id": device_id,
                "hash": credential_hash,
                "expires": expires_at,
                "now": now,
                "hostname": p.get("hostname"),
                "os_build": p.get("os_build"),
                "agent_build_hash": p.get("agent_build_hash"),
                "adapter_lanes": None if lanes is None else list(lanes),
            },
        )

    def revoke(self, tenant_id: uuid.UUID, device_id: uuid.UUID, now: datetime) -> None:
        self._session.execute(_REVOKE, {"tenant": tenant_id, "id": device_id, "now": now})

    def authenticate_and_touch(
        self, credential_hash: bytes, now: datetime, *, allow_expired: bool
    ) -> DeviceRow | None:
        r = self._session.execute(
            _AUTH, {"hash": credential_hash, "now": now, "allow_expired": allow_expired}
        ).one_or_none()
        return None if r is None else _row(r)

    def list_page(
        self,
        tenant_id: uuid.UUID,
        user_id: uuid.UUID,
        status_filter: str | None,
        now: datetime,
        after: tuple[datetime, uuid.UUID] | None,
        limit: int,
    ) -> list[DeviceRow]:
        sql = f"SELECT {_FIELDS} FROM devices WHERE tenant_id = :tenant AND user_id = :user"
        params: dict[str, Any] = {"tenant": tenant_id, "user": user_id, "limit": limit}
        if status_filter is not None:
            sql += _STATUS_PREDICATES[status_filter]
            params["now"] = now
        if after is not None:
            sql += " AND (enrolled_at, device_id) > (:after_at, :after_id)"
            params["after_at"], params["after_id"] = after
        sql += " ORDER BY enrolled_at, device_id LIMIT :limit"
        return [_row(r) for r in self._session.execute(text(sql), params).all()]
