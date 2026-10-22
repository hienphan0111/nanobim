"""Interim entitlement policy (DEC2-18): every tenant is ACTIVE, modules come from config."""

from __future__ import annotations

import uuid
from collections.abc import Mapping, Sequence
from datetime import UTC, datetime, timedelta
from typing import Protocol

GRACE = timedelta(days=14)
ACTIVE = "ACTIVE"


class LicenseSigner(Protocol):
    def sign(self, claims: Mapping[str, object]) -> str: ...


def _rfc3339(moment: datetime) -> str:
    return moment.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def build_policy(
    signer: LicenseSigner,
    tenant_id: uuid.UUID,
    modules: Sequence[str],
    scope_ids: tuple[uuid.UUID, uuid.UUID],
    now: datetime,
) -> dict[str, object]:
    """Build the EntitlementPolicy body; ``scope_ids`` is ``(user, tenant)``."""
    checked_at = now.astimezone(UTC).replace(microsecond=0)
    expires = checked_at + GRACE
    token = signer.sign(
        {
            "tid": str(tenant_id),
            "state": ACTIVE,
            "modules": list(modules),
            "iat": int(checked_at.timestamp()),
            "exp": int(expires.timestamp()),
        }
    )
    return {
        "tenantId": str(tenant_id),
        "state": ACTIVE,
        "modules": [{"moduleId": m, "enabled": True} for m in modules],
        "settingsScopeIds": {"user": str(scope_ids[0]), "tenant": str(scope_ids[1])},
        "licenseToken": token,
        "exp": _rfc3339(expires),
        "checkedAt": _rfc3339(checked_at),
        "interim": True,
    }
