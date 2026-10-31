"""Worker lease model (the internal ``worker-lease.json`` shape) and its failure mode."""

from __future__ import annotations

import uuid
from dataclasses import dataclass
from datetime import datetime

from nanobim_backend.domain.jobs import RetryClass


class LeaseLost(Exception):
    """The worker no longer holds the current fencing token (or the lease expired by DB time)."""

    def __init__(self, job_id: uuid.UUID) -> None:
        self.job_id = job_id
        super().__init__(f"lease lost for job {job_id}")


class CancelAtCheckpoint(Exception):
    """Raised by a worker checkpoint when a cancel was requested for the running job."""

    def __init__(self, job_id: uuid.UUID) -> None:
        self.job_id = job_id
        super().__init__(f"cancel requested for job {job_id}")


@dataclass(frozen=True)
class ClaimedJob:
    """A job just leased to a worker, before its authorization re-check."""

    job_id: uuid.UUID
    tenant_id: uuid.UUID
    project_id: uuid.UUID
    requested_by: uuid.UUID
    kind: str
    correlation_id: uuid.UUID
    lease_owner: uuid.UUID
    lease_until: datetime
    heartbeat_at: datetime
    attempt: int
    fencing_token: int
    max_attempts: int
    retry_class: RetryClass
    revision: int


@dataclass(frozen=True)
class Lease:
    job_id: uuid.UUID
    lease_owner: uuid.UUID
    lease_until: datetime
    heartbeat_at: datetime
    attempt: int
    fencing_token: int
    max_attempts: int
    retry_class: RetryClass
    authorization_checked_at: datetime
    # Internal (not in the contract): the job kind, and how far each heartbeat extends the lease.
    kind: str
    lease_seconds: float
    correlation_id: uuid.UUID
    tenant_id: uuid.UUID
    project_id: uuid.UUID

    def to_contract(self) -> dict[str, object]:
        """Exactly the ``worker-lease.json`` properties."""
        return {
            "jobId": str(self.job_id),
            "leaseOwner": str(self.lease_owner),
            "leaseUntil": self.lease_until.isoformat(),
            "heartbeatAt": self.heartbeat_at.isoformat(),
            "attempt": self.attempt,
            "fencingToken": self.fencing_token,
            "maxAttempts": self.max_attempts,
            "retryClass": self.retry_class.value,
            "authorizationCheckedAt": self.authorization_checked_at.isoformat(),
        }


@dataclass(frozen=True)
class ExpiredJob:
    """A job whose lease ran out, locked for the sweeper."""

    job_id: uuid.UUID
    tenant_id: uuid.UUID
    project_id: uuid.UUID
    requested_by: uuid.UUID
    kind: str
    correlation_id: uuid.UUID
    state: str
    attempt: int
    max_attempts: int
    retry_class: RetryClass
    fencing_token: int
