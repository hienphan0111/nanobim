"""createProject on real PostgreSQL."""

from __future__ import annotations

import uuid
from concurrent.futures import ThreadPoolExecutor
from typing import Any

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.app.projects import Caller, create_project
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.contract_harness import assert_route_matches_contract
from tests.test_authorization import ADMIN_CLAIMS, ISSUER, NOW, Keys, tenant, token, user


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


def admin(engine: Engine, t: uuid.UUID) -> tuple[uuid.UUID, dict[str, str]]:
    uid, sub = user(engine, t)
    return uid, token(sub, claims=ADMIN_CLAIMS)


def body(owner: uuid.UUID, **extra: Any) -> dict[str, Any]:
    return {
        "code": "AB-1",
        "name": "Tower",
        "ownerId": str(owner),
        "mode": "DESIGN",
        "timezone": "Asia/Ho_Chi_Minh",
        **extra,
    }


def post(client: TestClient, headers: dict[str, str], payload: Any, key: str | None = None) -> Any:
    return client.post(
        "/v2/projects",
        json=payload,
        headers={**headers, "Idempotency-Key": key or str(uuid.uuid4())},
    )


def count(engine: Engine, sql: str, **params: Any) -> int:
    with engine.begin() as conn:
        return int(conn.execute(text(sql), params).scalar_one())


def check(client: TestClient, resp: Any, op: str = "createProject") -> None:
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, op, resp)


