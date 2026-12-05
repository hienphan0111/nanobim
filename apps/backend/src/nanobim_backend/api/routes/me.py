"""The caller's own resources: ``getCurrentUser``, ``getNotifications``, ``ackNotification``."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from typing import Annotated

from fastapi import APIRouter, Depends, Request, Response
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool

from nanobim_backend.api.auth import current_principal
from nanobim_backend.api.cache import no_store_headers
from nanobim_backend.api.errors import request_correlation_id
from nanobim_backend.api.idempotency import idempotency_key
from nanobim_backend.api.paging import PageParams, decode_page_cursor, page_params
from nanobim_backend.app.auth import Principal
from nanobim_backend.app.entitlements import build_policy
from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.idempotency import IdempotencyScope, StoredResponse, run_idempotent
from nanobim_backend.app.identity import resolve_caller
from nanobim_backend.app.messages import CURSOR_INVALID, VALIDATION_FAILED
from nanobim_backend.app.notifications import (
    ack_notification,
    build_filters,
    filter_hash,
    list_notifications,
    notification_revision,
    to_public_notification,
)
from nanobim_backend.app.settings import ensure_caller_scopes
from nanobim_backend.domain.cursor import CursorBinding, encode_cursor
from nanobim_backend.domain.etag import make_etag

router = APIRouter(prefix="/v2")

MAX_QUERY_LENGTH = 200
# The characters btrim() strips in members_repo._NAME, so displayName equals listMembers'.
_NAME_BLANKS = " \t\n\r"


def _bad(path: str, code: str, message: str) -> AppError:
    return AppError(400, VALIDATION_FAILED, message, False, (FieldError(path, code, message),))


def _after(position: tuple[str, ...]) -> tuple[datetime, uuid.UUID]:
    try:
        if len(position) != 2:
            raise ValueError(position)
        return datetime.fromisoformat(position[0]), uuid.UUID(position[1])
    except ValueError:
        raise AppError(422, CURSOR_INVALID, "cursor is invalid", False) from None


def _notification_id(raw: str) -> uuid.UUID:
    try:
        parsed = uuid.UUID(raw)
        if str(parsed) != raw.lower():
            raise ValueError(raw)
        return parsed
    except ValueError:
        raise _bad("/path/notificationId", "format", "invalid uuid") from None


@router.get("/me", operation_id="getCurrentUser")
def get_current_user(
    request: Request,
    principal: Annotated[Principal, Depends(current_principal)],
) -> JSONResponse:
    uow = request.app.state.uow_factory()
    with uow:
        user = resolve_caller(uow, principal)
    body = {
        "userId": str(user.user_id),
        # Same value and fallback as membership.displayName: trimmed name, else e-mail, else empty.
        "displayName": (user.display_name or "").strip(_NAME_BLANKS)
        or (user.email or "").strip(_NAME_BLANKS),
        "email": user.email or "",
    }
    return JSONResponse(body, headers=no_store_headers())


@router.get("/me/notifications", operation_id="getNotifications")
def get_notifications(
    request: Request,
    principal: Annotated[Principal, Depends(current_principal)],
    params: Annotated[PageParams, Depends(page_params)],
    q: str | None = None,
    status: str | None = None,
    discipline: str | None = None,
) -> dict[str, object]:
    if q is not None and len(q) > MAX_QUERY_LENGTH:
        raise _bad("/query/q", "maxLength", "q must be at most 200 characters")
    filters = build_filters(q, status, discipline)
    uow = request.app.state.uow_factory()
    with uow:
        user = resolve_caller(uow, principal)
    uid = str(user.user_id)
    binding = CursorBinding(
        "getNotifications", str(user.tenant_id), uid, uid, filter_hash(filters), None
    )
    secret = request.app.state.settings.cursor_secret
    position = decode_page_cursor(secret, params, binding)
    after = None if position is None else _after(position)
    page = list_notifications(uow, user.tenant_id, user.user_id, filters, after, params.limit)
    next_cursor = None
    if page.next_position is not None:
        created_at, notification_id = page.next_position
        next_cursor = encode_cursor(secret, binding, (created_at.isoformat(), str(notification_id)))
    return {"items": [to_public_notification(r) for r in page.rows], "nextCursor": next_cursor}


@router.post("/me/notifications/{notificationId}/read", operation_id="ackNotification")
async def ack_notification_route(
    request: Request,
    notificationId: str,
    principal: Annotated[Principal, Depends(current_principal)],
    key: Annotated[uuid.UUID, Depends(idempotency_key)],
) -> Response:
    notification_id = _notification_id(notificationId)
    correlation_id = request_correlation_id(request)
    uow = request.app.state.uow_factory()

    def resolve() -> tuple[uuid.UUID, uuid.UUID]:
        with uow:
            user = resolve_caller(uow, principal)
        return user.tenant_id, user.user_id

    tenant_id, user_id = await run_in_threadpool(resolve)

    def execute() -> StoredResponse:
        row = ack_notification(uow, tenant_id, user_id, notification_id, correlation_id)
        return StoredResponse(
            200,
            to_public_notification(row),
            {"ETag": make_etag("notification", str(row.id), notification_revision(row))},
        )

    stored = await run_in_threadpool(
        run_idempotent,
        uow,
        IdempotencyScope(
            str(tenant_id),
            str(user_id),
            "ackNotification",
            {"notificationId": str(notification_id)},
        ),
        key,
        None,
        execute,
    )
    return JSONResponse(stored.body, status_code=stored.status_code, headers=dict(stored.headers))


@router.get("/me/entitlements", operation_id="getEntitlements")
def get_entitlements(
    request: Request,
    principal: Annotated[Principal, Depends(current_principal)],
) -> JSONResponse:
    state = request.app.state
    uow = state.uow_factory()
    with uow:
        user = resolve_caller(uow, principal)
        scope_ids = ensure_caller_scopes(uow, user.tenant_id, user.user_id)
    clock = getattr(state, "clock", None)
    now = clock() if clock is not None else datetime.now(UTC)
    body = build_policy(
        state.license_signer, user.tenant_id, state.settings.license_modules, scope_ids, now
    )
    return JSONResponse(body, headers=no_store_headers())
