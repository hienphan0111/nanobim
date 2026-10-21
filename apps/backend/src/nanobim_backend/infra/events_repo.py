"""SQL for the append-only ``events`` table."""

from __future__ import annotations

import uuid
from typing import Any

from sqlalchemy import bindparam, text
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Session

from nanobim_backend.app.ports import EventRecord

_COLUMNS = (
    "seq, event_id, tenant_id, project_id, type, schema_version, aggregate_id, "
    "aggregate_revision, occurred_at, correlation_id, causation_id, payload"
)
_INSERT = text(
    "INSERT INTO events (event_id, tenant_id, project_id, type, schema_version, aggregate_id, "
    "aggregate_revision, occurred_at, correlation_id, causation_id, payload) "
    "VALUES (:event_id, :tenant_id, :project_id, :type, :schema_version, :aggregate_id, "
    ":aggregate_revision, :occurred_at, :correlation_id, :causation_id, :payload)"
).bindparams(bindparam("payload", type_=JSONB))
_READ = text(
    f"SELECT {_COLUMNS} FROM events WHERE tenant_id = :t AND project_id = :p AND seq > :after "
    "ORDER BY seq LIMIT :n"
)
_SEQ_OF = text("SELECT seq FROM events WHERE tenant_id = :t AND project_id = :p AND event_id = :e")
_OLDEST = text("SELECT min(seq) FROM events WHERE tenant_id = :t AND project_id = :p")


def _record(row: Any) -> EventRecord:
    return EventRecord(**row)


class SqlEventRepository:
    """Implements ``EventRepository``."""

    def __init__(self, session: Session) -> None:
        self._session = session

    def append(self, event: EventRecord) -> None:
        params = {k: v for k, v in event.__dict__.items() if k != "seq"}
        self._session.execute(_INSERT, params)

    def read_after(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, after_seq: int, limit: int
    ) -> list[EventRecord]:
        rows = self._session.execute(
            _READ, {"t": tenant_id, "p": project_id, "after": after_seq, "n": limit}
        ).mappings()
        return [_record(r) for r in rows]

    def seq_of(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, event_id: uuid.UUID
    ) -> int | None:
        value: int | None = self._session.execute(
            _SEQ_OF, {"t": tenant_id, "p": project_id, "e": event_id}
        ).scalar_one_or_none()
        return value

    def oldest_seq(self, tenant_id: uuid.UUID, project_id: uuid.UUID) -> int | None:
        value: int | None = self._session.execute(
            _OLDEST, {"t": tenant_id, "p": project_id}
        ).scalar_one()
        return value
