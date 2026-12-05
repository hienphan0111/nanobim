"""Issue reads: ``listIssues`` and ``getIssue``."""

from __future__ import annotations

import uuid
from collections.abc import Callable
from datetime import UTC, datetime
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
from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.idempotency import IdempotencyScope, StoredResponse, run_idempotent
from nanobim_backend.app.issue_finding_status import get_issue_finding_status
from nanobim_backend.app.issues import (
    SEVERITIES,
    SOURCE_KINDS,
    add_issue_comment,
    build_filters,
    create_issue,
    export_issues,
    filter_hash,
    get_issue,
    get_issue_counts,
    list_issue_activity,
    list_issues,
    to_public_activity,
    to_public_comment,
    to_public_issue,
    transition_issue,
    update_issue,
)
from nanobim_backend.app.messages import CURSOR_INVALID, VALIDATION_FAILED
from nanobim_backend.app.ports import IssueFilters, IssueRow
from nanobim_backend.domain.capabilities import (
    ISSUE_MANAGE,
    ISSUE_VERIFY,
    MEMBER_WRITE,
    PROJECT_READ,
)
from nanobim_backend.domain.cursor import CursorBinding, encode_cursor
from nanobim_backend.domain.etag import make_etag

router = APIRouter(prefix="/v2")

MAX_QUERY_LENGTH = 200
_BOOLEANS = {"true": True, "false": False}


def _bad(path: str, code: str, message: str) -> AppError:
    return AppError(400, VALIDATION_FAILED, message, False, (FieldError(path, code, message),))


def _unprocessable(path: str, code: str, message: str) -> AppError:
    return AppError(422, VALIDATION_FAILED, message, False, (FieldError(path, code, message),))


def _uuid(
    raw: str | None, path: str, error: Callable[[str, str, str], AppError] = _bad
) -> uuid.UUID | None:
    if raw is None:
        return None
    try:
        parsed = uuid.UUID(raw)
        if str(parsed) != raw.lower():
            raise ValueError(raw)
        return parsed
    except ValueError:
        raise error(path, "format", "invalid uuid") from None


def _after(position: tuple[str, ...]) -> tuple[datetime, uuid.UUID]:
    try:
        if len(position) != 2:
            raise ValueError(position)
        return datetime.fromisoformat(position[0]), uuid.UUID(position[1])
    except ValueError:
        raise AppError(422, CURSOR_INVALID, "cursor is invalid", False) from None


def _parse_filters(
    q: str | None,
    status: str | None,
    discipline: str | None,
    assigneeId: str | None,
    severity: str | None,
    overdue: str | None,
    createdBy: str | None,
    awaitingMyReview: str | None,
    sourceRevisionId: str | None,
    sourceKind: str | None = None,
    open: str | None = None,
) -> IssueFilters:
    if q is not None and len(q) > MAX_QUERY_LENGTH:
        raise _bad("/query/q", "maxLength", "q must be at most 200 characters")
    if severity is not None and severity not in SEVERITIES:
        raise _bad("/query/severity", "enum", "severity must be LOW, MEDIUM, HIGH or CRITICAL")
    if overdue is not None and overdue not in _BOOLEANS:
        raise _bad("/query/overdue", "type", "overdue must be true or false")
    if awaitingMyReview is not None and awaitingMyReview not in _BOOLEANS:
        raise _unprocessable(
            "/query/awaitingMyReview", "type", "awaitingMyReview must be true or false"
        )
    if sourceKind is not None and sourceKind not in SOURCE_KINDS:
        raise _unprocessable(
            "/query/sourceKind", "enum", "sourceKind must be MODEL, DOCUMENT or GENERAL"
        )
    if open is not None and open not in _BOOLEANS:
        raise _unprocessable("/query/open", "type", "open must be true or false")
    return build_filters(
        q,
        status,
        discipline,
        _uuid(assigneeId, "/query/assigneeId"),
        severity,
        _uuid(sourceRevisionId, "/query/sourceRevisionId"),
        None if overdue is None else _BOOLEANS[overdue],
        _uuid(createdBy, "/query/createdBy", _unprocessable),
        awaitingMyReview is not None and _BOOLEANS[awaitingMyReview],
        sourceKind,
        None if open is None else _BOOLEANS[open],
    )


def _public(row: IssueRow, scope: ProjectScope) -> dict[str, object]:
    return to_public_issue(row, scope.user_id, scope.capabilities, scope.project_archived)


