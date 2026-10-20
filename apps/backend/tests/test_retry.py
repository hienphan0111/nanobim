import pytest

from nanobim_backend.domain.jobs import JobState, RetryClass
from nanobim_backend.domain.retry import (
    Cancel,
    ExpiryDecision,
    FailExhausted,
    FailNever,
    ReconcileRequired,
    RequeueAt,
    backoff_delay,
    decide_on_expiry,
)

R, X, N = RetryClass.IDEMPOTENT_READ, RetryClass.RECONCILE_REQUIRED, RetryClass.NEVER


@pytest.mark.parametrize(
    ("retry_class", "attempt", "max_attempts", "expected"),
    [
        (R, 1, 3, RequeueAt(5.0)),
        (R, 2, 3, RequeueAt(10.0)),
        (R, 3, 3, FailExhausted()),
        (X, 1, 1, ReconcileRequired()),
        (N, 1, 1, FailNever()),
        # Even with a remaining budget, these classes must never be replayed.
        (X, 1, 3, ReconcileRequired()),
        (X, 3, 3, ReconcileRequired()),
        (N, 1, 3, FailNever()),
        (N, 3, 3, FailNever()),
    ],
)
def test_decide_on_expiry(
    retry_class: RetryClass, attempt: int, max_attempts: int, expected: ExpiryDecision
) -> None:
    assert decide_on_expiry(retry_class, attempt, max_attempts, rand=lambda: 1.0) == expected


@pytest.mark.parametrize(
    ("retry_class", "expected"),
    [(R, Cancel()), (N, Cancel()), (X, ReconcileRequired())],
)
@pytest.mark.parametrize("attempt", [1, 3])
def test_cancel_requested_expiry(
    retry_class: RetryClass, expected: ExpiryDecision, attempt: int
) -> None:
    got = decide_on_expiry(retry_class, attempt, 3, state=JobState.CANCEL_REQUESTED)
    assert got == expected


@pytest.mark.parametrize("rand_value", [0.0, 0.999999, 1.0])
def test_backoff_bounded_and_non_negative(rand_value: float) -> None:
    for attempt in range(1, 11):
        delay = backoff_delay(attempt, 5.0, 300.0, lambda: rand_value)
        assert 0 <= delay <= 300.0


def test_backoff_grows_then_caps() -> None:
    delays = [backoff_delay(a, 5.0, 300.0, lambda: 1.0) for a in range(1, 9)]
    assert delays[:3] == [5.0, 10.0, 20.0] and delays[-1] == 300.0
