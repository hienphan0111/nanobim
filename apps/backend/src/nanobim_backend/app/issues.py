"""Issue use cases and the public projection."""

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
from nanobim_backend.app.events import append_event
from nanobim_backend.app.messages import (
    FORBIDDEN,
    ISSUE_SOURCE_UNAVAILABLE,
    NOT_FOUND,
    PROJECT_ARCHIVED,
    VALIDATION_FAILED,
)
from nanobim_backend.app.notifications import notify
from nanobim_backend.app.ports import IssueFilters, IssueRow, UnitOfWork
from nanobim_backend.domain.capabilities import ISSUE_MANAGE, MEMBER_WRITE, capabilities_for_roles
from nanobim_backend.domain.issues import ISSUE_STATUSES

SEVERITIES = ("LOW", "MEDIUM", "HIGH", "CRITICAL")


def _iso(value: datetime) -> str:
    return value.astimezone(UTC).isoformat(timespec="microseconds").replace("+00:00", "Z")


def to_public_issue(row: IssueRow) -> dict[str, object]:
    """Project a row to exactly the ``issue.json`` properties; NULL optional ids are omitted."""
    source: dict[str, object] = {"kind": row.source_kind}
    if row.source_snapshot_id is not None:
        source["snapshotId"] = str(row.source_snapshot_id)
    if row.source_binding_id is not None:
        source["bindingId"] = str(row.source_binding_id)
    if row.source_document_revision_id is not None:
        source["documentRevisionId"] = str(row.source_document_revision_id)
    if row.source_page_index is not None:
        source["pageIndex"] = row.source_page_index
    return {
        "id": str(row.id),
        "projectId": str(row.project_id),
        "revision": row.revision,
        "status": row.status,
        "title": row.title,
        "assigneeId": str(row.assignee_id),
        "source": source,
        "createdAt": _iso(row.created_at),
    }


def _invalid(path: str, code: str, message: str) -> AppError:
    return AppError(422, VALIDATION_FAILED, message, False, (FieldError(path, code, message),))


def build_filters(
    q: str | None,
    status: str | None,
    discipline: str | None,
    assignee_id: uuid.UUID | None,
    severity: str | None,
    source_revision_id: uuid.UUID | None,
    overdue: bool | None,
) -> IssueFilters:
    """Validate list filters; a ``status`` outside the enum or any ``discipline`` is 422."""
    if discipline:
        raise _invalid("/query/discipline", "invalid", "issues have no discipline")
    if status and status not in ISSUE_STATUSES:
        raise _invalid("/query/status", "enum", "status is not an issue status")
    return IssueFilters(
        q or None, status or None, assignee_id, severity, source_revision_id, overdue
    )


def filter_hash(filters: IssueFilters) -> str:
    canonical = json.dumps(
        [
            filters.q,
            filters.status,
            None if filters.assignee_id is None else str(filters.assignee_id),
            filters.severity,
            None if filters.source_revision_id is None else str(filters.source_revision_id),
            filters.overdue,
        ],
        separators=(",", ":"),
    )
    return hashlib.sha256(canonical.encode()).hexdigest()


@dataclass(frozen=True)
class IssuePage:
    rows: list[IssueRow]
    next_position: tuple[datetime, uuid.UUID] | None


def list_issues(
    uow: UnitOfWork,
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
    filters: IssueFilters,
    after: tuple[datetime, uuid.UUID] | None,
    limit: int,
    now: datetime,
) -> IssuePage:
    with uow:
        rows = uow.issues.list(tenant_id, project_id, filters, after, limit + 1, now)
    if len(rows) <= limit:
        return IssuePage(rows, None)
    page = rows[:limit]
    return IssuePage(page, (page[-1].created_at, page[-1].id))


def get_issue(
    uow: UnitOfWork, tenant_id: uuid.UUID, project_id: uuid.UUID, issue_id: uuid.UUID
) -> IssueRow:
    with uow:
        row = uow.issues.get(tenant_id, project_id, issue_id)
    if row is None:
        raise AppError(404, NOT_FOUND, "issue not found", False)
    return row


