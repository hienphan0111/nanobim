"""Sweep expired job leases: bounded retry for idempotent work, reconciliation for the rest."""

from __future__ import annotations

import random
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field

from nanobim_backend.app.job_cancel_hooks import settle_cancel
from nanobim_backend.app.job_cancel_types import CancelContext, CancelSettlement
from nanobim_backend.app.job_events import append_job_completed
from nanobim_backend.app.messages import (
    JOB_LEASE_EXPIRED_RECONCILE,
    JOB_RETRY_EXHAUSTED,
    message_for,
)
from nanobim_backend.app.ports import UnitOfWork
from nanobim_backend.domain.jobs import JobState
from nanobim_backend.domain.leases import ExpiredJob
from nanobim_backend.domain.retry import (
    Cancel,
    FailExhausted,
    FailNever,
    ReconcileRequired,
    RequeueAt,
    decide_on_expiry,
)

__all__ = ["JOB_LEASE_EXPIRED_TOPIC", "SweepResult", "sweep_expired"]

JOB_LEASE_EXPIRED_TOPIC = "job.lease_expired"


@dataclass(frozen=True)
class SweepResult:
    requeued: int = 0
    failed: int = 0
    reconcile_required: int = 0
    cancelled: int = 0
    settlements: tuple[CancelSettlement, ...] = field(default=(), compare=False)

    @property
    def total(self) -> int:
        return self.requeued + self.failed + self.reconcile_required + self.cancelled


def sweep_expired(
    uow: UnitOfWork,
    limit: int,
    *,
    base: float = 5.0,
    cap: float = 300.0,
    rand: Callable[[], float] = random.random,
) -> SweepResult:
    """Transition up to ``limit`` expired leases in one transaction, one outbox row per job.

    Terminal jobs run their kind's hook inside the transaction; the resulting settlements are
    returned in ``SweepResult.settlements`` for the caller to run after the commit.
    """
    settlements: list[CancelSettlement] = []
    counts = {"requeued": 0, "failed": 0, "reconcile_required": 0, "cancelled": 0}
    with uow:
        for job in uow.sweeps.lock_expired(limit):
            decision = decide_on_expiry(
                job.retry_class,
                job.attempt,
                job.max_attempts,
                state=JobState(job.state),
                base=base,
                cap=cap,
                rand=rand,
            )
            action = _apply(uow, job, decision, settlements)
            counts[action] += 1
            uow.outbox.insert_outbox(
                uuid.uuid4(),
                job.tenant_id,
                job.project_id,
                JOB_LEASE_EXPIRED_TOPIC,
                {"jobId": str(job.job_id), "kind": job.kind, "outcome": action},
            )
    return SweepResult(**counts, settlements=tuple(settlements))


def _apply(
    uow: UnitOfWork,
    job: ExpiredJob,
    decision: RequeueAt | FailExhausted | ReconcileRequired | FailNever | Cancel,
    settlements: list[CancelSettlement] | None,
) -> str:
    match decision:
        case RequeueAt(delay):
            uow.sweeps.requeue(job, delay)
            return "requeued"
        case Cancel():
            _finish(uow, job, JobState.CANCELLED, None, settlements)
            return "cancelled"
        case ReconcileRequired():
            error = _error(job, JOB_LEASE_EXPIRED_RECONCILE)
            error["details"] = {"reconciliationRequired": True}
            _finish(uow, job, JobState.FAILED, error, settlements)
            return "reconcile_required"
        case FailExhausted() | FailNever():
            _finish(uow, job, JobState.FAILED, _error(job, JOB_RETRY_EXHAUSTED), settlements)
            return "failed"


def _finish(
    uow: UnitOfWork,
    job: ExpiredJob,
    state: JobState,
    error: dict[str, object] | None,
    settlements: list[CancelSettlement] | None,
) -> None:
    revision = uow.sweeps.finish(job, state, error)
    # The job row is locked by lock_expired; the hook then locks the source revision.
    settlement = settle_cancel(
        uow,
        job.kind,
        CancelContext(
            job.tenant_id,
            job.project_id,
            job.job_id,
            job.requested_by,
            job.correlation_id,
            state,
        ),
    )
    if settlement is not None and settlements is not None:
        settlements.append(settlement)
    append_job_completed(
        uow,
        {
            "id": job.job_id,
            "tenant_id": job.tenant_id,
            "project_id": job.project_id,
            "correlation_id": job.correlation_id,
            "revision": revision,
            "state": state.value,
        },
    )


def _error(job: ExpiredJob, code: str) -> dict[str, object]:
    return {
        "code": code,
        "message": message_for(code),
        "correlationId": str(job.correlation_id),
        "retryable": False,
    }
