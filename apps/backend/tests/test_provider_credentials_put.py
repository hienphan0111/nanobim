"""putProviderCredential: org.admin only, key-free idempotency, audit without the key."""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import re
import uuid
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.app.idempotency import request_hash
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.contract_harness import assert_route_matches_contract
from tests.test_authorization import ISSUER, NOW, Keys, tenant, token, user

ADMIN = {"realm_access": {"roles": ["nanobim-org-admin"]}}
KEK = base64.b64encode(bytes(range(32))).decode()
SECRET = "sk-test-" + "A1b2C3d4" * 4
REF = re.compile(r"^cred_[0-9a-f-]{36}$")


def make_client(env: dict[str, str], db_engine: Engine, with_kek: bool) -> TestClient:
    extra = {"NANOBIM_CREDENTIAL_KEK": KEK} if with_kek else {}
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER, **extra})
    app = create_app(settings, signing_keys=Keys())
    cipher = app.state.credential_cipher
    app.state.uow_factory = lambda: SqlUnitOfWork(db_engine, cipher)
    app.state.clock = lambda: NOW
    return TestClient(app)


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    return make_client(env, db_engine, True)


def conforms(client: TestClient, resp: httpx.Response) -> None:
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, "putProviderCredential", resp)


def put(
    client: TestClient,
    sub: str,
    body: Any,
    key: str | None = None,
    claims: dict[str, Any] | None = ADMIN,
) -> httpx.Response:
    resp: httpx.Response = client.post(
        "/v2/provider-credentials",
        json=body,
        headers={**token(sub, claims=claims), "Idempotency-Key": key or str(uuid.uuid4())},
    )
    return resp


def good(api_key: str = SECRET, kind: str = "anthropic") -> dict[str, str]:
    return {"providerKind": kind, "apiKey": api_key}


def counts(engine: Engine) -> tuple[int, int, int]:
    with engine.begin() as conn:
        out = [
            int(conn.execute(text(f"SELECT count(*) FROM {t}")).scalar_one())
            for t in ("provider_credentials", "audit_records", "idempotency_records")
        ]
    return out[0], out[1], out[2]


def admin(db_engine: Engine) -> tuple[uuid.UUID, uuid.UUID, str]:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    return t, uid, sub


def test_admin_stores_key_and_gets_opaque_ref(client: TestClient, db_engine: Engine) -> None:
    t, _, sub = admin(db_engine)
    resp = put(client, sub, good())
    assert resp.status_code == 201, resp.text
    assert resp.headers["cache-control"] == "no-store"
    conforms(client, resp)
    body = resp.json()
    assert REF.match(body["credentialRef"]) and body["providerKind"] == "anthropic"
    assert SECRET not in resp.text
    with db_engine.begin() as conn:
        row_id: uuid.UUID = conn.execute(
            text("SELECT id FROM provider_credentials WHERE tenant_id = :t"), {"t": t}
        ).scalar_one()
    assert body["credentialRef"] == f"cred_{row_id}"
    assert isinstance(client.app, FastAPI)
    with SqlUnitOfWork(db_engine, client.app.state.credential_cipher) as uow:
        assert uow.provider_credentials.reveal(t, body["credentialRef"]) == ("anthropic", SECRET)


def test_non_admin_is_403_and_writes_nothing(client: TestClient, db_engine: Engine) -> None:
    _, _, sub = admin(db_engine)
    before = counts(db_engine)
    resp = put(client, sub, good(), claims=None)
    assert (resp.status_code, resp.json()["code"]) == (403, "FORBIDDEN")
    assert resp.headers["cache-control"] == "no-store"
    conforms(client, resp)
    assert counts(db_engine) == before


