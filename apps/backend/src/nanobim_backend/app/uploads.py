"""Upload use cases: ``createUploadIntent`` and ``finalizeUpload``."""

from __future__ import annotations

import base64
import logging
import uuid
from collections.abc import Callable, Mapping
from datetime import UTC, datetime, timedelta
from typing import Any

from nanobim_backend.app.audit import record_audit
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.issues import _lock_caller
from nanobim_backend.app.jobs import accept_job_in_uow
from nanobim_backend.app.messages import (
    FORBIDDEN,
    NOT_FOUND,
    UPLOAD_ALREADY_FINALIZED,
    UPLOAD_CHECKSUM_MISMATCH,
    UPLOAD_EXPIRED,
    UPLOAD_FAILED,
    UPLOAD_OBJECT_MISSING,
    UPLOAD_PURPOSE_UNSUPPORTED,
    UPLOAD_TOO_LARGE,
    UPLOAD_TYPE_NOT_ALLOWED,
)
from nanobim_backend.app.ports import (
    ObjectNotFound,
    ObjectStore,
    SourceAssetRow,
    SourceRevisionRow,
    UnitOfWork,
    UploadIntentRow,
)
from nanobim_backend.domain.capabilities import MEMBER_WRITE
from nanobim_backend.domain.jobs import JobSpec, RetryClass
from nanobim_backend.domain.uploads import (
    ALLOWED_TYPES,
    UPLOAD_GRANT_TTL_SECONDS,
    extension_of,
    object_key_for,
)

PENDING = "PENDING"
FINALIZED = "FINALIZED"
FAILED = "FAILED"
QUARANTINED = "QUARANTINED"
ASSET_KIND = "DOCUMENT"
AUDIT_INTENT_CREATED = "upload.intent.created"
AUDIT_UPLOAD_FINALIZED = "upload.finalized"
SCAN_JOB_SPEC = JobSpec("source.scan", RetryClass.IDEMPOTENT_READ, max_attempts=3)

log = logging.getLogger(__name__)


def _iso(value: datetime) -> str:
    return value.astimezone(UTC).isoformat(timespec="microseconds").replace("+00:00", "Z")


def _rejected(status: int, code: str, path: str, message: str) -> AppError:
    return AppError(status, code, message, False, (FieldError(path, "invalid", message),))


def create_upload_intent(
    uow: UnitOfWork,
    store: ObjectStore,
    scope: ProjectScope,
    body: Mapping[str, Any],
    correlation_id: uuid.UUID | str,
    now: datetime,
    *,
    max_bytes_for: Callable[[str], int],
) -> dict[str, object]:
    """Record a ``PENDING`` intent and return the ``upload-grant`` body with a presigned PUT.

    Call inside the caller's ``with uow:``; any exception rolls everything back. ``body`` is
    already schema-valid. The caller's ``member.write`` is re-decided under the project lock.
    The file name is stored on the intent only; the URL and signature are never persisted.
    """
    if MEMBER_WRITE not in _lock_caller(uow, scope):
        raise AppError(403, FORBIDDEN, "capability denied", False)
    purpose = str(body["purpose"])
    allowed = ALLOWED_TYPES.get(purpose)
    if allowed is None:
        raise _rejected(422, UPLOAD_PURPOSE_UNSUPPORTED, "/purpose", "purpose is not supported")
    file_name = str(body["fileName"])
    mime_type = str(body["mimeType"])
    expected_mime = allowed.get(extension_of(file_name))
    if expected_mime is None:
        raise _rejected(422, UPLOAD_TYPE_NOT_ALLOWED, "/fileName", "extension is not allowed")
    if mime_type not in allowed.values():
        raise _rejected(422, UPLOAD_TYPE_NOT_ALLOWED, "/mimeType", "MIME type is not allowed")
    if mime_type != expected_mime:
        raise _rejected(
            422, UPLOAD_TYPE_NOT_ALLOWED, "/mimeType", "MIME type does not match the extension"
        )
    size_bytes = int(body["sizeBytes"])
    limit = max_bytes_for(purpose)
    if size_bytes > limit:
        raise _rejected(422, UPLOAD_TOO_LARGE, "/sizeBytes", "file exceeds the size limit")
    sha256 = str(body["sha256"])
    upload_id = uuid.uuid4()
    ttl = timedelta(seconds=UPLOAD_GRANT_TTL_SECONDS)
    expires_at = now + ttl
    key = object_key_for(scope.tenant_id, scope.project_id, upload_id)
    uow.sources.insert_intent(
        UploadIntentRow(
            id=upload_id,
            tenant_id=scope.tenant_id,
            project_id=scope.project_id,
            created_by=scope.user_id,
            purpose=purpose,
            file_name=file_name,
            mime_type=mime_type,
            size_bytes=size_bytes,
            sha256=sha256,
            object_key=key,
            state=PENDING,
            expires_at=expires_at,
            created_at=now,
            finalized_at=None,
        )
    )
    record_audit(
        uow,
        scope_or_ids=scope,
        action=AUDIT_INTENT_CREATED,
        entity_id=upload_id,
        entity_revision=1,
        correlation_id=correlation_id,
    )
    url = store.presign_put(key, content_type=mime_type, sha256_hex=sha256, expires_in=ttl)
    return {
        "uploadId": str(upload_id),
        "uploadUrl": url,
        "method": "PUT",
        "expiresAt": _iso(expires_at),
        "requiredHeaders": {
            "Content-Type": mime_type,
            "x-amz-checksum-sha256": base64.b64encode(bytes.fromhex(sha256)).decode("ascii"),
        },
        "maxSizeBytes": limit,
    }


