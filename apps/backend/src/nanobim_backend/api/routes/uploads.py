"""Upload grants: ``createUploadIntent``."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from typing import Annotated

from fastapi import APIRouter, Depends, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse

from nanobim_backend.api.authorization import require_project_capability
from nanobim_backend.api.errors import request_correlation_id
from nanobim_backend.api.idempotency import idempotency_key
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.errors import AppError
from nanobim_backend.app.idempotency import IdempotencyScope, StoredResponse, run_idempotent
from nanobim_backend.app.messages import DEPENDENCY_UNAVAILABLE, VALIDATION_FAILED
from nanobim_backend.app.uploads import create_upload_intent
from nanobim_backend.domain.capabilities import MEMBER_WRITE

router = APIRouter(prefix="/v2")


@router.post("/projects/{projectId}/uploads", operation_id="createUploadIntent", status_code=201)
async def create_upload_intent_route(
    request: Request,
    scope: Annotated[ProjectScope, Depends(require_project_capability(MEMBER_WRITE))],
    key: Annotated[uuid.UUID, Depends(idempotency_key)],
) -> JSONResponse:
    try:
        body = await request.json()
    except ValueError:
        body = None
    registry = request.app.state.contracts
    schema = registry.operation("createUploadIntent").request_schema
    if schema is None:
        raise AssertionError("createUploadIntent has no request schema")
    errors = registry.validate(schema, body)
    if errors:
        raise AppError(400, VALIDATION_FAILED, "invalid request body", False, tuple(errors))
    state = request.app.state
    store = state.object_store
    if store is None:
        raise AppError(503, DEPENDENCY_UNAVAILABLE, "object store is not configured", True)
    clock = getattr(state, "clock", None)
    now = datetime.now(UTC) if clock is None else clock()
    correlation_id = request_correlation_id(request)
    uow = state.uow_factory()

    def execute() -> StoredResponse:
        grant = create_upload_intent(
            uow,
            store,
            scope,
            body,
            correlation_id,
            now,
            max_bytes_for=state.settings.max_bytes_for,
        )
        return StoredResponse(201, grant, {})

    stored = await run_in_threadpool(
        run_idempotent,
        uow,
        IdempotencyScope(
            str(scope.tenant_id),
            str(scope.user_id),
            "createUploadIntent",
            {"projectId": str(scope.project_id)},
        ),
        key,
        body,
        execute,
    )
    return JSONResponse(stored.body, status_code=stored.status_code, headers=dict(stored.headers))
