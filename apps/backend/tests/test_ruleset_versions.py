"""listRulesetVersions through a real PostgreSQL."""

from __future__ import annotations

import json
import uuid
from collections.abc import Iterator
from datetime import datetime, timedelta
from pathlib import Path

import httpx
import pytest
from alembic import command
from alembic.config import Config
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.db import make_engine
from nanobim_backend.infra.migrate import MIGRATIONS_DIR
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.conftest import _execute_autocommit
from tests.contract_harness import assert_route_matches_contract
from tests.test_authorization import ISSUER, NOW, Keys, member, project, tenant, token, user

BASELINE = json.loads(
    (
        Path(__file__).parents[3] / "docs/prd/contracts/examples/ruleset-version.baseline.json"
    ).read_text(encoding="utf-8")
)


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


@pytest.fixture(params=["same_timestamp", "different_timestamps"])
def extra_rows(db_engine: Engine, request: pytest.FixtureRequest) -> Iterator[list[str]]:
    """Yield expected newest-first IDs, exercising both parts of the keyset."""
    ids = ["00000000-0000-4000-8000-0000000006a1", "00000000-0000-4000-8000-0000000006a2"]
    tied = request.param == "same_timestamp"
    with db_engine.begin() as conn:
        baseline_created: datetime = conn.execute(
            text("SELECT created_at FROM ruleset_versions")
        ).scalar_one()
        for n, rid in enumerate(ids):
            conn.execute(
                text(
                    "INSERT INTO ruleset_versions "
                    "(id, ruleset_id, version, title, source, rules, created_at) "
                    "VALUES (:i, :r, 1, 'Extra', 'SYSTEM_BASELINE', "
                    "CAST(:rules AS jsonb), :created)"
                ),
                {
                    "i": rid,
                    "r": f"extra-{n}",
                    "rules": json.dumps(BASELINE["rules"][:1]),
                    "created": baseline_created + timedelta(seconds=1 if tied else 2 - n),
                },
            )
    try:
        yield list(reversed(ids)) if tied else ids
    finally:
        with db_engine.begin() as conn:
            conn.execute(
                text("DELETE FROM ruleset_versions WHERE id IN (:a, :b)"),
                {"a": ids[0], "b": ids[1]},
            )


def setup(engine: Engine, role: str = "VIEWER") -> tuple[uuid.UUID, uuid.UUID, uuid.UUID, str]:
    t = tenant(engine)
    uid, sub = user(engine, t)
    pid = project(engine, t)
    member(engine, t, pid, uid, role)
    return t, pid, uid, sub


def listing(client: TestClient, pid: uuid.UUID, sub: str, **query: str | int) -> httpx.Response:
    resp: httpx.Response = client.get(
        f"/v2/projects/{pid}/ruleset-versions", params=query, headers=token(sub)
    )
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, "listRulesetVersions", resp)
    return resp


def test_seeded_baseline_deep_equals_contract_example(
    client: TestClient, db_engine: Engine
) -> None:
    _, pid, _, sub = setup(db_engine)
    resp = listing(client, pid, sub)
    assert resp.status_code == 200
    assert resp.json() == {"items": [BASELINE], "nextCursor": None}
    with db_engine.begin() as conn:
        assert conn.execute(text("SELECT count(*) FROM ruleset_versions")).scalar_one() == 1


def test_non_member_is_404(client: TestClient, db_engine: Engine) -> None:
    t, pid, _, _ = setup(db_engine)
    _, outsider = user(db_engine, t)
    assert listing(client, pid, outsider).status_code == 404


def test_foreign_tenant_project_is_404(client: TestClient, db_engine: Engine) -> None:
    _, _, _, sub = setup(db_engine)
    foreign_project = project(db_engine, tenant(db_engine))
    assert listing(client, foreign_project, sub).status_code == 404


@pytest.mark.parametrize("limit", ["0", "101", "x"])
def test_bad_limit_is_422(client: TestClient, db_engine: Engine, limit: str) -> None:
    _, pid, _, sub = setup(db_engine)
    assert listing(client, pid, sub, limit=limit).status_code == 422


def test_tampered_cursor_is_422(
    client: TestClient, db_engine: Engine, extra_rows: list[str]
) -> None:
    _, pid, _, sub = setup(db_engine)
    cursor = listing(client, pid, sub, limit=1).json()["nextCursor"]
    assert cursor
    assert listing(client, pid, sub, limit=1, cursor=cursor[:-2] + "AA").status_code == 422
    assert listing(client, pid, sub, cursor="garbage").status_code == 422


def test_cursor_from_another_project_is_422(
    client: TestClient, db_engine: Engine, extra_rows: list[str]
) -> None:
    t, pid, uid, sub = setup(db_engine)
    other = project(db_engine, t)
    member(db_engine, t, other, uid, "VIEWER")
    cursor = listing(client, other, sub, limit=1).json()["nextCursor"]
    assert cursor
    assert listing(client, pid, sub, limit=1, cursor=cursor).status_code == 422


def test_cursor_from_another_caller_is_422(
    client: TestClient, db_engine: Engine, extra_rows: list[str]
) -> None:
    t, pid, _, sub = setup(db_engine)
    uid, other_sub = user(db_engine, t)
    member(db_engine, t, pid, uid, "VIEWER")
    cursor = listing(client, pid, sub, limit=1).json()["nextCursor"]
    assert cursor
    assert listing(client, pid, other_sub, limit=1, cursor=cursor).status_code == 422


def test_paging_newest_first_without_duplicates(
    client: TestClient, db_engine: Engine, extra_rows: list[str]
) -> None:
    _, pid, _, sub = setup(db_engine)
    seen: list[str] = []
    cursor: str | None = None
    for _ in range(3):
        query: dict[str, str | int] = {"limit": 1}
        if cursor:
            query["cursor"] = cursor
        body = listing(client, pid, sub, **query).json()
        assert len(body["items"]) == 1
        seen.append(body["items"][0]["id"])
        cursor = body["nextCursor"]
        if cursor is None:
            break
    assert seen == [*extra_rows, BASELINE["id"]]
    assert cursor is None


def test_migration_roundtrip_seeds_exactly_one_baseline(pg_server: str) -> None:
    _execute_autocommit(pg_server, "CREATE DATABASE ruleset_versions_0030_roundtrip")
    config = Config()
    config.set_main_option("script_location", str(MIGRATIONS_DIR))
    engine = make_engine(f"{pg_server}/ruleset_versions_0030_roundtrip")
    try:
        with engine.connect() as conn:
            config.attributes["connection"] = conn
            command.upgrade(config, "head")
            conn.commit()
            assert conn.execute(text("SELECT id FROM ruleset_versions")).scalars().all() == [
                uuid.UUID(BASELINE["id"])
            ]
            command.downgrade(config, "0029")
            conn.commit()
            assert conn.execute(text("SELECT to_regclass('ruleset_versions')")).scalar() is None
            command.upgrade(config, "head")
            conn.commit()
            assert conn.execute(text("SELECT id FROM ruleset_versions")).scalars().all() == [
                uuid.UUID(BASELINE["id"])
            ]
    finally:
        engine.dispose()


def test_repository_get(db_engine: Engine) -> None:
    from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork

    with SqlUnitOfWork(db_engine) as uow:
        row = uow.ruleset_versions.get(uuid.UUID(BASELINE["id"]))
        assert row is not None
        assert (row.ruleset_id, row.version) == ("co-ban", 1)
        assert uow.ruleset_versions.get(uuid.uuid4()) is None
