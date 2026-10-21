"""Generic job status endpoint."""

from __future__ import annotations

import uuid
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Request, Response

from nanobim_backend.api.authorization import require_project_capability
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.jobs import to_public_job
from nanobim_backend.app.messages import NOT_FOUND, VALIDATION_FAILED
from nanobim_backend.domain.capabilities import PROJECT_READ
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
) -> dict[str, Any]:
    job_id = _job_id(jobId)
    uow = request.app.state.uow_factory()
    with uow:
        row = uow.jobs.get_job(scope.tenant_id, scope.project_id, job_id)
    if row is None:
        raise AppError(404, NOT_FOUND, "job not found", False)
    response.headers["ETag"] = make_etag("job", str(job_id), int(str(row["revision"])))
    return to_public_job(row)
