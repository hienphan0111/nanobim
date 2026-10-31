"""Terminal hook for ``source.scan``: reject the revision of a cancelled or failed job."""

from __future__ import annotations

import logging
import uuid
from collections.abc import Mapping

from nanobim_backend.app.audit import record_audit
from nanobim_backend.app.job_cancel_types import CancelContext, CancelSettlement
from nanobim_backend.app.ports import UnitOfWork
from nanobim_backend.app.source_scan import (
    AUDIT_REJECTED,
    PROCESSING,
    QUARANTINED,
    REJECTED,
    SCAN_CANCELLED,
    SCAN_FAILED,
)
from nanobim_backend.domain.jobs import JobState

log = logging.getLogger(__name__)


def settle_cancelled_scan(
    uow: UnitOfWork, context: CancelContext, payload: Mapping[str, object]
) -> CancelSettlement | None:
    """Reject a still-unfinished revision; a finished scan (READY or REJECTED) is left alone.

    Called after the job row is locked, so the lock order is job row, then source revision.
    """
    reason = SCAN_FAILED if context.terminal_state is JobState.FAILED else SCAN_CANCELLED
    revision_ref = payload.get("sourceRevisionId")
    try:
        revision_id = uuid.UUID(str(revision_ref))
    except ValueError:
        log.warning("cancelled scan job %s has no source revision", context.job_id)
        return None
    row = uow.sources.lock_source_revision(context.tenant_id, context.project_id, revision_id)
    if row is None:
        log.warning("cancelled scan job %s has no source revision", context.job_id)
        return None
    if row.state not in (QUARANTINED, PROCESSING):
        return None
    if not uow.sources.set_source_state(row.id, row.revision, REJECTED, reason, None, None):
        return None
    record_audit(
        uow,
        scope_or_ids=(context.tenant_id, context.project_id, context.actor_id),
        action=AUDIT_REJECTED,
        entity_id=revision_id,
        entity_revision=row.revision + 1,
        correlation_id=context.correlation_id,
        reason=reason,
    )
    return CancelSettlement(delete_object_key=row.object_key)
