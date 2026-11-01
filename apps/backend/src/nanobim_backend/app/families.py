"""Family catalog use cases (list) and the public projection."""

from __future__ import annotations

import hashlib
import json
import uuid

from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.messages import CURSOR_INVALID, VALIDATION_FAILED
from nanobim_backend.app.ports import FamilyFilters, FamilyPage, FamilyRow, UnitOfWork
from nanobim_backend.domain.families import Q_MAX, QA_STATES


def _bad_query(path: str, code: str, message: str) -> AppError:
    return AppError(400, VALIDATION_FAILED, message, False, (FieldError(path, code, message),))


def _uuid(path: str, value: str | None) -> uuid.UUID | None:
    if value is None:
        return None
    try:
        return uuid.UUID(value)
    except ValueError:
        raise _bad_query(path, "format", f"{path.rsplit('/', 1)[1]} must be a uuid") from None


def build_filters(
    q: str | None,
    status: str | None,
    discipline: str | None,
    catalog_id: str | None,
    type_id: str | None,
) -> FamilyFilters:
    """Validate list filters; every failure is a 400 with the offending query field."""
    if q is not None and len(q) > Q_MAX:
        raise _bad_query("/query/q", "maxLength", "q must be at most 200 characters")
    if status is not None and status not in QA_STATES:
        raise _bad_query("/query/status", "enum", "status must be one of " + ", ".join(QA_STATES))
    return FamilyFilters(
        q,
        status,
        discipline,
        _uuid("/query/catalogId", catalog_id),
        _uuid("/query/typeId", type_id),
    )


def filter_hash(filters: FamilyFilters) -> str:
    """Stable hash over all five filters; an absent filter differs from an empty string."""
    parts = [
        filters.q,
        filters.status,
        filters.discipline,
        None if filters.catalog_id is None else str(filters.catalog_id),
        None if filters.type_id is None else str(filters.type_id),
    ]
    return hashlib.sha256(json.dumps(parts, separators=(",", ":")).encode()).hexdigest()


def list_families(
    uow: UnitOfWork,
    tenant_id: uuid.UUID,
    filters: FamilyFilters,
    after_family_id: uuid.UUID | None,
    limit: int,
) -> FamilyPage:
    """List one page; ``after_family_id`` is the cursor anchor, resolved in the same unit of work.

    A missing anchor (no current revision in this tenant) is a 422 ``CURSOR_INVALID``.
    """
    with uow:
        after = None
        if after_family_id is not None:
            after = uow.families.current_sort_key(tenant_id, after_family_id)
            if after is None:
                raise AppError(422, CURSOR_INVALID, "cursor is invalid", False)
        return uow.families.list_page(tenant_id, filters, after, limit)


def to_public_family(row: FamilyRow) -> dict[str, object]:
    """Project a current family revision to exactly the ``family.json`` properties."""
    return {
        "id": str(row.family_id),
        "revisionId": str(row.id),
        "catalogId": str(row.catalog_id),
        "name": row.name,
        "category": row.category,
        "types": [{"id": str(t.id), "name": t.name} for t in row.types],
        "qaState": row.qa_state,
        "revitMajor": row.revit_major,
    }
