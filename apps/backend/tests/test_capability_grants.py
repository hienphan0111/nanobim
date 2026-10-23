"""Project capability grants (technical.approve) on real PostgreSQL."""

from __future__ import annotations

import threading
import time
import uuid
from collections.abc import Callable, Sequence

import pytest
from sqlalchemy import Engine, text
from sqlalchemy.exc import IntegrityError

from nanobim_backend.app.auth import Principal
from nanobim_backend.app.authorization import ProjectScope, authorize_project
from nanobim_backend.app.errors import AppError
from nanobim_backend.app.issues import _lock_caller
from nanobim_backend.app.members import manage_members
from nanobim_backend.domain.capabilities import (
    PROJECT_MANAGE,
    TECHNICAL_APPROVE,
    effective_capabilities,
)
from nanobim_backend.domain.etag import make_etag
from nanobim_backend.infra import grants
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.test_authorization import ISSUER, NOW, member, project, tenant, user

GRANT_SQL = (
    "INSERT INTO project_capability_grants (tenant_id, project_id, user_id, capability) "
    "VALUES (:t, :p, :u, :c)"
)


def _grant(
    engine: Engine, t: uuid.UUID, p: uuid.UUID, u: uuid.UUID, cap: str = "technical.approve"
) -> None:
    with engine.begin() as conn:
        conn.execute(text(GRANT_SQL), {"t": t, "p": p, "u": u, "c": cap})


def _rows(engine: Engine, table: str = "project_capability_grants") -> int:
    with engine.connect() as conn:
        return int(conn.execute(text(f"SELECT count(*) FROM {table}")).scalar_one())


def _world(engine: Engine, role: str = "VIEWER") -> tuple[uuid.UUID, uuid.UUID, uuid.UUID, str]:
    t = tenant(engine)
    uid, sub = user(engine, t)
    pid = project(engine, t)
    member(engine, t, pid, uid, role)
    return t, pid, uid, sub


def _membership(engine: Engine, t: uuid.UUID, p: uuid.UUID, u: uuid.UUID):  # type: ignore[no-untyped-def]
    with SqlUnitOfWork(engine) as uow:
        return uow.scopes.project_membership(t, p, u)


def test_effective_capabilities_adds_only_grantable() -> None:
    assert TECHNICAL_APPROVE in effective_capabilities(["VIEWER"], ["technical.approve"])
    got = effective_capabilities(["VIEWER"], ["model.approve", "bogus", "project.manage"])
    assert got == effective_capabilities(["VIEWER"], [])
    assert PROJECT_MANAGE not in effective_capabilities(["VIEWER"], ["technical.approve"])


def test_viewer_with_grant_resolves_and_lock_caller_returns_it(db_engine: Engine) -> None:
    t, pid, uid, sub = _world(db_engine)
    _grant(db_engine, t, pid, uid)
    uow = SqlUnitOfWork(db_engine)
    scope = authorize_project(uow, Principal(ISSUER, sub, None, NOW), pid, TECHNICAL_APPROVE)
    assert TECHNICAL_APPROVE in scope.capabilities
    with SqlUnitOfWork(db_engine) as locked:
        assert TECHNICAL_APPROVE in _lock_caller(locked, scope)


def test_manager_and_admin_do_not_hold_it_without_grant(db_engine: Engine) -> None:
    t, pid, uid, sub = _world(db_engine, "PROJECT_MANAGER")
    uow = SqlUnitOfWork(db_engine)
    with pytest.raises(AppError) as exc:
        authorize_project(uow, Principal(ISSUER, sub, None, NOW), pid, TECHNICAL_APPROVE)
    assert exc.value.status == 403
    scope = ProjectScope(t, pid, uid, frozenset())
    with SqlUnitOfWork(db_engine) as locked:
        assert TECHNICAL_APPROVE not in _lock_caller(locked, scope)


