"""SQL access for issues."""

from __future__ import annotations

import uuid
from collections.abc import Mapping, Sequence
from datetime import date, datetime

from sqlalchemy import TextClause, text
from sqlalchemy.orm import Session

from nanobim_backend.app.ports import (
    IssueCommentRow,
    IssueCounts,
    IssueExportRow,
    IssueFilters,
    IssueRow,
)
from nanobim_backend.infra.issue_predicates import (
    IS_OVERDUE,
    assigned_to_me,
    awaiting_my_review,
    build_where,
    is_open,
    overdue,
)

_COLUMNS = (
    "i.id, i.project_id, i.revision, i.status, i.title, i.description, i.severity, "
    "i.assignee_id, i.created_by, i.due_date, i.source_kind, i.source_snapshot_id, "
    "i.source_binding_id, i.source_document_revision_id, i.source_page_index, "
    "i.viewpoint_id, i.finding_id, i.number, i.created_at, i.updated_at, "
    "i.finding_fingerprint, i.attachment_revision_ids"
)
_GET = f"SELECT {_COLUMNS} FROM issues i WHERE i.tenant_id = :tenant AND i.project_id = :project"
_BY_ID = text(f"{_GET} AND i.id = :id")
_LOCK = text(f"{_BY_ID.text} FOR UPDATE")
_INSERT = text(
    "INSERT INTO issues (id, tenant_id, project_id, title, description, severity, assignee_id, "
    "created_by, due_date, source_kind, source_binding_id, viewpoint_id, finding_fingerprint, "
    "finding_id, source_snapshot_id, attachment_revision_ids) "
    "VALUES (:id, :tenant, :project, :title, :description, :severity, :assignee, :creator, :due, "
    ":kind, :binding, :viewpoint, :fingerprint, :finding, :snapshot, :attachments) RETURNING "
    + _COLUMNS.replace("i.", "")
)
_TRANSITION = text(
    "UPDATE issues SET status = :status, assignee_id = coalesce(:assignee, assignee_id), "
    "revision = revision + 1, updated_at = now() WHERE tenant_id = :tenant AND "
    "project_id = :project AND id = :id RETURNING " + _COLUMNS.replace("i.", "")
)
_UPDATE_COLUMNS = {
    "title": "title",
    "description": "description",
    "severity": "severity",
    "dueDate": "due_date",
}
_SHARE = text(f"{_BY_ID.text} FOR SHARE")
_INSERT_COMMENT = text(
    "INSERT INTO issue_comments (id, tenant_id, project_id, issue_id, author_id, text, "
    "attachment_revision_ids) VALUES (:id, :tenant, :project, :issue, :author, :text, "
    ":attachments) "
    "RETURNING id, issue_id, author_id, text, attachment_revision_ids, created_at"
)
_EXPORT = (
    f"SELECT {_COLUMNS}, coalesce(u.display_name, '') AS assignee_name, {IS_OVERDUE} AS overdue "
    "FROM issues i LEFT JOIN users u ON u.tenant_id = i.tenant_id AND u.id = i.assignee_id "
    "WHERE i.tenant_id = :tenant AND i.project_id = :project"
)
_ORDER = " ORDER BY i.created_at DESC, i.id DESC LIMIT :limit"


