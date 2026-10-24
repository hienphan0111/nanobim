"""Provider credential intake HTTP boundary."""

from __future__ import annotations

import uuid
from collections.abc import Awaitable
from datetime import UTC, datetime
from typing import Annotated

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool

from nanobim_backend.api.auth import current_principal
from nanobim_backend.api.cache import no_store_headers
from nanobim_backend.api.errors import request_correlation_id
from nanobim_backend.api.idempotency import idempotency_key
from nanobim_backend.app.auth import Principal
from nanobim_backend.app.errors import AppError
from nanobim_backend.app.idempotency import IdempotencyScope, StoredResponse, run_idempotent
from nanobim_backend.app.identity import org_capabilities, resolve_caller
from nanobim_backend.app.messages import DEPENDENCY_UNAVAILABLE, FORBIDDEN, VALIDATION_FAILED
from nanobim_backend.app.ports import UserRecord
from nanobim_backend.app.provider_credentials import put_provider_credential
from nanobim_backend.domain.capabilities import ORG_ADMIN

router = APIRouter(prefix="/v2")

_OPERATION = "putProviderCredential"


async def _put(request: Request, principal: Principal, key: uuid.UUID) -> JSONResponse:
    capabilities = org_capabilities(principal)
    if ORG_ADMIN not in capabilities:
        raise AppError(403, FORBIDDEN, "capability denied", False)
    try:
        body = await request.json()
    except ValueError:
        body = None
    state = request.app.state
    registry = state.contracts
    operation = registry.operation(_OPERATION)
    if operation.request_schema is None:
        raise AssertionError(f"{_OPERATION} has no request schema")
    errors = registry.validate(operation.request_schema, body)
    if errors:
        # FieldErrors carry path and code only, never the submitted value.
        raise AppError(422, VALIDATION_FAILED, "invalid request body", False, tuple(errors))
    cipher = state.credential_cipher
    if cipher is None:
        raise AppError(503, DEPENDENCY_UNAVAILABLE, "credential vault is not configured", False)
    provider_kind: str = body["providerKind"]
    api_key: str = body["apiKey"]
    correlation_id = request_correlation_id(request)
    clock = getattr(state, "clock", None)
    now: datetime = datetime.now(UTC) if clock is None else clock()
    uow = state.uow_factory()

    def resolve() -> UserRecord:
        with uow:
            return resolve_caller(uow, principal)

    caller = await run_in_threadpool(resolve)

    def execute() -> StoredResponse:
        return put_provider_credential(
            uow, caller, capabilities, provider_kind, api_key, now, correlation_id
        )

    stored = await run_in_threadpool(
        run_idempotent,
        uow,
        IdempotencyScope(str(caller.tenant_id), str(caller.user_id), _OPERATION),
        key,
        # Key-free idempotency: the raw apiKey never reaches the request hash.
        {"providerKind": provider_kind, "apiKey": cipher.fingerprint(api_key)},
        execute,
        now=now,
    )
    schema = operation.response_schemas.get(201)
    if schema is None:
        raise AssertionError(f"{_OPERATION} has no 201 response schema")
    problems = registry.validate(schema, stored.body)
    if problems:
        raise AssertionError(f"{_OPERATION} response violates {schema}: {problems}")
    return JSONResponse(stored.body, status_code=201, headers=no_store_headers())


async def _no_store_errors(outcome: Awaitable[JSONResponse]) -> JSONResponse:
    try:
        return await outcome
    except AppError as exc:
        exc.headers = {**(exc.headers or {}), **no_store_headers()}
        raise


@router.post("/provider-credentials", operation_id=_OPERATION, status_code=201)
async def put_provider_credential_route(
    request: Request,
    principal: Annotated[Principal, Depends(current_principal)],
    key: Annotated[uuid.UUID, Depends(idempotency_key)],
) -> JSONResponse:
    return await _no_store_errors(_put(request, principal, key))
