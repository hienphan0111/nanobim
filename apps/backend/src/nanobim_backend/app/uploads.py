"""Upload use cases: ``createUploadIntent``."""

from __future__ import annotations

import base64
import uuid
from collections.abc import Callable, Mapping
from datetime import UTC, datetime, timedelta
from typing import Any

from nanobim_backend.app.audit import record_audit
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.issues import _lock_caller
from nanobim_backend.app.messages import (
    FORBIDDEN,
    UPLOAD_PURPOSE_UNSUPPORTED,
    UPLOAD_TOO_LARGE,
    UPLOAD_TYPE_NOT_ALLOWED,
)
from nanobim_backend.app.ports import ObjectStore, UnitOfWork, UploadIntentRow
from nanobim_backend.domain.capabilities import MEMBER_WRITE
from nanobim_backend.domain.uploads import (
    ALLOWED_TYPES,
    UPLOAD_GRANT_TTL_SECONDS,
    extension_of,
    object_key_for,
)

PENDING = "PENDING"
AUDIT_INTENT_CREATED = "upload.intent.created"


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
