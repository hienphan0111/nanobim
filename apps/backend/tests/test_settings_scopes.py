"""settings_scopes storage, repository and createProject integration on real PostgreSQL."""

from __future__ import annotations

import uuid
from concurrent.futures import ThreadPoolExecutor

import pytest
from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text
from sqlalchemy.exc import IntegrityError

from nanobim_backend.app.settings import ensure_caller_scopes
from nanobim_backend.infra.db import make_engine
from nanobim_backend.infra.migrate import MIGRATIONS_DIR
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests import test_projects_create
from tests.test_authorization import tenant, user
from tests.test_projects_create import admin, body, count, post
from tests.test_scopes_repo import _project

client = test_projects_create.client


def test_ensure_is_idempotent_and_tenant_scoped(db_engine: Engine) -> None:
    t, other = tenant(db_engine), tenant(db_engine)
    uid, _ = user(db_engine, t)
    with SqlUnitOfWork(db_engine) as uow:
        a = uow.settings_scopes.ensure(t, "USER", uid)
        b = uow.settings_scopes.ensure(t, "USER", uid)
        assert a.id == b.id and a.revision == 1 and dict(a.values) == {}
        assert uow.settings_scopes.get(t, a.id) == a
        assert uow.settings_scopes.get(other, a.id) is None
        assert uow.settings_scopes.lock(other, a.id) is None
        assert uow.settings_scopes.update_values(other, a.id, {"k": 99}, 99) is None
        assert uow.settings_scopes.lock(t, a.id) == a
        updated = uow.settings_scopes.update_values(t, a.id, {"k": 1}, 2)
        assert updated is not None and dict(updated.values) == {"k": 1} and updated.revision == 2


