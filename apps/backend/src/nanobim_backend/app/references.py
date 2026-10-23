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
    NOT_FOUND,
    OWNER_NOT_ELIGIBLE,
    PRECONDITION_FAILED_STALE,
    PROJECT_ARCHIVED,
    REFERENCE_CODE_CONFLICT,
    REFERENCE_REVISION_MISMATCH,
    REFERENCE_STATE_INVALID,
    SOURCE_NOT_FOUND,
    SOURCE_NOT_READY,
    VALIDATION_FAILED,
)
from nanobim_backend.app.ports import (
    ApprovalRecordRow,
    ReferenceCodeTaken,
    ReferenceFilters,
    ReferenceRow,
    UnitOfWork,
)
from nanobim_backend.domain.capabilities import (
    MEMBER_WRITE,
    PROJECT_MANAGE,
    TECHNICAL_APPROVE,
    effective_capabilities,
)
from nanobim_backend.domain.etag import make_etag, matches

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


def to_public_approval(row: ApprovalRecordRow) -> dict[str, object]:
    """Project a row to exactly the ``approval-record.json`` properties."""
    return {
        "id": str(row.id),
        "resourceId": str(row.resource_id),
        "revisionId": str(row.revision_id),
        "decision": row.decision,
        "actorId": str(row.actor_id),
        "createdAt": row.created_at.astimezone(UTC)
        .isoformat(timespec="microseconds")
        .replace("+00:00", "Z"),
    }


def approve_reference(
    uow: UnitOfWork,
    scope: ProjectScope,
    reference_id: uuid.UUID,
    body: Mapping[str, Any],
    if_match: str,
    correlation_id: uuid.UUID | str,
) -> tuple[ApprovalRecordRow, ReferenceRow]:
    """Approve or reject an ``IN_REVIEW`` reference; call inside the caller's ``with uow:``.

    Lock order (PY-9), each step deciding against the locked rows: project, reference, caller
    membership and user, then (APPROVE only) the source revision and the active reference with
    the same code, which is superseded in the same transaction. ``body`` is already schema-valid.
    Any exception rolls everything back.
    """
    project = uow.projects.lock(scope.tenant_id, scope.project_id)
    if project is None:
        raise AppError(404, NOT_FOUND, "project not found", False)
    if project.archived_at is not None:
        raise AppError(409, PROJECT_ARCHIVED, "project is archived", False)
    row = uow.references.lock(scope.tenant_id, scope.project_id, reference_id)
    if row is None:
        raise AppError(404, NOT_FOUND, "reference not found", False)
    membership = uow.scopes.lock_membership(scope.tenant_id, scope.project_id, scope.user_id)
    if (
        membership is None
        or not membership.active
        or not uow.scopes.lock_active_user(scope.tenant_id, scope.user_id)
    ):
        raise AppError(404, NOT_FOUND, "project not found", False)
    if TECHNICAL_APPROVE not in effective_capabilities(membership.roles, membership.granted):
        raise AppError(403, FORBIDDEN, "capability denied", False)
    if scope.user_id in (row.owner_id, row.created_by):
        raise AppError(
            403,
            FORBIDDEN,
            "the owner or creator cannot decide this reference",
            False,
            details={"reason": "DUAL_CONTROL"},
        )
    if not matches(if_match, make_etag("reference", str(row.id), row.revision)):
        raise AppError(
            409,
            PRECONDITION_FAILED_STALE,
            "If-Match does not match current ETag",
            False,
            details={"currentRevision": row.revision},
        )
    if row.state != "IN_REVIEW":
        raise AppError(
            409,
            REFERENCE_STATE_INVALID,
            "reference is not in review",
            False,
            details={"state": row.state},
        )
    revision_id = uuid.UUID(str(body["revisionId"]))
    if revision_id != row.source_revision_id:
        raise AppError(
            409, REFERENCE_REVISION_MISMATCH, "revisionId is not the reference source", False
        )
    decision = str(body["decision"])
    note = str(body["note"])
    if decision == "APPROVE":
        source = uow.sources.lock_source_revision(
            scope.tenant_id, scope.project_id, row.source_revision_id
        )
        if source is None or source.state != "READY":
            raise AppError(
                409,
                SOURCE_NOT_READY,
                "source revision is not ready",
                False,
                details={"state": None if source is None else source.state},
            )
        previous = uow.references.lock_active_by_code(
            scope.tenant_id, scope.project_id, row.code_normalized, row.id
        )
        if previous is not None:
            superseded = uow.references.set_state(
                scope.tenant_id, scope.project_id, previous.id, previous.revision, "SUPERSEDED"
            )
            if superseded is None:
                raise AssertionError("locked reference changed revision")
            record_audit(
                uow,
                scope_or_ids=scope,
                action="reference.superseded",
                entity_id=superseded.id,
                entity_revision=superseded.revision,
                correlation_id=correlation_id,
            )
        new_state, action, reason = "APPROVED_ACTIVE", "reference.approved", None
    else:
        new_state, action, reason = "DRAFT", "reference.rejected", note
    updated = uow.references.set_state(
        scope.tenant_id, scope.project_id, row.id, row.revision, new_state
    )
    if updated is None:
        raise AssertionError("locked reference changed revision")
    record_audit(
        uow,
        scope_or_ids=scope,
        action=action,
        entity_id=updated.id,
        entity_revision=updated.revision,
        correlation_id=correlation_id,
        reason=reason,
    )
    record = ApprovalRecordRow(
        id=uuid.uuid4(),
        tenant_id=scope.tenant_id,
        project_id=scope.project_id,
        resource_id=updated.id,
        revision_id=revision_id,
        decision=decision,
        note=note,
        actor_id=scope.user_id,
        created_at=datetime.now(UTC),
    )
    uow.references.append_approval(record)
    return record, updated


