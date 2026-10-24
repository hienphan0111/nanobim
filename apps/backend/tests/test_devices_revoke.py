"""revokeDevice on real PostgreSQL."""

from __future__ import annotations

import time
import uuid
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from typing import Annotated, Any

import httpx
import pytest
from fastapi import Depends, FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.api.auth import current_device
from nanobim_backend.api.main import create_app
from nanobim_backend.app.device_auth import DevicePrincipal
from nanobim_backend.app.devices import enroll_device, revoke_device
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.contract_harness import assert_route_matches_contract
from tests.test_authorization import ISSUER, NOW, Keys, tenant, token, user
from tests.test_devices_enroll import TimedUnitOfWork, counts, enroll, payload
from tests.test_devices_repo import _device, _get, _revoked, _store

ADMIN = {"realm_access": {"roles": ["nanobim-org-admin"]}}


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: TimedUnitOfWork(db_engine))
    app.state.clock = lambda: NOW

    @app.get("/__test/device")
    def device(p: Annotated[DevicePrincipal, Depends(current_device)]) -> dict[str, str]:
        return {"deviceId": str(p.device_id)}

    return TestClient(app)


def revoke(
    client: TestClient,
    sub: str,
    device_id: object,
    key: str | None = None,
    claims: dict[str, Any] | None = None,
) -> httpx.Response:
    resp: httpx.Response = client.post(
        f"/v2/devices/{device_id}/revocations",
        headers={**token(sub, claims=claims), "Idempotency-Key": key or str(uuid.uuid4())},
    )
    return resp


def conforms(client: TestClient, resp: httpx.Response) -> None:
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, "revokeDevice", resp)


def audits(engine: Engine) -> int:
    with engine.begin() as conn:
        return int(
            conn.execute(
                text("SELECT count(*) FROM audit_records WHERE action = 'revokeDevice'")
            ).scalar_one()
        )


