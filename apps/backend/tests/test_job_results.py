import hashlib
import logging
import threading
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from sqlalchemy import Engine, text

from nanobim_backend.app.contracts import get_registry
from nanobim_backend.app.job_results import (
    PublishOutcome,
    cleanup_orphans,
    publish_result,
    stage_result,
)
from nanobim_backend.app.jobs import accept_job, to_public_job
from nanobim_backend.app.leases import claim_next
from nanobim_backend.app.ports import ChecksumMismatch, UnitOfWork
from nanobim_backend.domain.jobs import JobSpec, JobState, RetryClass
from nanobim_backend.domain.leases import Lease, LeaseLost
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.object_store_memory import InMemoryObjectStore
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork

SPEC = JobSpec("ifc.import", RetryClass.IDEMPOTENT_READ, 3)


class FakeCheck:
    def __init__(self, allowed: bool = True) -> None:
        self.allowed = allowed

    def still_allowed(
        self,
        uow: UnitOfWork,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        actor_id: uuid.UUID,
        job_kind: str,
    ) -> bool:
        return self.allowed


@pytest.fixture(autouse=True)
def _no_queued_jobs(db_engine: Engine) -> None:
    with db_engine.begin() as conn:
        conn.execute(text("UPDATE jobs SET state = 'CANCELLED' WHERE state = 'QUEUED'"))


def uow(engine: Engine) -> SqlUnitOfWork:
    return SqlUnitOfWork(engine)


def claim(engine: Engine) -> Lease:
    lease = claim_next(uow(engine), uuid.uuid4(), 60.0, FakeCheck())
    assert lease is not None
    return lease


def new_job(engine: Engine) -> Lease:
    accept_job(uow(engine), uuid.uuid4(), uuid.uuid4(), uuid.uuid4(), SPEC, uuid.uuid4())
    return claim(engine)


def expire_and_requeue(engine: Engine, job_id: uuid.UUID) -> None:
    with engine.begin() as conn:
        conn.execute(
            text(
                "UPDATE jobs SET lease_until = clock_timestamp() - interval '1 second',"
                " state = 'QUEUED', not_before = clock_timestamp() WHERE id = :i"
            ),
            {"i": job_id},
        )


def row(engine: Engine, job_id: uuid.UUID) -> dict[str, Any]:
    with engine.connect() as conn:
        return dict(
            conn.execute(text("SELECT * FROM jobs WHERE id = :i"), {"i": job_id}).mappings().one()
        )


def outbox_count(engine: Engine, job_id: uuid.UUID, topic: str) -> int:
    with engine.connect() as conn:
        return int(
            conn.execute(
                text("SELECT count(*) FROM outbox WHERE topic = :t AND payload->>'jobId' = :j"),
                {"t": topic, "j": str(job_id)},
            ).scalar_one()
        )


def test_takeover_fences_stale_publisher_and_cleanup_keeps_published(db_engine: Engine) -> None:
    store = InMemoryObjectStore()
    lease_a = new_job(db_engine)
    staged_a = stage_result(store, lease_a, "result.json", b"from-a")
    expire_and_requeue(db_engine, lease_a.job_id)
    lease_b = claim(db_engine)
    assert lease_b.job_id == lease_a.job_id and lease_b.fencing_token == 2
    staged_b = stage_result(store, lease_b, "result.json", b"from-b")

    with pytest.raises(LeaseLost):
        publish_result(uow(db_engine), FakeCheck(), lease_a, staged_a, JobState.SUCCEEDED)
    assert row(db_engine, lease_a.job_id)["result_object_key"] is None
    assert outbox_count(db_engine, lease_a.job_id, "job.result_published") == 0

    outcome = publish_result(uow(db_engine), FakeCheck(), lease_b, staged_b, JobState.SUCCEEDED)
    assert outcome is PublishOutcome.PUBLISHED
    data = row(db_engine, lease_a.job_id)
    assert (data["state"], float(data["progress"])) == ("SUCCEEDED", 1.0)
    assert data["result_object_key"] == staged_b.key
    assert data["result_sha256"] == hashlib.sha256(b"from-b").hexdigest()

    assert cleanup_orphans(uow(db_engine), store, timedelta(hours=24)) == 0
    assert len(list(store.list("jobs/"))) == 2
    assert cleanup_orphans(uow(db_engine), store, timedelta(0)) == 1
    assert [o.key for o in store.list("jobs/")] == [staged_b.key]
    assert store.get(staged_b.key) == b"from-b"


