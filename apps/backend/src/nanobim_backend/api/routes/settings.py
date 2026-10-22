"""``getSettings``: one settings scope, authorized by the scope's kind."""

from __future__ import annotations

import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, Request, Response

from nanobim_backend.api.auth import current_principal
from nanobim_backend.app.auth import Principal
from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.messages import VALIDATION_FAILED
from nanobim_backend.app.settings import authorize_scope
from nanobim_backend.domain.etag import make_etag
from nanobim_backend.domain.settings import effective_hash, public_values

router = APIRouter(prefix="/v2")


def _scope_id(raw: str) -> uuid.UUID:
    try:
        parsed = uuid.UUID(raw)
        if str(parsed) != raw.lower():
            raise ValueError(raw)
        return parsed
    except ValueError:
        message = "invalid uuid"
        raise AppError(
            400,
            VALIDATION_FAILED,
            message,
            False,
            (FieldError("/path/scopeId", "format", message),),
        ) from None


@router.get("/settings/{scopeId}", operation_id="getSettings")
def get_settings(
    request: Request,
    scopeId: str,
    response: Response,
    principal: Annotated[Principal, Depends(current_principal)],
) -> dict[str, object]:
    scope_id = _scope_id(scopeId)
    row = authorize_scope(request.app.state.uow_factory(), principal, scope_id, write=False)
    values = public_values(row.kind, row.values)
    response.headers["ETag"] = make_etag("settings", str(row.id), row.revision)
    return {
        "scopeId": str(row.id),
        "revision": row.revision,
        "values": values,
        "credentialRefs": [],
        "effectiveHash": effective_hash(values),
    }
