"""Provider credential vault table and repository on real PostgreSQL."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from typing import Any

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import Engine, text
from sqlalchemy.exc import IntegrityError, OperationalError

from nanobim_backend.app.ports import (
    CredentialDecryptError,
    CredentialVaultUnavailable,
    ProviderCredentialRow,
)
from nanobim_backend.domain.provider_credentials import format_ref
from nanobim_backend.infra.credential_cipher import AesGcmCredentialCipher
from nanobim_backend.infra.db import make_engine
from nanobim_backend.infra.migrate import MIGRATIONS_DIR
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.conftest import _execute_autocommit
from tests.test_scopes_repo import _tenant, _user

T0 = datetime(2026, 10, 24, tzinfo=UTC)
CIPHER = AesGcmCredentialCipher(bytes(range(32)), "k1")
KEY = "sk-ant-very-secret"


def _uow(engine: Engine, cipher: AesGcmCredentialCipher | None = CIPHER) -> SqlUnitOfWork:
    return SqlUnitOfWork(engine, cipher)


def _scope(engine: Engine, tenant: uuid.UUID) -> uuid.UUID:
    sid = uuid.uuid4()
    with engine.begin() as conn:
        conn.execute(
            text(
                "INSERT INTO settings_scopes (id, tenant_id, kind, owner_id) "
                "VALUES (:i, :t, 'TENANT', :t)"
            ),
            {"i": sid, "t": tenant},
        )
    return sid


def _put(
    engine: Engine, tenant: uuid.UUID, user: uuid.UUID, kind: str = "anthropic"
) -> ProviderCredentialRow:
    with _uow(engine) as uow:
        return uow.provider_credentials.insert(tenant, kind, KEY, user, T0)


def _raw(engine: Engine, cid: uuid.UUID) -> dict[str, Any]:
    with engine.connect() as conn:
        r = conn.execute(text("SELECT * FROM provider_credentials WHERE id = :i"), {"i": cid}).one()
    return dict(r._mapping)


def test_migration_roundtrip(pg_server: str) -> None:
    _execute_autocommit(pg_server, "CREATE DATABASE provider_credentials_0022_roundtrip")
    config = Config()
    config.set_main_option("script_location", str(MIGRATIONS_DIR))
    engine = make_engine(f"{pg_server}/provider_credentials_0022_roundtrip")
    try:
        with engine.connect() as conn:
            config.attributes["connection"] = conn
            command.upgrade(config, "head")
            conn.commit()
            assert conn.execute(text("SELECT to_regclass('provider_credentials')")).scalar()
            command.downgrade(config, "0021")
            conn.commit()
            assert conn.execute(text("SELECT to_regclass('provider_credentials')")).scalar() is None
            command.upgrade(config, "head")
            conn.commit()
            assert conn.execute(text("SELECT to_regclass('provider_credentials')")).scalar()
    finally:
        engine.dispose()


def test_insert_encrypts_and_ids_nonces_differ(db_engine: Engine) -> None:
    t = _tenant(db_engine)
    u = _user(db_engine, t)
    a, b = _put(db_engine, t, u), _put(db_engine, t, u)
    raw_a, raw_b = _raw(db_engine, a.id), _raw(db_engine, b.id)
    assert a.key_id == "k1" and a.settings_scope_id is None and a.deleted_at is None
    assert KEY.encode() not in bytes(raw_a["ciphertext"])
    assert len(bytes(raw_a["nonce"])) == 12
    assert raw_a["key_id"] == "k1"
    assert a.id != b.id
    assert raw_a["nonce"] != raw_b["nonce"] and raw_a["ciphertext"] != raw_b["ciphertext"]


def test_foreign_tenant_creator_and_scope_rejected(db_engine: Engine) -> None:
    t = _tenant(db_engine)
    other = _tenant(db_engine)
    with pytest.raises(IntegrityError, match="foreign key"):
        _put(db_engine, t, _user(db_engine, other))
    row = _put(db_engine, t, _user(db_engine, t))
    foreign_scope = _scope(db_engine, other)
    with pytest.raises(IntegrityError, match="foreign key"), _uow(db_engine) as uow:
        uow.provider_credentials.attach(t, foreign_scope, [row.id])


def test_attach_attached_and_reveal(db_engine: Engine) -> None:
    t = _tenant(db_engine)
    u = _user(db_engine, t)
    scope = _scope(db_engine, t)
    a, b = _put(db_engine, t, u), _put(db_engine, t, u, "openai")
    with _uow(db_engine) as uow:
        uow.provider_credentials.attach(t, scope, [a.id, b.id])
    with _uow(db_engine) as uow:
        repo = uow.provider_credentials
        assert [r.id for r in repo.attached(t, scope)] == sorted([a.id, b.id])
        assert repo.attached(_tenant(db_engine), scope) == []
        assert repo.reveal(t, format_ref(a.id)) == ("anthropic", KEY)
        assert repo.reveal(t, format_ref(b.id)) == ("openai", KEY)


def test_reveal_returns_none_for_unusable_refs(db_engine: Engine) -> None:
    t = _tenant(db_engine)
    row = _put(db_engine, t, _user(db_engine, t))
    other = _tenant(db_engine)
    with _uow(db_engine) as uow:
        repo = uow.provider_credentials
        assert repo.reveal(other, format_ref(row.id)) is None
        assert repo.reveal(t, format_ref(uuid.uuid4())) is None
        assert repo.reveal(t, "cred_garbage") is None
        assert repo.reveal(t, "xyz") is None
        repo.delete(t, [row.id], T0)
        assert repo.reveal(t, format_ref(row.id)) is None


def test_reveal_rejects_ciphertext_moved_to_other_tenant_or_kind(db_engine: Engine) -> None:
    t = _tenant(db_engine)
    u = _user(db_engine, t)
    src = _put(db_engine, t, u)
    other = _tenant(db_engine)
    other_user = _user(db_engine, other)
    copy_tenant = _put(db_engine, other, other_user)
    copy_kind = _put(db_engine, t, u, "openai")
    with db_engine.begin() as conn:
        conn.execute(
            text(
                "UPDATE provider_credentials d SET ciphertext = s.ciphertext, nonce = s.nonce "
                "FROM provider_credentials s WHERE s.id = :src AND d.id = :dst"
            ),
            {"src": src.id, "dst": copy_tenant.id},
        )
        conn.execute(
            text(
                "UPDATE provider_credentials d SET ciphertext = s.ciphertext, nonce = s.nonce "
                "FROM provider_credentials s WHERE s.id = :src AND d.id = :dst"
            ),
            {"src": src.id, "dst": copy_kind.id},
        )
    with _uow(db_engine) as uow:
        with pytest.raises(CredentialDecryptError):
            uow.provider_credentials.reveal(other, format_ref(copy_tenant.id))
        with pytest.raises(CredentialDecryptError):
            uow.provider_credentials.reveal(t, format_ref(copy_kind.id))


def test_reveal_rejects_row_whose_tenant_or_kind_changed_in_place(db_engine: Engine) -> None:
    t = _tenant(db_engine)
    u = _user(db_engine, t)
    moved, rekinded = _put(db_engine, t, u), _put(db_engine, t, u)
    other = _tenant(db_engine)
    other_user = _user(db_engine, other)
    with db_engine.begin() as conn:
        conn.execute(
            text("UPDATE provider_credentials SET tenant_id = :t, created_by = :u WHERE id = :i"),
            {"t": other, "u": other_user, "i": moved.id},
        )
        conn.execute(
            text("UPDATE provider_credentials SET provider_kind = 'openai' WHERE id = :i"),
            {"i": rekinded.id},
        )
    with _uow(db_engine) as uow:
        with pytest.raises(CredentialDecryptError):
            uow.provider_credentials.reveal(other, format_ref(moved.id))
        with pytest.raises(CredentialDecryptError):
            uow.provider_credentials.reveal(t, format_ref(rekinded.id))


def test_delete_wipes_secret_and_is_idempotent(db_engine: Engine) -> None:
    t = _tenant(db_engine)
    u = _user(db_engine, t)
    scope = _scope(db_engine, t)
    row = _put(db_engine, t, u)
    later = datetime(2026, 10, 25, tzinfo=UTC)
    with _uow(db_engine) as uow:
        uow.provider_credentials.attach(t, scope, [row.id])
        uow.provider_credentials.delete(t, [row.id], T0)
    raw = _raw(db_engine, row.id)
    assert raw["ciphertext"] is None and raw["nonce"] is None
    assert raw["settings_scope_id"] is None and raw["deleted_at"] == T0
    with _uow(db_engine) as uow:
        uow.provider_credentials.delete(t, [row.id], later)
        assert uow.provider_credentials.attached(t, scope) == []
    assert _raw(db_engine, row.id)["deleted_at"] == T0


def test_delete_ignores_other_tenants_rows(db_engine: Engine) -> None:
    t = _tenant(db_engine)
    row = _put(db_engine, t, _user(db_engine, t))
    with _uow(db_engine) as uow:
        uow.provider_credentials.delete(_tenant(db_engine), [row.id], T0)
    assert _raw(db_engine, row.id)["deleted_at"] is None


def test_check_constraints_reject_deleted_row_with_secret_or_scope(db_engine: Engine) -> None:
    t = _tenant(db_engine)
    scope = _scope(db_engine, t)
    row = _put(db_engine, t, _user(db_engine, t))
    for sql in (
        "UPDATE provider_credentials SET deleted_at = now() WHERE id = :i",
        "UPDATE provider_credentials SET ciphertext = NULL WHERE id = :i",
        "UPDATE provider_credentials SET nonce = '\\x00' WHERE id = :i",
    ):
        with (
            pytest.raises(IntegrityError, match="ck_provider_credentials"),
            db_engine.begin() as conn,
        ):
            conn.execute(text(sql), {"i": row.id})
    with _uow(db_engine) as uow:
        uow.provider_credentials.delete(t, [row.id], T0)
    with (
        pytest.raises(IntegrityError, match="ck_provider_credentials_deleted_detached"),
        db_engine.begin() as conn,
    ):
        conn.execute(
            text("UPDATE provider_credentials SET settings_scope_id = :s WHERE id = :i"),
            {"s": scope, "i": row.id},
        )


def test_lock_many_orders_locks_and_skips_other_tenants(db_engine: Engine) -> None:
    t = _tenant(db_engine)
    u = _user(db_engine, t)
    rows = [_put(db_engine, t, u) for _ in range(3)]
    foreign = _put(db_engine, (o := _tenant(db_engine)), _user(db_engine, o))
    ids = [r.id for r in rows] + [foreign.id]
    with _uow(db_engine) as uow:
        locked = uow.provider_credentials.lock_many(t, ids[::-1])
        assert [r.id for r in locked] == sorted(r.id for r in rows)
        with db_engine.connect() as conn, pytest.raises(OperationalError, match="obtain lock"):
            conn.execute(
                text("SELECT 1 FROM provider_credentials WHERE id = :i FOR UPDATE NOWAIT"),
                {"i": rows[0].id},
            )


def test_without_cipher_insert_and_reveal_raise_and_write_nothing(db_engine: Engine) -> None:
    t = _tenant(db_engine)
    u = _user(db_engine, t)
    row = _put(db_engine, t, u)
    with pytest.raises(CredentialVaultUnavailable), _uow(db_engine, None) as uow:
        uow.provider_credentials.insert(t, "anthropic", KEY, u, T0)
    with pytest.raises(CredentialVaultUnavailable), _uow(db_engine, None) as uow:
        uow.provider_credentials.reveal(t, format_ref(row.id))
    with db_engine.connect() as conn:
        assert conn.execute(text("SELECT count(*) FROM provider_credentials")).scalar() == 1
