"""Cancelling a source.scan job rejects its source revision (Postgres, no sleeps)."""

from __future__ import annotations

import hashlib
import logging
import threading
import uuid
from dataclasses import dataclass
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.api.routes.jobs import job_location
from nanobim_backend.domain.etag import make_etag
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.object_store_memory import InMemoryObjectStore
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from nanobim_backend.worker.handlers import HandlerDeps, build_handler_registry
from nanobim_backend.worker.runner import Handler, JobContext, JobRunner
from tests.pdf_fixtures import pdf_bytes, three_pages
from tests.test_authorization import ISSUER, NOW, Keys, token
from tests.test_connection_test import DEADLINE, lock_timeout_engine, wait_blocked_by
from tests.test_uploads_create import body, setup
from tests.test_uploads_finalize import BoundedUnitOfWork, finalize

FILE_NAME = "Secret plan.pdf"


class FailingDelete(InMemoryObjectStore):
    def delete(self, key: str) -> None:
        raise RuntimeError(f"cannot delete {key}")


class Allow:
    def still_allowed(self, *args: object) -> bool:
        return True


@dataclass
class Scan:
    pid: uuid.UUID
    sub: str
    user: uuid.UUID
    job: uuid.UUID
    rev: uuid.UUID
    key: str


def make_client(env: dict[str, str], engine: Engine, store: InMemoryObjectStore) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(
        settings,
        signing_keys=Keys(),
        uow_factory=lambda: BoundedUnitOfWork(engine),
        object_store=store,
    )
    app.state.clock = lambda: NOW
    return TestClient(app)


@pytest.fixture
def store() -> InMemoryObjectStore:
    return InMemoryObjectStore(clock=lambda: NOW)


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine, store: InMemoryObjectStore) -> TestClient:
    return make_client(env, db_engine, store)


@pytest.fixture(autouse=True)
def _no_queued_jobs(db_engine: Engine) -> None:
    with db_engine.begin() as conn:
        conn.execute(text("UPDATE jobs SET state = 'CANCELLED' WHERE state = 'QUEUED'"))


def sql(engine: Engine, query: str, **params: object) -> list[Any]:
    with engine.begin() as conn:
        result = conn.execute(text(query), params)
        return list(result.all()) if result.returns_rows else []


def upload(client: TestClient, engine: Engine) -> Scan:
    data = pdf_bytes(three_pages())
    _, pid, uid, sub = setup(engine)
    digest = hashlib.sha256(data).hexdigest()
    payload = body(fileName=FILE_NAME, sizeBytes=len(data), sha256=digest)
    headers = {**token(sub), "Idempotency-Key": str(uuid.uuid4())}
    resp = client.post(f"/v2/projects/{pid}/uploads", json=payload, headers=headers)
    assert resp.status_code == 201, resp.text
    grant = resp.json()
    assert isinstance(client.app, FastAPI)
    client.app.state.object_store.simulate_presigned_put(
        grant["uploadUrl"], data, grant["requiredHeaders"]
    )
    done = finalize(
        client, pid, sub, uuid.UUID(grant["uploadId"]), {"sha256": digest, "sizeBytes": len(data)}
    )
    assert done.status_code == 202, done.text
    rev = uuid.UUID(done.json()["sourceRevisionId"])
    key = sql(engine, "SELECT object_key FROM source_revisions WHERE id = :i", i=rev)[0][0]
    job = sql(engine, "SELECT id FROM jobs WHERE project_id = :p", p=pid)[0][0]
    return Scan(pid, sub, uid, job, rev, key)


def cancel(
    client: TestClient, engine: Engine, s: Scan, key: uuid.UUID | None = None
) -> httpx.Response:
    revision = sql(engine, "SELECT revision FROM jobs WHERE id = :j", j=s.job)[0][0]
    headers = {
        **token(s.sub),
        "Idempotency-Key": str(key or uuid.uuid4()),
        "If-Match": make_etag("job", str(s.job), revision),
    }
    resp: httpx.Response = client.post(
        job_location(s.pid, s.job) + "/cancel", headers=headers, json={"reason": "stop"}
    )
    return resp