def test_admin_creates_project_as_manager(client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, headers = admin(db_engine, t)
    resp = post(client, headers, body(uid, startDate="2026-01-01", endDate="2026-02-01"))
    assert resp.status_code == 201
    check(client, resp)
    assert resp.headers["ETag"]
    project = resp.json()
    assert project["revision"] == 1 and project["archived"] is False
    with db_engine.begin() as conn:
        m = conn.execute(
            text(
                "SELECT roles, active FROM project_memberships "
                "WHERE project_id = :p AND user_id = :u"
            ),
            {"p": project["id"], "u": uid},
        ).one()
    assert (list(m.roles), m.active) == (["PROJECT_MANAGER"], True)
    listed = client.get("/v2/projects", headers=headers)
    assert [p["id"] for p in listed.json()["items"]] == [project["id"]]
    scope_sql = "SELECT id::text FROM settings_scopes WHERE kind = 'PROJECT' AND owner_id = :p"
    with db_engine.connect() as conn:
        scope_id: str = conn.execute(text(scope_sql), {"p": project["id"]}).scalar_one()
    assert project["settingsScopeId"] == scope_id
    assert listed.json()["items"][0]["settingsScopeId"] == scope_id
    settings = client.get(f"/v2/settings/{scope_id}", headers=headers)
    assert settings.status_code == 200
    check(client, settings, "getSettings")
    assert (
        count(
            db_engine,
            "SELECT count(*) FROM audit_records WHERE action = 'createProject' AND project_id = :p",
            p=project["id"],
        )
        == 1
    )


def test_non_admin_is_403_and_writes_nothing(client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    resp = post(client, token(sub), body(uid))
    assert resp.status_code == 403
    assert count(db_engine, "SELECT count(*) FROM projects WHERE tenant_id = :t", t=t) == 0


def test_bad_shape_is_400_and_missing_key_is_400(client: TestClient, db_engine: Engine) -> None:
    uid, headers = admin(db_engine, tenant(db_engine))
    resp = post(client, headers, {"code": "x"})
    assert resp.status_code == 400 and resp.json()["code"] == "VALIDATION_FAILED"
    assert client.post("/v2/projects", json=body(uid), headers=headers).status_code == 400


def test_malformed_date_is_400_not_500(client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, headers = admin(db_engine, t)
    resp = post(client, headers, body(uid, startDate="2026-13-01"))
    assert resp.status_code == 400 and resp.json()["code"] == "VALIDATION_FAILED"
    assert resp.json()["fieldErrors"][0]["path"] == "/startDate"
    check(client, resp)
    assert count(db_engine, "SELECT count(*) FROM projects WHERE tenant_id = :t", t=t) == 0


def test_duplicate_code_after_normalization_conflicts_per_tenant(
    client: TestClient, db_engine: Engine
) -> None:
    t = tenant(db_engine)
    uid, headers = admin(db_engine, t)
    assert post(client, headers, body(uid, code="ab-1")).status_code == 201
    resp = post(client, headers, body(uid, code=" AB-1 "))
    assert resp.status_code == 409 and resp.json()["code"] == "PROJECT_CODE_CONFLICT"
    check(client, resp)
    assert count(db_engine, "SELECT count(*) FROM projects WHERE tenant_id = :t", t=t) == 1
    # Only the first tenant owns the test issuer, so create in the other one at the use-case level.
    t2 = tenant(db_engine)
    uid2, _ = user(db_engine, t2)
    uow = SqlUnitOfWork(db_engine)
    with uow:
        other = create_project(uow, Caller(t2, uid2), body(uid2, code="ab-1"), uuid.uuid4())
    assert other.code == "ab-1"


def test_concurrent_same_code_one_wins(client: TestClient, db_engine: Engine) -> None:
    uid, headers = admin(db_engine, tenant(db_engine))
    with ThreadPoolExecutor(2) as pool:
        futures = [pool.submit(post, client, headers, body(uid, code="race")) for _ in range(2)]
        codes = sorted(f.result().status_code for f in futures)
    assert codes == [201, 409]


def test_invalid_owner_timezone_and_dates_are_422(client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, headers = admin(db_engine, t)
    inactive, _ = user(db_engine, t, active=False)
    foreign, _ = user(db_engine, tenant(db_engine))
    cases = [
        (body(inactive), "/body/ownerId"),
        (body(foreign), "/body/ownerId"),
        (body(uid, timezone="Mars/Base"), "/body/timezone"),
        (body(uid, startDate="2026-02-01", endDate="2026-01-01"), "/body/endDate"),
    ]
    for payload, path in cases:
        resp = post(client, headers, payload)
        assert resp.status_code == 422
        assert resp.json()["code"] == "VALIDATION_FAILED"
        assert resp.json()["fieldErrors"][0]["path"] == path
        check(client, resp)
    assert count(db_engine, "SELECT count(*) FROM projects WHERE tenant_id = :t", t=t) == 0


def test_idempotent_replay_and_conflict(client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, headers = admin(db_engine, t)
    key = str(uuid.uuid4())
    first = post(client, headers, body(uid), key)
    again = post(client, headers, body(uid), key)
    assert again.status_code == 201
    assert again.json() == first.json() and again.headers["ETag"] == first.headers["ETag"]
    assert count(db_engine, "SELECT count(*) FROM projects WHERE tenant_id = :t", t=t) == 1
    other = post(client, headers, body(uid, name="Other"), key)
    assert other.status_code == 409 and other.json()["code"] == "IDEMPOTENCY_CONFLICT"


def test_failure_after_insert_leaves_nothing(
    db_engine: Engine, monkeypatch: pytest.MonkeyPatch
) -> None:
    t = tenant(db_engine)
    uid, _ = user(db_engine, t)
    uow = SqlUnitOfWork(db_engine)

    class Boom(Exception):
        pass

    def fail(*_: Any, **__: Any) -> uuid.UUID:
        raise Boom

    monkeypatch.setattr("nanobim_backend.app.projects.record_audit", fail)
    with pytest.raises(Boom), uow:
        create_project(uow, Caller(t, uid), body(uid), uuid.uuid4())
    assert count(db_engine, "SELECT count(*) FROM projects WHERE tenant_id = :t", t=t) == 0
    assert (
        count(db_engine, "SELECT count(*) FROM project_memberships WHERE tenant_id = :t", t=t) == 0
    )
    assert count(db_engine, "SELECT count(*) FROM audit_records WHERE tenant_id = :t", t=t) == 0
    assert count(db_engine, "SELECT count(*) FROM settings_scopes WHERE tenant_id = :t", t=t) == 0
