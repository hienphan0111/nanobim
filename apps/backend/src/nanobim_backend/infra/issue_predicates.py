"""The single issue WHERE builder: list, counts and export share these fragments.

Every function returns a SQL fragment over the ``issues i`` alias plus its bind parameters.
"""

from __future__ import annotations

import re
import uuid
from datetime import datetime

from nanobim_backend.app.ports import IssueFilters

Predicate = tuple[str, dict[str, object]]

# "Today" in the project's timezone; same rule as packages/issue-core isOverdue.
IS_OVERDUE = (
    "(i.due_date IS NOT NULL AND i.status <> 'CLOSED' AND i.due_date < "
    "(CAST(:now AS timestamptz) AT TIME ZONE "
    "(SELECT p.timezone FROM projects p WHERE p.tenant_id = i.tenant_id AND p.id = i.project_id)"
    ")::date)"
)


def escape_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


_CODE_Q = re.compile(r"ISS-(\d{1,9})", re.IGNORECASE | re.ASCII)


def q_matches(q: str) -> Predicate:
    """Title contains ``q``, or ``q`` is an ``ISS-<n>`` code (any case): that exact number."""
    title = "i.title ILIKE :q ESCAPE '\\'"
    params: dict[str, object] = {"q": f"%{escape_like(q)}%"}
    code = _CODE_Q.fullmatch(q.strip())
    if code is None:
        return title, params
    params["q_number"] = int(code.group(1))
    return f"({title} OR i.number = :q_number)", params


def status_is(status: str) -> Predicate:
    return "i.status = :status", {"status": status}


def severity_is(severity: str) -> Predicate:
    return "i.severity = :severity", {"severity": severity}


def assignee_is(assignee_id: uuid.UUID) -> Predicate:
    return "i.assignee_id = :assignee", {"assignee": assignee_id}


def source_revision_is(revision_id: uuid.UUID) -> Predicate:
    return "i.source_document_revision_id = :revision", {"revision": revision_id}


def overdue(value: bool, now: datetime) -> Predicate:
    return (IS_OVERDUE if value else f"NOT {IS_OVERDUE}"), {"now": now}


def created_by_is(user_id: uuid.UUID) -> Predicate:
    return "i.created_by = :created_by", {"created_by": user_id}


def is_open() -> Predicate:
    return "i.status <> 'CLOSED'", {}


def open_is(value: bool) -> Predicate:
    """``open`` filter; ``true`` reuses the counts' ``is_open`` so list and count agree."""
    return is_open() if value else ("i.status = 'CLOSED'", {})


def assigned_to_me(caller_id: uuid.UUID) -> Predicate:
    return "i.assignee_id = :caller", {"caller": caller_id}


def awaiting_my_review(caller_id: uuid.UUID, can_verify: bool) -> Predicate:
    """Pending-check issues the caller could verify; an unassigned one counts (maintainer)."""
    if not can_verify:
        return "FALSE", {}
    return (
        "(i.status = 'RESOLVED_PENDING_CHECK' AND i.assignee_id IS DISTINCT FROM :caller)",
        {"caller": caller_id},
    )


def source_kind_is(source_kind: str) -> Predicate:
    return "i.source_kind = :source_kind", {"source_kind": source_kind}


def build_where(
    filters: IssueFilters, now: datetime, caller_id: uuid.UUID, can_verify: bool
) -> Predicate:
    """AND-join the predicates for ``filters`` (empty string when none apply)."""
    parts: list[Predicate] = []
    if filters.q:
        parts.append(q_matches(filters.q))
    if filters.status:
        parts.append(status_is(filters.status))
    if filters.assignee_id is not None:
        parts.append(assignee_is(filters.assignee_id))
    if filters.severity:
        parts.append(severity_is(filters.severity))
    if filters.source_revision_id is not None:
        parts.append(source_revision_is(filters.source_revision_id))
    if filters.overdue is not None:
        parts.append(overdue(filters.overdue, now))
    if filters.created_by is not None:
        parts.append(created_by_is(filters.created_by))
    if filters.awaiting_my_review:
        parts.append(awaiting_my_review(caller_id, can_verify))
    if filters.source_kind:
        parts.append(source_kind_is(filters.source_kind))
    if filters.open is not None:
        parts.append(open_is(filters.open))
    params: dict[str, object] = {}
    for _, p in parts:
        params.update(p)
    return "".join(f" AND {sql}" for sql, _ in parts), params
