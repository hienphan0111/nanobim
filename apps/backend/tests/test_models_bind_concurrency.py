"""Concurrent bindModel races on real PostgreSQL."""

from __future__ import annotations

import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from typing import Any, Self

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.app.ports import ModelBindingRepository, ModelBindingRow
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.test_authorization import ISSUER, NOW, Keys, member, project, token
from tests.test_models_bind import World, bind, rows


class _Gated:
    """Waits on a barrier after the pre-read and before the insert, so both reads see nothing."""

    def __init__(self, inner: ModelBindingRepository, barrier: Barrier) -> None:
        self._inner = inner
        self._barrier = barrier

    def insert(self, row: ModelBindingRow) -> None:
        self._barrier.wait(timeout=10)
        self._inner.insert(row)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)


def _client(env: dict[str, str], engine: Engine, barrier: Barrier) -> TestClient:
    class GatedUnitOfWork(SqlUnitOfWork):
        def __enter__(self) -> Self:
            super().__enter__()
            self.session.execute(text("SET LOCAL lock_timeout = '10s'"))
            return self

        @property
        def model_bindings(self) -> Any:
            return _Gated(super().model_bindings, barrier)

    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: GatedUnitOfWork(engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


def _race(client: TestClient, w: World, targets: list[object], key: str) -> list[httpx.Response]:
    devices = [w.device, w.new_device()]  # one device row lock per request, so both reach insert

    def attempt(index: int) -> httpx.Response:
        project_id = targets[index]
        body = {
            "documentKey": key,
            "identityKind": "CENTRAL",
            "deviceSessionId": str(devices[index]),
            "displayName": "Tower",
        }
        return bind(client, w.sub, project_id, body, str(uuid.uuid4()))

    with ThreadPoolExecutor(len(targets)) as pool:
        return list(pool.map(attempt, range(len(targets))))


@pytest.mark.parametrize("cross_project", [False, True])
def test_race_has_one_winner(env: dict[str, str], db_engine: Engine, cross_project: bool) -> None:
    w = World(db_engine)
    other = w.project
    if cross_project:
        other = project(db_engine, w.tenant)
        member(db_engine, w.tenant, other, w.user, "PROJECT_MANAGER")
    client = _client(env, db_engine, Barrier(2))
    results = _race(client, w, [w.project, other], f"race-{uuid.uuid4()}")
    assert sorted(r.status_code for r in results) == [201, 409]
    loser = next(r for r in results if r.status_code == 409)
    winner = next(r for r in results if r.status_code == 201)
    if cross_project:
        assert loser.json()["code"] == "MODEL_BOUND_ELSEWHERE" and "details" not in loser.json()
    else:
        assert loser.json()["code"] == "MODEL_ALREADY_BOUND"
        assert loser.json()["details"] == {"modelId": winner.json()["id"]}
    assert rows(db_engine) == 1
    assert rows(db_engine, "audit_records", "action='model.bind'") == 1


def _blocked_by(engine: Engine, holder_pid: int) -> bool:
    with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
        row = conn.execute(
            text(
                "SELECT 1 FROM pg_stat_activity p WHERE :h = ANY(pg_blocking_pids(p.pid)) LIMIT 1"
            ),
            {"h": holder_pid},
        ).first()
    return row is not None


def _locked_bind(
    client: TestClient,
    engine: Engine,
    w: World,
    statement: str,
    params: dict[str, Any],
    commit: bool,
) -> httpx.Response:
    """Connection B takes the lock first and holds it; bind blocks; then B commits or rolls back."""
    assert client.get(f"/v2/projects/{w.project}", headers=token(w.sub)).status_code == 200
    # ^ settles the profile refresh, so the only user-row lock bind takes is bind_model's own
    with engine.connect() as holder:
        holder_pid = int(holder.execute(text("SELECT pg_backend_pid()")).scalar_one())
        holder.execute(text(statement), params)
        with ThreadPoolExecutor(1) as pool:
            future = pool.submit(bind, client, w.sub, w.project, w.body(), str(uuid.uuid4()))
            deadline = time.monotonic() + 15
            try:
                while not _blocked_by(engine, holder_pid):
                    assert not future.done(), "bind finished without blocking on the holder"
                    assert time.monotonic() < deadline, "bind never blocked on the holder"
            finally:
                if commit:
                    holder.commit()
                else:
                    holder.rollback()
            return future.result(timeout=30)


def _nothing_written(engine: Engine, w: World) -> None:
    assert rows(engine, "model_bindings", f"project_id = '{w.project}'") == 0
    assert (
        rows(engine, "audit_records", f"action = 'model.bind' AND project_id = '{w.project}'") == 0
    )
    assert rows(engine, "idempotency_records", f"actor_id = '{w.user}'") == 0


def _plain_client(env: dict[str, str], engine: Engine) -> TestClient:
    class TimedUnitOfWork(SqlUnitOfWork):
        def __enter__(self) -> Self:
            super().__enter__()
            self.session.execute(text("SET LOCAL lock_timeout = '20s'"))
            return self

    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: TimedUnitOfWork(engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


LOCKS: list[tuple[str, str, str, int, str | None]] = [
    ("user", "UPDATE users SET active = false WHERE id = :user", "user", 404, "NOT_FOUND"),
    (
        "membership-inactive",
        "UPDATE project_memberships SET active = false "
        "WHERE project_id = :project AND user_id = :user",
        "membership",
        404,
        "NOT_FOUND",
    ),
    (
        "membership-removed",
        "DELETE FROM project_memberships WHERE project_id = :project AND user_id = :user",
        "membership",
        404,
        "NOT_FOUND",
    ),
    (
        "project-archived",
        "UPDATE projects SET archived_at = now() WHERE id = :project",
        "project",
        409,
        "PROJECT_ARCHIVED",
    ),
    (
        "device-revoked",
        "UPDATE devices SET status = 'REVOKED', credential_hash = NULL, "
        "credential_expires_at = NULL, revoked_at = now() WHERE device_id = :device",
        "device",
        422,
        "DEVICE_SESSION_INVALID",
    ),
]


@pytest.mark.parametrize(
    ("statement", "status", "code"), [c[1:2] + c[3:] for c in LOCKS], ids=[c[0] for c in LOCKS]
)
def test_state_change_committed_while_blocked_refuses(
    env: dict[str, str], db_engine: Engine, statement: str, status: int, code: str
) -> None:
    w = World(db_engine)
    client = _plain_client(env, db_engine)
    params = {"user": w.user, "project": w.project, "device": w.device}
    resp = _locked_bind(client, db_engine, w, statement, params, commit=True)
    assert (resp.status_code, resp.json()["code"]) == (status, code)
    _nothing_written(db_engine, w)


def test_rolled_back_lock_holder_lets_bind_succeed(env: dict[str, str], db_engine: Engine) -> None:
    w = World(db_engine)
    client = _plain_client(env, db_engine)
    resp = _locked_bind(
        client,
        db_engine,
        w,
        "UPDATE users SET active = false WHERE id = :user",
        {"user": w.user},
        commit=False,
    )
    assert resp.status_code == 201, resp.text
    assert rows(db_engine) == 1
