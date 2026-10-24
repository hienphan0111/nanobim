"""enrollDevice on real PostgreSQL."""

from __future__ import annotations

import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from datetime import timedelta
from threading import Barrier
from typing import Any, Self

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.domain.devices import credential_hash
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.contract_harness import assert_route_matches_contract
from tests.test_authorization import ISSUER, NOW, Keys, tenant, token, user
from tests.test_devices_repo import _device, _get, _revoked, _store

HASH = "b" * 64


class TimedUnitOfWork(SqlUnitOfWork):
    def __enter__(self) -> Self:
        super().__enter__()
        # Bound the waiting side of the concurrency tests, including device/user locks.
        self.session.execute(text("SET LOCAL lock_timeout = '10s'"))
        return self


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: TimedUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


def conforms(client: TestClient, resp: httpx.Response) -> None:
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, "enrollDevice", resp)


def payload(device_id: uuid.UUID | None = None, **extra: Any) -> dict[str, Any]:
    return {
        "deviceId": str(device_id or uuid.uuid4()),
        "hostname": "pc-1",
        "osBuild": "22631",
        "agentBuildHash": HASH,
        "adapterLanes": ["revit", "autocad"],
        **extra,
    }


def enroll(client: TestClient, sub: str, body: Any, key: str | None = None) -> httpx.Response:
    resp: httpx.Response = client.post(
        "/v2/devices",
        json=body,
        headers={**token(sub), "Idempotency-Key": key or str(uuid.uuid4())},
    )
    return resp


def counts(engine: Engine) -> tuple[int, int, int]:
    with engine.begin() as conn:
        out = [
            int(conn.execute(text(f"SELECT count(*) FROM {t}")).scalar_one())
            for t in ("devices", "audit_records", "idempotency_records")
        ]
    return out[0], out[1], out[2]


def hashes(engine: Engine) -> list[bytes | None]:
    with engine.begin() as conn:
        rows: list[Any] = list(conn.execute(text("SELECT credential_hash FROM devices")).scalars())
    return [None if h is None else bytes(h) for h in rows]


def two_users(engine: Engine) -> tuple[uuid.UUID, tuple[uuid.UUID, str], tuple[uuid.UUID, str]]:
    t = tenant(engine)
    return t, user(engine, t), user(engine, t)


def test_new_device_is_created_with_hashed_token(client: TestClient, db_engine: Engine) -> None:
    t, (uid, sub), _ = two_users(db_engine)
    body = payload()
    resp = enroll(client, sub, body)
    conforms(client, resp)
    assert resp.status_code == 201, resp.text
    assert resp.headers["Cache-Control"] == "no-store"
    out = resp.json()
    token_value = out["credential"]["token"]
    device = out["device"]
    assert device["deviceId"] == body["deviceId"]
    assert (device["userId"], device["tenantId"]) == (str(uid), str(t))
    assert device["status"] == "ACTIVE"
    assert device["lastSeen"].startswith(NOW.strftime("%Y-%m-%dT%H:%M:%S"))
    assert out["credentialMetadata"]["scope"] == f"device:{body['deviceId']}"
    assert out["credentialMetadata"]["expiresAt"].startswith(
        (NOW + timedelta(days=30)).strftime("%Y-%m-%dT%H:%M:%S")
    )
    assert hashes(db_engine) == [credential_hash(token_value)]
    with db_engine.begin() as conn:
        audit = conn.execute(
            text(
                "SELECT action, entity_id, entity_revision, reason, project_id, actor_id "
                "FROM audit_records WHERE action = 'enrollDevice'"
            )
        ).one()
        dumped = " ".join(
            str(v)
            for tbl in ("audit_records", "idempotency_records", "devices")
            for r in conn.execute(text(f"SELECT * FROM {tbl}")).all()
            for v in r
        )
    assert (str(audit[1]), audit[2], audit[3], audit[4], audit[5]) == (
        body["deviceId"],
        1,
        "reenroll=false",
        None,
        uid,
    )
    assert token_value not in dumped


