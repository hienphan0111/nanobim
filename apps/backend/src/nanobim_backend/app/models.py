"""Model bindings: bind a Revit document identity to a project, and the public projection."""

from __future__ import annotations

import hashlib
import json
import uuid
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from nanobim_backend.app.audit import record_audit
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.errors import AppError, FieldError
from nanobim_backend.app.messages import (
    DEVICE_SESSION_INVALID,
    FORBIDDEN,
    LINEAGE_REVIEW_UNAVAILABLE,
    MODEL_ALREADY_BOUND,
    MODEL_BOUND_ELSEWHERE,
    NOT_FOUND,
    PROJECT_ARCHIVED,
    SESSION_ONLY_NOT_SHARED,
    VALIDATION_FAILED,
)
from nanobim_backend.app.ports import ModelBindingRow, ModelIdentityTaken, UnitOfWork
from nanobim_backend.domain.capabilities import PROJECT_MANAGE, effective_capabilities
from nanobim_backend.domain.devices import derive_status
from nanobim_backend.domain.etag import make_etag
from nanobim_backend.domain.models import (
    DISCIPLINE_MAX,
    DISPLAY_NAME_MAX,
    DOCUMENT_KEY_MAX,
    MODEL_STATES,
    Q_MAX,
    STORED_STATE,
)

BIND_ACTION = "model.bind"


def to_public_model(row: ModelBindingRow) -> dict[str, object]:
    """Project a row to exactly the ``model-binding.json`` properties (no ``discipline``)."""
    return {
        "id": str(row.id),
        "projectId": str(row.project_id),
        "documentKey": row.document_key,
        "identityKind": row.identity_kind,
        "lineageId": str(row.lineage_id),
        "displayName": row.display_name,
        "state": row.state,
        "revision": row.revision,
    }


def _too_long(name: str, limit: int) -> AppError:
    message = f"{name} must be at most {limit} characters"
    return AppError(
        422, VALIDATION_FAILED, message, False, (FieldError(f"/{name}", "maxLength", message),)
    )


def _validate(body: Mapping[str, Any]) -> None:
    if body["identityKind"] == "SESSION_ONLY":
        raise AppError(422, SESSION_ONLY_NOT_SHARED, "session-only models are not shared", False)
    if "lineageDecisionId" in body:
        raise AppError(422, LINEAGE_REVIEW_UNAVAILABLE, "lineage review is unavailable", False)
    if len(str(body["documentKey"])) > DOCUMENT_KEY_MAX:
        raise _too_long("documentKey", DOCUMENT_KEY_MAX)
    if len(str(body["displayName"])) > DISPLAY_NAME_MAX:
        raise _too_long("displayName", DISPLAY_NAME_MAX)
    if "discipline" in body:
        discipline = str(body["discipline"])
        if not discipline:
            message = "discipline must be at least 1 character"
            raise AppError(
                422,
                VALIDATION_FAILED,
                message,
                False,
                (FieldError("/discipline", "minLength", message),),
            )
        if len(discipline) > DISCIPLINE_MAX:
            raise _too_long("discipline", DISCIPLINE_MAX)


def _conflict(existing: ModelBindingRow, project_id: uuid.UUID) -> AppError:
    if existing.project_id == project_id:
        return AppError(
            409,
            MODEL_ALREADY_BOUND,
            "model is already bound",
            False,
            details={"modelId": str(existing.id)},
        )
    return AppError(409, MODEL_BOUND_ELSEWHERE, "model is bound to another project", False)


