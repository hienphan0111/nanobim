"""``getSettings``: one settings scope, authorized by the scope's kind."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from typing import Annotated

from fastapi import APIRouter, Depends, Request, Response
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool

from nanobim_backend.api.auth import current_principal
from nanobim_backend.api.cache import no_store_headers
from nanobim_backend.api.conditional import require_if_match
from nanobim_backend.api.errors import request_correlation_id
from nanobim_backend.api.idempotency import idempotency_key
from nanobim_backend.app import connection_tests
from nanobim_backend.app.auth import Principal
from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.idempotency import IdempotencyScope, StoredResponse, run_idempotent
from nanobim_backend.app.identity import resolve_caller
from nanobim_backend.app.messages import VALIDATION_FAILED
from nanobim_backend.app.ports import UserRecord
from nanobim_backend.app.settings import (
    authorize_scope,
    load_credential_refs,
    read_settings,
    save_settings,
    to_public_settings,
)
from nanobim_backend.domain.etag import make_etag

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
    uow = request.app.state.uow_factory()
    row, refs = read_settings(uow, principal, scope_id)
    response.headers["ETag"] = make_etag("settings", str(row.id), row.revision)
    return to_public_settings(row, refs)


@router.patch("/settings/{scopeId}", operation_id="saveSettings")
async def save_settings_route(
    request: Request,
    scopeId: str,
    principal: Annotated[Principal, Depends(current_principal)],
    key: Annotated[uuid.UUID, Depends(idempotency_key)],
    if_match: Annotated[str, Depends(require_if_match())],
) -> JSONResponse:
    scope_id = _scope_id(scopeId)
    try:
        body = await request.json()
    except ValueError:
        body = None
    uow = request.app.state.uow_factory()
    row = await run_in_threadpool(authorize_scope, uow, principal, scope_id, True)

    def resolve() -> uuid.UUID:
        with uow:
            return resolve_caller(uow, principal).user_id

    user_id = await run_in_threadpool(resolve)
    registry = request.app.state.contracts
    schema = registry.operation("saveSettings").request_schema
    if schema is None:
        raise AssertionError("saveSettings has no request schema")
    errors = registry.validate(schema, body)
    if errors:
        raise AppError(400, VALIDATION_FAILED, "invalid request body", False, tuple(errors))
    correlation_id = request_correlation_id(request)

    def execute() -> StoredResponse:
        saved = save_settings(
            uow,
            principal,
            scope_id,
            if_match,
            body["scope"],
            body["values"],
            body["credentialRefs"],
            correlation_id,
        )
        return StoredResponse(
            200,
            to_public_settings(saved, load_credential_refs(uow, saved)),
            {"ETag": make_etag("settings", str(saved.id), saved.revision)},
        )

    stored = await run_in_threadpool(
        run_idempotent,
        uow,
        IdempotencyScope(
            str(row.tenant_id), str(user_id), "saveSettings", {"scopeId": str(scope_id)}
        ),
        key,
        body,
        execute,
    )
    return JSONResponse(stored.body, status_code=stored.status_code, headers=dict(stored.headers))


@router.post("/settings/{scopeId}/connection-tests", operation_id="testConnection")
async def test_connection_route(
    request: Request,
    scopeId: str,
    principal: Annotated[Principal, Depends(current_principal)],
    key: Annotated[uuid.UUID, Depends(idempotency_key)],
) -> JSONResponse:
    try:
        return await _test_connection(request, scopeId, principal, key)
    except AppError as exc:
        exc.headers = {**(exc.headers or {}), **no_store_headers()}
        raise


async def _test_connection(
    request: Request, scopeId: str, principal: Principal, key: uuid.UUID
) -> JSONResponse:
    scope_id = _scope_id(scopeId)
    try:
        body = await request.json()
    except ValueError:
        body = None
    uow = request.app.state.uow_factory()
    row = await run_in_threadpool(authorize_scope, uow, principal, scope_id, True)

    def resolve() -> UserRecord:
        with uow:
            return resolve_caller(uow, principal)

    caller = await run_in_threadpool(resolve)
    registry = request.app.state.contracts
    schema = registry.operation("testConnection").request_schema
    if schema is None:
        raise AssertionError("testConnection has no request schema")
    errors = registry.validate(schema, body)
    if errors:
        raise AppError(400, VALIDATION_FAILED, "invalid request body", False, tuple(errors))
    correlation_id = request_correlation_id(request)
    state = request.app.state
    clock = getattr(state, "clock", None) or (lambda: datetime.now(UTC))

    def execute() -> StoredResponse:
        result = connection_tests.test_connection(
            uow, caller, principal, scope_id, body, state.provider_probe, clock, correlation_id
        )
        return StoredResponse(200, result)

    stored = await run_in_threadpool(
        run_idempotent,
        uow,
        IdempotencyScope(
            str(row.tenant_id), str(caller.user_id), "testConnection", {"scopeId": str(scope_id)}
        ),
        key,
        body,
        execute,
    )
    return JSONResponse(stored.body, status_code=stored.status_code, headers=no_store_headers())