def test_owner_revokes(client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    row = _device(t, uid)
    _store(db_engine, row)
    resp = revoke(client, sub, row.device_id)
    conforms(client, resp)
    assert resp.status_code == 200, resp.text
    assert resp.json()["status"] == "REVOKED"
    assert resp.json()["lastSeen"].startswith(row.last_seen.strftime("%Y-%m-%dT%H:%M:%S"))
    got = _get(db_engine, row.device_id)
    assert (got.status, got.credential_hash, got.credential_expires_at) == ("REVOKED", None, None)
    assert got.revoked_at == NOW and got.revision == row.revision + 1
    assert audits(db_engine) == 1
    with db_engine.begin() as conn:
        entity: uuid.UUID = conn.execute(
            text("SELECT entity_id FROM audit_records WHERE action = 'revokeDevice'")
        ).scalar_one()
    assert entity == row.device_id


def test_org_admin_revokes_other_users_device(client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    owner, _ = user(db_engine, t)
    _, admin_sub = user(db_engine, t)
    row = _device(t, owner)
    _store(db_engine, row)
    resp = revoke(client, admin_sub, row.device_id, claims=ADMIN)
    assert resp.status_code == 200, resp.text
    assert _get(db_engine, row.device_id).status == "REVOKED"


def test_errors_write_nothing(client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)  # the first tenant owns ISSUER, so every token below resolves to it
    owner, _ = user(db_engine, t)
    _, other_sub = user(db_engine, t)
    _, admin_sub = user(db_engine, t)
    foreign_t = tenant(db_engine)
    foreign = _device(foreign_t, user(db_engine, foreign_t)[0])
    row = _device(t, owner)
    _store(db_engine, row)
    _store(db_engine, foreign)
    before = counts(db_engine)
    forbidden = revoke(client, other_sub, row.device_id)
    assert (forbidden.status_code, forbidden.json()["code"]) == (403, "FORBIDDEN")
    responses = [
        revoke(client, admin_sub, foreign.device_id, claims=ADMIN),
        revoke(client, admin_sub, uuid.uuid4(), claims=ADMIN),
        revoke(client, admin_sub, "not-a-uuid", claims=ADMIN),
    ]
    for resp in responses:
        conforms(client, resp)
        assert resp.status_code == 404
        assert {**resp.json(), "correlationId": ""} == {
            **responses[0].json(),
            "correlationId": "",
        }
    assert counts(db_engine) == before
    assert _get(db_engine, row.device_id) == row
    assert _get(db_engine, foreign.device_id) == foreign


def test_inactive_caller_is_401(client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    row = _device(t, uid)
    _store(db_engine, row)
    with db_engine.begin() as conn:
        conn.execute(text("UPDATE users SET active = false WHERE id = :u"), {"u": uid})
    assert revoke(client, sub, row.device_id).status_code == 401
    assert _get(db_engine, row.device_id) == row


def test_already_revoked_is_noop(client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    row = _revoked(t, uid)
    _store(db_engine, row)
    before = counts(db_engine)
    resp = revoke(client, sub, row.device_id)
    assert resp.status_code == 200 and resp.json()["status"] == "REVOKED"
    assert audits(db_engine) == 0
    assert _get(db_engine, row.device_id) == row
    assert counts(db_engine)[:2] == before[:2]


def test_replay_and_key_reuse_on_other_path(client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    first, second = _device(t, uid), _device(t, uid)
    _store(db_engine, first)
    _store(db_engine, second)
    key = str(uuid.uuid4())
    one = revoke(client, sub, first.device_id, key)
    again = revoke(client, sub, first.device_id, key)
    assert (again.status_code, again.json()) == (200, one.json())
    assert audits(db_engine) == 1
    clash = revoke(client, sub, second.device_id, key)
    assert (clash.status_code, clash.json()["code"]) == (409, "IDEMPOTENCY_CONFLICT")
    assert _get(db_engine, second.device_id).status == "ACTIVE"


def test_enroll_after_revoke_is_device_revoked(client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    _, sub = user(db_engine, t)
    body = payload()
    enrolled = enroll(client, sub, body)
    assert enrolled.status_code == 201
    headers = {"Authorization": f"Bearer {enrolled.json()['credential']['token']}"}
    assert client.get("/__test/device", headers=headers).status_code == 200
    assert revoke(client, sub, body["deviceId"]).status_code == 200
    denied = client.get("/__test/device", headers=headers)
    assert (denied.status_code, denied.json()["code"]) == (401, "UNAUTHENTICATED")
    again = enroll(client, sub, body)
    assert (again.status_code, again.json()["code"]) == (409, "DEVICE_REVOKED")


def _wait_blocked(engine: Engine, holder_pid: int, done: Callable[[], bool]) -> None:
    deadline = time.monotonic() + 10
    with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as probe:
        while not probe.execute(
            text(
                "SELECT 1 FROM pg_stat_activity p WHERE :h = ANY(pg_blocking_pids(p.pid)) LIMIT 1"
            ),
            {"h": holder_pid},
        ).first():
            assert not done(), "request finished without blocking"
            assert time.monotonic() < deadline, "request never blocked on holder"


@pytest.mark.parametrize("revoke_first", [True, False])
def test_revoke_vs_concurrent_reenroll(
    client: TestClient, db_engine: Engine, revoke_first: bool
) -> None:
    t = tenant(db_engine)
    _, sub = user(db_engine, t)
    body = payload()
    assert enroll(client, sub, body).status_code == 201
    device_id = uuid.UUID(body["deviceId"])
    original = _get(db_engine, device_id)
    with ThreadPoolExecutor(1) as pool:
        with SqlUnitOfWork(db_engine) as holder:
            caller = holder.scopes.resolve_user(ISSUER, sub)
            assert caller is not None
            pid: int = holder.session.execute(text("SELECT pg_backend_pid()")).scalar_one()
            if revoke_first:
                result = revoke_device(holder, caller, frozenset(), device_id, NOW, uuid.uuid4())
                assert result.status_code == 200
                pending = pool.submit(enroll, client, sub, body)
            else:
                _, result = enroll_device(
                    holder, caller, body, NOW, timedelta(days=30), uuid.uuid4()
                )
                assert result.status_code == 201
                renewed = holder.devices.lock(device_id)
                assert renewed is not None
                assert renewed.credential_hash is not None
                assert renewed.credential_hash != original.credential_hash
                pending = pool.submit(revoke, client, sub, device_id)
            _wait_blocked(db_engine, pid, pending.done)
        response = pending.result(timeout=15)
    if revoke_first:
        assert (response.status_code, response.json()["code"]) == (409, "DEVICE_REVOKED")
    else:
        assert response.status_code == 200
    final = _get(db_engine, device_id)
    assert (final.status, final.credential_hash, final.credential_expires_at) == (
        "REVOKED",
        None,
        None,
    )
    assert final.revision == original.revision + (1 if revoke_first else 2)
    assert audits(db_engine) == 1


@pytest.mark.parametrize("admin", [False, True])
def test_revoke_rechecks_concurrent_caller_deactivation(
    client: TestClient, db_engine: Engine, admin: bool
) -> None:
    t = tenant(db_engine)
    owner, owner_sub = user(db_engine, t)
    caller_id, sub = user(db_engine, t) if admin else (owner, owner_sub)
    row = _device(t, owner)
    _store(db_engine, row)
    before = counts(db_engine)
    with ThreadPoolExecutor(1) as pool:
        with SqlUnitOfWork(db_engine) as holder:
            # Block at the device so the resolver has already observed ACTIVE.
            assert holder.devices.lock(row.device_id) is not None
            pid: int = holder.session.execute(text("SELECT pg_backend_pid()")).scalar_one()
            pending = pool.submit(
                revoke, client, sub, row.device_id, claims=ADMIN if admin else None
            )
            _wait_blocked(db_engine, pid, pending.done)
            holder.session.execute(
                text("UPDATE users SET active = false WHERE id = :u"), {"u": caller_id}
            )
        response = pending.result(timeout=15)
    assert (response.status_code, response.json()["code"]) == (401, "UNAUTHENTICATED")
    assert _get(db_engine, row.device_id) == row
    assert counts(db_engine) == before


def test_missing_idempotency_key_is_400(client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    row = _device(t, uid)
    _store(db_engine, row)
    before = counts(db_engine)
    response = client.post(f"/v2/devices/{row.device_id}/revocations", headers=token(sub))
    assert (response.status_code, response.json()["code"]) == (400, "VALIDATION_FAILED")
    assert counts(db_engine) == before
    assert _get(db_engine, row.device_id) == row
