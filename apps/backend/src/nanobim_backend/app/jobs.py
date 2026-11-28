"""Job use cases: durable acceptance and the public projection."""

from __future__ import annotations

import uuid
from collections.abc import Callable, Mapping
from typing import Any

from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.job_cancel_hooks import settle_cancel
from nanobim_backend.app.job_cancel_types import CancelContext, CancelSettlement
from nanobim_backend.app.job_events import append_job_completed, append_job_progressed
from nanobim_backend.app.messages import (
    JOB_ALREADY_TERMINAL,
    NOT_FOUND,
    VALIDATION_FAILED,
    message_for,
)
from nanobim_backend.app.ports import UnitOfWork
from nanobim_backend.domain.jobs import (
    AlreadyTerminal,
    CancelAlreadyRequested,
    CancelledNow,
    JobSpec,
    JobState,
    request_cancel,
)

# Internal outbox topic; not an event-envelope type until event delivery is designed.
JOB_ACCEPTED_TOPIC = "job.accepted"
JOB_CANCEL_REQUESTED_TOPIC = "job.cancel_requested"
JOB_CANCELLED_TOPIC = "job.cancelled"


def accept_job(
    uow: UnitOfWork,
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
    requested_by: uuid.UUID,
    spec: JobSpec,
    correlation_id: uuid.UUID,
) -> uuid.UUID:
    """Insert the job and its outbox row in one transaction; return the id after COMMIT."""
    with uow:
        return accept_job_in_uow(uow, tenant_id, project_id, requested_by, spec, correlation_id)


def accept_job_in_uow(
    uow: UnitOfWork,
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
    requested_by: uuid.UUID,
    spec: JobSpec,
    correlation_id: uuid.UUID,
    payload: Mapping[str, Any] | None = None,
    job_id: uuid.UUID | None = None,
) -> uuid.UUID:
    """``accept_job`` inside the caller's open uow; the job commits or rolls back with it.

    ``payload`` travels in the ``job.accepted`` outbox row (jobs have no payload column).
    ``job_id`` fixes the id up front for callers whose payload or sibling row must name it.
    """
    job_id = job_id or uuid.uuid4()
    uow.jobs.insert_job(job_id, tenant_id, project_id, requested_by, spec, correlation_id)
    uow.outbox.insert_outbox(
        uuid.uuid4(),
        tenant_id,
        project_id,
        JOB_ACCEPTED_TOPIC,
        {
            "jobId": str(job_id),
            "kind": spec.kind,
            "correlationId": str(correlation_id),
            **({"payload": dict(payload)} if payload else {}),
        },
    )
    return job_id


def request_job_cancel(
    uow: UnitOfWork,
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
    job_id: uuid.UUID,
    reason: str,
    settlements: list[CancelSettlement] | None = None,
) -> dict[str, Any]:
    """Record a cancel request and return the public job.

    A QUEUED job is cancelled directly; a RUNNING one becomes CANCEL_REQUESTED and the worker
    honours it at its next checkpoint. Repeating a pending request keeps the first reason.
    A finished job is ``409 JOB_ALREADY_TERMINAL`` carrying the unchanged job in ``details``.
    """
    with uow:
        return to_public_job(
            cancel_job_in_uow(uow, tenant_id, project_id, job_id, reason, settlements=settlements)
        )


def cancel_job_in_uow(
    uow: UnitOfWork,
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
    job_id: uuid.UUID,
    reason: str,
    precondition: Callable[[Mapping[str, Any]], None] | None = None,
    actor_id: uuid.UUID | None = None,
    settlements: list[CancelSettlement] | None = None,
) -> Mapping[str, Any]:
    """``request_job_cancel`` inside the caller's open uow; returns the resulting job row.

    ``precondition`` runs on the locked row before any decision, so an ETag check made there
    is serialised against concurrent writers.

    A directly cancelled job is settled by its kind hook in the same transaction; ``actor_id``
    audits it (default the job's requester) and post-commit work is appended to ``settlements``.
    """
    if not reason:
        raise AppError(
            400,
            VALIDATION_FAILED,
            "reason must not be empty",
            False,
            (FieldError("/reason", "minLength", ""),),
        )
    row = uow.jobs.lock_job(tenant_id, project_id, job_id)
    if row is None:
        raise AppError(404, NOT_FOUND, "job not found", False)
    if precondition is not None:
        precondition(row)
    outcome = request_cancel(JobState(str(row["state"])))
    if isinstance(outcome, AlreadyTerminal):
        raise AppError(
            409,
            JOB_ALREADY_TERMINAL,
            message_for(JOB_ALREADY_TERMINAL),
            False,
            details={"job": to_public_job(row)},
        )
    if isinstance(outcome, CancelAlreadyRequested):
        return row
    direct = isinstance(outcome, CancelledNow)
    updated = uow.jobs.apply_cancel(
        job_id,
        JobState.CANCELLED if direct else JobState.CANCEL_REQUESTED,
        reason,
        bump_fencing_token=direct,
    )
    (append_job_completed if direct else append_job_progressed)(uow, updated)
    uow.outbox.insert_outbox(
        uuid.uuid4(),
        tenant_id,
        project_id,
        JOB_CANCELLED_TOPIC if direct else JOB_CANCEL_REQUESTED_TOPIC,
        {"jobId": str(job_id), "kind": str(row["kind"])},
    )
    if direct:
        settlement = settle_cancel(
            uow,
            str(row["kind"]),
            CancelContext(
                tenant_id,
                project_id,
                job_id,
                actor_id or uuid.UUID(str(row["requested_by"])),
                uuid.UUID(str(row["correlation_id"])),
            ),
        )
        if settlement is not None and settlements is not None:
            settlements.append(settlement)
    return updated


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
