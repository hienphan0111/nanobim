"""Server check runs: ``startCheck``."""

from __future__ import annotations

import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse

from nanobim_backend.api.authorization import require_project_capability
from nanobim_backend.api.errors import request_correlation_id
from nanobim_backend.api.idempotency import idempotency_key
from nanobim_backend.api.routes.jobs import job_location
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.checks import start_check
from nanobim_backend.app.errors import AppError
from nanobim_backend.app.idempotency import IdempotencyScope, StoredResponse, run_idempotent
from nanobim_backend.app.jobs import to_public_job
from nanobim_backend.app.messages import VALIDATION_FAILED
from nanobim_backend.domain.capabilities import MODEL_READ

router = APIRouter(prefix="/v2")


@router.post("/projects/{projectId}/checks", operation_id="startCheck", status_code=202)
async def start_check_route(
    request: Request,
    scope: Annotated[ProjectScope, Depends(require_project_capability(MODEL_READ))],
    key: Annotated[uuid.UUID, Depends(idempotency_key)],
) -> JSONResponse:
    try:
        body = await request.json()
    except ValueError:
        body = None
    registry = request.app.state.contracts
    schema = registry.operation("startCheck").request_schema
    if schema is None:
        raise AssertionError("startCheck has no request schema")
    errors = registry.validate(schema, body)
    if errors:
        raise AppError(422, VALIDATION_FAILED, "invalid request body", False, tuple(errors))
    correlation_id = request_correlation_id(request)
    uow = request.app.state.uow_factory()

    def execute() -> StoredResponse:
        job_id = start_check(uow, scope, body, correlation_id)
        row = uow.jobs.get_job(scope.tenant_id, scope.project_id, job_id)
        if row is None:
            raise AssertionError("accepted job is not readable in its own transaction")
        return StoredResponse(
            202, to_public_job(row), {"Location": job_location(scope.project_id, job_id)}
        )

    stored = await run_in_threadpool(
        run_idempotent,
        uow,
        IdempotencyScope(
            str(scope.tenant_id),
            str(scope.user_id),
            "startCheck",
            {"projectId": str(scope.project_id)},
        ),
        key,
        body,
        execute,
    )
    return JSONResponse(stored.body, status_code=stored.status_code, headers=dict(stored.headers))
