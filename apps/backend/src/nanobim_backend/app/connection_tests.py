"""``testConnection``: probe the tenant's saved AI provider once with a synthetic prompt."""

from __future__ import annotations

import json
import uuid
from collections.abc import Callable, Mapping
from datetime import UTC, datetime
from typing import Any

from nanobim_backend.app.audit import record_audit
from nanobim_backend.app.auth import Principal
from nanobim_backend.app.errors import AppError
from nanobim_backend.app.messages import (
    CONFIG_HASH_MISMATCH,
    DEPENDENCY_UNAVAILABLE,
    NOT_FOUND,
    PROFILE_NOT_FOUND,
    PROJECT_ARCHIVED,
)
from nanobim_backend.app.ports import (
    CredentialVaultUnavailable,
    ProbeOutcome,
    ProviderCredentialRow,
    ProviderProbe,
    UnitOfWork,
    UserRecord,
)
from nanobim_backend.app.settings import PROJECT, TENANT, _check_access
from nanobim_backend.domain.provider_credentials import format_ref
from nanobim_backend.domain.settings import effective_hash, public_values

AUDIT_ACTION = "settings.connection_test"
READY = "READY"
FAILED = "FAILED"
CAPABILITY_NOT_ENABLED = "CAPABILITY_NOT_ENABLED"
NOT_CONFIGURED = "PROVIDER_NOT_CONFIGURED"
AMBIGUOUS = "PROVIDER_CREDENTIAL_AMBIGUOUS"
UNREACHABLE = "PROVIDER_UNREACHABLE"

# Fixed English text per code; provider text never reaches the result.
_MESSAGES = {
    NOT_CONFIGURED: "The AI provider is not fully configured.",
    AMBIGUOUS: "More than one credential matches the configured provider.",
    "PROVIDER_AUTH_FAILED": "The provider rejected the credential.",
    "PROVIDER_MODEL_NOT_FOUND": "The provider did not find the configured model or endpoint.",
    "PROVIDER_RATE_LIMITED": "The provider is rate limiting requests.",
    "PROVIDER_REJECTED": "The provider rejected the request.",
    UNREACHABLE: "The provider could not be reached.",
}
_RETRYABLE = {"PROVIDER_RATE_LIMITED", UNREACHABLE}


def _not_found(message: str) -> AppError:
    return AppError(404, NOT_FOUND, message, False)


