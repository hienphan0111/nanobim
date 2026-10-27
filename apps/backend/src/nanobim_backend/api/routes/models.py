"""Models: bind a document identity to a project."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from typing import Annotated

from fastapi import APIRouter, Depends, Query, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse

from nanobim_backend.api.authorization import require_project_capability
from nanobim_backend.api.errors import request_correlation_id
from nanobim_backend.api.idempotency import idempotency_key
from nanobim_backend.api.paging import PageParams, decode_page_cursor, page_params
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.errors import AppError
from nanobim_backend.app.idempotency import IdempotencyScope, StoredResponse, run_idempotent
from nanobim_backend.app.messages import CURSOR_INVALID, VALIDATION_FAILED
from nanobim_backend.app.models import (
    bind_model,
    build_model_filters,
    filter_hash,
    list_models,
    model_etag,
    to_public_model,
)
from nanobim_backend.domain.capabilities import PROJECT_MANAGE, PROJECT_READ
from nanobim_backend.domain.cursor import CursorBinding, encode_cursor

router = APIRouter(prefix="/v2")


def _list_page_params(limit: str = Query(default="50"), cursor: str | None = None) -> PageParams:
    """Shared paging parse, but this operation reports a bad ``limit`` as 422."""
    try:
        return page_params(limit, cursor)
    except AppError as error:
        raise AppError(422, VALIDATION_FAILED, error.message, False, error.field_errors) from None


def _after(position: tuple[str, ...]) -> tuple[datetime, uuid.UUID]:
    try:
        if len(position) != 2:
            raise ValueError(position)
        return datetime.fromisoformat(position[0]), uuid.UUID(position[1])
    except ValueError:
        raise AppError(422, CURSOR_INVALID, "cursor is invalid", False) from None


@router.get("/projects/{projectId}/models", operation_id="listModels")
def list_models_route(
    request: Request,
    scope: Annotated[
        ProjectScope, Depends(require_project_capability(PROJECT_READ, allow_archived=True))
    ],
    params: Annotated[PageParams, Depends(_list_page_params)],
    q: str | None = None,
    status: str | None = None,
    discipline: str | None = None,
) -> dict[str, object]:
    filters = build_model_filters(q, status, discipline)
    binding = CursorBinding(
        "listModels",
        str(scope.tenant_id),
        str(scope.user_id),
        str(scope.project_id),
        filter_hash(filters),
        None,
    )
    secret = request.app.state.settings.cursor_secret
    position = decode_page_cursor(secret, params, binding)
    after = None if position is None else _after(position)
    page = list_models(request.app.state.uow_factory(), scope, filters, after, params.limit)
    next_cursor = None
    if page.next_position is not None:
        created_at, model_id = page.next_position
        next_cursor = encode_cursor(secret, binding, (created_at.isoformat(), str(model_id)))
    return {"items": [to_public_model(r) for r in page.rows], "nextCursor": next_cursor}


@router.post("/projects/{projectId}/models", operation_id="bindModel", status_code=201)
async def bind_model_route(
    request: Request,
    scope: Annotated[ProjectScope, Depends(require_project_capability(PROJECT_MANAGE))],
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
        row = bind_model(uow, scope, body, now, correlation_id)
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
