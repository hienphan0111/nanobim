"""Project event stream (SSE) with ``Last-Event-ID`` replay, heartbeats and cursor expiry."""

from __future__ import annotations

import asyncio
import json
import time
import uuid
from collections.abc import AsyncIterator
from datetime import datetime
from typing import Annotated

from fastapi import APIRouter, Depends, Request
from fastapi.responses import StreamingResponse
from starlette.concurrency import run_in_threadpool

from nanobim_backend.api.auth import current_principal
from nanobim_backend.api.authorization import require_project_capability
from nanobim_backend.app.auth import Principal
from nanobim_backend.app.authorization import ProjectScope, authorize_project
from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.events import to_envelope
from nanobim_backend.app.messages import EVENT_CURSOR_EXPIRED, VALIDATION_FAILED
from nanobim_backend.app.ports import EventRecord, UnitOfWork
from nanobim_backend.domain.capabilities import PROJECT_READ

router = APIRouter(prefix="/v2")

_BATCH = 100
_PING = b": ping\n\n"


def _uuid(raw: str, path: str) -> uuid.UUID:
    try:
        parsed = uuid.UUID(raw)
        if str(parsed) != raw.lower():
            raise ValueError(raw)
        return parsed
    except ValueError:
        raise AppError(
            400,
            VALIDATION_FAILED,
            "malformed event cursor",
            False,
            field_errors=(FieldError(path, "format", "invalid uuid"),),
        ) from None


def _cursor(header: str | None, query: str | None) -> uuid.UUID | None:
    from_header = None if header is None else _uuid(header, "/header/Last-Event-ID")
    from_query = None if query is None else _uuid(query, "/query/afterEventId")
    if from_header is not None and from_query is not None and from_header != from_query:
        raise AppError(
            400,
            VALIDATION_FAILED,
            "Last-Event-ID and afterEventId differ",
            False,
            field_errors=(FieldError("/query/afterEventId", "invalid", "differs from header"),),
        )
    return from_header or from_query


def _frame(row: EventRecord) -> bytes:
    data = json.dumps(to_envelope(row), separators=(",", ":"))
    return f"id: {row.event_id}\nevent: {row.type}\ndata: {data}\n\n".encode()


def _expired() -> AppError:
    return AppError(410, EVENT_CURSOR_EXPIRED, "event cursor expired", False)


def _start(
    scope: ProjectScope, uow: UnitOfWork, cursor: uuid.UUID | None, limit: int
) -> tuple[int, list[EventRecord]]:
    """Resolve the start position: (last seq already delivered, events to replay)."""
    with uow:
        if cursor is None:
            return uow.events.latest_seq(scope.tenant_id, scope.project_id) or 0, []
        seq = uow.events.seq_of(scope.tenant_id, scope.project_id, cursor)
        if seq is None:
            raise _expired()
        rows = uow.events.read_after(scope.tenant_id, scope.project_id, seq, limit + 1)
    if len(rows) > limit:
        raise _expired()
    return (rows[-1].seq if rows else seq), rows


def _read(uow: UnitOfWork, scope: ProjectScope, after: int) -> list[EventRecord]:
    with uow:
        return uow.events.read_after(scope.tenant_id, scope.project_id, after, _BATCH)


def _still_authorized(uow: UnitOfWork, principal: Principal, scope: ProjectScope) -> bool:
    try:
        authorize_project(uow, principal, scope.project_id, PROJECT_READ)
    except AppError:
        return False
    return True


async def _stream(
    request: Request,
    principal: Principal,
    scope: ProjectScope,
    last_seq: int,
    replay: list[EventRecord],
    seconds_until_expiry: float,
) -> AsyncIterator[bytes]:
    settings = request.app.state.settings
    factory = request.app.state.uow_factory
    clock = time.monotonic
    started = last_activity = last_auth = clock()
    deadline = started + min(settings.sse_max_stream_seconds, seconds_until_expiry)
    for row in replay:
        yield _frame(row)
    if replay:
        last_activity = clock()
    while True:
        now = clock()
        if now >= deadline:
            return
        await asyncio.sleep(min(settings.sse_poll_seconds, deadline - now))
        if clock() >= deadline:
            return
        if clock() - last_auth >= settings.sse_heartbeat_seconds:
            allowed = await run_in_threadpool(_still_authorized, factory(), principal, scope)
            last_auth = clock()
            if not allowed:
                return
        while True:
            rows = await run_in_threadpool(_read, factory(), scope, last_seq)
            for row in rows:
                yield _frame(row)
                last_seq = row.seq
            if rows:
                last_activity = clock()
            if len(rows) < _BATCH:
                break
        if clock() - last_activity >= settings.sse_heartbeat_seconds:
            yield _PING
            last_activity = clock()


@router.get("/projects/{projectId}/events", operation_id="getEvents", response_model=None)
def get_events(
    request: Request,
    principal: Annotated[Principal, Depends(current_principal)],
    scope: Annotated[ProjectScope, Depends(require_project_capability(PROJECT_READ))],
) -> StreamingResponse:
    cursor = _cursor(request.headers.get("last-event-id"), request.query_params.get("afterEventId"))
    settings = request.app.state.settings
    last_seq, replay = _start(
        scope, request.app.state.uow_factory(), cursor, settings.sse_replay_limit
    )
    clock = getattr(request.app.state, "clock", None)
    now: datetime = datetime.now(principal.expires_at.tzinfo) if clock is None else clock()
    remaining = max((principal.expires_at - now).total_seconds(), 0.0)
    return StreamingResponse(
        _stream(request, principal, scope, last_seq, replay, remaining),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"},
    )
