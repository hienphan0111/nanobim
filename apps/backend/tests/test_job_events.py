"""job.progressed / job.completed are appended in the transaction that commits the change."""

import uuid
from typing import Any

import pytest
from sqlalchemy import Engine, text

from nanobim_backend.app.contracts import get_registry
from nanobim_backend.app.job_events import append_job_progressed
from nanobim_backend.app.job_results import publish_result, stage_result
from nanobim_backend.app.jobs import accept_job, request_job_cancel
from nanobim_backend.app.lease_sweeper import sweep_expired
from nanobim_backend.app.leases import claim_next, fenced_update, finish, heartbeat
from nanobim_backend.domain.jobs import JobSpec, JobState, RetryClass
from nanobim_backend.domain.leases import Lease, LeaseLost
from nanobim_backend.infra.object_store_memory import InMemoryObjectStore
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork

SPEC = JobSpec("ifc.import", RetryClass.IDEMPOTENT_READ, 3)
NEVER = JobSpec("check.run", RetryClass.NEVER, 1)


class Check:
    def __init__(self, allowed: bool = True) -> None:
        self.allowed = allowed

    def still_allowed(self, *args: object) -> bool:
        return self.allowed


@pytest.fixture(autouse=True)
def _no_queued_jobs(db_engine: Engine) -> None:
    with db_engine.begin() as conn:
        conn.execute(text("UPDATE jobs SET state = 'CANCELLED' WHERE state = 'QUEUED'"))


def uow(engine: Engine) -> SqlUnitOfWork:
    return SqlUnitOfWork(engine)


def accept(engine: Engine, spec: JobSpec = SPEC) -> tuple[uuid.UUID, uuid.UUID, uuid.UUID]:
    tenant, project = uuid.uuid4(), uuid.uuid4()
    job = accept_job(uow(engine), tenant, project, uuid.uuid4(), spec, uuid.uuid4())
    return job, tenant, project


def claim(engine: Engine, allowed: bool = True) -> Lease | None:
    return claim_next(uow(engine), uuid.uuid4(), 60.0, Check(allowed))


def running(engine: Engine, spec: JobSpec = SPEC) -> Lease:
    accept(engine, spec)
    lease = claim(engine)
    assert lease is not None
    return lease


def events(engine: Engine, job_id: uuid.UUID) -> list[dict[str, Any]]:
    with engine.connect() as conn:
        rows = conn.execute(
            text("SELECT * FROM events WHERE aggregate_id = :j ORDER BY seq"), {"j": job_id}
        ).mappings()
        return [dict(r) for r in rows]


def after_claim(engine: Engine, job_id: uuid.UUID) -> list[dict[str, Any]]:
    """Events after the claim's own ``job.progressed`` RUNNING."""
    claimed, *rest = events(engine, job_id)
    assert (claimed["type"], claimed["payload"]["status"]) == ("job.progressed", "RUNNING")
    return rest


def revision(engine: Engine, job_id: uuid.UUID) -> int:
    with engine.connect() as conn:
        return int(
            conn.execute(
                text("SELECT revision FROM jobs WHERE id = :j"), {"j": job_id}
            ).scalar_one()
        )


def check_envelope(engine: Engine, job_id: uuid.UUID) -> None:
    for e in events(engine, job_id):
        wire = {
            "eventId": str(e["event_id"]),
            "type": e["type"],
            "schemaVersion": e["schema_version"],
            "aggregateId": str(e["aggregate_id"]),
            "aggregateRevision": e["aggregate_revision"],
            "projectId": str(e["project_id"]),
            "occurredAt": e["occurred_at"].isoformat().replace("+00:00", "Z"),
            "correlationId": str(e["correlation_id"]),
            "causationId": None,
            "payload": e["payload"],
        }
        assert get_registry().validate("event-envelope", wire) == []
        assert set(e["payload"]) == {"jobId", "status"}
        assert e["causation_id"] is None


