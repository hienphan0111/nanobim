"""A failed source.scan job rejects its source revision (Postgres, no sleeps)."""

from __future__ import annotations

import logging
import uuid

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine

from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.object_store_memory import InMemoryObjectStore
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from nanobim_backend.worker.authorization import CapabilityAuthorization
from nanobim_backend.worker.handlers import HandlerDeps, build_handler_registry
from nanobim_backend.worker.runner import JobContext, JobRunner
from tests.test_authorization import NOW, token
from tests.test_scan_cancel import (
    FailingDelete,
    Scan,
    assert_clean,
    audits,
    job_state,
    make_client,
    revision,
    run_with,
    sql,
    upload,
)


@pytest.fixture
def store() -> InMemoryObjectStore:
    return InMemoryObjectStore(clock=lambda: NOW)


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine, store: InMemoryObjectStore) -> TestClient:
    return make_client(env, db_engine, store)


@pytest.fixture(autouse=True)
def _no_queued_jobs(db_engine: Engine) -> None:
    sql(db_engine, "UPDATE jobs SET state = 'CANCELLED' WHERE state = 'QUEUED'")


def boom(ctx: JobContext) -> None:
    raise RuntimeError("private detail")


def assert_rejected_failed(engine: Engine, store: InMemoryObjectStore, s: Scan) -> None:
    state, reason, rev = revision(engine, s)
    assert (state, reason) == ("REJECTED", "SCAN_FAILED")
    [audit] = audits(engine, s)
    assert (audit.action, audit.reason, audit.actor_id) == (
        "source.rejected",
        "SCAN_FAILED",
        s.user,
    )
    assert audit.entity_revision == rev
    assert list(store.list(s.key)) == []


@pytest.mark.parametrize("initial", ["QUARANTINED", "PROCESSING"])
def test_handler_failure_rejects_the_revision(
    client: TestClient,
    db_engine: Engine,
    store: InMemoryObjectStore,
    settings: Settings,
    caplog: pytest.LogCaptureFixture,
    initial: str,
) -> None:
    caplog.set_level(logging.DEBUG)
    s = upload(client, db_engine)
    sql(db_engine, "UPDATE source_revisions SET state = :s WHERE id = :i", s=initial, i=s.rev)
    before = revision(db_engine, s)
    run_with(db_engine, settings, store, boom)
    assert job_state(db_engine, s) == "FAILED"
    assert_rejected_failed(db_engine, store, s)
    assert revision(db_engine, s).revision == before.revision + 1
    code = sql(db_engine, "SELECT error->>'code' FROM jobs WHERE id = :j", j=s.job)[0][0]
    assert code == "INTERNAL_ERROR"
    events = sql(db_engine, "SELECT type FROM events WHERE aggregate_id = :j", j=s.job)
    assert [e[0] for e in events].count("job.completed") == 1
    assert_clean(caplog, db_engine, s)


def test_revoked_requester_rejects_the_revision_after_commit(
    env: dict[str, str], db_engine: Engine, settings: Settings
) -> None:
    seen: list[int] = []

    class Spy(InMemoryObjectStore):
        def delete(self, key: str) -> None:
            # The claim transaction is committed by now: its audit row is visible.
            seen.append(len(audits(db_engine, s)))
            super().delete(key)

    spy = Spy(clock=lambda: NOW)
    s = upload(make_client(env, db_engine, spy), db_engine)
    sql(
        db_engine,
        "UPDATE project_memberships SET roles = ARRAY['VIEWER'] "
        "WHERE project_id = :p AND user_id = :u",
        p=s.pid,
        u=s.user,
    )
    run = JobRunner(
        lambda: SqlUnitOfWork(db_engine), settings, CapabilityAuthorization(), object_store=spy
    )
    assert run.run_once({"source.scan": boom}) is False
    assert job_state(db_engine, s) == "FAILED"
    code = sql(db_engine, "SELECT error->>'code' FROM jobs WHERE id = :j", j=s.job)[0][0]
    assert code == "JOB_AUTHORIZATION_REVOKED"
    assert_rejected_failed(db_engine, spy, s)
    assert seen == [1]
    [failed] = sql(
        db_engine,
        "SELECT payload FROM outbox WHERE topic = 'job.failed' AND payload->>'jobId' = :j",
        j=str(s.job),
    )
    assert failed.payload["error"]["code"] == "JOB_AUTHORIZATION_REVOKED"


