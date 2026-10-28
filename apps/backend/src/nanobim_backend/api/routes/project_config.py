"""Project config versions: ``getConfigVersion`` and ``publishProjectConfig``."""

from __future__ import annotations

import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse

from nanobim_backend.api.authorization import require_project_capability
from nanobim_backend.api.conditional import require_if_match
from nanobim_backend.api.errors import request_correlation_id
from nanobim_backend.api.idempotency import idempotency_key
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.errors import AppError
from nanobim_backend.app.idempotency import IdempotencyScope, StoredResponse, run_idempotent
from nanobim_backend.app.messages import VALIDATION_FAILED
from nanobim_backend.app.project_config import (
    config_etag,
    get_config_version,
    publish_project_config,
    to_public_config,
)
from nanobim_backend.domain.capabilities import PROJECT_READ

router = APIRouter(prefix="/v2")

# The route only hides scope (404); ``project.manage`` and the archive state are decided from the
# locked state inside the use case.
_READ_ARCHIVED = require_project_capability(PROJECT_READ, allow_archived=True)


@router.get("/projects/{projectId}/config-versions/current", operation_id="getConfigVersion")
def get_config_version_route(
    request: Request,
    response: Response,
    scope: Annotated[ProjectScope, Depends(_READ_ARCHIVED)],
) -> dict[str, object]:
    row = get_config_version(request.app.state.uow_factory(), scope)
    response.headers["ETag"] = config_etag(row)
    return to_public_config(row)


@router.post(
    "/projects/{projectId}/config-versions", operation_id="publishProjectConfig", status_code=201
)
async def publish_project_config_route(
    request: Request,
    scope: Annotated[ProjectScope, Depends(_READ_ARCHIVED)],
    key: Annotated[uuid.UUID, Depends(idempotency_key)],
    if_match: Annotated[str, Depends(require_if_match())],
) -> JSONResponse:
    try:
        body = await request.json()
    except ValueError:
        body = None
    registry = request.app.state.contracts
    schema = registry.operation("publishProjectConfig").request_schema
    if schema is None:
        raise AssertionError("publishProjectConfig has no request schema")
    errors = registry.validate(schema, body)
    if errors:
        raise AppError(400, VALIDATION_FAILED, "invalid request body", False, tuple(errors))
    correlation_id = request_correlation_id(request)
    uow = request.app.state.uow_factory()

    def execute() -> StoredResponse:
        row = publish_project_config(uow, scope, if_match, body, correlation_id)
        return StoredResponse(201, to_public_config(row), {"ETag": config_etag(row)})

    stored = await run_in_threadpool(
        run_idempotent,
        uow,
        IdempotencyScope(
            str(scope.tenant_id),
            str(scope.user_id),
            "publishProjectConfig",
            {"projectId": str(scope.project_id)},
        ),
        key,
        body,
        execute,
    )
    return JSONResponse(stored.body, status_code=stored.status_code, headers=dict(stored.headers))
