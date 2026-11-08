"""SQL access for project model bindings."""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any

from psycopg.errors import UniqueViolation
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from nanobim_backend.app.ports import ModelBindingRow, ModelIdentityTaken
from nanobim_backend.domain.models import escape_like

_COLUMNS = (
    "id, tenant_id, project_id, document_key, identity_kind, lineage_id, display_name, "
    "discipline, state, revision, bound_by_user_id, bound_by_device_id, created_at"
)
_FIELDS = _COLUMNS.split(", ")
_INSERT = text(
    f"INSERT INTO model_bindings ({_COLUMNS}) VALUES (:id, :tenant_id, :project_id, "
    ":document_key, :identity_kind, :lineage_id, :display_name, :discipline, :state, "
    ":revision, :bound_by_user_id, :bound_by_device_id, :created_at)"
)
_BY_IDENTITY = text(
    f"SELECT {_COLUMNS} FROM model_bindings WHERE tenant_id = :tenant "
    "AND identity_kind = :kind AND document_key = :key"
)
_BY_ID = text(
    f"SELECT {_COLUMNS} FROM model_bindings "
    "WHERE tenant_id = :tenant AND project_id = :project AND id = :id FOR SHARE"
)


def _row(r: Any) -> ModelBindingRow:
    return ModelBindingRow(**{k: getattr(r, k) for k in _FIELDS})


class SqlModelBindingRepository:
    """Implements ``ModelBindingRepository``."""

    def __init__(self, session: Session) -> None:
        self._session = session

    def insert(self, row: ModelBindingRow) -> None:
        try:
            with self._session.begin_nested():
                self._session.execute(_INSERT, vars(row))
        except IntegrityError as exc:
            if (
                isinstance(exc.orig, UniqueViolation)
                and exc.orig.diag.constraint_name == "uq_model_bindings_identity"
            ):
                raise ModelIdentityTaken(row.document_key) from exc
            raise

    def find_by_identity(
        self, tenant_id: uuid.UUID, identity_kind: str, document_key: str
    ) -> ModelBindingRow | None:
        r = self._session.execute(
            _BY_IDENTITY, {"tenant": tenant_id, "kind": identity_kind, "key": document_key}
        ).one_or_none()
        return None if r is None else _row(r)

    def get(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, binding_id: uuid.UUID
    ) -> ModelBindingRow | None:
        r = self._session.execute(
            _BY_ID, {"tenant": tenant_id, "project": project_id, "id": binding_id}
        ).one_or_none()
        return None if r is None else _row(r)

    def list_page(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        *,
        q: str | None,
        status: str | None,
        discipline: str | None,
        after: tuple[datetime, uuid.UUID] | None,
        limit: int,
    ) -> list[ModelBindingRow]:
        sql = (
            f"SELECT {_COLUMNS} FROM model_bindings "
            "WHERE tenant_id = :tenant AND project_id = :project"
        )
        params: dict[str, Any] = {"tenant": tenant_id, "project": project_id, "limit": limit + 1}
        if q is not None:
            sql += " AND display_name ILIKE '%' || :q || '%' ESCAPE '\\'"
            params["q"] = escape_like(q)
        if status is not None:
            sql += " AND state = :status"
            params["status"] = status
        if discipline is not None:
            sql += " AND discipline = :discipline"
            params["discipline"] = discipline
        if after is not None:
            sql += " AND (created_at, id) < (:after_at, :after_id)"
            params["after_at"], params["after_id"] = after
        sql += " ORDER BY created_at DESC, id DESC LIMIT :limit"
        return [_row(r) for r in self._session.execute(text(sql), params).all()]
