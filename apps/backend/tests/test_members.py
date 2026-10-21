"""GET /v2/projects/{projectId}/members (listMembers) on real PostgreSQL."""

from __future__ import annotations

import uuid

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text
from sqlalchemy.exc import IntegrityError, OperationalError

from nanobim_backend.api.main import create_app
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.contract_harness import assert_route_matches_contract
from tests.test_authorization import ISSUER, NOW, Keys, member, project, tenant, token, user


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


def setup(engine: Engine) -> tuple[uuid.UUID, uuid.UUID, uuid.UUID, str]:
    t = tenant(engine)
    uid, sub = user(engine, t)
    pid = project(engine, t)
    member(engine, t, pid, uid, "VIEWER")
    return t, pid, uid, sub


def url(pid: uuid.UUID) -> str:
    return f"/v2/projects/{pid}/members"


def conforms(client: TestClient, resp: httpx.Response) -> None:
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, "listMembers", resp)


def test_viewer_lists_active_and_inactive_with_etag(client: TestClient, db_engine: Engine) -> None:
    t, pid, uid, sub = setup(db_engine)
    gone, _ = user(db_engine, t)
    member(db_engine, t, pid, gone, "ENGINEER", active=False)
    resp = client.get(url(pid), headers=token(sub))
    assert resp.status_code == 200
    conforms(client, resp)
    body = resp.json()
    assert resp.headers["ETag"].startswith('"')
    assert body["snapshotToken"] == "1"
    assert body["nextCursor"] is None
    by_user = {m["userId"]: m for m in body["items"]}
    assert by_user[str(uid)] == {
        "userId": str(uid),
        "roles": ["VIEWER"],
        "active": True,
        "revision": 1,
    }
    assert by_user[str(gone)]["active"] is False
    assert [m["userId"] for m in body["items"]] == sorted(by_user)


def test_non_member_and_other_tenant_are_404(client: TestClient, db_engine: Engine) -> None:
    t, pid, _, _ = setup(db_engine)
    _, stranger = user(db_engine, t)
    assert client.get(url(pid), headers=token(stranger)).status_code == 404
    t2 = tenant(db_engine)
    p2 = project(db_engine, t2)
    _, sub = setup(db_engine)[2:]
    assert client.get(url(p2), headers=token(sub)).status_code == 404


def test_pages_ordered_without_duplicates(client: TestClient, db_engine: Engine) -> None:
    t, pid, _, sub = setup(db_engine)
    for _ in range(119):
        other, _ = user(db_engine, t)
        member(db_engine, t, pid, other, "VIEWER")
    seen: list[str] = []
    cursor = None
    pages = 0
    while True:
        params: dict[str, object] = {"limit": 50}
        if cursor:
            params["cursor"] = cursor
        resp = client.get(url(pid), params=params, headers=token(sub))
        assert resp.status_code == 200
        conforms(client, resp)
        body = resp.json()
        seen += [m["userId"] for m in body["items"]]
        pages += 1
        cursor = body["nextCursor"]
        if cursor is None:
            break
    assert pages == 3
    assert len(seen) == len(set(seen)) == 120
    assert seen == sorted(seen)


def test_revision_bump_invalidates_cursor_and_changes_etag(
    client: TestClient, db_engine: Engine
) -> None:
    t, pid, _, sub = setup(db_engine)
    for _ in range(2):
        other, _ = user(db_engine, t)
        member(db_engine, t, pid, other, "VIEWER")
    first = client.get(url(pid), params={"limit": 1}, headers=token(sub))
    cursor = first.json()["nextCursor"]
    assert cursor
    with db_engine.begin() as conn:
        conn.execute(
            text("UPDATE projects SET members_revision = members_revision + 1 WHERE id = :p"),
            {"p": pid},
        )
    resp = client.get(url(pid), params={"cursor": cursor}, headers=token(sub))
    assert resp.status_code == 422
    assert resp.json()["code"] == "CURSOR_INVALID"
    conforms(client, resp)
    again = client.get(url(pid), headers=token(sub))
    assert again.headers["ETag"] != first.headers["ETag"]
    assert again.json()["snapshotToken"] == "2"


