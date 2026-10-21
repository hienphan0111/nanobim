"""Project member list (``listMembers``)."""

from __future__ import annotations

import hashlib
import json
import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, Request, Response

from nanobim_backend.api.auth import current_principal
from nanobim_backend.api.authorization import require_project_capability
from nanobim_backend.api.paging import PageParams, decode_page_cursor, page_params
from nanobim_backend.app.auth import Principal
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.errors import AppError
from nanobim_backend.app.members import to_public_membership
from nanobim_backend.app.messages import CURSOR_INVALID
from nanobim_backend.domain.capabilities import PROJECT_READ
from nanobim_backend.domain.cursor import CursorBinding, encode_cursor
from nanobim_backend.domain.etag import make_etag

router = APIRouter(prefix="/v2")

_OPERATION = "listMembers"


def _position(parts: tuple[str, ...]) -> uuid.UUID:
    try:
        if len(parts) != 1:
            raise ValueError(parts)
        return uuid.UUID(parts[0])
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
    next_cursor = encode_cursor(secret, binding, (str(rows[-1].user_id),)) if more else None
    response.headers["ETag"] = make_etag("project-members", str(scope.project_id), revision)
    return {
        "items": [to_public_membership(r) for r in rows],
        "nextCursor": next_cursor,
        "snapshotToken": str(revision),
    }
