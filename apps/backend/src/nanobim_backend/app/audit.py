"""Audit rows for committed mutations, written in the mutation's own transaction."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime

from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.ports import AuditRecord, UnitOfWork

OUTCOME_SUCCEEDED = "SUCCEEDED"
MAX_REASON_LENGTH = 2000


def record_audit(
    uow: UnitOfWork,
    *,
    scope_or_ids: ProjectScope | tuple[uuid.UUID, uuid.UUID | None, uuid.UUID],
    action: str,
    entity_id: uuid.UUID,
    entity_revision: int,
    correlation_id: uuid.UUID | str,
    reason: str | None = None,
) -> uuid.UUID:
    """Append one ``SUCCEEDED`` audit row. Call inside the caller's ``with uow:``; never commits.

    ``scope_or_ids`` is the caller's ``ProjectScope`` or ``(tenant_id, project_id, actor_id)``;
    ``project_id`` is ``None`` for USER and TENANT settings writes.
    Only the user-entered ``reason`` (cut to 2000 characters) is stored, never request bodies.
    """
    project_id: uuid.UUID | None
    if isinstance(scope_or_ids, ProjectScope):
        tenant_id, project_id, actor_id = (
            scope_or_ids.tenant_id,
            scope_or_ids.project_id,
            scope_or_ids.user_id,
        )
    else:
        tenant_id, project_id, actor_id = scope_or_ids
    audit_id = uuid.uuid4()
    uow.audit.append(
        AuditRecord(
            id=audit_id,
            tenant_id=tenant_id,
            project_id=project_id,
            actor_id=actor_id,
            action=action,
            entity_id=entity_id,
            entity_revision=entity_revision,
            outcome=OUTCOME_SUCCEEDED,
            correlation_id=uuid.UUID(str(correlation_id)),
            reason=None if reason is None else reason[:MAX_REASON_LENGTH],
            occurred_at=datetime.now(UTC),  # ignored by the repository; the database stamps it
        )
    )
    return audit_id


def to_public_audit(row: AuditRecord) -> dict[str, str | int]:
    """The ``audit-event.json`` wire form (``reason`` is deliberately omitted)."""
    return {
        "id": str(row.id),
        "projectId": str(row.project_id),
        "actorId": str(row.actor_id),
        "action": row.action,
        "entityId": str(row.entity_id),
        "entityRevision": row.entity_revision,
        "outcome": row.outcome,
        "correlationId": str(row.correlation_id),
        "occurredAt": row.occurred_at.astimezone(UTC)
        .isoformat(timespec="microseconds")
        .replace("+00:00", "Z"),
    }
