"""SQL for project membership listing and the member-set revision."""

from __future__ import annotations

import uuid
from collections.abc import Iterable
from datetime import datetime

from sqlalchemy import text
from sqlalchemy.orm import Session

from nanobim_backend.app.ports import ListedMember, LockedProject, MemberRow

_COLUMNS = "user_id, roles, active, revision"
# btrim() alone strips only spaces; a tab- or newline-only name must fall through too.
_BLANKS = r"E' \t\n\r'"
_NAME = (
    f"COALESCE(NULLIF(btrim(u.display_name, {_BLANKS}), ''), "
    f"NULLIF(btrim(u.email, {_BLANKS}), ''), '')"
)
_JOINED = (
    "SELECT m.user_id, m.roles, m.active, m.revision, "
    f"{_NAME} AS display_name, m.created_at "
    "FROM project_memberships m JOIN users u ON u.id = m.user_id AND u.tenant_id = m.tenant_id "
    "WHERE m.tenant_id = :t AND m.project_id = :p"
)
_FIRST = text(f"{_JOINED} ORDER BY m.created_at, m.user_id LIMIT :n")
_AFTER = text(
    f"{_JOINED} AND (m.created_at, m.user_id) > (:at, :uid) "
    "ORDER BY m.created_at, m.user_id LIMIT :n"
)
# Keep a concurrent member mutation (and its revision bump) from committing between
# this read and list() under READ COMMITTED. Concurrent readers can share the lock.
_REVISION = text("SELECT members_revision FROM projects WHERE id = :p FOR SHARE")
_LOCK_PROJECT = text(
    "SELECT members_revision, archived_at IS NOT NULL FROM projects "
    "WHERE id = :p AND tenant_id = :t FOR UPDATE"
)
_LOCK_MEMBERS = text(
    f"SELECT {_COLUMNS} FROM project_memberships WHERE tenant_id = :t AND project_id = :p "
    "AND user_id = ANY(:u) ORDER BY user_id FOR UPDATE"
)
_MANAGERS = text(
    "SELECT user_id FROM project_memberships WHERE tenant_id = :t AND project_id = :p "
    "AND active AND 'PROJECT_MANAGER' = ANY(roles)"
)
_NAMES = text(f"SELECT u.id, {_NAME} FROM users u WHERE u.tenant_id = :t AND u.id = ANY(:u)")
_ACTIVE_USERS = text("SELECT id FROM users WHERE tenant_id = :t AND active AND id = ANY(:u)")
_INSERT = text(
    "INSERT INTO project_memberships (tenant_id, project_id, user_id, roles, active) "
    "VALUES (:t, :p, :u, :r, :a) RETURNING revision"
)
_UPDATE = text(
    "UPDATE project_memberships SET roles = :r, active = :a, revision = revision + 1 "
    "WHERE tenant_id = :t AND project_id = :p AND user_id = :u RETURNING revision"
)
_DELETE_GRANTS = text(
    "DELETE FROM project_capability_grants "
    "WHERE tenant_id = :t AND project_id = :p AND user_id = :u"
)
_BUMP = text(
    "UPDATE projects SET members_revision = members_revision + 1 WHERE id = :p "
    "RETURNING members_revision"
)


class SqlMemberRepository:
    """Implements ``MemberRepository``."""

    def __init__(self, session: Session) -> None:
        self._session = session

    def list(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        after: tuple[datetime, uuid.UUID] | None,
        limit: int,
    ) -> list[ListedMember]:
        params: dict[str, object] = {"t": tenant_id, "p": project_id, "n": limit}
        if after is None:
            rows = self._session.execute(_FIRST, params).mappings()
        else:
            at, uid = after
            rows = self._session.execute(_AFTER, {**params, "at": at, "uid": uid}).mappings()
        return [
            ListedMember(
                r["user_id"],
                tuple(r["roles"]),
                r["active"],
                r["revision"],
                r["display_name"],
                r["created_at"],
            )
            for r in rows
        ]

    def members_revision(self, project_id: uuid.UUID) -> int:
        value: int = self._session.execute(_REVISION, {"p": project_id}).scalar_one()
        return value

    def lock_project(self, tenant_id: uuid.UUID, project_id: uuid.UUID) -> LockedProject | None:
        row = self._session.execute(_LOCK_PROJECT, {"p": project_id, "t": tenant_id}).first()
        return None if row is None else LockedProject(row[0], row[1])

    def lock_members(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, user_ids: Iterable[uuid.UUID]
    ) -> dict[uuid.UUID, MemberRow]:
        rows = self._session.execute(
            _LOCK_MEMBERS, {"t": tenant_id, "p": project_id, "u": list(user_ids)}
        ).mappings()
        return {
            r["user_id"]: MemberRow(r["user_id"], tuple(r["roles"]), r["active"], r["revision"], "")
            for r in rows
        }

    def active_manager_ids(self, tenant_id: uuid.UUID, project_id: uuid.UUID) -> set[uuid.UUID]:
        rows = self._session.execute(_MANAGERS, {"t": tenant_id, "p": project_id})
        return {r[0] for r in rows}

    def active_tenant_users(
        self, tenant_id: uuid.UUID, user_ids: Iterable[uuid.UUID]
    ) -> set[uuid.UUID]:
        rows = self._session.execute(_ACTIVE_USERS, {"t": tenant_id, "u": list(user_ids)})
        return {r[0] for r in rows}

    def display_names(
        self, tenant_id: uuid.UUID, user_ids: Iterable[uuid.UUID]
    ) -> dict[uuid.UUID, str]:
        rows = self._session.execute(_NAMES, {"t": tenant_id, "u": list(user_ids)})
        return {r[0]: r[1] for r in rows}

    def save(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        user_id: uuid.UUID,
        roles: tuple[str, ...],
        active: bool,
        *,
        exists: bool,
    ) -> int:
        params = {"t": tenant_id, "p": project_id, "u": user_id, "r": list(roles), "a": active}
        statement = _UPDATE if exists else _INSERT
        value: int = self._session.execute(statement, params).scalar_one()
        return value

    def delete_grants(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, user_id: uuid.UUID
    ) -> None:
        self._session.execute(_DELETE_GRANTS, {"t": tenant_id, "p": project_id, "u": user_id})

    def bump_members_revision(self, project_id: uuid.UUID) -> int:
        value: int = self._session.execute(_BUMP, {"p": project_id}).scalar_one()
        return value