def test_members_revision_must_be_positive(db_engine: Engine) -> None:
    _, pid, _, _ = setup(db_engine)
    with (
        pytest.raises(IntegrityError, match="ck_projects_members_revision"),
        db_engine.begin() as c,
    ):
        c.execute(text("UPDATE projects SET members_revision = 0 WHERE id = :p"), {"p": pid})


def test_member_changes_cannot_commit_between_revision_and_rows(db_engine: Engine) -> None:
    t, pid, uid, _ = setup(db_engine)
    update_member = text(
        "UPDATE project_memberships SET roles = ARRAY['ENGINEER'], revision = revision + 1 "
        "WHERE project_id = :p AND user_id = :u"
    )
    bump_revision = text(
        "UPDATE projects SET members_revision = members_revision + 1 WHERE id = :p"
    )
    params = {"p": pid, "u": uid}
    with SqlUnitOfWork(db_engine) as reader:
        assert reader.members.members_revision(pid) == 1
        # A writer must not publish new rows while this page still carries revision 1.
        with (
            pytest.raises(OperationalError, match="lock timeout"),
            db_engine.begin() as writer,
        ):
            writer.execute(text("SET LOCAL lock_timeout = '200ms'"))
            writer.execute(update_member, params)
            writer.execute(bump_revision, params)
        rows = reader.members.list(t, pid, None, 50)
        assert [(row.roles, row.revision) for row in rows] == [(("VIEWER",), 1)]
    # The lock lasts only for the page transaction; subsequent reads see the new set.
    with db_engine.begin() as writer:
        writer.execute(text("SET LOCAL lock_timeout = '1s'"))
        writer.execute(update_member, params)
        writer.execute(bump_revision, params)
    with SqlUnitOfWork(db_engine) as reader:
        assert reader.members.members_revision(pid) == 2
        rows = reader.members.list(t, pid, None, 50)
        assert [(row.roles, row.revision) for row in rows] == [(("ENGINEER",), 2)]


def test_cursor_is_bound_to_caller_and_project(client: TestClient, db_engine: Engine) -> None:
    t, pid, uid, sub = setup(db_engine)
    other, other_sub = user(db_engine, t)
    member(db_engine, t, pid, other, "VIEWER")
    second_project = project(db_engine, t)
    member(db_engine, t, second_project, uid, "VIEWER")
    cursor = client.get(url(pid), params={"limit": 1}, headers=token(sub)).json()["nextCursor"]
    assert cursor
    for target, caller in ((pid, other_sub), (second_project, sub)):
        resp = client.get(url(target), params={"cursor": cursor}, headers=token(caller))
        assert resp.status_code == 422
        assert resp.json()["code"] == "CURSOR_INVALID"
        conforms(client, resp)


def test_migration_0010_roundtrip(pg_server: str) -> None:
    from alembic import command
    from alembic.config import Config

    from nanobim_backend.infra.db import make_engine
    from nanobim_backend.infra.migrate import MIGRATIONS_DIR, upgrade

    name = f"nanobim_{uuid.uuid4().hex}"
    admin = make_engine(f"{pg_server}/postgres")
    with admin.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
        conn.execute(text(f'CREATE DATABASE "{name}"'))
    admin.dispose()
    url_ = f"{pg_server}/{name}"
    upgrade(url_)
    engine = make_engine(url_)
    query = text(
        "SELECT 1 FROM information_schema.columns "
        "WHERE table_name = 'projects' AND column_name = 'members_revision'"
    )
    try:
        config = Config()
        config.set_main_option("script_location", str(MIGRATIONS_DIR))
        with engine.connect() as conn:
            config.attributes["connection"] = conn
            assert conn.execute(query).first()
            command.downgrade(config, "0009")
            conn.commit()
            assert not conn.execute(query).first()
            command.upgrade(config, "head")
            conn.commit()
            assert conn.execute(query).first()
    finally:
        engine.dispose()
