"""Sweep expired, unfinalized upload intents: delete their objects, then mark them ``FAILED``."""

from __future__ import annotations

from collections.abc import Callable
from datetime import datetime, timedelta

from nanobim_backend.app.ports import ObjectStore, UnitOfWork

__all__ = ["sweep_expired_uploads"]


def sweep_expired_uploads(
    uow_factory: Callable[[], UnitOfWork],
    store: ObjectStore,
    now: datetime,
    grace: timedelta,
    limit: int,
) -> int:
    """Sweep up to ``limit`` ``PENDING`` intents expired beyond ``grace``; return the count.

    One transaction: the intents are locked with ``SKIP LOCKED`` (a concurrent finalize wins),
    each object is deleted (an absent key is fine) and the intent is marked ``FAILED``. If a
    delete raises, the whole batch rolls back, so no object is orphaned behind a ``FAILED``
    intent; the next sweep retries.
    """
    with uow_factory() as uow:
        intents = uow.sources.list_expired_pending_intents(now - grace, limit)
        for intent in intents:
            store.delete(intent.object_key)
            uow.sources.mark_intent(intent.id, "FAILED", None)
    return len(intents)
