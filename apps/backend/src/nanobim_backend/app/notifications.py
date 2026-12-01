"""Notification use cases (``notify``, list, acknowledge) and the public projection."""

from __future__ import annotations

import hashlib
import json
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime

from nanobim_backend.app.audit import record_audit
from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.messages import NOT_FOUND, VALIDATION_FAILED
from nanobim_backend.app.ports import NotificationFilters, NotificationRow, UnitOfWork

STATUS_UNREAD = "UNREAD"
STATUS_READ = "READ"
ACK_ACTION = "ackNotification"
# ETag revision of the read state: 1 while unread, 2 once read.
REVISION_UNREAD = 1
REVISION_READ = 2


def notify(
    uow: UnitOfWork,
    *,
    tenant_id: uuid.UUID,
    recipient_id: uuid.UUID,
    project_id: uuid.UUID,
    event_id: uuid.UUID,
    type: str,
    issue_id: uuid.UUID | None = None,
    issue_code: str | None = None,
    issue_title: str | None = None,
) -> None:
    """Record one unread notification in the caller's open transaction; never commits.

    ``(recipient_id, event_id)`` is unique, so a retried producer cannot duplicate.
    """
    uow.notifications.insert(
        uuid.uuid4(),
        tenant_id,
        recipient_id=recipient_id,
        project_id=project_id,
        event_id=event_id,
        issue_id=issue_id,
        type=type,
        issue_code=issue_code,
        issue_title=issue_title,
    )


def _iso(value: datetime) -> str:
    return value.astimezone(UTC).isoformat(timespec="microseconds").replace("+00:00", "Z")


def to_public_notification(row: NotificationRow) -> dict[str, str | None]:
    """Project a row to exactly the ``notification.json`` properties."""
    public: dict[str, str | None] = {
        "id": str(row.id),
        "eventId": str(row.event_id),
        "recipientId": str(row.recipient_id),
        "projectId": str(row.project_id),
        "type": row.type,
        "createdAt": _iso(row.created_at),
        "readAt": None if row.read_at is None else _iso(row.read_at),
    }
    if row.issue_id is not None:
        public["issueId"] = str(row.issue_id)
    if row.issue_code is not None:
        public["issueCode"] = row.issue_code
    if row.issue_title is not None:
        public["issueTitle"] = row.issue_title
    return public


def notification_revision(row: NotificationRow) -> int:
    return REVISION_UNREAD if row.read_at is None else REVISION_READ


def _invalid(path: str, code: str, message: str) -> AppError:
    return AppError(422, VALIDATION_FAILED, message, False, (FieldError(path, code, message),))


def build_filters(q: str | None, status: str | None, discipline: str | None) -> NotificationFilters:
    """Validate inbox filters; ``status`` outside UNREAD/READ and ``discipline`` are 422."""
    if discipline:
        raise _invalid("/query/discipline", "invalid", "notifications have no discipline")
    read: bool | None = None
    if status:
        if status not in (STATUS_UNREAD, STATUS_READ):
            raise _invalid("/query/status", "enum", "status must be UNREAD or READ")
        read = status == STATUS_READ
    return NotificationFilters(q or None, read)


def filter_hash(filters: NotificationFilters) -> str:
    canonical = json.dumps([filters.q, filters.read], separators=(",", ":"))
    return hashlib.sha256(canonical.encode()).hexdigest()


@dataclass(frozen=True)
class NotificationPage:
    rows: list[NotificationRow]
    next_position: tuple[datetime, uuid.UUID] | None


def list_notifications(
    uow: UnitOfWork,
    tenant_id: uuid.UUID,
    recipient_id: uuid.UUID,
    filters: NotificationFilters,
    after: tuple[datetime, uuid.UUID] | None,
    limit: int,
) -> NotificationPage:
    with uow:
        rows = uow.notifications.list_for_recipient(
            tenant_id, recipient_id, filters, after, limit + 1
        )
    if len(rows) <= limit:
        return NotificationPage(rows, None)
    page = rows[:limit]
    return NotificationPage(page, (page[-1].created_at, page[-1].id))


def ack_notification(
    uow: UnitOfWork,
    tenant_id: uuid.UUID,
    recipient_id: uuid.UUID,
    notification_id: uuid.UUID,
    correlation_id: uuid.UUID | str,
) -> NotificationRow:
    """Mark the recipient's notification read, audited once. Call inside ``with uow:``.

    The row lock serializes concurrent acks: the loser sees ``read_at`` already set and
    returns it unchanged. Another user's, an unknown or another tenant's id is 404.
    """
    row = uow.notifications.lock(tenant_id, recipient_id, notification_id)
    if row is None:
        raise AppError(404, NOT_FOUND, "notification not found", False)
    if row.read_at is not None:
        return row
    row = uow.notifications.mark_read(tenant_id, notification_id)
    record_audit(
        uow,
        scope_or_ids=(tenant_id, row.project_id, recipient_id),
        action=ACK_ACTION,
        entity_id=row.id,
        entity_revision=REVISION_READ,
        correlation_id=correlation_id,
    )
    return row