def test_user_deactivated_after_token_is_404_from_the_locked_check(
    client: TestClient, db_engine: Engine, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, uid, sub = admin(db_engine)
    before = counts(db_engine)
    original_enter = SqlUnitOfWork.__enter__
    entered = 0

    def enter(self: SqlUnitOfWork) -> SqlUnitOfWork:
        # 1st entry resolves the still-active caller; deactivate before the idempotent transaction.
        nonlocal entered
        entered += 1
        if entered == 2:
            with db_engine.begin() as conn:
                conn.execute(text("UPDATE users SET active = false WHERE id = :u"), {"u": uid})
        return original_enter(self)

    monkeypatch.setattr(SqlUnitOfWork, "__enter__", enter)
    resp = put(client, sub, good())
    assert entered >= 2
    assert (resp.status_code, resp.json()["code"]) == (404, "NOT_FOUND")
    assert resp.headers["cache-control"] == "no-store"
    conforms(client, resp)
    assert counts(db_engine) == before


def test_without_kek_admin_gets_503_and_no_idempotency_row(
    env: dict[str, str], db_engine: Engine
) -> None:
    c = make_client(env, db_engine, False)
    _, _, sub = admin(db_engine)
    before = counts(db_engine)
    resp = put(c, sub, good())
    assert resp.status_code == 503
    assert resp.json()["code"] == "DEPENDENCY_UNAVAILABLE"
    assert resp.json()["retryable"] is False
    assert resp.headers["cache-control"] == "no-store"
    conforms(c, resp)
    assert counts(db_engine) == before


def test_without_kek_non_admin_still_gets_403(env: dict[str, str], db_engine: Engine) -> None:
    c = make_client(env, db_engine, False)
    _, _, sub = admin(db_engine)
    assert put(c, sub, good(), claims=None).status_code == 403


@pytest.mark.parametrize(
    ("body", "path"),
    [
        ({"providerKind": "anthropic", "apiKey": ""}, "/apiKey"),
        ({"providerKind": "anthropic", "apiKey": "k" * 4097}, "/apiKey"),
        ({"providerKind": "anthropic", "apiKey": 12345678}, "/apiKey"),
        ({"providerKind": "not-a-provider-" + SECRET, "apiKey": SECRET}, "/providerKind"),
        ({"providerKind": "anthropic", "apiKey": SECRET, "extra": SECRET}, ""),
    ],
)
def test_invalid_body_is_422_without_echoing_values(
    client: TestClient,
    db_engine: Engine,
    caplog: pytest.LogCaptureFixture,
    body: dict[str, Any],
    path: str,
) -> None:
    _, _, sub = admin(db_engine)
    before = counts(db_engine)
    caplog.set_level(logging.DEBUG)
    resp = put(client, sub, body)
    assert (resp.status_code, resp.json()["code"]) == (422, "VALIDATION_FAILED")
    assert resp.headers["cache-control"] == "no-store"
    conforms(client, resp)
    paths = {e["path"] for e in resp.json()["fieldErrors"]}
    # The registry reports an additional property at the root ("").
    assert paths == {path}
    logs = "\n".join(f"{r.getMessage()}\n{r.args}\n{r.exc_text}" for r in caplog.records)
    for value in (SECRET, "k" * 4097, "not-a-provider-"):
        if value in str(body.values()):
            assert value not in resp.text and value not in logs
    assert "12345678" not in resp.text + logs and SECRET not in logs
    assert counts(db_engine) == before


def test_replay_returns_same_ref_with_one_row(client: TestClient, db_engine: Engine) -> None:
    _, _, sub = admin(db_engine)
    before = counts(db_engine)
    key = str(uuid.uuid4())
    first = put(client, sub, good(), key)
    second = put(client, sub, good(), key)
    assert (first.status_code, second.status_code) == (201, 201)
    assert first.json() == second.json()
    assert second.headers["cache-control"] == "no-store"
    assert counts(db_engine)[0] - before[0] == 1


@pytest.mark.parametrize("other", [good("different-" + SECRET), good(kind="openai")])
def test_same_key_different_payload_is_409(
    client: TestClient, db_engine: Engine, other: dict[str, str]
) -> None:
    _, _, sub = admin(db_engine)
    key = str(uuid.uuid4())
    assert put(client, sub, good(), key).status_code == 201
    before = counts(db_engine)
    resp = put(client, sub, other, key)
    assert (resp.status_code, resp.json()["code"]) == (409, "IDEMPOTENCY_CONFLICT")
    assert resp.headers["cache-control"] == "no-store"
    conforms(client, resp)
    assert counts(db_engine) == before


def test_different_keys_create_distinct_refs(client: TestClient, db_engine: Engine) -> None:
    _, _, sub = admin(db_engine)
    before = counts(db_engine)
    a, b = put(client, sub, good()), put(client, sub, good())
    assert a.json()["credentialRef"] != b.json()["credentialRef"]
    assert counts(db_engine)[0] - before[0] == 2


def test_idempotency_row_is_key_free(client: TestClient, db_engine: Engine) -> None:
    _, _, sub = admin(db_engine)
    key = str(uuid.uuid4())
    assert put(client, sub, good(), key).status_code == 201
    raw = hashlib.sha256(SECRET.encode()).digest()
    needles = {
        SECRET,
        raw.hex(),
        base64.b64encode(raw).decode(),
        base64.urlsafe_b64encode(raw).decode(),
    }
    with db_engine.begin() as conn:
        row = conn.execute(
            text(
                "SELECT request_hash, response_body::text AS body FROM idempotency_records "
                "WHERE idem_key = :k"
            ),
            {"k": key},
        ).one()
    stored_hash = bytes(row.request_hash)
    assert stored_hash != request_hash(good(), {})
    blob = stored_hash.hex() + (row.body or "")
    assert not any(n in blob for n in needles)
    assert set(json.loads(row.body)) == {"credentialRef", "providerKind", "createdAt"}


def test_audit_row_names_kind_and_ref_but_not_key(client: TestClient, db_engine: Engine) -> None:
    _, _, sub = admin(db_engine)
    ref = put(client, sub, good()).json()["credentialRef"]
    with db_engine.begin() as conn:
        row = conn.execute(
            text(
                "SELECT action, reason, project_id, entity_id FROM audit_records "
                "WHERE action = 'putProviderCredential' AND reason LIKE :r"
            ),
            {"r": f"%{ref}"},
        ).one()
    assert row.action == "putProviderCredential"
    assert row.project_id is None
    assert f"cred_{row.entity_id}" == ref
    assert "anthropic" in row.reason and ref in row.reason and SECRET not in row.reason
