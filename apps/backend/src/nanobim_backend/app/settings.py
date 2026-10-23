"""Settings scope helpers."""

from __future__ import annotations

import uuid
from collections.abc import Mapping, Sequence

from nanobim_backend.app.audit import record_audit
from nanobim_backend.app.auth import Principal
from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.identity import org_capabilities, resolve_caller
from nanobim_backend.app.messages import (
    FORBIDDEN,
    NOT_FOUND,
    PRECONDITION_FAILED_STALE,
    PROJECT_ARCHIVED,
    VALIDATION_FAILED,
)
from nanobim_backend.app.ports import SettingsScopeRow, UnitOfWork
from nanobim_backend.domain.capabilities import (
    ORG_ADMIN,
    PROJECT_MANAGE,
    PROJECT_READ,
    capabilities_for_roles,
)
from nanobim_backend.domain.etag import make_etag, matches
from nanobim_backend.domain.settings import (
    effective_hash,
    merge_values,
    public_values,
    validate_save,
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


def _check_access(
    uow: UnitOfWork,
    tenant_id: uuid.UUID,
    user_id: uuid.UUID,
    caller: Principal,
    row: SettingsScopeRow,
    write: bool,
) -> None:
    if row.kind == USER:
        if row.owner_id != user_id:
            raise _not_found()
    elif row.kind == TENANT:
        if write and ORG_ADMIN not in org_capabilities(caller):
            raise AppError(403, FORBIDDEN, "capability denied", False)
    elif row.kind == PROJECT:
        membership = uow.scopes.project_membership(tenant_id, row.owner_id, user_id)
        if membership is None or not membership.active:
            raise _not_found()
        needed = PROJECT_MANAGE if write else PROJECT_READ
        if needed not in capabilities_for_roles(membership.roles):
            raise AppError(403, FORBIDDEN, "capability denied", False)
    else:
        raise _not_found()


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
        _check_access(uow, user.tenant_id, user.user_id, caller, row, write)
        return row


def to_public_settings(row: SettingsScopeRow) -> dict[str, object]:
    """The ``settings.json`` wire form."""
    values = public_values(row.kind, row.values)
    return {
        "scopeId": str(row.id),
        "revision": row.revision,
        "values": values,
        "credentialRefs": [],
        "effectiveHash": effective_hash(values),
    }


def save_settings(
    uow: UnitOfWork,
    caller: Principal,
    scope_id: uuid.UUID,
    if_match: str,
    body_scope: str,
    changes: Sequence[Mapping[str, object]],
    credential_refs: Sequence[object],
    correlation_id: uuid.UUID | str,
) -> SettingsScopeRow:
    """Merge ``changes`` into the scope and bump its revision. Call inside ``with uow:``.

    Locks the row first, then decides authorization, archive state and the precondition under the
    lock. The audit row carries the changed keys and the revision, never values.
    """
    user = resolve_caller(uow, caller)
    # Canonical lock order: project (PROJECT scopes only), scope row, caller membership, caller
    # user. The unlocked read only finds which project to lock first; the scope is then locked
    # and its identity re-checked.
    peek = uow.settings_scopes.get(user.tenant_id, scope_id)
    if peek is None:
        raise _not_found()
    project_id = peek.owner_id if peek.kind == PROJECT else None
    project = None
    if project_id is not None:
        project = uow.members.lock_project(user.tenant_id, project_id)
        if project is None:
            raise _not_found()
    row = uow.settings_scopes.lock(user.tenant_id, scope_id)
    if row is None or row.kind != peek.kind or row.owner_id != peek.owner_id:
        raise _not_found()
    # Everything below is decided from the locked state: membership, roles and the caller's
    # active flag are re-read now, not taken from before the locks were acquired.
    if project_id is not None:
        locked = uow.scopes.lock_membership(user.tenant_id, project_id, user.user_id)
        if locked is None or not locked.active:
            raise _not_found()
    if not uow.scopes.lock_active_user(user.tenant_id, user.user_id):
        raise _not_found()
    _check_access(uow, user.tenant_id, user.user_id, caller, row, write=True)
    if project is not None and project.archived:
        raise AppError(409, PROJECT_ARCHIVED, "project is archived", False)
    if not matches(if_match, make_etag("settings", str(row.id), row.revision)):
        raise AppError(
            409,
            PRECONDITION_FAILED_STALE,
            "If-Match does not match current ETag",
            False,
            details={"currentRevision": row.revision},
        )
    problems = validate_save(row.kind, body_scope, changes, credential_refs)
    if problems:
        raise AppError(
            422,
            VALIDATION_FAILED,
            "settings body is invalid",
            False,
            tuple(FieldError(path, code, "") for path, code in problems),
        )
    new_revision = row.revision + 1
    saved = uow.settings_scopes.update_values(
        user.tenant_id, scope_id, merge_values(row.values, changes), new_revision
    )
    if saved is None:
        raise _not_found()
    record_audit(
        uow,
        scope_or_ids=(user.tenant_id, project_id, user.user_id),
        action="saveSettings",
        entity_id=scope_id,
        entity_revision=new_revision,
        correlation_id=correlation_id,
        reason="keys: " + ",".join(str(c["key"]) for c in changes),
    )
    return saved
