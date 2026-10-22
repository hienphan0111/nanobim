"""Job authorization at claim time: capability-aware, closed by default, decided under row locks."""

import time
import uuid
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import Mock

import pytest
from sqlalchemy import Engine, text
from sqlalchemy.exc import OperationalError

from nanobim_backend.app.jobs import accept_job
from nanobim_backend.app.leases import claim_next
from nanobim_backend.app.messages import JOB_AUTHORIZATION_REVOKED
from nanobim_backend.app.ports import MembershipRecord, UnitOfWork
from nanobim_backend.domain.jobs import JobSpec, RetryClass, register_kind
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from nanobim_backend.worker.authorization import CapabilityAuthorization
from tests.test_authorization import member, project, tenant, user

register_kind("source.scan")
register_kind("made.up")


@pytest.fixture(autouse=True)
def _no_queued_jobs(db_engine: Engine) -> None:
    with db_engine.begin() as conn:
        conn.execute(text("UPDATE jobs SET state = 'CANCELLED' WHERE state = 'QUEUED'"))


def make_job(
    engine: Engine, kind: str = "source.scan", role: str | None = "ENGINEER"
) -> tuple[uuid.UUID, uuid.UUID, uuid.UUID, uuid.UUID]:
    """A queued job; returns (job, tenant, project, requester)."""
    tid = tenant(engine)
    pid = project(engine, tid)
    uid, _ = user(engine, tid)
    if role is not None:
        member(engine, tid, pid, uid, role)
    spec = JobSpec(kind, RetryClass.IDEMPOTENT_READ, 3)
    job = accept_job(SqlUnitOfWork(engine), tid, pid, uid, spec, uuid.uuid4())
    return job, tid, pid, uid


def claim(engine: Engine, check: CapabilityAuthorization | None = None) -> object:
    return claim_next(SqlUnitOfWork(engine), uuid.uuid4(), 30.0, check or CapabilityAuthorization())


def job_error_code(engine: Engine, job: uuid.UUID) -> tuple[str, str | None]:
    with engine.connect() as conn:
        row = conn.execute(
            text("SELECT state, error->>'code' FROM jobs WHERE id = :i"), {"i": job}
        ).one()
    return str(row[0]), row[1]


def assert_revoked(engine: Engine, job: uuid.UUID) -> None:
    assert job_error_code(engine, job) == ("FAILED", JOB_AUTHORIZATION_REVOKED)


@pytest.mark.parametrize("role", ["ENGINEER", "REVIEWER", "PROJECT_MANAGER"])
def test_member_write_roles_are_authorized(db_engine: Engine, role: str) -> None:
    job, *_ = make_job(db_engine, role=role)
    assert claim(db_engine) is not None
    assert job_error_code(db_engine, job)[0] == "RUNNING"


def test_viewer_is_denied(db_engine: Engine) -> None:
    job, *_ = make_job(db_engine, role="VIEWER")
    assert claim(db_engine) is None
    assert_revoked(db_engine, job)


def test_empty_roles_are_denied() -> None:
    # The database forbids an empty roles array, so the policy is checked on the record directly.
    uow = Mock()
    uow.scopes.lock_project_membership.return_value = MembershipRecord(
        project_archived=False, roles=frozenset(), active=True
    )
    ids = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    assert CapabilityAuthorization().still_allowed(uow, *ids, "source.scan") is False


def test_non_member_is_denied(db_engine: Engine) -> None:
    job, *_ = make_job(db_engine, role=None)
    assert claim(db_engine) is None
    assert_revoked(db_engine, job)


def test_unknown_job_kind_is_denied(db_engine: Engine) -> None:
    job, *_ = make_job(db_engine, kind="made.up")
    assert claim(db_engine) is None
    assert_revoked(db_engine, job)


