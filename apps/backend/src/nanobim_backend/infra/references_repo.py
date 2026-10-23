"""SQL access for project references and their approval records."""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any

from psycopg.errors import UniqueViolation
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from nanobim_backend.app.ports import (
    ApprovalRecordRow,
    ReferenceCodeTaken,
    ReferenceFilters,
    ReferenceRow,
)
from nanobim_backend.infra.projects_repo import _escape_like

_COLUMNS = (
    "id, tenant_id, project_id, source_revision_id, code, code_normalized, title, category, "
    "discipline, owner_id, effective_date, state, revision, archive_reason, created_by, "
    "created_at, updated_at"
)
_FIELDS = _COLUMNS.split(", ")
_CODE_INDEXES = ("uq_project_references_open_code", "uq_project_references_active_code")
_INSERT = text(
    f"INSERT INTO project_references ({_COLUMNS}) VALUES (:id, :tenant_id, :project_id, "
    ":source_revision_id, :code, :code_normalized, :title, :category, :discipline, :owner_id, "
    ":effective_date, :state, :revision, :archive_reason, :created_by, :created_at, :updated_at)"
)
_SCOPE = "tenant_id = :tenant AND project_id = :project"
_GET = text(f"SELECT {_COLUMNS} FROM project_references WHERE {_SCOPE} AND id = :id")
_LOCK = text(f"SELECT {_COLUMNS} FROM project_references WHERE {_SCOPE} AND id = :id FOR UPDATE")
_LOCK_ACTIVE = text(
    f"SELECT {_COLUMNS} FROM project_references WHERE {_SCOPE} "
    "AND code_normalized = :code AND state = 'APPROVED_ACTIVE' AND id <> :exclude FOR UPDATE"
)
_SET_STATE = text(
    "UPDATE project_references SET state = :state, archive_reason = :reason, "
    "revision = revision + 1, updated_at = now() "
    f"WHERE {_SCOPE} AND id = :id AND revision = :expected RETURNING {_COLUMNS}"
)
_INSERT_APPROVAL = text(
    "INSERT INTO approval_records (id, tenant_id, project_id, resource_id, revision_id, decision, "
    "note, actor_id, created_at) VALUES (:id, :tenant_id, :project_id, :resource_id, "
    ":revision_id, :decision, :note, :actor_id, :created_at)"
)


def _row(r: Any) -> ReferenceRow:
    return ReferenceRow(**{k: getattr(r, k) for k in _FIELDS})


class SqlReferencesRepository:
    """Implements ``ReferencesRepository``."""

    def __init__(self, session: Session) -> None:
        self._session = session

    def insert(self, row: ReferenceRow) -> None:
        try:
            with self._session.begin_nested():
                self._session.execute(_INSERT, vars(row))
        except IntegrityError as exc:
            if (
                isinstance(exc.orig, UniqueViolation)
                and exc.orig.diag.constraint_name in _CODE_INDEXES
            ):
                raise ReferenceCodeTaken(row.code) from exc
            raise

    def get(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, reference_id: uuid.UUID
    ) -> ReferenceRow | None:
        r = self._session.execute(
            _GET, {"tenant": tenant_id, "project": project_id, "id": reference_id}
        ).one_or_none()
        return None if r is None else _row(r)

    def lock(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, reference_id: uuid.UUID
    ) -> ReferenceRow | None:
        r = self._session.execute(
            _LOCK, {"tenant": tenant_id, "project": project_id, "id": reference_id}
        ).one_or_none()
        return None if r is None else _row(r)

    def lock_active_by_code(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        code_normalized: str,
        exclude_id: uuid.UUID,
    ) -> ReferenceRow | None:
        r = self._session.execute(
            _LOCK_ACTIVE,
            {
                "tenant": tenant_id,
                "project": project_id,
                "code": code_normalized,
                "exclude": exclude_id,
            },
        ).one_or_none()
        return None if r is None else _row(r)

    def list(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        filters: ReferenceFilters,
        after: tuple[datetime, uuid.UUID] | None,
        limit: int,
    ) -> list[ReferenceRow]:
        sql = f"SELECT {_COLUMNS} FROM project_references WHERE {_SCOPE}"
        params: dict[str, Any] = {"tenant": tenant_id, "project": project_id, "limit": limit}
        if filters.q is not None:
            sql += " AND (code ILIKE :q ESCAPE '\\' OR title ILIKE :q ESCAPE '\\')"
            params["q"] = "%" + _escape_like(filters.q) + "%"
        if filters.state is not None:
            sql += " AND state = :state"
            params["state"] = filters.state
        if filters.discipline is not None:
            sql += " AND discipline = :discipline"
            params["discipline"] = filters.discipline
        if after is not None:
            sql += " AND (created_at, id) > (:after_at, :after_id)"
            params["after_at"], params["after_id"] = after
        sql += " ORDER BY created_at, id LIMIT :limit"
        return [_row(r) for r in self._session.execute(text(sql), params).all()]

    def set_state(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        reference_id: uuid.UUID,
        expected_revision: int,
        state: str,
        archive_reason: str | None = None,
    ) -> ReferenceRow | None:
        r = self._session.execute(
            _SET_STATE,
            {
                "tenant": tenant_id,
                "project": project_id,
                "id": reference_id,
                "expected": expected_revision,
                "state": state,
                "reason": archive_reason,
            },
        ).one_or_none()
        return None if r is None else _row(r)

    def append_approval(self, row: ApprovalRecordRow) -> None:
        self._session.execute(_INSERT_APPROVAL, vars(row))
