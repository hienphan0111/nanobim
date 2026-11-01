"""Family catalog: tenant-wide list."""

from __future__ import annotations

import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, Request, Response

from nanobim_backend.api.auth import current_principal
from nanobim_backend.api.paging import PageParams, decode_page_cursor, page_params
from nanobim_backend.app.auth import Principal
from nanobim_backend.app.errors import AppError
from nanobim_backend.app.families import (
    build_filters,
    filter_hash,
    list_families,
    to_public_family,
)
from nanobim_backend.app.identity import resolve_caller
from nanobim_backend.app.messages import CURSOR_INVALID
from nanobim_backend.domain.cursor import CursorBinding, encode_cursor
from nanobim_backend.domain.etag import make_etag

router = APIRouter(prefix="/v2")


@router.get("/families", operation_id="listFamilies")
def list_families_route(
    request: Request,
    response: Response,
    principal: Annotated[Principal, Depends(current_principal)],
    params: Annotated[PageParams, Depends(page_params)],
    q: str | None = None,
    status: str | None = None,
    discipline: str | None = None,
    catalogId: str | None = None,
    typeId: str | None = None,
) -> dict[str, object]:
    filters = build_filters(q, status, discipline, catalogId, typeId)
    uow = request.app.state.uow_factory()
    with uow:
        user = resolve_caller(uow, principal)
    binding = CursorBinding(
        "listFamilies",
        str(user.tenant_id),
        str(user.user_id),
        str(user.user_id),
        filter_hash(filters),
        None,
    )
    secret = request.app.state.settings.cursor_secret
    position = decode_page_cursor(secret, params, binding)
    after = None if position is None else _after(position)
    page = list_families(uow, user.tenant_id, filters, after, params.limit)
    revision = max((r.revision for r in page.rows), default=0)
    response.headers["ETag"] = make_etag("family-list", str(user.tenant_id), revision)
    next_cursor = None
    if page.next_position is not None:
        name, family_id = page.next_position
        next_cursor = encode_cursor(secret, binding, (name, str(family_id)))
    return {"items": [to_public_family(r) for r in page.rows], "nextCursor": next_cursor}


def _after(position: tuple[str, ...]) -> tuple[str, uuid.UUID]:
    try:
        if len(position) != 2:
            raise ValueError(position)
        return position[0], uuid.UUID(position[1])
    except ValueError:
        raise AppError(422, CURSOR_INVALID, "cursor is invalid", False) from None
