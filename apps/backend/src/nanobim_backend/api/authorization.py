"""FastAPI dependency factory enforcing project capabilities on ``/projects/{projectId}`` routes."""

from __future__ import annotations

import uuid
from collections.abc import Callable
from dataclasses import dataclass
from typing import Annotated

from fastapi import Depends, Request

from nanobim_backend.api.auth import current_principal
from nanobim_backend.app.auth import Principal
from nanobim_backend.app.authorization import ProjectScope, authorize_project
from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.identity import org_capabilities, resolve_caller
from nanobim_backend.app.messages import FORBIDDEN, VALIDATION_FAILED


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


@dataclass(frozen=True)
class OrgScope:
    tenant_id: uuid.UUID
    user_id: uuid.UUID
    capabilities: frozenset[str]


def require_org_capability(capability: str) -> Callable[..., OrgScope]:
    """Org-level gate: 401 for an unknown/inactive caller, 403 without the capability."""

    def dependency(
        request: Request, principal: Annotated[Principal, Depends(current_principal)]
    ) -> OrgScope:
        uow = request.app.state.uow_factory()
        with uow:
            user = resolve_caller(uow, principal)
        capabilities = org_capabilities(principal)
        if capability not in capabilities:
            raise AppError(403, FORBIDDEN, "capability denied", False)
        return OrgScope(user.tenant_id, user.user_id, capabilities)

    return dependency


__all__ = ["OrgScope", "require_org_capability", "require_project_capability"]