def test_publish_is_idempotent(db_engine: Engine) -> None:
    store = InMemoryObjectStore()
    lease = new_job(db_engine)
    staged = stage_result(store, lease, "r.bin", b"payload")
    first = publish_result(uow(db_engine), FakeCheck(), lease, staged, JobState.PARTIAL)
    again = publish_result(uow(db_engine), FakeCheck(), lease, staged, JobState.PARTIAL)
    assert (first, again) == (PublishOutcome.PUBLISHED, PublishOutcome.ALREADY_PUBLISHED)
    assert row(db_engine, lease.job_id)["state"] == "PARTIAL"
    assert outbox_count(db_engine, lease.job_id, "job.result_published") == 1


def test_revoked_authorization_fails_job_and_leaves_staging(db_engine: Engine) -> None:
    store = InMemoryObjectStore()
    lease = new_job(db_engine)
    staged = stage_result(store, lease, "r.bin", b"payload")
    outcome = publish_result(
        uow(db_engine), FakeCheck(allowed=False), lease, staged, JobState.SUCCEEDED
    )
    assert outcome is PublishOutcome.AUTHORIZATION_REVOKED
    data = row(db_engine, lease.job_id)
    assert data["state"] == "FAILED" and data["error"]["code"] == "JOB_AUTHORIZATION_REVOKED"
    assert data["result_object_key"] is None and data["result_sha256"] is None
    assert outbox_count(db_engine, lease.job_id, "job.result_published") == 0
    assert [o.key for o in store.list("jobs/")] == [staged.key]
    assert cleanup_orphans(uow(db_engine), store, timedelta(0)) == 1
    assert list(store.list("jobs/")) == []


def test_publish_rejects_bad_final_state_and_foreign_object(db_engine: Engine) -> None:
    store = InMemoryObjectStore()
    lease = new_job(db_engine)
    staged = stage_result(store, lease, "r.bin", b"x")
    with pytest.raises(ValueError):
        publish_result(uow(db_engine), FakeCheck(), lease, staged, JobState.FAILED)
    other = new_job(db_engine)
    with pytest.raises(ValueError):
        publish_result(uow(db_engine), FakeCheck(), other, staged, JobState.SUCCEEDED)


def test_public_job_exposes_no_object_key(db_engine: Engine) -> None:
    store = InMemoryObjectStore()
    lease = new_job(db_engine)
    staged = stage_result(store, lease, "r.bin", b"x")
    publish_result(uow(db_engine), FakeCheck(), lease, staged, JobState.SUCCEEDED)
    public = to_public_job(row(db_engine, lease.job_id))
    assert get_registry().validate("job", public) == []
    assert "resultRef" not in public
    assert staged.key not in str(public) and staged.sha256 not in str(public)


@pytest.mark.parametrize(
    "name", ["a/b", "../x", "..", "Result.json", "a..b", "result..json", "", "-x", "a" * 65, "a b"]
)
def test_stage_rejects_bad_names(name: str) -> None:
    now = datetime.now(UTC)
    lease = Lease(
        uuid.uuid4(),
        uuid.uuid4(),
        now,
        now,
        1,
        1,
        1,
        RetryClass.NEVER,
        now,
        "k",
        1.0,
        uuid.uuid4(),
        uuid.uuid4(),
        uuid.uuid4(),
    )
    with pytest.raises(ValueError):
        stage_result(InMemoryObjectStore(), lease, name, b"x")


def test_put_rejects_mismatched_sha256() -> None:
    store = InMemoryObjectStore()
    with pytest.raises(ChecksumMismatch):
        store.put("jobs/k", b"data", hashlib.sha256(b"other").hexdigest())
    assert list(store.list("")) == []