def test_connection(
    uow: UnitOfWork,
    caller: UserRecord,
    principal: Principal,
    scope_id: uuid.UUID,
    body: Mapping[str, Any],
    probe: ProviderProbe,
    clock: Callable[[], datetime],
    correlation_id: uuid.UUID | str,
) -> dict[str, Any]:
    """Run one test inside ``run_idempotent``'s transaction (PY-9: lock, then decide)."""
    # The caller was resolved (and any profile refresh committed) before this transaction: an
    # identity write here would take a user lock ahead of the project lock (PY-9).
    user = caller
    tenant_id = user.tenant_id
    # Canonical lock order, as in ``save_settings`` (app/settings.py), taken FOR SHARE because a
    # test changes nothing: project (PROJECT scopes only), scope row, attached credentials
    # (TENANT + PROVIDER), caller membership, caller user. Keep the two in step. Nothing is
    # decided before every lock is held, except the 404s the locks themselves raise.
    kind: str = body["kind"]
    peek = uow.settings_scopes.get(tenant_id, scope_id)
    if peek is None:
        raise _not_found("settings scope not found")
    project_id = peek.owner_id if peek.kind == PROJECT else None
    project = None
    if project_id is not None:
        project = uow.projects.lock_shared(tenant_id, project_id)
        if project is None:
            raise _not_found("settings scope not found")
    row = uow.settings_scopes.lock_shared(tenant_id, scope_id)
    if row is None or row.kind != peek.kind or row.owner_id != peek.owner_id:
        raise _not_found("settings scope not found")
    live: list[ProviderCredentialRow] = []
    if row.kind == TENANT and kind == "PROVIDER":
        attached = uow.provider_credentials.attached(tenant_id, scope_id)
        locked = uow.provider_credentials.lock_many_shared(tenant_id, [c.id for c in attached])
        live = [c for c in locked if c.deleted_at is None and c.settings_scope_id == scope_id]
    if project_id is not None:
        membership = uow.scopes.lock_membership(tenant_id, project_id, user.user_id)
        if membership is None or not membership.active:
            raise _not_found("settings scope not found")
    if not uow.scopes.lock_active_user(tenant_id, user.user_id):
        raise _not_found("user not found")
    _check_access(uow, tenant_id, user.user_id, principal, row, write=True)
    if project is not None and project.archived_at is not None:
        raise AppError(409, PROJECT_ARCHIVED, "project is archived", False)
    config_hash: str = body["configHash"]

    def finish(result: dict[str, Any]) -> dict[str, Any]:
        error = result.get("error")
        code = None if error is None else error["code"]
        record_audit(
            uow,
            scope_or_ids=(tenant_id, row.owner_id if row.kind == "PROJECT" else None, user.user_id),
            action=AUDIT_ACTION,
            entity_id=scope_id,
            entity_revision=row.revision,
            correlation_id=correlation_id,
            reason=json.dumps(
                {
                    "scopeId": str(scope_id),
                    "kind": kind,
                    "state": result["state"],
                    "errorCode": code,
                },
                sort_keys=True,
            ),
        )
        return result

    def result(
        state: str, capabilities: list[str], error: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        out: dict[str, Any] = {
            "testedConfigHash": config_hash,
            "state": state,
            "checkedAt": clock()
            .astimezone(UTC)
            .isoformat(timespec="microseconds")
            .replace("+00:00", "Z"),
            "capabilities": capabilities,
        }
        if error is not None:
            out["error"] = error
        return out

    def failed(code: str, http_status: int | None = None) -> dict[str, Any]:
        details = {"httpStatus": http_status} if http_status is not None else None
        # The ``error.json`` shape of ``api.errors.error_body`` (app may not import the api layer).
        error: dict[str, Any] = {
            "code": code,
            "message": _MESSAGES[code],
            "correlationId": str(correlation_id),
            "retryable": code in _RETRYABLE,
        }
        if details:
            error["details"] = details
        return result(FAILED, [], error)

    if kind != "PROVIDER":
        return finish(result(CAPABILITY_NOT_ENABLED, []))

    values = public_values(row.kind, row.values)
    if config_hash != effective_hash(values):
        raise AppError(409, CONFIG_HASH_MISMATCH, "configHash is stale", False)
    if uuid.UUID(body["profileId"]) != scope_id or row.kind != TENANT:
        raise AppError(422, PROFILE_NOT_FOUND, "profile not found", False)

    saved = row.values
    provider_kind = _text(saved.get("provider.kind"))
    model = _text(saved.get("provider.model.default"))
    base_url = _text(saved.get("provider.baseUrl"))
    if (
        provider_kind is None
        or model is None
        or (provider_kind == "openai_compatible" and base_url is None)
    ):
        return finish(failed(NOT_CONFIGURED))
    matching = [c for c in live if c.provider_kind == provider_kind]
    if not matching:
        return finish(failed(NOT_CONFIGURED))
    if len(matching) > 1:
        return finish(failed(AMBIGUOUS))

    try:
        revealed = uow.provider_credentials.reveal(tenant_id, format_ref(matching[0].id))
    except CredentialVaultUnavailable:
        raise AppError(
            503, DEPENDENCY_UNAVAILABLE, "credential vault is not configured", False
        ) from None
    if revealed is None:
        return finish(failed(NOT_CONFIGURED))
    _, api_key = revealed
    try:
        outcome: ProbeOutcome = probe.probe(provider_kind, base_url, model, api_key)
    except Exception:  # the message may embed the key; never propagate or log it
        return finish(failed(UNREACHABLE))
    if outcome.state == READY:
        return finish(result(READY, ["provider.chat"]))
    code = outcome.error_code or UNREACHABLE
    if code not in _MESSAGES:
        code = UNREACHABLE
    return finish(failed(code, outcome.http_status if code == "PROVIDER_REJECTED" else None))


def _text(value: object) -> str | None:
    return value if isinstance(value, str) and value else None
