"""Project basis versions: propose a version, list the history, approve or reject."""

from __future__ import annotations

import uuid
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import UTC, date, datetime
from typing import Any

from nanobim_backend.app.audit import record_audit
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.messages import (
    BASIS_REVISION_MISMATCH,
    BASIS_SOURCE_NOT_ACTIVE,
    BASIS_STATE_INVALID,
    FORBIDDEN,
    NOT_FOUND,
    PRECONDITION_FAILED_STALE,
    PROJECT_ARCHIVED,
    VALIDATION_FAILED,
)
from nanobim_backend.app.ports import ApprovalRecordRow, BasisVersionRow, UnitOfWork
from nanobim_backend.domain.capabilities import (
    MEMBER_WRITE,
    TECHNICAL_APPROVE,
    effective_capabilities,
)
from nanobim_backend.domain.etag import make_etag, matches
from nanobim_backend.domain.settings import looks_like_secret

AUDIT_CREATED = "basis.created"
NOT_ACTIVE = "sourceNotActive"


def basis_etag(row: BasisVersionRow) -> str:
    return make_etag("basis-version", str(row.id), row.revision)


def to_public_basis(row: BasisVersionRow) -> dict[str, object]:
    """Project a row to exactly the ``basis-version.json`` properties."""
    return {
        "id": str(row.id),
        "projectId": str(row.project_id),
        "sequence": row.sequence,
        "state": row.state,
        "sourceRevisionIds": [str(s) for s in row.source_revision_ids],
        "assumptions": row.assumptions,
        "effectiveDate": row.effective_date.isoformat(),
        "createdBy": str(row.created_by),
        "createdAt": row.created_at.isoformat().replace("+00:00", "Z"),
        "revision": row.revision,
        "etag": basis_etag(row),
    }


def create_basis_version(
    uow: UnitOfWork,
    scope: ProjectScope,
    body: Mapping[str, Any],
    correlation_id: uuid.UUID | str,
) -> BasisVersionRow:
    """Insert an ``IN_REVIEW`` version inside ``run_idempotent``'s transaction (PY-9).

    ``scope`` carries the caller resolved before the transaction. Lock order: project
    ``FOR UPDATE`` (serializes the sequence), caller membership, caller user, then the
    ``APPROVED_ACTIVE`` references of the named sources ``FOR SHARE`` in id order.
    """
    sources = [uuid.UUID(str(s)) for s in body["sourceRevisionIds"]]
    project = uow.projects.lock(scope.tenant_id, scope.project_id)
    if project is None:
        raise AppError(404, NOT_FOUND, "project not found", False)
    membership = uow.scopes.lock_membership(scope.tenant_id, scope.project_id, scope.user_id)
    if membership is None or not membership.active:
        raise AppError(404, NOT_FOUND, "project not found", False)
    if not uow.scopes.lock_active_user(scope.tenant_id, scope.user_id):
        raise AppError(404, NOT_FOUND, "project not found", False)
    active = {
        r.source_revision_id
        for r in uow.basis.lock_active_references_for_sources(
            scope.tenant_id, scope.project_id, sources
        )
    }
    # Everything below is decided from the locked state, in the documented order.
    if MEMBER_WRITE not in effective_capabilities(membership.roles, membership.granted):
        raise AppError(403, FORBIDDEN, "capability denied", False)
    if project.archived_at is not None:
        raise AppError(409, PROJECT_ARCHIVED, "project is archived", False)
    problems: list[FieldError] = []
    seen: set[uuid.UUID] = set()
    for i, source in enumerate(sources):
        # Schema uniqueItems compares strings; UUID case variants still name the same source.
        if source in seen:
            problems.append(FieldError(f"/sourceRevisionIds/{i}", "invalid", ""))
        elif source not in active:
            problems.append(FieldError(f"/sourceRevisionIds/{i}", NOT_ACTIVE, ""))
        seen.add(source)
    assumptions: str | None = body.get("assumptions")
    if assumptions is not None and looks_like_secret(assumptions):
        problems.append(FieldError("/assumptions", "secret", ""))
    if problems:
        raise AppError(422, VALIDATION_FAILED, "basis body is invalid", False, tuple(problems))
    now = datetime.now(UTC)
    row = BasisVersionRow(
        id=uuid.uuid4(),
        tenant_id=scope.tenant_id,
        project_id=scope.project_id,
        sequence=uow.basis.next_sequence(scope.tenant_id, scope.project_id),
        source_revision_ids=sources,
        assumptions=assumptions,
        effective_date=date.fromisoformat(str(body["effectiveDate"])),
        created_by=scope.user_id,
        created_at=now,
        state="IN_REVIEW",
        revision=1,
        updated_at=now,
    )
    uow.basis.insert(row)
    record_audit(
        uow,
        scope_or_ids=scope,
        action=AUDIT_CREATED,
        entity_id=row.id,
        entity_revision=row.revision,
        correlation_id=correlation_id,
    )
    return row


