"""Reference reads: list and the public projection."""

from __future__ import annotations

import hashlib
import json
import uuid
from dataclasses import dataclass
from datetime import datetime

from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.messages import VALIDATION_FAILED
from nanobim_backend.app.ports import ReferenceFilters, ReferenceRow, UnitOfWork
from nanobim_backend.domain.etag import make_etag

REFERENCE_STATES = ("DRAFT", "IN_REVIEW", "APPROVED_ACTIVE", "SUPERSEDED", "ARCHIVED")
MAX_QUERY_LENGTH = 200


def _bad(path: str, code: str, message: str) -> AppError:
    return AppError(400, VALIDATION_FAILED, message, False, (FieldError(path, code, message),))


def to_public_reference(row: ReferenceRow) -> dict[str, object]:
    """Project a row to exactly the ``project-reference.json`` properties.

    ``discipline`` and ``effectiveDate`` are omitted when null.
    """
    out: dict[str, object] = {
        "id": str(row.id),
        "projectId": str(row.project_id),
        "sourceRevisionId": str(row.source_revision_id),
        "code": row.code,
        "title": row.title,
        "category": row.category,
        "ownerId": str(row.owner_id),
        "state": row.state,
        "revision": row.revision,
        "etag": make_etag("reference", str(row.id), row.revision),
    }
    if row.discipline is not None:
        out["discipline"] = row.discipline
    if row.effective_date is not None:
        out["effectiveDate"] = row.effective_date.isoformat()
    return out


def build_reference_filters(
    q: str | None, status: str | None, discipline: str | None
) -> ReferenceFilters:
    """Validate list filters; an unknown ``status`` or an over-long ``q`` is 400.

    A blank ``q`` means no filter. ``discipline`` is an exact, case-sensitive match.
    """
    if status is not None and status not in REFERENCE_STATES:
        raise _bad("/query/status", "enum", "status must be one of " + ", ".join(REFERENCE_STATES))
    term = None if q is None else q.strip() or None
    if term is not None and len(term) > MAX_QUERY_LENGTH:
        raise _bad("/query/q", "maxLength", "q must be at most 200 characters")
    return ReferenceFilters(q=term, state=status, discipline=discipline)


def filter_hash(filters: ReferenceFilters) -> str:
    canonical = json.dumps([filters.q, filters.state, filters.discipline], separators=(",", ":"))
    return hashlib.sha256(canonical.encode()).hexdigest()


@dataclass(frozen=True)
class ReferencePage:
    rows: list[ReferenceRow]
    next_position: tuple[datetime, uuid.UUID] | None


def list_references(
    uow: UnitOfWork,
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
    filters: ReferenceFilters,
    after: tuple[datetime, uuid.UUID] | None,
    limit: int,
) -> ReferencePage:
    with uow:
        rows = uow.references.list(tenant_id, project_id, filters, after, limit + 1)
    if len(rows) <= limit:
        return ReferencePage(rows, None)
    page = rows[:limit]
    return ReferencePage(page, (page[-1].created_at, page[-1].id))