def test_inactive_membership_grant_grants_nothing(db_engine: Engine) -> None:
    t, pid, uid, sub = _world(db_engine)
    _grant(db_engine, t, pid, uid)
    with db_engine.begin() as conn:
        conn.execute(text("UPDATE project_memberships SET active = false"))
    with pytest.raises(AppError) as exc:
        authorize_project(
            SqlUnitOfWork(db_engine), Principal(ISSUER, sub, None, NOW), pid, TECHNICAL_APPROVE
        )
    assert exc.value.status == 404


def test_deactivating_through_manage_members_deletes_grants(db_engine: Engine) -> None:
    t, pid, uid, _ = _world(db_engine, "PROJECT_MANAGER")
    other, _ = user(db_engine, t)
    member(db_engine, t, pid, other, "VIEWER")
    _grant(db_engine, t, pid, other)
    scope = ProjectScope(t, pid, uid, frozenset({PROJECT_MANAGE}))
    uow = SqlUnitOfWork(db_engine)
    change = [{"action": "REMOVE", "userId": str(other), "reason": "r"}]
    with uow:
        manage_members(uow, scope, make_etag("project-members", str(pid), 1), change, uuid.uuid4())
    assert _rows(db_engine) == 0


def test_grant_requires_membership_in_same_tenant(db_engine: Engine) -> None:
    t, pid, _, _ = _world(db_engine)
    stranger, _ = user(db_engine, t)
    with pytest.raises(IntegrityError):
        _grant(db_engine, t, pid, stranger)
    t2 = tenant(db_engine)
    u2, _ = user(db_engine, t2)
    with pytest.raises(IntegrityError):
        _grant(db_engine, t2, pid, u2)


def test_unknown_capability_rejected_by_check_and_ignored_in_domain(db_engine: Engine) -> None:
    t, pid, uid, _ = _world(db_engine)
    with pytest.raises(IntegrityError):
        _grant(db_engine, t, pid, uid, "model.approve")
    assert effective_capabilities(["VIEWER"], ["model.approve"]) == effective_capabilities(
        ["VIEWER"], []
    )


@pytest.fixture
def cli(db_url: str, monkeypatch: pytest.MonkeyPatch) -> Callable[[Sequence[str]], int]:
    monkeypatch.setenv("NANOBIM_DATABASE_URL", db_url)
    for key, value in {
        "NANOBIM_OBJECT_STORE_ENDPOINT": "http://rustfs:9000",
        "NANOBIM_OBJECT_STORE_BUCKET": "b",
        "NANOBIM_OIDC_ISSUER": ISSUER,
        "NANOBIM_OIDC_AUDIENCE": "a",
        "NANOBIM_CURSOR_SECRET": "x" * 32,
    }.items():
        monkeypatch.setenv(key, value)
    return grants.main


def _args(db_engine: Engine, t: uuid.UUID, pid: uuid.UUID, sub: str, **over: str) -> list[str]:
    with db_engine.connect() as conn:
        issuer: str = conn.execute(
            text("SELECT oidc_issuer FROM tenants WHERE id = :t"), {"t": t}
        ).scalar_one()
        code: str = conn.execute(
            text("SELECT code FROM projects WHERE id = :p"), {"p": pid}
        ).scalar_one()
    values = {
        "--issuer": issuer,
        "--project-code": code,
        "--user-subject": sub,
        "--capability": "technical.approve",
        **over,
    }
    return [x for kv in values.items() for x in kv]


def test_cli_grant_and_revoke_are_idempotent_with_one_audit_row_each(
    db_engine: Engine,
    cli: Callable[[Sequence[str]], int],
) -> None:
    t, pid, uid, sub = _world(db_engine)
    args = _args(db_engine, t, pid, sub)
    assert cli(["grant", *args]) == 0
    assert cli(["grant", *args]) == 0
    assert _rows(db_engine) == 1
    assert _rows(db_engine, "audit_records") == 1
    with db_engine.connect() as conn:
        row = conn.execute(text("SELECT action, actor_id, entity_id FROM audit_records")).one()
    assert (row.action, row.actor_id, row.entity_id) == ("capability.granted", uid, pid)
    assert cli(["revoke", *args]) == 0
    assert cli(["revoke", *args]) == 0
    assert _rows(db_engine) == 0
    assert _rows(db_engine, "audit_records") == 2


