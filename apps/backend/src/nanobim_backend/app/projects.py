"""Project use cases (read, create, update, archive) and the public projection."""

from __future__ import annotations

import hashlib
import json
import uuid
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import date, datetime
from typing import Any
from zoneinfo import available_timezones

from nanobim_backend.app.audit import record_audit
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.messages import (
    FORBIDDEN,
    NOT_FOUND,
    PRECONDITION_FAILED_STALE,
    PROJECT_ARCHIVED,
    PROJECT_CODE_CONFLICT,
    VALIDATION_FAILED,
)
from nanobim_backend.app.ports import ProjectFilters, ProjectRow, UnitOfWork
from nanobim_backend.app.project_config import insert_initial, require_head
from nanobim_backend.domain.capabilities import PROJECT_MANAGE, capabilities_for_roles
from nanobim_backend.domain.etag import make_etag, matches
from nanobim_backend.domain.project_config import overrides_of

STATUS_ACTIVE = "ACTIVE"
STATUS_ARCHIVED = "ARCHIVED"


def _invalid(path: str, code: str, message: str) -> AppError:
    return AppError(422, VALIDATION_FAILED, message, False, (FieldError(path, code, message),))


def build_filters(
    q: str | None, status: str | None, discipline: str | None, phase: str | None
) -> ProjectFilters:
    """Validate list filters; ``status`` outside ACTIVE/ARCHIVED and ``discipline`` are 422."""
    if discipline:
        raise _invalid("/query/discipline", "invalid", "projects have no discipline")
    archived: bool | None = None
    if status:
        if status not in (STATUS_ACTIVE, STATUS_ARCHIVED):
            raise _invalid("/query/status", "enum", "status must be ACTIVE or ARCHIVED")
        archived = status == STATUS_ARCHIVED
    return ProjectFilters(q or None, phase or None, archived)


def filter_hash(filters: ProjectFilters) -> str:
    canonical = json.dumps([filters.q, filters.phase, filters.archived], separators=(",", ":"))
    return hashlib.sha256(canonical.encode()).hexdigest()


@dataclass(frozen=True)
class ProjectPage:
    rows: list[ProjectRow]
    next_position: tuple[datetime, uuid.UUID] | None


def list_member_projects(
    uow: UnitOfWork,
    tenant_id: uuid.UUID,
    user_id: uuid.UUID,
    filters: ProjectFilters,
    after: tuple[datetime, uuid.UUID] | None,
    limit: int,
) -> ProjectPage:
    with uow:
        rows = uow.projects.list_for_member(tenant_id, user_id, filters, after, limit + 1)
    if len(rows) <= limit:
        return ProjectPage(rows, None)
    page = rows[:limit]
    last = page[-1]
    return ProjectPage(page, (last.created_at, last.id))


def get_project(uow: UnitOfWork, tenant_id: uuid.UUID, project_id: uuid.UUID) -> ProjectRow:
    with uow:
        row = uow.projects.get(tenant_id, project_id)
    if row is None:
        raise AppError(404, NOT_FOUND, "project not found", False)
    return row


def to_public_project(row: ProjectRow) -> dict[str, str | int | bool]:
    """Project a ``projects`` row to exactly the ``project.json`` properties."""
    public: dict[str, str | int | bool] = {
        "id": str(row.id),
        "code": row.code,
        "name": row.name,
        "ownerId": str(row.owner_id),
        "mode": row.mode,
        "timezone": row.timezone,
        "archived": row.archived_at is not None,
        "revision": row.revision,
        "settingsScopeId": str(row.settings_scope_id),
    }
    if row.phase is not None:
        public["phase"] = row.phase
    if row.start_date is not None:
        public["startDate"] = row.start_date.isoformat()
    if row.end_date is not None:
        public["endDate"] = row.end_date.isoformat()
    return public


@dataclass(frozen=True)
class Caller:
    tenant_id: uuid.UUID
    user_id: uuid.UUID


MANAGER_ROLE = "PROJECT_MANAGER"


def _body_invalid(field: str, code: str, message: str) -> AppError:
    return _invalid(f"/body/{field}", code, message)


def _insert_with_manager(
    uow: UnitOfWork,
    caller: Caller,
    correlation_id: uuid.UUID | str,
    *,
    code: str,
    name: str,
    owner_id: uuid.UUID,
    mode: str,
    phase: str | None,
    timezone: str,
    start_date: date | None,
    end_date: date | None,
    overrides: Mapping[str, object],
    action: str = "createProject",
    reason: str | None = None,
) -> ProjectRow:
    """Insert the project, its scope and config sequence 1 (from ``overrides``), make the caller
    its only ``PROJECT_MANAGER`` and audit.

    ``code`` is already trimmed and non-blank. 409 ``PROJECT_CODE_CONFLICT`` on a duplicate.
    """
    project_id = uuid.uuid4()
    row = uow.projects.insert(
        project_id,
        caller.tenant_id,
        code=code,
        code_normalized=code.casefold(),
        name=name,
        owner_id=owner_id,
        mode=mode,
        phase=phase,
        timezone=timezone,
        start_date=start_date,
        end_date=end_date,
    )
    if row is None:
        raise AppError(409, PROJECT_CODE_CONFLICT, "project code already exists", False)
    insert_initial(uow, caller.tenant_id, project_id, caller.user_id, overrides)
    uow.members.save(
        caller.tenant_id, project_id, caller.user_id, (MANAGER_ROLE,), True, exists=False
    )
    record_audit(
        uow,
        scope_or_ids=(caller.tenant_id, project_id, caller.user_id),
        action=action,
        entity_id=project_id,
        entity_revision=row.revision,
        correlation_id=correlation_id,
        reason=reason,
    )
    return row


