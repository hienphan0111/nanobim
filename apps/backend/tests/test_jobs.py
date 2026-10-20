import uuid
from typing import Any

import pytest
from sqlalchemy import Engine, text
from sqlalchemy.exc import IntegrityError

from nanobim_backend.api.contracts import get_registry
from nanobim_backend.app.jobs import accept_job, to_public_job
from nanobim_backend.domain.jobs import JobSpec, JobState, RetryClass, is_terminal
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork

SPEC = JobSpec("ifc.import", RetryClass.IDEMPOTENT_READ, 3)
LEASE_KEYS = {"leaseOwner", "leaseUntil", "fencingToken", "attempt", "heartbeatAt", "retryClass"}


def ids() -> tuple[uuid.UUID, uuid.UUID, uuid.UUID, uuid.UUID]:
    return uuid.uuid4(), uuid.uuid4(), uuid.uuid4(), uuid.uuid4()


def test_enums_match_contracts() -> None:
    assert {s.value for s in JobState} == {
        "QUEUED", "RUNNING", "SUCCEEDED", "PARTIAL", "FAILED", "CANCEL_REQUESTED", "CANCELLED"
    }  # fmt: skip
    assert {s for s in JobState if is_terminal(s)} == {
        JobState.SUCCEEDED, JobState.PARTIAL, JobState.FAILED, JobState.CANCELLED
    }  # fmt: skip
    assert {r.value for r in RetryClass} == {"IDEMPOTENT_READ", "RECONCILE_REQUIRED", "NEVER"}


@pytest.mark.parametrize("rc", [RetryClass.NEVER, RetryClass.RECONCILE_REQUIRED])
def test_non_idempotent_spec_needs_single_attempt(rc: RetryClass) -> None:
    with pytest.raises(ValueError):
        JobSpec("ifc.import", rc, 3)
    assert JobSpec("ifc.import", rc, 1).max_attempts == 1


@pytest.mark.parametrize("n", [0, 11])
def test_spec_attempt_bounds(n: int) -> None:
    with pytest.raises(ValueError):
        JobSpec("ifc.import", RetryClass.IDEMPOTENT_READ, n)


def test_spec_rejects_unregistered_kind() -> None:
    with pytest.raises(ValueError):
        JobSpec("nope", RetryClass.NEVER, 1)


def test_accept_job_is_visible_to_new_connection(db_engine: Engine) -> None:
    tenant, project, actor, corr = ids()
    job_id = accept_job(SqlUnitOfWork(db_engine), tenant, project, actor, SPEC, corr)
    with db_engine.connect() as conn:
        job = conn.execute(text("SELECT * FROM jobs WHERE id = :i"), {"i": job_id}).mappings().one()
        outbox = conn.execute(
            text("SELECT * FROM outbox WHERE payload->>'jobId' = :i"), {"i": str(job_id)}
        ).mappings().one()  # fmt: skip
    assert (job["state"], job["attempt"], job["fencing_token"]) == ("QUEUED", 0, 0)
    assert job["requested_by"] == actor and job["authorization_checked_at"] is None
    assert job["lease_owner"] is None and job["correlation_id"] == corr
    assert outbox["topic"] == "job.accepted" and outbox["dispatched_at"] is None
    assert outbox["tenant_id"] == tenant


def test_outbox_failure_leaves_no_orphan_job(db_engine: Engine) -> None:
    tenant, project, actor, corr = ids()
    seen: list[uuid.UUID] = []

    class FailingOutboxUow(SqlUnitOfWork):
        @property
        def jobs(self) -> Any:
            real = super().jobs

            class Spy:
                def insert_job(self, job_id: uuid.UUID, *args: Any) -> None:
                    seen.append(job_id)
                    real.insert_job(job_id, *args)

            return Spy()

        @property
        def outbox(self) -> Any:
            class Boom:
                def insert_outbox(self, *_: Any, **__: Any) -> None:
                    raise RuntimeError("outbox down")

            return Boom()

    with pytest.raises(RuntimeError):
        accept_job(FailingOutboxUow(db_engine), tenant, project, actor, SPEC, corr)
    with db_engine.connect() as conn:
        count: int = conn.execute(
            text("SELECT count(*) FROM jobs WHERE id = :i"), {"i": seen[0]}
        ).scalar_one()
    assert len(seen) == 1 and count == 0


def test_db_checks_reject_bad_rows(db_engine: Engine) -> None:
    tenant, project, actor, corr = ids()
    base = {"i": uuid.uuid4(), "t": tenant, "p": project, "a": actor, "c": corr}
    sql = text(
        "INSERT INTO jobs (id, tenant_id, project_id, requested_by, kind, state, progress,"
        " correlation_id, retry_class, max_attempts)"
        " VALUES (:i, :t, :p, :a, 'ifc.import', :s, :pr, :c, :rc, :m)"
    )
    good = {"s": "QUEUED", "pr": 0, "rc": "IDEMPOTENT_READ", "m": 1}
    for bad in (
        {"s": "BOGUS"}, {"pr": 1.5}, {"rc": "NEVER", "m": 3}, {"rc": "WHATEVER"}, {"m": 11}
    ):  # fmt: skip
        with pytest.raises(IntegrityError), db_engine.begin() as conn:
            conn.execute(sql, {**base, **good, **bad})


def test_public_job_validates_and_hides_lease_fields(db_engine: Engine) -> None:
    tenant, project, actor, corr = ids()
    job_id = accept_job(SqlUnitOfWork(db_engine), tenant, project, actor, SPEC, corr)
    with SqlUnitOfWork(db_engine) as uow:
        row = uow.jobs.get_job(tenant, project, job_id)
    assert row is not None
    public = to_public_job(row)
    assert get_registry().validate("job", public) == []
    assert set(public) == {"jobId", "state", "progress", "correlationId"}
    assert not LEASE_KEYS & set(public)
    full = to_public_job(
        {**row, "result_ref": "s3://x", "error": {
            "code": "X", "message": "m", "correlationId": str(corr), "retryable": False}}
    )  # fmt: skip
    assert get_registry().validate("job", full) == []
    assert set(full) == {"jobId", "state", "progress", "correlationId", "resultRef", "error"}


def test_get_job_does_not_read_across_tenant_or_project(db_engine: Engine) -> None:
    tenant, project, actor, corr = ids()
    job_id = accept_job(SqlUnitOfWork(db_engine), tenant, project, actor, SPEC, corr)
    with SqlUnitOfWork(db_engine) as uow:
        assert uow.jobs.get_job(uuid.uuid4(), project, job_id) is None
        assert uow.jobs.get_job(tenant, uuid.uuid4(), job_id) is None
        assert uow.jobs.get_job(tenant, project, job_id) is not None


def test_nested_unit_of_work_is_an_error(db_engine: Engine) -> None:
    with SqlUnitOfWork(db_engine) as uow, pytest.raises(RuntimeError), uow:
        pass
