"""Cancel is a request: domain outcomes, the use case, and the worker checkpoint."""

import threading
import uuid
from typing import Any

import pytest
from sqlalchemy import Engine, text

from nanobim_backend.app.errors import AppError
from nanobim_backend.app.jobs import accept_job, request_job_cancel
from nanobim_backend.app.leases import claim_next, finish
from nanobim_backend.domain.jobs import (
    AlreadyTerminal,
    CancelAlreadyRequested,
    CancelledNow,
    CancelRequested,
    JobSpec,
    JobState,
    RetryClass,
    request_cancel,
)
from nanobim_backend.domain.leases import CancelAtCheckpoint, Lease, LeaseLost
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.jobs_repo import SqlOutboxRepository
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from nanobim_backend.worker.runner import JobContext, JobRunner

SPEC = JobSpec("ifc.import", RetryClass.IDEMPOTENT_READ, 3)
SIDE_EFFECT_SPEC = JobSpec("ifc.import", RetryClass.NEVER, 1, commits_side_effect=True)
TENANT, PROJECT = uuid.uuid4(), uuid.uuid4()


class Allow:
    def still_allowed(self, *args: object) -> bool:
        return True


@pytest.fixture(autouse=True)
def _no_queued_jobs(db_engine: Engine) -> None:
    with db_engine.begin() as conn:
        conn.execute(text("UPDATE jobs SET state = 'CANCELLED' WHERE state = 'QUEUED'"))


def make_job(engine: Engine, spec: JobSpec = SPEC) -> uuid.UUID:
    return accept_job(SqlUnitOfWork(engine), TENANT, PROJECT, uuid.uuid4(), spec, uuid.uuid4())


def cancel(engine: Engine, job_id: uuid.UUID, reason: str = "stop") -> dict[str, Any]:
    return request_job_cancel(SqlUnitOfWork(engine), TENANT, PROJECT, job_id, reason)


def row(engine: Engine, job_id: uuid.UUID) -> dict[str, Any]:
    with engine.connect() as conn:
        return dict(
            conn.execute(text("SELECT * FROM jobs WHERE id = :i"), {"i": job_id}).mappings().one()
        )


def claim(engine: Engine) -> Lease:
    lease = claim_next(SqlUnitOfWork(engine), uuid.uuid4(), 60.0, Allow())
    assert lease is not None
    return lease


def outbox_topics(engine: Engine, job_id: uuid.UUID) -> list[str]:
    with engine.connect() as conn:
        return [
            r[0]
            for r in conn.execute(
                text("SELECT topic FROM outbox WHERE payload->>'jobId' = :j ORDER BY id"),
                {"j": str(job_id)},
            )
        ]


def context(engine: Engine, lease: Lease) -> JobContext:
    return JobContext(lambda: SqlUnitOfWork(engine), lease, 1000.0)


def test_domain_outcomes() -> None:
    assert request_cancel(JobState.QUEUED) == CancelledNow()
    assert request_cancel(JobState.RUNNING) == CancelRequested()
    assert request_cancel(JobState.CANCEL_REQUESTED) == CancelAlreadyRequested()
    for state in (JobState.SUCCEEDED, JobState.PARTIAL, JobState.FAILED, JobState.CANCELLED):
        assert request_cancel(state) == AlreadyTerminal(state)


def test_cancel_queued_is_cancelled_and_bumps_token(db_engine: Engine) -> None:
    job_id = make_job(db_engine)
    before = row(db_engine, job_id)
    public = cancel(db_engine, job_id, "no longer needed")
    assert public["state"] == "CANCELLED"
    after = row(db_engine, job_id)
    assert after["cancel_reason"] == "no longer needed"
    assert after["cancel_requested_at"] is not None
    assert after["fencing_token"] == before["fencing_token"] + 1
    assert outbox_topics(db_engine, job_id) == ["job.accepted", "job.cancelled"]


def test_cancel_running_requests_cancel_without_bumping_token(db_engine: Engine) -> None:
    job_id = make_job(db_engine)
    claim(db_engine)
    before = row(db_engine, job_id)
    assert cancel(db_engine, job_id)["state"] == "CANCEL_REQUESTED"
    after = row(db_engine, job_id)
    assert after["fencing_token"] == before["fencing_token"]
    assert outbox_topics(db_engine, job_id)[-1] == "job.cancel_requested"


def test_repeated_cancel_keeps_first_reason(db_engine: Engine) -> None:
    job_id = make_job(db_engine)
    claim(db_engine)
    cancel(db_engine, job_id, "first")
    first = row(db_engine, job_id)
    assert cancel(db_engine, job_id, "second")["state"] == "CANCEL_REQUESTED"
    again = row(db_engine, job_id)
    assert again["cancel_reason"] == "first"
    assert again["cancel_requested_at"] == first["cancel_requested_at"]
    assert len(outbox_topics(db_engine, job_id)) == 2


