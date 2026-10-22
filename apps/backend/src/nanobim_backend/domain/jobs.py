"""Job domain model: states, retry classes and the immutable job specification."""

from __future__ import annotations

from dataclasses import dataclass
from enum import StrEnum

MIN_ATTEMPTS = 1
MAX_ATTEMPTS = 10


class JobState(StrEnum):
    """Exactly the ``job.json`` state enum."""

    QUEUED = "QUEUED"
    RUNNING = "RUNNING"
    SUCCEEDED = "SUCCEEDED"
    PARTIAL = "PARTIAL"
    FAILED = "FAILED"
    CANCEL_REQUESTED = "CANCEL_REQUESTED"
    CANCELLED = "CANCELLED"


class RetryClass(StrEnum):
    """Exactly the ``worker-lease.json`` retryClass enum."""

    IDEMPOTENT_READ = "IDEMPOTENT_READ"
    RECONCILE_REQUIRED = "RECONCILE_REQUIRED"
    NEVER = "NEVER"


TERMINAL_STATES = frozenset(
    {JobState.SUCCEEDED, JobState.PARTIAL, JobState.FAILED, JobState.CANCELLED}
)

# Job kinds are free text in the database; this registry is the single place that
# says which kinds the backend accepts. Extend it when a new job type is implemented.
_KINDS: set[str] = {"ifc.import", "check.run", "export.generate", "source.scan"}


def register_kind(kind: str) -> None:
    if not kind or kind != kind.strip():
        raise ValueError("job kind must be a non-empty trimmed string")
    _KINDS.add(kind)


def is_registered_kind(kind: str) -> bool:
    return kind in _KINDS


def is_terminal(state: JobState) -> bool:
    return state in TERMINAL_STATES


@dataclass(frozen=True)
class JobSpec:
    kind: str
    retry_class: RetryClass
    max_attempts: int
    # A handler that commits a side effect finishes the commit once it starts (cancel loses).
    commits_side_effect: bool = False

    def __post_init__(self) -> None:
        if not is_registered_kind(self.kind):
            raise ValueError(f"unknown job kind: {self.kind!r}")
        if not MIN_ATTEMPTS <= self.max_attempts <= MAX_ATTEMPTS:
            raise ValueError(f"max_attempts must be {MIN_ATTEMPTS}..{MAX_ATTEMPTS}")
        if self.retry_class is not RetryClass.IDEMPOTENT_READ and self.max_attempts != 1:
            raise ValueError("max_attempts must be 1 unless retry_class is IDEMPOTENT_READ")


@dataclass(frozen=True)
class CancelledNow:
    """Nothing had started: the job is cancelled directly (the fencing token is bumped)."""


@dataclass(frozen=True)
class CancelRequested:
    """Work is running: the worker honours the request at its next checkpoint."""


@dataclass(frozen=True)
class CancelAlreadyRequested:
    """A cancel is already pending; repeating it changes nothing."""


@dataclass(frozen=True)
class AlreadyTerminal:
    state: JobState


CancelOutcome = CancelledNow | CancelRequested | CancelAlreadyRequested | AlreadyTerminal


def request_cancel(state: JobState) -> CancelOutcome:
    """Decide what a cancel request does to a job in ``state``."""
    if state is JobState.QUEUED:
        return CancelledNow()
    if state is JobState.RUNNING:
        return CancelRequested()
    if state is JobState.CANCEL_REQUESTED:
        return CancelAlreadyRequested()
    return AlreadyTerminal(state)
