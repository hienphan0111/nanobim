"""Project read use cases and the public projection."""

from __future__ import annotations

import hashlib
import json
import uuid
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.messages import NOT_FOUND, VALIDATION_FAILED
from nanobim_backend.app.ports import ProjectFilters, UnitOfWork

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
    rows: list[Mapping[str, Any]]
    next_position: tuple[str, str] | None


def list_member_projects(
    uow: UnitOfWork,
    tenant_id: uuid.UUID,
    user_id: uuid.UUID,
    filters: ProjectFilters,
    after: tuple[str, str] | None,
    limit: int,
) -> ProjectPage:
    with uow:
        rows = uow.projects.list_for_member(tenant_id, user_id, filters, after, limit + 1)
    if len(rows) <= limit:
        return ProjectPage(rows, None)
    page = rows[:limit]
    last = page[-1]
    return ProjectPage(page, (last["created_at"].isoformat(), str(last["id"])))


def get_project(uow: UnitOfWork, tenant_id: uuid.UUID, project_id: uuid.UUID) -> Mapping[str, Any]:
    with uow:
        row = uow.projects.get(tenant_id, project_id)
    if row is None:
        raise AppError(404, NOT_FOUND, "project not found", False)
    return row


def to_public_project(row: Mapping[str, Any]) -> dict[str, Any]:
    """Project a ``projects`` row to exactly the ``project.json`` properties."""
    public: dict[str, Any] = {
        "id": str(row["id"]),
        "code": row["code"],
        "name": row["name"],
        "ownerId": str(row["owner_id"]),
        "mode": row["mode"],
        "timezone": row["timezone"],
        "archived": row["archived_at"] is not None,
        "revision": int(row["revision"]),
    }
    if row.get("phase") is not None:
        public["phase"] = row["phase"]
    if row.get("start_date") is not None:
        public["startDate"] = row["start_date"].isoformat()
    if row.get("end_date") is not None:
        public["endDate"] = row["end_date"].isoformat()
    return public
