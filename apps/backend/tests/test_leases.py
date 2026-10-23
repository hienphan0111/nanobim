import logging
import threading
import time
import uuid
from datetime import UTC, datetime
from typing import Any

import pytest
from sqlalchemy import Engine, text

from nanobim_backend.app.contracts import get_registry
from nanobim_backend.app.jobs import accept_job
from nanobim_backend.app.leases import claim_next, fenced_update, heartbeat
from nanobim_backend.app.ports import UnitOfWork
from nanobim_backend.domain.jobs import JobSpec, RetryClass
from nanobim_backend.domain.leases import Lease, LeaseLost
from nanobim_backend.infra.config import ConfigError, Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from nanobim_backend.worker.runner import JobContext, JobRunner

SPEC = JobSpec("ifc.import", RetryClass.IDEMPOTENT_READ, 3)
LEASE_SECONDS = 60.0


class FakeCheck:
    def __init__(self, allowed: bool = True) -> None:
        self.allowed = allowed
        self.calls: list[tuple[uuid.UUID, uuid.UUID, uuid.UUID, str]] = []

    def still_allowed(
        self,
        uow: UnitOfWork,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        actor_id: uuid.UUID,
        job_kind: str,
    ) -> bool:
        self.calls.append((tenant_id, project_id, actor_id, job_kind))
        return self.allowed


@pytest.fixture(autouse=True)
def _no_queued_jobs(db_engine: Engine) -> None:
    with db_engine.begin() as conn:
        conn.execute(text("UPDATE jobs SET state = 'CANCELLED' WHERE state = 'QUEUED'"))


def make_job(engine: Engine, spec: JobSpec = SPEC) -> uuid.UUID:
    return accept_job(
        SqlUnitOfWork(engine), uuid.uuid4(), uuid.uuid4(), uuid.uuid4(), spec, uuid.uuid4()
    )


def claim(engine: Engine, check: FakeCheck | None = None) -> Lease | None:
    return claim_next(SqlUnitOfWork(engine), uuid.uuid4(), LEASE_SECONDS, check or FakeCheck())


def row(engine: Engine, job_id: uuid.UUID) -> dict[str, Any]:
    with engine.connect() as conn:
        return dict(
            conn.execute(text("SELECT * FROM jobs WHERE id = :i"), {"i": job_id}).mappings().one()
        )


def sql(engine: Engine, statement: str, **params: Any) -> None:
    with engine.begin() as conn:
        conn.execute(text(statement), params)


def test_claim_sets_lease_fields(db_engine: Engine) -> None:
    job_id = make_job(db_engine)
    check = FakeCheck()
    lease = claim(db_engine, check)
    assert lease is not None and lease.job_id == job_id
    data = row(db_engine, job_id)
    assert data["state"] == "RUNNING" and data["lease_owner"] == lease.lease_owner
    assert (data["attempt"], data["fencing_token"]) == (1, 1)
    assert data["authorization_checked_at"] == lease.authorization_checked_at
    lease_span = (data["lease_until"] - data["heartbeat_at"]).total_seconds()
    assert lease_span == pytest.approx(LEASE_SECONDS, abs=0.01)
    assert len(check.calls) == 1 and check.calls[0][3] == "ifc.import"


def test_lease_validates_against_contract(db_engine: Engine) -> None:
    make_job(db_engine)
    lease = claim(db_engine)
    assert lease is not None
    body = lease.to_contract()
    assert get_registry().validate("worker-lease", body) == []
    assert "authorizationCheckedAt" in body and "kind" not in body


def test_concurrent_claims_yield_one_lease(db_engine: Engine) -> None:
    make_job(db_engine)
    barrier = threading.Barrier(2)
    results: list[Lease | None] = []
    errors: list[BaseException] = []

    def worker() -> None:
        try:
            uow = SqlUnitOfWork(db_engine)
            barrier.wait(timeout=10)
            results.append(claim_next(uow, uuid.uuid4(), LEASE_SECONDS, FakeCheck()))
        except BaseException as exc:  # surfaced below
            errors.append(exc)

    threads = [threading.Thread(target=worker) for _ in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=30)
    assert errors == []
    assert sorted(r is None for r in results) == [False, True]