def test_concurrent_ensure_returns_one_row(db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, _ = user(db_engine, t)

    def run(_: int) -> uuid.UUID:
        with SqlUnitOfWork(db_engine) as uow:
            return uow.settings_scopes.ensure(t, "USER", uid).id

    with ThreadPoolExecutor(8) as pool:
        ids = set(pool.map(run, range(8)))
    assert len(ids) == 1
    assert count(db_engine, "SELECT count(*) FROM settings_scopes WHERE owner_id = :o", o=uid) == 1


def test_ensure_caller_scopes(db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, _ = user(db_engine, t)
    with SqlUnitOfWork(db_engine) as uow:
        u, ts = ensure_caller_scopes(uow, t, uid)
    with SqlUnitOfWork(db_engine) as uow:
        assert ensure_caller_scopes(uow, t, uid) == (u, ts)
    assert u != ts


def test_constraints(db_engine: Engine) -> None:
    t = tenant(db_engine)
    insert = text(
        "INSERT INTO settings_scopes (id, tenant_id, kind, owner_id) VALUES (:i, :t, :k, :o)"
    )
    for tid, kind in ((uuid.uuid4(), "USER"), (t, "DEVICE")):
        with pytest.raises(IntegrityError), db_engine.begin() as conn:
            conn.execute(insert, {"i": uuid.uuid4(), "t": tid, "k": kind, "o": uuid.uuid4()})


def test_create_project_creates_scope_and_replay_does_not_duplicate(
    client: TestClient,
    db_engine: Engine,
) -> None:
    t = tenant(db_engine)
    uid, headers = admin(db_engine, t)
    key = str(uuid.uuid4())
    first = post(client, headers, body(uid), key)
    again = post(client, headers, body(uid), key)
    assert first.status_code == 201 and again.status_code == 201
    pid = first.json()["id"]
    sql = "SELECT count(*) FROM settings_scopes WHERE kind = 'PROJECT' AND owner_id = :p"
    assert count(db_engine, sql, p=pid) == 1


def test_create_project_conflict_leaves_no_scope(
    client: TestClient,
    db_engine: Engine,
) -> None:
    t = tenant(db_engine)
    uid, headers = admin(db_engine, t)
    assert post(client, headers, body(uid)).status_code == 201
    assert post(client, headers, body(uid)).status_code == 409
    assert count(db_engine, "SELECT count(*) FROM settings_scopes WHERE kind = 'PROJECT'") == 1


def test_migration_backfills_and_cycles(pg_server: str) -> None:
    admin_engine = make_engine(f"{pg_server}/postgres")
    with admin_engine.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
        conn.execute(text("CREATE DATABASE scopes_backfill"))
    admin_engine.dispose()
    config = Config()
    config.set_main_option("script_location", str(MIGRATIONS_DIR))
    engine = make_engine(f"{pg_server}/scopes_backfill")
    try:
        with engine.connect() as conn:
            config.attributes["connection"] = conn
            command.upgrade(config, "0013")
            conn.commit()
        t1, t2 = tenant(engine), tenant(engine)
        p1, p2, p3 = (
            _project(engine, t1, "A", with_scope=False),
            _project(engine, t1, "B", with_scope=False),
            _project(engine, t2, "A", with_scope=False),
        )
        with engine.connect() as conn:
            config.attributes["connection"] = conn
            command.upgrade(config, "0014")
            conn.commit()
            command.downgrade(config, "0013")
            conn.commit()
            command.upgrade(config, "0014")
            conn.commit()
        rows = count(engine, "SELECT count(*) FROM settings_scopes WHERE kind = 'PROJECT'")
        assert rows == 3
        assert count(engine, "SELECT count(*) FROM settings_scopes WHERE kind = 'TENANT'") == 2
        assert (
            count(
                engine,
                "SELECT count(*) FROM settings_scopes WHERE owner_id = ANY(:ids)",
                ids=[p1, p2, p3],
            )
            == 3
        )
    finally:
        engine.dispose()


def test_audit_nullable_project_migration_round_trip(pg_server: str) -> None:
    admin_engine = make_engine(f"{pg_server}/postgres")
    with admin_engine.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
        conn.execute(text("CREATE DATABASE audit_nullable"))
    admin_engine.dispose()
    config = Config()
    config.set_main_option("script_location", str(MIGRATIONS_DIR))
    engine = make_engine(f"{pg_server}/audit_nullable")
    nullable = "SELECT is_nullable = 'YES' FROM information_schema.columns "
    nullable += "WHERE table_name = 'audit_records' AND column_name = 'project_id'"
    try:
        with engine.connect() as conn:
            config.attributes["connection"] = conn
            command.upgrade(config, "0014")
            conn.commit()
            t = tenant(engine)
            uid, _ = user(engine, t)
            pid = _project(engine, t, "AUD")
            insert = (
                "INSERT INTO audit_records (id, tenant_id, project_id, actor_id, action, "
                "entity_id, entity_revision, outcome, correlation_id) VALUES "
                "(:i, :t, :p, :a, 'x', :e, 1, 'SUCCEEDED', :c)"
            )
            ids = {"t": t, "a": uid, "e": uuid.uuid4(), "c": uuid.uuid4()}
            with engine.begin() as c2:
                c2.execute(text(insert), {**ids, "i": uuid.uuid4(), "p": pid})
            assert count(engine, nullable) == 0
            command.upgrade(config, "0015")
            conn.commit()
            assert count(engine, nullable) == 1
            with engine.begin() as c2:
                c2.execute(text(insert), {**ids, "i": uuid.uuid4(), "p": None})
            with pytest.raises(IntegrityError), engine.begin() as c2:
                c2.execute(text(insert), {**ids, "i": uuid.uuid4(), "p": uuid.uuid4()})
            with engine.begin() as c2:
                c2.execute(
                    text("ALTER TABLE audit_records DISABLE TRIGGER audit_records_append_only")
                )
                c2.execute(text("DELETE FROM audit_records WHERE project_id IS NULL"))
                c2.execute(
                    text("ALTER TABLE audit_records ENABLE TRIGGER audit_records_append_only")
                )
            command.downgrade(config, "0014")
            conn.commit()
            assert count(engine, nullable) == 0
            assert count(engine, "SELECT count(*) FROM audit_records") == 1
    finally:
        engine.dispose()
