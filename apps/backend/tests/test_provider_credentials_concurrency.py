"""Provider credential vault under concurrency on real PostgreSQL (PY-8, PY-9).

Every wait is bounded by a deadline and observed through ``pg_blocking_pids``.
"""

from __future__ import annotations

import time
import uuid
from concurrent.futures import Future, ThreadPoolExecutor
from typing import Any, Self

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Connection, Engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.contract_harness import assert_route_matches_contract
from tests.test_authorization import ISSUER, NOW, Keys, tenant, token, user
from tests.test_provider_credentials_put import KEK, good, put
from tests.test_settings_get import scope
from tests.test_settings_save import count, cred_row, put_cred, tenant_save

DEADLINE = 15


class TimedUnitOfWork(SqlUnitOfWork):
    def __enter__(self) -> Self:
        super().__enter__()
        # Bound the waiting side of every case, including row locks.
        self.session.execute(text("SET LOCAL lock_timeout = '10s'"))
        return self


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env(
        {**env, "NANOBIM_OIDC_ISSUER": ISSUER, "NANOBIM_CREDENTIAL_KEK": KEK}
    )
    app = create_app(settings, signing_keys=Keys())
    cipher = app.state.credential_cipher
    app.state.uow_factory = lambda: TimedUnitOfWork(db_engine, cipher)
    app.state.clock = lambda: NOW
    return TestClient(app)


def conforms(client: TestClient, op: str, resp: httpx.Response) -> None:
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, op, resp)


def wait_blocked(
    engine: Engine, holder: Connection, waiting: int, futures: list[Future[Any]]
) -> None:
    """Prove the waiting backends are blocked by this holder, directly or in a lock queue."""
    holder_pid: int = holder.execute(text("SELECT pg_backend_pid()")).scalar_one()
    deadline = time.monotonic() + 10
    # Autocommit: pg_stat_activity is snapshotted once per transaction.
    with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as probe:
        while True:
            blocked: int = probe.execute(
                text(
                    "WITH RECURSIVE blocked(pid) AS ("
                    "SELECT CAST(:holder AS integer) UNION "
                    "SELECT a.pid FROM pg_stat_activity a JOIN blocked b "
                    "ON b.pid = ANY(pg_blocking_pids(a.pid)) "
                    "WHERE a.datname = current_database()) "
                    "SELECT count(*) FROM blocked WHERE pid <> :holder"
                ),
                {"holder": holder_pid},
            ).scalar_one()
            if blocked >= waiting:
                return
            assert not any(f.done() for f in futures), "a request finished without blocking"
            assert time.monotonic() < deadline, f"only {blocked} of {waiting} requests blocked"


def etag_of(client: TestClient, sub: str, sid: uuid.UUID) -> int:
    resp = client.get(f"/v2/settings/{sid}", headers=token(sub))
    assert resp.status_code == 200
    conforms(client, "getSettings", resp)
    revision: int = resp.json()["revision"]
    return revision


def attached(engine: Engine, sid: uuid.UUID) -> set[str]:
    with engine.begin() as conn:
        rows: list[uuid.UUID] = list(
            conn.execute(
                text("SELECT id FROM provider_credentials WHERE settings_scope_id = :s"),
                {"s": sid},
            ).scalars()
        )
        return {f"cred_{r}" for r in rows}


