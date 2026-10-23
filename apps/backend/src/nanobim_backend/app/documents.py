"""Document reads: list and get, and the public projection."""

from __future__ import annotations

import hashlib
import json
import uuid
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import UTC, date, datetime
from typing import Any
from urllib.parse import urlsplit

from nanobim_backend.app.audit import record_audit
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.issues import _assignee_eligible, _lock_caller
from nanobim_backend.app.messages import (
    CALC_RUN_NOT_FOUND,
    DOCUMENT_CODE_CONFLICT,
    DOCUMENT_REVISION_LABEL_CONFLICT,
    FILTER_UNSUPPORTED,
    FORBIDDEN,
    KIND_SOURCE_MISMATCH,
    NOT_FOUND,
    OWNER_NOT_ELIGIBLE,
    PRECONDITION_FAILED_STALE,
    SOURCE_NOT_FOUND,
    SOURCE_NOT_READY,
    VALIDATION_FAILED,
)
from nanobim_backend.app.ports import (
    DesignDocumentRow,
    DocumentCodeTaken,
    DocumentFilters,
    DocumentRevisionLabelTaken,
    DocumentRevisionRow,
    DocumentView,
    SourceRevisionRow,
    UnitOfWork,
)
from nanobim_backend.domain.capabilities import MEMBER_WRITE
from nanobim_backend.domain.etag import make_etag, matches

DOCUMENT_STATES = ("PROCESSING", "READY", "REJECTED")
MAX_QUERY_LENGTH = 200
# A source that is still being scanned or processed shows as PROCESSING.
_SOURCE_STATES = {
    "PROCESSING": ("QUARANTINED", "PROCESSING"),
    "READY": ("READY",),
    "REJECTED": ("REJECTED",),
}
_STATE_OF = {s: state for state, sources in _SOURCE_STATES.items() for s in sources}


def _bad(path: str, code: str, message: str) -> AppError:
    return AppError(400, VALIDATION_FAILED, message, False, (FieldError(path, code, message),))


def to_public_document(view: DocumentView) -> dict[str, object]:
    """Project a view to exactly the ``design-document.json`` properties.

    ``pageCount`` is omitted when the page count is unknown, never ``0``.
    """
    doc = view.document
    out: dict[str, object] = {
        "id": str(doc.id),
        "projectId": str(doc.project_id),
        "code": doc.code,
        "name": doc.name,
        "kind": doc.kind,
        "sourceRevisionId": str(view.source_revision_id),
        "currentRevisionId": str(doc.current_revision_id),
        "calcRunId": None if doc.calc_run_id is None else str(doc.calc_run_id),
        "ownerId": str(doc.owner_id),
        "revision": doc.revision,
        "state": _STATE_OF[view.source_state],
    }
    if view.page_count is not None:
        out["pageCount"] = view.page_count
    return out


def build_document_filters(
    q: str | None, status: str | None, discipline: str | None
) -> DocumentFilters:
    """Validate list filters; a bad ``q``/``status`` or any ``discipline`` is 400."""
    if discipline:
        raise _bad("/query/discipline", FILTER_UNSUPPORTED, "documents have no discipline")
    if status is not None and status not in DOCUMENT_STATES:
        raise _bad("/query/status", "enum", "status must be PROCESSING, READY or REJECTED")
    term = None if q is None else q.strip()
    if term is not None:
        if not term:
            raise _bad("/query/q", "minLength", "q must be at least 1 character")
        if len(term) > MAX_QUERY_LENGTH:
            raise _bad("/query/q", "maxLength", "q must be at most 200 characters")
    return DocumentFilters(q=term, source_states=_SOURCE_STATES[status] if status else None)


def filter_hash(filters: DocumentFilters) -> str:
    states = None if filters.source_states is None else list(filters.source_states)
    canonical = json.dumps([filters.q, filters.kind, states], separators=(",", ":"))
    return hashlib.sha256(canonical.encode()).hexdigest()


@dataclass(frozen=True)
class DocumentPage:
    rows: list[DocumentView]
    next_position: tuple[datetime, uuid.UUID] | None


def list_documents(
    uow: UnitOfWork,
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
    filters: DocumentFilters,
    after: tuple[datetime, uuid.UUID] | None,
    limit: int,
) -> DocumentPage:
    with uow:
        rows = uow.documents.list_documents(tenant_id, project_id, filters, after, limit + 1)
    if len(rows) <= limit:
        return DocumentPage(rows, None)
    page = rows[:limit]
    last = page[-1].document
    return DocumentPage(page, (last.created_at, last.id))


