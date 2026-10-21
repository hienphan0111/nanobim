"""Project members: ``listMembers`` and ``manageMembers``."""

from __future__ import annotations

import hashlib
import json
import uuid
from datetime import datetime
from typing import Annotated

from fastapi import APIRouter, Depends, Request, Response
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool

from nanobim_backend.api.auth import current_principal
from nanobim_backend.api.authorization import require_project_capability
from nanobim_backend.api.conditional import require_if_match
from nanobim_backend.api.errors import request_correlation_id
from nanobim_backend.api.idempotency import idempotency_key
from nanobim_backend.api.paging import PageParams, decode_page_cursor, page_params
from nanobim_backend.app.auth import Principal
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.errors import AppError
from nanobim_backend.app.idempotency import IdempotencyScope, StoredResponse, run_idempotent
from nanobim_backend.app.members import manage_members, to_public_membership
from nanobim_backend.app.messages import CURSOR_INVALID, VALIDATION_FAILED
from nanobim_backend.domain.capabilities import PROJECT_MANAGE, PROJECT_READ
from nanobim_backend.domain.cursor import CursorBinding, encode_cursor
from nanobim_backend.domain.etag import make_etag

router = APIRouter(prefix="/v2")

_OPERATION = "listMembers"


def _position(parts: tuple[str, ...]) -> tuple[datetime, uuid.UUID]:
    try:
        if len(parts) != 2:
            raise ValueError(parts)
        return datetime.fromisoformat(parts[0]), uuid.UUID(parts[1])
    except ValueError:
        raise AppError(422, CURSOR_INVALID, "cursor is invalid", False) from None


@router.get("/projects/{projectId}/members", operation_id="listMembers")
def list_members(
    request: Request,
    response: Response,
    principal: Annotated[Principal, Depends(current_principal)],
    scope: Annotated[
        ProjectScope, Depends(require_project_capability(PROJECT_READ, allow_archived=True))
    ],
    page: Annotated[PageParams, Depends(page_params)],
) -> dict[str, object]:
    secret = request.app.state.settings.cursor_secret
    uow = request.app.state.uow_factory()
    with uow:
        revision = uow.members.members_revision(scope.project_id)
        binding = CursorBinding(
            _OPERATION,
            str(scope.tenant_id),
            str(scope.user_id),
            str(scope.project_id),
            hashlib.sha256(json.dumps({}).encode()).hexdigest(),
            str(revision),
        )
        parts = decode_page_cursor(secret, page, binding)
        after = None if parts is None else _position(parts)
        rows = uow.members.list(scope.tenant_id, scope.project_id, after, page.limit + 1)
    more = len(rows) > page.limit
    rows = rows[: page.limit]
    next_cursor = (
        encode_cursor(secret, binding, (rows[-1].created_at.isoformat(), str(rows[-1].user_id)))
        if more
        else None
    )
    response.headers["ETag"] = make_etag("project-members", str(scope.project_id), revision)
    return {
        "items": [to_public_membership(r) for r in rows],
        "nextCursor": next_cursor,
        "snapshotToken": str(revision),
    }


@router.patch("/projects/{projectId}/members", operation_id="manageMembers")
async def manage_members_route(
    request: Request,
    scope: Annotated[ProjectScope, Depends(require_project_capability(PROJECT_MANAGE))],
    key: Annotated[uuid.UUID, Depends(idempotency_key)],
    if_match: Annotated[str, Depends(require_if_match())],
) -> JSONResponse:
    try:
        body = await request.json()
    except ValueError:
        body = None
    registry = request.app.state.contracts
    schema = registry.operation("manageMembers").request_schema
    if schema is None:
        raise AssertionError("manageMembers has no request schema")
    errors = registry.validate(schema, body)
    if errors:
        raise AppError(400, VALIDATION_FAILED, "invalid request body", False, tuple(errors))
    correlation_id = request_correlation_id(request)
    uow = request.app.state.uow_factory()

    def execute() -> StoredResponse:
        revision, touched = manage_members(uow, scope, if_match, body["changes"], correlation_id)
        return StoredResponse(
            200,
            {"revision": revision, "members": [to_public_membership(m) for m in touched]},
            {"ETag": make_etag("project-members", str(scope.project_id), revision)},
        )

    stored = await run_in_threadpool(
        run_idempotent,
        uow,
        IdempotencyScope(
            str(scope.tenant_id),
            str(scope.user_id),
            "manageMembers",
            {"projectId": str(scope.project_id)},
        ),
        key,
        body,
        execute,
    )
    return JSONResponse(stored.body, status_code=stored.status_code, headers=dict(stored.headers))
