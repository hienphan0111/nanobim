"""SQL access for notifications."""

from __future__ import annotations

import uuid
from datetime import datetime

from sqlalchemy import text
from sqlalchemy.orm import Session

from nanobim_backend.app.ports import NotificationFilters, NotificationRow
from nanobim_backend.infra.issue_predicates import awaiting_my_review

_COLUMNS = (
    "id, event_id, recipient_id, project_id, issue_id, type, created_at, read_at, "
    "issue_code, issue_title"
)
_INSERT = text(
    "INSERT INTO notifications (id, tenant_id, recipient_id, project_id, event_id, issue_id, type, "
    "issue_code, issue_title) "
    "VALUES (:id, :tenant, :recipient, :project, :event, :issue, :type, :code, :title) "
    "ON CONFLICT (recipient_id, event_id) DO NOTHING RETURNING id"
)
_MEMBERS = text(
    "SELECT m.user_id, m.roles FROM project_memberships m "
    "JOIN users u ON u.tenant_id = m.tenant_id AND u.id = m.user_id "
    "WHERE m.tenant_id = :tenant AND m.project_id = :project AND m.active AND u.active"
)
_LIST = f"SELECT {_COLUMNS} FROM notifications WHERE tenant_id = :tenant AND recipient_id = :user"
_ORDER = " ORDER BY created_at DESC, id DESC LIMIT :limit"
_LOCK = text(
    f"SELECT {_COLUMNS} FROM notifications "
    "WHERE tenant_id = :tenant AND recipient_id = :user AND id = :id FOR UPDATE"
)
_MARK_READ = text(
    "UPDATE notifications SET read_at = now() "
    f"WHERE tenant_id = :tenant AND id = :id RETURNING {_COLUMNS}"
)


def _escape_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


class SqlNotificationRepository:
    """Implements ``NotificationRepository``."""

    def __init__(self, session: Session) -> None:
        self._session = session

    def insert(
        self,
        notification_id: uuid.UUID,
        tenant_id: uuid.UUID,
        *,
        recipient_id: uuid.UUID,
        project_id: uuid.UUID,
        event_id: uuid.UUID,
        issue_id: uuid.UUID | None,
        type: str,
        issue_code: str | None = None,
        issue_title: str | None = None,
    ) -> bool:
        result = self._session.execute(
            _INSERT,
            {
                "id": notification_id,
                "tenant": tenant_id,
                "recipient": recipient_id,
                "project": project_id,
                "event": event_id,
                "issue": issue_id,
                "type": type,
                "code": issue_code,
                "title": issue_title,
            },
        )
        return result.first() is not None

    def active_member_roles(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID
    ) -> dict[uuid.UUID, tuple[str, ...]]:
        rows = self._session.execute(_MEMBERS, {"tenant": tenant_id, "project": project_id})
        return {r.user_id: tuple(r.roles) for r in rows}

    def awaiting_review(
        self, tenant_id: uuid.UUID, issue_id: uuid.UUID, user_id: uuid.UUID, can_verify: bool
    ) -> bool:
        predicate, params = awaiting_my_review(user_id, can_verify)
        row = self._session.execute(
            text(
                f"SELECT 1 FROM issues i WHERE i.tenant_id = :tenant AND i.id = :id AND {predicate}"
            ),
            {**params, "tenant": tenant_id, "id": issue_id},
        ).first()
        return row is not None

    def list_for_recipient(
        self,
        tenant_id: uuid.UUID,
        recipient_id: uuid.UUID,
        filters: NotificationFilters,
        after: tuple[datetime, uuid.UUID] | None,
        limit: int,
    ) -> list[NotificationRow]:
        sql = _LIST
        params: dict[str, object] = {"tenant": tenant_id, "user": recipient_id, "limit": limit}
        if filters.q:
            sql += " AND type ILIKE :q ESCAPE '\\'"
            params["q"] = f"%{_escape_like(filters.q)}%"
        if filters.read is not None:
            sql += " AND (read_at IS NOT NULL) = :read"
            params["read"] = filters.read
        if after is not None:
            sql += " AND (created_at, id) < (:after_at, :after_id)"
            params["after_at"], params["after_id"] = after
        rows = self._session.execute(text(sql + _ORDER), params).mappings()
        return [NotificationRow(**r) for r in rows]

    def lock(
        self, tenant_id: uuid.UUID, recipient_id: uuid.UUID, notification_id: uuid.UUID
    ) -> NotificationRow | None:
        rows = self._session.execute(
            _LOCK, {"tenant": tenant_id, "user": recipient_id, "id": notification_id}
        ).mappings()
        found = rows.one_or_none()
        return None if found is None else NotificationRow(**found)

    def mark_read(self, tenant_id: uuid.UUID, notification_id: uuid.UUID) -> NotificationRow:
        rows = self._session.execute(_MARK_READ, {"tenant": tenant_id, "id": notification_id})
        return NotificationRow(**rows.mappings().one())
