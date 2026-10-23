"""SQL access for tenant scope lookups (users, projects, project memberships)."""

from __future__ import annotations

import uuid
from collections.abc import Mapping

from sqlalchemy import TextClause, text
from sqlalchemy.orm import Session

from nanobim_backend.app.ports import MembershipRecord, UserRecord

_USER = text(
    "SELECT u.id, u.tenant_id, u.active, u.display_name, u.email "
    "FROM users u JOIN tenants t ON t.id = u.tenant_id "
    "WHERE t.oidc_issuer = :issuer AND u.oidc_subject = :subject"
)
_TENANT = text("SELECT id FROM tenants WHERE oidc_issuer = :issuer")
_PROVISION = text(
    "INSERT INTO users (id, tenant_id, oidc_issuer, oidc_subject, display_name, email) "
    "VALUES (:id, :tenant, :issuer, :subject, :name, :email) "
    "ON CONFLICT (oidc_issuer, oidc_subject) DO NOTHING"
)
_REFRESH = text("UPDATE users SET display_name = :name, email = :email WHERE id = :id")
_MEMBERSHIP = text(
    """
    SELECT p.archived_at IS NOT NULL AS archived, m.roles, m.active
    FROM projects p
    LEFT JOIN project_memberships m
        ON m.project_id = p.id AND m.tenant_id = p.tenant_id AND m.user_id = :user
    WHERE p.id = :project AND p.tenant_id = :tenant
    """
)

_LOCK_PROJECT = text(
    "SELECT archived_at IS NOT NULL AS archived FROM projects "
    "WHERE id = :project AND tenant_id = :tenant FOR SHARE"
)
_LOCK_USER = text("SELECT active FROM users WHERE tenant_id = :tenant AND id = :user FOR SHARE")
_LOCK_MEMBERSHIP = text(
    "SELECT roles, active FROM project_memberships "
    "WHERE tenant_id = :tenant AND project_id = :project AND user_id = :user FOR SHARE"
)


_GRANTS = (
    "SELECT capability FROM project_capability_grants "
    "WHERE tenant_id = :tenant AND project_id = :project AND user_id = :user"
)
_READ_GRANTS = text(_GRANTS)
_LOCK_GRANTS = text(f"{_GRANTS} FOR SHARE")

_PROJECT_ARCHIVED = text(
    "SELECT archived_at IS NOT NULL AS archived FROM projects "
    "WHERE id = :project AND tenant_id = :tenant"
)


class SqlScopeRepository:
    def __init__(self, session: Session) -> None:
        self._session = session

    def resolve_user(self, issuer: str, subject: str) -> UserRecord | None:
        row = self._session.execute(_USER, {"issuer": issuer, "subject": subject}).one_or_none()
        if row is None:
            return None
        return UserRecord(
            user_id=row.id,
            tenant_id=row.tenant_id,
            active=row.active,
            display_name=row.display_name,
            email=row.email,
        )

    def tenant_by_issuer(self, issuer: str) -> uuid.UUID | None:
        tenant: uuid.UUID | None = self._session.execute(_TENANT, {"issuer": issuer}).scalar()
        return tenant

    def provision_user(
        self,
        tenant_id: uuid.UUID,
        issuer: str,
        subject: str,
        display_name: str,
        email: str | None,
    ) -> None:
        self._session.execute(
            _PROVISION,
            {
                "id": uuid.uuid4(),
                "tenant": tenant_id,
                "issuer": issuer,
                "subject": subject,
                "name": display_name,
                "email": email,
            },
        )

    def refresh_user_profile(
        self, user_id: uuid.UUID, display_name: str, email: str | None
    ) -> None:
        self._session.execute(_REFRESH, {"id": user_id, "name": display_name, "email": email})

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
        params = {"tenant": tenant_id, "project": project_id, "user": user_id}
        return MembershipRecord(
            project_archived=row.archived,
            roles=frozenset(row.roles),
            active=row.active,
            granted=self._granted(_READ_GRANTS, params),
        )

    def lock_project_membership(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, user_id: uuid.UUID
    ) -> MembershipRecord | None:
        params = {"tenant": tenant_id, "project": project_id, "user": user_id}
        project = self._session.execute(_LOCK_PROJECT, params).one_or_none()
        if project is None:
            return None
        member = self._session.execute(_LOCK_MEMBERSHIP, params).one_or_none()
        if member is None:
            return MembershipRecord(
                project_archived=project.archived, roles=frozenset(), active=False
            )
        return MembershipRecord(
            project_archived=project.archived,
            roles=frozenset(member.roles),
            active=member.active,
            granted=self._granted(_LOCK_GRANTS, params),
        )

    def lock_membership(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, user_id: uuid.UUID
    ) -> MembershipRecord | None:
        params = {"tenant": tenant_id, "project": project_id, "user": user_id}
        project = self._session.execute(_PROJECT_ARCHIVED, params).one_or_none()
        if project is None:
            return None
        member = self._session.execute(_LOCK_MEMBERSHIP, params).one_or_none()
        if member is None:
            return MembershipRecord(
                project_archived=project.archived, roles=frozenset(), active=False
            )
        return MembershipRecord(
            project_archived=project.archived,
            roles=frozenset(member.roles),
            active=member.active,
            granted=self._granted(_LOCK_GRANTS, params),
        )

    def _granted(self, statement: TextClause, params: Mapping[str, object]) -> frozenset[str]:
        return frozenset(self._session.execute(statement, params).scalars())

    def lock_active_user(self, tenant_id: uuid.UUID, user_id: uuid.UUID) -> bool:
        active = self._session.execute(
            _LOCK_USER, {"tenant": tenant_id, "user": user_id}
        ).scalar_one_or_none()
        return bool(active)
