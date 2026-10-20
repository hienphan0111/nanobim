"""Pure retry policy for jobs whose lease expired (PRD 23:21)."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass

from nanobim_backend.domain.jobs import JobState, RetryClass


@dataclass(frozen=True)
class RequeueAt:
    """Put the job back in the queue, claimable after ``delay`` seconds."""

    delay: float


@dataclass(frozen=True)
class FailExhausted:
    """An idempotent job used all its attempts."""


@dataclass(frozen=True)
class ReconcileRequired:
    """The side effect may have happened; never replay, hand over to reconciliation."""


@dataclass(frozen=True)
class FailNever:
    """A job that is never retried failed with its lease."""


@dataclass(frozen=True)
class Cancel:
    """A cancel was requested and the holder is gone: the job is simply cancelled."""


ExpiryDecision = RequeueAt | FailExhausted | ReconcileRequired | FailNever | Cancel


def backoff_delay(attempt: int, base: float, cap: float, rand: Callable[[], float]) -> float:
    """Full-jitter exponential backoff: ``rand() * min(cap, base * 2**(attempt-1))``."""
    exponent = min(max(attempt, 1) - 1, 64)
    return float(rand() * min(cap, base * 2**exponent))


def decide_on_expiry(
    retry_class: RetryClass,
    attempt: int,
    max_attempts: int,
    *,
    state: JobState = JobState.RUNNING,
    base: float = 5.0,
    cap: float = 300.0,
    rand: Callable[[], float] = lambda: 1.0,
) -> ExpiryDecision:
    """Classify an expired lease. ``attempt`` is the attempt that just lost its lease."""
    if retry_class is RetryClass.RECONCILE_REQUIRED:
        return ReconcileRequired()
    if state is JobState.CANCEL_REQUESTED:
        return Cancel()
    if retry_class is RetryClass.NEVER:
        return FailNever()
    if attempt < max_attempts:
        return RequeueAt(backoff_delay(attempt, base, cap, rand))
    return FailExhausted()
