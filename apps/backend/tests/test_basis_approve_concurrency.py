"""approveBasis races on real PostgreSQL (PY-9: pg_blocking_pids, no sleeps)."""

from __future__ import annotations

import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.test_authorization import ISSUER, NOW, Keys
from tests.test_basis_approve import Setup, counts, decide, propose, row, setup
from tests.test_connection_test import DEADLINE, lock_timeout_engine, wait_blocked_by


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


def blocked_client(env: dict[str, str], engine: Engine) -> tuple[TestClient, Engine]:
    blocked = lock_timeout_engine(engine)
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(blocked))
    app.state.clock = lambda: NOW
    return TestClient(app), blocked


def ref_id(engine: Engine, src: uuid.UUID) -> uuid.UUID:
    with engine.begin() as conn:
        found: Any = conn.execute(
            text("SELECT id FROM project_references WHERE source_revision_id = :s"), {"s": src}
        ).scalar_one()
    assert isinstance(found, uuid.UUID)
    return found


ARCHIVE = (
    "UPDATE project_references SET state = 'ARCHIVED', archive_reason = 'x', "
    "revision = revision + 1 WHERE id = :r"
)


def test_approve_blocks_on_a_source_then_sees_the_archive(
    env: dict[str, str], db_engine: Engine
) -> None:
    s = setup(db_engine)
    b = _propose(env, db_engine, s)
    rid = ref_id(db_engine, s.src)
    client, blocked = blocked_client(env, db_engine)
    result: list[httpx.Response] = []
    thread = threading.Thread(target=lambda: result.append(decide(client, s, b)))
    with db_engine.connect() as holder:
        holder_pid: int = holder.execute(text("SELECT pg_backend_pid()")).scalar_one()
        holder.execute(
            text("SELECT id FROM project_references WHERE id = :r FOR UPDATE"), {"r": rid}
        )
        try:
            thread.start()
            assert len(wait_blocked_by(db_engine, holder_pid)) == 1
            holder.execute(text(ARCHIVE), {"r": rid})
        finally:
            holder.commit()
    thread.join(DEADLINE)
    assert not thread.is_alive()
    blocked.dispose()
    assert (result[0].status_code, result[0].json()["code"]) == (409, "BASIS_SOURCE_NOT_ACTIVE")
    assert result[0].json()["details"] == {"sourceRevisionIds": [str(s.src)]}
    assert row(db_engine, b["id"]) == ("IN_REVIEW", 1)
    assert counts(db_engine) == (0, 1)


def _propose(env: dict[str, str], engine: Engine, s: Setup) -> dict[str, Any]:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(engine))
    app.state.clock = lambda: NOW
    return propose(TestClient(app), s)


def test_archive_waits_for_an_approve_in_flight(
    env: dict[str, str], db_engine: Engine, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The approve holds the source FOR SHARE until commit, so the archive is serialized after."""
    s = setup(db_engine)
    b = _propose(env, db_engine, s)
    rid = ref_id(db_engine, s.src)
    client, blocked = blocked_client(env, db_engine)
    in_flight, release = threading.Event(), threading.Event()
    from nanobim_backend.infra.basis_repo import SqlBasisRepository

    original = SqlBasisRepository.insert_approval_record

    def paused(self: SqlBasisRepository, record: Any) -> None:
        original(self, record)
        in_flight.set()
        assert release.wait(DEADLINE)

    monkeypatch.setattr(SqlBasisRepository, "insert_approval_record", paused)
    result: list[httpx.Response] = []
    approve = threading.Thread(target=lambda: result.append(decide(client, s, b)))
    approve.start()
    assert in_flight.wait(DEADLINE)
    archived: list[int] = []

    def archive() -> None:
        with blocked.begin() as conn:
            archived.append(conn.execute(text(ARCHIVE), {"r": rid}).rowcount)

    with db_engine.connect() as probe:
        approver_pid: int = probe.execute(
            text(
                "SELECT pid FROM pg_stat_activity WHERE state = 'idle in transaction' "
                "AND pid <> pg_backend_pid() LIMIT 1"
            )
        ).scalar_one()
    archiver = threading.Thread(target=archive)
    archiver.start()
    try:
        assert len(wait_blocked_by(db_engine, approver_pid)) == 1
    finally:
        release.set()
    approve.join(DEADLINE)
    archiver.join(DEADLINE)
    blocked.dispose()
    assert result[0].status_code == 201, result[0].text
    assert archived == [1]
    assert row(db_engine, b["id"]) == ("APPROVED_ACTIVE", 2)


def test_two_approvals_in_one_project_leave_exactly_one_active(
    env: dict[str, str], db_engine: Engine
) -> None:
    s = setup(db_engine)
    b1, b2 = _propose(env, db_engine, s), _propose(env, db_engine, s)
    client, blocked = blocked_client(env, db_engine)
    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(lambda b: decide(client, s, b), [b1, b2]))
    blocked.dispose()
    assert [r.status_code for r in results] == [201, 201], [r.text for r in results]
    states = sorted(row(db_engine, b["id"])[0] for b in (b1, b2))
    assert states == ["APPROVED_ACTIVE", "SUPERSEDED"]
    assert counts(db_engine)[0] == 2


def test_membership_revoke_while_blocked_is_404_and_writes_nothing(
    env: dict[str, str], db_engine: Engine
) -> None:
    s = setup(db_engine)
    b = _propose(env, db_engine, s)
    client, blocked = blocked_client(env, db_engine)
    result: list[httpx.Response] = []
    thread = threading.Thread(target=lambda: result.append(decide(client, s, b)))
    with db_engine.connect() as holder:
        holder_pid: int = holder.execute(text("SELECT pg_backend_pid()")).scalar_one()
        holder.execute(
            text(
                "UPDATE project_memberships SET active = false "
                "WHERE project_id = :p AND user_id = :u"
            ),
            {"p": s.w.project, "u": s.approver},
        )
        try:
            thread.start()
            assert len(wait_blocked_by(db_engine, holder_pid)) == 1
        finally:
            holder.commit()
    thread.join(DEADLINE)
    assert not thread.is_alive()
    blocked.dispose()
    assert (result[0].status_code, result[0].json()["code"]) == (404, "NOT_FOUND")
    assert row(db_engine, b["id"]) == ("IN_REVIEW", 1)
    assert counts(db_engine) == (0, 1)
