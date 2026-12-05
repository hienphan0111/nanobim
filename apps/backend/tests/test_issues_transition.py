"""transitionIssue on real PostgreSQL."""

from __future__ import annotations

import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from datetime import datetime
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import Engine, text

from nanobim_backend.api.main import create_app
from nanobim_backend.app.authorization import ProjectScope
from nanobim_backend.app.errors import AppError
from nanobim_backend.app.issues import transition_issue
from nanobim_backend.domain.capabilities import ISSUE_MANAGE, MEMBER_WRITE
from nanobim_backend.infra.config import Settings
from nanobim_backend.infra.sql_unit_of_work import SqlUnitOfWork
from tests.contract_harness import assert_route_matches_contract
from tests.test_authorization import ISSUER, NOW, Keys, member, project, tenant, token, user
from tests.test_issues_create import body as create_body
from tests.test_issues_create import post as create_post
from tests.test_issues_create import totals
from tests.test_sources_repo import SHA, _asset, _intent, _revision


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(settings, signing_keys=Keys(), uow_factory=lambda: SqlUnitOfWork(db_engine))
    app.state.clock = lambda: NOW
    return TestClient(app)


class World:
    """A project with a REVIEWER, an ENGINEER assignee, a spare ENGINEER and one OPEN issue."""

    def __init__(self, client: TestClient, engine: Engine) -> None:
        self.client, self.engine = client, engine
        self.tenant = tenant(engine)
        self.project = project(engine, self.tenant)
        self.reviewer, self.reviewer_sub = self._member("REVIEWER")
        self.assignee, self.assignee_sub = self._member("ENGINEER")
        self.spare, self.spare_sub = self._member("ENGINEER")
        created = create_post(
            client, self.project, self.reviewer_sub, create_body(self.assignee)
        ).json()
        self.issue: str = created["id"]
        self.etag = self.get_etag()

    def _member(self, role: str) -> tuple[uuid.UUID, str]:
        uid, sub = user(self.engine, self.tenant)
        member(self.engine, self.tenant, self.project, uid, role)
        return uid, sub

    def revision(
        self,
        *,
        project: uuid.UUID | None = None,
        purpose: str = "ISSUE_EVIDENCE",
        state: str = "READY",
    ) -> str:
        """A finalized upload (source revision) the caller could point an issue at."""
        intent = replace(
            _intent(self.tenant, project or self.project, self.reviewer, sha256=SHA),
            purpose=purpose,
            mime_type="image/png",
        )
        asset = _asset(intent, intent.id)
        rev = replace(_revision(intent, asset.id), state=state)
        with SqlUnitOfWork(self.engine) as uow:
            uow.sources.insert_intent(intent)
            uow.sources.insert_asset_with_revision(asset, rev)
        return str(rev.id)

    def get_etag(self) -> str:
        resp = self.client.get(
            f"/v2/projects/{self.project}/issues/{self.issue}", headers=token(self.reviewer_sub)
        )
        return str(resp.headers["ETag"])

    def act(
        self,
        sub: str,
        action: str,
        note: str = "ok",
        *,
        etag: str | None = None,
        send_etag: bool = True,
        key: str | None = None,
        **extra: Any,
    ) -> httpx.Response:
        payload = {"action": action, "note": note, "evidenceRevisionIds": [], **extra}
        headers = {**token(sub), "Idempotency-Key": key or str(uuid.uuid4())}
        if send_etag:
            headers["If-Match"] = etag or self.etag
        resp: httpx.Response = self.client.post(
            f"/v2/projects/{self.project}/issues/{self.issue}/transitions",
            json=payload,
            headers=headers,
        )
        if resp.status_code == 200:
            self.etag = resp.headers["ETag"]
        return resp

    def rows(self, sql: str) -> list[Any]:
        with self.engine.begin() as conn:
            return list(conn.execute(text(sql), {"i": self.issue, "p": self.project}))

    def totals(self) -> tuple[int, int, int, int]:
        return totals(self.engine, self.project)


def conforms(client: TestClient, resp: httpx.Response) -> None:
    assert isinstance(client.app, FastAPI)
    assert_route_matches_contract(client.app, "transitionIssue", resp)


