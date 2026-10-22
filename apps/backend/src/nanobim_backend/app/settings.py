"""Settings scope helpers."""

from __future__ import annotations

import uuid

from nanobim_backend.app.auth import Principal
from nanobim_backend.app.errors import AppError
from nanobim_backend.app.identity import org_capabilities, resolve_caller
from nanobim_backend.app.messages import FORBIDDEN, NOT_FOUND
from nanobim_backend.app.ports import SettingsScopeRow, UnitOfWork
from nanobim_backend.domain.capabilities import (
    ORG_ADMIN,
    PROJECT_MANAGE,
    PROJECT_READ,
    capabilities_for_roles,
)

USER = "USER"
TENANT = "TENANT"
PROJECT = "PROJECT"


def ensure_caller_scopes(
    uow: UnitOfWork, tenant_id: uuid.UUID, user_id: uuid.UUID
) -> tuple[uuid.UUID, uuid.UUID]:
    """Return ``(user_scope_id, tenant_scope_id)``, creating the rows on first use.
    Call inside the caller's ``with uow:``."""
    user_scope = uow.settings_scopes.ensure(tenant_id, USER, user_id)
    tenant_scope = uow.settings_scopes.ensure(tenant_id, TENANT, tenant_id)
    return user_scope.id, tenant_scope.id


def _not_found() -> AppError:
    return AppError(404, NOT_FOUND, "settings scope not found", False)


def authorize_scope(
    uow: UnitOfWork, caller: Principal, scope_id: uuid.UUID, write: bool
) -> SettingsScopeRow:
    """Return the scope row the caller may read (or write); the access rule depends on its kind.

    A missing row, a foreign tenant, another user's USER row and a missing or inactive project
    membership are indistinguishable (404). Archived projects stay readable.
    """
    with uow:
        user = resolve_caller(uow, caller)
        row = uow.settings_scopes.get(user.tenant_id, scope_id)
        if row is None:
            raise _not_found()
        if row.kind == USER:
            if row.owner_id != user.user_id:
                raise _not_found()
        elif row.kind == TENANT:
            if write and ORG_ADMIN not in org_capabilities(caller):
                raise AppError(403, FORBIDDEN, "capability denied", False)
        elif row.kind == PROJECT:
            membership = uow.scopes.project_membership(user.tenant_id, row.owner_id, user.user_id)
            if membership is None or not membership.active:
                raise _not_found()
            needed = PROJECT_MANAGE if write else PROJECT_READ
            if needed not in capabilities_for_roles(membership.roles):
                raise AppError(403, FORBIDDEN, "capability denied", False)
        else:
            raise _not_found()
        return row
