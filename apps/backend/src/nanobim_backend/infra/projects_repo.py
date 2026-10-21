"""SQL access for project reads."""

from __future__ import annotations

import uuid
from datetime import date, datetime

from sqlalchemy import text
from sqlalchemy.orm import Session

from nanobim_backend.app.ports import ProjectFilters, ProjectRow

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
_INSERT = text(
    "INSERT INTO projects (id, tenant_id, code, code_normalized, name, owner_id, mode, phase, "
    "timezone, start_date, end_date) "
    "VALUES (:id, :tenant, :code, :normalized, :name, :owner, :mode, :phase, :tz, :start, :end) "
    "ON CONFLICT ON CONSTRAINT uq_projects_tenant_code DO NOTHING "
    "RETURNING " + _COLUMNS.replace("p.", "")
)


def _escape_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


class SqlProjectRepository:
    """Implements ``ProjectRepository``."""

    def __init__(self, session: Session) -> None:
        self._session = session

    def list_for_member(
        self,
        tenant_id: uuid.UUID,
        user_id: uuid.UUID,
        filters: ProjectFilters,
        after: tuple[datetime, uuid.UUID] | None,
        limit: int,
    ) -> list[ProjectRow]:
        sql = _LIST
        params: dict[str, object] = {"tenant": tenant_id, "user": user_id, "limit": limit}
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
            sql += " AND (p.created_at, p.id) < (:after_at, :after_id)"
            params["after_at"], params["after_id"] = after
        rows = self._session.execute(text(sql + _ORDER), params).mappings()
        return [ProjectRow(**r) for r in rows]

    def get(self, tenant_id: uuid.UUID, project_id: uuid.UUID) -> ProjectRow | None:
        rows = self._session.execute(_GET, {"tenant": tenant_id, "project": project_id}).mappings()
        found = rows.one_or_none()
        return None if found is None else ProjectRow(**found)

    def insert(
        self,
        project_id: uuid.UUID,
        tenant_id: uuid.UUID,
        *,
        code: str,
        code_normalized: str,
        name: str,
        owner_id: uuid.UUID,
        mode: str,
        phase: str | None,
        timezone: str,
        start_date: date | None,
        end_date: date | None,
    ) -> ProjectRow | None:
        rows = self._session.execute(
            _INSERT,
            {
                "id": project_id,
                "tenant": tenant_id,
                "code": code,
                "normalized": code_normalized,
                "name": name,
                "owner": owner_id,
                "mode": mode,
                "phase": phase,
                "tz": timezone,
                "start": start_date,
                "end": end_date,
            },
        ).mappings()
        created = rows.one_or_none()
        return None if created is None else ProjectRow(**created)
