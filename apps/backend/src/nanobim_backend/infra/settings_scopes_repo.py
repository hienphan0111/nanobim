"""SQL access for settings scopes."""

from __future__ import annotations

import json
import uuid
from collections.abc import Mapping
from typing import Any

from sqlalchemy import text
from sqlalchemy.orm import Session

from nanobim_backend.app.ports import SettingsScopeRow

_COLUMNS = "id, tenant_id, kind, owner_id, revision, values, updated_at"
_ENSURE = text(
    "INSERT INTO settings_scopes (id, tenant_id, kind, owner_id) "
    "VALUES (:id, :tenant, :kind, :owner) ON CONFLICT (tenant_id, kind, owner_id) DO NOTHING"
)
_BY_OWNER = text(
    f"SELECT {_COLUMNS} FROM settings_scopes "
    "WHERE tenant_id = :tenant AND kind = :kind AND owner_id = :owner"
)
_GET = text(f"SELECT {_COLUMNS} FROM settings_scopes WHERE tenant_id = :tenant AND id = :id")
_LOCK = text(f"{_GET.text} FOR UPDATE")
_LOCK_SHARED = text(f"{_GET.text} FOR SHARE")
_UPDATE = text(
    "UPDATE settings_scopes SET values = CAST(:values AS jsonb), revision = :revision, "
    "updated_at = now() WHERE tenant_id = :tenant AND id = :id RETURNING " + _COLUMNS
)


def _row(r: Any) -> SettingsScopeRow:
    return SettingsScopeRow(
        id=r.id,
        tenant_id=r.tenant_id,
        kind=r.kind,
        owner_id=r.owner_id,
        revision=r.revision,
        values=dict(r.values),
        updated_at=r.updated_at,
    )


class SqlSettingsScopeRepository:
    def __init__(self, session: Session) -> None:
        self._session = session

    def ensure(self, tenant_id: uuid.UUID, kind: str, owner_id: uuid.UUID) -> SettingsScopeRow:
        params = {"tenant": tenant_id, "kind": kind, "owner": owner_id}
        self._session.execute(_ENSURE, {**params, "id": uuid.uuid4()})
        return _row(self._session.execute(_BY_OWNER, params).one())

    def get(self, tenant_id: uuid.UUID, scope_id: uuid.UUID) -> SettingsScopeRow | None:
        r = self._session.execute(_GET, {"tenant": tenant_id, "id": scope_id}).one_or_none()
        return None if r is None else _row(r)

    def lock(self, tenant_id: uuid.UUID, scope_id: uuid.UUID) -> SettingsScopeRow | None:
        r = self._session.execute(_LOCK, {"tenant": tenant_id, "id": scope_id}).one_or_none()
        return None if r is None else _row(r)

    def lock_shared(self, tenant_id: uuid.UUID, scope_id: uuid.UUID) -> SettingsScopeRow | None:
        r = self._session.execute(_LOCK_SHARED, {"tenant": tenant_id, "id": scope_id}).one_or_none()
        return None if r is None else _row(r)

    def update_values(
        self,
        tenant_id: uuid.UUID,
        scope_id: uuid.UUID,
        values: Mapping[str, object],
        revision: int,
    ) -> SettingsScopeRow | None:
        r = self._session.execute(
            _UPDATE,
            {
                "tenant": tenant_id,
                "id": scope_id,
                "values": json.dumps(values),
                "revision": revision,
            },
        ).one_or_none()
        return None if r is None else _row(r)
