"""SQL access for the ``jobs`` and ``outbox`` tables."""

from __future__ import annotations

import json
import uuid
from collections.abc import Mapping

from sqlalchemy import text
from sqlalchemy.orm import Session

from nanobim_backend.domain.jobs import JobSpec, JobState

_INSERT_JOB = text(
    """
    INSERT INTO jobs (id, tenant_id, project_id, requested_by, kind, state, progress,
                      correlation_id, retry_class, max_attempts)
    VALUES (:id, :tenant, :project, :requested_by, :kind, 'QUEUED', 0,
            :correlation, :retry_class, :max_attempts)
    """
)
_INSERT_OUTBOX = text(
    """
    INSERT INTO outbox (event_id, tenant_id, project_id, topic, payload)
    VALUES (:event_id, :tenant, :project, :topic, CAST(:payload AS jsonb))
    """
)
# Scoped by tenant and project like ``_GET_JOB`` (SEC-1).
_ACCEPTED_PAYLOAD = text(
    "SELECT payload -> 'payload' FROM outbox "
    "WHERE tenant_id = :tenant AND project_id = :project AND topic = 'job.accepted' "
    "AND payload ->> 'jobId' = :job ORDER BY id LIMIT 1"
)
# Scoped by tenant and project so a job id alone never reads across tenants (SEC-1).
_GET_JOB = text(
    "SELECT * FROM jobs WHERE id = :id AND tenant_id = :tenant AND project_id = :project"
)
_LOCK_JOB = text(_GET_JOB.text + " FOR UPDATE")
# Only a QUEUED -> CANCELLED move bumps the token: it fences out any claim that raced the cancel.
_APPLY_CANCEL = text(
    """
    UPDATE jobs SET state = :state, cancel_reason = :reason,
           cancel_requested_at = clock_timestamp(),
           fencing_token = fencing_token + :bump,
           updated_at = clock_timestamp()
    WHERE id = :id
    RETURNING *
    """
)


class SqlJobRepository:
    """Implements ``JobRepository``."""

    def __init__(self, session: Session) -> None:
        self._session = session

    def insert_job(
        self,
        job_id: uuid.UUID,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        requested_by: uuid.UUID,
        spec: JobSpec,
        correlation_id: uuid.UUID,
    ) -> None:
        self._session.execute(
            _INSERT_JOB,
            {
                "id": job_id,
                "tenant": tenant_id,
                "project": project_id,
                "requested_by": requested_by,
                "kind": spec.kind,
                "correlation": correlation_id,
                "retry_class": spec.retry_class.value,
                "max_attempts": spec.max_attempts,
            },
        )

    def get_job(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, job_id: uuid.UUID
    ) -> Mapping[str, object] | None:
        row = (
            self._session.execute(
                _GET_JOB, {"id": job_id, "tenant": tenant_id, "project": project_id}
            )
            .mappings()
            .first()
        )
        return dict(row) if row else None

    def lock_job(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, job_id: uuid.UUID
    ) -> Mapping[str, object] | None:
        row = (
            self._session.execute(
                _LOCK_JOB, {"id": job_id, "tenant": tenant_id, "project": project_id}
            )
            .mappings()
            .first()
        )
        return dict(row) if row else None

    def apply_cancel(
        self,
        job_id: uuid.UUID,
        state: JobState,
        reason: str,
        *,
        bump_fencing_token: bool,
    ) -> Mapping[str, object]:
        row = (
            self._session.execute(
                _APPLY_CANCEL,
                {
                    "id": job_id,
                    "state": state.value,
                    "reason": reason,
                    "bump": int(bump_fencing_token),
                },
            )
            .mappings()
            .one()
        )
        return dict(row)


class SqlOutboxRepository:
    """Implements ``OutboxRepository``."""

    def __init__(self, session: Session) -> None:
        self._session = session

    def insert_outbox(
        self,
        event_id: uuid.UUID,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        topic: str,
        payload: Mapping[str, object],
    ) -> None:
        self._session.execute(
            _INSERT_OUTBOX,
            {
                "event_id": event_id,
                "tenant": tenant_id,
                "project": project_id,
                "topic": topic,
                "payload": json.dumps(payload),
            },
        )

    def accepted_job_payload(
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, job_id: uuid.UUID
    ) -> Mapping[str, object] | None:
        found = self._session.execute(
            _ACCEPTED_PAYLOAD, {"tenant": tenant_id, "project": project_id, "job": str(job_id)}
        ).scalar_one_or_none()
        return None if found is None else dict(found)