def test_cli_failures_have_exit_codes_and_no_writes(
    db_engine: Engine, cli: Callable[[Sequence[str]], int]
) -> None:
    t, pid, _uid, sub = _world(db_engine)
    _loner, loner_sub = user(db_engine, t)
    inactive, inactive_sub = user(db_engine, t)
    member(db_engine, t, pid, inactive, "VIEWER", active=False)
    ok = _args(db_engine, t, pid, sub)
    assert cli(["grant"]) == 2
    assert cli(["bogus", *ok]) == 2
    assert cli(["grant", *ok[:-2]]) == 2
    assert cli(["grant", *_args(db_engine, t, pid, sub, **{"--capability": "model.approve"})]) == 2
    assert cli(["grant", *_args(db_engine, t, pid, sub, **{"--issuer": "https://nope"})]) == 3
    assert cli(["grant", *_args(db_engine, t, pid, sub, **{"--project-code": "nope"})]) == 3
    assert cli(["grant", *_args(db_engine, t, pid, "nobody")]) == 3
    assert cli(["grant", *_args(db_engine, t, pid, loner_sub)]) == 3
    assert cli(["grant", *_args(db_engine, t, pid, inactive_sub)]) == 3
    assert _rows(db_engine) == 0
    assert _rows(db_engine, "audit_records") == 0


def test_concurrent_change_grant_and_manage_members_do_not_deadlock(
    db_engine: Engine, db_url: str
) -> None:
    t, pid, uid, _ = _world(db_engine, "PROJECT_MANAGER")
    other, other_sub = user(db_engine, t)
    member(db_engine, t, pid, other, "VIEWER")
    _grant(db_engine, t, pid, other)
    with db_engine.connect() as conn:
        issuer: str = conn.execute(
            text("SELECT oidc_issuer FROM tenants WHERE id = :t"), {"t": t}
        ).scalar_one()
        code: str = conn.execute(
            text("SELECT code FROM projects WHERE id = :p"), {"p": pid}
        ).scalar_one()
    scope = ProjectScope(t, pid, uid, frozenset({PROJECT_MANAGE}))
    change = [{"action": "REMOVE", "userId": str(other), "reason": "r"}]
    outcome: list[BaseException | None] = []

    def run_cli() -> None:
        try:
            grants.change_grant(db_url, "grant", issuer, code, other_sub, "technical.approve")
            outcome.append(None)
        except BaseException as exc:
            outcome.append(exc)

    uow = SqlUnitOfWork(db_engine)
    with uow:
        # manageMembers holds the project FOR UPDATE; the CLI must queue behind it right there,
        # before touching the membership, otherwise the two lock in opposite orders.
        assert uow.members.lock_project(t, pid) is not None
        worker = threading.Thread(target=run_cli)
        worker.start()
        deadline = time.monotonic() + 10
        blocked = 0
        while not blocked and time.monotonic() < deadline:
            with db_engine.connect() as conn:
                blocked = conn.execute(
                    text(
                        "SELECT count(*) FROM pg_stat_activity "
                        "WHERE cardinality(pg_blocking_pids(pid)) > 0"
                    )
                ).scalar_one()
            time.sleep(0.01)
        assert blocked, "CLI never queued behind the project lock"
        manage_members(uow, scope, make_etag("project-members", str(pid), 1), change, uuid.uuid4())
    worker.join(timeout=10)
    assert not worker.is_alive()
    assert len(outcome) == 1
    assert isinstance(outcome[0], grants.NotFoundError)
    assert _rows(db_engine) == 0
