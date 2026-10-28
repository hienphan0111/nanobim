"""listProjects and getProject through a real PostgreSQL."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.domain.etag import make_etag
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.config_seed import seed_config_head
from tests.contract_harness import assert_route_matches_contract
from tests.test_authorization import ISSUER, NOW, Keys, member, tenant, token, user


@pytest.fixture
def app_client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


def make_project(
    engine: Engine, tid: uuid.UUID, code: str, name: str = "n", **extra: Any
) -> uuid.UUID:
    pid = uuid.uuid4()
    columns = {"phase": None, "start_date": None, "end_date": None, "archived": False, **extra}
    with engine.begin() as conn:
        conn.execute(
            text(
                "INSERT INTO projects (id, tenant_id, code, code_normalized, name, owner_id, "
                "mode, timezone, phase, start_date, end_date, archived_at) "
                "VALUES (:i, :t, :c, lower(:c), :n, :o, 'DESIGN', 'UTC', :phase, :start_date, "
                ":end_date, CASE WHEN :archived THEN now() END)"
            ),
            {"i": pid, "t": tid, "c": code, "n": name, "o": uuid.uuid4(), **columns},
        )
        conn.execute(
            text(
                "INSERT INTO settings_scopes (id, tenant_id, kind, owner_id) "
                "VALUES (gen_random_uuid(), :t, 'PROJECT', :i)"
            ),
            {"t": tid, "i": pid},
        )
        seed_config_head(conn, tid, pid)
    return pid


def check(client: TestClient, resp: Any, op: str) -> None:
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, op, resp)


def test_only_active_memberships_in_tenant(app_client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    p1, p2, p3 = (make_project(db_engine, t, c) for c in ("P1", "P2", "P3"))
    member(db_engine, t, p1, uid, "VIEWER")
    member(db_engine, t, p2, uid, "VIEWER", active=False)
    other = tenant(db_engine)
    make_project(db_engine, other, "P4")
    resp = app_client.get("/v2/projects", headers=token(sub))
    assert resp.status_code == 200
    assert [i["id"] for i in resp.json()["items"]] == [str(p1)]
    assert resp.json()["nextCursor"] is None
    check(app_client, resp, "listProjects")
    assert p3


def test_org_admin_without_memberships_sees_nothing(
    app_client: TestClient, db_engine: Engine
) -> None:
    t = tenant(db_engine)
    _, sub = user(db_engine, t)
    make_project(db_engine, t, "P1")
    resp = app_client.get("/v2/projects", headers=token(sub, claims={"roles": ["org.admin"]}))
    assert resp.status_code == 200
    assert resp.json()["items"] == []
    check(app_client, resp, "listProjects")


def test_paging_120_projects(app_client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    base = datetime(2026, 1, 1, tzinfo=UTC)
    created: dict[uuid.UUID, datetime] = {}
    for n in range(120):
        pid = make_project(db_engine, t, f"{'Ab'[n % 2]}-{n:03d}")
        member(db_engine, t, pid, uid, "VIEWER")
        # 30 distinct instants, four projects each, so the id tiebreak is exercised.
        created[pid] = base + timedelta(seconds=n % 30, microseconds=n % 2)
    with db_engine.begin() as conn:
        conn.execute(
            text("UPDATE projects SET created_at = :at WHERE id = :i"),
            [{"at": at, "i": pid} for pid, at in created.items()],
        )
    seen: list[str] = []
    cursor: str | None = None
    pages = 0
    while True:
        params = {"limit": "50", **({"cursor": cursor} if cursor else {})}
        resp = app_client.get("/v2/projects", params=params, headers=token(sub))
        assert resp.status_code == 200
        check(app_client, resp, "listProjects")
        body = resp.json()
        seen += [i["id"] for i in body["items"]]
        pages += 1
        cursor = body["nextCursor"]
        if cursor is None:
            break
    assert pages == 3
    assert len(seen) == len(set(seen)) == 120
    # PostgreSQL orders uuid bytewise, which matches Python's integer order of UUIDs.
    expected = sorted(created, key=lambda pid: (created[pid], pid), reverse=True)
    assert seen == [str(pid) for pid in expected]


def test_cursor_bound_to_filters_and_caller(app_client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    uid2, sub2 = user(db_engine, t)
    for n in range(3):
        pid = make_project(db_engine, t, f"C{n}")
        member(db_engine, t, pid, uid, "VIEWER")
        member(db_engine, t, pid, uid2, "VIEWER")
    first = app_client.get("/v2/projects", params={"limit": "1", "q": "c"}, headers=token(sub))
    cursor = first.json()["nextCursor"]
    assert cursor
    other_q = app_client.get(
        "/v2/projects", params={"cursor": cursor, "q": "x"}, headers=token(sub)
    )
    assert other_q.status_code == 422
    assert other_q.json()["code"] == "CURSOR_INVALID"
    other_user = app_client.get(
        "/v2/projects", params={"cursor": cursor, "q": "c"}, headers=token(sub2)
    )
    assert other_user.status_code == 422
    same = app_client.get("/v2/projects", params={"cursor": cursor, "q": "c"}, headers=token(sub))
    assert same.status_code == 200


def test_filters(app_client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    a = make_project(db_engine, t, "ALPHA", "Tower 50%", phase="DESIGN")
    b = make_project(db_engine, t, "BETA", "Bridge", phase="BUILD", archived=True)
    for pid in (a, b):
        member(db_engine, t, pid, uid, "VIEWER")

    def ids(**params: str) -> list[str]:
        resp = app_client.get("/v2/projects", params=params, headers=token(sub))
        assert resp.status_code == 200
        return [i["id"] for i in resp.json()["items"]]

    assert sorted(ids()) == sorted([str(a), str(b)])
    assert ids(q="alph") == [str(a)]
    assert ids(q="BRIDGE") == [str(b)]
    assert ids(q="50%") == [str(a)]
    assert ids(q="%") == [str(a)]
    assert ids(q="_") == []
    assert ids(phase="BUILD") == [str(b)]
    assert ids(status="ACTIVE") == [str(a)]
    assert ids(status="ARCHIVED") == [str(b)]
    assert ids(memberOnly="true") == ids(memberOnly="false") == ids()
    resp = app_client.get("/v2/projects", params={"status": "OPEN"}, headers=token(sub))
    assert resp.status_code == 422
    assert resp.json()["fieldErrors"][0]["path"] == "/query/status"
    resp = app_client.get("/v2/projects", params={"discipline": "ARC"}, headers=token(sub))
    assert resp.status_code == 422
    assert resp.json()["fieldErrors"][0]["path"] == "/query/discipline"
    assert (
        app_client.get("/v2/projects", params={"discipline": ""}, headers=token(sub)).status_code
        == 200
    )
    assert (
        app_client.get("/v2/projects", params={"limit": "0"}, headers=token(sub)).status_code == 400
    )


def test_list_etag_tracks_revision(app_client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    pid = make_project(db_engine, t, "E1")
    member(db_engine, t, pid, uid, "VIEWER")
    first = app_client.get("/v2/projects", headers=token(sub))
    assert first.headers["ETag"] == make_etag("project-list", str(uid), 1)
    with db_engine.begin() as conn:
        conn.execute(text("UPDATE projects SET revision = 2 WHERE id = :i"), {"i": pid})
    second = app_client.get("/v2/projects", headers=token(sub))
    assert second.headers["ETag"] != first.headers["ETag"]


def test_get_project(app_client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    pid = make_project(db_engine, t, "G1", phase="DESIGN", start_date="2026-01-02", archived=True)
    bare = make_project(db_engine, t, "G2")
    member(db_engine, t, pid, uid, "VIEWER")
    member(db_engine, t, bare, uid, "VIEWER")
    resp = app_client.get(f"/v2/projects/{pid}", headers=token(sub))
    assert resp.status_code == 200
    body = resp.json()
    assert body["archived"] is True
    assert body["startDate"] == "2026-01-02"
    assert body["phase"] == "DESIGN"
    assert "endDate" not in body
    assert resp.headers["ETag"] == make_etag("project", str(pid), 1)
    check(app_client, resp, "getProject")
    plain = app_client.get(f"/v2/projects/{bare}", headers=token(sub)).json()
    assert not {"phase", "startDate", "endDate"} & set(plain)
    assert plain["archived"] is False
    with db_engine.begin() as conn:
        conn.execute(text("UPDATE projects SET revision = 2 WHERE id = :i"), {"i": pid})
    again = app_client.get(f"/v2/projects/{pid}", headers=token(sub))
    assert again.headers["ETag"] == make_etag("project", str(pid), 2)


def test_getproject_hides_existence(app_client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    mine = make_project(db_engine, t, "H1")
    non_member = make_project(db_engine, t, "H2")
    inactive = make_project(db_engine, t, "H3")
    member(db_engine, t, mine, uid, "VIEWER")
    member(db_engine, t, inactive, uid, "VIEWER", active=False)
    foreign = make_project(db_engine, tenant(db_engine), "H4")

    bodies = []
    for pid in (non_member, inactive, foreign, uuid.uuid4()):
        resp = app_client.get(f"/v2/projects/{pid}", headers=token(sub))
        assert resp.status_code == 404
        body = resp.json()
        body.pop("correlationId")
        bodies.append(body)
    assert all(b == bodies[0] for b in bodies)
    assert app_client.get("/v2/projects/not-a-uuid", headers=token(sub)).status_code == 400


def _scope_id(engine: Engine, pid: uuid.UUID) -> str:
    with engine.connect() as conn:
        found: uuid.UUID = conn.execute(
            text("SELECT id FROM settings_scopes WHERE kind = 'PROJECT' AND owner_id = :p"),
            {"p": pid},
        ).scalar_one()
    return str(found)


def test_list_and_get_carry_the_project_scope_id(app_client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    pid = make_project(db_engine, t, "P1")
    member(db_engine, t, pid, uid, "VIEWER")
    listed = app_client.get("/v2/projects", headers=token(sub))
    got = app_client.get(f"/v2/projects/{pid}", headers=token(sub))
    check(app_client, listed, "listProjects")
    check(app_client, got, "getProject")
    expected = _scope_id(db_engine, pid)
    assert listed.json()["items"][0]["settingsScopeId"] == expected
    assert got.json()["settingsScopeId"] == expected


def test_missing_project_scope_is_an_internal_error(
    app_client: TestClient, db_engine: Engine, caplog: pytest.LogCaptureFixture
) -> None:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    pid = make_project(db_engine, t, "P1")
    member(db_engine, t, pid, uid, "VIEWER")
    with db_engine.begin() as conn:
        conn.execute(text("DELETE FROM settings_scopes WHERE owner_id = :p"), {"p": pid})
    quiet = TestClient(app_client.app, raise_server_exceptions=False)
    resp = quiet.get(f"/v2/projects/{pid}", headers=token(sub))
    assert resp.status_code == 500
    assert resp.json()["code"] == "INTERNAL_ERROR"
    assert str(pid) in caplog.text
