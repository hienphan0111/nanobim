"""getIssueCounts agrees with the fully paged listIssues on real PostgreSQL."""

from __future__ import annotations

import uuid
from datetime import UTC, date, datetime
from typing import Any

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine, event, text

from nanobim_backend.api.main import create_app
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.contract_harness import assert_route_matches_contract
from tests.test_authorization import ISSUER, NOW, Keys, member, project, tenant, token, user
from tests.test_issues_read import seed, set_timezone, url


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


def counts_url(pid: uuid.UUID) -> str:
    return f"/v2/projects/{pid}/issue-counts"


def setup(engine: Engine, role: str = "REVIEWER") -> tuple[uuid.UUID, uuid.UUID, uuid.UUID, str]:
    t = tenant(engine)
    uid, sub = user(engine, t)
    pid = project(engine, t)
    member(engine, t, pid, uid, role)
    return t, pid, uid, sub


def at(client: TestClient, now: datetime) -> None:
    assert isinstance(client.app, FastAPI)
    # Authentication reads the clock first and must see NOW; later reads see ``now``.
    calls = iter([NOW])
    client.app.state.clock = lambda: next(calls, now)


def paged(client: TestClient, pid: uuid.UUID, sub: str, now: datetime, **params: str) -> int:
    total, cursor = 0, None
    while True:
        at(client, now)
        query = {"limit": "1", **params, **({"cursor": cursor} if cursor else {})}
        resp = client.get(url(pid), params=query, headers=token(sub))
        assert resp.status_code == 200, resp.text
        body = resp.json()
        total += len(body["items"])
        cursor = body["nextCursor"]
        if cursor is None:
            return total


def assert_parity(
    client: TestClient, pid: uuid.UUID, uid: uuid.UUID, sub: str, now: datetime
) -> Any:
    at(client, now)  # the clock is replayed per request: auth sees NOW, the query sees ``now``
    resp = client.get(counts_url(pid), headers=token(sub))
    assert resp.status_code == 200, resp.text
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, "getIssueCounts", resp)
    body = resp.json()

    def listed(**params: str) -> int:
        return paged(client, pid, sub, now, **params)

    not_closed = sum(listed(status=s) for s in ("OPEN", "IN_PROGRESS", "RESOLVED_PENDING_CHECK"))
    assert body["open"] == not_closed
    assert body["assignedToMe"] == sum(
        listed(assigneeId=str(uid), status=s)
        for s in ("OPEN", "IN_PROGRESS", "RESOLVED_PENDING_CHECK")
    )
    assert body["awaitingMyReview"] == listed(awaitingMyReview="true")
    assert body["overdue"] == listed(overdue="true")
    assert body["asOf"] == now.isoformat(timespec="microseconds").replace("+00:00", "Z")
    return body


def seed_mix(engine: Engine, t: uuid.UUID, pid: uuid.UUID, uid: uuid.UUID) -> None:
    other, _ = user(engine, t)
    seed(engine, t, pid, uid, status="OPEN", due_date=date(2026, 10, 1))
    seed(engine, t, pid, uid, status="IN_PROGRESS")
    seed(engine, t, pid, uid, status="CLOSED", due_date=date(2026, 10, 1))
    seed(engine, t, pid, other, status="RESOLVED_PENDING_CHECK")
    seed(engine, t, pid, other, status="RESOLVED_PENDING_CHECK", due_date=date(2026, 10, 2))
    seed(engine, t, pid, uid, status="RESOLVED_PENDING_CHECK")
    seed(engine, t, pid, other, status="OPEN", due_date=date(2026, 12, 1))
    seed(engine, t, pid, other, status="CLOSED")


def test_counts_equal_paged_list(client: TestClient, db_engine: Engine) -> None:
    t, pid, uid, sub = setup(db_engine)
    seed_mix(db_engine, t, pid, uid)
    body = assert_parity(client, pid, uid, sub, NOW)
    assert body["open"] == 6
    assert body["assignedToMe"] == 3
    assert body["awaitingMyReview"] == 2
    assert body["overdue"] == 2