def test_cancel_terminal_is_409_with_unchanged_job(db_engine: Engine) -> None:
    job_id = make_job(db_engine)
    cancel(db_engine, job_id)
    before = row(db_engine, job_id)
    with pytest.raises(AppError) as info:
        cancel(db_engine, job_id, "again")
    assert info.value.status == 409 and info.value.code == "JOB_ALREADY_TERMINAL"
    assert info.value.details is not None
    assert info.value.details["job"]["state"] == "CANCELLED"
    assert row(db_engine, job_id) == before


def test_empty_reason_rejected_before_any_write(db_engine: Engine) -> None:
    job_id = make_job(db_engine)
    with pytest.raises(AppError) as info:
        cancel(db_engine, job_id, "")
    assert info.value.code == "VALIDATION_FAILED"
    assert info.value.field_errors[0].path == "/reason"
    assert row(db_engine, job_id)["state"] == "QUEUED"


def test_other_project_or_tenant_is_not_found_and_unchanged(db_engine: Engine) -> None:
    job_id = make_job(db_engine)
    before = row(db_engine, job_id)
    for tenant, project in ((TENANT, uuid.uuid4()), (uuid.uuid4(), PROJECT)):
        with pytest.raises(AppError) as info:
            request_job_cancel(SqlUnitOfWork(db_engine), tenant, project, job_id, "x")
        assert info.value.status == 404
    assert row(db_engine, job_id) == before


