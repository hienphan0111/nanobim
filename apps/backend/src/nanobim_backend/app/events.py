"""Append event envelopes to the project event store inside the caller's unit of work."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from typing import Any

from nanobim_backend.app.contracts import get_registry
from nanobim_backend.app.errors import FieldError
from nanobim_backend.app.ports import EventRecord, UnitOfWork

SCHEMA_VERSION = "2.1"
_SCHEMA = "event-envelope"


class InvalidEvent(Exception):
    """The envelope does not satisfy ``event-envelope.json``; nothing was inserted."""

    def __init__(self, field_errors: list[FieldError]) -> None:
        super().__init__(", ".join(f"{e.path or '/'}: {e.code}" for e in field_errors))
        self.field_errors = field_errors


def _format_time(value: datetime) -> str:
    return value.astimezone(UTC).isoformat(timespec="microseconds").replace("+00:00", "Z")


def to_envelope(row: EventRecord) -> dict[str, Any]:
    """The exact wire JSON for a stored event (``seq`` is never exposed)."""
    return {
        "eventId": str(row.event_id),
        "type": row.type,
        "schemaVersion": row.schema_version,
        "aggregateId": str(row.aggregate_id),
        "aggregateRevision": row.aggregate_revision,
        "projectId": str(row.project_id),
        "occurredAt": _format_time(row.occurred_at),
        "correlationId": str(row.correlation_id),
        "causationId": None if row.causation_id is None else str(row.causation_id),
        "payload": dict(row.payload),
    }


def append_event(
    uow: UnitOfWork,
    *,
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
    type: str,
    aggregate_id: uuid.UUID,
    aggregate_revision: int,
    correlation_id: uuid.UUID | str,
    causation_id: uuid.UUID | str | None,
    payload: dict[str, Any],
) -> uuid.UUID:
    """Validate then insert one event. Call inside ``with uow:``; this never commits."""
    event_id = uuid.uuid4()
    occurred_at = datetime.now(UTC)
    envelope: dict[str, Any] = {
        "eventId": str(event_id),
        "type": type,
        "schemaVersion": SCHEMA_VERSION,
        "aggregateId": str(aggregate_id),
        "aggregateRevision": aggregate_revision,
        "projectId": str(project_id),
        "occurredAt": _format_time(occurred_at),
        "correlationId": str(correlation_id),
        "causationId": None if causation_id is None else str(causation_id),
        "payload": payload,
    }
    errors = get_registry().validate(_SCHEMA, envelope)
    if errors:
        raise InvalidEvent(errors)
    uow.events.append(
        EventRecord(
            seq=0,
            event_id=event_id,
            tenant_id=tenant_id,
            project_id=project_id,
            type=type,
            schema_version=SCHEMA_VERSION,
            aggregate_id=aggregate_id,
            aggregate_revision=aggregate_revision,
            occurred_at=occurred_at,
            correlation_id=uuid.UUID(str(correlation_id)),
            causation_id=None if causation_id is None else uuid.UUID(str(causation_id)),
            payload=payload,
        )
    )
    return event_id
