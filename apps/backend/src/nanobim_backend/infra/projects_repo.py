"""SQL access for project reads."""

from __future__ import annotations

import logging
import uuid
from collections.abc import Mapping
from datetime import date, datetime

from sqlalchemy import RowMapping, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from nanobim_backend.app.ports import ProjectFilters, ProjectRow

log = logging.getLogger(__name__)

_COLUMNS = (
    "p.id, p.code, p.name, p.owner_id, p.mode, p.phase, p.timezone, p.start_date, "
    "p.end_date, p.archived_at, p.revision, p.created_at"
)
_SCOPE_ID = "s.id AS settings_scope_id"
_SCOPE_JOIN = (
    "LEFT JOIN settings_scopes s ON s.tenant_id = p.tenant_id AND s.kind = 'PROJECT' "
    "AND s.owner_id = p.id"
)
_LIST = f"""
    SELECT {_COLUMNS}, {_SCOPE_ID}
    FROM projects p
    {_SCOPE_JOIN}
    JOIN project_memberships m
        ON m.project_id = p.id AND m.tenant_id = p.tenant_id
    WHERE p.tenant_id = :tenant AND m.user_id = :user AND m.active
"""
_ORDER = " ORDER BY p.created_at DESC, p.id DESC LIMIT :limit"
_GET = text(
    f"SELECT {_COLUMNS}, {_SCOPE_ID} FROM projects p {_SCOPE_JOIN} "
    "WHERE p.tenant_id = :tenant AND p.id = :project"
)
_INSERT = text(
    "WITH p AS (INSERT INTO projects (id, tenant_id, code, code_normalized, name, owner_id, "
    "mode, phase, timezone, start_date, end_date) "
    "VALUES (:id, :tenant, :code, :normalized, :name, :owner, :mode, :phase, :tz, :start, :end) "
    "ON CONFLICT ON CONSTRAINT uq_projects_tenant_code DO NOTHING "
    "RETURNING *), "
    "s AS (INSERT INTO settings_scopes (id, tenant_id, kind, owner_id) "
    "SELECT :scope_id, p.tenant_id, 'PROJECT', p.id FROM p "
    "ON CONFLICT (tenant_id, kind, owner_id) DO NOTHING RETURNING id) "
    f"SELECT {_COLUMNS}, "
    "(SELECT id FROM s) AS settings_scope_id FROM p"
)
_LOCK = text(f"{_GET.text} FOR UPDATE OF p")
_LOCK_SHARED = text(f"{_GET.text} FOR SHARE OF p")
_UPDATABLE = frozenset(
    {
        "code",
        "code_normalized",
        "name",
        "owner_id",
        "mode",
        "phase",
        "timezone",
        "start_date",
        "end_date",
    }
)
_SETTINGS_SCOPE = (
    "(SELECT s.id FROM settings_scopes s WHERE s.tenant_id = projects.tenant_id "
    "AND s.kind = 'PROJECT' AND s.owner_id = projects.id) AS settings_scope_id"
)
_RETURNING = f" RETURNING {_COLUMNS.replace('p.', '')}, {_SETTINGS_SCOPE}"
_ARCHIVE = text(
    "UPDATE projects SET archived_at = now(), revision = revision + 1, updated_at = now() "
    "WHERE tenant_id = :tenant AND id = :project" + _RETURNING
)


def _project_row(r: RowMapping) -> ProjectRow:
    """Build a row; a project without its PROJECT scope violates an invariant (500)."""
    if r["settings_scope_id"] is None:
        log.error("project %s has no PROJECT settings scope", r["id"])
        raise RuntimeError(f"project {r['id']} has no PROJECT settings scope")
    return ProjectRow(**r)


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
        return [_project_row(r) for r in rows]

    def get(self, tenant_id: uuid.UUID, project_id: uuid.UUID) -> ProjectRow | None:
        rows = self._session.execute(_GET, {"tenant": tenant_id, "project": project_id}).mappings()
        found = rows.one_or_none()
        return None if found is None else _project_row(found)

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
                "scope_id": uuid.uuid4(),
            },
        ).mappings()
        created = rows.one_or_none()
        return None if created is None else _project_row(created)

    def lock(self, tenant_id: uuid.UUID, project_id: uuid.UUID) -> ProjectRow | None:
        rows = self._session.execute(_LOCK, {"tenant": tenant_id, "project": project_id})
        found = rows.mappings().one_or_none()
        return None if found is None else _project_row(found)

    def lock_shared(self, tenant_id: uuid.UUID, project_id: uuid.UUID) -> ProjectRow | None:
        rows = self._session.execute(_LOCK_SHARED, {"tenant": tenant_id, "project": project_id})
        found = rows.mappings().one_or_none()
        return None if found is None else _project_row(found)

    def update(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, changes: Mapping[str, object]
    ) -> ProjectRow | None:
        unknown = set(changes) - _UPDATABLE
        if unknown:
            raise ValueError(f"not updatable: {sorted(unknown)}")
        assignments = "".join(f"{column} = :{column}, " for column in changes)
        statement = text(
            f"UPDATE projects SET {assignments}revision = revision + 1, updated_at = now() "
            "WHERE tenant_id = :tenant AND id = :project" + _RETURNING
        )
        params = {**changes, "tenant": tenant_id, "project": project_id}
        try:
            with self._session.begin_nested():
                rows = self._session.execute(statement, params).mappings()
                updated = rows.one()
        except IntegrityError as exc:
            if "uq_projects_tenant_code" not in str(exc.orig):
                raise
            return None
        return _project_row(updated)

    def archive(self, tenant_id: uuid.UUID, project_id: uuid.UUID) -> ProjectRow:
        rows = self._session.execute(_ARCHIVE, {"tenant": tenant_id, "project": project_id})
        return _project_row(rows.mappings().one())
