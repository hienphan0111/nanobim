"""Per-kind settlement of the work a job owned when it becomes ``CANCELLED``.

Generic job code only looks a hook up by kind; the hooks themselves live in app modules.
A hook runs inside the open uow, in the same transaction as the job's ``CANCELLED``
transition and after the job row is locked (lock order: job row, then what the job owned).
"""

from __future__ import annotations

import logging
from collections.abc import Callable, Mapping

from nanobim_backend.app.job_cancel_types import CancelContext, CancelSettlement
from nanobim_backend.app.ports import ObjectStore, UnitOfWork
from nanobim_backend.app.source_scan_cancel import settle_cancelled_scan

log = logging.getLogger(__name__)


CancelHook = Callable[[UnitOfWork, CancelContext, Mapping[str, object]], CancelSettlement | None]

CANCEL_HOOKS: Mapping[str, CancelHook] = {"source.scan": settle_cancelled_scan}


def settle_cancel(uow: UnitOfWork, kind: str, context: CancelContext) -> CancelSettlement | None:
    """Run the hook registered for ``kind`` (if any) inside the open uow."""
    hook = CANCEL_HOOKS.get(kind)
    if hook is None:
        return None
    payload = uow.outbox.accepted_job_payload(context.tenant_id, context.project_id, context.job_id)
    return hook(uow, context, payload or {})


def run_post_commit(store: ObjectStore | None, settlements: list[CancelSettlement]) -> None:
    """Delete the settled objects after commit; a failure logs the class name only."""
    if store is None:
        return
    for settlement in settlements:
        if settlement.delete_object_key is None:
            continue
        try:
            store.delete(settlement.delete_object_key)
        except Exception as exc:
            log.warning("cancelled source object delete failed: %s", type(exc).__name__)