def get_document(
    uow: UnitOfWork, tenant_id: uuid.UUID, project_id: uuid.UUID, document_id: uuid.UUID
) -> DocumentView:
    with uow:
        row = uow.documents.get_document(tenant_id, project_id, document_id)
    if row is None:
        raise AppError(404, NOT_FOUND, "document not found", False)
    return row


def get_document_pages(
    uow: UnitOfWork, scope: ProjectScope, revision_id: uuid.UUID
) -> tuple[dict[str, object], int]:
    """The stored page manifest of a document revision and its source revision number (ETag).

    ``pages`` is empty when the source has no manifest (non-PDF).
    """
    with uow:
        view = uow.documents.get_document_revision(scope.tenant_id, scope.project_id, revision_id)
    if view is None:
        raise AppError(404, NOT_FOUND, "document revision not found", False)
    if view.source_state != "READY":
        raise AppError(
            409,
            SOURCE_NOT_READY,
            "source revision is not ready",
            False,
            details={"state": view.source_state},
        )
    raw = None if view.page_manifest is None else view.page_manifest.get("pages")
    pages = [p for p in raw if isinstance(p, dict)] if isinstance(raw, list) else []
    pages.sort(key=lambda p: p["pageIndex"])
    body: dict[str, object] = {"documentRevisionId": str(view.revision.id), "pages": pages}
    return body, view.source_revision_number


def _unprocessable(path: str, code: str, message: str) -> AppError:
    return AppError(422, code, message, False, (FieldError(path, "invalid", message),))


def create_document(
    uow: UnitOfWork,
    scope: ProjectScope,
    body: Mapping[str, Any],
    correlation_id: uuid.UUID | str,
) -> DocumentView:
    """Register a READY source revision as revision 1 of a new document, with its audit row.

    Call inside the caller's ``with uow:``; any exception rolls everything back. ``body`` is
    already schema-valid. A duplicate code surfaces from the unique constraint, so concurrent
    creates are safe.
    """
    if MEMBER_WRITE not in _lock_caller(uow, scope):
        raise AppError(403, FORBIDDEN, "capability denied", False)
    source = uow.sources.lock_source_revision(
        scope.tenant_id, scope.project_id, uuid.UUID(str(body["sourceRevisionId"]))
    )
    if source is None:
        raise _unprocessable("/sourceRevisionId", SOURCE_NOT_FOUND, "source revision not found")
    if source.state != "READY":
        raise AppError(
            409,
            SOURCE_NOT_READY,
            "source revision is not ready",
            False,
            details={"state": source.state},
        )
    owner_id = uuid.UUID(str(body["ownerId"]))
    if not _assignee_eligible(uow, scope, owner_id):
        raise _unprocessable(
            "/ownerId", OWNER_NOT_ELIGIBLE, "owner must be an active member who can write"
        )
    if body["calcRunId"] is not None:
        raise _unprocessable("/calcRunId", CALC_RUN_NOT_FOUND, "calculation run not found")
    kind = str(body["kind"])
    if kind == "PDF" and source.detected_type != "application/pdf":
        raise _unprocessable("/kind", KIND_SOURCE_MISMATCH, "source revision is not a PDF")
    now = datetime.now(UTC)
    document_id, revision_id = uuid.uuid4(), uuid.uuid4()
    document = DesignDocumentRow(
        id=document_id,
        tenant_id=scope.tenant_id,
        project_id=scope.project_id,
        code=str(body["code"]),
        name=str(body["name"]),
        kind=kind,
        owner_id=owner_id,
        calc_run_id=None,
        current_revision_id=revision_id,
        revision=1,
        created_by=scope.user_id,
        created_at=now,
        updated_at=now,
    )
    revision = DocumentRevisionRow(
        id=revision_id,
        tenant_id=scope.tenant_id,
        project_id=scope.project_id,
        document_id=document_id,
        source_revision_id=source.id,
        revision_label="1",
        created_at=now,
    )
    try:
        uow.documents.insert_document_with_first_revision(document, revision)
    except DocumentCodeTaken:
        raise AppError(409, DOCUMENT_CODE_CONFLICT, "document code already exists", False) from None
    record_audit(
        uow,
        scope_or_ids=scope,
        action="document.created",
        entity_id=document_id,
        entity_revision=1,
        correlation_id=correlation_id,
    )
    view = uow.documents.get_document(scope.tenant_id, scope.project_id, document_id)
    if view is None:
        raise AssertionError("document was just inserted")
    return view


