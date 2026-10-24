"""Devices table and repository on real PostgreSQL."""

from __future__ import annotations

import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from queue import Queue

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import Engine, text
from sqlalchemy.exc import IntegrityError

from nanobim_backend.app.messages import (
    DEVICE_EXPIRED,
    DEVICE_ID_CONFLICT,
    DEVICE_REVOKED,
    MESSAGES,
)
from nanobim_backend.app.ports import DeviceProfile, DeviceRow
from nanobim_backend.domain.devices import mint_credential
from nanobim_backend.infra.config import ConfigError, Settings
from nanobim_backend.infra.db import make_engine
from nanobim_backend.infra.migrate import MIGRATIONS_DIR
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.conftest import _execute_autocommit
from tests.test_scopes_repo import _tenant, _user

T0 = datetime(2026, 10, 24, 0, 0, tzinfo=UTC)
HASH = "a" * 64


def _device(tenant: uuid.UUID, user: uuid.UUID, **overrides: object) -> DeviceRow:
    row = DeviceRow(
        device_id=uuid.uuid4(),
        tenant_id=tenant,
        user_id=user,
        status="ACTIVE",
        hostname="pc-1",
        os_build="22631",
        agent_build_hash=HASH,
        adapter_lanes=("revit",),
        credential_hash=mint_credential()[1],
        credential_expires_at=T0 + timedelta(days=30),
        enrolled_at=T0,
        last_seen=T0,
        revoked_at=None,
        revision=1,
    )
    # Tests override heterogeneous dataclass fields, which cannot share one keyword value type.
    return replace(row, **overrides)  # type: ignore[arg-type]


def _revoked(tenant: uuid.UUID, user: uuid.UUID, **overrides: object) -> DeviceRow:
    return _device(
        tenant,
        user,
        status="REVOKED",
        credential_hash=None,
        credential_expires_at=None,
        revoked_at=T0,
        **overrides,
    )


def _store(engine: Engine, row: DeviceRow) -> bool:
    with SqlUnitOfWork(engine) as uow:
        return uow.devices.insert_if_absent(row)


def _get(engine: Engine, device_id: uuid.UUID) -> DeviceRow:
    with SqlUnitOfWork(engine) as uow:
        row = uow.devices.lock(device_id)
    assert row is not None
    return row


def test_migration_roundtrip(pg_server: str) -> None:
    _execute_autocommit(pg_server, "CREATE DATABASE devices_0021_roundtrip")
    config = Config()
    config.set_main_option("script_location", str(MIGRATIONS_DIR))
    engine = make_engine(f"{pg_server}/devices_0021_roundtrip")
    try:
        with engine.connect() as conn:
            config.attributes["connection"] = conn
            command.upgrade(config, "head")
            conn.commit()
            assert conn.execute(text("SELECT to_regclass('devices')")).scalar()
            command.downgrade(config, "0020")
            conn.commit()
            assert conn.execute(text("SELECT to_regclass('devices')")).scalar() is None
            command.upgrade(config, "head")
            conn.commit()
            assert conn.execute(text("SELECT to_regclass('devices')")).scalar()
    finally:
        engine.dispose()


def test_insert_roundtrip_and_conflict_changes_nothing(db_engine: Engine) -> None:
    t = _tenant(db_engine)
    u = _user(db_engine, t)
    row = _device(t, u)
    assert _store(db_engine, row) is True
    assert _get(db_engine, row.device_id) == row
    assert _store(db_engine, replace(row, hostname="other", credential_hash=b"x" * 32)) is False
    assert _get(db_engine, row.device_id) == row
    other_t = _tenant(db_engine)
    other_u = _user(db_engine, other_t)
    assert _store(db_engine, _device(other_t, other_u, device_id=row.device_id)) is False
    assert _get(db_engine, row.device_id) == row


def test_lock_scopes(db_engine: Engine) -> None:
    t = _tenant(db_engine)
    row = _device(t, _user(db_engine, t))
    _store(db_engine, row)
    with SqlUnitOfWork(db_engine) as uow:
        assert uow.devices.lock_in_tenant(t, row.device_id) == row
        assert uow.devices.lock_in_tenant(_tenant(db_engine), row.device_id) is None
        assert uow.devices.lock(uuid.uuid4()) is None


