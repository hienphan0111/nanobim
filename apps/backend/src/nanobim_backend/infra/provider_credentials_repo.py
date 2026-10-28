"""SQL access for encrypted provider credentials."""

from __future__ import annotations

import uuid
from collections.abc import Sequence
from datetime import datetime
from typing import Any

from sqlalchemy import bindparam, text
from sqlalchemy.dialects.postgresql import ARRAY, UUID
from sqlalchemy.orm import Session

from nanobim_backend.app.ports import (
    CredentialCipher,
    CredentialVaultUnavailable,
    ProviderCredentialRow,
)
from nanobim_backend.domain.provider_credentials import credential_aad, parse_ref

_COLUMNS = (
    "id, tenant_id, provider_kind, key_id, created_at, created_by, deleted_at, settings_scope_id"
)
_IDS = bindparam("ids", type_=ARRAY(UUID(as_uuid=True)))
_INSERT = text(
    "INSERT INTO provider_credentials (id, tenant_id, provider_kind, ciphertext, nonce, key_id, "
    "created_at, created_by) VALUES (:id, :tenant, :kind, :ciphertext, :nonce, :key_id, :now, "
    f":created_by) RETURNING {_COLUMNS}"
)
_LOCK_MANY = text(
    f"SELECT {_COLUMNS} FROM provider_credentials "
    "WHERE tenant_id = :tenant AND id = ANY(:ids) ORDER BY id FOR UPDATE"
).bindparams(_IDS)
_LOCK_MANY_SHARED = text(
    f"SELECT {_COLUMNS} FROM provider_credentials "
    "WHERE tenant_id = :tenant AND id = ANY(:ids) ORDER BY id FOR SHARE"
).bindparams(_IDS)
_ATTACHED = text(
    f"SELECT {_COLUMNS} FROM provider_credentials "
    "WHERE tenant_id = :tenant AND settings_scope_id = :scope AND deleted_at IS NULL ORDER BY id"
)
_ATTACH = text(
    "UPDATE provider_credentials SET settings_scope_id = :scope "
    "WHERE tenant_id = :tenant AND id = ANY(:ids)"
).bindparams(_IDS)
_DELETE = text(
    "UPDATE provider_credentials SET deleted_at = :now, ciphertext = NULL, nonce = NULL, "
    "settings_scope_id = NULL WHERE tenant_id = :tenant AND id = ANY(:ids) AND deleted_at IS NULL"
).bindparams(_IDS)
_REVEAL = text(
    "SELECT provider_kind, ciphertext, nonce FROM provider_credentials "
    "WHERE tenant_id = :tenant AND id = :id AND deleted_at IS NULL"
)


def _row(r: Any) -> ProviderCredentialRow:
    return ProviderCredentialRow(
        id=r.id,
        tenant_id=r.tenant_id,
        provider_kind=r.provider_kind,
        key_id=r.key_id,
        created_at=r.created_at,
        created_by=r.created_by,
        deleted_at=r.deleted_at,
        settings_scope_id=r.settings_scope_id,
    )


class SqlProviderCredentialRepository:
    """Implements ``ProviderCredentialRepository``."""

    def __init__(self, session: Session, cipher: CredentialCipher | None) -> None:
        self._session = session
        self._cipher = cipher

    def _require_cipher(self) -> CredentialCipher:
        if self._cipher is None:
            raise CredentialVaultUnavailable("no credential key-encryption key is configured")
        return self._cipher

    def insert(
        self,
        tenant_id: uuid.UUID,
        provider_kind: str,
        api_key: str,
        created_by: uuid.UUID,
        now: datetime,
    ) -> ProviderCredentialRow:
        cipher = self._require_cipher()
        credential_id = uuid.uuid4()
        ciphertext, nonce = cipher.encrypt(
            api_key, credential_aad(tenant_id, credential_id, provider_kind)
        )
        r = self._session.execute(
            _INSERT,
            {
                "id": credential_id,
                "tenant": tenant_id,
                "kind": provider_kind,
                "ciphertext": ciphertext,
                "nonce": nonce,
                "key_id": cipher.key_id,
                "now": now,
                "created_by": created_by,
            },
        ).one()
        return _row(r)

    def lock_many(
        self, tenant_id: uuid.UUID, ids: Sequence[uuid.UUID]
    ) -> list[ProviderCredentialRow]:
        rows = self._session.execute(_LOCK_MANY, {"tenant": tenant_id, "ids": list(ids)})
        return [_row(r) for r in rows]

    def lock_many_shared(
        self, tenant_id: uuid.UUID, ids: Sequence[uuid.UUID]
    ) -> list[ProviderCredentialRow]:
        rows = self._session.execute(_LOCK_MANY_SHARED, {"tenant": tenant_id, "ids": list(ids)})
        return [_row(r) for r in rows]

    def attached(self, tenant_id: uuid.UUID, scope_id: uuid.UUID) -> list[ProviderCredentialRow]:
        rows = self._session.execute(_ATTACHED, {"tenant": tenant_id, "scope": scope_id})
        return [_row(r) for r in rows]

    def attach(self, tenant_id: uuid.UUID, scope_id: uuid.UUID, ids: Sequence[uuid.UUID]) -> None:
        self._session.execute(_ATTACH, {"tenant": tenant_id, "scope": scope_id, "ids": list(ids)})

    def delete(self, tenant_id: uuid.UUID, ids: Sequence[uuid.UUID], now: datetime) -> None:
        self._session.execute(_DELETE, {"tenant": tenant_id, "ids": list(ids), "now": now})

    def reveal(self, tenant_id: uuid.UUID, credential_ref: str) -> tuple[str, str] | None:
        cipher = self._require_cipher()
        credential_id = parse_ref(credential_ref)
        if credential_id is None:
            return None
        r = self._session.execute(_REVEAL, {"tenant": tenant_id, "id": credential_id}).one_or_none()
        if r is None or r.ciphertext is None or r.nonce is None:
            return None
        api_key = cipher.decrypt(
            bytes(r.ciphertext),
            bytes(r.nonce),
            credential_aad(tenant_id, credential_id, r.provider_kind),
        )
        return r.provider_kind, api_key
