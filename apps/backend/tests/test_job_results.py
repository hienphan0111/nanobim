import hashlib
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from sqlalchemy import Engine, text

from nanobim_backend.api.contracts import get_registry
from nanobim_backend.app.job_results import (
    PublishOutcome,
    cleanup_orphans,
    publish_result,
    stage_result,
)
from nanobim_backend.app.jobs import accept_job, to_public_job
from nanobim_backend.app.leases import claim_next
from nanobim_backend.app.ports import ChecksumMismatch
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
        self, tenant_id: uuid.UUID, project_id: uuid.UUID, actor_id: uuid.UUID, job_kind: str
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


@pytest.mark.parametrize("name", ["a/b", "../x", "..", "Result.json", "", "-x", "a" * 65, "a b"])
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
