"""SQL access for project reads."""

from __future__ import annotations

import uuid
from collections.abc import Mapping
from typing import Any

from sqlalchemy import text
from sqlalchemy.orm import Session

from nanobim_backend.app.ports import ProjectFilters

_COLUMNS = (
    "p.id, p.code, p.name, p.owner_id, p.mode, p.phase, p.timezone, p.start_date, "
    "p.end_date, p.archived_at, p.revision, p.created_at"
)
_LIST = f"""
    SELECT {_COLUMNS}
    FROM projects p
    JOIN project_memberships m
        ON m.project_id = p.id AND m.tenant_id = p.tenant_id
    WHERE p.tenant_id = :tenant AND m.user_id = :user AND m.active
"""
_ORDER = " ORDER BY p.created_at DESC, p.id DESC LIMIT :limit"
_GET = text(f"SELECT {_COLUMNS} FROM projects p WHERE p.tenant_id = :tenant AND p.id = :project")


def _escape_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


class SqlProjectRepository:
    def __init__(self, session: Session) -> None:
        self._session = session

    def list_for_member(
        self,
        tenant_id: uuid.UUID,
        user_id: uuid.UUID,
        filters: ProjectFilters,
        after: tuple[str, str] | None,
        limit: int,
    ) -> list[Mapping[str, Any]]:
        sql = _LIST
        params: dict[str, Any] = {"tenant": tenant_id, "user": user_id, "limit": limit}
        if filters.q:
            sql += " AND (p.code ILIKE :q ESCAPE '\\' OR p.name ILIKE :q ESCAPE '\\')"
            params["q"] = f"%{_escape_like(filters.q)}%"
        if filters.phase is not None:
            sql += " AND p.phase = :phase"
            params["phase"] = filters.phase
        if filters.archived is not None:
            sql += " AND (p.archived_at IS NOT NULL) = :archived"
            params["archived"] = filters.archived
        if after is not None:
            sql += (
                " AND (p.created_at, p.id) <"
                " (CAST(:after_at AS timestamptz), CAST(:after_id AS uuid))"
            )
            params["after_at"], params["after_id"] = after
        rows = self._session.execute(text(sql + _ORDER), params).mappings().all()
        return [dict(r) for r in rows]

    def get(self, tenant_id: uuid.UUID, project_id: uuid.UUID) -> Mapping[str, Any] | None:
        row = self._session.execute(_GET, {"tenant": tenant_id, "project": project_id}).mappings()
        found = row.one_or_none()
        return None if found is None else dict(found)