def revision(engine: Engine, s: Scan) -> Any:
    return sql(
        engine, "SELECT state, reject_reason, revision FROM source_revisions WHERE id = :i", i=s.rev
    )[0]


def audits(engine: Engine, s: Scan) -> list[Any]:
    return sql(
        engine,
        "SELECT action, actor_id, reason, entity_revision FROM audit_records "
        "WHERE entity_id = :i AND action LIKE 'source.%'",
        i=s.rev,
    )


def job_state(engine: Engine, s: Scan) -> str:
    return str(sql(engine, "SELECT state FROM jobs WHERE id = :j", j=s.job)[0][0])


def assert_clean(caplog: pytest.LogCaptureFixture, engine: Engine, s: Scan) -> None:
    for record in caplog.records:
        text_ = record.getMessage()
        assert s.key not in text_ and FILE_NAME not in text_ and "Secret" not in text_
    dumps = sql(engine, "SELECT payload::text FROM outbox") + sql(
        engine, "SELECT payload::text FROM events"
    )
    assert all(s.key not in d[0] and "Secret" not in d[0] for d in dumps)
    assert all(s.key not in str(a) for a in audits(engine, s))


def run_with(
    engine: Engine, settings: Settings, store: InMemoryObjectStore, handler: Handler
) -> None:
    run = JobRunner(lambda: SqlUnitOfWork(engine), settings, Allow(), object_store=store)
    assert run.run_once({"source.scan": handler})


