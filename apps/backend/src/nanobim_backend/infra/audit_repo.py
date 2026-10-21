"""SQL for the append-only ``audit_records`` table."""

from __future__ import annotations

import uuid
from datetime import datetime

from sqlalchemy import text
from sqlalchemy.orm import Session

from nanobim_backend.app.ports import AuditRecord

_COLUMNS = (
    "id, tenant_id, project_id, actor_id, action, entity_id, entity_revision, outcome, "
    "correlation_id, reason, occurred_at"
)
_INSERT = text(
    "INSERT INTO audit_records (id, tenant_id, project_id, actor_id, action, entity_id, "
    "entity_revision, outcome, correlation_id, reason) "
    "VALUES (:id, :tenant_id, :project_id, :actor_id, :action, :entity_id, :entity_revision, "
    ":outcome, :correlation_id, :reason)"
)
_FIRST = text(
    f"SELECT {_COLUMNS} FROM audit_records WHERE tenant_id = :t AND project_id = :p "
    "ORDER BY occurred_at DESC, id DESC LIMIT :n"
)
_AFTER = text(
    f"SELECT {_COLUMNS} FROM audit_records WHERE tenant_id = :t AND project_id = :p "
    "AND (occurred_at, id) < (:at, :id) ORDER BY occurred_at DESC, id DESC LIMIT :n"
)


class SqlAuditRepository:
    """Implements ``AuditRepository``."""

    def __init__(self, session: Session) -> None:
        self._session = session

    def append(self, record: AuditRecord) -> None:
        params = {k: v for k, v in record.__dict__.items() if k != "occurred_at"}
        self._session.execute(_INSERT, params)

    def read_page(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        after: tuple[datetime, uuid.UUID] | None,
        limit: int,
    ) -> list[AuditRecord]:
        params: dict[str, object] = {"t": tenant_id, "p": project_id, "n": limit}
        if after is None:
            rows = self._session.execute(_FIRST, params).mappings()
        else:
            params.update({"at": after[0], "id": after[1]})
            rows = self._session.execute(_AFTER, params).mappings()
        return [AuditRecord(**r) for r in rows]
