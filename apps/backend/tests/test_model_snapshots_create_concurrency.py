"""createModelSnapshot decides from locked rows: a revocation or archive committed meanwhile wins.

PY-9: connection B takes the lock first and holds it; the create blocks on it (proved with
``pg_blocking_pids``, polled from an autocommit connection with a deadline); then B commits or
rolls back.
"""

from __future__ import annotations

import time
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Self

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.test_authorization import ISSUER, NOW, Keys, token
from tests.test_model_snapshots_create import World, count, post, rows


def _client(env: dict[str, str], engine: Engine) -> TestClient:
    class TimedUnitOfWork(SqlUnitOfWork):
        def __enter__(self) -> Self:
            super().__enter__()
            self.session.execute(text("SET LOCAL lock_timeout = '20s'"))
            return self

    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: TimedUnitOfWork(engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


def _blocked_by(engine: Engine, holder_pid: int) -> bool:
    with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
        row = conn.execute(
            text(
                "SELECT 1 FROM pg_stat_activity p WHERE :h = ANY(pg_blocking_pids(p.pid)) LIMIT 1"
            ),
            {"h": holder_pid},
        ).first()
    return row is not None


def _locked_create(
    client: TestClient,
    engine: Engine,
    w: World,
    statement: str,
    params: dict[str, Any],
    commit: bool,
) -> httpx.Response:
    payload = w.snap_body(w.binding_with_key())
    assert client.get(f"/v2/projects/{w.pid}", headers=token(w.sub)).status_code == 200
    # ^ settles the profile refresh, so the only user-row lock create takes is its own
    with engine.connect() as holder:
        holder_pid = int(holder.execute(text("SELECT pg_backend_pid()")).scalar_one())
        holder.execute(text(statement), params)
        with ThreadPoolExecutor(1) as pool:
            future = pool.submit(post, client, w.pid, w.sub, payload)
            deadline = time.monotonic() + 15
            try:
                while not _blocked_by(engine, holder_pid):
                    assert not future.done(), "create finished without blocking on the holder"
                    assert time.monotonic() < deadline, "create never blocked on the holder"
            finally:
                if commit:
                    holder.commit()
                else:
                    holder.rollback()
            return future.result(timeout=30)


LOCKS: list[tuple[str, str, int, str]] = [
    ("user", "UPDATE users SET active = false WHERE id = :user", 404, "NOT_FOUND"),
    (
        "membership-inactive",
        "UPDATE project_memberships SET active = false "
        "WHERE project_id = :project AND user_id = :user",
        404,
        "NOT_FOUND",
    ),
    (
        "project-archived",
        "UPDATE projects SET archived_at = now() WHERE id = :project",
        409,
        "PROJECT_ARCHIVED",
    ),
]


@pytest.mark.parametrize(
    ("statement", "status", "code"), [c[1:] for c in LOCKS], ids=[c[0] for c in LOCKS]
)
def test_state_change_committed_while_blocked_refuses(
    env: dict[str, str], db_engine: Engine, statement: str, status: int, code: str
) -> None:
    w = World(db_engine)
    client = _client(env, db_engine)
    resp = _locked_create(
        client, db_engine, w, statement, {"user": w.uid, "project": w.pid}, commit=True
    )
    assert (resp.status_code, resp.json()["code"]) == (status, code), resp.text
    assert rows(db_engine) == 0
    assert (
        count(
            db_engine,
            "SELECT count(*) FROM audit_records WHERE action = :a",
            a="model_snapshot.created",
        )
        == 0
    )
    assert (
        count(
            db_engine, "SELECT count(*) FROM idempotency_records WHERE actor_id = :u", u=str(w.uid)
        )
        == 0
    )


def test_rolled_back_lock_holder_lets_create_succeed(
    env: dict[str, str], db_engine: Engine
) -> None:
    w = World(db_engine)
    client = _client(env, db_engine)
    resp = _locked_create(
        client,
        db_engine,
        w,
        "UPDATE users SET active = false WHERE id = :user",
        {"user": w.uid},
        commit=False,
    )
    assert resp.status_code == 201, resp.text
    assert rows(db_engine) == 1
