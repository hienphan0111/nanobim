"""Models: bind a document identity to a project."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from typing import Annotated

from fastapi import APIRouter, Depends, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse

from nanobim_backend.api.auth import current_principal
from nanobim_backend.api.authorization import require_project_capability
from nanobim_backend.api.errors import request_correlation_id
from nanobim_backend.api.idempotency import idempotency_key
from nanobim_backend.app.auth import Principal
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.errors import AppError
from nanobim_backend.app.idempotency import IdempotencyScope, StoredResponse, run_idempotent
from nanobim_backend.app.identity import resolve_caller
from nanobim_backend.app.messages import VALIDATION_FAILED
from nanobim_backend.app.models import bind_model, model_etag, to_public_model
from nanobim_backend.domain.capabilities import PROJECT_MANAGE

router = APIRouter(prefix="/v2")


@router.post("/projects/{projectId}/models", operation_id="bindModel", status_code=201)
async def bind_model_route(
    request: Request,
    scope: Annotated[ProjectScope, Depends(require_project_capability(PROJECT_MANAGE))],
    principal: Annotated[Principal, Depends(current_principal)],
    key: Annotated[uuid.UUID, Depends(idempotency_key)],
) -> JSONResponse:
    try:
        body = await request.json()
    except ValueError:
        body = None
    registry = request.app.state.contracts
    schema = registry.operation("bindModel").request_schema
    if schema is None:
        raise AssertionError("bindModel has no request schema")
    errors = registry.validate(schema, body)
    if errors:
        raise AppError(400, VALIDATION_FAILED, "invalid request body", False, tuple(errors))
    state = request.app.state
    clock = getattr(state, "clock", None)
    now: datetime = datetime.now(UTC) if clock is None else clock()
    correlation_id = request_correlation_id(request)
    uow = state.uow_factory()

    def execute() -> StoredResponse:
        caller = resolve_caller(uow, principal)
        row = bind_model(uow, scope, caller, body, now, correlation_id)
        return StoredResponse(201, to_public_model(row), {"ETag": model_etag(row)})

    stored = await run_in_threadpool(
        run_idempotent,
        uow,
        IdempotencyScope(
            str(scope.tenant_id),
            str(scope.user_id),
            "bindModel",
            {"projectId": str(scope.project_id)},
        ),
        key,
        body,
        execute,
    )
    return JSONResponse(stored.body, status_code=stored.status_code, headers=dict(stored.headers))
