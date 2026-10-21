"""Event-envelope appenders for job state and progress changes.

Call inside the ``with uow:`` block that commits the change, so the event and the job revision
commit or roll back together. ``job_row`` needs ``id``, ``tenant_id``, ``project_id``,
``correlation_id``, ``revision`` (after the update) and ``state``.
"""

from __future__ import annotations

import uuid
from collections.abc import Mapping
from typing import Any

from nanobim_backend.app.events import append_event
from nanobim_backend.app.ports import UnitOfWork

JOB_PROGRESSED = "job.progressed"
JOB_COMPLETED = "job.completed"


def _append(uow: UnitOfWork, event_type: str, job_row: Mapping[str, Any]) -> uuid.UUID:
    return append_event(
        uow,
        tenant_id=job_row["tenant_id"],
        project_id=job_row["project_id"],
        type=event_type,
        aggregate_id=job_row["id"],
        aggregate_revision=int(job_row["revision"]),
        correlation_id=job_row["correlation_id"],
        causation_id=None,
        payload={"jobId": str(job_row["id"]), "status": str(job_row["state"])},
    )


def append_job_progressed(uow: UnitOfWork, job_row: Mapping[str, Any]) -> uuid.UUID:
    return _append(uow, JOB_PROGRESSED, job_row)


def append_job_completed(uow: UnitOfWork, job_row: Mapping[str, Any]) -> uuid.UUID:
    return _append(uow, JOB_COMPLETED, job_row)
