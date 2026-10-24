"""Provider credential intake: store the key once, hand back only an opaque reference."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime

from nanobim_backend.app.audit import record_audit
from nanobim_backend.app.errors import AppError
from nanobim_backend.app.idempotency import StoredResponse
from nanobim_backend.app.messages import FORBIDDEN, NOT_FOUND
from nanobim_backend.app.ports import UnitOfWork, UserRecord
from nanobim_backend.domain.capabilities import ORG_ADMIN
from nanobim_backend.domain.provider_credentials import format_ref

PUT_ACTION = "putProviderCredential"


def put_provider_credential(
    uow: UnitOfWork,
    caller: UserRecord,
    capabilities: frozenset[str],
    provider_kind: str,
    api_key: str,
    now: datetime,
    correlation_id: uuid.UUID | str,
) -> StoredResponse:
    """Encrypt and store one credential; call inside ``run_idempotent``'s transaction.

    Lock, then decide (PY-9): the caller's user row is locked first, then ``org.admin`` is
    re-checked. The response and audit row carry the opaque ref only, never the key.
    """
    if not uow.scopes.lock_active_user(caller.tenant_id, caller.user_id):
        raise AppError(404, NOT_FOUND, "user not found", False)
    if ORG_ADMIN not in capabilities:
        raise AppError(403, FORBIDDEN, "capability denied", False)
    row = uow.provider_credentials.insert(
        caller.tenant_id, provider_kind, api_key, caller.user_id, now
    )
    ref = format_ref(row.id)
    record_audit(
        uow,
        scope_or_ids=(caller.tenant_id, None, caller.user_id),
        action=PUT_ACTION,
        entity_id=row.id,
        entity_revision=1,
        correlation_id=correlation_id,
        reason=f"providerKind: {provider_kind}; credentialRef: {ref}",
    )
    created_at = row.created_at.astimezone(UTC).isoformat(timespec="microseconds")
    return StoredResponse(
        201,
        {
            "credentialRef": ref,
            "providerKind": row.provider_kind,
            "createdAt": created_at.replace("+00:00", "Z"),
        },
    )
