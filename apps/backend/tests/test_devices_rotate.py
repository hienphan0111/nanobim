"""rotateDeviceCredential on real PostgreSQL."""

from __future__ import annotations

import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from typing import Annotated

import httpx
import pytest
from fastapi import Depends, FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.api.auth import current_device
from nanobim_backend.api.main import create_app
from nanobim_backend.app.device_auth import DevicePrincipal
from nanobim_backend.app.devices import rotate_device_credential
from nanobim_backend.domain.devices import credential_hash, mint_credential
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.contract_harness import assert_route_matches_contract
from tests.test_authorization import ISSUER, NOW, Keys, tenant, token, user
from tests.test_devices_enroll import TimedUnitOfWork, counts
from tests.test_devices_repo import _device, _get, _store
from tests.test_devices_revoke import _wait_blocked

TTL = timedelta(days=30)


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: TimedUnitOfWork(db_engine))
    app.state.clock = lambda: NOW

    @app.get("/__test/device")
    def device(p: Annotated[DevicePrincipal, Depends(current_device)]) -> dict[str, str]:
        return {"deviceId": str(p.device_id)}

    return TestClient(app)


def setup(engine: Engine, **overrides: object) -> tuple[str, uuid.UUID, uuid.UUID, uuid.UUID]:
    t = tenant(engine)
    uid, _ = user(engine, t)
    tok, digest = mint_credential()
    overrides.setdefault("credential_expires_at", NOW + timedelta(days=1))
    row = _device(t, uid, credential_hash=digest, last_seen=NOW - timedelta(days=1), **overrides)
    _store(engine, row)
    return tok, t, uid, row.device_id


def rotate(
    client: TestClient, tok: str, device_id: object, key: str | None = None
) -> httpx.Response:
    resp: httpx.Response = client.post(
        f"/v2/devices/{device_id}/credential-rotations",
        headers={"Authorization": f"Bearer {tok}", "Idempotency-Key": key or str(uuid.uuid4())},
    )
    return resp


def conforms(client: TestClient, resp: httpx.Response) -> None:
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, "rotateDeviceCredential", resp)


def test_rotate_replaces_credential(client: TestClient, db_engine: Engine) -> None:
    tok, _, _, did = setup(db_engine)
    resp = rotate(client, tok, did)
    conforms(client, resp)
    assert resp.status_code == 200, resp.text
    assert resp.headers["Cache-Control"] == "no-store"
    new = resp.json()["credential"]["token"]
    assert new != tok
    assert resp.json()["credentialMetadata"]["expiresAt"].startswith(
        (NOW + TTL).strftime("%Y-%m-%dT%H:%M:%S")
    )
    row = _get(db_engine, did)
    assert row.credential_hash == credential_hash(new)
    assert row.last_seen == NOW and row.credential_expires_at == NOW + TTL
    with db_engine.begin() as conn:
        assert (
            conn.execute(
                text("SELECT count(*) FROM audit_records WHERE action = 'rotateDeviceCredential'")
            ).scalar_one()
            == 1
        )
    assert (
        client.get("/__test/device", headers={"Authorization": f"Bearer {tok}"}).status_code == 401
    )
    assert (
        client.get("/__test/device", headers={"Authorization": f"Bearer {new}"}).status_code == 200
    )
    assert rotate(client, tok, did).status_code == 401


def test_path_mismatch_is_403(client: TestClient, db_engine: Engine) -> None:
    tok, _, _, _ = setup(db_engine)
    other = setup(db_engine)[3]
    before = counts(db_engine)
    for target in (other, "not-a-uuid"):
        resp = rotate(client, tok, target)
        assert (resp.status_code, resp.json()["code"]) == (403, "FORBIDDEN")
    assert counts(db_engine) == before


def test_rejections_write_nothing(client: TestClient, db_engine: Engine) -> None:
    expired, _, _, d1 = setup(db_engine, credential_expires_at=NOW - timedelta(seconds=1))
    revoked, t2, _, d2 = setup(db_engine)
    with SqlUnitOfWork(db_engine) as uow:
        uow.devices.revoke(t2, d2, NOW)
    inactive, _, uid3, d3 = setup(db_engine)
    with db_engine.begin() as conn:
        conn.execute(text("UPDATE users SET active = false WHERE id = :u"), {"u": uid3})
    t4 = tenant(db_engine)
    _, sub = user(db_engine, t4)
    before = counts(db_engine)
    resp = rotate(client, expired, d1)
    assert (resp.status_code, resp.json()["code"]) == (409, "DEVICE_EXPIRED")
    assert rotate(client, revoked, d2).status_code == 401
    assert rotate(client, inactive, d3).status_code == 401
    assert rotate(client, token(sub)["Authorization"].split()[1], d1).status_code == 401
    assert counts(db_engine) == before


def test_replay_mints_new_token(client: TestClient, db_engine: Engine) -> None:
    tok, _, _, did = setup(db_engine)
    key = str(uuid.uuid4())
    first = rotate(client, tok, did, key).json()["credential"]["token"]
    second = rotate(client, first, did, key)
    assert second.status_code == 200, second.text
    third = second.json()["credential"]["token"]
    assert third not in (tok, first)
    assert _get(db_engine, did).credential_hash == credential_hash(third)
    with db_engine.begin() as conn:
        bodies: list[dict[str, object]] = list(
            conn.execute(
                text("SELECT response_body FROM idempotency_records WHERE idem_key = :k"),
                {"k": key},
            ).scalars()
        )
    assert len(bodies) == 1 and "credential" not in bodies[0]
    # The pre-replay credential is dead.
    assert rotate(client, first, did, key).status_code == 401


def test_key_reuse_on_other_path_conflicts(client: TestClient, db_engine: Engine) -> None:
    tok, t, uid, did = setup(db_engine)
    key = str(uuid.uuid4())
    new = rotate(client, tok, did, key).json()["credential"]["token"]
    sibling_tok, digest = mint_credential()
    sibling = _device(t, uid, credential_hash=digest, credential_expires_at=NOW + timedelta(days=1))
    _store(db_engine, sibling)
    resp = rotate(client, sibling_tok, sibling.device_id, key)
    assert (resp.status_code, resp.json()["code"]) == (409, "IDEMPOTENCY_CONFLICT")
    assert new


def test_concurrent_rotates_one_wins(client: TestClient, db_engine: Engine) -> None:
    tok, t, uid, did = setup(db_engine)
    with ThreadPoolExecutor(1) as pool:
        with SqlUnitOfWork(db_engine) as holder:
            assert holder.devices.lock(did) is not None
            pid: int = holder.session.execute(text("SELECT pg_backend_pid()")).scalar_one()
            pending = pool.submit(rotate, client, tok, did)
            _wait_blocked(db_engine, pid, pending.done)
            principal = DevicePrincipal(t, uid, did, NOW + timedelta(days=1), False)
            full, _ = rotate_device_credential(
                holder, principal, str(did), credential_hash(tok), NOW, TTL, uuid.uuid4()
            )
        response = pending.result(timeout=15)
    assert response.status_code == 401
    assert _get(db_engine, did).credential_hash == credential_hash(
        str(full["credential"]["token"])  # type: ignore[index]
    )
