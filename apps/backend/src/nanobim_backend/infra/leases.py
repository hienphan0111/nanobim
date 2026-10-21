"""SQL for job leases.

Every time comparison uses the database *statement* clock (``clock_timestamp()``): ``now()`` is
frozen at transaction start, so a slow step inside a transaction would hand out a stale lease.
"""

from __future__ import annotations

import json
import uuid
from collections.abc import Mapping
from datetime import datetime
from typing import Any

from sqlalchemy import bindparam, text
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Session

from nanobim_backend.app.ports import FencedWrite, LeasedJob
from nanobim_backend.domain.jobs import JobState, RetryClass
from nanobim_backend.domain.leases import ClaimedJob, Lease, LeaseLost

# Columns a fenced writer may change. Lease bookkeeping columns are deliberately absent.
FENCED_COLUMNS = frozenset({"state", "progress", "result_ref", "error"})

_HOLDER = (
    "id = :job AND fencing_token = :token AND lease_owner = :owner"
    " AND state IN ('RUNNING','CANCEL_REQUESTED') AND lease_until > clock_timestamp()"
)
_LOCK_HOLDER = text(f"SELECT revision FROM jobs WHERE {_HOLDER} FOR UPDATE")
_READ_STATE = text(f"SELECT state FROM jobs WHERE {_HOLDER}")
_LEASE_COLUMNS = (
    "id, tenant_id, project_id, requested_by, kind, correlation_id, lease_owner, lease_until,"
    " heartbeat_at, attempt, fencing_token, max_attempts, retry_class, authorization_checked_at"
)

# max_attempts: a job whose attempt reached max_attempts is never claimed again.
_CLAIM = text(
    f"""
    UPDATE jobs SET state = 'RUNNING', lease_owner = :owner,
           lease_until = clock_timestamp() + make_interval(secs => :secs),
           heartbeat_at = clock_timestamp(), attempt = attempt + 1,
           fencing_token = fencing_token + 1, updated_at = clock_timestamp()
    WHERE id = (
        SELECT id FROM jobs
        WHERE state = 'QUEUED' AND not_before <= clock_timestamp() AND attempt < max_attempts
        ORDER BY not_before, created_at
        FOR UPDATE SKIP LOCKED LIMIT 1
    )
    RETURNING {_LEASE_COLUMNS}, revision
    """
)
# The authorization check ran after the claim; restart the lease so it cannot eat the lease.
_MARK_AUTHORIZED = text(
    """
    UPDATE jobs SET authorization_checked_at = clock_timestamp(),
           lease_until = clock_timestamp() + make_interval(secs => :secs),
           heartbeat_at = clock_timestamp(), updated_at = clock_timestamp()
    WHERE id = :job AND fencing_token = :token AND lease_owner = :owner AND state = 'RUNNING'
    RETURNING authorization_checked_at, lease_until, heartbeat_at
    """
)
_HEARTBEAT = text(
    f"""
    UPDATE jobs SET lease_until = clock_timestamp() + make_interval(secs => :secs),
           heartbeat_at = clock_timestamp(), updated_at = clock_timestamp()
    WHERE {_HOLDER}
    RETURNING {_LEASE_COLUMNS}
    """
)
_FAIL_REVOKED = text(
    """
    UPDATE jobs SET state = 'FAILED', error = :error, lease_owner = NULL, lease_until = NULL,
           updated_at = clock_timestamp()
    WHERE id = :job AND fencing_token = :token AND state = 'RUNNING'
    RETURNING revision
    """
).bindparams(bindparam("error", type_=JSONB))
_LOCK_JOB = text(
    f"""
    SELECT tenant_id, project_id, requested_by, state, result_sha256,
           ({_HOLDER}) AS holds_lease
    FROM jobs WHERE id = :job FOR UPDATE
    """
)
_PUBLISH = text(
    f"""
    UPDATE jobs SET state = :state, progress = 1, result_object_key = :key,
           result_sha256 = :sha, lease_owner = NULL, lease_until = NULL,
           updated_at = clock_timestamp()
    WHERE {_HOLDER}
    RETURNING revision
    """
)
_FAIL_LEASED = text(
    f"""
    UPDATE jobs SET state = 'FAILED', error = :error, lease_owner = NULL, lease_until = NULL,
           updated_at = clock_timestamp()
    WHERE {_HOLDER}
    RETURNING revision
    """
).bindparams(bindparam("error", type_=JSONB))


def _lease(row: Mapping[str, Any], lease_seconds: float) -> Lease:
    checked: datetime | None = row["authorization_checked_at"]
    if checked is None:
        raise ValueError("a lease requires authorization_checked_at")
    return Lease(
        job_id=row["id"],
        lease_owner=row["lease_owner"],
        lease_until=row["lease_until"],
        heartbeat_at=row["heartbeat_at"],
        attempt=row["attempt"],
        fencing_token=row["fencing_token"],
        max_attempts=row["max_attempts"],
        retry_class=RetryClass(row["retry_class"]),
        authorization_checked_at=checked,
        kind=row["kind"],
        lease_seconds=lease_seconds,
        correlation_id=row["correlation_id"],
        tenant_id=row["tenant_id"],
        project_id=row["project_id"],
    )


