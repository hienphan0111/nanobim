"""Device enrollment and revocation HTTP boundaries."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from typing import Annotated

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool

from nanobim_backend.api.auth import (
    _bearer_token,
    current_device_allow_expired,
    current_principal,
)
from nanobim_backend.api.cache import no_store_headers
from nanobim_backend.api.errors import request_correlation_id
from nanobim_backend.api.idempotency import idempotency_key
from nanobim_backend.app.auth import Principal
from nanobim_backend.app.device_auth import DevicePrincipal
from nanobim_backend.app.devices import (
    devices_filter_hash,
    enroll_device,
    list_devices,
    replay_enroll,
    revoke_device,
    rotate_device_credential,
    to_public_device,
)
from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.idempotency import IdempotencyScope, StoredResponse, run_idempotent
from nanobim_backend.app.identity import org_capabilities, resolve_caller
from nanobim_backend.app.messages import CURSOR_INVALID, FORBIDDEN, NOT_FOUND, VALIDATION_FAILED
from nanobim_backend.app.ports import UserRecord
from nanobim_backend.domain.capabilities import ORG_ADMIN
from nanobim_backend.domain.cursor import CursorBinding, CursorInvalid, decode_cursor, encode_cursor
from nanobim_backend.domain.devices import credential_hash

router = APIRouter(prefix="/v2")

_STATUSES = frozenset({"ACTIVE", "EXPIRED", "REVOKED"})


def _invalid_query(name: str, code: str) -> AppError:
    message = f"{name} is invalid"
    return AppError(
        422, VALIDATION_FAILED, message, False, (FieldError(f"/query/{name}", code, message),)
    )


def _limit(raw: str | None) -> int:
    if raw is None:
        return 50
    try:
        value = int(raw)
    except ValueError:
        raise _invalid_query("limit", "type") from None
    if not 1 <= value <= 100:
        raise _invalid_query("limit", "range")
    return value


def _user_id(raw: str | None) -> uuid.UUID | None:
    if raw is None:
        return None
    try:
        return uuid.UUID(raw)
    except ValueError:
        raise _invalid_query("userId", "format") from None


def _after(position: tuple[str, ...]) -> tuple[datetime, uuid.UUID]:
    try:
        if len(position) != 2:
            raise ValueError(position)
        return datetime.fromisoformat(position[0]), uuid.UUID(position[1])
    except ValueError:
        raise AppError(422, CURSOR_INVALID, "cursor is invalid", False) from None


@router.get("/devices", operation_id="listDevices")
async def list_devices_route(
    request: Request,
    principal: Annotated[Principal, Depends(current_principal)],
    cursor: str | None = None,
    limit: str | None = None,
    status: str | None = None,
    userId: str | None = None,
) -> JSONResponse:
    page_size = _limit(limit)
    target = _user_id(userId)
    if status is not None and status not in _STATUSES:
        raise _invalid_query("status", "enum")
    state = request.app.state
    clock = getattr(state, "clock", None)
    now: datetime = datetime.now(UTC) if clock is None else clock()
    uow = state.uow_factory()

    def resolve() -> UserRecord:
        with uow:
            return resolve_caller(uow, principal)

    caller = await run_in_threadpool(resolve)
    owner = caller.user_id if target is None else target
    binding = CursorBinding(
        "listDevices",
        str(caller.tenant_id),
        str(caller.user_id),
        str(owner),
        devices_filter_hash(status),
        None,
    )
    secret = state.settings.cursor_secret
    capabilities = org_capabilities(principal)
    if owner != caller.user_id and ORG_ADMIN not in capabilities:
        raise AppError(403, FORBIDDEN, "capability denied", False)
    after = None
    if cursor is not None:
        try:
            position = decode_cursor(secret, cursor, binding)
        except CursorInvalid:
            raise AppError(422, CURSOR_INVALID, "cursor is invalid", False) from None
        after = _after(position)

    page = await run_in_threadpool(
        list_devices, uow, caller, capabilities, target, status, now, after, page_size
    )
    next_cursor = None
    if page.next_position is not None:
        enrolled_at, device_id = page.next_position
        next_cursor = encode_cursor(secret, binding, (enrolled_at.isoformat(), str(device_id)))
    body = {"items": [to_public_device(r, now) for r in page.rows], "nextCursor": next_cursor}
    registry = state.contracts
    schema = registry.operation("listDevices").response_schemas.get(200)
    if schema is None:
        raise AssertionError("listDevices has no 200 response schema")
    problems = registry.validate(schema, body)
    if problems:
        raise AssertionError(f"listDevices response violates {schema}: {problems}")
    return JSONResponse(body, headers=no_store_headers())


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


@router.post("/devices/{deviceId}/credential-rotations", operation_id="rotateDeviceCredential")
async def rotate_device_credential_route(
    deviceId: str,
    request: Request,
    device: Annotated[DevicePrincipal, Depends(current_device_allow_expired)],
    key: Annotated[uuid.UUID, Depends(idempotency_key)],
) -> JSONResponse:
    state = request.app.state
    correlation_id = request_correlation_id(request)
    clock = getattr(state, "clock", None)
    now: datetime = datetime.now(UTC) if clock is None else clock()
    ttl = timedelta(days=state.settings.device_credential_ttl_days)
    presented = credential_hash(_bearer_token(request))
    uow = state.uow_factory()
    issued: list[dict[str, object]] = []

    def execute() -> StoredResponse:
        full, stored = rotate_device_credential(
            uow, device, deviceId, presented, now, ttl, correlation_id
        )
        issued.append(full)
        return stored

    def on_replay(_: StoredResponse) -> StoredResponse:
        return execute()

    await run_in_threadpool(
        run_idempotent,
        uow,
        IdempotencyScope(
            str(device.tenant_id),
            str(device.user_id),
            "rotateDeviceCredential",
            {"deviceId": deviceId},
        ),
        key,
        None,
        execute,
        now=now,
        on_replay=on_replay,
    )
    full_body = issued[-1]
    registry = state.contracts
    schema = registry.operation("rotateDeviceCredential").response_schemas.get(200)
    if schema is None:
        raise AssertionError("rotateDeviceCredential has no 200 response schema")
    problems = registry.validate(schema, full_body)
    if problems:
        raise AssertionError(f"rotateDeviceCredential response violates {schema}: {problems}")
    return JSONResponse(full_body, headers=no_store_headers())