def test_stale_token_loses_heartbeat_and_fenced_update(db_engine: Engine) -> None:
    job_id = make_job(db_engine)
    old = claim(db_engine)
    assert old is not None
    # Take over: lease expires, job is re-queued by something else, then claimed again.
    sql(
        db_engine,
        "UPDATE jobs SET state='QUEUED', lease_until = now() - interval '1 s' WHERE id = :i",
        i=job_id,
    )
    new = claim(db_engine)
    assert new is not None and new.fencing_token == old.fencing_token + 1
    before = row(db_engine, job_id)
    with pytest.raises(LeaseLost):
        heartbeat(SqlUnitOfWork(db_engine), old)
    with pytest.raises(LeaseLost):
        fenced_update(SqlUnitOfWork(db_engine), old, progress=0.5)
    with pytest.raises(LeaseLost):
        fenced_update(SqlUnitOfWork(db_engine), old, state="FAILED")
    assert row(db_engine, job_id) == before
    fenced_update(SqlUnitOfWork(db_engine), new, progress=0.5)
    assert float(row(db_engine, job_id)["progress"]) == 0.5


def test_heartbeat_after_db_expiry_is_lost(db_engine: Engine) -> None:
    job_id = make_job(db_engine)
    lease = claim(db_engine)
    assert lease is not None
    assert heartbeat(SqlUnitOfWork(db_engine), lease).lease_until >= lease.lease_until
    sql(db_engine, "UPDATE jobs SET lease_until = now() - interval '1 s' WHERE id = :i", i=job_id)
    before = row(db_engine, job_id)
    with pytest.raises(LeaseLost):
        heartbeat(SqlUnitOfWork(db_engine), lease)
    with pytest.raises(LeaseLost):
        fenced_update(SqlUnitOfWork(db_engine), lease, progress=0.9)
    assert row(db_engine, job_id) == before


@pytest.mark.parametrize("action", ["heartbeat", "fenced_update"])
def test_lease_expiring_during_row_lock_wait_is_lost(db_engine: Engine, action: str) -> None:
    job_id = make_job(db_engine)
    lease = claim_next(SqlUnitOfWork(db_engine), uuid.uuid4(), 1.0, FakeCheck())
    assert lease is not None
    before = row(db_engine, job_id)
    errors: list[BaseException] = []

    def writer() -> None:
        try:
            if action == "heartbeat":
                heartbeat(SqlUnitOfWork(db_engine), lease)
            else:
                fenced_update(SqlUnitOfWork(db_engine), lease, state="SUCCEEDED")
        except BaseException as exc:
            errors.append(exc)

    thread = threading.Thread(target=writer)
    try:
        with db_engine.begin() as blocker:
            # Lock without updating: an UPDATE that already passed its WHERE
            # predicate will not re-evaluate it when this lock is released.
            blocker.execute(text("SELECT id FROM jobs WHERE id = :i FOR UPDATE"), {"i": job_id})
            thread.start()
            deadline = time.monotonic() + 5
            while True:
                waiting = blocker.execute(
                    text(
                        "SELECT EXISTS (SELECT 1 FROM pg_stat_activity "
                        "WHERE wait_event_type = 'Lock' AND query LIKE '%jobs%' "
                        "AND pid <> pg_backend_pid())"
                    )
                ).scalar()
                if waiting:
                    break
                assert time.monotonic() < deadline, "writer never reached the row lock"
                # pg_stat_activity snapshots are cached within a transaction.
                blocker.execute(text("SELECT pg_stat_clear_snapshot()"))
                time.sleep(0.01)
            while blocker.execute(
                text("SELECT :expiry > clock_timestamp()"), {"expiry": lease.lease_until}
            ).scalar():
                assert time.monotonic() < deadline, "lease did not expire"
                time.sleep(0.01)
    finally:
        if thread.ident is not None:
            thread.join(timeout=10)
    assert not thread.is_alive()
    assert len(errors) == 1 and isinstance(errors[0], LeaseLost)
    assert row(db_engine, job_id) == before


