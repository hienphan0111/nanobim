"""Server check runs: ``startCheck``, ``getCheckRun``, ``listCheckRuns``, ``listFindings``."""

from __future__ import annotations

import hashlib
import json
import uuid
from datetime import datetime
from typing import Annotated

from fastapi import APIRouter, Depends, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse

from nanobim_backend.api.authorization import require_project_capability
from nanobim_backend.api.errors import request_correlation_id
from nanobim_backend.api.idempotency import idempotency_key
from nanobim_backend.api.routes.jobs import job_location
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.checks import (
    get_check_run,
    list_check_runs,
    list_findings,
    start_check,
    to_public_check_run,
    to_public_finding,
)
from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.idempotency import IdempotencyScope, StoredResponse, run_idempotent
from nanobim_backend.app.jobs import to_public_job
from nanobim_backend.app.messages import CURSOR_INVALID, NOT_FOUND, VALIDATION_FAILED
from nanobim_backend.domain.capabilities import MODEL_READ
from nanobim_backend.domain.cursor import CursorBinding, CursorInvalid, decode_cursor, encode_cursor

router = APIRouter(prefix="/v2")

_READ_ARCHIVED = require_project_capability(MODEL_READ, allow_archived=True)
_FINDING_STATUSES = ("FAIL", "NOT_EVALUATED")
_LIMIT_MESSAGE = "limit must be an integer between 1 and 100"
_MAX_QUERY_LENGTH = 200


def _invalid_query(name: str, code: str, message: str) -> AppError:
    return AppError(
        422, VALIDATION_FAILED, message, False, (FieldError(f"/query/{name}", code, message),)
    )


def _limit(raw: str | None, default: int) -> int:
    if raw is None:
        return default
    try:
        value = int(raw)
    except ValueError:
        raise _invalid_query("limit", "type", _LIMIT_MESSAGE) from None
    if not 1 <= value <= 100:
        raise _invalid_query("limit", "range", _LIMIT_MESSAGE)
    return value


def _filter_hash(*parts: str | None) -> str:
    return hashlib.sha256(json.dumps(list(parts)).encode()).hexdigest()


def _bad_cursor() -> AppError:
    return AppError(
        422,
        CURSOR_INVALID,
        "cursor is invalid",
        False,
        (FieldError("/query/cursor", "invalid", "cursor is invalid"),),
    )


def _decode_cursor(
    secret: str | bytes, cursor: str | None, binding: CursorBinding
) -> tuple[str, ...] | None:
    if cursor is None:
        return None
    try:
        return decode_cursor(secret, cursor, binding)
    except CursorInvalid:
        raise _bad_cursor() from None


def _run_id(raw: str) -> uuid.UUID:
    try:
        return uuid.UUID(raw)
    except ValueError:
        raise AppError(404, NOT_FOUND, "check run not found", False) from None


@router.get("/projects/{projectId}/checks", operation_id="listCheckRuns")
def list_check_runs_route(
    request: Request,
    scope: Annotated[ProjectScope, Depends(_READ_ARCHIVED)],
    limit: str | None = None,
    cursor: str | None = None,
    snapshotId: str | None = None,
) -> dict[str, object]:
    size = _limit(limit, 20)
    snapshot: uuid.UUID | None = None
    if snapshotId is not None:
        try:
            snapshot = uuid.UUID(snapshotId)
        except ValueError:
            raise _invalid_query("snapshotId", "format", "snapshotId must be a uuid") from None
    binding = CursorBinding(
        "listCheckRuns",
        str(scope.tenant_id),
        str(scope.user_id),
        str(scope.project_id),
        _filter_hash(None if snapshot is None else str(snapshot)),
        None,
    )
    secret = request.app.state.settings.cursor_secret
    position = _decode_cursor(secret, cursor, binding)
    after: tuple[datetime, uuid.UUID] | None = None
    if position is not None:
        try:
            if len(position) != 2:
                raise ValueError(position)
            after = (datetime.fromisoformat(position[0]), uuid.UUID(position[1]))
        except ValueError:
            raise _bad_cursor() from None
    page = list_check_runs(
        request.app.state.uow_factory(), scope.tenant_id, scope.project_id, snapshot, after, size
    )
    next_cursor = None
    if page.next_position is not None:
        created, run_id = page.next_position
        next_cursor = encode_cursor(
            secret, binding, (created.isoformat(timespec="microseconds"), str(run_id))
        )
    return {"items": [to_public_check_run(i) for i in page.items], "nextCursor": next_cursor}


