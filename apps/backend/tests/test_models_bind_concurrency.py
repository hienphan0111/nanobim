"""Concurrent bindModel races on real PostgreSQL."""

from __future__ import annotations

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
from tests.test_authorization import ISSUER, NOW, Keys, member, project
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