def test_heartbeat_ignores_worker_clock(db_engine: Engine, monkeypatch: pytest.MonkeyPatch) -> None:
    job_id = make_job(db_engine)
    lease = claim(db_engine)
    assert lease is not None
    sql(db_engine, "UPDATE jobs SET lease_until = now() - interval '1 s' WHERE id = :i", i=job_id)
    stale = Lease(**{**lease.__dict__, "lease_until": datetime(2000, 1, 1, tzinfo=UTC)})
    with pytest.raises(LeaseLost):
        heartbeat(SqlUnitOfWork(db_engine), stale)


def test_each_claim_increments_attempt_and_token_by_one(db_engine: Engine) -> None:
    job_id = make_job(db_engine)
    seen = []
    for expected in (1, 2, 3):
        lease = claim(db_engine)
        assert lease is not None
        assert (lease.attempt, lease.fencing_token) == (expected, expected)
        seen.append(lease.fencing_token)
        sql(db_engine, "UPDATE jobs SET state='QUEUED' WHERE id = :i", i=job_id)
    assert len(set(seen)) == 3


def test_attempt_at_max_is_never_claimed(db_engine: Engine) -> None:
    job_id = make_job(db_engine, JobSpec("ifc.import", RetryClass.NEVER, 1))
    assert claim(db_engine) is not None
    sql(db_engine, "UPDATE jobs SET state='QUEUED' WHERE id = :i", i=job_id)
    assert claim(db_engine) is None


@pytest.mark.parametrize("state", ["SUCCEEDED", "FAILED", "CANCELLED", "RUNNING", "PARTIAL"])
def test_non_queued_rows_are_not_claimed(db_engine: Engine, state: str) -> None:
    job_id = make_job(db_engine)
    sql(db_engine, "UPDATE jobs SET state = :s WHERE id = :i", s=state, i=job_id)
    assert claim(db_engine) is None


def test_future_not_before_is_not_claimed(db_engine: Engine) -> None:
    job_id = make_job(db_engine)
    sql(db_engine, "UPDATE jobs SET not_before = now() + interval '1 hour' WHERE id = :i", i=job_id)
    assert claim(db_engine) is None
    sql(db_engine, "UPDATE jobs SET not_before = now() - interval '1 s' WHERE id = :i", i=job_id)
    assert claim(db_engine) is not None


def test_oldest_due_job_is_claimed_first(db_engine: Engine) -> None:
    first, second = make_job(db_engine), make_job(db_engine)
    sql(db_engine, "UPDATE jobs SET not_before = now() - interval '1 h' WHERE id = :i", i=second)
    lease = claim(db_engine)
    assert lease is not None and lease.job_id == second
    lease = claim(db_engine)
    assert lease is not None and lease.job_id == first


def test_revoked_authorization_fails_job_without_handler(
    db_engine: Engine, settings: Settings
) -> None:
    job_id = make_job(db_engine)
    check = FakeCheck(allowed=False)
    assert claim(db_engine, check) is None
    data = row(db_engine, job_id)
    assert data["state"] == "FAILED" and data["lease_owner"] is None
    assert data["error"]["code"] == "JOB_AUTHORIZATION_REVOKED"
    assert data["error"]["retryable"] is False
    assert get_registry().validate("error", data["error"]) == []
    with db_engine.connect() as conn:
        rows = conn.execute(
            text("SELECT topic FROM outbox WHERE payload->>'jobId' = :i ORDER BY id"),
            {"i": str(job_id)},
        )
        topics: list[str] = [r[0] for r in rows]
    assert topics == ["job.accepted", "job.failed"]

    handled: list[JobContext] = []
    make_job(db_engine)
    runner = JobRunner(lambda: SqlUnitOfWork(db_engine), settings, check)
    assert runner.run_once({"ifc.import": handled.append}) is False
    assert handled == []


def test_runner_calls_handler_and_stops_on_lease_lost(
    db_engine: Engine, settings: Settings
) -> None:
    job_id = make_job(db_engine)
    reached_after: list[bool] = []

    def handler(ctx: JobContext) -> None:
        ctx.fenced_update(progress=0.25)
        sql(db_engine, "UPDATE jobs SET fencing_token = fencing_token + 1 WHERE id = :i", i=job_id)
        ctx.fenced_update(progress=0.75)
        reached_after.append(True)

    runner = JobRunner(lambda: SqlUnitOfWork(db_engine), settings, FakeCheck())
    assert runner.run_once({"ifc.import": handler}) is True
    assert reached_after == []
    assert float(row(db_engine, job_id)["progress"]) == 0.25
    assert runner.run_once({"ifc.import": handler}) is False


