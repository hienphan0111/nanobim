"""finalizeUpload on real PostgreSQL with the in-memory object store."""

from __future__ import annotations

import hashlib
import logging
import threading
import uuid
from time import monotonic
from typing import Any, Self

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.object_store_memory import InMemoryObjectStore
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.contract_harness import assert_route_matches_contract
from tests.test_authorization import ISSUER, NOW, Keys, member, project, token, user
from tests.test_uploads_create import DIGEST, PDF, body, setup


class BoundedUnitOfWork(SqlUnitOfWork):
    def __enter__(self) -> Self:
        super().__enter__()
        # A regression in lock ordering must fail instead of hanging the test session.
        self.session.execute(text("SET LOCAL lock_timeout = '5s'"))
        return self


@pytest.fixture
def store() -> InMemoryObjectStore:
    return InMemoryObjectStore(clock=lambda: NOW)


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine, store: InMemoryObjectStore) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(
        settings,
        signing_keys=Keys(),
        uow_factory=lambda: BoundedUnitOfWork(db_engine),
        object_store=store,
    )
    app.state.clock = lambda: NOW
    return TestClient(app)


def intent(client: TestClient, pid: uuid.UUID, sub: str, *, upload: bool = True) -> uuid.UUID:
    headers = {**token(sub), "Idempotency-Key": str(uuid.uuid4())}
    resp = client.post(f"/v2/projects/{pid}/uploads", json=body(), headers=headers)
    assert resp.status_code == 201, resp.text
    grant = resp.json()
    if upload:
        assert isinstance(client.app, FastAPI)
        store = client.app.state.object_store
        store.simulate_presigned_put(grant["uploadUrl"], PDF, grant["requiredHeaders"])
    return uuid.UUID(grant["uploadId"])


def finalize(
    client: TestClient,
    pid: uuid.UUID,
    sub: str,
    upload_id: uuid.UUID,
    payload: Any = None,
    key: str | None = None,
) -> httpx.Response:
    headers = {**token(sub), "Idempotency-Key": key or str(uuid.uuid4())}
    resp: httpx.Response = client.post(
        f"/v2/projects/{pid}/uploads/{upload_id}/finalize",
        json=payload if payload is not None else {"sha256": DIGEST, "sizeBytes": len(PDF)},
        headers=headers,
    )
    return resp


def scalar(engine: Engine, sql: str, **params: Any) -> Any:
    with engine.begin() as conn:
        return conn.execute(text(sql), params).scalar_one()


def counts(engine: Engine, pid: uuid.UUID) -> tuple[int, int, int, int]:
    p = {"p": pid}
    return (
        scalar(engine, "SELECT count(*) FROM source_assets WHERE project_id = :p", **p),
        scalar(engine, "SELECT count(*) FROM source_revisions WHERE project_id = :p", **p),
        scalar(engine, "SELECT count(*) FROM jobs WHERE project_id = :p", **p),
        scalar(engine, "SELECT count(*) FROM audit_records WHERE action = 'upload.finalized'"),
    )


def intent_state(engine: Engine, upload_id: uuid.UUID) -> str:
    return str(scalar(engine, "SELECT state FROM upload_intents WHERE id = :i", i=upload_id))


def test_happy_path_creates_asset_revision_job_outbox_and_audit(
    client: TestClient, db_engine: Engine
) -> None:
    _, pid, uid, sub = setup(db_engine)
    upload_id = intent(client, pid, sub)
    resp = finalize(client, pid, sub, upload_id)
    assert resp.status_code == 202, resp.text
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, "finalizeUpload", resp)
    out = resp.json()
    assert out["state"] == "QUARANTINED" and out["sha256"] == DIGEST
    assert resp.headers["Location"] == f"/v2/projects/{pid}/jobs/{out['jobId']}"
    assert counts(db_engine, pid) == (1, 1, 1, 1)
    assert intent_state(db_engine, upload_id) == "FINALIZED"
    with db_engine.begin() as conn:
        rev = conn.execute(text("SELECT id, number, state, asset_id FROM source_revisions")).one()
        outbox: dict[str, Any] = conn.execute(
            text("SELECT payload FROM outbox WHERE topic = 'job.accepted'")
        ).scalar_one()
        audit = conn.execute(
            text("SELECT entity_id, actor_id FROM audit_records WHERE action = 'upload.finalized'")
        ).one()
        kind: str = conn.execute(text("SELECT kind FROM jobs")).scalar_one()
    assert (str(rev.id), rev.number, rev.state) == (out["sourceRevisionId"], 1, "QUARANTINED")
    assert str(rev.asset_id) == out["assetId"] and kind == "source.scan"
    assert outbox["payload"] == {"sourceRevisionId": out["sourceRevisionId"]}
    assert (str(audit.entity_id), audit.actor_id) == (out["sourceRevisionId"], uid)


