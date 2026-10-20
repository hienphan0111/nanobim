"""Lease use cases: claim with authorization re-check, heartbeat, fenced writes."""

from __future__ import annotations

import uuid

from nanobim_backend.app.messages import JOB_AUTHORIZATION_REVOKED, message_for
from nanobim_backend.app.ports import AuthorizationCheck, UnitOfWork
from nanobim_backend.domain.jobs import JobState
from nanobim_backend.domain.leases import ClaimedJob, Lease, LeaseLost

__all__ = [
    "JOB_FAILED_TOPIC",
    "Lease",
    "LeaseLost",
    "claim_next",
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
) -> Lease | None:
    """Lease at most one due job in one transaction; ``None`` when nothing is handed out.

    A job whose requester is no longer allowed is committed as ``FAILED`` with
    ``JOB_AUTHORIZATION_REVOKED`` and ``None`` is returned: one candidate per transaction, so a
    slow check can never run down the lease of a later candidate. The caller simply claims again.
    """
    with uow:
        claimed = uow.leases.claim_candidate(worker_id, lease_seconds)
        if claimed is None:
            return None
        if authorization.still_allowed(
            claimed.tenant_id, claimed.project_id, claimed.requested_by, claimed.kind
        ):
            return uow.leases.mark_authorized(claimed, lease_seconds)
        _revoke(uow, claimed)
        return None


def _revoke(uow: UnitOfWork, claimed: ClaimedJob) -> None:
    error = {
        "code": JOB_AUTHORIZATION_REVOKED,
        "message": message_for(JOB_AUTHORIZATION_REVOKED),
        "correlationId": str(claimed.correlation_id),
        "retryable": False,
    }
    uow.leases.fail_authorization_revoked(claimed, error)
    uow.outbox.insert_outbox(
        uuid.uuid4(),
        claimed.tenant_id,
        claimed.project_id,
        JOB_FAILED_TOPIC,
        {"jobId": str(claimed.job_id), "kind": claimed.kind, "error": error},
    )


def heartbeat(uow: UnitOfWork, lease: Lease) -> Lease:
    with uow:
        return uow.leases.heartbeat(lease)


def read_state(uow: UnitOfWork, lease: Lease) -> JobState:
    with uow:
        return uow.leases.read_state(lease)


def fenced_update(uow: UnitOfWork, lease: Lease, **changes: object) -> None:
    with uow:
        uow.leases.fenced_update(lease, **changes)


def finish(uow: UnitOfWork, lease: Lease, state: JobState, topic: str) -> None:
    """Fenced terminal transition plus its single outbox row, in one transaction (DATA-4)."""
    with uow:
        uow.leases.fenced_update(lease, state=state.value)
        uow.outbox.insert_outbox(
            uuid.uuid4(),
            lease.tenant_id,
            lease.project_id,
            topic,
            {"jobId": str(lease.job_id), "kind": lease.kind},
        )
