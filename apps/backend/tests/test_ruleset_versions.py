"""listRulesetVersions through a real PostgreSQL."""

from __future__ import annotations

import json
import uuid
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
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


@pytest.fixture
def extra_rows(db_engine: Engine) -> Iterator[list[str]]:
    """Two test-inserted rulesets, removed afterwards (the seeded row stays)."""
    ids = [str(uuid.uuid4()), str(uuid.uuid4())]
    with db_engine.begin() as conn:
        for n, rid in enumerate(ids):
            conn.execute(
                text(
                    "INSERT INTO ruleset_versions (id, ruleset_id, version, title, source, rules) "
                    "VALUES (:i, :r, 1, 'Extra', 'SYSTEM_BASELINE', "
                    "CAST(:rules AS jsonb))"
                ),
                {"i": rid, "r": f"extra-{n}", "rules": json.dumps(BASELINE["rules"][:1])},
            )
    yield ids
    with db_engine.begin() as conn:
        conn.execute(
            text("DELETE FROM ruleset_versions WHERE id IN (:a, :b)"), {"a": ids[0], "b": ids[1]}
        )


def setup(engine: Engine, role: str = "VIEWER") -> tuple[uuid.UUID, uuid.UUID, uuid.UUID, str]:
    t = tenant(engine)
    uid, sub = user(engine, t)
    pid = project(engine, t)
    member(engine, t, pid, uid, role)
    return t, pid, uid, sub


def listing(client: TestClient, pid: uuid.UUID, sub: str, **query: Any) -> httpx.Response:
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


def test_paging_newest_first_without_duplicates(
    client: TestClient, db_engine: Engine, extra_rows: list[str]
) -> None:
    _, pid, _, sub = setup(db_engine)
    seen: list[str] = []
    cursor: str | None = None
    while True:
        query: dict[str, Any] = {"limit": 1}
        if cursor:
            query["cursor"] = cursor
        body = listing(client, pid, sub, **query).json()
        assert len(body["items"]) == 1
        seen.append(body["items"][0]["id"])
        cursor = body["nextCursor"]
        if cursor is None:
            break
    assert seen == [extra_rows[1], extra_rows[0], BASELINE["id"]]