@pytest.mark.parametrize("expired", [False, True])
def test_reenroll_by_owner_replaces_token_and_profile(
    client: TestClient, db_engine: Engine, expired: bool
) -> None:
    t, (uid, sub), _ = two_users(db_engine)
    row = _device(t, uid)
    if expired:
        row = replace(row, credential_expires_at=NOW - timedelta(days=1))
    assert _store(db_engine, row)
    old = row.credential_hash
    body = payload(row.device_id, hostname="pc-2", osBuild="1", adapterLanes=["x"])
    resp = enroll(client, sub, body)
    conforms(client, resp)
    assert resp.status_code == 201, resp.text
    new = resp.json()
    assert new["device"]["status"] == "ACTIVE"
    assert new["device"]["hostname"] == "pc-2"
    stored = _get(db_engine, row.device_id)
    assert (stored.hostname, stored.os_build, stored.adapter_lanes) == ("pc-2", "1", ("x",))
    assert stored.credential_hash == credential_hash(new["credential"]["token"])
    assert old not in hashes(db_engine)
    with db_engine.begin() as conn:
        reason: Any = conn.execute(text("SELECT reason FROM audit_records")).scalar_one()
    assert reason == "reenroll=true"


def test_rejections_write_nothing_and_leak_nothing(client: TestClient, db_engine: Engine) -> None:
    t, (uid, sub), (other, _) = two_users(db_engine)
    foreign_t = tenant(db_engine)
    foreign_u, _ = user(db_engine, foreign_t)
    mine = _revoked(t, uid)
    theirs = _device(t, other)
    alien = _device(foreign_t, foreign_u)
    foreign_revoked = _revoked(t, other)
    for r in (mine, theirs, alien, foreign_revoked):
        assert _store(db_engine, r)
    before = counts(db_engine)
    key = str(uuid.uuid4())
    resp = enroll(client, sub, payload(mine.device_id), key)
    assert (resp.status_code, resp.json()["code"]) == (409, "DEVICE_REVOKED")
    bodies = []
    for r in (theirs, alien, foreign_revoked):
        resp = enroll(client, sub, payload(r.device_id), key)
        assert (resp.status_code, resp.json()["code"]) == (409, "DEVICE_ID_CONFLICT")
        assert "details" not in resp.json()
        bodies.append({k: v for k, v in resp.json().items() if k != "correlationId"})
    assert bodies[0] == bodies[1] == bodies[2]
    assert counts(db_engine) == before
    # the key stayed reusable
    assert enroll(client, sub, payload(), key).status_code == 201


def test_same_key_replay_mints_new_token_and_stores_none(
    client: TestClient, db_engine: Engine
) -> None:
    _, (_, sub), _ = two_users(db_engine)
    body, key = payload(), str(uuid.uuid4())
    first, second = enroll(client, sub, body, key), enroll(client, sub, body, key)
    conforms(client, second)
    assert (first.status_code, second.status_code) == (201, 201)
    assert first.json()["device"]["deviceId"] == second.json()["device"]["deviceId"]
    t1, t2 = (r.json()["credential"]["token"] for r in (first, second))
    assert t1 != t2
    assert hashes(db_engine) == [credential_hash(t2)]
    with db_engine.begin() as conn:
        assert conn.execute(text("SELECT count(*) FROM audit_records")).scalar_one() == 2
        stored: Any = conn.execute(
            text("SELECT response_body FROM idempotency_records WHERE idem_key = :k"),
            {"k": key},
        ).scalar_one()
    assert set(stored) == {"device", "credentialMetadata"}


def test_same_key_other_payload_is_idempotency_conflict(
    client: TestClient, db_engine: Engine
) -> None:
    _, (_, sub), _ = two_users(db_engine)
    key = str(uuid.uuid4())
    body = payload()
    assert enroll(client, sub, body, key).status_code == 201
    resp = enroll(client, sub, {**body, "hostname": "other"}, key)
    assert (resp.status_code, resp.json()["code"]) == (409, "IDEMPOTENCY_CONFLICT")