def create_project(
    uow: UnitOfWork, caller: Caller, body: Mapping[str, Any], correlation_id: uuid.UUID | str
) -> ProjectRow:
    """Create a project with the caller as its active ``PROJECT_MANAGER``, audited, atomically.
    Call inside the caller's ``with uow:``; any exception rolls all three writes back.

    ``body`` is already schema-valid. Raises 422 for semantic errors and 409
    ``PROJECT_CODE_CONFLICT`` for a duplicate normalized code in the tenant.
    """
    owner_id = uuid.UUID(str(body["ownerId"]))
    timezone = str(body["timezone"])
    if timezone not in available_timezones():
        raise _body_invalid("timezone", "invalid", "timezone must be an IANA name")
    start = date.fromisoformat(body["startDate"]) if "startDate" in body else None
    end = date.fromisoformat(body["endDate"]) if "endDate" in body else None
    if start is not None and end is not None and end < start:
        raise _body_invalid("endDate", "invalid", "endDate must not be before startDate")
    code = str(body["code"]).strip()
    if not code:
        raise _body_invalid("code", "minLength", "code must not be blank")
    if owner_id not in uow.members.active_tenant_users(caller.tenant_id, [owner_id]):
        raise _body_invalid("ownerId", "invalid", "owner must be an active user of the tenant")
    return _insert_with_manager(
        uow,
        caller,
        correlation_id,
        code=code,
        name=str(body["name"]),
        owner_id=owner_id,
        mode=str(body["mode"]),
        phase=body.get("phase"),
        timezone=timezone,
        start_date=start,
        end_date=end,
        overrides={},
    )


def _lock_for_manage(uow: UnitOfWork, scope: ProjectScope, if_match: str) -> ProjectRow:
    """Lock the project, then decide everything from the locked state: the caller's current
    membership and ``project.manage``, the archive state and the ``If-Match`` precondition.

    The route's earlier authorization only hides scope; it may be stale by now.
    """
    row = uow.projects.lock(scope.tenant_id, scope.project_id)
    if row is None:
        raise AppError(404, NOT_FOUND, "project not found", False)
    membership = uow.scopes.project_membership(scope.tenant_id, scope.project_id, scope.user_id)
    if membership is None or not membership.active:
        raise AppError(404, NOT_FOUND, "project not found", False)
    if row.archived_at is not None:
        raise AppError(409, PROJECT_ARCHIVED, "project is archived", False)
    if PROJECT_MANAGE not in capabilities_for_roles(membership.roles):
        raise AppError(403, FORBIDDEN, "capability denied", False)
    if not matches(if_match, make_etag("project", str(scope.project_id), row.revision)):
        raise AppError(
            409,
            PRECONDITION_FAILED_STALE,
            "If-Match does not match current ETag",
            False,
            details={"currentRevision": row.revision},
        )
    return row


def update_project(
    uow: UnitOfWork,
    scope: ProjectScope,
    if_match: str,
    body: Mapping[str, Any],
    correlation_id: uuid.UUID | str,
) -> ProjectRow:
    """Apply a partial update to the locked project, audited. Call inside ``with uow:``.

    ``body`` is already schema-valid. Date order is checked on the merged result; ``ownerId``
    is checked only when it changes (an existing owner who was deactivated must not block
    unrelated edits). A no-op PATCH still bumps the revision and writes audit.
    """
    current = _lock_for_manage(uow, scope, if_match)
    changes: dict[str, object] = {}
    if "code" in body:
        code = str(body["code"]).strip()
        if not code:
            raise _body_invalid("code", "minLength", "code must not be blank")
        changes["code"], changes["code_normalized"] = code, code.casefold()
    if "name" in body:
        changes["name"] = str(body["name"])
    if "mode" in body:
        changes["mode"] = str(body["mode"])
    if "phase" in body:
        changes["phase"] = str(body["phase"])
    if "timezone" in body:
        timezone = str(body["timezone"])
        if timezone not in available_timezones():
            raise _body_invalid("timezone", "invalid", "timezone must be an IANA name")
        changes["timezone"] = timezone
    start = date.fromisoformat(body["startDate"]) if "startDate" in body else current.start_date
    end = date.fromisoformat(body["endDate"]) if "endDate" in body else current.end_date
    if start is not None and end is not None and end < start:
        field = "endDate" if "endDate" in body else "startDate"
        raise _body_invalid(field, "invalid", "endDate must not be before startDate")
    if "startDate" in body:
        changes["start_date"] = start
    if "endDate" in body:
        changes["end_date"] = end
    if "ownerId" in body:
        owner_id = uuid.UUID(str(body["ownerId"]))
        if owner_id not in uow.members.active_tenant_users(scope.tenant_id, [owner_id]):
            raise _body_invalid("ownerId", "invalid", "owner must be an active user of the tenant")
        changes["owner_id"] = owner_id
    row = uow.projects.update(scope.tenant_id, scope.project_id, changes)
    if row is None:
        raise AppError(409, PROJECT_CODE_CONFLICT, "project code already exists", False)
    record_audit(
        uow,
        scope_or_ids=scope,
        action="updateProject",
        entity_id=scope.project_id,
        entity_revision=row.revision,
        correlation_id=correlation_id,
    )
    return row


