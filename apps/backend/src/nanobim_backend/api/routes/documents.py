"""Document reads: ``listDocuments`` and ``getDocument``."""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Annotated

from fastapi import APIRouter, Depends, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse

from nanobim_backend.api.authorization import require_project_capability
from nanobim_backend.api.conditional import require_if_match
from nanobim_backend.api.errors import request_correlation_id
from nanobim_backend.api.idempotency import idempotency_key
from nanobim_backend.api.paging import PageParams, decode_page_cursor, page_params
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.documents import (
    build_document_filters,
    create_document,
    create_document_revision,
    filter_hash,
    get_document,
    get_document_pages,
    list_documents,
    to_public_document,
)
from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.idempotency import IdempotencyScope, StoredResponse, run_idempotent
from nanobim_backend.app.messages import CURSOR_INVALID, VALIDATION_FAILED
from nanobim_backend.domain.capabilities import MEMBER_WRITE, PROJECT_READ
from nanobim_backend.domain.cursor import CursorBinding, encode_cursor
from nanobim_backend.domain.etag import make_etag

router = APIRouter(prefix="/v2")


def _after(position: tuple[str, ...]) -> tuple[datetime, uuid.UUID]:
    try:
        if len(position) != 2:
            raise ValueError(position)
        return datetime.fromisoformat(position[0]), uuid.UUID(position[1])
    except ValueError:
        raise AppError(422, CURSOR_INVALID, "cursor is invalid", False) from None


def _parse_uuid(name: str, value: str) -> uuid.UUID:
    try:
        parsed = uuid.UUID(value)
        if str(parsed) != value.lower():
            raise ValueError(value)
    except ValueError:
        message = "invalid uuid"
        raise AppError(
            400,
            VALIDATION_FAILED,
            message,
            False,
            (FieldError(f"/path/{name}", "format", message),),
        ) from None
    return parsed


@router.get("/projects/{projectId}/documents", operation_id="listDocuments")
def list_documents_route(
    request: Request,
    scope: Annotated[
        ProjectScope, Depends(require_project_capability(PROJECT_READ, allow_archived=True))
    ],
    params: Annotated[PageParams, Depends(page_params)],
    q: str | None = None,
    status: str | None = None,
    discipline: str | None = None,
) -> dict[str, object]:
    filters = build_document_filters(q, status, discipline)
    binding = CursorBinding(
        "listDocuments",
        str(scope.tenant_id),
        str(scope.user_id),
        str(scope.project_id),
        filter_hash(filters),
        None,
    )
    secret = request.app.state.settings.cursor_secret
    position = decode_page_cursor(secret, params, binding)
    after = None if position is None else _after(position)
    page = list_documents(
        request.app.state.uow_factory(),
        scope.tenant_id,
        scope.project_id,
        filters,
        after,
        params.limit,
    )
    next_cursor = None
    if page.next_position is not None:
        created_at, document_id = page.next_position
        next_cursor = encode_cursor(secret, binding, (created_at.isoformat(), str(document_id)))
    return {"items": [to_public_document(r) for r in page.rows], "nextCursor": next_cursor}


@router.get("/projects/{projectId}/documents/{documentId}", operation_id="getDocument")
def get_document_route(
    documentId: str,
    request: Request,
    response: Response,
    scope: Annotated[
        ProjectScope, Depends(require_project_capability(PROJECT_READ, allow_archived=True))
    ],
) -> dict[str, object]:
    parsed = _parse_uuid("documentId", documentId)
    view = get_document(request.app.state.uow_factory(), scope.tenant_id, scope.project_id, parsed)
    response.headers["ETag"] = make_etag("document", str(view.document.id), view.document.revision)
    return to_public_document(view)


@router.get(
    "/projects/{projectId}/document-revisions/{revisionId}/pages",
    operation_id="getDocumentPages",
)
def get_document_pages_route(
    revisionId: str,
    request: Request,
    response: Response,
    scope: Annotated[
        ProjectScope, Depends(require_project_capability(PROJECT_READ, allow_archived=True))
    ],
) -> dict[str, object]:
    parsed = _parse_uuid("revisionId", revisionId)
    body, source_revision = get_document_pages(request.app.state.uow_factory(), scope, parsed)
    response.headers["ETag"] = make_etag("document-revision", str(parsed), source_revision)
    return body


@router.post("/projects/{projectId}/documents", operation_id="createDocument", status_code=201)
async def create_document_route(
    request: Request,
    scope: Annotated[ProjectScope, Depends(require_project_capability(MEMBER_WRITE))],
    key: Annotated[uuid.UUID, Depends(idempotency_key)],
) -> JSONResponse:
    try:
        body = await request.json()
    except ValueError:
        body = None
    registry = request.app.state.contracts
    schema = registry.operation("createDocument").request_schema
    if schema is None:
        raise AssertionError("createDocument has no request schema")
    errors = registry.validate(schema, body)
    if errors:
        raise AppError(400, VALIDATION_FAILED, "invalid request body", False, tuple(errors))
    correlation_id = request_correlation_id(request)
    uow = request.app.state.uow_factory()

    def execute() -> StoredResponse:
        view = create_document(uow, scope, body, correlation_id)
        etag = make_etag("document", str(view.document.id), view.document.revision)
        return StoredResponse(201, to_public_document(view), {"ETag": etag})

    stored = await run_in_threadpool(
        run_idempotent,
        uow,
        IdempotencyScope(
            str(scope.tenant_id),
            str(scope.user_id),
            "createDocument",
            {"projectId": str(scope.project_id)},
        ),
        key,
        body,
        execute,
    )
    return JSONResponse(stored.body, status_code=stored.status_code, headers=dict(stored.headers))


@router.post(
    "/projects/{projectId}/document-revisions",
    operation_id="createDocumentRevision",
    status_code=201,
)
async def create_document_revision_route(
    request: Request,
    scope: Annotated[ProjectScope, Depends(require_project_capability(MEMBER_WRITE))],
    key: Annotated[uuid.UUID, Depends(idempotency_key)],
    if_match: Annotated[str, Depends(require_if_match())],
) -> JSONResponse:
    try:
        body = await request.json()
    except ValueError:
        body = None
    registry = request.app.state.contracts
    schema = registry.operation("createDocumentRevision").request_schema
    if schema is None:
        raise AssertionError("createDocumentRevision has no request schema")
    errors = registry.validate(schema, body)
    if errors:
        raise AppError(400, VALIDATION_FAILED, "invalid request body", False, tuple(errors))
    correlation_id = request_correlation_id(request)
    uow = request.app.state.uow_factory()

    def execute() -> StoredResponse:
        revision, etag = create_document_revision(uow, scope, body, if_match, correlation_id)
        return StoredResponse(201, revision, {"ETag": etag})

    stored = await run_in_threadpool(
        run_idempotent,
        uow,
        IdempotencyScope(
            str(scope.tenant_id),
            str(scope.user_id),
            "createDocumentRevision",
            {"projectId": str(scope.project_id)},
        ),
        key,
        body,
        execute,
    )
    return JSONResponse(stored.body, status_code=stored.status_code, headers=dict(stored.headers))
