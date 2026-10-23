"""Project catalog, read and mutations: list, get, create, update and archive."""

from __future__ import annotations

import uuid
from collections.abc import Callable
from datetime import datetime
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Request, Response
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool

from nanobim_backend.api.auth import current_principal
from nanobim_backend.api.authorization import (
    OrgScope,
    require_org_capability,
    require_project_capability,
)
from nanobim_backend.api.conditional import require_if_match
from nanobim_backend.api.errors import request_correlation_id
from nanobim_backend.api.idempotency import idempotency_key
from nanobim_backend.api.paging import PageParams, decode_page_cursor, page_params
from nanobim_backend.app.auth import Principal
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.idempotency import IdempotencyScope, StoredResponse, run_idempotent
from nanobim_backend.app.identity import resolve_caller
from nanobim_backend.app.messages import CURSOR_INVALID, VALIDATION_FAILED
from nanobim_backend.app.ports import ProjectRow, UnitOfWork
from nanobim_backend.app.projects import (
    Caller,
    archive_project,
    build_filters,
    clone_project,
    create_project,
    filter_hash,
    get_project,
    list_member_projects,
    to_public_project,
    update_project,
)
from nanobim_backend.domain.capabilities import ORG_ADMIN, PROJECT_MANAGE, PROJECT_READ
from nanobim_backend.domain.cursor import CursorBinding, encode_cursor
from nanobim_backend.domain.etag import make_etag

router = APIRouter(prefix="/v2")

MAX_QUERY_LENGTH = 200
_BOOLEANS = ("true", "false")


def _bad_query(path: str, code: str, message: str) -> AppError:
    return AppError(400, VALIDATION_FAILED, message, False, (FieldError(path, code, message),))


@router.get("/projects", operation_id="listProjects")
def list_projects(
    request: Request,
    response: Response,
    principal: Annotated[Principal, Depends(current_principal)],
    params: Annotated[PageParams, Depends(page_params)],
    q: str | None = None,
    status: str | None = None,
    discipline: str | None = None,
    phase: str | None = None,
    memberOnly: str | None = None,
) -> dict[str, object]:
    if q is not None and len(q) > MAX_QUERY_LENGTH:
        raise _bad_query("/query/q", "maxLength", "q must be at most 200 characters")
    if memberOnly is not None and memberOnly not in _BOOLEANS:
        raise _bad_query("/query/memberOnly", "type", "memberOnly must be true or false")
    # memberOnly true/false both mean member projects: the caller never sees any other.
    filters = build_filters(q, status, discipline, phase)
    uow = request.app.state.uow_factory()
    with uow:
        user = resolve_caller(uow, principal)
    binding = CursorBinding(
        "listProjects",
        str(user.tenant_id),
        str(user.user_id),
        str(user.user_id),
        filter_hash(filters),
        None,
    )
    secret = request.app.state.settings.cursor_secret
    position = decode_page_cursor(secret, params, binding)
    after = None if position is None else _after(position)
    page = list_member_projects(uow, user.tenant_id, user.user_id, filters, after, params.limit)
    revision = max((r.revision for r in page.rows), default=0)
    response.headers["ETag"] = make_etag("project-list", str(user.user_id), revision)
    next_cursor = None
    if page.next_position is not None:
        created_at, project_id = page.next_position
        next_cursor = encode_cursor(secret, binding, (created_at.isoformat(), str(project_id)))
    return {"items": [to_public_project(r) for r in page.rows], "nextCursor": next_cursor}


def _after(position: tuple[str, ...]) -> tuple[datetime, uuid.UUID]:
    try:
        if len(position) != 2:
            raise ValueError(position)
        return datetime.fromisoformat(position[0]), uuid.UUID(position[1])
    except ValueError:
        raise AppError(422, CURSOR_INVALID, "cursor is invalid", False) from None


@router.get("/projects/{projectId}", operation_id="getProject")
def read_project(
    request: Request,
    response: Response,
    scope: Annotated[
        ProjectScope, Depends(require_project_capability(PROJECT_READ, allow_archived=True))
    ],
) -> dict[str, str | int | bool]:
    row = get_project(request.app.state.uow_factory(), scope.tenant_id, scope.project_id)
    response.headers["ETag"] = make_etag("project", str(scope.project_id), row.revision)
    return to_public_project(row)


