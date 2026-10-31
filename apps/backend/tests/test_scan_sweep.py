"""The lease sweeper settles the source revision of a source.scan job it ends (Postgres)."""

from __future__ import annotations

import logging

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine

from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.object_store_memory import InMemoryObjectStore
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from nanobim_backend.worker.runner import JobRunner
from tests.test_authorization import NOW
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
