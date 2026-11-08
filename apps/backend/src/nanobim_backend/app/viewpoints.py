"""Viewpoint use cases and the public projection."""

from __future__ import annotations

import uuid
from collections.abc import Mapping
from datetime import UTC, datetime
from typing import Any

from nanobim_backend.app.audit import record_audit
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.messages import (
    FORBIDDEN,
    NOT_FOUND,
    PROJECT_ARCHIVED,
    VALIDATION_FAILED,
    VIEWPOINT_BINDING_INVALID,
    VIEWPOINT_IMAGE_INVALID,
)
from nanobim_backend.app.ports import JsonObject, UnitOfWork, ViewpointRow
from nanobim_backend.domain.capabilities import ISSUE_MANAGE, effective_capabilities

ISSUE_EVIDENCE = "ISSUE_EVIDENCE"
PNG = "image/png"
REJECTED = "REJECTED"


def _iso(value: datetime) -> str:
    return value.astimezone(UTC).isoformat(timespec="microseconds").replace("+00:00", "Z")


def to_public_viewpoint(row: ViewpointRow) -> dict[str, object]:
    """Project a row to exactly the ``viewpoint.json`` properties."""
    return {
        "id": str(row.id),
        "imageRevisionId": str(row.image_revision_id),
        "imageSha256": row.image_sha256,
        "capturedAt": _iso(row.captured_at),
        "sourceKind": row.source_kind,
        "target": row.target,
    }


def get_viewpoint(
    uow: UnitOfWork, tenant_id: uuid.UUID, project_id: uuid.UUID, viewpoint_id: uuid.UUID
) -> ViewpointRow:
    with uow:
        row = uow.viewpoints.get(tenant_id, project_id, viewpoint_id)
    if row is None:
        raise AppError(404, NOT_FOUND, "viewpoint not found", False)
    return row


def _parse_captured_at(value: str) -> datetime:
    """Normalize RFC 3339 case and ensure the instant is representable in UTC."""
    try:
        return datetime.fromisoformat(value.strip().upper()).astimezone(UTC)
    except (ValueError, OverflowError):
        # A valid numeric offset can move year 0001/9999 outside datetime's UTC range.
        raise _invalid(
            VALIDATION_FAILED, "/body/capturedAt", "capturedAt is outside the supported UTC range"
        ) from None


def _lock_caller_shared(uow: UnitOfWork, scope: ProjectScope) -> frozenset[str]:
    """Project, membership and user rows are taken FOR SHARE only (compatible with KEY SHARE)."""
    membership = uow.scopes.lock_project_membership(
        scope.tenant_id, scope.project_id, scope.user_id
    )
    if membership is None or not membership.active:
        raise AppError(404, NOT_FOUND, "project not found", False)
    if not uow.scopes.lock_active_user(scope.tenant_id, scope.user_id):
        raise AppError(404, NOT_FOUND, "project not found", False)
    if membership.project_archived:
        raise AppError(409, PROJECT_ARCHIVED, "project is archived", False)
    return effective_capabilities(membership.roles, membership.granted)


def _invalid(code: str, path: str, message: str) -> AppError:
    return AppError(422, code, message, False, (FieldError(path, "invalid", message),))


def _image_invalid(path: str, message: str) -> AppError:
    return _invalid(VIEWPOINT_IMAGE_INVALID, path, message)


def create_viewpoint(
    uow: UnitOfWork,
    scope: ProjectScope,
    body: Mapping[str, Any],
    correlation_id: uuid.UUID | str,
) -> ViewpointRow:
    """Create an immutable ``REVIT_CAPTURE`` viewpoint; call inside the caller's ``with uow:``.

    ``body`` is already schema-valid. Checks run in order, the first failure wins: caller
    capability (project, membership FOR SHARE), the image revision (FOR SHARE, so a scan cannot
    reject it before the insert), then the binding. The target JSON and any URL are never
    audited or logged.
    """
    revision_id = uuid.UUID(str(body["imageRevisionId"]))
    # Lock order: project FOR SHARE -> membership -> user FOR SHARE, then revision FOR SHARE, then
    # the binding. Revision lockers: source.scan / scan-cancel (revision, then audit's project KEY
    # SHARE: compatible with our FOR SHARE), createReference/createDocument (project FOR UPDATE,
    # then revision: we wait on the project first), finalize/basis (no revision-then-project
    # conflict). Never FOR UPDATE on the project.
    if ISSUE_MANAGE not in _lock_caller_shared(uow, scope):
        raise AppError(403, FORBIDDEN, "capability denied", False)
    revision = uow.sources.lock_source_revision_for_share(
        scope.tenant_id, scope.project_id, revision_id
    )
    intent = (
        None
        if revision is None
        else uow.sources.get_intent_of_revision(scope.tenant_id, scope.project_id, revision_id)
    )
    if (
        revision is None
        or intent is None
        or intent.purpose != ISSUE_EVIDENCE
        or intent.mime_type != PNG
        or revision.state == REJECTED
    ):
        raise _image_invalid("/body/imageRevisionId", "image revision is not usable")
    if revision.sha256 != body["imageSha256"]:
        raise _image_invalid("/body/imageSha256", "imageSha256 does not match the image")
    target: JsonObject = body["target"]
    binding_id = uuid.UUID(str(body["target"]["context"]["bindingId"]))
    if uow.model_bindings.get(scope.tenant_id, scope.project_id, binding_id) is None:
        raise _invalid(
            VIEWPOINT_BINDING_INVALID,
            "/body/target/context/bindingId",
            "bindingId is not a model binding of this project",
        )
    row = ViewpointRow(
        id=uuid.uuid4(),
        tenant_id=scope.tenant_id,
        project_id=scope.project_id,
        image_revision_id=revision_id,
        image_sha256=str(body["imageSha256"]),
        captured_at=_parse_captured_at(str(body["capturedAt"])),
        source_kind=str(body["sourceKind"]),
        target=target,
        binding_id=binding_id,
        created_by=scope.user_id,
        created_at=datetime.now(UTC),
    )
    uow.viewpoints.insert(row)
    record_audit(
        uow,
        scope_or_ids=scope,
        action="viewpoint.created",
        entity_id=row.id,
        entity_revision=1,
        correlation_id=correlation_id,
        reason=f"imageRevisionId={revision_id} bindingId={binding_id}",
    )
    return row