@router.get("/projects/{projectId}/issues", operation_id="listIssues")
def list_issues_route(
    request: Request,
    response: Response,
    scope: Annotated[
        ProjectScope, Depends(require_project_capability(PROJECT_READ, allow_archived=True))
    ],
    params: Annotated[PageParams, Depends(page_params)],
    q: str | None = None,
    status: str | None = None,
    discipline: str | None = None,
    assigneeId: str | None = None,
    severity: str | None = None,
    overdue: str | None = None,
    createdBy: str | None = None,
    awaitingMyReview: str | None = None,
    sourceRevisionId: str | None = None,
    sourceKind: str | None = None,
    open: str | None = None,
) -> dict[str, object]:
    filters = _parse_filters(
        q,
        status,
        discipline,
        assigneeId,
        severity,
        overdue,
        createdBy,
        awaitingMyReview,
        sourceRevisionId,
        sourceKind,
        open,
    )
    binding = CursorBinding(
        "listIssues",
        str(scope.tenant_id),
        str(scope.user_id),
        str(scope.project_id),
        filter_hash(filters),
        None,
    )
    secret = request.app.state.settings.cursor_secret
    position = decode_page_cursor(secret, params, binding)
    after = None if position is None else _after(position)
    clock = getattr(request.app.state, "clock", None)
    now = datetime.now(UTC) if clock is None else clock()
    page = list_issues(
        request.app.state.uow_factory(),
        scope.tenant_id,
        scope.project_id,
        filters,
        after,
        params.limit,
        now,
        scope.user_id,
        ISSUE_VERIFY in scope.capabilities,
    )
    # Advisory only: clients must not use it as a precondition.
    revision = max((r.revision for r in page.rows), default=0)
    response.headers["ETag"] = make_etag("issue-list", str(scope.project_id), revision)
    next_cursor = None
    if page.next_position is not None:
        created_at, issue_id = page.next_position
        next_cursor = encode_cursor(secret, binding, (created_at.isoformat(), str(issue_id)))
    return {
        "items": [_public(r, scope) for r in page.rows],
        "nextCursor": next_cursor,
    }


@router.get("/projects/{projectId}/issue-counts", operation_id="getIssueCounts")
def get_issue_counts_route(
    request: Request,
    scope: Annotated[
        ProjectScope, Depends(require_project_capability(PROJECT_READ, allow_archived=True))
    ],
    sourceKind: str | None = None,
    open: str | None = None,
) -> dict[str, object]:
    filters = _parse_filters(
        None, None, None, None, None, None, None, None, None, sourceKind=sourceKind, open=open
    )
    clock = getattr(request.app.state, "clock", None)
    now = datetime.now(UTC) if clock is None else clock()
    return get_issue_counts(
        request.app.state.uow_factory(),
        scope.tenant_id,
        scope.project_id,
        now,
        scope.user_id,
        ISSUE_VERIFY in scope.capabilities,
        filters,
    )


@router.get("/projects/{projectId}/issues/export", operation_id="exportIssues")
def export_issues_route(
    request: Request,
    scope: Annotated[
        ProjectScope, Depends(require_project_capability(PROJECT_READ, allow_archived=True))
    ],
    q: str | None = None,
    status: str | None = None,
    discipline: str | None = None,
    assigneeId: str | None = None,
    severity: str | None = None,
    overdue: str | None = None,
    createdBy: str | None = None,
    awaitingMyReview: str | None = None,
    sourceRevisionId: str | None = None,
    sourceKind: str | None = None,
    open: str | None = None,
) -> Response:
    errors = tuple(
        FieldError(f"/query/{name}", "additionalProperties", f"{name} is not accepted")
        for name in ("cursor", "limit")
        if name in request.query_params
    )
    if errors:
        raise AppError(422, VALIDATION_FAILED, "unsupported query parameter", False, errors)
    filters = _parse_filters(
        q,
        status,
        discipline,
        assigneeId,
        severity,
        overdue,
        createdBy,
        awaitingMyReview,
        sourceRevisionId,
        sourceKind,
        open,
    )
    clock = getattr(request.app.state, "clock", None)
    now = datetime.now(UTC) if clock is None else clock()
    result = export_issues(
        request.app.state.uow_factory(),
        scope,
        filters,
        now,
        ISSUE_VERIFY in scope.capabilities,
        request_correlation_id(request),
    )
    return Response(
        result.body,
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{result.filename}"'},
    )