@dataclass(frozen=True)
class BasisPage:
    rows: list[BasisVersionRow]
    next_sequence: int | None


def list_basis_versions(
    uow: UnitOfWork,
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
    after_sequence: int | None,
    limit: int,
) -> BasisPage:
    with uow:
        rows = uow.basis.list_page(tenant_id, project_id, after_sequence, limit + 1)
    if len(rows) <= limit:
        return BasisPage(rows, None)
    page = rows[:limit]
    return BasisPage(page, page[-1].sequence)


def approve_basis(
    uow: UnitOfWork,
    scope: ProjectScope,
    basis_id: uuid.UUID,
    body: Mapping[str, Any],
    if_match: str,
    correlation_id: uuid.UUID | str,
) -> tuple[ApprovalRecordRow, BasisVersionRow]:
    """Approve or reject an ``IN_REVIEW`` basis inside ``run_idempotent``'s transaction (PY-9).

    ``scope`` carries the caller resolved before the transaction. Lock order: project, basis
    row, caller membership, caller user, then (APPROVE only, after the cheap decisions) the
    ``APPROVED_ACTIVE`` references of its sources ``FOR SHARE`` in id order and the project's
    current active basis. The previous active basis is superseded before this one is activated
    so the partial unique index is never violated.
    """
    project = uow.projects.lock(scope.tenant_id, scope.project_id)
    if project is None:
        raise AppError(404, NOT_FOUND, "project not found", False)
    row = uow.basis.lock(scope.tenant_id, scope.project_id, basis_id)
    if row is None:
        raise AppError(404, NOT_FOUND, "basis version not found", False)
    membership = uow.scopes.lock_membership(scope.tenant_id, scope.project_id, scope.user_id)
    if (
        membership is None
        or not membership.active
        or not uow.scopes.lock_active_user(scope.tenant_id, scope.user_id)
    ):
        raise AppError(404, NOT_FOUND, "project not found", False)
    decision = str(body["decision"])
    note = str(body["note"])
    revision_id = uuid.UUID(str(body["revisionId"]))
    approving = decision == "APPROVE"
    # Decisions run from the locked state; the source locks are taken only once the
    # decisions that need no source state have passed.
    if TECHNICAL_APPROVE not in effective_capabilities(membership.roles, membership.granted):
        raise AppError(403, FORBIDDEN, "capability denied", False)
    if scope.user_id == row.created_by:
        raise AppError(
            403,
            FORBIDDEN,
            "the creator cannot decide this basis",
            False,
            details={"reason": "DUAL_CONTROL"},
        )
    if project.archived_at is not None:
        raise AppError(409, PROJECT_ARCHIVED, "project is archived", False)
    if not matches(if_match, basis_etag(row)):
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
            BASIS_STATE_INVALID,
            "basis version is not in review",
            False,
            details={"state": row.state},
        )
    if revision_id != row.id:
        raise AppError(409, BASIS_REVISION_MISMATCH, "revisionId is not the basis version", False)
    if approving:
        active = {
            r.source_revision_id
            for r in uow.basis.lock_active_references_for_sources(
                scope.tenant_id, scope.project_id, row.source_revision_ids
            )
        }
        missing = sorted({str(s) for s in row.source_revision_ids if s not in active})
        if missing:
            raise AppError(
                409,
                BASIS_SOURCE_NOT_ACTIVE,
                "a source revision no longer backs an active reference",
                False,
                details={"sourceRevisionIds": missing},
            )
        previous = uow.basis.lock_active(scope.tenant_id, scope.project_id)
        if previous is not None:
            superseded = uow.basis.set_state(
                scope.tenant_id, scope.project_id, previous.id, previous.revision, "SUPERSEDED"
            )
            if superseded is None:
                raise AssertionError("locked basis changed revision")
            record_audit(
                uow,
                scope_or_ids=scope,
                action="basis.superseded",
                entity_id=superseded.id,
                entity_revision=superseded.revision,
                correlation_id=correlation_id,
            )
        new_state, action, reason = "APPROVED_ACTIVE", "basis.approved", None
    else:
        new_state, action, reason = "REJECTED", "basis.rejected", note
    updated = uow.basis.set_state(
        scope.tenant_id, scope.project_id, row.id, row.revision, new_state
    )
    if updated is None:
        raise AssertionError("locked basis changed revision")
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
        revision_id=updated.id,
        decision=decision,
        note=note,
        actor_id=scope.user_id,
        created_at=datetime.now(UTC),
    )
    uow.basis.insert_approval_record(record)
    return record, updated
