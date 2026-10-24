"""listDevices on real PostgreSQL."""

from __future__ import annotations

import uuid
from datetime import timedelta
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine

from nanobim_backend.api.main import create_app
from nanobim_backend.domain.devices import mint_credential
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.contract_harness import assert_route_matches_contract
from tests.test_authorization import ISSUER, NOW, Keys, tenant, token, user
from tests.test_devices_repo import _device, _revoked, _store

ADMIN = {"realm_access": {"roles": ["nanobim-org-admin"]}}


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


def get(
    client: TestClient, sub: str, *, claims: dict[str, Any] | None = None, **params: Any
) -> httpx.Response:
    resp: httpx.Response = client.get(
        "/v2/devices", params=params, headers=token(sub, claims=claims)
    )
    return resp


def conforms(client: TestClient, resp: httpx.Response) -> None:
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, "listDevices", resp)


def walk(client: TestClient, sub: str, **params: Any) -> list[list[dict[str, Any]]]:
    pages: list[list[dict[str, Any]]] = []
    cursor: str | None = None
    while True:
        extra: dict[str, Any] = {} if cursor is None else {"cursor": cursor}
        resp = get(client, sub, **params, **extra)
        conforms(client, resp)
        assert resp.status_code == 200, resp.text
        body = resp.json()
        pages.append(body["items"])
        cursor = body["nextCursor"]
        if cursor is None:
            return pages


def seed(db_engine: Engine) -> tuple[Any, ...]:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    other, _ = user(db_engine, t)
    active = _device(t, uid, enrolled_at=NOW - timedelta(days=3))
    expired = _device(
        t, uid, enrolled_at=NOW - timedelta(days=2), credential_expires_at=NOW - timedelta(days=1)
    )
    revoked = _revoked(t, uid, enrolled_at=NOW - timedelta(days=1))
    foreign = _device(t, other)
    for row in (active, expired, revoked, foreign):
        _store(db_engine, row)
    return t, uid, sub, other, active, expired, revoked, foreign


def test_own_list_derives_status(client: TestClient, db_engine: Engine) -> None:
    _, _, sub, _, active, expired, revoked, foreign = seed(db_engine)
    resp = get(client, sub)
    conforms(client, resp)
    assert resp.status_code == 200, resp.text
    items = resp.json()["items"]
    assert [(i["deviceId"], i["status"]) for i in items] == [
        (str(active.device_id), "ACTIVE"),
        (str(expired.device_id), "EXPIRED"),
        (str(revoked.device_id), "REVOKED"),
    ]
    assert resp.json()["nextCursor"] is None
    for item in items:
        assert not {"credentialHash", "credential_hash", "credential", "token"} & set(item)
    assert str(foreign.device_id) not in resp.text


def test_status_filter_pages_without_empty_pages(client: TestClient, db_engine: Engine) -> None:
    _, _, sub, _, active, expired, _, _ = seed(db_engine)
    pages = walk(client, sub, status="EXPIRED", limit=1)
    assert [[i["deviceId"] for i in p] for p in pages] == [[str(expired.device_id)]]
    pages = walk(client, sub, status="ACTIVE", limit=1)
    assert [[i["deviceId"] for i in p] for p in pages] == [[str(active.device_id)]]
    pages = walk(client, sub, status="REVOKED", limit=1)
    assert len(pages) == 1 and pages[0][0]["status"] == "REVOKED"


def test_identical_enrolled_at_pages_each_once(client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    rows = [_device(t, uid) for _ in range(5)]
    for row in rows:
        _store(db_engine, row)
    pages = walk(client, sub, limit=2)
    assert [len(p) for p in pages] == [2, 2, 1]
    ids = [i["deviceId"] for p in pages for i in p]
    assert ids == sorted(str(r.device_id) for r in rows)


def test_user_id_filter_and_authorization(client: TestClient, db_engine: Engine) -> None:
    t, uid, sub, other, *_, foreign = seed(db_engine)
    _, colleague_sub = user(db_engine, t)
    forbidden = get(client, colleague_sub, userId=str(other))
    conforms(client, forbidden)
    assert (forbidden.status_code, forbidden.json()["code"]) == (403, "FORBIDDEN")
    own = get(client, sub, userId=str(uid))
    assert own.status_code == 200 and len(own.json()["items"]) == 3
    seen = get(client, colleague_sub, claims=ADMIN, userId=str(other))
    conforms(client, seen)
    assert [i["deviceId"] for i in seen.json()["items"]] == [str(foreign.device_id)]
    foreign_t = tenant(db_engine)
    stranger, _ = user(db_engine, foreign_t)
    _store(db_engine, _device(foreign_t, stranger))
    for target in (stranger, uuid.uuid4()):
        resp = get(client, colleague_sub, claims=ADMIN, userId=str(target))
        conforms(client, resp)
        assert resp.status_code == 200 and resp.json() == {"items": [], "nextCursor": None}


def test_cursor_binding(client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    _, sub_b = user(db_engine, t)
    other, _ = user(db_engine, t)
    for _i in range(3):
        _store(db_engine, _device(t, uid))
        _store(db_engine, _device(t, other))
    cursor = get(client, sub, limit=1).json()["nextCursor"]
    assert cursor
    assert get(client, sub, limit=1, cursor=cursor).status_code == 200
    attempts = [
        get(client, sub_b, cursor=cursor),
        get(client, sub, cursor=cursor, status="ACTIVE"),
        get(client, sub, claims=ADMIN, cursor=cursor, userId=str(other)),
        get(client, sub, cursor="garbled"),
        get(client, sub, cursor=cursor[:-2] + ("AA" if cursor[-2:] != "AA" else "BB")),
    ]
    for resp in attempts:
        conforms(client, resp)
        assert (resp.status_code, resp.json()["code"]) == (422, "CURSOR_INVALID")


@pytest.mark.parametrize(
    "params",
    [{"limit": 0}, {"limit": 101}, {"limit": "x"}, {"status": "FOO"}, {"userId": "x"}],
)
def test_invalid_query_is_422(
    client: TestClient, db_engine: Engine, params: dict[str, Any]
) -> None:
    t = tenant(db_engine)
    _, sub = user(db_engine, t)
    resp = get(client, sub, **params)
    conforms(client, resp)
    assert (resp.status_code, resp.json()["code"]) == (422, "VALIDATION_FAILED")


def test_device_credential_is_401(client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, _ = user(db_engine, t)
    secret, digest = mint_credential()
    _store(db_engine, _device(t, uid, credential_hash=digest))
    resp = client.get("/v2/devices", headers={"Authorization": f"Bearer {secret}"})
    assert resp.status_code == 401
    assert client.get("/v2/devices").status_code == 401
