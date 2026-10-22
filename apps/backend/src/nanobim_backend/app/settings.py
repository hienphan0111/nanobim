"""Settings scope helpers."""

from __future__ import annotations

import uuid

from nanobim_backend.app.ports import UnitOfWork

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
