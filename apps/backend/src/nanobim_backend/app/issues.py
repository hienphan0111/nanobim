"""Issue read use cases and the public projection."""

from __future__ import annotations

import hashlib
import json
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime

from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.messages import NOT_FOUND, VALIDATION_FAILED
from nanobim_backend.app.ports import IssueFilters, IssueRow, UnitOfWork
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