def archive_project(
    uow: UnitOfWork,
    scope: ProjectScope,
    if_match: str,
    reason: str,
    correlation_id: uuid.UUID | str,
) -> ProjectRow:
    """Archive the locked project with the audited ``reason``. Call inside ``with uow:``."""
    _lock_for_manage(uow, scope, if_match)
    row = uow.projects.archive(scope.tenant_id, scope.project_id)
    record_audit(
        uow,
        scope_or_ids=scope,
        action="archiveProject",
        entity_id=scope.project_id,
        entity_revision=row.revision,
        correlation_id=correlation_id,
        reason=reason,
    )
    return row


def clone_project(
    uow: UnitOfWork,
    caller: Caller,
    source_project_id: uuid.UUID,
    body: Mapping[str, Any],
    if_match: str,
    correlation_id: uuid.UUID | str,
) -> ProjectRow:
    """Clone the project synchronously, audited. Call inside the caller's ``with uow:``.

    Lock order: source project FOR SHARE, source settings scope FOR SHARE, caller membership,
    caller user, owner user. Everything is decided from the locked state. The source may be
    archived.
    ``copyTemplates`` copies nothing yet (no templates exist) and is only recorded.
    """
    source = uow.projects.lock_shared(caller.tenant_id, source_project_id)
    if source is None:
        raise AppError(404, NOT_FOUND, "project not found", False)
    # Canonical lock order: project, settings scope, caller membership, caller user, owner user.
    # Everything below is decided from the locked state.
    copy_config = bool(body["copyConfig"])
    source_values = None
    if copy_config:
        source_scope = uow.settings_scopes.lock_shared(caller.tenant_id, source.settings_scope_id)
        if source_scope is None:
            raise RuntimeError(f"project {source_project_id} has no PROJECT settings scope")
        source_values = source_scope.values
    membership = uow.scopes.lock_membership(caller.tenant_id, source_project_id, caller.user_id)
    if membership is None or not membership.active:
        raise AppError(404, NOT_FOUND, "project not found", False)
    if not uow.scopes.lock_active_user(caller.tenant_id, caller.user_id):
        raise AppError(404, NOT_FOUND, "project not found", False)
    if PROJECT_MANAGE not in capabilities_for_roles(membership.roles):
        raise AppError(403, FORBIDDEN, "capability denied", False)
    if not matches(if_match, make_etag("project", str(source_project_id), source.revision)):
        raise AppError(
            409,
            PRECONDITION_FAILED_STALE,
            "If-Match does not match current ETag",
            False,
            details={"currentRevision": source.revision},
        )
    code = str(body["newCode"]).strip()
    if not code:
        raise _body_invalid("newCode", "minLength", "newCode must not be blank")
    name = str(body["newName"])
    if not name.strip():
        raise _body_invalid("newName", "minLength", "newName must not be blank")
    owner_id = (
        source.owner_id
        if uow.scopes.lock_active_user(caller.tenant_id, source.owner_id)
        else caller.user_id
    )
    copy_templates = bool(body["copyTemplates"])
    # Read after every lock above: the source project is held FOR SHARE, so no publish races.
    overrides = (
        overrides_of(require_head(uow, caller.tenant_id, source_project_id).values)
        if copy_config
        else {}
    )
    row = _insert_with_manager(
        uow,
        caller,
        correlation_id,
        code=code,
        name=name,
        owner_id=owner_id,
        mode=source.mode,
        phase=source.phase,
        timezone=source.timezone,
        start_date=source.start_date,
        end_date=source.end_date,
        overrides=overrides,
        action="cloneProject",
        reason=(
            f"source={source_project_id}; copyConfig={str(copy_config).lower()}; "
            f"copyTemplates={str(copy_templates).lower()}; templatesCopied=0"
        ),
    )
    if source_values is not None:
        target = uow.settings_scopes.get(caller.tenant_id, row.settings_scope_id)
        if target is None:
            raise RuntimeError(f"project {row.id} has no PROJECT settings scope")
        uow.settings_scopes.update_values(
            caller.tenant_id, row.settings_scope_id, source_values, target.revision + 1
        )
    return row
