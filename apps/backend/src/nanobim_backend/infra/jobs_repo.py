"""SQL access for the ``jobs`` and ``outbox`` tables."""

from __future__ import annotations

import json
import uuid
from collections.abc import Mapping
from typing import Any

from sqlalchemy import text
from sqlalchemy.orm import Session

from nanobim_backend.domain.jobs import JobSpec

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
# Scoped by tenant and project so a job id alone never reads across tenants (SEC-1).
_GET_JOB = text(
    "SELECT * FROM jobs WHERE id = :id AND tenant_id = :tenant AND project_id = :project"
)


def insert_job(
    session: Session,
    job_id: uuid.UUID,
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
    requested_by: uuid.UUID,
    spec: JobSpec,
    correlation_id: uuid.UUID,
) -> None:
    session.execute(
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


def insert_outbox(
    session: Session,
    event_id: uuid.UUID,
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
    topic: str,
    payload: Mapping[str, Any],
) -> None:
    session.execute(
        _INSERT_OUTBOX,
        {
            "event_id": event_id,
            "tenant": tenant_id,
            "project": project_id,
            "topic": topic,
            "payload": json.dumps(payload),
        },
    )


def get_job(
    session: Session, tenant_id: uuid.UUID, project_id: uuid.UUID, job_id: uuid.UUID
) -> Mapping[str, Any] | None:
    row = (
        session.execute(_GET_JOB, {"id": job_id, "tenant": tenant_id, "project": project_id})
        .mappings()
        .first()
    )
    return dict(row) if row else None
