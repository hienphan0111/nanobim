"""publishProjectConfig under contention (PY-9): lock order, serialized sequence, revoked member."""

from __future__ import annotations

import threading
import time
import uuid
from typing import Any

import pytest
from fastapi.testclient import TestClient
from httpx import Response
from sqlalchemy import Engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.test_authorization import ISSUER, NOW, Keys, member, tenant, token, user
from tests.test_connection_test import DEADLINE, lock_timeout_engine, wait_blocked_by
from tests.test_project_config_publish import AREA, body, get, publish, rows
from tests.test_projects_read import check, make_project


def request_client(env: dict[str, str], engine: Engine) -> tuple[TestClient, Engine]:
    """A client whose sessions give up on a lock after DEADLINE seconds (the blocked side)."""
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    blocked = lock_timeout_engine(engine)
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(blocked))
    app.state.clock = lambda: NOW
    return TestClient(app), blocked


@pytest.fixture
def world(db_engine: Engine) -> tuple[uuid.UUID, uuid.UUID, uuid.UUID, str]:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    pid = make_project(db_engine, t, "P1")
    member(db_engine, t, pid, uid, "PROJECT_MANAGER")
    return t, pid, uid, sub


def wait_lock_waiters(engine: Engine, count: int) -> None:
    """Poll from an autocommit observer until ``count`` backends wait on a lock.

    The second waiter on a row queues behind the first one, not behind the holder, so
    ``pg_blocking_pids(pid) @> holder`` would see only one of them.
    """
    query = (
        "SELECT count(*) FROM pg_stat_activity "
        "WHERE wait_event_type = 'Lock' AND cardinality(pg_blocking_pids(pid)) > 0"
    )
    deadline = time.monotonic() + DEADLINE
    with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as observer:
        while time.monotonic() < deadline:
            if observer.execute(text(query)).scalar_one() >= count:
                return
    raise AssertionError("not enough backends became blocked on a lock")


def test_two_publishes_on_one_head_exactly_one_wins(
    env: dict[str, str], db_engine: Engine, world: tuple[uuid.UUID, uuid.UUID, uuid.UUID, str]
) -> None:
    _, pid, _, sub = world
    client, blocked_engine = request_client(env, db_engine)
    setup_client = TestClient(client.app)
    head = get(setup_client, sub, pid)
    etag = head.headers["ETag"]
    results: list[Response] = []

    def run(value: int) -> None:
        results.append(publish(client, sub, pid, body(head, [{"key": AREA, "value": value}]), etag))

    threads = [threading.Thread(target=run, args=(v,)) for v in (3, 4)]
    with db_engine.connect() as holder:
        holder.execute(text("SELECT id FROM projects WHERE id = :p FOR UPDATE"), {"p": pid})
        try:
            for thread in threads:
                thread.start()
            wait_lock_waiters(db_engine, 2)
        finally:
            holder.commit()
    for thread in threads:
        thread.join(DEADLINE)
        assert not thread.is_alive()
    blocked_engine.dispose()
    assert sorted(r.status_code for r in results) == [201, 409]
    loser = next(r for r in results if r.status_code == 409)
    assert loser.json()["code"] == "PRECONDITION_FAILED_STALE"
    assert loser.json()["details"] == {"currentSequence": 2}
    assert [r.sequence for r in rows(db_engine, pid)] == [1, 2]


def test_membership_revoked_while_waiting_is_404_and_writes_nothing(
    env: dict[str, str], db_engine: Engine, world: tuple[uuid.UUID, uuid.UUID, uuid.UUID, str]
) -> None:
    _, pid, uid, sub = world
    client, blocked_engine = request_client(env, db_engine)
    setup_client = TestClient(client.app)
    head = get(setup_client, sub, pid)
    result: list[Response] = []
    key = uuid.uuid4()

    def run() -> None:
        result.append(
            publish(
                client, sub, pid, body(head, [{"key": AREA, "value": 3}]), head.headers["ETag"], key
            )
        )

    thread = threading.Thread(target=run)
    with db_engine.connect() as holder:
        holder_pid: int = holder.execute(text("SELECT pg_backend_pid()")).scalar_one()
        holder.execute(
            text(
                "UPDATE project_memberships SET active = false "
                "WHERE project_id = :p AND user_id = :u"
            ),
            {"p": pid, "u": uid},
        )
        try:
            thread.start()
            assert len(wait_blocked_by(db_engine, holder_pid)) == 1
        finally:
            holder.commit()
    thread.join(DEADLINE)
    assert not thread.is_alive()
    blocked_engine.dispose()
    assert result[0].status_code == 404, result[0].text
    assert [r.sequence for r in rows(db_engine, pid)] == [1]
    with db_engine.connect() as conn:
        records: int = conn.execute(
            text("SELECT count(*) FROM idempotency_records WHERE idem_key = :k"), {"k": key}
        ).scalar_one()
    assert records == 0


def test_profile_refresh_runs_before_the_project_lock(
    env: dict[str, str], db_engine: Engine, world: tuple[uuid.UUID, uuid.UUID, uuid.UUID, str]
) -> None:
    """No lock-order regression: the blocked publish holds no ``users`` row lock."""
    _, pid, uid, sub = world
    client, blocked_engine = request_client(env, db_engine)
    setup_client = TestClient(client.app)
    head = get(setup_client, sub, pid)
    result: list[Response] = []
    claims: dict[str, Any] = {"name": "Fresh Name", "email": "fresh@example.com"}

    def run() -> None:
        headers = {
            **token(sub, claims=claims),
            "Idempotency-Key": str(uuid.uuid4()),
            "If-Match": head.headers["ETag"],
        }
        payload = body(head, [{"key": AREA, "value": 3}])
        result.append(
            client.post(f"/v2/projects/{pid}/config-versions", json=payload, headers=headers)
        )

    thread = threading.Thread(target=run)
    with db_engine.connect() as holder:
        holder_pid: int = holder.execute(text("SELECT pg_backend_pid()")).scalar_one()
        holder.execute(text("SELECT id FROM projects WHERE id = :p FOR UPDATE"), {"p": pid})
        try:
            thread.start()
            blocked = wait_blocked_by(db_engine, holder_pid)
            assert len(blocked) == 1
            with db_engine.connect().execution_options(isolation_level="AUTOCOMMIT") as obs:
                held: int = obs.execute(
                    text(
                        "SELECT count(*) FROM pg_locks l JOIN pg_class c ON c.oid = l.relation "
                        "WHERE l.pid = :p AND c.relname = 'users' AND l.granted "
                        "AND l.mode IN ('RowExclusiveLock', 'RowShareLock')"
                    ),
                    {"p": blocked[0]},
                ).scalar_one()
            assert held == 0
        finally:
            holder.commit()
    thread.join(DEADLINE)
    assert not thread.is_alive()
    blocked_engine.dispose()
    check(client, result[0], "publishProjectConfig")
    assert result[0].status_code == 201, result[0].text
    with db_engine.connect() as conn:
        row = conn.execute(
            text("SELECT display_name, email FROM users WHERE id = :u"), {"u": uid}
        ).one()
    assert (row.display_name, row.email) == ("Fresh Name", "fresh@example.com")
