"""Runner loop skeleton: claim one job, hand it to its handler, stop on ``LeaseLost``.

Logging here is restricted (SEC-10): job id, attempt, fencing token, the exception class name and
a stable error code. Never exception text or tracebacks, which may carry private content.
"""

from __future__ import annotations

import logging
import threading
import time
import uuid
from collections.abc import Callable, Iterator, Mapping
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta

from nanobim_backend.app import (
    idempotency,
    lease_sweeper,
    leases,
    model_snapshot_sweeper,
    upload_sweeper,
)
from nanobim_backend.app.job_cancel_hooks import run_post_commit
from nanobim_backend.app.job_cancel_types import CancelSettlement
from nanobim_backend.app.messages import INTERNAL_ERROR, message_for
from nanobim_backend.app.ports import AuthorizationCheck, ObjectStore, UnitOfWork
from nanobim_backend.domain.jobs import JobState
from nanobim_backend.domain.leases import CancelAtCheckpoint, Lease, LeaseLost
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
        self._commit_depth = 0
        self._commit_outcome: JobState | None = None

    @property
    def lease(self) -> Lease:
        return self._lease

    def heartbeat(self) -> Lease:
        """Extend the lease if the heartbeat interval elapsed; raises ``LeaseLost``."""
        if time.monotonic() - self._last_beat >= self._interval:
            self._lease = leases.heartbeat(self._uow_factory(), self._lease)
            self._last_beat = time.monotonic()
        return self._lease

    @property
    def commit_outcome(self) -> JobState | None:
        """The outcome of a completed commit step; the runner publishes it as the final state."""
        return self._commit_outcome

    def checkpoint(self) -> None:
        """Raise ``CancelAtCheckpoint`` if a cancel was requested; ``LeaseLost`` if not the holder.

        Handlers choose where checkpoints go; nothing interrupts them in between. Inside
        ``committing()`` and after a commit completed a checkpoint does nothing: a commit is
        never cut short and a finished commit wins over a later cancel.
        """
        if self._commit_depth > 0 or self._commit_outcome is not None:
            return
        state = leases.read_state(self._uow_factory(), self._lease)
        if state is JobState.CANCEL_REQUESTED:
            raise CancelAtCheckpoint(self._lease.job_id)

    @contextmanager
    def committing(self, outcome: JobState = JobState.SUCCEEDED) -> Iterator[None]:
        """Mark a commit step. Blocks nest: only the outermost clean exit records ``outcome``
        (``SUCCEEDED`` or ``PARTIAL``), which the runner then publishes with a fenced update."""
        if outcome not in _COMMIT_OUTCOMES:
            raise ValueError("a commit outcome must be SUCCEEDED or PARTIAL")
        self._commit_depth += 1
        try:
            yield
        finally:
            self._commit_depth -= 1
        if self._commit_depth == 0:
            self._commit_outcome = outcome

    def fenced_update(self, **changes: object) -> None:
        """Write progress/state under the current fencing token; raises ``LeaseLost``."""
        leases.fenced_update(self._uow_factory(), self._lease, **changes)


_COMMIT_OUTCOMES = frozenset({JobState.SUCCEEDED, JobState.PARTIAL})
_OUTCOME_TOPICS = {
    JobState.SUCCEEDED: "job.succeeded",
    JobState.PARTIAL: "job.partial",
    JobState.CANCELLED: "job.cancelled",
}

Handler = Callable[[JobContext], None]


