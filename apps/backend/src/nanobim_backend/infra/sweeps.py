"""SQL for the lease sweeper and job diagnostics (statement clock, not ``now()``)."""

from __future__ import annotations

from collections.abc import Mapping

from sqlalchemy import bindparam, text
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Session

from nanobim_backend.app.ports import JobDiagnostics
from nanobim_backend.domain.jobs import RetryClass
from nanobim_backend.domain.leases import ExpiredJob

_LOCK_EXPIRED = text(
    """
    SELECT id, tenant_id, project_id, requested_by, kind, correlation_id, state, attempt,
           max_attempts, retry_class, fencing_token
    FROM jobs
    WHERE state IN ('RUNNING','CANCEL_REQUESTED') AND lease_until < clock_timestamp()
    ORDER BY lease_until
    LIMIT :limit
    FOR UPDATE SKIP LOCKED
    """
)
_REQUEUE = text(
    """
    UPDATE jobs SET state = 'QUEUED', lease_owner = NULL, lease_until = NULL,
           fencing_token = fencing_token + 1,
           not_before = clock_timestamp() + make_interval(secs => :delay),
           updated_at = clock_timestamp()
    WHERE id = :job
    """
)
_FINISH = text(
    """
    UPDATE jobs SET state = :state, error = :error, lease_owner = NULL, lease_until = NULL,
           fencing_token = fencing_token + 1, updated_at = clock_timestamp()
    WHERE id = :job
    RETURNING revision
    """
).bindparams(bindparam("error", type_=JSONB))
_DIAGNOSTICS = text(
    """
    SELECT
      count(*) FILTER (WHERE state IN ('RUNNING','CANCEL_REQUESTED')
                       AND lease_until < clock_timestamp()) AS stalled,
      count(*) FILTER (WHERE state = 'FAILED'
                       AND error->>'code' = 'JOB_RETRY_EXHAUSTED') AS exhausted,
      count(*) FILTER (WHERE state = 'FAILED'
                       AND error->'details'->>'reconciliationRequired' = 'true') AS reconcile,
      extract(epoch FROM clock_timestamp() - min(created_at) FILTER (WHERE state = 'QUEUED'))
        AS oldest_queued
    FROM jobs
    """
)


class SqlSweepRepository:
    """Implements ``SweepRepository``."""

    def __init__(self, session: Session) -> None:
        self._session = session

    def lock_expired(self, limit: int) -> list[ExpiredJob]:
        rows = self._session.execute(_LOCK_EXPIRED, {"limit": limit}).mappings().all()
        return [
            ExpiredJob(
                job_id=r["id"],
                tenant_id=r["tenant_id"],
                project_id=r["project_id"],
                requested_by=r["requested_by"],
                kind=r["kind"],
                correlation_id=r["correlation_id"],
                state=r["state"],
                attempt=r["attempt"],
                max_attempts=r["max_attempts"],
                retry_class=RetryClass(r["retry_class"]),
                fencing_token=r["fencing_token"],
            )
            for r in rows
        ]

    def requeue(self, job: ExpiredJob, delay_seconds: float) -> None:
        self._session.execute(_REQUEUE, {"job": job.job_id, "delay": delay_seconds})

    def finish(self, job: ExpiredJob, state: str, error: Mapping[str, object] | None) -> int:
        row = self._session.execute(
            _FINISH, {"job": job.job_id, "state": str(state), "error": error}
        ).one()
        return int(row[0])


class SqlDiagnosticsRepository:
    """Implements ``DiagnosticsRepository``."""

    def __init__(self, session: Session) -> None:
        self._session = session

    def job_diagnostics(self) -> JobDiagnostics:
        row = self._session.execute(_DIAGNOSTICS).mappings().one()
        oldest = row["oldest_queued"]
        return JobDiagnostics(
            stalled_leases=row["stalled"],
            retry_exhausted=row["exhausted"],
            reconcile_required=row["reconcile"],
            oldest_queued_age_seconds=None if oldest is None else float(oldest),
        )
