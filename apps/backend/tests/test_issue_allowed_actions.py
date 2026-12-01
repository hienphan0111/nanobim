"""allowedActions agree with transitionIssue's guard, on real PostgreSQL."""

from __future__ import annotations

import hashlib
import itertools
import uuid

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, event, text

from nanobim_backend.api.main import create_app
from nanobim_backend.domain.issues import ISSUE_STATUSES, TRANSITION_ACTIONS, allowed_actions
from nanobim_backend.infra.config import Settings
from tests.test_authorization import ISSUER, NOW, Keys, member, project, tenant, token, user
from tests.test_issues_create import body as issue_body
from tests.test_issues_create import post as create_post
from tests.test_source_scan import PNG, SpyStore
from tests.test_uploads_create import body as intent_body
from tests.test_uploads_finalize import BoundedUnitOfWork, finalize

ROLES = ("PROJECT_MANAGER", "REVIEWER", "ENGINEER", "VIEWER")


@pytest.fixture
def client(env: dict[str, str], db_engine: Engine) -> TestClient:
    settings = Settings.from_env({**env, "NANOBIM_OIDC_ISSUER": ISSUER})
    app = create_app(
        settings,
        signing_keys=Keys(),
        uow_factory=lambda: BoundedUnitOfWork(db_engine),
        object_store=SpyStore(),
    )
    app.state.clock = lambda: NOW
    return TestClient(app)


class Setup:
    def __init__(self, client: TestClient, engine: Engine, role: str) -> None:
        self.client, self.engine = client, engine
        self.tenant = tenant(engine)
        self.pid = project(engine, self.tenant)
        self.creator, self.creator_sub = self._member("PROJECT_MANAGER")
        self.actor, self.actor_sub = self._member(role)
        self.other, _ = self._member("ENGINEER")
        self.target, _ = self._member("ENGINEER")
        created = create_post(client, self.pid, self.creator_sub, issue_body(self.other))
        assert created.status_code == 201, created.text
        self.issue: str = created.json()["id"]
        self.evidence = self._upload()

    def _member(self, role: str) -> tuple[uuid.UUID, str]:
        uid, sub = user(self.engine, self.tenant)
        member(self.engine, self.tenant, self.pid, uid, role)
        return uid, sub

    def _upload(self) -> str:
        headers = {**token(self.creator_sub), "Idempotency-Key": str(uuid.uuid4())}
        digest = hashlib.sha256(PNG).hexdigest()
        payload = intent_body(
            fileName="e.png",
            mimeType="image/png",
            sizeBytes=len(PNG),
            sha256=digest,
            purpose="ISSUE_EVIDENCE",
        )
        resp = self.client.post(f"/v2/projects/{self.pid}/uploads", json=payload, headers=headers)
        assert resp.status_code == 201, resp.text
        grant = resp.json()
        store = self.client.app.state.object_store  # type: ignore[attr-defined]
        store.simulate_presigned_put(grant["uploadUrl"], PNG, grant["requiredHeaders"])
        done = finalize(
            self.client,
            self.pid,
            self.creator_sub,
            uuid.UUID(grant["uploadId"]),
            {"sha256": digest, "sizeBytes": len(PNG)},
        )
        assert done.status_code == 202, done.text
        return str(done.json()["sourceRevisionId"])

    def force(self, status: str, assignee: uuid.UUID) -> None:
        with self.engine.begin() as conn:
            conn.execute(
                text("UPDATE issues SET status = :s, assignee_id = :a WHERE id = :i"),
                {"s": status, "a": assignee, "i": self.issue},
            )

    def get(self, sub: str) -> tuple[str, list[str]]:
        resp = self.client.get(f"/v2/projects/{self.pid}/issues/{self.issue}", headers=token(sub))
        assert resp.status_code == 200, resp.text
        return str(resp.headers["ETag"]), list(resp.json()["allowedActions"])

    def transition(self, sub: str, action: str, etag: str) -> tuple[int, str | None]:
        extra = {"newAssigneeId": str(self.target)} if action == "REASSIGN" else {}
        resp = self.client.post(
            f"/v2/projects/{self.pid}/issues/{self.issue}/transitions",
            json={
                "action": action,
                "note": "ok",
                "evidenceRevisionIds": [self.evidence],
                **extra,
            },
            headers={**token(sub), "If-Match": etag, "Idempotency-Key": str(uuid.uuid4())},
        )
        code = resp.json().get("code") if resp.status_code >= 400 else None
        return resp.status_code, code