class JobRunner:
    def __init__(
        self,
        uow_factory: UnitOfWorkFactory,
        settings: Settings,
        authorization: AuthorizationCheck,
        worker_id: uuid.UUID | None = None,
        object_store: ObjectStore | None = None,
    ) -> None:
        self._uow_factory = uow_factory
        self._settings = settings
        self._authorization = authorization
        self.worker_id = worker_id or uuid.uuid4()
        self._last_sweep: float | None = None
        self._last_purge: float | None = None
        self._last_upload_sweep: float | None = None
        self._last_snapshot_sweep: float | None = None
        self._object_store = object_store

    def sweep_if_due(self) -> lease_sweeper.SweepResult | None:
        """Sweep expired leases when the configured interval has elapsed since the last sweep."""
        now = time.monotonic()
        if (
            self._last_sweep is not None
            and now - self._last_sweep < self._settings.job_sweep_interval_seconds
        ):
            return None
        self._last_sweep = now
        try:
            result = lease_sweeper.sweep_expired(
                self._uow_factory(),
                self._settings.job_sweep_limit,
                base=self._settings.job_retry_base_seconds,
                cap=self._settings.job_retry_cap_seconds,
            )
        except Exception as exc:
            log.error("lease sweep failed: %s (%s)", type(exc).__name__, INTERNAL_ERROR)
            return None
        run_post_commit(self._object_store, list(result.settlements))
        if result.total:
            log.info(
                "swept expired leases: requeued=%d failed=%d reconcile=%d cancelled=%d",
                result.requeued,
                result.failed,
                result.reconcile_required,
                result.cancelled,
            )
        return result

    def purge_idempotency_if_due(self) -> int | None:
        """Purge one batch of expired idempotency records when the interval has elapsed."""
        now = time.monotonic()
        if (
            self._last_purge is not None
            and now - self._last_purge < self._settings.idempotency_purge_interval_seconds
        ):
            return None
        self._last_purge = now
        try:
            purged = idempotency.purge_expired(
                self._uow_factory(), self._settings.idempotency_purge_limit
            )
        except Exception as exc:
            log.error("idempotency purge failed: %s (%s)", type(exc).__name__, INTERNAL_ERROR)
            return None
        if purged:
            log.info("purged expired idempotency records: %d", purged)
        return purged

    def sweep_uploads_if_due(self) -> int | None:
        """Sweep expired unfinalized upload intents when the interval has elapsed."""
        if self._object_store is None:
            return None
        now = time.monotonic()
        if (
            self._last_upload_sweep is not None
            and now - self._last_upload_sweep < self._settings.upload_sweep_interval_seconds
        ):
            return None
        self._last_upload_sweep = now
        try:
            swept = upload_sweeper.sweep_expired_uploads(
                self._uow_factory,
                self._object_store,
                datetime.now(UTC),
                timedelta(seconds=self._settings.upload_sweep_grace_seconds),
                self._settings.upload_sweep_limit,
            )
        except Exception as exc:
            log.error("upload sweep failed: %s (%s)", type(exc).__name__, INTERNAL_ERROR)
            return None
        if swept:
            log.info("swept expired upload intents: %d", swept)
        return swept

    def sweep_model_snapshots_if_due(self) -> int | None:
        """Delete abandoned ``RECEIVING`` model snapshots when the interval has elapsed."""
        now = time.monotonic()
        if (
            self._last_snapshot_sweep is not None
            and now - self._last_snapshot_sweep
            < self._settings.model_snapshot_sweep_interval_seconds
        ):
            return None
        self._last_snapshot_sweep = now
        try:
            swept = model_snapshot_sweeper.sweep_stale_model_snapshots(
                self._uow_factory(),
                datetime.now(UTC),
                timedelta(seconds=self._settings.model_snapshot_max_age_seconds),
                self._settings.model_snapshot_sweep_limit,
            )
        except Exception as exc:
            log.error("model snapshot sweep failed: %s (%s)", type(exc).__name__, INTERNAL_ERROR)
            return None
        if swept:
            log.info("swept stale model snapshots: %d", swept)
        return swept

    def run_once(self, handler_registry: Mapping[str, Handler]) -> bool:
        """Claim and process at most one job; ``True`` when a job was claimed.

        ``False`` means nothing was handed out this round (queue empty, or the candidate was
        failed by the authorization re-check); call again to reach the next job.
        """
        self.sweep_if_due()
        self.purge_idempotency_if_due()
        self.sweep_uploads_if_due()
        self.sweep_model_snapshots_if_due()
        revoked: list[CancelSettlement] = []
        lease = leases.claim_next(
            self._uow_factory(),
            self.worker_id,
            self._settings.job_lease_seconds,
            self._authorization,
            revoked,
        )
        run_post_commit(self._object_store, revoked)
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
        except CancelAtCheckpoint:
            self._finish(context, lease, JobState.CANCELLED)
        except LeaseLost:
            log.warning(
                "lease lost for job %s attempt %d token %d; abandoning it",
                lease.job_id,
                lease.attempt,
                lease.fencing_token,
            )
        except Exception as exc:
            if context.commit_outcome is not None:
                # The commit happened; its outcome stands, whatever came after.
                log.warning(
                    "handler raised after its commit for job %s attempt %d token %d: %s",
                    lease.job_id,
                    lease.attempt,
                    lease.fencing_token,
                    type(exc).__name__,
                )
                self._finish(context, lease, context.commit_outcome)
            else:
                self._fail(context, lease, type(exc).__name__)
        else:
            if context.commit_outcome is not None:
                self._finish(context, lease, context.commit_outcome)
        return True

    def run_forever(
        self,
        handler_registry: Mapping[str, Handler],
        *,
        stop: threading.Event,
        idle_sleep: Callable[[float], None],
    ) -> None:
        """Loop on ``run_once`` until ``stop`` is set.

        Sleeps ``worker_idle_poll_seconds`` when nothing was claimed or ``run_once`` raised. The
        stop flag is checked only between jobs: the job in hand always finishes. Only the
        exception class name is logged (SEC-10).
        """
        idle = self._settings.worker_idle_poll_seconds
        while not stop.is_set():
            try:
                claimed = self.run_once(handler_registry)
            except Exception as exc:
                log.error("worker iteration failed: %s (%s)", type(exc).__name__, INTERNAL_ERROR)
                claimed = False
            if not claimed and not stop.is_set():
                idle_sleep(idle)

    def _finish(self, context: JobContext, lease: Lease, state: JobState) -> None:
        log.info("job %s ends %s, token %d", lease.job_id, state.value, lease.fencing_token)
        try:
            settlement = leases.finish(
                self._uow_factory(), context.lease, state, _OUTCOME_TOPICS[state]
            )
        except LeaseLost:
            log.warning("lease lost for job %s while recording %s", lease.job_id, state.value)
            return
        if settlement is not None:
            run_post_commit(self._object_store, [settlement])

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
            settlement = leases.fail(self._uow_factory(), context.lease, error)
        except LeaseLost:
            log.warning("lease lost for job %s while recording failure", lease.job_id)
            return
        if settlement is not None:
            run_post_commit(self._object_store, [settlement])