def test_replay_returns_stored_202_but_other_key_conflicts(
    client: TestClient, db_engine: Engine
) -> None:
    _, pid, _, sub = setup(db_engine)
    upload_id = intent(client, pid, sub)
    key = str(uuid.uuid4())
    first = finalize(client, pid, sub, upload_id, key=key)
    again = finalize(client, pid, sub, upload_id, key=key)
    assert again.status_code == 202 and again.json() == first.json()
    other = finalize(client, pid, sub, upload_id)
    assert other.status_code == 409 and other.json()["code"] == "UPLOAD_ALREADY_FINALIZED"
    assert counts(db_engine, pid) == (1, 1, 1, 1)


def test_concurrent_finalizes_yield_one_202_and_one_409(
    client: TestClient, db_engine: Engine
) -> None:
    _, pid, _, sub = setup(db_engine)
    upload_id = intent(client, pid, sub)
    results: list[httpx.Response] = []
    barrier = threading.Barrier(2)

    def run() -> None:
        barrier.wait(timeout=10)
        results.append(finalize(client, pid, sub, upload_id))

    threads = [threading.Thread(target=run) for _ in range(2)]
    for th in threads:
        th.start()
    for th in threads:
        th.join(timeout=10)
        assert not th.is_alive(), "finalize did not finish"
    assert sorted(r.status_code for r in results) == [202, 409]
    loser = next(r for r in results if r.status_code == 409)
    assert loser.json()["code"] == "UPLOAD_ALREADY_FINALIZED"
    assert counts(db_engine, pid) == (1, 1, 1, 1)


@pytest.mark.parametrize(
    ("payload", "field"),
    [
        ({"sha256": hashlib.sha256(b"x").hexdigest(), "sizeBytes": len(PDF)}, "sha256"),
        ({"sha256": DIGEST, "sizeBytes": len(PDF) + 1}, "sizeBytes"),
    ],
)
def test_request_mismatch_fails_intent_and_deletes_object(
    client: TestClient,
    db_engine: Engine,
    store: InMemoryObjectStore,
    payload: dict[str, Any],
    field: str,
) -> None:
    _, pid, _, sub = setup(db_engine)
    upload_id = intent(client, pid, sub)
    resp = finalize(client, pid, sub, upload_id, payload)
    assert resp.status_code == 409 and resp.json()["code"] == "UPLOAD_CHECKSUM_MISMATCH"
    assert resp.json()["details"] == {"field": field}
    assert intent_state(db_engine, upload_id) == "FAILED"
    assert list(store.list("")) == []
    assert counts(db_engine, pid) == (0, 0, 0, 0)
    again = finalize(client, pid, sub, upload_id)
    assert again.status_code == 409 and again.json()["code"] == "UPLOAD_FAILED"


def test_stored_object_size_mismatch_fails_intent(
    client: TestClient, db_engine: Engine, store: InMemoryObjectStore
) -> None:
    _, pid, _, sub = setup(db_engine)
    upload_id = intent(client, pid, sub, upload=False)
    key = scalar(db_engine, "SELECT object_key FROM upload_intents WHERE id = :i", i=upload_id)
    store.put(key, PDF + b"!", hashlib.sha256(PDF + b"!").hexdigest())
    resp = finalize(client, pid, sub, upload_id)
    assert resp.status_code == 409 and resp.json()["details"] == {"field": "sizeBytes"}
    assert intent_state(db_engine, upload_id) == "FAILED"
    assert list(store.list("")) == []
    assert counts(db_engine, pid) == (0, 0, 0, 0)


@pytest.mark.parametrize("delete_fails", [False, True])
def test_terminal_rejection_commits_before_delete_and_replays(
    client: TestClient,
    db_engine: Engine,
    store: InMemoryObjectStore,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    delete_fails: bool,
) -> None:
    _, pid, _, sub = setup(db_engine)
    upload_id = intent(client, pid, sub)
    real_delete = store.delete
    states_at_delete: list[str] = []

    def delete(object_key: str) -> None:
        # A separate connection sees FAILED only after the deciding transaction commits.
        states_at_delete.append(intent_state(db_engine, upload_id))
        if delete_fails:
            raise RuntimeError(f"private object: {object_key}")
        real_delete(object_key)

    monkeypatch.setattr(store, "delete", delete)
    bad = {"sha256": hashlib.sha256(b"x").hexdigest(), "sizeBytes": len(PDF)}
    key = str(uuid.uuid4())
    first = finalize(client, pid, sub, upload_id, bad, key)
    replay = finalize(client, pid, sub, upload_id, bad, key)
    assert first.status_code == replay.status_code == 409
    assert first.json()["code"] == "UPLOAD_CHECKSUM_MISMATCH"
    assert replay.json() == first.json()
    assert states_at_delete == ["FAILED"]
    assert len(list(store.list(""))) == int(delete_fails)
    if delete_fails:
        messages = [r.getMessage() for r in caplog.records if r.name.endswith("app.uploads")]
        assert messages == ["upload object delete failed: RuntimeError"]
    changed = finalize(client, pid, sub, upload_id, key=key)
    assert changed.status_code == 409 and changed.json()["code"] == "IDEMPOTENCY_CONFLICT"
    assert counts(db_engine, pid) == (0, 0, 0, 0)