class SqlIssueRepository:
    """Implements ``IssueRepository``."""

    def __init__(self, session: Session) -> None:
        self._session = session

    def get(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, issue_id: uuid.UUID
    ) -> IssueRow | None:
        return self._one(_BY_ID, tenant_id, project_id, issue_id)

    def lock_for_update(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, issue_id: uuid.UUID
    ) -> IssueRow | None:
        return self._one(_LOCK, tenant_id, project_id, issue_id)

    def lock_for_share(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, issue_id: uuid.UUID
    ) -> IssueRow | None:
        return self._one(_SHARE, tenant_id, project_id, issue_id)

    def find_open_by_fingerprint(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, fingerprint: str
    ) -> IssueRow | None:
        row = self._session.execute(
            text(
                f"{_GET} AND i.finding_fingerprint = :fingerprint AND i.status <> 'CLOSED' "
                "ORDER BY i.created_at DESC, i.id DESC LIMIT 1"
            ),
            {"tenant": tenant_id, "project": project_id, "fingerprint": fingerprint},
        ).mappings()
        found = row.one_or_none()
        return None if found is None else IssueRow(**found)

    def insert_comment(
        self,
        comment_id: uuid.UUID,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        issue_id: uuid.UUID,
        *,
        author_id: uuid.UUID,
        text: str,
        attachment_revision_ids: Sequence[uuid.UUID],
    ) -> IssueCommentRow:
        row = self._session.execute(
            _INSERT_COMMENT,
            {
                "id": comment_id,
                "tenant": tenant_id,
                "project": project_id,
                "issue": issue_id,
                "author": author_id,
                "text": text,
                "attachments": attachment_revision_ids,
            },
        ).mappings()
        return IssueCommentRow(**row.one())

    def _one(
        self,
        statement: TextClause,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        issue_id: uuid.UUID,
    ) -> IssueRow | None:
        rows = self._session.execute(
            statement,
            {"tenant": tenant_id, "project": project_id, "id": issue_id},
        ).mappings()
        found = rows.one_or_none()
        return None if found is None else IssueRow(**found)

    def apply_transition(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        issue_id: uuid.UUID,
        *,
        status: str,
        assignee_id: uuid.UUID | None,
    ) -> IssueRow:
        row = self._session.execute(
            _TRANSITION,
            {
                "tenant": tenant_id,
                "project": project_id,
                "id": issue_id,
                "status": status,
                "assignee": assignee_id,
            },
        ).mappings()
        return IssueRow(**row.one())

    def apply_update(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        issue_id: uuid.UUID,
        changes: Mapping[str, object],
        now: datetime,
    ) -> IssueRow:
        # Column names come from the fixed ``_UPDATE_COLUMNS`` map, never from the caller.
        assignments = "".join(f"{_UPDATE_COLUMNS[name]} = :v_{name}, " for name in changes)
        statement = text(
            f"UPDATE issues SET {assignments}revision = revision + 1, updated_at = :now "
            "WHERE tenant_id = :tenant AND project_id = :project AND id = :id RETURNING "
            + _COLUMNS.replace("i.", "")
        )
        params: dict[str, object] = {
            "tenant": tenant_id,
            "project": project_id,
            "id": issue_id,
            "now": now,
        }
        params.update({f"v_{name}": value for name, value in changes.items()})
        return IssueRow(**self._session.execute(statement, params).mappings().one())

    def insert(
        self,
        issue_id: uuid.UUID,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        *,
        title: str,
        description: str,
        severity: str,
        assignee_id: uuid.UUID,
        created_by: uuid.UUID,
        due_date: date | None,
        source_kind: str,
        source_binding_id: uuid.UUID | None = None,
        viewpoint_id: uuid.UUID | None = None,
        finding_fingerprint: str | None = None,
        finding_id: uuid.UUID | None = None,
        source_snapshot_id: uuid.UUID | None = None,
        attachment_revision_ids: Sequence[uuid.UUID] = (),
    ) -> IssueRow:
        # ``number`` is assigned by the ``issues_assign_number`` trigger under the project row lock.
        row = self._session.execute(
            _INSERT,
            {
                "id": issue_id,
                "tenant": tenant_id,
                "project": project_id,
                "title": title,
                "description": description,
                "severity": severity,
                "assignee": assignee_id,
                "creator": created_by,
                "due": due_date,
                "kind": source_kind,
                "binding": source_binding_id,
                "viewpoint": viewpoint_id,
                "fingerprint": finding_fingerprint,
                "finding": finding_id,
                "snapshot": source_snapshot_id,
                "attachments": list(attachment_revision_ids),
            },
        ).mappings()
        return IssueRow(**row.one())

    def list(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        filters: IssueFilters,
        after: tuple[datetime, uuid.UUID] | None,
        limit: int,
        now: datetime,
        caller_id: uuid.UUID,
        can_verify: bool,
    ) -> list[IssueRow]:
        where, params = build_where(filters, now, caller_id, can_verify)
        sql = _GET + where
        params.update({"tenant": tenant_id, "project": project_id, "limit": limit})
        if after is not None:
            sql += " AND (i.created_at, i.id) < (:after_at, :after_id)"
            params["after_at"], params["after_id"] = after
        rows = self._session.execute(text(sql + _ORDER), params).mappings()
        return [IssueRow(**r) for r in rows]

    def counts(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        now: datetime,
        caller_id: uuid.UUID,
        can_verify: bool,
        filters: IssueFilters | None = None,
    ) -> IssueCounts:
        predicates = (
            is_open(),
            assigned_to_me(caller_id),
            awaiting_my_review(caller_id, can_verify),
            overdue(True, now),
        )
        (open_sql, _), (mine_sql, _), (review_sql, _), (overdue_sql, _) = predicates
        scope_filters = IssueFilters(
            source_kind=filters.source_kind if filters else None,
            open=filters.open if filters else None,
        )
        narrow, narrow_params = build_where(scope_filters, now, caller_id, can_verify)
        params: dict[str, object] = {"tenant": tenant_id, "project": project_id}
        params.update(narrow_params)
        for _, predicate_params in predicates:
            params.update(predicate_params)
        sql = (
            f"SELECT count(*) FILTER (WHERE {open_sql}) AS open, "
            f"count(*) FILTER (WHERE {mine_sql} AND {open_sql}) AS assigned_to_me, "
            f"count(*) FILTER (WHERE {review_sql}) AS awaiting_my_review, "
            f"count(*) FILTER (WHERE {overdue_sql}) AS overdue "
            "FROM issues i WHERE i.tenant_id = :tenant AND i.project_id = :project" + narrow
        )
        row = self._session.execute(text(sql), params).mappings().one()
        return IssueCounts(**row)

    def export(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        filters: IssueFilters,
        limit: int,
        now: datetime,
        caller_id: uuid.UUID,
        can_verify: bool,
    ) -> Sequence[IssueExportRow]:
        where, params = build_where(filters, now, caller_id, can_verify)
        params.update({"tenant": tenant_id, "project": project_id, "limit": limit, "now": now})
        rows = self._session.execute(text(_EXPORT + where + _ORDER), params).mappings()
        return [
            IssueExportRow(
                IssueRow(**{k: v for k, v in r.items() if k not in ("assignee_name", "overdue")}),
                r["assignee_name"],
                bool(r["overdue"]),
            )
            for r in rows
        ]
