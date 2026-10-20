import threading
import uuid
from typing import Any

import pytest
from sqlalchemy import Engine, text

from nanobim_backend.api.contracts import get_registry
from nanobim_backend.app.diagnostics import job_diagnostics
from nanobim_backend.app.jobs import accept_job
from nanobim_backend.app.lease_sweeper import sweep_expired
from nanobim_backend.app.leases import claim_next, fenced_update
from nanobim_backend.domain.jobs import JobSpec, RetryClass
from nanobim_backend.domain.leases import Lease, LeaseLost
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork

READ = JobSpec("ifc.import", RetryClass.IDEMPOTENT_READ, 3)
RECON = JobSpec("export.generate", RetryClass.RECONCILE_REQUIRED, 1)
NEVER = JobSpec("check.run", RetryClass.NEVER, 1)


class Allow:
    def still_allowed(self, *args: object) -> bool:
        return True


@pytest.fixture(autouse=True)
def _clean(db_engine: Engine) -> None:
    with db_engine.begin() as conn:
        conn.execute(
            text(
                "UPDATE jobs SET state = 'CANCELLED', lease_until = NULL"
                " WHERE state IN ('QUEUED','RUNNING','CANCEL_REQUESTED')"
            )
        )


def claimed(engine: Engine, spec: JobSpec, attempt: int = 1) -> tuple[uuid.UUID, Lease]:
    job_id = accept_job(
        SqlUnitOfWork(engine), uuid.uuid4(), uuid.uuid4(), uuid.uuid4(), spec, uuid.uuid4()
    )
    lease = None
    for _ in range(attempt):
        with engine.begin() as conn:
            conn.execute(
                text("UPDATE jobs SET not_before = now() - interval '1 s' WHERE id = :i"),
                {"i": job_id},
            )
        lease = claim_next(SqlUnitOfWork(engine), uuid.uuid4(), 60.0, Allow())
        assert lease is not None and lease.job_id == job_id
        if _ < attempt - 1:
            expire(engine, job_id)
            with engine.begin() as conn:  # emulate an earlier requeue
                conn.execute(
                    text("UPDATE jobs SET state='QUEUED', lease_until=NULL WHERE id=:i"),
                    {"i": job_id},
                )
    assert lease is not None
    return job_id, lease


def expire(engine: Engine, job_id: uuid.UUID) -> None:
    with engine.begin() as conn:
        conn.execute(
            text("UPDATE jobs SET lease_until = clock_timestamp() - interval '1 s' WHERE id = :i"),
            {"i": job_id},
        )


def row(engine: Engine, job_id: uuid.UUID) -> dict[str, Any]:
    with engine.connect() as conn:
        return dict(
            conn.execute(text("SELECT * FROM jobs WHERE id = :i"), {"i": job_id}).mappings().one()
        )


def outbox_count(engine: Engine, job_id: uuid.UUID) -> int:
    with engine.connect() as conn:
        return int(
            conn.execute(
                text(
                    "SELECT count(*) FROM outbox WHERE topic = 'job.lease_expired'"
                    " AND payload->>'jobId' = :j"
                ),
                {"j": str(job_id)},
            ).scalar_one()
        )


def sweep(engine: Engine, **kw: Any) -> Any:
    return sweep_expired(SqlUnitOfWork(engine), 100, **kw)


def test_idempotent_job_requeued_after_backoff_and_fenced(db_engine: Engine) -> None:
    job_id, lease = claimed(db_engine, READ)
    expire(db_engine, job_id)
    result = sweep(db_engine, base=30.0, cap=300.0, rand=lambda: 1.0)
    assert result.requeued == 1
    data = row(db_engine, job_id)
    assert data["state"] == "QUEUED" and data["lease_owner"] is None and data["lease_until"] is None
    assert data["fencing_token"] == lease.fencing_token + 1
    assert (data["not_before"] - data["updated_at"]).total_seconds() == pytest.approx(30, abs=1)
    assert outbox_count(db_engine, job_id) == 1
    assert claim_next(SqlUnitOfWork(db_engine), uuid.uuid4(), 60.0, Allow()) is None
    with pytest.raises(LeaseLost):
        fenced_update(SqlUnitOfWork(db_engine), lease, progress=0.5)
    with db_engine.begin() as conn:
        conn.execute(
            text("UPDATE jobs SET not_before = clock_timestamp() - interval '1 s' WHERE id = :i"),
            {"i": job_id},
        )
    again = claim_next(SqlUnitOfWork(db_engine), uuid.uuid4(), 60.0, Allow())
    assert again is not None and again.fencing_token == lease.fencing_token + 2


def test_exhausted_idempotent_job_fails(db_engine: Engine) -> None:
    job_id, _ = claimed(db_engine, READ, attempt=3)
    expire(db_engine, job_id)
    assert sweep(db_engine).failed == 1
    data = row(db_engine, job_id)
    assert data["state"] == "FAILED" and data["error"]["code"] == "JOB_RETRY_EXHAUSTED"
    assert data["error"]["retryable"] is False
    assert get_registry().validate("error", data["error"]) == []
    assert claim_next(SqlUnitOfWork(db_engine), uuid.uuid4(), 60.0, Allow()) is None