@pytest.mark.parametrize(("role", "is_assignee"), list(itertools.product(ROLES, (True, False))))
def test_allowed_actions_match_transition_guard(
    client: TestClient, db_engine: Engine, role: str, is_assignee: bool
) -> None:
    s = Setup(client, db_engine, role)
    for status in ISSUE_STATUSES:
        s.force(status, s.actor if is_assignee else s.other)
        _, offered = s.get(s.actor_sub)
        for action in TRANSITION_ACTIONS:
            s.force(status, s.actor if is_assignee else s.other)
            etag, _ = s.get(s.actor_sub)
            code, error = s.transition(s.actor_sub, action, etag)
            refused = code == 403 or (code == 409 and error == "ISSUE_TRANSITION_INVALID")
            assert (action in offered) is (not refused), (status, role, is_assignee, action, code)
        if status == "CLOSED":
            assert "REASSIGN" not in offered
        if is_assignee:
            assert not {"VERIFY_CLOSE", "REOPEN"} & set(offered)


def test_assignee_with_verify_never_closes_own_issue(client: TestClient, db_engine: Engine) -> None:
    s = Setup(client, db_engine, "REVIEWER")
    s.force("RESOLVED_PENDING_CHECK", s.actor)
    assert "VERIFY_CLOSE" not in s.get(s.actor_sub)[1]
    assert "REOPEN" not in s.get(s.actor_sub)[1]


def test_archived_project_offers_nothing(client: TestClient, db_engine: Engine) -> None:
    s = Setup(client, db_engine, "PROJECT_MANAGER")
    s.force("OPEN", s.other)
    assert s.get(s.actor_sub)[1] != []
    with db_engine.begin() as conn:
        conn.execute(text("UPDATE projects SET archived_at = now() WHERE id = :p"), {"p": s.pid})
    assert s.get(s.actor_sub)[1] == []
    listed = client.get(f"/v2/projects/{s.pid}/issues", headers=token(s.actor_sub))
    assert [i["allowedActions"] for i in listed.json()["items"]] == [[]]


def test_role_change_is_visible_even_with_previous_validator(
    client: TestClient, db_engine: Engine
) -> None:
    s = Setup(client, db_engine, "VIEWER")
    etag, offered = s.get(s.actor_sub)
    assert offered == []
    with db_engine.begin() as conn:
        conn.execute(
            text("UPDATE project_memberships SET roles = '{PROJECT_MANAGER}' WHERE user_id = :u"),
            {"u": s.actor},
        )
    resp = client.get(
        f"/v2/projects/{s.pid}/issues/{s.issue}",
        headers={**token(s.actor_sub), "If-None-Match": etag},
    )
    assert resp.status_code == 200
    assert resp.json()["allowedActions"] == ["TRIAGE", "REASSIGN"]
    listed = client.get(
        f"/v2/projects/{s.pid}/issues",
        headers={**token(s.actor_sub), "If-None-Match": etag},
    )
    assert listed.status_code == 200
    assert listed.json()["items"][0]["allowedActions"] == ["TRIAGE", "REASSIGN"]


def test_list_statement_count_is_constant(client: TestClient, db_engine: Engine) -> None:
    s = Setup(client, db_engine, "PROJECT_MANAGER")

    def statements() -> int:
        seen: list[str] = []

        def record(*args: object) -> None:
            seen.append("x")

        event.listen(db_engine, "before_cursor_execute", record)
        try:
            resp = client.get(f"/v2/projects/{s.pid}/issues?limit=100", headers=token(s.actor_sub))
        finally:
            event.remove(db_engine, "before_cursor_execute", record)
        assert resp.status_code == 200
        return len(seen)

    statements()  # warm-up: first request may prime per-process lookups
    small = statements()
    for _ in range(99):
        assert create_post(client, s.pid, s.creator_sub, issue_body(s.other)).status_code == 201
    listed = client.get(f"/v2/projects/{s.pid}/issues?limit=100", headers=token(s.actor_sub))
    assert len(listed.json()["items"]) == 100
    assert statements() == small


def test_pure_function_decisions() -> None:
    assert allowed_actions("OPEN", {"issue.manage"}, False, True) == ()
    assert allowed_actions("OPEN", set(), False, False) == ()
    assert allowed_actions("CLOSED", {"issue.manage", "issue.verify"}, False, False) == ("REOPEN",)
