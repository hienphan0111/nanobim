"""Job result publication: per-attempt staging objects, fenced commit, orphan cleanup."""

from __future__ import annotations

import hashlib
import logging
import re
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta
from enum import StrEnum

from nanobim_backend.app.job_events import append_job_completed
from nanobim_backend.app.leases import JOB_FAILED_TOPIC
from nanobim_backend.app.messages import JOB_AUTHORIZATION_REVOKED, message_for
from nanobim_backend.app.ports import (
    AuthorizationCheck,
    JobResultState,
    LeasedJob,
    ObjectStore,
    UnitOfWork,
)
from nanobim_backend.domain.jobs import TERMINAL_STATES, JobState
from nanobim_backend.domain.leases import Lease, LeaseLost

log = logging.getLogger(__name__)

JOB_RESULT_PUBLISHED_TOPIC = "job.result_published"
STAGING_PREFIX = "jobs/"
JOB_STAGING_CLEANUP_FAILED = "JOB_STAGING_CLEANUP_FAILED"
_NAME = re.compile(r"[a-z0-9][a-z0-9._-]{0,63}")
_KEY = re.compile(
    r"jobs/(?P<job>[0-9a-f-]{36})/attempt/(?P<attempt>[0-9]+)/(?P<token>[0-9]+)/[a-z0-9][a-z0-9._-]*"
)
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
    if not _NAME.fullmatch(name) or ".." in name:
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
        # Lock first, then decide: concurrent identical publishes see each other's commit.
        owner = uow.leases.lock_job(lease)
        if owner.state in _FINAL_STATES and owner.result_sha256 == staged.sha256:
            return PublishOutcome.ALREADY_PUBLISHED
        if not owner.holds_lease:
            raise LeaseLost(lease.job_id)
        if not authorization.still_allowed(
            uow, owner.tenant_id, owner.project_id, owner.requested_by, lease.kind
        ):
            error = {
                "code": JOB_AUTHORIZATION_REVOKED,
                "message": message_for(JOB_AUTHORIZATION_REVOKED),
                "correlationId": str(lease.correlation_id),
                "retryable": False,
            }
            revision = uow.leases.fail_leased(lease, error)
            append_job_completed(uow, _event_row(owner, lease, revision, JobState.FAILED.value))
            uow.outbox.insert_outbox(
                uuid.uuid4(),
                owner.tenant_id,
                owner.project_id,
                JOB_FAILED_TOPIC,
                {"jobId": str(lease.job_id), "kind": lease.kind, "error": error},
            )
            return PublishOutcome.AUTHORIZATION_REVOKED
        revision = uow.leases.publish_result(lease, final_state.value, staged.key, staged.sha256)
        append_job_completed(uow, _event_row(owner, lease, revision, final_state.value))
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


def _event_row(owner: LeasedJob, lease: Lease, revision: int, state: str) -> dict[str, object]:
    return {
        "id": lease.job_id,
        "tenant_id": owner.tenant_id,
        "project_id": owner.project_id,
        "correlation_id": lease.correlation_id,
        "revision": revision,
        "state": state,
    }


def cleanup_orphans(uow: UnitOfWork, store: ObjectStore, retention: timedelta) -> int:
    """Delete staging objects of attempts that can no longer publish; return the count.

    Works one job at a time under the job row lock (the lock ``publish_result`` takes), so the two
    never interleave. An object is deleted only if it is older than ``retention`` and either the
    job is terminal without publishing that key, or its fencing token was superseded.
    """
    by_job: dict[uuid.UUID, list[tuple[str, int, int, datetime]]] = {}
    for info in store.list(STAGING_PREFIX):
        match = _KEY.fullmatch(info.key)
        if match is None:
            continue
        by_job.setdefault(uuid.UUID(match["job"]), []).append(
            (info.key, int(match["attempt"]), int(match["token"]), info.created_at)
        )
    deleted = 0
    for job_id, objects in by_job.items():
        with uow:
            cutoff = uow.results.database_now() - retention
            job = uow.results.lock_job(job_id)
            for key, attempt, token, created_at in objects:
                if created_at > cutoff or not _may_delete(job, key, token):
                    continue
                try:
                    store.delete(key)
                except Exception as exc:  # one bad object must not stop the sweep
                    log.warning(
                        "staging cleanup failed code=%s job=%s attempt=%d token=%d error=%s",
                        JOB_STAGING_CLEANUP_FAILED,
                        job_id,
                        attempt,
                        token,
                        type(exc).__name__,
                    )
                else:
                    deleted += 1
    return deleted


def _may_delete(job: JobResultState | None, key: str, token: int) -> bool:
    if job is None:  # no job row can ever publish it
        return True
    if JobState(job.state) in TERMINAL_STATES and job.result_object_key != key:
        return True
    return token < job.fencing_token