@pytest.mark.parametrize("cancel", [False, True])
def test_reconcile_required_fails_with_flag_never_claimable(
    db_engine: Engine, cancel: bool
) -> None:
    job_id, lease = claimed(db_engine, RECON)
    if cancel:
        with db_engine.begin() as conn:
            conn.execute(
                text("UPDATE jobs SET state='CANCEL_REQUESTED' WHERE id = :i"), {"i": job_id}
            )
    expire(db_engine, job_id)
    assert sweep(db_engine).reconcile_required == 1
    data = row(db_engine, job_id)
    assert data["state"] == "FAILED"
    assert data["error"]["code"] == "JOB_LEASE_EXPIRED_RECONCILE"
    assert data["error"]["details"] == {"reconciliationRequired": True}
    assert get_registry().validate("error", data["error"]) == []
    assert data["fencing_token"] == lease.fencing_token + 1
    assert claim_next(SqlUnitOfWork(db_engine), uuid.uuid4(), 60.0, Allow()) is None
    assert job_diagnostics(SqlUnitOfWork(db_engine)).reconcile_required >= 1


def test_never_class_fails_not_requeued(db_engine: Engine) -> None:
    job_id, _ = claimed(db_engine, NEVER)
    expire(db_engine, job_id)
    sweep(db_engine)
    assert row(db_engine, job_id)["state"] == "FAILED"


@pytest.mark.parametrize("spec", [READ, NEVER])
def test_cancel_requested_expired_is_cancelled(db_engine: Engine, spec: JobSpec) -> None:
    job_id, lease = claimed(db_engine, spec)
    with db_engine.begin() as conn:
        conn.execute(text("UPDATE jobs SET state='CANCEL_REQUESTED' WHERE id = :i"), {"i": job_id})
    expire(db_engine, job_id)
    assert sweep(db_engine).cancelled == 1
    data = row(db_engine, job_id)
    assert data["state"] == "CANCELLED" and data["fencing_token"] == lease.fencing_token + 1
    assert outbox_count(db_engine, job_id) == 1


def test_unexpired_lease_untouched(db_engine: Engine) -> None:
    job_id, _ = claimed(db_engine, READ)
    before = row(db_engine, job_id)
    assert sweep(db_engine).total == 0
    assert row(db_engine, job_id) == before
    assert outbox_count(db_engine, job_id) == 0


def test_concurrent_sweepers_process_each_job_once(db_engine: Engine) -> None:
    ids = []
    for _ in range(6):
        job_id, _lease = claimed(db_engine, READ)
        expire(db_engine, job_id)
        ids.append(job_id)
    barrier = threading.Barrier(2)
    errors: list[BaseException] = []

    def worker() -> None:
        try:
            barrier.wait(timeout=10)
            sweep(db_engine)
        except BaseException as exc:
            errors.append(exc)

    threads = [threading.Thread(target=worker) for _ in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=30)
    assert not any(t.is_alive() for t in threads)
    assert errors == []
    assert [outbox_count(db_engine, i) for i in ids] == [1] * 6
    assert {row(db_engine, i)["fencing_token"] for i in ids} == {2}


def test_sweeper_skips_locked_job_and_processes_it_after_release(db_engine: Engine) -> None:
    locked_id, _ = claimed(db_engine, READ)
    available_id, _ = claimed(db_engine, READ)
    expire(db_engine, locked_id)
    expire(db_engine, available_id)
    with SqlUnitOfWork(db_engine) as holder:
        assert [job.job_id for job in holder.sweeps.lock_expired(1)] == [locked_id]
        with SqlUnitOfWork(db_engine) as other:
            # Fail promptly if SKIP LOCKED regresses into waiting for the holder.
            other.session.execute(text("SET LOCAL lock_timeout = '1s'"))
            jobs = other.sweeps.lock_expired(100)
            assert [job.job_id for job in jobs] == [available_id]
        assert sweep(db_engine).total == 1
        assert outbox_count(db_engine, locked_id) == 0
        assert outbox_count(db_engine, available_id) == 1
    assert sweep(db_engine).total == 1
    assert outbox_count(db_engine, locked_id) == 1
    assert outbox_count(db_engine, available_id) == 1


def test_limit_bounds_batch(db_engine: Engine) -> None:
    for _ in range(3):
        job_id, _lease = claimed(db_engine, READ)
        expire(db_engine, job_id)
    assert sweep_expired(SqlUnitOfWork(db_engine), 2).total == 2


def test_diagnostics_counts(db_engine: Engine) -> None:
    base = job_diagnostics(SqlUnitOfWork(db_engine))
    stalled, _ = claimed(db_engine, READ)
    expire(db_engine, stalled)
    exhausted, _ = claimed(db_engine, READ, attempt=3)
    expire(db_engine, exhausted)
    mid = job_diagnostics(SqlUnitOfWork(db_engine))
    assert mid.stalled_leases == base.stalled_leases + 2
    sweep(db_engine)
    after = job_diagnostics(SqlUnitOfWork(db_engine))
    assert after.stalled_leases == 0
    assert after.retry_exhausted == base.retry_exhausted + 1
    assert after.oldest_queued_age_seconds is not None and after.oldest_queued_age_seconds >= 0
