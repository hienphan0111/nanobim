"""Device-credential dependency: opaque agent token, separate from user access tokens."""

from __future__ import annotations

import base64
import logging
import uuid
from datetime import timedelta
from typing import Annotated

import httpx
import pytest
from fastapi import Depends
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.api.auth import current_device, current_device_allow_expired
from nanobim_backend.api.main import create_app
from nanobim_backend.app.device_auth import DevicePrincipal
from nanobim_backend.domain.devices import credential_hash, mint_credential
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.test_authorization import ISSUER, NOW, Keys, tenant, token, user
from tests.test_devices_repo import _device, _revoked, _store


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW

    def body(p: DevicePrincipal) -> dict[str, object]:
        return {
            "tenantId": str(p.tenant_id),
            "userId": str(p.user_id),
            "deviceId": str(p.device_id),
            "expired": p.expired,
        }

    @app.get("/__test/device")
    def device(p: Annotated[DevicePrincipal, Depends(current_device)]) -> dict[str, object]:
        return body(p)

    @app.get("/__test/device-expired")
    def device_expired(
        p: Annotated[DevicePrincipal, Depends(current_device_allow_expired)],
    ) -> dict[str, object]:
        return body(p)

    return TestClient(app)


def _setup(engine: Engine, **overrides: object) -> tuple[str, uuid.UUID, uuid.UUID, uuid.UUID]:
    t = tenant(engine)
    uid, _ = user(engine, t)
    tok, digest = mint_credential()
    row = _device(t, uid, credential_hash=digest, last_seen=NOW - timedelta(days=1), **overrides)
    _store(engine, row)
    return tok, t, uid, row.device_id


def _seen(engine: Engine, device_id: uuid.UUID) -> object:
    with engine.connect() as conn:
        return conn.execute(
            text("SELECT last_seen FROM devices WHERE device_id = :d"), {"d": device_id}
        ).scalar_one()


def _bearer(tok: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {tok}"}


def _assert_401(resp: httpx.Response) -> None:
    assert resp.status_code == 401
    assert resp.headers["WWW-Authenticate"] == "Bearer"
    assert resp.json()["code"] == "UNAUTHENTICATED"


def test_valid_credential_authenticates_and_touches(client: TestClient, db_engine: Engine) -> None:
    tok, t, uid, did = _setup(db_engine)
    resp = client.get("/__test/device", headers=_bearer(tok))
    assert resp.status_code == 200
    assert resp.json() == {
        "tenantId": str(t),
        "userId": str(uid),
        "deviceId": str(did),
        "expired": False,
    }
    assert _seen(db_engine, did) == NOW


def test_rejected_requests_do_not_touch(client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    inactive, _ = user(db_engine, t, active=False)
    tok_exp, h_exp = mint_credential()
    tok_inactive, h_inactive = mint_credential()
    expired = _device(t, uid, credential_hash=h_exp, credential_expires_at=NOW)
    orphan = _device(t, inactive, credential_hash=h_inactive)
    revoked = _revoked(t, uid)
    for row in (expired, orphan, revoked):
        _store(db_engine, row)
    # An old token replaced by re-enroll: the stored hash no longer matches it.
    old_tok, _ = mint_credential()
    replaced = _device(t, uid)
    _store(db_engine, replaced)
    before = {r.device_id: _seen(db_engine, r.device_id) for r in (expired, orphan, replaced)}
    cases: list[dict[str, str]] = [
        _bearer(mint_credential()[0]),
        _bearer(old_tok),
        _bearer(tok_exp),
        _bearer(tok_inactive),
        token(sub),
        {},
        {"Authorization": "Basic abc"},
        _bearer("x" * (9 * 1024)),
    ]
    for headers in cases:
        _assert_401(client.get("/__test/device", headers=headers))
    two = client.get(
        "/__test/device",
        headers=[("Authorization", "Bearer a"), ("Authorization", "Bearer b")],
    )
    _assert_401(two)
    assert before == {k: _seen(db_engine, k) for k in before}


def test_revoked_device_token_rejected(client: TestClient, db_engine: Engine) -> None:
    tok, t, _, did = _setup(db_engine)
    with SqlUnitOfWork(db_engine) as uow:
        uow.devices.revoke(t, did, NOW)
    _assert_401(client.get("/__test/device", headers=_bearer(tok)))


def test_device_token_on_user_route(client: TestClient, db_engine: Engine) -> None:
    tok, *_ = _setup(db_engine)
    _assert_401(client.get("/v2/me/notifications", headers=_bearer(tok)))


def test_allow_expired(client: TestClient, db_engine: Engine) -> None:
    tok, t, uid, did = _setup(db_engine, credential_expires_at=NOW - timedelta(seconds=1))
    resp = client.get("/__test/device-expired", headers=_bearer(tok))
    assert resp.status_code == 200
    assert resp.json()["expired"] is True
    assert _seen(db_engine, did) != NOW
    _assert_401(client.get("/__test/device", headers=_bearer(tok)))
    # Unknown, revoked and inactive-owner credentials still fail.
    _assert_401(client.get("/__test/device-expired", headers=_bearer(mint_credential()[0])))
    with SqlUnitOfWork(db_engine) as uow:
        uow.devices.revoke(t, did, NOW)
    _assert_401(client.get("/__test/device-expired", headers=_bearer(tok)))
    tok2, _, uid2, _ = _setup(db_engine, credential_expires_at=NOW - timedelta(seconds=1))
    with db_engine.begin() as conn:
        conn.execute(text("UPDATE users SET active = false WHERE id = :u"), {"u": uid2})
    _assert_401(client.get("/__test/device-expired", headers=_bearer(tok2)))
    assert uid


def test_token_and_digest_never_logged(
    client: TestClient, db_engine: Engine, caplog: pytest.LogCaptureFixture
) -> None:
    tok, *_ = _setup(db_engine)
    bad, _ = mint_credential()
    digest = credential_hash(bad)
    with caplog.at_level(logging.DEBUG):
        client.get("/__test/device", headers=_bearer(tok))
        client.get("/__test/device", headers=_bearer(bad))
    text_all = "\n".join(r.getMessage() for r in caplog.records)
    for secret in (tok, bad, digest.hex(), base64.b64encode(digest).decode()):
        assert secret not in text_all