def test_staging_retention_setting(env: dict[str, str]) -> None:
    assert Settings.from_env(env).job_staging_retention_hours == 24.0
    env["NANOBIM_JOB_STAGING_RETENTION_HOURS"] = "6"
    assert Settings.from_env(env).job_staging_retention_hours == 6.0


def test_running_attempt_object_is_never_deleted(db_engine: Engine) -> None:
    store = InMemoryObjectStore()
    lease = new_job(db_engine)
    stage_result(store, lease, "r.bin", b"x")
    assert cleanup_orphans(uow(db_engine), store, timedelta(0)) == 0
    assert len(list(store.list("jobs/"))) == 1


def test_concurrent_identical_publishes_publish_once(db_engine: Engine) -> None:
    store = InMemoryObjectStore()
    lease = new_job(db_engine)
    staged = stage_result(store, lease, "r.bin", b"payload")
    outcomes: list[PublishOutcome] = []
    errors: list[BaseException] = []
    barrier = threading.Barrier(2)

    def run() -> None:
        try:
            barrier.wait()
            outcomes.append(
                publish_result(uow(db_engine), FakeCheck(), lease, staged, JobState.SUCCEEDED)
            )
        except BaseException as exc:
            errors.append(exc)

    threads = [threading.Thread(target=run) for _ in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert errors == []
    assert sorted(outcomes) == [PublishOutcome.ALREADY_PUBLISHED, PublishOutcome.PUBLISHED]
    assert outbox_count(db_engine, lease.job_id, "job.result_published") == 1


class SlowDeleteStore(InMemoryObjectStore):
    """Signals once cleanup holds the job lock and is about to delete, then waits."""

    def __init__(self, entered: threading.Event, release: threading.Event) -> None:
        super().__init__()
        self.entered, self.release = entered, release

    def delete(self, key: str) -> None:
        self.entered.set()
        self.release.wait(10)
        super().delete(key)


def test_cleanup_and_publish_serialize_on_the_job_row(db_engine: Engine) -> None:
    entered, release = threading.Event(), threading.Event()
    store = SlowDeleteStore(entered, release)
    lease_a = new_job(db_engine)
    stage_result(store, lease_a, "result.json", b"from-a")
    expire_and_requeue(db_engine, lease_a.job_id)
    lease_b = claim(db_engine)
    staged_b = stage_result(store, lease_b, "result.json", b"from-b")

    cleaner = threading.Thread(target=cleanup_orphans, args=(uow(db_engine), store, timedelta(0)))
    cleaner.start()
    assert entered.wait(10)  # cleanup now holds the row lock, mid-delete
    published = threading.Event()

    def publish() -> None:
        publish_result(uow(db_engine), FakeCheck(), lease_b, staged_b, JobState.SUCCEEDED)
        published.set()

    publisher = threading.Thread(target=publish)
    publisher.start()
    assert not published.wait(0.5)  # blocked behind the cleanup lock
    release.set()
    cleaner.join()
    publisher.join()
    assert published.is_set()
    data = row(db_engine, lease_b.job_id)
    assert data["state"] == "SUCCEEDED"
    assert store.get(data["result_object_key"]) == b"from-b"


class FailingDeleteStore(InMemoryObjectStore):
    def delete(self, key: str) -> None:
        raise RuntimeError(key)


def test_cleanup_failure_log_has_no_key_or_name(
    db_engine: Engine, caplog: pytest.LogCaptureFixture
) -> None:
    store = FailingDeleteStore()
    lease = new_job(db_engine)
    staged = stage_result(store, lease, "sentinel-name.bin", b"x")
    publish_result(uow(db_engine), FakeCheck(allowed=False), lease, staged, JobState.SUCCEEDED)
    with caplog.at_level(logging.DEBUG):
        assert cleanup_orphans(uow(db_engine), store, timedelta(0)) == 0
    text_logged = caplog.text
    assert "JOB_STAGING_CLEANUP_FAILED" in text_logged and "RuntimeError" in text_logged
    assert "sentinel-name" not in text_logged and staged.key not in text_logged
