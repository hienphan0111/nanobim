"""Job use cases: durable acceptance and the public projection."""

from __future__ import annotations

import uuid
from collections.abc import Mapping
from typing import Any

from sqlalchemy.orm import Session

from nanobim_backend.domain.jobs import JobSpec
from nanobim_backend.infra import jobs_repo

# Internal outbox topic; not an event-envelope type until event delivery is designed.
JOB_ACCEPTED_TOPIC = "job.accepted"


def accept_job(
    session: Session,
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
    requested_by: uuid.UUID,
    spec: JobSpec,
    correlation_id: uuid.UUID,
) -> uuid.UUID:
    """Insert the job and its outbox row in one transaction; return the id after COMMIT."""
    job_id = uuid.uuid4()
    try:
        jobs_repo.insert_job(
            session, job_id, tenant_id, project_id, requested_by, spec, correlation_id
        )
        jobs_repo.insert_outbox(
            session,
            uuid.uuid4(),
            tenant_id,
            project_id,
            JOB_ACCEPTED_TOPIC,
            {"jobId": str(job_id), "kind": spec.kind, "correlationId": str(correlation_id)},
        )
        session.commit()
    except BaseException:
        session.rollback()
        raise
    return job_id


def to_public_job(row: Mapping[str, Any]) -> dict[str, Any]:
    """Project a ``jobs`` row to exactly the ``job.json`` properties (no lease fields)."""
    progress = row["progress"]
    public: dict[str, Any] = {
        "jobId": str(row["id"]),
        "state": str(row["state"]),
        "progress": int(progress) if progress == int(progress) else float(progress),
        "correlationId": str(row["correlation_id"]),
    }
    if row.get("result_ref") is not None:
        public["resultRef"] = row["result_ref"]
    if row.get("error") is not None:
        public["error"] = row["error"]
    return public
