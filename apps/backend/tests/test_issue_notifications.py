"""Issue notifications (submitted, closed, reopened, commented) on real PostgreSQL."""

from __future__ import annotations

import uuid
from typing import Any

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.app.notifications import notify
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.contract_harness import assert_route_matches_contract
from tests.test_authorization import ISSUER, NOW, Keys, member, project, token, user
from tests.test_issues_comment import comment
from tests.test_issues_transition import World


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


def inbox(w: World, user_id: uuid.UUID, type_: str | None = None) -> list[Any]:
    with w.engine.begin() as conn:
        rows = conn.execute(
            text(
                "SELECT type, issue_code, issue_title, event_id FROM notifications "
                "WHERE recipient_id = :u AND issue_id = :i ORDER BY created_at, id"
            ),
            {"u": user_id, "i": w.issue},
        )
        return [r for r in rows if type_ is None or r.type == type_]


def to_pending(w: World) -> None:
    assert w.act(w.reviewer_sub, "TRIAGE").status_code == 200
    assert w.act(w.assignee_sub, "START").status_code == 200
    resp = w.act(w.assignee_sub, "SUBMIT", evidenceRevisionIds=[w.revision()])
    assert resp.status_code == 200, resp.text


def second_reviewer(w: World) -> tuple[uuid.UUID, str]:
    return w._member("REVIEWER")