def test_fenced_update_rejects_lease_columns(db_engine: Engine) -> None:
    make_job(db_engine)
    lease = claim(db_engine)
    assert lease is not None
    with pytest.raises(ValueError):
        fenced_update(SqlUnitOfWork(db_engine), lease, fencing_token=99)
    with pytest.raises(ValueError):
        fenced_update(SqlUnitOfWork(db_engine), lease)


def test_heartbeat_settings_validation(env: dict[str, str]) -> None:
    loaded = Settings.from_env(env)
    assert (loaded.job_lease_seconds, loaded.job_heartbeat_seconds) == (60.0, 20.0)
    env["NANOBIM_JOB_LEASE_SECONDS"] = "40"
    with pytest.raises(ConfigError, match="NANOBIM_JOB_HEARTBEAT_SECONDS"):
        Settings.from_env(env)  # 20 is not < 40/2
    env["NANOBIM_JOB_HEARTBEAT_SECONDS"] = "19"
    assert Settings.from_env(env).job_heartbeat_seconds == 19.0


class SlowDenyFirst(FakeCheck):
    """Denies the first job after sleeping longer than the lease; allows the rest."""

    def __init__(self, delay: float) -> None:
        super().__init__()
        self.delay = delay

    def still_allowed(
        self,
        uow: UnitOfWork,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        actor_id: uuid.UUID,
        job_kind: str,
    ) -> bool:
        first = not self.calls
        super().still_allowed(uow, tenant_id, project_id, actor_id, job_kind)
        if first:
            time.sleep(self.delay)
        return not first


def test_delayed_denial_does_not_consume_next_leases_time(db_engine: Engine) -> None:
    denied, allowed = make_job(db_engine), make_job(db_engine)
    sql(db_engine, "UPDATE jobs SET not_before = now() - interval '1 h' WHERE id = :i", i=denied)
    check = SlowDenyFirst(delay=1.2)
    assert claim_next(SqlUnitOfWork(db_engine), uuid.uuid4(), 1.0, check) is None
    assert row(db_engine, denied)["state"] == "FAILED"
    lease = claim_next(SqlUnitOfWork(db_engine), uuid.uuid4(), 1.0, check)
    assert lease is not None and lease.job_id == allowed
    with db_engine.connect() as conn:
        assert conn.execute(
            text("SELECT :t > clock_timestamp()"), {"t": lease.lease_until}
        ).scalar()
    heartbeat(SqlUnitOfWork(db_engine), lease)


def test_slow_authorization_check_does_not_shorten_the_lease(db_engine: Engine) -> None:
    make_job(db_engine)

    class SlowAllow(FakeCheck):
        def still_allowed(self, *args: Any) -> bool:
            time.sleep(1.2)
            return True

    lease = claim_next(SqlUnitOfWork(db_engine), uuid.uuid4(), 1.0, SlowAllow())
    assert lease is not None
    heartbeat(SqlUnitOfWork(db_engine), lease)


def test_handler_failure_is_recorded_without_leaking_content(
    db_engine: Engine, settings: Settings, caplog: pytest.LogCaptureFixture
) -> None:
    job_id = make_job(db_engine)

    def handler(ctx: JobContext) -> None:
        raise RuntimeError("PRIVATE-SENTINEL")

    runner = JobRunner(lambda: SqlUnitOfWork(db_engine), settings, FakeCheck())
    with caplog.at_level(logging.DEBUG):
        assert runner.run_once({"ifc.import": handler}) is True
    assert caplog.records
    for record in caplog.records:
        rendered = record.getMessage() + (record.exc_text or "")
        assert "PRIVATE-SENTINEL" not in rendered and "Traceback" not in rendered
        assert record.exc_info is None
    data = row(db_engine, job_id)
    assert data["state"] == "FAILED" and data["error"]["code"] == "INTERNAL_ERROR"
    assert "PRIVATE-SENTINEL" not in str(data["error"])
    assert get_registry().validate("error", data["error"]) == []
