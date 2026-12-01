"""Append-only SQL access for ``issue_events``: one insert and one keyset page, nothing else."""

from __future__ import annotations

import uuid
from collections.abc import Sequence
from datetime import datetime

from sqlalchemy import text
from sqlalchemy.orm import Session

from nanobim_backend.app.ports import IssueEventRow

_COLUMNS = (
    "id, issue_id, at, actor_id, kind, note, from_status, to_status, previous_assignee_id, "
    "new_assignee_id, changed_fields, evidence_revision_ids, repair_revision_id"
)
_INSERT = text(
    "INSERT INTO issue_events (id, tenant_id, project_id, issue_id, at, actor_id, kind, note, "
    "from_status, to_status, previous_assignee_id, new_assignee_id, changed_fields, "
    "evidence_revision_ids, repair_revision_id) "
    "VALUES (:id, :tenant, :project, :issue, clock_timestamp(), :actor, :kind, :note, "
    ":from_status, :to_status, :previous, :new, :fields, :evidence, :repair)"
)
_PAGE = (
    f"SELECT {_COLUMNS} FROM issue_events WHERE tenant_id = :tenant AND project_id = :project "
    "AND issue_id = :issue"
)


class SqlIssueEventRepository:
    """Implements ``IssueEventRepository``."""

    def __init__(self, session: Session) -> None:
        self._session = session

    def append(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        issue_id: uuid.UUID,
        *,
        actor_id: uuid.UUID | None,
        kind: str,
        note: str = "",
        from_status: str | None = None,
        to_status: str | None = None,
        previous_assignee_id: uuid.UUID | None = None,
        new_assignee_id: uuid.UUID | None = None,
        changed_fields: Sequence[str] = (),
        evidence_revision_ids: Sequence[uuid.UUID] = (),
        repair_revision_id: uuid.UUID | None = None,
    ) -> None:
        self._session.execute(
            _INSERT,
            {
                "id": uuid.uuid4(),
                "tenant": tenant_id,
                "project": project_id,
                "issue": issue_id,
                "actor": actor_id,
                "kind": kind,
                "note": note,
                "from_status": from_status,
                "to_status": to_status,
                "previous": previous_assignee_id,
                "new": new_assignee_id,
                "fields": list(changed_fields),
                "evidence": list(evidence_revision_ids),
                "repair": repair_revision_id,
            },
        )

    def page(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        issue_id: uuid.UUID,
        after: tuple[datetime, uuid.UUID] | None,
        limit: int,
    ) -> list[IssueEventRow]:
        """Oldest first by ``(at, id)``, strictly after the keyset position."""
        sql = _PAGE
        params: dict[str, object] = {
            "tenant": tenant_id,
            "project": project_id,
            "issue": issue_id,
            "limit": limit,
        }
        if after is not None:
            sql += " AND (at, id) > (:after_at, :after_id)"
            params["after_at"], params["after_id"] = after
        rows = self._session.execute(text(sql + " ORDER BY at, id LIMIT :limit"), params).mappings()
        return [IssueEventRow(**r) for r in rows]
