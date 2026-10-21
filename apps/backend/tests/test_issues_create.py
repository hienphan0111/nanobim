"""createIssue on real PostgreSQL."""

from __future__ import annotations

import uuid
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text
from sqlalchemy.exc import OperationalError

from nanobim_backend.api.main import create_app
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.errors import AppError
from nanobim_backend.app.issues import create_issue
from nanobim_backend.domain.capabilities import ISSUE_MANAGE
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.contract_harness import assert_route_matches_contract
from tests.test_authorization import ISSUER, NOW, Keys, member, project, tenant, token, user


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


def conforms(client: TestClient, op: str, resp: httpx.Response) -> None:
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, op, resp)


def setup(
    engine: Engine, role: str = "REVIEWER"
) -> tuple[uuid.UUID, uuid.UUID, uuid.UUID, str, uuid.UUID]:
    """Tenant, project, caller id, caller sub, and an ENGINEER assignee."""
    t = tenant(engine)
    uid, sub = user(engine, t)
    pid = project(engine, t)
    member(engine, t, pid, uid, role)
    assignee, _ = user(engine, t)
    member(engine, t, pid, assignee, "ENGINEER")
    return t, pid, uid, sub, assignee


def body(assignee: uuid.UUID, **extra: Any) -> dict[str, Any]:
    return {
        "title": "Crack",
        "description": "Near column C3",
        "severity": "HIGH",
        "assigneeId": str(assignee),
        "source": {"kind": "GENERAL"},
        **extra,
    }


def post(
    client: TestClient, pid: uuid.UUID, sub: str, payload: Any, key: str | None = None
) -> httpx.Response:
    resp: httpx.Response = client.post(
        f"/v2/projects/{pid}/issues",
        json=payload,
        headers={**token(sub), "Idempotency-Key": key or str(uuid.uuid4())},
    )
    return resp


def count(engine: Engine, sql: str, **params: Any) -> int:
    with engine.begin() as conn:
        return int(conn.execute(text(sql), params).scalar_one())


def totals(engine: Engine, pid: uuid.UUID) -> tuple[int, int, int, int]:
    p = {"p": pid}
    return (
        count(engine, "SELECT count(*) FROM issues WHERE project_id = :p", **p),
        count(engine, "SELECT count(*) FROM events WHERE project_id = :p", **p),
        count(engine, "SELECT count(*) FROM notifications WHERE project_id = :p", **p),
        count(engine, "SELECT count(*) FROM audit_records WHERE project_id = :p", **p),
    )


def test_reviewer_creates_issue_with_events_notification_and_audit(
    client: TestClient, db_engine: Engine
) -> None:
    _, pid, uid, sub, assignee = setup(db_engine)
    resp = post(client, pid, sub, body(assignee, dueDate="2020-01-01"))
    assert resp.status_code == 201, resp.text
    conforms(client, "createIssue", resp)
    assert resp.headers["ETag"]
    issue = resp.json()
    assert issue["status"] == "OPEN" and issue["revision"] == 1
    assert issue["assigneeId"] == str(assignee)
    with db_engine.begin() as conn:
        events = conn.execute(
            text(
                "SELECT event_id, type, aggregate_id, aggregate_revision, payload FROM events "
                "WHERE project_id = :p ORDER BY seq"
            ),
            {"p": pid},
        ).all()
        notes = conn.execute(
            text("SELECT recipient_id, event_id, type, issue_id FROM notifications")
        ).all()
        created_by: Any = conn.execute(
            text("SELECT created_by FROM issues WHERE id = :i"), {"i": issue["id"]}
        ).scalar_one()
    assert created_by == uid
    assert [e.type for e in events] == ["issue.created", "issue.assigned"]
    assert all(str(e.aggregate_id) == issue["id"] and e.aggregate_revision == 1 for e in events)
    assert events[0].payload == {"issueId": issue["id"], "status": "OPEN"}
    assert events[1].payload == {"issueId": issue["id"]}
    assert len(notes) == 1
    assert notes[0].recipient_id == assignee and notes[0].event_id == events[1].event_id
    assert notes[0].type == "issue.assigned" and str(notes[0].issue_id) == issue["id"]
    assert count(db_engine, "SELECT count(*) FROM audit_records WHERE action = 'createIssue'") == 1
    got = client.get(f"/v2/projects/{pid}/issues/{issue['id']}", headers=token(sub))
    assert got.status_code == 200 and got.headers["ETag"] == resp.headers["ETag"]


