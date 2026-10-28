"""listBasisVersions through a real PostgreSQL."""

from __future__ import annotations

import uuid
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine

from nanobim_backend.api.main import create_app
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.test_authorization import ISSUER, NOW, Keys, member, project, token
from tests.test_basis_create import active_source, conforms, payload, post, setup
from tests.test_sources_repo import World


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


def listing(client: TestClient, pid: uuid.UUID, sub: str, **query: Any) -> httpx.Response:
    resp: httpx.Response = client.get(
        f"/v2/projects/{pid}/basis-versions", params=query, headers=token(sub)
    )
    conforms(client, resp, "listBasisVersions")
    return resp


def three(client: TestClient, w: World, sub: str) -> list[dict[str, Any]]:
    src = active_source(w)
    created = [post(client, w.project, sub, payload(src)) for _ in range(3)]
    assert [c.status_code for c in created] == [201, 201, 201]
    return [c.json() for c in created]


def test_pages_newest_first_with_etags(client: TestClient, db_engine: Engine) -> None:
    w, sub = setup(db_engine)
    made = three(client, w, sub)
    first = listing(client, w.project, sub, limit=2)
    assert first.status_code == 200
    body = first.json()
    assert [i["sequence"] for i in body["items"]] == [3, 2]
    assert body["items"] == [made[2], made[1]]
    assert body["nextCursor"]
    rest = listing(client, w.project, sub, limit=2, cursor=body["nextCursor"]).json()
    assert [i["sequence"] for i in rest["items"]] == [1]
    assert rest["nextCursor"] is None
    assert rest["items"][0]["etag"] == made[0]["etag"]


def test_exact_page_has_no_cursor_and_empty_project_lists_nothing(
    client: TestClient, db_engine: Engine
) -> None:
    w, sub = setup(db_engine)
    assert listing(client, w.project, sub).json() == {"items": [], "nextCursor": None}
    three(client, w, sub)
    assert listing(client, w.project, sub, limit=3).json()["nextCursor"] is None


def test_works_on_an_archived_project_for_a_viewer(client: TestClient, db_engine: Engine) -> None:
    w, sub = setup(db_engine, "VIEWER", archived=True)
    assert listing(client, w.project, sub).status_code == 200


def test_hidden_from_non_members_and_other_tenants(client: TestClient, db_engine: Engine) -> None:
    w, _ = setup(db_engine)
    other, foreign = setup(db_engine)
    assert listing(client, w.project, foreign).status_code == 404
    assert other.project != w.project


def test_cursor_from_another_project_or_tampered_is_rejected(
    client: TestClient, db_engine: Engine
) -> None:
    a, sub_a = setup(db_engine)
    three(client, a, sub_a)
    b = World(db_engine)
    b.tenant, b.user = a.tenant, a.user
    b.project = project(db_engine, a.tenant)
    member(db_engine, a.tenant, b.project, a.user, "ENGINEER")
    sub_b = sub_a
    three(client, b, sub_b)
    cursor = listing(client, a.project, sub_a, limit=1).json()["nextCursor"]
    assert listing(client, a.project, sub_a, limit=1, cursor=cursor).status_code == 200
    swapped = listing(client, b.project, sub_b, limit=1, cursor=cursor)
    assert (swapped.status_code, swapped.json()["code"]) == (422, "CURSOR_INVALID")
    altered = cursor[:-1] + ("A" if cursor[-1] != "A" else "B")
    bad = listing(client, a.project, sub_a, limit=1, cursor=altered)
    assert (bad.status_code, bad.json()["code"]) == (422, "CURSOR_INVALID")


@pytest.mark.parametrize("limit", ["0", "101", "x"])
def test_limit_out_of_range_is_rejected(client: TestClient, db_engine: Engine, limit: str) -> None:
    w, sub = setup(db_engine)
    resp = listing(client, w.project, sub, limit=limit)
    assert resp.status_code == 400 and resp.json()["code"] == "VALIDATION_FAILED"