ARCHIVABLE_STATES = ("DRAFT", "IN_REVIEW", "APPROVED_ACTIVE")


def archive_reference(
    uow: UnitOfWork,
    scope: ProjectScope,
    reference_id: uuid.UUID,
    body: Mapping[str, Any],
    if_match: str,
    correlation_id: uuid.UUID | str,
) -> ReferenceRow:
    """Archive a DRAFT, IN_REVIEW or APPROVED_ACTIVE reference; call inside ``with uow:``.

    Lock order (PY-9), each step deciding against the locked rows: project, reference, caller
    membership and user. Archiving never promotes another reference. ``body`` is already
    schema-valid; any exception rolls everything back.
    """
    project = uow.projects.lock(scope.tenant_id, scope.project_id)
    if project is None:
        raise AppError(404, NOT_FOUND, "project not found", False)
    if project.archived_at is not None:
        raise AppError(409, PROJECT_ARCHIVED, "project is archived", False)
    row = uow.references.lock(scope.tenant_id, scope.project_id, reference_id)
    if row is None:
        raise AppError(404, NOT_FOUND, "reference not found", False)
    membership = uow.scopes.lock_membership(scope.tenant_id, scope.project_id, scope.user_id)
    if (
        membership is None
        or not membership.active
        or not uow.scopes.lock_active_user(scope.tenant_id, scope.user_id)
    ):
        raise AppError(404, NOT_FOUND, "project not found", False)
    if PROJECT_MANAGE not in effective_capabilities(membership.roles, membership.granted):
        raise AppError(403, FORBIDDEN, "capability denied", False)
    if not matches(if_match, make_etag("reference", str(row.id), row.revision)):
        raise AppError(
            409,
            PRECONDITION_FAILED_STALE,
            "If-Match does not match current ETag",
            False,
            details={"currentRevision": row.revision},
        )
    if row.state not in ARCHIVABLE_STATES:
        raise AppError(
            409,
            REFERENCE_STATE_INVALID,
            "reference cannot be archived from its state",
            False,
            details={"state": row.state},
        )
    reason = _required_text(body, "reason")
    updated = uow.references.set_state(
        scope.tenant_id, scope.project_id, row.id, row.revision, "ARCHIVED", reason
    )
    if updated is None:
        raise AssertionError("locked reference changed revision")
    record_audit(
        uow,
        scope_or_ids=scope,
        action="reference.archived",
        entity_id=updated.id,
        entity_revision=updated.revision,
        correlation_id=correlation_id,
        reason=reason,
    )
    return updated
