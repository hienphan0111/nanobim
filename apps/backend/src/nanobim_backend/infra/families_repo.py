"""SQL access for the family catalog."""

from __future__ import annotations

import uuid
from typing import Any

from sqlalchemy import bindparam, text
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Session

from nanobim_backend.app.ports import FamilyFilters, FamilyPage, FamilyRow, FamilyTypeRow
from nanobim_backend.domain.models import escape_like

_FIELDS = (
    "id, tenant_id, family_id, catalog_id, name, category, discipline, qa_state, "
    "revit_major, is_current, revision, created_at"
)
_TYPES = text(
    "SELECT family_revision_id, id, name FROM family_types "
    "WHERE tenant_id = :tenant AND family_revision_id IN :ids ORDER BY name, id"
).bindparams(bindparam("ids", expanding=True, type_=UUID(as_uuid=True)))


class SqlFamilyRepository:
    """Implements ``FamilyRepository``."""

    def __init__(self, session: Session) -> None:
        self._session = session

    def current_sort_key(
        self, tenant_id: uuid.UUID, family_id: uuid.UUID
    ) -> tuple[str, uuid.UUID] | None:
        row = self._session.execute(
            text(
                "SELECT lower(name) AS sort_name, family_id FROM family_revisions "
                "WHERE tenant_id = :tenant AND family_id = :family AND is_current"
            ),
            {"tenant": tenant_id, "family": family_id},
        ).first()
        return None if row is None else (row.sort_name, row.family_id)

    def list_page(
        self,
        tenant_id: uuid.UUID,
        filters: FamilyFilters,
        after: tuple[str, uuid.UUID] | None,
        limit: int,
    ) -> FamilyPage:
        sql = (
            f"SELECT {_FIELDS}, lower(r.name) AS sort_name FROM family_revisions r "
            "WHERE r.tenant_id = :tenant AND r.is_current"
        )
        params: dict[str, Any] = {"tenant": tenant_id, "limit": limit + 1}
        if filters.q is not None:
            sql += " AND r.name ILIKE '%' || :q || '%' ESCAPE '\\'"
            params["q"] = escape_like(filters.q)
        if filters.status is not None:
            sql += " AND r.qa_state = :status"
            params["status"] = filters.status
        if filters.discipline is not None:
            sql += " AND r.discipline = :discipline"
            params["discipline"] = filters.discipline
        if filters.catalog_id is not None:
            sql += " AND r.catalog_id = :catalog_id"
            params["catalog_id"] = filters.catalog_id
        if filters.type_id is not None:
            sql += (
                " AND EXISTS (SELECT 1 FROM family_types t WHERE t.family_revision_id = r.id "
                "AND t.id = :type_id AND t.tenant_id = :tenant)"
            )
            params["type_id"] = filters.type_id
        if after is not None:
            sql += " AND (lower(r.name), r.family_id) > (:after_name, :after_id)"
            params["after_name"], params["after_id"] = after
        sql += " ORDER BY lower(r.name), r.family_id LIMIT :limit"
        found = self._session.execute(text(sql), params).all()
        page = found[:limit]
        types: dict[uuid.UUID, list[FamilyTypeRow]] = {}
        if page:
            for t in self._session.execute(
                _TYPES, {"tenant": tenant_id, "ids": [r.id for r in page]}
            ).all():
                types.setdefault(t.family_revision_id, []).append(FamilyTypeRow(t.id, t.name))
        rows = tuple(
            FamilyRow(
                id=r.id,
                tenant_id=r.tenant_id,
                family_id=r.family_id,
                catalog_id=r.catalog_id,
                name=r.name,
                category=r.category,
                discipline=r.discipline,
                qa_state=r.qa_state,
                revit_major=r.revit_major,
                is_current=r.is_current,
                revision=r.revision,
                created_at=r.created_at,
                types=tuple(types.get(r.id, ())),
            )
            for r in page
        )
        next_position = None
        if len(found) > limit:
            last = page[-1]
            next_position = (last.sort_name, last.family_id)
        return FamilyPage(rows=rows, next_position=next_position)