def test_foreign_tenant_user_rejected(db_engine: Engine) -> None:
    t = _tenant(db_engine)
    foreign_user = _user(db_engine, _tenant(db_engine))
    with pytest.raises(IntegrityError, match="foreign key"):
        _store(db_engine, _device(t, foreign_user))


def test_credential_hash_unique_but_revoked_nulls_coexist(db_engine: Engine) -> None:
    t = _tenant(db_engine)
    u = _user(db_engine, t)
    first = _device(t, u)
    _store(db_engine, first)
    with pytest.raises(IntegrityError, match="uq_devices_credential_hash"):
        _store(db_engine, _device(t, u, credential_hash=first.credential_hash))
    _store(db_engine, _revoked(t, u))
    _store(db_engine, _revoked(t, u))


@pytest.mark.parametrize(
    "overrides",
    [
        {"status": "EXPIRED"},
        {"status": "REVOKED"},
        {"revoked_at": T0},
        {"agent_build_hash": "A" * 64},
        {"hostname": ""},
        {"os_build": "x" * 129},
    ],
)
def test_check_constraints(db_engine: Engine, overrides: dict[str, object]) -> None:
    t = _tenant(db_engine)
    with pytest.raises(IntegrityError, match="ck_devices"):
        _store(db_engine, _device(t, _user(db_engine, t), **overrides))


def test_replace_credential_and_revoke(db_engine: Engine) -> None:
    t = _tenant(db_engine)
    row = _device(t, _user(db_engine, t))
    _store(db_engine, row)
    new_hash = mint_credential()[1]
    exp = T0 + timedelta(days=60)
    with SqlUnitOfWork(db_engine) as uow:
        uow.devices.replace_credential(
            t,
            row.device_id,
            new_hash,
            exp,
            T0 + timedelta(hours=1),
            profile=DeviceProfile(hostname="pc-2", adapter_lanes=("revit", "ifc")),
        )
    got = _get(db_engine, row.device_id)
    assert got == replace(
        row,
        credential_hash=new_hash,
        credential_expires_at=exp,
        last_seen=T0 + timedelta(hours=1),
        revision=2,
        hostname="pc-2",
        adapter_lanes=("revit", "ifc"),
    )
    with SqlUnitOfWork(db_engine) as uow:
        uow.devices.revoke(t, row.device_id, T0 + timedelta(hours=2))
    got = _get(db_engine, row.device_id)
    assert (got.status, got.credential_hash, got.credential_expires_at) == ("REVOKED", None, None)
    assert (got.revoked_at, got.revision) == (T0 + timedelta(hours=2), 3)


def test_authenticate_and_touch(db_engine: Engine) -> None:
    t = _tenant(db_engine)
    u = _user(db_engine, t)
    row = _device(t, u)
    _store(db_engine, row)
    now = T0 + timedelta(hours=1)
    assert row.credential_hash is not None
    with SqlUnitOfWork(db_engine) as uow:
        assert uow.devices.authenticate_and_touch(b"unknown", now, allow_expired=False) is None
        got = uow.devices.authenticate_and_touch(row.credential_hash, now, allow_expired=False)
    assert got is not None and got.last_seen == now
    with SqlUnitOfWork(db_engine) as uow:
        back = uow.devices.authenticate_and_touch(
            row.credential_hash, T0 + timedelta(minutes=5), allow_expired=False
        )
    assert back is not None and back.last_seen == now  # never backwards
    assert _get(db_engine, row.device_id).last_seen == now


def test_authenticate_expired_revoked_and_inactive_owner(db_engine: Engine) -> None:
    t = _tenant(db_engine)
    u = _user(db_engine, t)
    row = _device(t, u)
    _store(db_engine, row)
    assert row.credential_hash is not None and row.credential_expires_at is not None
    at = row.credential_expires_at
    with SqlUnitOfWork(db_engine) as uow:
        assert (
            uow.devices.authenticate_and_touch(row.credential_hash, at, allow_expired=False) is None
        )
        got = uow.devices.authenticate_and_touch(row.credential_hash, at, allow_expired=True)
    assert got is not None and got.last_seen == T0
    assert _get(db_engine, row.device_id).last_seen == T0

    inactive = _user(db_engine, t, active=False)
    other = _device(t, inactive)
    _store(db_engine, other)
    assert other.credential_hash is not None
    with SqlUnitOfWork(db_engine) as uow:
        assert (
            uow.devices.authenticate_and_touch(other.credential_hash, T0, allow_expired=True)
            is None
        )
        uow.devices.revoke(t, row.device_id, T0)
        assert (
            uow.devices.authenticate_and_touch(row.credential_hash, T0, allow_expired=True) is None
        )


