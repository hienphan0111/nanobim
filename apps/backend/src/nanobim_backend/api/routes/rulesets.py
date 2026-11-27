"""System ruleset versions: ``listRulesetVersions``."""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Annotated

from fastapi import APIRouter, Depends, Query, Request

from nanobim_backend.api.authorization import require_project_capability
from nanobim_backend.api.paging import PageParams, decode_page_cursor, page_params
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.errors import AppError
from nanobim_backend.app.messages import CURSOR_INVALID, VALIDATION_FAILED
from nanobim_backend.app.rulesets import list_ruleset_versions, to_public_ruleset_version
from nanobim_backend.domain.capabilities import MODEL_READ
from nanobim_backend.domain.cursor import CursorBinding, encode_cursor

router = APIRouter(prefix="/v2")

_NO_FILTER = "-"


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


@router.get("/projects/{projectId}/ruleset-versions", operation_id="listRulesetVersions")
def list_ruleset_versions_route(
    request: Request,
    scope: Annotated[
        ProjectScope, Depends(require_project_capability(MODEL_READ, allow_archived=True))
    ],
    params: Annotated[PageParams, Depends(_list_page_params)],
) -> dict[str, object]:
    binding = CursorBinding(
        "listRulesetVersions",
        str(scope.tenant_id),
        str(scope.user_id),
        str(scope.project_id),
        _NO_FILTER,
        None,
    )
    secret = request.app.state.settings.cursor_secret
    position = decode_page_cursor(secret, params, binding)
    after = None if position is None else _after(position)
    page = list_ruleset_versions(request.app.state.uow_factory(), after, params.limit)
    next_cursor = None
    if page.next_position is not None:
        created_at, version_id = page.next_position
        next_cursor = encode_cursor(secret, binding, (created_at.isoformat(), str(version_id)))
    return {"items": [to_public_ruleset_version(r) for r in page.rows], "nextCursor": next_cursor}
