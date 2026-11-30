"""SQL access for check runs and their (immutable) findings."""

from __future__ import annotations

import uuid
from collections.abc import Sequence
from dataclasses import fields as dc_fields
from datetime import datetime
from typing import Any

from sqlalchemy import Row, bindparam, text
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Session

from nanobim_backend.app.ports import (
    CheckFindingRow,
    CheckRunRow,
    CheckRunWithState,
    FindingContext,
    FindingIssueLink,
    JsonValue,
)

_BATCH = 500
_RUN_NAMES = [f.name for f in dc_fields(CheckRunRow)]
_FINDING_NAMES = [f.name for f in dc_fields(CheckFindingRow)]
_RUN_COLUMNS = ", ".join(_RUN_NAMES)
_RUN_JOINED = ", ".join(f"r.{n}" for n in _RUN_NAMES)
_FINDING_COLUMNS = ", ".join(_FINDING_NAMES)
_NULLABLE_JSON = JSONB(none_as_null=True)  # Python None -> SQL NULL
_INSERT_RUN = text(
    f"INSERT INTO check_runs ({_RUN_COLUMNS}) VALUES ("
    + ", ".join(f":{n}" for n in _RUN_NAMES)
    + ")"
).bindparams(*(bindparam(n, type_=_NULLABLE_JSON) for n in ("coverage", "rule_summaries")))
_SELECT_JOINED = (
    f"SELECT {_RUN_JOINED}, j.state AS job_state FROM check_runs r "
    "JOIN jobs j ON j.tenant_id = r.tenant_id AND j.project_id = r.project_id AND j.id = r.id "
    "WHERE r.tenant_id = :tenant AND r.project_id = :project"
)
_LOCK = text(
    f"SELECT {_RUN_COLUMNS} FROM check_runs "
    "WHERE tenant_id = :tenant AND project_id = :project AND id = :id FOR UPDATE"
)
_INSERT_FINDINGS = text(
    f"INSERT INTO check_findings ({_FINDING_COLUMNS}) VALUES ("
    + ", ".join(f":{n}" for n in _FINDING_NAMES)
    + ") ON CONFLICT (tenant_id, project_id, run_id, ordinal) DO NOTHING"
).bindparams(bindparam("actual", type_=JSONB()), bindparam("related_unique_ids", type_=JSONB()))
_SET_RESULTS = text(
    "UPDATE check_runs SET coverage = :coverage, rule_summaries = :rule_summaries, "
    "finding_count = :finding_count, completed_at = :completed_at "
    "WHERE tenant_id = :tenant AND project_id = :project AND id = :id "
    "AND completed_at IS NULL RETURNING 1"
).bindparams(bindparam("coverage", type_=JSONB()), bindparam("rule_summaries", type_=JSONB()))


def _run(r: object) -> CheckRunRow:
    return CheckRunRow(**{n: getattr(r, n) for n in _RUN_NAMES})


def _with_state(r: Row[Any]) -> CheckRunWithState:
    return CheckRunWithState(run=_run(r), state=r.job_state)


def _escape_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