class SqlLeaseRepository:
    """Implements ``LeaseRepository``."""

    def __init__(self, session: Session) -> None:
        self._session = session

    def claim_candidate(self, worker_id: uuid.UUID, lease_seconds: float) -> ClaimedJob | None:
        row = (
            self._session.execute(_CLAIM, {"owner": worker_id, "secs": lease_seconds})
            .mappings()
            .first()
        )
        if row is None:
            return None
        return ClaimedJob(
            job_id=row["id"],
            tenant_id=row["tenant_id"],
            project_id=row["project_id"],
            requested_by=row["requested_by"],
            kind=row["kind"],
            correlation_id=row["correlation_id"],
            lease_owner=row["lease_owner"],
            lease_until=row["lease_until"],
            heartbeat_at=row["heartbeat_at"],
            attempt=row["attempt"],
            fencing_token=row["fencing_token"],
            max_attempts=row["max_attempts"],
            retry_class=RetryClass(row["retry_class"]),
            revision=row["revision"],
        )

    def mark_authorized(self, claimed: ClaimedJob, lease_seconds: float) -> Lease:
        row = (
            self._session.execute(
                _MARK_AUTHORIZED,
                {
                    "job": claimed.job_id,
                    "token": claimed.fencing_token,
                    "owner": claimed.lease_owner,
                    "secs": lease_seconds,
                },
            )
            .mappings()
            .one()
        )
        return Lease(
            job_id=claimed.job_id,
            lease_owner=claimed.lease_owner,
            lease_until=row["lease_until"],
            heartbeat_at=row["heartbeat_at"],
            attempt=claimed.attempt,
            fencing_token=claimed.fencing_token,
            max_attempts=claimed.max_attempts,
            retry_class=claimed.retry_class,
            authorization_checked_at=row["authorization_checked_at"],
            kind=claimed.kind,
            lease_seconds=lease_seconds,
            correlation_id=claimed.correlation_id,
            tenant_id=claimed.tenant_id,
            project_id=claimed.project_id,
        )

    def fail_authorization_revoked(self, claimed: ClaimedJob, error: Mapping[str, object]) -> int:
        row = self._session.execute(
            _FAIL_REVOKED,
            {"job": claimed.job_id, "token": claimed.fencing_token, "error": error},
        ).one()
        return int(row[0])

    def heartbeat(self, lease: Lease) -> Lease:
        params = {
            "job": lease.job_id,
            "token": lease.fencing_token,
            "owner": lease.lease_owner,
            "secs": lease.lease_seconds,
        }
        self._lock_holder(lease, params)
        row = self._session.execute(_HEARTBEAT, params).mappings().first()
        if row is None:
            raise LeaseLost(lease.job_id)
        return _lease(dict(row), lease.lease_seconds)

    def _lock_holder(self, lease: Lease, params: Mapping[str, object]) -> int:
        # UPDATE can evaluate its WHERE before waiting for an unchanged locked row.
        # Acquire the lock first, then let the UPDATE recheck expiry with a fresh clock.
        row = self._session.execute(_LOCK_HOLDER, params).first()
        if row is None:
            raise LeaseLost(lease.job_id)
        return int(row[0])

    def read_state(self, lease: Lease) -> JobState:
        params = {"job": lease.job_id, "token": lease.fencing_token, "owner": lease.lease_owner}
        row = self._session.execute(_READ_STATE, params).first()
        if row is None:
            raise LeaseLost(lease.job_id)
        return JobState(row[0])

    def fenced_update(self, lease: Lease, **changes: object) -> FencedWrite:
        if not changes or set(changes) - FENCED_COLUMNS:
            raise ValueError(f"changes must be a non-empty subset of {sorted(FENCED_COLUMNS)}")
        params: dict[str, object] = {
            "job": lease.job_id,
            "token": lease.fencing_token,
            "owner": lease.lease_owner,
        }
        previous = self._lock_holder(lease, params)
        assignments = ["updated_at = clock_timestamp()"]
        for column, value in changes.items():
            if column == "state":
                if not isinstance(value, str):
                    raise ValueError("state must be a JobState value")
                value = JobState(value).value
            if column == "error":
                assignments.append("error = CAST(:v_error AS jsonb)")
                value = None if value is None else json.dumps(value)
            else:
                assignments.append(f"{column} = :v_{column}")
            params[f"v_{column}"] = value
        row = self._session.execute(
            text(
                f"UPDATE jobs SET {', '.join(assignments)} WHERE {_HOLDER}"
                " RETURNING revision, state"
            ),
            params,
        ).first()
        if row is None:
            raise LeaseLost(lease.job_id)
        return FencedWrite(previous, int(row[0]), str(row[1]))

    def lock_job(self, lease: Lease) -> LeasedJob:
        row = self._session.execute(_LOCK_JOB, self._holder_params(lease)).mappings().first()
        if row is None:
            raise LeaseLost(lease.job_id)
        return LeasedJob(
            row["tenant_id"],
            row["project_id"],
            row["requested_by"],
            row["state"],
            row["result_sha256"],
            bool(row["holds_lease"]),
        )

    def publish_result(
        self, lease: Lease, state: str, result_object_key: str, result_sha256: str
    ) -> int:
        params = {
            **self._holder_params(lease),
            "state": JobState(state).value,
            "key": result_object_key,
            "sha": result_sha256,
        }
        row = self._session.execute(_PUBLISH, params).first()
        if row is None:
            raise LeaseLost(lease.job_id)
        return int(row[0])

    def fail_leased(self, lease: Lease, error: Mapping[str, object]) -> int:
        params = {**self._holder_params(lease), "error": error}
        row = self._session.execute(_FAIL_LEASED, params).first()
        if row is None:
            raise LeaseLost(lease.job_id)
        return int(row[0])

    @staticmethod
    def _holder_params(lease: Lease) -> dict[str, object]:
        return {"job": lease.job_id, "token": lease.fencing_token, "owner": lease.lease_owner}