def test_self_assignment_appends_events_but_no_notification(
    client: TestClient, db_engine: Engine
) -> None:
    _, pid, uid, sub, _ = setup(db_engine)
    resp = post(client, pid, sub, body(uid))
    assert resp.status_code == 201, resp.text
    assert totals(db_engine, pid) == (1, 2, 0, 1)


def test_failure_after_append_event_leaves_nothing(
    client: TestClient, db_engine: Engine, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, pid, _, sub, assignee = setup(db_engine)

    def fail(*_: Any, **__: Any) -> None:
        raise RuntimeError("boom")

    monkeypatch.setattr("nanobim_backend.app.issues.notify", fail)
    failing = TestClient(client.app, raise_server_exceptions=False)
    resp = post(failing, pid, sub, body(assignee))
    assert resp.status_code == 500
    assert totals(db_engine, pid) == (0, 0, 0, 0)


def test_permissions(client: TestClient, db_engine: Engine) -> None:
    t, pid, _, sub, assignee = setup(db_engine, "ENGINEER")
    assert post(client, pid, sub, body(assignee)).status_code == 403
    _, stranger = user(db_engine, t)
    assert post(client, pid, stranger, body(assignee)).status_code == 404
    archived = project(db_engine, t, archived=True)
    uid, sub2 = user(db_engine, t)
    member(db_engine, t, archived, uid, "REVIEWER")
    resp = post(client, archived, sub2, body(assignee))
    assert resp.status_code == 409 and resp.json()["code"] == "PROJECT_ARCHIVED"
    assert totals(db_engine, pid) == (0, 0, 0, 0)


def test_ineligible_assignees_are_422(client: TestClient, db_engine: Engine) -> None:
    t, pid, _, sub, _ = setup(db_engine)
    viewer, _ = user(db_engine, t)
    member(db_engine, t, pid, viewer, "VIEWER")
    inactive_member, _ = user(db_engine, t)
    member(db_engine, t, pid, inactive_member, "ENGINEER", active=False)
    inactive_user, _ = user(db_engine, t, active=False)
    member(db_engine, t, pid, inactive_user, "ENGINEER")
    foreign_tenant = tenant(db_engine)
    foreign, _ = user(db_engine, foreign_tenant)
    non_member, _ = user(db_engine, t)
    for who in (viewer, inactive_member, inactive_user, foreign, non_member, uuid.uuid4()):
        resp = post(client, pid, sub, body(who))
        assert resp.status_code == 422, who
        assert resp.json()["code"] == "VALIDATION_FAILED"
        assert resp.json()["fieldErrors"][0]["path"] == "/body/assigneeId"
    assert totals(db_engine, pid) == (0, 0, 0, 0)


def test_unverifiable_sources_are_422(client: TestClient, db_engine: Engine) -> None:
    _, pid, _, sub, assignee = setup(db_engine)
    for kind in ("MODEL", "DOCUMENT"):
        resp = post(client, pid, sub, body(assignee, source={"kind": kind}))
        assert resp.status_code == 422
        assert resp.json()["code"] == "ISSUE_SOURCE_UNAVAILABLE"
        assert resp.json()["fieldErrors"][0]["path"] == "/body/source/kind"
    for field in ("viewpointId", "findingId"):
        resp = post(client, pid, sub, body(assignee, **{field: str(uuid.uuid4())}))
        assert resp.status_code == 422
        assert resp.json()["fieldErrors"][0]["path"] == f"/body/{field}"
    assert totals(db_engine, pid) == (0, 0, 0, 0)


def test_invalid_body_is_400(client: TestClient, db_engine: Engine) -> None:
    _, pid, _, sub, assignee = setup(db_engine)
    assert post(client, pid, sub, body(assignee, severity="NOPE")).status_code == 400
    assert post(client, pid, sub, {"title": "x"}).status_code == 400


def test_replay_returns_same_body_and_different_body_conflicts(
    client: TestClient, db_engine: Engine
) -> None:
    _, pid, _, sub, assignee = setup(db_engine)
    key = str(uuid.uuid4())
    first = post(client, pid, sub, body(assignee), key)
    again = post(client, pid, sub, body(assignee), key)
    assert first.status_code == again.status_code == 201
    assert again.json() == first.json()
    assert again.headers["ETag"] == first.headers["ETag"]
    assert totals(db_engine, pid) == (1, 2, 1, 1)
    other = post(client, pid, sub, body(assignee, title="Other"), key)
    assert other.status_code == 409 and other.json()["code"] == "IDEMPOTENCY_CONFLICT"
    assert totals(db_engine, pid) == (1, 2, 1, 1)


def _create_with_stale_scope(engine: Engine, scope: ProjectScope, assignee: uuid.UUID) -> AppError:
    uow = SqlUnitOfWork(engine)
    with pytest.raises(AppError) as exc, uow:
        create_issue(uow, scope, body(assignee), uuid.uuid4())
    return exc.value


def test_authorization_is_decided_again_under_the_project_lock(db_engine: Engine) -> None:
    t, pid, uid, _, assignee = setup(db_engine)
    # What the route computed before another transaction changed the caller or the project.
    scope = ProjectScope(t, pid, uid, frozenset({ISSUE_MANAGE}))
    caller = {"p": pid, "u": uid}
    with db_engine.begin() as conn:
        conn.execute(
            text(
                "UPDATE project_memberships SET roles = '{ENGINEER}' "
                "WHERE project_id = :p AND user_id = :u"
            ),
            caller,
        )
    assert _create_with_stale_scope(db_engine, scope, assignee).status == 403
    with db_engine.begin() as conn:
        conn.execute(
            text(
                "UPDATE project_memberships SET roles = '{REVIEWER}', active = false "
                "WHERE project_id = :p AND user_id = :u"
            ),
            caller,
        )
    assert _create_with_stale_scope(db_engine, scope, assignee).status == 404
    with db_engine.begin() as conn:
        conn.execute(
            text(
                "UPDATE project_memberships SET active = true "
                "WHERE project_id = :p AND user_id = :u"
            ),
            caller,
        )
        conn.execute(text("UPDATE projects SET archived_at = now() WHERE id = :p"), {"p": pid})
    assert _create_with_stale_scope(db_engine, scope, assignee).code == "PROJECT_ARCHIVED"
    assert totals(db_engine, pid) == (0, 0, 0, 0)


def test_create_blocks_a_concurrent_archive_until_it_commits(db_engine: Engine) -> None:
    t, pid, uid, _, assignee = setup(db_engine)
    scope = ProjectScope(t, pid, uid, frozenset({ISSUE_MANAGE}))
    with SqlUnitOfWork(db_engine) as uow:
        create_issue(uow, scope, body(assignee), uuid.uuid4())
        with (
            pytest.raises(OperationalError, match="lock timeout"),
            db_engine.begin() as writer,
        ):
            writer.execute(text("SET LOCAL lock_timeout = '200ms'"))
            writer.execute(
                text("UPDATE projects SET archived_at = now() WHERE id = :p"), {"p": pid}
            )
    assert totals(db_engine, pid) == (1, 2, 1, 1)