def test_parity_around_local_midnight(client: TestClient, db_engine: Engine) -> None:
    t, pid, uid, sub = setup(db_engine)
    set_timezone(db_engine, pid, "Asia/Ho_Chi_Minh")
    seed(db_engine, t, pid, uid, due_date=date(2026, 10, 21))
    seed(db_engine, t, pid, uid, due_date=date(2026, 10, 20))
    seed(db_engine, t, pid, uid, due_date=date(2026, 10, 22))
    seed(db_engine, t, pid, uid, due_date=date(2026, 10, 1), status="CLOSED")
    evening = datetime(2026, 10, 21, 16, 30, tzinfo=UTC)
    after_midnight = datetime(2026, 10, 21, 17, 30, tzinfo=UTC)
    assert assert_parity(client, pid, uid, sub, evening)["overdue"] == 1
    assert assert_parity(client, pid, uid, sub, after_midnight)["overdue"] == 2


def test_without_issue_verify_awaiting_is_zero(client: TestClient, db_engine: Engine) -> None:
    t, pid, uid, sub = setup(db_engine, "VIEWER")
    seed_mix(db_engine, t, pid, uid)
    resp = client.get(counts_url(pid), headers=token(sub))
    assert resp.status_code == 200
    assert resp.json()["awaitingMyReview"] == 0
    assert resp.json()["open"] == 6


def test_archived_project_and_non_member(client: TestClient, db_engine: Engine) -> None:
    t, pid, _uid, sub = setup(db_engine)
    with db_engine.begin() as conn:
        conn.execute(text("UPDATE projects SET archived_at = now() WHERE id = :p"), {"p": pid})
    assert client.get(counts_url(pid), headers=token(sub)).status_code == 200
    _, outsider = user(db_engine, t)
    denied = client.get(url(pid), headers=token(outsider))
    resp = client.get(counts_url(pid), headers=token(outsider))
    assert resp.status_code == denied.status_code in (403, 404)


def test_one_statement(client: TestClient, db_engine: Engine) -> None:
    t, pid, uid, _ = setup(db_engine)
    seed_mix(db_engine, t, pid, uid)
    statements: list[str] = []

    def record(*args: Any) -> None:
        statements.append(str(args[2]))

    event.listen(db_engine, "before_cursor_execute", record)
    try:
        uow = SqlUnitOfWork(db_engine)
        with uow:
            uow.issues.counts(t, pid, NOW, uid, True)
    finally:
        event.remove(db_engine, "before_cursor_execute", record)
    assert len([s for s in statements if "count(*)" in s]) == 1
    assert len(statements) == 1


STATUSES = ("OPEN", "IN_PROGRESS", "RESOLVED_PENDING_CHECK", "REOPENED", "CLOSED")
KINDS = ("MODEL", "DOCUMENT", "GENERAL")


def test_open_count_equals_open_list_for_each_actor(client: TestClient, db_engine: Engine) -> None:
    t, pid, uid, sub = setup(db_engine)
    other, other_sub = user(db_engine, t)
    member(db_engine, t, pid, other, "VIEWER")
    for status in STATUSES:
        for kind in KINDS:
            for who in (uid, other):
                seed(db_engine, t, pid, who, status=status, source_kind=kind)
    for actor_sub in (sub, other_sub):
        at(client, NOW)
        resp = client.get(counts_url(pid), headers=token(actor_sub))
        assert resp.status_code == 200, resp.text
        assert resp.json()["open"] == paged(client, pid, actor_sub, NOW, open="true") == 24


def test_filters_narrow_every_count(client: TestClient, db_engine: Engine) -> None:
    t, pid, uid, sub = setup(db_engine)
    seed_mix(db_engine, t, pid, uid)
    seed(db_engine, t, pid, uid, status="OPEN", source_kind="MODEL", due_date=date(2026, 10, 1))
    seed(db_engine, t, pid, uid, status="CLOSED", source_kind="MODEL")

    def get(**params: str) -> Any:
        at(client, NOW)
        resp = client.get(counts_url(pid), params=params, headers=token(sub))
        assert resp.status_code == 200, resp.text
        return resp.json()

    model = get(sourceKind="MODEL")
    assert (model["open"], model["assignedToMe"], model["overdue"]) == (1, 1, 1)
    assert get(sourceKind="DOCUMENT")["open"] == 0
    closed = get(open="false")
    assert (closed["open"], closed["assignedToMe"], closed["overdue"]) == (0, 0, 0)
    assert get(open="true")["open"] == 7
    assert get(sourceKind="MODEL", open="true")["open"] == 1
    for params, path in [
        ({"sourceKind": "FOO"}, "/query/sourceKind"),
        ({"open": "maybe"}, "/query/open"),
    ]:
        resp = client.get(counts_url(pid), params=params, headers=token(sub))
        assert resp.status_code == 422
        assert resp.json()["fieldErrors"][0]["path"] == path