@router.post("/projects", operation_id="createProject", status_code=201)
async def create_project_route(
    request: Request,
    org: Annotated[OrgScope, Depends(require_org_capability(ORG_ADMIN))],
    key: Annotated[uuid.UUID, Depends(idempotency_key)],
) -> JSONResponse:
    body = await _validated_body(request, "createProject")
    correlation_id = request_correlation_id(request)
    uow = request.app.state.uow_factory()

    def execute() -> StoredResponse:
        row = create_project(uow, Caller(org.tenant_id, org.user_id), body, correlation_id)
        return StoredResponse(
            201,
            to_public_project(row),
            {"ETag": make_etag("project", str(row.id), row.revision)},
        )

    stored = await run_in_threadpool(
        run_idempotent,
        uow,
        IdempotencyScope(str(org.tenant_id), str(org.user_id), "createProject"),
        key,
        body,
        execute,
    )
    return JSONResponse(stored.body, status_code=stored.status_code, headers=dict(stored.headers))


async def _validated_body(request: Request, operation_id: str) -> Any:
    try:
        body = await request.json()
    except ValueError:
        body = None
    registry = request.app.state.contracts
    schema = registry.operation(operation_id).request_schema
    if schema is None:
        raise AssertionError(f"{operation_id} has no request schema")
    errors = registry.validate(schema, body)
    if errors:
        raise AppError(400, VALIDATION_FAILED, "invalid request body", False, tuple(errors))
    return body


async def _mutate_project(
    request: Request,
    scope: ProjectScope,
    key: uuid.UUID,
    operation_id: str,
    body: Any,
    apply: Callable[[UnitOfWork], ProjectRow],
) -> JSONResponse:
    uow = request.app.state.uow_factory()

    def execute() -> StoredResponse:
        row = apply(uow)
        return StoredResponse(
            200,
            to_public_project(row),
            {"ETag": make_etag("project", str(row.id), row.revision)},
        )

    stored = await run_in_threadpool(
        run_idempotent,
        uow,
        IdempotencyScope(
            str(scope.tenant_id),
            str(scope.user_id),
            operation_id,
            {"projectId": str(scope.project_id)},
        ),
        key,
        body,
        execute,
    )
    return JSONResponse(stored.body, status_code=stored.status_code, headers=dict(stored.headers))


@router.patch("/projects/{projectId}", operation_id="updateProject")
async def update_project_route(
    request: Request,
    scope: Annotated[ProjectScope, Depends(require_project_capability(PROJECT_MANAGE))],
    key: Annotated[uuid.UUID, Depends(idempotency_key)],
    if_match: Annotated[str, Depends(require_if_match())],
) -> JSONResponse:
    body = await _validated_body(request, "updateProject")
    correlation_id = request_correlation_id(request)
    return await _mutate_project(
        request,
        scope,
        key,
        "updateProject",
        body,
        lambda uow: update_project(uow, scope, if_match, body, correlation_id),
    )


@router.post("/projects/{projectId}/archive", operation_id="archiveProject")
async def archive_project_route(
    request: Request,
    scope: Annotated[ProjectScope, Depends(require_project_capability(PROJECT_MANAGE))],
    key: Annotated[uuid.UUID, Depends(idempotency_key)],
    if_match: Annotated[str, Depends(require_if_match())],
) -> JSONResponse:
    body = await _validated_body(request, "archiveProject")
    correlation_id = request_correlation_id(request)
    return await _mutate_project(
        request,
        scope,
        key,
        "archiveProject",
        body,
        lambda uow: archive_project(uow, scope, if_match, str(body["reason"]), correlation_id),
    )


@router.post("/projects/{projectId}/clone", operation_id="cloneProject", status_code=201)
async def clone_project_route(
    request: Request,
    org: Annotated[OrgScope, Depends(require_org_capability(ORG_ADMIN))],
    scope: Annotated[
        ProjectScope, Depends(require_project_capability(PROJECT_MANAGE, allow_archived=True))
    ],
    key: Annotated[uuid.UUID, Depends(idempotency_key)],
    if_match: Annotated[str, Depends(require_if_match())],
) -> JSONResponse:
    body = await _validated_body(request, "cloneProject")
    correlation_id = request_correlation_id(request)
    uow = request.app.state.uow_factory()

    def execute() -> StoredResponse:
        row = clone_project(
            uow,
            Caller(org.tenant_id, org.user_id),
            scope.project_id,
            body,
            if_match,
            correlation_id,
        )
        return StoredResponse(
            201,
            to_public_project(row),
            {"ETag": make_etag("project", str(row.id), row.revision)},
        )

    stored = await run_in_threadpool(
        run_idempotent,
        uow,
        IdempotencyScope(
            str(org.tenant_id),
            str(org.user_id),
            "cloneProject",
            {"projectId": str(scope.project_id)},
        ),
        key,
        body,
        execute,
    )
    return JSONResponse(stored.body, status_code=stored.status_code, headers=dict(stored.headers))