def _lock_for_issue_manage(uow: UnitOfWork, scope: ProjectScope) -> None:
    """Lock the project, then decide the caller's membership, ``issue.manage`` and the archive
    state from the locked state. The route's earlier authorization may be stale by now, and
    the lock keeps a concurrent archive or member removal from committing past this check
    (a removal's open-work check then sees the new issue).
    """
    row = uow.projects.lock(scope.tenant_id, scope.project_id)
    if row is None:
        raise AppError(404, NOT_FOUND, "project not found", False)
    membership = uow.scopes.project_membership(scope.tenant_id, scope.project_id, scope.user_id)
    if membership is None or not membership.active:
        raise AppError(404, NOT_FOUND, "project not found", False)
    if row.archived_at is not None:
        raise AppError(409, PROJECT_ARCHIVED, "project is archived", False)
    if ISSUE_MANAGE not in capabilities_for_roles(membership.roles):
        raise AppError(403, FORBIDDEN, "capability denied", False)


def create_issue(
    uow: UnitOfWork,
    scope: ProjectScope,
    body: Mapping[str, Any],
    correlation_id: uuid.UUID | str,
) -> IssueRow:
    """Create an ``OPEN`` GENERAL issue with its events, assignee notification and audit.

    Call inside the caller's ``with uow:``; any exception rolls everything back. ``body`` is
    already schema-valid. MODEL/DOCUMENT sources and viewpoint/finding ids are 422 until the
    resources they reference can be verified. Self-assignment appends ``issue.assigned`` but
    creates no notification.
    """
    if body["source"]["kind"] != "GENERAL":
        raise AppError(
            422,
            ISSUE_SOURCE_UNAVAILABLE,
            "source is not available yet",
            False,
            (FieldError("/body/source/kind", "invalid", "only GENERAL sources are supported"),),
        )
    for field in ("viewpointId", "findingId"):
        if body.get(field) is not None:
            raise AppError(
                422,
                ISSUE_SOURCE_UNAVAILABLE,
                "referenced resource cannot be verified yet",
                False,
                (FieldError(f"/body/{field}", "invalid", f"{field} cannot be verified yet"),),
            )
    _lock_for_issue_manage(uow, scope)
    assignee_id = uuid.UUID(str(body["assigneeId"]))
    membership = uow.scopes.project_membership(scope.tenant_id, scope.project_id, assignee_id)
    eligible = (
        membership is not None
        and membership.active
        and MEMBER_WRITE in capabilities_for_roles(membership.roles)
        and assignee_id in uow.members.active_tenant_users(scope.tenant_id, [assignee_id])
    )
    if not eligible:
        raise _invalid(
            "/body/assigneeId", "invalid", "assignee must be an active member who can be assigned"
        )
    due = body.get("dueDate")
    row = uow.issues.insert(
        uuid.uuid4(),
        scope.tenant_id,
        scope.project_id,
        title=str(body["title"]),
        description=str(body["description"]),
        severity=str(body["severity"]),
        assignee_id=assignee_id,
        created_by=scope.user_id,
        due_date=None if due is None else date.fromisoformat(str(due)),
        source_kind="GENERAL",
    )
    payload: dict[str, Any] = {"issueId": str(row.id)}
    append_event(
        uow,
        tenant_id=scope.tenant_id,
        project_id=scope.project_id,
        type="issue.created",
        aggregate_id=row.id,
        aggregate_revision=row.revision,
        correlation_id=correlation_id,
        causation_id=None,
        payload={**payload, "status": row.status},
    )
    assigned_id = append_event(
        uow,
        tenant_id=scope.tenant_id,
        project_id=scope.project_id,
        type="issue.assigned",
        aggregate_id=row.id,
        aggregate_revision=row.revision,
        correlation_id=correlation_id,
        causation_id=None,
        payload=payload,
    )
    if assignee_id != scope.user_id:
        notify(
            uow,
            tenant_id=scope.tenant_id,
            recipient_id=assignee_id,
            project_id=scope.project_id,
            event_id=assigned_id,
            type="issue.assigned",
            issue_id=row.id,
        )
    record_audit(
        uow,
        scope_or_ids=scope,
        action="createIssue",
        entity_id=row.id,
        entity_revision=row.revision,
        correlation_id=correlation_id,
    )
    return row