def test_assigned_carries_code_and_title(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    (n,) = inbox(w, w.assignee, "issue.assigned")
    assert n.issue_code == "ISS-1"
    assert n.issue_title


def test_submit_notifies_reviewers_not_actor_or_assignee(
    client: TestClient, db_engine: Engine
) -> None:
    w = World(client, db_engine)
    other, _ = second_reviewer(w)
    to_pending(w)
    for reviewer in (w.reviewer, other):
        (n,) = inbox(w, reviewer, "issue.submitted")
        assert n.issue_code == "ISS-1"
    assert inbox(w, w.assignee, "issue.submitted") == []
    assert inbox(w, w.spare, "issue.submitted") == []


def test_submit_by_reviewer_assignee_notifies_only_the_other_reviewer(
    client: TestClient, db_engine: Engine
) -> None:
    w = World(client, db_engine)
    other, _ = second_reviewer(w)
    with w.engine.begin() as conn:
        conn.execute(
            text("UPDATE issues SET assignee_id = :u WHERE id = :i"),
            {"u": w.reviewer, "i": w.issue},
        )
    w.etag = w.get_etag()
    assert w.act(w.reviewer_sub, "TRIAGE").status_code == 200
    assert w.act(w.reviewer_sub, "START").status_code == 200
    resp = w.act(w.reviewer_sub, "SUBMIT", evidenceRevisionIds=[w.revision()])
    assert resp.status_code == 200, resp.text
    assert len(inbox(w, other, "issue.submitted")) == 1
    assert inbox(w, w.reviewer, "issue.submitted") == []


def test_close_and_reopen_notify_assignee_and_creator(
    client: TestClient, db_engine: Engine
) -> None:
    w = World(client, db_engine)
    closer, closer_sub = second_reviewer(w)
    to_pending(w)
    resp = w.act(closer_sub, "VERIFY_CLOSE", evidenceRevisionIds=[w.revision()])
    assert resp.status_code == 200, resp.text
    for who in (w.assignee, w.reviewer):  # reviewer created the issue
        (n,) = inbox(w, who, "issue.closed")
        assert n.issue_code == "ISS-1"
    assert inbox(w, closer, "issue.closed") == []
    assert w.act(closer_sub, "REOPEN").status_code == 200
    assert len(inbox(w, w.assignee, "issue.reopened")) == 1
    assert len(inbox(w, w.reviewer, "issue.reopened")) == 1
    assert inbox(w, closer, "issue.reopened") == []


def test_actor_is_creator_gets_nothing_assignee_notified(
    client: TestClient, db_engine: Engine
) -> None:
    w = World(client, db_engine)
    to_pending(w)
    assert (
        w.act(w.reviewer_sub, "VERIFY_CLOSE", evidenceRevisionIds=[w.revision()]).status_code == 200
    )
    assert inbox(w, w.reviewer, "issue.closed") == []
    assert len(inbox(w, w.assignee, "issue.closed")) == 1


def test_assignee_is_creator_gets_one_row(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    with w.engine.begin() as conn:
        conn.execute(
            text("UPDATE issues SET created_by = assignee_id WHERE id = :i"), {"i": w.issue}
        )
    to_pending(w)
    assert (
        w.act(w.reviewer_sub, "VERIFY_CLOSE", evidenceRevisionIds=[w.revision()]).status_code == 200
    )
    assert len(inbox(w, w.assignee, "issue.closed")) == 1


def test_close_without_creator_notifies_only_assignee(
    client: TestClient, db_engine: Engine
) -> None:
    w = World(client, db_engine)
    with w.engine.begin() as conn:
        conn.execute(text("UPDATE issues SET created_by = NULL WHERE id = :i"), {"i": w.issue})
    to_pending(w)
    assert (
        w.act(w.reviewer_sub, "VERIFY_CLOSE", evidenceRevisionIds=[w.revision()]).status_code == 200
    )
    assert len(inbox(w, w.assignee, "issue.closed")) == 1
    assert inbox(w, w.reviewer, "issue.closed") == []


def test_comment_notifies_assignee_and_creator_not_author(
    client: TestClient, db_engine: Engine
) -> None:
    w = World(client, db_engine)
    resp = comment(w, w.spare_sub)
    assert resp.status_code == 201, resp.text
    for who in (w.assignee, w.reviewer):
        (n,) = inbox(w, who, "issue.commented")
        assert n.issue_code == "ISS-1"
    assert inbox(w, w.spare, "issue.commented") == []
    assert comment(w, w.assignee_sub).status_code == 201
    assert len(inbox(w, w.reviewer, "issue.commented")) == 2
    assert len(inbox(w, w.assignee, "issue.commented")) == 1


def test_removed_assignee_is_not_notified(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    with w.engine.begin() as conn:
        conn.execute(
            text("UPDATE project_memberships SET active = false WHERE user_id = :u"),
            {"u": w.assignee},
        )
    assert comment(w, w.spare_sub).status_code == 201
    assert inbox(w, w.assignee, "issue.commented") == []
    assert len(inbox(w, w.reviewer, "issue.commented")) == 1


def test_replay_adds_no_notification(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    key = str(uuid.uuid4())
    first = comment(w, w.spare_sub, key=key)
    assert first.status_code == 201
    again = comment(w, w.spare_sub, key=key)
    assert again.status_code == 201
    assert len(inbox(w, w.assignee, "issue.commented")) == 1


def test_other_project_reviewer_not_notified(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    p2 = project(db_engine, w.tenant)
    outsider, outsider_sub = user(db_engine, w.tenant)
    member(db_engine, w.tenant, p2, outsider, "REVIEWER")
    to_pending(w)
    assert inbox(w, outsider) == []
    resp = client.get("/v2/me/notifications", headers=token(outsider_sub))
    assert resp.status_code == 200
    assert resp.json()["items"] == []


def test_response_validates_against_contract(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    to_pending(w)
    resp = client.get("/v2/me/notifications", headers=token(w.reviewer_sub))
    assert resp.status_code == 200
    items = resp.json()["items"]
    assert {i["type"] for i in items} >= {"issue.submitted"}
    assert all(i["issueCode"] == "ISS-1" and i["issueTitle"] for i in items)
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, "getNotifications", resp)


def test_failure_after_notification_rolls_back_status_event_and_notification(
    client: TestClient, db_engine: Engine, monkeypatch: pytest.MonkeyPatch
) -> None:
    w = World(client, db_engine)
    _, closer_sub = second_reviewer(w)
    to_pending(w)
    before = w.totals()
    inserted: list[uuid.UUID] = []

    def notify_then_fail(uow: Any, **kwargs: Any) -> None:
        notify(uow, **kwargs)
        inserted.append(kwargs["recipient_id"])
        raise RuntimeError("after notify")

    monkeypatch.setattr("nanobim_backend.app.issues.notify", notify_then_fail)
    resp = w.act(closer_sub, "VERIFY_CLOSE", evidenceRevisionIds=[w.revision()])
    assert resp.status_code == 500
    monkeypatch.undo()
    assert inserted  # the failure happened after a notification row was written
    assert w.totals() == before
    with w.engine.begin() as conn:
        status: str = conn.execute(
            text("SELECT status FROM issues WHERE id = :i"), {"i": w.issue}
        ).scalar_one()
    assert status == "RESOLVED_PENDING_CHECK"
    assert inbox(w, w.assignee, "issue.closed") == []
