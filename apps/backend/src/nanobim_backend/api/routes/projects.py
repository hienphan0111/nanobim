"""Project catalog (``listProjects``) and project read (``getProject``)."""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Annotated

from fastapi import APIRouter, Depends, Request, Response

from nanobim_backend.api.auth import current_principal
from nanobim_backend.api.authorization import require_project_capability
from nanobim_backend.api.paging import PageParams, decode_page_cursor, page_params
from nanobim_backend.app.auth import Principal
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.identity import resolve_caller
from nanobim_backend.app.messages import CURSOR_INVALID, VALIDATION_FAILED
from nanobim_backend.app.projects import (
    build_filters,
    filter_hash,
    get_project,
    list_member_projects,
    to_public_project,
)
from nanobim_backend.domain.capabilities import PROJECT_READ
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
