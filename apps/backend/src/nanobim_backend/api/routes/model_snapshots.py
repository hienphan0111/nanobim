"""Model snapshots: ``createModelSnapshot`` and ``getModelSnapshot``."""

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
from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.idempotency import IdempotencyScope, StoredResponse, run_idempotent
from nanobim_backend.app.messages import NOT_FOUND, VALIDATION_FAILED
from nanobim_backend.app.model_snapshots import (
    complete_model_snapshot,
    create_model_snapshot,
    get_model_snapshot,
    put_model_snapshot_page,
    to_public_model_snapshot,
)
from nanobim_backend.domain.capabilities import MODEL_READ

MAX_PAGE_INDEX = 999

router = APIRouter(prefix="/v2")


@router.get("/projects/{projectId}/model-snapshots/{snapshotId}", operation_id="getModelSnapshot")
def get_model_snapshot_route(
    snapshotId: str,
    request: Request,
    scope: Annotated[ProjectScope, Depends(require_project_capability(MODEL_READ))],
) -> dict[str, object]:
    try:
        parsed = uuid.UUID(snapshotId)
    except ValueError:
        raise AppError(404, NOT_FOUND, "model snapshot not found", False) from None
    row, received = get_model_snapshot(
        request.app.state.uow_factory(), scope.tenant_id, scope.project_id, parsed
    )
    return to_public_model_snapshot(row, received)


@router.post(
    "/projects/{projectId}/model-snapshots", operation_id="createModelSnapshot", status_code=201
)
async def create_model_snapshot_route(
    request: Request,
    scope: Annotated[ProjectScope, Depends(require_project_capability(MODEL_READ))],
    key: Annotated[uuid.UUID, Depends(idempotency_key)],
) -> JSONResponse:
    try:
        body = await request.json()
    except ValueError:
        body = None
    registry = request.app.state.contracts
    schema = registry.operation("createModelSnapshot").request_schema
    if schema is None:
        raise AssertionError("createModelSnapshot has no request schema")
    errors = registry.validate(schema, body)
    if errors:
        raise AppError(422, VALIDATION_FAILED, "invalid request body", False, tuple(errors))
    correlation_id = request_correlation_id(request)
    uow = request.app.state.uow_factory()

    def execute() -> StoredResponse:
        row = create_model_snapshot(uow, scope, body, correlation_id)
        return StoredResponse(201, to_public_model_snapshot(row), {})

    stored = await run_in_threadpool(
        run_idempotent,
        uow,
        IdempotencyScope(
            str(scope.tenant_id),
            str(scope.user_id),
            "createModelSnapshot",
            {"projectId": str(scope.project_id)},
        ),
        key,
        body,
        execute,
    )
    return JSONResponse(stored.body, status_code=stored.status_code, headers=dict(stored.headers))


def _snapshot_id(raw: str) -> uuid.UUID:
    try:
        return uuid.UUID(raw)
    except ValueError:
        raise AppError(404, NOT_FOUND, "model snapshot not found", False) from None


@router.put(
    "/projects/{projectId}/model-snapshots/{snapshotId}/pages/{pageIndex}",
    operation_id="putModelSnapshotPage",
)
async def put_model_snapshot_page_route(
    snapshotId: str,
    pageIndex: str,
    request: Request,
    scope: Annotated[ProjectScope, Depends(require_project_capability(MODEL_READ))],
) -> dict[str, object]:
    parsed = _snapshot_id(snapshotId)
    try:
        index = int(pageIndex) if pageIndex.isascii() and pageIndex.isdigit() else -1
    except ValueError:
        # Python limits decimal conversion length; oversized paths are validation errors too.
        index = -1
    if not 0 <= index <= MAX_PAGE_INDEX:
        raise AppError(
            422,
            VALIDATION_FAILED,
            "invalid pageIndex",
            False,
            (FieldError("/path/pageIndex", "invalid", "pageIndex must be 0..999"),),
        )
    try:
        body = await request.json()
    except ValueError:
        body = None
    registry = request.app.state.contracts
    schema = registry.operation("putModelSnapshotPage").request_schema
    if schema is None:
        raise AssertionError("putModelSnapshotPage has no request schema")
    errors = registry.validate(schema, body)
    if errors:
        raise AppError(422, VALIDATION_FAILED, "invalid request body", False, tuple(errors))
    uow = request.app.state.uow_factory()

    def run() -> dict[str, object]:
        with uow:
            row, received = put_model_snapshot_page(uow, scope, parsed, index, body["elements"])
        return to_public_model_snapshot(row, received)

    return await run_in_threadpool(run)


@router.post(
    "/projects/{projectId}/model-snapshots/{snapshotId}/complete",
    operation_id="completeModelSnapshot",
)
async def complete_model_snapshot_route(
    snapshotId: str,
    request: Request,
    scope: Annotated[ProjectScope, Depends(require_project_capability(MODEL_READ))],
    key: Annotated[uuid.UUID, Depends(idempotency_key)],
) -> JSONResponse:
    parsed = _snapshot_id(snapshotId)
    if await request.body():
        raise AppError(
            422,
            VALIDATION_FAILED,
            "request body must be empty",
            False,
            (FieldError("/body", "invalid", "request body must be empty"),),
        )
    correlation_id = request_correlation_id(request)
    uow = request.app.state.uow_factory()

    def execute() -> StoredResponse:
        row, received = complete_model_snapshot(uow, scope, parsed, correlation_id)
        return StoredResponse(200, to_public_model_snapshot(row, received), {})

    stored = await run_in_threadpool(
        run_idempotent,
        uow,
        IdempotencyScope(
            str(scope.tenant_id),
            str(scope.user_id),
            "completeModelSnapshot",
            {"projectId": str(scope.project_id), "snapshotId": str(parsed)},
        ),
        key,
        None,
        execute,
    )
    return JSONResponse(stored.body, status_code=stored.status_code, headers=dict(stored.headers))