def race(engine: Engine, job_id: uuid.UUID) -> tuple[Lease | None, dict[str, Any]]:
    barrier = threading.Barrier(2)
    claimed: list[Lease | None] = []
    results: list[dict[str, Any]] = []

    def do_claim() -> None:
        barrier.wait()
        claimed.append(claim_next(SqlUnitOfWork(engine), uuid.uuid4(), 60.0, Allow()))

    def do_cancel() -> None:
        barrier.wait()
        results.append(cancel(engine, job_id))

    threads = [threading.Thread(target=do_claim), threading.Thread(target=do_cancel)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    return claimed[0], results[0]


def test_cancel_races_claim_never_both(db_engine: Engine) -> None:
    for _ in range(10):
        job_id = make_job(db_engine)
        lease, result = race(db_engine, job_id)
        final = row(db_engine, job_id)
        if lease is not None:
            assert result["state"] == final["state"] == "CANCEL_REQUESTED"
        else:
            assert result["state"] == final["state"] == "CANCELLED"
            assert final["attempt"] == 0
        with db_engine.begin() as conn:
            conn.execute(text("UPDATE jobs SET state = 'CANCELLED' WHERE id = :i"), {"i": job_id})


def test_checkpoint_noop_until_cancel_then_cancels_via_runner(
    db_engine: Engine, settings: Settings
) -> None:
    job_id = make_job(db_engine)
    seen: list[str] = []

    def handler(ctx: JobContext) -> None:
        ctx.checkpoint()
        seen.append("first")
        cancel(db_engine, job_id)
        ctx.checkpoint()
        seen.append("unreachable")

    runner = JobRunner(lambda: SqlUnitOfWork(db_engine), settings, Allow())
    assert runner.run_once({"ifc.import": handler})
    assert seen == ["first"]
    assert row(db_engine, job_id)["state"] == "CANCELLED"


def test_stale_worker_cannot_checkpoint_or_write_cancelled(db_engine: Engine) -> None:
    job_id = make_job(db_engine)
    lease = claim(db_engine)
    cancel(db_engine, job_id)
    with db_engine.begin() as conn:
        conn.execute(
            text("UPDATE jobs SET fencing_token = fencing_token + 1 WHERE id = :i"), {"i": job_id}
        )
    ctx = context(db_engine, lease)
    with pytest.raises(LeaseLost):
        ctx.checkpoint()
    with pytest.raises(LeaseLost):
        ctx.fenced_update(state="CANCELLED")
    assert row(db_engine, job_id)["state"] == "CANCEL_REQUESTED"


def test_commit_step_finishes_and_succeeds_despite_cancel(
    db_engine: Engine, settings: Settings
) -> None:
    job_id = make_job(db_engine)

    def handler(ctx: JobContext) -> None:
        ctx.checkpoint()
        with ctx.committing():
            cancel(db_engine, job_id)
            ctx.checkpoint()  # ignored: a commit is never cut short

    runner = JobRunner(lambda: SqlUnitOfWork(db_engine), settings, Allow())
    assert runner.run_once({"ifc.import": handler})
    assert row(db_engine, job_id)["state"] == "SUCCEEDED"


def test_finished_commit_wins_over_later_cancel(db_engine: Engine, settings: Settings) -> None:
    job_id = make_job(db_engine)

    def handler(ctx: JobContext) -> None:
        with ctx.committing(JobState.PARTIAL):
            pass
        cancel(db_engine, job_id, "too late")
        ctx.checkpoint()  # never cancels after a completed commit

    runner = JobRunner(lambda: SqlUnitOfWork(db_engine), settings, Allow())
    assert runner.run_once({"ifc.import": handler})
    final = row(db_engine, job_id)
    assert final["state"] == "PARTIAL"
    assert final["cancel_reason"] == "too late"
    assert outbox_topics(db_engine, job_id).count("job.partial") == 1


def test_side_effect_commit_then_cancel_ends_succeeded_with_effect_kept(
    db_engine: Engine, settings: Settings
) -> None:
    job_id = make_job(db_engine, SIDE_EFFECT_SPEC)

    def handler(ctx: JobContext) -> None:
        with ctx.committing(), SqlUnitOfWork(db_engine) as uow:
            uow.outbox.insert_outbox(
                uuid.uuid4(), TENANT, PROJECT, "test.effect", {"jobId": str(job_id)}
            )
        cancel(db_engine, job_id, "after commit")
        ctx.checkpoint()

    runner = JobRunner(lambda: SqlUnitOfWork(db_engine), settings, Allow())
    assert runner.run_once({"ifc.import": handler})
    final = row(db_engine, job_id)
    assert final["state"] == "SUCCEEDED"
    assert final["cancel_reason"] == "after commit"
    topics = outbox_topics(db_engine, job_id)
    assert "test.effect" in topics
    assert topics.count("job.succeeded") == 1 and "job.cancelled" not in topics


def test_nested_committing_keeps_outer_protection(db_engine: Engine) -> None:
    job_id = make_job(db_engine)
    lease = claim(db_engine)
    ctx = context(db_engine, lease)
    cancel(db_engine, job_id)
    outer = SqlUnitOfWork(db_engine)
    with ctx.committing(), outer:
        outer.leases.fenced_update(lease, progress=0.5)
        with ctx.committing():
            ctx.checkpoint()
        ctx.checkpoint()  # outer block still active: must not cancel and roll it back
        assert ctx.commit_outcome is None
    assert ctx.commit_outcome is JobState.SUCCEEDED
    final = row(db_engine, job_id)
    assert final["progress"] == 0.5
    assert final["state"] == "CANCEL_REQUESTED"


def test_checkpoint_cancel_writes_one_cancelled_outbox_row(
    db_engine: Engine, settings: Settings
) -> None:
    job_id = make_job(db_engine)

    def handler(ctx: JobContext) -> None:
        cancel(db_engine, job_id)
        ctx.checkpoint()

    runner = JobRunner(lambda: SqlUnitOfWork(db_engine), settings, Allow())
    assert runner.run_once({"ifc.import": handler})
    assert row(db_engine, job_id)["state"] == "CANCELLED"
    assert outbox_topics(db_engine, job_id).count("job.cancelled") == 1


def test_cancel_transition_and_outbox_are_atomic(
    db_engine: Engine, monkeypatch: pytest.MonkeyPatch
) -> None:
    job_id = make_job(db_engine)
    lease = claim(db_engine)
    cancel(db_engine, job_id)

    def fail_outbox(*args: object) -> None:
        raise RuntimeError("forced")

    monkeypatch.setattr(SqlOutboxRepository, "insert_outbox", fail_outbox)
    with pytest.raises(RuntimeError):
        finish(SqlUnitOfWork(db_engine), lease, JobState.CANCELLED, "job.cancelled")
    assert row(db_engine, job_id)["state"] == "CANCEL_REQUESTED"
    assert "job.cancelled" not in outbox_topics(db_engine, job_id)


def test_spec_flag_defaults_false() -> None:
    assert SPEC.commits_side_effect is False
    assert JobSpec("ifc.import", RetryClass.NEVER, 1, commits_side_effect=True).commits_side_effect


def test_cancel_at_checkpoint_is_an_exception_with_job_id(db_engine: Engine) -> None:
    job_id = make_job(db_engine)
    lease = claim(db_engine)
    cancel(db_engine, job_id)
    with pytest.raises(CancelAtCheckpoint) as info:
        context(db_engine, lease).checkpoint()
    assert info.value.job_id == job_id
