"""FastAPI dependency factory enforcing project capabilities on ``/projects/{projectId}`` routes."""

from __future__ import annotations

import uuid
from collections.abc import Callable
from typing import Annotated

from fastapi import Depends, Request

from nanobim_backend.api.auth import current_principal
from nanobim_backend.app.auth import Principal
from nanobim_backend.app.authorization import ProjectScope, authorize_project
from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.messages import VALIDATION_FAILED


def _project_id(request: Request) -> uuid.UUID:
    raw = request.path_params.get("projectId")
    try:
        if not isinstance(raw, str):
            raise ValueError(raw)
        parsed = uuid.UUID(raw)
        if str(parsed) != raw.lower():
            raise ValueError(raw)
        return parsed
    except ValueError:
        raise AppError(
            400,
            VALIDATION_FAILED,
            "malformed projectId",
            False,
            field_errors=(FieldError("/path/projectId", "format", "invalid uuid"),),
        ) from None


def require_project_capability(
    capability: str, allow_archived: bool = False
) -> Callable[..., ProjectScope]:
    def dependency(
        request: Request, principal: Annotated[Principal, Depends(current_principal)]
    ) -> ProjectScope:
        project_id = _project_id(request)
        uow = request.app.state.uow_factory()
        return authorize_project(
            uow, principal, project_id, capability, allow_archived=allow_archived
        )

    return dependency


__all__ = ["require_project_capability"]