class UploadRejected(AppError):
    """A finalize refusal that must also end the intent: the caller runs ``fail_upload`` in a
    new transaction (the finalize transaction rolls back with any error)."""

    def __init__(self, error: AppError, upload_id: uuid.UUID, *, delete_object: bool) -> None:
        super().__init__(
            error.status,
            error.code,
            error.message,
            error.retryable,
            error.field_errors,
            error.details,
        )
        self.upload_id = upload_id
        self.delete_object = delete_object


def _conflict(code: str, details: dict[str, Any] | None = None) -> AppError:
    return AppError(409, code, code, False, details=details)


def finalize_upload(
    uow: UnitOfWork,
    store: ObjectStore,
    scope: ProjectScope,
    upload_id: uuid.UUID,
    body: Mapping[str, Any],
    correlation_id: uuid.UUID | str,
    now: datetime,
) -> dict[str, object]:
    """Verify the stored object, then create the asset, a ``QUARANTINED`` revision and a scan job.

    Call inside the caller's ``with uow:``; any exception rolls everything back. ``body`` is
    already schema-valid. Membership and ``member.write`` are re-decided under the project lock,
    then the intent row is locked while ``head`` runs so concurrent finalizes serialize.
    An expired intent or a size/checksum mismatch raises ``UploadRejected``: the intent is
    terminal and the caller must call ``fail_upload`` afterwards. A missing object leaves it
    ``PENDING``. Neither the object key nor any URL reaches the audit row or a log line.
    """
    if MEMBER_WRITE not in _lock_caller(uow, scope):
        raise AppError(403, FORBIDDEN, "capability denied", False)
    intent = uow.sources.lock_intent(scope.tenant_id, scope.project_id, upload_id)
    if intent is None or intent.created_by != scope.user_id:
        raise AppError(404, NOT_FOUND, "upload not found", False)
    if intent.state == FINALIZED:
        raise _conflict(UPLOAD_ALREADY_FINALIZED)
    if intent.state == FAILED:
        raise _conflict(UPLOAD_FAILED)
    if now >= intent.expires_at:
        raise UploadRejected(_conflict(UPLOAD_EXPIRED), upload_id, delete_object=False)
    try:
        stat = store.head(intent.object_key)
    except ObjectNotFound:
        raise _conflict(UPLOAD_OBJECT_MISSING) from None
    sha256 = str(body["sha256"])
    size_bytes = int(body["sizeBytes"])
    field: str | None = None
    if intent.size_bytes != stat.size_bytes or intent.size_bytes != size_bytes:
        field = "sizeBytes"
    elif intent.sha256 != stat.sha256_hex or intent.sha256 != sha256:
        field = "sha256"
    if field is not None:
        raise UploadRejected(
            _conflict(UPLOAD_CHECKSUM_MISMATCH, {"field": field}), upload_id, delete_object=True
        )
    asset_id = uuid.uuid4()
    revision_id = uuid.uuid4()
    uow.sources.insert_asset_with_revision(
        SourceAssetRow(
            id=asset_id,
            tenant_id=scope.tenant_id,
            project_id=scope.project_id,
            kind=ASSET_KIND,
            original_name=intent.file_name,
            created_by=scope.user_id,
            created_at=now,
            upload_id=upload_id,
        ),
        SourceRevisionRow(
            id=revision_id,
            tenant_id=scope.tenant_id,
            project_id=scope.project_id,
            asset_id=asset_id,
            number=1,
            sha256=intent.sha256,
            size_bytes=intent.size_bytes,
            object_key=intent.object_key,
            state=QUARANTINED,
            reject_reason=None,
            detected_type=None,
            page_manifest=None,
            revision=1,
            created_at=now,
            updated_at=now,
        ),
    )
    uow.sources.mark_intent(upload_id, FINALIZED, now)
    job_id = accept_job_in_uow(
        uow,
        scope.tenant_id,
        scope.project_id,
        scope.user_id,
        SCAN_JOB_SPEC,
        uuid.UUID(str(correlation_id)),
        {"sourceRevisionId": str(revision_id)},
    )
    record_audit(
        uow,
        scope_or_ids=scope,
        action=AUDIT_UPLOAD_FINALIZED,
        entity_id=revision_id,
        entity_revision=1,
        correlation_id=correlation_id,
    )
    return {
        "assetId": str(asset_id),
        "sourceRevisionId": str(revision_id),
        "sha256": intent.sha256,
        "state": QUARANTINED,
        "jobId": str(job_id),
    }


def fail_upload(
    uow: UnitOfWork, store: ObjectStore, scope: ProjectScope, rejected: UploadRejected
) -> None:
    """Mark a still-``PENDING`` intent ``FAILED`` in its own transaction, then (after the commit)
    delete the object when the rejection asks for it. A failed delete is logged by class name
    only; the expired-intent sweep removes what is left.
    """
    object_key: str | None = None
    with uow:
        intent = uow.sources.lock_intent(scope.tenant_id, scope.project_id, rejected.upload_id)
        if intent is not None and intent.state == "PENDING":
            uow.sources.mark_intent(rejected.upload_id, FAILED, None)
            object_key = intent.object_key
    if object_key is not None and rejected.delete_object:
        try:
            store.delete(object_key)
        except Exception as exc:
            log.warning("upload object delete failed: %s", type(exc).__name__)
