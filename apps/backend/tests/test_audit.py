"""audit_records table, record_audit and GET /v2/projects/{projectId}/audit on real PostgreSQL."""

from __future__ import annotations

import uuid
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text
from sqlalchemy.exc import DBAPIError

from nanobim_backend.api.main import create_app
from nanobim_backend.app.audit import record_audit
from nanobim_backend.app.messages import message_for
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.contract_harness import assert_route_matches_contract
from tests.test_authorization import (
    ISSUER,
    NOW,
    Keys,
    member,
    project,
    tenant,
    token,
    user,
)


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


def add(engine: Engine, t: uuid.UUID, pid: uuid.UUID, uid: uuid.UUID, **kw: Any) -> uuid.UUID:
    uow = SqlUnitOfWork(engine)
    with uow:
        return record_audit(
            uow,
            scope_or_ids=(t, pid, uid),
            action=kw.get("action", "createProject"),
            entity_id=uuid.uuid4(),
            entity_revision=1,
            correlation_id=uuid.uuid4(),
            reason=kw.get("reason"),
        )


def url(pid: uuid.UUID) -> str:
    return f"/v2/projects/{pid}/audit"


def conforms(client: TestClient, resp: httpx.Response) -> None:
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, "readAudit", resp)


def test_update_and_delete_raise(db_engine: Engine) -> None:
    t, pid, uid, _ = setup(db_engine)
    add(db_engine, t, pid, uid)
    for sql in ("UPDATE audit_records SET action = 'x'", "DELETE FROM audit_records"):
        with pytest.raises(DBAPIError, match="append-only"), db_engine.begin() as conn:
            conn.execute(text(sql))
    with db_engine.connect() as conn:
        assert conn.execute(text("SELECT count(*) FROM audit_records")).scalar_one() == 1


def test_raise_after_record_leaves_no_row(db_engine: Engine) -> None:
    t, pid, uid, _ = setup(db_engine)
    uow = SqlUnitOfWork(db_engine)
    with pytest.raises(RuntimeError), uow:
        record_audit(
            uow,
            scope_or_ids=(t, pid, uid),
            action="createProject",
            entity_id=uuid.uuid4(),
            entity_revision=1,
            correlation_id=uuid.uuid4(),
        )
        raise RuntimeError("boom")
    with db_engine.connect() as conn:
        assert conn.execute(text("SELECT count(*) FROM audit_records")).scalar_one() == 0


def test_application_role_cannot_update_or_delete(db_engine: Engine) -> None:
    t, pid, uid, _ = setup(db_engine)
    add(db_engine, t, pid, uid)
    # Connection close rolls back the temporary role and grants as well as test writes.
    with db_engine.connect() as conn:
        conn.execute(text("CREATE ROLE audit_test_writer NOSUPERUSER NOCREATEDB NOCREATEROLE"))
        conn.execute(text("GRANT USAGE ON SCHEMA public TO audit_test_writer"))
        conn.execute(
            text("GRANT SELECT, INSERT, UPDATE, DELETE ON audit_records TO audit_test_writer")
        )
        conn.execute(text("SET LOCAL ROLE audit_test_writer"))
        assert conn.execute(text("SELECT current_user")).scalar_one() == "audit_test_writer"
        for sql in ("UPDATE audit_records SET action = 'x'", "DELETE FROM audit_records"):
            with pytest.raises(DBAPIError, match="append-only"), conn.begin_nested():
                conn.execute(text(sql))
        assert conn.execute(text("SELECT count(*) FROM audit_records")).scalar_one() == 1


def test_reason_is_truncated_and_not_exposed(client: TestClient, db_engine: Engine) -> None:
    t, pid, uid, sub = setup(db_engine)
    add(db_engine, t, pid, uid, reason="r" * 3000)
    with db_engine.connect() as conn:
        assert conn.execute(text("SELECT length(reason) FROM audit_records")).scalar_one() == 2000
    resp = client.get(url(pid), headers=token(sub))
    assert resp.status_code == 200
    conforms(client, resp)
    assert "reason" not in resp.json()["items"][0]