def test_replay_returns_current_profile_and_expiry_without_rewriting_record(
    client: TestClient, db_engine: Engine
) -> None:
    _, (_, sub), _ = two_users(db_engine)
    body, key = payload(), str(uuid.uuid4())
    assert enroll(client, sub, body, key).status_code == 201
    with db_engine.begin() as conn:
        original = conn.execute(
            text("SELECT * FROM idempotency_records WHERE idem_key = :key"), {"key": key}
        ).one()
    updated = {**body, "hostname": "renamed", "agentBuildHash": "c" * 64}
    assert enroll(client, sub, updated).status_code == 201
    assert isinstance(client.app, FastAPI)
    replay_time = NOW + timedelta(minutes=1)
    client.app.state.clock = lambda: replay_time
    replayed = enroll(client, sub, body, key)
    assert replayed.status_code == 201, replayed.text
    conforms(client, replayed)
    assert replayed.json()["device"]["hostname"] == "renamed"
    assert replayed.json()["device"]["agentBuildHash"] == "c" * 64
    assert replayed.json()["credentialMetadata"]["expiresAt"].startswith(
        (replay_time + timedelta(days=30)).strftime("%Y-%m-%dT%H:%M:%S")
    )
    with db_engine.begin() as conn:
        stored = conn.execute(
            text("SELECT * FROM idempotency_records WHERE idem_key = :key"), {"key": key}
        ).one()
    assert stored == original
    assert hashes(db_engine) == [credential_hash(replayed.json()["credential"]["token"])]


def test_replay_after_revoke_or_deactivation_writes_nothing(
    client: TestClient, db_engine: Engine
) -> None:
    _, (_, sub), _ = two_users(db_engine)
    body, key = payload(), str(uuid.uuid4())
    assert enroll(client, sub, body, key).status_code == 201
    device_id = uuid.UUID(body["deviceId"])
    with SqlUnitOfWork(db_engine) as uow:
        row = uow.devices.lock(device_id)
        assert row is not None
        uow.devices.revoke(row.tenant_id, device_id, NOW)
    before = counts(db_engine)
    resp = enroll(client, sub, body, key)
    assert (resp.status_code, resp.json()["code"]) == (409, "DEVICE_REVOKED")
    assert counts(db_engine) == before
    assert hashes(db_engine) == [None]


def test_inactive_caller_on_replay_is_401(client: TestClient, db_engine: Engine) -> None:
    _, (uid, sub), _ = two_users(db_engine)
    body, key = payload(), str(uuid.uuid4())
    assert enroll(client, sub, body, key).status_code == 201
    with db_engine.begin() as conn:
        conn.execute(text("UPDATE users SET active = false WHERE id = :u"), {"u": uid})
    before = counts(db_engine)
    resp = enroll(client, sub, body, key)
    assert resp.status_code == 401
    assert counts(db_engine) == before


@pytest.mark.parametrize(
    ("mode", "change"),
    [
        ("create", "deactivate"),
        ("reenroll", "deactivate"),
        ("replay", "deactivate"),
        ("reenroll", "revoke"),
        ("replay", "revoke"),
    ],
)
def test_enroll_rechecks_concurrent_revocation_and_deactivation(
    client: TestClient, db_engine: Engine, mode: str, change: str
) -> None:
    t, (uid, sub), _ = two_users(db_engine)
    body, key = payload(), str(uuid.uuid4())
    assert enroll(client, sub, body, key).status_code == 201
    if mode == "create":
        body = payload()
    if mode != "replay":
        key = str(uuid.uuid4())
    device_id = uuid.UUID(body["deviceId"])
    before = counts(db_engine)
    expected_row = None if mode == "create" else _get(db_engine, device_id)

    with ThreadPoolExecutor(1) as pool:
        with SqlUnitOfWork(db_engine) as holder:
            if mode == "create":
                # The resolver sees the old committed ACTIVE user; the mutation must wait
                # for this transaction and re-check active under its own user lock.
                holder.session.execute(
                    text("UPDATE users SET active = false WHERE id = :u"), {"u": uid}
                )
            else:
                assert holder.devices.lock(device_id) is not None
            holder_pid: int = holder.session.execute(text("SELECT pg_backend_pid()")).scalar_one()
            pending = pool.submit(enroll, client, sub, body, key)
            deadline = time.monotonic() + 10
            with db_engine.connect().execution_options(isolation_level="AUTOCOMMIT") as probe:
                while not probe.execute(
                    text(
                        "SELECT 1 FROM pg_stat_activity p "
                        "WHERE :h = ANY(pg_blocking_pids(p.pid)) LIMIT 1"
                    ),
                    {"h": holder_pid},
                ).first():
                    assert not pending.done(), "enroll finished without blocking"
                    assert time.monotonic() < deadline, "enroll never blocked on holder"
            if change == "revoke":
                holder.devices.revoke(t, device_id, NOW)
                expected_row = holder.devices.lock(device_id)
            elif mode != "create":
                holder.session.execute(
                    text("UPDATE users SET active = false WHERE id = :u"), {"u": uid}
                )
        response = pending.result(timeout=15)
    expected = (409, "DEVICE_REVOKED") if change == "revoke" else (401, "UNAUTHENTICATED")
    assert (response.status_code, response.json()["code"]) == expected
    assert counts(db_engine) == before
    with SqlUnitOfWork(db_engine) as uow:
        assert uow.devices.lock(device_id) == expected_row