def test_list_page_filters_and_keyset(db_engine: Engine) -> None:
    t = _tenant(db_engine)
    u = _user(db_engine, t)
    now = T0 + timedelta(days=10)
    ids = sorted(uuid.uuid4() for _ in range(3))
    active = [_device(t, u, device_id=i, enrolled_at=T0) for i in ids[:2]]
    active.append(_device(t, u, enrolled_at=T0 + timedelta(days=1)))
    expired = [
        _device(
            t, u, enrolled_at=T0 + timedelta(hours=h), credential_expires_at=T0 + timedelta(days=1)
        )
        for h in (1, 2)
    ]
    revoked = [_revoked(t, u, enrolled_at=T0 + timedelta(hours=3))]
    other_user = _device(t, _user(db_engine, t))
    for r in [*active, *expired, *revoked, other_user]:
        _store(db_engine, r)

    def page_all(status: str | None) -> list[uuid.UUID]:
        seen: list[uuid.UUID] = []
        after = None
        while True:
            with SqlUnitOfWork(db_engine) as uow:
                rows = uow.devices.list_page(t, u, status, now, after, 1)
            if not rows:
                return seen
            seen.append(rows[0].device_id)
            after = (rows[0].enrolled_at, rows[0].device_id)

    assert page_all("ACTIVE") == [d.device_id for d in active]  # tie on enrolled_at by id
    assert page_all("EXPIRED") == [d.device_id for d in expired]
    assert page_all("REVOKED") == [d.device_id for d in revoked]
    assert len(page_all(None)) == 6


def test_settings_ttl(env: dict[str, str]) -> None:
    assert Settings.from_env(env).device_credential_ttl_days == 30
    env["NANOBIM_DEVICE_CREDENTIAL_TTL_DAYS"] = "7"
    assert Settings.from_env(env).device_credential_ttl_days == 7
    for bad in ("0", "-1", "abc", "1.5"):
        env["NANOBIM_DEVICE_CREDENTIAL_TTL_DAYS"] = bad
        with pytest.raises(ConfigError):
            Settings.from_env(env)


def test_messages_cataloged() -> None:
    for code in (DEVICE_REVOKED, DEVICE_ID_CONFLICT, DEVICE_EXPIRED):
        assert MESSAGES[code]


def test_authenticate_rechecks_owner_after_device_lock(db_engine: Engine) -> None:
    t = _tenant(db_engine)
    u = _user(db_engine, t)
    row = _device(t, u)
    _store(db_engine, row)
    assert row.credential_hash is not None
    credential_hash = row.credential_hash
    waiter_pid: Queue[int] = Queue()

    def authenticate() -> DeviceRow | None:
        with SqlUnitOfWork(db_engine) as uow:
            uow.session.execute(text("SET LOCAL lock_timeout = '10s'"))
            waiter_pid.put(uow.session.execute(text("SELECT pg_backend_pid()")).scalar_one())
            return uow.devices.authenticate_and_touch(
                credential_hash, T0 + timedelta(hours=1), allow_expired=False
            )

    with ThreadPoolExecutor(max_workers=1) as pool:
        with SqlUnitOfWork(db_engine) as holder:
            assert holder.devices.lock(row.device_id) is not None
            holder_pid: int = holder.session.execute(text("SELECT pg_backend_pid()")).scalar_one()
            authenticating = pool.submit(authenticate)
            pid = waiter_pid.get(timeout=10)
            deadline = time.monotonic() + 10
            with db_engine.connect().execution_options(isolation_level="AUTOCOMMIT") as probe:
                while not probe.execute(
                    text("SELECT :holder = ANY(pg_blocking_pids(:waiter))"),
                    {"holder": holder_pid, "waiter": pid},
                ).scalar_one():
                    assert not authenticating.done(), "authentication finished without blocking"
                    assert time.monotonic() < deadline, "authentication never blocked on holder"
            holder.session.execute(
                text("UPDATE users SET active = false WHERE tenant_id = :t AND id = :u"),
                {"t": t, "u": u},
            )
        assert authenticating.result(timeout=15) is None
    assert _get(db_engine, row.device_id).last_seen == T0