@router.get("/projects/{projectId}/checks/{runId}", operation_id="getCheckRun")
def get_check_run_route(
    request: Request,
    scope: Annotated[ProjectScope, Depends(_READ_ARCHIVED)],
    runId: str,
) -> dict[str, object]:
    item = get_check_run(
        request.app.state.uow_factory(), scope.tenant_id, scope.project_id, _run_id(runId)
    )
    return to_public_check_run(item)


@router.get("/projects/{projectId}/checks/{runId}/findings", operation_id="listFindings")
def list_findings_route(
    request: Request,
    scope: Annotated[ProjectScope, Depends(_READ_ARCHIVED)],
    runId: str,
    limit: str | None = None,
    cursor: str | None = None,
    status: str | None = None,
    q: str | None = None,
    discipline: str | None = None,
) -> dict[str, object]:
    size = _limit(limit, 50)
    if discipline is not None:
        raise _invalid_query("discipline", "unsupported", "discipline is not supported")
    if status is not None and status not in _FINDING_STATUSES:
        raise _invalid_query("status", "enum", "status must be FAIL or NOT_EVALUATED")
    if q is not None and len(q) > _MAX_QUERY_LENGTH:
        raise _invalid_query("q", "maxLength", "q must be at most 200 characters")
    run_id = _run_id(runId)
    binding = CursorBinding(
        "listFindings",
        str(scope.tenant_id),
        str(scope.user_id),
        f"{scope.project_id}/{run_id}",
        _filter_hash(status, q),
        None,
    )
    secret = request.app.state.settings.cursor_secret
    position = _decode_cursor(secret, cursor, binding)
    after: int | None = None
    if position is not None:
        try:
            if len(position) != 1:
                raise ValueError(position)
            after = int(position[0])
        except ValueError:
            raise _bad_cursor() from None
    page = list_findings(
        request.app.state.uow_factory(),
        scope.tenant_id,
        scope.project_id,
        run_id,
        after,
        size,
        status,
        q,
    )
    next_cursor = None
    if page.next_ordinal is not None:
        next_cursor = encode_cursor(secret, binding, (str(page.next_ordinal),))
    return {
        "items": [
            to_public_finding(r, page.snapshot_id, page.links.get(r.fingerprint)) for r in page.rows
        ],
        "nextCursor": next_cursor,
    }


@router.post("/projects/{projectId}/checks", operation_id="startCheck", status_code=202)
async def start_check_route(
    request: Request,
    scope: Annotated[ProjectScope, Depends(require_project_capability(MODEL_READ))],
    key: Annotated[uuid.UUID, Depends(idempotency_key)],
) -> JSONResponse:
    try:
        body = await request.json()
    except ValueError:
        body = None
    registry = request.app.state.contracts
    schema = registry.operation("startCheck").request_schema
    if schema is None:
        raise AssertionError("startCheck has no request schema")
    errors = registry.validate(schema, body)
    if errors:
        raise AppError(422, VALIDATION_FAILED, "invalid request body", False, tuple(errors))
    correlation_id = request_correlation_id(request)
    uow = request.app.state.uow_factory()

    def execute() -> StoredResponse:
        job_id = start_check(uow, scope, body, correlation_id)
        row = uow.jobs.get_job(scope.tenant_id, scope.project_id, job_id)
        if row is None:
            raise AssertionError("accepted job is not readable in its own transaction")
        return StoredResponse(
            202, to_public_job(row), {"Location": job_location(scope.project_id, job_id)}
        )

    stored = await run_in_threadpool(
        run_idempotent,
        uow,
        IdempotencyScope(
            str(scope.tenant_id),
            str(scope.user_id),
            "startCheck",
            {"projectId": str(scope.project_id)},
        ),
        key,
        body,
        execute,
    )
    return JSONResponse(stored.body, status_code=stored.status_code, headers=dict(stored.headers))
