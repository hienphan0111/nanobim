"""Model snapshot use cases (``createModelSnapshot``, ``getModelSnapshot``) and public projection.

Lock order PY-9, kept everywhere a snapshot is written: **project FOR SHARE
(``projects.lock_shared``) -> binding FOR SHARE (``model_bindings.get``) -> caller membership
(``scopes.lock_membership``, which does not relock the project) -> caller user
(``scopes.lock_active_user``) -> snapshot FOR UPDATE**. Never take FOR UPDATE on the project and
never use ``lock_project_membership`` here (it locks membership before the binding).
"""

from __future__ import annotations

import uuid
from collections.abc import Mapping
from datetime import UTC, datetime
from typing import Any

from nanobim_backend.app.audit import record_audit
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.messages import FORBIDDEN, NOT_FOUND, PROJECT_ARCHIVED, VALIDATION_FAILED
from nanobim_backend.app.ports import ModelSnapshotRow, UnitOfWork
from nanobim_backend.domain.capabilities import MODEL_READ, effective_capabilities
from nanobim_backend.domain.model_snapshots import compute_scope_hash

RECEIVING = "RECEIVING"
BIGINT_MAX = 2**63 - 1


def _iso(value: datetime) -> str:
    return value.astimezone(UTC).isoformat(timespec="microseconds").replace("+00:00", "Z")


def to_public_model_snapshot(row: ModelSnapshotRow, received_pages: int = 0) -> dict[str, object]:
    """Project a row to exactly the ``model-snapshot.json`` properties.

    ``received_pages`` is the stored page count (``page_summary``); a new snapshot has none.
    """
    return {
        "id": str(row.id),
        "bindingId": str(row.binding_id),
        "sessionId": str(row.session_id),
        "documentKey": row.document_key,
        "revitBuild": row.revit_build,
        "epochStart": row.epoch_start,
        "epochEnd": row.epoch_end,
        "scopeHash": row.scope_hash,
        "scope": row.scope,
        "fields": row.fields,
        "state": row.state,
        "coverage": row.coverage,
        "elementCount": row.element_count,
        "pageCount": row.page_count,
        "receivedPages": received_pages,
        "contentSha256": row.content_sha256,
        "createdAt": _iso(row.created_at),
        "completedAt": None if row.completed_at is None else _iso(row.completed_at),
        "createdBy": str(row.created_by),
    }


def get_model_snapshot(
    uow: UnitOfWork, tenant_id: uuid.UUID, project_id: uuid.UUID, snapshot_id: uuid.UUID
) -> tuple[ModelSnapshotRow, int]:
    """The snapshot and its received page count; 404 when unknown or of another project."""
    with uow:
        row = uow.model_snapshots.get(tenant_id, project_id, snapshot_id)
        if row is None:
            raise AppError(404, NOT_FOUND, "model snapshot not found", False)
        received, _ = uow.model_snapshots.page_summary(tenant_id, project_id, snapshot_id)
    return row, received


def _invalid(path: str, message: str) -> AppError:
    return AppError(422, VALIDATION_FAILED, message, False, (FieldError(path, "invalid", message),))


def _check_caller(uow: UnitOfWork, scope: ProjectScope) -> frozenset[str]:
    """Caller membership then user FOR SHARE; ``lock_membership`` does not relock the project."""
    membership = uow.scopes.lock_membership(scope.tenant_id, scope.project_id, scope.user_id)
    if membership is None or not membership.active:
        raise AppError(404, NOT_FOUND, "project not found", False)
    if not uow.scopes.lock_active_user(scope.tenant_id, scope.user_id):
        raise AppError(404, NOT_FOUND, "project not found", False)
    if membership.project_archived:
        raise AppError(409, PROJECT_ARCHIVED, "project is archived", False)
    return effective_capabilities(membership.roles, membership.granted)


def create_model_snapshot(
    uow: UnitOfWork,
    scope: ProjectScope,
    body: Mapping[str, Any],
    correlation_id: uuid.UUID | str,
) -> ModelSnapshotRow:
    """Insert a ``RECEIVING`` snapshot; call inside the caller's ``with uow:``.

    ``body`` is already schema-valid. Any binding of the project is accepted whatever its state
    (maintainer decision); only ownership and ``documentKey`` are checked. ``scopeHash`` is
    recomputed here and never trusted. Element and parameter values never reach audit or logs.
    """
    context: Mapping[str, Any] = body["context"]
    snap_scope: Mapping[str, Any] = body["scope"]
    binding_id = uuid.UUID(str(context["bindingId"]))
    if uow.projects.lock_shared(scope.tenant_id, scope.project_id) is None:
        raise AppError(404, NOT_FOUND, "project not found", False)
    binding = uow.model_bindings.get(scope.tenant_id, scope.project_id, binding_id)
    if binding is None or binding.document_key != context["documentKey"]:
        raise _invalid("/body/context", "context does not match a model binding of this project")
    if MODEL_READ not in _check_caller(uow, scope):
        raise AppError(403, FORBIDDEN, "capability denied", False)
    expected = compute_scope_hash(
        snap_scope["kind"],
        snap_scope.get("elementRefs", []),
        snap_scope.get("viewUniqueId"),
        bool(snap_scope.get("includeLinks", False)),
        body["fields"],
    )
    if expected != snap_scope["scopeHash"]:
        raise _invalid("/body/scope/scopeHash", "scopeHash does not match the scope")
    for name in ("epochStart", "epochEnd"):
        if not 0 <= body[name] <= BIGINT_MAX:
            raise _invalid(f"/body/{name}", f"{name} must be within 0..{BIGINT_MAX}")
    if body["epochEnd"] < body["epochStart"]:
        raise _invalid("/body/epochEnd", "epochEnd must not be less than epochStart")
    row = ModelSnapshotRow(
        id=uuid.uuid4(),
        tenant_id=scope.tenant_id,
        project_id=scope.project_id,
        binding_id=binding_id,
        session_id=uuid.UUID(str(context["sessionId"])),
        document_key=binding.document_key,
        revit_build=str(context["revitBuild"]),
        epoch_start=int(body["epochStart"]),
        epoch_end=int(body["epochEnd"]),
        scope_hash=expected,
        scope=dict(snap_scope),
        fields=list(body["fields"]),
        state=RECEIVING,
        declared_state=str(body["state"]),
        coverage=dict(body["coverage"]),
        element_count=int(body["elementCount"]),
        page_count=int(body["pageCount"]),
        content_sha256=None,
        created_at=datetime.now(UTC),
        completed_at=None,
        created_by=scope.user_id,
    )
    uow.model_snapshots.insert(row)
    record_audit(
        uow,
        scope_or_ids=scope,
        action="model_snapshot.created",
        entity_id=row.id,
        entity_revision=1,
        correlation_id=correlation_id,
        reason=(
            f"bindingId={binding_id} scopeHash={expected} elementCount={row.element_count} "
            f"pageCount={row.page_count} declaredState={row.declared_state}"
        ),
    )
    return row