def test_removed_membership_is_denied(db_engine: Engine) -> None:
    job, _, _pid, uid = make_job(db_engine)
    with db_engine.begin() as conn:
        conn.execute(
            text("UPDATE project_memberships SET active = false WHERE user_id = :u"), {"u": uid}
        )
    assert claim(db_engine) is None
    assert_revoked(db_engine, job)


def test_archived_project_is_denied(db_engine: Engine) -> None:
    job, _, pid, _ = make_job(db_engine)
    with db_engine.begin() as conn:
        conn.execute(text("UPDATE projects SET archived_at = now() WHERE id = :p"), {"p": pid})
    assert claim(db_engine) is None
    assert_revoked(db_engine, job)


class Racing(CapabilityAuthorization):
    """Decides, then runs ``race`` on another connection while the claim transaction is open."""

    def __init__(self, race: Callable[[], None]) -> None:
        self._race = race
        self.allowed: bool | None = None

    def still_allowed(
        self,
        uow: UnitOfWork,
        tenant_id: uuid.UUID,
        project_id: uuid.UUID,
        actor_id: uuid.UUID,
        job_kind: str,
    ) -> bool:
        self.allowed = super().still_allowed(uow, tenant_id, project_id, actor_id, job_kind)
        self._race()
        return self.allowed


def blocked_write(engine: Engine, statement: str, **params: object) -> Callable[[], None]:
    """A write from a second connection that must wait on the claim's lock and time out."""

    def race() -> None:
        with pytest.raises(OperationalError, match="lock timeout"), engine.begin() as conn:
            conn.execute(text("SET LOCAL lock_timeout = '200ms'"))
            conn.execute(text(statement), params)

    return race


def test_membership_removal_waits_for_the_claim(db_engine: Engine) -> None:
    job, _, _, uid = make_job(db_engine)
    check = Racing(
        blocked_write(
            db_engine, "UPDATE project_memberships SET active = false WHERE user_id = :u", u=uid
        )
    )
    assert claim(db_engine, check) is not None
    assert check.allowed is True
    assert job_error_code(db_engine, job)[0] == "RUNNING"


def test_project_archive_waits_for_the_claim(db_engine: Engine) -> None:
    job, _, pid, _ = make_job(db_engine)
    check = Racing(
        blocked_write(db_engine, "UPDATE projects SET archived_at = now() WHERE id = :p", p=pid)
    )
    assert claim(db_engine, check) is not None
    assert check.allowed is True
    assert job_error_code(db_engine, job)[0] == "RUNNING"


@pytest.mark.parametrize(
    "statement",
    [
        "UPDATE project_memberships SET active = false WHERE user_id = :u",
        "DELETE FROM project_memberships WHERE user_id = :u",
        "UPDATE project_memberships SET roles = ARRAY['VIEWER'] WHERE user_id = :u",
        "UPDATE projects SET archived_at = now() WHERE id = :p",
    ],
    ids=["inactive", "removed", "capability-revoked", "archived"],
)
def test_claim_waiting_for_revocation_rechecks_committed_state(
    db_engine: Engine, statement: str
) -> None:
    job, _, pid, uid = make_job(db_engine)
    with ThreadPoolExecutor(max_workers=1) as pool:
        with db_engine.begin() as blocker:
            blocker.execute(text(statement), {"u": uid, "p": pid})
            pending = pool.submit(claim, db_engine)
            # Observe the actual lock wait before committing, without scheduling sleeps.
            deadline = time.monotonic() + 10
            while not blocker.execute(
                text(
                    "SELECT EXISTS (SELECT 1 FROM pg_stat_activity "
                    "WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid)))"
                )
            ).scalar_one():
                assert not pending.done(), "claim completed before revocation committed"
                assert time.monotonic() < deadline, "claim never waited for revocation"
        assert pending.result(timeout=10) is None
    assert_revoked(db_engine, job)
    with db_engine.connect() as conn:
        assert (
            conn.execute(
                text("SELECT authorization_checked_at FROM jobs WHERE id = :i"), {"i": job}
            ).scalar_one()
            is None
        )
