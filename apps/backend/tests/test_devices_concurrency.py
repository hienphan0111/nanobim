"""rotateDeviceCredential against revokeDevice: whichever order wins, the device ends REVOKED."""

from __future__ import annotations

import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from typing import Annotated

import pytest
from fastapi import Depends
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.api.auth import current_device
from nanobim_backend.api.main import create_app
from nanobim_backend.app.device_auth import DevicePrincipal
from nanobim_backend.app.devices import rotate_device_credential
from nanobim_backend.domain.devices import credential_hash, mint_credential
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.test_authorization import ISSUER, NOW, Keys, tenant, user
from tests.test_devices_enroll import TimedUnitOfWork
from tests.test_devices_repo import _device, _get, _store
from tests.test_devices_revoke import _wait_blocked, revoke
from tests.test_devices_rotate import rotate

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


def _setup(engine: Engine) -> tuple[str, uuid.UUID, uuid.UUID, str, uuid.UUID]:
    t = tenant(engine)
    uid, sub = user(engine, t)
    tok, digest = mint_credential()
    row = _device(
        t,
        uid,
        credential_hash=digest,
        last_seen=NOW - timedelta(days=1),
        credential_expires_at=NOW + timedelta(days=1),
    )
    _store(engine, row)
    return tok, t, uid, sub, row.device_id


def _rows_for_key(engine: Engine, key: str) -> int:
    with engine.begin() as conn:
        return int(
            conn.execute(
                text("SELECT count(*) FROM idempotency_records WHERE idem_key = :k"), {"k": key}
            ).scalar_one()
        )


def _rotate_audits(engine: Engine) -> int:
    with engine.begin() as conn:
        return int(
            conn.execute(
                text("SELECT count(*) FROM audit_records WHERE action = 'rotateDeviceCredential'")
            ).scalar_one()
        )


def _assert_dead(client: TestClient, engine: Engine, device_id: uuid.UUID, *tokens: str) -> None:
    final = _get(engine, device_id)
    assert (final.status, final.credential_hash, final.credential_expires_at) == (
        "REVOKED",
        None,
        None,
    )
    for tok in tokens:
        resp = client.get("/__test/device", headers={"Authorization": f"Bearer {tok}"})
        assert resp.status_code == 401
        assert rotate(client, tok, device_id).status_code == 401


def test_revoke_holds_lock_rotate_waits_and_loses(client: TestClient, db_engine: Engine) -> None:
    tok, t, _uid, _, did = _setup(db_engine)
    key = str(uuid.uuid4())
    before_audits = _rotate_audits(db_engine)
    with ThreadPoolExecutor(1) as pool:
        with SqlUnitOfWork(db_engine) as holder:
            assert holder.devices.lock_in_tenant(t, did) is not None
            pid: int = holder.session.execute(text("SELECT pg_backend_pid()")).scalar_one()
            pending = pool.submit(rotate, client, tok, did, key)
            _wait_blocked(db_engine, pid, pending.done)
            holder.devices.revoke(t, did, NOW)
        response = pending.result(timeout=15)
    assert (response.status_code, response.json()["code"]) == (401, "UNAUTHENTICATED")
    assert "credential" not in response.text
    assert _rotate_audits(db_engine) == before_audits
    assert _rows_for_key(db_engine, key) == 0
    _assert_dead(client, db_engine, did, tok)


def test_rotate_holds_lock_revoke_waits_and_wins(client: TestClient, db_engine: Engine) -> None:
    tok, t, uid, sub, did = _setup(db_engine)
    principal = DevicePrincipal(t, uid, did, NOW + timedelta(days=1), False)
    key = str(uuid.uuid4())
    with ThreadPoolExecutor(1) as pool:
        with SqlUnitOfWork(db_engine) as holder:
            full, _ = rotate_device_credential(
                holder, principal, str(did), credential_hash(tok), NOW, TTL, uuid.uuid4()
            )
            credential = full["credential"]
            assert isinstance(credential, dict)
            new = str(credential["token"])
            pid: int = holder.session.execute(text("SELECT pg_backend_pid()")).scalar_one()
            pending = pool.submit(revoke, client, sub, did, key)
            _wait_blocked(db_engine, pid, pending.done)
        response = pending.result(timeout=15)
    assert response.status_code == 200, response.text
    assert response.json()["status"] == "REVOKED"
    assert _rotate_audits(db_engine) == 1
    _assert_dead(client, db_engine, did, tok, new)
