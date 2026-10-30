"""Generic job status and cancel endpoints."""

from __future__ import annotations

import uuid
from collections.abc import Mapping
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Request, Response
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool

from nanobim_backend.api.authorization import require_project_capability
from nanobim_backend.api.conditional import check_precondition, require_if_match
from nanobim_backend.api.idempotency import idempotency_key
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.idempotency import IdempotencyScope, StoredResponse, run_idempotent
from nanobim_backend.app.job_cancel_hooks import run_post_commit
from nanobim_backend.app.job_cancel_types import CancelSettlement
from nanobim_backend.app.jobs import cancel_job_in_uow, to_public_job
from nanobim_backend.app.messages import NOT_FOUND, VALIDATION_FAILED
from nanobim_backend.domain.capabilities import MEMBER_WRITE, PROJECT_READ
from nanobim_backend.domain.etag import make_etag

router = APIRouter(prefix="/v2")


def job_location(project_id: uuid.UUID | str, job_id: uuid.UUID | str) -> str:
    return f"/v2/projects/{project_id}/jobs/{job_id}"


def _job_id(raw: str) -> uuid.UUID:
    try:
        parsed = uuid.UUID(raw)
        if str(parsed) != raw.lower():
            raise ValueError(raw)
        return parsed
    except ValueError:
        raise AppError(
            400,
            VALIDATION_FAILED,
            "malformed jobId",
            False,
            field_errors=(FieldError("/path/jobId", "format", "invalid uuid"),),
        ) from None


@router.get("/projects/{projectId}/jobs/{jobId}", operation_id="getJob")
def get_job(
    jobId: str,
    request: Request,
    response: Response,
    scope: Annotated[ProjectScope, Depends(require_project_capability(PROJECT_READ))],
) -> dict[str, object]:
    job_id = _job_id(jobId)
    uow = request.app.state.uow_factory()
    with uow:
        row = uow.jobs.get_job(scope.tenant_id, scope.project_id, job_id)
    if row is None:
        raise AppError(404, NOT_FOUND, "job not found", False)
    response.headers["ETag"] = make_etag("job", str(job_id), int(str(row["revision"])))
    return to_public_job(row)


@router.post("/projects/{projectId}/jobs/{jobId}/cancel", operation_id="cancelJob", status_code=202)
async def cancel_job(
    jobId: str,
    request: Request,
    scope: Annotated[ProjectScope, Depends(require_project_capability(MEMBER_WRITE))],
    key: Annotated[uuid.UUID, Depends(idempotency_key)],
    if_match: Annotated[str, Depends(require_if_match())],
) -> JSONResponse:
    job_id = _job_id(jobId)
    try:
        body = await request.json()
    except ValueError:
        body = None
    registry = request.app.state.contracts
    schema = registry.operation("cancelJob").request_schema
    if schema is None:
        raise AssertionError("cancelJob has no request schema")
    errors = registry.validate(schema, body)
    if errors:
        raise AppError(400, VALIDATION_FAILED, "invalid request body", False, tuple(errors))
    reason = str(body["reason"])
    uow = request.app.state.uow_factory()
    settlements: list[CancelSettlement] = []

    def execute() -> StoredResponse:
        def precondition(row: Mapping[str, Any]) -> None:
            check_precondition(if_match, make_etag("job", str(job_id), int(str(row["revision"]))))

        updated = cancel_job_in_uow(
            uow,
            scope.tenant_id,
            scope.project_id,
            job_id,
            reason,
            precondition,
            actor_id=scope.user_id,
            settlements=settlements,
        )
        return StoredResponse(
            202,
            to_public_job(updated),
            {
                "ETag": make_etag("job", str(job_id), int(str(updated["revision"]))),
                "Location": job_location(scope.project_id, job_id),
            },
        )

    # The body is read asynchronously; the blocking DB work (row lock wait included) must not
    # stall the event loop.
    stored = await run_in_threadpool(
        run_idempotent,
        uow,
        IdempotencyScope(
            str(scope.tenant_id),
            str(scope.user_id),
            "cancelJob",
            {"projectId": str(scope.project_id), "jobId": str(job_id)},
        ),
        key,
        body,
        execute,
    )
    run_post_commit(request.app.state.object_store, settlements)
    return JSONResponse(stored.body, status_code=stored.status_code, headers=dict(stored.headers))