def test_commit_wins_over_a_later_failure(
    client: TestClient, db_engine: Engine, store: InMemoryObjectStore, settings: Settings
) -> None:
    s = upload(client, db_engine)
    real = build_handler_registry(HandlerDeps(settings, store, lambda: SqlUnitOfWork(db_engine)))[
        "source.scan"
    ]

    def handler(ctx: JobContext) -> None:
        real(ctx)
        raise RuntimeError("after commit")

    run_with(db_engine, settings, store, handler)
    assert revision(db_engine, s).state == "READY"
    assert [a.action for a in audits(db_engine, s)] == ["source.ready"]
    assert job_state(db_engine, s) == "SUCCEEDED"
    assert len(list(store.list(s.key))) == 1


def test_lease_lost_settles_nothing(
    client: TestClient, db_engine: Engine, store: InMemoryObjectStore, settings: Settings
) -> None:
    s = upload(client, db_engine)
    before = revision(db_engine, s)

    def handler(ctx: JobContext) -> None:
        sql(db_engine, "UPDATE jobs SET fencing_token = fencing_token + 1 WHERE id = :j", j=s.job)
        raise RuntimeError("x")

    run_with(db_engine, settings, store, handler)
    assert revision(db_engine, s) == before
    assert audits(db_engine, s) == []
    assert len(list(store.list(s.key))) == 1


def test_failed_delete_keeps_the_rejection(
    env: dict[str, str], db_engine: Engine, settings: Settings, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.DEBUG)
    failing = FailingDelete(clock=lambda: NOW)
    client = make_client(env, db_engine, failing)
    s = upload(client, db_engine)
    run_with(db_engine, settings, failing, boom)
    assert job_state(db_engine, s) == "FAILED"
    assert revision(db_engine, s).state == "REJECTED"
    [delete_failure] = [
        r for r in caplog.records if r.name == "nanobim_backend.app.job_cancel_hooks"
    ]
    assert delete_failure.getMessage() == "cancelled source object delete failed: RuntimeError"
    assert delete_failure.exc_info is None
    assert_clean(caplog, db_engine, s)


@pytest.mark.parametrize("final", ["READY", "REJECTED"])
def test_finished_revision_is_left_alone(
    client: TestClient,
    db_engine: Engine,
    store: InMemoryObjectStore,
    settings: Settings,
    final: str,
) -> None:
    s = upload(client, db_engine)
    sql(db_engine, "UPDATE source_revisions SET state = :f WHERE id = :i", f=final, i=s.rev)
    before = revision(db_engine, s)
    run_with(db_engine, settings, store, boom)
    assert job_state(db_engine, s) == "FAILED"
    assert revision(db_engine, s) == before
    assert audits(db_engine, s) == []
    assert len(list(store.list(s.key))) == 1


def test_failed_scan_document_reads_rejected(
    client: TestClient, db_engine: Engine, store: InMemoryObjectStore, settings: Settings
) -> None:
    s = upload(client, db_engine)
    # Attach a document before putting its source back in the pending scan state, as in f65.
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
    run_with(db_engine, settings, store, boom)
    listed = client.get(f"/v2/projects/{s.pid}/documents", headers=token(s.sub))
    assert listed.status_code == 200, listed.text
    assert [item["state"] for item in listed.json()["items"]] == ["REJECTED"]
    doc = client.get(f"/v2/projects/{s.pid}/documents/{made.json()['id']}", headers=token(s.sub))
    assert doc.status_code == 200, doc.text
    assert doc.json()["state"] == "REJECTED"
