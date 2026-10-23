"""References: ``listReferences`` and ``createReference``."""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Annotated

from fastapi import APIRouter, Depends, Request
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
from nanobim_backend.app.references import (
    build_reference_filters,
    create_reference,
    filter_hash,
    list_references,
    to_public_reference,
)
from nanobim_backend.domain.capabilities import MEMBER_WRITE, PROJECT_READ
from nanobim_backend.domain.cursor import CursorBinding, encode_cursor

router = APIRouter(prefix="/v2")


def _after(position: tuple[str, ...]) -> tuple[datetime, uuid.UUID]:
    try:
        if len(position) != 2:
            raise ValueError(position)
        return datetime.fromisoformat(position[0]), uuid.UUID(position[1])
    except ValueError:
        raise AppError(422, CURSOR_INVALID, "cursor is invalid", False) from None


@router.get("/projects/{projectId}/references", operation_id="listReferences")
def list_references_route(
    request: Request,
    scope: Annotated[
        ProjectScope, Depends(require_project_capability(PROJECT_READ, allow_archived=True))
    ],
    params: Annotated[PageParams, Depends(page_params)],
    q: str | None = None,
    status: str | None = None,
    discipline: str | None = None,
) -> dict[str, object]:
    filters = build_reference_filters(q, status, discipline)
    binding = CursorBinding(
        "listReferences",
        str(scope.tenant_id),
        str(scope.user_id),
        str(scope.project_id),
        filter_hash(filters),
        None,
    )
    secret = request.app.state.settings.cursor_secret
    position = decode_page_cursor(secret, params, binding)
    after = None if position is None else _after(position)
    page = list_references(
        request.app.state.uow_factory(),
        scope.tenant_id,
        scope.project_id,
        filters,
        after,
        params.limit,
    )
    next_cursor = None
    if page.next_position is not None:
        created_at, reference_id = page.next_position
        next_cursor = encode_cursor(secret, binding, (created_at.isoformat(), str(reference_id)))
    return {"items": [to_public_reference(r) for r in page.rows], "nextCursor": next_cursor}


@router.post("/projects/{projectId}/references", operation_id="createReference", status_code=201)
async def create_reference_route(
    request: Request,
    scope: Annotated[ProjectScope, Depends(require_project_capability(MEMBER_WRITE))],
    key: Annotated[uuid.UUID, Depends(idempotency_key)],
) -> JSONResponse:
    try:
        body = await request.json()
    except ValueError:
        body = None
    registry = request.app.state.contracts
    schema = registry.operation("createReference").request_schema
    if schema is None:
        raise AssertionError("createReference has no request schema")
    errors = registry.validate(schema, body)
    if errors:
        raise AppError(400, VALIDATION_FAILED, "invalid request body", False, tuple(errors))
    correlation_id = request_correlation_id(request)
    uow = request.app.state.uow_factory()

    def execute() -> StoredResponse:
        public = to_public_reference(create_reference(uow, scope, body, correlation_id))
        return StoredResponse(201, public, {"ETag": str(public["etag"])})

    stored = await run_in_threadpool(
        run_idempotent,
        uow,
        IdempotencyScope(
            str(scope.tenant_id),
            str(scope.user_id),
            "createReference",
            {"projectId": str(scope.project_id)},
        ),
        key,
        body,
        execute,
    )
    return JSONResponse(stored.body, status_code=stored.status_code, headers=dict(stored.headers))
