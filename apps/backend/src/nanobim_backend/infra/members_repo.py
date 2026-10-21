"""SQL for project membership listing and the member-set revision."""

from __future__ import annotations

import uuid

from sqlalchemy import text
from sqlalchemy.orm import Session

from nanobim_backend.app.ports import MemberRow

_COLUMNS = "user_id, roles, active, revision"
_FIRST = text(
    f"SELECT {_COLUMNS} FROM project_memberships WHERE tenant_id = :t AND project_id = :p "
    "ORDER BY user_id LIMIT :n"
)
_AFTER = text(
    f"SELECT {_COLUMNS} FROM project_memberships WHERE tenant_id = :t AND project_id = :p "
    "AND user_id > :after ORDER BY user_id LIMIT :n"
)
# Keep a concurrent member mutation (and its revision bump) from committing between
# this read and list() under READ COMMITTED. Concurrent readers can share the lock.
_REVISION = text("SELECT members_revision FROM projects WHERE id = :p FOR SHARE")


class SqlMemberRepository:
    """Implements ``MemberRepository``."""

    def __init__(self, session: Session) -> None:
        self._session = session

    def list(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, after: uuid.UUID | None, limit: int
    ) -> list[MemberRow]:
        params: dict[str, object] = {"t": tenant_id, "p": project_id, "n": limit}
        if after is None:
            rows = self._session.execute(_FIRST, params).mappings()
        else:
            rows = self._session.execute(_AFTER, {**params, "after": after}).mappings()
        return [
            MemberRow(r["user_id"], tuple(r["roles"]), r["active"], r["revision"]) for r in rows
        ]

    def members_revision(self, project_id: uuid.UUID) -> int:
        value: int = self._session.execute(_REVISION, {"p": project_id}).scalar_one()
        return value