def test_direct_cancel_rejects_revision_and_deletes_object(
    client: TestClient,
    db_engine: Engine,
    store: InMemoryObjectStore,
    caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level(logging.DEBUG)
    s = upload(client, db_engine)
    before = revision(db_engine, s)
    resp = cancel(client, db_engine, s)
    assert (resp.status_code, resp.json()["state"]) == (202, "CANCELLED")
    state, reason, rev = revision(db_engine, s)
    assert (state, reason, rev) == ("REJECTED", "SCAN_CANCELLED", before.revision + 1)
    [audit] = audits(db_engine, s)
    assert (audit.action, audit.reason, audit.actor_id) == (
        "source.rejected",
        "SCAN_CANCELLED",
        s.user,
    )
    assert audit.entity_revision == rev
    assert list(store.list(s.key)) == []
    assert_clean(caplog, db_engine, s)


def test_cancelled_scan_document_lists_rejected(client: TestClient, db_engine: Engine) -> None:
    s = upload(client, db_engine)
    sql(
        db_engine,
        "UPDATE source_revisions SET state = 'READY', detected_type = 'application/pdf' "
        "WHERE id = :i",
        i=s.rev,
    )
    made = client.post(
        f"/v2/projects/{s.pid}/documents",
        json={
            "code": "D-1",
            "name": "Plan",
            "kind": "PDF",
            "sourceRevisionId": str(s.rev),
            "calcRunId": None,
            "ownerId": str(s.user),
        },
        headers={**token(s.sub), "Idempotency-Key": str(uuid.uuid4())},
    )
    assert made.status_code == 201, made.text
    sql(db_engine, "UPDATE source_revisions SET state = 'QUARANTINED' WHERE id = :i", i=s.rev)
    assert cancel(client, db_engine, s).status_code == 202
    listed = client.get(f"/v2/projects/{s.pid}/documents", headers=token(s.sub))
    assert [i["state"] for i in listed.json()["items"]] == ["REJECTED"]
    doc = client.get(
        f"/v2/projects/{s.pid}/documents/{made.json()['id']}", headers=token(s.sub)
    ).json()
    assert doc["state"] == "REJECTED"


def test_idempotent_replay_does_not_settle_twice(
    client: TestClient, db_engine: Engine, store: InMemoryObjectStore
) -> None:
    s = upload(client, db_engine)
    key = uuid.uuid4()
    first = cancel(client, db_engine, s, key)
    snapshot = (revision(db_engine, s), len(audits(db_engine, s)))
    second = cancel(client, db_engine, s, key)
    assert (first.status_code, second.status_code) == (202, 202)
    assert second.json() == first.json()
    assert (revision(db_engine, s), len(audits(db_engine, s))) == snapshot


def test_already_rejected_revision_is_not_reaudited(client: TestClient, db_engine: Engine) -> None:
    s = upload(client, db_engine)
    sql(
        db_engine,
        "UPDATE source_revisions SET state = 'REJECTED', reject_reason = 'TYPE_NOT_ALLOWED', "
        "revision = revision + 1 WHERE id = :i",
        i=s.rev,
    )
    before = revision(db_engine, s)
    assert cancel(client, db_engine, s).status_code == 202
    assert revision(db_engine, s) == before
    assert audits(db_engine, s) == []


def test_running_cancel_settles_at_checkpoint(
    client: TestClient,
    db_engine: Engine,
    store: InMemoryObjectStore,
    settings: Settings,
    caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level(logging.DEBUG)
    s = upload(client, db_engine)
    seen: list[Any] = []

    def handler(ctx: JobContext) -> None:
        resp = cancel(client, db_engine, s)
        assert resp.json()["state"] == "CANCEL_REQUESTED"
        seen.append((revision(db_engine, s), audits(db_engine, s)))
        ctx.checkpoint()

    run_with(db_engine, settings, store, handler)
    assert seen[0][0].state == "QUARANTINED" and seen[0][1] == []
    assert job_state(db_engine, s) == "CANCELLED"
    state, reason, _ = revision(db_engine, s)
    assert (state, reason) == ("REJECTED", "SCAN_CANCELLED")
    [audit] = audits(db_engine, s)
    assert (audit.reason, audit.actor_id) == ("SCAN_CANCELLED", s.user)
    assert list(store.list(s.key)) == []
    assert_clean(caplog, db_engine, s)


def test_commit_wins_over_a_later_checkpoint(
    client: TestClient, db_engine: Engine, store: InMemoryObjectStore, settings: Settings
) -> None:
    s = upload(client, db_engine)
    real = build_handler_registry(HandlerDeps(settings, store, lambda: SqlUnitOfWork(db_engine)))[
        "source.scan"
    ]

    def handler(ctx: JobContext) -> None:
        assert cancel(client, db_engine, s).json()["state"] == "CANCEL_REQUESTED"
        real(ctx)
        ctx.checkpoint()

    run_with(db_engine, settings, store, handler)
    assert revision(db_engine, s).state == "READY"
    assert [a.action for a in audits(db_engine, s)] == ["source.ready"]
    assert len(list(store.list(s.key))) == 1


def test_failed_delete_keeps_the_cancel_and_logs_the_class_only(
    env: dict[str, str], db_engine: Engine, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.DEBUG)
    failing = FailingDelete(clock=lambda: NOW)
    client = make_client(env, db_engine, failing)
    s = upload(client, db_engine)
    assert cancel(client, db_engine, s).status_code == 202
    assert job_state(db_engine, s) == "CANCELLED"
    assert revision(db_engine, s).state == "REJECTED"
    assert any("RuntimeError" in r.getMessage() for r in caplog.records)
    assert_clean(caplog, db_engine, s)


def test_failed_delete_at_checkpoint_keeps_the_cancel(
    env: dict[str, str], db_engine: Engine, settings: Settings, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.DEBUG)
    failing = FailingDelete(clock=lambda: NOW)
    client = make_client(env, db_engine, failing)
    s = upload(client, db_engine)

    def handler(ctx: JobContext) -> None:
        cancel(client, db_engine, s)
        ctx.checkpoint()

    run_with(db_engine, settings, failing, handler)
    assert job_state(db_engine, s) == "CANCELLED"
    assert revision(db_engine, s).state == "REJECTED"
    assert any("RuntimeError" in r.getMessage() for r in caplog.records)
    assert_clean(caplog, db_engine, s)


def test_missing_source_revision_still_cancels(client: TestClient, db_engine: Engine) -> None:
    s = upload(client, db_engine)
    sql(db_engine, "DELETE FROM outbox WHERE payload->>'jobId' = :j", j=str(s.job))
    assert cancel(client, db_engine, s).json()["state"] == "CANCELLED"
    assert revision(db_engine, s).state == "QUARANTINED"


def hold_and_cancel(
    env: dict[str, str], engine: Engine, s: Scan, first: str, then: str | None
) -> tuple[httpx.Response, Any]:
    """Hold ``first`` (a locking query) in a session, run the cancel, release via ``then``."""
    blocked = lock_timeout_engine(engine)
    client = make_client(env, blocked, InMemoryObjectStore(clock=lambda: NOW))
    result: list[httpx.Response] = []
    thread = threading.Thread(target=lambda: result.append(cancel(client, engine, s)))
    with engine.connect() as holder:
        holder_pid: int = holder.execute(text("SELECT pg_backend_pid()")).scalar_one()
        holder.execute(text(first), {"j": s.job, "i": s.rev})
        try:
            thread.start()
            assert len(wait_blocked_by(engine, holder_pid)) == 1
            if then is not None:
                holder.execute(text(then), {"j": s.job, "i": s.rev})
        finally:
            holder.commit()
    thread.join(DEADLINE)
    assert not thread.is_alive()
    blocked.dispose()
    return result[0], revision(engine, s)


READY = "UPDATE source_revisions SET state = 'READY', revision = revision + 1 WHERE id = :i"


def test_cancel_waits_on_the_job_row_then_sees_ready(
    env: dict[str, str], db_engine: Engine
) -> None:
    s = upload(make_client(env, db_engine, InMemoryObjectStore(clock=lambda: NOW)), db_engine)
    resp, rev = hold_and_cancel(
        env, db_engine, s, "SELECT id FROM jobs WHERE id = :j FOR UPDATE", READY
    )
    assert (resp.status_code, resp.json()["state"]) == (202, "CANCELLED")
    assert rev.state == "READY" and audits(db_engine, s) == []


def test_cancel_takes_the_job_row_before_the_revision(
    env: dict[str, str], db_engine: Engine
) -> None:
    """A holder on the revision blocks the cancel only after it locked the job row."""
    s = upload(make_client(env, db_engine, InMemoryObjectStore(clock=lambda: NOW)), db_engine)
    blocked = lock_timeout_engine(db_engine)
    client = make_client(env, blocked, InMemoryObjectStore(clock=lambda: NOW))
    result: list[httpx.Response] = []
    thread = threading.Thread(target=lambda: result.append(cancel(client, db_engine, s)))
    with db_engine.connect() as holder:
        holder_pid: int = holder.execute(text("SELECT pg_backend_pid()")).scalar_one()
        holder.execute(
            text("SELECT id FROM source_revisions WHERE id = :i FOR UPDATE"), {"i": s.rev}
        )
        try:
            thread.start()
            assert len(wait_blocked_by(db_engine, holder_pid)) == 1
            # The job row itself is locked by the waiter: a NOWAIT lock fails.
            with (
                db_engine.connect() as probe,
                pytest.raises(Exception, match="could not obtain lock"),
            ):
                probe.execute(
                    text("SELECT id FROM jobs WHERE id = :j FOR UPDATE NOWAIT"), {"j": s.job}
                )
            holder.execute(text(READY), {"i": s.rev})
        finally:
            holder.commit()
    thread.join(DEADLINE)
    assert not thread.is_alive()
    blocked.dispose()
    assert result[0].json()["state"] == "CANCELLED"
    assert revision(db_engine, s).state == "READY" and audits(db_engine, s) == []