class SqlCheckRunRepository:
    """Implements ``CheckRunRepository``."""

    def __init__(self, session: Session) -> None:
        self._session = session

    def insert_run(self, row: CheckRunRow) -> None:
        self._session.execute(_INSERT_RUN, vars(row))

    def get_run(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, run_id: uuid.UUID
    ) -> CheckRunWithState | None:
        r = self._session.execute(
            text(_SELECT_JOINED + " AND r.id = :id"),
            {"tenant": tenant_id, "project": project_id, "id": run_id},
        ).one_or_none()
        return None if r is None else _with_state(r)

    def lock_run(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, run_id: uuid.UUID
    ) -> CheckRunRow | None:
        r = self._session.execute(
            _LOCK, {"tenant": tenant_id, "project": project_id, "id": run_id}
        ).one_or_none()
        return None if r is None else _run(r)

    def list_runs(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        snapshot_id: uuid.UUID | None,
        after: tuple[datetime, uuid.UUID] | None,
        limit: int,
    ) -> list[CheckRunWithState]:
        sql = _SELECT_JOINED
        params: dict[str, object] = {"tenant": tenant_id, "project": project_id, "limit": limit}
        if snapshot_id is not None:
            sql += " AND r.snapshot_id = :snapshot"
            params["snapshot"] = snapshot_id
        if after is not None:
            sql += " AND (r.created_at, r.id) < (:after_created, :after_id)"
            params["after_created"], params["after_id"] = after
        sql += " ORDER BY r.created_at DESC, r.id DESC LIMIT :limit"
        return [_with_state(r) for r in self._session.execute(text(sql), params).all()]

    def insert_findings_bulk(self, rows: Sequence[CheckFindingRow]) -> None:
        for start in range(0, len(rows), _BATCH):
            self._session.execute(_INSERT_FINDINGS, [vars(r) for r in rows[start : start + _BATCH]])

    def set_results(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        run_id: uuid.UUID,
        coverage: JsonValue,
        rule_summaries: JsonValue,
        finding_count: int,
        completed_at: datetime,
    ) -> bool:
        return (
            self._session.execute(
                _SET_RESULTS,
                {
                    "tenant": tenant_id,
                    "project": project_id,
                    "id": run_id,
                    "coverage": coverage,
                    "rule_summaries": rule_summaries,
                    "finding_count": finding_count,
                    "completed_at": completed_at,
                },
            ).first()
            is not None
        )

    def get_finding_by_id(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, finding_id: uuid.UUID
    ) -> FindingContext | None:
        columns = ", ".join(f"f.{n}" for n in _FINDING_NAMES)
        row = self._session.execute(
            text(
                f"SELECT {columns}, r.snapshot_id AS ctx_snapshot_id, "
                "s.binding_id AS ctx_binding_id FROM check_findings f "
                "JOIN check_runs r ON r.tenant_id = f.tenant_id AND r.project_id = f.project_id "
                "AND r.id = f.run_id "
                "JOIN model_snapshots s ON s.tenant_id = r.tenant_id "
                "AND s.project_id = r.project_id AND s.id = r.snapshot_id "
                "WHERE f.tenant_id = :tenant AND f.project_id = :project AND f.id = :id"
            ),
            {"tenant": tenant_id, "project": project_id, "id": finding_id},
        ).first()
        if row is None:
            return None
        return FindingContext(
            finding=CheckFindingRow(**{n: getattr(row, n) for n in _FINDING_NAMES}),
            snapshot_id=row.ctx_snapshot_id,
            binding_id=row.ctx_binding_id,
        )

    def list_findings(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        run_id: uuid.UUID,
        after_ordinal: int | None,
        limit: int,
        status: str | None = None,
        q: str | None = None,
    ) -> list[CheckFindingRow]:
        sql = (
            f"SELECT {_FINDING_COLUMNS} FROM check_findings "
            "WHERE tenant_id = :tenant AND project_id = :project AND run_id = :run"
        )
        params: dict[str, object] = {
            "tenant": tenant_id,
            "project": project_id,
            "run": run_id,
            "limit": limit,
        }
        if after_ordinal is not None:
            sql += " AND ordinal > :after"
            params["after"] = after_ordinal
        if status is not None:
            sql += " AND status = :status"
            params["status"] = status
        if q:
            sql += " AND (element_unique_id LIKE :q ESCAPE '\\' OR rule_id LIKE :q ESCAPE '\\')"
            params["q"] = f"%{_escape_like(q)}%"
        sql += " ORDER BY ordinal LIMIT :limit"
        return [
            CheckFindingRow(**{n: getattr(r, n) for n in _FINDING_NAMES})
            for r in self._session.execute(text(sql), params).all()
        ]

    def latest_terminal_run(
        self,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        binding_id: uuid.UUID,
        after: tuple[datetime, uuid.UUID],
    ) -> CheckRunWithState | None:
        r = self._session.execute(
            text(
                _SELECT_JOINED
                + " AND j.state IN ('SUCCEEDED', 'PARTIAL') AND r.completed_at IS NOT NULL"
                " AND (r.created_at, r.id) > (:after_created, :after_id)"
                " AND EXISTS (SELECT 1 FROM model_snapshots s WHERE s.tenant_id = r.tenant_id"
                " AND s.project_id = r.project_id AND s.id = r.snapshot_id"
                " AND s.binding_id = :binding)"
                " ORDER BY r.created_at DESC, r.id DESC LIMIT 1"
            ),
            {
                "tenant": tenant_id,
                "project": project_id,
                "binding": binding_id,
                "after_created": after[0],
                "after_id": after[1],
            },
        ).first()
        return None if r is None else _with_state(r)

    def get_finding_by_fingerprint(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, run_id: uuid.UUID, fingerprint: str
    ) -> CheckFindingRow | None:
        r = self._session.execute(
            text(
                f"SELECT {_FINDING_COLUMNS} FROM check_findings "
                "WHERE tenant_id = :tenant AND project_id = :project AND run_id = :run "
                "AND fingerprint = :fp ORDER BY ordinal LIMIT 1"
            ),
            {"tenant": tenant_id, "project": project_id, "run": run_id, "fp": fingerprint},
        ).first()
        return None if r is None else CheckFindingRow(**{n: getattr(r, n) for n in _FINDING_NAMES})

    def issue_links(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, fingerprints: Sequence[str]
    ) -> dict[str, FindingIssueLink]:
        if not fingerprints:
            return {}
        rows = self._session.execute(
            text(
                "SELECT DISTINCT ON (finding_fingerprint) finding_fingerprint, id, status "
                "FROM issues WHERE tenant_id = :tenant AND project_id = :project "
                "AND finding_fingerprint = ANY(:fingerprints) "
                "ORDER BY finding_fingerprint, (status = 'CLOSED'), created_at DESC, id DESC"
            ),
            {"tenant": tenant_id, "project": project_id, "fingerprints": list(set(fingerprints))},
        ).all()
        return {r.finding_fingerprint: FindingIssueLink(r.id, r.status) for r in rows}
