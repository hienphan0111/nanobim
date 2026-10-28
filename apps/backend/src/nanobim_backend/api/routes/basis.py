"""Project basis versions: ``listBasisVersions``, ``createBasisVersion``, ``approveBasis``."""

from __future__ import annotations

import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse

from nanobim_backend.api.authorization import require_project_capability
from nanobim_backend.api.conditional import require_if_match
from nanobim_backend.api.errors import request_correlation_id
from nanobim_backend.api.idempotency import idempotency_key
from nanobim_backend.api.paging import PageParams, decode_page_cursor, page_params
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.basis import (
    approve_basis,
    basis_etag,
    create_basis_version,
    list_basis_versions,
    to_public_basis,
)
from nanobim_backend.app.errors import AppError
from nanobim_backend.app.idempotency import IdempotencyScope, StoredResponse, run_idempotent
from nanobim_backend.app.messages import CURSOR_INVALID, NOT_FOUND, VALIDATION_FAILED
from nanobim_backend.app.references import to_public_approval
from nanobim_backend.domain.capabilities import PROJECT_READ
from nanobim_backend.domain.cursor import CursorBinding, encode_cursor

router = APIRouter(prefix="/v2")

# The routes only hide scope (404); ``member.write`` and the archive state are decided from the
# locked state inside the use cases.
_READ_ARCHIVED = require_project_capability(PROJECT_READ, allow_archived=True)
_NO_FILTER = "-"


def _after(position: tuple[str, ...]) -> int:
    try:
        if len(position) != 1:
            raise ValueError(position)
        return int(position[0])
    except ValueError:
        raise AppError(422, CURSOR_INVALID, "cursor is invalid", False) from None


@router.get("/projects/{projectId}/basis-versions", operation_id="listBasisVersions")
def list_basis_versions_route(
    request: Request,
    scope: Annotated[ProjectScope, Depends(_READ_ARCHIVED)],
    params: Annotated[PageParams, Depends(page_params)],
) -> dict[str, object]:
    binding = CursorBinding(
        "listBasisVersions",
        str(scope.tenant_id),
        str(scope.user_id),
        str(scope.project_id),
        _NO_FILTER,
        None,
    )
    secret = request.app.state.settings.cursor_secret
    position = decode_page_cursor(secret, params, binding)
    after = None if position is None else _after(position)
    page = list_basis_versions(
        request.app.state.uow_factory(), scope.tenant_id, scope.project_id, after, params.limit
    )
    next_cursor = None
    if page.next_sequence is not None:
        next_cursor = encode_cursor(secret, binding, (str(page.next_sequence),))
    return {"items": [to_public_basis(r) for r in page.rows], "nextCursor": next_cursor}


@router.post(
    "/projects/{projectId}/basis-versions", operation_id="createBasisVersion", status_code=201
)
async def create_basis_version_route(
    request: Request,
    scope: Annotated[ProjectScope, Depends(_READ_ARCHIVED)],
    key: Annotated[uuid.UUID, Depends(idempotency_key)],
) -> JSONResponse:
    try:
        body = await request.json()
    except ValueError:
        body = None
    registry = request.app.state.contracts
    schema = registry.operation("createBasisVersion").request_schema
    if schema is None:
        raise AssertionError("createBasisVersion has no request schema")
    errors = registry.validate(schema, body)
    if errors:
        raise AppError(422, VALIDATION_FAILED, "invalid request body", False, tuple(errors))
    correlation_id = request_correlation_id(request)
    uow = request.app.state.uow_factory()

    def execute() -> StoredResponse:
        row = create_basis_version(uow, scope, body, correlation_id)
        return StoredResponse(201, to_public_basis(row), {"ETag": basis_etag(row)})

    stored = await run_in_threadpool(
        run_idempotent,
        uow,
        IdempotencyScope(
            str(scope.tenant_id),
            str(scope.user_id),
            "createBasisVersion",
            {"projectId": str(scope.project_id)},
        ),
        key,
        body,
        execute,
    )
    return JSONResponse(stored.body, status_code=stored.status_code, headers=dict(stored.headers))


@router.post(
    "/projects/{projectId}/basis-versions/{versionId}/approvals",
    operation_id="approveBasis",
    status_code=201,
)
async def approve_basis_route(
    versionId: str,
    request: Request,
    scope: Annotated[ProjectScope, Depends(_READ_ARCHIVED)],
    key: Annotated[uuid.UUID, Depends(idempotency_key)],
    if_match: Annotated[str, Depends(require_if_match())],
) -> JSONResponse:
    try:
        basis_id = uuid.UUID(versionId)
    except ValueError:
        raise AppError(404, NOT_FOUND, "basis version not found", False) from None
    try:
        body = await request.json()
    except ValueError:
        body = None
    registry = request.app.state.contracts
    schema = registry.operation("approveBasis").request_schema
    if schema is None:
        raise AssertionError("approveBasis has no request schema")
    errors = registry.validate(schema, body)
    if errors:
        raise AppError(400, VALIDATION_FAILED, "invalid request body", False, tuple(errors))
    correlation_id = request_correlation_id(request)
    uow = request.app.state.uow_factory()

    def execute() -> StoredResponse:
        record, row = approve_basis(uow, scope, basis_id, body, if_match, correlation_id)
        return StoredResponse(201, to_public_approval(record), {"ETag": basis_etag(row)})

    stored = await run_in_threadpool(
        run_idempotent,
        uow,
        IdempotencyScope(
            str(scope.tenant_id),
            str(scope.user_id),
            "approveBasis",
            {"projectId": str(scope.project_id), "versionId": str(basis_id)},
        ),
        key,
        body,
        execute,
    )
    return JSONResponse(stored.body, status_code=stored.status_code, headers=dict(stored.headers))
