"""SQL access for tenant scope lookups (users, projects, project memberships)."""

from __future__ import annotations

import uuid

from sqlalchemy import text
from sqlalchemy.orm import Session

from nanobim_backend.app.ports import MembershipRecord, UserRecord

_USER = text(
    "SELECT id, tenant_id, active FROM users "
    "WHERE oidc_issuer = :issuer AND oidc_subject = :subject"
)
_MEMBERSHIP = text(
    """
    SELECT p.archived_at IS NOT NULL AS archived, m.roles, m.active
    FROM projects p
    LEFT JOIN project_memberships m
        ON m.project_id = p.id AND m.tenant_id = p.tenant_id AND m.user_id = :user
    WHERE p.id = :project AND p.tenant_id = :tenant
    """
)


class SqlScopeRepository:
    def __init__(self, session: Session) -> None:
        self._session = session

    def resolve_user(self, issuer: str, subject: str) -> UserRecord | None:
        row = self._session.execute(_USER, {"issuer": issuer, "subject": subject}).one_or_none()
        if row is None:
            return None
        return UserRecord(user_id=row.id, tenant_id=row.tenant_id, active=row.active)

    def project_membership(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, user_id: uuid.UUID
    ) -> MembershipRecord | None:
        row = self._session.execute(
            _MEMBERSHIP, {"tenant": tenant_id, "project": project_id, "user": user_id}
        ).one_or_none()
        if row is None:
            return None
        if row.roles is None:
            # Project is in the tenant but the user has no membership: no roles, inactive.
            return MembershipRecord(project_archived=row.archived, roles=frozenset(), active=False)
        return MembershipRecord(
            project_archived=row.archived, roles=frozenset(row.roles), active=row.active
        )
