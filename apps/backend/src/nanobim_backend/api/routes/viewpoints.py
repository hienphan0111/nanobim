"""Viewpoints: ``createViewpoint`` and ``getViewpoint``."""

from __future__ import annotations

import uuid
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
from nanobim_backend.app.messages import NOT_FOUND, VALIDATION_FAILED
from nanobim_backend.app.viewpoints import create_viewpoint, get_viewpoint, to_public_viewpoint
from nanobim_backend.domain.capabilities import ISSUE_MANAGE, PROJECT_READ

router = APIRouter(prefix="/v2")


@router.get("/projects/{projectId}/viewpoints/{viewpointId}", operation_id="getViewpoint")
def get_viewpoint_route(
    viewpointId: str,
    request: Request,
    scope: Annotated[
        ProjectScope, Depends(require_project_capability(PROJECT_READ, allow_archived=True))
    ],
) -> dict[str, object]:
    try:
        parsed = uuid.UUID(viewpointId)
    except ValueError:
        raise AppError(404, NOT_FOUND, "viewpoint not found", False) from None
    row = get_viewpoint(request.app.state.uow_factory(), scope.tenant_id, scope.project_id, parsed)
    return to_public_viewpoint(row)


@router.post("/projects/{projectId}/viewpoints", operation_id="createViewpoint", status_code=201)
async def create_viewpoint_route(
    request: Request,
    scope: Annotated[ProjectScope, Depends(require_project_capability(ISSUE_MANAGE))],
    key: Annotated[uuid.UUID, Depends(idempotency_key)],
) -> JSONResponse:
    try:
        body = await request.json()
    except ValueError:
        body = None
    registry = request.app.state.contracts
    schema = registry.operation("createViewpoint").request_schema
    if schema is None:
        raise AssertionError("createViewpoint has no request schema")
    errors = registry.validate(schema, body)
    if errors:
        raise AppError(422, VALIDATION_FAILED, "invalid request body", False, tuple(errors))
    correlation_id = request_correlation_id(request)
    uow = request.app.state.uow_factory()

    def execute() -> StoredResponse:
        row = create_viewpoint(uow, scope, body, correlation_id)
        return StoredResponse(201, to_public_viewpoint(row), {})

    stored = await run_in_threadpool(
        run_idempotent,
        uow,
        IdempotencyScope(
            str(scope.tenant_id),
            str(scope.user_id),
            "createViewpoint",
            {"projectId": str(scope.project_id)},
        ),
        key,
        body,
        execute,
    )
    return JSONResponse(stored.body, status_code=stored.status_code, headers=dict(stored.headers))