def test_terminal_rejection_rolls_back_without_deleting_when_response_storage_fails(
    client: TestClient,
    db_engine: Engine,
    store: InMemoryObjectStore,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _, pid, _, sub = setup(db_engine)
    upload_id = intent(client, pid, sub)
    key = str(uuid.uuid4())

    def boom(*_: Any, **__: Any) -> None:
        raise RuntimeError("response storage failed")

    monkeypatch.setattr(
        "nanobim_backend.infra.idempotency_repo.SqlIdempotencyRepository.store", boom
    )
    response = finalize(
        TestClient(client.app, raise_server_exceptions=False),
        pid,
        sub,
        upload_id,
        {"sha256": hashlib.sha256(b"x").hexdigest(), "sizeBytes": len(PDF)},
        key,
    )
    assert response.status_code == 500
    assert intent_state(db_engine, upload_id) == "PENDING"
    assert len(list(store.list(""))) == 1
    assert (
        scalar(db_engine, "SELECT count(*) FROM idempotency_records WHERE idem_key = :k", k=key)
        == 0
    )
    assert counts(db_engine, pid) == (0, 0, 0, 0)


def test_expired_intent_fails_and_missing_object_stays_pending(
    client: TestClient, db_engine: Engine
) -> None:
    _, pid, _, sub = setup(db_engine)
    missing = intent(client, pid, sub, upload=False)
    resp = finalize(client, pid, sub, missing)
    assert resp.status_code == 409 and resp.json()["code"] == "UPLOAD_OBJECT_MISSING"
    assert intent_state(db_engine, missing) == "PENDING"
    assert isinstance(client.app, FastAPI)
    store = client.app.state.object_store
    key = scalar(db_engine, "SELECT object_key FROM upload_intents WHERE id = :i", i=missing)
    store.put(key, PDF, DIGEST)
    assert finalize(client, pid, sub, missing).status_code == 202

    expiring = intent(client, pid, sub, upload=False)
    with db_engine.begin() as conn:
        conn.execute(
            text("UPDATE upload_intents SET expires_at = :now WHERE id = :i"),
            {"now": NOW, "i": expiring},
        )
    resp = finalize(client, pid, sub, expiring)
    assert resp.status_code == 409 and resp.json()["code"] == "UPLOAD_EXPIRED"
    assert intent_state(db_engine, expiring) == "FAILED"


def test_authorization_negatives(client: TestClient, db_engine: Engine) -> None:
    t, pid, _, sub = setup(db_engine)
    upload_id = intent(client, pid, sub)
    viewer, vsub = user(db_engine, t)
    member(db_engine, t, pid, viewer, "VIEWER")
    assert finalize(client, pid, vsub, upload_id).status_code == 403
    peer, psub = user(db_engine, t)
    member(db_engine, t, pid, peer, "ENGINEER")
    assert finalize(client, pid, psub, upload_id).status_code == 404
    sibling = project(db_engine, t)
    uid = scalar(db_engine, "SELECT created_by FROM upload_intents WHERE id = :i", i=upload_id)
    member(db_engine, t, sibling, uid, "ENGINEER")
    assert finalize(client, sibling, sub, upload_id).status_code == 404
    assert finalize(client, pid, sub, uuid.uuid4()).status_code == 404
    assert intent_state(db_engine, upload_id) == "PENDING"
    assert counts(db_engine, pid) == (0, 0, 0, 0)


def test_job_acceptance_failure_rolls_everything_back(
    client: TestClient, db_engine: Engine, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, pid, _, sub = setup(db_engine)
    upload_id = intent(client, pid, sub)

    def boom(*_: Any, **__: Any) -> None:
        raise RuntimeError("boom")

    monkeypatch.setattr("nanobim_backend.app.uploads.accept_job_in_uow", boom)
    resp = TestClient(client.app, raise_server_exceptions=False).post(
        f"/v2/projects/{pid}/uploads/{upload_id}/finalize",
        json={"sha256": DIGEST, "sizeBytes": len(PDF)},
        headers={**token(sub), "Idempotency-Key": str(uuid.uuid4())},
    )
    assert resp.status_code == 500
    assert intent_state(db_engine, upload_id) == "PENDING"
    assert counts(db_engine, pid) == (0, 0, 0, 0)


def test_audit_and_logs_carry_no_object_key_or_url(
    client: TestClient, db_engine: Engine, caplog: pytest.LogCaptureFixture
) -> None:
    _, pid, _, sub = setup(db_engine)
    upload_id = intent(client, pid, sub)
    with caplog.at_level(logging.DEBUG):
        assert finalize(client, pid, sub, upload_id).status_code == 202
    key = scalar(db_engine, "SELECT object_key FROM upload_intents WHERE id = :i", i=upload_id)
    with db_engine.begin() as conn:
        dump = str(conn.execute(text("SELECT * FROM audit_records")).all())
    assert key not in dump and "http" not in dump
    assert key not in caplog.text


def _wait_for_lock_waiter(engine: Engine) -> None:
    """Observe a lock waiter without caching PostgreSQL's transaction statistics snapshot."""
    deadline = monotonic() + 10
    with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
        while monotonic() < deadline:
            if conn.execute(
                text(
                    "SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock' "
                    "AND datname = current_database()"
                )
            ).scalar_one():
                return
    raise AssertionError("no finalize waited on a lock")


def test_competing_valid_finalize_waits_for_terminal_mismatch(
    client: TestClient,
    db_engine: Engine,
    store: InMemoryObjectStore,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _, pid, _, sub = setup(db_engine)
    upload_id = intent(client, pid, sub)
    at_head = threading.Event()
    release = threading.Event()
    real_head = store.head
    calls: list[int] = []

    def head(key: str) -> Any:
        calls.append(1)
        if len(calls) == 1:
            at_head.set()
            assert release.wait(10)
        return real_head(key)

    monkeypatch.setattr(store, "head", head)
    bad = {"sha256": hashlib.sha256(b"x").hexdigest(), "sizeBytes": len(PDF)}
    results: dict[str, httpx.Response] = {}
    first = threading.Thread(
        target=lambda: results.__setitem__("bad", finalize(client, pid, sub, upload_id, bad))
    )
    second = threading.Thread(
        target=lambda: results.__setitem__("good", finalize(client, pid, sub, upload_id))
    )
    first.start()
    try:
        assert at_head.wait(10)
        second.start()
        _wait_for_lock_waiter(db_engine)
    finally:
        release.set()
        first.join(timeout=10)
        if second.ident is not None:
            second.join(timeout=10)
    assert not first.is_alive() and not second.is_alive(), "finalize did not finish"
    assert results["bad"].status_code == 409
    assert results["bad"].json()["code"] == "UPLOAD_CHECKSUM_MISMATCH"
    assert results["good"].status_code == 409 and results["good"].json()["code"] == "UPLOAD_FAILED"
    assert intent_state(db_engine, upload_id) == "FAILED"
    assert counts(db_engine, pid) == (0, 0, 0, 0)
    assert list(store.list("")) == []


def test_membership_revoked_before_lock_leaves_intent_and_object(
    client: TestClient, db_engine: Engine, store: InMemoryObjectStore
) -> None:
    _, pid, uid, sub = setup(db_engine)
    upload_id = intent(client, pid, sub)
    bad = {"sha256": hashlib.sha256(b"x").hexdigest(), "sizeBytes": len(PDF)}
    result: list[httpx.Response] = []
    worker = threading.Thread(
        target=lambda: result.append(finalize(client, pid, sub, upload_id, bad))
    )
    try:
        with db_engine.connect() as conn:
            conn.execute(text("SET LOCAL lock_timeout = '5s'"))
            conn.execute(text("SELECT id FROM projects WHERE id = :p FOR UPDATE"), {"p": pid})
            conn.execute(
                text("UPDATE project_memberships SET active = false WHERE user_id = :u"),
                {"u": uid},
            )
            worker.start()
            _wait_for_lock_waiter(db_engine)
            conn.commit()
    finally:
        if worker.ident is not None:
            worker.join(timeout=10)
    assert not worker.is_alive(), "finalize did not finish"
    assert result[0].status_code in (403, 404)
    assert intent_state(db_engine, upload_id) == "PENDING"
    assert len(list(store.list(""))) == 1
    assert counts(db_engine, pid) == (0, 0, 0, 0)
