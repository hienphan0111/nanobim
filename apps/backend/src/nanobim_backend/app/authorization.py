"""Project-scoped authorization: tenant, membership, archive state and capability, in one place."""

from __future__ import annotations

import uuid
from dataclasses import dataclass

from nanobim_backend.app.auth import Principal
from nanobim_backend.app.errors import AppError
from nanobim_backend.app.identity import resolve_caller
from nanobim_backend.app.messages import FORBIDDEN, NOT_FOUND, PROJECT_ARCHIVED
from nanobim_backend.app.ports import UnitOfWork
from nanobim_backend.domain.capabilities import READ_CAPABILITIES, effective_capabilities


@dataclass(frozen=True)
class ProjectScope:
    tenant_id: uuid.UUID
    project_id: uuid.UUID
    user_id: uuid.UUID
    capabilities: frozenset[str]
    project_archived: bool = False


def authorize_project(
    uow: UnitOfWork,
    principal: Principal,
    project_id: uuid.UUID,
    capability: str,
    *,
    allow_archived: bool = False,
) -> ProjectScope:
    """Resolve the caller's scope for ``project_id`` and require ``capability``.

    The tenant comes from the token issuer, never from the client. Membership is read on every call.
    A missing project, a foreign tenant and a missing/inactive membership are indistinguishable.
    """
    with uow:
        user = resolve_caller(uow, principal)
        membership = uow.scopes.project_membership(user.tenant_id, project_id, user.user_id)
    if membership is None or not membership.active:
        raise AppError(404, NOT_FOUND, "project not found", False)
    if membership.project_archived and not allow_archived and capability not in READ_CAPABILITIES:
        raise AppError(409, PROJECT_ARCHIVED, "project is archived", False)
    capabilities = effective_capabilities(membership.roles, membership.granted)
    if capability not in capabilities:
        raise AppError(403, FORBIDDEN, "capability denied", False)
    return ProjectScope(
        user.tenant_id, project_id, user.user_id, capabilities, membership.project_archived
    )
