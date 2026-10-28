"""Project config versions: read the head and publish the next immutable version."""

from __future__ import annotations

import uuid
from collections.abc import Mapping
from typing import Any

from nanobim_backend.app.audit import record_audit
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.messages import (
    CONFIG_BASE_MISMATCH,
    CONFIG_UNCHANGED,
    FORBIDDEN,
    NOT_FOUND,
    PRECONDITION_FAILED_STALE,
    PROJECT_ARCHIVED,
    VALIDATION_FAILED,
)
from nanobim_backend.app.ports import ProjectConfigRow, UnitOfWork
from nanobim_backend.domain.capabilities import PROJECT_MANAGE, effective_capabilities
from nanobim_backend.domain.etag import make_etag, matches
from nanobim_backend.domain.project_config import overrides_of, resolve, validate_publish
from nanobim_backend.domain.settings import effective_hash, merge_values

AUDIT_ACTION = "project.config.published"
INITIAL_REASON = "initial"


def config_etag(row: ProjectConfigRow) -> str:
    return make_etag("project-config", str(row.project_id), row.sequence)


def require_head(uow: UnitOfWork, tenant_id: uuid.UUID, project_id: uuid.UUID) -> ProjectConfigRow:
    """The current version; every project has one, so a missing head is an invariant breach."""
    head = uow.project_config.head(tenant_id, project_id)
    if head is None:
        raise AssertionError(f"project {project_id} has no config version")
    return head


def insert_initial(
    uow: UnitOfWork,
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
    created_by: uuid.UUID,
    overrides: Mapping[str, object],
) -> ProjectConfigRow:
    """Sequence 1 of a new project: ``overrides`` resolved against the current registry."""
    values = resolve(overrides)
    return uow.project_config.insert(
        tenant_id,
        project_id,
        sequence=1,
        values=values,
        effective_hash=effective_hash(values),
        reason=INITIAL_REASON,
        created_by=created_by,
    )


def to_public_config(row: ProjectConfigRow) -> dict[str, Any]:
    """Project a row to exactly the ``config-version.json`` properties."""
    return {
        "id": str(row.id),
        "projectId": str(row.project_id),
        "sequence": row.sequence,
        "effectiveHash": row.effective_hash,
        "state": "APPROVED",
        "values": row.values,
    }


def get_config_version(uow: UnitOfWork, scope: ProjectScope) -> ProjectConfigRow:
    """The head version of a project the caller can read (authorized by the route)."""
    with uow:
        return require_head(uow, scope.tenant_id, scope.project_id)


def publish_project_config(
    uow: UnitOfWork,
    scope: ProjectScope,
    if_match: str,
    body: Mapping[str, Any],
    correlation_id: uuid.UUID | str,
) -> ProjectConfigRow:
    """Publish ``sequence + 1`` inside ``run_idempotent``'s transaction (PY-9: lock, then decide).

    ``scope`` carries the caller resolved before the transaction; no identity write happens here.
    Lock order: project ``FOR UPDATE`` (serializes the sequence), caller membership, caller user.
    """
    project = uow.projects.lock(scope.tenant_id, scope.project_id)
    if project is None:
        raise AppError(404, NOT_FOUND, "project not found", False)
    membership = uow.scopes.lock_membership(scope.tenant_id, scope.project_id, scope.user_id)
    if membership is None or not membership.active:
        raise AppError(404, NOT_FOUND, "project not found", False)
    if not uow.scopes.lock_active_user(scope.tenant_id, scope.user_id):
        raise AppError(404, NOT_FOUND, "project not found", False)
    # Everything below is decided from the locked state, in the documented order.
    if PROJECT_MANAGE not in effective_capabilities(membership.roles, membership.granted):
        raise AppError(403, FORBIDDEN, "capability denied", False)
    if project.archived_at is not None:
        raise AppError(409, PROJECT_ARCHIVED, "project is archived", False)
    head = require_head(uow, scope.tenant_id, scope.project_id)
    if not matches(if_match, config_etag(head)):
        raise AppError(
            409,
            PRECONDITION_FAILED_STALE,
            "If-Match does not match current ETag",
            False,
            details={"currentSequence": head.sequence},
        )
    base = body["baseVersionId"]
    if base is None or str(base).lower() != str(head.id):
        raise AppError(409, CONFIG_BASE_MISMATCH, "baseVersionId is not the current version", False)
    changes = body["values"]
    reason: str = body["reason"]
    problems = validate_publish(changes, reason)
    if problems:
        raise AppError(
            422,
            VALIDATION_FAILED,
            "config body is invalid",
            False,
            tuple(FieldError(path, code, "") for path, code in problems),
        )
    values = resolve(merge_values(overrides_of(head.values), changes))
    new_hash = effective_hash(values)
    if new_hash == head.effective_hash:
        raise AppError(409, CONFIG_UNCHANGED, "config is unchanged", False)
    row = uow.project_config.insert(
        scope.tenant_id,
        scope.project_id,
        sequence=head.sequence + 1,
        values=values,
        effective_hash=new_hash,
        reason=reason,
        created_by=scope.user_id,
    )
    record_audit(
        uow,
        scope_or_ids=scope,
        action=AUDIT_ACTION,
        entity_id=row.id,
        entity_revision=row.sequence,
        correlation_id=correlation_id,
        reason=reason,
    )
    return row