def test_two_saves_replacing_refs_one_wins_one_stale(client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    sid = scope(db_engine, t, "TENANT", t)
    _, sub = user(db_engine, t)
    previous, a, b = (put_cred(db_engine, t) for _ in range(3))
    initial = tenant_save(client, db_engine, sid, sub, [previous])
    assert initial.status_code == 200
    conforms(client, "saveSettings", initial)
    revision = etag_of(client, sub, sid)
    with ThreadPoolExecutor(2) as pool, db_engine.connect() as holder:
        holder.execute(text("SELECT 1 FROM settings_scopes WHERE id = :s FOR UPDATE"), {"s": sid})
        futures = {
            ref: pool.submit(tenant_save, client, db_engine, sid, sub, [ref], [], revision)
            for ref in (a, b)
        }
        wait_blocked(db_engine, holder, 2, list(futures.values()))
        holder.rollback()
        responses = {ref: f.result(timeout=DEADLINE) for ref, f in futures.items()}
    codes = sorted(r.status_code for r in responses.values())
    assert codes == [200, 409]
    for resp in responses.values():
        conforms(client, "saveSettings", resp)
    winner = next(ref for ref, r in responses.items() if r.status_code == 200)
    loser = next(ref for ref, r in responses.items() if r.status_code == 409)
    stale = responses[loser]
    assert stale.json()["code"] == "PRECONDITION_FAILED_STALE"
    assert attached(db_engine, sid) == {winner}
    assert cred_row(db_engine, loser).deleted_at is None and cred_row(db_engine, loser).ciphertext
    assert cred_row(db_engine, winner).deleted_at is None
    assert cred_row(db_engine, previous).deleted_at is not None
    got = client.get(f"/v2/settings/{sid}", headers=token(sub))
    assert got.status_code == 200
    conforms(client, "getSettings", got)
    assert got.json()["credentialRefs"] == [winner]
    assert (
        count(db_engine, "SELECT count(*) FROM provider_credentials WHERE deleted_at IS NULL") == 2
    )


def test_rotated_out_ref_cannot_be_reattached(client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    sid = scope(db_engine, t, "TENANT", t)
    _, sub = user(db_engine, t)
    a, b = put_cred(db_engine, t), put_cred(db_engine, t)
    initial = tenant_save(client, db_engine, sid, sub, [a])
    assert initial.status_code == 200
    conforms(client, "saveSettings", initial)
    revision = etag_of(client, sub, sid)
    with ThreadPoolExecutor(1) as pool, db_engine.connect() as holder:
        holder.execute(text("SELECT 1 FROM settings_scopes WHERE id = :s FOR UPDATE"), {"s": sid})
        rotation = pool.submit(tenant_save, client, db_engine, sid, sub, [b], [], revision)
        wait_blocked(db_engine, holder, 1, [rotation])
        holder.rollback()
        rotated = rotation.result(timeout=DEADLINE)
        assert rotated.status_code == 200
        conforms(client, "saveSettings", rotated)
    fresh = etag_of(client, sub, sid)
    assert fresh == revision + 1
    resp = tenant_save(client, db_engine, sid, sub, [a], [], fresh)
    assert (resp.status_code, resp.json()["code"]) == (422, "CREDENTIAL_REF_INVALID")
    assert resp.json()["fieldErrors"][0]["path"] == "/credentialRefs/0"
    conforms(client, "saveSettings", resp)
    assert attached(db_engine, sid) == {b}
    row = cred_row(db_engine, a)
    assert row.deleted_at is not None and row.ciphertext is None


def test_put_waits_for_caller_deactivation_then_404(client: TestClient, db_engine: Engine) -> None:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    before = count(db_engine, "SELECT count(*) FROM provider_credentials")
    audits = count(db_engine, "SELECT count(*) FROM audit_records")
    with ThreadPoolExecutor(1) as pool, db_engine.connect() as deactivation:
        deactivation.execute(text("UPDATE users SET active = false WHERE id = :u"), {"u": uid})
        pending = pool.submit(put, client, sub, good())
        wait_blocked(db_engine, deactivation, 1, [pending])
        deactivation.commit()
        resp = pending.result(timeout=DEADLINE)
    assert (resp.status_code, resp.json()["code"]) == (404, "NOT_FOUND")
    conforms(client, "putProviderCredential", resp)
    assert count(db_engine, "SELECT count(*) FROM provider_credentials") == before
    assert count(db_engine, "SELECT count(*) FROM audit_records") == audits


def test_concurrent_replay_of_one_idempotency_key_stores_one_row(
    client: TestClient, db_engine: Engine
) -> None:
    t = tenant(db_engine)
    uid, sub = user(db_engine, t)
    key = str(uuid.uuid4())
    with ThreadPoolExecutor(2) as pool, db_engine.connect() as holder:
        # The first request waits on the user row, the second on the first's reservation.
        holder.execute(text("SELECT 1 FROM users WHERE id = :u FOR UPDATE"), {"u": uid})
        futures = [pool.submit(put, client, sub, good(), key) for _ in range(2)]
        wait_blocked(db_engine, holder, 2, futures)
        holder.rollback()
        responses = [f.result(timeout=DEADLINE) for f in futures]
    assert [r.status_code for r in responses] == [201, 201]
    for resp in responses:
        conforms(client, "putProviderCredential", resp)
    refs = {r.json()["credentialRef"] for r in responses}
    assert len(refs) == 1
    assert (
        count(db_engine, "SELECT count(*) FROM provider_credentials WHERE tenant_id = :t", t=t) == 1
    )
    assert (
        count(db_engine, "SELECT count(*) FROM idempotency_records WHERE idem_key = :k", k=key) == 1
    )
    assert refs == {f"cred_{_only_id(db_engine, t)}"}


def _only_id(engine: Engine, tid: uuid.UUID) -> uuid.UUID:
    with engine.begin() as conn:
        value: uuid.UUID = conn.execute(
            text("SELECT id FROM provider_credentials WHERE tenant_id = :t"), {"t": tid}
        ).scalar_one()
    return value
