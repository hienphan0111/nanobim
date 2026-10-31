"""The lease sweeper settles the source revision of a source.scan job it ends (Postgres)."""

from __future__ import annotations

import logging
import uuid

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine

from nanobim_backend.app import lease_sweeper
from nanobim_backend.app.job_cancel_hooks import settle_cancel
from nanobim_backend.app.job_cancel_types import CancelContext, CancelSettlement
from nanobim_backend.app.lease_sweeper import SweepResult
from nanobim_backend.app.ports import UnitOfWork
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.object_store_memory import InMemoryObjectStore
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from nanobim_backend.worker.runner import JobRunner
from tests.test_authorization import NOW, member, project, tenant, user
from tests.test_scan_cancel import (
    Allow,
    FailingDelete,
    Scan,
    assert_clean,
    audits,
    job_state,
    make_client,
    revision,
    sql,
    upload,
)


@pytest.fixture
def store() -> InMemoryObjectStore:
    return InMemoryObjectStore(clock=lambda: NOW)


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine, store: InMemoryObjectStore) -> TestClient:
    return make_client(env, db_engine, store)


@pytest.fixture
def batch_scans(
    client: TestClient, db_engine: Engine, monkeypatch: pytest.MonkeyPatch
) -> list[Scan]:
    tid = tenant(db_engine)

    def setup_scan(engine: Engine) -> tuple[uuid.UUID, uuid.UUID, uuid.UUID, str]:
        # All uploads authenticate against the client's issuer and therefore one tenant.
        uid, sub = user(engine, tid)
        pid = project(engine, tid)
        member(engine, tid, pid, uid, "ENGINEER")
        return tid, pid, uid, sub

    monkeypatch.setattr("tests.test_scan_cancel.setup", setup_scan)
    return [upload(client, db_engine) for _ in range(3)]


@pytest.fixture(autouse=True)
def _no_open_jobs(db_engine: Engine) -> None:
    sql(
        db_engine,
        "UPDATE jobs SET state = 'CANCELLED', lease_until = NULL"
        " WHERE state IN ('QUEUED','RUNNING','CANCEL_REQUESTED')",
    )


def expire(engine: Engine, s: Scan, state: str, attempt: int) -> None:
    sql(
        engine,
        "UPDATE jobs SET state = :st, attempt = :a,"
        " lease_until = clock_timestamp() - interval '1 s' WHERE id = :j",
        st=state,
        a=attempt,
        j=s.job,
    )


def sweep(engine: Engine, settings: Settings, store: InMemoryObjectStore) -> None:
    run = JobRunner(lambda: SqlUnitOfWork(engine), settings, Allow(), object_store=store)
    assert run.sweep_if_due() is not None


def assert_rejected(engine: Engine, store: InMemoryObjectStore, s: Scan, reason: str) -> None:
    state, got, _ = revision(engine, s)
    assert (state, got) == ("REJECTED", reason)
    [audit] = audits(engine, s)
    assert (audit.action, audit.reason, audit.actor_id) == ("source.rejected", reason, s.user)
    assert list(store.list(s.key)) == []