def to_public_document_revision(
    revision: DocumentRevisionRow, source: SourceRevisionRow
) -> dict[str, object]:
    """Project a revision and its source revision to exactly ``document-revision.json``."""
    return {
        "id": str(revision.id),
        "assetId": str(source.asset_id),
        "revisionLabel": revision.revision_label,
        "sha256": source.sha256,
        "state": source.state,
        "createdAt": revision.created_at.isoformat().replace("+00:00", "Z"),
    }


def _https_url(value: str) -> bool:
    try:
        parts = urlsplit(value)
        return parts.scheme == "https" and bool(parts.hostname)
    except ValueError:
        return False


def create_document_revision(
    uow: UnitOfWork,
    scope: ProjectScope,
    body: Mapping[str, Any],
    if_match: str,
    correlation_id: uuid.UUID | str,
) -> tuple[dict[str, object], str]:
    """Append a revision to a document; returns the public revision and the document's new ETag.

    Call inside the caller's ``with uow:``; any exception rolls everything back. ``body`` is
    already schema-valid. Lock order: project, document, caller membership, asset head; every
    decision is taken against the locked rows. ``externalUrl`` is stored, never fetched.
    """
    document_id = uuid.UUID(str(body["documentId"]))
    if uow.projects.lock(scope.tenant_id, scope.project_id) is None:
        raise AppError(404, NOT_FOUND, "project not found", False)
    doc = uow.documents.lock_document(scope.tenant_id, scope.project_id, document_id)
    if MEMBER_WRITE not in _lock_caller(uow, scope):
        raise AppError(403, FORBIDDEN, "capability denied", False)
    if doc is None:
        raise AppError(404, NOT_FOUND, "document not found", False)
    if not matches(if_match, make_etag("document", str(doc.id), doc.revision)):
        raise AppError(
            409,
            PRECONDITION_FAILED_STALE,
            "If-Match does not match current ETag",
            False,
            details={"currentRevision": doc.revision},
        )
    head = uow.sources.lock_asset_head(
        scope.tenant_id, scope.project_id, uuid.UUID(str(body["assetId"]))
    )
    if head is None:
        raise _unprocessable("/assetId", SOURCE_NOT_FOUND, "asset not found")
    asset, source = head
    if source.state != "READY":
        raise AppError(
            409,
            SOURCE_NOT_READY,
            "source revision is not ready",
            False,
            details={"state": source.state},
        )
    sha256 = body.get("sha256")
    if sha256 is not None and sha256 != source.sha256:
        raise _unprocessable("/sha256", VALIDATION_FAILED, "sha256 does not match the asset")
    upload_id = body.get("uploadId")
    if upload_id is not None and (asset.upload_id is None or str(asset.upload_id) != upload_id):
        raise _unprocessable("/uploadId", VALIDATION_FAILED, "uploadId does not match the asset")
    if doc.kind == "PDF" and source.detected_type != "application/pdf":
        raise _unprocessable("/assetId", KIND_SOURCE_MISMATCH, "source revision is not a PDF")
    owner_id = uuid.UUID(str(body["ownerId"]))
    if not _assignee_eligible(uow, scope, owner_id):
        raise _unprocessable(
            "/ownerId", OWNER_NOT_ELIGIBLE, "owner must be an active member who can write"
        )
    external_url = body.get("externalUrl")
    if external_url is not None and not _https_url(str(external_url)):
        raise _unprocessable("/externalUrl", VALIDATION_FAILED, "externalUrl must be https")
    effective = body.get("effectiveDate")
    now = datetime.now(UTC)
    revision = DocumentRevisionRow(
        id=uuid.uuid4(),
        tenant_id=scope.tenant_id,
        project_id=scope.project_id,
        document_id=doc.id,
        source_revision_id=source.id,
        revision_label=str(body["revisionLabel"]),
        created_at=now,
        owner_id=owner_id,
        effective_date=None if effective is None else date.fromisoformat(str(effective)),
        external_url=None if external_url is None else str(external_url),
        created_by=scope.user_id,
    )
    try:
        new_revision = uow.documents.append_revision(revision, doc.revision, now)
    except DocumentRevisionLabelTaken:
        raise AppError(
            409, DOCUMENT_REVISION_LABEL_CONFLICT, "revision label already exists", False
        ) from None
    record_audit(
        uow,
        scope_or_ids=scope,
        action="document.revision_created",
        entity_id=doc.id,
        entity_revision=new_revision,
        correlation_id=correlation_id,
    )
    return to_public_document_revision(revision, source), make_etag(
        "document", str(doc.id), new_revision
    )
