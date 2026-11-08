"""getViewpoint on real PostgreSQL."""

from __future__ import annotations

import uuid

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine

from nanobim_backend.api.main import create_app
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.contract_harness import assert_route_matches_contract
from tests.test_authorization import ISSUER, NOW, Keys, member, project, token, user
from tests.test_viewpoints_create import World, post


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


def get(client: TestClient, pid: uuid.UUID, sub: str, vid: object) -> httpx.Response:
    resp: httpx.Response = client.get(f"/v2/projects/{pid}/viewpoints/{vid}", headers=token(sub))
    return resp


def test_reader_gets_identical_body(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    created = post(client, w.pid, w.sub, w.body(w.revision(), w.binding()))
    reader, rsub = user(db_engine, w.tenant)
    member(db_engine, w.tenant, w.pid, reader, "VIEWER")
    resp = get(client, w.pid, rsub, created.json()["id"])
    assert resp.status_code == 200, resp.text
    assert resp.json() == created.json()
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, "getViewpoint", resp)


def test_readable_in_archived_project_and_after_rejection(
    client: TestClient, db_engine: Engine
) -> None:
    w = World(db_engine)
    rev = w.revision()
    created = post(client, w.pid, w.sub, w.body(rev, w.binding()))
    from sqlalchemy import text

    with db_engine.begin() as conn:
        conn.execute(text("UPDATE source_revisions SET state='REJECTED' WHERE id=:i"), {"i": rev})
        conn.execute(text("UPDATE projects SET archived_at = now() WHERE id=:p"), {"p": w.pid})
    resp = get(client, w.pid, w.sub, created.json()["id"])
    assert resp.status_code == 200 and resp.json() == created.json()


def test_other_project_unknown_and_malformed_ids_are_404(
    client: TestClient, db_engine: Engine
) -> None:
    w = World(db_engine)
    created = post(client, w.pid, w.sub, w.body(w.revision(), w.binding()))
    other = project(db_engine, w.tenant)
    member(db_engine, w.tenant, other, w.uid, "VIEWER")
    bodies = []
    for pid, vid in (
        (other, created.json()["id"]),
        (w.pid, uuid.uuid4()),
        (w.pid, "not-a-uuid"),
    ):
        resp = get(client, pid, w.sub, vid)
        assert resp.status_code == 404
        assert resp.json()["code"] == "NOT_FOUND"
        bodies.append(resp.json()["message"])
    assert len(set(bodies)) == 1


def test_non_member_cannot_read(client: TestClient, db_engine: Engine) -> None:
    w = World(db_engine)
    created = post(client, w.pid, w.sub, w.body(w.revision(), w.binding()))
    _, stranger = user(db_engine, w.tenant)
    assert get(client, w.pid, stranger, created.json()["id"]).status_code in (403, 404)