def bind_model(
    uow: UnitOfWork,
    scope: ProjectScope,
    body: Mapping[str, Any],
    now: datetime,
    correlation_id: uuid.UUID | str,
) -> ModelBindingRow:
    """Bind a document identity to the project; call inside the caller's ``with uow:``.

    ``body`` is already schema-valid. Body rules run first (422), then lock order (PY-9), every
    decision taken from rows already locked: project then caller membership (FOR SHARE; missing
    or inactive -> 404, archived -> 409, no `project.manage` -> 403), caller user row (FOR SHARE;
    inactive -> 404), device row (FOR UPDATE; 422), identity lookup and insert, audit last. The
    device follows the user so a deactivation that locks user then devices cannot deadlock.
    The caller is ``scope.user_id``; nothing touches the user row before the project lock.
    Any exception rolls everything back. The document key is never written to audit, events or
    error text.
    """
    _validate(body)
    membership = uow.scopes.lock_project_membership(
        scope.tenant_id, scope.project_id, scope.user_id
    )
    if membership is None or not membership.active:
        raise AppError(404, NOT_FOUND, "project not found", False)
    if membership.project_archived:
        raise AppError(409, PROJECT_ARCHIVED, "project is archived", False)
    if PROJECT_MANAGE not in effective_capabilities(membership.roles, membership.granted):
        raise AppError(403, FORBIDDEN, "capability denied", False)
    if not uow.scopes.lock_active_user(scope.tenant_id, scope.user_id):
        raise AppError(404, NOT_FOUND, "project not found", False)
    device_id = uuid.UUID(str(body["deviceSessionId"]))
    device = uow.devices.lock_in_tenant(scope.tenant_id, device_id)
    if (
        device is None
        or device.user_id != scope.user_id
        or derive_status(device.status, device.credential_expires_at, now) != "ACTIVE"
    ):
        raise AppError(422, DEVICE_SESSION_INVALID, "device session is invalid", False)
    kind = str(body["identityKind"])
    key = str(body["documentKey"])
    existing = uow.model_bindings.find_by_identity(scope.tenant_id, kind, key)
    if existing is not None:
        raise _conflict(existing, scope.project_id)
    row = ModelBindingRow(
        id=uuid.uuid4(),
        tenant_id=scope.tenant_id,
        project_id=scope.project_id,
        document_key=key,
        identity_kind=kind,
        lineage_id=uuid.uuid4(),
        display_name=str(body["displayName"]),
        discipline=None if "discipline" not in body else str(body["discipline"]),
        state=STORED_STATE,
        revision=1,
        bound_by_user_id=scope.user_id,
        bound_by_device_id=device_id,
        created_at=now,
    )
    try:
        uow.model_bindings.insert(row)
    except ModelIdentityTaken:
        winner = uow.model_bindings.find_by_identity(scope.tenant_id, kind, key)
        if winner is None:
            raise AssertionError("identity conflict without a winning row") from None
        raise _conflict(winner, scope.project_id) from None
    record_audit(
        uow,
        scope_or_ids=scope,
        action=BIND_ACTION,
        entity_id=row.id,
        entity_revision=row.revision,
        correlation_id=correlation_id,
        reason=json.dumps({"modelId": str(row.id), "identityKind": kind}, separators=(",", ":")),
    )
    return row


def model_etag(row: ModelBindingRow) -> str:
    return make_etag("model", str(row.id), row.revision)


@dataclass(frozen=True)
class ModelFilters:
    q: str | None
    status: str | None
    discipline: str | None


@dataclass(frozen=True)
class ModelPage:
    rows: list[ModelBindingRow]
    next_position: tuple[datetime, uuid.UUID] | None


def build_model_filters(q: str | None, status: str | None, discipline: str | None) -> ModelFilters:
    """Validate list filters; an unknown ``status`` or an over-long ``q`` is 422.

    An empty ``q`` means no filter. ``discipline`` is an exact, case-sensitive match.
    """
    if status is not None and status not in MODEL_STATES:
        message = "status must be one of " + ", ".join(MODEL_STATES)
        raise AppError(
            422, VALIDATION_FAILED, message, False, (FieldError("/query/status", "enum", message),)
        )
    if q is not None and len(q) > Q_MAX:
        message = f"q must be at most {Q_MAX} characters"
        raise AppError(
            422,
            VALIDATION_FAILED,
            message,
            False,
            (FieldError("/query/q", "maxLength", message),),
        )
    return ModelFilters(q=q or None, status=status, discipline=discipline)


def filter_hash(filters: ModelFilters) -> str:
    canonical = json.dumps([filters.q, filters.status, filters.discipline], separators=(",", ":"))
    return hashlib.sha256(canonical.encode()).hexdigest()


def list_models(
    uow: UnitOfWork,
    scope: ProjectScope,
    filters: ModelFilters,
    after: tuple[datetime, uuid.UUID] | None,
    limit: int,
) -> ModelPage:
    """One keyset page, newest first; the filters are SQL predicates, so no page is empty early."""
    with uow:
        rows = uow.model_bindings.list_page(
            scope.tenant_id,
            scope.project_id,
            q=filters.q,
            status=filters.status,
            discipline=filters.discipline,
            after=after,
            limit=limit,
        )
    if len(rows) <= limit:
        return ModelPage(rows, None)
    page = rows[:limit]
    return ModelPage(page, (page[-1].created_at, page[-1].id))
