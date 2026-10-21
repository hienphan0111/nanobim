"""Project read use cases and the public projection."""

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
from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.messages import NOT_FOUND, PROJECT_CODE_CONFLICT, VALIDATION_FAILED
from nanobim_backend.app.ports import ProjectFilters, ProjectRow, UnitOfWork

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
    project_id = uuid.uuid4()
    row = uow.projects.insert(
        project_id,
        caller.tenant_id,
        code=code,
        code_normalized=code.casefold(),
        name=str(body["name"]),
        owner_id=owner_id,
        mode=str(body["mode"]),
        phase=body.get("phase"),
        timezone=timezone,
        start_date=start,
        end_date=end,
    )
    if row is None:
        raise AppError(409, PROJECT_CODE_CONFLICT, "project code already exists", False)
    uow.members.save(
        caller.tenant_id, project_id, caller.user_id, (MANAGER_ROLE,), True, exists=False
    )
    record_audit(
        uow,
        scope_or_ids=(caller.tenant_id, project_id, caller.user_id),
        action="createProject",
        entity_id=project_id,
        entity_revision=row.revision,
        correlation_id=correlation_id,
    )
    return row