@router.get("/projects/{projectId}/issues/{issueId}", operation_id="getIssue")
def get_issue_route(
    issueId: str,
    request: Request,
    response: Response,
    scope: Annotated[
        ProjectScope, Depends(require_project_capability(PROJECT_READ, allow_archived=True))
    ],
) -> dict[str, object]:
    issue_id = _uuid(issueId, "/path/issueId")
    if issue_id is None:
        raise AssertionError("path parameter is always present")
    row = get_issue(request.app.state.uow_factory(), scope.tenant_id, scope.project_id, issue_id)
    response.headers["ETag"] = make_etag("issue", str(row.id), row.revision)
    return _public(row, scope)


def _activity_limit(raw: str) -> int:
    try:
        value = int(raw)
    except ValueError:
        value = 0
    if not 1 <= value <= 100:
        raise _unprocessable("/query/limit", "range", "limit must be an integer between 1 and 100")
    return value


@router.get("/projects/{projectId}/issues/{issueId}/activity", operation_id="listIssueActivity")
def list_issue_activity_route(
    issueId: str,
    request: Request,
    scope: Annotated[
        ProjectScope, Depends(require_project_capability(PROJECT_READ, allow_archived=True))
    ],
    limit: str = "50",
    cursor: str | None = None,
) -> dict[str, object]:
    issue_id = _uuid(issueId, "/path/issueId")
    if issue_id is None:
        raise AssertionError("path parameter is always present")
    size = _activity_limit(limit)
    binding = CursorBinding(
        "listIssueActivity",
        str(scope.tenant_id),
        str(scope.user_id),
        str(issue_id),
        "",
        None,
    )
    secret = request.app.state.settings.cursor_secret
    position = decode_page_cursor(secret, PageParams(size, cursor), binding)
    after = None if position is None else _after(position)
    rows, next_position = list_issue_activity(
        request.app.state.uow_factory(), scope.tenant_id, scope.project_id, issue_id, after, size
    )
    next_cursor = None
    if next_position is not None:
        at, event_id = next_position
        next_cursor = encode_cursor(secret, binding, (at.isoformat(), str(event_id)))
    return {"items": [to_public_activity(r) for r in rows], "nextCursor": next_cursor}


@router.get(
    "/projects/{projectId}/issues/{issueId}/finding-status", operation_id="getIssueFindingStatus"
)
def get_issue_finding_status_route(
    issueId: str,
    request: Request,
    scope: Annotated[
        ProjectScope, Depends(require_project_capability(PROJECT_READ, allow_archived=True))
    ],
) -> dict[str, object]:
    issue_id = _uuid(issueId, "/path/issueId")
    if issue_id is None:
        raise AssertionError("path parameter is always present")
    return get_issue_finding_status(
        request.app.state.uow_factory(), scope.tenant_id, scope.project_id, issue_id
    )


@router.post("/projects/{projectId}/issues", operation_id="createIssue", status_code=201)
async def create_issue_route(
    request: Request,
    scope: Annotated[ProjectScope, Depends(require_project_capability(ISSUE_MANAGE))],
    key: Annotated[uuid.UUID, Depends(idempotency_key)],
) -> JSONResponse:
    try:
        body = await request.json()
    except ValueError:
        body = None
    registry = request.app.state.contracts
    schema = registry.operation("createIssue").request_schema
    if schema is None:
        raise AssertionError("createIssue has no request schema")
    errors = registry.validate(schema, body)
    if errors:
        raise AppError(400, VALIDATION_FAILED, "invalid request body", False, tuple(errors))
    correlation_id = request_correlation_id(request)
    uow = request.app.state.uow_factory()

    def execute() -> StoredResponse:
        row = create_issue(uow, scope, body, correlation_id)
        return StoredResponse(
            201,
            _public(row, scope),
            {"ETag": make_etag("issue", str(row.id), row.revision)},
        )

    stored = await run_in_threadpool(
        run_idempotent,
        uow,
        IdempotencyScope(
            str(scope.tenant_id),
            str(scope.user_id),
            "createIssue",
            {"projectId": str(scope.project_id)},
        ),
        key,
        body,
        execute,
    )
    return JSONResponse(stored.body, status_code=stored.status_code, headers=dict(stored.headers))


