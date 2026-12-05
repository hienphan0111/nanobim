"""Project memberships: wire mapping and the ``manageMembers`` use case."""

from __future__ import annotations

import uuid
from collections.abc import Mapping, Sequence
from typing import Any

from nanobim_backend.app.audit import record_audit
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.messages import (
    FORBIDDEN,
    LAST_PROJECT_MANAGER,
    MEMBER_ALREADY_ACTIVE,
    MEMBER_HAS_OPEN_WORK,
    MEMBER_NOT_FOUND,
    NOT_FOUND,
    PRECONDITION_FAILED_STALE,
    PROJECT_ARCHIVED,
    VALIDATION_FAILED,
)
from nanobim_backend.app.ports import MemberRow, UnitOfWork
from nanobim_backend.domain.capabilities import PROJECT_MANAGE, capabilities_for_roles
from nanobim_backend.domain.etag import make_etag, matches


def to_public_membership(row: MemberRow) -> dict[str, object]:
    """The ``membership.json`` wire form."""
    return {
        "userId": str(row.user_id),
        "roles": list(row.roles),
        "active": row.active,
        "revision": row.revision,
        "displayName": row.display_name,
    }


MANAGER_ROLE = "PROJECT_MANAGER"
ALLOWED_ROLES = frozenset({MANAGER_ROLE, "REVIEWER", "ENGINEER", "VIEWER"})


def _invalid(index: int, field: str, field_code: str, code: str = VALIDATION_FAILED) -> AppError:
    return AppError(
        422,
        code,
        f"changes[{index}].{field} is invalid",
        False,
        (FieldError(f"/body/changes/{index}/{field}", field_code, ""),),
    )


def _roles(index: int, change: Mapping[str, Any]) -> tuple[str, ...]:
    raw = change.get("roles")
    if raw is None:
        raise _invalid(index, "roles", "required")
    roles = tuple(str(r) for r in raw)
    if not roles or len(set(roles)) != len(roles) or not set(roles) <= ALLOWED_ROLES:
        raise _invalid(index, "roles", "invalid")
    return roles


def manage_members(
    uow: UnitOfWork,
    scope: ProjectScope,
    if_match: str,
    changes: Sequence[Mapping[str, Any]],
    correlation_id: uuid.UUID | str,
) -> tuple[int, list[MemberRow]]:
    """Apply a batch of ADD/UPDATE/REMOVE changes atomically; returns the new member-set
    revision and the memberships touched. Call inside the caller's ``with uow:``.

    Any failing change raises before the first write, so nothing is partially applied.
    """
    members = uow.members
    project = members.lock_project(scope.tenant_id, scope.project_id)
    if project is None:
        raise AppError(404, NOT_FOUND, "project not found", False)
    # Authorization is decided here, under the lock: it may have changed since the route ran.
    membership = uow.scopes.project_membership(scope.tenant_id, scope.project_id, scope.user_id)
    if membership is None or not membership.active:
        raise AppError(404, NOT_FOUND, "project not found", False)
    if project.archived:
        raise AppError(409, PROJECT_ARCHIVED, "project is archived", False)
    if PROJECT_MANAGE not in capabilities_for_roles(membership.roles):
        raise AppError(403, FORBIDDEN, "capability denied", False)
    revision = project.members_revision
    if not matches(if_match, make_etag("project-members", str(scope.project_id), revision)):
        raise AppError(
            409,
            PRECONDITION_FAILED_STALE,
            "If-Match does not match current ETag",
            False,
            details={"currentRevision": revision},
        )
    ids = [uuid.UUID(str(c["userId"])) for c in changes]
    handovers = {
        i: uuid.UUID(str(c["handoverUserId"]))
        for i, c in enumerate(changes)
        if "handoverUserId" in c
    }
    seen: set[uuid.UUID] = set()
    for i, user_id in enumerate(ids):
        if user_id in seen:
            raise _invalid(i, "userId", "invalid")
        seen.add(user_id)
    existing = members.lock_members(scope.tenant_id, scope.project_id, [*ids, *handovers.values()])
    tenant_users = members.active_tenant_users(scope.tenant_id, ids)

    # Final state of every touched user: (roles, active).
    final: dict[uuid.UUID, tuple[tuple[str, ...], bool]] = {
        u: (r.roles, r.active) for u, r in existing.items()
    }
    planned: list[tuple[uuid.UUID, tuple[str, ...], bool]] = []
    removed: list[tuple[int, uuid.UUID]] = []
    for i, (change, user_id) in enumerate(zip(changes, ids, strict=True)):
        action = change["action"]
        current = existing.get(user_id)
        active = current is not None and current.active
        if action == "ADD":
            if user_id not in tenant_users:
                raise _invalid(i, "userId", "invalid")
            roles = _roles(i, change)
            if active:
                raise _invalid(i, "userId", "invalid", MEMBER_ALREADY_ACTIVE)
            state = (roles, True)
        elif action == "UPDATE":
            roles = _roles(i, change)
            if current is None or not active:
                raise _invalid(i, "userId", "invalid", MEMBER_NOT_FOUND)
            state = (roles, True)
        else:
            if current is None or not active:
                raise _invalid(i, "userId", "invalid", MEMBER_NOT_FOUND)
            state = (current.roles, False)
            removed.append((i, user_id))
        final[user_id] = state
        planned.append((user_id, *state))

    for i, user_id in removed:
        handover = handovers.get(i)
        if handover is not None:
            target = final.get(handover)
            if handover == user_id or target is None or not target[1]:
                raise _invalid(i, "handoverUserId", "invalid")
        work = uow.open_work.open_work(scope.tenant_id, scope.project_id, user_id)
        if work.open_issue_count or work.pending_approval_count:
            raise AppError(
                409,
                MEMBER_HAS_OPEN_WORK,
                f"member {user_id} still has open work",
                False,
                details={
                    "userId": str(user_id),
                    "openIssueCount": work.open_issue_count,
                    "pendingApprovalCount": work.pending_approval_count,
                },
            )

    managers = members.active_manager_ids(scope.tenant_id, scope.project_id) - set(ids)
    managers |= {u for u, (roles, active) in final.items() if active and MANAGER_ROLE in roles}
    managers -= {u for u, (_, active) in final.items() if not active}
    if not managers:
        raise AppError(409, LAST_PROJECT_MANAGER, "no active project manager would remain", False)

    names = members.display_names(scope.tenant_id, ids)
    touched: list[MemberRow] = []
    for change, (user_id, roles, active) in zip(changes, planned, strict=True):
        new_revision = members.save(
            scope.tenant_id,
            scope.project_id,
            user_id,
            roles,
            active,
            exists=user_id in existing,
        )
        if not active:
            members.delete_grants(scope.tenant_id, scope.project_id, user_id)
        record_audit(
            uow,
            scope_or_ids=scope,
            action="manageMembers",
            entity_id=user_id,
            entity_revision=new_revision,
            correlation_id=correlation_id,
            reason=str(change["reason"]),
        )
        touched.append(MemberRow(user_id, roles, active, new_revision, names.get(user_id, "")))
    return members.bump_members_revision(scope.project_id), touched