def test_retry_exhausted_scan_rejects_the_revision(
    client: TestClient,
    db_engine: Engine,
    store: InMemoryObjectStore,
    settings: Settings,
    caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level(logging.DEBUG)
    s = upload(client, db_engine)
    expire(db_engine, s, "RUNNING", 3)
    sweep(db_engine, settings, store)
    assert job_state(db_engine, s) == "FAILED"
    code = sql(db_engine, "SELECT error->>'code' FROM jobs WHERE id = :j", j=s.job)[0][0]
    assert code == "JOB_RETRY_EXHAUSTED"
    assert_rejected(db_engine, store, s, "SCAN_FAILED")
    assert_clean(caplog, db_engine, s)


def test_cancel_requested_scan_rejects_the_revision(
    client: TestClient, db_engine: Engine, store: InMemoryObjectStore, settings: Settings
) -> None:
    s = upload(client, db_engine)
    expire(db_engine, s, "CANCEL_REQUESTED", 1)
    sweep(db_engine, settings, store)
    assert job_state(db_engine, s) == "CANCELLED"
    assert_rejected(db_engine, store, s, "SCAN_CANCELLED")


def test_requeued_scan_leaves_the_revision_alone(
    client: TestClient, db_engine: Engine, store: InMemoryObjectStore, settings: Settings
) -> None:
    s = upload(client, db_engine)
    before = revision(db_engine, s)
    expire(db_engine, s, "RUNNING", 1)
    sweep(db_engine, settings, store)
    assert job_state(db_engine, s) == "QUEUED"
    assert revision(db_engine, s) == before
    assert audits(db_engine, s) == []
    assert len(list(store.list(s.key))) == 1


@pytest.mark.parametrize("final", ["READY", "REJECTED"])
def test_settled_revision_is_unchanged(
    client: TestClient,
    db_engine: Engine,
    store: InMemoryObjectStore,
    settings: Settings,
    final: str,
) -> None:
    s = upload(client, db_engine)
    sql(db_engine, "UPDATE source_revisions SET state = :s WHERE id = :i", s=final, i=s.rev)
    before = revision(db_engine, s)
    expire(db_engine, s, "RUNNING", 3)
    sweep(db_engine, settings, store)
    assert job_state(db_engine, s) == "FAILED"
    assert revision(db_engine, s) == before
    assert audits(db_engine, s) == []


def test_failed_delete_keeps_the_rejection(
    env: dict[str, str], db_engine: Engine, settings: Settings, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.DEBUG)
    failing = FailingDelete(clock=lambda: NOW)
    s = upload(make_client(env, db_engine, failing), db_engine)
    expire(db_engine, s, "RUNNING", 3)
    sweep(db_engine, settings, failing)
    assert job_state(db_engine, s) == "FAILED"
    assert revision(db_engine, s).state == "REJECTED"
    [failure] = [r for r in caplog.records if r.name == "nanobim_backend.app.job_cancel_hooks"]
    assert failure.getMessage() == "cancelled source object delete failed: RuntimeError"
    assert_clean(caplog, db_engine, s)


def test_batch_deletes_only_after_all_settlements_commit(
    batch_scans: list[Scan],
    db_engine: Engine,
    store: InMemoryObjectStore,
    settings: Settings,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    failed, cancelled, retried = batch_scans
    expire(db_engine, failed, "RUNNING", 3)
    expire(db_engine, cancelled, "CANCEL_REQUESTED", 1)
    expire(db_engine, retried, "RUNNING", 1)
    before_retry = revision(db_engine, retried)
    observed: list[list[tuple[str, str, int]]] = []
    deleted: list[str] = []
    original_delete = store.delete

    def delete(key: str) -> None:
        # Separate connections must see the whole batch committed before any deletion.
        observed.append(
            [
                (job_state(db_engine, s), revision(db_engine, s).state, len(audits(db_engine, s)))
                for s in batch_scans
            ]
        )
        deleted.append(key)
        original_delete(key)

    monkeypatch.setattr(store, "delete", delete)
    run = JobRunner(lambda: SqlUnitOfWork(db_engine), settings, Allow(), object_store=store)
    result = run.sweep_if_due()
    assert result == SweepResult(failed=1, cancelled=1, requeued=1)
    assert result is not None and result.total == 3 and len(result.settlements) == 2
    assert set(deleted) == {failed.key, cancelled.key}
    assert (
        observed
        == [
            [
                ("FAILED", "REJECTED", 1),
                ("CANCELLED", "REJECTED", 1),
                ("QUEUED", before_retry.state, 0),
            ]
        ]
        * 2
    )
    assert_rejected(db_engine, store, failed, "SCAN_FAILED")
    assert_rejected(db_engine, store, cancelled, "SCAN_CANCELLED")
    assert revision(db_engine, retried) == before_retry
    assert len(list(store.list(retried.key))) == 1


def test_later_settlement_failure_rolls_back_the_whole_batch(
    batch_scans: list[Scan],
    db_engine: Engine,
    store: InMemoryObjectStore,
    settings: Settings,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    scans = batch_scans
    for s in scans:
        expire(db_engine, s, "RUNNING", 3)
    before_jobs = sql(db_engine, "SELECT * FROM jobs ORDER BY id")
    before_revisions = [revision(db_engine, s) for s in scans]
    before_outbox = sql(db_engine, "SELECT count(*) FROM outbox")
    before_events = sql(db_engine, "SELECT count(*) FROM events")
    calls = 0

    def settle(uow: UnitOfWork, kind: str, context: CancelContext) -> CancelSettlement | None:
        nonlocal calls
        settlement = settle_cancel(uow, kind, context)
        calls += 1
        if calls == 2:
            raise RuntimeError("settlement failed")
        return settlement

    monkeypatch.setattr(lease_sweeper, "settle_cancel", settle)
    run = JobRunner(lambda: SqlUnitOfWork(db_engine), settings, Allow(), object_store=store)
    assert run.sweep_if_due() is None
    assert calls == 2
    assert sql(db_engine, "SELECT * FROM jobs ORDER BY id") == before_jobs
    assert [revision(db_engine, s) for s in scans] == before_revisions
    assert sql(db_engine, "SELECT count(*) FROM outbox") == before_outbox
    assert sql(db_engine, "SELECT count(*) FROM events") == before_events
    for s in scans:
        assert audits(db_engine, s) == []
        assert len(list(store.list(s.key))) == 1
