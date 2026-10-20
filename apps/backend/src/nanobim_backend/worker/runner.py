"""Runner loop skeleton: claim one job, hand it to its handler, stop on ``LeaseLost``.

Logging here is restricted (SEC-10): job id, attempt, fencing token, the exception class name and
a stable error code. Never exception text or tracebacks, which may carry private content.
"""

from __future__ import annotations

import logging
import time
import uuid
from collections.abc import Callable, Mapping
from typing import Any

from nanobim_backend.app import leases
from nanobim_backend.app.messages import INTERNAL_ERROR, message_for
from nanobim_backend.app.ports import AuthorizationCheck, UnitOfWork
from nanobim_backend.domain.leases import Lease, LeaseLost
from nanobim_backend.infra.config import Settings

log = logging.getLogger(__name__)

UnitOfWorkFactory = Callable[[], UnitOfWork]


class JobContext:
    """What a handler may do with its job: heartbeat and fenced writes, nothing else."""

    def __init__(
        self, uow_factory: UnitOfWorkFactory, lease: Lease, heartbeat_seconds: float
    ) -> None:
        self._uow_factory = uow_factory
        self._lease = lease
        self._interval = heartbeat_seconds
        # Monotonic time only paces how often we call the DB; validity is decided by the DB clock.
        self._last_beat = time.monotonic()

    @property
    def lease(self) -> Lease:
        return self._lease

    def heartbeat(self) -> Lease:
        """Extend the lease if the heartbeat interval elapsed; raises ``LeaseLost``."""
        if time.monotonic() - self._last_beat >= self._interval:
            self._lease = leases.heartbeat(self._uow_factory(), self._lease)
            self._last_beat = time.monotonic()
        return self._lease

    def fenced_update(self, **changes: Any) -> None:
        """Write progress/state under the current fencing token; raises ``LeaseLost``."""
        leases.fenced_update(self._uow_factory(), self._lease, **changes)


Handler = Callable[[JobContext], None]


class JobRunner:
    def __init__(
        self,
        uow_factory: UnitOfWorkFactory,
        settings: Settings,
        authorization: AuthorizationCheck,
        worker_id: uuid.UUID | None = None,
    ) -> None:
        self._uow_factory = uow_factory
        self._settings = settings
        self._authorization = authorization
        self.worker_id = worker_id or uuid.uuid4()

    def run_once(self, handler_registry: Mapping[str, Handler]) -> bool:
        """Claim and process at most one job; ``True`` when a job was claimed.

        ``False`` means nothing was handed out this round (queue empty, or the candidate was
        failed by the authorization re-check); call again to reach the next job.
        """
        lease = leases.claim_next(
            self._uow_factory(),
            self.worker_id,
            self._settings.job_lease_seconds,
            self._authorization,
        )
        if lease is None:
            return False
        handler = handler_registry.get(lease.kind)
        if handler is None:
            log.error(
                "no handler for job %s attempt %d token %d; leaving the lease to expire",
                lease.job_id,
                lease.attempt,
                lease.fencing_token,
            )
            return True
        context = JobContext(self._uow_factory, lease, self._settings.job_heartbeat_seconds)
        try:
            handler(context)
        except LeaseLost:
            log.warning(
                "lease lost for job %s attempt %d token %d; abandoning it",
                lease.job_id,
                lease.attempt,
                lease.fencing_token,
            )
        except Exception as exc:
            self._fail(context, lease, type(exc).__name__)
        return True

    def _fail(self, context: JobContext, lease: Lease, exc_class: str) -> None:
        log.error(
            "handler failed for job %s attempt %d token %d: %s (%s)",
            lease.job_id,
            lease.attempt,
            lease.fencing_token,
            exc_class,
            INTERNAL_ERROR,
        )
        error = {
            "code": INTERNAL_ERROR,
            "message": message_for(INTERNAL_ERROR),
            "correlationId": str(lease.correlation_id),
            "retryable": False,
        }
        try:
            context.fenced_update(state="FAILED", error=error)
        except LeaseLost:
            log.warning("lease lost for job %s while recording failure", lease.job_id)