def test_full_lifecycle(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    evidence = [w.revision()]
    steps: list[tuple[str, str, dict[str, Any], str]] = [
        (w.reviewer_sub, "TRIAGE", {}, "TRIAGED"),
        (w.assignee_sub, "START", {}, "IN_PROGRESS"),
        (w.assignee_sub, "SUBMIT", {"evidenceRevisionIds": evidence}, "RESOLVED_PENDING_CHECK"),
        (w.reviewer_sub, "VERIFY_CLOSE", {"evidenceRevisionIds": [w.revision()]}, "CLOSED"),
        (w.reviewer_sub, "REOPEN", {}, "REOPENED"),
        (w.assignee_sub, "START", {}, "IN_PROGRESS"),
    ]
    revision = 1
    for sub, action, extra, status in steps:
        before = w.etag
        resp = w.act(sub, action, **extra)
        assert resp.status_code == 200, (action, resp.text)
        conforms(client, resp)
        revision += 1
        assert resp.json()["status"] == status and resp.json()["revision"] == revision
        issue = resp.json()
        assert issue["description"] == "Near column C3"
        assert issue["severity"] == "HIGH"
        assert issue["dueDate"] is None
        assert issue["createdBy"] == str(w.reviewer)
        stored = w.rows("SELECT updated_at FROM issues WHERE id = :i")[0].updated_at
        assert datetime.fromisoformat(issue["updatedAt"]) == stored
        assert resp.headers["ETag"] != before
    events = w.rows(
        "SELECT aggregate_revision, payload FROM events WHERE aggregate_id = :i "
        "AND type = 'issue.transitioned' ORDER BY seq"
    )
    assert [e.aggregate_revision for e in events] == [2, 3, 4, 5, 6, 7]
    assert events[-1].payload == {"issueId": w.issue, "status": "IN_PROGRESS"}
    audits = w.rows(
        "SELECT action, reason FROM audit_records WHERE entity_id = :i "
        "AND action LIKE 'transitionIssue:%' ORDER BY occurred_at, entity_revision"
    )
    assert sorted(a.action for a in audits) == sorted(f"transitionIssue:{s[1]}" for s in steps)
    assert all(a.reason == "ok" for a in audits)


def test_reassign_notifies_new_and_previous_assignee(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    before = w.totals()
    resp = w.act(w.reviewer_sub, "REASSIGN", "swap", newAssigneeId=str(w.spare))
    assert resp.status_code == 200, resp.text
    conforms(client, resp)
    assert resp.json()["status"] == "TRIAGED" and resp.json()["assigneeId"] == str(w.spare)
    events = w.rows(
        "SELECT event_id, type, aggregate_revision FROM events WHERE aggregate_id = :i "
        "AND aggregate_revision = 2 ORDER BY seq"
    )
    assert sorted(e.type for e in events) == ["issue.assigned", "issue.transitioned"]
    assigned = next(e for e in events if e.type == "issue.assigned")
    notes = w.rows(
        "SELECT recipient_id, event_id, type FROM notifications WHERE issue_id = :i "
        "AND event_id IN (SELECT event_id FROM events WHERE type = 'issue.assigned' "
        "AND aggregate_revision = 2)"
    )
    assert {n.recipient_id for n in notes} == {w.spare, w.assignee} and len(notes) == 2
    assert all(n.event_id == assigned.event_id for n in notes)
    assert {n.recipient_id: n.type for n in notes} == {
        w.spare: "issue.assigned",
        w.assignee: "issue.unassigned",
    }
    assert w.totals() == (before[0], before[1] + 2, before[2] + 2, before[3] + 1)


def test_actor_is_not_notified_about_own_reassignment(
    client: TestClient, db_engine: Engine
) -> None:
    w = World(client, db_engine)
    # The previous assignee reassigns... only a manager may; the reviewer takes it over.
    resp = w.act(w.reviewer_sub, "REASSIGN", "mine", newAssigneeId=str(w.reviewer))
    assert resp.status_code == 200, resp.text
    recipients = w.rows("SELECT recipient_id FROM notifications WHERE issue_id = :i")
    assert [r.recipient_id for r in recipients if r.recipient_id == w.reviewer] == []


def test_actor_reassigning_own_issue_away_gets_no_notification(
    client: TestClient, db_engine: Engine
) -> None:
    w = World(client, db_engine)
    with w.engine.begin() as conn:
        conn.execute(
            text("UPDATE issues SET assignee_id = :u WHERE id = :i"),
            {"u": w.reviewer, "i": w.issue},
        )
    w.etag = w.get_etag()
    resp = w.act(w.reviewer_sub, "REASSIGN", "away", newAssigneeId=str(w.spare))
    assert resp.status_code == 200, resp.text
    notes = w.rows(
        "SELECT recipient_id, type FROM notifications WHERE issue_id = :i "
        "AND event_id IN (SELECT event_id FROM events WHERE type = 'issue.assigned' "
        "AND aggregate_revision = 2)"
    )
    assert [(n.recipient_id, n.type) for n in notes] == [(w.spare, "issue.assigned")]


def test_reassign_from_closed_is_illegal(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    path: list[tuple[str, str, dict[str, Any]]] = [
        (w.reviewer_sub, "TRIAGE", {}),
        (w.assignee_sub, "START", {}),
        (w.assignee_sub, "SUBMIT", {"evidenceRevisionIds": [w.revision()]}),
        (w.reviewer_sub, "VERIFY_CLOSE", {"evidenceRevisionIds": [w.revision()]}),
    ]
    for sub, action, extra in path:
        assert w.act(sub, action, **extra).status_code == 200
    before = w.totals()
    resp = w.act(w.reviewer_sub, "REASSIGN", newAssigneeId=str(w.spare))
    assert resp.status_code == 409 and resp.json()["code"] == "ISSUE_TRANSITION_INVALID"
    assert resp.json()["details"] == {"from": "CLOSED", "action": "REASSIGN"}
    assert w.totals() == before


def test_authority_errors_change_nothing(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    assert w.act(w.reviewer_sub, "TRIAGE").status_code == 200
    before, etag = w.totals(), w.etag
    assert w.act(w.spare_sub, "START").status_code == 403
    _viewer, viewer_sub = w._member("VIEWER")
    assert w.act(viewer_sub, "START").status_code == 403
    assert w.act(w.assignee_sub, "START").status_code == 200
    assert w.act(w.assignee_sub, "SUBMIT", evidenceRevisionIds=[w.revision()]).status_code == 200
    # An assignee who also holds issue.verify cannot close their own issue.
    with db_engine.begin() as conn:
        conn.execute(
            text("UPDATE project_memberships SET roles = '{REVIEWER}' WHERE user_id = :u"),
            {"u": w.assignee},
        )
    resp = w.act(w.assignee_sub, "VERIFY_CLOSE")
    assert resp.status_code == 403 and resp.json()["code"] == "FORBIDDEN"
    assert w.get_etag() == w.etag and etag != w.etag
    # Missing note: 422 with a field error.
    bad = w.act(w.reviewer_sub, "VERIFY_CLOSE", "  ")
    assert bad.status_code == 422 and bad.json()["fieldErrors"][0]["path"] == "/body/note"
    assert w.get_etag() == w.etag
    assert before != w.totals()  # progress was made; the rejected calls added nothing below
    snapshot = w.totals()
    w.act(w.spare_sub, "START")
    w.act(w.reviewer_sub, "VERIFY_CLOSE", "  ")
    assert w.totals() == snapshot


def test_membership_and_archive(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    _, stranger = user(db_engine, w.tenant)
    assert w.act(stranger, "TRIAGE").status_code == 404
    archived = project(db_engine, w.tenant, archived=True)
    uid, sub = user(db_engine, w.tenant)
    member(db_engine, w.tenant, archived, uid, "REVIEWER")
    resp = client.post(
        f"/v2/projects/{archived}/issues/{w.issue}/transitions",
        json={"action": "TRIAGE", "note": "x", "evidenceRevisionIds": []},
        headers={**token(sub), "Idempotency-Key": str(uuid.uuid4()), "If-Match": w.etag},
    )
    assert resp.status_code == 409 and resp.json()["code"] == "PROJECT_ARCHIVED"
    missing = client.post(
        f"/v2/projects/{w.project}/issues/{uuid.uuid4()}/transitions",
        json={"action": "TRIAGE", "note": "x", "evidenceRevisionIds": []},
        headers={**token(w.reviewer_sub), "Idempotency-Key": str(uuid.uuid4()), "If-Match": w.etag},
    )
    assert missing.status_code == 404


def test_if_match_required_and_stale(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    assert w.act(w.reviewer_sub, "TRIAGE", send_etag=False).status_code == 428
    stale = w.etag
    assert w.act(w.reviewer_sub, "TRIAGE").status_code == 200
    before = w.totals()
    resp = w.act(w.assignee_sub, "START", etag=stale)
    assert resp.status_code == 409 and resp.json()["code"] == "PRECONDITION_FAILED_STALE"
    assert resp.json()["details"] == {"currentRevision": 2}
    conforms(client, resp)
    # Stale wins over an authority error.
    resp = w.act(w.spare_sub, "START", etag=stale)
    assert resp.json()["code"] == "PRECONDITION_FAILED_STALE"
    assert w.totals() == before


def test_concurrent_transitions_with_same_etag(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    etag = w.etag
    with ThreadPoolExecutor(2) as pool:
        results = list(
            pool.map(lambda _: w.act(w.reviewer_sub, "TRIAGE", etag=etag).status_code, range(2))
        )
    assert sorted(results) == [200, 409]
    count = w.rows(
        "SELECT count(*) AS c FROM events WHERE aggregate_id = :i AND type = 'issue.transitioned'"
    )
    assert count[0].c == 1


def test_idempotent_replay(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    key = str(uuid.uuid4())
    original_etag = w.etag
    first = w.act(w.reviewer_sub, "TRIAGE", key=key)
    snapshot = w.totals()
    again = w.act(w.reviewer_sub, "TRIAGE", key=key, etag=original_etag)
    assert first.status_code == again.status_code == 200
    assert again.json() == first.json()
    assert again.headers["ETag"] == first.headers["ETag"]
    conflict = w.act(w.reviewer_sub, "TRIAGE", "different intent", key=key)
    assert conflict.status_code == 409 and conflict.json()["code"] == "IDEMPOTENCY_CONFLICT"
    conforms(client, conflict)
    assert w.totals() == snapshot


def test_ineligible_reassignment_changes_nothing(client: TestClient, db_engine: Engine) -> None:
    w = World(client, db_engine)
    viewer, _ = w._member("VIEWER")
    inactive_member, _ = user(db_engine, w.tenant)
    member(db_engine, w.tenant, w.project, inactive_member, "ENGINEER", active=False)
    inactive_user, _ = user(db_engine, w.tenant, active=False)
    member(db_engine, w.tenant, w.project, inactive_user, "ENGINEER")
    stranger, _ = user(db_engine, w.tenant)
    foreign, _ = user(db_engine, tenant(db_engine))
    before, issue = w.totals(), w.rows("SELECT * FROM issues WHERE id = :i")
    for candidate in (viewer, inactive_member, inactive_user, stranger, foreign, w.assignee):
        resp = w.act(w.reviewer_sub, "REASSIGN", newAssigneeId=str(candidate))
        assert resp.status_code == 422, resp.text
        assert resp.json()["code"] == "VALIDATION_FAILED"
        assert resp.json()["fieldErrors"][0]["path"] == "/body/newAssigneeId"
        conforms(client, resp)
        assert w.totals() == before
        assert w.rows("SELECT * FROM issues WHERE id = :i") == issue


def test_transition_cannot_address_an_issue_through_another_project(
    client: TestClient, db_engine: Engine
) -> None:
    w = World(client, db_engine)
    own_project = project(db_engine, w.tenant)
    member(db_engine, w.tenant, own_project, w.reviewer, "REVIEWER")
    foreign_project = project(db_engine, tenant(db_engine))
    before, issue = w.totals(), w.rows("SELECT * FROM issues WHERE id = :i")
    for pid in (own_project, foreign_project):
        resp = client.post(
            f"/v2/projects/{pid}/issues/{w.issue}/transitions",
            json={"action": "TRIAGE", "note": "ok", "evidenceRevisionIds": []},
            headers={
                **token(w.reviewer_sub),
                "Idempotency-Key": str(uuid.uuid4()),
                "If-Match": w.etag,
            },
        )
        assert resp.status_code == 404 and resp.json()["code"] == "NOT_FOUND"
        conforms(client, resp)
    assert w.totals() == before
    assert w.rows("SELECT * FROM issues WHERE id = :i") == issue


@pytest.mark.parametrize("revoked", [False, True])
def test_transition_rechecks_caller_after_route_authorization(
    client: TestClient, db_engine: Engine, revoked: bool
) -> None:
    w = World(client, db_engine)
    scope = ProjectScope(w.tenant, w.project, w.reviewer, frozenset({ISSUE_MANAGE, MEMBER_WRITE}))
    with db_engine.begin() as conn:
        conn.execute(
            text(
                "UPDATE project_memberships SET roles = '{VIEWER}', active = :active "
                "WHERE project_id = :p AND user_id = :u"
            ),
            {"p": w.project, "u": w.reviewer, "active": not revoked},
        )
    before, issue = w.totals(), w.rows("SELECT * FROM issues WHERE id = :i")
    uow = SqlUnitOfWork(db_engine)
    with pytest.raises(AppError) as exc, uow:
        transition_issue(
            uow,
            scope,
            uuid.UUID(w.issue),
            w.etag,
            {"action": "TRIAGE", "note": "ok", "evidenceRevisionIds": []},
            uuid.uuid4(),
        )
    assert exc.value.status == (404 if revoked else 403)
    assert w.totals() == before
    assert w.rows("SELECT * FROM issues WHERE id = :i") == issue


def test_notification_failure_rolls_back_transition_and_events(
    client: TestClient, db_engine: Engine, monkeypatch: pytest.MonkeyPatch
) -> None:
    w = World(client, db_engine)
    before, issue = w.totals(), w.rows("SELECT * FROM issues WHERE id = :i")

    def fail(*args: Any, **kwargs: Any) -> None:
        raise RuntimeError("notification failure")

    monkeypatch.setattr("nanobim_backend.app.issues.notify", fail)
    resp = w.act(w.reviewer_sub, "REASSIGN", newAssigneeId=str(w.spare))
    assert resp.status_code == 500
    assert w.totals() == before
    assert w.rows("SELECT * FROM issues WHERE id = :i") == issue