@router.post("/projects/{projectId}/issues/{issueId}/transitions", operation_id="transitionIssue")
async def transition_issue_route(
    issueId: str,
    request: Request,
    scope: Annotated[ProjectScope, Depends(require_project_capability(MEMBER_WRITE))],
    key: Annotated[uuid.UUID, Depends(idempotency_key)],
    if_match: Annotated[str, Depends(require_if_match())],
) -> JSONResponse:
    issue_id = _uuid(issueId, "/path/issueId")
    if issue_id is None:
        raise AssertionError("path parameter is always present")
    try:
        body = await request.json()
    except ValueError:
        body = None
    registry = request.app.state.contracts
    schema = registry.operation("transitionIssue").request_schema
    if schema is None:
        raise AssertionError("transitionIssue has no request schema")
    errors = registry.validate(schema, body)
    if errors:
        raise AppError(400, VALIDATION_FAILED, "invalid request body", False, tuple(errors))
    correlation_id = request_correlation_id(request)
    uow = request.app.state.uow_factory()

    def execute() -> StoredResponse:
        row = transition_issue(uow, scope, issue_id, if_match, body, correlation_id)
        return StoredResponse(
            200,
            _public(row, scope),
            {"ETag": make_etag("issue", str(row.id), row.revision)},
        )

    stored = await run_in_threadpool(
        run_idempotent,
        uow,
        IdempotencyScope(
            str(scope.tenant_id),
            str(scope.user_id),
            "transitionIssue",
            {"projectId": str(scope.project_id), "issueId": str(issue_id)},
        ),
        key,
        body,
        execute,
    )
    return JSONResponse(stored.body, status_code=stored.status_code, headers=dict(stored.headers))


@router.post(
    "/projects/{projectId}/issues/{issueId}/comments",
    operation_id="addIssueComment",
    status_code=201,
)
async def add_issue_comment_route(
    issueId: str,
    request: Request,
    scope: Annotated[ProjectScope, Depends(require_project_capability(MEMBER_WRITE))],
    key: Annotated[uuid.UUID, Depends(idempotency_key)],
    if_match: Annotated[str, Depends(require_if_match())],
) -> JSONResponse:
    issue_id = _uuid(issueId, "/path/issueId")
    if issue_id is None:
        raise AssertionError("path parameter is always present")
    try:
        body = await request.json()
    except ValueError:
        body = None
    registry = request.app.state.contracts
    schema = registry.operation("addIssueComment").request_schema
    if schema is None:
        raise AssertionError("addIssueComment has no request schema")
    errors = registry.validate(schema, body)
    if errors:
        raise AppError(400, VALIDATION_FAILED, "invalid request body", False, tuple(errors))
    correlation_id = request_correlation_id(request)
    uow = request.app.state.uow_factory()

    def execute() -> StoredResponse:
        comment, issue = add_issue_comment(uow, scope, issue_id, if_match, body, correlation_id)
        return StoredResponse(
            201,
            to_public_comment(comment),
            {"ETag": make_etag("issue", str(issue.id), issue.revision)},
        )

    stored = await run_in_threadpool(
        run_idempotent,
        uow,
        IdempotencyScope(
            str(scope.tenant_id),
            str(scope.user_id),
            "addIssueComment",
            {"projectId": str(scope.project_id), "issueId": str(issue_id)},
        ),
        key,
        body,
        execute,
    )
    return JSONResponse(stored.body, status_code=stored.status_code, headers=dict(stored.headers))


@router.patch("/projects/{projectId}/issues/{issueId}", operation_id="updateIssue")
async def update_issue_route(
    issueId: str,
    request: Request,
    scope: Annotated[ProjectScope, Depends(require_project_capability(PROJECT_READ))],
    key: Annotated[uuid.UUID, Depends(idempotency_key)],
    if_match: Annotated[str, Depends(require_if_match())],
) -> JSONResponse:
    issue_id = _uuid(issueId, "/path/issueId")
    if issue_id is None:
        raise AssertionError("path parameter is always present")
    try:
        body = await request.json()
    except ValueError:
        body = None
    registry = request.app.state.contracts
    schema = registry.operation("updateIssue").request_schema
    if schema is None:
        raise AssertionError("updateIssue has no request schema")
    clock = getattr(request.app.state, "clock", None)
    now: datetime = datetime.now(UTC) if clock is None else clock()
    correlation_id = request_correlation_id(request)
    uow = request.app.state.uow_factory()

    def execute() -> StoredResponse:
        row = update_issue(
            uow,
            scope,
            issue_id,
            if_match,
            body,
            correlation_id,
            now,
            lambda candidate: registry.validate(schema, candidate),
        )
        return StoredResponse(
            200,
            _public(row, scope),
            {"ETag": make_etag("issue", str(row.id), row.revision)},
        )

    stored = await run_in_threadpool(
        run_idempotent,
        uow,
        IdempotencyScope(
            str(scope.tenant_id),
            str(scope.user_id),
            "updateIssue",
            {"projectId": str(scope.project_id), "issueId": str(issue_id)},
        ),
        key,
        body,
        execute,
    )
    return JSONResponse(stored.body, status_code=stored.status_code, headers=dict(stored.headers))
