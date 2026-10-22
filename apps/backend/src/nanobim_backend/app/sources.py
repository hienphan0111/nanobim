"""Source revision reads: the short-lived download grant for a READY revision."""

from __future__ import annotations

import uuid
from datetime import datetime, timedelta

from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.errors import AppError
from nanobim_backend.app.messages import NOT_FOUND, SOURCE_NOT_READY
from nanobim_backend.app.ports import ObjectStore, UnitOfWork

READY = "READY"
DOWNLOAD_TTL = timedelta(minutes=5)


def get_source_download(
    uow: UnitOfWork,
    store: ObjectStore,
    scope: ProjectScope,
    revision_id: uuid.UUID,
    now: datetime,
) -> dict[str, str]:
    """Presigned GET for a READY revision of the caller's project; nothing is readable before
    READY. The URL is a bearer credential: it is never logged."""
    with uow:
        row = uow.sources.get_source_revision(scope.tenant_id, scope.project_id, revision_id)
    if row is None:
        raise AppError(404, NOT_FOUND, "source revision not found", False)
    if row.state != READY:
        raise AppError(
            409,
            SOURCE_NOT_READY,
            "source revision is not ready",
            False,
            details={"state": row.state},
        )
    url = store.presign_get(row.object_key, expires_in=DOWNLOAD_TTL)
    return {
        "sourceRevisionId": str(row.id),
        "downloadUrl": url,
        "expiresAt": (now + DOWNLOAD_TTL).isoformat(),
        "sha256": row.sha256,
    }
