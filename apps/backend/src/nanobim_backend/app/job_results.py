"""Job result publication: per-attempt staging objects, fenced commit, orphan cleanup."""

from __future__ import annotations

import hashlib
import logging
import re
import uuid
from dataclasses import dataclass
from datetime import timedelta
from enum import StrEnum

from nanobim_backend.app.leases import JOB_FAILED_TOPIC
from nanobim_backend.app.messages import JOB_AUTHORIZATION_REVOKED, message_for
from nanobim_backend.app.ports import AuthorizationCheck, ObjectStore, UnitOfWork
from nanobim_backend.domain.jobs import JobState
from nanobim_backend.domain.leases import Lease

log = logging.getLogger(__name__)

JOB_RESULT_PUBLISHED_TOPIC = "job.result_published"
STAGING_PREFIX = "jobs/"
_NAME = re.compile(r"[a-z0-9][a-z0-9._-]{0,63}")
_FINAL_STATES = frozenset({JobState.SUCCEEDED, JobState.PARTIAL})


class PublishOutcome(StrEnum):
    PUBLISHED = "PUBLISHED"
    ALREADY_PUBLISHED = "ALREADY_PUBLISHED"
    AUTHORIZATION_REVOKED = "AUTHORIZATION_REVOKED"


@dataclass(frozen=True)
class StagedObject:
    key: str
    sha256: str
    size: int


def staging_key(job_id: uuid.UUID, attempt: int, fencing_token: int, name: str) -> str:
    """``jobs/{jobId}/attempt/{attempt}/{fencingToken}/{name}``; never built from user paths."""
    if not _NAME.fullmatch(name):
        raise ValueError("invalid staging object name")
    return f"{STAGING_PREFIX}{job_id}/attempt/{int(attempt)}/{int(fencing_token)}/{name}"


def stage_result(store: ObjectStore, lease: Lease, name: str, data: bytes) -> StagedObject:
    key = staging_key(lease.job_id, lease.attempt, lease.fencing_token, name)
    digest = hashlib.sha256(data).hexdigest()
    store.put(key, data, digest)
    return StagedObject(key, digest, len(data))


def publish_result(
    uow: UnitOfWork,
    authorization: AuthorizationCheck,
    lease: Lease,
    staged: StagedObject,
    final_state: JobState,
) -> PublishOutcome:
    """Publish ``staged`` as the job result in one transaction, only for the current token.

    Raises ``LeaseLost`` (database untouched) when the lease is stale. Calling again for the same
    attempt and digest writes nothing and returns ``ALREADY_PUBLISHED``. A requester whose access
    was revoked fails the job instead; the staged object is left for ``cleanup_orphans``.
    """
    if final_state not in _FINAL_STATES:
        raise ValueError("final_state must be SUCCEEDED or PARTIAL")
    prefix = staging_key(lease.job_id, lease.attempt, lease.fencing_token, "x")[:-1]
    if not staged.key.startswith(prefix):
        raise ValueError("staged object does not belong to this lease")
    with uow:
        if uow.leases.published_result(lease, staged.sha256):
            return PublishOutcome.ALREADY_PUBLISHED
        owner = uow.leases.lock_holder(lease)
        if not authorization.still_allowed(
            owner.tenant_id, owner.project_id, owner.requested_by, lease.kind
        ):
            error = {
                "code": JOB_AUTHORIZATION_REVOKED,
                "message": message_for(JOB_AUTHORIZATION_REVOKED),
                "correlationId": str(lease.correlation_id),
                "retryable": False,
            }
            uow.leases.fail_leased(lease, error)
            uow.outbox.insert_outbox(
                uuid.uuid4(),
                owner.tenant_id,
                owner.project_id,
                JOB_FAILED_TOPIC,
                {"jobId": str(lease.job_id), "kind": lease.kind, "error": error},
            )
            return PublishOutcome.AUTHORIZATION_REVOKED
        uow.leases.publish_result(lease, final_state.value, staged.key, staged.sha256)
        uow.outbox.insert_outbox(
            uuid.uuid4(),
            owner.tenant_id,
            owner.project_id,
            JOB_RESULT_PUBLISHED_TOPIC,
            {
                "jobId": str(lease.job_id),
                "kind": lease.kind,
                "state": final_state.value,
                "correlationId": str(lease.correlation_id),
            },
        )
    return PublishOutcome.PUBLISHED


def cleanup_orphans(uow: UnitOfWork, store: ObjectStore, retention: timedelta) -> int:
    """Delete staging objects older than ``retention`` that no job published; return the count."""
    with uow:
        cutoff = uow.results.database_now() - retention
        old = [o.key for o in store.list(STAGING_PREFIX) if o.created_at <= cutoff]
        published = uow.results.published_keys(old)
        orphans = [key for key in old if key not in published]
    deleted = 0
    for key in orphans:
        try:
            store.delete(key)
        except Exception as exc:  # one bad object must not stop the sweep
            log.warning("orphan cleanup failed key=%s error=%s", key, type(exc).__name__)
        else:
            deleted += 1
    return deleted
