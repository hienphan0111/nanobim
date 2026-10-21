"""Project audit history (``readAudit``)."""

from __future__ import annotations

import hashlib
import json
import uuid
from datetime import datetime
from typing import Annotated

from fastapi import APIRouter, Depends, Request

from nanobim_backend.api.auth import current_principal
from nanobim_backend.api.authorization import require_project_capability
from nanobim_backend.api.paging import PageParams, decode_page_cursor, page_params
from nanobim_backend.app.audit import to_public_audit
from nanobim_backend.app.auth import Principal
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.messages import CURSOR_INVALID, VALIDATION_FAILED
from nanobim_backend.domain.capabilities import PROJECT_READ
from nanobim_backend.domain.cursor import CursorBinding, encode_cursor

router = APIRouter(prefix="/v2")

_OPERATION = "readAudit"
# Filters that exist on the operation but mean nothing for audit rows.
_UNSUPPORTED = ("q", "status", "discipline")


def _reject_filters(request: Request) -> None:
    errors = tuple(
        FieldError(f"/query/{name}", "invalid", "filter is not supported by readAudit")
        for name in _UNSUPPORTED
        if any(request.query_params.getlist(name))
    )
    if errors:
        raise AppError(422, VALIDATION_FAILED, "unsupported filter", False, errors)


def _position(parts: tuple[str, ...]) -> tuple[datetime, uuid.UUID]:
    try:
        if len(parts) != 2:
            raise ValueError(parts)
        return datetime.fromisoformat(parts[0]), uuid.UUID(parts[1])
    except ValueError:
        raise AppError(422, CURSOR_INVALID, "cursor is invalid", False) from None


@router.get("/projects/{projectId}/audit", operation_id="readAudit")
def read_audit(
    request: Request,
    principal: Annotated[Principal, Depends(current_principal)],
    scope: Annotated[
        ProjectScope, Depends(require_project_capability(PROJECT_READ, allow_archived=True))
    ],
    page: Annotated[PageParams, Depends(page_params)],
) -> dict[str, object]:
    _reject_filters(request)
    secret = request.app.state.settings.cursor_secret
    binding = CursorBinding(
        _OPERATION,
        str(scope.tenant_id),
        str(scope.user_id),
        str(scope.project_id),
        hashlib.sha256(json.dumps({}).encode()).hexdigest(),
        None,
    )
    parts = decode_page_cursor(secret, page, binding)
    after = None if parts is None else _position(parts)
    uow = request.app.state.uow_factory()
    with uow:
        rows = uow.audit.read_page(scope.tenant_id, scope.project_id, after, page.limit + 1)
    more = len(rows) > page.limit
    rows = rows[: page.limit]
    next_cursor = None
    if more:
        last = rows[-1]
        next_cursor = encode_cursor(secret, binding, (last.occurred_at.isoformat(), str(last.id)))
    return {"items": [to_public_audit(r) for r in rows], "nextCursor": next_cursor}
