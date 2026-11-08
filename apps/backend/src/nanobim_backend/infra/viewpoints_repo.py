"""SQL access for append-only viewpoints."""

from __future__ import annotations

import uuid
from typing import Any

from sqlalchemy import bindparam, text
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Session

from nanobim_backend.app.ports import ViewpointRow

_COLUMNS = (
    "id, tenant_id, project_id, image_revision_id, image_sha256, captured_at, source_kind, "
    "target, binding_id, created_by, created_at"
)
_FIELDS = _COLUMNS.split(", ")
_INSERT = text(
    f"INSERT INTO viewpoints ({_COLUMNS}) VALUES (:id, :tenant_id, :project_id, "
    ":image_revision_id, :image_sha256, :captured_at, :source_kind, :target, :binding_id, "
    ":created_by, :created_at)"
).bindparams(bindparam("target", type_=JSONB(none_as_null=True)))
_GET = text(
    f"SELECT {_COLUMNS} FROM viewpoints "
    "WHERE tenant_id = :tenant AND project_id = :project AND id = :id"
)


class SqlViewpointRepository:
    """Implements ``ViewpointRepository``. Rows are never updated or deleted."""

    def __init__(self, session: Session) -> None:
        self._session = session

    def insert(self, row: ViewpointRow) -> None:
        self._session.execute(_INSERT, vars(row))

    def get(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, viewpoint_id: uuid.UUID
    ) -> ViewpointRow | None:
        r = self._session.execute(
            _GET, {"tenant": tenant_id, "project": project_id, "id": viewpoint_id}
        ).one_or_none()
        if r is None:
            return None
        values: dict[str, Any] = {k: getattr(r, k) for k in _FIELDS}
        return ViewpointRow(**values)
