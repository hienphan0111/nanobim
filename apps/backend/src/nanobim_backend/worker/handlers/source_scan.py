"""``source.scan``: decide ``READY`` or ``REJECTED`` for a ``QUARANTINED`` source revision.

Only ``read_prefix`` and ``head`` touch the object, except that a READY PDF is streamed (bounded)
into a spooled temporary file for the page manifest. No file
name, object key or byte reaches a log line, an audit row or an event payload (SEC-10).
"""

from __future__ import annotations

import logging
import tempfile
import uuid
from typing import BinaryIO, cast

from nanobim_backend.app.audit import record_audit
from nanobim_backend.app.events import append_event
from nanobim_backend.app.ports import (
    ObjectStore,
    ObjectTooLarge,
    SourceRevisionRow,
    UploadIntentRow,
)
from nanobim_backend.app.source_scan import (
    PREFIX_BYTES,
    SIZE_LIMIT_EXCEEDED,
    PdfFailure,
    PdfInspector,
    ScanVerdict,
    classify,
)
from nanobim_backend.domain.leases import LeaseLost
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.pdf_inspector import PypdfInspector
from nanobim_backend.worker.runner import Handler, JobContext, UnitOfWorkFactory

PROCESSING = "PROCESSING"
READY = "READY"
REJECTED = "REJECTED"
AUDIT_READY = "source.ready"
AUDIT_REJECTED = "source.rejected"
EVENT_READY = "source.ready"
PDF = "application/pdf"
SPOOL_BYTES = 16 * 1024 * 1024


class StaleSourceRevision(Exception):
    """The revision changed under a held lock; the job fails and is retried."""


log = logging.getLogger(__name__)


def make_source_scan_handler(
    settings: Settings,
    store: ObjectStore,
    uow_factory: UnitOfWorkFactory,
    inspector: PdfInspector | None = None,
) -> Handler:
    pdf_inspector = inspector or PypdfInspector(settings.pdf_parse_timeout_s)

    def handle(ctx: JobContext) -> None:
        lease = ctx.lease
        uow = uow_factory()
        with uow:
            payload = uow.outbox.accepted_job_payload(
                lease.tenant_id, lease.project_id, lease.job_id
            )
            revision_id = uuid.UUID(str((payload or {})["sourceRevisionId"]))
            row = uow.sources.get_source_revision(lease.tenant_id, lease.project_id, revision_id)
            intent = uow.sources.get_intent_of_revision(
                lease.tenant_id, lease.project_id, revision_id
            )
            if row is None or intent is None:
                raise LookupError("source revision not found")
            finished = row.state in (READY, REJECTED)
            if not finished:
                if not uow.leases.lock_job(lease).holds_lease:
                    raise LeaseLost(lease.job_id)
                if row.state != PROCESSING and not uow.sources.set_source_state(
                    row.id, row.revision, PROCESSING, None, None, None
                ):
                    raise StaleSourceRevision
        if finished:
            with ctx.committing():  # a retry after the commit: nothing left to commit
                final_state = row.state
        else:
            ctx.heartbeat()
            verdict, manifest = _decide(store, pdf_inspector, settings, row, intent)
            final_state = _commit(ctx, uow_factory, revision_id, verdict, manifest)
        # Also on a retry: the attempt that committed REJECTED may have died before its delete.
        if final_state == REJECTED:
            _delete_rejected(store, row.object_key)

    return handle


def _decide(
    store: ObjectStore,
    inspector: PdfInspector,
    settings: Settings,
    row: SourceRevisionRow,
    intent: UploadIntentRow,
) -> tuple[ScanVerdict, dict[str, object] | None]:
    prefix = store.read_prefix(row.object_key, PREFIX_BYTES)
    stored_size = store.head(row.object_key).size_bytes
    # shortcut: READY means "type/size checked, not malware-scanned";
    # an AV engine is an OPS decision.
    verdict = classify(
        intent.purpose,
        intent.file_name,
        intent.mime_type,
        stored_size,
        prefix,
        settings.max_bytes_for(intent.purpose),
    )
    if verdict.state != READY:
        return verdict, None
    if verdict.detected_type != PDF:
        return verdict, None
    limit = settings.max_bytes_for(intent.purpose)
    with tempfile.SpooledTemporaryFile(max_size=SPOOL_BYTES) as spooled:
        # typeshed does not model SpooledTemporaryFile[bytes] as a BinaryIO; at runtime it is one.
        spool = cast(BinaryIO, spooled)
        try:
            store.read_into(row.object_key, spool, max_bytes=limit)
        except ObjectTooLarge:
            return ScanVerdict(REJECTED, SIZE_LIMIT_EXCEEDED, verdict.detected_type), None
        spool.seek(0)
        result = inspector.inspect(spool, settings.pdf_max_pages)
    if isinstance(result, PdfFailure):
        return ScanVerdict(REJECTED, result.reason_code, verdict.detected_type), None
    return verdict, result.to_json()


def _commit(
    ctx: JobContext,
    uow_factory: UnitOfWorkFactory,
    revision_id: uuid.UUID,
    verdict: ScanVerdict,
    manifest: dict[str, object] | None,
) -> str:
    """Commit ``verdict`` under the fencing token; return the state the revision ends in."""
    lease = ctx.lease
    with ctx.committing():
        uow = uow_factory()
        with uow:
            owner = uow.leases.lock_job(lease)
            if not owner.holds_lease:
                raise LeaseLost(lease.job_id)
            row = uow.sources.lock_source_revision(lease.tenant_id, lease.project_id, revision_id)
            if row is None:
                raise LookupError("source revision not found")
            if row.state in (READY, REJECTED):
                return row.state
            if not uow.sources.set_source_state(
                row.id,
                row.revision,
                verdict.state,
                verdict.reason_code,
                verdict.detected_type,
                manifest,
            ):
                raise StaleSourceRevision
            new_revision = row.revision + 1
            ready = verdict.state == READY
            record_audit(
                uow,
                scope_or_ids=(lease.tenant_id, lease.project_id, owner.requested_by),
                action=AUDIT_READY if ready else AUDIT_REJECTED,
                entity_id=revision_id,
                entity_revision=new_revision,
                correlation_id=lease.correlation_id,
                reason=verdict.reason_code,
            )
            if ready:
                append_event(
                    uow,
                    tenant_id=lease.tenant_id,
                    project_id=lease.project_id,
                    type=EVENT_READY,
                    aggregate_id=revision_id,
                    aggregate_revision=new_revision,
                    correlation_id=lease.correlation_id,
                    causation_id=lease.job_id,
                    payload={"sourceRevisionId": str(revision_id), "status": READY},
                )
    return verdict.state


def _delete_rejected(store: ObjectStore, object_key: str) -> None:
    """After the commit nothing unsafe stays readable; a failed delete logs the class name only."""
    try:
        store.delete(object_key)
    except Exception as exc:
        log.warning("rejected source object delete failed: %s", type(exc).__name__)
