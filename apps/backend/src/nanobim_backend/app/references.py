"""References: list, create and the public projection."""

from __future__ import annotations

import hashlib
import json
import uuid
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import UTC, date, datetime
from typing import Any

from nanobim_backend.app.audit import record_audit
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.issues import _assignee_eligible, _lock_caller
from nanobim_backend.app.messages import (
    FORBIDDEN,
    OWNER_NOT_ELIGIBLE,
    REFERENCE_CODE_CONFLICT,
    SOURCE_NOT_FOUND,
    SOURCE_NOT_READY,
    VALIDATION_FAILED,
)
from nanobim_backend.app.ports import (
    ReferenceCodeTaken,
    ReferenceFilters,
    ReferenceRow,
    UnitOfWork,
)
from nanobim_backend.domain.capabilities import MEMBER_WRITE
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
    if q is not None and len(q) > MAX_QUERY_LENGTH:
        raise _bad("/query/q", "maxLength", "q must be at most 200 characters")
    term = None if q is None else q.strip() or None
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


def _unprocessable(path: str, code: str, message: str) -> AppError:
    return AppError(422, code, message, False, (FieldError(path, code, message),))


def _required_text(body: Mapping[str, Any], name: str) -> str:
    value = str(body[name]).strip()
    if not value:
        message = f"{name} must be at least 1 character"
        raise AppError(
            422, VALIDATION_FAILED, message, False, (FieldError(f"/{name}", "minLength", message),)
        )
    return value


def create_reference(
    uow: UnitOfWork,
    scope: ProjectScope,
    body: Mapping[str, Any],
    correlation_id: uuid.UUID | str,
) -> ReferenceRow:
    """Register a READY source revision as a new ``IN_REVIEW`` reference, with its audit row.

    Call inside the caller's ``with uow:``; any exception rolls everything back. ``body`` is
    already schema-valid. Lock order: project, caller membership and user, source revision,
    owner. A duplicate open code surfaces only from the unique index, so concurrent creates
    are safe; a code equal to an ``APPROVED_ACTIVE`` reference is a replacement and allowed.
    """
    code = _required_text(body, "code")
    title = _required_text(body, "title")
    if MEMBER_WRITE not in _lock_caller(uow, scope):
        raise AppError(403, FORBIDDEN, "capability denied", False)
    source = uow.sources.lock_source_revision(
        scope.tenant_id, scope.project_id, uuid.UUID(str(body["sourceRevisionId"]))
    )
    if source is None:
        raise _unprocessable("/sourceRevisionId", SOURCE_NOT_FOUND, "source revision not found")
    if source.state != "READY":
        raise AppError(
            409,
            SOURCE_NOT_READY,
            "source revision is not ready",
            False,
            details={"state": source.state},
        )
    owner_id = uuid.UUID(str(body["ownerId"]))
    if not _assignee_eligible(uow, scope, owner_id):
        raise _unprocessable(
            "/ownerId", OWNER_NOT_ELIGIBLE, "owner must be an active member who can write"
        )
    effective = body.get("effectiveDate")
    now = datetime.now(UTC)
    row = ReferenceRow(
        id=uuid.uuid4(),
        tenant_id=scope.tenant_id,
        project_id=scope.project_id,
        source_revision_id=source.id,
        code=code,
        code_normalized=code.casefold(),
        title=title,
        category=str(body["category"]),
        discipline=None if body.get("discipline") is None else str(body["discipline"]),
        owner_id=owner_id,
        effective_date=None if effective is None else date.fromisoformat(str(effective)),
        state="IN_REVIEW",
        revision=1,
        archive_reason=None,
        created_by=scope.user_id,
        created_at=now,
        updated_at=now,
    )
    try:
        uow.references.insert(row)
    except ReferenceCodeTaken:
        raise AppError(
            409, REFERENCE_CODE_CONFLICT, "reference code already exists", False
        ) from None
    record_audit(
        uow,
        scope_or_ids=scope,
        action="reference.created",
        entity_id=row.id,
        entity_revision=1,
        correlation_id=correlation_id,
    )
    return row
