"""Lease use cases: claim with authorization re-check, heartbeat, fenced writes."""

from __future__ import annotations

import uuid

from nanobim_backend.app.job_cancel_hooks import settle_cancel
from nanobim_backend.app.job_cancel_types import CancelContext, CancelSettlement
from nanobim_backend.app.job_events import append_job_completed, append_job_progressed
from nanobim_backend.app.messages import JOB_AUTHORIZATION_REVOKED, message_for
from nanobim_backend.app.ports import AuthorizationCheck, UnitOfWork
from nanobim_backend.domain.jobs import TERMINAL_STATES, JobState
from nanobim_backend.domain.leases import ClaimedJob, Lease, LeaseLost

__all__ = [
    "JOB_FAILED_TOPIC",
    "Lease",
    "LeaseLost",
    "claim_next",
    "fail",
    "fenced_update",
    "finish",
    "heartbeat",
    "read_state",
]

JOB_FAILED_TOPIC = "job.failed"


def claim_next(
    uow: UnitOfWork,
    worker_id: uuid.UUID,
    lease_seconds: float,
    authorization: AuthorizationCheck,
    settlements: list[CancelSettlement] | None = None,
) -> Lease | None:
    """Lease at most one due job in one transaction; ``None`` when nothing is handed out.

    A job whose requester is no longer allowed is committed as ``FAILED`` with
    ``JOB_AUTHORIZATION_REVOKED`` and ``None`` is returned: one candidate per transaction, so a
    slow check can never run down the lease of a later candidate. The caller simply claims again.
    The revoked job's hook settlement, if any, is appended to ``settlements`` for the caller to
    run after this transaction commits.
    """
    with uow:
        claimed = uow.leases.claim_candidate(worker_id, lease_seconds)
        if claimed is None:
            return None
        if authorization.still_allowed(
            uow, claimed.tenant_id, claimed.project_id, claimed.requested_by, claimed.kind
        ):
            lease = uow.leases.mark_authorized(claimed, lease_seconds)
            # mark_authorized touches no client-visible column, so the claim's revision stands.
            append_job_progressed(uow, _event_row(claimed, claimed.revision, JobState.RUNNING))
            return lease
        settlement = _revoke(uow, claimed)
        if settlement is not None and settlements is not None:
            settlements.append(settlement)
        return None


def _event_row(claimed: ClaimedJob, revision: int, state: JobState) -> dict[str, object]:
    return {
        "id": claimed.job_id,
        "tenant_id": claimed.tenant_id,
        "project_id": claimed.project_id,
        "correlation_id": claimed.correlation_id,
        "revision": revision,
        "state": state.value,
    }


def _revoke(uow: UnitOfWork, claimed: ClaimedJob) -> CancelSettlement | None:
    error = {
        "code": JOB_AUTHORIZATION_REVOKED,
        "message": message_for(JOB_AUTHORIZATION_REVOKED),
        "correlationId": str(claimed.correlation_id),
        "retryable": False,
    }
    revision = uow.leases.fail_authorization_revoked(claimed, error)
    append_job_completed(uow, _event_row(claimed, revision, JobState.FAILED))
    uow.outbox.insert_outbox(
        uuid.uuid4(),
        claimed.tenant_id,
        claimed.project_id,
        JOB_FAILED_TOPIC,
        {"jobId": str(claimed.job_id), "kind": claimed.kind, "error": error},
    )
    return settle_cancel(
        uow,
        claimed.kind,
        CancelContext(
            claimed.tenant_id,
            claimed.project_id,
            claimed.job_id,
            claimed.requested_by,
            claimed.correlation_id,
            JobState.FAILED,
        ),
    )


def heartbeat(uow: UnitOfWork, lease: Lease) -> Lease:
    with uow:
        return uow.leases.heartbeat(lease)


def read_state(uow: UnitOfWork, lease: Lease) -> JobState:
    with uow:
        return uow.leases.read_state(lease)


def fenced_update(uow: UnitOfWork, lease: Lease, **changes: object) -> None:
    with uow:
        _fenced_update_in_uow(uow, lease, **changes)


def _fenced_update_in_uow(uow: UnitOfWork, lease: Lease, **changes: object) -> None:
    """Fenced write plus its job event; a lost fence raises before anything is appended."""
    write = uow.leases.fenced_update(lease, **changes)
    if write.revision == write.previous_revision:
        return  # nothing client-visible changed, so no revision and no event
    row = {
        "id": lease.job_id,
        "tenant_id": lease.tenant_id,
        "project_id": lease.project_id,
        "correlation_id": lease.correlation_id,
        "revision": write.revision,
        "state": write.state,
    }
    if JobState(write.state) in TERMINAL_STATES:
        append_job_completed(uow, row)
    elif "progress" in changes or "state" in changes:
        append_job_progressed(uow, row)


def finish(uow: UnitOfWork, lease: Lease, state: JobState, topic: str) -> CancelSettlement | None:
    """Fenced terminal transition plus its single outbox row, in one transaction (DATA-4).

    A ``CANCELLED`` finish also runs the kind's cancel hook in that transaction, after the job
    row lock; its post-commit work is returned.
    """
    with uow:
        owner = uow.leases.lock_job(lease) if state is JobState.CANCELLED else None
        if owner is not None and not owner.holds_lease:
            raise LeaseLost(lease.job_id)
        _fenced_update_in_uow(uow, lease, state=state.value)
        uow.outbox.insert_outbox(
            uuid.uuid4(),
            lease.tenant_id,
            lease.project_id,
            topic,
            {"jobId": str(lease.job_id), "kind": lease.kind},
        )
        if owner is None:
            return None
        return settle_cancel(
            uow,
            lease.kind,
            CancelContext(
                lease.tenant_id,
                lease.project_id,
                lease.job_id,
                owner.requested_by,
                lease.correlation_id,
            ),
        )


def fail(uow: UnitOfWork, lease: Lease, error: dict[str, object]) -> CancelSettlement | None:
    """Fenced ``FAILED`` transition plus the kind's hook, in one transaction.

    The job row is locked through the lease first, then the hook locks what the job owned. A
    lost fence raises ``LeaseLost`` before anything is written or settled.
    """
    with uow:
        owner = uow.leases.lock_job(lease)
        if not owner.holds_lease:
            raise LeaseLost(lease.job_id)
        _fenced_update_in_uow(uow, lease, state=JobState.FAILED.value, error=error)
        return settle_cancel(
            uow,
            lease.kind,
            CancelContext(
                lease.tenant_id,
                lease.project_id,
                lease.job_id,
                owner.requested_by,
                lease.correlation_id,
                JobState.FAILED,
            ),
        )
