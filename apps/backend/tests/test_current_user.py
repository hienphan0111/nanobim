"""getCurrentUser (GET /v2/me) on real PostgreSQL."""

from __future__ import annotations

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

URL = "/v2/me"


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


def get(client: TestClient, sub: str, **claims: object) -> httpx.Response:
    resp: httpx.Response = client.get(URL, headers=token(sub, claims=claims))
    return resp


def test_matches_list_members_for_each_of_two_users(client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    pid = project(db_engine, t)
    ana, ana_sub = user(db_engine, t)
    bao, bao_sub = user(db_engine, t)
    member(db_engine, t, pid, ana, "VIEWER")
    member(db_engine, t, pid, bao, "ENGINEER")
    for uid, sub, name, mail in (
        (ana, ana_sub, "Nguyễn Văn An", "an@x.test"),
        (bao, bao_sub, "Bảo", "bao@x.test"),
    ):
        resp = get(client, sub, name=name, email=mail)
        assert resp.status_code == 200, resp.text
        assert isinstance(client.app, FastAPI)
        assert_route_matches_contract(client.app, "getCurrentUser", resp)
        assert resp.headers["Cache-Control"] == "no-store"
        me = resp.json()
        assert me == {"userId": str(uid), "displayName": name, "email": mail}
        listed = client.get(
            f"/v2/projects/{pid}/members", headers=token(sub, claims={"name": name, "email": mail})
        ).json()["items"]
        row = next(m for m in listed if m["userId"] == me["userId"])
        assert row["displayName"] == me["displayName"]
    assert ana != bao


def test_first_use_provisions_the_user(client: TestClient, db_engine: Engine) -> None:
    tenant(db_engine)
    resp = get(client, "brand-new-sub", name="Mới", email="moi@x.test")
    assert resp.status_code == 200
    with db_engine.connect() as conn:
        stored: str = conn.execute(
            text("SELECT id::text FROM users WHERE oidc_subject = 'brand-new-sub'")
        ).scalar_one()
    assert resp.json()["userId"] == stored
    assert get(client, "brand-new-sub").json()["userId"] == stored


def test_unauthenticated_is_401(client: TestClient) -> None:
    resp = client.get(URL)
    assert resp.status_code == 401


def test_display_name_cut_on_a_space_matches_list_members(
    client: TestClient, db_engine: Engine
) -> None:
    # The 200-character cut ends on a space; listMembers trims it, so /me must too.
    t = tenant(db_engine)
    pid = project(db_engine, t)
    uid, sub = user(db_engine, t)
    member(db_engine, t, pid, uid, "VIEWER")
    name = "a" * 199 + " b"
    me = get(client, sub, name=name).json()
    listed = client.get(
        f"/v2/projects/{pid}/members", headers=token(sub, claims={"name": name})
    ).json()["items"]
    assert me["displayName"] == "a" * 199
    assert next(m for m in listed if m["userId"] == str(uid))["displayName"] == me["displayName"]