def test_claim_appends_progressed_running_with_new_revision(db_engine: Engine) -> None:
    job, _, _ = accept(db_engine)
    lease = claim(db_engine)
    assert lease is not None
    (event,) = events(db_engine, job)
    assert (event["type"], event["payload"]) == (
        "job.progressed",
        {"jobId": str(job), "status": "RUNNING"},
    )
    assert event["aggregate_revision"] == revision(db_engine, job)
    check_envelope(db_engine, job)


def test_progress_update_appends_progressed_with_new_revision(db_engine: Engine) -> None:
    lease = running(db_engine)
    fenced_update(uow(db_engine), lease, progress=0.5)
    (event,) = after_claim(db_engine, lease.job_id)
    assert event["type"] == "job.progressed"
    assert event["aggregate_revision"] == revision(db_engine, lease.job_id)
    assert event["payload"] == {"jobId": str(lease.job_id), "status": "RUNNING"}
    assert event["correlation_id"] == lease.correlation_id
    assert event["project_id"] == lease.project_id
    check_envelope(db_engine, lease.job_id)


def test_heartbeat_and_unchanged_progress_emit_nothing(db_engine: Engine) -> None:
    lease = running(db_engine)
    heartbeat(uow(db_engine), lease)
    fenced_update(uow(db_engine), lease, progress=0)  # already 0: no revision bump
    assert after_claim(db_engine, lease.job_id) == []


def test_publish_result_appends_completed(db_engine: Engine) -> None:
    for final in (JobState.SUCCEEDED, JobState.PARTIAL):
        lease = running(db_engine)
        store = InMemoryObjectStore()
        staged = stage_result(store, lease, "r.bin", b"x")
        publish_result(uow(db_engine), Check(), lease, staged, final)
        (event,) = after_claim(db_engine, lease.job_id)
        assert event["type"] == "job.completed"
        assert event["payload"] == {"jobId": str(lease.job_id), "status": final.value}
        assert event["aggregate_revision"] == revision(db_engine, lease.job_id)
        check_envelope(db_engine, lease.job_id)


def test_publish_with_revoked_authorization_appends_failed(db_engine: Engine) -> None:
    lease = running(db_engine)
    staged = stage_result(InMemoryObjectStore(), lease, "r.bin", b"x")
    publish_result(uow(db_engine), Check(False), lease, staged, JobState.SUCCEEDED)
    (event,) = after_claim(db_engine, lease.job_id)
    assert (event["type"], event["payload"]["status"]) == ("job.completed", "FAILED")
    assert event["aggregate_revision"] == revision(db_engine, lease.job_id)


def test_handler_failure_appends_failed(db_engine: Engine) -> None:
    lease = running(db_engine)
    finish(uow(db_engine), lease, JobState.FAILED, "job.failed")
    (event,) = after_claim(db_engine, lease.job_id)
    assert (event["type"], event["payload"]["status"]) == ("job.completed", "FAILED")
    assert event["aggregate_revision"] == revision(db_engine, lease.job_id)
    check_envelope(db_engine, lease.job_id)


def test_authorization_revoked_at_claim_appends_failed(db_engine: Engine) -> None:
    job, _, _ = accept(db_engine)
    assert claim(db_engine, allowed=False) is None
    (event,) = events(db_engine, job)
    assert (event["type"], event["payload"]["status"]) == ("job.completed", "FAILED")
    assert event["aggregate_revision"] == revision(db_engine, job)
    check_envelope(db_engine, job)


def expire(engine: Engine, job_id: uuid.UUID) -> None:
    with engine.begin() as conn:
        conn.execute(
            text("UPDATE jobs SET lease_until = clock_timestamp() - interval '1 s' WHERE id = :i"),
            {"i": job_id},
        )


def test_sweeper_exhausted_appends_failed(db_engine: Engine) -> None:
    lease = running(db_engine, NEVER)
    expire(db_engine, lease.job_id)
    sweep_expired(uow(db_engine), 100)
    (event,) = after_claim(db_engine, lease.job_id)
    assert (event["type"], event["payload"]["status"]) == ("job.completed", "FAILED")
    assert event["aggregate_revision"] == revision(db_engine, lease.job_id)