def test_concurrent_enrolls_of_one_new_id_have_one_winner(
    client: TestClient, db_engine: Engine
) -> None:
    _, (_, a), (_, b) = two_users(db_engine)
    body = payload()
    barrier = Barrier(2)

    def attempt(sub: str) -> httpx.Response:
        barrier.wait()
        return enroll(client, sub, body)

    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(attempt, (a, b)))
    assert sorted(r.status_code for r in results) == [201, 409]
    loser = next(r for r in results if r.status_code == 409)
    assert loser.json()["code"] == "DEVICE_ID_CONFLICT"
    assert counts(db_engine)[0] == 1


def test_enroll_waits_for_uncommitted_foreign_insert(client: TestClient, db_engine: Engine) -> None:
    t, (holder_user, _), (_, sub) = two_users(db_engine)
    row = _device(t, holder_user)
    with ThreadPoolExecutor(1) as pool, SqlUnitOfWork(db_engine) as holder:
        assert holder.devices.insert_if_absent(row)
        holder_pid: int = holder.session.execute(text("SELECT pg_backend_pid()")).scalar_one()
        pending = pool.submit(enroll, client, sub, payload(row.device_id))
        deadline = time.monotonic() + 10
        with db_engine.connect().execution_options(isolation_level="AUTOCOMMIT") as probe:
            while not probe.execute(
                text(
                    "SELECT 1 FROM pg_stat_activity p "
                    "WHERE :h = ANY(pg_blocking_pids(p.pid)) LIMIT 1"
                ),
                {"h": holder_pid},
            ).first():
                assert not pending.done(), "enroll finished without blocking"
                assert time.monotonic() < deadline, "enroll never blocked on the holder"
        holder.session.commit()
    resp = pending.result(timeout=15)
    assert (resp.status_code, resp.json()["code"]) == (409, "DEVICE_ID_CONFLICT")


@pytest.mark.parametrize(
    ("mutate", "path"),
    [
        (lambda b: {**b, "deviceId": "nope"}, "/deviceId"),
        (lambda b: {**b, "adapterLanes": ["a", "a"]}, "/adapterLanes"),
        (lambda b: {**b, "adapterLanes": [f"l{i}" for i in range(17)]}, "/adapterLanes"),
        (lambda b: {**b, "extra": 1}, "/"),
        (lambda b: {**b, "agentBuildHash": "XYZ"}, "/agentBuildHash"),
    ],
)
def test_malformed_body_is_422(
    client: TestClient, db_engine: Engine, mutate: Any, path: str
) -> None:
    _, (_, sub), _ = two_users(db_engine)
    before = counts(db_engine)
    resp = enroll(client, sub, mutate(payload()))
    assert resp.status_code == 422
    assert resp.json()["code"] == "VALIDATION_FAILED"
    paths = [e["path"] for e in resp.json()["fieldErrors"]]
    assert any(p.startswith(path) or p == "" for p in paths), paths
    assert counts(db_engine) == before


def test_missing_idempotency_key_is_400(client: TestClient, db_engine: Engine) -> None:
    _, (_, sub), _ = two_users(db_engine)
    resp = client.post("/v2/devices", json=payload(), headers=token(sub))
    assert (resp.status_code, resp.json()["code"]) == (400, "VALIDATION_FAILED")
