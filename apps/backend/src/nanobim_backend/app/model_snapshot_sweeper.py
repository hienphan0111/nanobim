"""Sweep abandoned ``RECEIVING`` model snapshots (and their pages) older than a max age."""

from __future__ import annotations

from datetime import datetime, timedelta

from nanobim_backend.app.ports import UnitOfWork

__all__ = ["sweep_stale_model_snapshots"]

DEFAULT_BATCH = 100


def sweep_stale_model_snapshots(
    uow: UnitOfWork,
    now: datetime,
    max_age: timedelta = timedelta(hours=1),
    batch: int = DEFAULT_BATCH,
) -> int:
    """Delete ``RECEIVING`` snapshots created before ``now - max_age``; return the total.

    Works in batches of at most ``batch`` rows (rows locked by a concurrent put are skipped, not
    awaited) until a batch comes back short. ``COMPLETE``/``PARTIAL`` snapshots are immutable and
    never touched. One transaction.
    """
    if batch < 1:
        raise ValueError("batch must be positive")
    cutoff = now - max_age
    total = 0
    with uow:
        while True:
            deleted = uow.model_snapshots.delete_receiving_older_than(cutoff, batch)
            total += deleted
            if deleted < batch:
                return total