def test_pages_newest_first_without_gaps(client: TestClient, db_engine: Engine) -> None:
    t, pid, uid, sub = setup(db_engine)
    with db_engine.begin() as conn:
        for i in range(120):
            conn.execute(
                text(
                    "INSERT INTO audit_records (id, tenant_id, project_id, actor_id, action, "
                    "entity_id, entity_revision, outcome, correlation_id, occurred_at) "
                    "VALUES (gen_random_uuid(), :t, :p, :u, 'createProject', gen_random_uuid(), "
                    "1, 'SUCCEEDED', gen_random_uuid(), "
                    "now() - make_interval(secs => :s))"
                ),
                # Pairs share a timestamp so the id tiebreaker is exercised.
                {"t": t, "p": pid, "u": uid, "s": i // 2},
            )
    seen: list[dict[str, Any]] = []
    cursor = None
    pages = 0
    while True:
        params: dict[str, Any] = {"limit": 50}
        if cursor:
            params["cursor"] = cursor
        resp = client.get(url(pid), params=params, headers=token(sub))
        assert resp.status_code == 200
        conforms(client, resp)
        body = resp.json()
        seen += body["items"]
        pages += 1
        cursor = body["nextCursor"]
        if cursor is None:
            break
    assert pages == 3
    assert len(seen) == 120
    assert len({i["id"] for i in seen}) == 120
    keys = [(i["occurredAt"], i["id"]) for i in seen]
    assert keys == sorted(keys, reverse=True)


def test_cursor_bound_to_project_and_caller(client: TestClient, db_engine: Engine) -> None:
    t, p1, uid, sub = setup(db_engine)
    p2 = project(db_engine, t)
    member(db_engine, t, p2, uid, "VIEWER")
    other, other_sub = user(db_engine, t)
    member(db_engine, t, p1, other, "VIEWER")
    for _ in range(3):
        add(db_engine, t, p1, uid)
    cursor = client.get(url(p1), params={"limit": 1}, headers=token(sub)).json()["nextCursor"]
    assert cursor
    for pid, who in ((p2, sub), (p1, other_sub)):
        resp = client.get(url(pid), params={"cursor": cursor}, headers=token(who))
        assert resp.status_code == 422
        assert resp.json()["code"] == "CURSOR_INVALID"
        conforms(client, resp)


@pytest.mark.parametrize("limit", ["0", "101"])
def test_limit_out_of_range_is_400(client: TestClient, db_engine: Engine, limit: str) -> None:
    _, pid, _, sub = setup(db_engine)
    resp = client.get(url(pid), params={"limit": limit}, headers=token(sub))
    assert resp.status_code == 400


@pytest.mark.parametrize("name", ["q", "status", "discipline"])
@pytest.mark.parametrize("values", [("x",), ("x", ""), ("", "x")])
def test_meaningless_filters_are_422(
    client: TestClient, db_engine: Engine, name: str, values: tuple[str, ...]
) -> None:
    _, pid, _, sub = setup(db_engine)
    resp = client.get(url(pid), params=[(name, value) for value in values], headers=token(sub))
    assert resp.status_code == 422
    body = resp.json()
    assert body["code"] == "VALIDATION_FAILED"
    assert body["fieldErrors"][0]["path"] == f"/query/{name}"
    assert body["fieldErrors"][0]["code"] == "invalid"
    assert body["fieldErrors"][0]["message"] == message_for("invalid")
    conforms(client, resp)
    assert client.get(url(pid), params={name: ""}, headers=token(sub)).status_code == 200


def test_non_member_404_and_archived_readable(client: TestClient, db_engine: Engine) -> None:
    t, pid, uid, sub = setup(db_engine)
    _, stranger_sub = user(db_engine, t)
    assert client.get(url(pid), headers=token(stranger_sub)).status_code == 404
    archived = project(db_engine, t, archived=True)
    member(db_engine, t, archived, uid, "VIEWER")
    add(db_engine, t, archived, uid)
    resp = client.get(url(archived), headers=token(sub))
    assert resp.status_code == 200
    assert len(resp.json()["items"]) == 1


def test_other_project_and_tenant_rows_never_appear(client: TestClient, db_engine: Engine) -> None:
    t, pid, uid, sub = setup(db_engine)
    mine = add(db_engine, t, pid, uid)
    p2 = project(db_engine, t)
    add(db_engine, t, p2, uid)
    t2 = tenant(db_engine)
    u2, _ = user(db_engine, t2)
    add(db_engine, t2, project(db_engine, t2), u2)
    resp = client.get(url(pid), headers=token(sub))
    assert [i["id"] for i in resp.json()["items"]] == [str(mine)]
    assert resp.json()["nextCursor"] is None