def test_sweeper_cancel_appends_cancelled(db_engine: Engine) -> None:
    lease = running(db_engine)
    job_id = lease.job_id
    request_job_cancel(uow(db_engine), lease.tenant_id, lease.project_id, job_id, "stop")
    expire(db_engine, job_id)
    sweep_expired(uow(db_engine), 100)
    last = events(db_engine, job_id)[-1]
    assert (last["type"], last["payload"]["status"]) == ("job.completed", "CANCELLED")
    assert last["aggregate_revision"] == revision(db_engine, job_id)


def test_sweeper_requeue_emits_nothing(db_engine: Engine) -> None:
    lease = running(db_engine)
    expire(db_engine, lease.job_id)
    sweep_expired(uow(db_engine), 100)
    assert after_claim(db_engine, lease.job_id) == []


def test_cancel_queued_appends_cancelled(db_engine: Engine) -> None:
    job, tenant, project = accept(db_engine)
    request_job_cancel(uow(db_engine), tenant, project, job, "stop")
    (event,) = events(db_engine, job)
    assert (event["type"], event["payload"]["status"]) == ("job.completed", "CANCELLED")
    assert event["aggregate_revision"] == revision(db_engine, job)
    check_envelope(db_engine, job)


def test_cancel_running_appends_progressed_cancel_requested(db_engine: Engine) -> None:
    lease = running(db_engine)
    request_job_cancel(uow(db_engine), lease.tenant_id, lease.project_id, lease.job_id, "stop")
    (event,) = after_claim(db_engine, lease.job_id)
    assert (event["type"], event["payload"]["status"]) == ("job.progressed", "CANCEL_REQUESTED")
    assert event["aggregate_revision"] == revision(db_engine, lease.job_id)


def test_full_lifecycle_revisions_strictly_increase(db_engine: Engine) -> None:
    job, _, _ = accept(db_engine)
    seen = [revision(db_engine, job)]
    lease = claim(db_engine)
    assert lease is not None
    seen.append(revision(db_engine, job))
    fenced_update(uow(db_engine), lease, progress=0.25)
    seen.append(revision(db_engine, job))
    fenced_update(uow(db_engine), lease, progress=0.75)
    seen.append(revision(db_engine, job))
    staged = stage_result(InMemoryObjectStore(), lease, "r.bin", b"x")
    publish_result(uow(db_engine), Check(), lease, staged, JobState.SUCCEEDED)
    seen.append(revision(db_engine, job))
    got = events(db_engine, job)
    assert [(e["type"], e["payload"]["status"]) for e in got] == [
        ("job.progressed", "RUNNING"),
        ("job.progressed", "RUNNING"),
        ("job.progressed", "RUNNING"),
        ("job.completed", "SUCCEEDED"),
    ]
    revs = [e["aggregate_revision"] for e in got]
    assert revs == sorted(set(revs)) and revs == seen[1:]
    check_envelope(db_engine, job)


def test_stale_fencing_token_raises_and_leaves_no_event(db_engine: Engine) -> None:
    lease = running(db_engine)
    stale = Lease(**{**lease.__dict__, "fencing_token": lease.fencing_token - 1})
    with pytest.raises(LeaseLost):
        fenced_update(uow(db_engine), stale, progress=0.5)
    with pytest.raises(LeaseLost):
        finish(uow(db_engine), stale, JobState.FAILED, "job.failed")
    assert after_claim(db_engine, lease.job_id) == []


def test_rollback_leaves_no_event(db_engine: Engine) -> None:
    lease = running(db_engine)
    with pytest.raises(RuntimeError), uow(db_engine) as u:
        u.leases.fenced_update(lease, progress=0.5)
        append_job_progressed(
            u,
            {
                "id": lease.job_id,
                "tenant_id": lease.tenant_id,
                "project_id": lease.project_id,
                "correlation_id": lease.correlation_id,
                "revision": 99,
                "state": "RUNNING",
            },
        )
        raise RuntimeError("boom")
    assert after_claim(db_engine, lease.job_id) == []
