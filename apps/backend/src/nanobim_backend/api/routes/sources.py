"""``getSourceDownload``: a 5-minute presigned GET for a READY source revision."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from typing import Annotated

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool

from nanobim_backend.api.authorization import require_project_capability
from nanobim_backend.api.cache import no_store_headers
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.messages import DEPENDENCY_UNAVAILABLE, VALIDATION_FAILED
from nanobim_backend.app.sources import get_source_download
from nanobim_backend.domain.capabilities import PROJECT_READ

router = APIRouter(prefix="/v2")


def _revision_id(raw: str) -> uuid.UUID:
    try:
        parsed = uuid.UUID(raw)
        if str(parsed) != raw.lower():
            raise ValueError(raw)
        return parsed
    except ValueError:
        message = "invalid uuid"
        raise AppError(
            400,
            VALIDATION_FAILED,
            message,
            False,
            (FieldError("/revisionId", "format", message),),
        ) from None


@router.get(
    "/projects/{projectId}/source-revisions/{revisionId}/download",
    operation_id="getSourceDownload",
)
async def get_source_download_route(
    revisionId: str,
    request: Request,
    scope: Annotated[ProjectScope, Depends(require_project_capability(PROJECT_READ))],
) -> JSONResponse:
    revision_id = _revision_id(revisionId)
    store = request.app.state.object_store
    if store is None:
        raise AppError(503, DEPENDENCY_UNAVAILABLE, "object store is not configured", True)
    clock = getattr(request.app.state, "clock", None)
    now: datetime = datetime.now(UTC) if clock is None else clock()
    grant = await run_in_threadpool(
        get_source_download, request.app.state.uow_factory(), store, scope, revision_id, now
    )
    return JSONResponse(grant, headers=no_store_headers())
