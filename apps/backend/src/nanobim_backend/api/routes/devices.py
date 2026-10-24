"""Device enrollment and revocation HTTP boundaries."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from typing import Annotated

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool

from nanobim_backend.api.auth import current_principal
from nanobim_backend.api.cache import no_store_headers
from nanobim_backend.api.errors import request_correlation_id
from nanobim_backend.api.idempotency import idempotency_key
from nanobim_backend.app.auth import Principal
from nanobim_backend.app.devices import enroll_device, replay_enroll, revoke_device
from nanobim_backend.app.errors import AppError
from nanobim_backend.app.idempotency import IdempotencyScope, StoredResponse, run_idempotent
from nanobim_backend.app.identity import org_capabilities, resolve_caller
from nanobim_backend.app.messages import NOT_FOUND, VALIDATION_FAILED
from nanobim_backend.app.ports import UserRecord

router = APIRouter(prefix="/v2")


@router.post("/devices", operation_id="enrollDevice", status_code=201)
async def enroll_device_route(
    request: Request,
    principal: Annotated[Principal, Depends(current_principal)],
    key: Annotated[uuid.UUID, Depends(idempotency_key)],
) -> JSONResponse:
    try:
        body = await request.json()
    except ValueError:
        body = None
    state = request.app.state
    registry = state.contracts
    operation = registry.operation("enrollDevice")
    if operation.request_schema is None:
        raise AssertionError("enrollDevice has no request schema")
    errors = registry.validate(operation.request_schema, body)
    if errors:
        raise AppError(422, VALIDATION_FAILED, "invalid request body", False, tuple(errors))
    correlation_id = request_correlation_id(request)
    clock = getattr(state, "clock", None)
    now: datetime = datetime.now(UTC) if clock is None else clock()
    ttl = timedelta(days=state.settings.device_credential_ttl_days)
    uow = state.uow_factory()

    def resolve() -> UserRecord:
        with uow:
            return resolve_caller(uow, principal)

    caller = await run_in_threadpool(resolve)
    issued: list[dict[str, object]] = []

    def execute() -> StoredResponse:
        full, stored = enroll_device(uow, caller, body, now, ttl, correlation_id)
        issued.append(full)
        return stored

    def on_replay(stored: StoredResponse) -> StoredResponse:
        full, replayed = replay_enroll(uow, caller, stored, now, ttl, correlation_id)
        issued.append(full)
        return replayed

    await run_in_threadpool(
        run_idempotent,
        uow,
        IdempotencyScope(str(caller.tenant_id), str(caller.user_id), "enrollDevice"),
        key,
        body,
        execute,
        now=now,
        on_replay=on_replay,
    )
    full_body = issued[-1]
    schema = operation.response_schemas.get(201)
    if schema is None:
        raise AssertionError("enrollDevice has no 201 response schema")
    problems = registry.validate(schema, full_body)
    if problems:
        raise AssertionError(f"enrollDevice response violates {schema}: {problems}")
    return JSONResponse(full_body, status_code=201, headers=no_store_headers())


@router.post("/devices/{deviceId}/revocations", operation_id="revokeDevice")
async def revoke_device_route(
    deviceId: str,
    request: Request,
    principal: Annotated[Principal, Depends(current_principal)],
    key: Annotated[uuid.UUID, Depends(idempotency_key)],
) -> JSONResponse:
    try:
        device_id = uuid.UUID(deviceId)
        if str(device_id) != deviceId.lower():
            raise ValueError(deviceId)
    except ValueError:
        raise AppError(404, NOT_FOUND, "device not found", False) from None
    state = request.app.state
    correlation_id = request_correlation_id(request)
    clock = getattr(state, "clock", None)
    now: datetime = datetime.now(UTC) if clock is None else clock()
    uow = state.uow_factory()

    def resolve() -> UserRecord:
        with uow:
            return resolve_caller(uow, principal)

    caller = await run_in_threadpool(resolve)
    capabilities = org_capabilities(principal)

    def execute() -> StoredResponse:
        return revoke_device(uow, caller, capabilities, device_id, now, correlation_id)

    stored = await run_in_threadpool(
        run_idempotent,
        uow,
        IdempotencyScope(
            str(caller.tenant_id),
            str(caller.user_id),
            "revokeDevice",
            {"deviceId": str(device_id)},
        ),
        key,
        None,
        execute,
        now=now,
    )
    registry = state.contracts
    schema = registry.operation("revokeDevice").response_schemas.get(stored.status_code)
    if schema is None:
        raise AssertionError("revokeDevice has no response schema")
    problems = registry.validate(schema, stored.body)
    if problems:
        raise AssertionError(f"revokeDevice response violates {schema}: {problems}")
    return JSONResponse(stored.body, status_code=stored.status_code, headers=no_store_headers())
